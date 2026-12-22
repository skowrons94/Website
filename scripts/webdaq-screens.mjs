#!/usr/bin/env node
/**
 * Screenshots of the WebDAQ demo for the companion page (/software/webdaq).
 *
 *   node scripts/webdaq-screens.mjs [--base http://localhost:4000/webdaq-demo/] [--only tuning,rois]
 *   node scripts/webdaq-screens.mjs --check      # only check the image budget
 *
 * It opens the built demo (serve it first: `make demo && npx serve public -l 4000`),
 * prepares a run with simulated detectors, takes one screenshot per capability
 * of content/webdaq.yaml, and writes public/images/webdaq/screen-<id>.avif and
 * .webp at 960 × 600. The page shows a screenshot as soon as both files exist,
 * and its drawing until then, so this script is optional and never part of the
 * build.
 *
 * Budget (design §6.4): every image ≤ 60 kB, and the images a visitor loads
 * (one format each) ≤ 520 kB in total (thirteen screenshots). The quality is lowered step by step
 * until a screenshot fits; the script fails if it cannot.
 *
 * Playwright is not a dependency of the site. It is taken from webdaq-demo's
 * own node_modules (where the demo's end-to-end tests install it), or from
 * $PLAYWRIGHT_DIR; the browser from $PW_CHROMIUM if set. sharp comes with Next.
 *
 * The demo's controls are found by role and accessible name, like its tour
 * (webdaq-demo/tour/targets.ts). If the demo exposes
 * `window.__webdaqDemo.prepareScreens()`, that is used instead of clicking.
 */

import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const OUT = path.join(ROOT, "public", "images", "webdaq")
const MAX_FILE = 60 * 1024
// Thirteen screenshots (twelve capabilities and the highlight), and the hero.
const MAX_TOTAL = 520 * 1024
const W = 960
const H = 600

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const BASE = opt("base", "http://localhost:4000/webdaq-demo/").replace(/\/?$/, "/")
const ONLY = opt("only", "")
  .split(",")
  .filter(Boolean)

/** One screenshot per capability id (content/webdaq.yaml); `route` is relative to the demo. */
const SHOTS = [
  // During a run (started once, before the first of these)…
  { id: "hero", route: "dashboard/?tab=overview", running: true, hero: true },
  { id: "acquisition", route: "dashboard/?tab=overview", running: true },
  // The ROI counts against the beam charge, on the Overview below the readings.
  { id: "yield", route: "dashboard/?tab=overview", running: true, scrollTo: /^6792 keV$/, below: 150 },
  { id: "rois", route: "dashboard/?tab=histograms", running: true },
  { id: "monitoring", route: "dashboard/?tab=runstats", running: true },
  // WebDAQ 7: the page opens on the drawing of the demo's simulated vacuum (the page's highlight).
  { id: "slowcontrol", route: "slow-control/", running: true },
  // With the trace on (waveforms are switched on before the run starts).
  { id: "tuning", route: "tuner/", running: true, scrollTo: /^Waveform$/, below: 110, settle: 5000 },
  // …then the run is stopped, so the Logbook, the exports and the analysis have a finished run.
  { id: "boards", route: "board/", running: false },
  { id: "bookkeeping", route: "logbook/", running: false },
  { id: "watching", route: "alerts/", running: false },
  { id: "fair", route: "logbook/?tab=runs", running: false },
  { id: "people", route: "settings/?view=users", running: false },
  { id: "system", route: "system/", running: false },
  // The example workflow run on the finished run, so the results panel has its charts.
  { id: "analysis", route: "analysis/", running: false, convert: true, click: /^Run (workflow|pipeline)$/, settle: 6000 },
]

/* -- image budget ------------------------------------------------------------ */

function budget() {
  if (!fs.existsSync(OUT)) return true
  const files = fs.readdirSync(OUT).filter((f) => /\.(avif|webp|png|jpe?g)$/.test(f))
  let ok = true
  for (const f of files) {
    const size = fs.statSync(path.join(OUT, f)).size
    if (size > MAX_FILE) {
      console.error(`over budget: ${f} is ${(size / 1024).toFixed(1)} kB (max 60 kB)`)
      ok = false
    }
  }
  // What a visitor loads: one format (the larger, to be safe) of each image,
  // and of the hero only the large variant.
  const stems = new Map()
  for (const f of files) {
    const stem = f.replace(/\.[^.]+$/, "")
    if (/^dashboard-800$/.test(stem)) continue
    stems.set(stem, Math.max(stems.get(stem) ?? 0, fs.statSync(path.join(OUT, f)).size))
  }
  const total = [...stems.values()].reduce((a, b) => a + b, 0)
  console.log(`webdaq images: ${files.length} files; a visitor loads at most ${(total / 1024).toFixed(1)} kB (max 520 kB)`)
  if (total > MAX_TOTAL) ok = false
  return ok
}

if (args.includes("--check")) process.exit(budget() ? 0 : 1)

/* -- browser ------------------------------------------------------------------- */

function loadPlaywright() {
  const dirs = [process.env.PLAYWRIGHT_DIR, path.join(ROOT, "webdaq-demo"), ROOT].filter(Boolean)
  for (const dir of dirs) {
    const req = createRequire(path.join(dir, "package.json"))
    for (const name of ["playwright", "@playwright/test", "playwright-core"]) {
      try {
        return req(name)
      } catch {
        /* next */
      }
    }
  }
  console.error("Playwright not found: run `npm ci` in webdaq-demo/, or set PLAYWRIGHT_DIR to a folder whose node_modules has it.")
  process.exit(2)
}

async function clickFirst(page, role, name) {
  const target = page.getByRole(role, { name }).first()
  if ((await target.count()) === 0) return false
  await target.click()
  return true
}

/** The demo's own request and control calls (shim/transport.ts), as its tour uses them. */
const demoCall = (page, fn, arg) => page.evaluate(fn, arg)
const req = (page, method, p, body = null) =>
  demoCall(page, (a) => window.__webdaqDemo.request({ method: a.method, path: a.p, query: {}, body: a.body }), { method, p, body })

/**
 * The start page, then a board as the tour's "Find the board" adds it: germanium
 * detectors on the ¹⁴N(p,γ)¹⁵O beam, so beam current and charge show as well.
 */
async function prepare(page) {
  await page.goto(new URL("?seed=1234", BASE).href, { waitUntil: "networkidle" })
  const hook = await page.evaluate(async () => {
    const demo = window.__webdaqDemo
    if (demo && typeof demo.prepareScreens === "function") {
      await demo.prepareScreens()
      return true
    }
    return false
  })
  if (hook) return
  await clickFirst(page, "button", /^Open WebDAQ$/)
  await page.waitForURL("**/dashboard/**")
  await demoCall(page, () => window.__webdaqDemo.control({ type: "scenario", scenario: { detectors: "hpge", source: "n14pg", distance_cm: 10 } }))
  await req(page, "POST", "/digitizer/scan", { optical: { enabled: true, links: 1, nodes: 1 } })
  await page.waitForTimeout(600)
  await req(page, "POST", "/experiment/add_board", { id: "0", vme: "0", link_type: "Optical", link_num: "0", dpp: "DPP-PHA" })
  await page.waitForLoadState("networkidle")
}

async function startRun(page) {
  await page.goto(new URL("dashboard/", BASE).href, { waitUntil: "networkidle" })
  await req(page, "POST", "/waveforms/activate/0")
  if (await clickFirst(page, "button", /^Start run$/)) {
    // The region of interest of the tour's step 7, on the 6.79 MeV line of ¹⁴N(p,γ)¹⁵O.
    const cfg = await req(page, "GET", "/histograms/config")
    const h = cfg?.data?.histograms?.[0]
    if (h) await req(page, "POST", `/histograms/config/histograms/${h.id}/rois`, { name: "6792 keV", low: 6777, high: 6807 })
    // The Overview's ROI table plots the counts against the charge (overview/roi-cards.tsx
    // keeps that choice in the browser under 'roi-plot'); show it for the screenshots.
    await page.evaluate(() => {
      try { window.localStorage.setItem("roi-plot", JSON.stringify({ show: true, keys: [] })) } catch { /* no storage */ }
    })
    // Simulated data long enough for the spectra and rates, and for four of the
    // ROI history's 10 s samples, so the Overview shows the yield and its line.
    await page.waitForTimeout(42000)
  }
}

/** The hero of the page: 1440 × 900 and 800 × 500, as components/pages/webdaq.tsx asks. */
async function encodeHero(sharp, png) {
  const written = []
  for (const w of [1440, 800]) {
    const img = sharp(png).resize(w, Math.round((w * 900) / 1440), { fit: "cover", position: "top" })
    for (const [ext, start, step, make] of [
      ["avif", 55, 5, (q) => img.clone().avif({ quality: q, effort: 9 })],
      ["webp", 80, 6, (q) => img.clone().webp({ quality: q, effort: 6 })],
    ]) {
      let q = start
      let buf = await make(q).toBuffer()
      while (buf.length > MAX_FILE && q > 20) {
        q -= step
        buf = await make(q).toBuffer()
      }
      if (buf.length > MAX_FILE) throw new Error(`dashboard-${w}.${ext}: ${(buf.length / 1024).toFixed(1)} kB even at quality ${q}`)
      fs.writeFileSync(path.join(OUT, `dashboard-${w}.${ext}`), buf)
      written.push(`${w} ${ext} q${q} ${(buf.length / 1024).toFixed(1)} kB`)
    }
  }
  return written.join(", ")
}

async function encode(sharp, png, id) {
  const img = sharp(png).resize(W, H, { fit: "cover", position: "top" })
  const written = []
  for (const [ext, start, step, make] of [
    ["avif", 55, 5, (q) => img.clone().avif({ quality: q, effort: 9 })],
    ["webp", 80, 6, (q) => img.clone().webp({ quality: q, effort: 6 })],
  ]) {
    let q = start
    let buf = await make(q).toBuffer()
    while (buf.length > MAX_FILE && q > 20) {
      q -= step
      buf = await make(q).toBuffer()
    }
    if (buf.length > MAX_FILE) throw new Error(`${id}.${ext}: ${(buf.length / 1024).toFixed(1)} kB even at quality ${q}`)
    fs.writeFileSync(path.join(OUT, `screen-${id}.${ext}`), buf)
    written.push(`${ext} q${q} ${(buf.length / 1024).toFixed(1)} kB`)
  }
  return written.join(", ")
}

async function main() {
  const { chromium } = loadPlaywright()
  const sharp = createRequire(path.join(ROOT, "package.json"))("sharp")
  fs.mkdirSync(OUT, { recursive: true })

  const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {})
  // Light theme, desktop size, the device-pixel ratio of a laptop: the
  // screenshot is shown at about 480 px wide, so 960 px stays sharp.
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce" })
  const page = await context.newPage()

  await prepare(page)
  let running = false
  let failed = 0
  for (const shot of SHOTS) {
    if (ONLY.length && !ONLY.includes(shot.id)) continue
    try {
      if (shot.running && !running) {
        await startRun(page)
        running = true
      } else if (!shot.running && running) {
        // As the tour's stopRun (webdaq-demo/tour/index.ts).
        for (const p of ["/experiment/stop_run"]) await req(page, "POST", p)
        running = false
        await page.waitForTimeout(1500)
      }
      await page.goto(new URL(shot.route, BASE).href, { waitUntil: "networkidle" })
      if (shot.convert) {
        // The analysis reads ROOT files: convert the finished run first (the Runs tab
        // of the page does the same), and wait for the simulated converter.
        await req(page, "POST", "/analysis/conversions", { runs: [1] })
        for (let i = 0; i < 30; i++) {
          const c = await req(page, "GET", "/analysis/conversions")
          if (!["queued", "running"].includes(c?.data?.state)) break
          await page.waitForTimeout(1000)
        }
        await page.reload({ waitUntil: "networkidle" })
      }
      if (shot.click) await clickFirst(page, "button", shot.click)
      if (shot.scrollTo) {
        // The panel's heading near the top of the window, the rest of the panel below it.
        const heading = page.getByText(shot.scrollTo).first()
        await heading.waitFor({ timeout: 15000 })
        await heading.evaluate((el, below) => window.scrollBy(0, el.getBoundingClientRect().top - below), shot.below ?? 92)
      }
      await page.waitForTimeout(shot.settle ?? 1500)
      const png = await page.screenshot({ type: "png" })
      if (shot.hero) console.log(`hero: ${await encodeHero(sharp, png)}`)
      else console.log(`${shot.id}: ${await encode(sharp, png, shot.id)}`)
    } catch (e) {
      failed++
      console.warn(`${shot.id}: skipped (${e.message})`)
    }
  }
  await browser.close()
  const ok = budget()
  if (failed) console.warn(`${failed} screenshot(s) skipped; the page keeps its drawings for those.`)
  process.exit(ok ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
