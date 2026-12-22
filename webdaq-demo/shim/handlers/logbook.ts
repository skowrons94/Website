// routes/logbook.py (WebDAQ 6.0): the built-in logbook — typed entries, their
// threads, revisions and attachments, the entry types, the timeline that puts the
// entries between the run starts and stops of d.runs, and the export.
// State: d.ext.logbook (plain JSON, saved with the demo's snapshot).
import type { LogEntry, LogbookSettings, LogbookType, LogRevision, TimelineItem, TimelinePage, TimelineRun } from '@webdaq/lib/logbook'
import { zipSync, strToU8 } from 'fflate'
import { ok, fail, type Router, type Res } from '../router'
import { DEMO_NOTICE, type Daq, type RunRecord } from '../../sim/state/daq'

// ── services/logbook_types.py ────────────────────────────────────────────────
export const COLORS = ['slate', 'blue', 'teal', 'green', 'amber', 'orange', 'red', 'purple', 'pink']
const DEFAULT_TYPES: LogbookType[] = [
  { value: 'note', label: 'Note', color: 'slate', trackable: false },
  { value: 'shift_summary', label: 'Shift summary', color: 'blue', trackable: false },
  { value: 'problem', label: 'Problem', color: 'red', trackable: true },
  { value: 'hardware', label: 'Hardware change', color: 'orange', trackable: false },
  { value: 'calibration', label: 'Calibration', color: 'green', trackable: false },
  { value: 'beam_tuning', label: 'Beam tuning', color: 'purple', trackable: false },
  { value: 'todo', label: 'To do', color: 'amber', trackable: true },
]
const TYPE_VALUE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MAX_TYPES = 30
const DEFAULT_MAX_ATTACHMENT_MB = 20
const MAX_ATTACHMENT_MB_LIMIT = 500
// ── services/logbook.py ──────────────────────────────────────────────────────
const MAX_SUBJECT = 200
const MAX_TEXT = 50000
const MAX_TAGS = 10
const MAX_ATTACHMENTS = 20
const DEFAULT_PAGE = 50
const MAX_PAGE = 200
const INLINE_IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TAG = /^[\w .+#-]{1,30}$/
/** The demo's one account: an administrator of the experiment. */
export const USER = 'demo'
const ROLE = 'admin'
const GONE = 'This entry does not exist (any more).'
const PLACEHOLDER = 'The in-browser demo keeps the name of an attached file, not its contents: nothing you attach leaves your browser, and nothing is stored.'

interface Attachment { name: string; size: number | null; type: string | null; added_at: string | null; added_by: string | null }
export interface StoredEntry {
  seq: number
  id: string
  created: string          // iso_utc
  author: string | null
  signed: string | null
  entry_type: string
  type_label: string
  subject: string | null
  text: string | null
  run_number: number | null
  reply_to: string | null
  tags: string[]
  edited: string | null
  edited_by: string | null
  revisions: LogRevision[]
  resolved: string | null
  resolved_by: string | null
  attachments: Attachment[]
  elog_id: number | null
}
export interface LogbookState { v: 1; types: LogbookType[]; max_attachment_mb: number; seq: number; entries: StoredEntry[] }

class Refusal extends Error { constructor(message: string, public status = 400) { super(message) } }

const body = (b: unknown): Record<string, any> | null => (b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, any> : null)
/** iso_utc: 2026-03-14T08:00:00Z */
export const isoUtc = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z')
/** A run's naive local time stamp (isoNaive) as epoch ms. */
export function runMs(naive: string | null | undefined): number | null {
  if (!naive) return null
  const t = Date.parse(naive.replace(/(\.\d{3})\d+/, '$1'))
  return Number.isFinite(t) ? t : null
}
const pad = (n: number) => String(n).padStart(2, '0')
function newUuid(d: Daq): string {
  const h = d.newId() + d.newId() + d.newId() + d.newId()   // 32 hex
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) & 3]}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

// ── State ────────────────────────────────────────────────────────────────────

export function logbookState(d: Daq): LogbookState {
  return (d.ext.logbook ??= seed(d)) as LogbookState
}

function seed(d: Daq): LogbookState {
  const S: LogbookState = { v: 1, types: DEFAULT_TYPES.map(t => ({ ...t })), max_attachment_mb: DEFAULT_MAX_ATTACHMENT_MB, seq: 0, entries: [] }
  const now = d.nowMs()
  const add = (minAgo: number, type: string, subject: string, text: string, tags: string[], extra: Partial<StoredEntry> = {}) => {
    const kind = S.types.find(t => t.value === type)!
    const e: StoredEntry = {
      seq: ++S.seq, id: newUuid(d), created: isoUtc(now - minAgo * 60000), author: USER, signed: null,
      entry_type: kind.value, type_label: kind.label, subject, text, run_number: null, reply_to: null, tags,
      edited: null, edited_by: null, revisions: [], resolved: null, resolved_by: null, attachments: [], elog_id: null, ...extra,
    }
    S.entries.push(e)
    return e
  }
  const sim = `${DEMO_NOTICE} This entry was written for the WebDAQ in-browser demo; nothing here happened in a laboratory.`
  add(300, 'shift_summary', 'Shift summary (simulated demo entry)',
    `${sim}\n\nA typical shift summary: the simulated V1730 was scanned and added, a few test runs with a calibration source were taken, and the beam-current readout was checked. Use "New entry" to write your own, or open a run in the timeline.`,
    ['demo', 'shift'])
  add(240, 'hardware', 'Signal cable of channel 0 replaced (simulated)',
    `${sim}\n\nAn example of a hardware change: the signal cable between the detector and channel 0 of the digitizer was replaced. Entries like this one record what changed in the setup between runs.`,
    ['demo', 'cabling'])
  const problem = add(180, 'problem', 'Baseline drift on channel 0 (simulated)',
    `${sim}\n\nAn example of a problem: the baseline of channel 0 drifted after the cable change. Problems and to-dos can be marked done; the open ones are listed at the top of the logbook.`,
    ['demo', 'baseline'], { resolved: isoUtc(now - 150 * 60000), resolved_by: USER })
  add(150, 'note', '', `${sim}\n\nAnswer to the problem above: the connector was re-seated and the baseline is stable again, so the problem was marked done.`,
    ['demo'], { reply_to: problem.id })
  add(60, 'todo', 'Check the source position before the next run (simulated)',
    `${sim}\n\nAn example of an open to-do. Mark it done with the tick on the entry.`, ['demo'])
  return S
}

// ── Checking what was written ────────────────────────────────────────────────

function cleanText(value: unknown, limit: number, what: string, keepLines = false): string {
  if (value === null || value === undefined) return ''
  if (typeof value !== 'string') throw new Refusal(`${what} is text.`)
  let v = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\0/g, '')
  v = keepLines ? v.trim() : v.split(/\s+/).filter(Boolean).join(' ')
  if (v.length > limit) throw new Refusal(`${what} is at most ${limit} characters.`)
  return v
}

function cleanTags(raw: unknown): string[] {
  if (raw === null || raw === undefined || raw === '') return []
  if (typeof raw === 'string') raw = raw.split(',')
  if (!Array.isArray(raw)) throw new Refusal('The tags are a list of words.')
  const tags: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') throw new Refusal('A tag is a word.')
    const tag = item.split(/\s+/).filter(Boolean).join(' ').toLowerCase()
    if (!tag) continue
    if (!TAG.test(tag)) throw new Refusal(`"${tag.slice(0, 40)}" is not a usable tag: letters, digits, spaces and . + # - _, at most 30 characters.`)
    if (!tags.includes(tag)) tags.push(tag)
  }
  if (tags.length > MAX_TAGS) throw new Refusal(`At most ${MAX_TAGS} tags.`)
  return tags
}

function runNumber(d: Daq, value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'boolean' || (typeof value === 'number' && !Number.isInteger(value))) throw new Refusal('The run is a run number.')
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\s*[-+]?\d+\s*$/.test(value) ? parseInt(value, 10) : NaN
  if (!Number.isFinite(n) || n < 0 || n >= 2 ** 31) throw new Refusal('The run is a run number.')
  if (!d.runs.some(r => r.run_number === n)) throw new Refusal(`Run ${n} is not in the logbook.`)
  return n
}

function pickType(value: unknown, types: LogbookType[]): LogbookType {
  if (value === null || value === undefined || value === '') return types[0]
  const found = typeof value === 'string' ? types.find(t => t.value === value) : undefined
  if (!found) throw new Refusal(`The type is one of: ${types.map(t => t.label).join(', ')}.`)
  return found
}

function cleanTypes(raw: unknown): LogbookType[] {
  if (!Array.isArray(raw)) throw new Refusal('The entry types are a list.')
  if (!raw.length) throw new Refusal('A logbook needs at least one entry type.')
  if (raw.length > MAX_TYPES) throw new Refusal(`At most ${MAX_TYPES} entry types.`)
  const out: LogbookType[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Refusal('An entry type is an object with a value and a label.')
    let label = (item as any).label
    if (label !== null && label !== undefined && typeof label !== 'string') throw new Refusal('The label of an entry type is text.')
    label = String(label ?? '').split(/\s+/).filter(Boolean).join(' ')
    if (label.length > 40) throw new Refusal('The label of an entry type is at most 40 characters.')
    let value = (item as any).value
    if ((value === null || value === undefined || value === '') && label) {
      const v = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32)
      value = TYPE_VALUE.test(v) ? v : ''
    }
    if (typeof value !== 'string' || !TYPE_VALUE.test(value)) {
      throw new Refusal(`${typeof value === 'string' ? `'${value}'` : String(value === undefined || value === null ? 'None' : value)} is not a usable entry type value: lower-case letters, digits, dashes and underscores, at most 32 characters.`)
    }
    if (seen.has(value)) throw new Refusal(`Two entry types share the value "${value}".`)
    seen.add(value)
    const color = (item as any).color ?? 'slate'
    if (!COLORS.includes(color)) throw new Refusal(`The colour of ${value} is one of: ${COLORS.join(', ')}.`)
    const trackable = (item as any).trackable ?? false
    if (typeof trackable !== 'boolean') throw new Refusal(`"trackable" of ${value} is true or false.`)
    out.push({ value, label: label || value, color, trackable })
  }
  return out
}

function cleanMaxMb(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1 || raw > MAX_ATTACHMENT_MB_LIMIT || !Number.isInteger(raw)) {
    throw new Refusal(`The largest attachment is a whole number of megabytes, 1 to ${MAX_ATTACHMENT_MB_LIMIT}.`)
  }
  return raw
}

/** A file name as safe_name() keeps it. */
function safeName(filename: string): string {
  let name = String(filename || '').normalize('NFC').replace(/\\/g, '/').split('/').pop() ?? ''
  name = name.replace(/[<>:"|?*\u0000-\u001f\u007f]/g, '_').replace(/[^\w .()+,=@[\]-]/gu, '_')
  name = name.replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '')
  if (!name || !/\w/.test(name)) name = 'attachment'
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(name)) name = '_' + name
  if (name.length > 100) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 ? name.slice(dot, dot + 20) : ''
    name = (dot > 0 ? name.slice(0, dot) : name).slice(0, 100 - ext.length).replace(/[ .]+$/, '') + ext
  }
  return name
}

// ── Serialising ──────────────────────────────────────────────────────────────

const findType = (S: LogbookState, value: string | null) => S.types.find(t => t.value === value)
const isAuthor = (e: StoredEntry) => Boolean(e.author) && e.author!.toLowerCase() === USER

export function serialise(S: LogbookState, e: StoredEntry, opts: { revisions?: boolean; role?: boolean } = {}): LogEntry {
  const kind = findType(S, e.entry_type)
  const out: LogEntry = {
    id: e.id, created: e.created, author: e.author, signed: e.signed, type: e.entry_type,
    type_label: kind?.label || e.type_label || e.entry_type || '', color: kind?.color ?? 'slate',
    type_exists: Boolean(kind), trackable: Boolean(kind?.trackable),
    subject: e.subject ?? '', text: e.text ?? '', run_number: e.run_number, reply_to: e.reply_to,
    tags: [...e.tags], edited: e.edited, edited_by: e.edited_by, revision_count: e.revisions.length,
    resolved: e.resolved, resolved_by: e.resolved_by,
    attachments: e.attachments.map(a => ({ name: a.name, size: a.size, type: a.type, image: INLINE_IMAGES.includes(a.type ?? ''), added: a.added_at, added_by: a.added_by })),
    elog_id: e.elog_id,
  }
  if (opts.revisions) out.revisions = e.revisions.map(r => ({ ...r, tags: [...r.tags] }))
  if (opts.role !== false) {
    out.can_edit = ROLE === 'admin' || isAuthor(e)
    out.can_delete = ROLE === 'admin'
    out.can_resolve = out.trackable
  }
  return out
}

function revisionOf(e: StoredEntry): LogRevision {
  return { at: e.edited ?? e.created, by: e.edited_by ?? e.author, subject: e.subject ?? '', text: e.text ?? '', entry_type: e.entry_type, type_label: e.type_label, run_number: e.run_number, tags: [...e.tags] }
}

export function timelineRun(r: RunRecord): TimelineRun {
  const s = runMs(r.start_time), e = runMs(r.end_time)
  return {
    run_number: r.run_number, name: r.target_name ?? '', run_type: r.run_type ?? '', run_type_label: r.run_type ?? '',
    username: USER, start: s === null ? null : isoUtc(s), end: e === null ? null : isoUtc(e),
    duration_s: s !== null && e !== null ? Math.round((e - s) / 1000) : null,
    charge: r.accumulated_charge, flag: r.flag || 'unknown', notes: r.notes ?? '',
  }
}

/** The entries about these runs, oldest first, with their revisions (dataset._log_entries). */
export function entriesForRuns(d: Daq, numbers: number[]): LogEntry[] {
  const S = logbookState(d)
  return S.entries.filter(e => e.run_number !== null && numbers.includes(e.run_number))
    .sort((a, b) => a.created.localeCompare(b.created) || a.seq - b.seq).map(e => serialise(S, e, { revisions: true, role: false }))
}

// ── Times, filters and the timeline ──────────────────────────────────────────

/** parse_time: an ISO time with its zone, or a bare date or time read as local time. */
function parseTime(text: unknown, what: string, endOfDay = false): number | null {
  if (text === undefined || text === null || text === '') return null
  const msg = `${what} is a date (2026-03-14) or a time (2026-03-14T08:00:00Z).`
  if (typeof text !== 'string') throw new Refusal(msg)
  const t = text.trim()
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t)
  if (m) {
    const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    if (Number.isNaN(day.getTime()) || day.getDate() !== Number(m[3]) || day.getMonth() !== Number(m[2]) - 1) throw new Refusal(msg)
    if (endOfDay) day.setDate(day.getDate() + 1)
    return day.getTime()
  }
  m = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?([Zz]|[+-]\d{2}:?\d{2})?$/.exec(t)
  if (!m) throw new Refusal(msg)
  const ms = Date.parse(t.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1'))
  if (!Number.isFinite(ms)) throw new Refusal(msg)
  return ms
}

interface Filters { types: string[]; author: string; tag: string; query: string; since: number | null; until: number | null; run: number | null; show: string; open: boolean }

function parseFilters(q: Record<string, string>): Filters {
  const words = (name: string) => (q[name] ?? '').split(',').filter(w => w.trim())
  const norm = (s: string | undefined) => (s ?? '').split(/\s+/).filter(Boolean).join(' ')
  const f: Filters = {
    types: words('type').map(w => w.trim()).slice(0, 30), author: norm(q.author).slice(0, 64),
    tag: norm(q.tag).toLowerCase().slice(0, 30), query: norm(q.q).slice(0, 200),
    since: parseTime(q.from, 'from'), until: parseTime(q.to, 'to', true), run: null,
    show: (q.show ?? 'all').trim().toLowerCase() || 'all', open: ['1', 'true', 'yes'].includes((q.open ?? '').trim().toLowerCase()),
  }
  if (!['all', 'entries', 'runs'].includes(f.show)) throw new Refusal('show is all, entries or runs.')
  const run = (q.run ?? '').trim()
  if (run) {
    if (!/^\d+$/.test(run) || Number(run) >= 2 ** 31) throw new Refusal('run is a run number.')
    f.run = Number(run)
  }
  if (f.since !== null && f.until !== null && f.since > f.until) throw new Refusal('The range ends before it starts.')
  return f
}

const contains = (hay: string | null | undefined, word: string) => (hay ?? '').toLowerCase().includes(word.toLowerCase())

function entryMatches(S: LogbookState, e: StoredEntry, f: Partial<Filters>): boolean {
  const at = Date.parse(e.created)
  if (f.types?.length && !f.types.includes(e.entry_type)) return false
  if (f.author && e.author?.toLowerCase() !== f.author.toLowerCase() && e.signed?.toLowerCase() !== f.author.toLowerCase()) return false
  if (f.tag && !e.tags.includes(f.tag)) return false
  if (f.run !== null && f.run !== undefined && e.run_number !== f.run) return false
  if (f.since !== null && f.since !== undefined && at < f.since) return false
  if (f.until !== null && f.until !== undefined && at >= f.until) return false
  if (f.open && !(findType(S, e.entry_type)?.trackable && e.resolved === null)) return false
  for (const w of (f.query ?? '').split(' ').filter(Boolean)) {
    if (![e.subject, e.text, JSON.stringify(e.tags), e.signed, e.author, e.type_label].some(c => contains(c, w))) return false
  }
  return true
}

function runMatches(r: RunRecord, at: number, f: Partial<Filters>): boolean {
  if (f.author && f.author.toLowerCase() !== USER) return false
  if (f.run !== null && f.run !== undefined && r.run_number !== f.run) return false
  if (f.since !== null && f.since !== undefined && at < f.since) return false
  if (f.until !== null && f.until !== undefined && at >= f.until) return false
  for (const w of (f.query ?? '').split(' ').filter(Boolean)) {
    const hit = [r.notes, r.target_name, r.run_type, USER].some(c => contains(c, w)) || (/^\d+$/.test(w) && r.run_number === Number(w.slice(0, 9)))
    if (!hit) return false
  }
  return true
}

const RANK = { run_start: 0, run_stop: 1, entry: 2 } as const
type Key = [number, number, number]   // (ms, rank, ident)
const cmpKey = (a: Key, b: Key) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

function encodeCursor(k: Key): string {
  return `${new Date(k[0]).toISOString().replace('Z', '').replace(/\.(\d{3})$/, '.$1000')}~${k[1]}~${k[2]}`
}
function parseCursor(text: string | undefined): Key | null {
  if (text === undefined || text === '') return null
  const parts = String(text).split('~')
  const bad = () => new Refusal('The page asked for is not one this logbook handed out.')
  if (parts.length !== 3 || /[zZ]|[+-]\d{2}:?\d{2}$/.test(parts[0]) || !/^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(parts[0])) throw bad()
  const ms = Date.parse(parts[0].replace(/(\.\d{3})\d+/, '$1') + 'Z')
  const rank = Number(parts[1]), ident = Number(parts[2])
  if (!Number.isFinite(ms) || ![0, 1, 2].includes(rank) || !Number.isInteger(ident) || ident < 0) throw bad()
  return [ms, rank, ident]
}
function parseLimit(text: string | undefined): number {
  if (text === undefined || text === '') return DEFAULT_PAGE
  if (!/^\s*[-+]?\d+\s*$/.test(text)) throw new Refusal('limit is a number.')
  return Math.max(1, Math.min(parseInt(text, 10), MAX_PAGE))
}

function timeline(d: Daq, f: Filters, cursor: Key | null, limit: number): TimelinePage {
  const S = logbookState(d)
  const found: { key: Key; item: () => TimelineItem; entry?: StoredEntry }[] = []
  if (f.show !== 'runs') {
    for (const e of S.entries) if (entryMatches(S, e, f)) found.push({ key: [Date.parse(e.created), RANK.entry, e.seq], entry: e, item: () => ({ kind: 'entry', at: e.created, entry: serialise(S, e) }) })
  }
  if (f.show !== 'entries' && !f.types.length && !f.tag && !f.open) {
    for (const r of d.runs) {
      for (const kind of ['run_start', 'run_stop'] as const) {
        const at = runMs(kind === 'run_start' ? r.start_time : r.end_time)
        if (at === null || !runMatches(r, at, f)) continue
        const sec = Math.floor(at / 1000) * 1000
        found.push({ key: [at, RANK[kind], r.run_number], item: () => ({ kind, at: isoUtc(sec), run: timelineRun(r) }) })
      }
    }
  }
  const older = cursor ? found.filter(x => cmpKey(x.key, cursor) < 0) : found
  older.sort((a, b) => cmpKey(b.key, a.key))
  const page = older.slice(0, limit)
  const items = page.map(x => {
    const it = x.item()
    if (it.kind === 'entry' && x.entry) {
      const e = x.entry
      if (!e.reply_to) it.entry.replies = S.entries.filter(o => o.reply_to === e.id).length
      else {
        const p = S.entries.find(o => o.id === e.reply_to)
        it.entry.replies = 0
        it.entry.reply_to_subject = p ? (p.subject || (p.text ?? '').trim().split('\n')[0].slice(0, 80)) : undefined
      }
    }
    return it
  })
  return { items, next: older.length > limit && page.length ? encodeCursor(page[page.length - 1].key) : null }
}

// ── Export ───────────────────────────────────────────────────────────────────

function localStamp(iso: string | null | undefined): string {
  if (!iso) return ''
  const t = new Date(iso)
  if (Number.isNaN(t.getTime())) return iso
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`
}
function durationText(s: number | null): string {
  if (s === null || s < 0) return ''
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60)
  if (h) return `${h} h ${pad(m)} min`
  return m ? `${m} min ${pad(x)} s` : `${x} s`
}
const indented = (text: string) => (text || '').split('\n').map(l => ('    ' + l).replace(/\s+$/, ''))
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export function exportData(d: Daq, since: number | null, until: number | null) {
  const S = logbookState(d)
  const f = { since, until }
  const entries = S.entries.filter(e => entryMatches(S, e, f)).sort((a, b) => a.created.localeCompare(b.created) || a.seq - b.seq)
  const runs = d.runs.filter(r => [r.start_time, r.end_time].some(t => { const ms = runMs(t); return ms !== null && runMatches(r, ms, f) }))
    .sort((a, b) => a.run_number - b.run_number)
  return {
    format: 'webdaq-logbook', version: 1, exported: isoUtc(d.nowMs()), times: 'UTC (ISO 8601)',
    experiment: { Title: 'WebDAQ in-browser demo (simulated data)', Simulated: true, Notice: DEMO_NOTICE },
    range: { from: since === null ? null : isoUtc(since), to: until === null ? null : isoUtc(until) },
    types: S.types.map(t => ({ ...t })),
    entries: entries.map(e => serialise(S, e, { revisions: true, role: false })),
    runs: runs.map(timelineRun),
  }
}

export function exportText(data: ReturnType<typeof exportData>): string {
  const lines = [`# Logbook — ${data.experiment.Title}`, '', `${DEMO_NOTICE} Exported from the WebDAQ in-browser demo.`, '']
  if (data.range.from || data.range.to) lines.push(`From ${localStamp(data.range.from) || 'the beginning'} to ${localStamp(data.range.to) || 'now'}.`)
  const off = -new Date().getTimezoneOffset()
  const zone = `UTC${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  lines.push(`Exported ${localStamp(data.exported)}. ${data.entries.length} entries, ${data.runs.length} runs.`,
    `Times are the local time of the acquisition computer (${zone} when exported); the JSON export has them in UTC.`, '')
  const events: [string, number, string[]][] = []
  for (const e of data.entries) {
    let who = e.signed || e.author || 'unknown'
    if (e.signed && e.author && e.signed !== e.author) who += ` (account ${e.author})`
    let head = `### ${localStamp(e.created).slice(11)}  ${e.type_label}`
    if (e.subject) head += `: ${e.subject}`
    if (e.trackable) head += e.resolved ? '  [done]' : '  [open]'
    const about = [`By ${who}`]
    if (e.run_number !== null) about.push(`run ${e.run_number}`)
    if (e.tags.length) about.push('tags: ' + e.tags.join(', '))
    if (e.reply_to) about.push(`in reply to ${e.reply_to}`)
    const block = [head, about.join(' · '), `Identifier: urn:uuid:${e.id}`]
    if (e.resolved) block.push(`Marked done ${localStamp(e.resolved)} by ${e.resolved_by || 'unknown'}`)
    if (e.edited) block.push(`Edited ${localStamp(e.edited)} by ${e.edited_by || 'unknown'} (${e.revision_count} earlier version(s) in the JSON export)`)
    if (e.attachments.length) block.push('Attachments: ' + e.attachments.map(a => `attachments/${e.id}/${a.name}`).join(', '))
    if (e.text) block.push('', ...indented(e.text))
    events.push([e.created, 2, [...block, '']])
  }
  for (const r of data.runs) {
    const label = `Run ${r.run_number}`
    const name = [r.name, r.run_type_label ? `(${r.run_type_label})` : ''].filter(Boolean).join(' ')
    if (r.start) {
      const block = [`### ${localStamp(r.start).slice(11)}  ${label} started`, [name, r.username ? `by ${r.username}` : ''].filter(Boolean).join(' · ')]
      if (!r.end && r.notes) block.push('Notes:', ...indented(r.notes))
      events.push([r.start, 0, [...block.filter(Boolean), '']])
    }
    if (r.end) {
      const facts = [name, durationText(r.duration_s)]
      if (r.charge !== null) facts.push(`${Number(r.charge.toPrecision(4))} uC`)
      facts.push(`flag: ${r.flag || 'unknown'}`)
      const block = [`### ${localStamp(r.end).slice(11)}  ${label} stopped`, facts.filter(Boolean).join(' · ')]
      if (r.notes) block.push('Notes:', ...indented(r.notes))
      events.push([r.end, 1, [...block, '']])
    }
  }
  events.sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1])
  let day: string | null = null
  for (const [at, , block] of events) {
    const thisDay = localStamp(at).slice(0, 10)
    if (thisDay !== day) {
      day = thisDay
      const t = new Date(at)
      lines.push(`## ${DAYS[t.getDay()]} ${pad(t.getDate())} ${MONTHS[t.getMonth()]} ${t.getFullYear()}`, '')
    }
    lines.push(...block)
  }
  if (!events.length) lines.push('Nothing was written in this range.')
  return lines.join('\n').replace(/\s+$/, '') + '\n'
}

const fileName = (ms: number) => { const t = new Date(ms); return `logbook-${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}` }
const file = (content: BlobPart, type: string, name: string): Res => ({
  status: 200, data: new Blob([content], { type }),
  headers: { 'content-type': type, 'content-disposition': `attachment; filename="${name}"` },
})

// ── The table of runs (services/run_summary.py) ─────────────────────────────

function parseRunList(text: string): number[] {
  const out: number[] = []
  for (const part of text.split(/[,\s]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part)
    if (!m) throw new Refusal(`"${part}" is not a run number or a range (12, 15-18).`)
    const a = Number(m[1]), b = Number(m[2] ?? m[1])
    const lo = Math.min(a, b), hi = Math.max(a, b)
    if (hi > 2 ** 31 - 1) throw new Refusal(`"${part.slice(0, 20)}": a run number is at most ${2 ** 31 - 1}.`)
    if (hi - lo + 1 + out.length > 200) throw new Refusal('At most 200 runs in one table.')
    for (let n = lo; n <= hi; n++) if (!out.includes(n)) out.push(n)
  }
  return out
}

function runSummary(d: Daq, numbers: number[]): { markdown: string; runs: number[]; missing: number[] } {
  const found = numbers.map(n => d.runs.find(x => x.run_number === n)).filter((x): x is RunRecord => !!x)
  const missing = numbers.filter(n => !found.some(x => x.run_number === n))
  if (!found.length) return { markdown: '', runs: [], missing }
  const top = Math.max(0, ...found.map(x => Math.abs(x.accumulated_charge ?? 0)))
  const [unit, scale, digits] = top >= 1e6 ? ['C', 1e-6, 3] as const : top >= 1e3 ? ['mC', 1e-3, 3] as const : ['µC', 1, 2] as const
  const num = (v: number) => { const a = Math.abs(v); return a === 0 ? '0' : a >= 1000 ? v.toFixed(0) : a >= 100 ? v.toFixed(1) : a >= 1 ? v.toFixed(2) : String(Number(v.toPrecision(3))) }
  const time = (s: number) => {
    const t = Math.round(s), h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60)
    return h ? `${h} h ${pad(m)} min` : m ? `${m} min ${pad(t % 60)} s` : `${t} s`
  }
  const params: string[] = [], rois: string[] = []
  const rows = found.map(run => {
    const a = runMs(run.start_time), b = runMs(run.end_time)
    const row: Record<string, string> = {
      Run: String(run.run_number), Start: (run.start_time ?? '').slice(0, 16).replace('T', ' '),
      Duration: a !== null && b !== null ? time((b - a) / 1000) : 'running',
      Type: run.run_type ? run.run_type[0].toUpperCase() + run.run_type.slice(1).replace(/_/g, ' ') : '',
      'Run name': run.target_name ?? '',
      [`Charge (${unit})`]: run.accumulated_charge === null ? '' : (run.accumulated_charge * scale).toFixed(digits),
      Flag: run.flag === 'good' || run.flag === 'bad' ? run.flag : '',
    }
    const recorded = { ...((run as unknown as { parameters?: Record<string, { label?: string; unit?: string; value?: unknown }> }).parameters ?? {}) }
    if (!recorded.terminal_voltage && run.terminal_voltage !== null) recorded.terminal_voltage = { label: 'Terminal voltage', unit: 'kV', value: run.terminal_voltage }
    if (!recorded.probe_voltage && run.probe_voltage !== null) recorded.probe_voltage = { label: 'Probe voltage', unit: 'kV', value: run.probe_voltage }
    for (const [key, e] of Object.entries(recorded)) {
      const header = `${e.label || key}${e.unit ? ` (${e.unit})` : ''}`
      if (!params.includes(header)) params.push(header)
      row[header] = typeof e.value === 'number' ? num(e.value) : e.value === null || e.value === undefined ? '' : String(e.value)
    }
    const h = run.demo.roi_history ? d.roiHistoryShape(run.demo.roi_history, false) as { columns: { label: string }[]; points: (number | null)[][] } : null
    h?.columns.forEach((c, i) => {
      const last = [...h.points].reverse().find(x => x.length > i + 2 && x[i + 2] !== null)
      if (!last) return
      const header = `${c.label} (counts)`
      if (!rois.includes(header)) rois.push(header)
      row[header] = last[i + 2]!.toFixed(0)
    })
    return row
  })
  const heads = ['Run', 'Start', 'Duration', 'Type', 'Run name', ...params, `Charge (${unit})`, ...rois, 'Flag']
    .filter(h => ['Run', 'Start', 'Duration'].includes(h) || rows.some(x => x[h]))
  const cell = (t: string | undefined) => (t ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').trim()
  const numeric = (h: string) => !['Start', 'Duration', 'Type', 'Run name', 'Flag'].includes(h) && rows.every(x => /^-?[\d.]+(e[-+]?\d+)?$/.test(x[h] || '0'))
  return {
    markdown: [`| ${heads.map(cell).join(' | ')} |`, `|${heads.map(h => (numeric(h) ? '---:' : '---')).join('|')}|`,
      ...rows.map(x => `| ${heads.map(h => cell(x[h])).join(' | ')} |`)].join('\n'),
    runs: found.map(x => x.run_number), missing,
  }
}

// ── Routes ───────────────────────────────────────────────────────────────────

export default function logbook(r: Router, d: Daq) {
  const S = () => logbookState(d)
  const get = (id: string) => (UUID.test(id) ? S().entries.find(e => e.id === id) : undefined)
  const guard = (fn: () => Res): Res => {
    try { return fn() } catch (e) { if (e instanceof Refusal) return fail(e.status, { message: e.message }); throw e }
  }
  const typesAnswer = (): LogbookSettings => ({
    types: S().types.map(t => ({ ...t })), max_attachment_mb: S().max_attachment_mb, colors: [...COLORS],
    can_manage: ROLE === 'admin', max_attachment_mb_limit: MAX_ATTACHMENT_MB_LIMIT, max_attachments: MAX_ATTACHMENTS,
  })

  r.get('/logbook/types', () => ok(typesAnswer()))
  r.put('/logbook/types', req => guard(() => {
    const b = body(req.body)
    if (!b || !('types' in b || 'max_attachment_mb' in b)) return fail(400, { message: 'Give types, max_attachment_mb, or both.' })
    const types = b.types === undefined || b.types === null ? null : cleanTypes(b.types)
    const mb = b.max_attachment_mb === undefined || b.max_attachment_mb === null ? null : cleanMaxMb(b.max_attachment_mb)
    if (types) S().types = types
    if (mb !== null) S().max_attachment_mb = mb
    return ok(typesAnswer())
  }))

  // services/run_summary.py: a Markdown table of runs for an entry; the latest run without ?runs.
  r.get('/logbook/run_summary', req => guard(() => {
    const text = (req.query.runs ?? '').trim()
    const latest = d.runs.reduce<number | null>((n, x) => (n === null || x.run_number > n ? x.run_number : n), null)
    return ok(runSummary(d, text ? parseRunList(text) : latest === null ? [] : [latest]))
  }))

  r.get('/logbook/timeline', req => guard(() =>
    ok(timeline(d, parseFilters(req.query), parseCursor(req.query.before), parseLimit(req.query.limit)))))

  r.get('/logbook/open', () => {
    const st = S()
    const entries = st.entries.filter(e => findType(st, e.entry_type)?.trackable && e.resolved === null)
      .sort((a, b) => b.created.localeCompare(a.created) || b.seq - a.seq).slice(0, 100).map(e => serialise(st, e))
    return ok({ entries })
  })

  r.get('/logbook/facets', () => {
    const authors = new Set<string>()
    for (const e of S().entries) { if (e.author) authors.add(e.author); if (e.signed) authors.add(e.signed) }
    if (d.runs.length) authors.add(USER)
    const tags = new Set<string>()
    for (const e of S().entries) e.tags.forEach(t => tags.add(t))
    return ok({ authors: [...authors].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())), tags: [...tags].sort() })
  })

  r.get('/logbook/entries/<identifier>', (_q, p) => {
    const e = get(p.identifier)
    if (!e) return fail(404, { message: GONE })
    const st = S()
    const rootId = e.reply_to ?? e.id
    const root = st.entries.find(x => x.id === rootId)
    const answers = st.entries.filter(x => x.reply_to === rootId).sort((a, b) => a.created.localeCompare(b.created) || a.seq - b.seq)
    const shown = serialise(st, e, { revisions: true })
    shown.thread = [...(root ? [root] : []), ...answers].map(x => serialise(st, x))
    return ok(shown)
  })

  r.post('/logbook/entries', req => guard(() => {
    const b = body(req.body)
    if (!b) return fail(400, { message: 'An entry is a JSON object with a subject or a text.' })
    const st = S()
    const kind = pickType(b.type, st.types)
    const subject = cleanText(b.subject, MAX_SUBJECT, 'The subject')
    const text = cleanText(b.text, MAX_TEXT, 'The text', true)
    if (!subject && !text) throw new Refusal('The entry is empty: give it a subject or a text.')
    const tags = cleanTags(b.tags)
    let run = runNumber(d, b.run_number)
    let replyTo: string | null = null
    if (b.reply_to !== undefined && b.reply_to !== null && b.reply_to !== '') {
      const parent = typeof b.reply_to === 'string' ? get(b.reply_to) : undefined
      if (!parent) throw new Refusal('The entry this one answers does not exist (any more).', 404)
      replyTo = parent.reply_to ?? parent.id
      if (run === null && !('run_number' in b)) run = parent.run_number
    }
    const e: StoredEntry = {
      seq: ++st.seq, id: newUuid(d), created: isoUtc(d.nowMs()), author: USER, signed: cleanText(b.signed, 40, 'The name') || null,
      entry_type: kind.value, type_label: kind.label, subject: subject || null, text: text || null, run_number: run, reply_to: replyTo,
      tags, edited: null, edited_by: null, revisions: [], resolved: null, resolved_by: null, attachments: [], elog_id: null,
    }
    st.entries.push(e)
    return ok(serialise(st, e), 201)
  }))

  r.put('/logbook/entries/<identifier>', (req, p) => guard(() => {
    const e = get(p.identifier)
    if (!e) return fail(404, { message: GONE })
    const b = body(req.body)
    const known = ['type', 'subject', 'text', 'run_number', 'tags']
    if (!b || !known.some(k => k in b)) throw new Refusal('Give what to change: type, subject, text, run_number or tags.')
    const st = S()
    const before = revisionOf(e)
    // Worked out on a copy: nothing of a refused edit stays.
    const next = { ...e, tags: [...e.tags] }
    if ('type' in b) {
      const kind = pickType(b.type, st.types)
      if (kind.value !== next.entry_type) {
        next.entry_type = kind.value; next.type_label = kind.label
        if (!kind.trackable) { next.resolved = null; next.resolved_by = null }
      }
    }
    if ('subject' in b) next.subject = cleanText(b.subject, MAX_SUBJECT, 'The subject') || null
    if ('text' in b) next.text = cleanText(b.text, MAX_TEXT, 'The text', true) || null
    if (!next.subject && !next.text) throw new Refusal('The entry would be empty: give it a subject or a text.')
    if ('run_number' in b) {
      const given = b.run_number
      if (!(Number.isInteger(given) && given === e.run_number)) next.run_number = runNumber(d, given)
    }
    if ('tags' in b) next.tags = cleanTags(b.tags)
    const after = revisionOf(next)
    const changed = (['subject', 'text', 'entry_type', 'run_number'] as const).some(k => before[k] !== after[k]) || JSON.stringify(before.tags) !== JSON.stringify(after.tags)
    if (changed) {
      next.revisions = [...e.revisions, before]
      next.edited = isoUtc(d.nowMs())
      next.edited_by = USER
    }
    Object.assign(e, next)
    return ok(serialise(st, e, { revisions: true }))
  }))

  r.delete('/logbook/entries/<identifier>', (_q, p) => {
    const e = get(p.identifier)
    if (!e) return fail(404, { message: GONE })
    const st = S()
    for (const o of st.entries) if (o.reply_to === e.id) o.reply_to = null
    st.entries = st.entries.filter(o => o !== e)
    return ok({ message: 'Entry deleted.' })
  })

  r.post('/logbook/entries/<identifier>/resolve', (req, p) => guard(() => {
    const e = get(p.identifier)
    if (!e) return fail(404, { message: GONE })
    const resolved = (body(req.body) ?? {}).resolved ?? true
    if (typeof resolved !== 'boolean') throw new Refusal('resolved is true or false.')
    const kind = findType(S(), e.entry_type)
    if (!kind?.trackable) throw new Refusal(`Entries of type ${e.type_label || e.entry_type} are not marked done. (Which types are is chosen under Settings → Logbook entries.)`)
    if (resolved && e.resolved === null) { e.resolved = isoUtc(d.nowMs()); e.resolved_by = USER }
    else if (!resolved) { e.resolved = null; e.resolved_by = null }
    return ok(serialise(S(), e))
  }))

  // Attachments. The demo's axios adapter sends a FormData as {file: "[file <name>]"}
  // (or a list of those, or {name, size, type}): the name is kept, the bytes never are.
  r.post('/logbook/entries/<identifier>/attachments', (req, p) => {
    const e = get(p.identifier)
    if (!e) return fail(404, { message: GONE })
    const raw = (body(req.body) ?? {}).file
    const uploads = (Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw]).map((u: any) => {
      if (typeof u === 'string') return { name: /^\[file (.*)\]$/s.exec(u)?.[1] ?? u, size: null as number | null }
      if (u && typeof u === 'object' && typeof u.name === 'string') return { name: u.name as string, size: typeof u.size === 'number' ? u.size as number : null }
      return null
    }).filter((u): u is { name: string; size: number | null } => u !== null)
    if (!uploads.length) return fail(400, { message: 'Send the file as multipart/form-data, in a field called "file".' })
    const limit = S().max_attachment_mb * 1024 * 1024
    const stored: string[] = [], problems: [number, string][] = []
    for (const u of uploads) {
      let name = safeName(u.name)
      if (e.attachments.length >= MAX_ATTACHMENTS) { problems.push([400, `An entry holds at most ${MAX_ATTACHMENTS} attachments.`]); continue }
      if (u.size !== null && u.size > limit) { problems.push([413, `${name} is larger than the ${limit / 1048576} MB an attachment may be here. (The limit is set under Settings → Logbook entries.)`]); continue }
      if (u.size === 0) { problems.push([400, `${name} is empty.`]); continue }
      const taken = new Set(e.attachments.map(a => a.name.toLowerCase()))
      if (taken.has(name.toLowerCase())) {
        const dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : ''
        for (let n = 2; n < 1000; n++) { const c = `${stem.slice(0, 100 - ext.length - 6)} (${n})${ext}`; if (!taken.has(c.toLowerCase())) { name = c; break } }
      }
      // Kept as what it is in the demo: a note that stands in for the file.
      e.attachments.push({ name, size: PLACEHOLDER.length, type: 'text/plain', added_at: isoUtc(d.nowMs()), added_by: USER })
      stored.push(name)
    }
    if (problems.length && !stored.length) return fail(problems[0][0], { message: problems.map(x => x[1]).join(' ') })
    const answer: Record<string, unknown> = { ...serialise(S(), e), stored }
    if (problems.length) answer.problems = problems.map(x => x[1])
    return ok(answer, 201)
  })
  r.get('/logbook/entries/<identifier>/attachments/<path:name>', (_q, p) => {
    const e = get(p.identifier)
    if (!e) return fail(404, { message: GONE })
    const a = e.attachments.find(x => x.name === p.name)
    if (!a) return fail(404, { message: 'This entry has no such attachment.' })
    return file(`${a.name}\n\n${PLACEHOLDER}\n`, 'text/plain', a.name)
  })
  r.delete('/logbook/entries/<identifier>/attachments/<path:name>', (_q, p) => {
    const e = get(p.identifier)
    if (!e) return fail(404, { message: GONE })
    if (!e.attachments.some(x => x.name === p.name)) return fail(404, { message: 'This entry has no such attachment.' })
    e.attachments = e.attachments.filter(x => x.name !== p.name)
    return ok(serialise(S(), e))
  })

  r.get('/logbook/export', req => guard(() => {
    const kind = (req.query.format || 'text').trim().toLowerCase()
    if (!['text', 'json', 'zip'].includes(kind)) return fail(400, { message: 'format is text, json or zip.' })
    const since = parseTime(req.query.from, 'from'), until = parseTime(req.query.to, 'to', true)
    if (since !== null && until !== null && since > until) throw new Refusal('The range ends before it starts.')
    const data = exportData(d, since, until)
    const name = fileName(d.nowMs())
    if (kind === 'json') return file(JSON.stringify(data, null, 2), 'application/json', `${name}.json`)
    if (kind === 'text') return file(exportText(data), 'text/markdown; charset=utf-8', `${name}.md`)
    const files: Record<string, Uint8Array> = { 'logbook.md': strToU8(exportText(data)), 'logbook.json': strToU8(JSON.stringify(data, null, 2)) }
    for (const e of data.entries) for (const a of e.attachments) files[`attachments/${e.id}/${a.name}`] = strToU8(`${a.name}\n\n${PLACEHOLDER}\n`)
    return file(zipSync(files, { level: 6 }) as unknown as BlobPart, 'application/zip', `${name}.zip`)
  }))

  r.post('/logbook/entries/<identifier>/elog', (_q, p) => {
    const e = get(p.identifier)
    if (!e) return fail(404, { message: GONE })
    if (e.elog_id) return fail(409, { message: `This entry is already in the ELOG, as #${e.elog_id}.` })
    return fail(502, {
      message: d.elog.url
        ? `Could not reach the ELOG logbook at ${d.elog.url}: the in-browser demo has no ELOG server, and nothing leaves your browser.`
        : 'No ELOG logbook is configured. Set its URL in Settings → ELOG. (The demo has no ELOG server.)',
    })
  })
}
