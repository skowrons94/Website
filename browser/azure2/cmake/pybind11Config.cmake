# Stands in for pybind11's own CMake package in the WebAssembly build
# (build.sh: -Dpybind11_DIR).  pybind11's would ask the Python that runs the
# build for its headers and module suffix; the module is for Pyodide's.
# build.sh gives PYODIDE_PYTHON_INCLUDE and PYBIND11_INCLUDE.
#
# The module is an Emscripten side module.  SIDE_MODULE=2 exports what
# EXPORTED_FUNCTIONS names, which is all Python looks up, and drops what the
# module does not use (most of GSL).
function(pybind11_add_module name)
  add_executable(${name} ${ARGN})
  target_include_directories(${name} SYSTEM PRIVATE "${PYBIND11_INCLUDE}" "${PYODIDE_PYTHON_INCLUDE}")
  target_compile_options(${name} PRIVATE -fvisibility=hidden)
  target_compile_features(${name} PRIVATE cxx_std_17)
  target_link_options(${name} PRIVATE -sSIDE_MODULE=2 -sWASM_BIGINT "-sEXPORTED_FUNCTIONS=_PyInit_${name}")
  set_target_properties(${name} PROPERTIES SUFFIX ".cpython-313-wasm32-emscripten.so")
endfunction()
set(pybind11_FOUND TRUE)
