// The page-side addresses the DAQ server answers next to the pages in WebDAQ 6.0
// (server/app/routes/ui.py): /api/server-control and /api/cache.
import { ok, fail, type Router } from '../router'
import type { Daq } from '../../sim/state/daq'
import { DEMO_DIRECTORY, demoUuid } from './session'
import { WEBDAQ_VERSION } from '../../sim/version'

const DEFAULTS: Record<string, Record<string, unknown>> = {
  'visualization-channels': { selectedBoardsChannelsPSD: [], selectedBoardsChannelsWaveform: [] },
  'wave-config': { selectedWaveform: {} },
}

export default function next(r: Router, d: Daq) {
  // Public: the footer shows the version, the login page that the server is up.
  r.get('/api/server-control', req => {
    const base = {
      running: d.server.running, currentDirectory: DEMO_DIRECTORY, testMode: true,
      // A restart from the System page (admin.ts) makes another instance, as a real restart does.
      instance: `${demoUuid(d.seed, 7).replace(/-/g, '').slice(0, 16)}-${d.ext.admin?.instance ?? 1}`, version: WEBDAQ_VERSION,
    }
    if (req.query.logs === '1') {
      const log = `[demo] WebDAQ ${WEBDAQ_VERSION} server simulated in a Web Worker inside this page (every board simulated).\n[demo] No hardware, no network: nothing leaves your browser.\n`
      return ok({ ...base, log, logSize: log.length, truncated: false })
    }
    return ok(base)
  })
  r.post('/api/server-control', req => {
    const action = (req.body as Record<string, unknown> | null)?.action
    if (action !== 'stop') return fail(400, { success: false, error: 'Unknown action.' })
    return fail(401, { success: false, error: 'The DAQ server is stopped on the DAQ computer (its service, or standalone.py stop), not from a page.' })
  })
  r.get('/api/cache', req => {
    const t = req.query.type ?? ''
    if (!(t in DEFAULTS)) return fail(400, { success: false, error: 'Invalid data type' })
    const stored = d.cache[t]
    return ok({ success: true, data: { ...DEFAULTS[t], ...(stored && typeof stored === 'object' ? stored as object : {}) } })
  })
  r.post('/api/cache', req => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
    const t = b.type
    if (typeof t !== 'string' || !(t in DEFAULTS) || !b.data || typeof b.data !== 'object' || Array.isArray(b.data)) {
      return fail(400, { success: false, error: 'Invalid data type' })
    }
    if (JSON.stringify(b.data).length > 256 * 1024) return fail(413, { success: false, error: 'Too large' })
    d.cache[t] = b.data
    return ok({ success: true })
  })
}
