// WebDAQ 6.0, the installation's own settings (administrators): routes/site.py
// (name, modules, logo, template, plug-ins), routes/updates.py (updates from the
// page) and routes/setup.py (the setup guide, where the data go). Loaded when a
// Settings page asks. The demo is not an installation on a computer: whatever
// would write a program file or reach GitHub explains why it cannot.
import type { PluginListing, SetupGuide, SiteSettings, StorageInfo, UpdateStatus } from '@webdaq/lib/api'
import { ok, fail, type Router } from '../router'
import type { Daq } from '../../sim/state/daq'
import { core, DEMO_DIRECTORY, MODULES } from './session'
import { WEBDAQ_VERSION } from '../../sim/version'

const body = (b: unknown): Record<string, any> => (b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, any> : {})

const NO_FILES = 'The in-browser demo keeps no files on a computer: nothing can be uploaded or installed here.'
const VERSION = WEBDAQ_VERSION
const PLUGIN_KINDS = ['current', 'daq', 'slow_control']
const STEPS = ['names', 'modules', 'hardware', 'run_fields', 'storage', 'people', 'test'] as const
const TEMPLATE_FILES = ['current.json', 'tetram.json', 'rbd9103.json', 'stats.json', 'run_fields.json', 'logbook.json',
  'elog_settings.json', 'grafana_settings.json', 'telegram_settings.json', 'zulip_settings.json', 'alerts.json']

/** services/site.py: the marks the pages can draw next to the name. */
const SYMBOLS = ['activity', 'moon-star', 'moon', 'star', 'sparkles', 'sun', 'atom', 'orbit', 'radiation', 'telescope', 'satellite', 'waves', 'zap', 'flask']

const RUN_FIELD_SETS: SetupGuide['run_field_sets'] = [
  { key: 'accelerator', label: 'Accelerator experiment', description: 'Beam energy, beam particle and the beam current asked for.', fields: [
    { key: 'beam_energy', label: 'Beam energy', type: 'number', unit: 'keV', description: 'Energy of the beam on target', carry_over: true },
    { key: 'beam_particle', label: 'Beam particle', type: 'text', description: 'What is accelerated: p, alpha, 12C ...', carry_over: true },
    { key: 'beam_current', label: 'Beam current', type: 'number', unit: 'µA', description: 'Beam current on target at the start of the run', carry_over: true },
  ] },
  { key: 'electrostatic', label: 'Electrostatic accelerator', description: 'Terminal voltage and ion source probe voltage, from which the beam energy follows.', fields: [
    { key: 'terminal_voltage', label: 'Terminal voltage', type: 'number', unit: 'kV', description: 'Accelerator terminal voltage during the run', carry_over: true },
    { key: 'probe_voltage', label: 'Probe voltage', type: 'number', unit: 'kV', description: 'Ion source probe (extraction) voltage during the run', carry_over: true },
  ] },
  { key: 'detector', label: 'Detector tests', description: 'Source, its distance from the detector and the bias voltage.', fields: [
    { key: 'source', label: 'Source', type: 'text', description: 'The radioactive source in front of the detector', carry_over: true },
    { key: 'distance', label: 'Distance', type: 'number', unit: 'cm', description: 'From the source to the detector', carry_over: true },
    { key: 'bias_voltage', label: 'Bias voltage', type: 'number', unit: 'V', description: 'Detector bias during the run', carry_over: true },
  ] },
  { key: 'empty', label: 'Nothing more', description: 'Only what every run has: its number, times, type, target name and notes.', fields: [] },
]

interface UpdState { channel: 'stable' | 'prerelease'; pinned: string | null; health_minutes: number; checked_at: string | null; schedule: { version: string; at: string; by: string | null } | null }

function upd(d: Daq): UpdState {
  return (d.ext.updates ??= { channel: 'stable', pinned: null, health_minutes: 10, checked_at: null, schedule: null } satisfies UpdState)
}

function siteSettings(d: Daq): SiteSettings {
  const s = core(d).site
  return {
    name: s.name, modules: { ...s.modules }, available_modules: MODULES.map(m => ({ ...m })), template: [...s.template],
    update_check: s.update_check, update_repository: s.update_repository, organisation: s.organisation, accent: s.accent,
    logo: null, logo_max_bytes: 512 * 1024, symbol: s.symbol, symbols: [...SYMBOLS], registration: s.registration, time_zone: s.time_zone, date_format: s.date_format,
  }
}

function updateStatus(d: Daq): UpdateStatus {
  const u = upd(d)
  const s = core(d).site
  return {
    enabled: s.update_check, repository: s.update_repository, running: VERSION, checked_at: u.checked_at,
    ok: u.checked_at ? true : null, message: u.checked_at ? `This is the latest release (the demo does not ask GitHub; it is built from WebDAQ ${VERSION}).` : null,
    latest: u.checked_at ? VERSION : null, url: u.checked_at ? 'https://github.com/skowrons94/WebDAQ/releases' : null,
    comparison: u.checked_at ? 'current' : null, channel: u.channel, pinned: u.pinned, notes: null,
    install: {
      kind: 'unpacked', can_install: false,
      reason: 'This WebDAQ runs inside your browser as a demo: it is not installed on a computer, so there is nothing to update.',
      how: null, platform: 'browser', trust: 'signed',
      settings: { channel: u.channel, pinned: u.pinned, health_minutes: u.health_minutes, schedule: u.schedule, schedule_result: null },
      job: { state: 'idle', step: null, version: null, done: 0, total: null, message: null },
      target: null, current: VERSION, previous: null, staged: [], last: null, trial: null,
    },
  }
}

function plugins(): PluginListing {
  return {
    warning: "A plug-in is a program. It runs inside the DAQ server with all of the server's rights: it can read and change every file the server can. Install only files you wrote or trust.",
    kinds: {
      current: { what: 'current module', directory: `${DEMO_DIRECTORY}/../../plugins/current`, files: [] },
      daq: { what: 'digitizer driver', directory: `${DEMO_DIRECTORY}/../../plugins/daq`, files: [] },
      slow_control: { what: 'slow-control driver', directory: `${DEMO_DIRECTORY}/../../plugins/slow_control`, files: [] },
    },
  }
}

function guide(d: Daq): SetupGuide {
  const g = core(d).guide
  return { ...g, steps: { ...g.steps }, order: [...STEPS], run_field_sets: RUN_FIELD_SETS.map(s => ({ ...s, fields: s.fields.map(f => ({ ...f })) })) }
}

const isoNow = (d: Daq) => new Date(d.clock.now()).toISOString().replace(/\.\d+Z$/, 'Z')

export default function installation(r: Router, d: Daq) {
  // ── site.py ──
  r.get('/site/logo', () => fail(404, { message: 'This installation has no logo.' }))
  r.put('/site/logo', () => fail(400, { message: NO_FILES }))
  r.delete('/site/logo', () => ok(siteSettings(d)))
  r.get('/site/settings', () => ok(siteSettings(d)))
  r.put('/site/settings', req => {
    const b = body(req.body)
    const s = core(d).site
    const str = (k: string, limit: number) => {
      if (!(k in b)) return undefined
      if (typeof b[k] !== 'string') throw new Error(`${k} is text.`)
      const v = b[k].trim()
      if (v.length > limit) throw new Error(`${k} is at most ${limit} characters.`)
      return v
    }
    try {
      const name = str('name', 60)
      if (name !== undefined) { if (!name) throw new Error('The installation needs a name.'); s.name = name }
      const org = str('organisation', 100); if (org !== undefined) s.organisation = org
      const accent = str('accent', 7)
      if (accent !== undefined) { if (accent && !/^#[0-9a-fA-F]{6}$/.test(accent)) throw new Error('The colour is #rrggbb, or empty for the built-in one.'); s.accent = accent }
      const tz = str('time_zone', 64)
      if (tz !== undefined) { if (!tz || !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(tz)) throw new Error('The time zone is browser, UTC or one such as Europe/Rome.'); s.time_zone = tz }
      const df = str('date_format', 10)
      if (df !== undefined) { if (!['browser', 'iso', 'dmy', 'mdy'].includes(df)) throw new Error('The date format is browser, iso, dmy or mdy.'); s.date_format = df as typeof s.date_format }
      const symbol = str('symbol', 40)
      if (symbol !== undefined) { if (!SYMBOLS.includes(symbol)) throw new Error(`The symbol is one of ${SYMBOLS.join(', ')}.`); s.symbol = symbol }
      const registration = str('registration', 10)
      if (registration !== undefined) { if (!['off', 'approval', 'open'].includes(registration)) throw new Error('registration is off, approval or open.'); s.registration = registration as typeof s.registration }
      const repo = str('update_repository', 100)
      if (repo !== undefined) { if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('The repository is owner/name.'); s.update_repository = repo }
      if ('update_check' in b) { if (typeof b.update_check !== 'boolean') throw new Error('update_check is true or false.'); s.update_check = b.update_check }
      if ('modules' in b) {
        if (!b.modules || typeof b.modules !== 'object') throw new Error('modules is an object of module and true or false.')
        for (const [k, v] of Object.entries(b.modules)) {
          if (!MODULES.some(m => m.key === k)) throw new Error(`There is no module "${k}".`)
          if (typeof v !== 'boolean') throw new Error(`The module ${k} is on (true) or off (false).`)
          s.modules[k] = v
        }
      }
    } catch (e) {
      return fail(400, { message: (e as Error).message })
    }
    return ok(siteSettings(d))
  })
  r.post('/site/template', () => {
    core(d).site.template = [...TEMPLATE_FILES]
    return ok({ template: [...TEMPLATE_FILES] })
  })
  r.delete('/site/template', () => { core(d).site.template = []; return ok({ template: [] }) })
  r.get('/site/plugins', () => ok(plugins()))
  r.post('/site/plugins/<kind>', (_q, p) => {
    if (!PLUGIN_KINDS.includes(p.kind)) return fail(400, { message: `There are no plug-ins of the kind "${p.kind}".` })
    return fail(400, { message: NO_FILES })
  })
  r.delete('/site/plugins/<kind>/<name>', (_q, p) => {
    if (!PLUGIN_KINDS.includes(p.kind)) return fail(400, { message: `There are no plug-ins of the kind "${p.kind}".` })
    return fail(400, { message: `There is no plug-in ${p.name}.` })
  })

  // ── updates.py ──
  r.get('/site/updates', () => ok(updateStatus(d)))
  r.post('/site/updates/check', () => { upd(d).checked_at = isoNow(d); return ok(updateStatus(d)) })
  r.put('/site/updates/settings', req => {
    const b = body(req.body)
    const u = upd(d)
    if ('channel' in b) { if (b.channel !== 'stable' && b.channel !== 'prerelease') return fail(400, { message: 'The channel is stable or prerelease.' }); u.channel = b.channel }
    if ('pinned' in b) { if (b.pinned !== null && typeof b.pinned !== 'string') return fail(400, { message: 'pinned is a version or null.' }); u.pinned = b.pinned || null }
    if ('health_minutes' in b) {
      const n = Number(b.health_minutes)
      if (!Number.isInteger(n) || n < 1 || n > 120) return fail(400, { message: 'The health check lasts 1 to 120 minutes.' })
      u.health_minutes = n
    }
    return ok(updateStatus(d))
  })
  const notInstalled = () => fail(409, { message: updateStatus(d).install!.reason })
  r.post('/site/updates/install', () => notInstalled())
  r.post('/site/updates/upload', () => fail(400, { message: NO_FILES }))
  r.post('/site/updates/go-back', () => notInstalled())
  r.put('/site/updates/schedule', () => notInstalled())
  r.delete('/site/updates/schedule', () => { upd(d).schedule = null; return ok(updateStatus(d)) })

  // ── setup.py: the guide and where the data go ──
  r.get('/setup/guide', () => ok(guide(d)))
  r.put('/setup/guide', req => {
    const b = body(req.body)
    const g = core(d).guide
    if ('restart' in b && b.restart === true) { g.step = 0; g.steps = {}; g.status = 'pending'; g.started_by = 'demo' }
    if ('status' in b) {
      if (!['pending', 'done', 'dismissed'].includes(b.status)) return fail(400, { message: 'The status is pending, done or dismissed.' })
      g.status = b.status
    }
    if ('step' in b) {
      if (!Number.isInteger(b.step) || b.step < 0 || b.step >= STEPS.length) return fail(400, { message: `The step is 0 to ${STEPS.length - 1}.` })
      g.step = b.step
    }
    if ('steps' in b) {
      if (!b.steps || typeof b.steps !== 'object') return fail(400, { message: 'steps is an object of step and outcome.' })
      for (const [k, v] of Object.entries(b.steps)) {
        if (!(STEPS as readonly string[]).includes(k)) return fail(400, { message: `There is no step "${k}".` })
        if (v === null) delete g.steps[k]
        else if (v === 'done' || v === 'skipped') g.steps[k] = v
        else return fail(400, { message: 'An outcome is done or skipped.' })
      }
    }
    g.updated_by = 'demo'
    g.updated_at = isoNow(d)
    return ok(guide(d))
  })
  r.get('/setup/storage', () => {
    // The demo's runs take what they would take on disk; the room is an ordinary disk's.
    const used = d.runs.reduce((n, x) => n + (x.demo?.bytes ?? 0), 0)
    const total = 2_000_000_000_000
    const out: StorageInfo = {
      directory: DEMO_DIRECTORY, data_directory: `${DEMO_DIRECTORY}/data`,
      free_bytes: Math.max(0, total - 640_000_000_000 - used), total_bytes: total,
      backups_directory: `${DEMO_DIRECTORY}/backups`, automatic_backups: true, keep_automatic: 7,
    }
    return ok(out)
  })
}
