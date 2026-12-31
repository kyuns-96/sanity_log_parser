/**
 * Canonical Timing unit helpers.
 *
 * Internal DB summaries, Specs, and `DATIM1`/`DATIM2` binary packs store picosecond
 * values (0.1 ps = 0.0001 ns fixed-point resolution) for lossless backward compatibility.
 * All Timing UI surfaces display and accept nanoseconds (`ns`).
 */

export const SLACK_HISTOGRAM_LABELS_NS: readonly string[] = [
  '0..-0.01ns',
  '-0.01..-0.025ns',
  '-0.025..-0.05ns',
  '-0.05..-0.1ns',
  '-0.1..-0.25ns',
  '<-0.25ns',
]

export function psToNs(ps: number): number {
  if (!Number.isFinite(ps)) return 0
  const ns = Math.round(ps * 10) / 10000
  return Object.is(ns, -0) ? 0 : ns
}

export function nsToPs(ns: number): number {
  if (!Number.isFinite(ns)) return 0
  const ps = Math.round(ns * 1_000_000) / 1000
  return Object.is(ps, -0) ? 0 : ps
}

export interface FormatNsOptions {
  /** Minimum fractional digits to keep (default: 3 -> 0.001 ns = 1 ps). */
  minDigits?: number
  /** Maximum fractional digits to keep (default: 4 -> 0.0001 ns = 0.1 ps). */
  maxDigits?: number
  /** Prefix positive values with `+`. */
  showPlus?: boolean
  /** Append `ns` unit (default: true). */
  unit?: boolean
  /** Space between number and `ns` (default: true). */
  space?: boolean
  /** Preserve a 4th digit for small non-zero values (< 0.0005 ns) even when maxDigits === 3. */
  preserveSubPs?: boolean
}

export function formatNsValue(valNs: number | null | undefined, opts: FormatNsOptions = {}): string {
  if (valNs === null || valNs === undefined || !Number.isFinite(valNs)) return '—'
  const minDigits = opts.minDigits ?? 3
  let maxDigits = Math.max(minDigits, opts.maxDigits ?? 4)
  const preserveSubPs = opts.preserveSubPs ?? true
  if (preserveSubPs && maxDigits < 4 && valNs !== 0 && Math.abs(valNs) < 0.0005) {
    maxDigits = 4
  }
  const threshold = 0.5 * Math.pow(10, -maxDigits)
  const clean = Math.abs(valNs) < threshold ? 0 : valNs
  let text = clean.toFixed(maxDigits)
  if (maxDigits > minDigits && text.includes('.')) {
    const dot = text.indexOf('.')
    let end = text.length
    while (end > dot + 1 + minDigits && text[end - 1] === '0') {
      end--
    }
    text = text.slice(0, end)
  }
  if (text === '-0' || /^-0\.0+$/.test(text)) {
    text = text.slice(1)
  }
  const sign = opts.showPlus && clean > 0 ? '+' : ''
  const withUnit = opts.unit ?? true
  if (!withUnit) return `${sign}${text}`
  const sep = opts.space === false ? '' : ' '
  return `${sign}${text}${sep}ns`
}

export function formatPsAsNs(valPs: number | null | undefined, opts: FormatNsOptions = {}): string {
  if (valPs === null || valPs === undefined || !Number.isFinite(valPs)) return '—'
  return formatNsValue(psToNs(valPs), opts)
}

export function formatPsAsNsCompact(
  valPs: number | null | undefined,
  opts: Omit<FormatNsOptions, 'minDigits' | 'maxDigits'> = {},
): string {
  return formatPsAsNs(valPs, {
    minDigits: 3,
    maxDigits: 3,
    preserveSubPs: true,
    ...opts,
  })
}

export function normalizeHistogramLabelsToNs(labels?: readonly string[] | null): string[] {
  if (!labels || labels.length !== SLACK_HISTOGRAM_LABELS_NS.length) {
    return [...SLACK_HISTOGRAM_LABELS_NS]
  }
  if (labels.some(l => String(l).toLowerCase().includes('ps'))) {
    return [...SLACK_HISTOGRAM_LABELS_NS]
  }
  return [...labels]
}
