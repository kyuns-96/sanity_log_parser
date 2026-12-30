// Columns the hierarchy browser can show. The ids match the server's
// observable comparison metrics (common/area_power/analysis/observations.py OBSERVABLE).
import i18n from '@/lib/i18n'

export type MetricDef = { id: string; label: string; group: string; ratio: boolean; unit: string }

const capital = (value: string) => value.toUpperCase() === value ? value : value[0].toUpperCase() + value.slice(1)
const categories = ['total', 'logic', 'cts', 'sram', 'io', 'others']
const vthGroups: { id: string; label: string }[] = [
  { id: 'vt_slvt_all_pct', label: 'SLVT+SLVT_LLP' },
  { id: 'vt_lvt_all_pct', label: 'LVT+LVT_LLP' },
  { id: 'vt_rvt_all_pct', label: 'RVT+RVT_LLP' },
  { id: 'vt_hvt_all_pct', label: 'HVT+HVT_LLP' },
]
const vth = ['slvt', 'lvt', 'rvt', 'hvt']
const driveGroups: { id: string; label: string }[] = [
  { id: 'drv_sub1x_pct', label: 'sub-1x (<D1)' },
  { id: 'drv_d1_d3_pct', label: 'D1-D3' },
  { id: 'drv_d4_plus_pct', label: 'D4+' },
]
const drives = ['D0P5', 'D0P7', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D10', 'D12', 'D14', 'D16', 'other']
const powerGroups = ['all', 'logic', 'comb', 'seq', 'cts', 'sram', 'io', 'others']
const powerParts = ['total', 'internal', 'switching', 'leakage']

const powerGroupLabel = (group: string) =>
  group === 'all' ? 'Power'
    : group === 'io' ? 'IO power'
    : group === 'sram' ? 'SRAM power'
    : group === 'comb' ? 'Combi power'
    : group === 'seq' ? 'F/F(Seq) power'
    : group === 'cts' ? 'CTS power'
    : `${capital(group)} power`

export const METRIC_CATALOG: MetricDef[] = [
  ...categories.map(group => ({ id: `${group}_area`, label: group === 'total' ? 'Area' : `${group === 'cts' ? 'CTS' : group === 'io' ? 'IO' : group === 'sram' ? 'SRAM' : capital(group)} area`, group: 'Area', ratio: false, unit: '' })),
  { id: 'cts_area_pct', label: 'CTS area', group: 'Area', ratio: true, unit: '%' },
  { id: 'std_util_pct', get label() { return i18n.t('STD Util (전체)') }, group: 'Area', ratio: true, unit: '%' },
  { id: 'std_self_util_pct', get label() { return i18n.t('STD Util (자체)') }, group: 'Area', ratio: true, unit: '%' },
  // Combi vs F/F (CSV v2 + Floorplan-linked)
  { id: 'comb_area', label: 'Combi area (CSV)', group: 'Combi / F/F', ratio: false, unit: '' },
  { id: 'seq_area', label: 'F/F(Seq) area (CSV)', group: 'Combi / F/F', ratio: false, unit: '' },
  { id: 'comb_area_pct', label: 'Combi area %', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'seq_area_pct', label: 'F/F(Seq) area %', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'comb_cells', label: 'Combi cells (CSV)', group: 'Combi / F/F', ratio: false, unit: '' },
  { id: 'seq_cells', label: 'F/F(Seq) cells (CSV)', group: 'Combi / F/F', ratio: false, unit: '' },
  { id: 'fp_comb_area', label: 'Combi area (FP)', group: 'Combi / F/F', ratio: false, unit: '' },
  { id: 'fp_ff_area', label: 'F/F area (FP)', group: 'Combi / F/F', ratio: false, unit: '' },
  { id: 'fp_ff_area_pct', label: 'F/F area % (FP)', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'fp_comb_util_pct', label: 'Combi Util (FP)', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'fp_ff_util_pct', label: 'F/F Util (FP)', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'comb_vt_lvt_all_pct', label: 'Combi LVT+LLP', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'seq_vt_lvt_all_pct', label: 'F/F(Seq) LVT+LLP', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'comb_vt_rvt_all_pct', label: 'Combi RVT+LLP', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'seq_vt_rvt_all_pct', label: 'F/F(Seq) RVT+LLP', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'comb_vt_hvt_all_pct', label: 'Combi HVT+LLP', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'seq_vt_hvt_all_pct', label: 'F/F(Seq) HVT+LLP', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'comb_drv_d4_plus_pct', label: 'Combi D4+', group: 'Combi / F/F', ratio: true, unit: '%' },
  { id: 'seq_drv_d4_plus_pct', label: 'F/F(Seq) D4+', group: 'Combi / F/F', ratio: true, unit: '%' },
  ...vthGroups.map(item => ({ ...item, group: 'Vth', ratio: true, unit: '%' })),
  ...vth.map(name => ({ id: `vt_${name}_pct`, label: name.toUpperCase(), group: 'Vth', ratio: true, unit: '%' })),
  ...vth.map(name => ({ id: `vt_${name}_llp_pct`, label: `${name.toUpperCase()} LLP`, group: 'Vth', ratio: true, unit: '%' })),
  ...driveGroups.map(item => ({ ...item, group: 'Drive', ratio: true, unit: '%' })),
  ...drives.map(name => ({ id: `drv_${name}_pct`, label: name === 'other' ? 'Drive other' : name, group: 'Drive', ratio: true, unit: '%' })),
  ...powerGroups.flatMap(group => powerParts.map(part => ({ id: `pwr_${group}_${part}_mw`, label: `${powerGroupLabel(group)}${part === 'total' ? '' : ` ${part}`}`, group: 'Power', ratio: false, unit: 'mW' }))),
  ...categories.map(group => ({ id: `${group}_cells`, label: `${group === 'cts' ? 'CTS' : group === 'io' ? 'IO' : group === 'sram' ? 'SRAM' : capital(group)} cells`, group: 'Cells', ratio: false, unit: '' })),
]
export const METRIC_GROUPS = ['Area', 'Combi / F/F', 'Vth', 'Power', 'Drive', 'Cells']
export const metricDef = new Map(METRIC_CATALOG.map(metric => [metric.id, metric]))
// Area and total power are always fetched: they decide order, diff markers and status.
export const REQUIRED_METRICS = ['total_area', 'pwr_all_total_mw']
export const DEFAULT_COLUMNS = ['logic_area', 'pwr_all_total_mw']
export const MAX_COLUMNS = 14
export const DEFAULT_MIN_AREA = '50'
export const requestedMetrics = (columns: string[]) => [...new Set([...REQUIRED_METRICS, ...columns])]

const COLUMNS_KEY = 'designAtlas.hierarchy.columns'
const MIN_AREA_KEY = 'designAtlas.hierarchy.minArea'
export const AREA_THRESHOLD = /^(?:\d+(?:\.\d*)?|\.\d+)$/

// Per-viewer display preferences only; the page works without storage.
export function loadColumns(): string[] {
  try {
    const stored = JSON.parse(window.localStorage.getItem(COLUMNS_KEY) || 'null')
    if (Array.isArray(stored)) {
      const valid = METRIC_CATALOG.map(metric => metric.id).filter(id => stored.includes(id)).slice(0, MAX_COLUMNS)
      if (valid.length) return valid
    }
  } catch { /* fall back to defaults */ }
  return DEFAULT_COLUMNS
}
export function saveColumns(columns: string[]) {
  try { window.localStorage.setItem(COLUMNS_KEY, JSON.stringify(columns)) } catch { /* display preference only */ }
}
export function loadMinArea(): string {
  try {
    const stored = window.localStorage.getItem(MIN_AREA_KEY)
    if (stored !== null && (stored === '' || AREA_THRESHOLD.test(stored))) return stored
  } catch { /* fall back to default */ }
  return DEFAULT_MIN_AREA
}
export function saveMinArea(value: string) {
  try { window.localStorage.setItem(MIN_AREA_KEY, value) } catch { /* display preference only */ }
}

// Exact comparison of a decimal value with the threshold (no float rounding).
function scaled(source: string): [bigint, number] | null {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(source.trim())
  if (!match || !(match[2] || match[3])) return null
  const digits = `${match[2] || ''}${match[3] || ''}` || '0'
  const scale = (match[3] || '').length - Number(match[4] || 0)
  return [BigInt(`${match[1]}${digits}`), scale]
}
export function atLeast(value: unknown, threshold: string): boolean | null {
  const left = value == null ? null : scaled(String(value)), right = scaled(threshold)
  if (!left || !right) return null
  // value = digits × 10^-scale; bring both to the larger scale (never a negative power).
  const scale = Math.max(left[1], right[1])
  const lift = ([number, own]: [bigint, number]) => number * 10n ** BigInt(scale - own)
  return lift(left) >= lift(right)
}
