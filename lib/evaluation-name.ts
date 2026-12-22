/**
 * How an evaluation is called, from its id: the compound nucleus, and what
 * tells it from another evaluation of the same nucleus.
 * "13N" → ¹³N; "13N-LUNA2023" → ¹³N (LUNA 2023).
 */

const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹"

/** `14N` → `¹⁴N`. */
export const nuclideText = (code: string) => code.replace(/^\d+/, (m) => m.replace(/\d/g, (d) => SUP[Number(d)]))

export function splitEvaluationId(id: string): { nucleus: string; variant: string | null } {
  const [nucleus, ...rest] = id.split("-")
  return { nucleus, variant: rest.length ? rest.join(" ").replace(/([A-Za-z])(\d{4})\b/g, "$1 $2") : null }
}

/** The compound nucleus alone: ¹³N. */
export const evaluationNucleus = (id: string) => nuclideText(splitEvaluationId(id).nucleus)

/** The whole name: ¹³N, ¹³N (LUNA 2023). */
export function evaluationName(id: string): string {
  const { variant } = splitEvaluationId(id)
  return variant ? `${evaluationNucleus(id)} (${variant})` : evaluationNucleus(id)
}
