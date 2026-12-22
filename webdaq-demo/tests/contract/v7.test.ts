/**
 * What WebDAQ 7.0 to 7.3 added: slow control (handlers/slow-control.ts), the current
 * monitors (handlers/monitors.ts), their alert rules, POST /live, hidden warnings and
 * saved analysis reports, through the HTTP surface with a fake clock.
 */
import { describe, expect, it } from 'vitest'
import { Backend } from '../../sim/state/backend'

function make(seed = 21) {
  let t = 1_700_000_000_000
  return Backend.create({ seed, clock: { now: () => t } }).then(b => {
    const call = async (method: string, path: string, body: unknown = null, query: Record<string, string> = {}) =>
      b.handle({ method, path, query, body }) as Promise<{ status: number; data: any }>
    const wait = async (s: number) => { t += s * 1000; await call('GET', '/slow_control/devices') }
    const devices = async () => (await call('GET', '/slow_control/devices')).data as any[]
    const dev = async (label: string) => (await devices()).find(x => x.label === label)
    const act = async (label: string, action: string, confirm?: string) =>
      call('POST', `/slow_control/devices/${(await dev(label)).id}/actions/${action}`, confirm ? { confirm } : {})
    const value = async (label: string, id: string) => (await dev(label)).readings.find((r: any) => r.id === id)
    return { b, call, wait, devices, dev, act, value, clock: { now: () => t } }
  })
}

describe('slow control', () => {
  it('opens pumped down, with trends behind it', async () => {
    const { devices, value, call, dev } = await make()
    const all = await devices()
    expect(all.map(x => x.label)).toEqual(['Gauge controller', 'Turbo pump', 'Scroll pump', 'Valve chassis'])
    expect(all.every(x => x.connected && x.state === 'ok' && x.error === null && x.trips_now.length === 0)).toBe(true)
    expect((await value('Gauge controller', 'p1')).value).toBeLessThan(1e-6)
    expect(await value('Gauge controller', 'p2')).toMatchObject({ status: 'ok', unit: 'mbar' })
    expect(await value('Turbo pump', 'speed')).toMatchObject({ value: 1500 })
    expect(await value('Valve chassis', 'gate_valve')).toMatchObject({ value: 'Open', words: ['Closed', 'Open'], test: 'word' })
    expect((await value('Valve chassis', 'water')).value).toBeGreaterThan(4)
    const h = (await call('GET', '/slow_control/history', null, { device: (await dev('Gauge controller')).id, reading: 'p1', minutes: '60' })).data
    expect(h.length).toBeGreaterThan(100)
    expect((await call('GET', '/slow_control/scheme')).data.scheme.items.length).toBeGreaterThan(5)
    expect((await call('GET', '/slow_control/status')).data).toEqual({ unloaded: [], load_error: null, notes: [] })
  })

  it('holds commands by their interlocks and asks for a name', async () => {
    const { act, dev, wait, call, value } = await make()
    expect(await act('Scroll pump', 'stop')).toMatchObject({ status: 400, data: { code: 'confirm' } })
    const held = await act('Scroll pump', 'stop', 'scroll pump')
    expect(held).toMatchObject({ status: 409, data: { code: 'interlock' } })
    expect(held.data.message).toMatch(/^Stop refused: Stop the turbo first\. Turbo pump: State must be stopped \(it is running\)\. Nothing was sent\.$/)
    expect(await act('Valve chassis', 'vent_valve_on', 'Vent valve')).toMatchObject({ status: 409, data: { code: 'interlock' } })
    expect((await act('Valve chassis', 'nope')).status).toBe(404)
    const il = (await call('GET', `/slow_control/devices/${(await dev('Valve chassis')).id}/interlocks`)).data
    expect(il.actions.find((a: any) => a.id === 'gate_valve_on')).toMatchObject({ allowed: true })
    expect(il.trips[0]).toMatchObject({ target: 'Gate valve', tripped: false, danger_now: null, lost_s: 10 })
    // Close the gate valve, then the chamber may be vented.
    expect((await act('Valve chassis', 'gate_valve_off')).status).toBe(200)
    await wait(1)
    expect(await value('Valve chassis', 'gate_valve')).toMatchObject({ value: null, status: 'moving', text: 'Moving' })
    await wait(5)
    expect((await act('Valve chassis', 'vent_valve_on', 'Vent valve')).status).toBe(200)
    await wait(60)
    expect((await value('Gauge controller', 'p1')).value).toBeGreaterThan(500)
    expect((await value('Turbo pump', 'speed')).value).toBe(1500)
    expect((await act('Valve chassis', 'gate_valve_on')).status).toBe(409)
  })

  it('a trip closes the valve, stays latched and is acknowledged once the danger is over', async () => {
    const { b, act, dev, wait, call, value } = await make()
    expect((await act('Turbo pump', 'stop', 'Turbo pump')).data).toEqual({ ok: true, message: 'Stop sent.' })
    await wait(30)
    expect(await value('Turbo pump', 'state')).toMatchObject({ value: 'stopped' })
    expect((await act('Scroll pump', 'stop', 'Scroll pump')).status).toBe(200)
    await wait(60)
    expect(await value('Valve chassis', 'gate_valve')).toMatchObject({ value: 'Closed' })
    const id = (await dev('Valve chassis')).id
    const trip = async () => (await call('GET', `/slow_control/devices/${id}/interlocks`)).data.trips[0]
    expect(await trip()).toMatchObject({ tripped: true, confirmed: true, sent: true, released: true })
    expect((await trip()).why).toMatch(/Fore line above 1 mbar \(now /)
    expect(b.daq.events.filter(e => e.rule_id === 'slow_control_trip')).toHaveLength(1)
    expect(await call('POST', `/slow_control/devices/${id}/trips/0/ack`, { action: 'gate_valve_off' })).toMatchObject({ status: 409, data: { code: 'tripped' } })
    expect((await act('Valve chassis', 'gate_valve_on')).data.code).toBe('tripped')
    // The turbo does not start onto a lost fore line either.
    expect(await act('Turbo pump', 'start')).toMatchObject({ status: 409, data: { code: 'interlock' } })
    await act('Scroll pump', 'start')
    await wait(120)
    expect((await call('POST', `/slow_control/devices/${id}/trips/0/ack`, { action: 'gate_valve_off' })).status).toBe(200)
    expect(await trip()).toMatchObject({ tripped: false, why: null })
    expect((await act('Valve chassis', 'gate_valve_on')).status).toBe(200)
  })

  it('devices are found, added, renamed (rules follow) and removed', async () => {
    const { call, wait, dev, devices } = await make()
    expect((await call('POST', '/slow_control/discover', {})).status).toBe(202)
    expect((await call('POST', '/slow_control/discover', {})).status).toBe(409)
    await wait(10)
    const found = (await call('GET', '/slow_control/discover')).data
    expect(found.state).toBe('done')
    expect(found.found.map((f: any) => f.driver)).toEqual(['pfeiffer_tpg256', 'edwards_next', 'leybold_cryo'])
    const cryo = found.found[2]
    expect((await call('POST', '/slow_control/devices', { driver: cryo.driver, port: cryo.port, address: cryo.address, label: 'Cryo' })).status).toBe(201)
    expect((await call('POST', '/slow_control/devices', { driver: cryo.driver, port: '/dev/ttyUSB0', label: 'Other' })).data.code).toBe('no_answer')
    expect((await call('POST', '/slow_control/devices', { driver: cryo.driver, port: '../etc', label: 'Other' })).status).toBe(400)
    const scroll = await dev('Scroll pump')
    expect((await call('PUT', `/slow_control/devices/${scroll.id}`, { label: 'Turbo pump' })).status).toBe(409)
    expect((await call('PUT', `/slow_control/devices/${scroll.id}`, { label: 'Backing pump' })).status).toBe(200)
    const turbo = await dev('Turbo pump')
    expect((await call('GET', `/slow_control/devices/${turbo.id}/config`)).data.config.requires[0].when[0].device).toBe('Backing pump')
    expect(await call('DELETE', `/slow_control/devices/${scroll.id}`)).toMatchObject({ status: 409, data: { code: 'used_by_interlocks' } })
    expect((await call('DELETE', `/slow_control/devices/${(await dev('Cryo')).id}`)).status).toBe(200)
    expect(await devices()).toHaveLength(4)
  })

  it('a wrong setup changes nothing; a saved one loads back', async () => {
    const { call, dev, devices } = await make()
    const chassis = await dev('Valve chassis')
    const { config } = (await call('GET', `/slow_control/devices/${chassis.id}/config`)).data
    const bad = { ...config, protect: [{ action: 'gate_valve_on', when: [{ reading: 'water', below: 1 }] }] }
    expect((await call('PUT', `/slow_control/devices/${chassis.id}`, { config: bad })).data.message).toMatch(/A trip only releases a relay/)
    expect((await call('GET', `/slow_control/devices/${chassis.id}/config`)).data.config).toEqual(config)
    const setup = (await call('GET', '/slow_control/setup')).data
    expect((await call('POST', '/slow_control/setup', setup)).data).toMatchObject({ added: [], updated: ['Gauge controller', 'Turbo pump', 'Scroll pump', 'Valve chassis'], scheme: true })
    expect((await call('PUT', '/slow_control/setups/Night')).data).toEqual({ name: 'Night' })
    expect((await call('GET', '/slow_control/setups')).data).toContainEqual({ name: 'Night', where: 'saved' })
    expect((await call('POST', '/slow_control/setup', { devices: [{ label: 'X', driver: 'nope', port: 'COM3' }] })).data.message).toMatch(/Nothing was loaded\.$/)
    expect(await devices()).toHaveLength(4)
    // Read only: no commands, and the trips announce instead of acting.
    await call('PUT', `/slow_control/devices/${chassis.id}`, { config: { ...config, read_only: true } })
    expect(await dev('Valve chassis')).toMatchObject({ read_only: true, actions: [] })
  })

  it('survives a reload of the page', async () => {
    const { b, act, wait, clock } = await make()
    await act('Valve chassis', 'gate_valve_off')
    await wait(5)
    const again = await Backend.create({ seed: 21, clock }, JSON.parse(JSON.stringify(b.daq.snapshot())))
    const list = (await again.handle({ method: 'GET', path: '/slow_control/devices', query: {}, body: null })).data as any[]
    expect(list[3].readings.find((r: any) => r.id === 'gate_valve')).toMatchObject({ value: 'Closed' })
  })

  it('alert rules watch a reading by its ids', async () => {
    const { call, dev } = await make()
    await call('GET', '/slow_control/devices')
    const gauge = await dev('Gauge controller')
    const metric = (await call('GET', '/slow_control/metrics')).data.find((m: any) => m.reading === 'p1').metric
    expect(metric).toBe('slowcontrol.gauge_controller.chamber')
    const opts = (await call('GET', '/notifications/rules/options')).data
    expect(JSON.stringify(opts)).toContain('"slow_control"')
    const params = { source: 'slow_control', metric, condition: 'above', threshold: 1e-9, seconds: 0, applies: 'always' }
    const made = await call('POST', '/notifications/rules', { type: 'measurement', name: 'Chamber', enabled: true, transports: [], severity: 'warning', params })
    expect(made.status).toBeLessThan(300)
    const alarms = (await call('GET', '/notifications/alarms')).data.active
    expect(alarms.find((a: any) => a.rule_name === 'Chamber')?.lines[0]).toMatch(/Gauge controller: Chamber is .* mbar, above 1e-9 mbar/)
    expect(await call('DELETE', `/slow_control/devices/${gauge.id}`)).toMatchObject({ status: 409 })
    const preview = (await call('POST', '/notifications/rules/preview', { type: 'measurement', params, hours: 1 })).data
    expect(preview.available).toBe(true)
  })
})

describe('the rest of 7.x', () => {
  it('current monitors beside the charge source', async () => {
    const { call } = await make()
    const got = (await call('GET', '/current/monitors')).data
    expect(got.monitors.map((m: any) => [m.label, m.is_charge_source])).toEqual([['Beam on target', true], ['Collimator', false]])
    expect(got.charge_source).toBe('main')
    expect(typeof got.monitors[1].reading).toBe('number')
    expect((await call('POST', '/current/monitors', { label: '', module_type: 'simulated' })).status).toBe(400)
    expect((await call('POST', '/current/monitors', { label: 'collimator', module_type: 'simulated' })).status).toBe(409)
    const made = await call('POST', '/current/monitors', { label: 'Slits', module_type: 'tetramm', settings: { tetramm_ip: '10.0.0.9', tetramm_port: 10001, tetramm_charge_channel: 2 } })
    expect(made.status).toBe(201)
    const id = made.data.monitor.id
    expect((await call('DELETE', '/current/monitors/main')).status).toBe(409)
    expect((await call('POST', '/current/charge_source', { id })).data).toEqual({ message: 'The charge is now integrated from Slits' })
    const after = (await call('GET', '/current/monitors')).data
    expect(after.charge_source).toBe(id)
    expect(after.monitors.map((m: any) => m.id).sort()).toEqual(['demo-collimator', id, 'main'].sort())
    expect((await call('DELETE', '/current/monitors/main')).status).toBe(200)
    expect((await call('GET', '/current/monitors/nope/rules')).data).toEqual({ rules: [] })
  })

  it('POST /live answers each item and says what did not change', async () => {
    const { call } = await make()
    const number = '/experiment/get_run_number'
    const [first, users] = (await call('POST', '/live', { items: [{ path: number }, { path: '/users' }] })).data.items
    expect(first).toMatchObject({ status: 200, data: 1 })
    expect(users.status).toBe(400)   // only what a page polls goes through it
    const again = (await call('POST', '/live', { items: [{ path: number, have: first.v }] })).data.items
    expect(again).toEqual([{ v: first.v, same: true }])
    expect((await call('POST', '/live', { items: 'no' })).status).toBe(400)
  })

  it('warnings hidden for a while, and saved reports', async () => {
    const { call } = await make()
    expect((await call('PUT', '/me/snoozes/fault:board-0', { minutes: 60 })).data.hidden).toHaveProperty('fault:board-0')
    expect((await call('PUT', '/me/snoozes/nothing', { minutes: 60 })).status).toBe(400)
    expect((await call('DELETE', '/me/snoozes/fault:board-0')).data.hidden).toEqual({})
    expect((await call('GET', '/analysis/reports')).data.reports).toEqual([])
    expect((await call('GET', '/analysis/reports/nope')).status).toBe(404)
  })
})
