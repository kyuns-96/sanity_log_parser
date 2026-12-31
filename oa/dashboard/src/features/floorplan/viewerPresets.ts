/**
 * Floorplan Viewer Preset Engine (Single View & Window Tabset).
 *
 * Pure-viewing presets decoupled from checklists/review:
 *  - Captures one active viewer configuration (`single`) or a multi-tab Window workspace (`tabset`).
 *  - Supports personal and admin-shared scopes (shared strips project-specific instance paths,
 *    selections, camera, and CTS clock/bound IDs & names).
 *  - Re-binds Instance layers (pattern -> exact -> suffix) and CTS clock/bound names on target
 *    projects/versions/steps via the shared `rebindViewConfigForTarget` engine.
 *  - Portable JSON export & validated import (`design_atlas.fp_viewer_preset.v1`).
 */

import type { ChecklistViewConfig } from './floorplanApi'
import { DEFAULT_CTS_VIEW_STATE, type CtsPackStore } from './ctsPack'
import { normalizeDensityMapMode } from './densityMap'
import {
  createEmptyRebindReport,
  enrichViewForExport,
  rebindViewConfigForTarget,
  type ChecklistPresetScope,
  type RebindReport,
  type TargetDesignIndex,
} from './checklistReuse'
import i18n from '@/lib/i18n'

export const VIEWER_PRESET_JSON_BUNDLE_SCHEMA = 'design_atlas.fp_viewer_preset.v1' as const

export type ViewerPresetKind = 'single' | 'tabset'
export type ViewerPresetInspectorTab = 'layout' | 'cts' | 'metrics'
export type ViewerPresetCtsPanelTab = 'overview' | 'sinks' | 'tree'
export type ViewerPresetApplyMode = 'current' | 'new-tab' | 'replace-windows' | 'append-tabs'

export interface ViewerPresetViewEntry {
  title: string
  inspector_tab: ViewerPresetInspectorTab
  cts_panel_tab: ViewerPresetCtsPanelTab
  config: ChecklistViewConfig
}

export interface ViewerPresetSummary {
  view_count: number
  color_modes: string[]
  has_density: boolean
  has_cts: boolean
  module_layer_count: number
  pattern_rule_count: number
}

export interface ViewerPreset {
  id: string
  scope: ChecklistPresetScope
  preset_kind: ViewerPresetKind
  name: string
  description: string
  views: ViewerPresetViewEntry[]
  active_view_index: number
  summary: ViewerPresetSummary
  design_stripped: boolean
  source_project_name?: string
  source_block_name?: string
  created_by: string
  updated_by: string
  created_at: string
  updated_at: string
}

export interface ViewerPresetsResponse {
  personal: ViewerPreset[]
  shared: ViewerPreset[]
  can_manage_shared: boolean
  personal_revision: number
  shared_revision: number
}

export interface ViewerPresetJsonBundle {
  schema: typeof VIEWER_PRESET_JSON_BUNDLE_SCHEMA
  exported_at: string
  source_label: string
  name?: string
  description?: string
  preset_kind: ViewerPresetKind
  views: ViewerPresetViewEntry[]
  active_view_index: number
}

const VALID_INSPECTOR_TABS = new Set<ViewerPresetInspectorTab>(['layout', 'cts', 'metrics'])
const VALID_CTS_PANEL_TABS = new Set<ViewerPresetCtsPanelTab>(['overview', 'sinks', 'tree'])

export function normalizeViewerInspectorTab(raw: unknown): ViewerPresetInspectorTab {
  return typeof raw === 'string' && VALID_INSPECTOR_TABS.has(raw as ViewerPresetInspectorTab)
    ? (raw as ViewerPresetInspectorTab)
    : 'layout'
}

export function normalizeViewerCtsPanelTab(raw: unknown): ViewerPresetCtsPanelTab {
  return typeof raw === 'string' && VALID_CTS_PANEL_TABS.has(raw as ViewerPresetCtsPanelTab)
    ? (raw as ViewerPresetCtsPanelTab)
    : 'overview'
}

export function summarizeViewerPresetViews(views: ViewerPresetViewEntry[]): ViewerPresetSummary {
  const colorModes: string[] = []
  let hasDensity = false
  let hasCts = false
  let moduleLayerCount = 0
  let patternRuleCount = 0

  for (const entry of views || []) {
    const cfg = entry?.config
    if (!cfg) continue
    const cm = cfg.colorBy || 'kind'
    if (!colorModes.includes(cm)) colorModes.push(cm)
    if (normalizeDensityMapMode(cfg.densityMap) !== 'off' || Boolean(cfg.layers?.density)) {
      hasDensity = true
    }
    if (cfg.cts?.enabled) {
      hasCts = true
    }
    moduleLayerCount += (cfg.moduleLayers || []).length
    for (const r of cfg.groupRules || []) {
      patternRuleCount += (r.patterns || []).length
    }
  }

  return {
    view_count: (views || []).length,
    color_modes: colorModes,
    has_density: hasDensity,
    has_cts: hasCts,
    module_layer_count: moduleLayerCount,
    pattern_rule_count: patternRuleCount,
  }
}

export function formatViewerPresetTags(
  summary: ViewerPresetSummary,
  presetKind: ViewerPresetKind,
  opts?: { includeTabCount?: boolean },
): string[] {
  const tags: string[] = []
  if (opts?.includeTabCount && presetKind === 'tabset') {
    tags.push(i18n.t('탭 {{count}}개', { count: summary.view_count }))
  }
  if (summary.color_modes.includes('bist')) tags.push('BIST')
  if (summary.has_density) tags.push('Density')
  if (summary.has_cts) tags.push('CTS')
  if (summary.module_layer_count > 0) tags.push(`Inst ${summary.module_layer_count}`)
  else if (summary.pattern_rule_count > 0) tags.push(i18n.t('패턴 {{matchedByRule}}', { matchedByRule: summary.pattern_rule_count }))
  if (tags.length === 0) tags.push('Normal')
  return tags
}

export function prepareViewerPresetViewsForExport(
  views: ViewerPresetViewEntry[],
  opts: { ctsPackStore?: CtsPackStore | null; stripDesignSpecific?: boolean } = {},
): ViewerPresetViewEntry[] {
  return views.slice(0, 12).map((entry, idx) => {
    const enriched = enrichViewForExport(entry.config, opts)
    const title = (entry.title || enriched.caption || `Window ${idx + 1}`).trim().slice(0, 60) || `Window ${idx + 1}`
    return {
      title,
      inspector_tab: normalizeViewerInspectorTab(entry.inspector_tab),
      cts_panel_tab: normalizeViewerCtsPanelTab(entry.cts_panel_tab),
      config: {
        ...enriched,
        caption: title,
        layers: {
          ...(enriched.layers || {}),
          datapaths: false,
          reviewPins: false,
        },
      },
    }
  })
}

export function rebindViewerPresetViews(
  views: ViewerPresetViewEntry[],
  targetIndex: TargetDesignIndex,
  ctsPackStore: CtsPackStore | null,
  opts: { preserveCamera: boolean },
): {
  views: ViewerPresetViewEntry[]
  report: RebindReport
  fallbackNotes: string[]
} {
  const report = createEmptyRebindReport()
  const fallbackNotes: string[] = []
  let bistFallbackCount = 0
  let ctsFallbackCount = 0

  const rebound = views.slice(0, 12).map((entry, idx) => {
    const baseCfg = rebindViewConfigForTarget(
      entry.config,
      targetIndex,
      ctsPackStore,
      { preserveCamera: opts.preserveCamera },
      report,
    )
    let colorBy = baseCfg.colorBy === 'bist' ? 'bist' : 'kind'
    if (colorBy === 'bist' && targetIndex.bistGroups.size === 0) {
      colorBy = 'kind'
      bistFallbackCount += 1
    }

    let nextCts = baseCfg.cts
    let nextInsp = normalizeViewerInspectorTab(entry.inspector_tab)
    if (!ctsPackStore) {
      if (nextCts?.enabled || nextInsp === 'cts') {
        ctsFallbackCount += 1
      }
      nextCts = { ...DEFAULT_CTS_VIEW_STATE, enabled: false }
      if (nextInsp === 'cts') nextInsp = 'layout'
    }

    const title = (entry.title || baseCfg.caption || `Window ${idx + 1}`).trim().slice(0, 60) || `Window ${idx + 1}`
    return {
      title,
      inspector_tab: nextInsp,
      cts_panel_tab: normalizeViewerCtsPanelTab(entry.cts_panel_tab),
      config: {
        ...baseCfg,
        caption: title,
        colorBy: colorBy as ChecklistViewConfig['colorBy'],
        layers: {
          ...(baseCfg.layers || {}),
          datapaths: false,
          reviewPins: false,
        },
        ...(nextCts ? { cts: nextCts } : {}),
      },
    }
  })

  report.viewsApplied = rebound.length
  if (bistFallbackCount > 0) fallbackNotes.push(i18n.t('BIST 정보 없음 → 매크로 종류 표시'))
  if (ctsFallbackCount > 0) fallbackNotes.push(i18n.t('CTS 팩 없음 → 일반 뷰로 표시'))

  return { views: rebound, report, fallbackNotes }
}

export function buildViewerPresetJsonBundle(params: {
  sourceLabel: string
  name?: string
  description?: string
  presetKind: ViewerPresetKind
  views: ViewerPresetViewEntry[]
  activeViewIndex?: number
  stripDesignSpecific?: boolean
  ctsPackStore?: CtsPackStore | null
}): ViewerPresetJsonBundle {
  const prepared = prepareViewerPresetViewsForExport(
    params.presetKind === 'single' ? params.views.slice(0, 1) : params.views.slice(0, 12),
    {
      ctsPackStore: params.ctsPackStore,
      stripDesignSpecific: params.stripDesignSpecific,
    },
  )
  const clampedActive = Math.max(0, Math.min(Math.max(0, prepared.length - 1), params.activeViewIndex ?? 0))
  return {
    schema: VIEWER_PRESET_JSON_BUNDLE_SCHEMA,
    exported_at: new Date().toISOString(),
    source_label: params.sourceLabel,
    ...(params.name?.trim() ? { name: params.name.trim().slice(0, 120) } : {}),
    ...(params.description?.trim() ? { description: params.description.trim().slice(0, 500) } : {}),
    preset_kind: params.presetKind === 'tabset' && prepared.length > 1 ? 'tabset' : params.presetKind,
    views: prepared,
    active_view_index: clampedActive,
  }
}

export function parseViewerPresetJsonBundle(rawText: string): ViewerPresetJsonBundle {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error(i18n.t('올바른 JSON 형식이 아닙니다.'))
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(i18n.t('최상위 JSON 객체가 필요합니다.'))
  }
  const obj = parsed as Record<string, unknown>
  if (obj.schema !== VIEWER_PRESET_JSON_BUNDLE_SCHEMA) {
    throw new Error(i18n.t('지원하지 않는 뷰어 프리셋 스키마입니다: {{schema}}', { schema: String(obj.schema || i18n.t('(없음)')) }))
  }
  if (!Array.isArray(obj.views) || obj.views.length === 0) {
    throw new Error(i18n.t('가져올 뷰어 설정(views)이 JSON에 포함되어 있지 않습니다.'))
  }

  const views: ViewerPresetViewEntry[] = []
  for (let i = 0; i < Math.min(12, obj.views.length); i += 1) {
    const raw = obj.views[i]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const rawCfg = rec.config && typeof rec.config === 'object' && !Array.isArray(rec.config)
      ? (rec.config as ChecklistViewConfig)
      : (rec as unknown as ChecklistViewConfig)
    const title = (typeof rec.title === 'string' && rec.title.trim()
      ? rec.title.trim()
      : typeof rawCfg.caption === 'string' && rawCfg.caption.trim()
        ? rawCfg.caption.trim()
        : `Window ${views.length + 1}`
    ).slice(0, 60)
    views.push({
      title,
      inspector_tab: normalizeViewerInspectorTab(rec.inspector_tab),
      cts_panel_tab: normalizeViewerCtsPanelTab(rec.cts_panel_tab),
      config: {
        ...rawCfg,
        id: typeof rawCfg.id === 'string' && rawCfg.id.trim() ? rawCfg.id.trim().slice(0, 80) : `vp-${views.length + 1}`,
        caption: title,
        layers: {
          ...(rawCfg.layers || {}),
          datapaths: false,
          reviewPins: false,
        },
        moduleLayers: Array.isArray(rawCfg.moduleLayers) ? rawCfg.moduleLayers : [],
      },
    })
  }

  if (views.length === 0) {
    throw new Error(i18n.t('유효한 뷰어 설정 항목이 없습니다.'))
  }

  const presetKind: ViewerPresetKind = obj.preset_kind === 'tabset' ? 'tabset' : 'single'
  const boundedViews = presetKind === 'single' ? views.slice(0, 1) : views
  const rawIdx = typeof obj.active_view_index === 'number' && Number.isFinite(obj.active_view_index)
    ? Math.trunc(obj.active_view_index)
    : 0
  const activeIdx = Math.max(0, Math.min(boundedViews.length - 1, rawIdx))

  return {
    schema: VIEWER_PRESET_JSON_BUNDLE_SCHEMA,
    exported_at: typeof obj.exported_at === 'string' ? obj.exported_at : new Date().toISOString(),
    source_label: typeof obj.source_label === 'string' && obj.source_label.trim() ? obj.source_label.trim() : i18n.t('JSON 파일'),
    ...(typeof obj.name === 'string' && obj.name.trim() ? { name: obj.name.trim().slice(0, 120) } : {}),
    ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim().slice(0, 500) } : {}),
    preset_kind: presetKind,
    views: boundedViews,
    active_view_index: activeIdx,
  }
}

export function formatViewerPresetApplyNotice(
  presetName: string,
  presetKind: ViewerPresetKind,
  mode: ViewerPresetApplyMode,
  tabCount: number,
  report: RebindReport,
  fallbackNotes: string[],
  protectedChecklistTab = false,
): string {
  const actionLabel =
    presetKind === 'tabset'
      ? mode === 'append-tabs'
        ? i18n.t('탭 {{count}}개 추가', { count: tabCount })
        : i18n.t('Window 탭 {{count}}개 세트 적용', { count: tabCount })
      : mode === 'new-tab' || protectedChecklistTab
        ? i18n.t('새 Window 탭으로 열기')
        : i18n.t('현재 탭에 적용')

  const details: string[] = []
  const matchedInst = report.matchedByRule + report.matchedByExact + report.matchedBySuffix
  if (matchedInst > 0 || report.unmatchedLayers > 0) {
    const miss = report.unmatchedLayers > 0 ? ` ${i18n.t('· 미매칭 {{unmatchedLayers}}', { unmatchedLayers: report.unmatchedLayers })}` : ''
    details.push(i18n.t('Instance 매칭 {{matchedInst}}{{miss}}', { matchedInst, miss }))
  }
  if (report.ctsClocksMatched + report.ctsClocksMissed > 0) {
    details.push(
      i18n.t('CTS Clock {{ctsClocksMatched}} 매칭{{ctsClocksMissed}}', { ctsClocksMatched: report.ctsClocksMatched, ctsClocksMissed: report.ctsClocksMissed > 0 ? ` ${i18n.t('· {{ctsClocksMissed}} 미매칭', { ctsClocksMissed: report.ctsClocksMissed })}` : '' }),
    )
  }
  if (protectedChecklistTab) {
    details.push(i18n.t('체크리스트 탭 보호'))
  }
  for (const note of fallbackNotes) {
    details.push(note)
  }
  return i18n.t('뷰 프리셋 \'{{presetName}}\' ({{actionLabel}}){{details}}', { presetName, actionLabel, details: details.length ? ` — ${details.join(' · ')}` : '' })
}
