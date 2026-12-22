# Patches to the pinned AZURE2

Every build of the AZURE2 commit pinned in `deploy/Dockerfile.azure2` applies
the `*.patch` files here, in name order: the server image, the Pages workflow's
native build (for the precomputed results) and the WebAssembly build
(`browser/azure2/build.sh`). None of them may change what AZURE2 calculates.
`git apply` stops a build when one no longer fits, so a new pin has them
reviewed: drop the ones upstream has taken.

There are none for the present pin (5b3478bc, pyazr 3.0.0.dev13), and the
builds work with none. Dropped with it, all covered
upstream:

- `ec-signature-component-keys.patch`: the signature AZURE2 checks stored
  external-capture integrals against (`intEC.*.sig`) depended on a counter of
  the whole process, so a model with a total capture got another signature the
  second time it was built. The counter now belongs to the model
  (`DataSet::nextComponentKey_`), and repeated builds agree.
- `env-without-openmp.patch`: AZURE2 no longer sets environment variables, so
  the code that did not compile without OpenMP is gone.
- `browser/azure2/shift-derivative.patch` was kept for upstream and never
  applied by a build: the energy derivative of the shift function is accurate
