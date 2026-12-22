// routes/analysis.py with services/analysis.py, analysis_nodes.py, analysis_workflows.py
// and analysis_examples.py, against the simulated runs.
//
// A "converted" run is one the simulated RUReader has turned into run<N>.root
// (d.ext.analysis.converted). Its events are the events of the run's .caendat,
// regenerated from the run record (sim/files/replay.ts): the analysis sees exactly
// what the visitor can download. Jobs and conversions advance with demo time.
// Nothing leaves the browser.
import type {
  AnalysisReport, AnalysisReportKind, AnalysisReportSummary,
  AnalysisBatch, AnalysisContext, AnalysisGraph, AnalysisJob, AnalysisNodeSpec, AnalysisPlot, AnalysisResult,
  AnalysisRunFormat, AnalysisSchema, SavedAnalysisWorkflow,
} from '@webdaq/lib/api'
import { ok, fail, type Router, type Res } from '../router'
import type { Daq, RunRecord } from '../../sim/state/daq'
import { replayRun, NS_PER_TICK, type Replay } from '../../sim/files/replay'
import { currentRows } from '../../sim/state/runfiles'
import { loadPhysicsData, physicsDataReady } from '../../sim/physics/api'

class AnalysisError extends Error {}
class AnalysisStopped extends AnalysisError {}
/** The job cannot go on until the detector data of a run are loaded (a chunk). */
class NotReady extends Error {}

const RUN_ACTIVE = 'A run is in progress: analysis and batch conversion wait until it stops, so they never compete with the acquisition.'
const RUN_STARTED = 'Stopped: a run started. Run it again when the run has ended.'
const ZERO_COUNT_ERROR = 1.841
const MAX_GAP_S = 10.0
const isObj = (b: unknown): b is Record<string, any> => !!b && typeof b === 'object' && !Array.isArray(b)
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const countError = (n: number) => (n > 0 ? Math.sqrt(n) : ZERO_COUNT_ERROR)
const mix = (a: number, b: number) => {
  let h = (a ^ Math.imul((b | 0) + 0x9e3779b9, 0x85ebca6b)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0
  return (h ^ (h >>> 15)) >>> 0
}
const u01 = (...xs: number[]) => { let h = 0x51ed270b; for (const x of xs) h = mix(h, x); return h / 4294967296 }

// ───────────────────────────────────────────────────────────────── catalogue

type Spec = AnalysisNodeSpec
const f = (label: string, def: number | string, type: 'number' | 'text' = 'number', options?: string[]) =>
  ({ label, default: def, type, ...(options ? { options } : {}) })
const spec = (label: string, inputs: Record<string, string>, outputs: Record<string, string>, params: Spec['params'], description: string, group = 'Analysis'): Spec =>
  ({ label, group, description, inputs, outputs, params })
const RANGE = { min: f('Minimum', 3800), max: f('Maximum', 4500) }

const CATALOG: Record<string, Spec> = {
  load_runs: spec('Load Run(s)', {}, { events: 'events' }, {
    runs: f('Runs (blank: use target/type query)', '', 'text'),
    target: f('Target (exact match, optional)', '', 'text'),
    run_type: f('Run type (exact match, optional)', '', 'text'),
    file: f('ROOT filename (blank: all files)', '', 'text'),
    tree: f('Tree (blank: Data / DataR)', '', 'text'),
    timestamp: f('Timestamp branch', 'Timestamp', 'text'),
    time_scale: f("Timestamp to seconds (0: the file's TimestampUnit)", 0),
    time_offset: f('Time offset from run start (s)', 0),
    flag: f('Run flag', '', 'text', ['', 'good', 'bad', 'unknown']),
    exclude: f('Exclude runs', '', 'text'),
    date_from: f('Start date from (ISO)', '', 'text'),
    date_to: f('Start date through (ISO)', '', 'text'),
    parameter: f('Run parameter to filter on (its key)', '', 'text'),
    voltage_min: f('Minimum value of that parameter', '', 'text'),
    voltage_max: f('Maximum value of that parameter', '', 'text'),
    energy: f('Energy branch', 'Energy', 'text'),
  }, 'Converted ROOT events from completed runs in this experiment.', 'Inputs'),
  database: spec('Run Database', {}, { metadata: 'metadata' }, {}, 'Read metadata from the active experiment database.', 'Inputs'),
  calibrate: spec('Calibrate Energy', { events: 'events' }, { events: 'events' }, {
    source: f('Calibration', 'run', 'text', ['run', 'manual']),
    slope: f('Slope (keV/ADC), manual only', 1), intercept: f('Intercept (keV), manual only', 0),
  }, "E = offset + slope × Energy. 'run': each run's own calibration, per board and channel (the .cal files copied into the run directory at its start). 'manual': the slope and intercept typed here, for every run.", 'Transform'),
  channel: spec('Channel Energy', { events: 'events' }, { events: 'events' }, { board: f('Board ID', 0), channel: f('Channel', 0) },
    'Select a board and detector channel before counting.', 'Selection'),
  roi: spec('ROI Counts', { events: 'events' }, { counts: 'counts' }, { min: f('ROI minimum (keV)', 3800), max: f('ROI maximum (keV)', 4500) },
    'Count events strictly inside the energy bounds, separately per run.', 'Counting'),
  yield: spec('Yield', { counts: 'counts', metadata: 'metadata' }, { values: 'series' }, {},
    'Normalise counts or extracted peak area by saved charge, propagating the input error.', 'Counting'),
  beam_energy: spec('Run Parameter', { events: 'events', metadata: 'metadata' }, { values: 'series' }, {
    parameter: f('Run parameter (its key)', '', 'text'), add: f('Second run parameter to add (optional)', '', 'text'),
    scale: f('Scale', 1), offset: f('Offset', 0),
  }, 'One value per run from its run parameters, for the x axis of a scan: scale × (parameter + second parameter) + offset. For a beam energy from voltages, a position, a pressure.', 'Transform'),
  histogram: spec('Histogram', { events: 'events' }, { spectrum: 'spectrum' }, {
    bins: f('Bins', 200), min: f('Minimum (keV)', 0), max: f('Maximum (keV)', 8192), title: f('Title', 'Calibrated spectrum', 'text'),
  }, 'Overlay calibrated spectra for the selected runs.', 'Plots'),
  plot: spec('Plot Series', { x: 'series', y: 'series' }, {}, {
    title: f('Title', 'Yield scan', 'text'), x_label: f('X label', 'Run parameter', 'text'), y_label: f('Y label', 'Yield (counts/µC)', 'text'),
  }, 'Join X and Y by run number; plot statistical error bars.', 'Plots'),
  rebin: spec('Rebin', { spectrum: 'spectrum' }, { spectrum: 'spectrum' }, { factor: f('Merge bins', 2) }, 'Merge adjacent bins, preserving counts and variances.'),
  background: spec('Background subtraction', { signal: 'spectrum', background: 'spectrum', metadata: 'metadata' }, { spectrum: 'spectrum' },
    { normalisation: f('Normalisation', 'time', 'text', ['time', 'charge', 'manual']), scale: f('Manual scale', 1) },
    'Subtract an independent background, scaled by measurement time (wall-clock run duration, not live time) or by charge. Matching bins required.'),
  spectrum_roi: spec('Peak area', { spectrum: 'spectrum' }, { counts: 'counts', values: 'series' }, RANGE, 'Integrate bins whose centres lie within the selected interval; retains propagated variance.'),
  sideband: spec('Sideband subtraction', { spectrum: 'spectrum' }, { counts: 'counts', values: 'series' }, {
    ...RANGE, left_min: f('Left sideband minimum', 3400), left_max: f('Left sideband maximum', 3700), right_min: f('Right sideband minimum', 4600), right_max: f('Right sideband maximum', 4900),
  }, 'Estimate a flat background from two non-overlapping sidebands. Includes sideband counting uncertainty.'),
  peak_fit: spec('Peak fit', { spectrum: 'spectrum' }, { counts: 'counts', values: 'series' }, { ...RANGE, centroid: f('Initial centroid', 4150), sigma: f('Initial sigma', 60) },
    'Bin-integrated Gaussian plus linear background. Poisson likelihood (Cash statistic) when any bin in the window holds fewer than 20 counts, weighted least squares otherwise; inspect the residuals.'),
  calibration_fit: spec('Calibration fit', {}, { calibration: 'calibration' }, { points: f('Reference points: [[ADC, keV], …]', '[[1000, 1000], [2000, 2000], [4000, 4000]]', 'text') },
    'Linear fit to reference centroids and energies; reports residuals and coefficient covariance.', 'Calibration'),
  apply_calibration: spec('Apply fitted calibration', { events: 'events', calibration: 'calibration' }, { events: 'events' }, {}, 'Apply the slope and intercept from Calibration fit.', 'Calibration'),
  efficiency: spec('Efficiency correction', { values: 'series' }, { values: 'series' }, {
    energy: f('Peak energy (keV)', 4150), curve: f('Efficiency points: [[keV, efficiency], …]', '[[1000, 0.1], [5000, 0.03]]', 'text'), relative_error: f('Relative efficiency uncertainty (0–1)', 0),
  }, 'Divide by linearly interpolated absolute efficiency. No extrapolation. Efficiency error is a shared systematic.'),
  arithmetic: spec('Ratio / arithmetic', { a: 'series', b: 'series' }, { values: 'series' }, {
    operation: f('Operation', 'divide', 'text', ['add', 'subtract', 'multiply', 'divide']), correlation: f('Error correlation (−1 to 1)', 0),
  }, 'Combine values with matching run IDs; propagate errors using an explicit correlation.'),
  load_current: spec('Load current', { events: 'events' }, { current: 'current' }, { column: f('Current column (e.g. Ch0(uA))', '', 'text') },
    'Read current.txt for the selected runs, in seconds from the run start (the time base of the events). Choose the actual recorded current column; units are µA.', 'Inputs'),
  rate_time: spec('Counting rate over time', { events: 'events', metadata: 'metadata' }, { time_series: 'time_series' }, {
    ...RANGE, width: f('Time bin (s)', 10), start: f('Start (s)', 0), stop: f('Stop (s; 0 = run duration)', 0),
  }, 'Count ROI events per time bin and divide by its duration. Requires timestamps relative to run start.'),
  yield_time: spec('Yield over time', { time_series: 'time_series', current: 'current' }, { time_series: 'time_series' }, {},
    'Divide time-bin counts by the charge in the same interval: the current log aligned with event time through the run start, integrated with the 10 s gap rule used everywhere in WebDAQ. Bins without charge are left out.'),
  plot_time: spec('Plot time series', { time_series: 'time_series' }, {}, { title: f('Title', 'Rate over time', 'text') }, 'Plot one trace per run against elapsed time.', 'Plots'),
  plot_current: spec('Plot current', { current: 'current' }, {}, { title: f('Title', 'Current over time', 'text') }, 'Plot recorded current versus elapsed seconds.', 'Plots'),
}
const LEGACY_SUM_PARAMETERS = ['terminal_voltage', 'probe_voltage']
const LEGACY_FILTER_PARAMETER = 'terminal_voltage'
const LEGACY_BEAM_ENERGY = { scale: 0.9933, offset: -0.41 }
const LEGACY_FIELDS: Record<string, { label: string; unit: string }> = {
  terminal_voltage: { label: 'Terminal voltage', unit: 'kV' }, probe_voltage: { label: 'Probe voltage', unit: 'kV' },
}

// ─────────────────────────────────────────────────────────────── examples

type G = AnalysisGraph
function examples(): AnalysisContext['examples'] {
  const graph = (nodes: [string, string, Record<string, number | string>][], links: [string, string, string, string][]): G => ({
    version: 1,
    nodes: nodes.map(([id, kind, p], n) => ({ id, kind, position: { x: (n % 4) * 300, y: Math.floor(n / 4) * 230 },
      params: { ...Object.fromEntries(Object.entries(CATALOG[kind].params).map(([k, v]) => [k, v.default])), ...p } })),
    edges: links.map(([source, target, sourceHandle, targetHandle], n) => ({ id: `e${n}`, source, target, sourceHandle, targetHandle })),
  })
  type N = [string, string, Record<string, number | string>]
  type L = [string, string, string, string]
  const window = { min: 400, max: 600 }
  const spectrum = { min: 0, max: 2000, bins: 400 }
  const base: N[] = [['runs', 'load_runs', {}], ['cal', 'calibrate', {}], ['detector', 'channel', {}], ['spectrum', 'histogram', spectrum]]
  const links: L[] = [['runs', 'cal', 'events', 'events'], ['cal', 'detector', 'events', 'events'], ['detector', 'spectrum', 'events', 'events']]
  const rebinned: N[] = [...base, ['rebin', 'rebin', { factor: 2 }]]
  const rebinLinks: L[] = [...links, ['spectrum', 'rebin', 'spectrum', 'spectrum']]
  const tail: N[] = [['db', 'database', {}], ['yield', 'yield', {}], ['beam', 'beam_energy', { parameter: '', add: '', scale: 1, offset: 0 }], ['plot', 'plot', {}]]
  const tailLinks: L[] = [['db', 'yield', 'metadata', 'metadata'], ['runs', 'beam', 'events', 'events'], ['db', 'beam', 'metadata', 'metadata'], ['beam', 'plot', 'values', 'x'], ['yield', 'plot', 'values', 'y']]
  const backgrounds: N[] = [['background_runs', 'load_runs', {}], ['bg_cal', 'calibrate', {}], ['bg_detector', 'channel', {}],
    ['bg_spectrum', 'histogram', { ...spectrum, title: 'Background spectrum' }], ['bg_rebin', 'rebin', { factor: 2 }]]
  const backgroundLinks: L[] = [['background_runs', 'bg_cal', 'events', 'events'], ['bg_cal', 'bg_detector', 'events', 'events'],
    ['bg_detector', 'bg_spectrum', 'events', 'events'], ['bg_spectrum', 'bg_rebin', 'spectrum', 'spectrum'],
    ['rebin', 'subtract', 'spectrum', 'signal'], ['bg_rebin', 'subtract', 'spectrum', 'background'], ['db', 'subtract', 'metadata', 'metadata']]
  const simple = graph([...base, ['area', 'roi', window]], [...links, ['detector', 'area', 'events', 'events']])
  const background = graph([...rebinned, ...backgrounds, ['db', 'database', {}], ['subtract', 'background', { normalisation: 'time' }], ['area', 'spectrum_roi', window]],
    [...rebinLinks, ...backgroundLinks, ['subtract', 'area', 'spectrum', 'spectrum']])
  const complete = graph([...rebinned, ...backgrounds, ['subtract', 'background', { normalisation: 'charge' }], ['fit', 'peak_fit', { ...window, centroid: 500, sigma: 10 }], ...tail],
    [...rebinLinks, ...backgroundLinks, ['subtract', 'fit', 'spectrum', 'spectrum'], ['fit', 'yield', 'counts', 'counts'], ...tailLinks])
  const sideband = graph([...rebinned, ['area', 'sideband', { ...window, left_min: 300, left_max: 400, right_min: 600, right_max: 700 }], ...tail],
    [...rebinLinks, ['rebin', 'area', 'spectrum', 'spectrum'], ['area', 'yield', 'counts', 'counts'], ...tailLinks])
  const calibration = graph([['references', 'calibration_fit', { points: '' }], ['runs', 'load_runs', {}], ['apply', 'apply_calibration', {}], ['detector', 'channel', {}], ['spectrum', 'histogram', spectrum]],
    [['runs', 'apply', 'events', 'events'], ['references', 'apply', 'calibration', 'calibration'], ['apply', 'detector', 'events', 'events'], ['detector', 'spectrum', 'events', 'events']])
  const timeBase: N[] = [...base.slice(0, 3), ['db', 'database', {}], ['rate', 'rate_time', { ...window, start: 0, stop: 0, width: 10 }], ['plot_rate', 'plot_time', { title: 'Counting rate' }]]
  const timeLinks: L[] = [...links.slice(0, 2), ['detector', 'rate', 'events', 'events'], ['db', 'rate', 'metadata', 'metadata'], ['rate', 'plot_rate', 'time_series', 'time_series']]
  const rate = graph(timeBase, timeLinks)
  const timed = graph([...timeBase, ['current', 'load_current', { column: '' }], ['yield', 'yield_time', {}], ['plot_yield', 'plot_time', { title: 'Yield over time' }], ['plot_current', 'plot_current', {}]],
    [...timeLinks, ['runs', 'current', 'events', 'events'], ['rate', 'yield', 'time_series', 'time_series'], ['current', 'yield', 'current', 'current'],
      ['yield', 'plot_yield', 'time_series', 'time_series'], ['current', 'plot_current', 'current', 'current']])
  const correction = graph([...base, ['area_a', 'spectrum_roi', window], ['area_b', 'spectrum_roi', { min: 900, max: 1100 }],
    ['eff_a', 'efficiency', { energy: 500, curve: '' }], ['eff_b', 'efficiency', { energy: 1000, curve: '' }], ['ratio', 'arithmetic', { operation: 'divide', correlation: 0 }]],
  [...links, ['spectrum', 'area_a', 'spectrum', 'spectrum'], ['spectrum', 'area_b', 'spectrum', 'spectrum'], ['area_a', 'eff_a', 'values', 'values'],
    ['area_b', 'eff_b', 'values', 'values'], ['eff_a', 'ratio', 'values', 'a'], ['eff_b', 'ratio', 'values', 'b']])
  const source = 'Choose completed runs in Runs, convert to ROOT, then select the intended Load Run(s) node before applying the selection. Inspect ROOT to check tree and energy branch (Energy for PHA; EnergyLong for PSD).'
  const energy = 'Set your detector board/channel and measured calibration. Identity calibration and the 0–2000 keV spectrum / 400–600 keV ROI are illustrative; replace the ranges for your data.'
  const bg = 'Assign independent signal and background runs to runs and background_runs. Check both detector/calibration paths and keep histogram ranges, bins and rebin factors identical.'
  const scan = 'Requires positive saved charge and, for the x axis, a number recorded with every signal run: choose that run parameter in the Run Parameter node (beam). Scale 1, offset 0 use the value as recorded; set them to convert it, for instance a voltage into a beam energy.'
  const timestamps = 'Requires ROOT event timestamps and valid run start/end times. Check Timestamp branch, scale (default ps) and offset relative to run start. Stop 0 uses each run duration; choose a suitable bin width.'
  const rows: [string, string, string, G, string[]][] = [
    ['spectrum', 'Spectrum & ROI counts', 'Inspect one or more spectra and count a peak; no charge or beam metadata needed.', simple, [source, energy, 'ROI counts are available in Summary.']],
    ['background', 'Time-normalised background', 'Subtract a separate background and integrate net peak counts.', background,
      [source, energy, bg, 'Requires valid start/end times for both datasets. Scaling uses elapsed time, not detector live time; use manual scaling if your exposure needs a different correction. Net counts appear in Summary.']],
    ['complete', 'Background → peak yield', 'Subtract background, fit a peak, normalise by charge and plot against a run parameter.', complete,
      [source, energy, bg, scan, 'Background runs also need positive saved charge. Set fit bounds, initial centroid and width; inspect fit diagnostics before using the total Gaussian area.']],
    ['sidebands', 'Sideband yield scan', 'Estimate a local continuum and plot charge-normalised net peak yield.', sideband,
      [source, energy, scan, 'Choose two non-overlapping sidebands bracketing the peak within the spectrum. This template assumes a locally flat continuum.']],
    ['calibration', 'Fit energy calibration', 'Fit measured reference centroids and inspect the calibrated spectrum.', calibration,
      [source, 'Enter at least two measured [ADC centroid, known energy in keV] pairs in references. No reference measurements are supplied.', 'Choose detector board/channel and spectrum bounds. Use runs measured with the same detector settings as the references.']],
    ['rate', 'Counting rate over time', 'Monitor a detector ROI versus elapsed time without a current log.', rate, [source, energy, timestamps]],
    ['time', 'Rate, current & yield over time', 'Compare counting rate, recorded current and charge-normalised yield.', timed,
      [source, energy, timestamps, 'Set current.column to the recorded charge channel in current.txt (µA); no channel is preselected. Narrow rate.start/stop to the overlap of event timing and current-log coverage. Each time bin needs positive integrated charge.']],
    ['corrections', 'Efficiency & peak ratios', 'Compare two efficiency-corrected peak areas within each run.', correction,
      [source, energy, 'Set two disjoint peak windows (area_a and area_b), their energies and measured absolute-efficiency curves in eff_a/eff_b as [[keV, efficiency], ...]. No efficiency data are supplied.',
        'Inspect corrected areas and A/B ratios in Summary. These are gross areas; subtract continuum first if needed. Correlation 0 assumes independent peak errors; shared efficiency systematics require an appropriate covariance model. No charge or beam metadata needed.']],
  ]
  return rows.map(([id, name, description, g, setup]) => ({ id, name, description, setup, graph: g }))
}

/** The workflow the demo's library starts with: the "Spectrum & ROI counts" example, set for the simulated V1730. */
function seededWorkflow(d: Daq): { id: string; name: string; description: string; graph: G; updated_at: string } {
  const g = clone(examples().find(x => x.id === 'spectrum')!.graph)
  const done = d.runs.filter(r => r.end_time).map(r => r.run_number)
  for (const n of g.nodes) {
    if (n.kind === 'histogram') Object.assign(n.params, { min: 0, max: 2000, bins: 1000, title: 'Detector A (board 0, channel 0)' })
    if (n.kind === 'roi') Object.assign(n.params, { min: 1300, max: 1365 })
    if (n.kind === 'load_runs' && done.length) n.params.runs = done.slice(-3).join(', ')
  }
  return {
    id: 'demo-spectrum-roi', name: 'Spectrum & ROI counts (demo)',
    description: 'Calibrated spectrum of detector A (board 0, channel 0) with the counts of the 1332 keV ⁶⁰Co line. Convert the runs to ROOT, choose them in Load Run(s), then Run pipeline. Simulated data.',
    graph: g, updated_at: new Date(d.clock.now()).toISOString(),
  }
}

// ───────────────────────────────────────────────────────────────── state

interface ConvRow { run: number; state: string; message: string; start_s?: number; end_s?: number; entries?: number }
interface JobRec { id: string; state: AnalysisJob['state']; node: string | null; started_s: number; ready_s: number; order: string[]; graph: G; metadata: Record<string, MetaRow>; result?: AnalysisResult; message?: string }
interface AnState {
  v: 1
  library: { active_id: string | null; workflows: { id: string; name: string; description: string; graph: G; updated_at: string }[] }
  /** Runs the simulated RUReader converted: run<N>.root with its events. */
  converted: Record<string, { name: string; bytes: number; entries: number; at_s: number }>
  batch: { state: AnalysisBatch['state']; runs: ConvRow[] }
  jobs: JobRec[]
  /** Saved analyses (services/analysis_reports.py). */
  reports?: ReportRec[]
}
interface ReportVersion { version: number; created_at: string; author: string; note: string; runs: number[]; result: AnalysisResult }
interface ReportRec { id: string; name: string; kind: AnalysisReportKind; note: string; created_at: string; updated_at: string; author: string; versions: ReportVersion[] }
function S(d: Daq): AnState {
  if (!d.ext.analysis) {
    const w = seededWorkflow(d)
    d.ext.analysis = { v: 1, library: { active_id: w.id, workflows: [w] }, converted: {}, batch: { state: 'idle', runs: [] }, jobs: [] } as AnState
  }
  const s = d.ext.analysis as AnState
  s.converted ??= {}
  s.batch ??= { state: 'idle', runs: [] }
  s.jobs ??= []
  s.library ??= { active_id: null, workflows: [] }
  advanceBatch(d, s)
  return s
}

// ───────────────────────────────────────────────────────────── metadata

interface MetaRow {
  run_number: number; complete: boolean; charge_uC: number | null; parameters: Record<string, unknown>
  target_name: string | null; run_type: string | null; flag: string; start_time: string | null; end_time: string | null
}
function runParameters(r: RunRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const recorded = (r as any).parameters
  if (isObj(recorded)) for (const [k, e] of Object.entries(recorded)) out[k] = isObj(e) && 'value' in e ? e.value : e
  for (const k of LEGACY_SUM_PARAMETERS) if (!(k in out) && (r as any)[k] != null) out[k] = (r as any)[k]
  return out
}
function metadataSnapshot(d: Daq): Record<string, MetaRow> {
  const out: Record<string, MetaRow> = {}
  for (const r of d.runs) out[String(r.run_number)] = {
    run_number: r.run_number, complete: r.end_time !== null, charge_uC: r.accumulated_charge, parameters: runParameters(r),
    target_name: r.target_name, run_type: r.run_type, flag: r.flag, start_time: r.start_time, end_time: r.end_time,
  }
  return out
}
function numberParameters(d: Daq) {
  const found: Record<string, { key: string; label: string; unit: string }> = {}
  for (const r of d.runs) {
    const recorded = (r as any).parameters
    if (isObj(recorded)) for (const [k, e] of Object.entries(recorded)) if (isObj(e) && e.type === 'number' && !found[k]) found[k] = { key: k, label: String(e.label || k), unit: String(e.unit ?? '') }
    for (const k of LEGACY_SUM_PARAMETERS) if ((r as any)[k] != null && !found[k]) found[k] = { key: k, ...LEGACY_FIELDS[k] }
  }
  return Object.values(found)
}
function catalogFor(d: Daq): Record<string, Spec> {
  const keys = ['', ...numberParameters(d).map(p => p.key)]
  const c = clone(CATALOG)
  c.load_runs.params.parameter.options = keys
  c.beam_energy.params.parameter.options = keys
  c.beam_energy.params.add.options = keys
  return c
}

// ─────────────────────────────────────────────────────────── run selection

function parseRuns(value: unknown): number[] {
  if (typeof value !== 'string' && !Array.isArray(value)) throw new AnalysisError('Runs must be a list or comma-separated numbers/ranges.')
  const tokens = typeof value === 'string' ? value.trim().split(/[,\s]+/) : value
  const runs: number[] = []
  for (const token of tokens) {
    if (token === '') continue
    if (!/^\d+(?:-\d+)?$/.test(String(token))) throw new AnalysisError(`Invalid run selection: ${token}`)
    const ends = String(token).split('-')
    const lo = parseInt(ends[0], 10), hi = parseInt(ends[ends.length - 1], 10)
    if (hi < lo || hi - lo >= 100) throw new AnalysisError('Run ranges must be ascending and contain at most 100 runs.')
    for (let r = lo; r <= hi; r++) runs.push(r)
    if (runs.length > 100) throw new AnalysisError('Select at most 100 runs per Load Run(s) node.')
  }
  if (!runs.length) throw new AnalysisError('Select at least one run.')
  return [...new Set(runs)]
}
function runParameter(row: MetaRow | undefined, key: string): number | null {
  if (!row) return null
  const rec = row.parameters
  const v = isObj(rec) && key in rec ? rec[key] : LEGACY_SUM_PARAMETERS.includes(key) ? (row as any)[key] : null
  return isNum(v) ? v : null
}
const recordsParameter = (meta: Record<string, MetaRow>, key: string) => Object.values(meta).some(r => runParameter(r, key) !== null)
const isoDate = (text: string, key: string) => {
  const t = Date.parse(text.replace('Z', '+00:00').length === 10 ? `${text}T00:00:00` : text)
  if (!Number.isFinite(t)) throw new AnalysisError(`${key}: use an ISO date/time.`)
  return t
}
function resolveRuns(params: Record<string, any>, meta: Record<string, MetaRow>): number[] {
  const str = (k: string) => String(params[k] ?? '').trim()
  const filters: [keyof MetaRow, string][] = []
  for (const [param, key] of [['target', 'target_name'], ['run_type', 'run_type'], ['flag', 'flag']] as const) if (str(param)) filters.push([key, str(param).toLowerCase()])
  const lo = str('date_from') ? isoDate(str('date_from'), 'date_from') : null
  let hi = str('date_to') ? isoDate(str('date_to'), 'date_to') : null
  if (hi !== null && str('date_to').length === 10) hi += 86400000
  if (lo !== null && hi !== null && lo >= hi) throw new AnalysisError('Date range must be ascending.')
  const number = (k: string) => {
    if (!str(k)) return null
    const v = Number(str(k))
    if (!Number.isFinite(v)) throw new AnalysisError(`${k}: enter a finite number.`)
    return v
  }
  const vmin = number('voltage_min'), vmax = number('voltage_max')
  if (vmin !== null && vmax !== null && vmin > vmax) throw new AnalysisError('The parameter range must be ascending.')
  let parameter = str('parameter')
  if ((vmin !== null || vmax !== null) && !parameter) {
    if (!recordsParameter(meta, LEGACY_FILTER_PARAMETER)) throw new AnalysisError('Choose the run parameter the minimum and maximum apply to.')
    parameter = LEGACY_FILTER_PARAMETER
  }
  const excluded = new Set(str('exclude') ? parseRuns(str('exclude')) : [])
  const queried = filters.length || lo !== null || hi !== null || vmin !== null || vmax !== null || excluded.size
  if (!queried) return parseRuns(String(params.runs ?? ''))
  const candidates = str('runs') ? parseRuns(str('runs')) : Object.keys(meta).map(Number).sort((a, b) => a - b)
  const runs: number[] = []
  for (const run of candidates) {
    const row = meta[String(run)]
    if (excluded.has(run) || !row?.complete || !filters.every(([k, v]) => String(row[k] ?? '').trim().toLowerCase() === v)) continue
    if (lo !== null || hi !== null) {
      const start = row.start_time ? Date.parse(row.start_time) : NaN
      if (!Number.isFinite(start)) continue
      if ((lo !== null && start < lo) || (hi !== null && start >= hi)) continue
    }
    const value = parameter ? runParameter(row, parameter) : null
    if (vmin !== null && (value === null || value < vmin)) continue
    if (vmax !== null && (value === null || value > vmax)) continue
    runs.push(run)
  }
  if (!runs.length) throw new AnalysisError('No completed runs match this query.')
  if (runs.length > 100) throw new AnalysisError('Query matches more than 100 runs. Narrow it with a run list or range.')
  return runs
}

// ─────────────────────────────────────────────────────────── graph checks

interface VNode { id: string; kind: string; params: Record<string, any>; position: { x: number; y: number } }
function validateGraph(graph: unknown, catalog: Record<string, Spec> = CATALOG): { byId: Record<string, VNode>; incoming: Record<string, Record<string, [string, string]>>; order: string[] } {
  if (!isObj(graph) || graph.version !== 1) throw new AnalysisError('Expected a WebDAQ analysis workflow, version 1.')
  const nodes = graph.nodes, edges = graph.edges
  if (!Array.isArray(nodes) || nodes.length < 1 || nodes.length > 50 || !Array.isArray(edges) || edges.length > 150) throw new AnalysisError('A workflow needs 1–50 nodes and at most 150 connections.')
  const byId: Record<string, VNode> = {}, incoming: Record<string, Record<string, [string, string]>> = {}
  for (const node of nodes) {
    if (!isObj(node) || typeof node.id !== 'string' || node.id.length < 1 || node.id.length > 80) throw new AnalysisError('Every node needs a valid ID.')
    const ident = node.id, kind = node.kind
    if (byId[ident] || typeof kind !== 'string' || !(kind in CATALOG)) throw new AnalysisError(`Duplicate ID or unknown node: ${ident}`)
    const sp = catalog[kind]
    const given = node.params ?? {}
    if (!isObj(given) || Object.keys(given).some(k => !(k in sp.params))) throw new AnalysisError(`${ident}: unknown parameters.`)
    const params: Record<string, any> = Object.fromEntries(Object.entries(sp.params).map(([k, def]) => [k, k in given ? given[k] : def.default]))
    if (kind === 'beam_energy' && !['parameter', 'add'].some(k => String(given[k] ?? '').trim())) {
      for (const [k, v] of Object.entries(LEGACY_BEAM_ENERGY)) if (!(k in given)) params[k] = v
    }
    for (const [k, v] of Object.entries(params)) {
      if (sp.params[k].type === 'number') { if (typeof v === 'boolean' || !isNum(v)) throw new AnalysisError(`${ident}: ${k} must be a finite number.`) }
      else if (typeof v !== 'string' || v.length > 1000) throw new AnalysisError(`${ident}: ${k} must be text (up to 1000 characters).`)
    }
    for (const [k, def] of Object.entries(sp.params)) if (def.options && !def.options.includes(params[k])) throw new AnalysisError(`${ident}: invalid ${k}.`)
    if ((kind === 'histogram' || kind === 'roi') && params.min >= params.max) throw new AnalysisError(`${ident}: minimum must be less than maximum.`)
    if (kind === 'histogram' && (!Number.isInteger(params.bins) || params.bins < 1 || params.bins > 4096)) throw new AnalysisError(`${ident}: bins must be an integer from 1 to 4096.`)
    if (kind === 'channel' && ['board', 'channel'].some(k => !Number.isInteger(params[k]) || params[k] < 0)) throw new AnalysisError(`${ident}: board and channel must be non-negative integers.`)
    if (kind === 'load_runs') {
      if (params.runs.trim() || !['target', 'run_type', 'flag', 'exclude', 'date_from', 'date_to', 'voltage_min', 'voltage_max'].some(k => String(params[k] ?? '').trim())) parseRuns(params.runs)
      if (params.time_scale < 0) throw new AnalysisError('Timestamp scale must be positive, or 0 to use the unit stored in the file.')
      if (params.file && (params.file.includes('/') || !params.file.endsWith('.root'))) throw new AnalysisError(`${ident}: choose a ROOT filename inside the run directory.`)
    }
    byId[ident] = { ...(node as any), params }
    incoming[ident] = {}
  }
  for (const e of edges) {
    if (!isObj(e)) throw new AnalysisError('Invalid connection.')
    const { source, target, sourceHandle: output, targetHandle: port } = e
    if (![source, target, output, port].every(v => typeof v === 'string') || !byId[source] || !byId[target]) throw new AnalysisError('Connection refers to a missing node or port.')
    const outType = CATALOG[byId[source].kind].outputs[output], inType = CATALOG[byId[target].kind].inputs[port]
    if (!outType || outType !== inType || port in incoming[target]) throw new AnalysisError(`${target}: incompatible or duplicate connection to ${port}.`)
    incoming[target][port] = [source, output]
  }
  const order: string[] = [], visiting = new Set<string>(), visited = new Set<string>()
  const visit = (id: string) => {
    if (visiting.has(id)) throw new AnalysisError('Workflow contains a cycle.')
    if (visited.has(id)) return
    const need = Object.keys(CATALOG[byId[id].kind].inputs).sort().join(','), have = Object.keys(incoming[id]).sort().join(',')
    if (need !== have) throw new AnalysisError(`${id}: connect all input ports before running.`)
    visiting.add(id)
    for (const [src] of Object.values(incoming[id])) visit(src)
    visiting.delete(id); visited.add(id); order.push(id)
  }
  for (const id of Object.keys(byId)) visit(id)
  return { byId, incoming, order }
}

/** analysis_workflows.validate_draft: a saved graph need not be complete, only well formed. */
function validateDraft(graph: unknown) {
  if (!isObj(graph) || graph.version !== 1) throw new AnalysisError('Expected a version 1 workflow.')
  const { nodes, edges } = graph
  if (!Array.isArray(nodes) || !Array.isArray(edges) || nodes.length > 50 || edges.length > 150) throw new AnalysisError('Workflow exceeds node/connection limits or is malformed.')
  const ids = new Set<string>(), byId: Record<string, any> = {}
  for (const n of nodes) {
    if (!isObj(n) || typeof n.id !== 'string' || !n.id || ids.has(n.id)) throw new AnalysisError('Invalid or duplicate workflow node.')
    if (typeof n.kind !== 'string' || !(n.kind in CATALOG) || !isObj(n.params)) throw new AnalysisError('Unknown node or invalid parameters.')
    if (Object.keys(n.params).some(k => !(k in CATALOG[n.kind].params))) throw new AnalysisError('Unknown workflow parameters.')
    if (!isObj(n.position) || ['x', 'y'].some(k => typeof n.position[k] === 'boolean' || !isNum(n.position[k]))) throw new AnalysisError('Invalid node position.')
    for (const [k, v] of Object.entries(n.params)) {
      if (CATALOG[n.kind].params[k].type === 'number') { if (typeof v === 'boolean' || !isNum(v)) throw new AnalysisError('Numeric parameters must be finite numbers.') }
      else if (typeof v !== 'string' || v.length > 1000) throw new AnalysisError('Text parameters must contain at most 1000 characters.')
    }
    ids.add(n.id); byId[n.id] = n
  }
  const eids = new Set<string>()
  for (const e of edges) {
    if (!isObj(e) || typeof e.source !== 'string' || typeof e.target !== 'string' || !ids.has(e.source) || !ids.has(e.target)) throw new AnalysisError('Connection refers to a missing node.')
    if (typeof e.id !== 'string' || eids.has(e.id) || typeof e.sourceHandle !== 'string' || typeof e.targetHandle !== 'string') throw new AnalysisError('Invalid connection ID or port.')
    eids.add(e.id)
    const out = CATALOG[byId[e.source].kind].outputs[e.sourceHandle], inp = CATALOG[byId[e.target].kind].inputs[e.targetHandle]
    if (!out || out !== inp) throw new AnalysisError('Incompatible workflow ports.')
  }
}

// ─────────────────────────────────────────────────────────── the events

interface RunEvents { dpp: 'DPP-PHA' | 'DPP-PSD'; board: number; ch: Uint8Array; a: Uint16Array; b: Uint16Array; ts: Float64Array; truncated: boolean; total: number }
const eventCache = new Map<string, RunEvents>()
const runKey = (r: RunRecord) => `${r.demo.seed}:${r.run_number}:${r.demo.sim_start_s}:${r.demo.sim_end_s}:${r.demo.timeline.length}`
/** The events of run<N>.root: those of the run's .caendat, regenerated from its record. */
function runEvents(r: RunRecord): RunEvents {
  const key = runKey(r)
  const hit = eventCache.get(key)
  if (hit) return hit
  const kind = r.demo.scenario.detectors
  if (!physicsDataReady(kind)) { void loadPhysicsData(kind).catch(() => {}); throw new NotReady(kind) }
  const rep: Replay | null = r.demo.sim_end_s !== null ? replayRun(r, r.demo.sim_end_s) : null
  if (!rep) throw new AnalysisError(`Run ${r.run_number}: its events could not be regenerated (no board configuration in the run).`)
  const n = rep.total
  const ev: RunEvents = { dpp: rep.dpp, board: rep.boardId, ch: new Uint8Array(n), a: new Uint16Array(n), b: new Uint16Array(n), ts: new Float64Array(n), truncated: rep.truncated, total: n }
  let i = 0
  for (const block of rep.blocks) for (const e of block) { ev.ch[i] = e.ch; ev.a[i] = e.a; ev.b[i] = e.b; ev.ts[i] = e.ts * NS_PER_TICK * 1000; i++ }
  if (eventCache.size >= 6) eventCache.delete(eventCache.keys().next().value as string)
  eventCache.set(key, ev)
  return ev
}
const BRANCHES = (dpp: string) => dpp === 'DPP-PHA'
  ? ['PU', 'SATU', 'LOST', 'Board', 'Channel', 'Timestamp', 'Flags', 'Extras2', 'Energy']
  : ['PU', 'SATU', 'LOST', 'TRIG_LOST', 'Board', 'Channel', 'Timestamp', 'Flags', 'Extras2', 'EnergyShort', 'EnergyLong']

type Calib = null | 'run' | ['linear', number, number]
interface Events { runs: number[]; files: [number, string[]][]; tree: string; energy: string; calibration: Calib; board: number | null; channel: number | null; timestamp: string; time_scale: number; time_offset: number }

class Job {
  warnings: string[] = []
  constructor(public d: Daq, public meta: Record<string, MetaRow>) {}
  warn(t: string) { if (!this.warnings.includes(t)) this.warnings.push(t) }
}

function boardCalibration(job: Job, run: number, board: number): [number, number][] {
  const r = job.d.runs.find(x => x.run_number === run)
  const cfg = r?.demo.config
  const key = cfg ? `${cfg.dgtzs.BoardName}_${cfg.dgtzs.BoardNb}` : ''
  const table = cfg && Number(cfg.dgtzs.BoardNb) === board ? job.d.calib[key] : undefined
  if (!table) { job.warn(`Run ${run}: no calibration file for board ${board}; its energies stay in channels.`); return [] }
  return table
}

/** Per run: the selected events' calibrated energies (and times in seconds from the run start). */
function* chunks(job: Job, ev: Events, withTime = false): Generator<[number, Float64Array, Float64Array | null]> {
  for (const [run, files] of ev.files) {
    for (const name of files) {
      if (ev.tree && ev.tree !== 'Data') throw new AnalysisError(`Run ${run}, ${name}: select an existing event tree.`)
      const r = job.d.runs.find(x => x.run_number === run)!
      const data = runEvents(r)
      const branches = BRANCHES(data.dpp)
      if (!branches.includes(ev.energy)) throw new AnalysisError(`Run ${run}, ${name}: missing ${ev.energy} or Channel. Inspect the ROOT schema; PSD normally uses EnergyLong.`)
      if (withTime && !branches.includes(ev.timestamp)) throw new AnalysisError(`Run ${run}: missing timestamp branch ${ev.timestamp}.`)
      if (data.truncated) job.warn(`Run ${run}: the demo's run files hold the first ${data.total.toLocaleString('en-US')} events of the run; ${name} has those.`)
      let scale = 1e-12
      if (withTime && ev.time_scale) scale = ev.time_scale
      const table = ev.calibration === 'run' ? boardCalibration(job, run, data.board) : null
      if (ev.calibration === 'run' && ev.channel !== null && (ev.board === null || ev.board === data.board)) {
        const row = table?.[ev.channel]
        if (table && table.length && (!row || (row[0] === 0 && row[1] === 1))) job.warn(`Run ${run}: board ${data.board} channel ${ev.channel} is uncalibrated (offset 0, slope 1); its energies stay in channels.`)
      }
      const src = ev.energy === 'EnergyLong' ? data.b : ev.energy === 'EnergyShort' || ev.energy === 'Energy' ? data.a : null
      if (!src) throw new AnalysisError('Select a scalar energy branch.')
      const sel: number[] = []
      for (let i = 0; i < data.total; i++) {
        if (ev.channel !== null && data.ch[i] !== ev.channel) continue
        if (ev.board !== null && data.board !== ev.board) continue
        sel.push(i)
      }
      const energy = new Float64Array(sel.length)
      const times = withTime ? new Float64Array(sel.length) : null
      sel.forEach((i, k) => {
        let v = src[i]
        if (ev.calibration !== null) {
          v += u01(run, 0, i) - 0.5
          if (ev.calibration === 'run') { const row = table?.[data.ch[i]] ?? [0, 1]; v = row[0] + row[1] * v }
          else v = v * ev.calibration[1] + ev.calibration[2]
        }
        energy[k] = v
        if (times) times[k] = data.ts[i] * scale + ev.time_offset
      })
      for (const v of energy) if (!Number.isFinite(v)) throw new AnalysisError(`Run ${run}: non-finite energy values or calibration overflow.`)
      yield [run, energy, times]
    }
  }
}

// ───────────────────────────────────────────────────────── numerical helpers

function invert(m: number[][]): number[][] | null {
  const n = m.length
  const a = m.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))])
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r
    if (Math.abs(a[p][c]) < 1e-300) return null
    ;[a[c], a[p]] = [a[p], a[c]]
    const piv = a[c][c]
    for (let j = 0; j < 2 * n; j++) a[c][j] /= piv
    for (let r = 0; r < n; r++) if (r !== c) { const fct = a[r][c]; if (fct) for (let j = 0; j < 2 * n; j++) a[r][j] -= fct * a[c][j] }
  }
  return a.map(row => row.slice(n))
}
function ndtr(x: number) {
  const z = Math.abs(x) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * z)
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z)
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y)
}
/** Levenberg–Marquardt on Σ w·(y − model)², with box bounds. Returns parameters and JᵀWJ at the end. */
function lm(model: (p: number[]) => number[], y: number[], weights: (mu: number[]) => number[], p0: number[], lower: number[], upper: number[], iters = 200) {
  const clamp = (p: number[]) => p.map((v, i) => Math.min(upper[i], Math.max(lower[i], v)))
  let p = clamp(p0), lambda = 1e-3
  const cost = (q: number[]) => { const mu = model(q), w = weights(mu); return mu.reduce((a, m, i) => a + w[i] * (y[i] - m) ** 2, 0) }
  const jac = (q: number[]) => {
    const base = model(q)
    return q.map((v, k) => {
      const h = 1e-6 * Math.max(Math.abs(v), 1e-3)
      const up = [...q]; up[k] = v + h
      const m1 = model(up)
      return m1.map((x, i) => (x - base[i]) / h)
    })
  }
  let c = cost(p)
  for (let it = 0; it < iters; it++) {
    const mu = model(p), w = weights(mu), J = jac(p)
    const n = p.length
    const A = Array.from({ length: n }, (_, a) => Array.from({ length: n }, (_, b) => J[a].reduce((s, x, i) => s + w[i] * x * J[b][i], 0)))
    const g = Array.from({ length: n }, (_, a) => J[a].reduce((s, x, i) => s + w[i] * x * (y[i] - mu[i]), 0))
    let improved = false
    for (let tries = 0; tries < 12; tries++) {
      const B = A.map((row, a) => row.map((v, b) => (a === b ? v * (1 + lambda) + 1e-12 : v)))
      const inv = invert(B)
      if (!inv) { lambda *= 10; continue }
      const step = inv.map(row => row.reduce((s, v, b) => s + v * g[b], 0))
      const q = clamp(p.map((v, i) => v + step[i]))
      const cq = cost(q)
      if (cq < c) { const rel = (c - cq) / Math.max(c, 1e-30); p = q; c = cq; lambda = Math.max(lambda / 10, 1e-12); improved = true; if (rel < 1e-10) it = iters; break }
      lambda *= 10
    }
    if (!improved) break
  }
  const mu = model(p), w = weights(mu), J = jac(p)
  const info = Array.from({ length: p.length }, (_, a) => Array.from({ length: p.length }, (_, b) => J[a].reduce((s, x, i) => s + w[i] * x * J[b][i], 0)))
  return { p, info, mu }
}
function pairs(text: string): [number, number][] {
  let data: unknown
  try { data = JSON.parse(text) } catch { data = null }
  if (!Array.isArray(data) || data.length < 2 || data.length > 100 || data.some(r => !Array.isArray(r) || r.length !== 2 || !r.every(isNum))) throw new AnalysisError('Enter 2–100 finite [x, y] pairs as JSON.')
  const out = (data as [number, number][]).map(r => [r[0], r[1]] as [number, number]).sort((a, b) => a[0] - b[0])
  for (let i = 1; i < out.length; i++) if (out[i][0] <= out[i - 1][0]) throw new AnalysisError('Reference x values must be distinct.')
  return out
}
const interp = (x: number, xs: number[], ys: number[]) => {
  if (x <= xs[0]) return ys[0]
  for (let i = 1; i < xs.length; i++) if (x <= xs[i]) return ys[i - 1] + ((ys[i] - ys[i - 1]) * (x - xs[i - 1])) / (xs[i] - xs[i - 1])
  return ys[ys.length - 1]
}
function windowMask(edges: number[], low: number, high: number): boolean[] {
  if (low >= high || low < edges[0] || high > edges[edges.length - 1]) throw new AnalysisError('Window must lie within the spectrum and have positive width.')
  const mask = edges.slice(0, -1).map((e, i) => { const c = (e + edges[i + 1]) / 2; return c > low && c < high })
  if (!mask.some(Boolean)) throw new AnalysisError('Window contains no bins; use finer binning.')
  return mask
}
function area(value: number, variance: number, extra: Record<string, unknown> = {}) {
  if (!Number.isFinite(value) || !Number.isFinite(variance) || variance < 0) throw new AnalysisError('Non-finite result or invalid variance.')
  return { value, error: Math.sqrt(variance), ...extra }
}
function duration(row: MetaRow | undefined) {
  const a = row?.start_time ? Date.parse(row.start_time) : NaN, b = row?.end_time ? Date.parse(row.end_time) : NaN
  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new AnalysisError('Valid run start/end times are required.')
  const v = (b - a) / 1000
  if (v <= 0) throw new AnalysisError('Measurement duration must be positive.')
  return v
}
/** run_data's 10 s gap rule, cut at the bin edges (analysis_nodes.charge_per_bin). */
function chargePerBin(t: number[], v: number[], edges: number[], lo: number, hi: number): [number[], number[]] {
  type P = [number, number, number, number, number] // a, b, level, slope, origin
  const pieces: P[] = []
  for (let i = 0; i + 1 < t.length; i++) {
    const dt = t[i + 1] - t[i]
    if (dt > 0 && dt <= MAX_GAP_S) pieces.push([t[i], t[i + 1], v[i], (v[i + 1] - v[i]) / dt, t[i]])
  }
  if (t.length && lo < t[0] && Math.min(t[0], hi) - lo <= MAX_GAP_S) pieces.unshift([lo, Math.min(t[0], hi), v[0], 0, lo])
  if (t.length && hi > t[t.length - 1] && hi - Math.max(t[t.length - 1], lo) <= MAX_GAP_S) pieces.push([Math.max(t[t.length - 1], lo), hi, v[v.length - 1], 0, Math.max(t[t.length - 1], lo)])
  const charge: number[] = [], covered: number[] = []
  for (let k = 0; k + 1 < edges.length; k++) {
    const e0 = Math.max(edges[k], lo), e1 = Math.min(edges[k + 1], hi)
    let q = 0, c = 0
    for (const [a, b, level, slope, origin] of pieces) {
      const x0 = Math.max(a, e0), x1 = Math.min(b, e1)
      if (x1 <= x0) continue
      q += level * (x1 - x0) + (slope / 2) * ((x1 - origin) ** 2 - (x0 - origin) ** 2)
      c += x1 - x0
    }
    charge.push(q); covered.push(c)
  }
  return [charge, covered]
}

// ───────────────────────────────────────────────────────────── execution

type Spectrum = { edges: number[]; series: { run: number; counts: number[]; variance: number[]; [k: string]: unknown }[] }
type Series = Record<string, { value: number; error?: number; [k: string]: unknown }>

function execute(d: Daq, graph: G, meta: Record<string, MetaRow>, onNode: (id: string) => void): AnalysisResult {
  const { byId, incoming, order } = validateGraph(graph)
  const job = new Job(d, meta)
  const outputs: Record<string, Record<string, any>> = {}
  const summaries: Record<string, unknown> = {}
  const plots: AnalysisPlot[] = []
  const provenance: Record<string, { metadata: MetaRow; files: { name: string; bytes: number; mtime_ns: number }[] }> = {}
  const st = S(d)
  let resultBins = 0
  for (const ident of order) {
    const node = byId[ident], kind = node.kind, p = node.params
    onNode(ident)
    const args: Record<string, any> = Object.fromEntries(Object.entries(incoming[ident]).map(([k, [src, port]]) => [k, outputs[src][port]]))
    try {
      let result: Record<string, any> = {}
      if (kind === 'load_runs') {
        const runs = resolveRuns(p, meta)
        const files: [number, string[]][] = []
        for (const run of runs) {
          if (!meta[String(run)]?.complete) throw new AnalysisError(`Run ${run} is missing or not completed.`)
          const conv = st.converted[String(run)]
          if (!conv || (p.file && p.file !== conv.name)) throw new AnalysisError(`Run ${run}: no matching ROOT file. Convert this run first.`)
          files.push([run, [conv.name]])
          const src = (provenance[String(run)] ??= { metadata: meta[String(run)], files: [] })
          if (!src.files.some(x => x.name === conv.name)) src.files.push({ name: conv.name, bytes: conv.bytes, mtime_ns: Math.round(conv.at_s * 1e9) })
        }
        result = { events: { runs, files, tree: p.tree, energy: p.energy, calibration: null, board: null, channel: null, timestamp: p.timestamp, time_scale: p.time_scale, time_offset: p.time_offset } as Events }
        if (p.time_scale) job.warn(`${ident}: timestamps scaled by the typed ${p.time_scale} s per unit instead of the file's TimestampUnit.`)
      } else if (kind === 'database') {
        result = { metadata: meta }
      } else if (kind === 'calibrate') {
        result = { events: { ...args.events, calibration: p.source === 'run' ? 'run' : ['linear', p.slope, p.intercept] } }
      } else if (kind === 'channel') {
        result = { events: { ...args.events, board: Math.trunc(p.board), channel: Math.trunc(p.channel) } }
      } else if (kind === 'roi' || kind === 'histogram') {
        const ev = args.events as Events
        if (ev.channel === null) throw new AnalysisError('Connect a Channel Energy node to select the detector first.')
        if (kind === 'histogram') {
          resultBins += ev.runs.length * p.bins
          if (resultBins > 1_000_000) throw new AnalysisError('Workflow exceeds one million output bins. Reduce runs, histograms or bins.')
        }
        const values: Record<string, any> = Object.fromEntries(ev.runs.map(r => [String(r), kind === 'roi' ? 0 : new Array<number>(p.bins).fill(0)]))
        for (const [run, energy] of chunks(job, ev)) {
          if (kind === 'roi') { let n = 0; for (const e of energy) if (e > p.min && e < p.max) n++; values[String(run)] += n }
          else {
            const h = values[String(run)] as number[], w = (p.max - p.min) / p.bins
            for (const e of energy) { if (e < p.min || e > p.max) continue; h[Math.min(p.bins - 1, Math.floor((e - p.min) / w))]++ }
          }
        }
        if (kind === 'roi') result = { counts: values }
        else {
          const edges = Array.from({ length: p.bins + 1 }, (_, i) => p.min + ((p.max - p.min) * i) / p.bins)
          plots.push({ node: ident, kind: 'histogram', title: p.title, edges, series: ev.runs.map(r => ({ run: r, counts: values[String(r)] })) })
          result = {
            spectrum: { edges, series: ev.runs.map(r => ({ run: r, counts: values[String(r)], variance: [...values[String(r)]] })) } as Spectrum,
            entries_in_range: Object.fromEntries(ev.runs.map(r => [String(r), (values[String(r)] as number[]).reduce((a, x) => a + x, 0)])),
          }
        }
      } else if (kind === 'yield') {
        const values: Series = {}
        for (const [run, counts] of Object.entries(args.counts as Record<string, any>)) {
          const charge = args.metadata[run]?.charge_uC
          if (!isNum(charge) || charge <= 0) throw new AnalysisError(`Run ${run}: saved charge must be positive to calculate yield.`)
          const value = isObj(counts) ? counts.value : counts
          const error = isObj(counts) ? counts.error : countError(counts)
          values[run] = { value: value / charge, error: error / charge, counts: value, charge_uC: charge }
          if (!isObj(counts) && counts === 0) values[run].upper_limit_84 = ZERO_COUNT_ERROR / charge
        }
        result = { values }
      } else if (kind === 'beam_energy') {
        const values: Series = {}
        let keys = [p.parameter, p.add].map((k: string) => k.trim()).filter(Boolean)
        if (!keys.length) {
          if (!LEGACY_SUM_PARAMETERS.some(k => recordsParameter(args.metadata, k))) throw new AnalysisError(`${ident}: choose the run parameter this node reads.`)
          keys = [...LEGACY_SUM_PARAMETERS]
        }
        for (const run of (args.events as Events).runs) {
          const row = args.metadata[String(run)]
          const nums = keys.map(k => runParameter(row, k))
          if (nums.some(x => x === null)) throw new AnalysisError(`Run ${run}: no number recorded for the run parameter ${keys.filter((_, i) => nums[i] === null).join(', ')}.`)
          const value = p.scale * (nums as number[]).reduce((a, x) => a + x, 0) + p.offset
          if (!Number.isFinite(value)) throw new AnalysisError(`Run ${run}: the value must be finite.`)
          values[String(run)] = { value }
        }
        result = { values }
      } else if (kind === 'plot') {
        const xs = Object.keys(args.x).sort().join(','), ys = Object.keys(args.y).sort().join(',')
        if (xs !== ys) throw new AnalysisError('X and Y must contain exactly the same runs.')
        const points = Object.entries(args.y as Series).map(([run, y]) => ({ run: Number(run), x: args.x[run].value, y: y.value, error: y.error ?? 0 }))
        plots.push({ node: ident, kind: 'series', title: p.title, x_label: p.x_label, y_label: p.y_label, points: [...points].sort((a, b) => a.x - b.x) })
        result = { points }
      } else {
        const [res, extra] = runNode(job, kind, p, args, ident)
        resultBins += extra.reduce((a, pl) => a + (pl.kind === 'histogram' ? pl.series.reduce((x, r) => x + r.counts.length, 0) : pl.points.length), 0)
        if (resultBins > 1_000_000) throw new AnalysisError('Workflow exceeds one million output bins/points.')
        plots.push(...extra)
        result = res
      }
      outputs[ident] = result
      if ('events' in result) {
        const ev = result.events as Events
        const cal = ev.calibration === null ? 'none (raw Energy values)' : ev.calibration === 'run' ? "each run's own calibration (data/run<N>/<board>_<id>.cal)" : { slope: ev.calibration[1], intercept: ev.calibration[2] }
        summaries[ident] = { runs: ev.runs, energy_branch: ev.energy, calibration: cal, board: ev.board, channel: ev.channel }
      } else if ('current' in result) {
        summaries[ident] = { runs: Object.fromEntries(Object.entries(result.current as Record<string, any>).map(([r, row]) => [r, { samples: row.time.length, column: p.column }])) }
      } else if (kind === 'database') summaries[ident] = { source: 'Active experiment database (read only)' }
      else summaries[ident] = result
    } catch (e) {
      if (e instanceof NotReady || e instanceof AnalysisStopped) throw e
      const msg = e instanceof Error ? e.message : String(e)
      throw new AnalysisError(`${ident} (${CATALOG[kind].label}): ${msg}`)
    }
  }
  return {
    nodes: summaries, plots, provenance, workflow: graph, warnings: job.warnings,
    notes: [
      'SIMULATED DATA: the events are regenerated in the browser from the demo run record (the same events as the run\'s .caendat); not a measurement.',
      'ROI bounds are exclusive; histogram bins follow NumPy conventions.',
      'Calibrated integer energies are spread uniformly over their channel (±0.5) before calibrating, with a fixed seed: no picket-fence bins, and the same values in every node.',
      'Time normalisation (background scaled by time) uses the wall-clock run duration, not the live time.',
      'An empty count gets the Gehrels 84 % upper limit (1.841 counts) as its error.',
      'Errors propagate counting and fit variance; efficiency may add a shared systematic. Charge/calibration uncertainties are not propagated. Shared backgrounds correlate different runs.',
      'Charge comes from the saved run database in µC; the x value is the run parameter the workflow reads, with its scale and offset.',
    ],
  } as AnalysisResult
}

function runNode(job: Job, kind: string, p: Record<string, any>, args: Record<string, any>, ident: string): [Record<string, any>, AnalysisPlot[]] {
  const plots: AnalysisPlot[] = []
  const spectrumPlot = (s: Spectrum, title: string): AnalysisPlot => ({ node: ident, kind: 'histogram', title, edges: s.edges, series: s.series })
  if (kind === 'apply_calibration') return [{ events: { ...args.events, calibration: ['linear', args.calibration.slope, args.calibration.intercept] } }, []]
  if (kind === 'calibration_fit') {
    const data = pairs(p.points), n = data.length
    const mx = data.reduce((a, r) => a + r[0], 0) / n, my = data.reduce((a, r) => a + r[1], 0) / n
    const sxx = data.reduce((a, r) => a + (r[0] - mx) ** 2, 0), sxy = data.reduce((a, r) => a + (r[0] - mx) * (r[1] - my), 0)
    const slope = sxx > 0 ? sxy / sxx : NaN, intercept = my - slope * mx
    if (!(slope > 0)) throw new AnalysisError('Calibration must have a positive slope and independent reference points.')
    const delta = data.map(([x, y]) => y - (slope * x + intercept))
    let covariance: number[][] | null = null
    if (n > 2) {
      const s2 = delta.reduce((a, r) => a + r * r, 0) / (n - 2)
      const sx = data.reduce((a, r) => a + r[0], 0), sx2 = data.reduce((a, r) => a + r[0] ** 2, 0)
      const det = n * sx2 - sx * sx
      covariance = [[(s2 * n) / det, (-s2 * sx) / det], [(-s2 * sx) / det, (s2 * sx2) / det]]
    }
    const cal = { slope, intercept, covariance, residuals_keV: delta, rms_keV: Math.sqrt(delta.reduce((a, r) => a + r * r, 0) / n) }
    plots.push({ node: ident, kind: 'series', title: 'Calibration residuals', x_label: 'ADC', y_label: 'Residual (keV)', points: data.map(([x], i) => ({ run: i, x, y: delta[i], error: 0 })) })
    return [{ calibration: cal }, plots]
  }
  if (kind === 'rebin') {
    const src = args.spectrum as Spectrum, n = p.factor
    if (!Number.isInteger(n) || n < 1) throw new AnalysisError('Rebin factor must be a positive integer.')
    if ((src.edges.length - 1) % n) throw new AnalysisError('Rebin factor must divide the number of bins exactly.')
    const merge = (a: number[]) => Array.from({ length: a.length / n }, (_, i) => a.slice(i * n, i * n + n).reduce((x, y) => x + y, 0))
    const out: Spectrum = { edges: src.edges.filter((_, i) => i % n === 0), series: src.series.map(r => ({ ...r, counts: merge(r.counts), variance: merge(r.variance) })) }
    return [{ spectrum: out }, [spectrumPlot(out, 'Rebinned spectrum')]]
  }
  if (kind === 'background') {
    const sig = args.signal as Spectrum, bg = args.background as Spectrum
    if (JSON.stringify(sig.edges) !== JSON.stringify(bg.edges)) throw new AnalysisError('Signal and background must have identical bin edges.')
    if (sig.series.some(r => bg.series.some(b => b.run === r.run))) throw new AnalysisError('Signal and background must be independent runs.')
    const norm = p.normalisation
    const exposure = (run: number) => {
      const row = args.metadata[String(run)]
      const v = norm === 'time' ? duration(row) : row?.charge_uC
      if (!isNum(v) || v <= 0) throw new AnalysisError(`Run ${run}: positive ${norm} exposure required.`)
      return v
    }
    const nb = sig.edges.length - 1
    const counts = new Array<number>(nb).fill(0), variance = new Array<number>(nb).fill(0)
    for (const r of bg.series) r.counts.forEach((c, i) => { counts[i] += c; variance[i] += r.variance[i] })
    const total = norm !== 'manual' ? bg.series.reduce((a, r) => a + exposure(r.run), 0) : 1
    const rows = sig.series.map(r => {
      const scale = norm !== 'manual' ? exposure(r.run) / total : p.scale
      if (scale < 0) throw new AnalysisError('Background scale must be non-negative.')
      return { ...r, counts: r.counts.map((c, i) => c - scale * counts[i]), variance: r.variance.map((v, i) => v + scale ** 2 * variance[i]), background_scale: scale, background_runs: bg.series.map(b => b.run) }
    })
    const out: Spectrum = { edges: sig.edges, series: rows }
    return [{ spectrum: out }, [spectrumPlot(out, 'Background-subtracted spectrum')]]
  }
  if (kind === 'spectrum_roi' || kind === 'sideband' || kind === 'peak_fit') {
    const src = args.spectrum as Spectrum, edges = src.edges
    const widths = edges.slice(1).map((e, i) => e - edges[i])
    const mask = windowMask(edges, p.min, p.max)
    const centres = edges.slice(0, -1).map((e, i) => (e + edges[i + 1]) / 2)
    const values: Series = {}, diagnostics: Record<string, unknown> = {}
    for (const row of src.series) {
      const y = row.counts, vr = row.variance
      let value = 0, variance = 0
      mask.forEach((m, i) => { if (m) { value += y[i]; variance += vr[i] } })
      if (kind === 'sideband') {
        if (!(p.left_min < p.left_max && p.left_max <= p.min && p.min < p.max && p.max <= p.right_min && p.right_min < p.right_max)) throw new AnalysisError('Sidebands must bracket the ROI without overlap.')
        const l = windowMask(edges, p.left_min, p.left_max), r = windowMask(edges, p.right_min, p.right_max)
        const side = l.map((x, i) => x || r[i])
        const wm = widths.reduce((a, w, i) => a + (mask[i] ? w : 0), 0), ws = widths.reduce((a, w, i) => a + (side[i] ? w : 0), 0)
        const scale = wm / ws
        let sy = 0, sv = 0
        side.forEach((m, i) => { if (m) { sy += y[i]; sv += vr[i] } })
        value -= scale * sy; variance += scale ** 2 * sv
      }
      if (kind === 'peak_fit') {
        const idx = mask.map((m, i) => (m ? i : -1)).filter(i => i >= 0)
        if (idx.length <= 5 || p.sigma <= 0 || !(p.min < p.centroid && p.centroid < p.max)) throw new AnalysisError('Fit needs >5 bins, positive sigma and an initial centroid inside the window.')
        const low = idx.map(i => edges[i]), high = idx.map(i => edges[i + 1]), origin = (p.min + p.max) / 2
        const model = (q: number[]) => idx.map((_, k) => q[0] * (ndtr((high[k] - q[1]) / q[2]) - ndtr((low[k] - q[1]) / q[2])) + q[3] * (high[k] - low[k]) + (q[4] * ((high[k] - origin) ** 2 - (low[k] - origin) ** 2)) / 2)
        const yin = idx.map(i => y[i]), vin = idx.map(i => vr[i])
        const err = vin.map(v => Math.sqrt(Math.max(v, 1)))
        const dens = idx.map(i => y[i] / widths[i]).sort((a, b) => a - b)
        const baseline = dens.length % 2 ? dens[(dens.length - 1) / 2] : (dens[dens.length / 2 - 1] + dens[dens.length / 2]) / 2
        const wsum = idx.reduce((a, i) => a + widths[i], 0)
        const initial = [Math.max(1, yin.reduce((a, x) => a + x, 0) - baseline * wsum), p.centroid, p.sigma, baseline, 0]
        const lower = [0, p.min, Math.min(...widths) / 10, -Infinity, -Infinity], upper = [Infinity, p.max, p.max - p.min, Infinity, Infinity]
        const plain = vr.every((v, i) => Math.abs(v - y[i]) < 1e-9) && y.every(v => v >= 0 && Math.abs(v - Math.round(v)) < 1e-9)
        const poisson = plain && Math.min(...yin) < 20
        let fit = lm(model, yin, () => err.map(e => 1 / e ** 2), initial, lower, upper)
        if (poisson) for (let k = 0; k < 6; k++) fit = lm(model, yin, mu => mu.map(m => 1 / Math.max(m, 1e-6)), fit.p, lower, upper, 60)
        let cov = invert(fit.info)
        if (poisson && (!cov || !cov.every(r => r.every(Number.isFinite)) || cov[0][0] <= 0)) {
          const free = [0, 3, 4], sub = invert(free.map(a => free.map(b => fit.info[a][b])))
          cov = sub ? fit.p.map((_, a) => fit.p.map((__, b) => (free.includes(a) && free.includes(b) ? sub[free.indexOf(a)][free.indexOf(b)] : 0))) : null
        }
        if (!cov || !cov.every(r => r.every(Number.isFinite)) || cov[0][0] <= 0 || (!poisson && fit.p[0] <= 0)) throw new AnalysisError('Peak fit is unconstrained; adjust the window or binning.')
        const predicted = fit.mu, residual = yin.map((v, k) => v - predicted[k])
        value = fit.p[0]; variance = cov[0][0]
        const dof = idx.length - 5
        const quality = poisson
          ? { method: 'Poisson likelihood (Cash)', cash_per_dof: (2 * predicted.reduce((a, m, k) => a + m - yin[k] + (yin[k] > 0 ? yin[k] * Math.log(yin[k] / Math.max(m, 1e-12)) : 0), 0)) / dof }
          : { method: 'weighted least squares', reduced_chi_square: residual.reduce((a, r, k) => a + (r / err[k]) ** 2, 0) / dof }
        diagnostics[String(row.run)] = { area: value, centroid: fit.p[1], sigma: fit.p[2], covariance: cov, ...quality, model: 'bin-integrated Gaussian + linear background; total Gaussian area', residuals: residual }
        const fitLine = mask.map((m, i) => (m ? predicted[idx.indexOf(i)] : null))
        plots.push({ node: `${ident}-${row.run}`, kind: 'histogram', title: `Peak fit · run ${row.run}`, edges, series: [row], fit: fitLine })
        void centres
      }
      values[String(row.run)] = kind === 'spectrum_roi' && variance === 0 && value === 0 ? area(0, ZERO_COUNT_ERROR ** 2, { upper_limit_84: ZERO_COUNT_ERROR }) : area(value, variance)
    }
    return [{ counts: values, values, diagnostics }, plots]
  }
  if (kind === 'efficiency') {
    const curve = pairs(p.curve)
    if (curve.some(r => r[1] <= 0 || r[1] > 1) || !(curve[0][0] <= p.energy && p.energy <= curve[curve.length - 1][0]) || !(p.relative_error >= 0 && p.relative_error <= 1)) {
      throw new AnalysisError('Efficiency must be in (0,1], with energy inside the curve and relative error in [0,1].')
    }
    const eff = interp(p.energy, curve.map(r => r[0]), curve.map(r => r[1]))
    const values: Series = {}
    for (const [run, v] of Object.entries(args.values as Series)) {
      const value = v.value / eff, stat = (v.error ?? 0) / eff
      values[run] = area(value, stat ** 2 + (value * p.relative_error) ** 2, { efficiency: eff, statistical_error: stat, systematic_error: Math.abs(value * p.relative_error) })
    }
    return [{ values }, []]
  }
  if (kind === 'arithmetic') {
    const a = args.a as Series, b = args.b as Series
    if (Object.keys(a).sort().join() !== Object.keys(b).sort().join()) throw new AnalysisError('Arithmetic inputs must have the same runs.')
    const rho = p.correlation
    if (!(rho >= -1 && rho <= 1)) throw new AnalysisError('Correlation must lie in [−1,1].')
    const values: Series = {}
    for (const [run, av] of Object.entries(a)) {
      const x = av.value, y = b[run].value, sx = av.error ?? 0, sy = b[run].error ?? 0
      let value: number, dx: number, dy: number
      if (p.operation === 'add') [value, dx, dy] = [x + y, 1, 1]
      else if (p.operation === 'subtract') [value, dx, dy] = [x - y, 1, -1]
      else if (p.operation === 'multiply') [value, dx, dy] = [x * y, y, x]
      else { if (y === 0) throw new AnalysisError(`Run ${run}: division by zero.`); [value, dx, dy] = [x / y, 1 / y, -x / y ** 2] }
      values[run] = area(value, Math.max(0, (dx * sx) ** 2 + (dy * sy) ** 2 + 2 * rho * dx * dy * sx * sy))
    }
    return [{ values }, []]
  }
  if (kind === 'load_current') {
    if (!p.column.trim()) throw new AnalysisError('Choose a recorded current column (for example Ch0(uA) or Current(uA)).')
    const columns = ['Time(s)', 'Ch0(uA)', 'Ch1(uA)', 'Ch2(uA)', 'Ch3(uA)']
    const rows: Record<string, unknown> = {}
    for (const run of (args.events as Events).runs) {
      const r = job.d.runs.find(x => x.run_number === run)
      if (!r || !r.demo.current) throw new AnalysisError(`Run ${run}: missing or external current log.`)
      if (!columns.slice(1).includes(p.column)) throw new AnalysisError(`Run ${run}: choose one of ['${columns.slice(1).join("', '")}']`)
      const col = columns.indexOf(p.column)
      const samples = currentRows(job.d, r)
      if (samples.length < 2) throw new AnalysisError('Current log requires finite, strictly increasing samples.')
      const dur = Math.max(0, (r.demo.sim_end_s ?? r.demo.sim_start_s) - r.demo.sim_start_s)
      rows[String(run)] = { time: samples.map(s => s[0]), current: samples.map(s => s[col]), window: [0, dur] }
    }
    return [{ current: rows }, []]
  }
  if (kind === 'rate_time') {
    const ev = args.events as Events
    if (ev.channel === null || p.width <= 0 || p.min >= p.max) throw new AnalysisError('Select a detector, positive time bin, and valid ROI.')
    const bins: Record<string, number[]> = {}, counts: Record<string, number[]> = {}
    for (const run of ev.runs) {
      const stop = p.stop || duration(args.metadata[String(run)])
      if (!(p.start >= 0 && p.start < stop) || Math.ceil((stop - p.start) / p.width) > 4096) throw new AnalysisError('Time range needs 1–4096 bins and a non-negative start.')
      const e: number[] = []
      for (let t = p.start; t < stop - 1e-12; t += p.width) e.push(t)
      e.push(stop)
      bins[String(run)] = e; counts[String(run)] = new Array<number>(e.length - 1).fill(0)
    }
    for (const [run, energy, times] of chunks(job, ev, true)) {
      const e = bins[String(run)], c = counts[String(run)]
      energy.forEach((en, i) => {
        if (!(en > p.min && en < p.max)) return
        const t = times![i]
        if (t < e[0] || t > e[e.length - 1]) return
        let k = Math.floor((t - e[0]) / p.width)
        if (k >= c.length) k = c.length - 1
        c[k]++
      })
    }
    const rows = Object.fromEntries(Object.entries(counts).map(([run, v]) => {
      const e = bins[run], w = e.slice(1).map((x, i) => x - e[i])
      return [run, { edges: e, counts: v, values: v.map((n, i) => n / w[i]), errors: v.map((n, i) => countError(n) / w[i]) }]
    }))
    return [{ time_series: { rows, unit: 'Counts/s' } }, []]
  }
  if (kind === 'yield_time') {
    const series = args.time_series, cur = args.current
    if (Object.keys(series.rows).sort().join() !== Object.keys(cur).sort().join()) throw new AnalysisError('Current and rate runs must match.')
    const rows: Record<string, unknown> = {}
    for (const [run, row] of Object.entries(series.rows as Record<string, any>)) {
      if (!('counts' in row)) throw new AnalysisError('Connect a counting-rate output.')
      const s = cur[run]
      const [charge, covered] = chargePerBin(s.time, s.current, row.edges, s.window[0], s.window[1])
      const widths = row.edges.slice(1).map((x: number, i: number) => x - row.edges[i])
      const empty = charge.filter(q => q <= 0).length
      const gaps = charge.filter((q, i) => q > 0 && covered[i] < widths[i] - 1e-9).length
      if (empty === charge.length) throw new AnalysisError(`Run ${run}: no time bin has positive charge; check the current column and the time range.`)
      if (empty) job.warn(`Run ${run}: ${empty} time bin(s) without charge (outside the run, no current, or a gap of more than 10 s in the log) are left out of the yield.`)
      if (gaps) job.warn(`Run ${run}: ${gaps} time bin(s) are partly not covered by current readings; their charge leaves the silent time out, as the run charge does.`)
      rows[run] = {
        edges: row.edges, values: row.counts.map((n: number, i: number) => (charge[i] > 0 ? n / charge[i] : null)),
        errors: row.counts.map((n: number, i: number) => (charge[i] > 0 ? countError(n) / charge[i] : null)), charge_uC: charge, covered_s: covered,
      }
    }
    return [{ time_series: { rows, unit: 'Counts/µC' } }, []]
  }
  if (kind === 'plot_time' || kind === 'plot_current') {
    const points: { run: number; x: number; y: number; error: number }[] = []
    let unit: string
    if (kind === 'plot_current') {
      for (const [run, row] of Object.entries(args.current as Record<string, any>)) {
        const stride = Math.max(1, Math.ceil(row.time.length / 4096))
        for (let i = 0; i < row.time.length; i += stride) points.push({ run: Number(run), x: row.time[i], y: row.current[i], error: 0 })
      }
      unit = 'Current (µA)'
    } else {
      for (const [run, row] of Object.entries(args.time_series.rows as Record<string, any>)) {
        row.values.forEach((v: number | null, i: number) => { if (v !== null) points.push({ run: Number(run), x: (row.edges[i] + row.edges[i + 1]) / 2, y: v, error: row.errors[i] }) })
      }
      unit = args.time_series.unit
    }
    plots.push({ node: ident, kind: 'time', title: p.title, x_label: 'Elapsed time (s)', y_label: unit, points })
    return [{ samples: points.length }, plots]
  }
  throw new AnalysisError(`Unknown analysis node: ${kind}`)
}

// ─────────────────────────────────────────────────── conversions and jobs

const convSeconds = (r: RunRecord) => 1.5 + Math.min(50000, r.demo.events.reduce((a, b) => a + b, 0)) / 25000
function advanceBatch(d: Daq, s: AnState) {
  const b = s.batch
  if (b.state !== 'running') return
  let stopped = false
  for (const row of b.runs) {
    if (row.state === 'skipped' || row.start_s === undefined || row.end_s === undefined) continue
    if (['done', 'failed', 'stopped'].includes(row.state)) continue
    if (d.simT < row.start_s) {
      // Not started yet: none is started once a run is on.
      if (d.running || stopped) { row.state = 'stopped'; row.message = RUN_STARTED; stopped = true }
      continue
    }
    if (d.simT < row.end_s) { row.state = 'running'; row.message = 'RUReader running (simulated in the browser)…'; continue }
    const r = d.runs.find(x => x.run_number === row.run)
    const entries = r ? Math.min(50000, r.demo.events.reduce((a, x) => a + x, 0)) : 0
    row.state = 'done'
    row.entries = entries
    row.message = [
      `RUReader -i data/run${row.run} -o data/run${row.run}/run${row.run}.root  (simulated in the browser)`,
      `Boards: ${r?.demo.config ? `${r.demo.config.dgtzs.BoardName} ${r.demo.config.dgtzs.BoardNb}` : '—'}`,
      `Events written: ${entries.toLocaleString('en-US')}`,
      'Done.',
    ].join('\n')
    s.converted[String(row.run)] = { name: `run${row.run}.root`, bytes: 4096 + entries * 22, entries, at_s: row.end_s }
  }
  if (b.runs.every(r => !['queued', 'running'].includes(r.state))) {
    b.state = b.runs.some(r => r.state === 'failed') ? 'failed' : b.runs.some(r => r.state === 'stopped') ? 'stopped' : 'done'
  }
}

function jobView(d: Daq, s: AnState, j: JobRec): AnalysisJob {
  if (j.state === 'running') {
    if (d.running) { j.state = 'stopped'; j.message = RUN_STARTED; j.node = null }
    else if (d.simT < j.ready_s) {
      const frac = Math.max(0, Math.min(0.999, (d.simT - j.started_s) / Math.max(1e-6, j.ready_s - j.started_s)))
      j.node = j.order[Math.floor(frac * j.order.length)] ?? null
    } else {
      try {
        j.result = execute(d, j.graph, j.metadata, id => { j.node = id })
        JSON.stringify(j.result)
        j.state = 'done'
      } catch (e) {
        if (e instanceof NotReady) { j.ready_s = d.simT + 0.5; j.node = j.order[0] ?? null }
        else { j.state = 'failed'; j.message = e instanceof Error ? e.message : String(e) }
      }
    }
  }
  const out: AnalysisJob = { id: j.id, state: j.state, ...(j.node !== undefined ? { node: j.node as string } : {}) } as AnalysisJob
  if (j.result) out.result = j.result
  if (j.message) out.message = j.message
  void s
  return out
}

// ───────────────────────────────────────────────────────────────── routes

export default function analysis(r: Router, d: Daq) {
  const guard = (fn: () => Res): Res => {
    try { return fn() } catch (e) {
      if (e instanceof AnalysisError) return fail(400, { message: e.message })
      throw e
    }
  }
  const payload = (body: unknown): Record<string, any> => {
    if (!isObj(body)) throw new AnalysisError('Expected a JSON object.')
    if (JSON.stringify(body).length > 1_000_000) throw new AnalysisError('Workflow exceeds the 1 MB limit.')
    return body
  }
  const busy = (s: AnState) => s.batch.state === 'running' || s.jobs.some(j => j.state === 'running' && (jobView(d, s, j), j.state === 'running'))

  r.get('/analysis/context', () => guard(() => {
    const s = S(d)
    const active = s.library.workflows.find(w => w.id === s.library.active_id) ?? null
    const out: AnalysisContext = {
      project_id: (mix(d.seed, 0x5eed) >>> 0).toString(16).padStart(8, '0') + 'de30a11c',
      project_name: 'webdaq-demo-experiment', catalog: catalogFor(d), run_parameters: numberParameters(d), examples: examples(),
      workflow: active ? clone(active.graph) : null,
      active_workflow: active ? { id: active.id, name: active.name, description: active.description, updated_at: active.updated_at } : null,
      warning: null, uproot_missing: null, run_active: d.running,
    }
    return ok(out)
  }))
  r.get('/analysis/runs', () => {
    const s = S(d)
    const runs: Record<string, AnalysisRunFormat> = {}
    for (const x of d.runs) runs[String(x.run_number)] = { format: 'caendat', converted: !!s.converted[String(x.run_number)], analysable: true, reason: null }
    return ok({ runs })
  })
  r.get('/analysis/workflows', () => {
    const s = S(d)
    const rows: SavedAnalysisWorkflow[] = s.library.workflows.map(({ graph: _g, ...w }) => w)
    return ok({ workflows: rows })
  })
  const save = (body: unknown, ident?: string): Res => guard(() => {
    const s = S(d)
    const b = payload(body)
    const name = b.name, description = b.description ?? ''
    if (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 100) throw new AnalysisError('Give the workflow a name (1–100 characters).')
    if (typeof description !== 'string' || description.length > 2000) throw new AnalysisError('Description must be text of at most 2000 characters.')
    validateDraft(b.graph)
    const existing = ident ? s.library.workflows.find(w => w.id === ident) : undefined
    if (ident && !existing) throw new AnalysisError('Workflow no longer exists. Save a copy instead.')
    if (!existing && s.library.workflows.length >= 50) throw new AnalysisError('This experiment already has 50 saved workflows.')
    const row = { id: ident ?? d.newId('wf'), name: name.trim(), description: description.trim(), graph: clone(b.graph) as G, updated_at: new Date(d.clock.now()).toISOString() }
    if (existing) s.library.workflows[s.library.workflows.indexOf(existing)] = row
    else s.library.workflows.push(row)
    s.library.active_id = row.id
    return ok(clone(row), ident ? 200 : 201)
  })
  r.post('/analysis/workflows', req => save(req.body))
  r.put('/analysis/workflows/<ident>', (req, p) => save(req.body, p.ident))
  r.post('/analysis/workflows/<ident>/load', (_q, p) => {
    const s = S(d)
    const row = s.library.workflows.find(w => w.id === p.ident)
    if (!row) return fail(404, { message: 'Workflow not found.' })
    s.library.active_id = row.id
    return ok(clone(row))
  })
  r.post('/analysis/query', req => guard(() => {
    const params = payload(req.body)
    if (Object.keys(params).some(k => !(k in CATALOG.load_runs.params)) || Object.values(params).some(v => typeof v !== 'string')) throw new AnalysisError('Invalid query fields.')
    return ok({ runs: resolveRuns(params, metadataSnapshot(d)) })
  }))
  r.get('/analysis/runs/<int:run>/schema', (_q, p) => guard(() => {
    const s = S(d)
    const run = d.runs.find(x => x.run_number === Number(p.run))
    if (!run || !run.end_time) throw new AnalysisError('Select a completed run.')
    if (s.batch.state === 'running' && s.batch.runs.some(x => x.run === run.run_number && x.state === 'running')) return fail(409, { message: 'Finish a successful conversion before inspecting this run.' })
    const conv = s.converted[String(run.run_number)]
    if (!conv) throw new AnalysisError(`Run ${run.run_number}: no matching ROOT file. Convert this run first.`)
    const dpp = run.demo.config?.registers.reg_10C4 ? 'DPP-PHA' : 'DPP-PSD'
    const out: AnalysisSchema = { files: [{ name: conv.name, trees: [{ name: 'Data', entries: conv.entries, branches: BRANCHES(dpp) }] }] }
    return ok(out)
  }))
  r.post('/analysis/execute', req => guard(() => {
    const s = S(d)
    if (d.running) return fail(409, { message: RUN_ACTIVE })
    const graph = payload(req.body) as G
    const { order } = validateGraph(graph)
    if (busy(s)) return fail(409, { message: 'Wait for the current analysis or batch conversion to finish.' })
    while (s.jobs.length >= 10) s.jobs.shift()
    // Keep the results of the last few jobs only: the state is saved with the page.
    s.jobs.slice(0, -3).forEach(j => { if (j.result) { delete j.result; j.state = 'failed'; j.message = 'Analysis job expired or server restarted. Run the workflow again.' } })
    const id = d.newId('job')
    const runsHint = graph.nodes.filter(n => n.kind === 'load_runs').length
    s.jobs.push({ id, state: 'running', node: null, started_s: d.simT, ready_s: d.simT + 0.8 + 0.15 * order.length + 0.4 * runsHint, order, graph: clone(graph), metadata: metadataSnapshot(d) })
    // The detector data a run's events need are loaded now, while the job "runs".
    for (const x of d.runs) if (!physicsDataReady(x.demo.scenario.detectors)) void loadPhysicsData(x.demo.scenario.detectors).catch(() => {})
    return ok({ id }, 202)
  }))
  r.get('/analysis/jobs/<ident>', (_q, p) => {
    const s = S(d)
    const j = s.jobs.find(x => x.id === p.ident)
    if (!j) return fail(404, { message: 'Analysis job expired or server restarted. Run the workflow again.' })
    return ok(clone(jobView(d, s, j)))
  })
  // ── saved analyses (services/analysis_reports.py) ──
  const KINDS: AnalysisReportKind[] = ['yield', 'target_scan', 'efficiency', 'calibration', 'other']
  const MAX_RESULT = 1_000_000   // the server keeps 8 MB; the demo's reports live in this tab's storage
  const reports = () => (S(d).reports ??= [])
  const now = () => new Date(d.clock.now()).toISOString()
  const finished = (b: Record<string, any>): AnalysisResult => {
    const s = S(d), j = s.jobs.find(x => x.id === b.job_id)
    const view = j ? jobView(d, s, j) : null
    if (view?.state !== 'done' || !view.result) throw new AnalysisError('That analysis is not finished, or has expired. Run the workflow again.')
    return clone(view.result)
  }
  const meta = (b: Record<string, any>, partial = false) => {
    const out: Partial<Pick<ReportRec, 'name' | 'kind' | 'note'>> = {}
    if ('name' in b || !partial) {
      if (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 120) throw new AnalysisError('Give the report a name (1–120 characters).')
      out.name = b.name.trim()
    }
    if ('kind' in b || !partial) {
      out.kind = b.kind || 'other'
      if (!KINDS.includes(out.kind!)) throw new AnalysisError(`The kind is one of: ${KINDS.join(', ')}.`)
    }
    if ('note' in b || !partial) {
      const note = b.note || ''
      if (typeof note !== 'string' || note.length > 5000) throw new AnalysisError('The note is text of at most 5000 characters.')
      out.note = note.trim()
    }
    return out
  }
  const version = (result: AnalysisResult, note: unknown, number: number): ReportVersion => {
    if (typeof note !== 'string' || note.length > 2000) throw new AnalysisError('The note of a version is text of at most 2000 characters.')
    const size = JSON.stringify(result).length
    if (size > MAX_RESULT) throw new AnalysisError(`This result is ${(size / 1e6).toFixed(1)} MB; a report of the demo keeps at most 1 MB. Use fewer runs or coarser bins.`)
    const runs = Object.keys(result.provenance ?? {}).map(Number).filter(Number.isInteger).sort((a, b) => a - b)
    return { version: number, created_at: now(), author: 'demo', note: note.trim(), runs, result }
  }
  const outOfDate = (result: AnalysisResult): string[] => {
    const out: string[] = []
    const s = S(d)
    for (const [run, src] of Object.entries((result.provenance ?? {}) as Record<string, any>)) {
      if (!s.converted[run]) out.push(`Run ${run}: its ROOT file is gone.`)
      const rec = d.runs.find(x => String(x.run_number) === run)
      if (!rec) { out.push(`Run ${run}: no longer in the run list.`); continue }
      const used = src?.metadata
      if (isObj(used) && 'charge_uC' in used && used.charge_uC !== rec.accumulated_charge) out.push(`Run ${run}: its charge changed.`)
      if (isObj(used) && 'parameters' in used && JSON.stringify(used.parameters) !== JSON.stringify(runParameters(rec))) out.push(`Run ${run}: its run parameters changed.`)
    }
    return out
  }
  const summaryOf = (x: ReportRec): AnalysisReportSummary => {
    const last = x.versions[x.versions.length - 1]
    return { id: x.id, name: x.name, kind: x.kind, note: x.note, created_at: x.created_at, updated_at: x.updated_at, author: x.author,
      versions: x.versions.length, latest: last.version, runs: last.runs, latest_author: last.author, latest_at: last.created_at }
  }
  const full = (x: ReportRec, n?: number): AnalysisReport => {
    const v = n === undefined ? x.versions[x.versions.length - 1] : x.versions.find(y => y.version === n)
    if (!v) throw new NotFound(`This report has no version ${n}.`)
    return clone({ ...summaryOf(x), history: x.versions.map(({ result: _r, ...h }) => h), version: { ...v, out_of_date: outOfDate(v.result) } })
  }
  class NotFound extends AnalysisError {}
  const guarded = (fn: () => Res): Res => { try { return fn() } catch (e) { if (e instanceof NotFound) return fail(404, { message: e.message }); if (e instanceof AnalysisError) return fail(400, { message: e.message }); throw e } }
  const report = (id: string) => { const x = reports().find(y => y.id === id); if (!x) throw new NotFound('No such report.'); return x }
  r.get('/analysis/reports', () => ok({ reports: reports().map(summaryOf).sort((a, b) => b.updated_at.localeCompare(a.updated_at)), kinds: KINDS }))
  r.get('/analysis/reports/<ident>', (req, p) => guarded(() => {
    const v = req.query.version
    if (v && !/^\d+$/.test(v)) throw new AnalysisError('The version is a number.')
    return ok(full(report(p.ident), v ? Number(v) : undefined))
  }))
  r.post('/analysis/reports', req => guarded(() => {
    const b = payload(req.body), result = finished(b), m = meta(b)
    const same = reports().find(x => x.name === m.name && JSON.stringify(x.versions[x.versions.length - 1].result) === JSON.stringify(result))
    if (same) return fail(409, { message: `Same as the report “${same.name}”, version ${same.versions[same.versions.length - 1].version}.` })
    const t = now()
    const x: ReportRec = { id: d.newId('') + d.newId(''), name: m.name!, kind: m.kind!, note: m.note!, created_at: t, updated_at: t, author: 'demo', versions: [version(result, b.version_note ?? '', 1)] }
    reports().push(x)
    return ok(full(x), 201)
  }))
  r.post('/analysis/reports/<ident>/versions', (req, p) => guarded(() => {
    const b = payload(req.body), x = report(p.ident), result = finished(b), last = x.versions[x.versions.length - 1]
    if (JSON.stringify(last.result) === JSON.stringify(result)) return fail(409, { message: `Nothing changed since version ${last.version}.` })
    x.versions.push(version(result, b.note ?? '', last.version + 1))
    x.updated_at = now()
    return ok(full(x), 201)
  }))
  r.put('/analysis/reports/<ident>', (req, p) => guarded(() => {
    const x = report(p.ident)
    Object.assign(x, meta(payload(req.body), true), { updated_at: now() })
    return ok(full(x))
  }))
  r.delete('/analysis/reports/<ident>', (_q, p) => guarded(() => {
    const x = report(p.ident)
    S(d).reports = reports().filter(y => y !== x)
    return ok({ deleted: x.id })
  }))

  r.get('/analysis/conversions', () => {
    const s = S(d)
    const out: AnalysisBatch = { state: s.batch.state, runs: s.batch.runs.map(({ run, state, message }) => ({ run, state, message })) }
    return ok(out)
  })
  r.post('/analysis/conversions', req => guard(() => {
    const s = S(d)
    if (d.running) return fail(409, { message: RUN_ACTIVE })
    const body = payload(req.body)
    const runs = parseRuns(body.runs ?? [])
    const rows: ConvRow[] = []
    let t = d.simT
    for (const n of runs) {
      const x = d.runs.find(y => y.run_number === n)
      if (!x || !x.end_time || !x.demo.config) throw new AnalysisError(`Run ${n}: conversion requires a completed run with raw data.`)
      if (s.converted[String(n)]) { rows.push({ run: n, state: 'skipped', message: 'Existing ROOT output preserved.' }); continue }
      const dt = convSeconds(x)
      rows.push({ run: n, state: 'queued', message: '', start_s: t, end_s: t + dt })
      t += dt
    }
    if (busy(s)) return fail(409, { message: 'Wait for the current analysis or batch conversion to finish.' })
    s.batch = { state: 'running', runs: rows }
    advanceBatch(d, s)
    return ok({ state: 'running' }, 202)
  }))
}

/** Whether the simulated RUReader converted this run (for /data/runs "converted" and the run's file list). */
export function analysisRootFile(d: Daq, run: number): { name: string; bytes: number } | null {
  const c = (d.ext.analysis as AnState | undefined)?.converted?.[String(run)]
  return c ? { name: c.name, bytes: c.bytes } : null
}
