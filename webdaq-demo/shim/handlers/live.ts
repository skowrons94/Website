// routes/live.py: many live-data GETs in one POST /live (WebDAQ 7.0). Every item is
// answered by the route it names, as a request of its own; an answer the browser
// already holds (`have`) comes back as its fingerprint only.
import { ok, fail, type Req, type Res, type Router } from '../router'

const MAX_ITEMS = 256

/** The read-only live-data paths (live.py ALLOWED). */
const ALLOWED = new RegExp('^/(?:'
  + 'histograms/[^/]+/\\d+(?:/(?:energy|qlong|qshort|interval))?'
  + '|histograms/roi_integrals'
  + '|experiment/stats|experiment/rate_history'
  + '|waveforms/(?:1|2|probe1|probe2)/[^/]+/\\d+'
  + '|(?:psd|qlong|qshort)/[^/]+/\\d+'
  + '|coincidences/status'
  + '|coincidences/[^/]+/(?:spectrum/[^/]+/\\d+|dt/[^/]+/[^/]+/[^/]+|sum|matrix)'
  + '|current/(?:data|history|accumulated|total_accumulated|status|is_connected)'
  + '|experiment/(?:get_run_status|get_start_time|get_run_number|get_save_data|get_board_status|file_bandwidth)'
  + '|histograms/config(?:/revision)?|waveforms/status_per_board|stats/run/status|digitizer/connectivity'
  + ')$')

/** FNV-1a over the values of an answer (typed arrays included): the same data, the same tag. */
export function fingerprint(status: number, data: unknown): string {
  let a = 0x811c9dc5 ^ status, b = 0x9e3779b9
  const num = new Float64Array(1), words = new Uint32Array(num.buffer)
  const mix = (n: number) => { a = Math.imul(a ^ n, 0x01000193); b = Math.imul(b ^ (n + (a >>> 13)), 0x85ebca6b) }
  const walk = (v: unknown): void => {
    if (typeof v === 'number') { num[0] = v; mix(words[0]); mix(words[1]) }
    else if (typeof v === 'string') { mix(v.length + 7); for (let i = 0; i < v.length; i++) mix(v.charCodeAt(i)) }
    else if (v === null || v === undefined) mix(3)
    else if (typeof v === 'boolean') mix(v ? 5 : 4)
    else if (ArrayBuffer.isView(v) || Array.isArray(v)) {
      const x = v as ArrayLike<unknown>
      mix(x.length + 11)
      for (let i = 0; i < x.length; i++) walk(x[i])
    } else for (const k of Object.keys(v as object)) { walk(k); walk((v as Record<string, unknown>)[k]) }
  }
  walk(data)
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')
}

/** The paths a POST /live asks for: the backend loads their handler families first. */
export const livePaths = (body: unknown): string[] => {
  const items = (body as { items?: unknown } | null)?.items
  return Array.isArray(items) ? items.map(i => (i as { path?: unknown } | null)?.path).filter((p): p is string => typeof p === 'string') : []
}

export default function live(r: Router, dispatch: (req: Req) => Res) {
  r.post('/live', req => {
    const items = (req.body as { items?: unknown } | null)?.items ?? []
    if (!Array.isArray(items) || items.length > MAX_ITEMS) {
      const text = `Send "items", a list of at most ${MAX_ITEMS}.`
      return fail(400, { error: text, message: text })
    }
    return ok({
      items: items.map((item: any) => {
        const refuse = (text: string) => ({ status: 400, data: { error: text, message: text } })
        if (!item || typeof item.path !== 'string') return refuse('Each item needs a path.')
        if (!ALLOWED.test(item.path)) return refuse(`${item.path} cannot be fetched through /live.`)
        const query: Record<string, string> = {}
        if (item.params && typeof item.params === 'object') for (const [k, v] of Object.entries(item.params)) if (v !== null && v !== undefined) query[k] = String(v)
        const res = dispatch({ method: 'GET', path: item.path, query, body: null })
        const v = fingerprint(res.status, res.data)
        return item.have === v ? { v, same: true } : { v, status: res.status, data: res.data }
      }),
    })
  })
}
