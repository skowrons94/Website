/**
 * The text files of a run directory, in the formats the WebDAQ 6.0 server writes:
 * metadata.json (services/run_metadata_snapshot.py, schema 5, plus a Demo block;
 * its RO-Crate twin is crate.ts),
 * roi.json (services/roi_analysis.py), stats.csv (services/stats_manager.py,
 * plus one SIMULATED line), current.txt (utils/mock_current.py and the real
 * modules), the register dump (conf/<name>_<id>.json) and a README.txt.
 */
import type { Daq, RunRecord } from '../state/daq'
import { currentRows, duration, scenarioSegments } from '../state/runfiles'
import { localIso, localIsoMs, naiveMs, pyExp, pyG, pyIsoSeconds, pyJson, pyStamp } from './format'
import { experimentInfo, me, runIdentifier, runParameters, sitePublic, urn } from '../../shim/handlers/session'
import { CRATE_FILENAME, citationForRun } from './crate'
import { WEBDAQ_VERSION } from '../version'
import { ROI_HISTORY_INTERVAL_S } from '../state/daq'

export const SIMULATED_LINE = '# SIMULATED DATA — WebDAQ in-browser demo, not a measurement'
export const NOTICE = 'Simulated data. Not a measurement.'
/** The demo's own version; 0.2 is the bump to WebDAQ 6.0. */
export const DEMO_VERSION = '0.2.0'
/** The WebDAQ release whose frontend (pin.json) and run directory the demo reproduces (sim/version.ts). */
export { WEBDAQ_VERSION }
/** run_metadata_snapshot.METADATA_SCHEMA_VERSION at the pin. */
export const METADATA_SCHEMA_VERSION = 5
export const METADATA_FILENAME = 'metadata.json'

export interface ManifestEntry { Name: string; Role: string; Bytes: number }

/** run_metadata_snapshot._artifact_role (run_data.is_raw_data: .caendat, .h5, .wdlm) */
export function artifactRole(name: string): string {
  if (/\.(caendat|h5|wdlm)$/i.test(name)) return 'raw-data'
  if (name.endsWith('.root')) return 'root'
  if (name === 'current.txt') return 'beam-current'
  if (name === 'stats.csv') return 'statistics'
  if (name.endsWith('.json')) return 'board-configuration'
  return 'other'
}

/** run_metadata_snapshot._logbook_entries → logbook.entries_for_run, read from the demo's logbook state (never raises). */
function logbookEntries(d: Daq, run: RunRecord): Record<string, unknown>[] {
  try {
    const S = (d.ext as Record<string, any>)?.logbook
    const entries: any[] = Array.isArray(S?.entries) ? S.entries : []
    const types: any[] = Array.isArray(S?.types) ? S.types : []
    return entries
      .filter(e => e && typeof e === 'object' && e.run_number === run.run_number && e.id)
      .sort((a, b) => String(a.created ?? '').localeCompare(String(b.created ?? '')) || (Number(a.seq) || 0) - (Number(b.seq) || 0))
      .map(e => {
        const kind = types.find(t => t && t.value === e.entry_type)
        const item: Record<string, unknown> = {
          'Identifier': `urn:uuid:${e.id}`, 'Time': e.created ?? null, 'Author': e.signed || e.author || null,
          'Account': e.author ?? null, 'Type': kind?.label || e.type_label || e.entry_type || '',
          'Subject': e.subject ?? '', 'Text': e.text ?? '',
        }
        if (Array.isArray(e.tags) && e.tags.length) item['Tags'] = [...e.tags]
        if (e.reply_to) item['In Reply To'] = `urn:uuid:${e.reply_to}`
        if (e.edited) item['Edited'] = e.edited
        if (kind?.trackable) item['Resolved'] = e.resolved ?? null
        if (Array.isArray(e.attachments) && e.attachments.length) item['Attachments'] = e.attachments.map((a: any) => a?.name)
        return item
      })
  } catch {
    return []
  }
}

/** run_metadata_snapshot._parameters: each recorded value with the definition it was entered under. */
function parameters(d: Daq, run: RunRecord): Record<string, unknown>[] {
  try {
    return Object.entries(runParameters(d, run)).map(([key, e]) => {
      const item: Record<string, unknown> = { 'Key': key, 'Label': e.label || key, 'Value': e.value ?? null, 'Type': e.type ?? null }
      if (e.unit) item['Unit'] = e.unit
      if (e.description) item['Description'] = e.description
      if (e.term) item['Term'] = e.term
      return item
    })
  } catch {
    return []
  }
}

/** experiment_info.summary(): the experiment as a run directory's metadata.json states it. */
function experimentSummary(d: Daq): Record<string, unknown> {
  const i = experimentInfo(d)
  return {
    'Identifier': urn(i.identifier),
    'Title': i.title || null,
    'Description': i.description || null,
    'Keywords': [...(i.keywords ?? [])],
    'Creators': (i.creators ?? []).map(c => ({ ...c })),
    'License': i.license || null,
    'DOI': i.doi || null,
    'Funding': [...(i.funding ?? [])],
    'Facility': i.facility || null,
  }
}

/**
 * run_metadata_snapshot.build_run_metadata_snapshot (schema 5), with the demo's
 * own block appended. `others` is every other file of the directory.
 */
export function metadataSnapshot(d: Daq, run: RunRecord, others: { name: string; bytes: number }[], commit: string): Record<string, unknown> {
  const artifacts: ManifestEntry[] = others
    .filter(f => f.name !== METADATA_FILENAME && !f.name.startsWith('.metadata.') && f.name !== CRATE_FILENAME && !f.name.startsWith('.ro-crate.'))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map(f => ({ Name: f.name, Role: artifactRole(f.name), Bytes: f.bytes }))
  const by = (role: string) => artifacts.filter(a => a.Role === role).map(a => a.Name)
  let dur: number | null = null
  const t0 = naiveMs(run.start_time), t1 = naiveMs(run.end_time)
  if (t0 !== null && t1 !== null) dur = Math.round(t1 - t0) / 1000
  const s = run.demo.scenario
  const segs = scenarioSegments(run)
  const beamSeg = segs.find(x => x.scenario.source === 'n14pg')
  const scen = (x: typeof s) => ({
    'detectors': x.detectors, 'source': x.source, 'distance_cm': x.distance_cm,
    'activity_Bq': x.activity_Bq, 'background': x.background,
    'yield_factor': x.source === 'n14pg' ? x.yield_factor : null,
    'beam_I0_uA': x.beam_I0_uA,
  })
  // What changed during the run, in run time: the scenario (source, distance, beam…) and
  // every register written to the running board. A real WebDAQ keeps only the start
  // configuration; the demo needs the rest to regenerate the run, and says so.
  const changes: Record<string, unknown>[] = []
  for (const [t, key, value] of [...run.demo.timeline].sort((a, b) => a[0] - b[0])) {
    if (changes.length >= 500) break
    if (key === 'scenario') {
      let sc: typeof s | null = null
      try { sc = { ...s, ...JSON.parse(value) } } catch { /* skip */ }
      if (sc) changes.push({ 'time_s': Math.round(t * 1000) / 1000, 'scenario': scen(sc) })
    } else changes.push({ 'time_s': Math.round(t * 1000) / 1000, 'register': key, 'value': value })
  }
  // _identity: what the run is called outside this directory, and what it belongs to.
  let identifier: string | null = null
  try { identifier = urn(runIdentifier(d, run)) } catch { identifier = null }
  const identity: Record<string, unknown> = { 'Identifier': identifier }
  if (run.doi) identity['DOI'] = run.doi
  identity['Experiment'] = experimentSummary(d)
  // _installation
  const site = sitePublic(d)
  const installation: Record<string, unknown> = { 'Name': site.name ?? null }
  if (site.organisation) installation['Organisation'] = site.organisation
  // _legacy_voltages: only for a run that has them.
  const voltages: Record<string, unknown> = {}
  if (run.terminal_voltage !== null && run.terminal_voltage !== undefined) voltages['Terminal Voltage'] = run.terminal_voltage
  if (run.probe_voltage !== null && run.probe_voltage !== undefined) voltages['Probe Voltage'] = run.probe_voltage
  // _started_by: the demo has one account.
  const account = me(d)
  const user = run.user_id !== null && run.user_id === account.id ? account.username : null
  const doc: Record<string, unknown> = {
    'Schema Version': METADATA_SCHEMA_VERSION,
    'Updated At': localIsoMs(run.demo.updated_ms ?? d.runWallAt(run, run.demo.sim_end_s ?? run.demo.sim_start_s)),
    'Run Number': run.run_number,
    // Every run of the demo is simulated: no hardware was read, these are not measured data.
    'Simulated': true,
    ...identity,
    'Installation': installation,
    'Start Time': localIso(run.start_time),
    'Stop Time': localIso(run.end_time),
    'Duration (s)': dur,
    ...voltages,
    'Run Type': run.run_type,
    'Target Name': run.target_name,
    'Accumulated Charge': run.accumulated_charge,
    'Parameters': parameters(d, run),
    'Units': {
      'Duration (s)': 's', 'Accumulated Charge': 'uC',
      'Start Time': 'ISO 8601, local time with its offset from UTC',
      'Stop Time': 'ISO 8601, local time with its offset from UTC',
    },
    'User ID': run.user_id,
    'User': user,
    'Stopped By': run.stopped_by ?? null,
    'Notes': run.notes,
    'Logbook Entries': logbookEntries(d, run),
    'Flag': run.flag,
    'Acquisition': {
      'Synchronisation': run.sync_mode || 'independent',
      'Software': run.software_versions,
      'Boards': run.board_info,
    },
    'Files': {
      'Data': by('raw-data'),
      'Board Configuration': by('board-configuration'),
      'Current': by('beam-current'),
      'Statistics': by('statistics'),
      'ROOT': by('root'),
      'Other': by('other'),
      'Metadata': METADATA_FILENAME,
      'RO-Crate': CRATE_FILENAME,
      'Total Artifact Bytes': artifacts.reduce((n, a) => n + a.Bytes, 0),
      'Manifest': artifacts,
    },
  }
  doc['Citation'] = (() => { try { return citationForRun(doc) } catch { return null } })()
  doc['Demo'] = {
    'simulated': true,
    'generator': `webdaq-demo ${DEMO_VERSION}, the frontend of WebDAQ ${WEBDAQ_VERSION} (commit ${commit.slice(0, 7)}) with a simulated server`,
    'seed': run.demo.seed,
    'scenario': scen(s),
    'changes during the run': changes,
    'in-beam yield': beamSeg
      ? `The simulated 14N(p,g)15O rate is the thick-target yield multiplied by yield_factor = ${beamSeg.scenario.yield_factor}, so that a short demo run fills its lines; a real target gives that many times fewer counts.`
      : null,
    'data file': 'The .caendat has the format CaenDAQ writes, which has no field to mark it simulated: ".sim" in its name, this block and README.txt say what it is.',
    'notice': NOTICE,
  }
  return doc
}

/** sync_run_metadata_file: json.dump(indent=4, ensure_ascii=False) and a newline. */
export const metadataJson = (snapshot: Record<string, unknown>) => pyJson(snapshot, 4) + '\n'

export function roiJson(run: RunRecord): string | null {
  return run.demo.roi ? pyJson({ ...run.demo.roi, simulated: true, notice: NOTICE }, 2) : null
}

/** stats_manager: '#' metadata lines, then CSV with the elapsed seconds first. */
export function statsCsv(d: Daq, run: RunRecord): string | null {
  const st = run.demo.stats
  if (!st) return null
  const cell = (s: string) => (/[,"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s)
  const lines = [
    '# LUNA DAQ statistics',
    SIMULATED_LINE,
    `# Run number: ${run.run_number}`,
    `# Start time: ${pyIsoSeconds(d.runWallAt(run, run.demo.sim_start_s))}`,
    '# Format: CSV. The first column is the elapsed acquisition time in seconds;',
    '# the rest are the metrics below, in this order. Missing samples are 0.',
    '#',
    ...st.metrics.map(m => `# Metric: ${m.name} | unit: ${m.unit.trim() || '-'} | source: ${m.source}`),
    '#',
    ['Time [s]', ...st.metrics.map(m => (m.unit ? `${m.name} [${m.unit}]` : m.name))].map(cell).join(','),
    ...st.rows.map(r => [r[0].toFixed(3), ...r.slice(1).map(v => pyG(v))].join(',')),
  ]
  return lines.join('\n') + '\n'
}

/** json.dumps of a Python float: 6780.0, 12.5. */
const pyFloat = (x: number) => (Number.isInteger(x) ? `${x}.0` : String(x))

/** roi_history.csv (services/roi_history.py): '#' lines that describe each column, then one row every 10 s. */
export function roiHistoryCsv(run: RunRecord): string | null {
  const h = run.demo.roi_history
  if (!h || !h.rows.length) return null
  const cell = (s: string) => (/[,"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s)
  const lines = [
    `# ROI history of run ${run.run_number}, started ${h.start_time ?? 'at an unknown time'}. One row every ${ROI_HISTORY_INTERVAL_S} s.`,
    SIMULATED_LINE,
    '# time_s: seconds since the run started.',
    '# charge_uC: beam charge accumulated in the run, in microcoulomb; empty when no current module measured it.',
    "# Every other column: counts in one region of interest of the run's spectrum so far, described on its '# column' line:",
    "#   histogram, roi: their ids (histograms.json, roi.json); low, high: the window, in the spectrum's axis units; pileup, saturated: whether those events are counted;",
    '#   recorded: from and until when (s) the column has values; null: to the end. A ROI added, switched off or changed during the run gets a column of its own from then on.',
    ...h.columns.map(c => `# column ${JSON.stringify(c.label)}: {"histogram": ${JSON.stringify(c.histogram)}, "roi": ${JSON.stringify(c.roi)}, ` +
      `"low": ${pyFloat(c.low)}, "high": ${pyFloat(c.high)}, "pileup": ${c.pileup}, "saturated": ${c.saturated}, ` +
      `"recorded": [${c.recorded.map(([a, b]) => `[${pyFloat(a)}, ${b === null ? 'null' : pyFloat(b)}]`).join(', ')}]}`),
    ['time_s', 'charge_uC', ...h.columns.map(c => c.label)].map(cell).join(','),
    ...h.rows.map(r => r.map(v => (v === null ? '' : String(v))).join(',')),
  ]
  return lines.join('\n') + '\n'
}

/** current.txt: '### Start time … ###', a '#' header, then f'{t:.8e}\t' + f'{v:.3e}\t' per channel. */
export function currentTxt(d: Daq, run: RunRecord): string | null {
  if (!run.demo.current) return null
  const out = [`### Start time: ${pyStamp(d.runWallAt(run, run.demo.sim_start_s))} ###`, SIMULATED_LINE, '# Time(s)\tCh0(uA)\tCh1(uA)\tCh2(uA)\tCh3(uA)']
  for (const r of currentRows(d, run)) out.push(pyExp(r[0], 8) + '\t' + r.slice(1).map(v => pyExp(v, 3) + '\t').join(''))
  return out.join('\n') + '\n'
}

export function boardConfigJson(run: RunRecord): { name: string; text: string } | null {
  const c = run.demo.config
  if (!c) return null
  return { name: `${c.dgtzs.BoardName}_${c.dgtzs.BoardNb}.json`, text: pyJson(c, 4) }
}

export function readmeTxt(d: Daq, run: RunRecord, caendat: string, truncated: boolean, nEvents: number): string {
  const s = run.demo.scenario
  return [
    `WebDAQ in-browser demo — run ${run.run_number}`,
    `The run directory WebDAQ ${WEBDAQ_VERSION} writes (metadata schema ${METADATA_SCHEMA_VERSION}), generated by webdaq-demo ${DEMO_VERSION}.`,
    '',
    'SIMULATED DATA. NOT A MEASUREMENT. Nothing here came from a detector.',
    `Detectors: ${s.detectors}; source: ${s.source}; source–detector distance ${s.distance_cm} cm; seed ${run.demo.seed}.`,
    ...scenarioSegments(run).slice(1).map(x => `From ${x.from_s.toFixed(1)} s: source ${x.scenario.source}, distance ${x.scenario.distance_cm} cm${x.scenario.source === 'n14pg' ? `, beam ${x.scenario.beam_I0_uA} µA, yield ×${x.scenario.yield_factor}` : ''}.`),
    `Duration: ${duration(d, run).toFixed(1)} s of simulated time.`,
    '',
    'What a real WebDAQ run leaves in data/run<N>/, and what each file is:',
    '',
    `  ${caendat}`,
    '      Raw data: the XDAQ file header and V1730 board aggregates, the format',
    `      CaenDAQ writes. ${truncated ? `Only the first ${nEvents} events are included.` : `${nEvents} events.`}`,
    '      No waveforms. Convert with RUReader:  RUReader -i <this directory> -o run.root',
    '      The binary format has no field for it: ".sim" in the name marks it simulated.',
    '  events.csv',
    '      The same events as RUReader\'s tree columns (time stamps in ps), readable without ROOT;',
    '      its first line is a "# SIMULATED" comment. (The demo\'s addition: WebDAQ does not write it.)',
    '  V1730_0.json',
    '      The board\'s register configuration at run start (CAEN addresses and names).',
    '  current.txt',
    '      Beam current, 10 samples per second, four channels (simulated picoammeter).',
    '  stats.csv',
    '      The monitored metrics, one row per second; its header names each column\'s unit and source.',
    '  roi.json',
    '      The regions of interest defined on the spectra, with their counts at the end of the run.',
    '  roi_history.csv',
    '      The counts in each region of interest every 10 s, against the time and the beam charge.',
    '  metadata.json',
    `      The run record in WebDAQ's own words (schema ${METADATA_SCHEMA_VERSION}): "Simulated": true, the run's`,
    '      identifier (urn:uuid), the experiment it belongs to (title, creators, licence), the',
    '      installation, times with their offset from UTC, the run parameters each with its unit',
    '      and description, notes, the logbook entries about the run, the acquisition provenance',
    '      (boards, firmware, software versions), a manifest of every file with its role and',
    '      size, and the sentence to cite the run with. The "Demo" block says how it was simulated.',
    `  ${CRATE_FILENAME}`,
    '      The same record as an RO-Crate 1.1 (JSON-LD, schema.org): the run as a Dataset with',
    '      its files, parameters, licence and creators, and the acquisition as a CreateAction.',
    '      It is what Zenodo, Dataverse and other research-data tools read. It says "simulated".',
    '',
    'FAIR in practice: the files are plain, open formats next to the binary data, they',
    'describe themselves (units, sources, register names), metadata.json lists them all,',
    'every run has a persistent identifier and a licence, and the RO-Crate makes the',
    'directory a research object that can be deposited as it is. The identifiers here',
    'were made up by the demo and name nothing outside your browser.',
    '',
  ].join('\n')
}
