// WebDAQ 6.0, the part every page asks for at load: whether the installation
// is set up (routes/auth.py /auth/status), who is signed in (/me), the
// installation's name (/site), demo mode (/experiment/demo), and the
// experiment's description and run parameters (routes/experiment.py).
// The installation's settings pages (site settings, updates, plug-ins,
// template, setup guide) are in installation.ts, loaded when asked for.
import type {
  ExperimentInfo, Me, RunField, RunParameter, RunSetup, RunType, DemoState, SiteSettings,
} from '@webdaq/lib/api'
import { ok, fail, type Router } from '../router'
import type { Daq } from '../../sim/state/daq'

const body = (b: unknown): Record<string, any> => (b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, any> : {})

// ── services/run_fields.py ──────────────────────────────────────────────────
export const FIELD_TYPES = ['number', 'text', 'choice'] as const
export const LEGACY_COLUMNS = ['terminal_voltage', 'probe_voltage'] as const
/** The demo experiment is an accelerator experiment: it keeps the two voltages (services/run_fields.LEGACY_FIELDS). */
const DEMO_FIELDS: RunField[] = [
  { key: 'terminal_voltage', label: 'Terminal voltage', type: 'number', unit: 'kV', description: 'Accelerator terminal voltage during the run', carry_over: true },
  { key: 'probe_voltage', label: 'Probe voltage', type: 'number', unit: 'kV', description: 'Ion source probe (extraction) voltage during the run', carry_over: true },
]
const DEFAULT_RUN_TYPES: RunType[] = [
  { value: 'longrun', label: 'Long run', beam: true },
  { value: 'scan', label: 'Scan', beam: true },
  { value: 'background', label: 'Background', beam: false },
  { value: 'calibration', label: 'Calibration', beam: true },
]
const RESERVED = new Set(['id', 'run_number', 'start_time', 'end_time', 'notes', 'accumulated_charge', 'target_name',
  'run_type', 'flag', 'user_id', 'username', 'board_info', 'software_versions', 'sync_mode',
  'parameters', 'duration', 'has_data', 'run_name', 'name', 'type'])

class Refusal extends Error {}

const text = (v: unknown, limit: number, what: string): string => {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string') throw new Refusal(`${what} is text.`)
  const s = v.trim()
  if (s.length > limit) throw new Refusal(`${what} is at most ${limit} characters.`)
  return s
}
const flag = (v: unknown, what: string): boolean => {
  if (typeof v !== 'boolean') throw new Refusal(`${what} is true or false.`)
  return v
}

function cleanField(raw: any): RunField {
  if (!raw || typeof raw !== 'object') throw new Refusal('A parameter is an object with a key, a label and a type.')
  const key = raw.key
  if (typeof key !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(key)) {
    throw new Refusal(`'${String(key)}' is not a usable key: lower-case letters, digits and underscores, starting with a letter, at most 40 characters.`)
  }
  if (RESERVED.has(key)) throw new Refusal(`"${key}" is already something every run records; use another key.`)
  const label = text(raw.label, 60, `The label of ${key}`) || key
  const type = raw.type || 'number'
  if (!(FIELD_TYPES as readonly string[]).includes(type)) throw new Refusal(`The type of ${key} is one of: ${FIELD_TYPES.join(', ')}.`)
  if ((LEGACY_COLUMNS as readonly string[]).includes(key) && type !== 'number') {
    throw new Refusal(`${key} is also a number column of every run record: it stays a number. Use another key for a ${type} parameter.`)
  }
  const field: RunField = { key, label, type, carry_over: true }
  const unit = text(raw.unit, 20, `The unit of ${key}`)
  if (unit && type === 'number') field.unit = unit
  if (type === 'choice') {
    if (!Array.isArray(raw.choices)) throw new Refusal(`${label} is a choice: give the values it can take.`)
    const choices: string[] = []
    for (const c of raw.choices) { const s = text(c, 60, `A choice of ${key}`); if (s && !choices.includes(s)) choices.push(s) }
    if (!choices.length) throw new Refusal(`${label} is a choice: give the values it can take.`)
    field.choices = choices
  }
  const description = text(raw.description, 300, `The description of ${key}`)
  if (description) field.description = description
  const term = text(raw.term, 300, `The vocabulary term of ${key}`)
  if (term) {
    if (!/^https?:\/\/\S+$/.test(term)) throw new Refusal(`The vocabulary term of ${key} is a web address (https://…).`)
    field.term = term
  }
  field.carry_over = flag(raw.carry_over ?? true, `"carry_over" of ${key}`)
  return field
}

function cleanFields(raw: unknown): RunField[] {
  if (!Array.isArray(raw)) throw new Refusal('The run parameters are a list.')
  if (raw.length > 40) throw new Refusal('At most 40 run parameters.')
  const seen = new Set<string>()
  return raw.map(item => {
    const f = cleanField(item)
    if (seen.has(f.key)) throw new Refusal(`Two parameters share the key "${f.key}".`)
    seen.add(f.key)
    return f
  })
}

function cleanRunTypes(raw: unknown): RunType[] {
  if (!Array.isArray(raw)) throw new Refusal('The run types are a list.')
  if (!raw.length) throw new Refusal('An experiment needs at least one run type.')
  if (raw.length > 30) throw new Refusal('At most 30 run types.')
  const seen = new Set<string>()
  return raw.map(item => {
    if (!item || typeof item !== 'object') throw new Refusal('A run type is an object with a value and a label.')
    const value = (item as any).value
    if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(value)) {
      throw new Refusal(`'${String(value)}' is not a usable run type value: lower-case letters, digits, dashes and underscores, at most 32 characters.`)
    }
    if (seen.has(value)) throw new Refusal(`Two run types share the value "${value}".`)
    seen.add(value)
    return { value, label: text((item as any).label, 40, `The label of ${value}`) || value, beam: flag((item as any).beam ?? true, `"beam" of ${value}`) }
  })
}

/** Store a run's parameter values with the definitions they are entered under (run_fields.apply). */
export function applyParameters(d: Daq, run: Daq['runs'][number], values: Record<string, unknown>): string | null {
  const fields = core(d).runSetup.fields
  const params: Record<string, RunParameter> = { ...(run.parameters ?? {}) }
  for (const [key, raw] of Object.entries(values)) {
    const f = fields.find(x => x.key === key)
    if (!f) return `${key} is not a run parameter of this experiment.`
    if (raw === null || raw === '') { delete params[key]; if ((LEGACY_COLUMNS as readonly string[]).includes(key)) (run as any)[key] = null; continue }
    let value: number | string
    if (f.type === 'number') {
      const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
      if (!Number.isFinite(n)) return `${f.label} is a number.`
      value = n
    } else {
      value = String(raw).trim().slice(0, 200)
      if (f.type === 'choice' && f.choices && !f.choices.includes(value)) return `${f.label} is one of: ${f.choices.join(', ')}.`
    }
    const entry: RunParameter = { value, label: f.label, type: f.type }
    if (f.unit) entry.unit = f.unit
    if (f.description) entry.description = f.description
    if (f.term) entry.term = f.term
    params[key] = entry
    if ((LEGACY_COLUMNS as readonly string[]).includes(key)) (run as any)[key] = value
  }
  run.parameters = params
  return null
}

/** run_fields.entries(): the recorded parameters, and the two old columns for runs recorded without definitions. */
export function runParameters(d: Daq, run: Daq['runs'][number]): Record<string, RunParameter> {
  const out: Record<string, RunParameter> = { ...(run.parameters ?? {}) }
  for (const key of LEGACY_COLUMNS) {
    const v = (run as any)[key]
    if (v !== null && v !== undefined && !out[key]) {
      const f = DEMO_FIELDS.find(x => x.key === key)!
      out[key] = { value: v, label: f.label, type: 'number', unit: f.unit, description: f.description }
    }
  }
  void d
  return out
}

// ── the session's state ─────────────────────────────────────────────────────
export interface CoreState {
  runSetup: RunSetup
  info: Omit<ExperimentInfo, 'identifier' | 'identifier_uri' | 'licenses'> & { identifier: string }
  site: Omit<SiteSettings, 'available_modules' | 'logo_max_bytes' | 'template' | 'logo' | 'symbols'> & { template: string[] }
  guide: { status: 'never' | 'pending' | 'done' | 'dismissed'; step: number; steps: Record<string, 'done' | 'skipped'>; started_by?: string; updated_by?: string; updated_at?: string }
}

/** A version-4-shaped UUID drawn from the seed: the same demo session names things the same way. */
export function demoUuid(seed: number, salt: number): string {
  let x = (seed ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0
  const hex: string[] = []
  for (let i = 0; i < 32; i++) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0
    hex.push((x & 15).toString(16))
  }
  hex[12] = '4'
  hex[16] = ((parseInt(hex[16], 16) & 3) | 8).toString(16)
  const h = hex.join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export const LICENSES = [
  { id: 'CC-BY-4.0', name: 'Creative Commons Attribution 4.0 International', url: 'https://creativecommons.org/licenses/by/4.0/', summary: 'Anyone may reuse the data if they name the creators.' },
  { id: 'CC0-1.0', name: 'Creative Commons Zero 1.0 Universal', url: 'https://creativecommons.org/publicdomain/zero/1.0/', summary: 'No conditions at all (public domain).' },
  { id: 'CC-BY-SA-4.0', name: 'Creative Commons Attribution Share Alike 4.0 International', url: 'https://creativecommons.org/licenses/by-sa/4.0/', summary: 'As CC-BY, and what is derived from the data is shared under the same terms.' },
  { id: 'CC-BY-NC-4.0', name: 'Creative Commons Attribution Non Commercial 4.0 International', url: 'https://creativecommons.org/licenses/by-nc/4.0/', summary: 'As CC-BY, for non-commercial use only.' },
]

export const MODULES = [
  { key: 'monitoring', label: 'Monitoring (trends, Grafana)', description: 'The Stats page, metrics recorded with a run, Grafana alerts' },
  { key: 'elog', label: 'Logbook server (ELOG)', description: 'Posting run entries to a PSI ELOG logbook' },
  { key: 'sis3316', label: 'Struck SIS3316 boards', description: 'Adding and configuring SIS3316 digitizers next to the CAEN ones' },
  { key: 'coincidences', label: 'Online coincidences', description: 'Coincidence gates and their spectra' },
  { key: 'analysis', label: 'Analysis', description: 'Near-line analysis workflows over converted runs' },
  { key: 'tuner', label: 'Tuner', description: 'Guided tuning of the digitizer parameters' },
]

export const DEMO_DIRECTORY = '/srv/webdaq/experiments/demo'

export function core(d: Daq): CoreState {
  return (d.ext.core ??= {
    runSetup: { fields: DEMO_FIELDS.map(f => ({ ...f })), run_types: DEFAULT_RUN_TYPES.map(t => ({ ...t })) },
    info: {
      title: 'WebDAQ in-browser demo (simulated detectors)',
      description: 'A simulated experiment that runs inside your browser: simulated detectors, a simulated beam current, no hardware and no real data.',
      keywords: ['data acquisition', 'nuclear physics', 'simulation'],
      creators: [], license: 'CC-BY-4.0', funding: [], doi: '',
      facility: 'Simulated (in-browser demo)',
      identifier: demoUuid(d.seed, 0),
    },
    site: {
      name: 'WebDAQ demo', organisation: 'In-browser demo (simulated)',
      modules: Object.fromEntries(MODULES.map(m => [m.key, true])),
      update_check: false, update_repository: 'skowrons94/WebDAQ', accent: '', symbol: 'activity', registration: 'off', time_zone: 'browser', date_format: 'browser',
      template: [],
    },
    guide: { status: 'done', step: 6, steps: { names: 'done', modules: 'done', hardware: 'done', run_fields: 'done', storage: 'done', people: 'skipped', test: 'done' } },
  } satisfies CoreState)
}

export const urn = (id: string | null | undefined) => (id ? `urn:uuid:${id}` : null)
export function runIdentifier(d: Daq, run: Daq['runs'][number]): string {
  return (run.identifier ??= demoUuid(d.seed, 1000 + run.run_number))
}

export function experimentInfo(d: Daq): ExperimentInfo {
  const i = core(d).info
  return { ...i, keywords: [...i.keywords], creators: i.creators.map(c => ({ ...c })), funding: [...i.funding], identifier_uri: urn(i.identifier), licenses: LICENSES.map(l => ({ ...l })) }
}

export function sitePublic(d: Daq) {
  const s = core(d).site
  return { name: s.name, modules: { ...s.modules }, organisation: s.organisation, accent: s.accent, symbol: s.symbol, registration: s.registration, time_zone: s.time_zone, date_format: s.date_format, logo: null }
}

export function me(d: Daq): Me {
  const title = core(d).info.title
  return {
    id: 1, username: 'demo', role: 'admin', installation_role: 'admin', installation_admin: true, member: true,
    experiment_admin: true, experiment: { title, directory: DEMO_DIRECTORY.split('/').pop()! },
  }
}

export function demoState(d: Daq): DemoState {
  // Every board here is simulated, as with the developers' TEST_FLAG (test_mode): the
  // pages keep the real workflow (scan, add, start), and the banner on every page says
  // the data are simulated. Demo mode proper (enabled) would swap that workflow for
  // WebDAQ's own one-click simulated board, which the guided tour does not follow.
  return { enabled: false, test_mode: true, simulated_boards: d.boards.length, real_boards: 0, problem: null }
}

export default function session(r: Router, d: Daq) {
  // ── auth.py: the installation exists, and the demo is signed in as "demo" ──
  r.get('/auth/status', () => ok({ setup_required: false, setup_code_required: false }))
  r.post('/auth/setup', () => fail(409, { message: 'This installation already has an administrator.' }))
  r.get('/me', () => ok(me(d)))

  // ── site.py: what everybody may know ──
  r.get('/site', () => ok(sitePublic(d)))

  // ── setup.py: demo mode ──
  r.get('/experiment/demo', () => ok(demoState(d)))
  r.put('/experiment/demo', req => {
    const v = body(req.body).enabled
    if (typeof v !== 'boolean') return fail(400, { message: 'enabled is true or false.' })
    if (d.running) return fail(409, { message: 'Stop the run first: demo mode is not switched during a run.' })
    if (v) return fail(400, { message: 'In the in-browser demo every board is already simulated (test mode): scan for boards on the Boards page and add one.' })
    return ok(demoState(d))
  })

  // ── experiment.py: the description, the run parameters, notes ──
  r.get('/experiment/info', () => ok(experimentInfo(d)))
  r.put('/experiment/info', req => {
    const b = req.body
    if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(400, { message: 'The description is an object.' })
    const i = core(d).info
    const x = b as Record<string, any>
    try {
      if ('title' in x) i.title = text(x.title, 200, 'The title')
      if ('description' in x) i.description = text(x.description, 5000, 'The description')
      if ('facility' in x) i.facility = text(x.facility, 200, 'The facility')
      if ('license' in x) {
        const l = text(x.license, 300, 'The licence')
        i.license = LICENSES.find(o => o.id.toLowerCase() === l.toLowerCase())?.id ?? l
      }
      if ('doi' in x) {
        const doi = text(x.doi, 255, 'The DOI').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:/i, '')
        if (doi && !/^10\.\d{4,9}\/\S+$/.test(doi)) throw new Refusal('The DOI is 10.<prefix>/<suffix>, as 10.5281/zenodo.1234567.')
        i.doi = doi
      }
      if ('keywords' in x) {
        if (!Array.isArray(x.keywords)) throw new Refusal('The keywords are a list.')
        i.keywords = x.keywords.map((k: unknown) => text(k, 100, 'A keyword')).filter(Boolean).slice(0, 50)
      }
      if ('funding' in x) {
        if (!Array.isArray(x.funding)) throw new Refusal('The funding is a list.')
        i.funding = x.funding.map((k: unknown) => text(k, 300, 'A funding line')).filter(Boolean).slice(0, 20)
      }
      if ('creators' in x) {
        if (!Array.isArray(x.creators)) throw new Refusal('The creators are a list.')
        i.creators = x.creators.slice(0, 100).map((c: any) => {
          const name = text(c?.name, 200, 'The name of a creator')
          if (!name) throw new Refusal('Every creator has a name.')
          const out: { name: string; orcid?: string; affiliation?: string; ror?: string } = { name }
          const orcid = text(c?.orcid, 40, 'An ORCID iD').replace(/^https?:\/\/orcid\.org\//, '')
          if (orcid) { if (!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(orcid)) throw new Refusal(`${orcid} is not an ORCID iD (0000-0002-1825-0097).`); out.orcid = orcid }
          const aff = text(c?.affiliation, 200, 'An affiliation'); if (aff) out.affiliation = aff
          const ror = text(c?.ror, 40, 'A ROR id').replace(/^https?:\/\/ror\.org\//, ''); if (ror) out.ror = ror
          return out
        })
      }
    } catch (e) {
      if (e instanceof Refusal) return fail(400, { message: e.message })
      throw e
    }
    return ok(experimentInfo(d))
  })

  r.get('/experiment/run_fields', () => {
    const s = core(d).runSetup
    return ok({ fields: s.fields.map(f => ({ ...f })), run_types: s.run_types.map(t => ({ ...t })), types: [...FIELD_TYPES] })
  })
  r.put('/experiment/run_fields', req => {
    const b = body(req.body)
    if (!('fields' in b) && !('run_types' in b)) return fail(400, { message: 'Give fields, run_types, or both.' })
    const s = core(d).runSetup
    try {
      const fields = 'fields' in b ? cleanFields(b.fields) : s.fields
      const types = 'run_types' in b ? cleanRunTypes(b.run_types) : s.run_types
      s.fields = fields
      s.run_types = types
    } catch (e) {
      if (e instanceof Refusal) return fail(400, { message: e.message })
      throw e
    }
    return ok({ fields: s.fields.map(f => ({ ...f })), run_types: s.run_types.map(t => ({ ...t })), types: [...FIELD_TYPES] })
  })

  // ── routes/snoozes.py: the warnings this person has hidden for a while (every page's header asks) ──
  const hidden = () => {
    const mine = (d.ext.snoozes ??= {}) as Record<string, number>
    const now = d.clock.now() / 1000
    for (const k of Object.keys(mine)) if (mine[k] <= now) delete mine[k]
    return mine
  }
  r.get('/me/snoozes', () => ok({ hidden: { ...hidden() }, choices_min: [60, 480, 1440, 10080] }))
  r.put('/me/snoozes/<path:key>', (req, p) => {
    const minutes = body(req.body).minutes
    const refuse = (text: string) => fail(400, { message: text, error: text })
    if (!/^(fault|alarm|channel):[A-Za-z0-9_.:-]{1,120}$/.test(p.key)) return refuse('Not something that can be hidden.')
    if (typeof minutes !== 'number' || !(minutes >= 1 && minutes <= 10080)) return refuse('Hide for 1 to 10080 minutes.')
    hidden()[p.key] = d.clock.now() / 1000 + minutes * 60
    return ok({ hidden: { ...hidden() } })
  })
  r.delete('/me/snoozes/<path:key>', (_q, p) => { delete hidden()[p.key]; return ok({ hidden: { ...hidden() } }) })

  r.get('/experiment/next_free_run', () => {
    return ok({ run: d.nextFreeRun(d.runNumber) })
  })

  r.post('/experiment/append_run_note', req => {
    const b = req.body
    if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(400, { message: 'Expected a JSON object' })
    const x = b as Record<string, any>
    const note = String(x.text ?? '').trim().slice(0, 5000)
    if (!note) return fail(400, { message: 'The note is empty' })
    const n = Number(x.run_number)
    if (x.run_number === null || x.run_number === undefined || x.run_number === '' || !Number.isInteger(n)) return fail(400, { message: 'run_number must be a number' })
    const run = d.runs.find(y => y.run_number === n)
    if (!run) return fail(404, { message: 'Run not found', code: 'run_not_found' })
    const author = String(x.author ?? '').trim().slice(0, 40) || 'demo'
    const now = new Date(d.clock.now())
    const stamp = `${String(now.getDate()).padStart(2, '0')} ${now.toLocaleString('en-GB', { month: 'short' })} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    const line = `[${stamp} ${author}] ${note}`
    const existing = (run.notes ?? '').replace(/\s+$/, '')
    run.notes = existing ? `${existing}\n\n${line}\n` : `${line}\n`
    d.touchRun(run)
    return ok({ notes: run.notes })
  })
}
