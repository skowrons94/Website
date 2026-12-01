// WebDAQ 6.0: accounts and API tokens (routes/auth.py), access to the experiment
// (routes/access.py), the audit trail (routes/audit.py), the System page
// (routes/diagnostics.py), backups (routes/backup.py), the experiments of the
// installation (routes/experiments.py) and the monitoring probe (routes/monitoring.py).
// The demo has one account, "demo", an administrator (GET /me answers it, id 1);
// everything else here is session state in d.ext.admin. Nothing leaves the browser.
import type { Account, AccessMember, ExperimentAccess, Role, Session, BackupInfo, BackupList,
  MonitoringDetection, MonitoringStatus, RestartState } from '@webdaq/lib/api'
import type { ApiToken, TokenLimits, TokenRole } from '@webdaq/lib/api-tokens'
import type { AuditEntry, AuditPage, AuditScope } from '@webdaq/lib/audit'
import type { BundlePlan, DatabaseCheck, DiagnosticItem, DiagnosticReport, DiagnosticStatus, DiagnosticSummary } from '@webdaq/lib/diagnostics'
import type { CurrentExperiment, Experiment, ExperimentList } from '@webdaq/lib/experiments'
import { ok, fail, type Res, type Router } from '../router'
import { isoLocal, type Daq } from '../../sim/state/daq'
import { core, DEMO_DIRECTORY } from './session'
import { WEBDAQ_VERSION } from '../../sim/version'

// The experiment as GET /me and /api/server-control name it (session.ts).
const DIR = DEMO_DIRECTORY.split('/').pop()!
const BASE = DEMO_DIRECTORY.slice(0, DEMO_DIRECTORY.lastIndexOf('/')) || '/'
const experimentName = (d: Daq) => ({ title: core(d).info.title as string, directory: DIR })
const ADDRESS = 'this browser'
const ROLES: Role[] = ['viewer', 'operator', 'admin']
const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 }
const TOKEN_ROLES: TokenRole[] = ['viewer', 'operator']
const MIN_PASSWORD = 8
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/
const DISK_TOTAL = 2e12
const DISK_FREE0 = 0.124 * DISK_TOTAL
const NOT_IN_DEMO = 'the in-browser demo has no disk and no other server to go to'

interface UserRec { id: number; username: string; email: string | null; role: Role; active: boolean; created: number; last_login: number | null }
interface TokenRec {
  id: number; token_id: string; user_id: number; name: string; role: TokenRole; read_only: boolean
  created: number; expires: number | null; last_used: number | null; last_used_address: string | null; revoked: number | null
}
interface BackupRec {
  name: string; kind: 'auto' | 'manual'; created: number; size: number
  includes_credentials: boolean; includes_trends: boolean; runs: number
}
interface ExpRec { id: string; name: string; directory: string; title: string; created: number; last_opened: number | null; archived: boolean; runs: number; size: number }
interface AuditRec extends AuditEntry { scope: AuditScope }

interface AdminState {
  t0: number
  users: UserRec[]
  nextUser: number
  tokens: TokenRec[]
  nextToken: number
  access: { restricted: boolean; members: Record<string, Role> }
  audit: AuditRec[]
  auditN: number
  diskWarningGb: number
  dbChecked: DatabaseCheck[] | null
  instance: number
  started: number
  backups: BackupRec[]
  automatic: boolean
  experiments: ExpRec[]
  base: string
}

const body = (b: unknown): Record<string, any> => (b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, any> : {})
const nowS = (d: Daq) => d.nowMs() / 1000
/** local_iso(…, 'seconds'): local time with its offset, no fraction. */
const iso = (s: number | null) => (s === null ? null : isoLocal(s * 1000).replace(/\.\d+(?=[+-]\d\d:\d\d$)/, ''))
const utc = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
const stamp = (s: number) => utc(s).replace(/[-:]/g, '')   // 20261201T101500Z
const hex = (d: Daq, n: number) => {
  let out = ''
  while (out.length < n) out += d.newId().replace(/[^0-9a-f]/g, '')
  return out.slice(0, n)
}

function initial(d: Daq): AdminState {
  const t = Math.round(nowS(d))
  const H = 3600, D = 86400
  return {
    t0: t,
    users: [
      { id: 1, username: 'demo', email: null, role: 'admin', active: true, created: t - 120 * D, last_login: t },
      { id: 2, username: 'shift', email: null, role: 'operator', active: true, created: t - 90 * D, last_login: t - 2 * D },
      { id: 3, username: 'guest', email: null, role: 'viewer', active: true, created: t - 30 * D, last_login: t - 9 * D },
    ],
    nextUser: 4,
    tokens: [
      { id: 1, token_id: hex(d, 12), user_id: 1, name: 'wall display', role: 'viewer', read_only: true,
        created: t - 40 * D, expires: t + 325 * D, last_used: t - 20 * 60, last_used_address: ADDRESS, revoked: null },
      { id: 2, token_id: hex(d, 12), user_id: 2, name: 'night-shift monitor', role: 'operator', read_only: true,
        created: t - 60 * D, expires: t + 12 * D, last_used: t - 7 * H, last_used_address: ADDRESS, revoked: null },
    ],
    nextToken: 3,
    access: { restricted: false, members: { demo: 'admin', shift: 'operator' } },
    audit: [],
    auditN: 0,
    diskWarningGb: 20,
    dbChecked: null,
    instance: 1,
    started: t,
    backups: [
      { name: `backup-${stamp(t - 5 * D - 3 * H)}-manual.zip`, kind: 'manual', created: t - 5 * D - 3 * H, size: 1_412_000, includes_credentials: true, includes_trends: false, runs: 0 },
      { name: `backup-${stamp(t - 50 * H)}-auto.zip`, kind: 'auto', created: t - 50 * H, size: 1_388_000, includes_credentials: true, includes_trends: false, runs: 0 },
      { name: `backup-${stamp(t - 26 * H)}-auto.zip`, kind: 'auto', created: t - 26 * H, size: 1_401_000, includes_credentials: true, includes_trends: false, runs: 0 },
    ],
    automatic: true,
    experiments: [
      { id: 'a1d3e5f70001', name: DIR, directory: DEMO_DIRECTORY, title: '',
        created: t - 120 * D, last_opened: t, archived: false, runs: 0, size: 0 },
      { id: 'a1d3e5f70002', name: 'detector-tests', directory: `${BASE}/detector-tests`, title: 'Detector tests (example)',
        created: t - 300 * D, last_opened: t - 130 * D, archived: false, runs: 14, size: 6.2e9 },
    ],
    base: BASE,
  }
}

export const adminState = (d: Daq): AdminState => (d.ext.admin ??= initial(d))

// ── shared with alarms.ts ──────────────────────────────────────────────────

/** Epoch seconds of the newest backup, or null. */
export function lastBackupAt(d: Daq): number | null {
  const b = adminState(d).backups
  return b.length ? Math.max(...b.map(x => x.created)) : null
}

/** The simulated data disk: it fills with the runs' files. */
export function disk(d: Daq): { total: number; free: number } {
  const used = d.runs.reduce((s, r) => s + (r.demo?.bytes ?? 0), 0) + (d.running ? d.runBytes : 0)
  return { total: DISK_TOTAL, free: Math.max(0, DISK_FREE0 - used) }
}

/** Write one entry into the audit trail (also used by alarms.ts). */
export function audit(d: Daq, e: { scope?: AuditScope; action: string; kind: string; summary: string; method: string; path: string; status?: number | null; run?: number | null; details?: Record<string, unknown>; message?: string }) {
  const S = adminState(d)
  const ts = nowS(d)
  S.auditN++
  S.audit.unshift({
    id: (S.auditN.toString(16) + hex(d, 15)).slice(0, 16), at: iso(ts)!, ts, user: 'demo', role: 'admin', address: ADDRESS,
    action: e.action, kind: e.kind, summary: e.summary, method: e.method, path: e.path,
    status: e.status === undefined ? 200 : e.status, run: e.run ?? null, details: e.details ?? {}, scope: e.scope ?? 'experiment',
    ...(e.message ? { message: e.message } : {}),
  })
  if (S.audit.length > 300) S.audit.length = 300
}

// ── small helpers ──────────────────────────────────────────────────────────

const CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 }
  return t
})()
function crc32(b: Uint8Array) {
  let c = 0xffffffff
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
/** A real (stored, uncompressed) ZIP archive of a few text files. */
function zip(files: { name: string; text: string }[], whenS: number): ArrayBuffer {
  const enc = new TextEncoder()
  const dt = new Date(whenS * 1000)
  const dosTime = (dt.getHours() << 11) | (dt.getMinutes() << 5) | (dt.getSeconds() >> 1)
  const dosDate = ((dt.getFullYear() - 1980) << 9) | ((dt.getMonth() + 1) << 5) | dt.getDate()
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const f of files) {
    const name = enc.encode(f.name), data = enc.encode(f.text), crc = crc32(data)
    const h = new DataView(new ArrayBuffer(30))
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true)
    h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true); h.setUint32(14, crc, true)
    h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true)
    const c = new DataView(new ArrayBuffer(46))
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true)
    c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true); c.setUint32(16, crc, true)
    c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, name.length, true)
    c.setUint32(42, offset, true)
    parts.push(new Uint8Array(h.buffer), name, data)
    central.push(new Uint8Array(c.buffer), name)
    offset += 30 + name.length + data.length
  }
  const cdSize = central.reduce((s, x) => s + x.length, 0)
  const e = new DataView(new ArrayBuffer(22))
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true)
  e.setUint32(12, cdSize, true); e.setUint32(16, offset, true)
  const all = [...parts, ...central, new Uint8Array(e.buffer)]
  const out = new Uint8Array(all.reduce((s, x) => s + x.length, 0))
  let p = 0
  for (const x of all) { out.set(x, p); p += x.length }
  return out.buffer
}
const file = (data: ArrayBuffer | string, type: string, name: string): Res => ({
  status: 200,
  data: new Blob([data], { type }),
  headers: { 'content-type': type, 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' },
})

class Refusal extends Error { constructor(message: string, public status = 400, public extra: Record<string, unknown> = {}) { super(message) } }
/** Run a handler; a Refusal becomes {message}, with its status. */
const guard = (f: () => Res): Res => {
  try { return f() } catch (e) {
    if (e instanceof Refusal) return fail(e.status, { message: e.message, ...e.extra })
    throw e
  }
}

// ── the routes ─────────────────────────────────────────────────────────────

export default function admin(r: Router, d: Daq) {
  const S = () => adminState(d)
  const me = () => S().users.find(u => u.id === 1)!
  const userDict = (u: UserRec): Account => ({ id: u.id, username: u.username, email: u.email, role: u.role, active: u.active, created_at: iso(u.created), last_login: iso(u.last_login) })
  const findUser = (name: string) => S().users.find(u => u.username.toLowerCase() === name.trim().toLowerCase())
  const session = (): Session => ({ token: 'demo', username: 'demo', role: 'admin' })

  // ── one's own account ──
  r.post('/me/password', req => guard(() => {
    const b = body(req.body)
    if (typeof b.current_password !== 'string' || !b.current_password) throw new Refusal('The current password is not right.', 403)
    checkPassword(b.new_password)
    audit(d, { scope: 'installation', action: 'auth.change_password', kind: 'accounts', summary: 'Changed own password', method: 'POST', path: '/me/password' })
    return ok(session())
  }))
  const checkPassword = (p: unknown) => {
    if (typeof p !== 'string' || p.length < MIN_PASSWORD) throw new Refusal(`A password needs at least ${MIN_PASSWORD} characters.`)
    if (p.length > 1024) throw new Refusal('That password is too long.')
  }

  // ── API tokens ──
  const tokenState = (t: TokenRec): ApiToken['state'] => {
    if (t.revoked !== null) return 'revoked'
    if (t.expires !== null && t.expires <= nowS(d)) return 'expired'
    const owner = S().users.find(u => u.id === t.user_id)
    if (!owner || !owner.active) return 'owner'
    if (RANK[t.role] > RANK[owner.role]) return 'role'
    return 'active'
  }
  const describe = (t: TokenRec, withOwner = false): ApiToken => ({
    id: t.id, name: t.name, prefix: `wdq_${t.token_id}`, role: t.role, read_only: t.read_only,
    created_at: iso(t.created), expires_at: iso(t.expires), last_used_at: iso(t.last_used), last_used_address: t.last_used_address,
    state: tokenState(t),
    ...(withOwner ? { owner: S().users.find(u => u.id === t.user_id)?.username ?? null } : {}),
  })
  const limits = (): TokenLimits => ({ roles: TOKEN_ROLES.filter(x => RANK[x] <= RANK[me().role]), default_days: 365, max_days: 3650 })
  r.get('/me/tokens', () => ok({ tokens: S().tokens.filter(t => t.user_id === 1 && t.revoked === null).map(t => describe(t)), ...limits() }))
  r.post('/me/tokens', req => guard(() => {
    const b = body(req.body)
    if (typeof b.name !== 'string') throw new Refusal('Give the token a name: what will use it ("night-shift monitor").')
    const name = b.name.split(/\s+/).filter(Boolean).join(' ')
    if (name.length < 1 || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) throw new Refusal('A token name is 1 to 64 characters: what will use it ("night-shift monitor").')
    const role = b.role ?? 'viewer'
    if (!TOKEN_ROLES.includes(role)) throw new Refusal('A token is a viewer (reads) or an operator (reads and acts). There are no administrator tokens.')
    const readOnly = b.read_only ?? false
    if (typeof readOnly !== 'boolean') throw new Refusal("'read_only' is true or false.")
    const never = b.never_expires
    if (never !== undefined && never !== null && typeof never !== 'boolean') throw new Refusal("'never_expires' is true or false.")
    let days = b.expires_in_days
    let expires: number | null
    if (never) {
      if (days !== undefined && days !== null) throw new Refusal('Either a number of days, or never: not both.')
      expires = null
    } else {
      if (days === undefined || days === null) days = 365
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 3650) {
        throw new Refusal('\'expires_in_days\' is a whole number of days, 1 to 3650. For a token that never expires send "never_expires": true instead.')
      }
      expires = Math.round(nowS(d)) + days * 86400
    }
    const mine = S().tokens.filter(t => t.user_id === 1 && t.revoked === null && (t.expires === null || t.expires > nowS(d)))
    if (mine.length >= 50) throw new Refusal('demo already has 50 tokens. Revoke the ones that are no longer used.', 409)
    if (mine.some(t => t.name.toLowerCase() === name.toLowerCase())) throw new Refusal(`demo already has a token called ${name}. Revoke it first, or choose another name.`, 409)
    const rec: TokenRec = { id: S().nextToken++, token_id: hex(d, 12), user_id: 1, name, role, read_only: readOnly, created: Math.round(nowS(d)), expires, last_used: null, last_used_address: null, revoked: null }
    S().tokens.push(rec)
    audit(d, { scope: 'installation', action: 'auth.create_token', kind: 'accounts', summary: `Made the API token ${name}`, method: 'POST', path: '/me/tokens', details: { name, role, read_only: readOnly } })
    // Shown once, as the server does. Obviously not a working secret: the demo has none.
    const text = `wdq_${rec.token_id}_${'0'.repeat(16)}demo${'0'.repeat(16)}only-in-the-browser`
    return ok({ token: text, details: describe(rec) }, 201)
  }))
  const liveToken = (id: string) => {
    const t = S().tokens.find(x => x.id === Number(id))
    if (!t || t.revoked !== null) throw new Refusal('No such token.', 404)
    return t
  }
  const revoke = (t: TokenRec, path: string) => {
    t.revoked = Math.round(nowS(d))
    audit(d, { scope: 'installation', action: 'auth.revoke_token', kind: 'accounts', summary: `Revoked the API token ${t.name}`, method: 'DELETE', path })
    return ok({ message: `Token ${t.name} revoked` })
  }
  r.delete('/me/tokens/<int:token_row_id>', (_q, p) => guard(() => {
    const t = liveToken(p.token_row_id)
    if (t.user_id !== 1) throw new Refusal('No such token.', 404)
    return revoke(t, `/me/tokens/${p.token_row_id}`)
  }))
  r.get('/tokens', () => ok({ tokens: S().tokens.filter(t => t.revoked === null).map(t => describe(t, true)) }))
  r.delete('/tokens/<int:token_row_id>', (_q, p) => guard(() => revoke(liveToken(p.token_row_id), `/tokens/${p.token_row_id}`)))

  // ── everyone's accounts ──
  const sortedUsers = () => [...S().users].sort((a, b) => a.username.toLowerCase().localeCompare(b.username.toLowerCase()))
  r.get('/users', () => ok({ users: sortedUsers().map(userDict), roles: ROLES, min_password_length: MIN_PASSWORD }))
  r.post('/users', req => guard(() => {
    const b = body(req.body)
    const username = typeof b.username === 'string' ? b.username.trim() : ''
    if (!USERNAME.test(username)) throw new Refusal('A username is 3 to 64 letters, digits, dots, dashes or underscores, starting with a letter or a digit.')
    checkPassword(b.password)
    const role = b.role || 'operator'
    if (!ROLES.includes(role)) throw new Refusal(`A role is one of: ${ROLES.join(', ')}.`)
    if (b.email !== undefined && b.email !== null && typeof b.email !== 'string') throw new Refusal('The e-mail address is text.')
    if (findUser(username)) throw new Refusal(`There is already an account called ${username}.`, 409)
    const u: UserRec = { id: S().nextUser++, username, email: b.email ? String(b.email).trim() || null : null, role, active: true, created: Math.round(nowS(d)), last_login: null }
    S().users.push(u)
    audit(d, { scope: 'installation', action: 'auth.create_user', kind: 'accounts', summary: `Made the account ${username} (${role})`, method: 'POST', path: '/users', details: { username, role } })
    return ok({ user: userDict(u) }, 201)
  }))
  const userOr404 = (id: string) => {
    const u = S().users.find(x => x.id === Number(id))
    if (!u) throw new Refusal('No such account.', 404)
    return u
  }
  const otherAdmins = (u: UserRec) => S().users.filter(x => x.id !== u.id && x.role === 'admin' && x.active).length
  r.add('PATCH', '/users/<int:user_id>', (req, p) => guard(() => {
    const b = body(req.body)
    const u = userOr404(p.user_id)
    if (b.active !== undefined && b.active !== null && typeof b.active !== 'boolean') throw new Refusal("'active' is true or false.")
    if (b.email !== undefined && b.email !== null && typeof b.email !== 'string') throw new Refusal("'email' is text.")
    if (b.role !== undefined && b.role !== null && !ROLES.includes(b.role)) throw new Refusal(`A role is one of: ${ROLES.join(', ')}.`)
    if (b.password !== undefined && b.password !== null) checkPassword(b.password)
    const demoting = b.role && b.role !== 'admin'
    if ((demoting || b.active === false) && u.role === 'admin' && u.active && otherAdmins(u) === 0) {
      throw new Refusal(`${u.username} is the only administrator: ${b.active === false ? 'deactivating it' : 'changing its role'} would leave nobody able to manage the accounts. Make someone else an administrator first.`, 409)
    }
    if (b.role) u.role = b.role
    if (typeof b.active === 'boolean') u.active = b.active
    if (typeof b.email === 'string') u.email = b.email.trim() || null
    audit(d, { scope: 'installation', action: 'auth.update_user', kind: 'accounts', summary: `Changed the account ${u.username}`, method: 'PATCH', path: `/users/${u.id}`, details: { role: b.role ?? undefined, active: b.active ?? undefined } })
    return ok({ user: userDict(u) })
  }))
  r.delete('/users/<int:user_id>', (_q, p) => guard(() => {
    const u = userOr404(p.user_id)
    if (u.id === 1) throw new Refusal('This is the account you are logged in with. Ask another administrator to remove it.', 409)
    if (u.role === 'admin' && u.active && otherAdmins(u) === 0) throw new Refusal(`${u.username} is the only administrator.`, 409)
    S().users = S().users.filter(x => x.id !== u.id)
    audit(d, { scope: 'installation', action: 'auth.delete_user', kind: 'accounts', summary: `Removed the account ${u.username}`, method: 'DELETE', path: `/users/${u.id}` })
    return ok({ message: `${u.username} removed` })
  }))

  // ── who may open this experiment ──
  const describeAccess = (): ExperimentAccess => {
    const a = S().access
    const members: AccessMember[] = Object.entries(a.members)
      .sort(([x], [y]) => x.toLowerCase().localeCompare(y.toLowerCase()))
      .map(([name, role]) => {
        const u = findUser(name)
        return { username: u ? u.username : name, role, has_account: !!u, active: u ? u.active : null, installation_admin: !!u && u.role === 'admin' && u.active }
      })
    return {
      restricted: a.restricted, members,
      installation_admins: sortedUsers().filter(u => u.role === 'admin' && u.active).map(u => u.username),
      roles: ROLES, problem: null, can_edit: true, installation_admin: true,
      experiment: experimentName(d), max_members: 200,
    }
  }
  r.get('/experiment/access', () => ok(describeAccess()))
  r.put('/experiment/access', req => guard(() => {
    const change = req.body
    if (!change || typeof change !== 'object' || Array.isArray(change)) throw new Refusal('The access list is an object: {"restricted": true or false, "members": {username: role}}.')
    const c = change as Record<string, any>
    const unknown = Object.keys(c).filter(k => k !== 'restricted' && k !== 'members').sort()
    if (unknown.length) throw new Refusal(`Not part of an access list: ${unknown.join(', ')}.`)
    if ('restricted' in c && typeof c.restricted !== 'boolean') throw new Refusal('restricted is true or false.')
    let members: Record<string, Role> | null = null
    if ('members' in c) {
      const raw = c.members
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Refusal('members is an object of username and role.')
      if (Object.keys(raw).length > 200) throw new Refusal('At most 200 members.')
      members = {}
      const seen = new Set<string>()
      for (const [name0, role] of Object.entries(raw)) {
        const name = name0.trim()
        if (!USERNAME.test(name)) throw new Refusal(`'${name0}' is not a username. A username is 3 to 64 letters, digits, dots, dashes or underscores, starting with a letter or a digit.`)
        if (typeof role !== 'string' || !ROLES.includes(role as Role)) throw new Refusal(`The role of ${name} is one of: ${ROLES.join(', ')}.`)
        if (seen.has(name.toLowerCase())) throw new Refusal(`${name} is in the list twice.`)
        seen.add(name.toLowerCase())
        members[findUser(name)?.username ?? name] = role as Role
      }
    }
    const a = S().access
    if ('restricted' in c) a.restricted = c.restricted
    if (members) a.members = members
    audit(d, { action: 'access.set_access', kind: 'settings', summary: `Changed who may open this experiment (${a.restricted ? 'members only' : 'every account'}, ${Object.keys(a.members).length} member(s))`, method: 'PUT', path: '/experiment/access' })
    return ok(describeAccess())
  }))

  // ── the audit trail ──
  const runEntries = (): AuditRec[] => {
    const out: AuditRec[] = []
    for (const run of d.runs) {
      if (!run.demo) continue
      const start = d.runWallAt(run, run.demo.sim_start_s) / 1000
      const mk = (ts: number, what: 'start' | 'stop'): AuditRec => ({
        id: `${what === 'start' ? 'a' : 'b'}${run.run_number.toString(16).padStart(3, '0')}${Math.round(ts).toString(16)}`.slice(0, 16),
        at: iso(ts)!, ts, user: 'demo', role: 'admin', address: ADDRESS,
        action: `experiment.${what}_run`, kind: 'run', summary: `${what === 'start' ? 'Started' : 'Stopped'} run ${run.run_number}`,
        method: 'POST', path: `/experiment/${what}_run`, status: 200, run: run.run_number, details: {}, scope: 'experiment',
      })
      out.push(mk(start, 'start'))
      if (run.demo.sim_end_s !== null) out.push(mk(d.runWallAt(run, run.demo.sim_end_s) / 1000, 'stop'))
    }
    return out
  }
  const allEntries = (scope: AuditScope): AuditRec[] => {
    const login: AuditRec = {
      id: 'f0' + S().t0.toString(16), at: iso(S().t0)!, ts: S().t0, user: 'demo', role: 'admin', address: ADDRESS,
      action: 'auth.login', kind: 'accounts', summary: 'Logged in', method: 'POST', path: '/login', status: 200, run: null, details: {}, scope: 'installation',
    }
    return [...S().audit, ...runEntries(), login].filter(e => e.scope === scope).sort((a, b) => b.ts - a.ts)
  }
  const search = (scope: AuditScope, q: Record<string, string>, paged: boolean): { entries: AuditEntry[]; next: string | null } => {
    const time = (k: string) => {
      if (!q[k]) return null
      const t = Date.parse(q[k])
      if (Number.isNaN(t)) throw new Refusal(`'${k}' is not a time.`)
      return t / 1000
    }
    const since = time('since'), until = time('until')
    let run: number | null = null
    if (q.run) { run = Number(q.run); if (!Number.isInteger(run)) throw new Refusal("'run' is a run number.") }
    let limit = 100
    if (q.limit !== undefined && q.limit.trim() !== '') {
      limit = Number(q.limit)
      if (!Number.isInteger(limit)) throw new Refusal("'limit' has to be a number.")
      if (limit < 1) throw new Refusal("'limit' has to be at least 1.")
      limit = Math.min(limit, 500)
    }
    let cursor: [number, string] | null = null
    if (q.cursor) {
      const m = /^([0-9.]+)~([0-9a-f]{1,32})$/.exec(q.cursor)
      if (!m) throw new Refusal("'cursor' is not one this server gave.")
      cursor = [Number(m[1]), m[2]]
    }
    const text = (q.q ?? '').toLowerCase()
    const match = (e: AuditRec) =>
      (since === null || e.ts >= since) && (until === null || e.ts <= until)
      && (!q.user || (e.user ?? '').toLowerCase() === q.user.toLowerCase())
      && (!q.action || e.action.startsWith(q.action)) && (!q.kind || e.kind === q.kind)
      && (run === null || e.run === run) && (!['1', 'true', 'yes'].includes(q.refused ?? '') || (e.status ?? 0) >= 400)
      && (!text || [e.summary, e.action, e.path, e.user ?? '', e.message ?? ''].some(s => s.toLowerCase().includes(text)))
    let list = allEntries(scope)
    if (cursor) {
      const i = list.findIndex(e => e.id === cursor![1])
      list = i >= 0 ? list.slice(i + 1) : list.filter(e => e.ts < cursor![0])
    }
    const found = list.filter(match)
    const page = paged ? found.slice(0, limit) : found
    const next = paged && found.length > limit ? `${page[page.length - 1].ts.toFixed(3)}~${page[page.length - 1].id}` : null
    return { entries: page.map(({ scope: _s, ...e }) => e), next }
  }
  const listing = (scope: AuditScope) => (req: { query: Record<string, string> }) => guard(() => {
    try {
      const { entries, next } = search(scope, req.query, true)
      const page: AuditPage = { entries, next_cursor: next, scope, kinds: ['run', 'logbook', 'boards', 'current', 'calibration', 'histograms', 'settings', 'analysis', 'export', 'accounts', 'installation', 'backup', 'server'] }
      return ok(page)
    } catch (e) {
      if (e instanceof Refusal) return fail(400, { error: e.message })
      throw e
    }
  })
  r.get('/audit', listing('experiment'))
  r.get('/audit/installation', listing('installation'))
  r.get('/audit/export', req => {
    const scope = (req.query.scope || 'experiment').trim().toLowerCase()
    if (scope !== 'experiment' && scope !== 'installation') return fail(400, { error: "'scope' is 'experiment' or 'installation'." })
    let entries: AuditEntry[]
    try { entries = search(scope, req.query, false).entries } catch (e) {
      if (e instanceof Refusal) return fail(400, { error: e.message })
      throw e
    }
    const cell = (v: unknown) => {
      let t = v === null || v === undefined ? '' : String(v)
      if (/^[=+\-@\t\r]/.test(t)) t = "'" + t
      return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t
    }
    const rows = [['time', 'user', 'role', 'address', 'kind', 'action', 'summary', 'status', 'message', 'run', 'method', 'path', 'details']]
    for (const e of entries) {
      rows.push([e.at, e.via ? `${e.user} via ${e.via}` : e.user, e.role, e.address, e.kind, e.action, e.summary, e.status, e.message,
        e.run, e.method, e.path, Object.keys(e.details).length ? JSON.stringify(e.details) : ''] as any)
    }
    const csv = '\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n'
    const day = (s: number) => isoLocal(s * 1000).slice(0, 10)
    const ts = entries.map(e => e.ts)
    const first = ts.length ? day(Math.min(...ts)) : day(nowS(d)), last = ts.length ? day(Math.max(...ts)) : first
    const subject = scope === 'installation' ? 'installation' : DIR
    return file(csv, 'text/csv; charset=utf-8', `audit-${subject}-${first === last ? first : `${first}_${last}`}.csv`)
  })

  // ── the System page ──
  const item = (id: string, group: string, title: string, status: DiagnosticStatus, summary: string, advice = '',
    details: DiagnosticItem['details'] = {}, admin: DiagnosticItem['admin'] = {}, more: Partial<DiagnosticItem> = {}): DiagnosticItem =>
    ({ id, group, title, status, summary, advice, details, admin, action: null, ...more })
  const gb = (b: number) => `${(b / 1e9).toFixed(b >= 1e11 ? 0 : 1)} GB`
  const ago = (s: number) => {
    const x = Math.max(0, nowS(d) - s)
    return x < 120 ? `${Math.round(x)} s` : x < 7200 ? `${Math.round(x / 60)} min` : x < 172800 ? `${(x / 3600).toFixed(1)} h` : `${Math.round(x / 86400)} d`
  }
  const report = (browserMs: number | null): DiagnosticReport => {
    const s = S()
    const dk = disk(d)
    const items: DiagnosticItem[] = []
    const nb = d.boards.length
    items.push(item('acquisition', 'acquisition', 'Acquisition', 'ok',
      d.running ? `Run ${d.runNumber} is going with ${nb} simulated board${nb === 1 ? '' : 's'}.`
        : nb ? `${nb} simulated board${nb === 1 ? '' : 's'} configured; no run is going.` : 'No board is configured yet: the simulated V1730 can be added under Boards.',
      '', { Boards: nb, 'Run going': d.running ? 'yes' : 'no' }))
    items.push(item('current', 'acquisition', 'Beam-current monitor', d.current.connected ? 'ok' : 'warn',
      d.current.connected ? 'The simulated current monitor answers.' : 'The simulated current monitor is disconnected.',
      d.current.connected ? '' : 'Reconnect it under Troubleshoot.', { Module: d.current.module_type }))
    const last = d.metricTree().map(p => d.metrics.get(p)?.t.at(-1) ?? 0).reduce((a, b) => Math.max(a, b), 0)
    items.push(item('metrics', 'acquisition', 'Rates and trends', 'ok',
      `Kept by WebDAQ itself, in this page's memory.${last ? ` Last value ${ago(last)} ago.` : ''}`, '', { Series: d.metricTree().length }))
    const warnGb = s.diskWarningGb
    const diskStatus: DiagnosticStatus = dk.free < warnGb * 1e9 / 4 ? 'bad' : dk.free < warnGb * 1e9 ? 'warn' : 'ok'
    items.push(item('disk', 'storage', 'Disk space for the data', diskStatus,
      `${gb(dk.free)} free of ${gb(dk.total)} (${(100 * dk.free / dk.total).toFixed(1)} %). A simulated disk: the demo writes nothing to yours.`,
      diskStatus === 'ok' ? '' : 'Move finished runs to another disk.',
      { Free: gb(dk.free), Total: gb(dk.total), 'Warning below': `${warnGb} GB` }, { Directory: `${DEMO_DIRECTORY}/data` },
      { settings: { disk_warning_gb: warnGb } }))
    const checked = s.dbChecked?.find(x => x.name === 'Run database')
    items.push(item('database', 'storage', 'Run database', 'ok',
      `${d.runs.length} run${d.runs.length === 1 ? '' : 's'} recorded.${checked ? ` Checked ${ago(Date.parse(checked.checked_at) / 1000)} ago: sound.` : ''}`,
      '', { Runs: d.runs.length }, { File: `${DEMO_DIRECTORY}/app.db` }))
    const lb = lastBackupAt(d)
    const backupAge = lb === null ? Infinity : nowS(d) - lb
    items.push(item('backup', 'storage', 'Backups', backupAge > 3 * 86400 ? 'warn' : 'ok',
      lb === null ? 'No backup of this experiment yet.' : `The newest is ${ago(lb)} old.`,
      backupAge > 3 * 86400 ? 'Make one under Settings → Backups.' : '',
      { 'Automatic backups': s.automatic ? 'on, once a day' : 'off', 'Archives kept': s.backups.length }, { Directory: `${DEMO_DIRECTORY}/backups` }))
    items.push(item('version', 'installation', 'Version', 'ok', `WebDAQ ${WEBDAQ_VERSION}, the in-browser demo.`, '', { Frontend: WEBDAQ_VERSION, Server: 'simulated in this page' }))
    items.push(item('caendaq', 'installation', 'Acquisition modules', 'ok', 'Simulated: no CAEN library is needed in the demo.', '', { CaenDAQ: 'simulated' }))
    items.push(item('plugins', 'installation', 'Plug-ins', 'ok', 'None installed.'))
    items.push(item('start', 'installation', 'How the server runs', 'ok',
      `Simulated in a Web Worker inside this page; started ${ago(s.started)} ago.`, '', { Restarts: s.instance - 1 }))
    const skew = browserMs === null ? null : Math.abs(browserMs - d.nowMs()) / 1000
    items.push(item('clock', 'installation', 'Clock', skew === null ? 'unknown' : skew > 300 ? 'bad' : skew > 30 ? 'warn' : 'ok',
      skew === null ? 'This browser did not say its time.' : `The simulated DAQ computer and this browser agree within ${Math.max(1, Math.round(skew))} s: they share one clock.`))
    items.push(item('updates', 'installation', 'Updates', 'ok', 'The demo does not look for updates: nothing leaves the browser.'))
    const hour = d.events.filter(e => e.kind === 'alert' && e.at >= nowS(d) - 3600)
    const groups = new Map<string, { count: number; first: number; last: number }>()
    for (const e of hour) {
      const g = groups.get(e.title) ?? { count: 0, first: e.at, last: e.at }
      g.count++; g.first = Math.min(g.first, e.at); g.last = Math.max(g.last, e.at)
      groups.set(e.title, g)
    }
    const logTime = (t: number) => isoLocal(t * 1000).slice(0, 19).replace('T', ' ')
    items.push(item('log', 'log', 'Recent warnings and errors', hour.length ? 'warn' : 'ok',
      hour.length ? `${hour.length} warning${hour.length === 1 ? '' : 's'} in the last hour.` : 'No warning or error in the last hour.',
      hour.length ? 'The alerts behind them are on the Alerts page.' : '', {}, {},
      { entries: [...groups].map(([message, g]) => ({ level: 'WARNING' as const, source: 'alerting', count: g.count, first: logTime(g.first), last: logTime(g.last), message })) }))
    const rank = { ok: 0, unknown: 0, warn: 1, bad: 2 } as const
    const worst = items.reduce((w, i) => Math.max(w, rank[i.status]), 0)
    return {
      generated_at: iso(nowS(d))!, live: true, experiment: DIR,
      overall: (['ok', 'warn', 'bad'] as const)[worst],
      groups: [{ id: 'acquisition', title: 'Acquisition and instruments' }, { id: 'storage', title: 'Disk, database and backups' },
        { id: 'installation', title: 'This installation' }, { id: 'log', title: 'Server log' }],
      items, detail: 'full',
    }
  }
  r.get('/diagnostics', req => {
    const v = Number(req.query.now ?? '')
    return ok(report(Number.isFinite(v) && v > 0 && v < 1e14 ? v : null))
  })
  r.get('/diagnostics/summary', () => {
    const full = report(null)
    const shown = full.items.filter(i => i.id !== 'updates' && i.id !== 'clock')
    const bad = shown.filter(i => i.status === 'bad'), warn = shown.filter(i => i.status === 'warn')
    const summary: DiagnosticSummary = {
      overall: bad.length ? 'bad' : warn.length ? 'warn' : 'ok', bad: bad.length, warn: warn.length,
      problems: [...bad, ...warn].slice(0, 6).map(i => ({ id: i.id, title: i.title, status: i.status, summary: i.summary })),
      generated_at: full.generated_at,
    }
    return ok(summary)
  })
  r.put('/diagnostics/settings', req => {
    const c = req.body as Record<string, any> | null
    if (!c || typeof c !== 'object' || !('disk_warning_gb' in c)) return fail(400, { message: 'Give disk_warning_gb: the free space, in GB, below which the disk is a warning.' })
    const v = c.disk_warning_gb
    if (typeof v !== 'number' || Number.isNaN(v)) return fail(400, { message: 'disk_warning_gb is a number of gigabytes.' })
    if (v < 0.1 || v > 100000) return fail(400, { message: 'disk_warning_gb is between 0.1 and 100000 GB.' })
    S().diskWarningGb = v
    audit(d, { action: 'diagnostics.set_settings', kind: 'settings', summary: `Set the disk warning to ${v} GB`, method: 'PUT', path: '/diagnostics/settings' })
    return ok({ disk_warning_gb: v })
  })
  r.post('/diagnostics/database-check', () => {
    const at = iso(nowS(d))!
    const checks: DatabaseCheck[] = [
      { name: 'Run database', ok: true, message: `ok: ${d.runs.length} run record${d.runs.length === 1 ? '' : 's'} read back (simulated check of the in-page database).`, seconds: 0.04, checked_at: at },
      { name: 'Rates and trends', ok: true, message: 'ok (quick check, simulated).', seconds: 0.01, checked_at: at },
      { name: 'Accounts', ok: true, message: 'ok (simulated).', seconds: 0.01, checked_at: at },
    ]
    S().dbChecked = checks
    audit(d, { action: 'diagnostics.check_databases', kind: 'server', summary: 'Checked the databases', method: 'POST', path: '/diagnostics/database-check' })
    return ok({ databases: checks })
  })
  const plan = (): BundlePlan => ({
    contents: [
      { name: 'diagnostics.json, diagnostics.txt', what: 'Everything the System page shows, for administrators.' },
      { name: 'server.log', what: 'The last lines of the server log (in the demo: a few lines saying it is simulated).' },
      { name: 'conf/', what: 'The settings files of this experiment, without passwords, tokens, bot keys or webhook addresses.' },
      { name: 'README.txt', what: 'What this file is: a support bundle of the in-browser demo.' },
    ],
    never: [
      'Run data, spectra and the run database (run names, notes, the logbook).',
      'The accounts: no password, no password hash, no API token or its hash.',
      'The key that signs the sessions, the setup code and the control token.',
      'Backups, and the store of rates and trends.',
    ],
    settings_files: ['conf/settings.json', 'conf/histograms.json', 'conf/stats.json', 'conf/alerts.json', 'conf/current.json'],
    left_out: [{ file: 'conf/elog.json', why: 'holds a password' }],
    max_log_bytes: 2 * 1024 * 1024,
    audit_entries: 1000,
  })
  r.get('/diagnostics/bundle', () => ok(plan()))
  r.post('/diagnostics/bundle', req => {
    const v = Number(req.query.now ?? '')
    const full = report(Number.isFinite(v) && v > 0 && v < 1e14 ? v : null)
    const t = nowS(d)
    const text = full.items.map(i => `${{ ok: 'OK     ', warn: 'WARNING', bad: 'PROBLEM', unknown: 'UNKNOWN' }[i.status]}  ${i.title}: ${i.summary}`).join('\n') + '\n'
    const data = zip([
      { name: 'README.txt', text: 'Support bundle of the WebDAQ in-browser demo.\nEverything in it was simulated inside your browser: no real installation, no real data.\n' },
      { name: 'diagnostics.json', text: JSON.stringify(full, null, 2) + '\n' },
      { name: 'diagnostics.txt', text },
      { name: 'server.log', text: '[demo] WebDAQ server simulated in a Web Worker inside this page (test mode).\n[demo] No hardware, no network.\n' },
      { name: 'conf/settings.json', text: JSON.stringify({ boards: d.boards, save: d.save }, null, 2) + '\n' },
    ], t)
    audit(d, { scope: 'installation', action: 'diagnostics.make_bundle', kind: 'server', summary: 'Downloaded a support bundle', method: 'POST', path: '/diagnostics/bundle' })
    return file(data, 'application/zip', `webdaq-support-${DIR}-${stamp(t).replace('T', '-').replace('Z', '')}.zip`)
  })
  r.get('/diagnostics/restart', () => {
    const st: RestartState = { possible: true, kind: 'service', message: null, command: null, run_going: d.running }
    return ok(st)
  })
  r.post('/diagnostics/restart', req => {
    const going = d.running
    if (going && body(req.body).confirm_run !== true) {
      return fail(409, { message: 'A run is going. Restarting the server closes it first: the run is stopped properly and its data are kept, but nothing is acquired until someone starts the next run. Confirm to restart anyway.', code: 'run_going' })
    }
    if (going) d.stopRun()
    // The simulated server "comes back" at once, as a new instance (GET /api/server-control says which).
    S().instance++
    S().started = Math.round(nowS(d))
    audit(d, { scope: 'installation', action: 'diagnostics.restart_server', kind: 'server', summary: 'Restarted the DAQ server (simulated)', method: 'POST', path: '/diagnostics/restart', status: 202, details: going ? { during_run: 'yes' } : {} })
    return ok({ restarting: true, during_run: going }, 202)
  })

  // ── backups ──
  const NAME = /^backup-(\d{8}T\d{6}Z)-(auto|manual)\.zip$/
  const info = (b: BackupRec): BackupInfo => ({
    name: b.name, kind: b.kind, created: utc(b.created), size: b.size, readable: true,
    includes_credentials: b.includes_credentials, includes_trends: b.includes_trends, webdaq_version: WEBDAQ_VERSION,
    included: { database: true, conf: 9, calib: 2, runs: b.runs, run_files: b.runs * 4 },
    ...(b.kind === 'auto' ? { attachments_outside: 0 } : {}),
  })
  const list = () => [...S().backups].sort((a, b) => b.created - a.created).map(info)
  r.get('/backups', () => {
    const out: BackupList = {
      backups: list(), directory: `${DEMO_DIRECTORY}/backups`, experiment: DIR,
      keep_automatic: 7, record_max_bytes: 5 * 1024 * 1024, automatic: S().automatic, trends_bytes: 3_600_000,
    }
    return ok(out)
  })
  r.put('/backups/settings', req => {
    const v = body(req.body).automatic
    if (typeof v !== 'boolean') return fail(400, { message: 'automatic is true or false.' })
    S().automatic = v
    audit(d, { scope: 'installation', action: 'backup.set_backup_settings', kind: 'backup', summary: `Switched the daily backup ${v ? 'on' : 'off'}`, method: 'PUT', path: '/backups/settings' })
    return ok({ automatic: v })
  })
  r.post('/backups', req => {
    const b = req.body ?? {}
    if (typeof b !== 'object' || Array.isArray(b)) return fail(400, { message: 'The request is an object, or empty.' })
    const x = b as Record<string, any>
    const t = Math.round(nowS(d))
    let name = `backup-${stamp(t)}-manual.zip`
    for (let k = 1; S().backups.some(y => y.name === name); k++) name = `backup-${stamp(t + k)}-manual.zip`
    const withTrends = x.with_trends === true
    const rec: BackupRec = {
      name, kind: 'manual', created: t, size: 1_400_000 + d.runs.length * 48_000 + (withTrends ? 3_600_000 : 0),
      includes_credentials: x.with_credentials !== false, includes_trends: withTrends, runs: d.runs.length,
    }
    S().backups.push(rec)
    audit(d, { scope: 'installation', action: 'backup.create_backup', kind: 'backup', summary: `Made the backup ${name}`, method: 'POST', path: '/backups', status: 201 })
    return ok({ backup: info(rec) }, 201)
  })
  const backupOr = (name: string) => {
    const b = NAME.test(name) ? S().backups.find(x => x.name === name) : undefined
    if (!b) throw new Refusal(`There is no backup called ${name}.`, 404)
    return b
  }
  r.get('/backups/<name>', (_q, p) => guard(() => {
    const b = backupOr(p.name)
    const data = zip([
      { name: 'README.txt', text: `${b.name}: a backup of the WebDAQ in-browser demo.\nSimulated: it holds no run database and no data, only this note.\n` },
      { name: 'backup.json', text: JSON.stringify(info(b), null, 2) + '\n' },
    ], b.created)
    return file(data, 'application/zip', `${DIR}-${b.name}`)
  }))
  r.delete('/backups/<name>', (_q, p) => guard(() => {
    const b = backupOr(p.name)
    if (b.kind !== 'manual') throw new Refusal('Automatic backups are not removed by hand: the newest 7 are kept, and older ones go by themselves.')
    S().backups = S().backups.filter(x => x.name !== b.name)
    audit(d, { scope: 'installation', action: 'backup.delete_backup', kind: 'backup', summary: `Removed the backup ${b.name}`, method: 'DELETE', path: `/backups/${b.name}` })
    return ok({ backups: list() })
  }))

  // ── experiments ──
  const isCurrent = (e: ExpRec) => e.id === S().experiments[0].id
  const day = (s: number | null) => (s === null ? null : isoLocal(s * 1000).slice(0, 19).replace('T', ' '))
  const describeExp = (e: ExpRec): Experiment => {
    const cur = isCurrent(e)
    const starts = cur ? d.runs.map(r0 => r0.start_time).filter((x): x is string => !!x).sort() : []
    return {
      id: e.id, name: e.name, directory: e.directory, title: cur ? experimentName(d).title : e.title, created: iso(e.created), last_opened: iso(e.last_opened),
      archived: e.archived, current: cur, missing: false,
      runs: cur ? d.runs.length : e.runs,
      first_run: cur ? starts[0] ?? null : e.runs ? day(e.created + 86400) : null,
      last_run: cur ? starts.at(-1) ?? null : e.runs ? day(e.last_opened ?? e.created) : null,
      size_bytes: cur ? d.runs.reduce((s, r0) => s + (r0.demo?.bytes ?? 0), 0) + 2_000_000 : e.size, size_complete: true,
    }
  }
  const current = (): CurrentExperiment => {
    const e = S().experiments[0]
    return { id: e.id, name: e.name, title: experimentName(d).title, directory: e.directory }
  }
  const switching = { possible: false, reason: 'demo', message: 'The in-browser demo runs one experiment: opening another would restart a server that only exists in this page.' }
  r.get('/experiments/current', () => ok(current()))
  r.get('/experiments', () => {
    const out: ExperimentList = { experiments: S().experiments.map(describeExp), base: S().base, base_is_default: S().base === BASE, switching, current: current() }
    return ok(out)
  })
  r.post('/experiments', req => guard(() => {
    const raw = body(req.body).name
    if (typeof raw !== 'string' || !raw.trim()) throw new Refusal('Give the experiment a name.')
    const name = raw.trim()
    if (name.length > 80) throw new Refusal('A name is 1 to 80 characters.')
    const dir = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
    if (!dir) throw new Refusal('That name has no letters or digits a directory could be called by. Choose another.')
    if (S().experiments.some(e => e.name.toLowerCase() === name.toLowerCase())) throw new Refusal(`There is already an experiment called ${name}.`, 409)
    const directory = `${S().base}/${dir}`
    if (S().experiments.some(e => e.directory === directory)) throw new Refusal(`${directory} already exists. Choose another name, or put that folder on the list.`, 409)
    const e: ExpRec = { id: hex(d, 12), name, directory, title: '', created: Math.round(nowS(d)), last_opened: null, archived: false, runs: 0, size: 4096 }
    S().experiments.push(e)
    audit(d, { scope: 'installation', action: 'experiments.create_experiment', kind: 'installation', summary: `Made the experiment ${name} (simulated)`, method: 'POST', path: '/experiments', status: 201 })
    return ok({ experiment: describeExp(e) }, 201)
  }))
  r.post('/experiments/existing', req => guard(() => {
    const dir = body(req.body).directory
    if (typeof dir !== 'string' || !dir.trim()) throw new Refusal('Give the folder of the experiment.')
    if (!dir.trim().startsWith('/')) throw new Refusal('Give the folder with its whole path.')
    throw new Refusal(`There is no folder ${dir.trim()} on the DAQ computer: ${NOT_IN_DEMO}.`, 404)
  }))
  r.put('/experiments/base', req => guard(() => {
    const dir = body(req.body).directory
    if (typeof dir !== 'string' || !dir.trim()) throw new Refusal('Give the folder new experiments are made in.')
    const path = dir.trim().replace(/\/+$/, '') || '/'
    if (!path.startsWith('/')) throw new Refusal('Give the folder with its whole path (for example /data/experiments).')
    S().base = path
    audit(d, { scope: 'installation', action: 'experiments.set_base', kind: 'installation', summary: `Set the folder for new experiments to ${path}`, method: 'PUT', path: '/experiments/base' })
    return ok({ base: path })
  }))
  const expOr404 = (id: string) => {
    const e = S().experiments.find(x => x.id === id)
    if (!e) throw new Refusal('No such experiment on the list.', 404)
    return e
  }
  r.add('PATCH', '/experiments/<experiment_id>', (req, p) => guard(() => {
    const b = body(req.body)
    if (!('archived' in b) && !('name' in b)) throw new Refusal("Send 'archived' (true or false) or 'name'.")
    const e = expOr404(p.experiment_id)
    if ('name' in b) {
      const n = typeof b.name === 'string' ? b.name.trim() : ''
      if (!n || n.length > 80) throw new Refusal('A name is 1 to 80 characters.')
      e.name = n
    }
    if ('archived' in b) {
      if (typeof b.archived !== 'boolean') throw new Refusal("'archived' is true or false.")
      if (b.archived && isCurrent(e)) throw new Refusal('This is the experiment that is open. Open another one first.', 409)
      e.archived = b.archived
    }
    return ok({ experiment: describeExp(e) })
  }))
  r.post('/experiments/<experiment_id>/open', (_q, p) => guard(() => {
    const e = expOr404(p.experiment_id)
    if (isCurrent(e)) throw new Refusal('This experiment is already open.', 409)
    throw new Refusal(switching.message, 409)
  }))

  // ── monitoring servers ──
  r.get('/monitoring/detect', () => {
    const hosts = ['localhost', d.stats.graphite_host, d.current.graphite_host].filter((h, i, a) => h && a.indexOf(h) === i)
    const out: MonitoringDetection = {
      graphite: [], grafana: [], hosts,
      unresolved: hosts.filter(h => h.endsWith('.invalid')), elapsed_s: 0.3,
    }
    return ok(out)
  })
  r.get('/monitoring/status', () => {
    const backend = ((d.stats as Record<string, unknown>).metric_backend as 'builtin' | 'graphite' | undefined) ?? 'builtin'
    const last = d.metricTree().map(p => d.metrics.get(p)?.t.at(-1) ?? 0).reduce((a, b) => Math.max(a, b), 0)
    const out: MonitoringStatus = {
      backend,
      graphite: { reachable: false, host: backend === 'builtin' ? '' : d.stats.graphite_host, port: backend === 'builtin' ? null : d.stats.graphite_port },
      carbon: { reachable: false, host: backend === 'builtin' ? '' : d.stats.graphite_host, port: 2003 },
      grafana: { reachable: false, url: d.grafana.url, version: '', rules_status: null, has_token: !!d.grafana.api_key },
      ...(backend === 'builtin' ? {
        builtin: {
          store: {
            path: `${DEMO_DIRECTORY}/metrics.db (in this page's memory)`, exists: true,
            size_bytes: d.metricTree().reduce((s, p) => s + (d.metrics.get(p)?.t.length ?? 0) * 16, 0),
            metrics: d.metricTree().length, pending: 0, retention: { raw_days: 7, minute_days: 90, ten_minute_days: 730 },
            last_write: last || null, error: null, counters: {},
          },
          listener: {
            enabled: false, listening: false, running: true, host: '127.0.0.1', port: 2003,
            error: 'The demo opens no port: nothing reaches it from outside the browser.',
            connections: 0, lines: 0, accepted: 0, rejected: 0, last_point: null,
          },
        },
      } : {}),
    }
    return ok(out)
  })
}
