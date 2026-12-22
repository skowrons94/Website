/**
 * What the build and the checks read from an AZURE2 *format 3* project
 * (.azr): its named records and the files it names. The server reads the same
 * file with the engine's own parser (server/app/project.py); this is the
 * little of it that needs no engine.
 *
 * A record is a header line ("dataset gyurky") and indented "key value" lines;
 * "#" starts a comment.
 */

const KINDS = new Set(["dataset", "extrapolation", "normalization", "energy_scale", "target", "beam", "detector"])

/**
 * @typedef {{ kind: string, name: string, line: number, fields: Record<string, string>, lines: Record<string, number> }} AzrRecord
 */

/** Is this a format-3 project? @param {string} text */
export const isFormat3 = (text) => /^format\s*=\s*3\s*$/m.test(text)

/** Every record of the project, in file order. @param {string} text @returns {AzrRecord[]} */
export function azrRecords(text) {
  /** @type {AzrRecord[]} */
  const out = []
  /** @type {AzrRecord | null} */
  let record = null
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\s+#.*$|^#.*$/, "")
    if (!line.trim()) return
    const head = /^([a-z_]+)\s+(\S+)\s*$/.exec(line)
    if (head && KINDS.has(head[1])) {
      record = { kind: head[1], name: head[2], line: i + 1, fields: {}, lines: {} }
      out.push(record)
      return
    }
    const field = /^\s+([A-Za-z_]+)\s+(.*\S)\s*$/.exec(line)
    if (record && field) {
      record.fields[field[1]] ??= field[2]
      record.lines[field[1]] ??= i + 1
    } else if (!/^\s/.test(line)) record = null
  })
  return out
}

/**
 * Every path the project holds. kinds: "output" and "checks" (<config>),
 * "data", "covariance", "grid" (an extrapolation's energies or angles).
 * @param {string} text @returns {{ line: number, kind: string, path: string }[]}
 */
export function azrPaths(text) {
  const out = []
  const lines = text.split("\n")
  const config = lines.findIndex((l) => l.trim() === "<config>")
  if (config >= 0) {
    for (const [offset, kind] of /** @type {[number, string][]} */ ([[2, "output"], [3, "checks"]]))
      out.push({ line: config + offset + 1, kind, path: (lines[config + offset] ?? "").split("#")[0].trim() })
  }
  for (const r of azrRecords(text)) {
    if (r.kind === "dataset") {
      if (r.fields.file) out.push({ line: r.lines.file, kind: "data", path: r.fields.file })
      if (r.fields.covariance) out.push({ line: r.lines.covariance, kind: "covariance", path: r.fields.covariance })
    } else if (r.kind === "extrapolation") {
      for (const key of ["energies", "angles"]) {
        const m = /^file\s+"?([^"\s]+)"?/.exec(r.fields[key] ?? "")
        if (m) out.push({ line: r.lines[key], kind: "grid", path: m[1] })
      }
    }
  }
  return out
}

/**
 * A normalisation field, "<value> fixed|fit [prior <centre> <width>[%]]", or
 * the name of a shared "normalization" record.
 * @param {string | undefined} text @param {AzrRecord[]} records
 */
export function azrNorm(text, records) {
  const shared = records.find((r) => r.kind === "normalization" && r.name === text?.trim())
  const words = (shared ? shared.fields.value : (text ?? "")).split(/\s+/)
  const value = Number(words[0])
  const at = words.indexOf("prior")
  const width = at < 0 ? 0 : words[at + 2].endsWith("%") ? parseFloat(words[at + 2]) : (100 * Number(words[at + 2])) / Math.abs(Number(words[at + 1]))
  return { value, varied: words.includes("fit"), percent: width }
}

/** The site's name for what a data set measures (server/app/project.py). @param {AzrRecord} r */
export function azrObservable(r) {
  const { reaction = "", quantity = "", columns = "" } = r.fields
  if (reaction.includes(" / ")) return "ratio"
  if (reaction.includes(" + ")) return "sum"
  if (quantity === "dsigma_domega") return /theta_cm/.test(columns) ? "differential-cm" : "differential"
  if (["sigma", "sfactor", "sigma_total"].includes(quantity)) return reaction.includes("[total]") ? "total-capture" : "angle-integrated"
  return quantity.replaceAll("_", "-")
}
