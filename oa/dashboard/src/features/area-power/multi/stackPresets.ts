import i18n from '@/lib/i18n'

export type StackPresetKind = 'ratio' | 'amount'
export type ChartViewMode = 'both' | 'line' | 'stack'
export type StackScaleMode = 'primary' | 'secondary'

export interface StackCardOption {
  scale_mode: StackScaleMode
  disabled_ids: string[]
}

export interface StackSegmentDef {
  id: string
  metricId: string
  label: string
  color: string
  /** Always surface this critical metric's value even when its bar segment is too thin for an inner label. */
  alwaysShowValue?: boolean
}

export interface StackPresetDef {
  id: string
  readonly chipLabel: string
  readonly title: string
  kind: StackPresetKind
  unit: string
  areaMetric?: boolean
  segments: StackSegmentDef[]
}

// Segment order is bottom-to-top in each stacked bar so high-speed / high-leakage
// or primary items anchor on the Y=0 baseline for easier version-to-version tracking.
// SLVT is intentionally excluded from Vth presets for designs without SLVT cells.
export const STACK_PRESETS: StackPresetDef[] = [
  {
    id: 'vth_all',
    get chipLabel() { return i18n.t('Vth (LVT·RVT·HVT)') },
    get title() { return i18n.t('Vth 구성 (LVT·RVT·HVT + LLP)') },
    kind: 'ratio',
    unit: '%',
    segments: [
      { id: 'vt_lvt_all_pct', metricId: 'vt_lvt_all_pct', label: 'LVT+LLP', color: '#ea580c', alwaysShowValue: true },
      { id: 'vt_rvt_all_pct', metricId: 'vt_rvt_all_pct', label: 'RVT+LLP', color: '#2563eb' },
      { id: 'vt_hvt_all_pct', metricId: 'vt_hvt_all_pct', label: 'HVT+LLP', color: '#0d9488' },
    ],
  },
  {
    id: 'vth_detail',
    get chipLabel() { return i18n.t('Vth 세부 (기본·LLP)') },
    get title() { return i18n.t('Vth 세부 구성 (기본 · LLP)') },
    kind: 'ratio',
    unit: '%',
    segments: [
      { id: 'vt_lvt_pct', metricId: 'vt_lvt_pct', label: 'LVT', color: '#dc2626', alwaysShowValue: true },
      { id: 'vt_lvt_llp_pct', metricId: 'vt_lvt_llp_pct', label: 'LVT LLP', color: '#f97316', alwaysShowValue: true },
      { id: 'vt_rvt_pct', metricId: 'vt_rvt_pct', label: 'RVT', color: '#1d4ed8' },
      { id: 'vt_rvt_llp_pct', metricId: 'vt_rvt_llp_pct', label: 'RVT LLP', color: '#3b82f6' },
      { id: 'vt_hvt_pct', metricId: 'vt_hvt_pct', label: 'HVT', color: '#0f766e' },
      { id: 'vt_hvt_llp_pct', metricId: 'vt_hvt_llp_pct', label: 'HVT LLP', color: '#14b8a6' },
    ],
  },
  {
    id: 'vth_comb',
    get chipLabel() { return i18n.t('Combi Vth') },
    get title() { return i18n.t('Combi Vth 구성') },
    kind: 'ratio',
    unit: '%',
    segments: [
      { id: 'comb_vt_lvt_all_pct', metricId: 'comb_vt_lvt_all_pct', label: 'LVT+LLP', color: '#ea580c', alwaysShowValue: true },
      { id: 'comb_vt_rvt_all_pct', metricId: 'comb_vt_rvt_all_pct', label: 'RVT+LLP', color: '#2563eb' },
      { id: 'comb_vt_hvt_all_pct', metricId: 'comb_vt_hvt_all_pct', label: 'HVT+LLP', color: '#0d9488' },
    ],
  },
  {
    id: 'vth_seq',
    get chipLabel() { return i18n.t('F/F Vth') },
    get title() { return i18n.t('F/F(Seq) Vth 구성') },
    kind: 'ratio',
    unit: '%',
    segments: [
      { id: 'seq_vt_lvt_all_pct', metricId: 'seq_vt_lvt_all_pct', label: 'LVT+LLP', color: '#ea580c', alwaysShowValue: true },
      { id: 'seq_vt_rvt_all_pct', metricId: 'seq_vt_rvt_all_pct', label: 'RVT+LLP', color: '#2563eb' },
      { id: 'seq_vt_hvt_all_pct', metricId: 'seq_vt_hvt_all_pct', label: 'HVT+LLP', color: '#0d9488' },
    ],
  },
  {
    id: 'power_parts',
    get chipLabel() { return i18n.t('Power 성분') },
    get title() { return i18n.t('Power 성분 구성') },
    kind: 'amount',
    unit: 'mW',
    segments: [
      { id: 'pwr_all_leakage_mw', metricId: 'pwr_all_leakage_mw', label: 'Leakage', color: '#e11d48' },
      { id: 'pwr_all_switching_mw', metricId: 'pwr_all_switching_mw', label: 'Switching', color: '#2563eb' },
      { id: 'pwr_all_internal_mw', metricId: 'pwr_all_internal_mw', label: 'Internal', color: '#0d9488' },
    ],
  },
  {
    id: 'power_groups',
    get chipLabel() { return i18n.t('Power 그룹') },
    get title() { return i18n.t('Power 그룹 구성') },
    kind: 'amount',
    unit: 'mW',
    segments: [
      { id: 'pwr_logic_total_mw', metricId: 'pwr_logic_total_mw', label: 'Logic', color: '#2563eb' },
      { id: 'pwr_sram_total_mw', metricId: 'pwr_sram_total_mw', label: 'SRAM', color: '#7c3aed' },
      { id: 'pwr_io_total_mw', metricId: 'pwr_io_total_mw', label: 'IO', color: '#d97706' },
      { id: 'pwr_others_total_mw', metricId: 'pwr_others_total_mw', label: 'Others', color: '#64748b' },
    ],
  },
  {
    id: 'power_logic_split',
    get chipLabel() { return i18n.t('Logic Power') },
    get title() { return i18n.t('Logic Power 구성 (Combi · F/F · CTS)') },
    kind: 'amount',
    unit: 'mW',
    segments: [
      { id: 'pwr_comb_total_mw', metricId: 'pwr_comb_total_mw', label: 'Combi', color: '#2563eb' },
      { id: 'pwr_seq_total_mw', metricId: 'pwr_seq_total_mw', label: 'F/F(Seq)', color: '#7c3aed' },
      { id: 'pwr_cts_total_mw', metricId: 'pwr_cts_total_mw', label: 'CTS', color: '#0d9488' },
    ],
  },
  {
    id: 'area_groups',
    get chipLabel() { return i18n.t('Area 구성') },
    get title() { return i18n.t('Area 구성') },
    kind: 'amount',
    unit: '',
    areaMetric: true,
    segments: [
      { id: 'logic_area', metricId: 'logic_area', label: 'Logic', color: '#2563eb' },
      { id: 'sram_area', metricId: 'sram_area', label: 'SRAM', color: '#7c3aed' },
      { id: 'io_area', metricId: 'io_area', label: 'IO', color: '#d97706' },
      { id: 'others_area', metricId: 'others_area', label: 'Others', color: '#64748b' },
    ],
  },
  {
    id: 'drive_groups',
    get chipLabel() { return i18n.t('Drive 구성') },
    get title() { return i18n.t('Drive Strength 구성') },
    kind: 'ratio',
    unit: '%',
    segments: [
      { id: 'drv_d4_plus_pct', metricId: 'drv_d4_plus_pct', label: 'D4+', color: '#ea580c', alwaysShowValue: true },
      { id: 'drv_d1_d3_pct', metricId: 'drv_d1_d3_pct', label: 'D1-D3', color: '#2563eb' },
      { id: 'drv_sub1x_pct', metricId: 'drv_sub1x_pct', label: 'sub-1x (<D1)', color: '#0d9488' },
    ],
  },
]

export const STACK_PRESET_MAP = new Map(STACK_PRESETS.map(p => [p.id, p]))
export const DEFAULT_STACK_PRESETS = ['vth_all']
export const MAX_ACTIVE_STACK_PRESETS = 4

const STACK_PRESETS_KEY = 'designAtlas.multiCompare.stackPresets'
const CHART_VIEW_MODE_KEY = 'designAtlas.multiCompare.chartViewMode'

export function stackMetricIds(presetIds: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of presetIds) {
    const preset = STACK_PRESET_MAP.get(id)
    if (!preset) continue
    for (const seg of preset.segments) {
      if (!seen.has(seg.metricId)) {
        seen.add(seg.metricId)
        out.push(seg.metricId)
      }
    }
  }
  return out
}

export function loadActiveStackPresets(): string[] {
  try {
    const stored = JSON.parse(window.localStorage.getItem(STACK_PRESETS_KEY) || 'null')
    if (Array.isArray(stored)) {
      return stored
        .filter((id): id is string => typeof id === 'string' && STACK_PRESET_MAP.has(id))
        .slice(0, MAX_ACTIVE_STACK_PRESETS)
    }
  } catch { /* fall back to defaults */ }
  return DEFAULT_STACK_PRESETS
}

export function saveActiveStackPresets(ids: string[]) {
  try {
    window.localStorage.setItem(STACK_PRESETS_KEY, JSON.stringify(ids))
  } catch { /* display preference only */ }
}

export function loadChartViewMode(): ChartViewMode {
  try {
    const stored = window.localStorage.getItem(CHART_VIEW_MODE_KEY)
    if (stored === 'both' || stored === 'line' || stored === 'stack') return stored
  } catch { /* fall back to default */ }
  return 'both'
}

export function saveChartViewMode(mode: ChartViewMode) {
  try {
    window.localStorage.setItem(CHART_VIEW_MODE_KEY, mode)
  } catch { /* display preference only */ }
}
