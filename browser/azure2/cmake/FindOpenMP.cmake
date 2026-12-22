# Stands in for CMake's FindOpenMP in the WebAssembly build (build.sh puts this
# directory first in CMAKE_MODULE_PATH): AZURE2 requires OpenMP, and a side
# module has one thread.  It "finds" the single-threaded ../omp.h and no
# compiler flag, so the pragmas are ignored and _OPENMP stays undefined.
get_filename_component(_omp_stub "${CMAKE_CURRENT_LIST_DIR}/.." ABSOLUTE)
foreach(_lang C CXX)
  set(OpenMP_${_lang}_FOUND TRUE)
  set(OpenMP_${_lang}_FLAGS "")
  set(OpenMP_${_lang}_LIBRARIES "")
  set(OpenMP_${_lang}_INCLUDE_DIRS "${_omp_stub}")
  if(NOT TARGET OpenMP::OpenMP_${_lang})
    add_library(OpenMP::OpenMP_${_lang} INTERFACE IMPORTED)
    target_include_directories(OpenMP::OpenMP_${_lang} INTERFACE "${_omp_stub}")
  endif()
endforeach()
set(OpenMP_FOUND TRUE)
set(OPENMP_FOUND TRUE)
