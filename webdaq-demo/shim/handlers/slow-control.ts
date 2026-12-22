// WebDAQ 7: slow control (server/app/readers/slow_control): gauges, pumps and an NI chassis.
// The devices sit on the ports of the upstream simulators (simulators.py) and share its one
// small vacuum; what each reads and answers, the interlocks and the trips follow the drivers
// (pfeiffer_gauge.py, pfeiffer_turbo.py, edwards.py, leybold_cryo.py, ni_cdaq.py),
// interlocks.py and protection.py, without the serial protocols. The checks of a changed
// setup are those a page can run into; doc/slow-control.md has the whole list.
import type { ChassisConfig, SlowAction, SlowCondition, SlowDevice, SlowInterlocks, SlowRule, SlowScheme, SlowTripRule } from '@webdaq/lib/api'
import { ok, fail, type Res, type Router } from '../router'
import type { Daq } from '../../sim/state/daq'
import { DEMO_SETUP, type SetupFile } from '../../sim/state/slow-setup'

// ── types ──────────────────────────────────────────────────────────────────

interface Val { value: number | string | null; status: string; text?: string; asked?: string; relay?: string }
interface Spec { id: string; label: string; unit: string; kind: string }
interface Dev {
  id: string; label: string; driver: string; port: string; address: number | null; serial: Record<string, unknown>
  poll_s: number; enabled: boolean; info: Record<string, any>
  readings: Record<string, { label?: string; graphite?: boolean; stats?: boolean }>
  config: Record<string, any>
  /** Given back with Release: not read until Connect. */
  released?: boolean
  /** Gauges switched off, by channel. */
  off?: number[]
  /** Chassis: the relay of each output line, and when it last changed. */
  lines?: Record<string, { level: boolean; at: number }>
  last_action: SlowDevice['last_action']
}
interface Trip {
  tripped: boolean; at: number | null; why: string | null; now: string | null; since: Record<string, number>; lost: boolean
  sent_at: number | null; sent: boolean | null; confirmed: boolean; failed: number | null; told: string[]
}
interface Pump { on: boolean; speed: number; standby?: boolean; hours?: number }
interface SlowState {
  v: 1
  devices: Dev[]
  scheme: SlowScheme | null
  trips: Record<string, Trip>
  saved: Record<string, SetupFile>
  discovery: { at: number; ports: string[]; keys: string[] } | null
  /** Power cycles waiting to switch on again. */
  cycles: { device: string; output: string; at: number }[]
  /** simulators.Vacuum: mbar, Hz, K. */
  t: number; fore: number; chamber: number
  scroll: Pump; turbo: Pump; next: Pump; cryo: { on: boolean; regen: boolean; t1: number; t2: number }
}
type Cond = Record<string, any>
type Rule = { action: string; when: Cond[]; message: string }

class Refusal extends Error { constructor(message: string, public status = 400, public code?: string) { super(message) } }
/** The device answered and refused. */
class DeviceRefused extends Error {}

const isObj = (b: unknown): b is Record<string, any> => !!b && typeof b === 'object' && !Array.isArray(b)
const body = (b: unknown) => (isObj(b) ? b : {})
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))
const words = (v: unknown) => String(v ?? '').split(/\s+/).filter(Boolean).join(' ')
const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'x'
const g = (v: number) => String(Number(v.toPrecision(6)))
const val = (value: Val['value'], status = 'ok', text?: string): Val => ({ value, status, ...(text ? { text } : {}) })

// ── the drivers ────────────────────────────────────────────────────────────

interface Driver {
  key: string; label: string; kind: string; description: string; source: string
  link: 'serial' | 'daqmx'; configured: boolean
  address: { default: number; min: number; max: number } | null
  serial: { baudrate: number; bytesize: number; parity: string; stopbits: number; timeout: number }
  readings: (x: Dev) => Spec[]
  actions: (x: Dev) => Required<Omit<SlowAction, 'params'>>[]
  words?: (x: Dev) => Record<string, string[]>
  /** What a simulated device answers when it is asked what it is. */
  info: (address: number | null) => Record<string, any>
}
const serial = (timeout = 0.6, bytesize = 8, parity = 'N') => ({ baudrate: 9600, bytesize, parity, stopbits: 1, timeout })
const act = (id: string, label: string, o: Partial<SlowAction> = {}) =>
  ({ id, label, confirm: true, danger: false, description: '', reading: '', ...o }) as Required<Omit<SlowAction, 'params'>>
const spec = (id: string, label: string, unit = '', kind = 'state'): Spec => ({ id, label, unit, kind })
const SWITCHABLE = /^(IKR|IMR|IKT|IMT|PKR|MPT|PBR|HPT)/

const gaugeDriver = (key: string, label: string, description: string, source: string, n: number, info: Record<string, any>): Driver => ({
  key, label, kind: 'gauge', description, source, link: 'serial', configured: false, address: null, serial: serial(),
  readings: x => Array.from({ length: x.info.channels || n }, (_, i) => {
    const kind = x.info.gauges?.[i]
    return spec(`p${i + 1}`, `Gauge ${i + 1}${kind && kind !== 'noSEn' ? ` (${kind})` : ''}`, x.info.unit || 'mbar', 'pressure')
  }),
  actions: x => Array.from({ length: x.info.channels || n }, (_, i) => i + 1)
    .filter(i => !x.info.gauges?.[i - 1] || SWITCHABLE.test(x.info.gauges[i - 1]))
    .flatMap(i => [act(`gauge${i}_on`, `Gauge ${i} on`, { confirm: false }), act(`gauge${i}_off`, `Gauge ${i} off`)]),
  info: () => ({ ...info }),
})

const DRIVERS: Record<string, Driver> = Object.fromEntries(([
  gaugeDriver('pfeiffer_tpg256', 'Pfeiffer MaxiGauge TPG 256', 'Gauge controller for up to six gauges.',
    'MaxiGauge mnemonics as generally documented (no manual in the project): check on the unit.', 6,
    { model: 'TPG 256', channels: 6, gauges: ['TPR', 'IKR', 'PKR', 'TPR', 'noSEn', 'noSEn'], unit: 'mbar' }),
  gaugeDriver('pfeiffer_tpg36x', 'Pfeiffer TPG 361/362/366 (ActiveLine)', 'Gauge controller for one, two or six ActiveLine gauges.',
    'Pfeiffer BG 5510 BDE / B and BG 5511 BDE (TPG 36x communication).', 2,
    { model: 'TPG362', channels: 2, serial_number: 'simulated', firmware: '010100', gauges: ['PKR', 'TPR'], unit: 'mbar' }),
  {
    key: 'pfeiffer_turbo', label: 'Pfeiffer HiPace turbo pump', kind: 'pump', link: 'serial', configured: false,
    description: 'Turbomolecular pump with TC 110/400 or DCU, RS-485 address 1 to 255.',
    source: 'Pfeiffer Vacuum protocol as generally documented (no manual in the project): check on the pump.',
    address: { default: 1, min: 1, max: 255 }, serial: serial(),
    words: () => ({ state: ['fault', 'running', 'starting', 'stopped', 'stopping'] }),
    readings: () => [spec('state', 'State'), spec('speed', 'Speed', 'Hz', 'speed'), spec('current', 'Drive current', 'A', 'current'),
      spec('power', 'Drive power', 'W', 'power'), spec('t_motor', 'Motor temperature', '°C', 'temperature'), spec('t_bearing', 'Bearing temperature', '°C', 'temperature')],
    actions: () => [act('start', 'Start', { description: 'Pumping station on: the backing pump must be running.' }), act('stop', 'Stop', { danger: true }),
      act('standby_on', 'Standby on'), act('standby_off', 'Standby off', { confirm: false })],
    info: a => ({ model: 'TC 110', address: a ?? 1, firmware: '010150' }),
  },
  {
    key: 'edwards_nxds', label: 'Edwards nXDS scroll pump', kind: 'pump', link: 'serial', configured: false,
    description: 'Dry scroll pump. Serial enable (pin 5 to pin 2) must be linked in the cable.',
    source: 'Edwards A73501860 Issue B, Serial Comms Interface.', address: null, serial: serial(),
    words: () => ({ state: ['fault', 'running', 'standby', 'starting', 'stopped', 'stopping'] }),
    readings: () => [spec('state', 'State'), spec('speed', 'Speed', 'Hz', 'speed'), spec('power', 'Motor power', 'W', 'power'), spec('current', 'Motor current', 'A', 'current'),
      spec('t_pump', 'Pump temperature', '°C', 'temperature'), spec('t_controller', 'Controller temperature', '°C', 'temperature'), spec('hours', 'Run hours', 'h', 'hours')],
    actions: () => [act('start', 'Start'), act('stop', 'Stop', { danger: true, description: 'Stopping the backing pump under a running turbo vents the turbo.' }),
      act('standby', 'Standby speed'), act('full_speed', 'Full speed', { confirm: false })],
    info: () => ({ model: 'nXDS10i', firmware: 'D37305000 B', design_hz: 30 }),
  },
  {
    key: 'edwards_next', label: 'Edwards nEXT turbo pump', kind: 'pump', link: 'serial', configured: false,
    description: 'Turbomolecular pump. Its serial objects are assumed, not from a manual: check on the pump.',
    source: 'Edwards serial format (A73501860) with nEXT objects 852/859/860 as generally documented: unverified.', address: null, serial: serial(),
    words: () => ({ state: ['running', 'starting', 'stopped', 'stopping'] }),
    readings: () => [spec('state', 'State'), spec('speed', 'Speed', 'Hz', 'speed'), spec('power', 'Motor power', 'W', 'power'),
      spec('t_motor', 'Motor temperature', '°C', 'temperature'), spec('t_controller', 'Controller temperature', '°C', 'temperature')],
    actions: () => [act('start', 'Start', { description: 'Start only with the backing pump running and the pressure low.' }), act('stop', 'Stop', { danger: true })],
    info: () => ({ model: 'nEXT85H', firmware: 'D39722000 A' }),
  },
  {
    key: 'leybold_cryo', label: 'Leybold COOLVAC cryopump (COOL.DRIVE)', kind: 'pump', link: 'serial', configured: false,
    description: 'Cryopump: stage temperatures, pressure, cool down, warm up, regeneration.', source: 'Leybold 300373558_002_C2, RS 232 interface (§4.2).',
    address: { default: 1, min: 0, max: 99 }, serial: serial(0.8, 7, 'E'),
    words: () => ({ state: ['cooling down', 'fault', 'off', 'ready', 'regenerating', 'unknown'], motor: ['off', 'on'], valve: ['closed', 'open'] }),
    readings: () => [spec('state', 'State'), spec('t1', 'First stage', 'K', 'temperature'), spec('t2', 'Second stage', 'K', 'temperature'),
      spec('pressure', 'Pressure', 'mbar', 'pressure'), spec('motor', 'Cold head'), spec('valve', 'Forevacuum valve')],
    actions: () => [act('cool_down', 'Cool down'), act('warm_up', 'Off (warm up)', { danger: true, description: 'The pump warms up and releases what it holds.' }),
      act('regenerate', 'Total regeneration', { danger: true }), act('stop_regeneration', 'Quit regeneration')],
    info: a => ({ model: 'COOL.DRIVE', firmware: 'CD010701', address: a ?? 1 }),
  },
  {
    key: 'ni_cdaq', label: 'NI CompactDAQ chassis', kind: 'io', link: 'daqmx', configured: true,
    description: 'Relays, digital inputs, 4-20 mA inputs and RTDs of a cDAQ, named in a setup file.',
    source: 'NI-DAQmx (nidaqmx).', address: null, serial: serial(),
    words: x => chassisWords(x.config),
    readings: x => {
      const c = x.config
      return [...(c.outputs ?? []).map((o: any) => spec(o.id, o.label)), ...(c.inputs ?? []).filter((i: any) => i.show).map((i: any) => spec(i.id, i.label)),
        ...(c.currents ?? []).map((q: any) => spec(q.id, q.label, q.unit, q.kind === 'state' ? 'current' : q.kind)),
        ...(c.rtds ?? []).map((q: any) => spec(q.id, q.label, '°C', 'temperature')), ...(c.watchdog_s ? [spec('watchdog', 'Watchdog')] : [])]
    },
    actions: x => (x.config.read_only ? [] : chassisActions(x.config)),
    info: () => ({ model: 'cDAQ-9185 (simulated)', serial: '', modules: { 1: 'NI 9403', 2: 'NI 9485', 3: 'NI 9203', 4: 'NI 9217' } }),
  },
] satisfies Driver[]).map(x => [x.key, x]))

const stateWord = (button: string) => (button.trim().toLowerCase() === 'close' ? 'Closed' : button)
function chassisWords(c: Cond): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const o of c.outputs ?? []) {
    out[o.id] = o.feedback ? [...('off' in o.feedback ? ['Closed'] : []), ...('on' in o.feedback ? ['Open'] : [])] : [stateWord(o.on), stateWord(o.off)].sort()
  }
  for (const i of c.inputs ?? []) out[i.id] = [i.on, i.off].sort()
  if (c.watchdog_s) out.watchdog = ['Expired', 'OK']
  return out
}
function chassisActions(c: Cond) {
  const out = c.watchdog_s ? [act('watchdog_clear', 'Clear watchdog', { reading: 'watchdog', description: 'The relays stay as the watchdog left them (off) until switched.' })] : []
  for (const o of c.outputs ?? []) {
    const lower = (s: string) => s.toLowerCase()
    out.push(act(`${o.id}_on`, o.on, { danger: o.danger.includes('on'), reading: o.id, description: `${o.label}: ${lower(o.on)}.` }),
      act(`${o.id}_off`, o.off, { danger: o.danger.includes('off'), reading: o.id, description: `${o.label}: ${lower(o.off)}.` }))
    if (o.cycle_s) out.push(act(`${o.id}_cycle`, 'Power cycle', { danger: o.danger.length > 0, reading: o.id, description: `${o.label}: ${lower(o.off)}, ${g(o.cycle_s)} s, ${lower(o.on)}.` }))
  }
  return out
}
/** protection.safe_actions: the command of each output that releases its relay. */
const safeActions = (c: Cond): Map<string, any> => new Map((c.outputs ?? []).map((o: any) => [`${o.id}_${o.invert ? 'on' : 'off'}`, o]))

/** interlocks.rule_kinds: the readings a rule may test by a word, and by a number. */
function kinds(x: Dev): { states: Set<string>; numbers: Set<string> } {
  if (x.driver === 'ni_cdaq') {
    const c = x.config
    return {
      states: new Set([...(c.outputs ?? []).filter((o: any) => o.by_relay || (o.feedback && 'on' in o.feedback && 'off' in o.feedback)).map((o: any) => o.id),
        ...(c.inputs ?? []).filter((i: any) => i.show).map((i: any) => i.id), ...(c.watchdog_s ? ['watchdog'] : [])]),
      numbers: new Set([...(c.currents ?? []), ...(c.rtds ?? [])].map((q: any) => q.id)),
    }
  }
  const all = DRIVERS[x.driver].readings(x)
  return { states: new Set(all.filter(r => r.kind === 'state').map(r => r.id)), numbers: new Set(all.filter(r => r.kind !== 'state').map(r => r.id)) }
}

// ── checking a setup (ni_cdaq.check_config, interlocks.check_requires, protection.check_protect) ──

const OPS = { is: 'is', is_not: 'is not', below: 'below', above: 'above' } as const
const matches = (a: unknown, b: unknown) => {
  const x = String(a).trim(), y = String(b).trim()
  if (x !== '' && y !== '' && Number.isFinite(Number(x)) && Number.isFinite(Number(y))) return Number(x) === Number(y)
  return x.toLowerCase() === y.toLowerCase()
}

function checkRules(raw: unknown, x: Dev, actions: Set<string>, names: Record<string, string>, kind: 'interlock' | 'trip'): Rule[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Refusal(`${kind === 'trip' ? 'protect' : 'requires'} is a list.`)
  if (raw.length > 200 || raw.some(r => isObj(r) && Array.isArray(r.when) && r.when.length > 20)) throw new Refusal('At most 200 rules of 20 conditions each.')
  const { states, numbers } = kinds(x)
  const shows = DRIVERS[x.driver].words?.(x) ?? {}
  const n = (k: string) => names[k] ?? k
  return raw.map(r => {
    if (!isObj(r) || !actions.has(r.action)) throw new Refusal(`No command "${String(r?.action).slice(0, 40)}" (a command of this device).`)
    const at = `the ${kind} of ${n(r.action)}`
    if (!Array.isArray(r.when) || !r.when.length) throw new Refusal(`${at}: "when" is a list of conditions.`)
    const when = r.when.map((c: unknown): Cond => {
      if (isObj(c) && Object.keys(c).join() === 'run') {
        if (c.run !== 'stopped') throw new Refusal(`${at}: the run condition is {"run": "stopped"}.`)
        if (kind === 'trip') throw new Refusal(`${at}: a trip watches readings, not the run.`)
        return { run: 'stopped' }
      }
      const ops = isObj(c) ? (Object.keys(OPS) as (keyof typeof OPS)[]).filter(o => o in c) : []
      if (!isObj(c) || ops.length !== 1 || !c.reading || Object.keys(c).some(k => !['device', 'reading', ops[0]].includes(k))) {
        throw new Refusal(`${at}: a condition is {"reading": id, "is" | "is_not" | "below" | "above": value}, with "device" for another device.`)
      }
      const op = ops[0], number = op === 'below' || op === 'above', device = String(c.device ?? '').trim().slice(0, 60), reading = String(c.reading).slice(0, 40)
      if (number && (typeof c[op] !== 'number' || !Number.isFinite(c[op]))) throw new Refusal(`${at}: "${OPS[op]}" takes a number.`)
      if (!number && (c[op] === null || typeof c[op] === 'object' || !String(c[op]).trim())) throw new Refusal(`${at}: "${OPS[op]}" takes a word or a number.`)
      if (!device) {
        if (!(number ? numbers : states).has(reading)) {
          throw new Refusal(`${at}: ${n(reading)} ${number && states.has(reading) ? 'is a word, not a number.' : !number && numbers.has(reading) ? 'is a number, not a word.'
            : reading in names ? 'is not measured (it needs both end switches).' : 'is not a reading of this device.'}`)
        }
        if (!number && shows[reading] && !shows[reading].some(w => matches(w, c[op]))) {
          throw new Refusal(`${at}: "${String(c[op]).slice(0, 30)}" is not a state of ${n(reading)} (it shows ${shows[reading].join(', ')}).`)
        }
      }
      return { ...(device ? { device } : {}), reading, [op]: c[op] }
    })
    return { action: r.action, when, message: String(r.message ?? '').slice(0, 200) }
  })
}

const text = (raw: unknown, what: string, fallback?: string, limit = 60) => {
  const t = words(raw ?? fallback).slice(0, limit)
  if (!t) throw new Refusal(`${what} needs a name.`)
  return t
}
const number = (raw: unknown, what: string, low: number, high: number, fallback: number) => {
  if (raw === undefined || raw === null) return fallback
  const n = typeof raw === 'boolean' ? NaN : Number(raw)
  if (!Number.isFinite(n)) throw new Refusal(`${what} is a number.`)
  if (n < low || n > high) throw new Refusal(`${what} is from ${g(low)} to ${g(high)}.`)
  return n
}
const flag = (raw: unknown, what: string, fallback: boolean) => {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== 'boolean') throw new Refusal(`${what} is true or false.`)
  return raw
}
const entries = (raw: unknown, what: string): any[] => {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || !raw.every(isObj)) throw new Refusal(`${what} is a list of objects.`)
  if (raw.length > 64) throw new Refusal(`At most 64 ${what}.`)
  for (const e of raw) if (!/^[a-z][a-z0-9_]{0,39}$/.test(String(e.id ?? ''))) throw new Refusal(`${what}: "${String(e.id).slice(0, 40)}" is not an id (a-z, 0-9, _).`)
  return raw
}
const slotOf = (ch: string) => Number(/^Mod(\d+)/.exec(ch)?.[1] ?? 0)
const CHANNEL_KINDS = ['pressure', 'temperature', 'current', 'voltage', 'flow', 'power', 'speed', 'state']

function checkChassis(raw: unknown): ChassisConfig {
  if (!isObj(raw)) throw new Refusal('The setup is an object: outputs, inputs, currents, rtds, requires.')
  const known = ['outputs', 'inputs', 'currents', 'rtds', 'requires', 'read_only', 'supply', 'protect', 'watchdog_s', 'watchdog_network']
  const extra = Object.keys(raw).filter(k => !known.includes(k)).sort()
  if (extra.length) throw new Refusal(`The setup has no "${extra[0]}".`)
  const ids = new Set<string>(), used: Record<string, string> = {}
  const take = (id: string, given: unknown, line: boolean, what: string) => {
    if (id !== 'supply') { if (ids.has(id)) throw new Refusal(`"${id}" is used twice.`); ids.add(id) }
    const ch = String(given ?? '').trim().replace(/([a-z])0+(?=[0-9])/g, '$1')
    if (!(line ? /^Mod\d+\/port\d+\/line\d+$/ : /^Mod\d+\/ai\d+$/).test(ch)) throw new Refusal(`${what} "${id}": ${line ? 'line' : 'channel'} is like ${line ? 'Mod2/port0/line3' : 'Mod3/ai0'}.`)
    if (used[ch]) throw new Refusal(`${ch} is used by "${used[ch]}" and "${id}".`)
    used[ch] = id
    return ch
  }
  if (raw.supply !== undefined && raw.supply !== null && !Array.isArray(raw.supply)) throw new Refusal('supply is a list of lines.')
  const supply = (raw.supply ?? []).map((l: unknown) => take('supply', l, true, 'Supply')) as string[]
  const inputs = entries(raw.inputs, 'inputs').map(e => ({
    id: e.id, label: text(e.label, e.id, e.id), line: take(e.id, e.line, true, 'Input'), invert: flag(e.invert, `invert of "${e.id}"`, false),
    on: text(e.on, 'on', 'On', 20), off: text(e.off, 'off', 'Off', 20), show: flag(e.show, `show of "${e.id}"`, true),
  }))
  const switchOf: Record<string, string> = {}
  const outputs = entries(raw.outputs, 'outputs').map(e => {
    const fb = e.feedback ?? null
    if (fb !== null) {
      if (!isObj(fb) || !Object.keys(fb).length || Object.keys(fb).some(k => k !== 'on' && k !== 'off')) throw new Refusal(`Output "${e.id}": feedback is {"on": input id, "off": input id}.`)
      for (const side of Object.values(fb)) {
        if (!inputs.some(i => i.id === side)) throw new Refusal(`Output "${e.id}": no input "${String(side).slice(0, 40)}".`)
        if (switchOf[side]) throw new Refusal(switchOf[side] === e.id ? `Output "${e.id}": its two end switches are one input.` : `Outputs "${switchOf[side]}" and "${e.id}" share the end switch "${side}".`)
        switchOf[side] = e.id
      }
    }
    const by_relay = flag(e.by_relay, `by_relay of "${e.id}"`, false)
    if (by_relay && fb) throw new Refusal(`Output "${e.id}": told by its relay or by its end switches, not both.`)
    const danger = e.danger ?? []
    if (!Array.isArray(danger) || danger.some(x => !['on', 'off', 'cycle'].includes(x))) throw new Refusal(`Output "${e.id}": danger is a list of "on", "off", "cycle".`)
    return {
      id: e.id, label: text(e.label, e.id, e.id), line: take(e.id, e.line, true, 'Output'), invert: flag(e.invert, `invert of "${e.id}"`, false),
      on: text(e.on, 'on', 'On', 20), off: text(e.off, 'off', 'Off', 20), feedback: fb ? { ...fb } : null, by_relay,
      travel_s: number(e.travel_s, `travel_s of "${e.id}"`, 0, 600, 10), cycle_s: number(e.cycle_s, `cycle_s of "${e.id}"`, 0, 10, 0), danger: [...new Set(danger as string[])].sort(),
    }
  })
  for (const e of [...outputs.map(o => ({ label: o.label, on: stateWord(o.on), off: stateWord(o.off) })), ...inputs]) {
    if (matches(e.on, e.off)) throw new Refusal(`${e.label}: "${e.on}" and "${e.off}" read the same; give them different words.`)
  }
  const labels = outputs.map(o => o.label.toLowerCase()), twice = outputs.find((o, i) => labels.indexOf(o.label.toLowerCase()) !== i)
  if (twice) throw new Refusal(`Two outputs are called "${twice.label}": the name typed to confirm must say which.`)
  const currents = entries(raw.currents, 'currents').map(e => {
    const scale = e.scale ?? null
    if (scale !== null && !(Array.isArray(scale) && scale.length === 4 && scale.every(v => typeof v === 'number' && Number.isFinite(v)))) throw new Refusal(`Current "${e.id}": scale is [mA-low in A, value, mA-high in A, value].`)
    if (scale && scale[0] === scale[2]) throw new Refusal(`Current "${e.id}": the two currents of the scale differ.`)
    const kind = String(e.kind || 'current')
    if (!CHANNEL_KINDS.includes(kind)) throw new Refusal(`Current "${e.id}": kind is one of ${CHANNEL_KINDS.join(', ')}.`)
    const out = {
      id: e.id, label: text(e.label, e.id, e.id), channel: take(e.id, e.channel, false, 'Current'), unit: String(e.unit || (scale ? '' : 'mA')).slice(0, 12), kind, scale,
      log: flag(e.log, `log of "${e.id}"`, false), min_a: number(e.min_a, 'min_a', -0.025, 0.025, 0), max_a: number(e.max_a, 'max_a', -0.025, 0.025, 0.02), sim: number(e.sim, 'sim', -0.025, 0.025, 0.012),
    }
    if (out.min_a >= out.max_a) throw new Refusal(`Current "${e.id}": min_a is below max_a.`)
    return out
  })
  const rtds = entries(raw.rtds, 'rtds').map(e => {
    const rtd_type = String(e.rtd_type || 'PT_3851')
    if (!['PT_3750', 'PT_3851', 'PT_3911', 'PT_3916', 'PT_3920', 'PT_3928'].includes(rtd_type)) throw new Refusal(`RTD "${e.id}": rtd_type is PT_3851, PT_3750, PT_3916, ….`)
    const out = {
      id: e.id, label: text(e.label, e.id, e.id), channel: take(e.id, e.channel, false, 'RTD'), rtd_type, wires: Math.trunc(number(e.wires, 'wires', 2, 4, 4)),
      r0: number(e.r0, 'r0', 10, 10000, 100), excitation_a: number(e.excitation_a, 'excitation_a', 0.0001, 0.01, 0.001),
      min_c: number(e.min_c, 'min_c', -273, 1000, -200), max_c: number(e.max_c, 'max_c', -273, 1000, 150), sim: number(e.sim, 'sim', -273, 1000, 21),
    }
    if (out.min_c >= out.max_c) throw new Refusal(`RTD "${e.id}": min_c is below max_c.`)
    return out
  })
  for (const line of supply) {
    if (outputs.some(o => slotOf(o.line) === slotOf(line))) throw new Refusal(`Supply ${line}: its module has relays (outputs); a supply line goes on the module of the end switches.`)
    if (!inputs.some(i => slotOf(i.line) === slotOf(line))) throw new Refusal(`Supply ${line}: no input on its module to feed.`)
  }
  const wd = raw.watchdog_s || 0
  if (typeof wd !== 'number' || !(wd === 0 || (wd >= 2 && wd <= 60))) throw new Refusal('The watchdog is 0 (off) or from 2 to 60 seconds.')
  const out: Cond = { outputs, inputs, currents, rtds, requires: [], protect: [], read_only: flag(raw.read_only, 'read_only', false), supply, watchdog_s: wd, watchdog_network: flag(raw.watchdog_network, 'watchdog_network', false) }

  const names: Record<string, string> = {}
  for (const e of [...outputs, ...inputs, ...currents, ...rtds]) names[e.id] = e.label
  for (const o of outputs) Object.assign(names, { [`${o.id}_on`]: `${o.label}: ${o.on}`, [`${o.id}_off`]: `${o.label}: ${o.off}`, [`${o.id}_cycle`]: `${o.label}: Power cycle` })
  const like = { driver: 'ni_cdaq', config: out } as unknown as Dev
  const safe = safeActions(out)
  out.requires = checkRules(raw.requires, like, new Set(outputs.flatMap(o => [`${o.id}_on`, `${o.id}_off`, `${o.id}_cycle`])), names, 'interlock')
  const released = out.requires.find((r: Rule) => safe.has(r.action))
  if (released) throw new Refusal(`"${names[released.action]}" releases its relay and is always allowed: it takes no interlock.`)
  const protect = raw.protect ?? []
  if (!Array.isArray(protect)) throw new Refusal('protect is a list.')
  protect.forEach((r, i) => {
    if (!isObj(r) || !safe.has(r.action)) throw new Refusal(`A trip only releases a relay: "${names[r?.action] ?? r?.action}" does not (those that do: ${[...safe.keys()].map(a => names[a]).join(', ') || 'none'}).`)
    if (protect.findIndex(y => isObj(y) && y.action === r.action) !== i) throw new Refusal(`Two trips release ${safe.get(r.action).label}: one trip per output, with all its conditions.`)
  })
  out.protect = checkRules(protect, like, new Set(safe.keys()), names, 'trip').map((r, i) => {
    const lost = protect[i].lost_s ?? 10
    if (typeof lost !== 'number' || !(lost === 0 || (lost >= 1 && lost <= 600))) throw new Refusal(`the trip of ${names[r.action]}: the wait for a lost reading is 0 (announced, nothing released) or from 1 to 600 s.`)
    return { ...r, lost_s: lost }
  })
  return out as ChassisConfig
}

function checkConfig(x: Dev, raw: unknown): Record<string, any> {
  try {
    if (x.driver === 'ni_cdaq') return checkChassis(raw ?? {})
    if (raw === undefined || raw === null || (isObj(raw) && !Object.keys(raw).length)) return {}
    if (!isObj(raw) || Object.keys(raw).some(k => k !== 'requires')) throw new Refusal(`${DRIVERS[x.driver].label} takes no setup but interlocks ("requires").`)
    const drv = DRIVERS[x.driver], names = Object.fromEntries([...drv.readings(x), ...drv.actions(x)].map(s => [s.id, s.label]))
    const requires = checkRules(raw.requires, x, new Set(drv.actions(x).map(a => a.id)), names, 'interlock')
    return requires.length ? { requires } : {}
  } catch (e) {
    if (e instanceof Refusal) throw new Refusal(`${x.label}: ${e.message}`, e.status, e.code)
    throw e
  }
}

/** scheme.check: the drawing, checked and cleaned. */
function checkScheme(raw: unknown): SlowScheme {
  const no = (t: string): never => { throw new Refusal(`Scheme: ${t}`) }
  if (!isObj(raw)) return no('The scheme is an object: size, items, background.')
  const extra = Object.keys(raw).filter(k => !['size', 'items', 'background'].includes(k)).sort()
  if (extra.length) no(`The scheme has no "${extra[0]}".`)
  const num = (v: unknown, what: string, low: number, high: number) => (typeof v === 'number' && v >= low && v <= high ? v : no(`${what} is a number from ${g(low)} to ${g(high)}.`))
  const pair = (v: unknown): v is [unknown, unknown] => Array.isArray(v) && v.length === 2
  if (!pair(raw.size)) return no("The scheme's size is [width, height].")
  const size: [number, number] = [num(raw.size[0], 'width', 100, 5000), num(raw.size[1], 'height', 100, 5000)]
  const point = (v: unknown, what: string): [number, number] => (pair(v) ? [num(v[0], `${what} x`, 0, size[0]), num(v[1], `${what} y`, 0, size[1])] : no(`${what} is [x, y].`))
  const out: SlowScheme = { size, items: [] }
  if (raw.background !== undefined && raw.background !== null) {
    // Kept in this tab's session storage with everything else: smaller than the server's 3 MB.
    if (typeof raw.background !== 'string' || !/^data:image\/(png|jpeg|webp);base64,/.test(raw.background)) no('The background is a PNG, JPEG or WebP image as a data URI (data:image/png;base64,…).')
    if (raw.background.length > 1024 * 1024) no('The background is at most 1 MB in the in-browser demo.')
    out.background = raw.background
  }
  if (!Array.isArray(raw.items) || raw.items.length > 400) return no("The scheme's items are a list of at most 400.")
  const LIVE = ['valve', 'pump', 'relay', 'gauge', 'value']
  raw.items.forEach((item: unknown, i: number) => {
    const what = `Item ${i + 1}`
    if (!isObj(item) || ![...LIVE, 'pipe', 'text', 'box'].includes(item.type)) return no(`${what}: type is one of ${[...LIVE, 'pipe', 'text', 'box'].join(', ')}.`)
    const c: Record<string, any> = { type: item.type }
    const allowed = ['type', 'label', ...(item.type === 'pipe' ? ['points', 'width'] : item.type === 'text' ? ['at', 'text', 'size'] : item.type === 'box' ? ['at', 'size'] : ['at', 'device', 'reading', 'rotate'])]
    const odd = Object.keys(item).filter(k => !allowed.includes(k)).sort()
    if (odd.length) no(`${what} (${item.type}) has no "${odd[0]}".`)
    if (item.label !== undefined && item.label !== null) c.label = words(item.label).slice(0, 60)
    if (item.type === 'pipe') {
      if (!Array.isArray(item.points) || item.points.length < 2 || item.points.length > 64) no(`${what}: a pipe has 2 to 64 points.`)
      c.points = item.points.map((p: unknown) => point(p, `${what} point`))
      if (item.width != null) c.width = num(item.width, `${what} width`, 1, 40)
    } else c.at = point(item.at, `${what} at`)
    if (item.type === 'text') {
      c.text = words(item.text).slice(0, 120) || no(`${what} text is empty.`)
      if (item.size != null) c.size = num(item.size, `${what} size`, 6, 72)
    }
    if (item.type === 'box') {
      if (!pair(item.size)) return no(`${what}: a box's size is [width, height].`)
      c.size = [num(item.size[0], `${what} width`, 4, size[0]), num(item.size[1], `${what} height`, 4, size[1])]
    }
    if (LIVE.includes(item.type)) {
      c.device = words(item.device).slice(0, 60) || no(`${what} device is empty.`)
      c.reading = words(item.reading).slice(0, 40) || no(`${what} reading is empty.`)
      if (item.rotate != null) c.rotate = [0, 90, 180, 270].includes(item.rotate) ? item.rotate : no(`${what}: rotate is 0, 90, 180 or 270.`)
    }
    out.items.push(c as SlowScheme['items'][number])
  })
  return out
}

// ── the simulated vacuum (simulators.Vacuum) ───────────────────────────────

const ATM = 1000
const approach = (p: number, floor: number, fraction: number) => {
  const a = Math.log10(Math.max(p, 1e-12)), b = Math.log10(Math.max(floor, 1e-12))
  return 10 ** (a + (b - a) * Math.min(1, fraction))
}
/** `gate`, `vent`: whether the demo chassis's valves stand open (null: no such valve). */
function stepVacuum(S: SlowState, dt: number, gate: boolean | null, vent: boolean | null) {
  const spin = (p: Pump, full: number, rate: number) => {
    const target = p.on ? full * (p.standby ? 0.7 : 1) : 0
    p.speed += Math.max(-rate * dt, Math.min(rate * dt, target - p.speed))
  }
  spin(S.scroll, 30, 10); spin(S.turbo, 1500, 150); spin(S.next, 1500, 150)
  if (S.fore > 10) for (const p of [S.turbo, S.next]) if (p.on && p.speed > 300) p.speed -= 300 * dt
  const cold = S.cryo.on && !S.cryo.regen
  for (const [stage, low] of [['t1', 65], ['t2', 12]] as const) S.cryo[stage] += ((cold ? low : 295) - S.cryo[stage]) * Math.min(1, dt / 20)
  S.fore = approach(S.fore, S.scroll.speed > 15 && !(vent && gate) ? 2e-2 : ATM, dt / 8)
  const turbo = Math.max(S.turbo.speed, S.next.speed) / 1500
  let floor = S.fore
  if (turbo > 0.8 || S.cryo.t2 < 20) floor = 3e-7
  else if (turbo > 0.1) floor = S.fore / 100
  if (vent) S.chamber = approach(S.chamber, ATM, dt / 4)
  else if (gate === false) S.chamber = approach(S.chamber, 1e-3, dt / 600)   // shut off: outgassing
  else S.chamber = approach(S.chamber, floor, dt / (floor < S.chamber ? 12 : 30))
  if (S.scroll.on) S.scroll.hours = (S.scroll.hours ?? 0) + dt / 3600
}

function initial(d: Daq): SlowState {
  // The demo opens on a pumped chamber, with ten minutes of readings behind it.
  return {
    v: 1, devices: [], scheme: null, trips: {}, saved: {}, discovery: null, cycles: [],
    t: d.clock.now() / 1000 - 600, fore: 2e-2, chamber: 3e-7,
    scroll: { on: true, speed: 30, standby: false, hours: 1234 }, turbo: { on: true, speed: 1500, standby: false },
    next: { on: false, speed: 0 }, cryo: { on: false, regen: false, t1: 295, t2: 295 },
  }
}

const freshTrip = (): Trip => ({ tripped: false, at: null, why: null, now: null, since: {}, lost: false, sent_at: null, sent: null, confirmed: false, failed: null, told: [] })
const PORTS: Record<string, string> = {
  pfeiffer_tpg256: 'MaxiGauge TPG 256 (simulated)', pfeiffer_tpg36x: 'TPG 362 (simulated)', pfeiffer_turbo: 'HiPace turbo, RS-485 addresses 1 and 2 (simulated)',
  edwards_nxds: 'nXDS scroll pump (simulated)', edwards_next: 'nEXT turbo (simulated)', leybold_cryo: 'COOL.DRIVE cryopump, pump 1 (simulated)',
}
const PORT_NAME = /^(\/dev\/(tty[\w.-]{1,40}|cu\.[\w.-]{1,60}|rfcomm\d{1,3}|serial\/by-(id|path)\/[\w.:+-]{1,120})|COM\d{1,3}|sim:[a-z0-9_]+:\d{1,2}|(socket|rfc2217):\/\/[A-Za-z0-9.-]{1,253}:\d{1,5}|daqmx:[A-Za-z0-9._-]{1,64})$/i
const TREND = ['pressure', 'speed', 'temperature', 'power', 'current', 'voltage']
const NO_PORT = 'the in-browser demo has no serial ports or chassis: only the simulated ones answer'
const HISTORY_EVERY_S = 5
const PROBE_S = 0.8

// ── the manager ────────────────────────────────────────────────────────────

class Manager {
  private values = new Map<string, Record<string, Val>>()
  private ready = false
  constructor(private d: Daq) {}

  get S(): SlowState {
    if (!this.d.ext.slow) {
      this.d.ext.slow = initial(this.d)
      this.load(clone(DEMO_SETUP))
      const chassis = this.S.devices.find(x => x.driver === 'ni_cdaq')
      // As found: the gate valve and the picoammeter on, long since.
      for (const o of chassis?.config.outputs ?? []) if (o.id !== 'vent_valve') chassis!.lines![o.line] = { level: true, at: 0 }
    }
    return this.d.ext.slow
  }
  private now() { return this.d.clock.now() / 1000 }

  /** Bring the vacuum, the trips and the stored values up to now. */
  advance() {
    const S = this.S, now = this.now()
    if (now < S.t - 1 || now - S.t > 900) S.t = Math.max(0, now - 900 * Number(now > S.t))
    let moved = !this.ready
    while (S.t + 1 <= now) {
      S.t += 1
      stepVacuum(S, 1, this.valve('gate_valve'), this.valve('vent_valve'))
      this.refresh()
      this.switchOnAgain()
      this.guard()
      if (Math.floor(S.t) % HISTORY_EVERY_S === 0) this.store()
      moved = false
    }
    if (moved) this.refresh()
  }
  private refresh() {
    this.ready = true
    for (const x of this.S.devices) this.values.set(x.id, this.state(x) === 'ok' ? this.read(x) : {})
  }

  // ── readings ──
  private seq = 0
  /** Gaussian noise from the session's seed and the time: the same moment reads the same. */
  private noise(sigma: number) {
    const u = () => { let h = Math.imul(this.d.seed ^ Math.floor(this.S.t), 0x9e3779b1) ^ Math.imul(++this.seq % 997, 0x85ebca6b); h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d); h ^= h >>> 13; return ((h >>> 0) + 0.5) / 4294967296 }
    return sigma * Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u())
  }
  private valve(id: string): boolean | null {
    for (const x of this.S.devices) {
      const o = x.driver === 'ni_cdaq' ? (x.config.outputs ?? []).find((q: any) => q.id === id) : null
      if (o) { const l = x.lines?.[o.line]; return (l?.level ?? false) !== o.invert && this.S.t - (l?.at ?? 0) >= o.travel_s }
    }
    return null
  }
  private read(x: Dev): Record<string, Val> {
    const S = this.S
    const p = (which: 'fore' | 'chamber') => S[which] * (1 + this.noise(0.01))
    const pump = (q: Pump, full: number): Val => (q.on ? val(q.standby ? 'standby' : q.speed >= 0.8 * full ? 'running' : 'starting') : q.speed > 1 ? val('stopping') : val('stopped', 'off'))
    switch (x.driver) {
      case 'pfeiffer_tpg256': case 'pfeiffer_tpg36x': {
        const out: Record<string, Val> = {}
        const gauges: string[] = x.info.gauges ?? []
        for (let n = 1; n <= (x.info.channels ?? 2); n++) {
          const kind = gauges[n - 1], v = p(n % 2 ? 'chamber' : 'fore')
          out[`p${n}`] = kind === 'noSEn' ? val(null, 'no_sensor', 'no gauge') : x.off?.includes(n) ? val(null, 'off', 'switched off')
            : kind === 'TPR' && v < 5e-4 ? val(5e-4, 'underrange', 'below the range') : kind === 'IKR' && v > 1e-2 ? val(1e-2, 'overrange', 'above the range') : val(Number(v.toExponential(4)))
        }
        return out
      }
      case 'pfeiffer_turbo': {
        const s = Math.trunc(S.turbo.speed)
        return { speed: val(s), current: val(Math.trunc(s / 1500 * 120) / 100), power: val(Math.trunc(s / 1500 * 60)), t_motor: val(30 + Math.trunc(s / 100)), t_bearing: val(28 + Math.trunc(s / 150)),
          state: S.turbo.on ? val(s ? 'running' : 'starting') : s ? val('stopping') : val('stopped', 'off') }
      }
      case 'edwards_nxds': {
        const s = Math.trunc(S.scroll.speed), w = s * 8
        return { speed: val(s), state: pump(S.scroll, 30), t_pump: val(28 + Math.trunc(s / 3)), t_controller: val(31), current: val(Math.trunc(w / 48) / 10), power: val(w / 10), hours: val(Math.trunc(S.scroll.hours ?? 0)) }
      }
      case 'edwards_next': {
        const s = Math.trunc(S.next.speed)
        return { speed: val(s), state: pump(S.next, 1500), t_motor: val(28 + Math.trunc(s / 60)), t_controller: val(31), power: val(Math.trunc(s * 0.8) / 10) }
      }
      case 'leybold_cryo': {
        const c = S.cryo
        return { motor: val(c.on ? 'on' : 'off', c.on ? 'ok' : 'off'), valve: val('closed'), t1: val(Number(c.t1.toFixed(1))), t2: val(Number(c.t2.toFixed(1))), pressure: val(Number(p('chamber').toExponential(1))),
          state: c.regen ? val('regenerating') : !c.on ? val('off', 'off') : val(c.t2 > 20 ? 'cooling down' : 'ready') }
      }
      default: return this.readChassis(x)
    }
  }
  private readChassis(x: Dev): Record<string, Val> {
    const c = x.config, out: Record<string, Val> = {}, now = this.S.t
    // The end switches follow their relay after its travel time, as the simulated chassis moves them.
    const seen: Record<string, boolean> = {}
    for (const i of c.inputs ?? []) seen[i.id] = i.invert
    for (const o of c.outputs ?? []) {
      const l = x.lines?.[o.line], on = (l?.level ?? false) !== o.invert, there = now - (l?.at ?? 0) >= o.travel_s
      for (const side of ['on', 'off'] as const) if (o.feedback?.[side]) seen[o.feedback[side]] = there && (side === 'on') === on
    }
    for (const i of c.inputs ?? []) if (i.show) out[i.id] = val(seen[i.id] ? i.on : i.off)
    for (const o of c.outputs ?? []) {
      const l = x.lines?.[o.line], asked = (l?.level ?? false) !== o.invert, moving = now - (l?.at ?? 0) < o.travel_s
      if (!o.feedback) {
        const word = stateWord(asked ? o.on : o.off)
        out[o.id] = o.by_relay && moving ? { ...val(null, 'moving', 'Moving'), asked: word } : val(word)
        continue
      }
      const side = asked ? 'Open' : 'Closed'
      if (moving) out[o.id] = { ...val(null, 'moving', 'Moving'), asked: side }
      else if (seen[o.feedback[asked ? 'on' : 'off']]) out[o.id] = val(side)
      else out[o.id] = { ...val(null, 'unknown', `Not ${'on' in o.feedback ? 'open' : 'closed'}`), relay: side }
    }
    for (const q of c.currents ?? []) {
      const a = q.sim + this.noise(0.00005)
      if (!q.scale) { out[q.id] = val(Number((a * 1000).toFixed(4))); continue }
      const [a0, v0, a1, v1] = q.scale, v = v0 + (a - a0) * (v1 - v0) / (a1 - a0)
      out[q.id] = val(Number((q.log ? 10 ** v : v).toPrecision(5)))
    }
    for (const q of c.rtds ?? []) out[q.id] = val(Number((q.sim + this.noise(0.05)).toFixed(3)))
    if (c.watchdog_s) out.watchdog = val('OK')
    return out
  }

  get(id: string): Dev {
    const x = this.S.devices.find(q => q.id === id)
    if (!x) throw new Refusal('No such device.', 404)
    return x
  }
  named(label: string) { return this.S.devices.find(x => slug(x.label) === slug(label)) }
  state(x: Dev): string { return !x.enabled ? 'off' : x.released ? 'released' : x.port.startsWith('sim:') ? 'ok' : 'stale' }
  specs(x: Dev) { return DRIVERS[x.driver].readings(x) }
  label(x: Dev, reading: string) { return x.readings[reading]?.label || this.specs(x).find(s => s.id === reading)?.label || reading }
  metric(x: Dev, s: Spec) { return `slowcontrol.${slug(x.label)}.${slug(x.readings[s.id]?.label || s.label)}` }
  private flagOf(x: Dev, s: Spec, f: 'graphite' | 'stats') { return x.readings[s.id]?.[f] ?? (f === 'graphite' && TREND.includes(s.kind)) }
  private store() {
    for (const x of this.S.devices) {
      const v = this.values.get(x.id) ?? {}
      for (const s of this.specs(x)) if (this.flagOf(x, s, 'graphite') && typeof v[s.id]?.value === 'number') this.d.pushMetric(this.metric(x, s), this.S.t * 1000, Number((v[s.id].value as number).toPrecision(4)))
    }
  }
  valueOf(x: Dev, reading: string): Val | null { return this.state(x) === 'ok' ? this.values.get(x.id)?.[reading] ?? null : null }

  describe(x: Dev): SlowDevice {
    const drv = DRIVERS[x.driver], shows = drv.words?.(x) ?? {}, { states, numbers } = kinds(x), v = this.values.get(x.id) ?? {}, state = this.state(x)
    return {
      id: x.id, label: x.label, driver: x.driver, driver_label: drv.label, kind: drv.kind, port: x.port, address: x.address,
      ...{ serial: { ...drv.serial, ...x.serial } }, enabled: x.enabled, poll_s: x.poll_s, info: x.info,
      connected: state === 'ok', last_ok: state === 'ok' ? this.S.t : null, state,
      error: state === 'stale' ? `${x.port}: ${NO_PORT}.` : state === 'released' ? 'Released: another computer may reserve it. Connect or Take over to take it back.' : null,
      readings: this.specs(x).map(s => ({
        id: s.id, label: this.label(x, s.id), default_label: s.label, unit: s.unit, kind: s.kind,
        value: v[s.id]?.value ?? null, status: (v[s.id]?.status ?? null) as any, text: v[s.id]?.text, at: v[s.id] ? this.S.t : null,
        words: [...(shows[s.id] ?? [])].sort(), test: states.has(s.id) ? 'word' : numbers.has(s.id) ? 'number' : null,
        graphite: this.flagOf(x, s, 'graphite'), stats: this.flagOf(x, s, 'stats'), metric: this.metric(x, s),
      })),
      read_only: !!x.config.read_only, actions: drv.actions(x).map(a => ({ ...a, params: [] })),
      held: Object.fromEntries(drv.actions(x).map(a => [a.id, this.blocks(x, a.id)]).filter(([, why]) => why)) as Record<string, string>,
      trips_now: this.rules(x).filter(r => this.trip(x, r).now && !this.safeAlready(x, r)).map(r => `${this.output(x, r)?.label ?? r.action}: ${this.trip(x, r).now}`),
      last_action: x.last_action,
    }
  }

  // ── interlocks.py ──
  requirements(x: Dev, action: string): Cond[] {
    const base = action.endsWith('_cycle') ? action.slice(0, -6) : null
    const all = base ? [action, `${base}_off`, `${base}_on`] : [action]
    return (x.config.requires ?? []).filter((r: Rule) => all.includes(r.action)).flatMap((r: Rule) => r.when.map(c => ({ ...c, message: r.message })))
  }
  /** Why a condition does not let a command through, or null. */
  private refuses(x: Dev, c: Cond): string | null {
    if (c.run === 'stopped') return this.d.running ? 'Not during a run.' : null
    const t = c.device ? this.named(c.device) : x
    if (!t) return `${c.device} is not a slow-control device here.`
    const name = `${t === x ? '' : `${t.label}: `}${this.label(t, c.reading)}`
    if (this.state(t) !== 'ok') return `${name} is not known now (${t.label} is not read).`
    const v = this.valueOf(t, c.reading)
    if (!v) return `${name} is not known now.`
    const shown = v.value ?? v.text, known = v.status === 'ok' || v.status === 'off'
    if ('is' in c) return known && matches(shown, c.is) ? null : `${name} must be ${c.is} (it is ${shown ?? 'unknown'}).`
    if ('is_not' in c) return known && !matches(shown, c.is_not) ? null : `${name} must not be ${c.is_not} (it is ${shown ?? 'unknown'}).`
    if (typeof v.value !== 'number') return `${name} has no value now.`
    if ('below' in c) return ['ok', 'underrange'].includes(v.status) && v.value < c.below ? null : `${name} must be below ${g(c.below)}.`
    return ['ok', 'overrange'].includes(v.status) && v.value > c.above ? null : `${name} must be above ${g(c.above)}.`
  }
  private why(x: Dev, conditions: Cond[]): string | null {
    for (const c of conditions) { const w = this.refuses(x, c); if (w) return c.message ? `${c.message} ${w}` : w }
    return null
  }
  /** Whether a condition holds now; null when it cannot be told. */
  private holds(x: Dev, c: Cond): boolean | null {
    const t = c.device ? this.named(c.device) : x
    const v = t ? this.valueOf(t, c.reading) : null
    if (!v) return null
    if ('is' in c || 'is_not' in c) {
      if (v.asked) return 'is_not' in c ? true : matches(v.asked, c.is) ? true : null
      if (!['ok', 'off'].includes(v.status) || v.value === null) return null
      return 'is' in c ? matches(v.value, c.is) : !matches(v.value, c.is_not)
    }
    if (typeof v.value !== 'number') return null
    const limit = c.below ?? c.above
    if (v.status === 'overrange') return v.value >= limit ? 'above' in c : null
    if (v.status === 'underrange') return v.value <= limit ? 'below' in c : null
    return v.status !== 'ok' ? null : 'above' in c ? v.value > limit : v.value < limit
  }
  private unit(x: Dev | undefined, reading: string) { return (x && this.specs(x).find(s => s.id === reading)?.unit) || '' }
  private words(x: Dev, c: Cond): string {
    if (c.run === 'stopped') return 'No run going'
    const t = c.device ? this.named(c.device) : x
    const name = `${c.device ? `${c.device}: ` : ''}${t ? this.label(t, c.reading) : c.reading}`
    const op = (Object.keys(OPS) as (keyof typeof OPS)[]).find(o => o in c)!
    return `${name} ${OPS[op]} ${typeof c[op] === 'number' ? g(c[op]) : c[op]}${(op === 'below' || op === 'above') && this.unit(t, c.reading) ? ` ${this.unit(t, c.reading)}` : ''}`
  }
  private nowText(x: Dev, c: Cond): string {
    if (c.run === 'stopped') return this.d.running ? 'Not during a run.' : 'no run'
    const t = c.device ? this.named(c.device) : x
    if (!t) return 'not here'
    if (this.state(t) !== 'ok') return 'not read'
    const v = this.valueOf(t, c.reading)
    if (!v) return 'not known'
    if (v.text && v.status !== 'ok') return v.text
    if (typeof v.value !== 'number') return String(v.value ?? v.text ?? 'not known')
    const a = Math.abs(v.value), u = this.unit(t, c.reading)
    return `${(a >= 1e-3 && a < 1e5) || a === 0 ? g(Number(v.value.toPrecision(4))) : v.value.toExponential(1).replace(/e([+-])(\d)$/, 'e$10$2')}${u ? ` ${u}` : ''}`
  }
  private actionText(x: Dev, action: string) {
    const a = [...DRIVERS[x.driver].actions(x), ...(x.driver === 'ni_cdaq' ? chassisActions(x.config) : [])].find(q => q.id === action)
    return !a ? action : a.reading ? `${this.label(x, a.reading)}: ${a.label}` : a.label
  }
  /** Conditions naming another device that it can never tell (foreign_word_problems). */
  private judge() {
    for (const x of this.S.devices) for (const kind of ['requires', 'protect']) for (const r of (x.config[kind] ?? []) as Rule[]) for (const c of r.when) {
      if (!c.device) continue
      const t = this.named(c.device), what = `${x.label}: the ${kind === 'requires' ? 'interlock' : 'trip'} of ${this.actionText(x, r.action)}`
      if (!t) throw new Refusal(`${what}: no device "${c.device}" here.`)
      if (!this.specs(t).some(s => s.id === c.reading)) throw new Refusal(`${what}: ${c.device} has no channel "${c.reading}".`)
      const { states, numbers } = kinds(t), name = `${c.device}: ${this.label(t, c.reading)}`, isNumber = 'below' in c || 'above' in c
      if (!states.has(c.reading) && !numbers.has(c.reading)) throw new Refusal(`${what}: ${name} is not measured (it needs both end switches).`)
      if (isNumber && !numbers.has(c.reading)) throw new Refusal(`${what}: ${name} is a word, not a number.`)
      if (!isNumber && !states.has(c.reading)) throw new Refusal(`${what}: ${name} is a number, not a word.`)
      const shows = DRIVERS[t.driver].words?.(t)[c.reading], w = c.is ?? c.is_not
      if (!isNumber && shows && !shows.some(q => matches(q, w))) throw new Refusal(`${what}: "${w}" is not a state of ${name} (it shows ${[...shows].sort().join(', ')}).`)
    }
  }
  /** Rules of other devices that name this one. */
  naming(x: Dev): string[] {
    return this.S.devices.filter(q => q !== x).flatMap(q => ['requires', 'protect'].flatMap(kind => ((q.config[kind] ?? []) as Rule[])
      .filter(r => r.when.some(c => c.device && slug(c.device) === slug(x.label))).map(r => `${q.label}: the ${kind === 'requires' ? 'interlock' : 'trip'} of ${this.actionText(q, r.action)}`)))
  }
  interlocks(x: Dev): SlowInterlocks {
    const whole = { ...x, config: { ...x.config, read_only: false } }
    return {
      read_only: !!x.config.read_only,
      actions: DRIVERS[x.driver].actions(whole).map(a => {
        const seen: string[] = []
        const conditions = this.requirements(x, a.id).flatMap(({ message, ...when }) => {
          const key = JSON.stringify(when)
          if (seen.includes(key)) return []
          seen.push(key)
          const why = this.refuses(x, when)
          return [{ when: when as SlowCondition, message, text: this.words(x, when), ok: why === null, why, now: this.nowText(x, when) }]
        })
        const held = this.blocks(x, a.id)
        if (held) conditions.push({ when: {} as SlowCondition, message: '', text: 'Its trip', ok: false, why: held, now: held })
        return { id: a.id, label: a.label, reading: a.reading, target: a.reading ? this.label(x, a.reading) : x.label, allowed: conditions.every(c => c.ok), conditions }
      }),
      requires: clone(x.config.requires ?? []) as SlowRule[], protect: clone(x.config.protect ?? []) as SlowTripRule[],
      trips: this.rules(x).map((r, index) => {
        const st = this.trip(x, r)
        return {
          index, action: r.action, target: this.output(x, r)?.label ?? r.action, lost_s: r.lost_s, message: r.message ?? '',
          conditions: r.when.map(c => ({ when: c as SlowCondition, text: this.words(x, c), holds: this.holds(x, c), now: this.nowText(x, c) })),
          tripped: st.tripped, at: st.at, why: st.why, danger_now: st.now, sent: st.sent, confirmed: st.confirmed, failed: st.failed, released: this.safeAlready(x, r),
        }
      }),
      safe_actions: [...safeActions(x.config)].map(([id, o]) => ({ id, label: `${o.label}: ${o.invert ? o.on : o.off}` })),
    }
  }

  // ── protection.py: the trips ──
  private rules(x: Dev): SlowTripRule[] { return x.config.protect ?? [] }
  private trip(x: Dev, r: { action: string }): Trip { return (this.S.trips[`${x.id} ${r.action}`] ??= freshTrip()) }
  private output(x: Dev, r: { action: string }): any { return safeActions(x.config).get(r.action) }
  private safeAlready(x: Dev, r: { action: string }) {
    const o = this.output(x, r), v = o && this.valueOf(x, o.id)
    if (!v) return false
    const word = o.feedback ? (o.invert ? 'Open' : 'Closed') : stateWord(o.invert ? o.on : o.off)
    return v.value === word || (v.status === 'unknown' && v.relay === word)
  }
  private danger(x: Dev, r: SlowTripRule, st: Trip): { why: string | null; lost: boolean } {
    const unknown: Cond[] = []
    for (const c of r.when as Cond[]) {
      const h = this.holds(x, c)
      if (h) { st.since = {}; return { why: `${this.words(x, c)} (now ${this.nowText(x, c)})`, lost: false } }
      if (h === null) unknown.push(c)
    }
    const now = this.S.t
    st.since = Object.fromEntries(unknown.map(c => [JSON.stringify(c), st.since[JSON.stringify(c)] ?? now]))
    for (const c of unknown) {
      const waited = now - st.since[JSON.stringify(c)]
      if (r.lost_s && waited >= r.lost_s) return { why: `${this.words(x, c)}: not known for ${g(r.lost_s)} s (${this.nowText(x, c)})`, lost: true }
      if (!r.lost_s && waited >= 10) this.tell(x, r, st, `lost ${JSON.stringify(c)}`, `${x.label}: ${this.output(x, r)?.label}: watched reading lost (${this.words(x, c)}): nothing released`)
    }
    return { why: null, lost: false }
  }
  private tell(x: Dev, r: SlowTripRule, st: Trip, key: string, said: string) {
    if (st.told.includes(key)) return
    st.told.push(key)
    this.announce(x, said, r.message)
  }
  private announce(x: Dev, title: string, message?: string) {
    this.d.logEvent({ kind: 'alert', title, lines: [...(message ? [message] : []), 'Not delivered: the demo never sends messages (nothing leaves your browser).'],
      rule_id: 'slow_control_trip', rule_type: 'slow_control_trip', subject: x.label, deliveries: {} })
    this.audit('slow_control.trip', title, 'POST', '')
  }
  private guard() {
    for (const x of this.S.devices) for (const r of this.rules(x)) {
      const st = this.trip(x, r), target = `${x.label}: ${this.output(x, r)?.label}`, now = this.S.t
      if (this.state(x) !== 'ok') { this.tell(x, r, st, 'unread', `${x.label} is not read (${this.state(x)}): its trips cannot act`); continue }
      const { why, lost } = this.danger(x, r, st)
      st.now = why
      if (!why) st.told = st.told.filter(k => k.startsWith('lost ') && k.slice(5) in st.since)
      if (st.tripped) {
        if (this.safeAlready(x, r)) st.confirmed = true
        else if (now - (st.sent_at ?? 0) >= 10) { this.write(x, this.output(x, r), this.output(x, r).invert); st.sent_at = now }
        continue
      }
      if (!why || this.safeAlready(x, r)) continue
      if (x.config.read_only) { this.tell(x, r, st, 'read only', `${target} would be released: ${why} (read only: nothing sent)`); continue }
      Object.assign(st, { tripped: true, at: now, why, lost, sent: true, sent_at: now, confirmed: false, failed: null })
      this.write(x, this.output(x, r), this.output(x, r).invert)
      x.last_action = { action: r.action, label: this.output(x, r).invert ? this.output(x, r).on : this.output(x, r).off, by: 'protection', at: now, ok: true, message: `${target} released.` }
      this.values.set(x.id, this.read(x))
      this.announce(x, `${target} tripped: ${why}`, r.message)
    }
  }
  blocks(x: Dev, action: string): string | null {
    for (const r of this.rules(x)) {
      const o = this.output(x, r)
      if (!o || action === r.action || ![`${o.id}_on`, `${o.id}_off`, `${o.id}_cycle`].includes(action)) continue
      const st = this.trip(x, r)
      if (st.tripped) return `${o.label} tripped (${st.why}): acknowledge the trip first.`
      for (const c of r.when as Cond[]) {
        const h = this.holds(x, c)
        if (h !== false) return `${o.label} would trip: ${this.words(x, c)} (${h ? 'now ' : 'not known: '}${this.nowText(x, c)}).`
      }
    }
    return null
  }
  acknowledge(x: Dev, index: number) {
    const r = this.rules(x)[index]
    if (!r) throw new Refusal('No such trip.', 404)
    for (const c of r.when as Cond[]) {
      const h = this.holds(x, c)
      if (h !== false) throw new Refusal(`Still: ${this.words(x, c)} (${h ? `now ${this.nowText(x, c)}` : 'not known now'}). The trip stays.`, 409, 'tripped')
    }
    this.S.trips[`${x.id} ${r.action}`] = freshTrip()
  }

  // ── commands.py ──
  private write(x: Dev, o: any, on: boolean) {
    const level = on !== o.invert, l = ((x.lines ??= {})[o.line] ??= { level: false, at: 0 })
    if (l.level !== level) x.lines[o.line] = { level, at: this.S.t }
  }
  private switchOnAgain() {
    const S = this.S
    for (const c of S.cycles.filter(q => q.at <= S.t)) {
      S.cycles = S.cycles.filter(q => q !== c)
      const x = S.devices.find(q => q.id === c.device), o = (x?.config.outputs ?? []).find((q: any) => q.id === c.output)
      if (!x || !o) continue
      const why = this.why(x, this.requirements(x, `${o.id}_on`)) ?? this.blocks(x, `${o.id}_on`)
      if (why) x.last_action = { action: `${o.id}_cycle`, label: 'Power cycle', by: 'demo', at: S.t, ok: false, message: `${x.label} refused: ${o.label} was switched ${o.off.toLowerCase()} and is left so: ${why}` }
      else this.write(x, o, true)
      this.values.set(x.id, this.read(x))
    }
  }
  private command(x: Dev, action: string): string {
    const S = this.S
    if (x.driver.startsWith('pfeiffer_tpg')) {
      const [, n, sw] = /^gauge(\d)_(on|off)$/.exec(action)!
      x.off = (x.off ?? []).filter(q => q !== Number(n))
      if (sw === 'off') x.off.push(Number(n))
      return `Gauge ${n} ${sw}.`
    }
    if (x.driver === 'ni_cdaq') {
      if (action === 'watchdog_clear') return 'Watchdog cleared: the relays stay off until switched.'
      const m = /^(.*)_(on|off|cycle)$/.exec(action)!, o = x.config.outputs.find((q: any) => q.id === m[1])
      this.write(x, o, m[2] === 'on')
      if (m[2] !== 'cycle') return `${o.label}: ${(m[2] === 'on' ? o.on : o.off).toLowerCase()}.`
      S.cycles.push({ device: x.id, output: o.id, at: S.t + o.cycle_s })
      return `${o.label}: ${o.off.toLowerCase()}, ${g(o.cycle_s)} s, ${o.on.toLowerCase()}.`
    }
    if (x.driver === 'leybold_cryo') {
      if (action === 'regenerate') {
        if (!S.scroll.on) throw new DeviceRefused('N1: not possible now (e.g. backing pump not running)')
        S.cryo.regen = true
        return 'Total regeneration started.'
      }
      S.cryo.regen = false
      if (action === 'stop_regeneration') return 'Regeneration quit.'
      S.cryo.on = action === 'cool_down'
      return S.cryo.on ? 'Cool down sent.' : 'Off sent: the pump warms up.'
    }
    const pump = x.driver === 'edwards_nxds' ? S.scroll : x.driver === 'edwards_next' ? S.next : S.turbo
    switch (action) {
      case 'start':
        if (x.driver === 'pfeiffer_turbo' && S.fore > 10) throw new DeviceRefused('it would not start: not possible now (is the backing pump running and the fore line pumped down?)')
        pump.on = true
        return 'Start sent.'
      case 'stop': pump.on = false; return 'Stop sent.'
      case 'standby_on': pump.standby = true; return 'Standby on.'
      case 'standby_off': pump.standby = false; return 'Standby off.'
      case 'standby': pump.standby = true; return 'Standby speed set.'
      default: pump.standby = false; return 'Full speed set.'
    }
  }
  act(x: Dev, action: string, confirm: unknown): Res {
    const a = DRIVERS[x.driver].actions(x).find(q => q.id === action)
    if (!a) throw new Refusal(`${x.label} has no action "${action.slice(0, 30)}".`, 404)
    const target = a.reading ? this.label(x, a.reading) : x.label
    if (a.danger && words(typeof confirm === 'string' ? confirm : '').toLowerCase() !== target.toLowerCase()) {
      throw new Refusal(`${a.label} needs ${target === x.label ? 'the device name' : `"${target}"`} as confirmation: send "confirm": "${target}".`, 400, 'confirm')
    }
    if (!x.enabled) throw new Refusal(`Reading is off for ${x.label}. Switch it on first.`, 409)
    if (this.state(x) !== 'ok') throw new Refusal(`${x.label} has not answered recently: nothing was sent.`, 409)
    const held = this.blocks(x, action)
    if (held) throw new Refusal(held, 409, 'tripped')
    const refusal = this.why(x, this.requirements(x, action))
    if (refusal) throw new Refusal(`${a.label} refused: ${refusal} Nothing was sent.`, 409, 'interlock')
    let result: { ok: boolean; message: string }
    try { result = { ok: true, message: this.command(x, action) } } catch (e) {
      if (!(e instanceof DeviceRefused)) throw e
      result = { ok: false, message: `${x.label} refused: ${e.message}` }
    }
    this.values.set(x.id, this.read(x))
    x.last_action = { action, label: a.label, by: 'demo', at: this.S.t, ...result }
    this.audit('slow_control.device_action', `${x.label}: ${a.reading ? `${target}: ` : ''}${a.label}`, 'POST', `/slow_control/devices/${x.id}/actions/${action}`, result.ok ? 200 : 502)
    return ok(result, result.ok ? 200 : 502)
  }

  // ── changes ──
  audit(action: string, summary: string, method: string, path: string, status = 200) {
    // The audit trail is a family of its own (a chunk): written once it is there.
    void import('./admin').then(m => m.audit(this.d, { action, kind: 'settings', summary, method, path, status })).catch(() => {})
  }
  private checkLabel(raw: unknown, own?: Dev): string {
    const label = words(raw).slice(0, 60)
    if (!label) throw new Refusal('Give the device a name.')
    const taken = this.S.devices.find(x => x !== own && slug(x.label) === slug(label))
    if (taken) throw new Refusal(`The name "${taken.label}" is taken.`, 409)
    return label
  }
  private poll(raw: unknown): number {
    const n = typeof raw === 'boolean' ? NaN : Number(raw)
    if (!Number.isFinite(n)) throw new Refusal('The read interval is a number of seconds.')
    if (n < 1 || n > 3600) throw new Refusal('The read interval is from 1 to 3600 s.')
    return n
  }
  /** Do a change whole or not at all. */
  whole<T>(change: () => T): T {
    const S = this.S, before = clone([S.devices, S.scheme, S.trips, S.cycles] as const)
    try { return change() } catch (e) {
      [S.devices, S.scheme, S.trips, S.cycles] = before as any
      this.refresh()
      throw e
    }
  }
  add(b: Cond, probe = true): Dev {
    const S = this.S, drv = DRIVERS[String(b.driver ?? '')]
    if (!drv) throw new Refusal(`Choose the kind of device: ${Object.keys(DRIVERS).join(', ')}.`)
    const port = String(b.port ?? '').trim(), chassis = /^(daqmx:|sim:ni_cdaq:)/.test(port)
    if (!PORT_NAME.test(port) || port.includes('..') || chassis !== (drv.link === 'daqmx')) {
      throw new Refusal(drv.link === 'daqmx' ? 'Give the chassis, e.g. daqmx:192.168.100.44.' : 'Give the serial port, e.g. /dev/ttyUSB0, /dev/serial/by-id/… or COM3.')
    }
    if (S.devices.length >= 50) throw new Refusal('At most 50 devices.')
    const label = this.checkLabel(b.label ?? drv.label)
    let address: number | null = null
    if (drv.address) {
      address = b.address === undefined || b.address === null || b.address === '' ? drv.address.default : Number(b.address)
      if (!Number.isInteger(address)) throw new Refusal('The address is a whole number.')
      if (address < drv.address.min || address > drv.address.max) throw new Refusal(`The address is from ${drv.address.min} to ${drv.address.max}.`)
    }
    for (const x of S.devices.filter(q => q.port.toLowerCase() === port.toLowerCase())) {
      if (!drv.address || !DRIVERS[x.driver].address) throw new Refusal(`${port} is already used by ${x.label}.`, 409)
      if (x.address === address) throw new Refusal(`${x.label} already has address ${address} on ${port}.`, 409)
    }
    const answers = this.answers(port, drv.key, address)
    if (probe && !answers) {
      if (!port.startsWith('sim:') && !b.force) throw new Refusal(`No ${drv.label} answered on ${port}: ${NO_PORT}. Add it anyway to see how it is set up.`, 409, 'no_answer')
      if (!b.force) throw new Refusal(`No ${drv.label} answered on ${port}. Check the cable and the serial settings, or add it anyway.`, 409, 'no_answer')
    }
    const x: Dev = { id: this.d.newId('').slice(-8), label, driver: drv.key, port, address, serial: isObj(b.serial) ? { ...b.serial } : {}, poll_s: this.poll(b.poll_s ?? 2),
      enabled: b.enabled !== false, info: answers ? drv.info(address) : {}, readings: {}, config: {}, last_action: null, ...(drv.link === 'daqmx' ? { lines: {} } : {}) }
    x.config = checkConfig(x, b.config)
    S.devices.push(x)
    return x
  }
  private answers(port: string, driver: string, address: number | null) {
    const m = /^sim:([a-z0-9_]+):\d+$/.exec(port)
    return !!m && m[1] === driver && (address === null || address === 1 || (driver === 'pfeiffer_turbo' && address === 2))
  }
  update(x: Dev, b: Cond) {
    const old = this.specs(x).map(s => this.metric(x, s)), oldIds = this.specs(x).map(s => s.id), name = x.label
    if ('poll_s' in b) x.poll_s = this.poll(b.poll_s)
    if ('label' in b) {
      const label = this.checkLabel(b.label, x)
      x.label = label
      const same = (n: unknown) => typeof n === 'string' && slug(n) === slug(name)
      for (const q of this.S.devices) for (const kind of ['requires', 'protect']) for (const r of (q.config[kind] ?? []) as Rule[]) for (const c of r.when) if (same(c.device)) c.device = label
      for (const i of this.S.scheme?.items ?? []) if (same(i.device)) i.device = label
    }
    if ('enabled' in b) { x.enabled = !!b.enabled; if (x.enabled) x.released = false }
    if ('config' in b) {
      // Channels saved without the rules keep the stored rules.
      const raw = isObj(b.config) ? { ...Object.fromEntries(['requires', 'protect'].filter(k => k in x.config && !(k in b.config)).map(k => [k, x.config[k]])), ...b.config } : b.config
      x.config = checkConfig(x, raw)
      const here = new Set(this.specs(x).map(s => s.id)), rules = new Set(this.rules(x).map(r => `${x.id} ${r.action}`))
      for (const k of Object.keys(x.readings)) if (!here.has(k)) delete x.readings[k]
      for (const k of Object.keys(this.S.trips)) if (k.startsWith(`${x.id} `) && !rules.has(k)) delete this.S.trips[k]
    }
    if (x.config.watchdog_s && x.poll_s * 2 > x.config.watchdog_s) throw new Refusal(`The watchdog (${g(x.config.watchdog_s)} s) needs the chassis read at least every ${g(x.config.watchdog_s / 2)} s (now every ${g(x.poll_s)} s).`)
    if ('readings' in b) {
      if (!isObj(b.readings)) throw new Refusal('readings maps a reading to its name and where it goes.')
      for (const [id, given] of Object.entries(b.readings)) {
        if (!this.specs(x).some(s => s.id === id) || !isObj(given)) throw new Refusal(`No reading "${id.slice(0, 30)}" on this device.`)
        const r = (x.readings[id] ??= {})
        if ('label' in given) { const l = words(given.label).slice(0, 60); if (l) r.label = l; else delete r.label }
        for (const f of ['graphite', 'stats'] as const) if (f in given) r[f] = !!given[f]
        if (r.stats) r.graphite = true
      }
      const labels = this.specs(x).map(s => slug(this.label(x, s.id)))
      if (new Set(labels).size !== labels.length) throw new Refusal('Two readings of this device would have the same name.')
    }
    this.judge()
    // Its stored values and its columns of stats.csv go by its name.
    const paths = this.specs(x).map(s => ({ s, path: this.metric(x, s), was: old[oldIds.indexOf(s.id)] }))
    if (paths.some(q => q.was && q.was !== q.path) && this.d.running && this.d.stats.paths.some(q => old.includes(q.path))) throw new Refusal('Its readings are in stats.csv: rename it once the run has stopped.', 409)
    for (const q of paths) {
      if (!q.was || q.was === q.path) continue
      const m = this.d.metrics.get(q.was)
      if (m) { this.d.metrics.delete(q.was); this.d.metrics.set(q.path, m) }
    }
    this.syncStats(old, x)
    this.refresh()
  }
  private syncStats(old: string[], x: Dev | null) {
    const stats = this.d.stats
    stats.paths = stats.paths.filter(p => !old.includes(p.path))
    if (x) for (const s of this.specs(x)) if (this.flagOf(x, s, 'stats')) stats.paths.push({ path: this.metric(x, s), alias: `${x.label} ${this.label(x, s.id)}`, unit: s.unit, enabled: true })
  }
  remove(x: Dev, force: boolean) {
    const named = this.naming(x)
    if (named.length) return fail(409, { message: `Named by ${named.slice(0, 3).join('; ')}${named.length > 3 ? ' and others' : ''}: change those rules first.`, code: 'used_by_interlocks', rules: named })
    const rules = this.watching(x)
    if (rules.length && !force) return fail(409, { message: `Used by the alert rule ${rules.slice(0, 3).map(n => `"${n}"`).join(', ')}${rules.length > 3 ? ' and others' : ''}.`, code: 'used_by_rules', rules })
    this.syncStats(this.specs(x).map(s => this.metric(x, s)), null)
    this.S.devices = this.S.devices.filter(q => q !== x)
    for (const k of Object.keys(this.S.trips)) if (k.startsWith(`${x.id} `)) delete this.S.trips[k]
    return ok({ id: x.id, label: x.label })
  }
  watching(x: Dev): string[] {
    return this.d.rules.filter(r => (r.params as Cond)?.source === 'slow_control' && (r.params as Cond).device === x.id).map(r => r.name || r.id)
  }

  // ── setups.py ──
  export(): SetupFile {
    return {
      devices: this.S.devices.map(x => ({ label: x.label, driver: x.driver, port: x.port, ...(x.address === null ? {} : { address: x.address }), ...(Object.keys(x.serial).length ? { serial: x.serial } : {}),
        poll_s: x.poll_s, enabled: x.enabled, ...(Object.keys(x.config).length ? { config: clone(x.config) } : {}), ...(Object.keys(x.readings).length ? { readings: clone(x.readings) } : {}) })),
      ...(this.S.scheme ? { scheme: clone(this.S.scheme) } : {}),
    }
  }
  load(raw: unknown, simulated = false): { added: string[]; updated: string[]; scheme: boolean } {
    if (!isObj(raw) || !Array.isArray(raw.devices) || !raw.devices.length || !raw.devices.every(isObj)) throw new Refusal('A setup file is {"devices": [...]}.')
    const added: string[] = [], updated: string[] = [], nothing = ' Nothing was loaded.'
    return this.whole(() => {
      try {
        const seen = new Set<string>()
        for (const [i, given] of (raw.devices as Cond[]).entries()) {
          const e = simulated ? { ...given, port: `sim:${given.driver}:${i + 1}` } : given
          const label = words(e.label)
          if (seen.has(label.toLowerCase())) throw new Refusal(`The setup names ${label || e.driver || 'a device'} twice.`)
          seen.add(label.toLowerCase())
          const old = this.S.devices.find(x => x.label.toLowerCase() === label.toLowerCase())
          if (old && (old.driver !== e.driver || old.port !== e.port)) throw new Refusal(`${label} is already here with another driver or port: remove it first.`, 409)
          const x = old ?? this.add(e, false)
          if (old) { if ('config' in e) x.config = checkConfig(x, e.config); if ('poll_s' in e) x.poll_s = this.poll(e.poll_s) }
          if (isObj(e.readings)) for (const [id, r] of Object.entries(e.readings)) if (isObj(r) && this.specs(x).some(s => s.id === id)) x.readings[id] = { ...r }
          ;(old ? updated : added).push(x.label)
        }
        this.judge()
        if ('scheme' in raw) this.S.scheme = raw.scheme === null || raw.scheme === undefined ? null : checkScheme(raw.scheme)
      } catch (e) {
        if (e instanceof Refusal) throw new Refusal(e.message + nothing, e.status, e.code)
        throw e
      }
      this.refresh()
      return { added, updated, scheme: isObj(raw.scheme) }
    })
  }

  // ── finding devices ──
  ports() {
    return Object.entries(PORTS).map(([key, description]) => {
      const port = `sim:${key}:1`, owner = this.S.devices.find(x => x.port === port)
      return { port, description, hwid: 'simulated', simulated: true, ...(owner ? { in_use_by: owner.label } : {}) }
    })
  }
  discover(b: Cond) {
    if (this.discovery().state === 'running') throw new Refusal('Already looking.', 409)
    const free = this.ports().filter(p => !p.in_use_by).map(p => p.port)
    this.S.discovery = { at: this.now(), ports: Array.isArray(b.ports) && b.ports.length ? free.filter(p => b.ports.includes(p)) : free,
      keys: Array.isArray(b.drivers) && b.drivers.length ? b.drivers : Object.keys(DRIVERS) }
    return this.discovery()
  }
  discovery() {
    const q = this.S.discovery
    if (!q) return { state: 'idle', found: [], tried: 0, total: 0, message: '' }
    const tried = Math.min(q.ports.length, Math.floor((this.now() - q.at) / PROBE_S)), done = tried >= q.ports.length
    const found = q.ports.slice(0, tried).flatMap(port => {
      const drv = DRIVERS[port.split(':')[1]]
      if (!q.keys.includes(drv.key)) return []
      return (drv.key === 'pfeiffer_turbo' ? [1, 2] : [drv.address?.default ?? null]).map(address => {
        const info = drv.info(address)
        return { port, driver: drv.key, driver_label: drv.label, model: info.model ?? '', channels: info.channels ?? null, address, info }
      })
    })
    return { state: done ? 'done' : 'running', found, tried, total: q.ports.length,
      message: !done ? `Looking on ${q.ports.length} port(s)…` : found.length ? `Found ${found.length} device${found.length === 1 ? '' : 's'}.` : 'Nothing answered. Check cables, power and serial enable.' }
  }

  /** metrics_offered(): every numeric reading, by the name it is stored under. */
  metrics() {
    return this.S.devices.flatMap(x => this.specs(x).filter(s => s.kind !== 'state' && this.values.get(x.id)?.[s.id]?.status !== 'no_sensor').map(s => ({
      metric: this.metric(x, s), device: x.id, device_label: x.label, reading: s.id, label: `${x.label}: ${this.label(x, s.id)}`, unit: s.unit, kind: s.kind, stored: this.flagOf(x, s, 'graphite'),
    })))
  }
  /** What an alert rule reads: a gauge past its range counts only where that settles the question. */
  forRule(p: Cond): { value: number | null; at: number | null } | null {
    this.advance()
    const m = this.metrics().find(q => (p.device && p.reading ? q.device === p.device && q.reading === p.reading : q.metric === p.metric))
    const x = m && this.S.devices.find(q => q.id === m.device), v = x && this.valueOf(x, m.reading)
    if (!v) return null
    const at = this.S.t, n = typeof v.value === 'number' ? v.value : null, none = { value: null, at: null }
    if (n === null) return none
    if (v.status !== 'underrange' && v.status !== 'overrange') return { value: n, at }
    if (p.condition === 'no_data') return { value: n, at }
    const below = v.status === 'underrange', beyond = n * (below ? 1 - 1e-9 : 1 + 1e-9)
    if (p.condition === 'above') return below ? (n <= p.threshold ? { value: n, at } : none) : n >= p.threshold ? { value: beyond, at } : none
    if (p.condition === 'below') return below ? (n <= p.threshold ? { value: beyond, at } : none) : n >= p.threshold ? { value: n, at } : none
    if (p.condition === 'outside' && (below ? n <= p.low : n >= p.high)) return { value: beyond, at }
    return none
  }
}

// ── the routes (routes.py) ─────────────────────────────────────────────────

export default function slowControl(r: Router, d: Daq) {
  const M = new Manager(d)
  d.onAdvance.push(() => M.advance())
  d.slowControl = { reading: p => M.forRule(p), found: p => M.metrics().find(q => (p.device && p.reading ? q.device === p.device && q.reading === p.reading : q.metric === p.metric)) ?? null }

  const guard = (f: () => Res) => (): Res => {
    try { M.advance(); return f() } catch (e) {
      if (e instanceof Refusal) return fail(e.status, { message: e.message, ...(e.code ? { code: e.code } : {}) })
      throw e
    }
  }
  const at = '/slow_control/devices/<device_id>'
  const simulated = (q: Record<string, string>) => ['1', 'true'].includes(q.simulated ?? '')
  const confirmed = (x: Dev, b: unknown, what: string) => {
    if (words(body(b).confirm).toLowerCase() !== x.label.toLowerCase()) throw new Refusal(`${what} needs the device name as confirmation: send "confirm": "${x.label}".`, 400, 'confirm')
    if (DRIVERS[x.driver].link !== 'daqmx') throw new Refusal(`${x.label} is not a chassis: nothing to ${what.toLowerCase()}.`)
  }

  r.get('/slow_control/drivers', () => ok(Object.values(DRIVERS).map(({ readings, actions, words: _w, info: _i, serial: s, ...rest }) => {
    const sample = { info: {}, config: {} } as Dev
    return { ...rest, serial_defaults: s, readings_template: readings(sample), actions: actions(sample).map(a => ({ ...a, params: [] })) }
  })))
  r.get('/slow_control/ports', () => guard(() => ok(M.ports()))())
  r.post('/slow_control/discover', q => guard(() => {
    const b = body(q.body)
    if ((b.ports != null && !Array.isArray(b.ports)) || (b.drivers != null && !Array.isArray(b.drivers))) throw new Refusal('ports and drivers are lists.')
    return ok(M.discover(b), 202)
  })())
  r.get('/slow_control/discover', () => guard(() => ok(M.discovery()))())
  r.get('/slow_control/devices', () => guard(() => ok(M.S.devices.map(x => M.describe(x))))())
  r.post('/slow_control/devices', q => guard(() => {
    const x = M.add(body(q.body))
    M.update(x, {})
    M.audit('slow_control.add_device', `Added the slow-control device ${x.label}`, 'POST', '/slow_control/devices', 201)
    return ok(M.describe(x), 201)
  })())
  r.put(at, (q, p) => guard(() => {
    const id = M.get(p.device_id).id
    M.whole(() => M.update(M.get(id), body(q.body)))
    M.audit('slow_control.update_device', `Changed the slow-control device ${M.get(id).label}`, 'PUT', `/slow_control/devices/${id}`)
    return ok(M.describe(M.get(id)))
  })())
  r.delete(at, (q, p) => guard(() => {
    const x = M.get(p.device_id), out = M.remove(x, ['1', 'true'].includes(q.query.force ?? ''))
    if (out.status === 200) M.audit('slow_control.remove_device', `Removed the slow-control device ${x.label}`, 'DELETE', `/slow_control/devices/${x.id}`)
    return out
  })())
  r.get(`${at}/rules`, (_q, p) => guard(() => ok({ rules: d.rules.length ? M.watching(M.get(p.device_id)) : [] }))())
  r.post(`${at}/actions/<action>`, (q, p) => guard(() => M.act(M.get(p.device_id), p.action, body(q.body).confirm))())
  r.post(`${at}/connect`, (_q, p) => guard(() => { const x = M.get(p.device_id); if (!x.enabled) throw new Refusal(`Reading is off for ${x.label}. Switch it on first.`, 409); x.released = false; M.update(x, {}); return ok(M.describe(x)) })())
  r.post(`${at}/take_over`, (q, p) => guard(() => { const x = M.get(p.device_id); confirmed(x, q.body, 'Take over'); x.released = false; M.update(x, {}); return ok(M.describe(x)) })())
  r.post(`${at}/release`, (q, p) => guard(() => { const x = M.get(p.device_id); confirmed(x, q.body, 'Release'); x.released = true; M.update(x, {}); return ok(M.describe(x)) })())
  r.get(`${at}/config`, (_q, p) => guard(() => ok({ config: clone(M.get(p.device_id).config) }))())
  r.get(`${at}/interlocks`, (_q, p) => guard(() => ok(M.interlocks(M.get(p.device_id))))())
  for (const [path, key] of [['interlocks', 'requires'], ['protect', 'protect']] as const) {
    r.put(`${at}/${path}`, (q, p) => guard(() => {
      const list = body(q.body)[key], x = M.get(p.device_id)
      if (!Array.isArray(list)) throw new Refusal(`${key} is a list.`)
      M.whole(() => M.update(M.get(x.id), { config: { ...M.get(x.id).config, [key]: list } }))
      return ok(M.interlocks(M.get(x.id)))
    })())
  }
  r.post(`${at}/trips/<int:index>/ack`, (q, p) => guard(() => {
    const x = M.get(p.device_id), wanted = body(q.body).action, index = Number(p.index)
    if (wanted !== undefined && wanted !== null && x.config.protect?.[index]?.action !== wanted) throw new Refusal('The trips were changed meanwhile: look again.', 409)
    M.acknowledge(x, index)
    M.audit('slow_control.acknowledge_trip', `Acknowledged a trip of ${x.label}`, 'POST', `/slow_control/devices/${x.id}/trips/${index}/ack`)
    return ok(M.interlocks(x))
  })())
  // Every stored device of the demo loads: there is nothing to say here, and nothing to take out.
  r.get('/slow_control/status', () => ok({ unloaded: [], load_error: null, notes: [] }))
  r.delete('/slow_control/unloaded/<path:label>', () => fail(404, { message: 'No such stored device.' }))
  r.get('/slow_control/scheme', () => guard(() => ok({ scheme: M.S.scheme }))())
  r.put('/slow_control/scheme', q => guard(() => {
    const raw = body(q.body).scheme
    M.S.scheme = raw === null || raw === undefined ? null : checkScheme(raw)
    return ok({ scheme: M.S.scheme })
  })())
  r.get('/slow_control/setup', () => guard(() => ok(M.export()))())
  r.post('/slow_control/setup', q => guard(() => ok(M.load(q.body, simulated(q.query))))())
  r.get('/slow_control/setups', () => guard(() => ok([...Object.keys(M.S.saved).sort().map(name => ({ name, where: 'saved' })), ...(M.S.saved[EXAMPLE] ? [] : [{ name: EXAMPLE, where: 'example' }])]))())
  const setupName = (raw: string) => {
    const name = words(raw)
    if (!name || name.startsWith('.') || /[/\\:*?"<>|]/.test(name) || name.length > 80) throw new Refusal('A setup name is a few words, without / \\ : * ? " < > |.')
    return name
  }
  r.put('/slow_control/setups/<path:name>', (_q, p) => guard(() => { const name = setupName(p.name); M.S.saved[name] = M.export(); return ok({ name }) })())
  r.post('/slow_control/setups/<path:name>/load', (q, p) => guard(() => {
    const name = setupName(p.name), file = M.S.saved[name] ?? (name === EXAMPLE ? DEMO_SETUP : null)
    if (!file) throw new Refusal(`No setup named ${name} on this computer.`, 404)
    // The demo's own files are on simulated ports already: "on simulated ports" keeps them.
    return ok(M.load(clone(file), simulated(q.query) && file.devices.some(x => !String(x.port).startsWith('sim:'))))
  })())
  r.get('/slow_control/history', q => guard(() => {
    const minutes = Number(q.query.minutes ?? 60)
    if (!Number.isFinite(minutes)) throw new Refusal('minutes is a number.')
    const x = M.get(q.query.device ?? ''), s = M.specs(x).find(y => y.id === q.query.reading), m = s && d.metrics.get(M.metric(x, s))
    const since = d.clock.now() / 1000 - Math.max(1, Math.min(minutes, 360)) * 60
    return ok(m ? m.t.flatMap((t, i) => (t >= since ? [{ t, v: m.v[i] }] : [])) : [])
  })())
  r.get('/slow_control/metrics', () => guard(() => ok(M.metrics()))())
}
const EXAMPLE = 'Target chamber (demo)'
