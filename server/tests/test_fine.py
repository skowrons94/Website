"""The fine-grid model (app.fine): what is planned, and when it is trusted."""

import os

import pytest

from app import fine, project

HERE = os.path.dirname(os.path.abspath(__file__))
EVALUATIONS = os.path.join(HERE, "..", "evaluations")


def test_agrees_and_merge():
    grid_x = [0.0, 1.0, 2.0, 3.0]
    grid_y = [0.0, 1.0, 2.0, 3.0]
    assert fine.agrees(grid_x, grid_y, [0.5, 1.5, 2.5], [0.5, 1.5, 2.5])
    # A systematic difference (a folded segment) is refused.
    assert not fine.agrees(grid_x, grid_y, [0.5, 1.5, 2.5], [0.6, 1.8, 3.0])
    # Nothing to compare with: refused.
    assert not fine.agrees(grid_x, grid_y, [5.0], [5.0])
    xs, ys = fine.merge(grid_x, grid_y, [1.5], [9.0])
    assert xs == [0.0, 1.0, 1.5, 2.0, 3.0] and ys[2] == 9.0


def _azr(name):
    directory = os.path.join(EVALUATIONS, name)
    return directory, os.path.join(directory, f"{name}.azr")


def test_derived_model_21Na(tmp_path):
    pytest.importorskip("pyazr")
    directory, azr = _azr("21Na")
    path, calcs, index = fine.derived_model(azr, directory, str(tmp_path))
    datasets = project.read(azr).datasets
    assert len(index) == len(datasets)
    derived = project.read(path)
    assert len(derived.extrapolations) == len(calcs)
    # Lyons: differential, drawn at the one angle of its data points.
    i = next(d.index for d in datasets if d.name.startswith("lyons_dc0"))
    lyons = calcs[index[i]]
    assert lyons["axis"] == "energy"
    curve = derived.extrapolations[index[i]]
    angles = {round(a, 6) for _, _, a in project.data_rows(directory, datasets[i])}
    assert curve.angles.n == 1 and {round(curve.angles.lo, 6)} == angles
    assert curve.quantity == datasets[i].quantity and curve.reaction == datasets[i].reaction
    # Its own output directory; the data sets, and so the parameters, the same.
    assert str(tmp_path) in open(path).read()
    assert [d.name for d in derived.datasets] == [d.name for d in datasets]


def test_segments_of_one_calculation_share_it():
    """⁷Be: fewer distinct curves than data sets; two segments measuring the
    same thing get the same calculation, different angles different ones."""
    pytest.importorskip("pyazr")
    directory, azr = _azr("7Be")
    calcs, index = fine.plan(azr, directory)
    drawn = [j for j in index if j is not None]
    assert len(calcs) < len(drawn)
    assert sorted(set(drawn)) == list(range(len(calcs)))


def test_every_observable_of_7Be_is_drawn():
    """The ratios γ₁/γ₀ and the analysing powers have curves too, against the
    energy (measured at a few fixed angles), next to the angular
    distributions."""
    pytest.importorskip("pyazr")
    directory, azr = _azr("7Be")
    calcs, index = fine.plan(azr, directory)
    axes = {}
    for d, j in zip(project.read(azr).datasets, index):
        if j is not None:
            axes.setdefault(d.observable, set()).add(calcs[j]["axis"])
    assert axes["ratio"] == {"energy"}
    assert axes["analyzing-power"] == {"energy"}
    assert "angle" in axes["differential-cm"] | axes.get("differential", set())


def test_extended_grid_13N():
    """¹²C(p,γ): the grid covers the data, reaches down towards the Gamow
    peak (never below 10 keV) and 15% above, and is dense at the 0.42 MeV
    resonance."""
    pytest.importorskip("pyazr")
    directory, azr = _azr("13N")
    datasets = project.read(azr).datasets
    calcs, index = fine.plan(azr, directory)
    pairs = fine.model_pairs(azr)
    for d, j in zip(datasets, index):
        if d.observable != "angle-integrated" or j is None:
            continue
        pin = pairs[d.entrance_key]
        factor = pin["M2"] / (pin["M1"] + pin["M2"])
        energies = [e for _, e, _ in project.data_rows(directory, d)]
        lab = calcs[j]["energies"]
        assert lab[0] <= min(energies) and lab[-1] >= max(energies) * 1.14
        cm = [e * factor for e in lab]
        assert 0.0099 <= cm[0] <= min(energies) * factor / 2.9
        resonances = [(ex - pin["threshold"], g) for ex, g in fine.model_levels(azr)]
        e_r, width = min((r for r in resonances if 0.3 < r[0] < 0.5), key=lambda r: abs(r[0] - 0.42))
        assert len([e for e in cm if abs(e - e_r) <= width / 2]) >= 10


def test_extended_range_rules():
    pairs = {1: {"Z1": 2, "Z2": 2, "M1": 3.016, "M2": 4.0026, "threshold": 1.586, "photon": False},
             2: {"Z1": 1, "Z2": 3, "M1": 1.008, "M2": 6.015, "threshold": 5.606, "photon": False},
             4: {"Z1": 0, "Z2": 4, "M1": 0, "M2": 7, "threshold": 0.0, "photon": True}}
    # Capture: down to the Gamow peak at T9 = 0.01, not below 10 keV.
    lo, hi = fine.extended_range(1, 4, 0.09, 3.0, pairs)
    assert lo == pytest.approx(max(0.010, min(0.03, fine.gamow_peak(pairs[1], 0.01))))
    assert hi == pytest.approx(3.45)
    # A closed channel (Q < 0): never below where it opens.
    lo, _ = fine.extended_range(1, 2, 4.5, 6.0, pairs)
    assert lo > 5.606 - 1.586
    # Elastic: a third of the lowest energy.
    lo, _ = fine.extended_range(1, 1, 0.9, 3.0, pairs)
    assert lo == pytest.approx(0.3)


def test_extrap_model_leaves_the_grids_out(tmp_path):
    """⁷Be: the energy × angle grids are calculated on request
    (grid_model), the other active extrapolations as they are."""
    pytest.importorskip("pyazr")
    _, azr = _azr("7Be")
    active = [t for t in project.read(azr).extrapolations if t.active]
    path, plan = fine.extrap_model(azr, str(tmp_path))
    assert len(plan) == len(active)
    assert [slot is None for slot in plan] == [fine.is_grid(t) for t in active]
    derived = project.read(path).extrapolations
    assert len(derived) == sum(slot is not None for slot in plan)
    for t, slot in zip(active, plan):
        if slot is not None:
            assert derived[slot].reaction == t.reaction
            assert derived[slot].energies.n == t.energies.n


def test_short_total_capture_is_extended(tmp_path):
    """²²Ne(p,γ): the total capture is shipped to 100 keV, its partial
    captures to 3 MeV; it is drawn as far as they are."""
    pytest.importorskip("pyazr")
    _, azr = _azr("23Na")
    active = [t for t in project.read(azr).extrapolations if t.active]
    path, plan = fine.extrap_model(azr, str(tmp_path))
    derived = project.read(path).extrapolations
    top = max(t.energies.hi for t in active)
    totals = [i for i, t in enumerate(active) if t.observable == "total-capture"]
    assert totals
    for i in totals:
        assert derived[plan[i]].energies.hi == pytest.approx(top, rel=1e-6)
        assert set(active[i].energies.points()) <= {
            min(derived[plan[i]].energies.points(), key=lambda x: abs(x - p))
            for p in active[i].energies.points()} | set(active[i].energies.points())


def test_grid_model(tmp_path):
    """An energy × angle grid becomes one record per angle shown."""
    pytest.importorskip("pyazr")
    _, azr = _azr("7Be")
    active = [t for t in project.read(azr).extrapolations if t.active]
    path, plan = fine.grid_model(azr, str(tmp_path))
    derived = project.read(path).extrapolations
    slots = [slot for entry in plan if entry for view in ("angles", "map")
             for _, slot in entry[view]]
    assert sorted(slots) == list(range(len(derived)))
    for t, entry in zip(active, plan):
        assert (entry is not None) == fine.is_grid(t)
