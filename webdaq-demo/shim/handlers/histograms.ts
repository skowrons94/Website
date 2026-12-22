// routes/histograms.py (spectra, traces, PSD, waveform switches, dashboard config, ROIs).
import type { HistogramConfig, ROI } from '@webdaq/lib/histogram-config'
import { ok, fail, type Router } from '../router'
import { normaliseHistogram, normaliseRoi, normaliseSettings, normaliseZoom, type Daq } from '../../sim/state/daq'
import { syncCoincidences } from '../../sim/state/coinc-hist'
import type { RootJson } from '../../sim/physics/api'
import { regValue, setRegValue } from '../../sim/state/registers'

const isObj = (b: unknown): b is Record<string, any> => !!b && typeof b === 'object' && !Array.isArray(b)
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

/** services/histogram_config.py: a new ROI given no colour takes the first of these not in use. */
const NEW_ROI_COLORS = ['#ff0000', '#00ff00', '#ff7f00', '#7f00ff', '#ffff00', '#ff00ff', '#00ffff',
  '#800000', '#008000', '#7f7f00', '#007f7f', '#800080', '#7f7f7f', '#000000']
const COLOR = /^#?(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

/** _check_roi: why an ROI cannot be kept, or null. */
function roiProblem(raw: Record<string, any>): string | null {
  for (const key of ['low', 'high']) if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key])) return `"${key}" must be a finite number`
  if (raw.low === raw.high) return '"low" and "high" must differ'
  if (raw.color !== undefined && raw.color !== null && !(typeof raw.color === 'string' && COLOR.test(raw.color))) return '"color" must be a colour like #e11d48'
  return null
}
/** _same: whether a stored ROI value is the one a page showed. */
const same = (stored: unknown, seen: unknown) =>
  typeof stored === 'number' && typeof seen === 'number' ? Math.abs(stored - seen) <= 1e-6 * Math.max(1, Math.abs(stored))
    : typeof stored === 'string' && typeof seen === 'string' ? stored.toLowerCase() === seen.toLowerCase()
      : JSON.stringify(stored) === JSON.stringify(seen)

/** A number that moves with every change of the configuration (FNV-1a over its text). */
function revision(d: Daq): number {
  syncCoincidences(d)
  let h = 0x811c9dc5
  for (const c of JSON.stringify(d.hist)) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0
  return h
}

/**
 * utils/hist.thin_json: ?width=<pixels>[&lo=&hi=] merges neighbouring bins by a power of
 * two that divides the bin count, keeping the highest of each group; the axis limits stay.
 */
function thinned(h: RootJson, q: Record<string, string>): RootJson {
  const number = (k: string) => { const v = parseFloat(q[k] ?? ''); return Number.isFinite(v) ? v : null }
  const width = number('width')
  const axis = h.fXaxis as any, arr = h.fArray as ArrayLike<number> | undefined
  const nb = Number(axis?.fNbins ?? 0)
  if (!width || !arr || !String(h._typename ?? '').startsWith('TH1') || arr.length !== nb + 2 || axis.fXbins?.length) return h
  const w = Math.min(Math.max(width, 64), 16384)
  let lo = Math.max(axis.fXmin, number('lo') ?? axis.fXmin), hi = Math.min(axis.fXmax, number('hi') ?? axis.fXmax)
  if (!(hi > lo)) { lo = axis.fXmin; hi = axis.fXmax }
  const visible = nb * (hi - lo) / (axis.fXmax - axis.fXmin)
  let k = 1
  while (k * 2 <= visible / w && nb % (k * 2) === 0) k *= 2
  if (k === 1) return h
  const out = new Array<number>(nb / k + 2)
  out[0] = arr[0]
  for (let i = 0; i < nb / k; i++) {
    let top = -Infinity
    for (let j = 1 + i * k; j <= (i + 1) * k; j++) if (arr[j] > top) top = arr[j]
    out[i + 1] = top
  }
  out[nb / k + 1] = arr[nb + 1]
  return { ...h, fArray: out, fNcells: nb / k + 2, fXaxis: { ...axis, fNbins: nb / k }, fSumw2: [], fThinned: k } as RootJson
}

export default function histograms(r: Router, d: Daq) {
  const H = () => d.hist
  const find = (id: string) => H().histograms.find(h => h.id === id)
  const newHist = () => d.newId('hist_')
  const newRoi = () => d.newId('roi_')

  // ── dashboard configuration (services/histogram_config.py) ──
  // eventClasses: whether a board's spectra can leave pile-up and saturated events out.
  // The simulated boards histogram neither (as a firmware that does not split them),
  // so the page offers no switch. Not part of the stored configuration.
  r.get('/histograms/config/revision', () => ok({ revision: revision(d) }))
  r.get('/histograms/config', () => ok({ revision: revision(d), ...clone(H()), eventClasses: Object.fromEntries(d.boards.map(b => [String(b.id), false])) }))
  r.put('/histograms/config', req => {
    if (!isObj(req.body)) return fail(400, { error: 'Expected a configuration object' })
    const raw = req.body
    d.hist = {
      version: 1, settings: normaliseSettings(raw.settings ?? {}),
      histograms: (Array.isArray(raw.histograms) ? raw.histograms : []).filter(isObj).map((h: any, i: number) => normaliseHistogram(h, i, newHist, newRoi)),
    }
    return ok(clone(d.hist))
  })
  r.put('/histograms/config/settings', req => {
    if (!isObj(req.body)) return fail(400, { error: 'Expected a settings object' })
    H().settings = normaliseSettings({ ...H().settings, ...req.body })
    return ok({ ...H().settings })
  })
  r.post('/histograms/config/histograms', req => {
    if (!isObj(req.body)) return fail(400, { error: 'Expected a histogram object' })
    if (!String(req.body.boardId ?? '').trim()) return fail(400, { error: 'A histogram needs a boardId' })
    const e = normaliseHistogram(req.body, H().histograms.length, newHist, newRoi)
    if (find(e.id)) e.id = newHist()
    H().histograms.push(e)
    return ok(clone(e) as HistogramConfig, 201)
  })
  r.put('/histograms/config/histograms/<histogram_id>', (req, p) => {
    if (!isObj(req.body)) return fail(400, { error: 'Expected a histogram object' })
    const e = find(p.histogram_id)
    if (!e) return fail(404, { error: `No histogram ${p.histogram_id}` })
    const merged = { ...e, ...req.body, id: p.histogram_id }
    if (!('rois' in req.body)) merged.rois = e.rois
    const u = normaliseHistogram(merged, e.order, newHist, newRoi)
    H().histograms[H().histograms.indexOf(e)] = u
    return ok(clone(u) as HistogramConfig)
  })
  r.delete('/histograms/config/histograms/<histogram_id>', (_q, p) => {
    const e = find(p.histogram_id)
    if (!e) return fail(404, { error: `No histogram ${p.histogram_id}` })
    H().histograms.splice(H().histograms.indexOf(e), 1)
    return ok({ message: 'Histogram removed' })
  })
  r.put('/histograms/config/order', req => {
    const order = isObj(req.body) ? req.body.order : undefined
    if (!Array.isArray(order)) return fail(400, { error: 'Expected {"order": [histogramId, ...]}' })
    const rank = new Map(order.map((v: unknown, i: number) => [String(v), i]))
    let tail = rank.size
    for (const e of H().histograms) { e.order = rank.has(e.id) ? rank.get(e.id)! : tail++ }
    H().histograms.sort((a, b) => a.order - b.order)
    H().histograms.forEach((e, i) => { e.order = i })
    return ok(clone(H().histograms) as HistogramConfig[])
  })
  r.put('/histograms/config/histograms/<histogram_id>/zoom', (req, p) => {
    const e = find(p.histogram_id)
    if (!e) return fail(404, { error: `No histogram ${p.histogram_id}` })
    e.zoom = normaliseZoom(isObj(req.body) ? req.body : null)
    return ok(clone(e) as HistogramConfig)
  })
  r.delete('/histograms/config/zoom', () => {
    for (const e of H().histograms) e.zoom = null
    return ok(clone(H().histograms) as HistogramConfig[])
  })
  r.post('/histograms/config/histograms/<histogram_id>/rois', (req, p) => {
    if (!isObj(req.body)) return fail(400, { error: 'Expected an ROI object' })
    const e = find(p.histogram_id)
    if (!e) return fail(404, { error: `No histogram ${p.histogram_id}` })
    const problem = roiProblem(req.body)
    if (problem) return fail(400, { error: problem })
    const used = new Set(e.rois.map((x: ROI) => x.color.toLowerCase()))
    const color = req.body.color || (NEW_ROI_COLORS.find(c => !used.has(c)) ?? NEW_ROI_COLORS[0])
    const roi = normaliseRoi({ ...req.body, color }, newRoi)
    if (e.rois.some((x: ROI) => x.id === roi.id)) roi.id = newRoi()
    e.rois.push(roi)
    return ok(clone(roi) as ROI, 201)
  })
  r.put('/histograms/config/histograms/<histogram_id>/rois/<roi_id>', (req, p) => {
    if (!isObj(req.body)) return fail(400, { error: 'Expected an ROI object' })
    const e = find(p.histogram_id)
    const i = e ? e.rois.findIndex((x: ROI) => x.id === p.roi_id) : -1
    if (!e || i < 0) return fail(404, { error: `No ROI ${p.roi_id} on histogram ${p.histogram_id}` })
    // base: the values the edit was made on; a field changed here and, since, elsewhere is not overwritten.
    const { base, ...change } = req.body
    const old = e.rois[i] as unknown as Record<string, unknown>
    if (isObj(base) && Object.keys(change).some(k => k in base && k in old && !same(old[k], base[k]))) {
      return fail(409, { error: 'Changed by someone else. Reloaded.', message: 'Changed by someone else. Reloaded.', code: 'stale' })
    }
    const merged = { ...old, ...change, id: p.roi_id }
    const problem = roiProblem(merged)
    if (problem) return fail(400, { error: problem })
    e.rois[i] = normaliseRoi(merged, newRoi)
    return ok(clone(e.rois[i]) as ROI)
  })
  r.delete('/histograms/config/histograms/<histogram_id>/rois/<roi_id>', (_q, p) => {
    const e = find(p.histogram_id)
    const before = e?.rois.length ?? 0
    if (e) e.rois = e.rois.filter((x: ROI) => x.id !== p.roi_id)
    if (!e || e.rois.length === before) return fail(404, { error: `No ROI ${p.roi_id} on histogram ${p.histogram_id}` })
    return ok({ message: 'ROI removed' })
  })
  r.get('/histograms/roi_integrals', req => {
    const all = ['1', 'true', 'yes'].includes(req.query.all ?? '')
    return ok({ results: d.roiIntegrals(!all, !all) })
  })
  // roi_history: the ROI counts against the charge, of the run being taken (or the last), or of ?run=N.
  r.get('/histograms/roi_history', req => {
    const run = req.query.run
    if (run === undefined || run === '') return ok(d.roiHistoryShape(d.roiHist))
    if (!/^[+-]?\d+$/.test(run.trim())) return fail(400, { message: 'run is a run number' })
    const n = Number(run)
    if (d.roiHist && d.roiHist.run_number === n) return ok(d.roiHistoryShape(d.roiHist))
    const h = d.runs.find(x => x.run_number === n)?.demo.roi_history
    if (!h) return fail(404, { message: `Run ${n} has no ROI history` })
    return ok(d.roiHistoryShape(h, false))
  })
  r.post('/histograms/run/<int:run_number>/roi_snapshot', (_q, p) => {
    const run = d.runs.find(x => x.run_number === Number(p.run_number))
    const snap = d.roiSnapshot(Number(p.run_number))
    if (!run || !snap.histograms.length) return fail(404, { error: 'Nothing to record, or the run has no data directory' })
    run.demo.roi = snap
    return ok({ message: 'ROI snapshot written', path: `data/run${p.run_number}/roi.json` })
  })

  // ── spectra ──
  r.get('/histograms/rebin', () => ok({ factor: d.rebinFactor }))
  r.post('/histograms/rebin', req => {
    const f = isObj(req.body) ? req.body.factor ?? 1 : null
    if (!Number.isInteger(f) || f < 1 || f > 1024) {
      const text = 'The rebin factor is a whole number from 1 to 1024.'
      return fail(400, { error: text, message: text })
    }
    d.rebinFactor = f
    return ok({ message: 'Rebin factor set successfully' })
  })
  r.get('/histograms/<board_id>/<channel>', (q, p) => ok(thinned(d.histogram(p.board_id, p.channel), q.query)))
  // ?raw=1: in channels, without the energy calibration or the display rebin (peak picking).
  r.get('/histograms/<board_id>/<channel>/<histogram_type>', (q, p) => {
    const raw = ['1', 'true', 'yes'].includes(String(q.query.raw ?? '').toLowerCase())
    const h = d.histogram(p.board_id, p.channel, p.histogram_type, undefined, raw)
    return ok(raw ? h : thinned(h, q.query))
  })
  r.get('/histograms/<board_id>/<channel>/rebin/<int:rebin_factor>', (_q, p) =>
    ok(d.histogram(p.board_id, p.channel, undefined, d.rebinFactor > 1 ? d.rebinFactor : 1)))
  // spy_manager.get_roi_histogram: the spectrum itself (ROI styling is drawn client-side).
  r.get('/histograms/<board_id>/<channel>/<int:roi_min>/<int:roi_max>', (_q, p) => ok(d.histogram(p.board_id, p.channel)))
  r.get('/psd/<board_id>/<channel>', (_q, p) => {
    const b = d.board(p.board_id)
    if (!b || !/^\d+$/.test(p.channel) || Number(p.channel) >= b.chan) return fail(404, { error: 'No such board or channel.', message: 'No such board or channel.' })
    return ok(d.psd(p.board_id, p.channel))
  })

  // ── traces: handlers/traces.ts, a lazy family (the trace synthesis is a chunk of its own) ──

  // Waveform recording is bit 16 of Board Configuration (0x8000) in the board's file.
  const setWaves = (id: string, on: boolean) => {
    const b = d.board(id)
    if (!b) return false
    const regs = d.regs(b)
    const v = regValue(regs, 0x8000)
    setRegValue(regs, 0x8000, on ? v | (1 << 16) : v & ~(1 << 16))
    d.noteRegisterWrite(b, 'reg_8000', regs.reg_8000?.value ?? '')
    return true
  }
  r.post('/waveforms/activate', () => {
    for (const b of d.boards) setWaves(String(b.id), true)
    return ok({ message: 'Waveforms activated successfully!' })
  })
  r.post('/waveforms/deactivate', () => {
    for (const b of d.boards) setWaves(String(b.id), false)
    return ok({ message: 'Waveforms deactivated successfully!' })
  })
  r.get('/waveforms/status', () => ok(d.boards.every(b => d.waveformsOn(b))))
  r.get('/waveforms/status_per_board', () => {
    const out: Record<string, boolean> = {}
    for (const b of d.boards) out[String(b.id)] = d.waveformsOn(b)
    return ok(out)
  })
  r.post('/waveforms/activate/<board_id>', (_q, p) =>
    setWaves(p.board_id, true) ? ok({ message: `Waveforms activated for board ${p.board_id}!` }) : fail(404, { error: `Board ${p.board_id} not found` }))
  r.post('/waveforms/deactivate/<board_id>', (_q, p) =>
    setWaves(p.board_id, false) ? ok({ message: `Waveforms deactivated for board ${p.board_id}!` }) : fail(404, { error: `Board ${p.board_id} not found` }))

  // ── informational ──
  r.get('/spy/status', () => ok({ running: d.running, backend: 'caendaq', caendaq_available: false, test_mode: true, root_available: false, demo: true }))
  r.get('/histograms/available_types', () => ok({
    histogram_types: [
      { type: 'energy', description: 'Energy spectrum (DPP-PHA)' },
      { type: 'qlong', description: 'Long gate charge (DPP-PSD)' },
      { type: 'qshort', description: 'Short gate charge (DPP-PSD)' },
    ],
    waveform_types: [{ type: 'wave1', description: 'Primary waveform' }, { type: 'wave2', description: 'Secondary waveform' }],
  }))
  r.get('/histograms/board/<board_id>/channels', (_q, p) => {
    const b = d.board(p.board_id)
    if (!b) return fail(404, { error: 'Board not found' })
    return ok({
      board_id: p.board_id, board_info: { ...b },
      channels: Array.from({ length: b.chan }, (_, i) => ({ channel: i, board_id: p.board_id, board_name: b.name, dpp_type: b.dpp })),
    })
  })
  r.get('/histograms/all_boards/summary', () => ok({
    boards: d.boards.map(b => ({
      id: b.id, name: b.name, channels: b.chan, dpp_type: b.dpp, link_type: b.link_type,
      available_histograms: b.dpp === 'DPP-PHA' ? ['energy'] : ['qlong', 'qshort', 'psd'], waveforms_available: true,
    })),
    total_boards: d.boards.length,
  }))
}
