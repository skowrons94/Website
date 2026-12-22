"""χ² of data whose uncertainties are correlated.

A data set may name a covariance file, shared by every data set of one
experiment.  Its points then enter the fit as ``rᵀ M⁻¹ r``, ``r`` the model
minus the data in units of the error and ``M`` the correlation matrix the file
gives (AZURE2's user guide, "Data χ²"): the sum of squared residuals the page
would otherwise show is not what was minimised.  A data set's own share is
``Σ r_i (M⁻¹ r)_i`` over its points: the shares of an experiment add up to its
χ² exactly, but one share alone is not a goodness of fit, and may be negative.

AZURE2 returns these shares only at the vector of reduced widths it fits, and
the page edits physical ones, so they are calculated here, from the same files.
"""

import os
import threading
from collections import OrderedDict
from typing import Dict, List, Tuple

import numpy as np

from app import project

# The matrices of the evaluations last asked for (⁷Be's take 10 MB).
_KEEP = 2
_cache = OrderedDict()
_lock = threading.Lock()


def read_matrix(path) -> Tuple[List[Tuple[str, int]], np.ndarray]:
    """``([(data file, rows), ...], C)`` of an AZURE2 data covariance file."""
    files, words = [], []
    with open(path, encoding="utf-8") as f:
        for line in f:
            row = line.split("#")[0].split()
            if row and row[0] == "file":
                files.append((row[1], int(row[2])))
            else:
                words += row
    n = sum(rows for _, rows in files)
    matrix = np.zeros((n, n))
    i = 0

    def take(count):
        nonlocal i
        values = np.array(words[i:i + count], dtype=float)
        if len(values) != count:
            raise ValueError(f"{os.path.basename(path)} ends inside a term")
        i += count
        return values

    while i < len(words):
        term = words[i]
        i += 1
        if term == "size":
            i += 1
        elif term == "matrix":
            matrix += take(n * n).reshape(n, n)
        elif term == "diagonal":
            matrix[np.diag_indices(n)] += take(n)
        elif term == "vector":
            v = take(n)
            matrix += np.outer(v, v)
        elif term == "block":
            size = int(words[i])
            i += 1
            rows = take(size).astype(int) - 1
            matrix[np.ix_(rows, rows)] += take(size * size).reshape(size, size)
        else:           # relvector: frozen at the model of AZURE2's first call
            raise ValueError(f"{os.path.basename(path)}: a {term!r} term is not supported")
    return files, matrix


def _build(azr_path, cwd) -> List[Tuple[List[Tuple[int, int]], np.ndarray]]:
    shared: Dict[str, list] = {}
    for d in project.read(azr_path).datasets:
        if d.active and d.covariance:
            shared.setdefault(d.covariance, []).append(d)
    out = []
    for path, datasets in shared.items():
        files, matrix = read_matrix(os.path.join(cwd, path))
        first, k = {}, 0
        for name, rows in files:
            first[os.path.normpath(name)] = k
            k += rows
        rows, members = [], []
        for d in datasets:
            own = [first[os.path.normpath(d.data_file)] + row
                   for row, _, _ in project.data_rows(cwd, d)]
            rows += own
            members.append((d.index, len(own)))
        matrix = matrix[np.ix_(rows, rows)]
        sigma = np.sqrt(np.diag(matrix))
        out.append((members, np.linalg.inv(matrix / np.outer(sigma, sigma))))
    return out


def groups(evaluation):
    """``[([(data-set index, points), ...], M⁻¹), ...]``, one per covariance
    file of the evaluation."""
    from app import cache

    if not any(d.covariance for d in project.read(evaluation.azr_path).datasets):
        return []
    key = cache.fingerprint(evaluation.path)
    with _lock:
        if key not in _cache:
            _cache[key] = _build(evaluation.azr_path, evaluation.path)
            while len(_cache) > _KEEP:
                _cache.popitem(last=False)
        _cache.move_to_end(key)
        return _cache[key]


def shares(evaluation, residuals) -> Dict[int, float]:
    """Data-set index -> its share of the correlated χ².  ``residuals[i]``
    are data set ``i``'s ``(model/n - data)/error``, in the points' order."""
    out = {}
    for members, inverse in groups(evaluation):
        parts = [residuals.get(i) for i, _ in members]
        if any(r is None or len(r) != n or not np.all(np.isfinite(r))
               for r, (_, n) in zip(parts, members)):
            continue
        r = np.concatenate(parts)
        weighted = r * (inverse @ r)
        k = 0
        for i, n in members:
            out[i] = float(weighted[k:k + n].sum())
            k += n
    return out
