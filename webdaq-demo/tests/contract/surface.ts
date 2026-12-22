/**
 * The API surface of the pinned WebDAQ frontend (design §2.4 i): every
 * `api.get|post|put|delete|request(...)` call, every call through the Grafana
 * wrapper (`grafanaFetch(path, {method})`), and every same-origin
 * `fetch('/api/…')`, found with the TypeScript compiler API.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import ts from 'typescript'

export interface SurfaceCall {
  /** File relative to frontend/src. */
  file: string
  method: string
  /** Path template, `${…}` kept as written. */
  template: string
  via: 'axios' | 'live' | 'grafana' | 'fetch'
}

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(e.name) ? [p] : []
  })
}

/** The text of a string or template argument, with `${expr}` kept; null when not static. */
function templateText(node: ts.Node, sf: ts.SourceFile): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) {
    let s = node.head.text
    for (const span of node.templateSpans) s += '${' + span.expression.getText(sf) + '}' + span.literal.text
    return s
  }
  return null
}

function methodOption(node: ts.Node | undefined): string | null {
  if (!node || !ts.isObjectLiteralExpression(node)) return null
  for (const p of node.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText() === 'method') {
      const v = p.initializer
      if (ts.isStringLiteral(v)) return v.text.toUpperCase()
    }
  }
  return null
}

export function extractSurface(srcDir: string): SurfaceCall[] {
  const out: SurfaceCall[] = []
  for (const file of walk(srcDir).sort()) {
    const rel = path.relative(srcDir, file).split(path.sep).join('/')
    // The deleted route handlers (overlay #2) are not part of the exported app.
    if (rel.startsWith('app/api/') || rel.startsWith('api/')) continue
    const text = fs.readFileSync(file, 'utf8')
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const e = n.expression
        // `live.get(path)` (lib/live.ts) is a GET sent as an item of POST /live.
        if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && (e.expression.text === 'api' || e.expression.text === 'live')) {
          const m = e.name.text
          if ((e.expression.text === 'live' ? ['get'] : ['get', 'post', 'put', 'patch', 'delete']).includes(m) && n.arguments[0]) {
            const t = templateText(n.arguments[0], sf)
            if (t !== null) out.push({ file: rel, method: m.toUpperCase(), template: t, via: e.expression.text === 'live' ? 'live' : 'axios' })
          }
        }
        if (ts.isIdentifier(e) && e.text === 'grafanaFetch' && n.arguments[0]) {
          const t = templateText(n.arguments[0], sf)
          if (t !== null) out.push({ file: rel, method: methodOption(n.arguments[1]) ?? 'GET', template: '/grafana' + t, via: 'grafana' })
        }
        if (ts.isIdentifier(e) && e.text === 'fetch' && n.arguments[0]) {
          // fetch('/api/…') and fetch(serverAddress('/api/…')) are the same address.
          let a: ts.Node = n.arguments[0]
          if (ts.isCallExpression(a) && ts.isIdentifier(a.expression) && a.expression.text === 'serverAddress' && a.arguments[0]) a = a.arguments[0]
          const t = templateText(a, sf)
          if (t !== null && t.startsWith('/api/')) out.push({ file: rel, method: methodOption(n.arguments[1]) ?? 'GET', template: t, via: 'fetch' })
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

/** Unique (method, template) pairs, sorted: what api-surface.json holds. */
export function surfaceTable(calls: SurfaceCall[]) {
  const seen = new Map<string, { method: string; template: string; via: string; files: string[] }>()
  for (const c of calls) {
    const k = `${c.method} ${c.template}`
    const e = seen.get(k) ?? { method: c.method, template: c.template, via: c.via, files: [] }
    if (!e.files.includes(c.file)) e.files.push(c.file)
    seen.set(k, e)
  }
  return [...seen.values()].sort((a, b) => (a.template + a.method < b.template + b.method ? -1 : 1))
}

export const surfaceHash = (table: ReturnType<typeof surfaceTable>) =>
  crypto.createHash('sha256').update(table.map(e => `${e.method} ${e.template}`).join('\n')).digest('hex')

/** A concrete request for a template: `${…}` → "0" (digits satisfy every converter); query dropped. */
export function sampleRequest(template: string): { path: string; query: Record<string, string> } {
  const [p, qs] = template.replace(/\$\{[^}]*\}/g, '0').split('?')
  const query: Record<string, string> = {}
  if (qs) new URLSearchParams(qs).forEach((v, k) => { query[k] = v })
  return { path: p, query }
}

// ── Flask routes ────────────────────────────────────────────────────────────

export interface FlaskRoute { method: string; pattern: string; loc: string }

/**
 * Every @bp.route of the blueprints server/app/__init__.py registers. A blueprint
 * may be imported under another name (`from app.routes import site as site_routes`),
 * so the registered names are mapped back to their modules. `ui` is left out: it
 * serves the built pages and takes every address nothing else claims, which the
 * static demo does itself.
 */
export function flaskRoutes(serverApp: string): FlaskRoute[] {
  const init = fs.readFileSync(path.join(serverApp, '__init__.py'), 'utf8')
  // Since WebDAQ 7.0 the boards, the runs, the readers and the logbook keep their
  // routes in their own packages (app/boards/routes.py…), next to app/routes/.
  const files = new Map<string, string>()   // name used in register_blueprint → file under server/app
  for (const m of init.matchAll(/from\s+app\.([\w.]+)\s+import\s+([^\n#]+)/g)) {
    for (const part of m[2].split(',')) {
      const [mod, as] = part.trim().split(/\s+as\s+/)
      const file = `${m[1].split('.').join('/')}/${mod}.py`
      if (mod && fs.existsSync(path.join(serverApp, file))) files.set(as ?? mod, file)
    }
  }
  // A module may put its routes on another module's blueprint (`from ..runs.routes import bp`,
  // boards/routes.py's `experiment`): every module of a registered blueprint's package that
  // declares routes on any `…route(` decorator counts once.
  const registered = new Set([...init.matchAll(/app\.register_blueprint\((\w+)\.bp\)/g)]
    .map(m => files.get(m[1])).filter((f): f is string => !!f && f !== 'routes/ui.py'))
  for (const f of walkPy(serverApp)) {
    if (registered.has(f) || f === 'routes/ui.py') continue
    const text = fs.readFileSync(path.join(serverApp, f), 'utf8')
    if (/^from\s+\.+[\w.]*routes\s+import\s+.*\b(?:bp|experiment)\b/m.test(text)) registered.add(f)
  }
  const out: FlaskRoute[] = []
  for (const f of [...registered].sort()) {
    const lines = fs.readFileSync(path.join(serverApp, f), 'utf8').split('\n')
    lines.forEach((l, i) => {
      // @bp.route('/p', methods=[...]) and Flask's shortcuts @bp.get('/p'), @bp.post('/p'), ...
      const short = /@(?:bp|experiment)\.(get|post|put|delete|patch)\(\s*['"]([^'"]+)['"]/.exec(l)
      if (short) { out.push({ method: short[1].toUpperCase(), pattern: short[2], loc: `${f}:${i + 1}` }); return }
      const m = /@(?:bp|experiment)\.route\(\s*['"]([^'"]+)['"](?:\s*,\s*methods\s*=\s*\[([^\]]+)\])?/.exec(l)
      if (!m) return
      const methods = (m[2] ?? "'GET'").replace(/['"\s]/g, '').split(',')
      for (const method of methods) out.push({ method: method.toUpperCase(), pattern: m[1], loc: `${f}:${i + 1}` })
    })
  }
  return out
}

function walkPy(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? walkPy(p, base) : e.name.endsWith('.py') ? [path.relative(base, p).split(path.sep).join('/')] : []
  })
}

/**
 * The page-side addresses the DAQ server answers next to the pages (routes/ui.py,
 * left out of flaskRoutes with the rest of `ui`), served in the demo by the fetch shim.
 * (/api/jsroot is not called through fetch: the demo loads its own JSROOT, overlay #6.)
 */
export const NEXT_ROUTES: FlaskRoute[] = [
  { method: 'GET', pattern: '/api/server-control', loc: 'routes/ui.py' },
  { method: 'POST', pattern: '/api/server-control', loc: 'routes/ui.py' },
  { method: 'GET', pattern: '/api/cache', loc: 'routes/ui.py' },
  { method: 'POST', pattern: '/api/cache', loc: 'routes/ui.py' },
]
