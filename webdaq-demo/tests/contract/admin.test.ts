/**
 * WebDAQ accounts, registration, audit, System page, backups, experiments,
 * monitoring (handlers/admin.ts) and alarms (handlers/alarms.ts), through the
 * HTTP surface with a fake clock.
 */
import { describe, expect, it } from 'vitest'
import { Backend } from '../../sim/state/backend'

function make(seed = 11) {
  let t = 1_700_000_000_000
  const clock = { now: () => t }
  const advance = (s: number) => { t += s * 1000 }
  return Backend.create({ seed, clock }).then(b => {
    const call = async (method: string, path: string, body: unknown = null, query: Record<string, string> = {}) =>
      b.handle({ method, path, query, body })
    return { b, call, advance }
  })
}

async function unzipNames(blob: Blob): Promise<string[]> {
  const buf = new Uint8Array(await blob.arrayBuffer())
  const v = new DataView(buf.buffer)
  expect(v.getUint32(0, true)).toBe(0x04034b50)
  const end = buf.length - 22
  expect(v.getUint32(end, true)).toBe(0x06054b50)
  const n = v.getUint16(end + 10, true)
  let p = v.getUint32(end + 16, true)
  const names: string[] = []
  for (let i = 0; i < n; i++) {
    const len = v.getUint16(p + 28, true)
    names.push(new TextDecoder().decode(buf.slice(p + 46, p + 46 + len)))
    p += 46 + len
  }
  return names
}

describe('admin', () => {
  it('accounts and tokens', async () => {
    const { call } = await make()
    const users = (await call('GET', '/users')).data as any
    expect(users.users.map((u: any) => u.username)).toEqual(['demo', 'guest', 'shift'])
    expect(users.users.find((u: any) => u.id === 1)).toMatchObject({ username: 'demo', role: 'admin' })
    expect((await call('POST', '/users', { username: 'x', password: 'longenough', role: 'viewer' })).status).toBe(400)
    expect((await call('POST', '/users', { username: 'night', password: 'short', role: 'viewer' })).status).toBe(400)
    const made = await call('POST', '/users', { username: 'night', password: 'longenough', role: 'viewer' })
    expect(made.status).toBe(201)
    expect((await call('POST', '/users', { username: 'Night', password: 'longenough' })).status).toBe(409)
    const id = (made.data as any).user.id
    expect((await call('PATCH', `/users/${id}`, { role: 'operator' })).data).toMatchObject({ user: { role: 'operator' } })
    expect((await call('DELETE', '/users/1')).status).toBe(409)
    expect((await call('DELETE', `/users/${id}`)).status).toBe(200)
    expect((await call('DELETE', `/users/${id}`)).status).toBe(404)

    const mine = (await call('GET', '/me/tokens')).data as any
    expect(mine).toMatchObject({ roles: ['viewer', 'operator'], default_days: 365, max_days: 3650 })
    expect(mine.tokens).toHaveLength(1)
    const tok = await call('POST', '/me/tokens', { name: 'my script', role: 'operator', read_only: false, expires_in_days: 30 })
    expect(tok.status).toBe(201)
    expect((tok.data as any).token).toMatch(/^wdq_[0-9a-f]{12}_.*demo/)
    expect((tok.data as any).details).toMatchObject({ name: 'my script', state: 'active' })
    expect((await call('POST', '/me/tokens', { name: 'my script' })).status).toBe(409)
    expect((await call('POST', '/me/tokens', { name: 'n', never_expires: true, expires_in_days: 3 })).status).toBe(400)
    const all = (await call('GET', '/tokens')).data as any
    expect(all.tokens).toHaveLength(3)
    expect(all.tokens.every((t: any) => 'owner' in t)).toBe(true)
    expect((await call('DELETE', '/me/tokens/2')).status).toBe(404)   // the shift's
    expect((await call('DELETE', '/tokens/2')).status).toBe(200)
    expect((await call('DELETE', `/me/tokens/${(tok.data as any).details.id}`)).status).toBe(200)
    expect(((await call('GET', '/me/tokens')).data as any).tokens).toHaveLength(1)
    expect((await call('POST', '/me/password', { current_password: '', new_password: 'longenough' })).status).toBe(403)
    expect((await call('POST', '/me/password', { current_password: 'x', new_password: 'longenough' })).data).toMatchObject({ username: 'demo', role: 'admin' })
  })

  it('registration and audit', async () => {
    const { call } = await make()
    // WebDAQ 7 has no access list per experiment any more; accounts can be asked for instead.
    expect((await call('POST', '/auth/register', { username: 'newcomer', password: 'longenough' })).status).toBe(403)
    expect((await call('PUT', '/site/settings', { registration: 'approval' })).status).toBe(200)
    expect((await call('POST', '/auth/register', { username: 'newcomer', password: 'longenough', full_name: 'New Comer' })).data).toMatchObject({ status: 'pending' })
    const waiting = ((await call('GET', '/users')).data as any).users.find((u: any) => u.username === 'newcomer')
    expect(waiting).toMatchObject({ pending: true, full_name: 'New Comer' })
    expect((await call('POST', `/users/${waiting.id}/approve`, { role: 'operator' })).data).toMatchObject({ user: { role: 'operator', pending: false } })
    expect((await call('POST', `/users/${waiting.id}/approve`, {})).status).toBe(409)
    const audit = (await call('GET', '/audit')).data as any
    expect(audit.scope).toBe('experiment')
    const inst = (await call('GET', '/audit/installation', null, { limit: '1' })).data as any
    expect(inst.entries).toHaveLength(1)
    const csv = await call('GET', '/audit/export', null, { scope: 'installation' })
    expect(csv.headers?.['content-disposition']).toMatch(/audit-installation-.*\.csv/)
    const bytes = new Uint8Array(await (csv.data as Blob).arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(await (csv.data as Blob).text()).toMatch(/time,user,role/)
    expect((await call('GET', '/audit/export', null, { scope: 'nope' })).status).toBe(400)
  })

  it('System page, backups, experiments, monitoring', async () => {
    const { call } = await make()
    const rep = (await call('GET', '/diagnostics', null, { now: String(1_700_000_000_000) })).data as any
    expect(rep.overall).toBe('ok')
    expect(rep.items.map((i: any) => i.id)).toEqual(expect.arrayContaining(['disk', 'database', 'backup', 'log', 'clock']))
    expect(((await call('GET', '/diagnostics/summary')).data as any).bad).toBe(0)
    expect((await call('PUT', '/diagnostics/settings', { disk_warning_gb: 500 })).data).toEqual({ disk_warning_gb: 500 })
    expect(((await call('GET', '/diagnostics')).data as any).items.find((i: any) => i.id === 'disk').status).toBe('warn')
    expect(((await call('POST', '/diagnostics/database-check')).data as any).databases[0].ok).toBe(true)
    expect(((await call('GET', '/diagnostics/bundle')).data as any).contents.length).toBeGreaterThan(0)
    const bundle = await call('POST', '/diagnostics/bundle', {})
    expect(bundle.headers?.['content-disposition']).toMatch(/webdaq-support-.*\.zip/)
    expect(await unzipNames(bundle.data as Blob)).toContain('diagnostics.json')
    expect(((await call('GET', '/diagnostics/restart')).data as any).possible).toBe(true)
    expect((await call('POST', '/diagnostics/restart', {})).status).toBe(202)

    const bl = (await call('GET', '/backups')).data as any
    expect(bl.backups).toHaveLength(3)
    const made = await call('POST', '/backups', { with_credentials: false })
    expect(made.status).toBe(201)
    const name = (made.data as any).backup.name
    expect(name).toMatch(/^backup-\d{8}T\d{6}Z-manual\.zip$/)
    expect(await unzipNames((await call('GET', `/backups/${name}`)).data as Blob)).toContain('README.txt')
    const auto = bl.backups.find((x: any) => x.kind === 'auto').name
    expect((await call('DELETE', `/backups/${auto}`)).status).toBe(400)
    expect(((await call('DELETE', `/backups/${name}`)).data as any).backups).toHaveLength(3)
    expect((await call('GET', '/backups/nope.zip')).status).toBe(404)
    expect((await call('PUT', '/backups/settings', { automatic: false })).data).toEqual({ automatic: false })

    const ex = (await call('GET', '/experiments')).data as any
    expect(ex.experiments.filter((e: any) => e.current)).toHaveLength(1)
    expect(ex.switching.possible).toBe(false)
    const other = ex.experiments.find((e: any) => !e.current)
    expect((await call('POST', `/experiments/${other.id}/open`)).status).toBe(409)
    expect((await call('POST', '/experiments', { name: 'Beam test 2027' })).status).toBe(201)
    expect((await call('POST', '/experiments', { name: 'beam test 2027' })).status).toBe(409)
    expect((await call('POST', '/experiments/existing', { directory: '/data/x' })).status).toBe(404)
    expect((await call('PUT', '/experiments/base', { directory: '/srv/exp/' })).data).toEqual({ base: '/srv/exp' })
    expect(((await call('GET', '/experiments/current')).data as any)).toMatchObject({ name: 'demo', directory: '/srv/webdaq/experiments/demo' })

    expect(((await call('GET', '/monitoring/status')).data as any).builtin.store.exists).toBe(true)
    expect(((await call('GET', '/monitoring/detect')).data as any).graphite).toEqual([])
  })
})

describe('alarms', () => {
  it('seeded alarms, acknowledge, mute, the backup alarm clears', async () => {
    const { call, advance } = await make()
    const sum = (await call('GET', '/notifications/alarms/summary')).data as any
    expect(sum.active).toHaveLength(2)
    expect(sum.counts).toEqual({ info: 1, warning: 1, critical: 0 })
    expect(sum.unacknowledged).toBe(1)
    const list = (await call('GET', '/notifications/alarms')).data as any
    expect(list.history).toHaveLength(1)
    expect(list.watching).toBe(true)
    const disk = list.active.find((a: any) => a.severity === 'warning')
    expect(disk.lines[0]).toMatch(/12\.4 % of the data disk is free/)
    const ack = await call('POST', `/notifications/alarms/${disk.id}/acknowledge`, { comment: 'cleaning up' })
    expect((ack.data as any).alarm).toMatchObject({ state: 'acknowledged', acknowledged_by: 'demo', comment: 'cleaning up' })
    expect((await call('POST', '/notifications/alarms/nope/acknowledge', {})).status).toBe(404)

    expect((await call('POST', '/notifications/mute', { until_run_end: true })).status).toBe(400)
    const m = (await call('POST', '/notifications/mute', { minutes: 30, reason: 'maintenance' })).data as any
    expect(m.mute).toMatchObject({ by: 'demo', reason: 'maintenance' })
    advance(31 * 60)
    expect(((await call('GET', '/notifications/alarms/summary')).data as any).mute).toBeNull()
    await call('POST', '/notifications/mute', { minutes: 5 })
    expect(((await call('POST', '/notifications/unmute', {})).data as any).mute).toBeNull()

    // A new backup ends the "no backup for a day" alarm.
    await call('POST', '/backups', {})
    const after = (await call('GET', '/notifications/alarms/summary')).data as any
    expect(after.active).toHaveLength(1)
    expect(((await call('GET', '/notifications/events')).data as any).events[0].kind).toBe('recovery')
  })

  it('rules: options, builder rules, preview, firing', async () => {
    const { call } = await make()
    const opts = (await call('GET', '/notifications/rules/options')).data as any
    expect(opts.sources.map((s: any) => s.key)).toContain('disk_free')
    expect(opts.templates).toHaveLength(5)
    const rules = (await call('GET', '/notifications/rules')).data as any
    expect(rules.rules.map((r: any) => r.id)).toEqual(expect.arrayContaining(['demodisk0001', 'demobkup0001']))
    expect(rules.types.map((t: any) => t.type)).toContain('measurement')
    expect(rules.status.transports_ready).toEqual({ telegram: false, zulip: false, email: false, webhook: false })
    expect(rules.status.rules.find((r: any) => r.id === 'demodisk0001').alerting).toBe(true)

    expect((await call('POST', '/notifications/rules', { type: 'measurement', params: { source: 'nothing' } })).status).toBe(400)
    const added = await call('POST', '/notifications/rules', {
      type: 'measurement', severity: 'critical', on_critical: 'stop_run', transports: ['webhook'],
      params: { source: 'run_state', condition: 'equals', equals: 0, seconds: 0 },
    })
    expect(added.status).toBe(201)
    expect((added.data as any).rule).toMatchObject({ name: 'Run state', severity: 'critical', on_critical: 'stop_run' })
    const s = (await call('GET', '/notifications/alarms/summary')).data as any
    expect(s.counts.critical).toBe(1)

    const pv = (await call('POST', '/notifications/rules/preview', { type: 'measurement', params: { source: 'run_state', condition: 'equals', equals: 0, seconds: 0 }, hours: 2 })).data as any
    expect(pv).toMatchObject({ available: true, fired: 1, active_at_end: true, points: null })
    const pv2 = (await call('POST', '/notifications/rules/preview', { type: 'measurement', params: { source: 'disk_free', condition: 'below', threshold: 5 } })).data as any
    expect(pv2.available).toBe(false)
    expect((await call('POST', '/notifications/rules/preview', { type: 'measurement', params: {}, hours: 500 })).status).toBe(400)

    // Deleting the rule ends its alarm.
    await call('DELETE', `/notifications/rules/${(added.data as any).rule.id}`)
    expect(((await call('GET', '/notifications/alarms/summary')).data as any).counts.critical).toBe(0)
  })

  it('delivery, routing, e-mail and webhooks', async () => {
    const { call } = await make()
    const del = (await call('GET', '/notifications/delivery')).data as any
    expect(Object.keys(del.routing.transports)).toEqual(['telegram', 'zulip', 'email', 'webhook'])
    expect(del.webhook_formats).toContain('slack')
    expect((await call('POST', '/notifications/routing', { transports: { email: { quiet: { enabled: true, start: '9:5' } } } })).data)
      .toMatchObject({ routing: { transports: { email: { quiet: { enabled: true, start: '09:05', end: '07:00' } } } } })
    expect((await call('POST', '/notifications/routing', { transports: { pigeon: {} } })).status).toBe(400)

    expect((await call('POST', '/notifications/transports/email', { sender: 'not an address' })).status).toBe(400)
    const em = (await call('POST', '/notifications/transports/email', { enabled: true, host: 'smtp.example.org', sender: 'daq@example.org', password: 'pw', recipients: { critical: ['shift@example.org'] } })).data as any
    expect(em.settings).toMatchObject({ configured: true, password: '********' })
    const wh = (await call('POST', '/notifications/transports/webhook', { enabled: true, endpoints: [{ name: 'chat', url: 'https://chat.example.org/hooks/abc', format: 'slack', secret_mode: 'hmac', secret: 's3cret' }] })).data as any
    expect(wh.settings.endpoints[0]).toMatchObject({ name: 'chat', secret_set: true, url_hidden: false })
    expect(wh.settings.endpoints[0].secret).toBeUndefined()
    const tr = (await call('GET', '/notifications/transports')).data as any
    expect(tr.email.host).toBe('smtp.example.org')
    expect(tr.webhook.endpoints).toHaveLength(1)
    for (let i = 0; i < 3; i++) {
      const t = (await call('POST', '/notifications/transports/email/test', {})).data as any
      expect(t.success).toBe(false)
      expect(t.message).toMatch(/no message leaves your browser/)
    }
    expect(((await call('GET', '/notifications/alarms/summary')).data as any).failing_transports).toEqual(['email'])
  })
})
