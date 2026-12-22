"""One AZURE2 model, running in a process of its own.

The engine is a pybind11 extension module living *in the calling interpreter*
(``pyazr``).  Its sessions share no state and do not depend on the working
directory, but a crash is not contained: a segfault in the C++ would take the
whole Flask process with it, ending every other session and the site's API.
Nor can a calculation be interrupted from outside.  So each model runs in an
interpreter of its own, which can die, or be ended, alone.

The protocol is deliberately tiny -- ``(command, payload)`` in, ``(status,
payload)`` back, over a :class:`multiprocessing.Pipe`.  Everything crossing it is
either a plain float vector or one of pyazr's own records, all of which pickle.

Orphans take care of themselves.  The child blocks on the pipe, so if the server
is killed outright -- ``SIGKILL``, a crash, ``docker kill`` -- the pipe closes,
``recv`` raises ``EOFError`` and the child exits.  There is nothing to sweep and
no PID file to keep.
"""

import logging
import multiprocessing
import os
from dataclasses import dataclass
from typing import Any, List, Optional

import numpy as np

log = logging.getLogger(__name__)

# A generous ceiling for one engine call.  Opening a model computes its
# external-capture integrals unless they are stored, which can take minutes;
# this exists to turn a wedged child into an error rather than a request that
# never returns.
DEFAULT_TIMEOUT = 600.0


# What a session builds in the background once it opens, in this order: the
# models the first edit needs (data, then the plots' extended curves), then
# the extrapolations'.
PREPARE_STEPS = ("data", "fine", "extrap")


class EngineError(RuntimeError):
    """Raised when the worker cannot be started, has died, or reported a failure."""


class Delegated(EngineError):
    """A calculation this engine leaves to another worker: the in-browser
    build runs each derived model in a Web Worker of its own
    (browser/bridge.py), so its data worker answers "ask the ``role``
    worker" (HTTP 500, ``code: "delegate"``) and the page does, hands the
    result back and asks again.  Never raised on the server."""

    def __init__(self, role):
        super().__init__(f"calculated by the {role} worker")
        self.role = role


@dataclass
class ModelInfo:
    """Everything about a model that does not change while a session is open.

    Read once when the worker opens the model and kept on the server side, so
    the serializers can describe the level scheme and the measured data without
    a round trip to the worker for every request.
    """

    params: List[float]          # the free-parameter vector (physical values), as shipped
    pairs: Any                   # pyazr Pairs, with their keys in the file
    scheme: Any                  # pyazr LevelScheme
    datasets: Any                # app.project.Dataset, every one of the file
    extrapolations: Any          # app.project.Extrapolation, every one of the file

    # The measurements themselves, per *active* data set, as AZURE2 compares
    # them with the model (c.m. energies and angles, b or b/sr).
    energies: List[Any]
    angles: List[Any]
    cross: List[Any]
    cross_err: List[Any]
    sfactor: List[Any]
    sfactor_err: List[Any]

    physical: bool = True        # False: formal parameters (app.project.Project)


# -- the models ---------------------------------------------------------------

def quantity_of(record) -> str:
    """How a record's values turn into a cross section and an S-factor:
    ``"sigma"``, ``"sfactor"`` or, where neither exists (an analysing power,
    a ratio, a phase shift), ``"other"``."""
    if record.composite or record.quantity not in ("sigma", "dsigma_domega", "sfactor"):
        return "other"
    return "sfactor" if record.quantity == "sfactor" else "sigma"


def cross_and_sfactor(values, conversion, quantity):
    """``(σ, S)`` from what the engine returns for ``quantity``
    (:func:`quantity_of`) and its conversion ``S/σ``."""
    values = np.asarray(values, dtype=float)
    conversion = np.asarray(conversion, dtype=float)
    if quantity == "sfactor":
        return values / conversion, values
    if quantity == "sigma":
        return values, values * conversion
    return values, np.full(len(values), np.nan)


class Model:
    """One project set up by AZURE2, calculated at *physical* parameters
    (level energies in MeV, widths in eV, ANCs in fm^-1/2)."""

    def __init__(self, path, cwd, extrapolations=False, quantities=None):
        import pyazr

        # The table of Coulomb functions is an 88 MB file few machines have;
        # without it, everywhere, the numbers are the same everywhere.
        self.session = pyazr.Session(path, cwd=cwd, extrapolations=extrapolations,
                                     use_coulomb_table=False)
        self.extrapolations = extrapolations
        self.quantities = quantities
        self.params = np.array(self.session._engine.params_values(), dtype=np.float64)

    def vector(self, params):
        """``params`` -- a session's free-parameter vector, read from the data
        model -- as this model's own.

        In a model of extrapolations only the R-matrix parameters are free:
        the data sets, and with them their normalisations and energy shifts,
        are not part of it.  AZURE2 lists the level parameters first and the
        data sets' after them, so the extrapolations' vector is the leading
        part of the data model's.  Anything else is refused: the engine reads
        its argument through the buffer protocol, and must not be given a
        vector of another length.
        """
        params = np.array(params, dtype=np.float64)
        n = len(self.params)
        if len(params) == n:
            return params
        if (len(params) > n and self.extrapolations
                and all(p.kind in ("energy", "width") for p in self.session.parameters.free)):
            return params[:n]
        raise ValueError(f"{len(params)} parameters for a model with {n} free parameters")

    def calculate(self, params, grid=True):
        """One AZURE2 calculation: ``(mu, mu_sfactor, energies, angles)``, one
        array per active record (``energies`` and ``angles`` are ``None``
        without ``grid``)."""
        engine = self.session._engine
        n = int(engine.update_segments(self.vector(params)))
        quantities = self.quantities or ["sigma"] * n
        pairs = [cross_and_sfactor(engine.calculated_segments(i),
                                   engine.calculated_conv(i), quantities[i])
                 for i in range(n)]
        mu, sfactor = [m for m, _ in pairs], [s for _, s in pairs]
        if not grid:
            return mu, sfactor, None, None
        return (mu, sfactor,
                [np.array(engine.calculated_energies(i), dtype=float) for i in range(n)],
                [np.array(engine.calculated_angles(i), dtype=float) for i in range(n)])

    def close(self):
        self.session.close()


EXTRAP_DIR = "extrapolations"
GRID_DIR = "extrapolations-grid"

# The models of one evaluation: its own ("data"), the plots' extended grid
# ("fine"), the extrapolations ("extrap") and their energy × angle grids.
ROLES = ("data", "fine", "extrap", "grid")


class Models:
    """The models of one evaluation, each built when first asked for.

    On the server each lives in a worker process of its own (:func:`_worker`);
    the in-browser build holds one per Web Worker (``browser/bridge.py``).
    """

    def __init__(self, azr_path, cwd):
        self.azr_path, self.cwd = azr_path, cwd
        self._built = {}

    def ready(self, role) -> bool:
        return role in self._built

    def prepare(self, role):
        """Build ``role``'s model ahead of need: AZURE2's set-up, external-
        capture integrals included, which is slow the first time and is then
        reused for every later parameter vector.  Returns ``(model, plan)``."""
        if role not in ROLES:
            raise ValueError(f"unknown model: {role}")
        if role not in self._built:
            self._built[role] = getattr(self, f"_build_{role}")()
        return self._built[role]

    def calculate(self, role, params):
        """``role``'s result at ``params``; see ``_calculate_<role>``."""
        model, plan = self.prepare(role)
        return getattr(self, f"_calculate_{role}")(model, plan, params)

    def close(self):
        built, self._built = self._built, {}
        for model, _ in built.values():
            try:
                if model is not None:
                    model.close()
            except Exception:
                pass

    def _derived(self, name, write):
        """The model ``write(workdir)`` describes, built under the
        directory's lock."""
        from app import fine

        workdir = fine.workdir_for(self.cwd, name)
        with fine.building(workdir):
            path, *plan = write(workdir)
            return Model(path, self.cwd, extrapolations=True) if path else None, plan

    # -- the evaluation's own data ---------------------------------------------

    def _build_data(self):
        from app import project

        # AZURE2 stores the integrals in output/, and does not create it.
        os.makedirs(os.path.join(self.cwd, "output"), exist_ok=True)
        active = [d for d in project.read(self.azr_path).datasets if d.active]
        return Model(self.azr_path, self.cwd,
                     quantities=[quantity_of(d) for d in active]), None

    def _calculate_data(self, model, plan, params):
        """``(mu, mu_sfactor)`` per active data set."""
        return model.calculate(params, grid=False)[:2]

    def info(self) -> ModelInfo:
        """What a session keeps of the evaluation's own model."""
        from app import project

        model, _ = self.prepare("data")
        session, described = model.session, project.read(self.azr_path)
        # The measurements as the engine compares them with the model at the
        # shipped parameters: a fitted energy shift moves the conversion of a
        # laboratory cross section, which the arrays read at opening leave out.
        measured = session.evaluate().data
        sfactor, sfactor_err, cross, cross_err = [], [], [], []
        for i, (data, quantity) in enumerate(zip(measured, model.quantities)):
            conversion = session._engine.data_conv(i)
            for values, sigma, s in ((data.values, cross, sfactor),
                                     (data.errors, cross_err, sfactor_err)):
                a, b = cross_and_sfactor(values, conversion, quantity)
                sigma.append(a)
                s.append(b)
        return ModelInfo(
            params=[float(v) for v in model.params],
            pairs=list(session.pairs), scheme=session.level_scheme,
            datasets=described.datasets, extrapolations=described.extrapolations,
            energies=[np.array(d.energies, dtype=float) for d in measured],
            angles=[np.array(d.angles, dtype=float) for d in measured],
            cross=cross, cross_err=cross_err, sfactor=sfactor, sfactor_err=sfactor_err,
            physical=described.physical)

    # -- the plots' extended grid ----------------------------------------------

    def _build_fine(self):
        from app import fine

        return self._derived("fine", lambda workdir: fine.derived_model(
            self.azr_path, self.cwd, workdir))

    def _calculate_fine(self, model, plan, params):
        """The model on its extended grid, per distinct calculation
        (:mod:`app.fine`).

        Returns ``(index, energies, mu, mu_sfactor, angles, axes)``:
        ``index[i]`` is data set ``i``'s curve in the other lists (shared by
        every data set measuring the same curve), or ``None``; ``axes[j]``
        says whether curve ``j`` runs along the energy or the angle.
        """
        calcs, index = plan
        if model is None:
            return list(index), [], [], [], [], []
        mu, sfactor, energies, angles = model.calculate(params)
        return (list(index), energies, mu, sfactor, angles, [c["axis"] for c in calcs])

    # -- the extrapolations ----------------------------------------------------

    def _build_extrap(self):
        from app import fine

        return self._derived(EXTRAP_DIR, lambda workdir: fine.extrap_model(
            self.azr_path, workdir))

    def _calculate_extrap(self, model, plan, params):
        """``(energies, angles, mu, mu_sfactor)`` per *active* extrapolation,
        in file order.  An energy × angle grid (:func:`app.fine.is_grid`)
        comes back as empty arrays: it is calculated on request."""
        mu, sfactor, energies, angles = (
            model.calculate(params) if model is not None else ([], [], [], []))
        empty = np.zeros(0)
        return tuple([empty if slot is None else values[slot] for slot in plan[0]]
                     for values in (energies, angles, mu, sfactor))

    def _build_grid(self):
        from app import fine

        return self._derived(GRID_DIR, lambda workdir: fine.grid_model(
            self.azr_path, workdir))

    def _calculate_grid(self, model, plan, params):
        """The energy × angle grids: ``(plan, energies, angles, mu,
        mu_sfactor)``, the arrays one per record of the grid model, ``plan``
        as :func:`app.fine.grid_model` returns it (angles and slots)."""
        if model is None:
            return plan[0], [], [], [], []
        mu, sfactor, energies, angles = model.calculate(params)
        return plan[0], energies, angles, mu, sfactor


# -- the worker ---------------------------------------------------------------

def _worker(conn, azr_path, cwd, omp_threads, role="data", prepare_threads=None):
    """Own one model (``role``) and answer commands until the pipe closes.

    Runs in a fresh interpreter (the ``spawn`` start method), so nothing of the
    server's threaded state is inherited.  Each of a session's models has a
    process of its own: they calculate at the same time, and an idle one is
    given back alone.
    """
    # Each model is a process, so left alone every one of them would claim all
    # the cores for its own OpenMP pool and they would fight.  Set before pyazr
    # is imported, since the runtime reads it at load.
    if omp_threads:
        os.environ["OMP_NUM_THREADS"] = str(omp_threads)
    _threads.default = omp_threads or os.cpu_count()

    models = Models(azr_path, cwd)
    try:
        info = None
        if role == "data":
            with _threads(prepare_threads):
                info = models.info()
        conn.send(("ready", info))
    except BaseException as err:            # the model may simply not open
        try:
            conn.send(("error", f"{type(err).__name__}: {err}"))
        except Exception:
            pass
        return

    while True:
        try:
            command, payload = conn.recv()
        except (EOFError, OSError):
            # The server is gone.  Nothing to clean up that process exit will
            # not do; this is what makes orphaned workers impossible.
            break
        if command == "close":
            break
        try:
            if command == "ready":
                result = models.ready(role)
            elif command in ("prepare", "calculate"):
                # The first call builds the model: with the build's threads.
                with _threads(None if models.ready(role) else prepare_threads):
                    models.prepare(role)
                result = True if command == "prepare" else models.calculate(role, payload)
            else:
                raise ValueError(f"unknown command: {command}")
            conn.send(("ok", result))
        except BaseException as err:
            conn.send(("error", f"{type(err).__name__}: {err}"))
    models.close()


class _threads:
    """Run a block with ``n`` OpenMP threads, then go back to the worker's
    own count.

    Building a model (AZURE2's INITIALIZE: the external-capture integrals)
    runs in parallel and scales with the threads; a calculation at new
    parameters (``update_segments``) does not, and with several sessions on
    one machine it is better kept to one thread each.  So a worker starts
    with ``AZURE2_OMP_THREADS`` (default 1) and takes
    ``AZURE2_PREPARE_THREADS`` (default: every core) only while it builds.
    ``omp_set_num_threads`` is called on libgomp, the runtime the engine is
    linked against; where it cannot be loaded (the in-browser build has no
    OpenMP) this does nothing.
    """

    _lib = False
    default = None

    def __init__(self, n):
        self.n = n

    @classmethod
    def _omp(cls):
        if cls._lib is False:
            cls._lib = None
            try:
                import ctypes
                import ctypes.util
                name = ctypes.util.find_library("gomp") or "libgomp.so.1"
                cls._lib = ctypes.CDLL(name)
            except (OSError, ImportError, AttributeError):
                cls._lib = None
        return cls._lib

    def __enter__(self):
        lib = self._omp() if self.n else None
        if lib is not None:
            try:
                lib.omp_set_num_threads(int(self.n))
            except Exception:
                pass
        return self

    def __exit__(self, *exc):
        lib = self._omp() if self.n else None
        if lib is not None:
            try:
                lib.omp_set_num_threads(int(_threads.default or os.cpu_count() or 1))
            except Exception:
                pass
        return False


# -- the server-side handle ---------------------------------------------------

class _Process:
    """One worker process (:func:`_worker`) and the pipe to it."""

    def __init__(self, azr_path, cwd, omp_threads, timeout, role, prepare_threads=None):
        self.timeout = timeout
        self.role = role
        # `spawn`, not `fork`: this server is multi-threaded, and forking a
        # threaded process copies locks that no thread in the child will ever
        # release.  A fresh interpreter costs a second at open and cannot
        # deadlock.
        context = multiprocessing.get_context("spawn")
        self._conn, child_conn = context.Pipe()
        self._process = context.Process(
            target=_worker, args=(child_conn, azr_path, cwd, omp_threads, role,
                                  prepare_threads),
            name=f"azure2-{os.path.basename(cwd)}-{role}", daemon=True)
        self._process.start()
        # The parent must drop its copy of the child's end, or the pipe never
        # reports EOF when the child dies and every read waits for the timeout.
        child_conn.close()

        status, payload = self._receive("opening the model")
        if status != "ready":
            self.close()
            raise EngineError(payload)
        self.ready = payload

    def call(self, command, params):
        if not self.is_alive():
            raise EngineError("the AZURE2 worker for this session has exited")
        try:
            self._conn.send((command, [float(v) for v in params]))
        except (BrokenPipeError, OSError) as err:
            raise EngineError(f"lost the AZURE2 worker: {err}") from err

        status, payload = self._receive(command)
        if status != "ok":
            raise EngineError(payload)
        return payload

    def _receive(self, what):
        """Read one reply, turning a dead or wedged worker into an error."""
        try:
            if not self._conn.poll(self.timeout):
                # Either the engine is still grinding after `timeout`, or it
                # died so hard it never wrote to the pipe.  Neither leaves a
                # usable session, so the worker goes.
                self.close()
                raise EngineError(
                    f"AZURE2 did not answer within {self.timeout:.0f}s while {what}")
            return self._conn.recv()
        except EOFError as err:
            self.close()
            raise EngineError(
                f"the AZURE2 worker exited while {what}") from err
        except OSError as err:
            self.close()
            raise EngineError(f"lost the AZURE2 worker while {what}: {err}") from err

    def is_alive(self) -> bool:
        return self._process is not None and self._process.is_alive()

    def close(self):
        """Stop the worker, politely if it is still listening."""
        process, self._process = self._process, None
        if process is None:
            return
        try:
            if process.is_alive():
                try:
                    self._conn.send(("close", None))
                except (BrokenPipeError, OSError):
                    pass
                process.join(timeout=5)
            if process.is_alive():
                # Mid-calculation, so it never reached the next recv.  The C++
                # holds no state worth saving, so end it.
                process.terminate()
                process.join(timeout=5)
        except Exception:
            log.exception("error stopping AZURE2 worker")
        finally:
            try:
                self._conn.close()
            except Exception:
                pass

    @property
    def pid(self) -> Optional[int]:
        return self._process.pid if self._process is not None else None


class Engine:
    """The worker processes holding one session's models.

    The evaluation's own model lives in one process, started here; the plots'
    extended grid, the extrapolations and their energy × angle grids each get
    a process of their own the first time they are asked for (:class:`Models`).

    Each role's pipe carries one request at a time, so a caller must
    serialize the use of *one role*; different roles may be used at once
    from different threads (they are different processes).
    :class:`app.session.Session` keeps one lock per role.
    """

    def __init__(self, azr_path, cwd, omp_threads=None, timeout=DEFAULT_TIMEOUT,
                 prepare_threads=None):
        self.timeout = timeout
        self._args = (azr_path, cwd, omp_threads, timeout)
        self._prepare_threads = prepare_threads
        self._main = _Process(azr_path, cwd, omp_threads, timeout, "data",
                              prepare_threads)
        self._roles = {}
        self.info: ModelInfo = self._main.ready

    def _role(self, role):
        if not self.is_alive():
            raise EngineError("the AZURE2 worker for this session has exited")
        worker = self._roles.get(role)
        if worker is None or not worker.is_alive():
            worker = _Process(*self._args, role, self._prepare_threads)
            self._roles[role] = worker
        return worker

    # -- calls ----------------------------------------------------------------

    def calculate_data(self, params):
        """Cross sections and S-factors on the data segments: ``(mu, mu_sfactor)``."""
        return self._main.call("calculate", params)

    def calculate_extrapolations(self, params):
        """``(energies, angles, mu, mu_sfactor)`` on the extrapolation grids."""
        return self._role("extrap").call("calculate", params)

    def calculate_fine(self, params):
        """``(index, energies, mu, mu_sfactor, angles, axes)``: the model on its
        extended grid per distinct calculation (``Models._calculate_fine``)."""
        return self._role("fine").call("calculate", params)

    def calculate_grid(self, params):
        """The extrapolations' energy × angle grids (``Models._calculate_grid``)."""
        return self._role("grid").call("calculate", params)

    def prepare(self, step):
        """Build one model ahead of need: ``"fine"``, ``"extrap"`` or
        ``"grid"`` (``"data"`` is built already).  Calculates nothing."""
        if step not in ROLES:
            raise ValueError(f"unknown preparation step: {step}")
        worker = self._main if step == "data" else self._role(step)
        return worker.call("prepare", [])

    def fine_ready(self) -> bool:
        """Has the fine-grid model been built (so a calculation is cheap)?"""
        worker = self._roles.get("fine")
        if worker is None or not worker.is_alive():
            return False
        return bool(worker.call("ready", []))

    def has_role(self, role) -> bool:
        """Is ``role``'s worker running?"""
        if role == "data":
            return self.is_alive()
        worker = self._roles.get(role)
        return worker is not None and worker.is_alive()

    def close_role(self, role):
        """Stop one derived model's worker (the next call starts it again);
        the caller holds that role's lock."""
        if role == "data":
            raise ValueError("the data model is the session; close the engine")
        worker = self._roles.pop(role, None)
        if worker is not None:
            worker.close()

    def pids(self):
        """``{role: pid}`` of the running workers."""
        out = {"data": self._main.pid}
        for role, worker in list(self._roles.items()):
            if worker.pid is not None:
                out[role] = worker.pid
        return out

    # -- lifecycle ------------------------------------------------------------

    def is_alive(self) -> bool:
        return self._main.is_alive()

    def close(self):
        """Stop every worker of the session."""
        for worker in [self._main, *list(self._roles.values())]:
            worker.close()

    @property
    def pid(self) -> Optional[int]:
        return self._main.pid
