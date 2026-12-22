// Every mock route, family by family. The contract tests check this table
// against the registered Flask blueprints and the frontend's calls.
import { Router, type Req, type Res } from '../router'
import type { Daq } from '../../sim/state/daq'
import experiment from './experiment'
import digitizer from './digitizer'
import histograms from './histograms'
import current from './current'
import stats from './stats'
import notifications from './notifications'
import next from './next'
import session from './session'
import live from './live'

type Family = (r: Router, d: Daq) => void

/** Families every page polls: in the worker's first chunk. `dispatch` answers the items of POST /live. */
export function buildRouter(d: Daq, dispatch: (req: Req) => Res): Router {
  const r = new Router()
  for (const family of [session, experiment, stats, digitizer, current, histograms, notifications, next] as Family[]) family(r, d)
  live(r, dispatch)
  return r
}

/**
 * Families only some pages use (Logbook run pages; ELOG and Grafana), loaded the
 * first time a request needs them — they stay out of the worker's first chunk.
 * Their routes start with these prefixes and no core route does.
 */
export const LAZY_FAMILIES: { prefix: RegExp; load: () => Promise<{ default: Family }> }[] = [
  { prefix: /^\/data\//, load: () => import('./data') },
  { prefix: /^\/(elog|grafana)\//, load: () => import('./elog') },
  { prefix: /^\/(recovery\/|notifications\/(transports|rules|settings|status|watcher))/, load: () => import('./notify-settings') },
  // traces: three path segments after /waveforms/ (the switches, /waveforms/activate/<id>, have two)
  { prefix: /^\/waveforms\/[^/]+\/[^/]+\/[^/]+\/?$/, load: () => import('./traces') },
  // WebDAQ 6.0: the installation's settings, updates, plug-ins and the setup guide.
  { prefix: /^\/(site\/|setup\/)/, load: () => import('./installation') },
  // WebDAQ 6.0: the built-in logbook; datasets, deposits and the repository.
  { prefix: /^\/logbook(\/|$)/, load: () => import('./logbook') },
  { prefix: /^\/(exports|deposits|repository)(\/|$)/, load: () => import('./exports') },
  // Accounts, tokens and audit; the System page, backups, experiments, monitoring.
  { prefix: /^\/(me\/(password|tokens)|auth\/register|tokens|users|audit|diagnostics|backups|experiments|monitoring)(\/|$)/, load: () => import('./admin') },
  // Alarms (rules with severity, acknowledge, mute, routing, e-mail and webhook transports).
  { prefix: /^\/notifications\/(alarms|delivery|mute|unmute|routing|rules\/(options|preview)|transports\/(email|webhook))(\/|$)/, load: () => import('./alarms') },
  // Struck SIS3316, the driver registry, online coincidences.
  { prefix: /^\/(sis3316|daq|coincidences)(\/|$)/, load: () => import('./hardware') },
  // The energy calibration page, current modules, the rate history of the run, pinned and recent
  // metrics, the registers a run started with.
  { prefix: /^\/(calib\/(?!get\/|set\/)|current\/(modules|run_start)|stats\/(pinned|recent)|experiment\/rate_history|digitizer\/[^/]+\/run_registers)/, load: () => import('./measure') },
  // WebDAQ 7: the current monitors beside the charge source; gauges, pumps and valves.
  { prefix: /^\/current\/(monitors|charge_source)(\/|$)/, load: () => import('./monitors') },
  { prefix: /^\/slow_control(\/|$)/, load: () => import('./slow-control') },
  // Offline analysis: conversions and graph workflows.
  { prefix: /^\/analysis(\/|$)/, load: () => import('./analysis') },
]
