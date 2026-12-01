/**
 * WebDAQ 6.0 hardware families (handlers/hardware.ts): the driver registry, the
 * simulated Struck SIS3316, online coincidences; and the analysis family
 * (handlers/analysis.ts): conversions, schema, workflows, a job.
 */
import { describe, expect, it } from 'vitest'
import { Backend } from '../../sim/state/backend'
import { addSis3316Board } from '../../shim/handlers/hardware'

async function setup(scenario = {}) {
  let t = 1_700_000_000_000
  const clock = { now: () => t }
  const b = await Backend.create({ seed: 11, clock, scenario })
  const call = async (method: string, path: string, body: unknown = null, query: Record<string, string> = {}) => b.handle({ method, path, query, body })
  const advance = (s: number) => { t += s * 1000 }
  await call('POST', '/digitizer/scan', { optical: { enabled: true, links: 1, nodes: 1 } })
  advance(1)
  const found = ((await call('GET', '/digitizer/scan')).data as any).found
  const add = await call('POST', '/experiment/add_board', { id: '0', vme: found[0].vme, link_type: 'Optical', link_num: '0', dpp: found[0].dpp })
  expect(add.status).toBe(200)
  return { b, call, advance }
}

describe('hardware: drivers and SIS3316', () => {
  it('lists the CAEN and SIS3316 drivers and the boards with their driver', async () => {
    const { call } = await setup()
    const dr = (await call('GET', '/daq/drivers')).data as any
    expect(dr.drivers.map((x: any) => x.key)).toEqual(['caen', 'sis3316', 'demo'])
    expect(dr.drivers.find((x: any) => x.key === 'sis3316').offered).toBe(true)
    const bl = (await call('GET', '/daq/boards')).data as any
    expect(bl.boards[0]).toMatchObject({ id: 0, driver: 'caen', pages: ['caen-registers', 'tuner'] })
    expect((await call('POST', '/daq/drivers/sis3316/scan')).status).toBe(400)
    expect((await call('GET', '/daq/boards/0/settings')).status).toBe(409)
    expect((await call('GET', '/daq/boards/9/settings')).status).toBe(404)
  })

  it('probes a simulated SIS3316 and serves its pages once added', async () => {
    const { b, call, advance } = await setup()
    const pr = await call('POST', '/sis3316/probe', { host: '192.0.2.10' })
    expect(pr.status).toBe(200)
    expect((pr.data as any).model).toContain('simulated')
    expect((await call('POST', '/sis3316/probe', { host: '10.0.0.1' })).status).toBe(404)
    expect((await call('GET', '/sis3316/0/info')).status).toBe(400)
    expect((await call('GET', '/sis3316/5/info')).status).toBe(404)
    expect(addSis3316Board(b.daq, { id: 3, link_num: '192.0.2.10' }).status).toBe(200)
    const st = (await call('GET', '/sis3316/3/settings')).data as any
    expect(st.clock_choices).toContain(250)
    st.settings.board.maw_test_buffer_length = 300
    const set = await call('POST', '/sis3316/3/settings', { settings: st.settings })
    expect(set.status).toBe(200)
    expect((await call('POST', '/sis3316/3/settings', { settings: { board: { sample_clock_mhz: 99 } } })).status).toBe(400)
    expect(((await call('GET', '/sis3316/3/counters')).data as any).source).toBe('board')
    await call('POST', '/experiment/start_run')
    advance(20)
    const c = (await call('GET', '/sis3316/3/counters')).data as any
    expect(c.source).toBe('run')
    expect(c.channels[0].hit).toBeGreaterThan(1000)
    const h = (await call('GET', '/sis3316/3/onboard_histogram/0', null, { bins: '4096' })).data as any
    expect(h._typename).toBe('TH1F')
    expect(h.fEntries).toBeGreaterThan(1000)
    const maw = (await call('GET', '/sis3316/3/maw/0')).data as any
    expect(maw.fXaxis.fNbins).toBe(300)
    expect((await call('POST', '/sis3316/3/settings', { settings: { ...st.settings, board: { ...st.settings.board, maw_test_buffer_length: 100 } } })).status).toBe(409)
    await call('POST', '/sis3316/3/onboard_histogram/clear', {})
    const h2 = (await call('GET', '/sis3316/3/onboard_histogram/0', null, { format: 'json' })).data as any
    expect(h2.entries).toBe(0)
    expect((await call('GET', '/sis3316/3/onboard_histogram/16')).status).toBe(400)
  })
})

describe('hardware: coincidences', () => {
  it('fills the demo gate during a run, aligns and resets', async () => {
    const { call, advance } = await setup({ source: 'co60' })
    const cfg = (await call('GET', '/coincidences/config')).data as any
    expect(cfg.gates).toHaveLength(1)
    expect(((await call('GET', '/coincidences/status')).data as any).gates).toHaveLength(0)
    await call('POST', '/experiment/start_run')
    advance(30)
    const st = (await call('GET', '/coincidences/status')).data as any
    expect(st.running).toBe(true)
    const g = st.gates[0]
    expect(g.singles).toBeGreaterThan(1000)
    expect(g.passed).toBeGreaterThan(0)
    expect(g.passed).toBeLessThan(g.singles)
    const sp = (await call('GET', '/coincidences/demogate/spectrum/0/0')).data as any
    expect(sp._typename).toBe('TH1F')
    expect(sp.fEntries).toBeGreaterThan(0)
    const dt = (await call('GET', '/coincidences/demogate/dt/0/0/0%3A1')).data as any
    expect(dt.fXaxis.fNbins).toBe(1000)
    expect((await call('GET', '/coincidences/demogate/dt/0/*/*')).data).toMatchObject({ _typename: 'TH1F' })
    const mat = (await call('GET', '/coincidences/demogate/matrix')).data as any
    expect(mat._typename).toBe('TH2F')
    const sum = (await call('GET', '/coincidences/demogate/sum')).data as any
    expect(sum.fXaxis.fXmax).toBe(4096)
    const al = await call('POST', '/coincidences/demogate/align')
    expect(al.status).toBe(200)
    const off = (al.data as any).offsets_ns['0:1']
    expect(Math.abs(off + 28.5)).toBeLessThan(6)
    advance(5)
    expect(((await call('GET', '/coincidences/status')).data as any).gates[0].singles).toBeGreaterThan(0)
    await call('POST', '/coincidences/reset')
    expect(((await call('GET', '/coincidences/status')).data as any).gates[0].singles).toBe(0)
    expect((await call('PUT', '/coincidences/config', { gates: [{ mode: 'x' }] })).status).toBe(400)
    await call('POST', '/experiment/stop_run')
    advance(3)
    expect(((await call('GET', '/coincidences/status')).data as any).running).toBe(false)
  })
})
