/**
 * A port of the document part of the pinned server's services/crate_check.py
 * (check_document, with the run directory as the "tree"): what a valid run
 * crate must have. Returns the problems as sentences; [] is a pass.
 */
const CRATE = 'ro-crate-metadata.json'
const CONTEXT_1_1 = 'https://w3id.org/ro/crate/1.1/context'
const SPECIFICATION_1_1 = 'https://w3id.org/ro/crate/1.1'
const ORCID = /^https:\/\/orcid\.org\/\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/
const ABSOLUTE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const ISO_DATE = /^\d{4}(-\d{2}(-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?)?)?$/

type Obj = Record<string, any>
const types = (e: Obj): string[] => (typeof e['@type'] === 'string' ? [e['@type']] : Array.isArray(e['@type']) ? e['@type'].filter((k: unknown) => typeof k === 'string') : [])
const is = (e: Obj, kind: string) => types(e).includes(kind)
function* refs(v: unknown): Generator<string> {
  if (Array.isArray(v)) { for (const x of v) yield* refs(x); return }
  if (v && typeof v === 'object') {
    const keys = Object.keys(v)
    if (keys.length === 1 && keys[0] === '@id' && typeof (v as Obj)['@id'] === 'string') yield (v as Obj)['@id']
    else for (const x of Object.values(v)) yield* refs(x)
  }
}
const hasText = (e: Obj, n: string) => typeof e[n] === 'string' && e[n].trim() !== ''
const relative = (id: string) => !id.startsWith('#') && !ABSOLUTE.test(id)

export function checkCrate(doc: any, sizes: Record<string, number> | null): string[] {
  const p: string[] = []
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return ['the document is not a JSON object']
  const ctx = Array.isArray(doc['@context']) ? doc['@context'] : [doc['@context']]
  if (!ctx.includes(CONTEXT_1_1)) p.push('@context does not name the RO-Crate 1.1 context')
  if (!Array.isArray(doc['@graph'])) return [...p, '@graph is not a list']
  const ents = new Map<string, Obj>()
  doc['@graph'].forEach((e: any, i: number) => {
    if (!e || typeof e !== 'object') { p.push(`entry ${i} of @graph is not an object`); return }
    const id = e['@id']
    if (typeof id !== 'string' || !id) { p.push(`entry ${i} of @graph has no @id`); return }
    if (ents.has(id)) { p.push(`${id} is described twice`); return }
    if (!types(e).length) p.push(`${id} has no @type`)
    ents.set(id, e)
  })
  const desc = ents.get(CRATE)
  let rootId: string | null = null
  if (!desc) p.push('there is no metadata descriptor')
  else {
    if (!is(desc, 'CreativeWork')) p.push('the metadata descriptor is not a CreativeWork')
    if (![...refs(desc.conformsTo)].includes(SPECIFICATION_1_1)) p.push('the metadata descriptor does not conform to 1.1')
    const about = [...refs(desc.about)]
    if (about.length !== 1) p.push('the metadata descriptor is not about exactly one root dataset')
    else rootId = about[0]
  }
  const root = rootId ? ents.get(rootId) : undefined
  if (rootId && !root) p.push(`the root dataset ${rootId} is not described`)
  if (root && rootId) {
    if (!is(root, 'Dataset')) p.push('the root is not a Dataset')
    if (!rootId.endsWith('/')) p.push('the @id of the root dataset does not end with "/"')
    for (const n of ['name', 'description']) if (!hasText(root, n)) p.push(`the root dataset has no ${n}`)
    const pub = root.datePublished
    if (typeof pub !== 'string' || !ISO_DATE.test(pub) || (pub.length > 7 && Number.isNaN(Date.parse(pub.replace(/(\.\d{3})\d+/, '$1'))))) p.push('the root dataset has no datePublished in ISO 8601')
    if (root.license === null || root.license === undefined || root.license === '' || (Array.isArray(root.license) && !root.license.length)) p.push('the root dataset states no licence')
    for (const r of refs(root.license)) { const l = ents.get(r); if (l && !hasText(l, 'name')) p.push(`the licence ${r} has no name`) }
  }
  for (const [id, e] of ents) for (const [n, v] of Object.entries(e)) {
    if (n.startsWith('@')) continue
    for (const r of refs(v)) if (!ents.has(r)) p.push(`${id} refers to ${r} (${n}), which is not described`)
  }
  for (const [id, e] of ents) {
    if (is(e, 'Person')) {
      if (!hasText(e, 'name')) p.push(`the person ${id} has no name`)
      if (id.includes('orcid.org') && !ORCID.test(id)) p.push(`${id} is not the address of an ORCID iD`)
    }
    if (is(e, 'Organization') && !hasText(e, 'name')) p.push(`the organisation ${id} has no name`)
    if (is(e, 'CreateAction')) {
      for (const r of refs(e.instrument)) { const x = ents.get(r); if (x && !hasText(x, 'name')) p.push(`the instrument ${r} of ${id} has no name`) }
      for (const r of refs(e.agent)) { const x = ents.get(r); if (x && !is(x, 'Person') && !is(x, 'Organization')) p.push(`the agent ${r} of ${id} is neither a person nor an organisation`) }
    }
    if (is(e, 'PropertyValue') && (!('value' in e) || !hasText(e, 'name'))) p.push(`the property ${id} needs a name and a value`)
  }
  const reach = new Set<string>()
  if (root && rootId) {
    const q = [rootId]
    while (q.length) {
      const c = q.pop()!
      if (reach.has(c)) continue
      reach.add(c)
      for (const r of refs(ents.get(c)?.hasPart)) if (ents.has(r)) q.push(r)
    }
  }
  for (const [id, e] of ents) {
    if (id === CRATE || id === rootId || !relative(id)) continue
    if (!is(e, 'File') && !is(e, 'Dataset')) { p.push(`${id} has a relative @id but is neither a File nor a Dataset`); continue }
    if (!reach.has(id)) p.push(`${id} is not part of the root dataset (no hasPart leads to it)`)
    if (is(e, 'Dataset')) continue
    const size = e.contentSize
    if (size !== undefined && !(typeof size === 'string' && /^\d+$/.test(size))) p.push(`the contentSize of ${id} is not a number of bytes written as text`)
    if (sizes) {
      const name = decodeURIComponent(id)
      if (!(name in sizes)) p.push(`${id} is listed but is not in the dataset`)
      else if (typeof size === 'string' && sizes[name] !== Number(size)) p.push(`${id} is ${sizes[name]} bytes, and listed as ${size}`)
    }
  }
  return p
}
