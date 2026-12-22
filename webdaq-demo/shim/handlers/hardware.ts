// WebDAQ 6.0 hardware families against the simulated DAQ:
//   routes/sis3316.py      Struck SIS3316 (settings, info, counters, MAW trace, on-board histograms, probe)
//   routes/daq.py          the digitizer driver registry (hardware/daq/registry.py, builtin.py)
//   routes/coincidences.py online coincidence gates (services/coincidences.py)
//
// Everything here is simulated. The SIS3316 boards are boards of this module only
// (d.ext.hardware.sis.boards, plain JSON): they answer at documentation/default
// addresses, carry "simulated" in their identity, and never join the demo's CAEN
// acquisition (d.boards). Coincidence spectra are derived deterministically from
// the live spectra of the simulated V1730 and a small timing/cascade model.
import type {
  CoincConfig, CoincGate, CoincGateStatus, CoincStatus, DaqBoard, DaqBoardList, DaqCapabilities, DaqDataFormat,
  DaqDriver, DaqDriverList, DaqField, Sis3316Info, Sis3316Settings, Sis3316SettingsResponse,
} from '@webdaq/lib/api'
import { ok, fail, type Router, type Res } from '../router'
import type { Daq } from '../../sim/state/daq'
import { defaultCoinc, syncCoincidences } from '../../sim/state/coinc-hist'
import { th1f, th2f, emptyTH1F, type RootJson, type DetectorKind, type SourceId } from '../../sim/physics/api'

// ───────────────────────────────────────────────────────────── small maths

const mix = (a: number, b: number) => {
  let h = (a ^ Math.imul((b | 0) + 0x9e3779b9, 0x85ebca6b)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0
  return (h ^ (h >>> 15)) >>> 0
}
const strHash = (s: string) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0; return h }
/** Deterministic uniform in [0, 1) from integers. */
const u01 = (...xs: number[]) => { let h = 0x2545f491; for (const x of xs) h = mix(h, x); return h / 4294967296 }
/** Deterministic standard normal from integers. */
const gauss = (...xs: number[]) => {
  const a = Math.max(1e-12, u01(...xs, 1)), b = u01(...xs, 2)
  return Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * b)
}
/** Standard normal CDF (Abramowitz & Stegun 7.1.26 on erf). */
function ndtr(x: number) {
  const z = Math.abs(x) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * z)
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z)
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y)
}
/** A count from an expectation: x plus √x noise, deterministic in its key. */
const noisy = (x: number, ...key: number[]) => (x <= 0 ? 0 : Math.max(0, Math.round(x + Math.sqrt(x) * gauss(...key))))
/** An expectation turned into a whole number without bias (thinning of a measured spectrum). */
const thin = (x: number, ...key: number[]) => (x <= 0 ? 0 : Math.floor(x + u01(...key)))
const isObj = (b: unknown): b is Record<string, any> => !!b && typeof b === 'object' && !Array.isArray(b)
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

// ───────────────────────────────────────────── detector response (keV space)

type Det = DetectorKind | 'labr'
/** γ lines of each demo source, keV and relative intensity. */
const LINES: Record<SourceId, [number, number][]> = {
  co60: [[1173.2, 1.0], [1332.5, 1.0]],
  cs137: [[661.7, 0.85]],
  background: [[351.9, 0.37], [609.3, 0.46], [583.2, 0.30], [911.2, 0.26], [1460.8, 0.30], [2614.5, 0.36]],
  n14pg: [[6792, 1.0], [6172, 0.25], [5181, 0.15], [765, 0.15], [2375, 0.10], [1384, 0.10]],
  ambe: [[4438, 1.0]],
  cf252: [[700, 0.6], [1300, 0.5], [2200, 0.3], [3500, 0.15]],
}
const ROOM: [number, number][] = [[1460.8, 0.05], [2614.5, 0.04], [609.3, 0.04]]
function fwhm(det: Det, E: number) {
  switch (det) {
    case 'hpge': return 0.9 + 0.00075 * E
    case 'labr': return 0.029 * Math.sqrt(661.7 * Math.max(E, 1))
    case 'bgo': return 0.10 * Math.sqrt(661.7 * Math.max(E, 1))
    case 'ej309': return 0.15 * Math.sqrt(661.7 * Math.max(E, 1))
    default: return 0.08 * Math.sqrt(661.7 * Math.max(E, 1))
  }
}
/** Full-energy share of an interacting photon. Organic scintillators have no photopeak. */
const PEAK_SHARE: Record<Det, number> = { hpge: 0.22, labr: 0.4, bgo: 0.55, ej309: 0, he3: 1 }
const comptonEdge = (E: number) => { const k = (2 * E) / 511; return (E * k) / (1 + k) }
/** Share of one line's response inside [lo, hi) keV: Gaussian photopeak plus a flat Compton continuum. */
function lineIn(E: number, det: Det, lo: number, hi: number) {
  const pf = PEAK_SHARE[det]
  const s = fwhm(det, E) / 2.3548
  const ec = comptonEdge(E)
  const peak = pf ? pf * (ndtr((hi - E) / s) - ndtr((lo - E) / s)) : 0
  const ov = Math.max(0, Math.min(hi, ec) - Math.max(lo, 0))
  return peak + ((1 - pf) * ov) / ec
}
function lineSet(src: SourceId): [number, number][] {
  return [...LINES[src], ...ROOM]
}
/** Share of a source's response in [lo, hi) keV (lines plus a soft exponential continuum). */
function sourceIn(src: SourceId, det: Det, lo: number, hi: number) {
  const lines = lineSet(src)
  const sumI = lines.reduce((a, [, i]) => a + i, 0) + 0.3
  let v = 0
  for (const [E, I] of lines) v += I * lineIn(E, det, lo, hi)
  v += 0.3 * (Math.exp(-Math.max(lo, 0) / 400) - Math.exp(-Math.max(hi, 0) / 400))
  return v / sumI
}

// ───────────────────────────────────────────────────────────────── state

interface SisBoard {
  id: number
  host: string
  added_s: number
  settings: Sis3316Settings
  /** Per channel, the demo time of the last on-board histogram clear. */
  cleared: number[]
  /** Bumped at every clear: a cleared histogram gets fresh noise. */
  epoch: number[]
}
interface GateMark { sig: string; since_s: number }
interface HwState {
  v: 1
  sis: { boards: SisBoard[] }
  coinc: { config: CoincConfig; marks: Record<string, GateMark>; reset_s: number }
  /** The last run this module saw: [start, end|null] in demo time. */
  run: { start: number; end: number | null } | null
}

const SIS_DEFAULT_BOARD = {
  sample_clock_mhz: 250.0, header_id: 0, readout_interval_ms: 200, bank_threshold_words: 0x400000,
  trigger_gate_window: 400, pre_trigger_delay: 100, raw_samples: 500, raw_start_index: 0,
  pileup_window: 0, repileup_window: 0, save_peak_accumulators: false, save_maw_values: false,
  maw_test_buffer_length: 0, maw_test_buffer_pretrigger: 100, maw_test_buffer_energy: true,
  onboard_histograms: true, nim_ti_as_trigger: false, nim_ti_timestamp_clear: false,
  lemo_co_select: 0, lemo_to_select: 0, lemo_uo_select: 0, spectrum_bins: 16384,
}
const SIS_DEFAULT_CHANNEL = {
  enabled: false, invert: false, input_range: '5V', termination_50ohm: true, dac_offset: 0x8000,
  internal_trigger: true, external_trigger: false, trigger_peaking: 8, trigger_gap: 8, trigger_threshold: 100,
  high_energy_threshold: 0, cfd: '50', trigger_pulse_length: 10, energy_peaking: 200, energy_gap: 50,
  tau_table: 0, tau_factor: 0, energy_extra_filter: 0, energy_pickup_index: 0, histogram_divider: 200,
  histogram_offset: 0, histogram_pileup: false, counter_input: false, counter_name: '', counter_scale: 1.0, counter_unit: '',
}
const CLOCK_CHOICES = [25, 50, 62.5, 100, 125, 250]
const GAIN_CODES = ['1.9V', '2V', '5V']
const STATISTIC_NAMES = ['internal', 'hit', 'deadtime', 'pileup', 'veto', 'high_energy']
const HISTOGRAM_BINS = 65536

const sisDefaults = (): Sis3316Settings => ({ board: { ...SIS_DEFAULT_BOARD }, channel_defaults: { ...SIS_DEFAULT_CHANNEL } as any, channels: {} })

function S(d: Daq): HwState {
  const s = (d.ext.hardware ??= {}) as Partial<HwState>
  s.v ??= 1
  s.sis ??= { boards: [] }
  s.sis.boards ??= []
  s.coinc ??= { config: defaultCoinc(), marks: {}, reset_s: 0 }
  s.run ??= null
  observeRun(d, s as HwState)
  return s as HwState
}

/** Keep track of the run the coincidences and the SIS3316 counters belong to. */
function observeRun(d: Daq, s: HwState) {
  if (d.running) {
    if (!s.run || s.run.start !== d.runSimStart) s.run = { start: d.runSimStart, end: null }
  } else if (d.runBoards) {
    if (!s.run || s.run.start !== d.runSimStart) s.run = { start: d.runSimStart, end: recordedEnd(d, d.runSimStart) ?? d.simT }
    else if (s.run.end === null) s.run.end = recordedEnd(d, d.runSimStart) ?? d.simT
  }
}
function recordedEnd(d: Daq, start: number): number | null {
  const r = d.runs.find(x => Math.abs(x.demo.sim_start_s - start) < 1e-3)
  return r?.demo.sim_end_s ?? null
}
/** Demo-time intervals during which the acquisition ran (saved runs, plus the run going on). */
function runIntervals(d: Daq): [number, number][] {
  const out: [number, number][] = []
  for (const r of d.runs) {
    const end = r.demo.sim_end_s ?? (d.running && Math.abs(r.demo.sim_start_s - d.runSimStart) < 1e-3 ? d.simT : null)
    if (end !== null) out.push([r.demo.sim_start_s, end])
  }
  if (d.running && !out.some(([a]) => Math.abs(a - d.runSimStart) < 1e-3)) out.push([d.runSimStart, d.simT])
  return out.sort((a, b) => a[0] - b[0])
}
const liveSince = (iv: [number, number][], t0: number) => iv.reduce((a, [x, y]) => a + Math.max(0, y - Math.max(x, t0)), 0)
/** Wall-clock epoch seconds of a demo instant. */
const wallS = (d: Daq, t: number) => (d.clock.now() - (d.simT - t) * 1000) / 1000

// ─────────────────────────────────────────────────── SIS3316: settings model

class SettingError extends Error {}
function pyIntOf(v: unknown, what: string): number {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v)
  if (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v)) return parseInt(v, 10)
  throw new SettingError(`invalid literal for int() with base 10: ${JSON.stringify(v)} (${what})`)
}
function pyFloatOf(v: unknown, what: string): number {
  const x = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : typeof v === 'boolean' ? Number(v) : NaN
  if (!Number.isFinite(x)) throw new SettingError(`could not convert ${JSON.stringify(v)} to float (${what})`)
  return x
}
const even = (v: unknown, lo: number, hi: number, what: string) => { let x = pyIntOf(v, what); x = Math.max(lo, Math.min(hi, x)); return x - (x & 1) }
const metricName = (name: unknown, ch: number) => String(name ?? '').replace(/[µμ]/g, 'u').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || `ch_${ch}`

function applyDefaults(raw: any): Sis3316Settings {
  const out = sisDefaults() as any
  const s = isObj(raw) ? raw : {}
  Object.assign(out.board, isObj(s.board) ? s.board : {})
  Object.assign(out.channel_defaults, isObj(s.channel_defaults) ? s.channel_defaults : {})
  for (const [k, v] of Object.entries(isObj(s.channels) ? s.channels : {})) out.channels[String(pyIntOf(k, 'channel'))] = { ...(isObj(v) ? v : {}) }
  return out
}
function channelSettings(s: Sis3316Settings, ch: number): Record<string, any> {
  return { ...SIS_DEFAULT_CHANNEL, ...s.channel_defaults, ...(s.channels[String(ch)] ?? {}) }
}
/** sis3316daq.settings.validate: clamp to what the hardware takes; SettingError on bad enums. */
function validateSis(raw: unknown): Sis3316Settings {
  const s = applyDefaults(raw) as any
  const b = s.board
  const clock = pyFloatOf(b.sample_clock_mhz, 'sample_clock_mhz')
  if (!CLOCK_CHOICES.includes(clock)) throw new SettingError(`sample clock ${clock} MHz not supported (choose one of [${CLOCK_CHOICES.map(c => c.toFixed(1)).join(', ')}])`)
  b.sample_clock_mhz = clock
  b.readout_interval_ms = Math.max(20, Math.min(10000, pyIntOf(b.readout_interval_ms, 'readout_interval_ms')))
  b.bank_threshold_words = Math.max(1024, Math.min(0xFE0000, pyIntOf(b.bank_threshold_words, 'bank_threshold_words')))
  b.trigger_gate_window = even(b.trigger_gate_window, 2, 65536, 'trigger_gate_window')
  b.pre_trigger_delay = even(b.pre_trigger_delay, 0, 2042, 'pre_trigger_delay')
  b.raw_samples = even(b.raw_samples, 0, 32000, 'raw_samples')
  b.raw_start_index = even(b.raw_start_index, 0, 65534, 'raw_start_index')
  b.pileup_window = even(b.pileup_window, 0, 65534, 'pileup_window')
  b.repileup_window = even(b.repileup_window, 0, 65534, 'repileup_window')
  b.maw_test_buffer_length = even(b.maw_test_buffer_length, 0, 1024, 'maw_test_buffer_length')
  b.maw_test_buffer_pretrigger = even(b.maw_test_buffer_pretrigger, 2, 1022, 'maw_test_buffer_pretrigger')
  b.spectrum_bins = Math.max(256, Math.min(65536, pyIntOf(b.spectrum_bins, 'spectrum_bins')))
  for (const k of ['lemo_co_select', 'lemo_to_select', 'lemo_uo_select']) b[k] = pyIntOf(b[k], k) >>> 0
  for (const blk of [s.channel_defaults, ...Object.values(s.channels)] as Record<string, any>[]) {
    if ('input_range' in blk && !GAIN_CODES.includes(String(blk.input_range))) throw new SettingError(`input range must be one of ['1.9V', '2V', '5V']`)
    if ('cfd' in blk && !['off', 'zero', '50'].includes(String(blk.cfd))) throw new SettingError('cfd must be off, zero or 50')
    for (const [k, lo, hi] of [['trigger_peaking', 2, 510], ['trigger_gap', 2, 510], ['energy_peaking', 2, 2044], ['energy_gap', 2, 510]] as const) {
      if (k in blk) blk[k] = even(blk[k], lo, hi, k)
    }
    if ('dac_offset' in blk) blk.dac_offset = Math.max(0, Math.min(0xFFFF, pyIntOf(blk.dac_offset, 'dac_offset')))
    if ('tau_table' in blk) blk.tau_table = Math.max(0, Math.min(3, pyIntOf(blk.tau_table, 'tau_table')))
    if ('tau_factor' in blk) blk.tau_factor = Math.max(0, Math.min(63, pyIntOf(blk.tau_factor, 'tau_factor')))
    if ('energy_extra_filter' in blk) blk.energy_extra_filter = Math.max(0, Math.min(3, pyIntOf(blk.energy_extra_filter, 'energy_extra_filter')))
    if ('histogram_divider' in blk) blk.histogram_divider = Math.max(1, Math.min(4095, pyIntOf(blk.histogram_divider, 'histogram_divider')))
    if ('trigger_threshold' in blk) blk.trigger_threshold = Math.max(0, Math.min(0x7FFFFFF, pyIntOf(blk.trigger_threshold, 'trigger_threshold')))
    if ('counter_input' in blk) blk.counter_input = Boolean(blk.counter_input)
    if ('counter_name' in blk) blk.counter_name = String(blk.counter_name ?? '').trim().slice(0, 40)
    if ('counter_unit' in blk) blk.counter_unit = String(blk.counter_unit ?? '').trim().slice(0, 16)
    if ('counter_scale' in blk) {
      const x = Number(blk.counter_scale)
      if (typeof blk.counter_scale === 'boolean' || !Number.isFinite(x)) throw new SettingError(Number.isNaN(x) ? 'counter scale must be a number' : 'counter scale must be a non-zero finite number')
      if (x === 0) throw new SettingError('counter scale must be a non-zero finite number')
      blk.counter_scale = x
    }
    if ('trigger_pulse_length' in blk) blk.trigger_pulse_length = even(blk.trigger_pulse_length, 2, 254, 'trigger_pulse_length')
  }
  for (const k of Object.keys(s.channels)) if (!(Number(k) >= 0 && Number(k) < 16)) throw new SettingError(`channel ${k} out of range 0-15`)
  const seen: Record<string, number> = {}
  for (let ch = 0; ch < 16; ch++) {
    const cs = channelSettings(s, ch)
    if (!cs.counter_input) continue
    const key = metricName(cs.counter_name, ch).toLowerCase()
    if (key in seen) throw new SettingError(`counter inputs on channels ${seen[key]} and ${ch} have the same name: give each its own`)
    seen[key] = ch
  }
  return s
}

// ────────────────────────────────────────────── SIS3316: the simulated board

/** The demo's SIS3316 boards answer here: the add form's default range and a documentation range (RFC 5737). */
const SIS_HOST_RE = /^(192\.168\.1\.(1[0-1][0-9])|192\.0\.2\.([1-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-4]))$/
const sisAnswers = (host: string) => {
  const m = /^192\.168\.1\.(\d+)$/.exec(host)
  if (m) return Number(m[1]) >= 100 && Number(m[1]) <= 115
  return SIS_HOST_RE.test(host)
}
const SIS_HOSTS_SENTENCE = 'the simulated SIS3316 boards of this demo answer at 192.168.1.100–115 and 192.0.2.1–254'

function sisBoardDict(b: SisBoard) {
  return { id: b.id, name: 'SIS3316', chan: 16, dpp: 'SIS3316', vendor: 'sis3316', link_type: 'Ethernet', link_num: b.host, vme: '0' }
}
const serialOf = (host: string) => 100 + (strHash(host) % 400)

function sisIdentity(d: Daq, host: string, board?: SisBoard): Sis3316Info & Record<string, unknown> {
  const serial = serialOf(host)
  const clock = board ? Number(board.settings.board.sample_clock_mhz) : 250
  const up = board ? Math.max(0, d.simT - board.added_s) : 0
  const temp = 38.6 + 3.4 * (1 - Math.exp(-up / 600)) + (d.running ? 0.8 : 0) + 0.15 * Math.sin(d.simT / 97)
  return {
    model: 'SIS3316 (simulated)', module_id: '0x3316', serial,
    mac: `00:00:56:31:${(0x60 + (serial >> 8)).toString(16).padStart(2, '0')}:${(serial & 0xff).toString(16).padStart(2, '0')}`,
    vme_fpga_firmware: '0x2008', adc_fpga_firmware: Array(4).fill('0x0250000C'), adc_type: '250MHz-14bit', adc_bits: 14,
    channels: 16, udp_protocol: 'simulated (in-browser demo)', hardware_version: 2,
    temperature_c: Math.round(temp * 10) / 10, simulated: true,
    ...(board ? { name: 'SIS3316', board_id: String(board.id), host, sample_clock_mhz: clock, failed: false } : { host }),
  }
}

/** ADC counts of pulse height per keV, by input range. */
const GAIN: Record<string, number> = { '5V': 2.0, '2V': 5.0, '1.9V': 5.26 }
/** The detector each SIS3316 channel is cabled to in the demo: HPGe on even channels, LaBr3 on odd ones. */
const sisDet = (ch: number): Det => (ch % 2 === 0 ? 'hpge' : 'labr')
/** keV per on-board histogram bin: bin = MAW energy / divider, MAW energy = height × peaking. */
function sisKevPerBin(cs: Record<string, any>) {
  return Number(cs.histogram_divider) / ((GAIN[cs.input_range] ?? 2) * Number(cs.energy_peaking))
}
/** Hits per second of an enabled channel (internal triggers above its threshold). */
function sisRate(d: Daq, b: SisBoard, ch: number) {
  const cs = channelSettings(b.settings, ch)
  if (!cs.enabled || !cs.internal_trigger) return 0
  const thrKev = Number(cs.trigger_threshold) / (GAIN[cs.input_range] ?? 2)
  const above = sourceIn(d.scenario.source, sisDet(ch), thrKev, 20000)
  return (260 + 23 * ch) * above
}
/** Live time fraction of an event of this board's gate window at rate R. */
function sisDeadTime(b: SisBoard) {
  const bs = b.settings.board
  return (Number(bs.trigger_gate_window) * 1000) / Number(bs.sample_clock_mhz) * 1e-9
}

function sisOnboard(d: Daq, b: SisBoard, ch: number, nbins: number): number[] {
  const out = new Array<number>(nbins).fill(0)
  const cs = channelSettings(b.settings, ch)
  if (!b.settings.board.onboard_histograms || !cs.enabled) return out
  const live = liveSince(runIntervals(d), Math.max(b.added_s, b.cleared[ch] ?? 0))
  const n = sisRate(d, b, ch) * live
  if (n <= 0) return out
  const k = sisKevPerBin(cs)
  const thrKev = Number(cs.trigger_threshold) / (GAIN[cs.input_range] ?? 2)
  const norm = sourceIn(d.scenario.source, sisDet(ch), thrKev, 20000)
  const off = Number(cs.histogram_offset) || 0
  const seed = mix(mix(b.id, ch), b.epoch[ch] ?? 0)
  for (let i = 0; i < nbins; i++) {
    const lo = Math.max((i + off) * k, thrKev), hi = (i + 1 + off) * k
    if (hi <= lo) continue
    const x = (n * sourceIn(d.scenario.source, sisDet(ch), lo, hi)) / norm
    out[i] = x > 0 ? noisy(x, seed, i) : 0
  }
  return out
}

function sisRunBlock(d: Daq, s: HwState, b: SisBoard) {
  const iv = runIntervals(d).filter(([, y]) => y > b.added_s)
  if (!iv.length) return null
  const [t0raw, t1] = iv[iv.length - 1]
  const t0 = Math.max(t0raw, b.added_s)
  const running = d.running
  const T = Math.max(0, t1 - t0)
  const tau = sisDeadTime(b)
  const rows: Record<string, any>[] = []
  const enabled: number[] = []
  for (let ch = 0; ch < 16; ch++) {
    const cs = channelSettings(b.settings, ch)
    const R = sisRate(d, b, ch)
    const lost = R * R * tau / (1 + R * tau)
    const hit = Math.round((R - lost) * T)
    const dead = Math.round(lost * T)
    const pile = Number(b.settings.board.pileup_window) > 0 ? Math.round(R * R * Number(b.settings.board.pileup_window) * 4e-9 * T) : 0
    const internal = hit + dead
    if (cs.enabled) enabled.push(ch)
    rows.push({
      internal, hit, deadtime: dead, pileup: pile, veto: 0, high_energy: 0,
      channel: ch, enabled: !!cs.enabled, events: hit,
      dead_fraction: internal ? dead / internal : null, live_fraction: internal ? hit / internal : null,
      ...(running ? { trigger_rate: R, event_rate: R - lost, interval_dead_fraction: R ? lost / R : null } : {}),
    })
  }
  const counters = enabled.map(ch => ({ ch, cs: channelSettings(b.settings, ch) })).filter(x => x.cs.counter_input).map(({ ch, cs }) => {
    const n = rows[ch].internal
    return { channel: ch, name: cs.counter_name || `Channel ${ch}`, unit: cs.counter_unit, scale: cs.counter_scale, metric: metricName(cs.counter_name, ch),
      counts: n, total: n * cs.counter_scale, rate: running ? sisRate(d, b, ch) * cs.counter_scale : null }
  })
  const temp = sisIdentity(d, b.host, b).temperature_c
  const counted = Math.max(0, T - Number(b.settings.board.readout_interval_ms) / 2000)
  return {
    running, started: true, elapsed_s: running ? T : null, counted_s: counted, uncounted_banks: 0,
    temperature_c: temp, names: [...STATISTIC_NAMES], channels: rows, counters,
    summary: running ? null : {
      board_id: String(b.id), duration_s: T, counted_s: counted,
      temperature_c: { last: temp, min: Math.round((temp - 0.4) * 10) / 10, max: Math.round((temp + 0.3) * 10) / 10 },
      integrity: { ok: true, mismatches: [] },
    },
  }
}

const MAW_EMPTY = 'No trapezoid trace — set a MAW test buffer length and start a run'
function sisMaw(d: Daq, b: SisBoard, ch: number): number[] | null {
  const bs = b.settings.board
  const L = Number(bs.maw_test_buffer_length)
  const cs = channelSettings(b.settings, ch)
  const iv = runIntervals(d).filter(([, y]) => y > b.added_s)
  if (!L || !cs.enabled || !iv.length || !(ch >= 0 && ch < 16)) return null
  const t = d.running ? d.simT : iv[iv.length - 1][1]
  const tick = Math.floor(t * 2)
  // One hit of the channel: a line of the source when the dice say so, else the continuum.
  const lines = lineSet(d.scenario.source)
  const r = u01(b.id, ch, tick, 7)
  const E = r < 0.6 ? lines[Math.floor(u01(b.id, ch, tick, 8) * lines.length)][0] : 80 + 1500 * u01(b.id, ch, tick, 9)
  const energy = !!bs.maw_test_buffer_energy
  const P = Number(energy ? cs.energy_peaking : cs.trigger_peaking)
  const G = Number(energy ? cs.energy_gap : cs.trigger_gap)
  const pre = Number(bs.maw_test_buffer_pretrigger)
  const h = E * (GAIN[cs.input_range] ?? 2)
  const tauTrue = 50e-6 * Number(bs.sample_clock_mhz) * 1e6
  const tauSet = Number(cs.tau_factor) > 0 ? Number(cs.tau_factor) * (1 << Number(cs.tau_table)) * 200 : 0
  const start = -(2 * P + G + 8)
  const n = L - start
  const t0 = pre - start - (energy ? 0 : Math.round(P / 2))
  // Preamplifier pulse, pole-zero corrected with the set decay time (none when tau_factor is 0).
  const x = new Float64Array(n)
  let acc = 0
  for (let i = 0; i < n; i++) {
    const v = (i >= t0 ? h * Math.exp(-(i - t0) / tauTrue) : 0) + 2.5 * gauss(b.id, ch, tick, i)
    acc += v
    x[i] = tauSet > 0 && energy ? v + acc / tauSet : v
  }
  const cum = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + x[i]
  const win = (a: number, len: number) => cum[Math.max(0, Math.min(n, a + 1))] - cum[Math.max(0, Math.min(n, a + 1 - len))]
  const out = new Array<number>(L)
  for (let k = 0; k < L; k++) {
    const i = k - start
    out[k] = Math.round(win(i, P) - win(i - P - G, P))
  }
  return out
}

// ─────────────────────────────────────────── exported for the board handlers

/**
 * POST /experiment/add_board with {"vendor": "sis3316", id, link_num}: what
 * daq_manager.add_board does for an SIS3316 (identify it at its IP, refuse a
 * taken id or address, write default settings). For the core handlers to call;
 * it touches only d.ext.hardware. Returns the full board list like add_board.
 */
export function addSis3316Board(d: Daq, raw: any): { status: number; data: unknown } {
  const s = S(d)
  const rawId = raw?.id
  if (rawId === undefined || rawId === null || String(rawId).trim() === '') return { status: 409, data: { message: 'A board ID is required.' } }
  const id = Number(String(rawId).trim())
  if (!Number.isInteger(id) || id < 0) return { status: 409, data: { message: `Board ID must be a whole number, 0 or more (got '${rawId}').` } }
  const taken = d.board(id) ?? s.sis.boards.find(b => b.id === id)
  if (taken) return { status: 409, data: { message: `Board ID ${id} is already used. Two boards cannot share an ID: give this board a different ID, or remove the existing one first.` } }
  const host = String(raw?.link_num ?? '192.168.1.100').trim()
  if (s.sis.boards.some(b => b.host === host)) return { status: 409, data: { message: `An SIS3316 at ${host} is already configured.` } }
  if (d.running) return { status: 409, data: { message: 'Boards cannot be added while a run is going.' } }
  if (!sisAnswers(host)) return { status: 404, data: { message: `Failed to connect to the board! No SIS3316 answered at ${host} (${SIS_HOSTS_SENTENCE}).` } }
  const settings = sisDefaults()
  // A laboratory's template: the two channels with detectors in the demo are switched on.
  settings.channels = { 0: { enabled: true }, 1: { enabled: true } } as any
  s.sis.boards.push({ id, host, added_s: d.simT, settings, cleared: Array(16).fill(0), epoch: Array(16).fill(0) })
  s.sis.boards.sort((a, b) => a.id - b.id)
  return { status: 200, data: [...d.boardsJson(), ...sis3316Boards(d)] }
}
/** POST /experiment/remove_board for an SIS3316 of this module. True when one was removed. */
export function removeSis3316Board(d: Daq, id: string | number): boolean {
  const s = S(d)
  const i = s.sis.boards.findIndex(b => String(b.id) === String(id))
  if (i < 0) return false
  s.sis.boards.splice(i, 1)
  return true
}
/** The SIS3316 entries of conf/settings.json's board list (for /digitizer/boards and /experiment/boards). */
export function sis3316Boards(d: Daq) {
  return S(d).sis.boards.map(sisBoardDict)
}

// ─────────────────────────────────────────────────────── driver registry

const CAPS = (o: Partial<DaqCapabilities>): DaqCapabilities => ({
  energy_spectra: true, psd: false, time_between_hits: false, waveforms: false, waveform_switch: false,
  list_mode_files: true, rates: true, timestamps: true, online_settings: false, scan: false,
  free_running: true, synchronisation: false, simulated: false, variants: [], ...o,
})
const field = (key: string, label: string, type: string, def: unknown, extra: Record<string, unknown> = {}): DaqField =>
  ({ key, label, type, default: def, unit: '', help: '', ...extra }) as unknown as DaqField
const DEMO_VERSION = 'in-browser demo'
interface DriverDef { key: string; label: string; description: string; caps: DaqCapabilities; pages: string[]; conn: DaqField[]; board: DaqField[]; channel: DaqField[]; formats: DaqDataFormat[]; max: number }
const DRIVERS: DriverDef[] = [
  {
    key: 'caen', label: 'CAEN digitizer', description: 'CAEN digitizers with DPP-PHA or DPP-PSD firmware (USB, optical link, A4818)',
    caps: CAPS({ psd: true, time_between_hits: true, waveforms: true, waveform_switch: true, online_settings: true, scan: true, synchronisation: true, variants: ['DPP-PHA', 'DPP-PSD'] }),
    pages: ['caen-registers', 'tuner'], max: 31, board: [], channel: [],
    conn: [
      field('link_type', 'Link type', 'choice', 'Optical', { choices: ['Optical', 'USB', 'A4818'] }),
      field('link_num', 'Link number', 'text', '0', { help: 'The link number, or the PID of an A4818 adapter.' }),
      field('vme', 'VME address', 'text', '0', { help: 'Hexadecimal; 0 for a desktop board.' }),
      field('dpp', 'DPP firmware', 'choice', 'DPP-PHA', { choices: ['DPP-PHA', 'DPP-PSD'] }),
    ],
    formats: [{ name: 'CAEN raw data', pattern: '*.caendat', media_type: 'application/octet-stream',
      description: 'A header describing the boards, then the board aggregates exactly as the digitizers sent them (CAEN DPP-PHA / DPP-PSD list mode, with waveforms when they were recorded).',
      documentation: 'server/native/caendaq/README.md; CAEN UM5678 (DPP-PHA) and UM4380 (DPP-PSD)', reader: 'RUReader (server/native/rureader), which converts to ROOT' }],
  },
  {
    key: 'sis3316', label: 'Struck SIS3316', description: 'Struck SIS3316 16-channel digitizer over Ethernet (UDP)',
    caps: CAPS({ time_between_hits: true, waveforms: true, waveform_switch: true, online_settings: true }),
    pages: ['sis3316'], max: 2 ** 31 - 1, board: [], channel: [],
    conn: [field('link_num', 'IP address', 'text', '192.168.1.100')],
    formats: [{ name: 'SIS3316 events (HDF5)', pattern: '*.h5', media_type: 'application/x-hdf5',
      description: 'One HDF5 file per run part with the events of every SIS3316 board (time stamp, energy, flags and, when recorded, raw samples), and the settings they were taken with.',
      documentation: 'server/native/sis3316daq/README.md', reader: 'h5py, or any HDF5 reader' }],
  },
  {
    key: 'demo', label: 'Simulated board', description: 'Simulated board (demo mode): two detectors in a simulated beam',
    caps: CAPS({ waveforms: true, simulated: true }), pages: [], max: 2 ** 31 - 1, conn: [],
    board: [field('rate_scale', 'Count rate', 'number', 1.0, { minimum: 0.01, maximum: 20, help: 'Multiplies the count rates of both detectors (1 is about 600 and 900 events per second in the beam).' })],
    channel: [field('threshold_kev', 'Threshold', 'number', 40.0, { unit: 'keV', minimum: 0, maximum: 2000, help: 'Events below this energy are not recorded.' })],
    formats: [{ name: 'WebDAQ list mode', pattern: '*.wdlm', media_type: 'application/octet-stream',
      description: 'The events of the driver boards (time stamp, board, channel, energy, flags), written by WebDAQ for every event driver.',
      documentation: 'doc/hardware-plugins.md', reader: 'WebDAQ (server/app/hardware/daq/listmode.py)' }],
  },
]
function describeDriver(x: DriverDef): DaqDriver {
  return {
    key: x.key, label: x.label, description: x.description, version: DEMO_VERSION, builtin: true, source: 'built in',
    available: true, error: null,
    // The demo source is offered only in WebDAQ's demo mode, which this in-browser demo is not:
    // it presents its simulated V1730 as a CAEN board.
    offered: !x.caps.simulated,
    capabilities: x.caps, connection_schema: x.conn, board_schema: x.board, channel_schema: x.channel,
    data_formats: x.formats, pages: x.pages, generic: !x.pages.length, max_board_id: x.max, demo_only: x.caps.simulated,
  }
}
function describeBoard(key: string) {
  const x = DRIVERS.find(z => z.key === key)!
  return { driver: key, driver_label: x.label, driver_version: DEMO_VERSION, driver_available: true, driver_error: null, pages: x.pages, generic: !x.pages.length, capabilities: x.caps }
}
type AnyBoard = { id: number | string; name?: string; vendor?: string; [k: string]: unknown }
function allBoards(d: Daq): AnyBoard[] {
  return [...d.boardsJson() as AnyBoard[], ...sis3316Boards(d)].sort((a, b) => Number(a.id) - Number(b.id))
}
const driverKeyOf = (b: AnyBoard) => (String(b.vendor ?? '').toLowerCase() === 'sis3316' ? 'sis3316' : 'caen')

// ─────────────────────────────────────────────────────── coincidences model

const DT_BINS = 1000
const MATRIX_BINS = 512
const MAX_GATES = 16
const MAX_SUM_BINS = 65536
const channelKey = (b: unknown, c: unknown) => `${b}:${Math.trunc(Number(c))}`

class ConfigError extends Error {}
function normaliseCoinc(cfg: unknown, prevIds: () => string): CoincConfig {
  if (!isObj(cfg)) throw new ConfigError('Expected a configuration object')
  const num = (v: unknown, what: string) => { const x = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN; if (!Number.isFinite(x)) throw new ConfigError(`could not convert ${JSON.stringify(v)} to float (${what})`); return x }
  const out: CoincConfig = { version: 1, latency_ms: 2000, offsets_ns: {}, raw_data: Boolean(cfg.raw_data ?? true), coincidence_file: Boolean(cfg.coincidence_file), gates: [] }
  out.latency_ms = Math.trunc(Math.min(60000, Math.max(100, num(cfg.latency_ms ?? 2000, 'latency_ms'))))
  const offsets = cfg.offsets_ns ?? {}
  if (!isObj(offsets)) throw new ConfigError("offsets_ns must map 'board:channel' to nanoseconds")
  for (const [k, v] of Object.entries(offsets)) {
    const i = k.lastIndexOf(':'), board = i > 0 ? k.slice(0, i) : '', ch = i > 0 ? k.slice(i + 1) : ''
    if (!board || !/^\d+$/.test(ch)) throw new ConfigError(`Bad channel '${k}' in offsets_ns (expected 'board:channel')`)
    const x = num(v, k)
    if (x !== 0) out.offsets_ns[channelKey(board, ch)] = x
  }
  const gates = cfg.gates ?? []
  if (!Array.isArray(gates)) throw new ConfigError('gates must be a list')
  if (gates.length > MAX_GATES) throw new ConfigError(`At most ${MAX_GATES} coincidence gates`)
  const seen = new Set<string>()
  gates.forEach((g: unknown, i: number) => {
    if (!isObj(g)) throw new ConfigError(`Gate ${i + 1} is not an object`)
    const def = { name: '', enabled: true, channels: [], partners: [], mode: 'coincidence', window_ns: 100, min_partners: 1, dt_range_ns: 1000, matrix: false, sum: false, sum_partners: 'all', sum_max_kev: 16384, sum_bin_kev: 1,
      channel_energy: null, partner_energy: null, sum_energy: null, match_kev: null, write: false }
    const gate: any = { ...def }
    for (const k of Object.keys(def)) if (k in g) gate[k] = g[k]
    let id = String(g.id || prevIds())
    if (seen.has(id)) id = prevIds()
    seen.add(id)
    const label = gate.name || `Gate ${i + 1}`
    gate.id = id
    gate.name = String(gate.name).slice(0, 80)
    gate.enabled = Boolean(gate.enabled)
    for (const side of ['channels', 'partners']) {
      const refs: [string, number][] = []
      for (const item of gate[side] ?? []) {
        if (!isObj(item) || item.board === undefined || item.channel === undefined || !Number.isFinite(Number(item.channel))) throw new ConfigError(`${label}: bad channel ${JSON.stringify(item)}`)
        const ref: [string, number] = [String(item.board), Math.trunc(Number(item.channel))]
        if (!(ref[1] >= 0 && ref[1] < 64)) throw new ConfigError(`${label}: channel ${ref[1]} is out of range`)
        if (!refs.some(r => r[0] === ref[0] && r[1] === ref[1])) refs.push(ref)
      }
      if (refs.length > 32) throw new ConfigError(`${label}: at most 32 channels per side`)
      gate[side] = refs.map(([board, channel]) => ({ board, channel }))
    }
    if (!['coincidence', 'anticoincidence'].includes(gate.mode)) throw new ConfigError(`${label}: mode must be 'coincidence' or 'anticoincidence'`)
    gate.window_ns = num(gate.window_ns, 'window_ns')
    if (!(gate.window_ns > 0 && gate.window_ns <= 1e6)) throw new ConfigError(`${label}: the window must be between 0 and 1 ms`)
    gate.dt_range_ns = num(gate.dt_range_ns, 'dt_range_ns')
    if (!(gate.dt_range_ns > 0 && gate.dt_range_ns <= 1e7)) throw new ConfigError(`${label}: the Δt range must be between 0 and 10 ms`)
    // 0 keeps every hit of the channels, with whatever partners it has (a sum of detectors).
    gate.min_partners = Math.max(gate.mode === 'anticoincidence' ? 1 : 0, Math.trunc(num(gate.min_partners, 'min_partners')))
    gate.matrix = Boolean(gate.matrix)
    gate.sum = Boolean(gate.sum)
    gate.write = Boolean(gate.write)
    const bound = (v: unknown, what: string) => (v === null || v === undefined || v === '' ? null : num(v, what))
    const window = (v: any, what: string, units: string[]) => {
      if (!v) return null
      if (!isObj(v)) throw new ConfigError(`${label}: ${what} must be an object with low, high and unit`)
      const low = bound(v.low, `the lower ${what}`), high = bound(v.high, `the upper ${what}`), unit = String(v.unit || 'keV')
      if (!units.includes(unit)) throw new ConfigError(`${label}: the unit of the ${what} must be ${units.join(' or ')}`)
      if (low === null && high === null) return null
      if (low !== null && high !== null && low > high) throw new ConfigError(`${label}: the ${what} goes from ${low} to ${high}, lower above upper`)
      return { low, high, unit }
    }
    gate.channel_energy = window(gate.channel_energy, 'energy of the channels', ['keV', 'ADC'])
    gate.partner_energy = window(gate.partner_energy, 'energy of the partners', ['keV', 'ADC'])
    gate.sum_energy = window(gate.sum_energy, 'energy sum', ['keV'])
    gate.match_kev = bound(gate.match_kev, 'the energy match')
    if (gate.match_kev !== null && gate.match_kev <= 0) throw new ConfigError(`${label}: the energy match must be more than 0 keV`)
    if (gate.mode === 'anticoincidence' && (gate.sum_energy || gate.match_kev)) throw new ConfigError(`${label}: a veto has no energy sum or match; use the partners' energy window`)
    if (!['all', 'nearest'].includes(gate.sum_partners)) throw new ConfigError(`${label}: the sum's partners must be 'all' or 'nearest'`)
    gate.sum_max_kev = num(gate.sum_max_kev, 'sum_max_kev')
    gate.sum_bin_kev = num(gate.sum_bin_kev, 'sum_bin_kev')
    if (!(gate.sum_max_kev > 0 && gate.sum_bin_kev > 0)) throw new ConfigError(`${label}: the sum spectrum's range and bin width must be positive`)
    if (Math.round(gate.sum_max_kev / gate.sum_bin_kev) > MAX_SUM_BINS) throw new ConfigError(`${label}: the sum spectrum would have more than ${MAX_SUM_BINS} bins; widen the bins or shorten the range`)
    if (Math.round(gate.sum_max_kev / gate.sum_bin_kev) < 1) throw new ConfigError(`${label}: the sum spectrum's bin is wider than its range`)
    out.gates.push(gate as CoincGate)
  })
  return out
}

/** clock_domains: one CAEN board on its own clock, every SIS3316 its own. */
function clockDomains(d: Daq): Record<string, string> {
  const out: Record<string, string> = {}
  for (const b of allBoards(d)) out[String(b.id)] = `board-${b.id}`
  return out
}
function checkGates(d: Daq, cfg: CoincConfig): Record<string, string[]> {
  const domains = clockDomains(d)
  const names: Record<string, string> = {}
  for (const b of allBoards(d)) names[String(b.id)] = `${b.name ?? 'board'} ${b.id}`
  const out: Record<string, string[]> = {}
  for (const g of cfg.gates) {
    const p: string[] = []
    if (!g.channels.length) p.push('Pick at least one channel whose spectrum is gated.')
    if (!g.partners.length && !(g.mode === 'coincidence' && g.min_partners === 0)) p.push('Pick at least one partner channel.')
    const refs = [...g.channels, ...g.partners]
    for (const bid of [...new Set(refs.map(r => r.board).filter(b => !(b in domains)))].sort()) p.push(`Board ${bid} is not configured.`)
    const used = new Set(refs.filter(r => r.board in domains).map(r => domains[r.board]))
    if (used.size > 1) {
      const involved = [...new Set(refs.filter(r => r.board in domains).map(r => names[r.board]))].sort()
      p.push('These boards do not share a clock, so their times cannot be compared: ' + involved.join(', ') +
        '. Coincidences need one board, or CAEN boards in a synchronised chain.')
    }
    if (g.mode === 'coincidence' && g.partners.length && g.min_partners > g.partners.length) p.push(`'At least ${g.min_partners}' partners, but only ${g.partners.length} ${g.partners.length === 1 ? 'is' : 'are'} listed.`)
    out[g.id] = p
  }
  return out
}
/** Problems of the hit sources of a running build (the SIS3316 boards of the demo give none). */
function sourceProblems(d: Daq, s: HwState, g: CoincGate): string[] {
  const sis = new Set(s.sis.boards.map(b => String(b.id)))
  const out: string[] = []
  for (const bid of [...new Set([...g.channels, ...g.partners].map(r => r.board))]) {
    if (sis.has(bid)) out.push(`Board ${bid}: the simulated SIS3316 does not feed the demo's coincidence builder (only the simulated V1730 does).`)
    else if (d.boardIndex(bid) === null && d.board(bid)) out.push(`Board ${bid} is not part of the current run.`)
  }
  return out
}
const gateSig = (cfg: CoincConfig, g: CoincGate) => JSON.stringify([g, [...g.channels, ...g.partners].map(r => cfg.offsets_ns[channelKey(r.board, r.channel)] ?? 0)])

interface ChanData { key: string; S: Uint32Array; off: number; slope: number; calibrated: boolean; det: Det; runTotal: number }
interface Build {
  gate: CoincGate
  since: number
  end: number
  /** Share of the run's singles that falls in the gate's collecting time. */
  frac: number
  T: number
  Trun: number
  chans: Record<string, ChanData>
}

/** Build state of a gate, or null when the gate is not part of the (current or last) run. */
function build(d: Daq, s: HwState, gateId: string): Build | null {
  const run = s.run
  if (!run || !d.runBoards) return null
  const cfg = s.coinc.config
  const g = cfg.gates.find(x => x.id === gateId)
  if (!g || !g.enabled) return null
  if ((checkGates(d, cfg)[g.id] ?? []).length || sourceProblems(d, s, g).length) return null
  const end = run.end ?? d.simT
  const mark = s.coinc.marks[g.id]
  const since = Math.max(run.start, s.coinc.reset_s, mark?.since_s ?? 0)
  const Trun = Math.max(0, end - run.start)
  const T = Math.max(0, end - since)
  const chans: Record<string, ChanData> = {}
  for (const r of [...g.channels, ...g.partners]) {
    const key = channelKey(r.board, r.channel)
    if (chans[key]) continue
    const b = d.board(r.board)
    if (!b || r.channel >= b.chan) return null
    const S = d.physics.spectrum(r.channel)
    let tot = 0
    for (let i = 0; i < S.length; i++) tot += S[i]
    const [off, slope] = d.calibration(b, r.channel)
    chans[key] = { key, S, off, slope, calibrated: off !== 0 || slope !== 1, det: d.scenario.detectors, runTotal: tot }
  }
  return { gate: g, since, end, frac: Trun > 0 ? T / Trun : 0, T, Trun, chans }
}

/** Cable and electronics delay of a channel in the demo's timing model, ns. */
const delayNs = (key: string) => {
  const [b, c] = key.split(':').map(Number)
  return (((c * 29 + b * 7) % 13) - 6) * 9.5
}
const SIGMA_NS: Record<Det, number> = { hpge: 8, labr: 0.4, bgo: 2.5, ej309: 0.8, he3: 40 }
/** Probability that a hit has a genuinely correlated hit on one partner detector (cascade, multiplicity). */
function trueProb(d: Daq) {
  const sc = d.scenario
  const eps = Math.min(0.3, 0.06 * (10 / Math.max(1, sc.distance_cm)) ** 2)
  switch (sc.source) {
    case 'co60': return 0.998 * eps
    case 'n14pg': return 0.35 * eps
    case 'cf252': return 1 - (1 - eps) ** 7
    case 'ambe': return 0.55 * eps
    case 'background': return 0.004
    default: return 0
  }
}
/** Highest deposit a correlated hit can have, keV. */
const TRUE_MAX_KEV: Record<SourceId, number> = { co60: 1400, cs137: 0, n14pg: 7100, cf252: 1e9, ambe: 4600, background: 3000 }
const isCascade = (d: Daq) => d.scenario.source === 'co60'

function pairTiming(cfg: CoincConfig, a: ChanData, p: ChanData) {
  const mu = (delayNs(p.key) + (cfg.offsets_ns[p.key] ?? 0)) - (delayNs(a.key) + (cfg.offsets_ns[a.key] ?? 0))
  const sigma = Math.hypot(SIGMA_NS[a.det], SIGMA_NS[p.det])
  return { mu, sigma }
}
type Window = CoincGate['channel_energy']
/** Whether bin i of a channel's spectrum is inside an energy condition. */
function inWindow(c: ChanData, win: Window, i: number): boolean {
  if (!win) return true
  const v = win.unit === 'keV' ? c.off + c.slope * (i + 0.5) : i + 0.5
  return (win.low === null || v >= win.low) && (win.high === null || v <= win.high)
}
/** The channel with only the hits its energy condition lets through. */
function cut(c: ChanData, win: Window): ChanData {
  if (!win) return c
  const S = new Uint32Array(c.S.length)
  let runTotal = 0
  for (let i = 0; i < S.length; i++) if (c.S[i] && inWindow(c, win, i)) { S[i] = c.S[i]; runTotal += c.S[i] }
  return { ...c, S, runTotal }
}
const conditioned = (g: CoincGate) => !!(g.channel_energy || g.partner_energy || g.sum_energy || g.match_kev)
/** coincidences.needs_calibration: the channels whose keV the gate's conditions need, not calibrated yet. */
function uncalibratedConditions(b: Build): string[] {
  const g = b.gate
  const keys = (x: CoincGate['channels']) => x.map(r => channelKey(r.board, r.channel))
  const need = new Set<string>()
  if (g.match_kev || g.sum_energy) for (const k of [...keys(g.channels), ...keys(g.partners)]) need.add(k)
  if (g.channel_energy?.unit === 'keV') for (const k of keys(g.channels)) need.add(k)
  if (g.partner_energy?.unit === 'keV') for (const k of keys(g.partners)) need.add(k)
  return [...need].filter(k => b.chans[k] && !b.chans[k].calibrated)
}
/**
 * The share of a partner's hits that its energy conditions accept, against a hit of energy E:
 * its own window, the sum window and the energy match. The two energies are taken as
 * independent (the demo's cascades have no angular or energy correlation beyond the sum
 * spectrum), and with several partners the sum window is applied to each on its own.
 */
function partnerShare(g: CoincGate, p: ChanData): (E: number) => number {
  if (!g.partner_energy && !g.sum_energy && !g.match_kev) return () => 1
  const pc = cut(p, g.partner_energy)
  const cum = new Float64Array(pc.S.length + 1)
  for (let i = 0; i < pc.S.length; i++) cum[i + 1] = cum[i] + pc.S[i]
  const upTo = (E: number) => cum[Math.max(0, Math.min(pc.S.length, Math.round((E - pc.off) / pc.slope)))]
  return E => {
    let lo = -Infinity, hi = Infinity
    if (g.sum_energy) { lo = (g.sum_energy.low ?? -Infinity) - E; hi = (g.sum_energy.high ?? Infinity) - E }
    if (g.match_kev) { lo = Math.max(lo, E - g.match_kev); hi = Math.min(hi, E + g.match_kev) }
    if (hi <= lo || !p.runTotal) return 0
    return Math.max(0, (hi === Infinity ? cum[pc.S.length] : upTo(hi)) - (lo === -Infinity ? 0 : upTo(lo))) / p.runTotal
  }
}
const rateOf = (b: Build, c: ChanData) => (b.Trun > 0 ? c.runTotal / b.Trun : 0)
/** Share of a channel's singles that can be in a true coincidence. */
function trueShare(d: Daq, c: ChanData) {
  const emax = TRUE_MAX_KEV[d.scenario.source]
  if (!c.runTotal) return 0
  let n = 0
  for (let i = 0; i < c.S.length; i++) if (c.S[i] && c.off + c.slope * (i + 0.5) <= emax) n += c.S[i]
  return n / c.runTotal
}

/** Per bin of channel a, the probability that a hit passes the gate. */
function passProb(d: Daq, s: HwState, b: Build, a: ChanData): (i: number) => number {
  const cfg = s.coinc.config
  const g = b.gate
  const w = g.window_ns
  const pt = trueProb(d)
  const emax = TRUE_MAX_KEV[d.scenario.source]
  const parts = g.partners.map(r => b.chans[channelKey(r.board, r.channel)]).filter(p => p && p.key !== a.key)
  const terms = parts.map(p => {
    const { mu, sigma } = pairTiming(cfg, a, p)
    const inWin = ndtr((w - mu) / sigma) - ndtr((-w - mu) / sigma)
    return { trueP: pt * inWin, chance: Math.min(1, rateOf(b, p) * 2 * w * 1e-9), share: partnerShare(g, p) }
  })
  const blocked = uncalibratedConditions(b).length > 0
  const m = g.mode === 'coincidence' ? g.min_partners : 1
  return (i: number) => {
    const E = a.off + a.slope * (i + 0.5)
    if (blocked || !inWindow(a, g.channel_energy, i)) return 0
    const tw = E <= emax ? 1 : 0
    // Probability that at least m partners fire (independent partners).
    let dist = [1]
    for (const t of terms) {
      const q = Math.min(1, (t.trueP * tw + t.chance) * t.share(E))
      const next = new Array(dist.length + 1).fill(0)
      for (let k = 0; k < dist.length; k++) { next[k] += dist[k] * (1 - q); next[k + 1] += dist[k] * q }
      dist = next
    }
    let atLeast = 0
    for (let k = m; k < dist.length; k++) atLeast += dist[k]
    return g.mode === 'coincidence' ? atLeast : 1 - atLeast
  }
}

function gatedSpectrum(d: Daq, s: HwState, b: Build, key: string): number[] | null {
  const a = b.chans[key]
  if (!a || !b.gate.channels.some(r => channelKey(r.board, r.channel) === key)) return null
  const pass = passProb(d, s, b, a)
  const out = new Array<number>(a.S.length).fill(0)
  const seed = mix(strHash(b.gate.id + key), Math.round(b.since * 10))
  for (let i = 0; i < a.S.length; i++) if (a.S[i]) out[i] = thin(a.S[i] * b.frac * pass(i), seed, i)
  return out
}

function gateCounts(d: Daq, s: HwState, b: Build) {
  const per: Record<string, { singles: number; passed: number }> = {}
  for (const r of b.gate.channels) {
    const key = channelKey(r.board, r.channel)
    const a = b.chans[key]
    if (!a) continue
    const pass = passProb(d, s, b, a)
    let passed = 0
    for (let i = 0; i < a.S.length; i++) if (a.S[i]) passed += a.S[i] * pass(i)
    per[key] = { singles: Math.round(a.runTotal * b.frac), passed: Math.round(passed * b.frac) }
  }
  return per
}

/** Δt histogram (DT_BINS over ±range) of channel a against partner p. */
function dtHist(d: Daq, s: HwState, b: Build, aKey: string, pKey: string): number[] | null {
  if (!b.chans[aKey] || !b.chans[pKey] || aKey === pKey) return null
  const a = cut(b.chans[aKey], b.gate.channel_energy), full = b.chans[pKey], p = cut(full, b.gate.partner_energy)
  const kept = full.runTotal ? p.runTotal / full.runTotal : 1
  const R = b.gate.dt_range_ns
  const bw = (2 * R) / DT_BINS
  const Na = a.runTotal * b.frac
  const floor = Na * rateOf(b, p) * bw * 1e-9
  const nTrue = Na * trueProb(d) * trueShare(d, a) * kept
  const { mu, sigma } = pairTiming(s.coinc.config, a, p)
  const seed = mix(strHash(b.gate.id + aKey + pKey), Math.floor(b.end))
  const out = new Array<number>(DT_BINS)
  for (let k = 0; k < DT_BINS; k++) {
    const lo = -R + k * bw
    const x = floor + nTrue * (ndtr((lo + bw - mu) / sigma) - ndtr((lo - mu) / sigma))
    out[k] = noisy(x, seed, k)
  }
  return out
}
function dtFor(d: Daq, s: HwState, b: Build, key: string, partner: string): number[] | null {
  const chans = key === '*' ? b.gate.channels.map(r => channelKey(r.board, r.channel)) : [key]
  const parts = partner === '*' ? b.gate.partners.map(r => channelKey(r.board, r.channel)) : [partner]
  if (partner !== '*' && !b.gate.partners.some(r => channelKey(r.board, r.channel) === partner)) return null
  if (key !== '*' && !b.gate.channels.some(r => channelKey(r.board, r.channel) === key)) return null
  let sum: number[] | null = null
  for (const a of chans) for (const p of parts) {
    const h = dtHist(d, s, b, a, p)
    if (!h) continue
    sum = sum ? sum.map((v, i) => v + h[i]) : h
  }
  return sum
}

/** Where the coincidence peak of a Δt histogram sits, ns (services/coincidences.peak_centre). */
function peakCentre(h: number[], windowNs: number, rangeNs: number): number | null {
  const n = h.length
  const binNs = (2 * rangeNs) / n
  const k = Math.max(3, Math.round(Math.min(windowNs, rangeNs) / binNs / 4) | 1)
  const half0 = Math.floor(k / 2)
  let peak = 0, best = -Infinity
  for (let i = 0; i < n; i++) {
    let v = 0
    for (let j = i - half0; j <= i + half0; j++) if (j >= 0 && j < n) v += h[j]
    if (v > best) { best = v; peak = i }
  }
  const sorted = [...h].sort((x, y) => x - y)
  const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2
  const half = Math.max(2, Math.round(windowNs / binNs))
  const lo = Math.max(0, peak - half), hi = Math.min(n, peak + half + 1)
  let sw = 0, sx = 0
  for (let i = lo; i < hi; i++) { const w = Math.max(0, h[i] - median); sw += w; sx += w * (i + 0.5) }
  if (sw <= 0) return null
  return -rangeNs + (sx / sw) * binNs
}

/** Matrix bin shares of a channel: the cascade lines' response, its true-capable part, or all of it. */
function matrixVector(c: ChanData, nbins: number, axisBins: number, what: 'all' | 'true' | number, d: Daq): Float64Array {
  const v = new Float64Array(MATRIX_BINS)
  const per = axisBins / MATRIX_BINS
  if (typeof what === 'number') {
    for (let j = 0; j < MATRIX_BINS; j++) {
      const lo = c.off + c.slope * j * per, hi = c.off + c.slope * (j + 1) * per
      v[j] = lineIn(what, c.det, Math.min(lo, hi), Math.max(lo, hi))
    }
  } else {
    const emax = TRUE_MAX_KEV[d.scenario.source]
    for (let i = 0; i < Math.min(nbins, c.S.length); i++) {
      if (!c.S[i]) continue
      if (what === 'true' && c.off + c.slope * (i + 0.5) > emax) continue
      v[Math.min(MATRIX_BINS - 1, Math.floor(i / per))] += c.S[i]
    }
  }
  let t = 0
  for (let j = 0; j < MATRIX_BINS; j++) t += v[j]
  if (t > 0) for (let j = 0; j < MATRIX_BINS; j++) v[j] /= t
  return v
}

function matrixOf(d: Daq, s: HwState, b: Build): { m: Float64Array; bx: number; by: number } {
  const g = b.gate
  const bins = (c: ChanData) => c.S.length
  const bx = Math.max(32768, ...g.channels.map(r => bins(b.chans[channelKey(r.board, r.channel)])))
  const by = Math.max(32768, ...g.partners.map(r => bins(b.chans[channelKey(r.board, r.channel)])))
  const m = new Float64Array(MATRIX_BINS * MATRIX_BINS)
  const add = (x: Float64Array, y: Float64Array, n: number) => {
    if (n <= 0) return
    for (let iy = 0; iy < MATRIX_BINS; iy++) { const yv = y[iy]; if (!yv) continue; for (let ix = 0; ix < MATRIX_BINS; ix++) if (x[ix]) m[iy * MATRIX_BINS + ix] += n * x[ix] * yv }
  }
  const w = g.window_ns
  for (const ra of g.channels) for (const rp of g.partners) {
    const a0 = b.chans[channelKey(ra.board, ra.channel)], p0 = b.chans[channelKey(rp.board, rp.channel)]
    if (!a0 || !p0 || a0.key === p0.key) continue
    const a = cut(a0, g.channel_energy), p = cut(p0, g.partner_energy)
    const kept = p0.runTotal ? p.runTotal / p0.runTotal : 1
    const { mu, sigma } = pairTiming(s.coinc.config, a, p)
    const inWin = ndtr((w - mu) / sigma) - ndtr((-w - mu) / sigma)
    const Na = a.runTotal * b.frac
    const nTrue = Na * trueProb(d) * trueShare(d, a) * inWin * kept
    const nChance = Na * rateOf(b, p) * 2 * w * 1e-9
    if (isCascade(d) && !conditioned(g)) {
      const [[e1], [e2]] = LINES.co60
      add(matrixVector(a, bx, bx, e1, d), matrixVector(p, by, by, e2, d), nTrue / 2)
      add(matrixVector(a, bx, bx, e2, d), matrixVector(p, by, by, e1, d), nTrue / 2)
    } else {
      add(matrixVector(a, bx, bx, 'true', d), matrixVector(p, by, by, 'true', d), nTrue)
    }
    add(matrixVector(a, bx, bx, 'all', d), matrixVector(p, by, by, 'all', d), nChance)
  }
  const seed = mix(strHash(g.id + 'mat'), Math.round(b.since * 10))
  for (let i = 0; i < m.length; i++) if (m[i]) m[i] = thin(m[i], seed, i)
  return { m, bx, by }
}

/** keV density of a channel's spectrum (true-capable part or all) on a coarse grid. */
function kevDensity(c: ChanData, step: number, n: number, onlyTrue: number | null): Float64Array {
  const v = new Float64Array(n)
  for (let i = 0; i < c.S.length; i++) {
    if (!c.S[i]) continue
    const E = c.off + c.slope * (i + 0.5)
    if (onlyTrue !== null && E > onlyTrue) continue
    const k = Math.floor(E / step)
    if (k >= 0 && k < n) v[k] += c.S[i]
  }
  let t = 0
  for (const x of v) t += x
  if (t > 0) for (let k = 0; k < n; k++) v[k] /= t
  return v
}
function convolveInto(out: Float64Array, a: Float64Array, b: Float64Array, scale: number) {
  for (let i = 0; i < a.length; i++) { if (!a[i]) continue; for (let j = 0; i + j < out.length && j < b.length; j++) if (b[j]) out[i + j] += scale * a[i] * b[j] }
}
/** Share of the sum of two cascade lines (one in each detector) in [lo, hi) keV. */
function cascadeSumIn(e1: number, da: Det, e2: number, dp: Det, lo: number, hi: number): number {
  const pa = PEAK_SHARE[da], pp = PEAK_SHARE[dp]
  const s1 = fwhm(da, e1) / 2.3548, s2 = fwhm(dp, e2) / 2.3548
  const c1 = comptonEdge(e1), c2 = comptonEdge(e2)
  const box = (x0: number, x1: number, l: number, h: number) => Math.max(0, Math.min(h, x1) - Math.max(l, x0))
  let v = pa * pp * (ndtr((hi - e1 - e2) / Math.hypot(s1, s2)) - ndtr((lo - e1 - e2) / Math.hypot(s1, s2)))
  v += (pa * (1 - pp) * box(e1, e1 + c2, lo, hi)) / c2
  v += ((1 - pa) * pp * box(e2, e2 + c1, lo, hi)) / c1
  // Two flat boxes [0, c1] and [0, c2] convolve to a trapezoid; integrate it on a few points.
  const tri = (x: number) => Math.max(0, Math.min(x, c1, c2, c1 + c2 - x)) / (c1 * c2)
  const mid = (lo + hi) / 2
  v += (1 - pa) * (1 - pp) * (tri(lo) + 4 * tri(mid) + tri(hi)) / 6 * (hi - lo)
  return v
}
interface SumInfo { arr: number[]; missing: string[]; overflow: number; filling: boolean; entries: number }
function sumOf(d: Daq, s: HwState, b: Build): SumInfo | null {
  const g = b.gate
  if (!g.sum || g.mode !== 'coincidence') return null
  const nOut = Math.round(g.sum_max_kev / g.sum_bin_kev)
  const arr = new Array<number>(nOut).fill(0)
  const keys = [...new Set([...g.channels, ...g.partners].map(r => channelKey(r.board, r.channel)))]
  const missing = keys.filter(k => b.chans[k] && !b.chans[k].calibrated)
  if (missing.length) return { arr, missing, overflow: 0, filling: false, entries: 0 }
  const step = Math.max(g.sum_bin_kev, g.sum_max_kev / 1024)
  const nC = Math.ceil(g.sum_max_kev / step) + 1
  const expect = new Float64Array(nOut)
  const coarse = new Float64Array(nC)
  let total = 0
  const w = g.window_ns
  for (const ra of g.channels) for (const rp of g.partners) {
    const a0 = b.chans[channelKey(ra.board, ra.channel)], p0 = b.chans[channelKey(rp.board, rp.channel)]
    if (!a0 || !p0 || a0.key === p0.key) continue
    const a = cut(a0, g.channel_energy), p = cut(p0, g.partner_energy)
    const kept = p0.runTotal ? p.runTotal / p0.runTotal : 1
    const { mu, sigma } = pairTiming(s.coinc.config, a, p)
    const inWin = ndtr((w - mu) / sigma) - ndtr((-w - mu) / sigma)
    const Na = a.runTotal * b.frac
    const nTrue = Na * trueProb(d) * trueShare(d, a) * inWin * kept
    const nChance = Na * rateOf(b, p) * 2 * w * 1e-9
    total += nTrue + nChance
    if (isCascade(d) && !conditioned(g)) {
      const [[e1], [e2]] = LINES.co60
      for (let k = 0; k < nOut; k++) {
        const lo = k * g.sum_bin_kev, hi = lo + g.sum_bin_kev
        expect[k] += (nTrue / 2) * (cascadeSumIn(e1, a.det, e2, p.det, lo, hi) + cascadeSumIn(e2, a.det, e1, p.det, lo, hi))
      }
    } else if (nTrue > 0) {
      const emax = TRUE_MAX_KEV[d.scenario.source]
      convolveInto(coarse, kevDensity(a, step, nC, emax), kevDensity(p, step, nC, emax), nTrue)
    }
    if (nChance > 0) convolveInto(coarse, kevDensity(a, step, nC, null), kevDensity(p, step, nC, null), nChance)
  }
  // The coarse part, spread over the fine bins by linear interpolation of its density.
  for (let k = 0; k < nOut; k++) {
    const x = ((k + 0.5) * g.sum_bin_kev) / step - 0.5
    const i = Math.floor(x), f = x - i
    const at = (j: number) => (j >= 0 && j < nC ? coarse[j] : 0)
    expect[k] += ((1 - f) * at(i) + f * at(i + 1)) * (g.sum_bin_kev / step)
  }
  const seed = mix(strHash(g.id + 'sum'), Math.round(b.since * 10))
  let entries = 0
  const win = g.sum_energy
  for (let k = 0; k < nOut; k++) {
    const E = (k + 0.5) * g.sum_bin_kev
    if (win && ((win.low !== null && E < win.low) || (win.high !== null && E > win.high))) continue
    arr[k] = thin(expect[k], seed, k)
    entries += arr[k]
  }
  const overflow = Math.max(0, Math.round(total) - entries)
  return { arr, missing: [], overflow: Math.round(overflow * 0.02), filling: true, entries }
}

function gateStatus(d: Daq, s: HwState, b: Build): CoincGateStatus {
  const per = gateCounts(d, s, b)
  const singles = Object.values(per).reduce((a, x) => a + x.singles, 0)
  const passed = Object.values(per).reduce((a, x) => a + x.passed, 0)
  const live = d.running && b.T > 0
  const g = b.gate
  let sum: CoincGateStatus['sum'] = null
  if (g.sum && g.mode === 'coincidence') {
    const si = sumOf(d, s, b)!
    sum = {
      filling: si.filling, entries: si.entries, overflow: si.overflow, underflow: 0, missing: si.missing,
      since: wallS(d, b.since), restarted: false, bins: si.arr.length, bin_kev: g.sum_bin_kev, max_kev: si.arr.length * g.sum_bin_kev,
    }
  }
  return {
    id: g.id, singles, passed, fraction: singles ? passed / singles : null,
    rate: live ? passed / b.T : 0, singles_rate: live ? singles / b.T : 0,
    per_channel: per, pairs_skipped: 0, restarted: null, sum, since: wallS(d, b.since),
  } as CoincGateStatus
}

// ───────────────────────────────────────────────────────────────── routes

export default function hardware(r: Router, d: Daq) {
  // ── SIS3316 ──
  const sisBoard = (id: string): { b?: SisBoard; err?: Res } => {
    const s = S(d)
    const b = s.sis.boards.find(x => String(x.id) === String(id))
    if (b) return { b }
    if (d.board(id)) return { err: fail(400, { error: `Board ${id} is not an SIS3316` }) }
    return { err: fail(404, { error: `No board with id ${id}` }) }
  }

  r.post('/sis3316/probe', req => {
    const s = S(d)
    const host = String((isObj(req.body) ? req.body.host : '') || '192.168.1.100').trim()
    const configured = s.sis.boards.find(b => b.host === host)
    if (!configured && d.running) return fail(409, { error: 'Cannot probe a new board while a run is in progress.' })
    if (!configured && !sisAnswers(host)) return fail(404, { error: `No SIS3316 answered at ${host}: timed out (${SIS_HOSTS_SENTENCE}).` })
    return ok({ ...sisIdentity(d, host, configured), already_configured: !!configured })
  })
  r.get('/sis3316/<board_id>/info', (_q, p) => {
    const { b, err } = sisBoard(p.board_id)
    return err ?? ok(sisIdentity(d, b!.host, b))
  })
  r.get('/sis3316/<board_id>/settings', (_q, p) => {
    const { b, err } = sisBoard(p.board_id)
    if (err) return err
    const out: Sis3316SettingsResponse = {
      settings: clone(applyDefaults(b!.settings)), defaults: sisDefaults(), clock_choices: [...CLOCK_CHOICES],
      input_ranges: [...GAIN_CODES], running: d.running,
    }
    return ok(out)
  })
  r.post('/sis3316/<board_id>/settings', (req, p) => {
    const { b, err } = sisBoard(p.board_id)
    if (err) return err
    const body = isObj(req.body) ? req.body : {}
    const raw = 'settings' in body ? body.settings : body
    let clean: Sis3316Settings
    try { clean = validateSis(raw) } catch (e) {
      if (e instanceof SettingError) return fail(400, { error: e.message })
      throw e
    }
    if (d.running) {
      for (const key of ['raw_samples', 'maw_test_buffer_length', 'sample_clock_mhz']) {
        if (clean.board[key] !== b!.settings.board[key]) return fail(409, { error: `'${key}' cannot change while a run is running` })
      }
    }
    // A new divider or bin count is a new energy scale: the online spectra start over.
    b!.settings = clean
    return ok({ settings: clone(clean), applied: true, online: d.running })
  })
  r.get('/sis3316/<board_id>/onboard_histogram/<int:channel>', (req, p) => {
    const { b, err } = sisBoard(p.board_id)
    if (err) return err
    const ch = Number(p.channel)
    if (!(ch >= 0 && ch < 16)) return fail(400, { error: 'channel must be 0-15' })
    const want = parseInt(req.query.bins ?? '16384', 10)
    const nbins = Math.max(2, Math.min(HISTOGRAM_BINS, Number.isFinite(want) ? want : 16384))
    const arr = sisOnboard(d, b!, ch, nbins)
    const entries = arr.reduce((a, x) => a + x, 0)
    if (req.query.format === 'json') return ok({ channel: ch, counts: arr, entries })
    if (!entries) return ok(emptyTH1F(`No counts in the on-board histogram of channel ${ch}`))
    return ok(th1f(arr, { name: `onboard_b${p.board_id}_ch${ch}`, title: `SIMULATED — SIS3316 ${p.board_id} ch${ch} on-board histogram` }))
  })
  r.post('/sis3316/<board_id>/onboard_histogram/clear', (req, p) => {
    const { b, err } = sisBoard(p.board_id)
    if (err) return err
    const chans = isObj(req.body) && Array.isArray(req.body.channels) ? req.body.channels.map(Number).filter((c: number) => c >= 0 && c < 16) : Array.from({ length: 16 }, (_, i) => i)
    for (const c of chans) { b!.cleared[c] = d.simT; b!.epoch[c] = (b!.epoch[c] ?? 0) + 1 }
    return ok({ message: 'On-board histograms cleared' })
  })
  r.get('/sis3316/<board_id>/counters', (_q, p) => {
    const s = S(d)
    const { b, err } = sisBoard(p.board_id)
    if (err) return err
    const run = sisRunBlock(d, s, b!)
    if (run) {
      const rows = run.channels.map(c => Object.fromEntries(STATISTIC_NAMES.map(n => [n, (c as any)[n] as number])))
      return ok({ names: [...STATISTIC_NAMES], channels: rows, source: 'run', run })
    }
    // Before the first run the board's counters have not started counting.
    return ok({ names: [...STATISTIC_NAMES], source: 'board', run: null, channels: Array.from({ length: 16 }, () => Object.fromEntries(STATISTIC_NAMES.map(n => [n, 0]))) })
  })
  r.get('/sis3316/<board_id>/maw/<int:channel>', (_q, p) => {
    const { b, err } = sisBoard(p.board_id)
    if (err) return err
    const arr = sisMaw(d, b!, Number(p.channel))
    if (!arr || !arr.length) return ok(emptyTH1F(MAW_EMPTY))
    return ok(th1f(arr, { name: `maw_b${p.board_id}_ch${p.channel}`, title: `SIMULATED — SIS3316 ${p.board_id} ch${p.channel} trapezoid (MAW) trace` }))
  })

  // ── driver registry ──
  r.get('/daq/drivers', () => {
    const out: DaqDriverList = { drivers: DRIVERS.map(describeDriver), plugins_dir: 'plugins/daq', demo: false }
    return ok(out)
  })
  r.post('/daq/drivers/<key>/scan', (_q, p) => {
    const x = DRIVERS.find(z => z.key === p.key)
    if (!x) return fail(404, { message: `There is no driver called "${p.key}".` })
    if (!x.caps.scan || x.pages.length) return fail(400, { message: `${x.label} cannot look for boards by itself: fill in how the board is reached.` })
    return fail(500, { message: 'Unreachable' })
  })
  r.post('/daq/drivers/<key>/probe', (req, p) => {
    const x = DRIVERS.find(z => z.key === p.key)
    if (!x) return fail(404, { message: `There is no driver called "${p.key}".` })
    if (x.pages.length) return fail(400, { message: `${x.label} boards are checked on their own form.` })
    // The demo source: answers wherever it is asked (hardware/daq/builtin.py DemoDriver.probe).
    void req
    return ok({ model: 'Demo', serial: 'demo--1', firmware: null, channels: 2 })
  })
  r.get('/daq/boards', () => {
    const boards = allBoards(d)
    const described = boards.map(b => ({ ...b, ...describeBoard(driverKeyOf(b)) })) as unknown as DaqBoard[]
    const keys = [...new Set(boards.map(driverKeyOf))]
    const out: DaqBoardList = {
      boards: described,
      mixed_drivers_notice: keys.length > 1
        ? `These boards are read by different drivers (${keys.map(k => DRIVERS.find(z => z.key === k)!.label).join(', ')}). Each kind runs on its own clock: their time stamps are not synchronised with each other.`
        : null,
      problem: null,
    }
    return ok(out)
  })
  const genericBoard = (id: string): Res | null => {
    const b = allBoards(d).find(x => String(x.id) === String(id))
    if (!b) return fail(404, { message: `There is no board ${id}.` })
    const x = DRIVERS.find(z => z.key === driverKeyOf(b))!
    return fail(409, { message: `A ${x.label} is set up on its own page (Board settings).` })
  }
  r.get('/daq/boards/<board_id>/settings', (_q, p) => genericBoard(p.board_id)!)
  r.put('/daq/boards/<board_id>/settings', (_q, p) => genericBoard(p.board_id)!)

  // ── coincidences ──
  const C = () => S(d).coinc
  const newGateId = () => d.newId('g').slice(0, 8)

  /** coincidences.revision: a tag of the gates (what runs save is left out), sent back with a change. */
  const revisionOf = (cfg: CoincConfig) => {
    const { raw_data: _r, coincidence_file: _f, revision: _v, ...part } = cfg
    return strHash(JSON.stringify(part)).toString(16).padStart(8, '0')
  }
  const withRevision = (cfg: CoincConfig) => ({ ...clone(cfg), revision: revisionOf(cfg) })
  const refuse = (status: number, text: string, more: object = {}) => fail(status, { error: text, message: text, ...more })
  r.get('/coincidences/config', () => ok(withRevision(C().config)))
  r.put('/coincidences/config', req => {
    const s = S(d)
    if (!isObj(req.body)) return refuse(400, 'The configuration is a JSON object.')
    const { baseRevision, revision: _rev, ...payload } = req.body
    const missing = ['gates', 'raw_data', 'coincidence_file'].find(k => !(k in payload))
    if (missing) return refuse(400, `Send the whole configuration (as GET gives it): ${missing} is missing.`)
    let clean: CoincConfig
    try { clean = normaliseCoinc(payload, newGateId) } catch (e) {
      if (e instanceof ConfigError) return refuse(400, e.message)
      throw e
    }
    // The run files of the demo (sim/files) hold no .wdqc, so the server says so rather than claim one.
    if (clean.coincidence_file || !clean.raw_data) return refuse(400, 'The in-browser demo writes no coincidence file (.wdqc): a saved run keeps its binary data.')
    for (const g of clean.gates) for (const x of [...g.channels, ...g.partners]) {
      const limit = d.board(x.board)?.chan
      if (limit && x.channel >= limit) return refuse(400, `Board ${x.board} has channels 0 to ${limit - 1}, not ${x.channel}.`)
    }
    if (baseRevision !== undefined && baseRevision !== null && String(baseRevision) !== revisionOf(s.coinc.config)) {
      return refuse(409, 'Changed by someone else. Reloaded.', { code: 'stale', config: withRevision(s.coinc.config) })
    }
    // A running build restarts the gates that changed; unchanged ones keep what they collected.
    const marks: Record<string, GateMark> = {}
    for (const g of clean.gates) {
      const sig = gateSig(clean, g)
      const old = s.coinc.marks[g.id]
      const before = s.coinc.config.gates.find(x => x.id === g.id)
      const same = old ? old.sig === sig : before ? gateSig(s.coinc.config, before) === sig : false
      marks[g.id] = same ? (old ?? { sig, since_s: 0 }) : { sig, since_s: d.simT }
    }
    s.coinc.config = clean
    s.coinc.marks = marks
    syncCoincidences(d)
    return ok(withRevision(clean))
  })
  r.get('/coincidences/status', () => {
    const s = S(d)
    const cfg = s.coinc.config
    const problems = checkGates(d, cfg)
    if (d.running) for (const g of cfg.gates) { const extra = sourceProblems(d, s, g); if (extra.length) (problems[g.id] ??= []).push(...extra) }
    const builds = cfg.gates.map(g => build(d, s, g.id)).filter((b): b is Build => !!b)
    const warnings: Record<string, string[]> = {}
    const names: Record<string, string> = {}
    for (const b of allBoards(d)) names[String(b.id)] = `${b.name ?? 'board'} ${b.id}`
    const at = (keys: string[]) => keys.map(k => `${names[k.split(':')[0]] ?? 'board ' + k.split(':')[0]} · ch ${k.split(':')[1]}`).join(', ')
    for (const b of builds) {
      const cond = uncalibratedConditions(b)
      if (cond.length) {
        (problems[b.gate.id] ??= []).push(`The energy conditions are in keV: calibrate ${at(cond)} on the Histograms page. Until then this gate lets nothing through.`)
        continue
      }
      if (!b.gate.sum || b.gate.mode !== 'coincidence') continue
      const miss = Object.values(b.chans).filter(c => !c.calibrated).map(c => c.key)
      if (miss.length) {
        const where = at(miss)
        warnings[b.gate.id] = [`Sum spectrum needs an energy calibration on: ${where}. Calibrate ${miss.length === 1 ? 'it' : 'them'} on the Histograms page; the other outputs of this gate work.`]
      }
    }
    const domains = d.running
      ? [...new Set(builds.flatMap(b => [...b.gate.channels, ...b.gate.partners].map(x => x.board)))].map(bid => {
        const rate = builds.reduce((a, b) => a + Object.values(b.chans).filter(c => c.key.startsWith(bid + ':')).reduce((x, c) => x + rateOf(b, c), 0), 0)
        const pending = Math.round(rate * cfg.latency_ms / 1000)
        return { name: `board-${bid}`, boards: [bid], pending, late: 0, overflow: 0, memory_mb: Math.round(pending * 14 / 1e5) / 10 }
      })
      : []
    const out: CoincStatus = {
      running: d.running, gates: builds.map(b => gateStatus(d, s, b)), problems, warnings, domains,
      dropped: 0, skipped_blocks: 0, losses: { late: 0, dropped: 0, skipped_blocks: 0, stalled: 0, untimed: 0 },
      file: null, raw_data_off: false, start_refused: null, clock_domains: clockDomains(d),
      since: s.run && d.runBoards ? wallS(d, s.run.start) : null,
    }
    return ok(out)
  })
  r.post('/coincidences/reset', () => {
    const s = S(d)
    s.coinc.reset_s = d.simT
    return ok({ ok: true })
  })
  r.post('/coincidences/<gate_id>/align', (_q, p) => {
    const s = S(d)
    const b = build(d, s, p.gate_id)
    if (!b || !b.gate.channels.length) return fail(400, { error: 'No such gate in the current run' })
    const ref = channelKey(b.gate.channels[0].board, b.gate.channels[0].channel)
    const cfg = clone(s.coinc.config)
    const changed: Record<string, number> = {}
    for (const r0 of b.gate.partners) {
      const pk = channelKey(r0.board, r0.channel)
      const h = dtHist(d, s, b, ref, pk)
      if (!h || h.reduce((a, x) => a + x, 0) < 10) continue
      const centre = peakCentre(h, b.gate.window_ns, b.gate.dt_range_ns)
      if (centre === null) continue
      const v = Math.round(((s.coinc.config.offsets_ns[pk] ?? 0) - centre) * 1000) / 1000
      if (v === 0) delete cfg.offsets_ns[pk]
      else cfg.offsets_ns[pk] = v
      changed[pk] = v
    }
    if (!Object.keys(changed).length) return fail(400, { error: 'Not enough coincidences yet to find the Δt peaks' })
    // set_config: the gates whose offsets moved start over.
    for (const g of cfg.gates) {
      const sig = gateSig(cfg, g)
      if (s.coinc.marks[g.id]?.sig !== sig) s.coinc.marks[g.id] = { sig, since_s: d.simT }
    }
    const before = revisionOf(s.coinc.config)
    s.coinc.config = cfg
    return ok({ offsets_ns: changed, revision_before: before, revision: revisionOf(cfg) })
  })
  const spectrumHist = (gate: string, board: string, channel: string | number): RootJson | null => {
    const s = S(d)
    const b = build(d, s, gate)
    const key = channelKey(board, channel)
    const arr = b ? gatedSpectrum(d, s, b, key) : null
    if (!b || !arr) return null
    const c = b.chans[key]
    const lim = c.calibrated ? { xmin: c.off, xmax: c.off + c.slope * arr.length } : {}
    return th1f(arr, { name: `coinc_${gate}_${board}_${channel}`, title: 'SIMULATED — Gated spectrum', rebin: d.rebinFactor > 1 ? d.rebinFactor : 1, ...lim })
  }
  const sumHist = (gate: string): RootJson | null => {
    const s = S(d)
    const b = build(d, s, gate)
    const si = b ? sumOf(d, s, b) : null
    if (!b || !si) return null
    const h = th1f(si.arr, { name: `sum_${gate}`, title: 'SIMULATED — Sum spectrum', xmin: 0, xmax: si.arr.length * b.gate.sum_bin_kev })
    ;(h.fXaxis as Record<string, unknown>).fTitle = 'Sum energy (keV)'
    ;(h.fYaxis as Record<string, unknown>).fTitle = 'Counts / bin'
    return h
  }
  // The ROIs of the Coincidences tab are integrated with the dashboard's others (Daq.roiIntegrals).
  d.coincHistogram = (gate, sum, board, channel) => (sum ? sumHist(gate) : spectrumHist(gate, board, channel))
  r.get('/coincidences/<gate_id>/spectrum/<board_id>/<int:channel>', (_q, p) =>
    ok(spectrumHist(p.gate_id, p.board_id, p.channel) ?? emptyTH1F('Not part of the gates of this run')))
  r.get('/coincidences/<gate_id>/dt/<board_id>/<channel>/<partner>', (_q, p) => {
    const s = S(d)
    const b = build(d, s, p.gate_id)
    const key = p.channel === '*' ? '*' : channelKey(p.board_id, /^\d+$/.test(p.channel) ? p.channel : NaN)
    const arr = b && !key.endsWith(':NaN') ? dtFor(d, s, b, key, p.partner) : null
    if (!b || !arr) return ok(emptyTH1F('No Δt spectrum for this pair'))
    const R = b.gate.dt_range_ns
    const h = th1f(arr, { name: `dt_${p.gate_id}`, title: 'SIMULATED — Δt to partner', xmin: -R, xmax: R })
    ;(h.fXaxis as Record<string, unknown>).fTitle = 't(partner) - t(channel) [ns]'
    return ok(h)
  })
  r.get('/coincidences/<gate_id>/sum', (_q, p) => ok(sumHist(p.gate_id) ?? emptyTH1F('The sum spectrum is off for this gate')))
  r.get('/coincidences/<gate_id>/matrix', (_q, p) => {
    const s = S(d)
    const b = build(d, s, p.gate_id)
    if (!b || !b.gate.matrix) return ok(emptyTH1F('The matrix is off for this gate'))
    const { m, bx, by } = matrixOf(d, s, b)
    return ok(th2f(m, MATRIX_BINS, MATRIX_BINS, { name: `mat_${p.gate_id}`, title: 'SIMULATED — Energy vs partner energy', xmin: 0, xmax: bx, ymin: 0, ymax: by }) as RootJson)
  })
}
