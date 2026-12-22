"""The model on a fine, extended energy grid, for drawing.

AZURE2 evaluates the model in data mode only at the measured energies, so a
plot that joins those values draws straight lines across every gap in the data
(0.65-1.45 MeV for one ¹²C(p,p) set) and cuts through resonances between two
points, and stops where the data stop.  A session of the *extrapolations*
evaluates the model on any grid, so for drawing, each distinct calculation the
data measure -- same reaction, same observable, same angle; ⁷Be's data sets
share far fewer -- gets one extrapolation record on a grid that reaches beyond
the data (:func:`plan`):

* below the lowest measurement, to a third of it, and for a charged-particle
  reaction towards the astrophysical region (the Gamow peak at T₉ = 0.01),
  never below 10 keV nor below the threshold of a closed exit channel;
* 15% above the highest;
* log-spaced over all of it, uniform over the data's own range, and refined
  around every resonance of the level scheme (at the shipped parameters), so
  a narrow one is neither missed nor cut.

The model file is left as it is.  A derived copy is written with only the
``<extrapolations>`` section replaced and with its own output directory, so
neither the evaluation's extrapolations nor its cached external-capture
integrals are touched; the levels, and so the R-matrix part of the free
parameter vector, are unchanged, which is what lets the same parameters drive
both models.  The integrals of the derived grid are computed once (per deploy):
AZURE2 signs them with the energies and inputs they belong to, and calculates
them again only when those change.

What cannot be matched is skipped rather than approximated, and the page then
draws the model at the data points as before:

* phase shifts, Legendre coefficients and sums of reactions;
* a differential segment whose points are at several angles (the curve is not
  a function of energy alone);
* a segment that spans no energy range and no angle range either.

An angular distribution (one energy, several angles) is drawn on an angle grid
instead.

AZURE2 can also fold data segments with the target thickness, the beam's
energy spread or the detector's angular attenuation, which these curves are
not; the serializer compares the two models at the data energies
(:func:`agrees`) and keeps the curve only for the segments where they agree --
beyond the data there is nothing to compare, and the extension goes with the
part that agrees.
"""

import math
import os
import re
import tempfile
from typing import Dict, List, Optional, Tuple

from app import project as project_module

# The observables drawn on a grid, and those of them at an angle.
_DRAWN = ("angle-integrated", "total-capture", "differential", "differential-cm",
          "analyzing-power", "ratio")
_AT_ANGLE = ("differential", "differential-cm", "analyzing-power")

# The extended energy grid of one calculation (see plan and energy_pieces).
LOG_POINTS = 240        # log-spaced, over the whole extended range
DATA_POINTS = 160       # uniform, over the data's own range
PIECE_RATIO = 2.0       # the log grid as uniform pieces of this energy ratio
EXTEND_BELOW = 3.0      # down to the lowest measurement / this ...
EXTEND_ABOVE = 1.15     # ... and up to the highest × this
# Around a resonance (E_R, Γ): pieces of half-width × Γ and step × Γ.
RESONANCE_PIECES = ((5.0, 1.0), (1.5, 0.25), (0.5, 1 / 12))
ASTRO_T9 = 0.01         # charged-particle reactions: down to this Gamow peak
FLOOR = 0.010           # MeV c.m.: never below (a neutron: FLOOR_NEUTRAL)
FLOOR_NEUTRAL = 0.001
# An angular distribution is drawn on a grid of about this many angles.
ANGLES = 180


def _same(values, tolerance=1e-4) -> bool:
    lo, hi = min(values), max(values)
    return hi - lo <= tolerance * max(abs(hi), 1.0)


def model_pairs(azr_path) -> Dict[int, dict]:
    """Per pair key, what the extended grid needs to know of it: charges,
    masses, its threshold (an excitation energy of the compound nucleus) and
    whether it is a photon pair."""
    return {p.key: {"Z1": p.light[0], "Z2": p.heavy[0],
                    "M1": p.light_mass, "M2": p.heavy_mass,
                    "threshold": p.threshold, "photon": p.kind != 0}
            for p in project_module.read(azr_path).pairs}


def model_levels(azr_path) -> List[Tuple[float, float]]:
    """``(E_x, Γ)`` in MeV of every active level, at the shipped parameters.

    Γ is the sum of the level's partial widths (eV in the file): photon
    channels, and particle channels the level lies above (below a pair's
    threshold the stored value is an ANC, not a width).
    """
    pairs = model_pairs(azr_path)
    project = project_module.read(azr_path)
    if not project.physical:
        return []  # eigenenergies and amplitudes: no resonance to refine around
    out = []
    for level in project.levels:
        if not level.active:
            continue
        width = 0.0
        for c in level.channels:
            pair = pairs.get(c.pair)
            if pair is None or c.amplitude:
                continue
            if pair["photon"] or level.energy >= pair["threshold"]:
                width += abs(c.width)
        out.append((level.energy, width * 1e-6))
    return out


def _lab_factor(pair) -> float:
    """E_cm / E_lab for the entrance pair (light particle on the heavy one at
    rest), as AZURE2 converts a segment's laboratory energies."""
    try:
        m1, m2 = float(pair["M1"]), float(pair["M2"])
        if m1 > 0 and m2 > 0:
            return m2 / (m1 + m2)
    except (KeyError, TypeError, ValueError):
        pass
    return 1.0


def gamow_peak(pair, T9) -> float:
    """The Gamow peak (MeV) of a charged pair at temperature ``T9``."""
    m1, m2 = float(pair["M1"]), float(pair["M2"])
    mu = m1 * m2 / (m1 + m2)
    return 0.122 * (pair["Z1"] ** 2 * pair["Z2"] ** 2 * mu * T9 ** 2) ** (1 / 3)


def extended_range(entrance, exit_, lo, hi, pairs, lab_angle=False) -> Tuple[float, float]:
    """The c.m. energy range one calculation is drawn over, beyond the data's
    own ``[lo, hi]``.

    Up to ``EXTEND_ABOVE`` × the highest measurement.  Down to a third of the
    lowest, and for a charged-particle capture or reaction further, to the
    Gamow peak at T₉ = 0.01 (the astrophysical region, where the model is
    used); never below ``FLOOR`` (10 keV; 1 keV for a neutron) nor, for an
    exit channel that opens above the entrance (Q < 0), below its threshold
    -- nor, measured at a laboratory angle (``lab_angle``), below the data.
    """
    pin = pairs.get(entrance) or {}
    charged = bool(pin) and pin.get("Z1", 0) * pin.get("Z2", 0) > 0
    reaction = exit_ != entrance
    floor = FLOOR if charged or not pin else FLOOR_NEUTRAL
    e_lo = lo / EXTEND_BELOW
    if charged and reaction:
        try:
            e_lo = min(e_lo, gamow_peak(pin, ASTRO_T9))
        except (KeyError, TypeError, ValueError, ZeroDivisionError):
            pass
    e_lo = max(e_lo, floor)
    pout = pairs.get(exit_)
    if pin and pout and not pout.get("photon") and reaction:
        opens = pout["threshold"] - pin["threshold"]
        if opens > 0:
            e_lo = max(e_lo, opens + max(1e-3, 2e-3 * opens))
            if lab_angle:
                # Near the threshold of an endothermic reaction the ejectile
                # is thrown forward: a laboratory angle the data were taken
                # at is not reachable below them.
                e_lo = lo
    return min(e_lo, lo), hi * EXTEND_ABOVE


def energy_pieces(lo, hi, e_lo, e_hi, resonances) -> List[Tuple[float, float, float]]:
    """The extended grid of one calculation as uniform pieces ``(start, stop,
    step)`` in c.m. MeV -- AZURE2 grids are uniform -- to be calculated
    separately and joined:

    * a logarithmic base over ``[e_lo, e_hi]`` (``LOG_POINTS``), as pieces of
      ratio ``PIECE_RATIO`` with a uniform step each;
    * ``DATA_POINTS`` uniform points over the data's own range (the grid the
      plots drew before the extension);
    * around every resonance ``(E_R, Γ)`` inside the range, nested pieces at
      ±5Γ, ±1.5Γ and ±Γ/2 with steps Γ, Γ/4 and Γ/12 (``RESONANCE_PIECES``,
      ~35 points, densest at the peak), so a narrow resonance is neither
      missed nor cut -- each only where it is finer than the grid already
      there.
    """
    out = []
    ratio = e_hi / e_lo if e_lo > 0 else 1.0
    if ratio > 1:
        k = max(1, math.ceil(math.log(ratio) / math.log(PIECE_RATIO)))
        n = max(4, math.ceil(LOG_POINTS / k))
        for i in range(k):
            a = e_lo * ratio ** (i / k)
            b = e_lo * ratio ** ((i + 1) / k)
            out.append((a, b, (b - a) / n))
    if hi > lo:
        out.append((lo, hi, (hi - lo) / DATA_POINTS))
    base = list(out)

    def spacing(energy):
        """The base grid's step at ``energy``."""
        steps = [step for a, b, step in base if a <= energy <= b]
        return min(steps) if steps else math.inf

    for e_r, width in resonances:
        if not (e_lo < e_r < e_hi) or width <= 0 or width > e_r:
            continue
        # A width the grid's digits cannot resolve is drawn as one this wide.
        width = max(width, 2e-6 * e_r)
        local = spacing(e_r)
        for half, step in RESONANCE_PIECES:
            half, step = half * width, step * width
            # Only where it is finer than the grid already there: a broad
            # resonance needs nothing added.
            if step >= 0.7 * local:
                continue
            a, b = max(e_lo, e_r - half), min(e_hi, e_r + half)
            if b - a > step / 2:
                out.append((a, b, step))
    return out


def grid_points(pieces) -> List[float]:
    """The energies of :func:`energy_pieces`' pieces, joined and sorted, a
    point two pieces share kept once."""
    points = sorted(a + i * step for a, b, step in pieces
                    for i in range(int((b - a) / step + 0.5) + 1))
    out = []
    for x in points:
        if not out or x - out[-1] > 1e-9 * max(abs(x), 1e-12):
            out.append(x)
    return out


# -- extrapolation records ------------------------------------------------------

def record(name, source, energies, angles=None) -> str:
    """An extrapolation record of ``source``'s observable (a data set or an
    extrapolation of the evaluation) on another grid.

    An S-factor is asked for as the cross section it is made from: the
    engine gives the conversion with it, and the page draws both.
    """
    quantity, unit = source.quantity, source.fields.get("unit")
    if quantity == "sfactor":
        quantity, unit = "sigma", "b"
    lines = [f"extrapolation {name}", f"    reaction       {source.reaction}",
             f"    quantity       {quantity}", f"    unit           {unit}",
             f"    energies       {energies}"]
    if angles:
        lines.append(f"    angles         {angles}")
    # Which pairs a reaction label names, and an extrapolation's own folding.
    kept = ["entrance_pair", "exit_pair", "multipole"]
    if isinstance(source, project_module.Extrapolation):
        kept += ["target", "beam", "detector", "quadrature", "orders", "expansion",
                 "J", "l", "s", "operator"]
    lines += [f"    {key:<14} {source.fields[key]}" for key in kept if key in source.fields]
    return "\n".join(lines) + "\n"


def listed(values, unit, frame) -> str:
    """A grid field listing ``values``."""
    return f"list {' '.join(f'{v:.10g}' for v in values)} {unit} {frame}"


def _write_model(azr_path, workdir, name, records) -> str:
    """``workdir/name``: the evaluation with ``records`` as its only
    extrapolations and its own output and checks directories there (absolute:
    the model runs with the evaluation's directory as its base, so its data
    files resolve as before)."""
    with open(azr_path, encoding="utf-8", errors="surrogateescape") as f:
        text = f.read()
    block = "<extrapolations>\n" + "\n".join(records) + "</extrapolations>"
    text, n = re.subn(r"^<extrapolations>.*?^</extrapolations>", lambda _: block, text,
                      flags=re.S | re.M)
    if n == 0:
        text = text.replace("</data>\n", "</data>\n" + block + "\n", 1)
    # An extrapolation has no use for the data's covariances (⁷Be's take
    # seconds to read).
    text = re.sub(r"^\s+covariance\s.*\n", "", text, flags=re.M)
    directories = []
    for kind in ("output", "checks"):
        directory = os.path.join(workdir, kind) + os.sep
        os.makedirs(directory, exist_ok=True)
        directories.append(directory)
    text = with_directories(text, *directories)
    path = os.path.join(workdir, name)
    fd, tmp = tempfile.mkstemp(dir=workdir, prefix=".fine-", suffix=".azr")
    with os.fdopen(fd, "w", encoding="utf-8", errors="surrogateescape") as f:
        f.write(text)
    os.replace(tmp, path)
    return path


def with_directories(text, output, checks) -> str:
    """``text`` (an .azr file) writing its output and checks to the given
    absolute directories."""
    config = re.search(r"<config>\n(.*?)</config>", text, flags=re.S)
    if config is None:
        raise ValueError("the .azr file has no <config> block")
    rows = config.group(1).split("\n")
    # Row 1: output directory, row 2: checks directory (after the A-matrix flag).
    for row, value in ((1, output), (2, checks)):
        comment = rows[row][rows[row].find("#"):] if "#" in rows[row] else ""
        rows[row] = f"{value:<100}{comment}"
    return text[:config.start(1)] + "\n".join(rows) + text[config.end(1):]


# -- the curves behind the data ---------------------------------------------------

def plan(azr_path, cwd):
    """The calculations that draw the data segments, and which one draws which.

    Returns ``(calcs, index)``.  ``index[i]`` is the calculation drawing data
    segment ``i`` (shared by every segment measuring the same curve), or
    ``None`` where the segment cannot be drawn on a grid.  ``calcs[j]`` is
    ``{"axis": ..., "record": <the extrapolation record>, "energies": [...]}``.

    * An excitation function (points at one angle, several energies) gets the
      extended energy grid of :func:`energy_pieces` at that angle, over the
      range of :func:`extended_range` around every dataset sharing it.
    * An angular distribution (one energy, several angles) gets an angle grid
      at that energy -- it is plotted against the angle.
    """
    pairs = model_pairs(azr_path)
    levels = model_levels(azr_path)

    groups = {}             # key -> {"segment": ..., "lo": ..., ...}
    index = []
    for segment in project_module.read(azr_path).datasets:
        points = (project_module.data_rows(cwd, segment)
                  if segment.observable in _DRAWN else [])
        if len(points) < 2:
            index.append(None)
            continue
        factor = _lab_factor(pairs.get(segment.entrance_key) or {})
        # Laboratory energies, whatever the file's own frame.
        to_lab = 1 / factor if segment.energy_column.frame == "cm" else 1.0
        energies = [e * to_lab for _, e, _ in points]
        angles = [a for _, _, a in points]
        lo, hi = min(energies), max(energies)
        same = ("sigma" if segment.quantity == "sfactor" else segment.quantity,
                segment.reaction, segment.observable)
        at_angle = segment.observable in _AT_ANGLE
        if at_angle and _same(energies) and not _same(angles, 1e-3):
            energy = sum(energies) / len(energies)
            key = ("angle", *same, round(energy, 6))
            g = groups.setdefault(key, {"segment": segment, "energy": energy,
                                        "lo": min(angles), "hi": max(angles)})
            g["lo"], g["hi"] = min(g["lo"], min(angles)), max(g["hi"], max(angles))
            index.append(key)
            continue
        if (hi - lo <= 1e-6 * max(abs(hi), 1.0)
                or (at_angle and len({round(a, 3) for a in angles}) != 1)):
            index.append(None)
            continue
        angle = angles[0] if at_angle else None
        key = ("energy", *same, None if angle is None else round(angle, 2))
        g = groups.setdefault(key, {"segment": segment, "angle": angle, "lo": lo, "hi": hi})
        g["lo"], g["hi"] = min(g["lo"], lo), max(g["hi"], hi)
        index.append(key)

    calcs, number = [], {}
    for key, g in groups.items():
        segment, name = g["segment"], f"c{len(calcs) + 1}"
        frame = segment.angle_column.frame if segment.angle_column else "lab"
        number[key] = len(calcs)
        if key[0] == "angle":
            step = float(f"{max((g['hi'] - g['lo']) / ANGLES, 0.1):.3g}")
            n = int(math.ceil((g["hi"] - g["lo"]) / step - 1e-9))
            angles = [min(g["lo"] + i * step, g["hi"]) for i in range(n + 1)]
            calcs.append({"axis": "angle", "energies": [g["energy"]], "record": record(
                name, segment, listed([g["energy"]], "MeV", "lab"),
                listed(angles, "deg", frame))})
            continue
        entrance, exit_ = segment.entrance_key, segment.exit_key
        pair = pairs.get(entrance) or {}
        factor = _lab_factor(pair)
        lo, hi = g["lo"] * factor, g["hi"] * factor        # c.m.
        e_lo, e_hi = extended_range(entrance, exit_, lo, hi, pairs,
                                    lab_angle=g["angle"] is not None and frame == "lab")
        threshold = pair.get("threshold")
        resonances = ([(ex - threshold, width) for ex, width in levels]
                      if threshold is not None else [])
        energies = [e / factor for e in
                    grid_points(energy_pieces(lo, hi, e_lo, e_hi, resonances))]
        calcs.append({"axis": "energy", "energies": energies, "record": record(
            name, segment, listed(energies, "MeV", "lab"),
            None if g["angle"] is None else listed([g["angle"]], "deg", frame))})
    return calcs, [None if key is None else number[key] for key in index]


def derived_model(azr_path, cwd, workdir):
    """Write the derived model into ``workdir``: ``(path, calcs, index)``
    (:func:`plan`), extrapolation ``j`` of the file being ``calcs[j]``.  The
    path is ``None`` when no segment can be drawn on a grid."""
    calcs, index = plan(azr_path, cwd)
    if not calcs:
        return None, [], index
    path = _write_model(azr_path, workdir, "fine.azr", [c["record"] for c in calcs])
    return path, calcs, index


# -- the extrapolations' derived models -----------------------------------------

# Energy × angle grids (a differential record over a range of energies *and*
# angles: ⁷Be's ⁶Li(p,α) at 2.8-6 MeV × 0-180°, 58,101 points) are not
# calculated with the other extrapolations: they were three quarters of ⁷Be's
# extrapolation points and most of its time and payload.  They are calculated
# on request (:func:`grid_model`) as a few representative angles and as a
# coarse energy × angle map.
GRID_ANGLES = (20.0, 45.0, 70.0, 90.0, 110.0, 135.0, 160.0)
MAP_ANGLE_STEP = 5.0     # degrees
MAP_ENERGIES = 61        # energies per map row

# A total capture shipped on a short grid (²²Ne(p,γ): 1-100 keV, 10 points,
# while its partial captures run to 3 MeV) is drawn on a longer one: log-
# spaced from ``CAPTURE_LOG_FROM`` (c.m. MeV) up to the partials' maximum,
# plus the partials' own uniform grid -- the shipped points are kept.
CAPTURE_LOG_FROM = 0.030
CAPTURE_LOG_PER_PIECE = 24


def is_grid(extrapolation) -> bool:
    """A differential extrapolation over a range of energies and of angles."""
    return (extrapolation.observable in _AT_ANGLE and extrapolation.angles is not None
            and extrapolation.energies.n > 1 and extrapolation.angles.n > 1)


def _capture_extension(total, tests, lab_factor, photons) -> List[float]:
    """Extra energies (MeV, in the record's own frame) for a total capture
    that stops well below the partial captures of its entrance pair (records
    to a photon pair in ``photons``); ``[]`` when it does not."""
    if total.observable != "total-capture":
        return []
    lo, hi, frame = total.energies.lo, total.energies.hi, total.energies.frame
    siblings = [u for u in tests if u is not total and u.entrance_key == total.entrance_key
                and u.exit_key in photons and u.observable == "angle-integrated"
                and u.energies.frame == frame and u.energies.hi > u.energies.lo]
    top = max((u.energies.hi for u in siblings), default=0.0)
    if top < 2 * hi:
        return []
    step = min(u.energies.step for u in siblings if u.energies.hi == top)
    pieces = []
    start = max(lo, CAPTURE_LOG_FROM / (lab_factor if frame == "lab" else 1.0))
    if top > start:
        k = max(1, math.ceil(math.log(top / start) / math.log(PIECE_RATIO)))
        for i in range(k):
            a = start * (top / start) ** (i / k)
            b = start * (top / start) ** ((i + 1) / k)
            pieces.append((a, b, (b - a) / CAPTURE_LOG_PER_PIECE))
    if step > 0:
        pieces.append((hi, top, step))
    return [x for x in grid_points(pieces) if x <= top * (1 + 1e-9)]


def extrap_model(azr_path, workdir):
    """The evaluation's active extrapolations, the numbers at the shipped grid
    points unchanged:

    * a total capture shipped on a much shorter grid than the other captures
      of its entrance pair is carried up to theirs (:func:`_capture_extension`);
    * an energy × angle grid (:func:`is_grid`) is left out: it is calculated
      on request by :func:`grid_model`.

    Returns ``(path, plan)``: ``plan[j]`` is the derived record of the
    ``j``-th *active* extrapolation, or ``None`` for a grid left out.
    """
    tests = [t for t in project_module.read(azr_path).extrapolations if t.active]
    pairs = model_pairs(azr_path)
    photons = {key for key, pair in pairs.items() if pair["photon"]}
    records, planned = [], []
    for t in tests:
        if is_grid(t):
            planned.append(None)
            continue
        energies = t.fields["energies"]
        extra = _capture_extension(t, tests, _lab_factor(pairs.get(t.entrance_key) or {}),
                                   photons)
        if extra:
            joined = grid_points([(x, x, 1.0) for x in t.energies.points() + extra])
            energies = listed(joined, "MeV", t.energies.frame)
        planned.append(len(records))
        records.append(record(f"x{len(records) + 1}", t, energies, t.fields.get("angles")))
    if not records:
        return None, planned
    return _write_model(azr_path, workdir, "extrap.azr", records), planned


def grid_angles(lo, hi) -> List[float]:
    """The representative angles of a grid over ``[lo, hi]`` degrees."""
    inside = [a for a in GRID_ANGLES if lo <= a <= hi]
    if len(inside) >= 3:
        return inside
    return sorted({lo, (lo + hi) / 2, hi})


def map_angles(lo, hi) -> List[float]:
    n = max(1, int(math.floor((hi - lo) / MAP_ANGLE_STEP + 1e-9)))
    return [lo + i * (hi - lo) / n for i in range(n + 1)]


def grid_model(azr_path, workdir):
    """The energy × angle grids of the extrapolations (:func:`is_grid`),
    each as one record per representative angle (:func:`grid_angles`, at the
    shipped energies) and one per map angle (:func:`map_angles`, every
    ``MAP_ANGLE_STEP`` degrees, ``MAP_ENERGIES`` energies).

    Returns ``(path, plan)``: ``plan[j]`` for the ``j``-th active
    extrapolation is ``None`` (not a grid) or ``{"angles": [(angle, slot),
    ...], "map": [(angle, slot), ...]}``.
    """
    records, planned = [], []
    for t in project_module.read(azr_path).extrapolations:
        if not t.active:
            continue
        if not is_grid(t):
            planned.append(None)
            continue
        e, a = t.energies, t.angles
        n = min(e.n, MAP_ENERGIES)
        coarse = listed([e.lo + i * (e.hi - e.lo) / (n - 1) for i in range(n)],
                        "MeV", e.frame)
        entry = {"angles": [], "map": []}
        for view, angles, energies in (("angles", grid_angles(a.lo, a.hi), t.fields["energies"]),
                                       ("map", map_angles(a.lo, a.hi), coarse)):
            for angle in angles:
                entry[view].append((angle, len(records)))
                records.append(record(f"g{len(records) + 1}", t, energies,
                                      listed([angle], "deg", a.frame)))
        planned.append(entry)
    if not records:
        return None, planned
    return _write_model(azr_path, workdir, "grid.azr", records), planned


class building:
    """An exclusive lock on ``workdir`` while a derived model initializes.

    Two sessions of one evaluation would otherwise compute (and write) the
    same external-capture integrals at once; the second now waits and then
    reads them.  Where file locks do not exist (the in-browser build, which
    runs one request at a time anyway) it does nothing.
    """

    def __init__(self, workdir):
        self.path = os.path.join(workdir, ".lock")
        self.file = None

    def __enter__(self):
        try:
            import fcntl
            self.file = open(self.path, "w")
            fcntl.flock(self.file, fcntl.LOCK_EX)
        except (ImportError, OSError):
            self.file = None
        return self

    def __exit__(self, *exc):
        if self.file is not None:
            try:
                import fcntl
                fcntl.flock(self.file, fcntl.LOCK_UN)
            finally:
                self.file.close()
        return False


def workdir_for(cwd, name="fine") -> str:
    """Where a derived model and its integrals live.

    Next to the evaluation when that directory is writable, so the
    external-capture integrals of the derived grid are computed once per
    deploy; otherwise a private temporary directory.
    """
    preferred = os.path.join(cwd, name)
    try:
        os.makedirs(preferred, exist_ok=True)
        probe = os.path.join(preferred, ".probe")
        with open(probe, "w"):
            pass
        os.remove(probe)
        return preferred
    except OSError:
        return tempfile.mkdtemp(prefix=f"azure2-{name}-")


# -- joining the fine curve onto the data segments -------------------------------

def _interp(xs, ys, x):
    """Linear interpolation on a sorted grid; None outside it."""
    if not xs or x < xs[0] or x > xs[-1]:
        return None
    lo, hi = 0, len(xs) - 1
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if xs[mid] <= x:
            lo = mid
        else:
            hi = mid
    if xs[hi] == xs[lo]:
        return ys[lo]
    t = (x - xs[lo]) / (xs[hi] - xs[lo])
    if ys[lo] is None or ys[hi] is None:
        return None
    return ys[lo] + t * (ys[hi] - ys[lo])


def agrees(grid_x, grid_y, at_x, at_y, tolerance=0.01) -> bool:
    """Does the fine curve reproduce the model at the data energies?

    The median relative difference over the points is used, so a narrow
    resonance between two grid points (where linear interpolation is poor) does
    not reject a curve that is right everywhere else, while a systematic
    difference -- a segment AZURE2 folds with the target or the detector -- does.
    """
    diffs = []
    for x, y in zip(at_x, at_y):
        if x is None or y is None or not math.isfinite(y) or y == 0:
            continue
        g = _interp(grid_x, grid_y, x)
        if g is None or not math.isfinite(g):
            continue
        diffs.append(abs(g - y) / abs(y))
    if not diffs:
        return False
    diffs.sort()
    return diffs[len(diffs) // 2] < tolerance


def merge(grid_x, grid_y, at_x, at_y):
    """The fine grid with the model's exact values at the data energies
    merged in, sorted by energy: the curve then passes through every value the
    χ² is computed from, and is smooth in between."""
    points = {}
    for x, y in zip(grid_x, grid_y):
        if x is not None and y is not None and math.isfinite(y):
            points[x] = y
    for x, y in zip(at_x, at_y):
        if x is not None and y is not None and math.isfinite(y):
            points[x] = y
    xs = sorted(points)
    return xs, [points[x] for x in xs]
