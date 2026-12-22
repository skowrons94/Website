/**
 * The numbers of the laboratory exercises of /learn/exercises
 * (components/pages/exercises-lab.ts), computed at build time like those of
 * lib/exercises.ts. The inputs in LAB are the exercises' own round numbers,
 * except where a source is named.
 */

import { AMU, atomicMass, parseParticle } from "./atlas-core.mjs"
import { exercise2 } from "./exercises.ts"

const HC_KEV_CM = 1.239841984e-7 // h c, keV cm
const ELEMENTARY_CHARGE = 1.602176634e-19

export const LAB = {
  resonance: { Er_keV: 259, omegaGamma_eV: 0.0129, stopping_eVcm2: 2.0e-14, current_A: 100e-6, hours: 1, efficiency: 0.02, counts: 4.0e5 },
  // counts per day in the window of the sum peak: made-up round numbers
  counting: { background: { underground: 2, surface: 2000 }, sigmas: 5, precision: 0.1 },
  deadTime: { m1: 1500, m2: 2000, m12: 3000 },
  doppler: { beta: 0.1, E_keV: 1000, opening_deg: 8, position_mm: 5, distance_cm: 23.5 },
  peelle: { a: 2.0, b: 1.6, stat: 0.05, norm: 0.15 },
} as const

/** Thick-target yield of a narrow resonance: Y = (λ²/2) (m_p + m_t)/m_t ωγ/ε_lab. */
export function resonanceExercise() {
  const r = LAB.resonance
  const n14 = atomicMass(parseParticle("14N"))
  const h1 = atomicMass(parseParticle("1H"))
  const mu = (n14 * h1) / (n14 + h1)
  const lambda2 = HC_KEV_CM ** 2 / (2 * mu * AMU * 1e3 * r.Er_keV)
  const perOmegaGamma = ((lambda2 / 2) * ((h1 + n14) / n14)) / r.stopping_eVcm2
  const yieldPerProton = perOmegaGamma * r.omegaGamma_eV
  const protons = (r.current_A * r.hours * 3600) / ELEMENTARY_CHARGE
  const measuredYield = r.counts / (protons * r.efficiency)
  return {
    lambda2,
    Elab_keV: (r.Er_keV * (h1 + n14)) / n14,
    yieldPerProton,
    protons,
    expected: yieldPerProton * protons * r.efficiency,
    measuredYield,
    measured_eV: measuredYield / perOmegaGamma,
  }
}

/** Days for an excess of n standard deviations over a known background, and for a relative precision with the background measured as long. */
export function countingExercise() {
  const { perDay } = exercise2()
  const s = perDay[perDay.length - 1].rate
  const { background, sigmas, precision } = LAB.counting
  const days = (b: number) => ({ discovery: (sigmas ** 2 * b) / s ** 2, precision: (s + 2 * b) / (precision * s) ** 2 })
  return { s, underground: days(background.underground), surface: days(background.surface) }
}

/** The two-source method, non-paralysable model, no background. */
export function deadTimeExercise() {
  const { m1, m2, m12 } = LAB.deadTime
  const x = m1 * m2
  const y = m1 * m2 * m12
  const z = (y * (m1 + m2 - m12)) / x ** 2
  const tau = (x / y) * (1 - Math.sqrt(1 - z))
  const approx = (m1 + m2 - m12) / (2 * m1 * m2)
  const n = (m: number) => m / (1 - m * tau)
  return { tau, approx, n1: n(m1), n2: n(m2), n12: n(m12), lost: m12 * tau }
}

/** Doppler shift and broadening at 90° of a γ ray from a moving nucleus. */
export function dopplerExercise() {
  const { beta, E_keV, opening_deg, position_mm, distance_cm } = LAB.doppler
  const energy = E_keV * Math.sqrt(1 - beta ** 2)
  const crystal = (opening_deg * Math.PI) / 180
  const tracked = position_mm / 10 / distance_cm
  // dE/dθ at 90°: E β
  return { energy, tracked_deg: (tracked * 180) / Math.PI, wide: energy * beta * crystal, narrow: energy * beta * tracked }
}

/** Two results with a common normalization uncertainty, combined the wrong way and the right way. */
export function peelleExercise() {
  const { a, b, stat, norm } = LAB.peelle
  const vaa = (stat * a) ** 2 + (norm * a) ** 2
  const vbb = (stat * b) ** 2 + (norm * b) ** 2
  const vab = norm ** 2 * a * b
  const d = vaa + vbb - 2 * vab
  const wa = (vbb - vab) / d
  const wb = (vaa - vab) / d
  const pa = 1 / (stat * a) ** 2
  const pb = 1 / (stat * b) ** 2
  const best = (pa * a + pb * b) / (pa + pb)
  return { vaa, vbb, vab, wa, wb, wrong: wa * a + wb * b, best, bestStat: 1 / Math.sqrt(pa + pb), bestNorm: norm * best }
}
