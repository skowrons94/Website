"""app.project, the reader of a model's records, against pyazr's own."""

import math
import os

import pytest

pyazr = pytest.importorskip("pyazr")

from app import check, project  # noqa: E402

EVALUATIONS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "evaluations")
IDS = sorted(n for n in os.listdir(EVALUATIONS)
             if os.path.isfile(os.path.join(EVALUATIONS, n, "info.json")))


@pytest.mark.parametrize("name", IDS)
def test_records(name):
    directory = os.path.join(EVALUATIONS, name)
    path = os.path.join(directory, f"{name}.azr")
    read = project.read(path)
    assert read.datasets and read.pairs and read.levels
    for d in read.datasets:
        assert math.isfinite(d.norm) and d.norm != 0
        assert d.entrance_key in {p.key for p in read.pairs}
        rows = project.data_rows(directory, d)
        assert rows or not d.active, d.name
        for _, energy, _ in rows:
            assert d.energy_min <= energy <= d.energy_max
    # The text reader of the checks names the same files.
    with open(path) as f:
        text = f.read()
    assert sorted(check.segment_files(text)) == sorted({d.data_file for d in read.datasets})


def test_older_format_is_refused(tmp_path):
    path = tmp_path / "old.azr"
    path.write_text("<config>\ntrue\noutput/\nchecks/\n</config>\n<levels>\n</levels>\n"
                    "<segmentsData>\n</segmentsData>\n")
    with pytest.raises(ValueError):
        project.read(str(path))


def test_formal_parameters():
    """4He holds reduced width amplitudes (transform=0): not shown as eV."""
    from types import SimpleNamespace
    from app.serializers import channel_quantity
    physical = {n: project.read(os.path.join(EVALUATIONS, n, f"{n}.azr")).physical for n in IDS}
    assert [n for n, p in physical.items() if not p] == ["4He"]
    pair = SimpleNamespace(ptype=0, sep_energy=20.0, excitation=0.0)
    level = SimpleNamespace(energy=21.0, J=0.0, parity=1)
    assert channel_quantity(level, None, pair) == ("width", "eV")
    assert channel_quantity(level, None, pair, physical=False) == ("amplitude", "√MeV")
