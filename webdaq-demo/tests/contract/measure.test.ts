/**
 * WebDAQ 6.0 measure family (shim/handlers/measure.ts): energy calibration (fit on the
 * raw spectrum, solve, save into the .cal table the spectra use), current modules,
 * pinned and recent metrics, the run's rate history, the registers a run started with.
 */
import { describe, expect, it } from 'vitest'
import { Backend } from '../../sim/state/backend'
import { fitPeak, solveCalibration } from '../../shim/handlers/measure'

async function withBoard(seed = 7) {
  let t = 1_700_000_000_000
  const clock = { now: () => t }
  const b = await Backend.create({ seed, clock })
  const call = async (method: string, path: string, body: unknown = null, query: Record<string, string> = {}) =>
    b.handle({ method, path, query, body })
  // In 1 s requests: a longer silent gap is caught up in one physics step.
  const advance = async (s: number) => { for (let i = 0; i < s; i++) { t += 1000; await call('GET', '/experiment/status') } }
  await call('POST', '/digitizer/scan', { optical: { enabled: true, links: 1, nodes: 2 } })
  await advance(1)
  const found = ((await call('GET', '/digitizer/scan')).data as any).found
  expect((await call('POST', '/experiment/add_board', { id: '0', vme: found[0].vme, link_type: 'Optical', link_num: '0', dpp: found[0].dpp })).status).toBe(200)
  return { b, call, advance }
}

describe('measure family', () => {
  it('fit and solve reproduce known numbers', () => {
    // A Gaussian of area 5000 at 100.3, sigma 2.5, on 10 + 0.05 x, integrated per channel.
    const erfA = (x: number) => { const t = 1 / (1 + 0.3275911 * Math.abs(x)); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return x >= 0 ? y : -y }
    const spec = Array.from({ length: 200 }, (_, k) => Math.round(10 + 0.05 * k + 2500 * (erfA((k + 0.5 - 100.3) / (Math.SQRT2 * 2.5)) - erfA((k - 0.5 - 100.3) / (Math.SQRT2 * 2.5)))))
    const f = fitPeak(spec, 80, 120)
    expect(f.centroid).toBeCloseTo(100.3, 1)
    expect(f.sigma).toBeCloseTo(2.5, 1)
    expect(f.area).toBeGreaterThan(4800)
    expect(f.range).toEqual([80, 120])
    expect(() => fitPeak(spec, 10, 13)).toThrow(/fewer than 5/)
    const s = solveCalibration([{ channel: 100, energy: 1000 }, { channel: 200, energy: 2000, channel_error: 0.1 }, { channel: 300, energy: 3010 }])
    expect(s.method).toBe('line')
    expect(s.slope).toBeCloseTo(10.05, 6)
    expect(solveCalibration([{ channel: 100, energy: 661.66 }])).toMatchObject({ offset: 0, method: 'through zero' })
  })

  it('calibration: status, fit on the live raw spectrum, save changes the spectra', async () => {
    const { call, advance } = await withBoard()
    const st = (await call('GET', '/calib/status')).data as any
    expect(st['0']).toHaveLength(16)
    expect((await call('GET', '/calib/lines')).data).toContainEqual({ name: 'Cs-137', energy: 661.66 })
    expect((await call('POST', '/calib/0/0/fit', { xmin: 0, xmax: 100 })).status).toBe(409)
    expect((await call('GET', '/calib/9/0')).status).toBe(404)
    const [off, slope] = [st['0'][0].offset, st['0'][0].slope]
    await call('POST', '/experiment/start_run')
    await advance(120)
    // Co-60 1332.49 keV in raw channels
    const c = (1332.49 - off) / slope
    const fit = await call('POST', '/calib/0/0/fit', { xmin: c - 250, xmax: c + 250 })
    expect(fit.status).toBe(200)
    // The starting configuration is not yet tuned: the line is broad (FWHM ~ 15 keV, ~170 channels).
    expect(Math.abs((fit.data as any).centroid - c)).toBeLessThan(Math.max(5, 3 * (fit.data as any).centroid_error) + 0.002 * c)
    const put = await call('PUT', '/calib/0/0', { offset: 1, slope: 0.5, points: [{ channel: 100, energy: 51 }] })
    expect(put.data).toMatchObject({ offset: 1, slope: 0.5, previous: { offset: off, slope } })
    const got = (await call('GET', '/calib/0/0')).data as any
    expect(got).toMatchObject({ offset: 1, slope: 0.5, calibrated: true, points: [{ channel: 100, energy: 51 }] })
    const h = (await call('GET', '/histograms/0/0')).data as any
    expect(h.fXaxis.fXmin).toBe(1)
    expect((await call('PUT', '/calib/0/0', { offset: 1, slope: 0 })).status).toBe(400)
    expect((await call('POST', '/calib/solve', { points: [] })).status).toBe(400)
  })

  it('current modules, run start current, pinned and recent metrics', async () => {
    const { call, advance } = await withBoard()
    const list = (await call('GET', '/current/modules')).data as any
    expect(list.modules.map((m: any) => m.key)).toEqual(['none', 'tetramm', 'rbd9103', 'graphite', 'simulated'])
    expect(list.active).toBe('tetramm')
    expect((await call('GET', '/current/modules/tetramm/settings')).status).toBe(400)
    expect((await call('GET', '/current/modules/nope/settings')).status).toBe(404)
    expect((await call('GET', '/current/modules/simulated/settings')).data).toMatchObject({ settings: { beam_current: 10 } })
    expect((await call('POST', '/current/modules/simulated/settings', { beam_current: 2000 })).status).toBe(400)
    expect((await call('POST', '/current/modules/simulated/settings', { beam_current: '25' })).data).toMatchObject({ settings: { beam_current: 25 } })
    expect((await call('GET', '/current/run_start')).data).toEqual({ current: null, source: null })
    await call('POST', '/experiment/start_run')
    await advance(3)
    expect((await call('GET', '/current/run_start')).data).toMatchObject({ source: 'log' })   // WebDAQ 7: the server records it with the run

    const pins = (await call('GET', '/stats/pinned')).data as any
    expect(pins.pinned.map((p: any) => p.path)).toEqual(['demo.beam.current', 'demo.accelerator.terminal_voltage'])
    expect((await call('PUT', '/stats/pinned', { pinned: ['no.such'] })).status).toBe(400)
    const set = (await call('PUT', '/stats/pinned', { pinned: [{ path: 'demo.beam.current', decimals: 3 }] })).data as any
    expect(set.pinned).toEqual([{ path: 'demo.beam.current', label: 'Beam current (simulated)', unit: 'uA', decimals: 3, enabled: true }])
    const recent = (await call('GET', '/stats/recent')).data as any
    expect(recent.metrics.map((m: any) => m.path)).toContain('demo.beam.current')
    expect(recent.metrics.some((m: any) => m.path.startsWith('demo.rates.'))).toBe(false)
  })

  it('rate history follows the run, keeps it after stop, restarts with the next', async () => {
    const { call, advance } = await withBoard()
    expect(((await call('GET', '/experiment/rate_history')).data as any).points).toEqual([])
    await call('POST', '/experiment/start_run')
    await advance(10)
    const h1 = (await call('GET', '/experiment/rate_history')).data as any
    expect(h1.running).toBe(true)
    expect(h1.points.length).toBeGreaterThanOrEqual(7)
    expect(h1.points[0].b['0'].ch['0']).toHaveLength(4)
    expect(h1.points[0].b['0'].ch['0'][0]).toBeGreaterThan(0)
    const last = h1.points[h1.points.length - 1].t
    await advance(5)
    const inc = (await call('GET', '/experiment/rate_history', null, { since: String(last), generation: String(h1.generation) })).data as any
    expect(inc.incremental).toBe(true)
    expect(inc.points.length).toBeGreaterThanOrEqual(4)
    expect(inc.points.every((p: any) => p.t > last)).toBe(true)
    await call('POST', '/experiment/stop_run')
    const after = (await call('GET', '/experiment/rate_history')).data as any
    expect(after.running).toBe(false)
    expect(after.points.length).toBeGreaterThanOrEqual(h1.points.length + inc.points.length)
    await advance(2)
    await call('POST', '/experiment/start_run')
    await advance(1)
    const next = (await call('GET', '/experiment/rate_history')).data as any
    expect(next.generation).toBeGreaterThan(after.generation)
    expect(next.points.length).toBeLessThan(3)
  })

  it('run registers: saved between runs, the start copy during a run, scale changes', async () => {
    const { call, advance } = await withBoard()
    const saved = (await call('GET', '/digitizer/0/run_registers')).data as any
    expect(saved.source).toBe('saved')
    expect(saved.registers.reg_1068).toMatchObject({ address: '0x1068' })
    await call('POST', '/experiment/start_run')
    await advance(1)
    const before = saved.registers.reg_10C4.value_dec
    await call('POST', '/digitizer/0/setting/reg_10C4', { value: before + 100, online: true })
    const run = (await call('GET', '/digitizer/0/run_registers')).data as any
    expect(run.source).toBe('run')
    expect(run.registers.reg_10C4.value_dec).toBe(before)
    expect(run.scale_changed).toEqual({ 0: ['Fine Gain'] })
    expect((await call('GET', '/digitizer/7/run_registers')).status).toBe(404)
  })
})
