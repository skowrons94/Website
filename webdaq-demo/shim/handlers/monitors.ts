// WebDAQ 7: the current monitors beside the one the charge is integrated from
// (server/app/readers/current/monitors.py): a collimator or a slit on a picoammeter of its
// own. Each reads a share of the simulated beam; exactly one, the charge source, is the module
// of current.ts, and POST /current/charge_source makes the two change places.
import type { CurrentMonitor, CurrentModuleValues } from '@webdaq/lib/api'
import { ok, fail, type Res, type Router } from '../router'
import type { Daq } from '../../sim/state/daq'

type Kind = 'tetramm' | 'rbd9103' | 'graphite' | 'simulated'
interface Config { id: string; label: string; module_type: Kind; settings: Record<string, any>; enabled: boolean; stats?: boolean }

const LABELS: Record<Kind, string> = { tetramm: 'CAEN TetrAMM', rbd9103: 'RBD 9103', graphite: 'Graphite metric', simulated: 'Simulated beam current' }
const DEFAULTS: Record<Kind, Record<string, any>> = {
  tetramm: { tetramm_ip: '', tetramm_port: 10001, tetramm_charge_channel: 0 },
  rbd9103: { rbd9103_port: '', rbd9103_baudrate: 57600, rbd9103_high_speed: false },
  graphite: { graphite_metric: '', graphite_metric_scale: 1, graphite_poll_interval_s: 1 },
  simulated: { beam_current: 10 },
}
class Refusal extends Error { constructor(message: string, public status = 400) { super(message) } }
const isObj = (b: unknown): b is Record<string, any> => !!b && typeof b === 'object' && !Array.isArray(b)
const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'monitor'
const round = (v: number) => Number(v.toPrecision(5))

export default function monitors(r: Router, d: Daq) {
  const C = d.current
  const list = () => (d.ext.monitors ??= [
    { id: 'demo-collimator', label: 'Collimator', module_type: 'simulated', settings: { beam_current: 5 }, enabled: true },
  ]) as Config[]

  // The charge source keeps its settings in current.ts, under the module's own names.
  const mainSettings = (): Record<string, any> => (C.module_type === 'tetramm' ? { tetramm_ip: C.ip, tetramm_port: Number(C.port), tetramm_charge_channel: C.charge_channel }
    : C.module_type === 'rbd9103' ? { rbd9103_port: C.rbd_port, rbd9103_baudrate: C.rbd_baudrate, rbd9103_high_speed: C.rbd_high_speed }
      : { graphite_metric: C.graphite_metric, graphite_metric_scale: C.graphite_metric_scale, graphite_poll_interval_s: C.graphite_poll_interval_s })
  const single = (t: string) => t !== 'tetramm'

  const reading = (m: Config): number | Record<string, number> => {
    const beam = Math.max(0, C.latest[0] ?? 0), i = list().indexOf(m)
    // Two per cent of noise, from the time and the place in the list.
    const noise = (k: number) => 1 + 0.02 * Math.sin(12.9898 * (Math.floor(d.simT) + 1) + 78.233 * (i * 4 + k + 1))
    if (single(m.module_type)) return round(beam * 0.05 * (1 + (i % 5)) * noise(0))
    return Object.fromEntries([0, 1, 2, 3].map(k => [String(k), round(beam * 0.05 * (1 + (i % 5)) * noise(k))]))
  }
  const view = (m: Config): CurrentMonitor => ({
    id: m.id, label: m.label, module_type: m.module_type, module_label: LABELS[m.module_type], settings: { ...m.settings } as CurrentModuleValues, enabled: m.enabled,
    connected: m.enabled, reading: m.enabled ? reading(m) : null, at: m.enabled ? d.clock.now() / 1000 : null, error: null, unit: 'µA',
    is_charge_source: false, slug: slug(m.label), stats: !!m.stats,
  } as CurrentMonitor)
  const mainView = (): CurrentMonitor => ({
    id: C.main_id, label: C.label, module_type: C.module_type, module_label: LABELS[C.module_type], settings: mainSettings() as CurrentModuleValues, enabled: true,
    connected: C.connected, reading: !C.connected ? null : single(C.module_type) ? round(C.latest[0]) : Object.fromEntries([0, 1, 2, 3].map(k => [String(k), round(C.latest[k])])),
    at: C.connected ? d.clock.now() / 1000 : null, error: null, unit: 'µA', is_charge_source: true, slug: slug(C.label),
    charge_channel: C.module_type === 'tetramm' ? C.charge_channel : null,
  } as CurrentMonitor)

  const clean = (kind: string, raw: unknown): Record<string, any> => {
    if (!(kind in DEFAULTS)) throw new Refusal(`There is no current module "${kind}".`)
    const base = DEFAULTS[kind as Kind], given = isObj(raw) ? raw : {}
    const s = Object.fromEntries(Object.keys(base).map(k => [k, given[k] ?? base[k]]))
    for (const k of ['tetramm_port', 'tetramm_charge_channel', 'rbd9103_baudrate', 'graphite_metric_scale', 'graphite_poll_interval_s', 'beam_current']) {
      if (!(k in s)) continue
      s[k] = Number(s[k])
      if (!Number.isFinite(s[k])) throw new Refusal(`A setting is not a number: ${k}`)
    }
    if (kind === 'tetramm') {
      s.tetramm_ip = String(s.tetramm_ip).trim()
      if (!s.tetramm_ip) throw new Refusal('Give the TetrAMM its IP address.')
      if (s.tetramm_port < 1 || s.tetramm_port > 65535 || ![0, 1, 2, 3].includes(s.tetramm_charge_channel)) throw new Refusal('The port is 1 to 65535 and the channel 0 to 3.')
    } else if (kind === 'rbd9103') {
      s.rbd9103_port = String(s.rbd9103_port).trim()
      if (!s.rbd9103_port) throw new Refusal('Choose the serial port of the RBD 9103.')
    } else if (kind === 'graphite') {
      s.graphite_metric = String(s.graphite_metric).trim()
      if (!s.graphite_metric) throw new Refusal('Give the Graphite metric to read.')
    }
    return s
  }
  const endpoint = (kind: string, s: Record<string, any>) => (kind === 'tetramm' ? `${String(s.tetramm_ip).toLowerCase()}:${s.tetramm_port}` : kind === 'rbd9103' ? String(s.rbd9103_port) : null)
  /** Monitors.check: a label of its own, and no instrument read twice. */
  const check = (raw: unknown, kind: string, s: Record<string, any>, own?: string) => {
    const label = String(raw ?? '').split(/\s+/).filter(Boolean).join(' ').slice(0, 60)
    if (!label) throw new Refusal('Give the monitor a label, e.g. "Collimator left".')
    const mine = endpoint(kind, s)
    for (const o of [{ id: C.main_id, label: C.label, module_type: C.module_type as string, settings: mainSettings() }, ...list()]) {
      if (o.id === own) continue
      if (slug(o.label) === slug(label)) throw new Refusal(`"${o.label}" is already a monitor: choose another label.`, 409)
      if (mine && endpoint(o.module_type, o.settings) === mine) throw new Refusal(`${mine} is already used by another monitor.`, 409)
    }
    return label
  }
  const paths = (m: Config | null) => (!m?.stats ? [] : single(m.module_type) ? [{ path: `current.${slug(m.label)}`, alias: m.label, unit: 'µA', enabled: true }]
    : [0, 1, 2, 3].map(k => ({ path: `current.${slug(m.label)}.ch${k}`, alias: `${m.label} ch${k}`, unit: 'µA', enabled: true })))
  const syncStats = (before: Config | null, after: Config | null) => {
    const old = paths(before).map(p => p.path)
    d.stats.paths = [...d.stats.paths.filter(p => !old.includes(p.path)), ...paths(after)]
  }
  const guard = (f: () => Res): Res => { try { return f() } catch (e) { if (e instanceof Refusal) return fail(e.status, { message: e.message }); throw e } }
  const find = (id: string) => { const m = list().find(x => x.id === id); if (!m) throw new Refusal('No such monitor.', 404); return m }
  const watching = (id: string) => d.rules.filter(x => x.params?.source === 'current_monitor' && x.params.monitor === id).map(x => x.name || x.id)

  let stored = -Infinity
  d.onAdvance.push(() => {
    if (d.simT - stored < 5) return
    stored = d.simT
    for (const m of list()) {
      if (!m.enabled) continue
      const v = reading(m)
      if (typeof v === 'number') d.pushMetric(`current.${slug(m.label)}`, d.clock.now(), v)
      else for (const [k, x] of Object.entries(v)) d.pushMetric(`current.${slug(m.label)}.ch${k}`, d.clock.now(), x)
    }
  })
  d.monitors = {
    label: id => (id === C.main_id ? C.label : list().find(m => m.id === id)?.label ?? null),
    reading: (id, channel) => {
      const m = list().find(x => x.id === id), v = id === C.main_id ? mainView().reading : m?.enabled ? reading(m) : null
      if (v === null || v === undefined) return null
      const value = typeof v === 'number' ? v : channel === null ? Object.values(v).reduce((a, b) => a + b, 0) : v[String(channel)] ?? null
      return { value, at: d.clock.now() / 1000 }
    },
  }

  r.get('/current/monitors', () => ok({ monitors: [mainView(), ...list().map(view)], charge_source: C.main_id, running: d.running }))
  r.post('/current/monitors', req => guard(() => {
    if (!isObj(req.body)) throw new Refusal('Expected a JSON object.')
    const kind = String(req.body.module_type ?? ''), settings = clean(kind, req.body.settings), label = check(req.body.label, kind, settings)
    if (list().length >= 16) throw new Refusal('At most 16 monitors.')
    const m: Config = { id: `m${d.newId('').slice(0, 8)}`, label, module_type: kind as Kind, settings, enabled: true }
    list().push(m)
    return ok({ monitor: view(m) }, 201)
  }))
  r.put('/current/monitors/<monitor_id>', (req, p) => guard(() => {
    const b = req.body
    if (!isObj(b)) throw new Refusal('Expected a JSON object.')
    const main = p.monitor_id === C.main_id, m = main ? null : find(p.monitor_id)
    if ('label' in b && d.running && String(b.label ?? '').split(/\s+/).filter(Boolean).join(' ') !== (m?.label ?? C.label)) throw new Refusal('Rename it once the run has stopped.', 409)
    if (!m) {
      if ('label' in b) C.label = check(b.label, C.module_type, mainSettings(), C.main_id)
      return ok({ monitor: mainView() })
    }
    const settings = 'settings' in b ? clean(m.module_type, b.settings) : m.settings, label = check(b.label ?? m.label, m.module_type, settings, m.id), before = { ...m }
    Object.assign(m, { label, settings, ...('enabled' in b ? { enabled: !!b.enabled } : {}), ...('stats' in b ? { stats: !!b.stats } : {}) })
    syncStats(before, m)
    return ok({ monitor: view(m) })
  }))
  r.delete('/current/monitors/<monitor_id>', (req, p) => guard(() => {
    if (p.monitor_id === C.main_id) throw new Refusal('This monitor gives the charge. Choose another one for the charge first.', 409)
    const m = find(p.monitor_id), rules = watching(m.id)
    if (rules.length && !['1', 'true'].includes(req.query.force ?? '')) {
      return fail(409, { message: `Used by the alert rule ${rules.slice(0, 3).map(n => `"${n}"`).join(', ')}${rules.length > 3 ? ' and others' : ''}.`, code: 'used_by_rules', rules })
    }
    syncStats(m, null)
    list().splice(list().indexOf(m), 1)
    return ok({ message: 'Removed' })
  }))
  r.get('/current/monitors/<monitor_id>/rules', (_q, p) => ok({ rules: watching(p.monitor_id) }))
  r.post('/current/charge_source', req => guard(() => {
    const id = isObj(req.body) ? req.body.id : null
    if (typeof id !== 'string' || !id) throw new Refusal('Give the id of a monitor.')
    if (id === C.main_id) return ok({ message: 'Already used for the charge' })
    if (d.running) throw new Refusal('A run is going: the charge source can be changed once it has stopped.', 409)
    const m = find(id)
    if (m.module_type === 'simulated') throw new Refusal(`${m.label} could not be used for the charge: the demo's beam is read through its TetrAMM, RBD 9103 or monitored-value module. The charge stays with ${C.label}.`, 409)
    const old: Config = { id: C.main_id, label: C.label, module_type: C.module_type, settings: mainSettings(), enabled: true }
    const s = m.settings
    syncStats(m, null)
    list()[list().indexOf(m)] = old
    if (m.module_type === 'tetramm') Object.assign(C, { ip: s.tetramm_ip, port: s.tetramm_port, charge_channel: s.tetramm_charge_channel })
    else if (m.module_type === 'rbd9103') Object.assign(C, { rbd_port: s.rbd9103_port, rbd_baudrate: s.rbd9103_baudrate, rbd_high_speed: s.rbd9103_high_speed })
    else Object.assign(C, { graphite_metric: s.graphite_metric, graphite_metric_scale: s.graphite_metric_scale, graphite_poll_interval_s: s.graphite_poll_interval_s })
    Object.assign(C, { module_type: m.module_type, main_id: m.id, label: m.label })
    return ok({ message: `The charge is now integrated from ${m.label}` })
  }))
}
