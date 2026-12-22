"""What an evaluation's ``.azr`` file says, read without running AZURE2.

The evaluations are AZURE2 *format 3* projects: named records (``dataset
gyurky``, ``extrapolation x1``) of ``key value`` lines, read here through
``pyazr.Project``, which is the engine's own parser.  Everything the site needs
of a data set or an extrapolation -- which channels, which observable, its
windows, normalisation, grid -- is turned into the two plain classes below, so
the labels, the derived models (:mod:`app.fine`), the serializers and the
checks share one reading of the file.

The observable names are the site's own vocabulary (the frontend's too):
``angle-integrated``, ``differential`` (laboratory angle), ``differential-cm``,
``total-capture``, ``analyzing-power``, ``phase-shift``, ``legendre``,
``ratio``, ``sum``.  A ratio or a sum of two reactions is ``composite``: its
channels are those of its first term.
"""

import os
import re
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

# The unit of an energy in MeV, of an angle in degrees.
_ENERGY = {"MeV": 1.0, "keV": 1e-3, "eV": 1e-6}
_ANGLE = {"deg": 1.0, "rad": 57.29577951308232}


@dataclass(frozen=True)
class Column:
    """One column of a data file: its role, frame and factor to MeV/degrees."""

    index: int
    frame: str
    factor: float


@dataclass(frozen=True)
class Grid:
    """An extrapolation's energies (MeV) or angles (degrees)."""

    lo: float
    hi: float
    step: float                 # 0 for a single value or an uneven list
    values: Tuple[float, ...]   # every value of a list; () for a range
    frame: str                  # "lab" or "cm"

    @property
    def n(self) -> int:
        if self.values:
            return len(self.values)
        if self.step <= 0 or self.hi <= self.lo:
            return 1
        return int((self.hi - self.lo) / self.step + 1e-9) + 1

    def points(self) -> List[float]:
        return list(self.values) or [self.lo + i * self.step for i in range(self.n)]


@dataclass(frozen=True)
class Record:
    """What a data set and an extrapolation have in common."""

    index: int                  # position in the file, from 0
    name: str
    active: bool
    entrance_key: int
    exit_key: int               # -1: capture summed over every capture pair
    observable: str
    quantity: str               # the file's word: sigma, dsigma_domega, sfactor, ...
    composite: bool
    reaction: str               # as written: "4He(h,g)7Be[0.4291]"
    fields: Dict[str, str]      # every field of the record, as written

    @property
    def key(self) -> int:
        return self.index + 1

    @property
    def is_angle_integrated(self) -> bool:
        return self.observable in ("angle-integrated", "total-capture")


@dataclass(frozen=True)
class Dataset(Record):
    data_file: str
    covariance: Optional[str]   # the covariance file its points share
    energy_min: float           # the window, in the frame of the energy column
    energy_max: float
    angle_min: float
    angle_max: float
    energy_column: Optional[Column]
    angle_column: Optional[Column]
    norm: float                 # the fitted (or fixed) normalisation
    norm_nominal: float         # the centre of its prior
    norm_error: float           # the prior's width, per cent of the centre (0: none)
    vary_norm: bool
    energy_shift: float         # MeV, laboratory


@dataclass(frozen=True)
class Extrapolation(Record):
    energies: Grid
    angles: Optional[Grid]


@dataclass(frozen=True)
class Project:
    datasets: List[Dataset]
    extrapolations: List[Extrapolation]
    pairs: list                 # pyazr ProjectPair, by key
    levels: list
    # False: the levels hold formal parameters (eigenenergies and reduced width
    # amplitudes, sqrt(MeV)), <config> transform=0.
    physical: bool = True


# -- the values of a record's fields -------------------------------------------

def _number(text, default=0.0) -> float:
    try:
        return float(text)
    except (TypeError, ValueError):
        return default


def _nuisance(text) -> Tuple[float, bool, float, float]:
    """``(value, varied, prior centre, prior width in per cent)`` of
    ``<value> [unit] fixed|fit [prior <centre> <width>[%]]``."""
    words = (text or "").split()
    value = _number(words[0], 1.0) if words else 1.0
    varied = "fit" in words
    centre, width = value, 0.0
    if "prior" in words:
        at = words.index("prior")
        centre = _number(words[at + 1], value)
        if words[at + 2].endswith("%"):
            width = _number(words[at + 2][:-1])
        elif centre:
            width = 100.0 * _number(words[at + 2]) / abs(centre)
    return value, varied, centre, width


def _window(text, units) -> Tuple[float, float]:
    words = (text or "").split()
    if len(words) < 3:
        return float("-inf"), float("inf")
    factor = units.get(words[2], 1.0)
    return float(words[0]) * factor, float(words[1]) * factor


def _columns(text) -> Tuple[Optional[Column], Optional[Column]]:
    """The energy and the angle column of ``E_lab[MeV] theta_cm[deg] value error``."""
    energy = angle = None
    for i, word in enumerate((text or "").split()):
        match = re.match(r"^(E|theta)_(lab|cm)\[(\w+)\]$", word)
        if not match:
            continue
        kind, frame, unit = match.groups()
        if kind == "E" and unit in _ENERGY:
            energy = Column(i, frame, _ENERGY[unit])
        elif kind == "theta" and unit in _ANGLE:
            angle = Column(i, frame, _ANGLE[unit])
    return energy, angle


def _grid(text, directory, units) -> Optional[Grid]:
    """A grid field: ``range lo hi MeV lab step s``, ``... points n [log]``,
    ``list v ... MeV lab`` or ``file <path> MeV lab``."""
    words = (text or "").split()
    if not words or words[0] == "none":
        return None
    kind = words[0]
    if kind == "range":
        factor = units.get(words[3], 1.0)
        lo, hi = float(words[1]) * factor, float(words[2]) * factor
        if words[5] == "step":
            return Grid(lo, hi, float(words[6]) * factor, (), words[4])
        n = int(words[6])
        if "log" in words and n > 1:
            values = tuple(lo * (hi / lo) ** (i / (n - 1)) for i in range(n))
            return Grid(lo, hi, 0.0, values, words[4])
        return Grid(lo, hi, (hi - lo) / (n - 1) if n > 1 else 0.0, (), words[4])
    if kind == "file":
        path = words[1].strip('"')
        with open(os.path.join(directory, path), encoding="utf-8") as f:
            raw = [line.split("#")[0].split() for line in f]
        values = [float(row[0]) for row in raw if row]
    elif kind == "list":
        values = [float(v) for v in words[1:-2]]
    else:                       # adaptive: the engine chooses the points
        factor = units.get(words[3], 1.0)
        return Grid(float(words[1]) * factor, float(words[2]) * factor, 0.0, (), words[4])
    factor = units.get(words[-2], 1.0)
    values = tuple(v * factor for v in values)
    return Grid(min(values), max(values), 0.0, values, words[-1])


def _observable(quantity, exit_key, frame, reaction) -> str:
    if " / " in reaction:
        return "ratio"
    if " + " in reaction:
        return "sum"
    if quantity == "dsigma_domega":
        return "differential-cm" if frame == "cm" else "differential"
    if quantity in ("sigma", "sfactor", "sigma_total"):
        return "total-capture" if exit_key == -1 else "angle-integrated"
    return {"analyzing_power": "analyzing-power",
            "phase_shift": "phase-shift"}.get(quantity, quantity.replace("_", "-"))


# -- the project ---------------------------------------------------------------

def _reactions(project) -> Dict[str, Tuple[int, int]]:
    """Reaction label -> ``(entrance key, exit key)``, -1 for ``[total]``."""
    out = {}
    pairs = project.pairs()
    for a in pairs:
        if a.kind != 0:
            continue
        for b in [*(p.key for p in pairs), -1]:
            try:
                out.setdefault(project.reaction(a.key, b), (a.key, b))
            except (ValueError, KeyError, RuntimeError):
                continue
    return out


_READ = {}


def read(azr_path) -> Project:
    """The project at ``azr_path``, parsed once while the file is unchanged.

    Raises ``ValueError`` when AZURE2 cannot read it."""
    st = os.stat(azr_path)
    stamp = (st.st_mtime_ns, st.st_size)
    hit = _READ.get(azr_path)
    if hit is None or hit[0] != stamp:
        hit = _READ[azr_path] = (stamp, _read(azr_path))
    return hit[1]


def _read(azr_path) -> Project:
    import pyazr

    with open(azr_path, encoding="utf-8", errors="replace") as f:
        text = f.read()
        if not re.search(r"^format\s*=\s*3\s*$", text, re.M):
            raise ValueError(f"{os.path.basename(azr_path)} is not a format-3 AZURE2 "
                             "project; convert it with pyazr.convert_azr "
                             "(make add-evaluation does)")
    directory = os.path.dirname(os.path.abspath(azr_path))
    project = pyazr.Project.open(azr_path)
    channels = _reactions(project)
    # One look at each record: every access parses the record table again.
    records = {name: (r.record_kind, dict(r.fields))
               for name, r in project.records().items()}

    def keys(record):
        first = re.split(r" [/+] ", record["reaction"])[0].strip()
        entrance, exit_ = channels.get(first, (0, 0))
        return (int(record.get("entrance_pair") or entrance),
                int(record.get("exit_pair") or exit_))

    def norm(text):
        _, shared = records.get((text or "").strip(), (None, None))
        return _nuisance(shared["value"] if shared is not None else text)

    def shift(record):
        terms = record.get("shift") or []
        for term in terms if isinstance(terms, list) else [terms]:
            words = term.split()
            if len(words) > 2 and words[0] == "offset":
                return float(words[1]) * _ENERGY.get(words[2], 1.0)
        return 0.0

    datasets, extrapolations = [], []
    for name, (kind, r) in records.items():
        if kind not in ("dataset", "extrapolation"):
            continue
        target = datasets if kind == "dataset" else extrapolations
        entrance, exit_ = keys(r)
        common = dict(index=len(target), name=name, active=r.get("active", "yes") != "no",
                      entrance_key=entrance, exit_key=exit_, quantity=r["quantity"],
                      reaction=r["reaction"], fields=r,
                      composite=bool(re.search(r" [/+] ", r["reaction"])))
        if kind == "dataset":
            energy, angle = _columns(r.get("columns"))
            e_lo, e_hi = _window(r.get("energy_window"), _ENERGY)
            a_lo, a_hi = _window(r.get("angle_window"), _ANGLE)
            if angle is None:
                a_lo, a_hi = 0.0, 0.0
            value, varied, centre, width = norm(r.get("norm"))
            target.append(Dataset(
                **common, data_file=r["file"], covariance=r.get("covariance"),
                observable=_observable(r["quantity"], exit_, angle and angle.frame,
                                       r["reaction"]),
                energy_min=e_lo, energy_max=e_hi, angle_min=a_lo, angle_max=a_hi,
                energy_column=energy, angle_column=angle, norm=value,
                norm_nominal=centre, norm_error=width, vary_norm=varied,
                energy_shift=shift(r)))
        else:
            angles = _grid(r.get("angles"), directory, _ANGLE)
            target.append(Extrapolation(
                **common, energies=_grid(r["energies"], directory, _ENERGY), angles=angles,
                observable=_observable(r["quantity"], exit_, angles and angles.frame,
                                       r["reaction"])))
    return Project(datasets=datasets, extrapolations=extrapolations,
                   pairs=project.pairs(), levels=project.levels(),
                   physical=not re.search(r"^transform\s*=\s*(0|false)\s*$", text, re.M))


def data_rows(cwd, dataset) -> List[Tuple[int, float, float]]:
    """``(row, energy, angle)`` of a data set's points, as its columns give
    them (MeV and degrees, in the columns' own frames), kept by its windows
    as AZURE2 keeps them.  ``row`` counts the file's data rows from 0."""
    energy, angle = dataset.energy_column, dataset.angle_column
    if energy is None:
        return []
    out, row = [], -1
    try:
        with open(os.path.join(cwd, dataset.data_file), encoding="utf-8",
                  errors="replace") as f:
            for line in f:
                words = line.split("#")[0].split()
                if not words:
                    continue
                row += 1
                try:
                    e = float(words[energy.index]) * energy.factor
                    a = float(words[angle.index]) * angle.factor if angle else 0.0
                except (ValueError, IndexError):
                    continue
                if (dataset.energy_min <= e <= dataset.energy_max
                        and dataset.angle_min <= a <= dataset.angle_max):
                    out.append((row, e, a))
    except OSError:
        pass
    return out
