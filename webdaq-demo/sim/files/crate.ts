/**
 * ro-crate-metadata.json of a run directory, as WebDAQ 6.0 writes it
 * (services/ro_crate.py build): the metadata.json snapshot said a second time in
 * the vocabulary of schema.org, RO-Crate 1.1. Built from the snapshot alone, so
 * the two files cannot disagree. Also the citation sentence (services/citation.py).
 */
import { LICENSES } from '../../shim/handlers/session'
import { pyJson } from './format'

export const CRATE_FILENAME = 'ro-crate-metadata.json'
const CONTEXT = 'https://w3id.org/ro/crate/1.1/context'
const SPECIFICATION = 'https://w3id.org/ro/crate/1.1'
const NO_LICENSE = 'No licence has been chosen for these data: they may not be reused without asking their creators.'

const ROLE_DESCRIPTIONS: Record<string, string> = {
  'raw-data': 'Raw list-mode data as written by the acquisition',
  'root': 'The run converted to a ROOT file',
  'beam-current': 'Beam current logged during the run (time in s, current per channel)',
  'statistics': 'Monitored quantities sampled during the run',
  'board-configuration': 'The registers a digitizer board ran with',
  'metadata': 'The run record in WebDAQ\'s own format: parameters, notes, boards, software, files',
  'other': 'Other file of the run',
}
const NAMED: Record<string, string> = {
  'coincidences.json': 'The coincidence gates and per-channel time offsets the online spectra used',
  'histograms.json': 'The histogram ranges, rebinning and regions of interest in force',
  'roi.json': 'The regions of interest defined when the run stopped, with their counts',
  'roi_history.csv': 'The counts in each region of interest during the run, against time and beam charge',
  'calib_history.jsonl': 'Each energy calibration changed during the run, one per line',
  'register_history.jsonl': 'Each register written to a board during the run, one per line',
  'coincidences_history.jsonl': 'The coincidence gates and time offsets each time they were changed',
  'settings_history.jsonl': 'The settings of an SIS3316 each time they were changed during the run',
}
const FORMATS: Record<string, string> = {
  '.json': 'application/json', '.csv': 'text/csv', '.txt': 'text/plain', '.log': 'text/plain',
  '.root': 'application/x-root', '.h5': 'application/x-hdf5', '.png': 'image/png',
  '.pdf': 'application/pdf', '.caendat': 'application/octet-stream',
  '.jsonl': 'application/jsonl', '.cal': 'text/plain',
  '.wdlm': 'application/x-webdaq-listmode',
}
const BOARD_PROPERTIES: [string, string][] = [
  ['roc_firmware', 'ROC firmware'], ['amc_firmware', 'AMC firmware'], ['firmware', 'Firmware'],
  ['license', 'DPP licence'], ['configured_dpp', 'DPP firmware type'], ['link_type', 'Link'],
  ['channels', 'Channels'], ['adc_bits', 'ADC bits'],
  ['driver_label', 'WebDAQ driver'], ['driver', 'WebDAQ driver key'], ['driver_version', 'WebDAQ driver version'],
]
const SOFTWARE_NAMES: [string, string][] = [['webdaq', 'WebDAQ'], ['caendaq', 'CaenDAQ'], ['sis3316daq', 'SIS3316DAQ'], ['python', 'Python']]

type Obj = Record<string, any>
type Ref = { '@id': string }

/** Python's str() of a value, for the few places an id is made of one. */
const pyStr = (v: unknown) => (v === null || v === undefined ? 'None' : v === true ? 'True' : v === false ? 'False' : String(v))
const slug = (text: unknown) => pyStr(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x'
const ref = (id: string): Ref => ({ '@id': id })
/** urllib.parse.quote(name): '/' and unreserved characters stay. */
const quote = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%2F/g, '/')
const truthy = (v: unknown) => !(v === null || v === undefined || v === '' || v === 0 || v === false || (Array.isArray(v) && !v.length))
const doiAddress = (doi: unknown) => (doi ? `https://doi.org/${doi}` : null)
function identifiers(...values: unknown[]) {
  const given = values.filter(truthy)
  return given.length === 1 ? given[0] : (given.length ? given : null)
}
function encodingFormat(name: string) {
  const base = name.split('/').pop()!
  const dot = base.replace(/^\.+/, '').lastIndexOf('.')
  const ext = dot < 0 ? '' : base.replace(/^\.+/, '').slice(dot).toLowerCase()
  return FORMATS[ext] ?? 'application/octet-stream'
}
function fileDescription(name: string, role: string | undefined) {
  if (name in NAMED) return NAMED[name]
  if (name.endsWith('.cal')) return 'Energy calibration of a board: offset and slope per channel'
  if (name.startsWith('stats.csv.part')) return 'Earlier rows of the monitored quantities, from before the statistics were restarted'
  return ROLE_DESCRIPTIONS[role ?? ''] ?? ROLE_DESCRIPTIONS.other
}

/** experiment_info.license_details: an offered licence by its id, or one given by its address. */
function licenseDetails(value: string): { id: string; name: string; url: string } | null {
  if (!value) return null
  const offered = LICENSES.find(l => l.id.toLowerCase() === value.toLowerCase())
  if (offered) return { id: offered.id, name: offered.name, url: offered.url }
  if (/^https?:\/\//i.test(value)) return { id: '', name: value, url: value }
  return null
}

class Graph {
  private entities = new Map<string, Obj>()
  add(entity: Obj): Ref {
    let known = this.entities.get(entity['@id'])
    if (!known) { known = {}; this.entities.set(entity['@id'], known) }
    for (const [k, v] of Object.entries(entity)) {
      if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) continue
      if (!(k in known)) known[k] = v
    }
    return ref(entity['@id'])
  }
  localId(prefix: string, text: unknown) {
    const base = `#${prefix}-${slug(text)}`
    let candidate = base, n = 1
    while (this.entities.has(candidate)) { n += 1; candidate = `${base}-${n}` }
    return candidate
  }
  list() { return [...this.entities.values()] }
}

function organization(g: Graph, name: string, ror?: string | null) {
  if (ror) return g.add({ '@id': `https://ror.org/${ror}`, '@type': 'Organization', name })
  return g.add({ '@id': `#organization-${slug(name)}`, '@type': 'Organization', name })
}

function creatorsOf(g: Graph, creators: Obj[]): Ref[] {
  const out: Ref[] = []
  for (const c of creators ?? []) {
    if (!c || typeof c !== 'object' || !c.name) continue
    const person: Obj = { '@id': c.orcid ? `https://orcid.org/${c.orcid}` : g.localId('person', c.name), '@type': 'Person', name: c.name }
    if (c.affiliation) person.affiliation = organization(g, c.affiliation, c.ror)
    out.push(g.add(person))
  }
  return out
}

function license(g: Graph, value: string | null | undefined) {
  const details = licenseDetails(value || '')
  if (details) {
    const entity: Obj = { '@id': details.url, '@type': 'CreativeWork', name: details.name }
    if (details.id) entity.identifier = details.id
    return g.add(entity)
  }
  return value || NO_LICENSE
}

function files(g: Graph, snapshot: Obj, metadataBytes: number | null): Ref[] {
  const f = snapshot['Files'] ?? {}
  const manifest: Obj[] = [...(f['Manifest'] ?? [])]
  if (f['Metadata']) manifest.push({ Name: f['Metadata'], Role: 'metadata', Bytes: metadataBytes })
  const out: Ref[] = []
  for (const item of manifest.sort((a, b) => (String(a.Name ?? '') < String(b.Name ?? '') ? -1 : String(a.Name ?? '') > String(b.Name ?? '') ? 1 : 0))) {
    const name = item.Name
    if (!name || name === CRATE_FILENAME) continue
    const entity: Obj = { '@id': quote(name), '@type': 'File', name, encodingFormat: encodingFormat(name), description: fileDescription(name, item.Role) }
    if (Number.isInteger(item.Bytes)) entity.contentSize = String(item.Bytes)
    out.push(g.add(entity))
  }
  return out
}

function property(id: string, name: string, value: unknown, o: { unit?: string; description?: string; term?: string; key?: string } = {}): Obj {
  const e: Obj = { '@id': id, '@type': 'PropertyValue', name, value }
  if (o.key && o.key !== name) e.alternateName = o.key
  if (o.unit) e.unitText = o.unit
  if (o.term) e.propertyID = o.term
  if (o.description) e.description = o.description
  return e
}

function parameters(g: Graph, snapshot: Obj): Ref[] {
  const out: Ref[] = []
  for (const p of snapshot['Parameters'] ?? []) {
    const key = p.Key
    if (!key || p.Value === null || p.Value === undefined) continue
    out.push(g.add(property(`#parameter-${slug(key)}`, p.Label || key, p.Value, { unit: p.Unit, description: p.Description, term: p.Term, key })))
  }
  const fixed: [string, string, unknown, string, string][] = [
    ['accumulated-charge', 'Accumulated charge', snapshot['Accumulated Charge'], 'uC', 'Beam charge collected on target during the run'],
    ['duration', 'Duration', snapshot['Duration (s)'], 's', 'From start to stop'],
  ]
  for (const [s, name, value, unit, description] of fixed) {
    if (value !== null && value !== undefined) out.push(g.add(property(`#${s}`, name, value, { unit, description })))
  }
  return out
}

function boards(g: Graph, list: Obj[]): Ref[] {
  const out: Ref[] = []
  ;(list ?? []).forEach((board, n) => {
    if (!board || typeof board !== 'object' || Array.isArray(board)) return
    const model = board.model_name || board.model || board.configured_name
    const name = board.configured_name || model || `Board ${n}`
    const id = 'board_id' in board ? board.board_id : 'id' in board ? board.id : n
    const entity: Obj = {
      '@id': g.localId('board', id), '@type': 'IndividualProduct', name: `Digitizer ${name}`,
      model: model !== null && model !== undefined ? String(model) : null,
      serialNumber: board.serial_number !== null && board.serial_number !== undefined ? String(board.serial_number) : null,
      manufacturer: board.vendor,
    }
    const formats = (Array.isArray(board.data_formats) ? board.data_formats : []).filter((f: unknown) => f && typeof f === 'object')
    if (formats.length) entity.description = formats.map((f: Obj) => `Writes ${pyStr(f.pattern)}: ${pyStr(f.description)}`).join(' ').slice(0, 2000)
    const props: Ref[] = []
    for (const [source, label] of BOARD_PROPERTIES) {
      if (board[source] !== null && board[source] !== undefined && board[source] !== '') {
        props.push(g.add(property(`${entity['@id']}-${slug(source)}`, label, board[source])))
      }
    }
    entity.additionalProperty = props
    out.push(g.add(entity))
  })
  return out
}

function software(g: Graph, versions: Obj): Ref[] {
  const out: Ref[] = []
  for (const [key, name] of SOFTWARE_NAMES) {
    const version = versions?.[key] || versions?.[name]
    if (!version) continue
    const entity: Obj = { '@id': `#software-${key}`, '@type': 'SoftwareApplication', name, softwareVersion: String(version), version: String(version) }
    if (key === 'webdaq') {
      entity.description = 'The data acquisition that took this run'
      if (versions?.acquisition_mode === 'mock') entity.description += ' — in simulation mode: no hardware was read'
    }
    out.push(g.add(entity))
  }
  return out
}

function experimentEntity(g: Graph, experiment: Obj, creators: Ref[], lic: unknown): Ref {
  const entity: Obj = {
    '@id': experiment['Identifier'] || '#experiment', '@type': 'Collection',
    name: experiment['Title'] || 'Experiment without a title',
    description: experiment['Description'],
    identifier: identifiers(experiment['Identifier'], doiAddress(experiment['DOI'])),
    keywords: (experiment['Keywords'] ?? []).join(', '),
    creator: creators, license: lic, hasPart: [ref('./')],
  }
  if (experiment['Facility']) entity.sourceOrganization = organization(g, experiment['Facility'])
  return g.add(entity)
}

function description(snapshot: Obj, experiment: Obj): string {
  let sentence = `Run ${pyStr(snapshot['Run Number'])}`
  if (experiment['Title']) sentence += ` of the experiment "${experiment['Title']}"`
  const details: string[] = []
  if (snapshot['Run Type']) details.push(`type: ${snapshot['Run Type']}`)
  if (snapshot['Target Name']) details.push(`name: ${snapshot['Target Name']}`)
  if (snapshot['Flag'] && snapshot['Flag'] !== 'unknown') details.push(`quality flag: ${snapshot['Flag']}`)
  let text = sentence + (details.length ? ` (${details.join(', ')})` : '') + ', taken with WebDAQ.'
  if (snapshot['Simulated']) text = 'SIMULATED DATA: no hardware was read; these are not measured data. ' + text
  if (snapshot['Notes']) text += `\n\n${snapshot['Notes']}`
  return text
}

function comments(g: Graph, entries: Obj[]): Ref[] {
  const out: Ref[] = []
  const known = new Set(entries.filter(e => e && typeof e === 'object').map(e => e['Identifier']))
  for (const e of entries) {
    if (!e || typeof e !== 'object' || !e['Identifier']) continue
    const c: Obj = {
      '@id': e['Identifier'], '@type': 'Comment',
      name: e['Subject'] || e['Type'] || 'Logbook entry',
      text: e['Text'] || null, dateCreated: e['Time'], dateModified: e['Edited'],
      additionalType: e['Type'] || null, keywords: (e['Tags'] ?? []).join(', ') || null, about: ref('./'),
    }
    if (e['Author']) c.author = g.add({ '@id': `#author-${slug(e['Author'])}`, '@type': 'Person', name: e['Author'] })
    if (e['In Reply To'] && known.has(e['In Reply To'])) c.parentItem = ref(e['In Reply To'])
    out.push(g.add(c))
  }
  return out
}

/** ro_crate.build(snapshot, directory): metadataBytes is the size of metadata.json on disk. */
export function buildCrate(snapshot: Obj, metadataBytes: number | null): Obj {
  const g = new Graph()
  const experiment: Obj = snapshot['Experiment'] ?? {}
  const acquisition: Obj = snapshot['Acquisition'] ?? {}
  const start = snapshot['Start Time'], stop = snapshot['Stop Time']

  g.add({ '@id': CRATE_FILENAME, '@type': 'CreativeWork', conformsTo: ref(SPECIFICATION), about: ref('./') })
  g.add({ '@id': './', '@type': 'Dataset' })
  g.add({ '@id': SPECIFICATION, '@type': 'CreativeWork', name: 'RO-Crate Metadata Specification 1.1', version: '1.1' })

  let name = `Run ${pyStr(snapshot['Run Number'])}`
  if (snapshot['Target Name']) name += ` — ${snapshot['Target Name']}`
  const creators = creatorsOf(g, experiment['Creators'] ?? [])
  const lic = license(g, experiment['License'])
  const partOf = experimentEntity(g, experiment, creators, lic)
  const root: Obj = { '@id': './' }
  root.identifier = identifiers(snapshot['Identifier'], doiAddress(snapshot['DOI']))
  root.name = name
  root.description = description(snapshot, experiment)
  root.dateCreated = start
  root.datePublished = stop || start || snapshot['Updated At']
  root.temporalCoverage = start ? `${start}/${stop || '..'}` : null
  root.creator = creators
  root.license = lic
  root.keywords = (experiment['Keywords'] ?? []).join(', ')
  root.isPartOf = partOf
  root.hasPart = files(g, snapshot, metadataBytes)
  root.variableMeasured = parameters(g, snapshot)
  const organisation = (snapshot['Installation'] ?? {})['Organisation']
  if (typeof organisation === 'string' && organisation.trim()) root.publisher = organization(g, organisation.trim())
  if (snapshot['Simulated']) {
    root.additionalProperty = [g.add({ '@id': '#simulated', '@type': 'PropertyValue', name: 'simulated', value: true,
      description: 'The run was taken in demo or test mode: no hardware was read.' })]
  }
  ;(experiment['Funding'] ?? []).forEach((line: string, i: number) => {
    if (line) g.add({ '@id': `#funding-${i + 1}`, '@type': 'Grant', name: line, fundedItem: [ref('./'), partOf] })
  })

  const instruments = [...boards(g, acquisition['Boards'] ?? []), ...software(g, acquisition['Software'] ?? {})]
  const action: Obj = {
    '@id': '#acquisition', '@type': 'CreateAction', name: `Acquisition of ${name.toLowerCase()}`,
    startTime: start, endTime: stop, instrument: instruments, result: ref('./'),
    description: acquisition['Synchronisation'] ? `Board synchronisation: ${acquisition['Synchronisation']}` : null,
  }
  if (snapshot['User']) {
    action.agent = g.add({ '@id': `#operator-${slug(snapshot['User'])}`, '@type': 'Person', name: snapshot['User'],
      description: 'The WebDAQ account that started the run' })
  }
  if (instruments.length || snapshot['User']) {
    g.add(action)
    root.mentions = [ref('#acquisition')]
  }
  if (snapshot['DOI']) {
    root.citation = g.add({ '@id': doiAddress(snapshot['DOI'])!, '@type': 'CreativeWork',
      name: snapshot['Citation'] || `The deposited dataset ${snapshot['DOI']}` })
  }
  const said = comments(g, snapshot['Logbook Entries'] ?? [])
  if (said.length) root.comment = said
  g.add(root)
  return { '@context': CONTEXT, '@graph': g.list() }
}

/** ro_crate.write: json.dump(indent=2, ensure_ascii=False) and a newline. */
export const crateJson = (snapshot: Obj, metadataBytes: number | null) => pyJson(buildCrate(snapshot, metadataBytes), 2) + '\n'

// ── services/citation.py ─────────────────────────────────────────────────────

function names(creators: unknown[]): string {
  const found: string[] = []
  for (const c of creators ?? []) {
    const n = c && typeof c === 'object' ? (c as Obj).name : c
    if (typeof n === 'string' && n.trim()) found.push(n.trim())
  }
  return found.join('; ')
}
const yearOf = (v: unknown) => (typeof v === 'string' && v.length >= 4 && /^\d{4}/.test(v) ? v.slice(0, 4) : null)
const stripDot = (s: string) => s.replace(/\.+$/, '')

function citationText(title: string | null, creators: unknown[], year: string | null,
  o: { publisher?: string | null; doi?: string | null; identifier?: string | null; version?: string | null } = {}): string {
  const who = names(creators)
  const parts: string[] = []
  let head = who || ''
  if (year) head = head ? `${head} (${year})` : `(${year})`
  if (head) parts.push(head + '.')
  parts.push(`${stripDot((title || 'Untitled data').trim())} [Data set].`)
  if (o.version) parts.push(`Version ${o.version}.`)
  if (o.publisher) parts.push(`${stripDot(o.publisher.trim())}.`)
  const where = doiAddress(o.doi) || o.identifier
  if (where) parts.push(where)
  return parts.join(' ')
}

/** citation.for_run(snapshot, deposit=None): the demo makes no deposits. */
export function citationForRun(snapshot: Obj): string {
  const experiment: Obj = snapshot['Experiment'] ?? {}
  const doi = snapshot['DOI']
  const year = yearOf(snapshot['Stop Time']) || yearOf(snapshot['Start Time'])
  if (doi) return citationText(experiment['Title'], experiment['Creators'] ?? [], year, { doi })
  let title = `Run ${pyStr(snapshot['Run Number'])}`
  if (experiment['Title']) title += ` of ${experiment['Title']}`
  return citationText(title, experiment['Creators'] ?? [], year, { publisher: experiment['Facility'], identifier: snapshot['Identifier'] })
}
