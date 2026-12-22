// WebDAQ 6.0 alarms (routes/notifications.py; services/alarm_rules.py, alarms.py,
// alert_delivery.py, email_notifier.py, webhook_notifier.py): the alarms and their
// states, acknowledge, mute, routing, the rule builder's options and preview, and
// the e-mail and webhook settings. The rules themselves live in d.rules, shared
// with notify-settings.ts. Nothing is ever sent: no message leaves the browser.
import type { Alarm, MuteState, QuietHours, RuleOptions, RuleParams, RulePreview, Severity, SourceSpec, TransportHealth } from '@webdaq/lib/alarm-rules'
import type { AlarmList, AlarmSummary, DeliveryInfo, EmailSettings, TransportRoute, WebhookEndpoint, WebhookSettings } from '@webdaq/lib/api/alarms'
import { ok, fail, type Router } from '../router'
import type { Daq, AlertRuleState } from '../../sim/state/daq'
import { audit, disk, lastBackupAt } from './admin'

export const SEVERITIES: Severity[] = ['info', 'warning', 'critical']
export const TRANSPORTS = ['telegram', 'zulip', 'email', 'webhook']
export const TRANSPORT_LABELS: Record<string, string> = { telegram: 'Telegram', zulip: 'Zulip', email: 'E-mail', webhook: 'Webhook' }
const CONDITIONS = ['above', 'below', 'outside', 'no_data', 'changed', 'equals'] as const
const APPLIES = ['always', 'run', 'no_run', 'run_types'] as const
const ON_CRITICAL = ['none', 'mark_run', 'stop_run'] as const
const RATE_KINDS = ['event_rate', 'pileup_rate', 'lost_rate', 'satu_rate']
const WEBHOOK_FORMATS = ['json', 'slack', 'mattermost', 'teams', 'ntfy']
const SIGNATURE_HEADER = 'X-WebDAQ-Signature'
const STALE_AFTER_S = 300
const NOTHING_LEAVES = 'Nothing was sent: this is the in-browser demo, and no message leaves your browser.'
export const DEFAULT_SEVERITY: Record<string, Severity> = {
  board_failure: 'critical', stalled_buffers: 'critical', beam_current: 'warning', graphite_metric: 'warning', measurement: 'warning',
}

const VALUE_CONDITIONS = ['above', 'below', 'outside', 'changed', 'equals'] as SourceSpec['conditions']
export const SOURCES: Record<string, Omit<SourceSpec, 'key'>> = {
  metric: { label: 'A monitored value', description: 'Any value kept with the rates and trends: a pressure, a temperature, a voltage, a rate.', needs: ['metric'], unit: '', history: true, conditions: [...CONDITIONS] },
  slow_control: { label: 'A slow-control reading', description: 'A pressure, speed or temperature read from a gauge or pump (Slow control page). Nothing is known while the device does not answer.', needs: ['metric'], unit: '', history: true, conditions: [...CONDITIONS] },
  current_monitor: { label: 'Another current monitor', description: 'A labelled current monitor besides the one used for the charge (Settings, Current monitors). Nothing is known while it does not answer.', needs: ['monitor'], unit: 'µA', history: false, conditions: VALUE_CONDITIONS },
  board_rate: { label: 'Counting rate of a board', description: 'The sum over the channels of one board, or of every board.', needs: ['board', 'rate'], unit: 'counts/s', history: false, conditions: VALUE_CONDITIONS },
  channel_rate: { label: 'Counting rate of a channel', description: 'One channel of one board.', needs: ['board', 'channel', 'rate'], unit: 'counts/s', history: false, conditions: VALUE_CONDITIONS },
  beam_current: { label: 'Beam current', description: 'What the current monitor reads.', needs: [], unit: 'µA', history: true, conditions: [...CONDITIONS] },
  run_state: { label: 'Run state', description: 'Whether a run is going.', needs: [], unit: '', history: true, conditions: ['equals'], values: [{ value: 1, label: 'a run is going' }, { value: 0, label: 'no run is going' }] },
  run_duration: { label: 'Length of the current run', description: 'How long the run has been going, in minutes.', needs: [], unit: 'min', history: true, conditions: ['above'] },
  disk_free: { label: 'Free disk space', description: 'Where the data are written, or another folder.', needs: ['measure', 'path'], unit: '%', history: false, conditions: ['below', 'above', 'changed'] },
  since_last_event: { label: 'Time since the last event', description: 'Seconds since any board last read data, during a run.', needs: [], unit: 's', history: false, conditions: ['above'] },
  since_last_backup: { label: 'Time since the last backup', description: 'Hours since the newest backup of this experiment was made.', needs: [], unit: 'h', history: false, conditions: ['above'] },
  board_link: { label: 'Boards not connected', description: 'How many boards are not connected: one board, or all of them.', needs: ['board'], unit: 'board(s)', history: false, conditions: ['above', 'equals'] },
}

export const DEFAULT_PARAMS: RuleParams = {
  source: 'metric', metric: '', monitor: '', device: '', reading: '', board: '', channel: null, rate: 'event_rate', measure: 'percent', path: '',
  condition: 'above', threshold: 0, low: 0, high: 0, no_data_seconds: 300, percent: 20, within_seconds: 60, equals: 0,
  seconds: 60, hysteresis: 0, clear_seconds: 0, applies: 'always', run_types: [], message: '', unit: '', poll_seconds: 10,
}

const TEMPLATES: RuleOptions['templates'] = [
  { key: 'rate_zero', title: 'Rate dropped to zero during a run', description: 'The boards are read but count nothing for a minute.',
    rule: { name: 'No counts', severity: 'critical', repeat_seconds: 900, params: { source: 'board_rate', board: '', rate: 'event_rate', condition: 'below', threshold: 0.5, seconds: 60, hysteresis: 0.5, clear_seconds: 10, applies: 'run', message: 'The total rate is {value} counts/s during run {run}.' } } },
  { key: 'disk_full', title: 'Disk nearly full', description: 'Less than a tenth of the data disk is free.',
    rule: { name: 'Disk nearly full', severity: 'warning', repeat_seconds: 3600, params: { source: 'disk_free', measure: 'percent', condition: 'below', threshold: 10, seconds: 60, hysteresis: 2, applies: 'always', poll_seconds: 60, message: 'Only {value} % of the data disk is free.' } } },
  { key: 'no_beam', title: 'No beam current during a run', description: 'The beam current stays below a small value for two minutes.',
    rule: { name: 'No beam', severity: 'warning', repeat_seconds: 600, params: { source: 'beam_current', condition: 'below', threshold: 0.1, seconds: 120, hysteresis: 0.05, clear_seconds: 10, applies: 'run', message: 'The beam current is {value} µA during run {run}.' } } },
  { key: 'board_disconnected', title: 'Board disconnected', description: 'One or more boards are not connected.',
    rule: { name: 'Board disconnected', severity: 'critical', repeat_seconds: 600, params: { source: 'board_link', board: '', condition: 'above', threshold: 0, seconds: 20, applies: 'always', message: '{value} board(s) are not connected.' } } },
  { key: 'long_run', title: 'Run longer than planned', description: 'A run has been going for more than two hours.',
    rule: { name: 'Long run', severity: 'info', repeat_seconds: 0, params: { source: 'run_duration', condition: 'above', threshold: 120, seconds: 0, applies: 'run', message: 'Run {run} has been going for {value} minutes.' } } },
]

// ── services/alarm_rules.py, ported ────────────────────────────────────────

export class RuleError extends Error {}

const num = (v: unknown, what: string): number => {
  if (typeof v === 'boolean' || v === null || v === undefined || v === '') throw new RuleError(`${what} has to be a number.`)
  const n = Number(v)
  if (!Number.isFinite(n)) throw new RuleError(`${what} has to be a number.`)
  return n
}
const secs = (v: unknown, what: string, min = 0) => {
  const n = num(v, what)
  if (n < min || n > 7 * 86400) throw new RuleError(`${what} is between ${min} seconds and a week.`)
  return Math.trunc(n)
}

/** clean_params(): the settings of a measurement rule, complete and checked. */
export function cleanParams(given: unknown): RuleParams {
  if (given === null || given === undefined) given = {}
  if (typeof given !== 'object' || Array.isArray(given)) throw new RuleError("The rule's settings are an object.")
  const unknown = Object.keys(given as object).filter(k => !(k in DEFAULT_PARAMS))
  if (unknown.length) throw new RuleError(`A rule has no setting called '${unknown[0]}'.`)
  const p: any = { ...DEFAULT_PARAMS, ...(given as object) }
  const spec = SOURCES[p.source]
  if (!spec) throw new RuleError(`Choose what to watch: ${Object.keys(SOURCES).join(', ')}.`)
  if (!CONDITIONS.includes(p.condition)) throw new RuleError(`The condition is one of: ${CONDITIONS.join(', ')}.`)
  if (!spec.conditions.includes(p.condition)) throw new RuleError(`${spec.label} cannot be watched with the condition '${p.condition}'. It takes: ${spec.conditions.join(', ')}.`)
  p.metric = String(p.metric ?? '').trim()
  if (p.source === 'slow_control') {
    // Kept by its ids: a rename changes the stored name, not what the rule watches.
    p.device = String(p.device ?? '').trim().slice(0, 16)
    p.reading = String(p.reading ?? '').trim().slice(0, 32)
    const found = host?.slowControl?.found(p)
    if (found) Object.assign(p, { device: found.device, reading: found.reading, metric: found.metric })
    else if (p.device && p.reading && !p.metric) p.metric = `slowcontrol.${p.device}.${p.reading}`
  } else p.device = p.reading = ''
  if (p.source === 'metric' || p.source === 'slow_control') {
    if (!p.metric) throw new RuleError('Choose the value to watch.')
    if (p.metric.length > 300 || /\s/.test(p.metric)) throw new RuleError('The name of the value cannot contain spaces.')
  } else p.metric = ''
  p.board = spec.needs.includes('board') ? String(p.board ?? '').trim().slice(0, 32) : ''
  if (p.source === 'channel_rate') {
    if (!p.board) throw new RuleError('Choose the board of the channel.')
    const c = p.channel
    if (typeof c !== 'number' || !Number.isInteger(c) || c < 0 || c >= 1024) throw new RuleError('Choose the channel (a whole number, from 0).')
  } else if (p.source === 'current_monitor' && p.channel !== null && p.channel !== undefined) {
    if (typeof p.channel !== 'number' || !Number.isInteger(p.channel) || p.channel < 0 || p.channel >= 16) throw new RuleError('The channel is a whole number from 0, or none for the sum.')
  } else p.channel = null
  p.monitor = p.source === 'current_monitor' ? String(p.monitor ?? '').trim().slice(0, 32) : ''
  if (p.source === 'current_monitor' && !p.monitor) throw new RuleError('Choose the current monitor.')
  if (!RATE_KINDS.includes(p.rate)) throw new RuleError(`The rate is one of: ${RATE_KINDS.join(', ')}.`)
  if (!['percent', 'gigabytes'].includes(p.measure)) throw new RuleError('Free space is measured in: percent, gigabytes.')
  p.path = p.source === 'disk_free' ? String(p.path ?? '').trim().slice(0, 500) : ''
  for (const [k, what] of [['threshold', 'The limit'], ['low', 'The lower limit'], ['high', 'The upper limit'], ['percent', 'The change in percent'], ['equals', 'The value'], ['hysteresis', 'The margin']] as const) p[k] = num(p[k], what)
  if (p.condition === 'outside' && !(p.low < p.high)) throw new RuleError('The lower limit has to be below the upper limit.')
  if (p.condition === 'changed' && p.percent <= 0) throw new RuleError('The change has to be more than 0 percent.')
  if (p.hysteresis < 0) throw new RuleError('The margin cannot be negative.')
  if (p.condition === 'outside' && 2 * p.hysteresis >= p.high - p.low) throw new RuleError('The margin is wider than the band itself: the alarm could never clear.')
  if (['no_data', 'changed', 'equals'].includes(p.condition)) p.hysteresis = 0
  if (spec.values && p.condition === 'equals' && !spec.values.some(v => v.value === p.equals)) throw new RuleError(`${spec.label} is one of: ${spec.values.map(v => v.label).join(', ')}.`)
  p.seconds = secs(p.seconds, 'How long it has to hold')
  p.clear_seconds = secs(p.clear_seconds, 'How long it has to be back')
  p.no_data_seconds = secs(p.no_data_seconds, 'The time without data', 5)
  p.within_seconds = secs(p.within_seconds, 'The time of the change', 5)
  p.poll_seconds = Math.max(2, secs(p.poll_seconds, 'How often it is looked at'))
  if (!APPLIES.includes(p.applies)) throw new RuleError(`When it applies is one of: ${APPLIES.join(', ')}.`)
  let rt = p.run_types ?? []
  if (typeof rt === 'string') rt = [rt]
  if (!Array.isArray(rt) || !rt.every((t: unknown) => typeof t === 'string')) throw new RuleError('The run types are a list of names.')
  p.run_types = [...new Set((rt as string[]).map(t => t.trim().slice(0, 64)).filter(Boolean))].slice(0, 30)
  if (p.applies === 'run_types' && !p.run_types.length) throw new RuleError('Choose at least one run type, or let the rule apply during every run.')
  if (p.applies !== 'run_types') p.run_types = []
  if (typeof (p.message ?? '') !== 'string' || typeof (p.unit ?? '') !== 'string') throw new RuleError('The message and the unit are text.')
  p.message = (p.message ?? '').trim()
  if (p.message.length > 500) throw new RuleError('The message is at most 500 characters.')
  p.unit = (p.unit ?? '').trim().slice(0, 16)
  return p as RuleParams
}

/** The DAQ whose slow control and current monitors name a rule's reading (their families register there). */
let host: Daq | null = null
const unitOf = (p: RuleParams) => p.unit || (p.source === 'slow_control' ? host?.slowControl?.found(p)?.unit ?? '' : p.source === 'disk_free' ? (p.measure === 'percent' ? '%' : 'GB') : SOURCES[p.source]?.unit ?? '')
export function sourceLabel(p: RuleParams): string {
  const rate = ({ event_rate: 'rate', pileup_rate: 'pile-up rate', lost_rate: 'lost rate', satu_rate: 'saturation rate' } as Record<string, string>)[p.rate] ?? 'rate'
  switch (p.source) {
    case 'metric': return p.metric || 'a monitored value'
    case 'slow_control': return host?.slowControl?.found(p)?.label ?? (p.metric || 'a slow-control reading')
    case 'current_monitor': return (host?.monitors?.label(p.monitor ?? '') ?? (p.monitor ? `current monitor ${p.monitor}` : 'a current monitor')) + (p.channel !== null ? ` channel ${p.channel}` : '')
    case 'board_rate': return p.board ? `${rate} of board ${p.board}` : `total ${rate}`
    case 'channel_rate': return `${rate} of board ${p.board} channel ${p.channel}`
    case 'disk_free': return p.path ? `free space on ${p.path}` : 'free disk space'
    case 'board_link': return p.board ? `link of board ${p.board}` : 'boards not connected'
    default: return (SOURCES[p.source]?.label ?? p.source).toLowerCase()
  }
}
const g4 = (v: number) => String(Number(v.toPrecision(4)))
function formatValue(v: unknown, p?: RuleParams): string {
  if (v === null || v === undefined) return 'no value'
  const vals = p ? SOURCES[p.source]?.values : undefined
  const hit = vals?.find(x => x.value === v)
  if (hit) return hit.label
  return typeof v === 'number' ? g4(v) : String(v)
}
function duration(s: number) {
  s = Math.max(0, Math.trunc(s))
  return s < 120 ? `${s} s` : s < 7200 ? `${Math.floor(s / 60)} min` : s < 48 * 3600 ? `${g4(Number((s / 3600).toPrecision(3)))} h` : `${Math.floor(s / 86400)} d`
}
function conditionText(p: RuleParams) {
  const u = unitOf(p)
  const w = (n: number) => `${formatValue(n)}${u ? ' ' + u : ''}`
  switch (p.condition) {
    case 'above': return `above ${w(p.threshold)}`
    case 'below': return `below ${w(p.threshold)}`
    case 'outside': return `outside ${formatValue(p.low)} to ${w(p.high)}`
    case 'no_data': return `without data for ${duration(p.no_data_seconds)}`
    case 'changed': return `changed by more than ${formatValue(p.percent)} % within ${duration(p.within_seconds)}`
    default: return SOURCES[p.source]?.values ? formatValue(p.equals, p) : `equal to ${w(p.equals)}`
  }
}
function alarmLines(p: RuleParams, name: string, severity: Severity, value: unknown, run: number | null, held: number): string[] {
  if (p.message) {
    const f: Record<string, unknown> = {
      value: p.condition !== 'no_data' ? formatValue(value, p) : duration(Number(value) || 0), unit: unitOf(p),
      run: run ?? 'none', name, source: sourceLabel(p), condition: conditionText(p), severity, duration: duration(held),
    }
    return [p.message.replace(/\{(\w+)\}/g, (m, k) => (k in f ? String(f[k]) : m))]
  }
  const u = unitOf(p)
  let label = sourceLabel(p)
  label = label.slice(0, 1).toUpperCase() + label.slice(1)
  const lines = p.condition === 'no_data' ? [`${label} has sent no data for ${duration(Number(value) || 0)}`]
    : SOURCES[p.source]?.values ? [`${label}: ${formatValue(value, p)}`]
      : [`${label} is ${formatValue(value, p)}${u ? ' ' + u : ''}, ${conditionText(p)}`]
  if (p.seconds && held >= 1) lines.push(`It has been so for ${duration(held)}`)
  return lines
}

interface Reading { value: number | null; at: number | null }
interface Ctx { running: boolean; run_type: string | null; run_start: number | null; run_number: number | null }
type RuleSt = Record<string, any>

function applies(p: RuleParams, c: Ctx) {
  if (p.applies === 'run') return c.running
  if (p.applies === 'no_run') return !c.running
  if (p.applies === 'run_types') return c.running && p.run_types.includes(c.run_type ?? '')
  return true
}
function judge(p: RuleParams, v: number, st: RuleSt, now: number): [boolean, boolean] {
  const m = p.hysteresis
  switch (p.condition) {
    case 'above': return [v > p.threshold, v <= p.threshold - m]
    case 'below': return [v < p.threshold, v >= p.threshold + m]
    case 'outside': return [v < p.low || v > p.high, p.low + m <= v && v <= p.high - m]
    case 'equals': { const met = Math.abs(v - p.equals) <= 1e-9 * Math.max(1, Math.abs(p.equals)); return [met, !met] }
    case 'changed': {
      const win: [number, number][] = (st.window ?? []).filter((x: [number, number]) => now - x[0] <= p.within_seconds)
      let largest = 0
      for (const [, e] of win) {
        if (e === v) continue
        if (e === 0) { largest = Infinity; break }
        largest = Math.max(largest, Math.abs(v - e) / Math.abs(e) * 100)
      }
      win.push([now, v])
      st.window = win.slice(-600)
      st.change = Number.isFinite(largest) ? Math.round(largest * 1000) / 1000 : null
      return [largest > p.percent, !(largest > p.percent)]
    }
    default: return [false, true]
  }
}
/** evaluate(): 'fire', 'clear', 'retire' or null; `st` changes in place. */
function evaluate(p: RuleParams, st: RuleSt, reading: Reading | null, now: number, c: Ctx): 'fire' | 'clear' | 'retire' | null {
  if (!applies(p, c)) {
    const was = !!st.latched
    Object.assign(st, { latched: false, since: null, ok_since: null, window: [], last_seen: null, missing_since: null, unmeasured_since: null })
    return was ? 'retire' : null
  }
  if (reading === null) { st.unmeasured_since ??= now; return null }
  let met: boolean, back: boolean
  if (p.condition === 'no_data') {
    if (reading.value !== null && reading.at !== null) { st.last_seen = Math.max(reading.at, st.last_seen ?? reading.at); st.missing_since = null }
    let silent: number
    if (st.last_seen != null) silent = now - st.last_seen
    else { st.missing_since ??= now; silent = now - st.missing_since }
    silent = Math.max(0, silent)
    Object.assign(st, { value: Math.round(silent * 10) / 10, measured_at: now, unmeasured_since: null })
    met = silent >= p.no_data_seconds; back = !met
  } else {
    if (reading.value === null) { st.unmeasured_since ??= now; return null }
    const v = reading.value
    if (Number.isNaN(v)) return null
    Object.assign(st, { value: v, measured_at: now, unmeasured_since: null });
    [met, back] = judge(p, v, st, now)
  }
  if (!st.latched) {
    st.ok_since = null
    if (!met) { st.since = null; return null }
    st.since ??= now
    if (now - st.since >= p.seconds) { st.latched = true; return 'fire' }
    return null
  }
  if (!back) { st.ok_since = null; return null }
  st.ok_since ??= now
  if (now - st.ok_since >= p.clear_seconds) { Object.assign(st, { latched: false, since: null, ok_since: null }); return 'clear' }
  return null
}

// ── state ─────────────────────────────────────────────────────────────────

interface EmailRec { enabled: boolean; host: string; port: number; security: EmailSettings['security']; verify_certificate: boolean; username: string; password: string; sender: string; recipients: Record<Severity, string[]> }
interface EndpointRec { id: string; name: string; url: string; format: string; enabled: boolean; secret_mode: WebhookEndpoint['secret_mode']; header_name: string; secret: string; severities: Severity[] }
interface AlarmsState {
  alarms: Alarm[]
  ruleState: Record<string, RuleSt>
  mute: MuteState | null
  routes: Record<string, TransportRoute>
  logbook: boolean
  health: Record<string, { failures: number; last_error: string; last_failure_at: number | null; last_success_at: number | null; total_failures: number }>
  email: EmailRec
  webhook: { enabled: boolean; endpoints: EndpointRec[] }
}
type Rule = AlertRuleState & { severity?: Severity; repeat_seconds?: number; on_critical?: string; params: any }

const defaultRoute = (): TransportRoute => ({ severities: [...SEVERITIES], quiet: { enabled: false, start: '22:00', end: '07:00', except_critical: true }, max_per_hour: 30 })
const nowS = (d: Daq) => d.nowMs() / 1000

function hex12(d: Daq) {
  let out = ''
  while (out.length < 12) out += d.newId().replace(/[^0-9a-f]/g, '')
  return out.slice(0, 12)
}

function seed(d: Daq): AlarmsState {
  const t = nowS(d)
  const S: AlarmsState = {
    alarms: [], ruleState: {}, mute: null,
    routes: Object.fromEntries(TRANSPORTS.map(n => [n, defaultRoute()])), logbook: true,
    health: {},
    email: { enabled: false, host: '', port: 587, security: 'starttls', verify_certificate: true, username: '', password: '', sender: '', recipients: { info: [], warning: [], critical: [] } },
    webhook: { enabled: false, endpoints: [] },
  }
  S.routes.telegram.severities = ['warning', 'critical']
  // Two rules made with the rule builder, each with its alarm already on: the data disk
  // (simulated, 12 % free) and a backup older than a day (acknowledged by the shift).
  const rules = d.rules as Rule[]
  const diskP = cleanParams({ source: 'disk_free', measure: 'percent', condition: 'below', threshold: 15, seconds: 60, hysteresis: 1, applies: 'always', poll_seconds: 60, message: 'Only {value} % of the data disk is free (simulated disk).' })
  const bkP = cleanParams({ source: 'since_last_backup', condition: 'above', threshold: 24, seconds: 0, applies: 'always', poll_seconds: 60 })
  if (!rules.some(r => r.id === 'demodisk0001')) {
    rules.push({ id: 'demodisk0001', type: 'measurement' as any, name: 'Data disk nearly full (demo)', enabled: true, transports: ['telegram', 'email'], severity: 'warning', repeat_seconds: 3600, on_critical: 'none', params: diskP } as unknown as Rule)
  }
  if (!rules.some(r => r.id === 'demobkup0001')) {
    rules.push({ id: 'demobkup0001', type: 'measurement' as any, name: 'No backup for a day (demo)', enabled: true, transports: ['email'], severity: 'info', repeat_seconds: 0, on_critical: 'none', params: bkP } as unknown as Rule)
  }
  const dk = disk(d)
  const pct = 100 * dk.free / dk.total
  const since = t - 40 * 60
  S.ruleState.demodisk0001 = { latched: true, since, value: pct, measured_at: t }
  const lb = lastBackupAt(d)
  const bkSince = lb === null ? t - 3600 : Math.min(t - 60, lb + 24 * 3600)
  S.ruleState.demobkup0001 = { latched: true, since: bkSince, value: lb === null ? null : (t - lb) / 3600, measured_at: t }
  const base = { value: null, run_number: null, comment: '', cleared_at: null, clear_reason: '', logbook_entry: null, action: '' }
  S.alarms.push(
    { ...base, id: hex12(d), rule_id: 'demodisk0001', rule_type: 'measurement', rule_name: 'Data disk nearly full (demo)', subject: '', severity: 'warning',
      title: 'Data disk nearly full (demo)', lines: alarmLines(diskP, 'Data disk nearly full (demo)', 'warning', pct, null, 2400).concat('No run is going.'), value: pct,
      state: 'active', started_at: since, acknowledged_at: null, acknowledged_by: null, last_notified_at: since, notifications: 1 },
    { ...base, id: hex12(d), rule_id: 'demobkup0001', rule_type: 'measurement', rule_name: 'No backup for a day (demo)', subject: '', severity: 'info',
      title: 'No backup for a day (demo)', lines: alarmLines(bkP, 'No backup for a day (demo)', 'info', S.ruleState.demobkup0001.value, null, t - bkSince).concat('No run is going.'),
      value: S.ruleState.demobkup0001.value, state: 'acknowledged', started_at: bkSince, acknowledged_at: bkSince + 900, acknowledged_by: 'shift',
      comment: 'Seen. The nightly backup runs after this run (demo).', last_notified_at: bkSince, notifications: 1 },
    { ...base, id: hex12(d), rule_id: 'demostal0001', rule_type: 'stalled_buffers', rule_name: 'Board stopped producing data (demo)', subject: 'board 0', severity: 'critical',
      title: 'Board 0 stopped producing data', lines: ['Run 0: no new data blocks for 20 s (simulated fault, before this session).'], value: 20,
      state: 'cleared', started_at: t - 3 * 3600, acknowledged_at: t - 3 * 3600 + 120, acknowledged_by: 'shift', comment: 'Cable reseated (demo).',
      cleared_at: t - 3 * 3600 + 240, clear_reason: 'back to normal', last_notified_at: t - 3 * 3600, notifications: 1 },
  )
  return S
}

/** The alarm state, seeded on first use (also called by notify-settings.ts). */
export function alarmsState(d: Daq): AlarmsState {
  host = d
  return (d.ext.alarms ??= seed(d))
}

// ── what a source reads now ──────────────────────────────────────────────

function context(d: Daq): Ctx {
  const run = d.running ? d.runs.find(r => r.run_number === d.runNumber) : undefined
  return {
    running: d.running, run_type: run?.run_type ?? null, run_number: d.running ? d.runNumber : null,
    run_start: d.running ? nowS(d) - (d.simT - d.runSimStart) : null,
  }
}
function read(d: Daq, p: RuleParams): Reading | null {
  const t = nowS(d)
  const rates = d.rates?.channels ?? []
  const rate = (ch: { [k: string]: number }) => Number(ch[p.rate] ?? 0)
  const boardOk = !p.board || d.boards.some(b => String(b.id) === p.board)
  switch (p.source) {
    case 'slow_control': return d.slowControl?.reading(p) ?? null
    case 'current_monitor': return d.monitors?.reading(p.monitor ?? '', p.channel) ?? null
    case 'metric': {
      const live = p.metric.startsWith('slowcontrol.') ? d.slowControl?.reading(p) : null
      if (live) return live
      const m = d.metrics.get(p.metric)
      if (!m || !m.v.length) return { value: null, at: null }
      const at = m.t[m.t.length - 1]
      return t - at > STALE_AFTER_S ? { value: null, at: null } : { value: m.v[m.v.length - 1], at }
    }
    case 'beam_current': return d.current.connected ? { value: d.current.latest[Math.min(d.current.charge_channel, 3)] ?? 0, at: t } : null
    case 'run_state': return { value: d.running ? 1 : 0, at: t }
    case 'run_duration': return { value: d.running ? (d.simT - d.runSimStart) / 60 : 0, at: t }
    case 'disk_free': { const dk = disk(d); return { value: p.measure === 'percent' ? 100 * dk.free / dk.total : dk.free / 1e9, at: t } }
    case 'since_last_event': return { value: d.running ? Math.max(0, d.simT - d.lastDataT) : 0, at: t }
    case 'since_last_backup': { const lb = lastBackupAt(d); return lb === null ? { value: null, at: null } : { value: (t - lb) / 3600, at: t } }
    case 'board_rate': return boardOk ? { value: d.running ? rates.reduce((s, c) => s + rate(c as any), 0) : 0, at: t } : { value: null, at: null }
    case 'channel_rate': return boardOk ? { value: d.running ? rate((rates[p.channel ?? 0] ?? {}) as any) : 0, at: t } : { value: null, at: null }
    case 'board_link': return { value: Object.keys(d.boardFailures).filter(id => !p.board || id === p.board).length, at: t }
    default: return null
  }
}

// ── keeping the alarms in step with the rules ─────────────────────────────

/** Bring the alarms in step with the rules and the simulated DAQ (also called by notify-settings.ts). */
export function sync(d: Daq) {
  const S = alarmsState(d)
  const t = nowS(d)
  const ctx = context(d)
  const rules = d.rules as Rule[]
  const open = (ruleId: string, subject: string) => S.alarms.find(a => a.rule_id === ruleId && a.subject === subject && a.state !== 'cleared')
  const close = (a: Alarm, reason: string) => { a.state = 'cleared'; a.cleared_at = t; a.clear_reason = reason }
  const runLine = () => (ctx.running ? `During run ${ctx.run_number}.` : 'No run is going.')
  const raise = (rule: Rule, subject: string, title: string, lines: string[], value: number | string | null, start: number) => {
    const severity = rule.severity ?? DEFAULT_SEVERITY[rule.type] ?? 'warning'
    const muted = muteState(d) !== null
    S.alarms.push({
      id: hex12(d), rule_id: rule.id, rule_type: rule.type, rule_name: rule.name, subject, severity, title, lines, value,
      run_number: ctx.run_number, state: 'active', started_at: start, acknowledged_at: null, acknowledged_by: null, comment: '',
      cleared_at: null, clear_reason: '', last_notified_at: muted ? null : start, notifications: muted ? 0 : 1, logbook_entry: null,
      action: rule.on_critical && rule.on_critical !== 'none' && severity === 'critical' ? `${rule.on_critical} (not done: the demo leaves the run alone)` : '',
    })
  }
  for (const rule of rules) {
    if (rule.type !== ('measurement' as string)) {
      // The built-in rules are evaluated by the simulated DAQ itself (d.alertState).
      for (const [k, st] of Object.entries(d.alertState)) {
        if (!k.startsWith(rule.id + ':')) continue
        const subject = k.slice(rule.id.length + 1)
        const a = open(rule.id, subject)
        if (st.latched && !a) {
          const ev = d.events.find(e => e.rule_id === rule.id && e.subject === subject && e.kind === 'alert')
          raise(rule, subject, ev?.title ?? rule.name, ev?.lines.filter(l => !l.startsWith('Not delivered')) ?? [], st.value, st.last_fired ?? t)
        } else if (a) {
          a.value = st.value
          if (!st.latched) close(a, 'back to normal')
        }
      }
      continue
    }
    const st = (S.ruleState[rule.id] ??= {})
    const key = `${rule.id}:`
    let p: RuleParams
    try { p = cleanParams(rule.params) } catch { continue }
    if (!rule.enabled || !d.watching) {
      const a = open(rule.id, '')
      if (a) close(a, rule.enabled ? 'the watcher was stopped' : 'the rule was switched off')
      S.ruleState[rule.id] = {}
      delete d.alertState[key]
      continue
    }
    const verdict = evaluate(p, st, read(d, p), t, ctx)
    const as = (d.alertState[key] ??= { latched: false, value: null, last_fired: null, since: null })
    as.latched = !!st.latched
    as.value = typeof st.value === 'number' ? Math.round(st.value * 1e4) / 1e4 : st.value ?? null
    as.since = st.since ?? null
    const a = open(rule.id, '')
    const severity = rule.severity ?? 'warning'
    if (verdict === 'fire' || (st.latched && !a)) {
      const held = t - (st.since ?? t)
      const lines = alarmLines(p, rule.name, severity, st.value, ctx.run_number, held).concat(runLine())
      if (!a) {
        raise(rule, '', rule.name, lines, as.value, t)
        as.last_fired = Math.round(t)
        const deliveries: Record<string, boolean> = {}
        for (const tr of rule.transports) deliveries[tr] = false
        d.logEvent({ kind: 'alert', title: rule.name, lines: [...lines, 'Not delivered: the demo never sends messages (nothing leaves your browser).'], rule_id: rule.id, rule_type: 'measurement', subject: '', deliveries })
      }
    } else if (a) {
      a.value = as.value
      if (verdict === 'clear' || verdict === 'retire' || !st.latched) {
        close(a, verdict === 'retire' ? 'the rule no longer applies' : 'back to normal')
        if (d.notifyRecovery && verdict === 'clear') {
          const deliveries: Record<string, boolean> = {}
          for (const tr of rule.transports) deliveries[tr] = false
          d.logEvent({ kind: 'recovery', title: `${rule.name}: back to normal`, lines: [`${sourceLabel(p).replace(/^./, c => c.toUpperCase())} is back in range.`], rule_id: rule.id, rule_type: 'measurement', subject: '', deliveries })
        }
      }
    }
  }
  // Alarms of rules that are gone end with them.
  for (const a of S.alarms) if (a.state !== 'cleared' && !rules.some(r => r.id === a.rule_id)) close(a, 'the rule was deleted')
  if (S.alarms.length > 400) {
    const keep = S.alarms.filter(a => a.state !== 'cleared')
    const hist = S.alarms.filter(a => a.state === 'cleared').sort((x, y) => (y.cleared_at ?? 0) - (x.cleared_at ?? 0)).slice(0, 300)
    S.alarms = [...keep, ...hist]
  }
}

/** DELETE /notifications/events also removes the alarms that are over (v6): returns how many. */
export function clearAlarmHistory(d: Daq): number {
  const S = alarmsState(d)
  const before = S.alarms.length
  S.alarms = S.alarms.filter(a => a.state !== 'cleared')
  return before - S.alarms.length
}

function muteState(d: Daq): MuteState | null {
  const S = alarmsState(d)
  const m = S.mute
  if (!m) return null
  const over = m.until !== null ? nowS(d) >= m.until
    : m.until_run_end ? !d.running || (m.run_number !== null && d.runNumber !== m.run_number) : false
  if (over) { S.mute = null; return null }
  return { ...m }
}

// ── transports (shared with notify-settings.ts) ───────────────────────────

export function emailSettings(d: Daq): EmailSettings {
  const e = alarmsState(d).email
  return {
    enabled: e.enabled, host: e.host, port: e.port, security: e.security, verify_certificate: e.verify_certificate,
    username: e.username, password: e.password ? '********' : '', sender: e.sender,
    recipients: { info: [...e.recipients.info], warning: [...e.recipients.warning], critical: [...e.recipients.critical] },
    configured: !!(e.host && e.sender && Object.values(e.recipients).some(x => x.length)),
  }
}
export function webhookSettings(d: Daq, withAddresses = true): WebhookSettings {
  const w = alarmsState(d).webhook
  return {
    enabled: w.enabled, configured: w.endpoints.some(e => e.enabled),
    endpoints: w.endpoints.map(({ secret, ...e }) => ({
      ...e, secret_set: !!secret, url_hidden: !withAddresses,
      url: withAddresses ? e.url : e.url.replace(/^(\w+:\/\/[^/]+).*$/, '$1/…'),
    })),
  }
}
/** How an attempt went (a test send too): the Alerts page shows a transport that keeps failing. */
export function noteDelivery(d: Daq, name: string, success: boolean, error = '') {
  const h = (alarmsState(d).health[name] ??= { failures: 0, last_error: '', last_failure_at: null, last_success_at: null, total_failures: 0 })
  const t = nowS(d)
  if (success) Object.assign(h, { failures: 0, last_error: '', last_success_at: t })
  else { h.failures++; h.total_failures++; h.last_error = error || 'the message was not delivered'; h.last_failure_at = t }
}
/** The demo never delivers: no transport is ready, whatever its settings. */
export const readyTransports = (): Record<string, boolean> => Object.fromEntries(TRANSPORTS.map(n => [n, false]))
export const NOT_SENT = { success: false, message: NOTHING_LEAVES }

function health(d: Daq): Record<string, TransportHealth> {
  const S = alarmsState(d)
  const t = nowS(d)
  const out: Record<string, TransportHealth> = {}
  for (const n of TRANSPORTS) {
    const h = S.health[n] ?? { failures: 0, last_error: '', last_failure_at: null, last_success_at: null, total_failures: 0 }
    // What would have gone out in the last hour stays here: nothing is sent.
    const held = S.alarms.filter(a => a.last_notified_at !== null && t - a.last_notified_at < 3600 && (d.rules as Rule[]).find(r => r.id === a.rule_id)?.transports.includes(n)).length
    out[n] = { ...h, failing: h.failures >= 3, sent_last_hour: 0, suppressed: held, waiting: 0 }
  }
  return out
}

const body = (b: unknown): Record<string, any> => (b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, any> : {})
const refuse = (message: string, status = 400) => fail(status, { message, error: message })
const ADDRESS = /^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/

function cleanAddresses(v: unknown, what: string): string[] {
  let list = v
  if (typeof list === 'string') list = list.split(/[,;\s]+/)
  if (!Array.isArray(list) || !list.every(x => typeof x === 'string')) throw new RuleError(`${what} are a list of e-mail addresses.`)
  const out = [...new Set((list as string[]).map(x => x.trim()).filter(Boolean))]
  const bad = out.find(x => !ADDRESS.test(x))
  if (bad) throw new RuleError(`${bad} is not an e-mail address.`)
  if (out.length > 50) throw new RuleError(`${what}: at most 50 addresses.`)
  return out
}

// ── the routes ─────────────────────────────────────────────────────────────

export default function alarms(r: Router, d: Daq) {
  host = d
  const S = () => alarmsState(d)
  const active = () => { sync(d); return S().alarms.filter(a => a.state !== 'cleared').sort((a, b) => b.started_at - a.started_at).map(a => ({ ...a })) }
  const history = (n: number) => S().alarms.filter(a => a.state === 'cleared').sort((a, b) => (b.cleared_at ?? 0) - (a.cleared_at ?? 0)).slice(0, n).map(a => ({ ...a }))

  r.get('/notifications/alarms', req => {
    const limit = Number(req.query.limit ?? 100)
    if (!Number.isFinite(limit)) return refuse('limit has to be a number')
    const list: AlarmList = {
      active: active(), history: history(Math.max(1, Math.min(300, Math.trunc(limit)))),
      mute: muteState(d), health: health(d), ready: readyTransports(), labels: TRANSPORT_LABELS, failure_threshold: 3, watching: d.watching,
    }
    return ok(list)
  })
  r.get('/notifications/alarms/summary', () => {
    const a = active()
    const counts = Object.fromEntries(SEVERITIES.map(s => [s, a.filter(x => x.severity === s).length])) as Record<Severity, number>
    const h = health(d)
    const summary: AlarmSummary = {
      active: a, counts, unacknowledged: a.filter(x => x.state === 'active').length, mute: muteState(d),
      failing_transports: Object.entries(h).filter(([, x]) => x.failing).map(([n]) => n),
    }
    return ok(summary)
  })
  r.post('/notifications/alarms/<alarm_id>/acknowledge', (req, p) => {
    let comment = body(req.body).comment ?? ''
    if (typeof comment !== 'string') return refuse('The comment is text.')
    comment = comment.split(/\s+/).filter(Boolean).join(' ')
    if (comment.length > 500) return refuse('The comment is at most 500 characters.')
    sync(d)
    const a = S().alarms.find(x => x.id === p.alarm_id && x.state !== 'cleared')
    if (!a) return refuse('This alarm is not active any more.', 404)
    if (a.state === 'active') {
      a.state = 'acknowledged'
      a.acknowledged_at = nowS(d)
      a.acknowledged_by = 'demo'
    }
    if (comment) a.comment = comment
    audit(d, { action: 'notifications.acknowledge_alarm', kind: 'settings', summary: `Acknowledged the alarm "${a.title}"`, method: 'POST', path: `/notifications/alarms/${a.id}/acknowledge`, details: comment ? { comment } : {} })
    return ok({ message: 'Alarm acknowledged', alarm: { ...a } })
  })
  r.post('/notifications/mute', req => {
    const b = body(req.body)
    const untilRunEnd = b.until_run_end ?? false
    if (typeof untilRunEnd !== 'boolean') return refuse('"until_run_end" is true or false.')
    const reason = b.reason ?? ''
    if (typeof reason !== 'string') return refuse('The reason is text.')
    const t = nowS(d)
    let until: number | null = null
    if (untilRunEnd) {
      if (!d.running) return refuse('No run is going, so there is no run to wait for. Mute for a time instead.')
    } else {
      const m = b.minutes
      if (typeof m !== 'number' || !(m >= 1 && m <= 7 * 24 * 60)) return refuse('Mute for a number of minutes (at most a week), or until the run ends.')
      until = t + m * 60
    }
    const mute: MuteState = { by: 'demo', at: t, until, until_run_end: untilRunEnd, run_number: untilRunEnd ? d.runNumber : null, reason: reason.split(/\s+/).filter(Boolean).join(' ').slice(0, 200) }
    S().mute = mute
    audit(d, { action: 'notifications.mute_alarms', kind: 'settings', summary: untilRunEnd ? 'Muted the alarm messages until the run ends' : `Muted the alarm messages for ${b.minutes} min`, method: 'POST', path: '/notifications/mute' })
    return ok({ message: 'Alarm messages muted', mute: { ...mute } })
  })
  r.post('/notifications/unmute', () => {
    if (S().mute) audit(d, { action: 'notifications.unmute_alarms', kind: 'settings', summary: 'Unmuted the alarm messages', method: 'POST', path: '/notifications/unmute' })
    S().mute = null
    return ok({ message: 'Alarm messages are sent again', mute: null })
  })

  const routing = (): DeliveryInfo['routing'] => ({
    transports: Object.fromEntries(TRANSPORTS.map(n => [n, JSON.parse(JSON.stringify(S().routes[n] ?? defaultRoute()))])),
    logbook: S().logbook, failure_threshold: 3,
  })
  r.get('/notifications/delivery', () => {
    const info: DeliveryInfo = {
      routing: routing(), health: health(d), ready: readyTransports(), mute: muteState(d), labels: TRANSPORT_LABELS,
      webhook_formats: WEBHOOK_FORMATS, signature_header: SIGNATURE_HEADER,
    }
    return ok(info)
  })
  r.post('/notifications/routing', req => {
    const b = body(req.body)
    const clock = (v: unknown, what: string) => {
      const m = /^\s*(\d{1,2}):(\d{1,2})\s*$/.exec(String(v))
      if (!m || +m[1] > 23 || +m[2] > 59) throw new RuleError(`${what} is a time of day, like 22:00.`)
      return `${m[1].padStart(2, '0')}:${m[2].padStart(2, '0')}`
    }
    try {
      const routes = JSON.parse(JSON.stringify(S().routes)) as Record<string, TransportRoute>
      if (b.transports !== undefined && b.transports !== null) {
        if (typeof b.transports !== 'object' || Array.isArray(b.transports)) throw new RuleError('The routing is given per transport.')
        for (const [name, raw] of Object.entries(b.transports as Record<string, any>)) {
          if (!TRANSPORTS.includes(name)) throw new RuleError(`Unknown transport '${name.slice(0, 40)}'. Known: ${TRANSPORTS.join(', ')}.`)
          if (raw === null || raw === undefined) continue
          if (typeof raw !== 'object' || Array.isArray(raw)) throw new RuleError('The routing of a transport is an object.')
          const route = routes[name] ?? defaultRoute()
          if ('severities' in raw) {
            if (!Array.isArray(raw.severities) || raw.severities.some((s: unknown) => !SEVERITIES.includes(s as Severity))) throw new RuleError(`The severities are a list of: ${SEVERITIES.join(', ')}.`)
            route.severities = SEVERITIES.filter(s => raw.severities.includes(s))
          }
          if ('quiet' in raw) {
            const q = raw.quiet
            if (!q || typeof q !== 'object' || Array.isArray(q)) throw new RuleError('The quiet hours are an object with a start and an end.')
            const merged: QuietHours = { ...route.quiet, ...Object.fromEntries(['enabled', 'start', 'end', 'except_critical'].filter(k => k in q).map(k => [k, q[k]])) } as QuietHours
            route.quiet = { enabled: !!merged.enabled, start: clock(merged.start, 'The start of the quiet hours'), end: clock(merged.end, 'The end of the quiet hours'), except_critical: !!merged.except_critical }
          }
          if ('max_per_hour' in raw) {
            const v = raw.max_per_hour
            if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1000) throw new RuleError('The most messages per hour is a whole number, 1 to 1000.')
            route.max_per_hour = v
          }
          routes[name] = route
        }
      }
      if (b.logbook !== undefined && b.logbook !== null && typeof b.logbook !== 'boolean') throw new RuleError('"logbook" is true or false.')
      S().routes = routes
      if (typeof b.logbook === 'boolean') S().logbook = b.logbook
    } catch (e) {
      if (e instanceof RuleError) return refuse(e.message)
      throw e
    }
    audit(d, { action: 'notifications.set_routing', kind: 'settings', summary: 'Changed where the alarm messages go', method: 'POST', path: '/notifications/routing' })
    return ok({ message: 'Routing updated', routing: routing() })
  })

  r.get('/notifications/rules/options', () => {
    const run_types = [...new Set(d.runs.map(x => x.run_type).filter((x): x is string => !!x))]
    for (const v of ['physics', 'background', 'calibration']) if (!run_types.includes(v)) run_types.push(v)
    const options: RuleOptions = {
      sources: Object.entries(SOURCES).map(([key, s]) => ({ ...s, key: key as SourceSpec['key'] })),
      conditions: [...CONDITIONS], severities: SEVERITIES, applies: [...APPLIES], on_critical: [...ON_CRITICAL], rates: RATE_KINDS,
      transports: TRANSPORTS.map(key => ({ key, label: TRANSPORT_LABELS[key] })),
      defaults: { ...DEFAULT_PARAMS, run_types: [] },
      message_fields: [['value', 'the value now'], ['unit', 'its unit'], ['run', 'the run number'], ['name', "the rule's name"], ['source', 'what is watched'],
        ['condition', 'the condition'], ['severity', 'info, warning or critical'], ['duration', 'for how long it has held']].map(([key, meaning]) => ({ key, meaning })),
      templates: TEMPLATES,
      boards: d.boards.map(b => ({ id: String(b.id), name: b.name, channels: b.chan })),
      run_types: run_types.map(v => ({ value: v, label: v.slice(0, 1).toUpperCase() + v.slice(1) })),
    }
    return ok(options)
  })

  r.post('/notifications/rules/preview', req => {
    const raw = req.body ?? {}
    if (typeof raw !== 'object' || Array.isArray(raw)) return fail(400, { error: 'Expected the rule as a JSON object' })
    const b = { ...(raw as Record<string, any>) }
    if (b.params != null && (typeof b.params !== 'object' || Array.isArray(b.params))) return fail(400, { error: "'params' has to be a JSON object" })
    if (b.transports != null && !Array.isArray(b.transports) && typeof b.transports !== 'string') return fail(400, { error: "'transports' has to be a list" })
    const hours = b.hours ?? 24
    delete b.hours
    if (typeof hours !== 'number' || !(hours >= 1 && hours <= 168)) return refuse('"hours" is a number between 1 and 168.')
    if ((b.type ?? '') !== 'measurement') {
      if (!['board_failure', 'stalled_buffers', 'beam_current', 'graphite_metric'].includes(b.type)) return refuse(`Unknown alert type '${b.type ?? ''}'.`)
      return ok({ available: false, reason: 'Only rules made with the rule builder can be tried on the past.' } as RulePreview)
    }
    let p: RuleParams
    try { p = cleanParams(b.params) } catch (e) {
      if (e instanceof RuleError) return refuse(e.message)
      throw e
    }
    const end = nowS(d)
    const start = end - hours * 3600
    // The runs of the period, from the simulated run records.
    const runs = d.runs.filter(x => x.demo).map(x => ({
      start: d.runWallAt(x, x.demo.sim_start_s) / 1000,
      end: x.demo.sim_end_s === null ? (d.running && x.run_number === d.runNumber ? null : end) : d.runWallAt(x, x.demo.sim_end_s) / 1000,
      run_number: x.run_number, run_type: x.run_type,
    }))
    let points: [number, number][] = []
    const own = p.source === 'run_state' || p.source === 'run_duration'
    if (!own) {
      if (!SOURCES[p.source].history) {
        return ok({ available: false, reason: 'No history is kept for this, so the rule cannot be tried on the past. It will be watched from the moment you save it.' } as RulePreview)
      }
      const m = d.metrics.get(p.source === 'beam_current' ? 'demo.beam.current' : p.metric)
      if (m) for (let i = 0; i < m.t.length; i++) if (m.t[i] >= start && m.t[i] <= end) points.push([m.t[i], m.v[i]])
      points.sort((x, y) => x[0] - y[0])
    }
    const ctxAt = (t: number): Ctx => {
      for (const x of runs) if (x.start <= t && (x.end === null || t < x.end)) return { running: true, run_number: x.run_number, run_type: x.run_type, run_start: x.start }
      return { running: false, run_number: null, run_type: null, run_start: null }
    }
    const hold = Math.max(1, p.seconds || 0, p.clear_seconds || 0)
    let step = Math.min(60, Math.max(5, hold / 2))
    if (p.condition === 'no_data') step = Math.min(step, Math.max(5, p.no_data_seconds / 4))
    step = Math.max(step, (end - start) / 20000)
    const moments = new Set(points.map(x => x[0]))
    for (let t = start; t <= end; t += step) moments.add(t)
    const st: RuleSt = {}
    const episodes: NonNullable<RulePreview['episodes']> = []
    let i = -1
    for (const t of [...moments].sort((x, y) => x - y)) {
      while (i + 1 < points.length && points[i + 1][0] <= t) i++
      const c = ctxAt(t)
      const reading: Reading = p.source === 'run_state' ? { value: c.running ? 1 : 0, at: t }
        : p.source === 'run_duration' ? { value: c.running ? (t - c.run_start!) / 60 : 0, at: t }
          : i >= 0 && t - points[i][0] <= STALE_AFTER_S ? { value: points[i][1], at: points[i][0] } : { value: null, at: null }
      const v = evaluate(p, st, reading, t, c)
      if (v === 'fire') episodes.push({ start: t, end: null, value: st.value ?? null })
      else if ((v === 'clear' || v === 'retire') && episodes.length && episodes[episodes.length - 1].end === null) episodes[episodes.length - 1].end = t
    }
    const result: RulePreview & { from: number; until: number } = {
      available: true, fired: episodes.length, episodes: episodes.slice(-50), points: own ? null : points.length,
      active_at_end: episodes.length > 0 && episodes[episodes.length - 1].end === null, hours, from: start, until: end,
    }
    return ok(result)
  })

  r.post('/notifications/transports/email', req => {
    const b = body(req.body)
    const e = { ...alarmsState(d).email, recipients: { ...alarmsState(d).email.recipients } }
    try {
      if (b.enabled !== undefined && b.enabled !== null) e.enabled = !!b.enabled
      if (b.host !== undefined && b.host !== null) {
        const h = String(b.host).trim()
        if (h.length > 253 || /[\s/@]/.test(h)) throw new RuleError('The mail server is a name or an address, like smtp.example.org.')
        e.host = h
      }
      if (b.security !== undefined && b.security !== null) {
        if (!['starttls', 'ssl', 'none'].includes(b.security)) throw new RuleError('The protection is one of: starttls, ssl, none.')
        e.security = b.security
      }
      if (b.port !== undefined && b.port !== null && b.port !== '') {
        const n = typeof b.port === 'boolean' ? NaN : Number(b.port)
        if (!Number.isInteger(n) || n < 1 || n > 65535) throw new RuleError('The port is a number between 1 and 65535.')
        e.port = n
      } else if (b.security != null && b.port === '') e.port = ({ starttls: 587, ssl: 465, none: 25 } as const)[e.security]
      if (b.verify_certificate !== undefined && b.verify_certificate !== null) e.verify_certificate = !!b.verify_certificate
      if (b.username !== undefined && b.username !== null) e.username = String(b.username).trim().slice(0, 200)
      if (b.clear_password) e.password = ''
      else if (b.password) e.password = String(b.password)
      if (b.sender !== undefined && b.sender !== null) {
        const s = String(b.sender).trim()
        if (s && !ADDRESS.test(s)) throw new RuleError('The sender is one e-mail address, like daq@example.org.')
        e.sender = s
      }
      if (b.recipients !== undefined && b.recipients !== null) {
        if (typeof b.recipients !== 'object' || Array.isArray(b.recipients)) throw new RuleError('The recipients are given per severity.')
        for (const s of SEVERITIES) if (s in b.recipients) e.recipients[s] = cleanAddresses(b.recipients[s], `The recipients of ${s} alarms`)
      }
    } catch (err) {
      if (err instanceof RuleError) return refuse(err.message)
      throw err
    }
    alarmsState(d).email = e
    return ok({ message: 'E-mail settings updated', settings: emailSettings(d) })
  })
  r.post('/notifications/transports/webhook', req => {
    const b = body(req.body)
    const w = alarmsState(d).webhook
    let endpoints = w.endpoints
    try {
      if (b.endpoints !== undefined && b.endpoints !== null) {
        if (!Array.isArray(b.endpoints)) throw new RuleError('The webhooks are a list.')
        if (b.endpoints.length > 8) throw new RuleError('At most 8 webhooks.')
        const stored = Object.fromEntries(w.endpoints.map(x => [x.id, x]))
        endpoints = b.endpoints.map((raw: any): EndpointRec => {
          if (!raw || typeof raw !== 'object') throw new RuleError('A webhook is an object with an address.')
          let id = String(raw.id ?? '')
          const before = stored[id]
          if (!/^[0-9a-f]{8,32}$/.test(id)) id = hex12(d)
          let url: string
          if (before && raw.url_hidden) url = before.url
          else {
            url = String(raw.url ?? '').trim()
            let parsed: URL | null = null
            try { parsed = new URL(url) } catch { parsed = null }
            if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) throw new RuleError('The address of a webhook starts with https:// (or http://) and names a server.')
          }
          const format = raw.format ?? 'json'
          if (!WEBHOOK_FORMATS.includes(format)) throw new RuleError(`The format is one of: ${WEBHOOK_FORMATS.join(', ')}.`)
          const mode = raw.secret_mode ?? 'none'
          if (!['none', 'header', 'hmac'].includes(mode)) throw new RuleError('The secret is used as one of: none, header, hmac.')
          const header = String(raw.header_name || 'Authorization').trim()
          if (!/^[A-Za-z0-9-]{1,64}$/.test(header) || ['content-type', 'content-length', 'host'].includes(header.toLowerCase())) throw new RuleError(`"${header.slice(0, 40)}" cannot be used as the name of the secret header.`)
          let secret = before?.secret ?? ''
          if (raw.clear_secret) secret = ''
          else if (raw.secret) {
            secret = String(raw.secret)
            if (secret.length > 1000 || /[^\x20-\x7e]/.test(secret)) throw new RuleError('The secret is at most 1000 plain characters, without line breaks.')
          }
          if (mode !== 'none' && !secret) throw new RuleError('Give the secret, or choose "no secret".')
          const sev = raw.severities ?? [...SEVERITIES]
          if (!Array.isArray(sev) || sev.some((s: unknown) => !SEVERITIES.includes(s as Severity))) throw new RuleError(`The severities are a list of: ${SEVERITIES.join(', ')}.`)
          const name = String(raw.name ?? '').split(/\s+/).filter(Boolean).join(' ').slice(0, 60)
          return { id, name: name || new URL(url).hostname || 'Webhook', url, format, enabled: raw.enabled !== false, secret_mode: mode, header_name: header, secret, severities: SEVERITIES.filter(s => sev.includes(s)) }
        })
        if (new Set(endpoints.map(x => x.id)).size !== endpoints.length) throw new RuleError('Two webhooks share one id.')
      }
    } catch (err) {
      if (err instanceof RuleError) return refuse(err.message)
      throw err
    }
    if (b.enabled !== undefined && b.enabled !== null) w.enabled = !!b.enabled
    w.endpoints = endpoints
    return ok({ message: 'Webhook settings updated', settings: webhookSettings(d) })
  })
}
