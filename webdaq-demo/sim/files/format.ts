// Python's number and time formatting, as the WebDAQ server writes its files.

const pad = (n: number, w = 2) => String(Math.trunc(n)).padStart(w, '0')

/** Python f'{x:.{p}e}': mantissa with p decimals, exponent with sign and at least 2 digits. */
export function pyExp(x: number, p: number): string {
  if (!Number.isFinite(x)) return x > 0 ? 'inf' : x < 0 ? '-inf' : 'nan'
  const [m, e] = x.toExponential(p).split('e')
  const n = Number(e)
  return `${m}e${n < 0 ? '-' : '+'}${String(Math.abs(n)).padStart(2, '0')}`
}

/** Python f'{x:.{p}g}' (trailing zeros removed, exponent form outside [1e-4, 1e{p}). */
export function pyG(x: number, p = 6): string {
  if (!Number.isFinite(x)) return x > 0 ? 'inf' : x < 0 ? '-inf' : 'nan'
  if (x === 0) return Object.is(x, -0) ? '-0' : '0'
  const exp = Math.floor(Math.log10(Math.abs(Number(x.toPrecision(p)))))
  if (exp < -4 || exp >= p) {
    const [m, e] = x.toExponential(p - 1).split('e')
    const mm = m.includes('.') ? m.replace(/0+$/, '').replace(/\.$/, '') : m
    const n = Number(e)
    return `${mm}e${n < 0 ? '-' : '+'}${String(Math.abs(n)).padStart(2, '0')}`
  }
  const s = x.toFixed(Math.max(0, p - 1 - exp))
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s
}

/** datetime.strftime('%Y-%m-%d %H:%M:%S.%f'), local time. */
export function pyStamp(ms: number): string {
  const t = new Date(ms)
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}.${pad(t.getMilliseconds(), 3)}000`
}

/** datetime.isoformat(timespec='seconds'), local time. */
export function pyIsoSeconds(ms: number): string {
  const t = new Date(ms)
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`
}

/**
 * json.dump(obj, indent=n): Python's separators (', ' inside, ': ' after keys)
 * match JSON.stringify with an indent, except for empty containers, which are the
 * same too; non-ASCII stays as is (ensure_ascii=False in run_metadata_snapshot).
 */
export const pyJson = (obj: unknown, indent: number) => JSON.stringify(obj, null, indent)

export const utf8 = (s: string) => new TextEncoder().encode(s)

const offset = (minutes: number) => {
  const a = Math.abs(minutes)
  return `${minutes < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`
}
const NAIVE = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?$/

/** A run's naive local time stamp (isoNaive) as wall-clock ms, ignoring the zone (Python's naive subtraction). */
export function naiveMs(naive: string | null | undefined): number | null {
  const m = naive ? NAIVE.exec(naive) : null
  if (!m) return null
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + Math.floor(Number((m[7] ?? '').padEnd(6, '0')) / 1000)
}

/**
 * utils/times.local_iso: a stored local wall-clock time with the offset in force
 * on that date, as datetime.isoformat() writes it (microseconds only when not 0).
 */
export function localIso(naive: string | null | undefined): string | null {
  if (!naive) return null
  const m = NAIVE.exec(naive)
  if (!m) return naive
  const frac = (m[7] ?? '').padEnd(6, '0')
  const at = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], Math.floor(Number(frac) / 1000))
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${Number(frac) ? '.' + frac : ''}${offset(-at.getTimezoneOffset())}`
}

/** datetime.now().astimezone().isoformat() for an epoch time in ms. */
export function localIsoMs(ms: number): string {
  const t = new Date(ms)
  const frac = t.getMilliseconds() ? `.${pad(t.getMilliseconds(), 3)}000` : ''
  return `${pyIsoSeconds(ms)}${frac}${offset(-t.getTimezoneOffset())}`
}
