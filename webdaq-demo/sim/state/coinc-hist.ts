/**
 * services/histogram_config.sync_coincidences (WebDAQ 7.1): one dashboard histogram per
 * spectrum the enabled gates make, for the Coincidences tab of Histograms, with ROIs of
 * their own. A module apart, so that the dashboard configuration can list them without
 * the coincidence model (shim/handlers/hardware.ts, a lazy chunk).
 */
import type { CoincConfig } from '@webdaq/lib/api'
import type { HistogramConfig } from '@webdaq/lib/histogram-config'
import { normaliseHistogram, type Daq } from './daq'

/** The server starts with no gate; the demo shows one between its two detectors. */
export function defaultCoinc(): CoincConfig {
  return {
    version: 1, latency_ms: 2000, offsets_ns: {}, raw_data: true, coincidence_file: false,
    gates: [{
      id: 'demogate', name: 'Detector A gated by detector B (demo)', enabled: true,
      channels: [{ board: '0', channel: 0 }], partners: [{ board: '0', channel: 1 }],
      mode: 'coincidence', window_ns: 100, min_partners: 1, dt_range_ns: 1000,
      matrix: true, sum: true, sum_partners: 'all', sum_max_kev: 4096, sum_bin_kev: 2,
      channel_energy: null, partner_energy: null, sum_energy: null, match_kev: null, write: false,
    }],
  }
}

export function syncCoincidences(d: Daq): void {
  // Nothing to list before the simulated board is there.
  if (!d.boards.length) return
  const cfg: CoincConfig = d.ext.hardware?.coinc?.config ?? defaultCoinc()
  const wanted = new Map<string, Pick<HistogramConfig, 'boardId' | 'channel' | 'label'> & { coinc: { gate: string; sum: boolean; active: boolean } }>()
  for (const g of cfg.gates) {
    if (!g.enabled || !g.channels.length) continue
    const name = g.name || 'Gate'
    const keys = (x: typeof g.channels) => x.map(c => `${c.board}:${c.channel}`).sort().join(' ')
    const coincidence = g.mode === 'coincidence'
    const sumOfDetectors = coincidence && g.min_partners === 0 && keys(g.channels) === keys(g.partners)
    if (!sumOfDetectors) {
      for (const c of g.channels) {
        wanted.set(`coinc_${g.id}_${c.board}_${c.channel}`, { boardId: c.board, channel: c.channel,
          label: `${name}: Board ${c.board} - Channel ${c.channel}`, coinc: { gate: g.id, sum: false, active: true } })
      }
    }
    if (coincidence && g.sum) {
      wanted.set(`coinc_${g.id}_sum`, { boardId: g.channels[0].board, channel: g.channels[0].channel,
        label: `${name}: sum`, coinc: { gate: g.id, sum: true, active: true } })
    }
  }
  const H = d.hist
  H.histograms = H.histograms.filter(h => !h.coinc || wanted.has(h.id) || h.rois.length)
  for (const h of H.histograms) if (h.coinc && !wanted.has(h.id)) h.coinc.active = false
  for (const [id, want] of wanted) {
    const h = H.histograms.find(x => x.id === id)
    if (h) Object.assign(h, want)
    else H.histograms.push(normaliseHistogram({ id, ...want }, H.histograms.length, () => d.newId('hist_')))
  }
}
