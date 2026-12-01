// WebDAQ 6.0: the energy calibration page (routes/calib.py, services/calibration.py), the
// current-module registry (routes/current.py, hardware/current/registry.py), pinned and
// recent metrics (routes/stats.py, services/pinned_metrics.py, services/metric_discovery.py),
// the rate history of the run (services/rate_history.py) and the registers a run started
// with (routes/digitizer.py run_registers), against the simulated DAQ.
import type {
  CalibChannel, CalibPoint, CalibSolution, CalibStatus, CurrentModuleInfo, CurrentModuleList,
  CurrentModuleField, CurrentModuleValues, CurrentPluginSettings, PeakFit, RateHistory, RatePoint,
  RecentMetric, ReferenceLine,
} from '@webdaq/lib/api'
import type { PinnedMetric, PinRequest } from '@webdaq/lib/pinned-metrics'
import { ok, fail, type Router } from '../router'
import { isoLocal, type BoardCfg, type Daq } from '../../sim/state/daq'

const isObj = (b: unknown): b is Record<string, any> => !!b && typeof b === 'object' && !Array.isArray(b)

/** Python float() of a JSON value: numbers, numeric strings and booleans; null when it raises. */
function pyFloat(v: unknown): number | null {
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(s)) return Number(s)
    if (/^[+-]?(inf|infinity)$/.test(s)) return s.startsWith('-') ? -Infinity : Infinity
    if (/^[+-]?nan$/.test(s)) return NaN
  }
  return null
}

/** datetime.now().astimezone().isoformat(timespec="seconds") */
const isoSeconds = (ms: number) => isoLocal(ms).replace(/\.\d+(?=[+-]\d\d:\d\d$)/, '')

/** Python round(x, n) (half-to-even ties are irrelevant at this precision). */
const round = (x: number, n: number) => { const f = 10 ** n; return Math.round(x * f) / f }

// ─────────────────────────────────────────────────────────── persisted state

interface CalibPointsEntry { points: CalibPoint[]; offset: number; slope: number; convention: string; updated: string }
interface RateHistState {
  /** Demo time the run started at (identifies the run). */
  simStart: number | null
  run_start: number | null
  generation: number
  step_s: number
  points: RatePoint[]
  pending: RatePoint | null
  pendingN: number
  stride: number
  /** Last metric time (epoch s) taken in, and how many samples at that second were taken. */
  lastT: number
  lastN: number
}
interface MeasureState {
  /** calib/<name>_<id>.points.json, per board key, per channel. */
  points: Record<string, Record<string, CalibPointsEntry>>
  /** calib_history.jsonl of each run (the changes made while it was recording). */
  calibHistory: Record<string, Record<string, unknown>[]>
  /** conf/stats.json "pinned"; null until the visitor changes it (demo seed). */
  pinned: PinRequest[] | null
  /** conf/current.json "plugins". */
  plugins: Record<string, CurrentModuleValues>
  rh: RateHistState
}

function state(d: Daq): MeasureState {
  const m = (d.ext.measure ??= {}) as Partial<MeasureState>
  m.points ??= {}
  m.calibHistory ??= {}
  if (m.pinned === undefined) m.pinned = null
  m.plugins ??= {}
  m.rh ??= newHistory(0)
  return m as MeasureState
}

// ─────────────────────────────────────────────────────────── calibration

// services/calibration.py REFERENCE_LINES, verbatim.
const REFERENCE_LINES: ReferenceLine[] = [
  { name: 'e+e- annihilation', energy: 511.00 },
  { name: 'Am-241', energy: 59.54 },
  { name: 'Co-57', energy: 122.06 },
  { name: 'Eu-152', energy: 121.78 },
  { name: 'Eu-152', energy: 344.28 },
  { name: 'Ba-133', energy: 356.01 },
  { name: 'Tl-208', energy: 583.19 },
  { name: 'Bi-214', energy: 609.31 },
  { name: 'Cs-137', energy: 661.66 },
  { name: 'Mn-54', energy: 834.85 },
  { name: 'Y-88', energy: 898.04 },
  { name: 'Zn-65', energy: 1115.54 },
  { name: 'Co-60', energy: 1173.23 },
  { name: 'Na-22', energy: 1274.54 },
  { name: 'Co-60', energy: 1332.49 },
  { name: 'Eu-152', energy: 1408.01 },
  { name: 'K-40', energy: 1460.82 },
  { name: 'Bi-214', energy: 1764.49 },
  { name: 'Y-88', energy: 1836.06 },
  { name: 'Tl-208', energy: 2614.51 },
  { name: 'Li-7, 7Li(p,p\'g)', energy: 477.60 },
  { name: 'Ne-20, 23Na(p,ag)', energy: 1633.67 },
  { name: 'Si-28, 27Al(p,g)', energy: 1778.97 },
  { name: 'C-12, 15N(p,ag) / 11B', energy: 4438.94 },
  { name: 'O-16, 19F(p,ag)', energy: 6128.63 },
  { name: 'O-16, 19F(p,ag)', energy: 6915.5 },
  { name: 'O-16, 19F(p,ag)', energy: 7115.15 },
  { name: 'O-15, 14N(p,g) 6.79 MeV level (at rest)', energy: 6791.4 },
  { name: 'O-15, 14N(p,g) 6.18 MeV level (at rest)', energy: 6174.9 },
  { name: 'O-15, 14N(p,g) 5.18 MeV level (at rest)', energy: 5182.0 },
  { name: 'O-15, 14N(p,g) 278 keV res. -> 6.18 (at rest)', energy: 1380.1 },
  { name: 'O-15, 14N(p,g) 278 keV res. -> 6.79 (at rest)', energy: 763.4 },
  { name: 'O-15, 14N(p,g) 278 keV res. -> 5.18 (at rest)', energy: 2373.3 },
]

const CONVENTION = 'value'
const isCalibrated = (o: number, s: number) => !(o === 0 && s === 1)

/** calibration.read_table: every channel's (offset, slope), (0, 1) where missing. */
function readTable(d: Daq, b: BoardCfg, channels: number): [number, number][] {
  const rows = d.calib[d.boardKey(b)] ?? []
  return Array.from({ length: channels }, (_, i) => {
    const r = rows[i]
    return r && Number.isFinite(r[0]) && Number.isFinite(r[1]) ? [r[0], r[1]] : [0, 1]
  })
}

// erf to ~1e-12 (Numerical Recipes erfc via Chebyshev coefficients).
const ERF_COF = [-1.3026537197817094, 6.4196979235649026e-1, 1.9476473204185836e-2, -9.561514786808631e-3,
  -9.46595344482036e-4, 3.66839497852761e-4, 4.2523324806907e-5, -2.0278578112534e-5, -1.624290004647e-6,
  1.303655835580e-6, 1.5626441722e-8, -8.5238095915e-8, 6.529054439e-9, 5.059343495e-9, -9.91364156e-10,
  -2.27365122e-10, 9.6467911e-11, 2.394038e-12, -6.886027e-12, 8.94487e-13, 3.13092e-13, -1.12708e-13,
  3.81e-16, 7.106e-15, -1.523e-15, -9.4e-17, 1.21e-16, -2.8e-17]
function erfccheb(z: number): number {
  let d = 0, dd = 0
  const t = 2 / (2 + z), ty = 4 * t - 2
  for (let j = ERF_COF.length - 1; j > 0; j--) { const tmp = d; d = ty * d - dd + ERF_COF[j]; dd = tmp }
  return t * Math.exp(-z * z + 0.5 * (ERF_COF[0] + ty * d) - dd)
}
const erf = (x: number) => (x >= 0 ? 1 - erfccheb(x) : erfccheb(-x) - 1)

/** Solve A x = b (n×n, Gauss-Jordan with pivoting); also returns the inverse of A, or null when singular. */
function invert(a: number[][]): number[][] | null {
  const n = a.length
  const m = a.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))])
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r
    if (!(Math.abs(m[p][c]) > 1e-300)) return null
    ;[m[c], m[p]] = [m[p], m[c]]
    const piv = m[c][c]
    for (let j = 0; j < 2 * n; j++) m[c][j] /= piv
    for (let r = 0; r < n; r++) {
      if (r === c) continue
      const f = m[r][c]
      if (f !== 0) for (let j = 0; j < 2 * n; j++) m[r][j] -= f * m[c][j]
    }
  }
  return m.map(row => row.slice(n))
}

class FitError extends Error {}

/**
 * calibration.fit_peak: a Gaussian integrated over each channel on a straight background,
 * over raw channels [xmin, xmax], weighted least squares (Levenberg-Marquardt with the
 * bounds of curve_fit), errors from the covariance with absolute sigma.
 */
export function fitPeak(spectrum: ArrayLike<number>, xmin: number, xmax: number): PeakFit {
  const lo = Math.trunc(Math.max(0, Math.floor(xmin)))
  const hi = Math.trunc(Math.min(spectrum.length, Math.ceil(xmax)))
  if (!(hi - lo >= 5)) throw new FitError('Zoom on a peak first: the range holds fewer than 5 channels')
  const n = hi - lo
  const y = Array.from({ length: n }, (_, i) => Number(spectrum[lo + i]))
  if (y.reduce((s, v) => s + v, 0) < 20) throw new FitError('Too few counts in this range to fit a peak')
  const x = Array.from({ length: n }, (_, i) => lo + i)

  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length
  const k = Math.max(1, Math.floor(n / 10))
  const b1 = (mean(y.slice(-k)) - mean(y.slice(0, k))) / Math.max(1, mean(x.slice(-k)) - mean(x.slice(0, k)))
  const b0 = mean(y.slice(0, k)) - b1 * mean(x.slice(0, k))
  const net = y.map((v, i) => v - (b0 + b1 * x[i]))
  let top = 0
  for (let i = 1; i < n; i++) if (net[i] > net[top]) top = i
  const amp = Math.max(net[top], 1)
  const above = net.map((v, i) => (v > amp / 2 ? i : -1)).filter(i => i >= 0)
  const sigma0 = above.length ? Math.max(0.5, (above[above.length - 1] - above[0] + 1) / 2.355) : n / 6

  // Internally the background is c0' + c1·(x − xc), for conditioning.
  const xc = (lo + hi - 1) / 2
  const err = y.map(v => Math.sqrt(Math.max(v, 1)))
  const lower = [0, lo - 0.5, 0.05, -Infinity, -Infinity]
  const upper = [Infinity, hi - 0.5, Infinity, Infinity, Infinity]
  const clampP = (p: number[]) => p.map((v, i) => Math.min(upper[i], Math.max(lower[i], v)))
  const SQ2 = Math.SQRT2, K = 2 / Math.sqrt(Math.PI)

  const evalAt = (p: number[], i: number, jac?: number[]) => {
    const [A, mu, s, c0, c1] = p
    const z = SQ2 * s
    const u1 = (x[i] + 0.5 - mu) / z, u0 = (x[i] - 0.5 - mu) / z
    const g = 0.5 * (erf(u1) - erf(u0))
    if (jac) {
      const e1 = Math.exp(-u1 * u1), e0 = Math.exp(-u0 * u0)
      jac[0] = g
      jac[1] = 0.5 * A * K * (e1 - e0) * (-1 / z)
      jac[2] = 0.5 * A * K * (e1 * (-u1 / s) - e0 * (-u0 / s))
      jac[3] = 1
      jac[4] = x[i] - xc
    }
    return A * g + c0 + c1 * (x[i] - xc)
  }
  const chi2Of = (p: number[]) => {
    let c = 0
    for (let i = 0; i < n; i++) { const r = (y[i] - evalAt(p, i)) / err[i]; c += r * r }
    return c
  }
  const normal = (p: number[]) => {
    const JtJ = Array.from({ length: 5 }, () => new Array(5).fill(0))
    const Jtr = new Array(5).fill(0)
    const j = new Array(5).fill(0)
    for (let i = 0; i < n; i++) {
      const r = (y[i] - evalAt(p, i, j)) / err[i]
      for (let a = 0; a < 5; a++) {
        const ja = j[a] / err[i]
        Jtr[a] += ja * r
        for (let b = 0; b <= a; b++) JtJ[a][b] += ja * (j[b] / err[i])
      }
    }
    for (let a = 0; a < 5; a++) for (let b = a + 1; b < 5; b++) JtJ[a][b] = JtJ[b][a]
    return { JtJ, Jtr }
  }

  let p = clampP([amp * sigma0 * Math.sqrt(2 * Math.PI), x[top], sigma0, b0 + b1 * xc, b1])
  let chi2 = chi2Of(p)
  let lambda = 1e-3
  let converged = false
  for (let it = 0; it < 500; it++) {
    const { JtJ, Jtr } = normal(p)
    let improved = false
    for (let tries = 0; tries < 30; tries++) {
      const M = JtJ.map((row, a) => row.map((v, b) => (a === b ? v * (1 + lambda) + 1e-12 : v)))
      const inv = invert(M)
      if (!inv) { lambda *= 10; continue }
      const step = inv.map(row => row.reduce((s, v, b) => s + v * Jtr[b], 0))
      const q = clampP(p.map((v, a) => v + step[a]))
      const c = chi2Of(q)
      if (Number.isFinite(c) && c <= chi2) {
        const rel = (chi2 - c) / Math.max(chi2, 1e-12)
        p = q; chi2 = c; lambda = Math.max(lambda / 10, 1e-12); improved = true
        if (rel < 1e-10) converged = true
        break
      }
      lambda *= 10
    }
    if (!improved || converged) { converged = true; break }
  }
  if (!converged || !p.every(Number.isFinite)) throw new FitError('The fit did not converge: zoom so the peak fills most of the view')

  const cov = invert(normal(p).JtJ)
  const perr = cov && cov.every(r => r.every(Number.isFinite)) ? cov.map((r, i) => Math.sqrt(Math.max(0, r[i]))) : new Array(5).fill(NaN)
  const area = p[0]
  let mu = p[1]
  const sigma = Math.abs(p[2])
  if (!(lo - 0.5 <= mu && mu <= hi - 0.5) || area <= 0 || !Number.isFinite(mu)) throw new FitError('No peak found in this range')
  let muErr = perr[1]
  if (sigma < 0.5) {
    // Narrower than a channel: the counts next to the line say where it is.
    let sw = 0, swx = 0
    const w = x.map((xi, i) => (Math.abs(xi - mu) <= 2 ? Math.max(0, y[i] - (p[3] + p[4] * (xi - xc))) : 0))
    for (let i = 0; i < n; i++) { sw += w[i]; swx += w[i] * x[i] }
    if (sw > 0) {
      mu = swx / sw
      let s2 = 0
      for (let i = 0; i < n; i++) s2 += w[i] * (x[i] - mu) ** 2
      const spread = Math.sqrt(s2 / sw)
      muErr = Math.max(spread / Math.sqrt(sw), 1 / Math.sqrt(12))
    }
  }
  const ndf = Math.max(1, n - 5)
  return {
    centroid: mu, centroid_error: muErr, sigma, fwhm: 2.3548 * sigma, area,
    chi2_ndf: chi2 / ndf, range: [lo, hi],
  }
}

/** calibration.solve: a weighted straight line through two or more points, through zero for one. */
export function solveCalibration(points: unknown): CalibSolution {
  if (!Array.isArray(points)) throw new FitError('Add at least one peak with its energy')
  const pts = points.map(p => {
    if (!isObj(p)) throw new FitError("'channel'")
    if (!('channel' in p)) throw new FitError("'channel'")
    if (!('energy' in p)) throw new FitError("'energy'")
    const c = pyFloat(p.channel), e = pyFloat(p.energy)
    const se = p.channel_error ? pyFloat(p.channel_error) : 0
    if (c === null) throw new FitError(`could not convert string to float: '${p.channel}'`)
    if (e === null) throw new FitError(`could not convert string to float: '${p.energy}'`)
    if (se === null) throw new FitError(`could not convert string to float: '${p.channel_error}'`)
    return [c, e, se] as const
  })
  if (!pts.length) throw new FitError('Add at least one peak with its energy')
  const x = pts.map(p => p[0]), e = pts.map(p => p[1])
  let offset: number, slope: number
  if (pts.length === 1) {
    if (x[0] <= 0) throw new FitError('One peak at channel 0 or below cannot set a slope')
    offset = 0; slope = e[0] / x[0]
  } else {
    if (!(Math.max(...x) - Math.min(...x) > 0)) throw new FitError('The peaks must be at different channels')
    const sx = pts.map(p => p[2])
    // np.polyfit(w=sqrt(w)) minimises Σ w·r²: weights 1/σ², or equal when any σ is missing.
    const w = sx.every(s => s > 0) ? sx.map(s => 1 / Math.max(s, 1e-3) ** 2) : sx.map(() => 1)
    let S = 0, Sx = 0, Sy = 0, Sxx = 0, Sxy = 0
    for (let i = 0; i < x.length; i++) { S += w[i]; Sx += w[i] * x[i]; Sy += w[i] * e[i]; Sxx += w[i] * x[i] * x[i]; Sxy += w[i] * x[i] * e[i] }
    const xm = Sx / S, ym = Sy / S
    slope = (Sxy - S * xm * ym) / (Sxx - S * xm * xm)
    offset = ym - slope * xm
  }
  return {
    offset, slope, residuals: x.map((xi, i) => e[i] - (offset + slope * xi)),
    method: pts.length > 1 ? 'line' : 'through zero',
  }
}

// ─────────────────────────────────────────────────────────── current modules

type Field = CurrentModuleField & { help: string; unit: string }
const field = (f: Partial<Field> & Pick<Field, 'key' | 'label' | 'type' | 'default'>): Field => ({ unit: '', help: '', ...f })
const DEFAULT_TETRAMM_IP = '192.168.0.10'

interface ModuleDef { key: string; label: string; description: string; single_channel: boolean; builtin: boolean; source: string; schema: Field[] }
// hardware/current/registry.py: the built-in modules, then the plug-ins by label; the simulated
// beam of demo mode (hardware/current/simulated.py) is offered because the demo is in demo mode.
const MODULES: ModuleDef[] = [
  { key: 'none', label: 'no current module', description: 'None: this experiment measures no beam current', single_channel: true, builtin: true, source: 'built in', schema: [] },
  {
    key: 'tetramm', label: 'TetrAMM', description: 'TetrAMM (4-channel TCP/IP)', single_channel: false, builtin: true, source: 'built in', schema: [
      field({ key: 'ip', label: 'IP address', type: 'text', default: DEFAULT_TETRAMM_IP }),
      field({ key: 'port', label: 'Port', type: 'number', default: 10001, minimum: 1, maximum: 65535 }),
      field({ key: 'charge_channel', label: 'Charge channel', type: 'choice', default: '0', choices: ['0', '1', '2', '3'],
        help: 'The channel read out as the beam current and integrated into the accumulated charge.' }),
    ],
  },
  {
    key: 'rbd9103', label: 'RBD 9103', description: 'RBD 9103 (single-channel serial)', single_channel: true, builtin: true, source: 'built in', schema: [
      field({ key: 'port', label: 'Serial port', type: 'text', default: '' }),
      field({ key: 'baudrate', label: 'Baud rate', type: 'choice', default: '57600', choices: ['57600', '230400'] }),
      field({ key: 'high_speed', label: 'High speed (10 samples per message)', type: 'boolean', default: false }),
    ],
  },
  {
    key: 'graphite', label: 'Monitored value', description: 'Monitored value (Graphite metric)', single_channel: true, builtin: true, source: 'built in', schema: [
      field({ key: 'metric', label: 'Metric path', type: 'text', default: '' }),
      field({ key: 'scale', label: 'Scale to µA', type: 'number', default: 1.0 }),
      field({ key: 'poll_interval_s', label: 'Poll interval', type: 'number', default: 1.0, unit: 's', minimum: 0.2 }),
    ],
  },
  {
    key: 'simulated', label: 'Simulated beam current', description: 'Simulated beam current (demo mode: no instrument)', single_channel: true, builtin: false,
    source: 'built in (demo mode)', schema: [
      field({ key: 'beam_current', label: 'Beam current', type: 'number', default: 10.0, unit: 'µA', minimum: 0, maximum: 1000,
        help: 'The mean of the simulated beam. The count rates of the simulated board follow it.' }),
    ],
  },
]

const describe = (m: ModuleDef): CurrentModuleInfo => ({
  key: m.key, label: m.label, description: m.description || m.label, single_channel: m.single_channel,
  builtin: m.builtin, generic_settings: !m.builtin, schema: m.schema.map(f => ({ ...f })), source: m.source,
  available: true, error: null,
})

const fmtG = (v: number) => String(Number(v.toPrecision(6)))
/** SettingField.clean: the value as the module sees it, or the refusal. */
function cleanSetting(f: Field, value: unknown): { v?: number | string | boolean; err?: string } {
  if (f.type === 'boolean') return typeof value === 'boolean' ? { v: value } : { err: `${f.label} is either on or off.` }
  if (f.type === 'number') {
    let v: unknown = value
    if (typeof v === 'boolean') return { err: `${f.label} must be a number.` }
    if (typeof v === 'string') { const n = pyFloat(v.trim().replace(',', '.')); if (n === null) return { err: `${f.label} must be a number.` }; v = n }
    if (typeof v !== 'number' || !Number.isFinite(v)) return { err: `${f.label} must be a number.` }
    const unit = f.unit ? ` ${f.unit}` : ''
    if (f.minimum !== undefined && v < f.minimum) return { err: `${f.label} cannot be below ${fmtG(f.minimum)}${unit}.` }
    if (f.maximum !== undefined && v > f.maximum) return { err: `${f.label} cannot be above ${fmtG(f.maximum)}${unit}.` }
    return { v }
  }
  if (f.type === 'choice') {
    if ((typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value))) && (f.choices ?? []).includes(String(value))) return { v: String(value) }
    return { err: `${f.label} must be one of: ${(f.choices ?? []).join(', ')}.` }
  }
  if (typeof value !== 'string') return { err: `${f.label} must be text.` }
  const t = value.trim()
  return t.length > 200 ? { err: `${f.label} is longer than 200 characters.` } : { v: t }
}

// ─────────────────────────────────────────────────────────── rate history

const MAX_POINTS = 2000
const RATE_METRICS = ['event_rate', 'pileup_rate', 'lost_rate', 'satu_rate']
const RATE_SERIES = ['totalRate', 'pileRate', 'lostRate', 'satuRate']

function newHistory(generation: number): RateHistState {
  return { simStart: null, run_start: null, generation, step_s: 1, points: [], pending: null, pendingN: 0, stride: 1, lastT: -Infinity, lastN: 0 }
}

/** rate_history._average: the mean of `a` (itself the mean of `wa` samples) and `b`. */
function average(a: RatePoint, b: RatePoint, wa: number): RatePoint {
  const total = wa + 1
  const out: RatePoint = { t: round((a.t * wa + b.t) / total, 3), b: {} }
  for (const key of new Set([...Object.keys(a.b), ...Object.keys(b.b)])) {
    const ea = a.b[key] ?? { w: 0, ch: {} }, eb = b.b[key] ?? { w: 0, ch: {} }
    const entry = { w: (ea.w * wa + eb.w) / total, ch: {} as Record<string, number[]> }
    for (const ch of new Set([...Object.keys(ea.ch), ...Object.keys(eb.ch)])) {
      const va = ea.ch[ch] ?? [0, 0, 0, 0], vb = eb.ch[ch] ?? [0, 0, 0, 0]
      entry.ch[ch] = va.map((x, i) => round((x * wa + (vb[i] ?? 0)) / total, 4))
    }
    out.b[key] = entry
  }
  return out
}

/** RateHistory._add */
function addPoint(h: RateHistState, point: RatePoint) {
  if (h.stride > 1) {
    h.pending = h.pending === null ? point : average(h.pending, point, h.pendingN)
    h.pendingN++
    if (h.pendingN < h.stride) return
    point = h.pending
    h.pending = null
    h.pendingN = 0
  }
  h.points.push(point)
  if (h.points.length >= MAX_POINTS) {
    const thinned: RatePoint[] = []
    for (let i = 0; i + 1 < h.points.length; i += 2) thinned.push(average(h.points[i], h.points[i + 1], 1))
    h.points = thinned
    h.stride *= 2
    h.step_s *= 2
    h.generation++
  }
}

/**
 * Bring the history up to date from the rate windows the acquisition published
 * (the per-board metrics Daq.closeWindow pushes, one per statistics window): the
 * server samples the same numbers at the same cadence.
 */
function syncHistory(d: Daq) {
  const m = state(d)
  let h = m.rh
  if (!d.runBoards) return
  // A new run: start over (the old one is kept until then, as the server does).
  if (h.simStart === null || h.simStart !== d.runSimStart) {
    h = m.rh = newHistory(h.generation + 1)
    h.simStart = d.runSimStart
    h.run_start = round(d.wallAt(d.runSimStart) / 1000, 3)
    // A window that closed in the second the run started belongs to the previous run
    // unless the first window is shorter than a second.
    const t0 = Math.round(d.wallAt(d.runSimStart) / 1000)
    h.lastT = d.stats.stats_first_interval_ms >= 1000 ? t0 : t0 - 1
    h.lastN = 0
  }
  h.step_s = Math.max(0.2, d.stats.stats_interval_ms / 1000) * h.stride
  const p = d.stats.graphite_prefix
  const boards = d.boards.filter(b => d.runBoards!.includes(String(b.id)))
  const b = boards[0]
  if (!b) return
  const clock = d.metrics.get(`${p}.bo_${b.id}.writeRate`)
  if (!clock || !clock.t.length) return
  // New samples: after lastT, or more at lastT than taken before.
  let first = clock.t.length
  let seenAtLast = 0
  for (let i = clock.t.length - 1; i >= 0; i--) {
    if (clock.t[i] > h.lastT) { first = i; continue }
    if (clock.t[i] === h.lastT) { seenAtLast++; if (seenAtLast > h.lastN) first = i; continue }
    break
  }
  if (first >= clock.t.length) return
  const view = d.view(b)
  const len = clock.t.length
  const series = Array.from({ length: b.chan }, (_, c) => RATE_SERIES.map(s => d.metrics.get(`${p}.bo_${b.id}.ch_${c}.${s}`)))
  for (let i = first; i < len; i++) {
    const back = len - i   // aligned from the end: every series of the board gets one value per window
    const ch: Record<string, number[]> = {}
    for (let c = 0; c < b.chan; c++) {
      const vals = series[c].map(s => (s && s.v.length >= back ? s.v[s.v.length - back] : 0))
      if (view.channelEnabled(c) || vals.some(v => v !== 0)) ch[String(c)] = vals.map(v => round(v, 4))
    }
    const t = clock.t[i]
    addPoint(h, { t: round(t - (h.run_start ?? t), 3), b: { [String(b.id)]: { w: round(clock.v[i], 3), ch } } })
    if (t === h.lastT) h.lastN++
    else { h.lastT = t; h.lastN = 1 }
  }
}

// ─────────────────────────────────────────────────────────── run registers

// daq_manager._ENERGY_SCALE_FIELDS
const SCALE_FIELDS: Record<number, [string, number][]> = {
  0xC4: [['Fine Gain', 0xFFFF]],
  0x80: [['Trapezoid Rescaling', 0x3F], ['Decimation', 0x300], ['Decimation Gain', 0xC00]],
  0x5C: [['Trapezoid Rise Time', 0xFFF]],
  0x68: [['Decay Time', 0xFFFF]],
}

type RegView = Record<string, { value_hex: string; value_dec: number; name: string; channel: number; address: string }>
function registersView(raw: Record<string, any>): RegView {
  const out: RegView = {}
  for (const [k, e] of Object.entries(raw)) {
    const v = /^\s*(0x)?[0-9a-f]+\s*$/i.test(String(e.value)) ? parseInt(String(e.value), 16) : NaN
    out[k] = { value_hex: e.value, value_dec: Number.isFinite(v) ? v : 0, name: e.name ?? 'No description', channel: e.channel ?? 0, address: e.address ?? 'N/A' }
  }
  return out
}

/** daq_manager._note_run_register over the run's register timeline. */
function scaleChanges(start: Record<string, any>, timeline: [number, string, string][]): Record<string, string[]> {
  const addrOf = (e: any) => { const a = parseInt(String(e?.address ?? ''), 16); return Number.isFinite(a) ? a : null }
  const byAddr = new Map<number, number>()
  const offsets = new Set<number>()
  for (const e of Object.values(start)) {
    const a = addrOf(e)
    if (a === null) continue
    const v = parseInt(String(e.value), 16)
    if (Number.isFinite(v)) byAddr.set(a, v)
    if (String(e.address ?? '').toLowerCase().startsWith('0x1')) offsets.add(a)
  }
  const live = new Map<number, number>()
  const changes: Record<number, Set<string>> = {}
  for (const [, key, value] of timeline) {
    const m = /^reg_([0-9A-Fa-f]+)$/.exec(key)
    if (!m) continue
    const address = addrOf(start[key]) ?? parseInt(m[1], 16)
    const v = parseInt(String(value), 16)
    if (!Number.isFinite(v)) continue
    const fields = SCALE_FIELDS[address & 0xFF]
    const block = address & 0xF000
    if (!fields || (block !== 0x1000 && block !== 0x8000)) continue
    const channels = block === 0x8000
      ? [...new Set([...offsets].filter(a => (a & 0xFF) === (address & 0xFF)).map(a => (a >> 8) & 0xF))].sort((a, b) => a - b)
      : [(address >> 8) & 0xF]
    for (const ch of channels) {
      const chAddr = 0x1000 | (ch << 8) | (address & 0xFF)
      const before = live.has(chAddr) ? live.get(chAddr)! : byAddr.get(chAddr)
      live.set(chAddr, v)
      for (const [name, mask] of fields) {
        if (before === undefined || (before & mask) !== (v & mask)) (changes[ch] ??= new Set()).add(name)
      }
    }
  }
  const out: Record<string, string[]> = {}
  for (const [ch, f] of Object.entries(changes)) if (f.size) out[ch] = [...f].sort()
  return out
}

// ─────────────────────────────────────────────────────────── routes

export default function measure(r: Router, d: Daq) {
  // ── calib.py ──
  r.get('/calib/status', () => {
    const out: CalibStatus = {}
    for (const b of d.boards) {
      out[String(b.id)] = readTable(d, b, b.chan || 16).map(([offset, slope]) => ({ offset, slope, calibrated: isCalibrated(offset, slope) }))
    }
    return ok(out)
  })
  r.get('/calib/lines', () => ok(REFERENCE_LINES.map(l => ({ ...l }))))
  r.get('/calib/<board_id>/<int:channel>', (_q, p) => {
    const b = d.board(p.board_id)
    if (!b) return fail(404, { error: `No board ${p.board_id}` })
    const ch = Number(p.channel)
    const [offset, slope] = readTable(d, b, Math.max(b.chan || 16, ch + 1))[ch]
    const stored = state(d).points[d.boardKey(b)]?.[String(ch)]
    const out: CalibChannel = {
      offset, slope, calibrated: isCalibrated(offset, slope),
      points: stored ? JSON.parse(JSON.stringify(stored.points)) : [], updated: stored?.updated ?? null,
    }
    return ok(out)
  })
  r.put('/calib/<board_id>/<int:channel>', (req, p) => {
    const b = d.board(p.board_id)
    if (!b) return fail(404, { error: `No board ${p.board_id}` })
    const payload = isObj(req.body) ? req.body : {}
    const offset = pyFloat(payload.offset), slope = pyFloat(payload.slope)
    if (offset === null || slope === null) return fail(400, { error: 'offset and slope must be numbers' })
    const points = payload.points
    if (points !== undefined && points !== null && !Array.isArray(points)) return fail(400, { error: 'points must be a list' })
    if (!Number.isFinite(offset) || !Number.isFinite(slope) || slope === 0) return fail(400, { error: 'The slope must be a non-zero number' })
    const ch = Number(p.channel)
    const key = d.boardKey(b)
    const table = readTable(d, b, Math.max(b.chan || 16, ch + 1))
    const old = table[ch]
    table[ch] = [offset, slope]
    // calib/<name>_<id>.cal: what the spectra are calibrated from.
    d.calib[key] = table
    const now = d.nowMs()
    const m = state(d)
    if (Array.isArray(points)) {
      ;(m.points[key] ??= {})[String(ch)] = {
        points: JSON.parse(JSON.stringify(points)), offset, slope, convention: CONVENTION, updated: isoSeconds(now),
      }
    }
    moveAxisObjects(d, String(b.id), ch, old, [offset, slope])
    if (d.running && d.save) {
      const entry: Record<string, unknown> = {
        time: isoSeconds(now), board: String(b.id), board_name: b.name, channel: ch, offset, slope,
        previous: { offset: old[0], slope: old[1] },
      }
      if (Array.isArray(points)) entry.points = JSON.parse(JSON.stringify(points))
      ;(m.calibHistory[String(d.runNumber)] ??= []).push(entry)
    }
    return ok({ previous: { offset: old[0], slope: old[1] }, offset, slope })
  })
  r.post('/calib/<board_id>/<int:channel>/fit', (req, p) => {
    const b = d.board(p.board_id)
    if (!b) return fail(404, { error: `No board ${p.board_id}` })
    const payload = isObj(req.body) ? req.body : {}
    const xmin = pyFloat(payload.xmin), xmax = pyFloat(payload.xmax)
    if (xmin === null || xmax === null) return fail(400, { error: 'xmin and xmax must be numbers' })
    // The live spectrum of the acquisition: there is none until a run configured the board.
    if (!d.runBoards || d.boardIndex(b.id) === null) return fail(409, { error: 'No spectrum: start a run with this board' })
    const ch = Number(p.channel)
    // energy for DPP-PHA, qlong for DPP-PSD: the engine's 1-D spectrum, raw ADC bins.
    const spectrum = ch < b.chan ? d.physics.spectrum(ch) : new Uint32Array(0)
    try {
      return ok(fitPeak(spectrum, xmin, xmax))
    } catch (e) {
      if (e instanceof FitError) return fail(422, { error: e.message })
      throw e
    }
  })
  r.post('/calib/solve', req => {
    const payload = isObj(req.body) ? req.body : {}
    try {
      return ok(solveCalibration(payload.points || []))
    } catch (e) {
      if (e instanceof FitError) return fail(400, { error: e.message })
      throw e
    }
  })

  // ── current.py: the module registry and the current at the run start ──
  const pluginSettings = (m: ModuleDef): CurrentModuleValues => {
    const stored = state(d).plugins[m.key] ?? {}
    const out: CurrentModuleValues = {}
    for (const f of m.schema) {
      out[f.key] = f.default
      if (f.key in stored) { const c = cleanSetting(f, stored[f.key]); if (c.err === undefined) out[f.key] = c.v! }
    }
    return out
  }
  const pluginOrRefusal = (key: string): { m?: ModuleDef; res?: ReturnType<typeof fail> } => {
    const m = MODULES.find(x => x.key === key)
    if (!m) return { res: fail(404, { error: `There is no current module called "${key}"` }) }
    if (m.builtin) {
      return { res: fail(400, { error: `${m.label} is a built-in module: its settings are read and written through /current/module_settings while it is the active one` }) }
    }
    return { m }
  }
  const activeKey = () => String(d.current.module_type)
  r.get('/current/modules', () => {
    const out: CurrentModuleList = { modules: MODULES.map(describe), active: activeKey(), active_error: null, plugins_dir: 'instance/plugins/current' }
    return ok(out)
  })
  r.get('/current/modules/<key>/settings', (_q, p) => {
    const { m, res } = pluginOrRefusal(p.key)
    if (res) return res
    const active = activeKey() === m!.key
    const out: CurrentPluginSettings = {
      module_type: m!.key, label: m!.label, schema: m!.schema.map(f => ({ ...f })), settings: pluginSettings(m!), active, last_error: null,
    }
    return ok(out)
  })
  r.post('/current/modules/<key>/settings', (req, p) => {
    const { m, res } = pluginOrRefusal(p.key)
    if (res) return res
    const changes = req.body
    if (!isObj(changes)) return fail(400, { error: 'The settings must be given as names and values.' })
    const fields = new Map(m!.schema.map(f => [f.key, f]))
    const unknown = Object.keys(changes).filter(k => !fields.has(k)).sort()
    if (unknown.length) return fail(400, { error: `This module has no setting called ${unknown.slice(0, 5).join(', ')}.` })
    const values = pluginSettings(m!)
    for (const [k, v] of Object.entries(changes)) {
      const c = cleanSetting(fields.get(k)!, v)
      if (c.err !== undefined) return fail(400, { error: c.err })
      values[k] = c.v!
    }
    state(d).plugins[m!.key] = values
    return ok({ message: 'Settings updated successfully', settings: { ...values } })
  })
  r.get('/current/run_start', () => {
    if (!d.running) return ok({ current: null, source: null })
    const chIdx = d.current.module_type === 'tetramm' ? Math.max(0, Math.min(3, d.current.charge_channel)) : 0
    const reading = Math.max(0, d.physics.beamSample(Math.round(d.runSimStart * 10) / 10)[chIdx] ?? 0)
    if (d.save) {
      // The first line of the run's current log, when the module records one.
      const rec = d.runs.find(x => x.run_number === d.runNumber)
      if (rec?.demo.current) return ok({ current: reading, source: 'log' })
    }
    return ok({ current: reading, source: 'start' })
  })

  // ── stats.py: pinned and recent metrics ──
  const monitored = () => {
    const out = new Map<string, (typeof d.stats.paths)[number]>()
    for (const e of d.stats.paths) if (!out.has(e.path)) out.set(e.path, e)
    return out
  }
  /** The demo pins the two metrics it monitors from the start (a new experiment pins nothing). */
  const storedPins = (): PinRequest[] => {
    const m = state(d)
    if (m.pinned !== null) return m.pinned
    return [
      { path: 'demo.beam.current', decimals: 1 },
      { path: 'demo.accelerator.terminal_voltage', decimals: 2 },
    ]
  }
  const decimalsOf = (v: unknown, where: string): { v: number | null; err?: string } => {
    if (v === null || v === undefined || v === '') return { v: null }
    if (typeof v !== 'number' || !Number.isInteger(v)) return { v: null, err: `The decimals of ${where} are a whole number from 0 to 9, or left empty.` }
    if (v < 0 || v > 9) return { v: null, err: `The decimals of ${where} are from 0 to 9.` }
    return { v }
  }
  const resolvePins = (): PinnedMetric[] => {
    const mon = monitored()
    const seen = new Set<string>()
    const cards: PinnedMetric[] = []
    for (let item of storedPins() as unknown[]) {
      if (typeof item === 'string') item = { path: item }
      if (!isObj(item)) continue
      const path = item.path
      if (typeof path !== 'string' || !mon.has(path) || seen.has(path)) continue
      const dec = decimalsOf(item.decimals, path)
      seen.add(path)
      const e = mon.get(path)!
      cards.push({ path, label: String(e.alias || path), unit: String(e.unit || ''), decimals: dec.err ? null : dec.v, enabled: e.enabled !== false })
      if (cards.length >= 12) break
    }
    return cards
  }
  r.get('/stats/pinned', () => ok({ pinned: resolvePins() }))
  const setPinned = (req: { body: unknown }) => {
    const data = req.body
    if (!isObj(data) || !('pinned' in data)) return fail(400, { error: 'Send the pinned metrics as {"pinned": [...]}.' })
    const raw = data.pinned
    if (!Array.isArray(raw)) return fail(400, { error: 'The pinned metrics are a list.' })
    if (raw.length > 12) return fail(400, { error: 'At most 12 metrics can be pinned.' })
    const mon = monitored()
    const cleaned: PinRequest[] = []
    const seen = new Set<string>()
    for (let item of raw as unknown[]) {
      if (typeof item === 'string') item = { path: item }
      if (!isObj(item) || typeof item.path !== 'string') return fail(400, { error: 'A pinned metric is given by its path.' })
      const path = item.path.trim()
      if (!mon.has(path)) return fail(400, { error: `${path || '(empty)'} is not among the monitored metrics: add it on the Stats page first.` })
      if (seen.has(path)) return fail(400, { error: `${path} is pinned twice.` })
      seen.add(path)
      const dec = decimalsOf(item.decimals, path)
      if (dec.err) return fail(400, { error: dec.err })
      cleaned.push({ path, decimals: dec.v })
    }
    state(d).pinned = cleaned
    return ok({ pinned: resolvePins() })
  }
  r.put('/stats/pinned', setPinned)
  r.post('/stats/pinned', setPinned)

  r.get('/stats/recent', req => {
    const window = req.query.window ?? '-1h'
    const wm = /^-(\d+(?:\.\d+)?)(s|sec|min|h|d|w)$/.exec(window)
    if (!window.startsWith('-') || window.length > 8 || !wm) return fail(400, { error: 'window must look like -1h or -30min' })
    const mult: Record<string, number> = { s: 1, sec: 1, min: 60, h: 3600, d: 86400, w: 604800 }
    const nowS = d.nowMs() / 1000
    const from = nowS - Number(wm[1]) * mult[wm[2]]
    // The DAQ's own counting rates (and dead times) and the current modules' series are left out.
    const skip = [d.stats.graphite_prefix, 'daq.rates', 'ancillary.rates', 'demo.daq', 'rbd9103', 'tetram',
      'carbon', 'statsd', 'stats.statsd', 'stats_counts.statsd'].filter(Boolean).map(s => s.replace(/^\.+|\.+$/g, '') + '.')
    const leaves = d.metricTree().filter(path => !skip.some(s => (path + '.').startsWith(s)))
    const metrics: RecentMetric[] = []
    for (const path of leaves) {
      const m = d.metrics.get(path)
      if (!m) continue
      const vals: [number, number][] = []
      for (let i = 0; i < m.t.length; i++) if (m.t[i] >= from && m.t[i] <= nowS && m.v[i] !== null && Number.isFinite(m.v[i])) vals.push([m.t[i], m.v[i]])
      if (!vals.length) continue
      const [t, v] = vals[vals.length - 1]
      metrics.push({ path, value: v, timestamp: naiveSeconds(t * 1000), trend: vals.slice(-60).map(x => x[1]) })
    }
    metrics.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    return ok({ metrics, scanned: leaves.length, truncated: leaves.length >= 3000, window })
  })

  // ── experiment.py: the rates of the whole run ──
  r.get('/experiment/rate_history', req => {
    syncHistory(d)
    const h = state(d).rh
    const sinceRaw = req.query.since, genRaw = req.query.generation
    const since = sinceRaw !== undefined && pyFloat(sinceRaw) !== null ? pyFloat(sinceRaw) : null
    const generation = genRaw !== undefined && /^\s*[+-]?\d+\s*$/.test(genRaw) ? parseInt(genRaw, 10) : null
    const same = generation !== null && generation === h.generation
    const live = d.running && h.simStart === d.runSimStart
    const points = h.points.filter(pt => since === null || !same || pt.t > since)
    // At stop the last half-averaged sample is part of the run too.
    if (!live && h.pending && !(same && since !== null && h.pending.t <= since)) points.push(h.pending)
    const out: RateHistory = {
      run_start: h.run_start, generation: h.generation, step_s: h.step_s, metrics: [...RATE_METRICS],
      incremental: same && since !== null, running: live, points: JSON.parse(JSON.stringify(points)),
    }
    return ok(out)
  })

  // ── digitizer.py: the registers behind the live spectra ──
  r.get('/digitizer/<id>/run_registers', (_q, p) => {
    const b = d.board(p.id)
    if (d.running && b && d.runBoards?.includes(String(b.id))) {
      const rec = d.save ? d.runs.find(x => x.run_number === d.runNumber) : undefined
      const cfg = rec?.demo.config
      const mine = cfg && String(cfg.dgtzs?.BoardName) === b.name && String(cfg.dgtzs?.BoardNb) === String(b.id) ? cfg : null
      // A run that saves nothing has no copy of its registers in the demo: the saved ones stand in.
      const start = mine?.registers ?? d.configFor(b.id)?.registers
      if (start) {
        return ok({
          source: 'run', run: d.runNumber, registers: registersView(start),
          scale_changed: mine && rec ? scaleChanges(mine.registers, rec.demo.timeline) : {},
        })
      }
    }
    const config = d.configFor(p.id)
    if (!config || !config.registers) return fail(404, { message: 'Registers not found' })
    return ok({ source: 'saved', run: d.runNumber, registers: registersView(config.registers), scale_changed: {} })
  })
}

/** histogram_config.rescale_axis after a calibration change: ROIs and zooms stay on their peaks. */
function moveAxisObjects(d: Daq, boardId: string, ch: number, old: [number, number], next: [number, number]) {
  if (old[0] === next[0] && old[1] === next[1]) return
  const uncal = (c: [number, number]) => c[0] === 0 && c[1] === 1
  const toValue = (axis: number, c: [number, number]) => (uncal(c) ? axis - 0.5 : (axis - c[0]) / c[1])
  const toAxis = (value: number, c: [number, number]) => (uncal(c) ? value + 0.5 : c[0] + c[1] * value)
  const convert = (axis: number) => toAxis(toValue(axis, old), next)
  for (const e of d.hist.histograms) {
    if (String(e.boardId) !== boardId || Number(e.channel) !== ch) continue
    for (const roi of e.rois) {
      const lo = round(convert(roi.low), 2), hi = round(convert(roi.high), 2)
      roi.low = Math.min(lo, hi); roi.high = Math.max(lo, hi)
    }
    if (e.zoom) {
      const lo = round(convert(e.zoom.xmin), 2), hi = round(convert(e.zoom.xmax), 2)
      e.zoom.xmin = Math.min(lo, hi); e.zoom.xmax = Math.max(lo, hi)
    }
  }
}

/** datetime.isoformat() of a naive local datetime, whole seconds. */
function naiveSeconds(ms: number): string {
  const t = new Date(ms)
  return new Date(ms - t.getTimezoneOffset() * 60000).toISOString().replace(/\.\d{3}Z$/, '')
}
