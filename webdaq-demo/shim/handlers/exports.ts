// routes/exports.py and routes/deposits.py (WebDAQ 6.0): datasets of chosen runs,
// written as a background job over demo time; the run table; how to cite; the
// data repository (Zenodo) and its deposits.
// State: d.ext.exports (plain JSON, saved with the demo's snapshot). A dataset's
// zip is made in the worker when it is downloaded, from the simulated run files:
// nothing leaves the browser. The demo cannot reach any repository: settings are
// kept, and whatever would talk to one says why it cannot.
import type {
  Deposit, DepositPrefill, ExportContent, ExportEstimate, ExportJob, ExportOptions, ExportSelection, RepositorySettings,
} from '@webdaq/lib/export'
import { zipSync, strToU8 } from 'fflate'
import { ok, fail, type Router, type Res } from '../router'
import { DEMO_NOTICE, type Daq, type RunRecord } from '../../sim/state/daq'
import { runFiles, duration } from '../../sim/state/runfiles'
// The run-file writers (and the provider of their real sizes) ride in this lazy chunk.
import { runFilesFull } from '../../sim/files'
import { entriesForRuns, exportData, exportText, USER } from './logbook'

// ── services/dataset.py, exports.py ──────────────────────────────────────────
const CONTENTS: ExportContent[] = [
  { key: 'raw', label: 'Raw data files', default: true, description: 'The data as the acquisition wrote them (.caendat, .h5, .wdlm). Most of the size.' },
  { key: 'converted', label: 'Converted files', default: false, description: 'The ROOT file of each run that has been converted.' },
  { key: 'metadata', label: 'Run records', default: true, description: 'metadata.json and ro-crate-metadata.json of each run: times, parameters, notes, boards, software.' },
  { key: 'calibration', label: 'Calibration', default: true, description: 'The energy calibration of each board, and every change made during the run.' },
  { key: 'configuration', label: 'Board configuration', default: true, description: 'The registers each board ran with, the histogram and coincidence settings, the regions of interest.' },
  { key: 'monitoring', label: 'Beam current and statistics', default: true, description: 'current.txt, stats.csv and roi_history.csv: the beam, the monitored quantities and the ROI counts during the run.' },
  { key: 'logbook', label: 'Logbook entries', default: true, description: 'What was written in the logbook about these runs, with the attachments.' },
  { key: 'report', label: 'Run report', default: true, description: 'A summary of each run to read: conditions, charge, rates, regions of interest.' },
]
const KEYS = CONTENTS.map(c => c.key)
const MAX_RUNS = 100000
const RESERVE_BYTES = 1024 ** 3
const BROWSER_DOWNLOAD_MAX = 1024 ** 3
const DEFAULT_KEEP_DAYS = 14
const MAX_KEEP_DAYS = 3650
const RECORD_ESTIMATE = 12 * 1024
const REPORT_ESTIMATE = 3 * 1024
const ACTIVE = ['waiting', 'building']
const EXPORT_ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/
/** Where exports would be on the acquisition computer. The demo writes nothing to disk. */
const FOLDER = '/demo/experiment/exports'
/** Demo pace of a dataset being written. */
const WRITE_RATE = 40e6   // bytes per demo second
const EXPERIMENT_TITLE = 'WebDAQ in-browser demo (simulated data)'
// ── services/repository.py, deposits.py, experiment_info.py ──────────────────
const SANDBOX = 'https://sandbox.zenodo.org'
const PRODUCTION = 'https://zenodo.org'
const LICENSES = [
  { id: 'CC-BY-4.0', name: 'Creative Commons Attribution 4.0 International', url: 'https://creativecommons.org/licenses/by/4.0/', summary: 'Anyone may reuse the data if they name the creators.' },
  { id: 'CC0-1.0', name: 'Creative Commons Zero 1.0 Universal', url: 'https://creativecommons.org/publicdomain/zero/1.0/', summary: 'No conditions at all (public domain).' },
  { id: 'CC-BY-SA-4.0', name: 'Creative Commons Attribution Share Alike 4.0 International', url: 'https://creativecommons.org/licenses/by-sa/4.0/', summary: 'As CC-BY, and what is derived from the data is shared under the same terms.' },
  { id: 'CC-BY-NC-4.0', name: 'Creative Commons Attribution Non Commercial 4.0 International', url: 'https://creativecommons.org/licenses/by-nc/4.0/', summary: 'As CC-BY, for non-commercial use only.' },
]
const RELATIONS: Record<string, string> = {
  ispartof: 'is part of', issupplementto: 'is supplement to', isdescribedby: 'is described by',
  iscitedby: 'is cited by', cites: 'cites', references: 'references',
  isderivedfrom: 'is derived from', isnewversionof: 'is a new version of',
  isdocumentedby: 'is documented by', issourceof: 'is the source of',
}
const MAX_RECORD_BYTES = 50 * 1024 ** 3
const DEPOSIT_ID = /^[0-9a-f]{12}$/

type Selection = { runs: number[] } | { filter: { from: string | null; to: string | null; run_types: string[]; flags: string[] } } | { all: true }

interface Job extends Omit<ExportJob, 'active' | 'downloadable' | 'browser_download'> {
  kind: 'export'
  selection: Selection
  compress: boolean
  skipped: { run_number: number; reason: string }[]
  title?: string
  identifier?: string
  doi?: string | null
  /** Demo times (d.simT) of the job's steps. */
  sim: { start: number; end: number; verify_end: number | null }
}
interface RepoSettings { base_url: string; token: string; community: string; default_license: string; test: boolean }
interface ExportsState { v: 1; keep_days: number; jobs: Job[]; repository: RepoSettings; deposits: Deposit[]; identifier: string }

class Refusal extends Error { constructor(message: string, public status = 400) { super(message) } }

const pad = (n: number) => String(n).padStart(2, '0')
/** datetime.now(timezone.utc).isoformat(timespec='seconds') */
const isoNow = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', '+00:00')
const parseNaive = (s: string | null | undefined) => { if (!s) return null; const t = Date.parse(s.replace(/(\.\d{3})\d+/, '$1')); return Number.isFinite(t) ? t : null }
function humanBytes(n: number): string {
  let v = n; for (const u of ['B', 'kB', 'MB', 'GB']) { if (v < 1024) return u === 'B' ? `${Math.round(v)} B` : `${v.toFixed(1)} ${u}`; v /= 1024 }
  return `${v.toFixed(1)} TB`
}
const slug = (text: string, limit = 48) => (text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, limit).replace(/-+$/, '')) || 'dataset'

function state(d: Daq): ExportsState {
  return (d.ext.exports ??= {
    v: 1, keep_days: DEFAULT_KEEP_DAYS, jobs: [],
    repository: { base_url: SANDBOX, token: '', community: '', default_license: '', test: false },
    deposits: [], identifier: `urn:uuid:${d.newId()}-${d.newId().slice(0, 4)}-4${d.newId().slice(0, 3)}-a${d.newId().slice(0, 3)}-${d.newId()}${d.newId().slice(0, 4)}`,
  }) as ExportsState
}

/** The experiment as experiment_info.summary() describes it, in the demo. */
function experiment(d: Daq) {
  return { Title: EXPERIMENT_TITLE, Description: `${DEMO_NOTICE} Runs of the WebDAQ in-browser demo.`, Creators: [] as { name: string }[], Facility: '', Identifier: state(d).identifier, DOI: null as string | null, Simulated: true }
}

// ── Which runs ───────────────────────────────────────────────────────────────

function moment(value: unknown, what: string, endOfDay = false): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string') throw new Refusal(`${what} is a date, like 2026-03-14.`)
  const t = value.trim()
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t)
  let ms: number
  if (m) {
    const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    if (day.getDate() !== Number(m[3])) throw new Refusal(`${what} is a date, like 2026-03-14.`)
    ms = endOfDay ? day.getTime() + 86400000 - 1 : day.getTime()
  } else {
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(t)) throw new Refusal(`${what} is a date, like 2026-03-14.`)
    ms = Date.parse(t.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1'))
    if (!Number.isFinite(ms)) throw new Refusal(`${what} is a date, like 2026-03-14.`)
  }
  const l = new Date(ms)
  return `${l.getFullYear()}-${pad(l.getMonth() + 1)}-${pad(l.getDate())}T${pad(l.getHours())}:${pad(l.getMinutes())}:${pad(l.getSeconds())}${m && endOfDay ? '.999999' : ''}`
}
function words(value: unknown, what: string): string[] {
  if (value === null || value === undefined || value === '') return []
  const v = typeof value === 'string' ? [value] : value
  if (!Array.isArray(v) || !v.every(x => typeof x === 'string') || v.length > 100) throw new Refusal(`${what} is a list of names.`)
  return (v as string[]).map(x => x.trim()).filter(Boolean)
}

function cleanSelection(raw: unknown): Selection {
  const which = 'Say which runs: {"runs": [numbers]}, {"filter": {...}} or {"all": true}.'
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Refusal(which)
  const r = raw as Record<string, any>
  if (r.runs !== undefined && r.runs !== null) {
    const runs = r.runs
    if (!Array.isArray(runs) || !runs.length || runs.length > MAX_RUNS || !runs.every((n: unknown) => Number.isInteger(n) && (n as number) >= 0)) {
      throw new Refusal('runs is a list of run numbers, and not an empty one.')
    }
    return { runs: [...new Set(runs as number[])].sort((a, b) => a - b) }
  }
  if (r.filter !== undefined && r.filter !== null) {
    const g = r.filter
    if (typeof g !== 'object' || Array.isArray(g)) throw new Refusal('filter is an object: from, to, run_types, flags.')
    const since = moment(g.from, 'from'), until = moment(g.to, 'to', true)
    if (since && until && since > until) throw new Refusal('The range ends before it starts.')
    const chosen = { from: since, to: until, run_types: words(g.run_types, 'run_types'), flags: words(g.flags, 'flags') }
    if (!chosen.from && !chosen.to && !chosen.run_types.length && !chosen.flags.length) {
      throw new Refusal('The filter is empty. Give a range, a run type or a flag, or ask for all runs.')
    }
    return { filter: chosen }
  }
  if (r.all === true) return { all: true }
  throw new Refusal(which)
}

function selectRuns(d: Daq, sel: Selection): RunRecord[] {
  const all = [...d.runs].sort((a, b) => a.run_number - b.run_number)
  if ('runs' in sel) {
    const missing = sel.runs.filter(n => !all.some(r => r.run_number === n))
    if (missing.length) {
      const shown = missing.slice(0, 10).join(', ') + (missing.length > 10 ? '…' : '')
      throw new Refusal(missing.length === 1 ? `There is no run ${shown}.` : `These runs do not exist: ${shown}.`, 404)
    }
    return all.filter(r => sel.runs.includes(r.run_number))
  }
  if ('filter' in sel) {
    const f = sel.filter
    const from = f.from ? parseNaive(f.from) : null, to = f.to ? parseNaive(f.to) : null
    return all.filter(r => {
      const s = parseNaive(r.start_time)
      if (from !== null && (s === null || s < from)) return false
      if (to !== null && (s === null || s > to)) return false
      if (f.run_types.length && !f.run_types.includes(r.run_type ?? '')) return false
      if (f.flags.length && !f.flags.includes(r.flag || 'unknown')) return false
      return true
    })
  }
  return all
}

function describeSelection(sel: Selection, count: number): string {
  const plural = count === 1 ? 'run' : 'runs'
  if ('runs' in sel) {
    const n = sel.runs
    return n.length <= 6 ? `${plural} ${n.join(', ')}` : `${count} chosen runs (${n[0]} to ${n[n.length - 1]})`
  }
  if ('filter' in sel) {
    const f = sel.filter, parts: string[] = []
    if (f.from || f.to) parts.push(`started ${f.from ? f.from.slice(0, 10) : 'the beginning'} to ${f.to ? f.to.slice(0, 10) : 'now'}`)
    if (f.run_types.length) parts.push('type ' + f.run_types.join(', '))
    if (f.flags.length) parts.push('flag ' + f.flags.join(', '))
    return `${count} ${plural}: ` + parts.join('; ')
  }
  return `all ${count} ${plural}`
}

function cleanContents(raw: unknown): string[] {
  if (raw === null || raw === undefined) return CONTENTS.filter(c => c.default).map(c => c.key)
  if (!Array.isArray(raw) || !raw.every(x => typeof x === 'string')) throw new Refusal('contents is a list of: ' + KEYS.join(', ') + '.')
  const unknown = [...new Set(raw.filter(x => !KEYS.includes(x)))].sort()
  if (unknown.length) throw new Refusal(`${unknown.join(', ')}: not something a dataset can hold. Choose from ${KEYS.join(', ')}.`)
  if (!raw.length) throw new Refusal('Choose at least one thing to put in the dataset.')
  return KEYS.filter(k => raw.includes(k))
}

/** dataset.classify for the demo's run files (events.csv is the readable copy of the raw data). */
function classify(name: string): string | null {
  const lower = name.toLowerCase()
  if (name === 'metadata.json' || name === 'ro-crate-metadata.json') return null
  if (lower.endsWith('.caendat') || lower.endsWith('.h5') || lower.endsWith('.wdlm') || name === 'events.csv') return 'raw'
  if (lower.endsWith('.root')) return 'converted'
  if (lower.endsWith('.cal') || name === 'calib_history.jsonl') return 'calibration'
  if (name === 'current.txt' || name === 'stats.csv' || name === 'roi_history.csv') return 'monitoring'
  if (lower.endsWith('.json') || lower.endsWith('.jsonl')) return 'configuration'
  if (name === 'README.txt') return 'metadata'
  return null
}

const busyRun = (d: Daq) => (d.running ? d.runNumber : null)

function plan(d: Daq, sel: Selection, contents: string[]) {
  const runs = selectRuns(d, sel)
  if (!runs.length) throw new Refusal('No run matches. Nothing to export.', 404)
  const busy = busyRun(d)
  const by: Record<string, { files: number; bytes: number }> = Object.fromEntries(KEYS.map(k => [k, { files: 0, bytes: 0 }]))
  const planned: { run: RunRecord; files: { name: string; bytes: number; category: string }[] }[] = []
  const skipped: { run_number: number; reason: string }[] = []
  let leftOut = 0
  for (const r of runs) {
    if (busy !== null && r.run_number === busy) { skipped.push({ run_number: r.run_number, reason: 'still being taken' }); continue }
    const files: { name: string; bytes: number; category: string }[] = []
    for (const f of runFiles(d, r)) {
      const c = classify(f.name)
      if (c === null) { if (f.name !== 'metadata.json' && f.name !== 'ro-crate-metadata.json') leftOut++; continue }
      by[c].files++; by[c].bytes += f.bytes
      if (contents.includes(c)) files.push({ name: f.name, bytes: f.bytes, category: c })
    }
    by.metadata.files += 2; by.metadata.bytes += RECORD_ESTIMATE
    by.report.files += 1; by.report.bytes += REPORT_ESTIMATE
    planned.push({ run: r, files })
  }
  if (!planned.length) throw new Refusal(`Run ${busy} is still being taken. Stop it first, or choose other runs.`, 409)
  const numbers = planned.map(p => p.run.run_number)
  const entries = entriesForRuns(d, numbers).length
  by.logbook.files = entries ? 2 : 0
  by.logbook.bytes = entries * 600
  return {
    runs: planned, run_numbers: numbers, skipped, by_content: by, left_out: leftOut, log_entries: entries,
    total_bytes: contents.reduce((s, k) => s + by[k].bytes, 0),
    total_files: contents.reduce((s, k) => s + by[k].files, 0) + 6,
    description: describeSelection(sel, numbers.length),
  }
}

/** exports.room: the browser cannot ask a disk how much is free. */
const room = (total: number) => ({ free_bytes: null, needed_bytes: total + RESERVE_BYTES, reserve_bytes: RESERVE_BYTES, fits: true })

// ── Jobs over demo time ──────────────────────────────────────────────────────

const wallAt = (d: Daq, t: number) => d.nowMs() - Math.max(0, d.simT - t) * 1000

/** Bring a job up to the demo's present: waiting → building → done; a check that ends. */
function settle(d: Daq, j: Job): Job {
  const now = d.simT
  if (j.status === 'waiting' && now >= j.sim.start) { j.status = 'building'; j.started = isoNow(wallAt(d, j.sim.start)) }
  if (j.status === 'building') {
    if (now >= j.sim.end) {
      const ext = j.format === 'directory' ? '' : '.zip'
      j.outputs = j.format === 'split'
        ? [{ name: `${j.name}-description.zip`, bytes: 64 * 1024 }, ...j.runs.map(n => ({ name: `${j.name}-run${n}.zip`, bytes: Math.round(j.total_bytes / Math.max(1, j.runs.length)) }))]
        : [{ name: `${j.name}${ext}`, bytes: j.total_bytes }]
      j.bytes = j.outputs.reduce((s, o) => s + o.bytes, 0)
      j.status = 'done'
      j.finished = isoNow(wallAt(d, j.sim.end))
      j.done_bytes = j.total_bytes; j.done_files = j.total_files; j.current = null
      j.title = EXPERIMENT_TITLE
      j.identifier = `urn:uuid:${j.id.slice(-6)}${j.id.slice(0, 2)}-0000-4000-8000-${j.id.slice(2, 14).replace(/\D/g, '0').padEnd(12, '0')}`
      j.doi = null
      j.citation = `${EXPERIMENT_TITLE} [Data set]. ${j.identifier}`
      j.expires = isoNow(wallAt(d, j.sim.end) + experimentKeep(d) * 86400000)
    } else {
      const frac = Math.max(0, Math.min(1, (now - j.sim.start) / Math.max(1e-6, j.sim.end - j.sim.start)))
      j.done_bytes = Math.round(j.total_bytes * frac)
      j.done_files = Math.min(j.total_files, Math.floor(j.total_files * frac))
      const n = j.runs[Math.min(j.runs.length - 1, Math.floor(frac * j.runs.length))]
      j.current = n === undefined ? null : `runs/run${n}/`
    }
  }
  if (j.verifying && j.sim.verify_end !== null) {
    if (now >= j.sim.verify_end) {
      j.verified = { at: isoNow(wallAt(d, j.sim.verify_end)), ok: true, problems: [], files_checked: j.total_files, bytes_checked: j.total_bytes }
      j.verifying = null; j.sim.verify_end = null
    } else {
      const v = j.verifying
      v.done_bytes = Math.round(v.total_bytes * Math.max(0, 1 - (j.sim.verify_end - now) / 2))
    }
  }
  return j
}
const experimentKeep = (d: Daq) => state(d).keep_days

function publicJob(j: Job): ExportJob {
  const { sim: _sim, ...rest } = j
  const outs = j.outputs
  const single = j.status === 'done' && outs.length === 1 && outs[0].name.endsWith('.zip')
  return {
    ...JSON.parse(JSON.stringify(rest)),
    downloadable: j.status === 'done' && outs.every(o => o.name.endsWith('.zip')),
    browser_download: Boolean(single && outs[0].bytes <= BROWSER_DOWNLOAD_MAX),
    active: ACTIVE.includes(j.status),
  }
}

function cleanup(d: Daq) {
  const S = state(d)
  const limit = d.nowMs() - S.keep_days * 86400000
  S.jobs = S.jobs.filter(j => {
    settle(d, j)
    if (ACTIVE.includes(j.status) || j.verifying || j.location) return true
    const t = Date.parse(j.finished ?? j.created)
    return !Number.isFinite(t) || t >= limit
  })
}

function findJob(d: Daq, id: string): Job {
  if (!EXPORT_ID.test(id)) throw new Refusal('That is not the name of an export.', 404)
  const j = state(d).jobs.find(x => x.id === id)
  if (!j) throw new Refusal('This export does not exist (any more).', 404)
  return settle(d, j)
}

// ── The dataset's files, made when it is downloaded ──────────────────────────

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return ''
  let t = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v)
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(t)) t = "'" + t
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t
}

const FIXED_COLUMNS = [
  { key: 'run_number', label: 'Run', description: 'The run number in this experiment' },
  { key: 'identifier', label: 'Identifier', description: 'The permanent identifier of the run' },
  { key: 'doi', label: 'DOI', description: 'The DOI of the deposited dataset the run is part of, if any' },
  { key: 'start_time', label: 'Start', unit: 'ISO 8601, local time of the acquisition computer' },
  { key: 'stop_time', label: 'Stop', unit: 'ISO 8601, local time of the acquisition computer' },
  { key: 'duration_s', label: 'Duration', unit: 's' },
  { key: 'run_type', label: 'Run type' },
  { key: 'name', label: 'Run name' },
  { key: 'accumulated_charge_uC', label: 'Accumulated charge', unit: 'uC', description: 'Beam charge collected on target during the run' },
  { key: 'flag', label: 'Quality flag', description: 'good, bad or unknown' },
  { key: 'simulated', label: 'Simulated', description: 'true for a run of demo or test mode: no hardware was read' },
  { key: 'started_by', label: 'Started by' },
  { key: 'synchronisation', label: 'Board synchronisation' },
]
const TRAILING_COLUMNS = [{ key: 'notes', label: 'Notes' }]

function runRow(d: Daq, r: RunRecord) {
  const params: Record<string, Record<string, unknown>> = {}
  const raw = (r as RunRecord & { parameters?: Record<string, any> }).parameters
  if (raw && typeof raw === 'object') {
    for (const [key, p] of Object.entries(raw)) {
      if (!p || typeof p !== 'object') continue
      params[key] = { Key: key, Label: p.label ?? key, Value: p.value ?? null, ...(p.unit ? { Unit: p.unit } : {}), ...(p.description ? { Description: p.description } : {}) }
    }
  }
  return {
    run_number: r.run_number, identifier: (r as any).identifier ?? null, doi: (r as any).doi ?? null,
    start_time: r.start_time, stop_time: r.end_time,
    duration_s: r.end_time ? Math.round(duration(d, r) * 1000) / 1000 : null,
    run_type: r.run_type, name: r.target_name, accumulated_charge_uC: r.accumulated_charge,
    flag: r.flag || 'unknown', simulated: true, started_by: USER, synchronisation: r.sync_mode, notes: r.notes,
    parameters: params,
  }
}

function runTable(d: Daq, runs: RunRecord[]) {
  const rows = runs.map(r => runRow(d, r))
  const taken = new Set([...FIXED_COLUMNS, ...TRAILING_COLUMNS].map(c => c.key))
  const params = new Map<string, Record<string, string>>()
  for (const row of rows) for (const [key, p] of Object.entries(row.parameters)) {
    if (params.has(key)) continue
    const col: Record<string, string> = { key: taken.has(key) ? `parameter_${key}` : key, parameter: key, label: String(p.Label ?? key) }
    if (p.Unit) col.unit = String(p.Unit)
    if (p.Description) col.description = String(p.Description)
    params.set(key, col)
  }
  const columns: Record<string, string>[] = [...FIXED_COLUMNS, ...params.values(), ...TRAILING_COLUMNS]
  const csv = [columns.map(c => c.key).join(','), ...rows.map(row => columns.map(c => csvCell(
    c.parameter ? row.parameters[c.parameter]?.Value : (row as Record<string, unknown>)[c.key])).join(','))].join('\n') + '\n'
  const json = {
    format: 'webdaq-run-table', version: 1, experiment: experiment(d),
    columns: columns.map(({ parameter: _p, ...c }) => c),
    runs: rows.map(({ parameters, ...row }) => ({ ...row, parameters: Object.values(parameters) })),
  }
  return { csv, json }
}

function report(d: Daq, r: RunRecord): string {
  return [`# Run ${r.run_number}`, '', `${DEMO_NOTICE} Written by the WebDAQ in-browser demo.`, '',
    `- Start: ${r.start_time ?? '—'}`, `- Stop: ${r.end_time ?? '—'}`, `- Duration: ${Math.round(duration(d, r))} s`,
    `- Run type: ${r.run_type ?? '—'}`, `- Name: ${r.target_name ?? '—'}`,
    `- Accumulated charge: ${r.accumulated_charge === null ? '—' : `${r.accumulated_charge} uC`}`, `- Flag: ${r.flag || 'unknown'}`,
    `- Simulated source: ${r.demo.scenario.source}, detectors: ${r.demo.scenario.detectors}`,
    ...(r.notes ? ['', '## Notes', '', r.notes] : []), ''].join('\n')
}

/** Every member of the dataset, by path inside it. */
function datasetFiles(d: Daq, j: Job): Record<string, Uint8Array> {
  const runs = d.runs.filter(r => j.runs.includes(r.run_number)).sort((a, b) => a.run_number - b.run_number)
  const out: Record<string, Uint8Array> = {}
  for (const r of runs) {
    for (const f of runFilesFull(d, r)) {
      const c = f.name === 'metadata.json' || f.name === 'ro-crate-metadata.json' ? 'metadata' : classify(f.name)
      if (c && j.contents.includes(c)) out[`runs/run${r.run_number}/${f.name}`] = f.bytes
    }
    if (j.contents.includes('report')) out[`runs/run${r.run_number}/report.md`] = strToU8(report(d, r))
  }
  if (j.contents.includes('logbook')) {
    const entries = entriesForRuns(d, j.runs)
    if (entries.length) {
      const data = { ...exportData(d, null, null), entries, runs: [] }
      out['logbook/logbook.json'] = strToU8(JSON.stringify(data, null, 2))
      out['logbook/logbook.md'] = strToU8(exportText(data))
    }
  }
  const table = runTable(d, runs)
  out['runs.csv'] = strToU8('﻿' + table.csv)
  out['runs.json'] = strToU8(JSON.stringify(table.json, null, 2))
  const listing = Object.keys(out).sort()
  out['README.md'] = strToU8([`# ${EXPERIMENT_TITLE}`, '', `**${DEMO_NOTICE}** This dataset was written by the WebDAQ in-browser demo from simulated runs; no hardware was read and nothing here is a measurement.`, '',
    `Runs: ${describeSelection({ runs: j.runs }, j.runs.length)}. Contents: ${j.contents.join(', ')}.`, '', `Identifier: ${j.identifier ?? ''}`, '',
    '## Files', '', ...listing.map(n => `- ${n}`), ''].join('\n'))
  out['ro-crate-metadata.json'] = strToU8(JSON.stringify({
    '@context': 'https://w3id.org/ro/crate/1.1/context',
    '@graph': [
      { '@id': 'ro-crate-metadata.json', '@type': 'CreativeWork', conformsTo: { '@id': 'https://w3id.org/ro/crate/1.1' }, about: { '@id': './' } },
      { '@id': './', '@type': 'Dataset', name: EXPERIMENT_TITLE, description: DEMO_NOTICE, identifier: j.identifier, hasPart: listing.map(n => ({ '@id': n })) },
      ...listing.map(n => ({ '@id': n, '@type': 'File', contentSize: String(out[n].length) })),
    ],
  }, null, 2))
  return out
}

function zipOf(d: Daq, j: Job, part: string | null): { name: string; bytes: Uint8Array } {
  const all = datasetFiles(d, j)
  const pick = (want: (path: string) => boolean) => {
    const sel: Record<string, Uint8Array> = {}
    for (const [p, b] of Object.entries(all)) if (want(p)) sel[`${j.name}/${p}`] = b
    return zipSync(sel, { level: j.compress ? 6 : 1 })
  }
  if (j.format === 'split') {
    const name = part ?? ''
    const m = /-run(\d+)\.zip$/.exec(name)
    if (m) return { name, bytes: pick(p => p.startsWith(`runs/run${m[1]}/`)) }
    return { name, bytes: pick(p => !p.startsWith('runs/run')) }
  }
  return { name: j.outputs[0].name, bytes: pick(() => true) }
}

const blob = (content: BlobPart, type: string, name: string): Res => ({
  status: 200, data: new Blob([content], { type }),
  headers: { 'content-type': type, 'content-disposition': `attachment; filename="${name}"` },
})

// ── Deposits: the form, checked as deposits.clean_form does ──────────────────

function formText(v: unknown, limit: number, what: string, lines = false): string {
  if (v === null || v === undefined) return ''
  if (typeof v !== 'string') throw new Refusal(`${what} is text.`)
  const t = lines ? v.trim() : v.split(/\s+/).filter(Boolean).join(' ')
  if (t.length > limit) throw new Refusal(`${what} is at most ${limit} characters.`)
  return t
}
function formDay(v: unknown, what: string, required = false): string {
  if (v === null || v === undefined || v === '') { if (required) throw new Refusal(`${what} is needed: a date like 2026-03-14.`); return '' }
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.trim())) throw new Refusal(`${what} is a date like 2026-03-14.`)
  const [y, m, dd] = v.trim().split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, dd))
  if (t.getUTCDate() !== dd || t.getUTCMonth() !== m - 1) throw new Refusal(`${what} is not a day of the calendar.`)
  return v.trim()
}
function cleanLicense(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v !== 'string') throw new Refusal('The licence is one of ' + LICENSES.map(l => l.id).join(', ') + ', a web address, or a sentence.')
  const t = v.split(/\s+/).filter(Boolean).join(' ')
  if (t.length > 300) throw new Refusal('The licence is at most 300 characters: give its name or its web address, not its text.')
  const offered = LICENSES.find(l => l.id.toLowerCase() === t.toLowerCase())
  if (offered) return offered.id
  if (/^https?:/i.test(t) && !/^https?:\/\/[^\s/]+\S*$/i.test(t)) throw new Refusal('The address of the licence is not a web address (https://…).')
  return t
}
function cleanForm(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Refusal('The description of the deposit is an object of its fields.')
  const f = raw as Record<string, any>
  if (f.creators !== undefined && f.creators !== null && !Array.isArray(f.creators)) throw new Refusal('The creators are a list.')
  const creators = ((f.creators ?? []) as any[]).filter(c => c && typeof c === 'object' && typeof c.name === 'string' && c.name.trim())
  const license = cleanLicense(f.license)
  const title = formText(f.title, 250, 'The title')
  if (title.length < 3) throw new Refusal('Give the deposit a title: it is what people will find it by.')
  if (!creators.length) throw new Refusal('Name at least one creator: a deposit without one cannot be cited.')
  const given = f.related ?? []
  if (!Array.isArray(given) || given.length > 50) throw new Refusal('The related works are a list.')
  for (const item of given) {
    if (!item || typeof item !== 'object') throw new Refusal('A related work is an identifier and how it relates.')
    let id = formText(item.identifier, 300, 'The identifier of a related work')
    if (!id) continue
    id = id.replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:\s*)/i, '')
    const relation = item.relation || 'ispartof'
    if (!(relation in RELATIONS)) throw new Refusal(`"${relation}" is not a way two works relate. One of: ${Object.keys(RELATIONS).join(', ')}.`)
    if (!/^(10\.\d{4,9}\/\S+|https?:\/\/\S+|urn:\S+|arxiv:\S+)$/i.test(id)) throw new Refusal(`"${id}" is not a DOI, a web address or a URN.`)
  }
  const since = formDay(f.collected_from, 'The first day of data taking'), until = formDay(f.collected_to, 'The last day of data taking')
  if (since && until && since > until) throw new Refusal('The data taking ends before it starts.')
  formText(f.description, 20000, 'The description', true)
  formDay(f.publication_date, 'The publication date', true)
  formText(f.version, 40, 'The version')
  formText(f.publisher, 200, 'The publisher')
  return { title, license }
}

function cleanBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Refusal('Give the address of the repository, like https://sandbox.zenodo.org.')
  let text = value.trim().replace(/\/+$/, '')
  if (text.endsWith('/api')) text = text.slice(0, -4)
  let u: URL
  try { u = new URL(text) } catch { throw new Refusal('The address of the repository is a web address, like https://sandbox.zenodo.org.') }
  if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || u.search || u.hash || u.username || u.password || text.length > 300) {
    throw new Refusal('The address of the repository is a web address, like https://sandbox.zenodo.org.')
  }
  if (u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) {
    throw new Refusal('The address of the repository must start with https://: the access token is sent with every request.')
  }
  return text
}
const isTestAddress = (url: string) => {
  let host = ''
  try { host = new URL(url).hostname.toLowerCase() } catch { /* none */ }
  return ['localhost', '127.0.0.1', '[::1]'].includes(host) || host.startsWith('sandbox.') || host.includes('.sandbox.') || host.startsWith('test.')
}
const repositoryName = (url: string) => { try { const h = new URL(url).host; return h === 'zenodo.org' ? 'Zenodo' : h === 'sandbox.zenodo.org' ? 'the Zenodo sandbox' : h } catch { return url } }
const unreachable = (url: string) => `The in-browser demo cannot reach ${repositoryName(url)} (${url}): nothing leaves your browser, so no draft, DOI or upload is made. On a real WebDAQ server this sends the deposit to the repository.`

// ── Routes ───────────────────────────────────────────────────────────────────

export default function exports(r: Router, d: Daq) {
  const S = () => state(d)
  const guard = (fn: () => Res): Res => {
    try { return fn() } catch (e) { if (e instanceof Refusal) return fail(e.status, { message: e.message }); throw e }
  }
  const json = (b: unknown): Record<string, any> => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Refusal('The request is a JSON object.')
    return b as Record<string, any>
  }
  const noOtherFolder = (location: unknown) => {
    // An administrator may name a folder of export_locations.json; the demo has none.
    if (location !== undefined && location !== null && location !== '') {
      if (typeof location !== 'string') throw new Refusal('location is the name of one of the folders this installation allows.')
      throw new Refusal(`"${location}" is not a folder this installation allows exports to be written to. They are listed in export_locations.json of the installation directory.`)
    }
  }
  const numbers = (text: string | undefined): number[] => {
    const out: number[] = []
    for (const raw of (text ?? '').split(',')) {
      const piece = raw.trim()
      if (!piece) continue
      const [first, last] = piece.split('-', 2)
      const lo = /^\s*\d+\s*$/.test(first) ? parseInt(first, 10) : NaN
      const hi = last === undefined ? lo : /^\s*\d+\s*$/.test(last) ? parseInt(last, 10) : NaN
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || hi - lo > MAX_RUNS) throw new Refusal('runs is a list of run numbers, like 41,42,50-53.')
      for (let n = lo; n <= hi; n++) out.push(n)
      if (out.length > MAX_RUNS) throw new Refusal('Too many runs in one request.')
    }
    return out
  }

  r.get('/exports/options', () => ok({
    contents: CONTENTS.map(c => ({ ...c })),
    formats: [
      { key: 'zip', label: 'One zip file' },
      { key: 'split', label: 'One zip file per run' },
      { key: 'directory', label: 'A directory on the acquisition computer' },
    ],
    folder: FOLDER, locations: [], keep_days: S().keep_days, reserve_bytes: RESERVE_BYTES, browser_download_max: BROWSER_DOWNLOAD_MAX,
  } satisfies ExportOptions))

  r.put('/exports/settings', req => guard(() => {
    const v = json(req.body).keep_days
    if (!Number.isInteger(v) || v < 1 || v > MAX_KEEP_DAYS) throw new Refusal(`keep_days is a whole number of days, from 1 to ${MAX_KEEP_DAYS}.`)
    S().keep_days = v
    return ok({ keep_days: v })
  }))

  r.post('/exports/estimate', req => guard(() => {
    const b = json(req.body)
    const sel = cleanSelection(b.selection)
    const contents = cleanContents(b.contents)
    noOtherFolder(b.location)
    const p = plan(d, sel, contents)
    const answer: ExportEstimate = {
      runs: p.run_numbers, n_runs: p.run_numbers.length, skipped: p.skipped, description: p.description,
      by_content: p.by_content, left_out: p.left_out, log_entries: p.log_entries,
      total_bytes: p.total_bytes, total_files: p.total_files, ...room(p.total_bytes),
    }
    return ok(answer)
  }))

  r.get('/exports', () => {
    cleanup(d)
    return ok({ exports: S().jobs.map(publicJob), folder: FOLDER, keep_days: S().keep_days })
  })

  r.post('/exports', req => guard(() => {
    const b = json(req.body)
    noOtherFolder(b.location)
    const sel = cleanSelection(b.selection)
    const contents = cleanContents(b.contents)
    const fmt = b.format ?? 'zip'
    if (!['zip', 'directory', 'split'].includes(fmt)) throw new Refusal('format is zip (one archive), split (one archive per run) or directory.')
    const compress = b.compress ?? false
    if (typeof compress !== 'boolean') throw new Refusal('compress is true or false.')
    const p = plan(d, sel, contents)
    cleanup(d)
    const now = d.nowMs()
    const t = new Date(now)
    const id = `${t.getUTCFullYear()}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCDate())}T${pad(t.getUTCHours())}${pad(t.getUTCMinutes())}${pad(t.getUTCSeconds())}Z-${d.newId().slice(0, 6)}`
    // One export at a time, as the server's single worker thread.
    const queueEnd = Math.max(d.simT, ...S().jobs.filter(j => ACTIVE.includes(j.status)).map(j => j.sim.end))
    const start = queueEnd + 0.5
    const job: Job = {
      id, kind: 'export', name: `${slug(EXPERIMENT_TITLE)}-${id.slice(0, 15).toLowerCase()}`, status: 'waiting',
      created: isoNow(now), started: null, finished: null, by: USER,
      selection: sel, contents, format: fmt, compress, location: null, directory: `${FOLDER}/${id}`,
      description: p.description, runs: p.run_numbers, skipped: p.skipped,
      total_bytes: p.total_bytes, total_files: p.total_files, done_bytes: 0, done_files: 0, current: null,
      outputs: [], bytes: null, error: null, verified: null, verifying: null,
      sim: { start, end: start + Math.min(30, 2 + p.total_bytes / WRITE_RATE), verify_end: null },
    }
    S().jobs.unshift(job)
    return ok({ export: publicJob(settle(d, job)) }, 202)
  }))

  r.get('/exports/<identifier>', (_q, p) => guard(() => ok({ export: publicJob(findJob(d, p.identifier)) })))

  r.post('/exports/<identifier>/cancel', (_q, p) => guard(() => {
    const j = findJob(d, p.identifier)
    if (!ACTIVE.includes(j.status)) throw new Refusal('This export is not being written: there is nothing to stop.', 409)
    j.status = 'cancelled'; j.finished = isoNow(d.nowMs()); j.current = null
    return ok({ export: publicJob(j) })
  }))

  r.post('/exports/<identifier>/verify', (_q, p) => guard(() => {
    const j = findJob(d, p.identifier)
    if (j.status !== 'done') throw new Refusal('Only a finished export can be checked.', 409)
    if (j.verifying) throw new Refusal('This export is being checked already.', 409)
    j.verifying = { started: isoNow(d.nowMs()), done_bytes: 0, total_bytes: j.total_bytes }
    j.sim.verify_end = d.simT + 2
    return ok({ export: publicJob(j) }, 202)
  }))

  r.delete('/exports/<identifier>', (_q, p) => guard(() => {
    const j = findJob(d, p.identifier)
    if (ACTIVE.includes(j.status)) throw new Refusal('This export is still being written. Stop it first.', 409)
    if (j.verifying) throw new Refusal('This export is being checked. Wait for the check to finish.', 409)
    S().jobs = S().jobs.filter(x => x !== j)
    cleanup(d)
    return ok({ exports: S().jobs.map(publicJob) })
  }))

  r.get('/exports/<identifier>/download', (req, p) => guard(() => {
    const j = findJob(d, p.identifier)
    if (j.status !== 'done') throw new Refusal('This export is not finished.', 409)
    const part = req.query.part || null
    let chosen = j.outputs[0]
    if (part === null) {
      if (j.outputs.length !== 1) throw new Refusal('This export is several files: say which one (part=…).')
    } else {
      const found = j.outputs.find(o => o.name === part)
      if (!found) throw new Refusal('This export has no file of that name.', 404)
      chosen = found
    }
    if (j.format === 'directory') throw new Refusal(`This export is a directory on the acquisition computer, not a file to download: ${j.directory}/${chosen.name}`)
    const z = zipOf(d, j, chosen.name)
    return blob(z.bytes as unknown as BlobPart, 'application/zip', chosen.name)
  }))

  r.get('/exports/run-table', req => guard(() => {
    const kind = (req.query.format || 'csv').trim().toLowerCase()
    if (!['csv', 'json'].includes(kind)) throw new Refusal('format is csv or json.')
    const ns = numbers(req.query.runs)
    let sel: Selection = { all: true }
    if (ns.length) sel = cleanSelection({ runs: ns })
    else if (req.query.from || req.query.to || req.query.run_type || req.query.flag) {
      sel = cleanSelection({ filter: { from: req.query.from, to: req.query.to, run_types: req.query.run_type ? [req.query.run_type] : [], flags: req.query.flag ? [req.query.flag] : [] } })
    }
    const table = runTable(d, selectRuns(d, sel))
    if (kind === 'json') return blob(JSON.stringify(table.json, null, 2), 'application/json', 'runs.json')
    return blob('﻿' + table.csv, 'text/csv; charset=utf-8', 'runs.csv')
  }))

  r.get('/exports/citation', req => guard(() => {
    const exp = experiment(d)
    const text = req.query.run
    if (text === undefined || text === '') {
      return ok({ citation: `${exp.Title} [Data set]. ${exp.Identifier}`, doi: exp.DOI, identifier: exp.Identifier })
    }
    const ns = numbers(text)
    if (ns.length !== 1) throw new Refusal('run is one run number.')
    const run = selectRuns(d, { runs: ns })[0]
    const id: string | null = (run as any).identifier ?? null
    const doi: string | null = (run as any).doi ?? null
    const year = (run.end_time ?? run.start_time ?? '').slice(0, 4)
    const head = /^\d{4}$/.test(year) ? `(${year}). ` : ''
    const citation = doi
      ? `${head}${exp.Title} [Data set]. https://doi.org/${doi}`
      : `${head}Run ${run.run_number} of ${exp.Title} [Data set].${id ? ` ${id}` : ''}`
    return ok({ citation, doi, identifier: id })
  }))

  // ── The repository ──
  const settings = (): RepositorySettings => {
    const R = S().repository
    return {
      kind: 'invenio_rdm', base_url: R.base_url, community: R.community, default_license: R.default_license,
      test: isTestAddress(R.base_url) || R.test, has_token: Boolean(R.token),
      token_hint: R.token.length >= 12 ? `…${R.token.slice(-4)}` : R.token ? 'set' : '',
      sandbox: SANDBOX, production: PRODUCTION, test_by_address: isTestAddress(R.base_url),
      licenses: LICENSES.map(l => ({ ...l })),
    }
  }
  r.get('/repository', () => ok(settings()))
  r.put('/repository', req => guard(() => {
    const change = req.body
    if (!change || typeof change !== 'object' || Array.isArray(change)) throw new Refusal('The request is a JSON object.')
    const c = change as Record<string, any>
    const R = S().repository
    const next = { ...R }
    if ('base_url' in c) {
      next.base_url = cleanBaseUrl(c.base_url)
      if (next.base_url !== R.base_url && !c.token) next.token = ''
    }
    if ('token' in c && c.token !== null && c.token !== undefined) {
      if (typeof c.token !== 'string' || c.token.length > 500 || /\s/.test(c.token.trim())) throw new Refusal('The access token is one word, as the repository shows it.')
      next.token = c.token.trim()
    }
    if ('community' in c) {
      const community = c.community || ''
      if (typeof community !== 'string' || !/^[A-Za-z0-9_-]{0,100}$/.test(community.trim())) {
        throw new Refusal('The community is its short name on the repository (letters, digits, - and _), as in the address of its page.')
      }
      next.community = community.trim()
    }
    if ('default_license' in c) next.default_license = cleanLicense(c.default_license)
    if ('test' in c) {
      if (typeof c.test !== 'boolean') throw new Refusal('test is true or false.')
      next.test = c.test
    }
    S().repository = next
    return ok(settings())
  }))
  r.post('/repository/test', () => {
    const R = S().repository
    if (!R.token) return ok({ ok: false, base_url: R.base_url, message: 'No access token is set for the repository. An administrator of this experiment enters one under Settings, Data repository.' })
    return ok({ ok: false, base_url: R.base_url, message: unreachable(R.base_url) })
  })

  // ── Deposits ──
  const findDeposit = (id: string): Deposit => {
    if (!DEPOSIT_ID.test(id)) throw new Refusal('That is not the name of a deposit.', 404)
    const found = S().deposits.find(x => x.id === id)
    if (!found) throw new Refusal('This deposit does not exist (any more).', 404)
    return found
  }
  r.get('/deposits', req => guard(() => {
    const run = req.query.run
    if (run !== undefined && run !== '') {
      if (!/^\s*[-+]?\d+\s*$/.test(run)) throw new Refusal('run is a run number.')
      const n = parseInt(run, 10)
      return ok({
        deposits: S().deposits.filter(x => x.runs.includes(n) && x.status !== 'discarded').map(x => ({
          id: x.id, status: x.status, doi: x.doi, html_url: x.html_url, title: x.title, test: x.test, created: x.created,
          published_at: x.published_at, base_url: x.base_url, citation: x.citation,
        })),
      })
    }
    return ok({ deposits: S().deposits })
  }))
  r.post('/deposits/prefill', req => guard(() => {
    const b = json(req.body)
    const sel = cleanSelection(b.selection)
    const contents = cleanContents(b.contents)
    const p = plan(d, sel, contents)
    if (b.version_of) findDeposit(String(b.version_of))
    const runs = p.runs.map(x => x.run)
    const starts = runs.map(x => x.start_time).filter((x): x is string => Boolean(x)).sort()
    const stops = runs.map(x => x.end_time).filter((x): x is string => Boolean(x)).sort()
    const R = settings()
    const today = new Date(d.nowMs())
    const warnings: string[] = []
    if (!R.default_license) warnings.push('No licence is chosen. Without one nobody else may reuse the data.')
    warnings.push('No creators are named in the experiment description.')
    warnings.push('There is no description. Say in a few sentences what was measured and how.')
    // Every demo run is simulated (services/demo.record_is_simulated).
    warnings.push('These runs are simulated (demo or test mode). Only a test repository takes them.')
    if (p.total_bytes > MAX_RECORD_BYTES) warnings.push(`The dataset is about ${humanBytes(p.total_bytes)}. Zenodo takes ${humanBytes(MAX_RECORD_BYTES)} in one record: leave out the raw data or deposit fewer runs at a time.`)
    for (const s of p.skipped) warnings.push(`Run ${s.run_number} is ${s.reason} and is left out.`)
    warnings.push('The in-browser demo cannot reach a repository: you can fill in the form, but no draft is made.')
    const answer: DepositPrefill = {
      form: {
        title: EXPERIMENT_TITLE, description: '', creators: [], keywords: [], license: R.default_license, funding: [],
        publication_date: `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`,
        version: '', publisher: '', related: [],
        collected_from: starts.length ? starts[0].slice(0, 10) : '',
        collected_to: starts.length ? (stops.length ? stops[stops.length - 1] : starts[starts.length - 1]).slice(0, 10) : '',
      },
      runs: p.run_numbers, description: p.description, total_bytes: p.total_bytes, warnings,
      repository: { base_url: R.base_url, test: R.test, community: R.community, has_token: R.has_token },
      relations: { ...RELATIONS }, licenses: LICENSES.map(l => ({ ...l })), version_of: null,
      ...room(p.total_bytes),
    }
    return ok(answer)
  }))
  r.post('/deposits', req => guard(() => {
    const b = json(req.body)
    const sel = cleanSelection(b.selection)
    const contents = cleanContents(b.contents)
    cleanForm(b.form)
    const R = settings()
    const p = plan(d, sel, contents)
    if (!R.test) {
      throw new Refusal(`Run ${p.run_numbers[0]} is simulated (demo or test mode): it is not measured data and is not deposited in a repository that gives real DOIs. Use the sandbox to try a deposit out.`)
    }
    if (b.version_of) {
      const prev = findDeposit(String(b.version_of))
      if (prev.status !== 'published' || !prev.record_id) throw new Refusal('A new version is made of a published deposit.', 409)
    }
    if (!R.has_token) throw new Refusal('No access token is set for the repository. An administrator of this experiment enters one under Settings, Data repository.', 409)
    throw new Refusal(unreachable(R.base_url), 502)
  }))
  r.get('/deposits/<identifier>', (_q, p) => guard(() => ok({ deposit: findDeposit(p.identifier) })))
  for (const action of ['resume', 'stop', 'refresh', 'publish', 'discard']) {
    r.post(`/deposits/<identifier>/${action}`, (_q, p) => guard(() => {
      findDeposit(p.identifier)
      throw new Refusal(unreachable(S().repository.base_url), 502)
    }))
  }
  r.delete('/deposits/<identifier>', (_q, p) => guard(() => {
    const dep = findDeposit(p.identifier)
    if (dep.status === 'published' && !dep.test) throw new Refusal('This deposit is published with a real DOI. It stays on the list.', 409)
    if (dep.status !== 'published' && dep.status !== 'discarded') throw new Refusal('Remove the draft from the repository first ("Discard the draft").', 409)
    S().deposits = S().deposits.filter(x => x !== dep)
    return ok({ deposits: S().deposits })
  }))
}
