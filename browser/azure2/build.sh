#!/usr/bin/env bash
# Compile AZURE2's Python engine module (pyazr._azure2) to WebAssembly for
# Pyodide.  Needs emsdk activated at the version the Pyodide release was built
# with (Pyodide 0.28.x: Emscripten 4.0.9), python3 with pybind11, git, cmake.
#
#   browser/azure2/build.sh <work-dir>
#
# Leaves <work-dir>/_azure2.cpython-313-wasm32-emscripten.so and the AZURE2
# checkout in <work-dir>/AZURE2 (its pyazr/ is shipped next to the module).
#
# The AZURE2 commit is the one deploy/Dockerfile.azure2 pins, so the site and
# the server always run the same physics.  AZURE2's own CMakeLists build it, so
# the sources, include directories and per-file flags are upstream's.  Two
# things they look for do not exist here, and cmake/ next to this file stands
# in for them: an OpenMP runtime (omp.h, one thread) and pybind11's CMake
# package (which would build for the Python that runs the build).
set -euo pipefail
# A conda environment's compiler settings are for the host, not for em++.
unset CC CXX CFLAGS CXXFLAGS CPPFLAGS LDFLAGS CMAKE_ARGS CMAKE_PREFIX_PATH

WORK=$(mkdir -p "$1" && cd "$1" && pwd)
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
REF=$(sed -n 's/^ARG AZURE2_REF=//p' "$REPO/deploy/Dockerfile.azure2")
# ampl/gsl (GSL with a CMake build) by commit, not by its mutable tag: this is
# what the tag v2.7.0 pointed at when it was pinned (git ls-remote, 2026-10-13).
GSL_COMMIT=55c260c1eb103e960998a290d84558ae7d8062c4
PYODIDE=${PYODIDE:-0.28.3}
# SHA-256 of xbuildenv-0.28.3.tar.bz2 from the Pyodide release, recorded
# 2026-10-13 (the same download gave pyodide-core-0.28.3's recorded hash in
# pages.yml). Another Pyodide version needs its own hash here.
XBUILDENV_SHA256=7c1229a3d634e07a440fc916d56738ac4db61410dc6f50eb59a11e4a30f1b56a
JOBS=${JOBS:-$(nproc)}

cd "$WORK"
[ -d AZURE2 ] || git clone --quiet https://github.com/AZURE2DEV/AZURE2.git
git -C AZURE2 checkout --quiet --force --detach "$REF"
# The patches every build of the pinned commit gets, as the server's
# (deploy/azure2-patches/README.md).  checkout --force first, so a work
# directory never carries them over to another commit.
for p in "$REPO"/deploy/azure2-patches/*.patch; do
  if [ -f "$p" ]; then git -C AZURE2 apply "$p"; fi   # there may be none
done
if [ ! -d gsl ]; then
  git init --quiet gsl
  git -C gsl fetch --quiet --depth 1 https://github.com/ampl/gsl.git "$GSL_COMMIT"
  git -C gsl checkout --quiet --detach FETCH_HEAD
fi
test "$(git -C gsl rev-parse HEAD)" = "$GSL_COMMIT"

# Python headers of the Pyodide build, from its cross-build environment.
# Downloaded to a file and checked before tar sees a byte of it.
if [ ! -d xbuildenv ]; then
  [ "$PYODIDE" = 0.28.3 ] || { echo "no recorded SHA-256 for xbuildenv-$PYODIDE" >&2; exit 1; }
  curl -sSfL -o "xbuildenv-$PYODIDE.tar.bz2" \
    "https://github.com/pyodide/pyodide/releases/download/$PYODIDE/xbuildenv-$PYODIDE.tar.bz2"
  echo "$XBUILDENV_SHA256  xbuildenv-$PYODIDE.tar.bz2" | sha256sum -c - > /dev/null
  tar -xjf "xbuildenv-$PYODIDE.tar.bz2"
  rm "xbuildenv-$PYODIDE.tar.bz2"
fi
PYINC=$(ls -d "$WORK"/xbuildenv/pyodide-root/cpython/installs/python-*/include/python3.*)

PYBIND11=$(python3 -c "import pybind11; print(pybind11.get_include())")

CFLAGS="-O2 -DNDEBUG -fPIC -fwasm-exceptions -sSUPPORT_LONGJMP"
MODULE=_azure2.cpython-313-wasm32-emscripten.so

# (CMAKE_POLICY_VERSION_MINIMUM: GSL's CMakeLists predate what CMake 4 accepts.)
if [ ! -f gsl-prefix/lib/libgsl.a ]; then
  CFLAGS="$CFLAGS -w" emcmake cmake -S gsl -B gsl-build -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DGSL_DISABLE_TESTS=ON -DNO_AMPL_BINDINGS=ON -DBUILD_SHARED_LIBS=OFF \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DCMAKE_INSTALL_PREFIX="$WORK/gsl-prefix" > /dev/null
  cmake --build gsl-build -j "$JOBS" > /dev/null
  cmake --install gsl-build > /dev/null
fi

# The module is kept (the workflow caches the work directory's) and built again
# when anything it is made from changes: the commit, the patches, these build
# files, the GSL commit, Pyodide, pybind11 or the compiler.
STAMP=$({ echo "$REF $GSL_COMMIT $PYODIDE $(python3 -c "import pybind11; print(pybind11.__version__)")"
          em++ --version | sed -n 1p
          cat "$REPO"/deploy/azure2-patches/* "$HERE/build.sh" "$HERE/omp.h" "$HERE"/cmake/*.cmake; } | sha256sum | cut -c1-16)
if [ -f "module/$MODULE" ] && [ "$(cat module/.stamp 2>/dev/null)" = "$STAMP" ]; then
  echo "$MODULE is up to date"
else
  # Release's own flags are -O3; -O2 keeps the download smaller.
  rm -rf azure2-build module
  PKG_CONFIG_PATH="$WORK/gsl-prefix/lib/pkgconfig" emcmake cmake -S AZURE2 -B azure2-build \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS_RELEASE= -DCMAKE_CXX_FLAGS_RELEASE= \
    -DCMAKE_C_FLAGS="$CFLAGS -w" -DCMAKE_CXX_FLAGS="$CFLAGS -w" \
    -DUSE_API=ON -DUSE_MCMC=ON -DBUILD_GUI=OFF -DBUILD_TESTING=OFF \
    -DCMAKE_MODULE_PATH="$HERE/cmake" -Dpybind11_DIR="$HERE/cmake" \
    -DPYBIND11_INCLUDE="$PYBIND11" -DPYODIDE_PYTHON_INCLUDE="$PYINC" \
    -DCMAKE_RUNTIME_OUTPUT_DIRECTORY="$WORK/module" > /dev/null
  cmake --build azure2-build --target _azure2 -j "$JOBS" > /dev/null
  echo "$STAMP" > module/.stamp
fi
cp "module/$MODULE" .
ls -l "$MODULE"
