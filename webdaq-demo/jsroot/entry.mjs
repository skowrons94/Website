// Trimmed JSROOT: exactly the API WebDAQ uses (design §1.6) —
// parse, create, createHistogram, createTGraph, settings, gStyle (core), redraw, cleanup (draw),
// resize, and the colour palettes its plot style inverts in dark mode. contract.test.ts checks
// that every JSROOT function WebDAQ calls is here.
// Painters (TH1, TH2, TCanvas, …) are loaded lazily by draw.mjs through dynamic imports,
// which esbuild splits into separate chunks next to this entry.
export { version, parse, create, createHistogram, createTGraph, settings, gStyle } from 'jsroot/core'
export { redraw, cleanup } from 'jsroot/draw'
export { resize } from 'jsroot-object-painter' // build.mjs alias: the package does not export this module by path
export { getColorPalette, setColorPalette } from 'jsroot/colors'
