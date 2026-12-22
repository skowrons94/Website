"""The models of an evaluation (app.engine.Models) and what they calculate,
checked against pyazr's own results.  Needs pyazr."""

import json
import os
import re
import shutil

import numpy as np
import pytest

pyazr = pytest.importorskip("pyazr")

from app import fine, project  # noqa: E402
from app.engine import EXTRAP_DIR, Model, Models, cross_and_sfactor  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
EVALUATIONS = os.path.join(HERE, "..", "evaluations")
IDS = sorted(n for n in os.listdir(EVALUATIONS)
             if os.path.isfile(os.path.join(EVALUATIONS, n, "info.json")))


def copy(name, tmp_path, extrapolations=None):
    """A scratch copy of an evaluation (its derived models left out), with
    ``extrapolations`` (records) in place of its own."""
    target = tmp_path / name
    shutil.copytree(os.path.join(EVALUATIONS, name), target, ignore=shutil.ignore_patterns(
        "fine", "extrapolations*", "checks", "precomputed.json", "initial*.json"))
    path = target / f"{name}.azr"
    if extrapolations is not None:
        text = re.sub(r"^<extrapolations>.*?^</extrapolations>",
                      lambda _: "<extrapolations>\n" + "\n".join(extrapolations)
                      + "</extrapolations>", path.read_text(), flags=re.S | re.M)
        path.write_text(text)
    return str(target), str(path)


@pytest.fixture
def opened():
    """Models that are closed at the end of the test."""
    kept = []

    def open_(path, cwd):
        kept.append(Models(path, cwd))
        return kept[-1]
    yield open_
    for models in kept:
        models.close()


def test_cross_and_sfactor():
    cross, s = cross_and_sfactor([2.0, 4.0], [10.0, 10.0], "sigma")
    assert list(cross) == [2, 4] and list(s) == [20, 40]
    # Data given as S-factors: the engine's value is S already.
    cross, s = cross_and_sfactor([2.0, 4.0], [10.0, 10.0], "sfactor")
    assert list(cross) == [0.2, 0.4] and list(s) == [2, 4]


@pytest.mark.parametrize("name", ["13N", "5He", "4He", "8Be"])
def test_data_model_is_pyazrs(name, tmp_path, opened):
    """The curves at the data points, and so χ², are the ones pyazr's
    ``evaluate`` gives -- S-factor data (⁵He) and a fit whose widths are not
    transformed (⁴He) included."""
    cwd, path = copy(name, tmp_path)
    models = opened(path, cwd)
    info = models.info()
    mu, sfactor = models.calculate("data", info.params)
    result = models.prepare("data")[0].session.evaluate()
    active = [d for d in info.datasets if d.active]
    assert len(mu) == len(result.data) == len(active)
    for i, (dataset, data) in enumerate(zip(active, result.data)):
        engine = sfactor[i] if dataset.quantity == "sfactor" else mu[i]
        np.testing.assert_allclose(engine, data.model, rtol=1e-12)
        observed = info.sfactor[i] if dataset.quantity == "sfactor" else info.cross[i]
        np.testing.assert_allclose(observed, data.values, rtol=1e-12)


def test_extrapolation_model_takes_the_data_vector(tmp_path, opened):
    """Only the R-matrix parameters are free in a model of extrapolations:
    they lead the data model's vector, and a vector that is neither length is
    refused rather than read past its end."""
    cwd, path = copy("13N", tmp_path)
    models = opened(path, cwd)
    params = np.array(models.info().params)
    model, _ = models.prepare("extrap")
    n = len(model.params)
    assert n < len(params)
    np.testing.assert_array_equal(model.vector(params), params[:n])
    np.testing.assert_allclose(model.params, params[:n], rtol=1e-12)
    with pytest.raises(ValueError):
        model.vector(params[:n - 1])


def test_collapsed_grid_points_are_the_shipped_ones(tmp_path, opened):
    """The derived extrapolation model gives the numbers of the evaluation's
    own extrapolations at their grid points."""
    cwd, path = copy("5Li", tmp_path)
    models = opened(path, cwd)
    params = models.info().params
    energies, _, mu, _ = models.calculate("extrap", params)
    active = [t for t in project.read(path).extrapolations if t.active]
    own = Model(path, cwd, extrapolations=True, quantities=[t.quantity for t in active])
    try:
        expected, _, grid, _ = own.calculate(own.params)
    finally:
        own.close()
    assert len(energies) == len(expected) == len(active)
    for a, b, x, y in zip(energies, grid, mu, expected):
        np.testing.assert_allclose(a, b, rtol=1e-9)
        np.testing.assert_allclose(x, y, rtol=1e-9)
    assert os.path.isfile(os.path.join(cwd, EXTRAP_DIR, "extrap.azr"))


def test_models_of_one_process_stay_apart(tmp_path, opened):
    """The in-browser build may hold several models in one interpreter:
    calculating one must not change another."""
    cwd, path = copy("4He", tmp_path)
    models = opened(path, cwd)
    params = np.array(models.info().params) * 1.01
    first = models.calculate("data", params)
    before = models.calculate("fine", params)
    again = models.calculate("data", params)
    after = models.calculate("fine", params)
    for a, b in zip(first[0] + before[2], again[0] + after[2]):
        np.testing.assert_array_equal(a, b)


def test_reopened_derived_model_is_identical(tmp_path, opened):
    """The integrals are stored to the last digit: a derived model that reads
    them back gives the curves of the one that calculated them."""
    cwd, path = copy("13N-LUNA2023", tmp_path)
    first = opened(path, cwd)
    params = first.info().params
    a = first.calculate("extrap", params)
    b = opened(path, cwd).calculate("extrap", params)
    for x, y in zip(a[2], b[2]):
        np.testing.assert_array_equal(x, y)


def test_fine_curve_passes_through_the_model_at_the_data(tmp_path, opened):
    """The curve drawn behind the data is the model the χ² uses."""
    cwd, path = copy("5Li", tmp_path)
    models = opened(path, cwd)
    info = models.info()
    mu, _ = models.calculate("data", info.params)
    index, energies, curves, _, _, axes = models.calculate("fine", info.params)
    drawn = 0
    for i, j in enumerate(index):
        # The sets corrected for electron screening differ on purpose.
        if j is None or axes[j] != "energy":
            continue
        y = np.interp(info.energies[i], energies[j], curves[j])
        if np.median(np.abs(y / mu[i] - 1)) < 0.01:
            drawn += 1
    assert drawn >= 2


@pytest.mark.parametrize("name", IDS)
def test_shipped_model_gives_its_recorded_chi2(name):
    """``provenance.chi2`` (written when a model is imported) is what the
    engine gives for the committed files: neither has changed since."""
    directory = os.path.join(EVALUATIONS, name)
    with open(os.path.join(directory, "info.json"), encoding="utf-8") as f:
        expected = json.load(f).get("provenance", {}).get("chi2")
    if expected is None:
        pytest.skip("no recorded χ²")
    # From the committed integrals: the data model alone, not a copy.
    model = Model(os.path.join(directory, f"{name}.azr"), directory)
    try:
        assert model.session.evaluate().objective == pytest.approx(expected, rel=1e-5)
    finally:
        model.close()
