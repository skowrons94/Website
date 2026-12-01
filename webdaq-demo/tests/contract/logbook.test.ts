/**
 * WebDAQ 6.0's logbook, exports and deposits through the simulated server
 * (shim/handlers/logbook.ts, exports.ts), with a fake clock.
 */
import { describe, expect, it } from 'vitest'
import { unzipSync } from 'fflate'
import { Backend } from '../../sim/state/backend'

async function make() {
  let t = 1_700_000_000_000
  const clock = { now: () => t }
  const advance = (s: number) => { t += s * 1000 }
  const b = await Backend.create({ seed: 11, clock })
  const call = async (method: string, path: string, body: unknown = null, query: Record<string, string> = {}) =>
    b.handle({ method, path, query, body })
  return { b, call, advance }
}

async function withRun() {
  const x = await make()
  await x.call('POST', '/digitizer/scan', { optical: { enabled: true, links: 1, nodes: 1 } })
  x.advance(1)
  const found = ((await x.call('GET', '/digitizer/scan')).data as any).found
  await x.call('POST', '/experiment/add_board', { id: '0', vme: found[0].vme, link_type: 'Optical', link_num: '0', dpp: found[0].dpp })
  expect((await x.call('POST', '/experiment/start_run')).status).toBe(200)
  x.advance(3)
  expect((await x.call('POST', '/experiment/stop_run')).status).toBe(200)
  x.advance(1)
  return x
}

describe('logbook', () => {
  it('seeds demo entries, writes, edits, resolves and refuses as the server does', async () => {
    const { call } = await make()
    const page = (await call('GET', '/logbook/timeline')).data as any
    expect(page.items.length).toBeGreaterThanOrEqual(5)
    expect(page.items.every((i: any) => i.kind === 'entry' && i.entry.author === 'demo')).toBe(true)
    expect(page.items.some((i: any) => /simulated/i.test(i.entry.subject + i.entry.text))).toBe(true)
    const open = (await call('GET', '/logbook/open')).data as any
    expect(open.entries).toHaveLength(1)

    expect((await call('POST', '/logbook/entries', {})).data).toEqual({ message: 'The entry is empty: give it a subject or a text.' })
    expect((await call('POST', '/logbook/entries', { text: 'x', run_number: 99 })).data).toEqual({ message: 'Run 99 is not in the logbook.' })
    expect((await call('POST', '/logbook/entries', { text: 'x', type: 'nope' })).status).toBe(400)
    const made = await call('POST', '/logbook/entries', { type: 'problem', subject: 'Test', tags: 'A, b' })
    expect(made.status).toBe(201)
    const e = made.data as any
    expect(e.tags).toEqual(['a', 'b'])
    const ed = await call('PUT', `/logbook/entries/${e.id}`, { text: 'more' })
    expect((ed.data as any).revision_count).toBe(1)
    expect(((await call('POST', `/logbook/entries/${e.id}/resolve`, { resolved: true })).data as any).resolved).toBeTruthy()
    const note = (await call('POST', '/logbook/entries', { text: 'n', reply_to: e.id })).data as any
    expect(note.reply_to).toBe(e.id)
    expect((await call('POST', `/logbook/entries/${note.id}/resolve`, {})).status).toBe(400)
    const one = (await call('GET', `/logbook/entries/${note.id}`)).data as any
    expect(one.thread.map((x: any) => x.id)).toEqual([e.id, note.id])
    expect((await call('GET', '/logbook/entries/not-an-id')).status).toBe(404)
    const att = await call('POST', `/logbook/entries/${e.id}/attachments`, { file: '[file shot.png]' })
    expect(att.status).toBe(201)
    expect((att.data as any).stored).toEqual(['shot.png'])
    expect((await call('GET', `/logbook/entries/${e.id}/attachments/shot.png`)).data).toBeInstanceOf(Blob)
    expect((await call('DELETE', `/logbook/entries/${e.id}`)).data).toEqual({ message: 'Entry deleted.' })
    expect((await call('PUT', '/logbook/types', {})).status).toBe(400)
    expect((await call('PUT', '/logbook/types', { max_attachment_mb: 0 })).status).toBe(400)
    expect(((await call('PUT', '/logbook/types', { max_attachment_mb: 5 })).data as any).max_attachment_mb).toBe(5)
    expect((await call('GET', '/logbook/timeline', null, { show: 'x' })).data).toEqual({ message: 'show is all, entries or runs.' })
  })

  it('pages the timeline with runs between the entries, and exports it', async () => {
    const { call } = await withRun()
    await call('POST', '/logbook/entries', { text: 'about run 1', run_number: 1 })
    const all = (await call('GET', '/logbook/timeline', null, { limit: '200' })).data as any
    const kinds = all.items.map((i: any) => i.kind)
    expect(kinds).toContain('run_start')
    expect(kinds).toContain('run_stop')
    const first = (await call('GET', '/logbook/timeline', null, { limit: '2' })).data as any
    expect(first.items).toHaveLength(2)
    const second = (await call('GET', '/logbook/timeline', null, { limit: '200', before: first.next })).data as any
    expect([...first.items, ...second.items]).toEqual(all.items)
    expect(((await call('GET', '/logbook/timeline', null, { run: '1' })).data as any).items.length).toBe(3)
    for (const format of ['text', 'json', 'zip']) {
      const res = await call('GET', '/logbook/export', null, { format })
      expect(res.status).toBe(200)
      expect(res.data).toBeInstanceOf(Blob)
    }
    expect((await call('GET', '/logbook/export', null, { format: 'pdf' })).status).toBe(400)
  })
})

describe('exports and deposits', () => {
  it('an export goes from waiting to done over demo time and downloads as a zip', async () => {
    const { call, advance } = await withRun()
    expect((await call('POST', '/exports/estimate', { selection: { runs: [5] } })).status).toBe(404)
    const est = (await call('POST', '/exports/estimate', { selection: { all: true }, contents: null })).data as any
    expect(est.runs).toEqual([1])
    expect(est.by_content.raw.bytes).toBeGreaterThan(0)
    const made = await call('POST', '/exports', { selection: { runs: [1] }, contents: ['raw', 'metadata', 'logbook', 'report'], format: 'zip', compress: false })
    expect(made.status).toBe(202)
    const job = (made.data as any).export
    expect(job.status).toBe('waiting')
    expect((await call('GET', `/exports/${job.id}/download`)).status).toBe(409)
    advance(1)
    expect(((await call('GET', `/exports/${job.id}`)).data as any).export.status).toBe('building')
    advance(40)
    const done = ((await call('GET', `/exports/${job.id}`)).data as any).export
    expect(done).toMatchObject({ status: 'done', downloadable: true, browser_download: true, active: false })
    const dl = await call('GET', `/exports/${job.id}/download`)
    expect(dl.status).toBe(200)
    const files = unzipSync(new Uint8Array(await (dl.data as Blob).arrayBuffer()))
    const names = Object.keys(files)
    expect(names.some(n => n.endsWith('/README.md'))).toBe(true)
    expect(names.some(n => /\/runs\/run1\/.*\.caendat$/.test(n))).toBe(true)
    expect((await call('POST', `/exports/${job.id}/verify`)).status).toBe(202)
    advance(3)
    expect(((await call('GET', `/exports/${job.id}`)).data as any).export.verified.ok).toBe(true)
    expect(((await call('DELETE', `/exports/${job.id}`)).data as any).exports).toEqual([])
    expect((await call('GET', '/exports/run-table', null, { format: 'csv' })).data).toBeInstanceOf(Blob)
    expect(((await call('GET', '/exports/citation', null, { run: '1' })).data as any).citation).toMatch(/Run 1/)
    expect((await call('PUT', '/exports/settings', { keep_days: 0 })).status).toBe(400)
  })

  it('deposits fail politely: no repository can be reached from the browser', async () => {
    const { call } = await withRun()
    const repo = (await call('GET', '/repository')).data as any
    expect(repo).toMatchObject({ base_url: 'https://sandbox.zenodo.org', test: true, has_token: false })
    expect((await call('PUT', '/repository', { base_url: 'http://example.org' })).status).toBe(400)
    const pre = (await call('POST', '/deposits/prefill', { selection: { all: true }, contents: null })).data as any
    expect(pre.runs).toEqual([1])
    const form = { ...pre.form, creators: [{ name: 'Demo Creator' }] }
    const noToken = await call('POST', '/deposits', { selection: { all: true }, contents: null, form })
    expect(noToken.status).toBe(409)
    await call('PUT', '/repository', { token: 'abcdefghijklmnop' })
    const res = await call('POST', '/deposits', { selection: { all: true }, contents: null, form })
    expect(res.status).toBe(502)
    expect((res.data as any).message).toMatch(/in-browser demo cannot reach/)
    expect(((await call('POST', '/repository/test')).data as any).ok).toBe(false)
    expect(((await call('GET', '/deposits')).data as any).deposits).toEqual([])
    expect((await call('DELETE', '/deposits/abcdefabcdef')).status).toBe(404)
  })
})
