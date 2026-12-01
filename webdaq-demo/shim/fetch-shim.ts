/**
 * Same-origin fetch('/api/server-control' | '/api/cache') — answered next to the
 * pages by the DAQ server upstream (routes/ui.py) — answered by the simulated
 * server. /help-files/… is sent under the demo's base path. Everything else
 * passes through untouched.
 */
import { request } from './transport'

const MATCH = /^\/api\/(server-control|cache)(\/|$|\?)/

export function installFetchShim() {
  if (typeof window === 'undefined' || (window as any).__webdaqFetchShim) return
  ;(window as any).__webdaqFetchShim = true
  const realFetch = window.fetch.bind(window)
  const base = process.env.NEXT_PUBLIC_DEMO_BASE_PATH || ''
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    let url: URL
    // Since WebDAQ 6.0 some pages fetch serverAddress('/api/…'), which prefixes the
    // API base: in the demo that is 'demo:' (overlay/next.config.mjs). Such an
    // address is the simulated server's, so it is read as a same-origin path.
    let href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (href.startsWith('demo:')) href = href.slice('demo:'.length) || '/'
    try {
      url = new URL(href, window.location.href)
    } catch { return realFetch(input, init) }
    const path = url.origin === window.location.origin && base && url.pathname.startsWith(base + '/api/')
      ? url.pathname.slice(base.length) : url.pathname
    // The manual is fetched from /help-files/… (lib/help.ts), an address of the site's
    // root: in the demo it sits under the base path, with the pages.
    if (url.origin === window.location.origin && base && url.pathname.startsWith('/help-files/')) {
      return realFetch(base + url.pathname + url.search, init)
    }
    if (url.origin !== window.location.origin || !MATCH.test(path)) return realFetch(input, init)
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    let body: unknown = null
    const rawBody = init?.body ?? null
    if (typeof rawBody === 'string') { try { body = JSON.parse(rawBody) } catch { body = rawBody } }
    const query: Record<string, string> = {}
    url.searchParams.forEach((v, k) => { query[k] = v })
    const res = await request({ method, path, query, body })
    return new Response(JSON.stringify(res.data), { status: res.status, headers: { 'content-type': 'application/json' } })
  }
}
