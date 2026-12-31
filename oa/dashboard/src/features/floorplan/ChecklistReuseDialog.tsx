import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Bookmark,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  FileJson,
  FolderInput,
  Globe2,
  LayoutGrid,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  Upload,
  User,
} from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { copyTextToClipboard } from '@/lib/clipboard'
import { downloadText } from '@/lib/download'
import { Toast } from '@/components/ui/toast'
import {
  floorplanRequest,
  type AhbSramEntry,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type ChecklistViewConfig,
  type FloorplanScene,
  type FloorplanWorkspaceData,
} from './floorplanApi'
import type { CellPackStore } from './cellPack'
import type { CtsPackStore } from './ctsPack'
import { formatCatalogVersionLabel, normalizeDesignStep } from './designSteps'
import {
  buildJsonPresetBundle,
  enrichViewForExport,
  formatRebindSummary,
  mergeChecklistTemplates,
  parseJsonPresetBundle,
  summarizeChecklistViewsClient,
  type ChecklistCopiedFrom,
  type ChecklistJsonBundle,
  type ChecklistPreset,
  type ChecklistPresetScope,
  type ChecklistPresetsResponse,
  type RebindReport,
  type ReusableProjectSource,
  type ReusableReviewSettingsResponse,
  type ReusableSourcesResponse,
} from './checklistReuse'
import {
  VIEWER_PRESET_JSON_BUNDLE_SCHEMA,
  buildViewerPresetJsonBundle,
  formatViewerPresetTags,
  parseViewerPresetJsonBundle,
  summarizeViewerPresetViews,
  type ViewerPreset,
  type ViewerPresetApplyMode,
  type ViewerPresetJsonBundle,
  type ViewerPresetKind,
  type ViewerPresetViewEntry,
} from './viewerPresets'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

export type ReuseDialogTab = 'project' | 'presets' | 'viewer-presets' | 'json'

export interface SaveViewerPresetDialogInput {
  name: string
  description?: string
  scope: ChecklistPresetScope
  presetKind: ViewerPresetKind
  views?: ViewerPresetViewEntry[]
  activeViewIndex?: number
}

export interface ChecklistReuseApplyPayload {
  sourceKind: 'project' | 'preset' | 'json'
  sourceLabel: string
  sourceRef?: string | null
  includeTemplate: boolean
  templateScope: 'current' | 'both'
  templateMode: 'merge' | 'replace'
  template?: {
    top_items: ChecklistTemplateItem[]
    subblock_items: ChecklistTemplateItem[]
  } | null
  includeViews: boolean
  preserveCamera: boolean
  checklistViews?: Record<string, ChecklistViewConfig[]>
  customViews?: ChecklistViewConfig[]
  includeAhb: boolean
  ahbSramList?: AhbSramEntry[]
  saveReviewAfter?: boolean
}

interface ChecklistReuseDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialTab?: ReuseDialogTab
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>
  currentProjectId: string
  currentProjectName: string
  currentBlockName: string
  isTop: boolean
  hasActiveVersion: boolean
  canWrite: boolean
  checklistTemplate: FloorplanWorkspaceData['checklist_template']
  checklistVerdicts: ChecklistVerdict[]
  checklistViews: Record<string, ChecklistViewConfig[]>
  customViews: ChecklistViewConfig[]
  ahbSramList: AhbSramEntry[]
  scene: FloorplanScene | null
  cellPackStore: CellPackStore | null
  ctsPackStore: CtsPackStore | null
  onApplySettings: (payload: ChecklistReuseApplyPayload) => Promise<RebindReport>
  personalViewerPresets: ViewerPreset[]
  sharedViewerPresets: ViewerPreset[]
  viewerPresetsLoading: boolean
  canManageSharedViewerPresets: boolean
  openWindowTabCount: number
  onRefreshViewerPresets: () => Promise<void>
  onSaveViewerPreset: (input: SaveViewerPresetDialogInput) => Promise<ViewerPreset>
  onDeleteViewerPreset: (preset: ViewerPreset) => Promise<void>
  onApplyViewerPreset: (
    preset: { name: string; preset_kind: ViewerPresetKind; views: ViewerPresetViewEntry[]; active_view_index: number },
    mode: ViewerPresetApplyMode,
    preserveCamera: boolean,
  ) => RebindReport | null
  onCaptureViewerPresetDraft: (kind: ViewerPresetKind) => { views: ViewerPresetViewEntry[]; activeViewIndex: number }
}

function fmtDate(iso?: string | null): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    return d.toLocaleDateString(i18n.language, { month: '2-digit', day: '2-digit' })
      + ' ' + d.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit', hour12: false })
  } catch {
    return ''
  }
}

function summarizeTpl(tpl?: { top_items: ChecklistTemplateItem[]; subblock_items: ChecklistTemplateItem[] } | null): string {
  if (!tpl) return i18n.t('템플릿 미포함')
  const topActive = (tpl.top_items || []).filter(i => i.active).length
  const subActive = (tpl.subblock_items || []).filter(i => i.active).length
  return `TOP ${topActive}/${tpl.top_items?.length || 0} · Sub ${subActive}/${tpl.subblock_items?.length || 0}`
}

export function ChecklistReuseDialog({
  open,
  onOpenChange,
  initialTab = 'project',
  authRequest,
  currentProjectId,
  currentProjectName,
  currentBlockName,
  isTop,
  hasActiveVersion,
  canWrite,
  checklistTemplate,
  checklistVerdicts,
  checklistViews,
  customViews,
  ahbSramList,
  ctsPackStore,
  onApplySettings,
  personalViewerPresets,
  sharedViewerPresets,
  viewerPresetsLoading,
  canManageSharedViewerPresets,
  openWindowTabCount,
  onRefreshViewerPresets,
  onSaveViewerPreset,
  onDeleteViewerPreset,
  onApplyViewerPreset,
  onCaptureViewerPresetDraft,
}: ChecklistReuseDialogProps) {
  const { t } = useTranslation()
  const [tab, setTab] = useState<ReuseDialogTab>(initialTab)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [lastReport, setLastReport] = useState<RebindReport | null>(null)
  const [lastReportLabel, setLastReportLabel] = useState('')

  // Shared apply options
  const [templateScope, setTemplateScope] = useState<'current' | 'both'>('current')
  const [templateMode, setTemplateMode] = useState<'merge' | 'replace'>('merge')
  const [includeTemplate, setIncludeTemplate] = useState(true)
  const [includeViews, setIncludeViews] = useState(true)
  const [includeAhb, setIncludeAhb] = useState(false)
  const [preserveCamera, setPreserveCamera] = useState(false)

  // Tab 1: Project-to-Project state
  const [sourcesLoading, setSourcesLoading] = useState(false)
  const [sources, setSources] = useState<ReusableProjectSource[]>([])
  const [selectedSourceProjId, setSelectedSourceProjId] = useState('')
  const [selectedSourceVerId, setSelectedSourceVerId] = useState('')
  const [loadedSourceSettings, setLoadedSourceSettings] = useState<ReusableReviewSettingsResponse | null>(null)
  const [loadingVerSettings, setLoadingVerSettings] = useState(false)

  // Tab 2: Presets state
  const [presetsLoading, setPresetsLoading] = useState(false)
  const [personalPresets, setPersonalPresets] = useState<ChecklistPreset[]>([])
  const [sharedPresets, setSharedPresets] = useState<ChecklistPreset[]>([])
  const [canManageShared, setCanManageShared] = useState(false)
  const [presetFilter, setPresetFilter] = useState<'all' | 'personal' | 'shared'>('all')
  const [saveName, setSaveName] = useState('')
  const [saveDesc, setSaveDesc] = useState('')
  const [saveScope, setSaveScope] = useState<ChecklistPresetScope>('personal')
  const [saveIncTpl, setSaveIncTpl] = useState(true)
  const [saveIncViews, setSaveIncViews] = useState(true)
  const [saveIncAhb, setSaveIncAhb] = useState(false)
  const [savingPreset, setSavingPreset] = useState(false)
  const [presetNotice, setPresetNotice] = useState('')

  // Tab 3: Viewer Presets state
  const [vpFilter, setVpFilter] = useState<'all' | 'personal' | 'shared'>('all')
  const [vpSaveName, setVpSaveName] = useState('')
  const [vpSaveDesc, setVpSaveDesc] = useState('')
  const [vpSaveScope, setVpSaveScope] = useState<ChecklistPresetScope>('personal')
  const [vpSaveKind, setVpSaveKind] = useState<ViewerPresetKind>('single')
  const [vpSaving, setVpSaving] = useState(false)
  const [vpPreserveCamera, setVpPreserveCamera] = useState(false)

  // Tab 4: JSON Export/Import state
  const [jsonExportMode, setJsonExportMode] = useState<'checklist' | 'viewer-single' | 'viewer-tabset'>('checklist')
  const [jsonExpTpl, setJsonExpTpl] = useState(true)
  const [jsonExpViews, setJsonExpViews] = useState(true)
  const [jsonExpAhb, setJsonExpAhb] = useState(false)
  const [jsonExpStrip, setJsonExpStrip] = useState(false)
  const [jsonCopied, setJsonCopied] = useState(false)
  const [jsonPasteText, setJsonPasteText] = useState('')
  const [jsonParsed, setJsonParsed] = useState<ChecklistJsonBundle | null>(null)
  const [jsonViewerParsed, setJsonViewerParsed] = useState<ViewerPresetJsonBundle | null>(null)
  const [jsonParseErr, setJsonParseErr] = useState('')
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const loadSources = useCallback(async () => {
    setSourcesLoading(true)
    setError('')
    try {
      const qs = currentProjectId ? `?target_project_id=${encodeURIComponent(currentProjectId)}` : ''
      const res = await floorplanRequest<ReusableSourcesResponse>(
        authRequest, `/checklist-reuse/sources${qs}`,
      )
      setSources(res.projects || [])
      const preferred =
        res.projects.find(p => p.is_baseline && !p.is_current)
        || res.projects.find(p => !p.is_current && (p.has_custom_template || p.versions.length > 0))
        || res.projects.find(p => !p.is_current)
        || res.projects[0]
      setSelectedSourceProjId(prev => (
        prev && res.projects.some(p => p.project_id === prev) ? prev : (preferred?.project_id || '')
      ))
    } catch (err) {
      setError(err instanceof Error ? err.message : i18n.t('프로젝트 목록을 불러오지 못했습니다.'))
    } finally {
      setSourcesLoading(false)
    }
  }, [authRequest, currentProjectId])

  const loadPresets = useCallback(async () => {
    setPresetsLoading(true)
    setError('')
    try {
      const res = await floorplanRequest<ChecklistPresetsResponse>(
        authRequest, '/checklist-presets',
      )
      setPersonalPresets(res.personal || [])
      setSharedPresets(res.shared || [])
      setCanManageShared(Boolean(res.can_manage_shared))
    } catch (err) {
      setError(err instanceof Error ? err.message : i18n.t('프리셋 목록을 불러오지 못했습니다.'))
    } finally {
      setPresetsLoading(false)
    }
  }, [authRequest])

  useEffect(() => {
    if (!open) return
    setTab(initialTab)
    setLastReport(null)
    setLastReportLabel('')
    setPresetNotice('')
    setError('')
    void loadSources()
    void loadPresets()
    void onRefreshViewerPresets()
  }, [open, initialTab, loadSources, loadPresets, onRefreshViewerPresets])

  const selectedSourceProj = useMemo(
    () => sources.find(p => p.project_id === selectedSourceProjId) || null,
    [sources, selectedSourceProjId],
  )

  // Auto-pick best matching block/version whenever source project changes
  useEffect(() => {
    if (!selectedSourceProj || !selectedSourceProj.versions.length) {
      setSelectedSourceVerId('')
      setLoadedSourceSettings(null)
      return
    }
    const normBlk = currentBlockName.trim().toLowerCase()
    const targetKind = isTop ? 'top' : 'subblock'
    const best =
      selectedSourceProj.versions.find(v => normBlk && v.block_name.trim().toLowerCase() === normBlk)
      || selectedSourceProj.versions.find(v => v.scope_kind === targetKind)
      || selectedSourceProj.versions[0]
    setSelectedSourceVerId(best?.fp_version_id || '')
  }, [selectedSourceProj, currentBlockName, isTop])

  useEffect(() => {
    if (!open || !selectedSourceVerId) {
      setLoadedSourceSettings(null)
      return
    }
    const ctrl = new AbortController()
    setLoadingVerSettings(true)
    void floorplanRequest<ReusableReviewSettingsResponse>(
      authRequest, `/versions/${encodeURIComponent(selectedSourceVerId)}/reusable-settings`, undefined, ctrl.signal,
    )
      .then(res => {
        if (!ctrl.signal.aborted) setLoadedSourceSettings(res)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setLoadedSourceSettings(null)
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingVerSettings(false)
      })
    return () => ctrl.abort()
  }, [open, selectedSourceVerId, authRequest])

  // Live preview of current settings summary (for Save as Preset / JSON export)
  const currentSettingsSummary = useMemo(
    () => summarizeChecklistViewsClient(checklistViews, customViews, ahbSramList),
    [checklistViews, customViews, ahbSramList],
  )

  // Detect potential verdict loss when Replace mode is selected
  const activeCurrentItems = isTop ? checklistTemplate.top_items : checklistTemplate.subblock_items
  const replaceWarningCount = useMemo(() => {
    if (!includeTemplate || templateMode !== 'replace') return 0
    const srcTpl = tab === 'project'
      ? selectedSourceProj?.checklist_template
      : tab === 'json'
        ? jsonParsed?.checklist_template
        : null
    if (!srcTpl) return 0
    const incoming = isTop
      ? (srcTpl.top_items?.length ? srcTpl.top_items : srcTpl.subblock_items)
      : (srcTpl.subblock_items?.length ? srcTpl.subblock_items : srcTpl.top_items)
    if (!incoming?.length) return 0
    return mergeChecklistTemplates(activeCurrentItems, incoming, 'replace', checklistVerdicts).removedWithVerdictIds.length
  }, [includeTemplate, templateMode, tab, selectedSourceProj, jsonParsed, isTop, activeCurrentItems, checklistVerdicts])

  async function runApply(payload: ChecklistReuseApplyPayload) {
    if (!canWrite) return
    setBusy(true)
    setError('')
    try {
      const report = await onApplySettings(payload)
      setLastReport(report)
      setLastReportLabel(payload.sourceLabel)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('설정을 적용하지 못했습니다.'))
    } finally {
      setBusy(false)
    }
  }

  async function handleApplyFromProject(saveReviewAfter = false) {
    if (!selectedSourceProj) return
    const hasVerViews = Boolean(
      loadedSourceSettings && (
        Object.keys(loadedSourceSettings.checklist_views || {}).length > 0
        || (loadedSourceSettings.custom_views || []).length > 0
      ),
    )
    const hasVerAhb = Boolean(loadedSourceSettings && (loadedSourceSettings.ahb_sram_list || []).length > 0)
    const verLabel = loadedSourceSettings
      ? `${selectedSourceProj.project_name} / ${loadedSourceSettings.source_meta.block_name} (${loadedSourceSettings.source_meta.fp_ver})`
      : selectedSourceProj.project_name

    await runApply({
      sourceKind: 'project',
      sourceLabel: verLabel,
      sourceRef: selectedSourceProj.project_id,
      includeTemplate,
      templateScope,
      templateMode,
      template: selectedSourceProj.checklist_template,
      includeViews: hasActiveVersion && includeViews && hasVerViews,
      preserveCamera,
      checklistViews: loadedSourceSettings?.checklist_views,
      customViews: loadedSourceSettings?.custom_views,
      includeAhb: hasActiveVersion && includeAhb && hasVerAhb,
      ahbSramList: loadedSourceSettings?.ahb_sram_list,
      saveReviewAfter,
    })
  }

  async function handleSavePreset() {
    const trimmedName = saveName.trim()
    if (!trimmedName) return
    const strip = saveScope === 'shared'
    const viewsPayload: Record<string, ChecklistViewConfig[]> = {}
    if (saveIncViews) {
      for (const [k, list] of Object.entries(checklistViews)) {
        viewsPayload[k] = list.map(v => enrichViewForExport(v, { ctsPackStore, stripDesignSpecific: strip }))
      }
    }
    const customPayload = saveIncViews
      ? customViews.map(v => enrichViewForExport(v, { ctsPackStore, stripDesignSpecific: strip }))
      : []
    const ahbPayload = saveIncAhb && !strip ? ahbSramList.map(a => ({ ...a })) : []

    setSavingPreset(true)
    setError('')
    setPresetNotice('')
    try {
      await floorplanRequest(authRequest, '/checklist-presets', {
        scope: saveScope,
        name: trimmedName,
        description: saveDesc.trim(),
        scope_kind: 'both',
        checklist_template: saveIncTpl
          ? {
              top_items: checklistTemplate.top_items,
              subblock_items: checklistTemplate.subblock_items,
            }
          : null,
        checklist_views: viewsPayload,
        custom_views: customPayload,
        ahb_sram_list: ahbPayload,
        source_project_name: strip ? '' : currentProjectName,
        source_block_name: strip ? '' : currentBlockName,
      })
      setSaveName('')
      setSaveDesc('')
      setPresetNotice(
        saveScope === 'shared'
          ? t('팀 표준 프리셋 \'{{trimmedName}}\'을 저장했습니다 (프로젝트별 경로는 자동 제거됨).', { trimmedName })
          : t('내 프리셋 \'{{trimmedName}}\'을 저장했습니다.', { trimmedName }),
      )
      await loadPresets()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('프리셋을 저장하지 못했습니다.'))
    } finally {
      setSavingPreset(false)
    }
  }

  async function handleDeletePreset(preset: ChecklistPreset) {
    setError('')
    setPresetNotice('')
    try {
      await floorplanRequest(
        authRequest, `/checklist-presets/${encodeURIComponent(preset.id)}/delete`, { scope: preset.scope },
      )
      setPresetNotice(t('프리셋 \'{{name}}\'을 삭제했습니다.', { name: preset.name }))
      await loadPresets()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('프리셋을 삭제하지 못했습니다.'))
    }
  }

  async function handleApplyPreset(preset: ChecklistPreset, saveReviewAfter = false) {
    const hasTpl = Boolean(preset.checklist_template)
    const hasViews = Object.keys(preset.checklist_views || {}).length > 0 || (preset.custom_views || []).length > 0
    const hasAhb = (preset.ahb_sram_list || []).length > 0
    await runApply({
      sourceKind: 'preset',
      sourceLabel: `${preset.scope === 'shared' ? t('[팀 표준]') : t('[내 프리셋]')} ${preset.name}`,
      sourceRef: preset.id,
      includeTemplate: includeTemplate && hasTpl,
      templateScope,
      templateMode,
      template: preset.checklist_template,
      includeViews: hasActiveVersion && includeViews && hasViews,
      preserveCamera,
      checklistViews: preset.checklist_views,
      customViews: preset.custom_views,
      includeAhb: hasActiveVersion && includeAhb && hasAhb,
      ahbSramList: preset.ahb_sram_list,
      saveReviewAfter,
    })
  }

  async function handleSaveViewerPresetInDialog() {
    const trimmedName = vpSaveName.trim()
    if (!trimmedName || vpSaving) return
    setVpSaving(true)
    setError('')
    setPresetNotice('')
    try {
      await onSaveViewerPreset({
        name: trimmedName,
        description: vpSaveDesc.trim(),
        scope: canManageSharedViewerPresets ? vpSaveScope : 'personal',
        presetKind: vpSaveKind,
      })
      setVpSaveName('')
      setVpSaveDesc('')
      setPresetNotice(
        vpSaveScope === 'shared'
          ? t('팀 표준 뷰어 프리셋 \'{{trimmedName}}\'을 저장했습니다 (프로젝트별 경로·카메라 자동 제거됨).', { trimmedName })
          : t('내 뷰어 프리셋 \'{{trimmedName}}\'을 저장했습니다.', { trimmedName }),
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : t('뷰어 프리셋을 저장하지 못했습니다.'))
    } finally {
      setVpSaving(false)
    }
  }

  async function handleDeleteViewerPresetInDialog(preset: ViewerPreset) {
    setError('')
    setPresetNotice('')
    try {
      await onDeleteViewerPreset(preset)
      setPresetNotice(t('뷰어 프리셋 \'{{name}}\'을 삭제했습니다.', { name: preset.name }))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('뷰어 프리셋을 삭제하지 못했습니다.'))
    }
  }

  function handleApplyViewerPresetInDialog(
    source: { name: string; preset_kind: ViewerPresetKind; views: ViewerPresetViewEntry[]; active_view_index: number },
    mode: ViewerPresetApplyMode,
    labelPrefix = '',
  ) {
    setError('')
    const report = onApplyViewerPreset(source, mode, vpPreserveCamera)
    if (report) {
      setLastReport(report)
      setLastReportLabel(`${labelPrefix}${source.name}`)
    }
  }

  function handleDownloadViewerPresetJson(preset: ViewerPreset) {
    const bundle = buildViewerPresetJsonBundle({
      sourceLabel: preset.source_project_name
        ? `${preset.source_project_name}${preset.source_block_name ? ` / ${preset.source_block_name}` : ''}`
        : `${currentProjectName}${currentBlockName ? ` / ${currentBlockName}` : ''}`,
      name: preset.name,
      description: preset.description,
      presetKind: preset.preset_kind,
      views: preset.views,
      activeViewIndex: preset.active_view_index,
      stripDesignSpecific: preset.design_stripped,
      ctsPackStore,
    })
    const text = JSON.stringify(bundle, null, 2)
    const safeName = (preset.name || 'viewer_preset').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48)
    downloadText(text, `fp_viewer_preset_${safeName}.json`, 'application/json;charset=utf-8')
  }

  function makeExportJsonString(): string {
    if (jsonExportMode === 'viewer-single' || jsonExportMode === 'viewer-tabset') {
      const kind: ViewerPresetKind = jsonExportMode === 'viewer-tabset' ? 'tabset' : 'single'
      const draft = onCaptureViewerPresetDraft(kind)
      const bundle = buildViewerPresetJsonBundle({
        sourceLabel: `${currentProjectName}${currentBlockName ? ` / ${currentBlockName}` : ''}`,
        presetKind: kind,
        views: draft.views,
        activeViewIndex: draft.activeViewIndex,
        stripDesignSpecific: jsonExpStrip,
        ctsPackStore,
      })
      return JSON.stringify(bundle, null, 2)
    }
    const bundle = buildJsonPresetBundle({
      sourceLabel: `${currentProjectName}${currentBlockName ? ` / ${currentBlockName}` : ''}`,
      scopeKind: 'both',
      includeTemplate: jsonExpTpl,
      includeViews: jsonExpViews,
      includeAhb: jsonExpAhb,
      stripDesignSpecific: jsonExpStrip,
      checklistTemplate,
      checklistViews,
      customViews,
      ahbSramList,
      ctsPackStore,
    })
    return JSON.stringify(bundle, null, 2)
  }

  function handleDownloadJson() {
    const text = makeExportJsonString()
    const isViewer = jsonExportMode !== 'checklist'
    const safeName = `${currentProjectName || 'floorplan'}_${currentBlockName || (isViewer ? 'viewer' : 'checklist')}`
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 48)
    downloadText(
      text,
      isViewer ? `fp_viewer_preset_${safeName}.json` : `fp_checklist_preset_${safeName}.json`,
      'application/json;charset=utf-8',
    )
  }

  async function handleCopyJson() {
    if (await copyTextToClipboard(makeExportJsonString())) {
      setJsonCopied(true)
      window.setTimeout(() => setJsonCopied(false), 1800)
    } else {
      setError(t('클립보드 복사에 실패했습니다. 파일 다운로드를 이용해 주세요.'))
    }
  }

  function handleJsonTextChange(text: string) {
    setJsonPasteText(text)
    if (!text.trim()) {
      setJsonParsed(null)
      setJsonViewerParsed(null)
      setJsonParseErr('')
      return
    }
    try {
      const probe = JSON.parse(text) as Record<string, unknown> | null
      if (probe && typeof probe === 'object' && !Array.isArray(probe) && probe.schema === VIEWER_PRESET_JSON_BUNDLE_SCHEMA) {
        const vp = parseViewerPresetJsonBundle(text)
        setJsonViewerParsed(vp)
        setJsonParsed(null)
        setJsonParseErr('')
        return
      }
      const parsed = parseJsonPresetBundle(text)
      setJsonParsed(parsed)
      setJsonViewerParsed(null)
      setJsonParseErr('')
    } catch (err) {
      setJsonParsed(null)
      setJsonViewerParsed(null)
      setJsonParseErr(err instanceof Error ? err.message : t('JSON 해석 실패'))
    }
  }

  async function handleSaveViewerJsonToLibrary() {
    if (!jsonViewerParsed || vpSaving) return
    setVpSaving(true)
    setError('')
    setPresetNotice('')
    try {
      const saveLabel = jsonViewerParsed.name || `${jsonViewerParsed.source_label} (JSON)`
      await onSaveViewerPreset({
        name: saveLabel.slice(0, 120),
        description: jsonViewerParsed.description || t('JSON 가져오기 ({{sourceLabel}})', { sourceLabel: jsonViewerParsed.source_label }),
        scope: 'personal',
        presetKind: jsonViewerParsed.preset_kind,
        views: jsonViewerParsed.views,
        activeViewIndex: jsonViewerParsed.active_view_index,
      })
      setPresetNotice(t('JSON 뷰어 프리셋 \'{{saveLabel}}\'을 내 프리셋에 저장했습니다.', { saveLabel }))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('JSON 뷰어 프리셋을 저장하지 못했습니다.'))
    } finally {
      setVpSaving(false)
    }
  }

  async function handleJsonFilePick(file: File | null) {
    if (!file) return
    try {
      const text = await file.text()
      handleJsonTextChange(text)
    } catch {
      setJsonParseErr(t('파일을 읽지 못했습니다.'))
    }
  }

  async function handleApplyJson(saveReviewAfter = false) {
    if (!jsonParsed) return
    const hasTpl = Boolean(jsonParsed.checklist_template)
    const hasViews = Object.keys(jsonParsed.checklist_views || {}).length > 0 || (jsonParsed.custom_views || []).length > 0
    const hasAhb = (jsonParsed.ahb_sram_list || []).length > 0
    await runApply({
      sourceKind: 'json',
      sourceLabel: jsonParsed.source_label || t('JSON 파일'),
      sourceRef: null,
      includeTemplate: includeTemplate && hasTpl,
      templateScope,
      templateMode,
      template: jsonParsed.checklist_template,
      includeViews: hasActiveVersion && includeViews && hasViews,
      preserveCamera,
      checklistViews: jsonParsed.checklist_views,
      customViews: jsonParsed.custom_views,
      includeAhb: hasActiveVersion && includeAhb && hasAhb,
      ahbSramList: jsonParsed.ahb_sram_list,
      saveReviewAfter,
    })
  }

  const visiblePresets = useMemo(() => {
    if (presetFilter === 'personal') return personalPresets
    if (presetFilter === 'shared') return sharedPresets
    return [...sharedPresets, ...personalPresets]
  }, [presetFilter, personalPresets, sharedPresets])

  const visibleViewerPresets = useMemo(() => {
    if (vpFilter === 'personal') return personalViewerPresets
    if (vpFilter === 'shared') return sharedViewerPresets
    return [...sharedViewerPresets, ...personalViewerPresets]
  }, [vpFilter, personalViewerPresets, sharedViewerPresets])

  const selectedSourceTplItems = useMemo(() => {
    if (!selectedSourceProj) return []
    const t = selectedSourceProj.checklist_template
    return isTop ? t.top_items : t.subblock_items
  }, [selectedSourceProj, isTop])

  const copiedFrom: ChecklistCopiedFrom | null | undefined = checklistTemplate.copied_from

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="fp-dialog fp-reuse-dialog">
        <DialogHeader>
          <DialogTitle>{t('프리셋 · 설정 재활용')}</DialogTitle>
          <DialogDescription>
            <Trans t={t} i18nKey="현재 대상: <strong>{{currentProjectName}}</strong>{{currentBlockName}} ({{isTop}}){{value2}}체크리스트 설정과 일반 뷰어 프리셋(단일 뷰 · Window 탭 세트)을 저장·공유·재활용합니다." values={{ currentProjectName: currentProjectName || t('프로젝트'), currentBlockName: currentBlockName ? ` · ${currentBlockName}` : '', isTop: isTop ? 'TOP' : 'Sub-block', value2: ' — ' }} components={{ strong: <strong /> }} />
          </DialogDescription>
        </DialogHeader>

        {copiedFrom && tab !== 'viewer-presets' && (
          <div className="fp-reuse-origin-bar">
            <span>{t('현재 프로젝트 템플릿 출처:')} <strong>{copiedFrom.source_label}</strong></span>
            {copiedFrom.copied_at && <small>{fmtDate(copiedFrom.copied_at)}</small>}
          </div>
        )}

        <div className="fp-reuse-tabs" role="tablist" aria-label={t('설정 재활용 방식')}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'project'}
            className={tab === 'project' ? 'is-active' : undefined}
            onClick={() => setTab('project')}
          >
            <FolderInput size={13} aria-hidden="true" />
            {t('타 프로젝트 ({{sourceCount}})', { sourceCount: sources.length })}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'presets'}
            className={tab === 'presets' ? 'is-active' : undefined}
            onClick={() => setTab('presets')}
          >
            <Bookmark size={13} aria-hidden="true" />
            {t('체크리스트 프리셋 ({{sharedPresetCount}})', { sharedPresetCount: sharedPresets.length + personalPresets.length })}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'viewer-presets'}
            className={tab === 'viewer-presets' ? 'is-active' : undefined}
            onClick={() => setTab('viewer-presets')}
          >
            <Eye size={13} aria-hidden="true" />
            {t('뷰어 프리셋 ({{sharedViewerPresetCount}})', { sharedViewerPresetCount: sharedViewerPresets.length + personalViewerPresets.length })}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'json'}
            className={tab === 'json' ? 'is-active' : undefined}
            onClick={() => setTab('json')}
          >
            <FileJson size={13} aria-hidden="true" />
            JSON
          </button>
        </div>

        {error && <div className="fp-error-banner" role="alert">{error}</div>}
        <Toast message={presetNotice} onDismiss={() => setPresetNotice('')} />

        {lastReport && (
          <div className="fp-reuse-report" role="status">
            <div className="fp-reuse-report-head">
              <CheckCircle2 size={14} aria-hidden="true" />
              <strong>{t('적용 완료 — {{lastReportLabel}}', { lastReportLabel })}</strong>
            </div>
            <p>{formatRebindSummary(lastReport)}</p>
            {lastReport.unmatchedLayerSamples.length > 0 && (
              <div className="fp-reuse-unmatched">
                <span>{t('미매칭 예시:')}</span>
                {lastReport.unmatchedLayerSamples.map(s => <code key={s}>{s}</code>)}
              </div>
            )}
          </div>
        )}

        {!canWrite && tab !== 'viewer-presets' && (
          <div className="fp-reuse-warn-box">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{t('현재 프로젝트는 읽기 전용입니다. 뷰어 프리셋 저장·적용과 JSON 내보내기는 가능하지만, 체크리스트 설정 적용은 불가합니다.')}</span>
          </div>
        )}

        <div className="fp-reuse-body">
          {/* ── TAB 1: Project-to-Project Import ───────────────────────── */}
          {tab === 'project' && (
            <div className="fp-reuse-section-stack">
              <section className="fp-reuse-card">
                <div className="fp-reuse-card-head">
                  <h4>{t('1. 원본 프로젝트 · 블록 선택')}</h4>
                  <button type="button" className="fp-link-btn" onClick={() => void loadSources()} disabled={sourcesLoading}>
                    <RefreshCw size={11} aria-hidden="true" />{t('새로고침')}
                  </button>
                </div>

                {sourcesLoading ? (
                  <small className="text-muted-foreground">{t('접근 가능한 프로젝트 목록을 불러오는 중…')}</small>
                ) : sources.length === 0 ? (
                  <small className="text-muted-foreground">{t('불러올 수 있는 프로젝트가 없습니다.')}</small>
                ) : (
                  <>
                    <div className="fp-reuse-grid-2">
                      <label className="fp-reuse-field">
                        <span>{t('원본 프로젝트')}</span>
                        <select
                          aria-label={t('원본 프로젝트 선택')}
                          value={selectedSourceProjId}
                          onChange={e => setSelectedSourceProjId(e.target.value)}
                        >
                          {sources.map(p => {
                            const tags: string[] = []
                            if (p.is_baseline) tags.push(t('기준 프로젝트'))
                            if (p.is_current) tags.push(t('현재 프로젝트'))
                            if (p.has_custom_template) tags.push(t('커스텀 항목'))
                            if (p.versions.length > 0) tags.push(t('뷰 세팅 {{versionCount}}', { versionCount: p.versions.length }))
                            return (
                              <option key={p.project_id} value={p.project_id}>
                                {p.project_name}{tags.length ? ` (${tags.join(' · ')})` : ''}
                              </option>
                            )
                          })}
                        </select>
                      </label>

                      <label className="fp-reuse-field">
                        <span>{t('뷰 · Data Chain · AHB 원본 버전 (선택)')}</span>
                        <select
                          aria-label={t('원본 블록 버전 선택')}
                          value={selectedSourceVerId}
                          disabled={!selectedSourceProj?.versions.length}
                          onChange={e => setSelectedSourceVerId(e.target.value)}
                        >
                          {!selectedSourceProj?.versions.length && <option value="">{t('저장된 뷰 세팅 없음')}</option>}
                          {selectedSourceProj?.versions.map(v => {
                            const sameBlk = currentBlockName && v.block_name.trim().toLowerCase() === currentBlockName.trim().toLowerCase()
                            const vStep = normalizeDesignStep(v.design_stage || v.step)
                            const vEcoStage = normalizeDesignStep(v.eco_num)
                            const baseLabel = (v.net_ver || v.revision) ? formatCatalogVersionLabel(v) : v.fp_ver
                            const verDisp = vStep && vStep !== vEcoStage && (v.net_ver || v.revision)
                              ? `${baseLabel} · ${vStep.toUpperCase()}`
                              : baseLabel
                            return (
                              <option key={v.fp_version_id} value={v.fp_version_id}>
                                {v.block_name} · {verDisp} ({v.scope_kind === 'top' ? 'TOP' : 'Sub'})
                                {sameBlk ? ` ${t('★동일 블록명')}` : ''}
                                {` ${t('— 뷰 {{totalViewCount}} · 그룹 {{dataChainGroupCount}}', { totalViewCount: v.summary.total_view_count, dataChainGroupCount: v.summary.data_chain_group_count })}`}
                              </option>
                            )
                          })}
                        </select>
                      </label>
                    </div>

                    {selectedSourceProj && (
                      <div className="fp-reuse-preview">
                        <div className="fp-reuse-preview-head">
                          <span>
                            <strong>{selectedSourceProj.project_name}</strong> {t('체크리스트 미리보기 ({{isTop}} 기준)', { isTop: isTop ? 'TOP' : 'Sub-block' })}
                          </span>
                          <div className="fp-row-btns">
                            {selectedSourceProj.is_baseline && <Badge variant="secondary">{t('기준 프로젝트')}</Badge>}
                            <Badge variant="outline">{summarizeTpl(selectedSourceProj.checklist_template)}</Badge>
                          </div>
                        </div>
                        <ul className="fp-reuse-item-list">
                          {selectedSourceTplItems.map((it, i) => (
                            <li key={it.id} className={it.active ? undefined : 'is-inactive'}>
                              <span className="fp-reuse-item-num">{i + 1}</span>
                              <span className="fp-reuse-item-title">{dataText(it.title)}</span>
                              {!it.active && <Badge variant="outline">{t('비활성')}</Badge>}
                            </li>
                          ))}
                        </ul>

                        {loadingVerSettings ? (
                          <small className="text-muted-foreground">{t('선택 버전의 뷰·Data Chain 세팅을 읽는 중…')}</small>
                        ) : loadedSourceSettings && (
                          <div className="fp-reuse-chips">
                            <Badge variant="outline">{t('항목별 뷰 {{count}}개 ({{viewItemCount}}항목)', { count: loadedSourceSettings.summary.total_view_count, viewItemCount: loadedSourceSettings.summary.view_item_count })}</Badge>
                            {loadedSourceSettings.summary.data_chain_group_count > 0 && (
                              <Badge variant="outline">
                                {t('Data Chain 그룹 {{count}}개{{patternRuleCount}}', { count: loadedSourceSettings.summary.data_chain_group_count, patternRuleCount: loadedSourceSettings.summary.pattern_rule_count > 0 ? ` ${t('(패턴 {{patternRuleCount}})', { patternRuleCount: loadedSourceSettings.summary.pattern_rule_count })}` : '' })}
                              </Badge>
                            )}
                            {loadedSourceSettings.summary.custom_view_count > 0 && (
                              <Badge variant="outline">{t('추가 뷰 {{count}}개', { count: loadedSourceSettings.summary.custom_view_count })}</Badge>
                            )}
                            {loadedSourceSettings.summary.ahb_sram_count > 0 && (
                              <Badge variant="outline">{t('AHB SRAM {{count}}개', { count: loadedSourceSettings.summary.ahb_sram_count })}</Badge>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </section>

              <section className="fp-reuse-card">
                <h4>{t('2. 가져올 항목 및 적용 방식')}</h4>
                <div className="fp-reuse-opt-list">
                  <label className="fp-tpl-check">
                    <input type="checkbox" checked={includeTemplate} onChange={e => setIncludeTemplate(e.target.checked)} />
                    <span><strong>{t('체크리스트 항목 템플릿')}</strong> ({selectedSourceProj ? summarizeTpl(selectedSourceProj.checklist_template) : '—'})</span>
                  </label>
                  {includeTemplate && (
                    <div className="fp-reuse-subopts">
                      <label>
                        <span>{t('적용 스코프')}</span>
                        <select value={templateScope} onChange={e => setTemplateScope(e.target.value as 'current' | 'both')}>
                          <option value="current">{t('현재 스코프만 ({{isTop}})', { isTop: isTop ? 'TOP' : 'Sub-block' })}</option>
                          <option value="both">{t('프로젝트 전체 (TOP + Sub-block 모두)')}</option>
                        </select>
                      </label>
                      <label>
                        <span>{t('반영 방식')}</span>
                        <select value={templateMode} onChange={e => setTemplateMode(e.target.value as 'merge' | 'replace')}>
                          <option value="merge">{t('기존 항목에 병합 (권장 · 기존 판정 유지)')}</option>
                          <option value="replace">{t('덮어쓰기 (원본 구성 그대로 교체)')}</option>
                        </select>
                      </label>
                    </div>
                  )}

                  <label className="fp-tpl-check">
                    <input
                      type="checkbox"
                      disabled={!hasActiveVersion || !loadedSourceSettings || !(loadedSourceSettings.summary.total_view_count || loadedSourceSettings.summary.custom_view_count)}
                      checked={includeViews && Boolean(hasActiveVersion && loadedSourceSettings && (loadedSourceSettings.summary.total_view_count || loadedSourceSettings.summary.custom_view_count))}
                      onChange={e => setIncludeViews(e.target.checked)}
                    />
                    <span>
                      <strong>{t('항목별 뷰 · Data Chain 그룹 · CTS 표시 설정')}</strong>
                      <small className="text-muted-foreground"> {t('(패턴 → 정확 경로 → 이름 유사 3단계 자동 재매핑)')}</small>
                    </span>
                  </label>
                  {includeViews && hasActiveVersion && loadedSourceSettings && (loadedSourceSettings.summary.total_view_count > 0 || loadedSourceSettings.summary.custom_view_count > 0) && (
                    <div className="fp-reuse-subopts">
                      <label className="fp-tpl-check">
                        <input type="checkbox" checked={preserveCamera} onChange={e => setPreserveCamera(e.target.checked)} />
                        <span>{t('카메라(확대·이동 위치) 유지 (동일 Die 크기 파생 블록인 경우만 권장)')}</span>
                      </label>
                    </div>
                  )}

                  <label className="fp-tpl-check">
                    <input
                      type="checkbox"
                      disabled={!hasActiveVersion || !loadedSourceSettings || !loadedSourceSettings.summary.ahb_sram_count}
                      checked={includeAhb && Boolean(hasActiveVersion && loadedSourceSettings?.summary.ahb_sram_count)}
                      onChange={e => setIncludeAhb(e.target.checked)}
                    />
                    <span>
                      <strong>{t('AHB Bus Access SRAM 목록')}</strong>
                      {loadedSourceSettings?.summary.ahb_sram_count ? ` ${t('({{count}}개 · 이름 자동 매칭)', { count: loadedSourceSettings.summary.ahb_sram_count })}` : ` ${t('(원본 없음)')}`}
                    </span>
                  </label>
                </div>

                {replaceWarningCount > 0 && (
                  <div className="fp-reuse-warn-box">
                    <AlertTriangle size={13} aria-hidden="true" />
                    <span><Trans t={t} i18nKey="덮어쓰기 시 이미 판정/메모가 있는 {{count}}개 항목이 현재 템플릿 목록에서 제외됩니다. 기존 항목을 유지하려면 <strong>병합</strong>을 선택하세요." values={{ count: replaceWarningCount }} components={{ strong: <strong /> }} /></span>
                  </div>
                )}

                <div className="fp-reuse-actions">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !canWrite || !selectedSourceProj || (!includeTemplate && !includeViews && !includeAhb)}
                    onClick={() => void handleApplyFromProject(false)}
                  >
                    {t('현재 화면에 적용')}
                  </Button>
                  {hasActiveVersion && (
                    <Button
                      size="sm"
                      disabled={busy || !canWrite || !selectedSourceProj || (!includeTemplate && !includeViews && !includeAhb)}
                      onClick={() => void handleApplyFromProject(true)}
                    >
                      <Save size={13} />{t('적용 후 리뷰 저장')}
                    </Button>
                  )}
                </div>
              </section>
            </div>
          )}

          {/* ── TAB 2: Named Preset Library (Personal & Shared) ────────── */}
          {tab === 'presets' && (
            <div className="fp-reuse-section-stack">
              <section className="fp-reuse-card">
                <div className="fp-reuse-card-head">
                  <h4>{t('현재 설정을 프리셋으로 저장')}</h4>
                  <small className="text-muted-foreground">
                    {t('{{checklistTemplate}} · 뷰 {{totalViewCount}} · 그룹 {{dataChainGroupCount}}', { checklistTemplate: summarizeTpl(checklistTemplate), totalViewCount: currentSettingsSummary.total_view_count, dataChainGroupCount: currentSettingsSummary.data_chain_group_count })}
                  </small>
                </div>

                <div className="fp-reuse-grid-2">
                  <label className="fp-reuse-field">
                    <span>{t('프리셋 이름')}</span>
                    <input
                      type="text"
                      maxLength={120}
                      placeholder={t('예: Sub-block 표준 + CTS + DataChain')}
                      value={saveName}
                      onChange={e => setSaveName(e.target.value)}
                    />
                  </label>
                  <label className="fp-reuse-field">
                    <span>{t('저장 범위')}</span>
                    <select
                      aria-label={t('프리셋 저장 범위')}
                      value={saveScope}
                      onChange={e => setSaveScope(e.target.value as ChecklistPresetScope)}
                    >
                      <option value="personal">{t('내 프리셋 (본인 전용 · 모든 프로젝트에서 사용)')}</option>
                      {canManageShared && <option value="shared">{t('팀 표준 프리셋 (전체 공유 · 관리자)')}</option>}
                    </select>
                  </label>
                </div>

                <label className="fp-reuse-field">
                  <span>{t('설명 (선택)')}</span>
                  <input
                    type="text"
                    maxLength={500}
                    placeholder={t('용도·권장 대상 블록 등 간단한 메모')}
                    value={saveDesc}
                    onChange={e => setSaveDesc(e.target.value)}
                  />
                </label>

                <div className="fp-reuse-inline-checks">
                  <label className="fp-tpl-check">
                    <input type="checkbox" checked={saveIncTpl} onChange={e => setSaveIncTpl(e.target.checked)} />
                    <span>{t('체크리스트 항목 템플릿')}</span>
                  </label>
                  <label className="fp-tpl-check">
                    <input type="checkbox" checked={saveIncViews} onChange={e => setSaveIncViews(e.target.checked)} />
                    <span>{t('항목별 뷰 · Data Chain 패턴 · CTS 설정')}</span>
                  </label>
                  <label className="fp-tpl-check">
                    <input
                      type="checkbox"
                      disabled={saveScope === 'shared' || ahbSramList.length === 0}
                      checked={saveScope !== 'shared' && saveIncAhb && ahbSramList.length > 0}
                      onChange={e => setSaveIncAhb(e.target.checked)}
                    />
                    <span>{t('AHB SRAM 목록 ({{ahbSramListCount}})', { ahbSramListCount: ahbSramList.length })}</span>
                  </label>
                </div>

                {saveScope === 'shared' && (
                  <div className="fp-reuse-sec-note">
                    <ShieldCheck size={13} aria-hidden="true" />
                    <span>{t('보안 보호: 팀 표준 프리셋은 프로젝트별 인스턴스 경로·AHB SRAM 이름·카메라 좌표를 자동 제거하고, 항목 구성·레이어/CTS 설정·Data Chain 와일드카드 패턴만 공유합니다.')}</span>
                  </div>
                )}

                <div className="fp-reuse-actions">
                  <Button
                    size="sm"
                    disabled={savingPreset || !saveName.trim() || (!saveIncTpl && !saveIncViews && !(saveScope !== 'shared' && saveIncAhb))}
                    onClick={() => void handleSavePreset()}
                  >
                    <Bookmark size={13} /><StableLabel reserve={t('프리셋으로 저장')}>{savingPreset ? t('저장 중…') : t('프리셋으로 저장')}</StableLabel>
                  </Button>
                </div>
              </section>

              <section className="fp-reuse-card">
                <div className="fp-reuse-card-head">
                  <h4>{t('저장된 프리셋 불러오기')}</h4>
                  <div className="fp-reuse-filter-pills">
                    <button type="button" className={presetFilter === 'all' ? 'is-active' : undefined} onClick={() => setPresetFilter('all')}>
                      {t('전체 ({{enrichedCount}})', { enrichedCount: sharedPresets.length + personalPresets.length })}
                    </button>
                    <button type="button" className={presetFilter === 'shared' ? 'is-active' : undefined} onClick={() => setPresetFilter('shared')}>
                      {t('팀 표준 ({{sharedPresetCount}})', { sharedPresetCount: sharedPresets.length })}
                    </button>
                    <button type="button" className={presetFilter === 'personal' ? 'is-active' : undefined} onClick={() => setPresetFilter('personal')}>
                      {t('내 프리셋 ({{personalPresetCount}})', { personalPresetCount: personalPresets.length })}
                    </button>
                  </div>
                </div>

                <div className="fp-reuse-subopts fp-reuse-preset-opts">
                  <label>
                    <span>{t('항목 반영')}</span>
                    <select value={templateMode} onChange={e => setTemplateMode(e.target.value as 'merge' | 'replace')}>
                      <option value="merge">{t('기존에 병합')}</option>
                      <option value="replace">{t('덮어쓰기')}</option>
                    </select>
                  </label>
                  <label>
                    <span>{t('스코프')}</span>
                    <select value={templateScope} onChange={e => setTemplateScope(e.target.value as 'current' | 'both')}>
                      <option value="current">{t('현재 ({{isTop}})만', { isTop: isTop ? 'TOP' : 'Sub-block' })}</option>
                      <option value="both">{t('TOP + Sub 전체')}</option>
                    </select>
                  </label>
                  <label className="fp-tpl-check">
                    <input type="checkbox" checked={includeTemplate} onChange={e => setIncludeTemplate(e.target.checked)} />
                    <span>{t('항목')}</span>
                  </label>
                  <label className="fp-tpl-check">
                    <input type="checkbox" disabled={!hasActiveVersion} checked={includeViews && hasActiveVersion} onChange={e => setIncludeViews(e.target.checked)} />
                    <span>{t('뷰·패턴')}</span>
                  </label>
                  <label className="fp-tpl-check">
                    <input type="checkbox" disabled={!hasActiveVersion} checked={includeAhb && hasActiveVersion} onChange={e => setIncludeAhb(e.target.checked)} />
                    <span>AHB</span>
                  </label>
                </div>

                {presetsLoading ? (
                  <small className="text-muted-foreground">{t('프리셋을 불러오는 중…')}</small>
                ) : visiblePresets.length === 0 ? (
                  <small className="text-muted-foreground">{t('저장된 프리셋이 없습니다. 위에서 현재 설정을 프리셋으로 저장해 보세요.')}</small>
                ) : (
                  <div className="fp-reuse-preset-list">
                    {visiblePresets.map(preset => {
                      const canDel = preset.scope === 'personal' || canManageShared
                      return (
                        <div key={`${preset.scope}:${preset.id}`} className="fp-reuse-preset-row">
                          <div className="fp-reuse-preset-main">
                            <div className="fp-reuse-preset-title">
                              <Badge variant={preset.scope === 'shared' ? 'secondary' : 'outline'}>
                                {preset.scope === 'shared'
                                  ? <><Globe2 size={10} />{t('팀 표준')}</>
                                  : <><User size={10} />{t('내 프리셋')}</>}
                              </Badge>
                              <strong>{preset.name}</strong>
                              <small>{preset.updated_by} · {fmtDate(preset.updated_at)}</small>
                            </div>
                            {preset.description && <p className="fp-reuse-preset-desc">{preset.description}</p>}
                            <div className="fp-reuse-chips">
                              {preset.checklist_template && <Badge variant="outline">{summarizeTpl(preset.checklist_template)}</Badge>}
                              {preset.summary.total_view_count > 0 && <Badge variant="outline">{t('뷰 {{count}}개', { count: preset.summary.total_view_count })}</Badge>}
                              {preset.summary.pattern_rule_count > 0 && <Badge variant="outline">{t('DataChain 패턴 {{count}}개', { count: preset.summary.pattern_rule_count })}</Badge>}
                              {preset.summary.data_chain_group_count > 0 && preset.summary.pattern_rule_count === 0 && (
                                <Badge variant="outline">{t('DataChain 그룹 {{count}}개', { count: preset.summary.data_chain_group_count })}</Badge>
                              )}
                              {preset.summary.ahb_sram_count > 0 && <Badge variant="outline">{t('AHB {{count}}개', { count: preset.summary.ahb_sram_count })}</Badge>}
                              {preset.source_project_name && <small className="text-muted-foreground">{t('출처: {{sourceProjectName}}{{sourceBlockName}}', { sourceProjectName: preset.source_project_name, sourceBlockName: preset.source_block_name ? `/${preset.source_block_name}` : '' })}</small>}
                            </div>
                          </div>
                          <div className="fp-reuse-preset-btns">
                            <Button
                              size="sm"
                              disabled={busy || !canWrite}
                              onClick={() => void handleApplyPreset(preset, false)}
                            >
                              {t('적용')}
                            </Button>
                            {canDel && (
                              <button
                                type="button"
                                className="fp-icon-btn"
                                title={t('프리셋 삭제')}
                                aria-label={t('{{label}} 삭제', { label: preset.name })}
                                onClick={() => void handleDeletePreset(preset)}
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* ── TAB 3: Viewer Preset Library (Single View & Window Tabsets) ── */}
          {tab === 'viewer-presets' && (
            <div className="fp-reuse-section-stack">
              <section className="fp-reuse-card">
                <div className="fp-reuse-card-head">
                  <h4>{t('현재 뷰어 상태를 프리셋으로 저장')}</h4>
                  <small className="text-muted-foreground">{t('열린 Window 탭 {{count}}개 · 체크리스트와 독립 적용', { count: openWindowTabCount })}</small>
                </div>

                <div className="fp-reuse-inline-checks">
                  <label className="fp-tpl-check">
                    <input
                      type="radio"
                      name="vp-save-kind"
                      checked={vpSaveKind === 'single'}
                      onChange={() => setVpSaveKind('single')}
                    />
                    <span><strong>{t('현재 뷰 (단일)')}</strong> {t('— 지금 화면의 레이어·색상·Density·Instance 색칠·CTS 설정')}</span>
                  </label>
                  <label className="fp-tpl-check">
                    <input
                      type="radio"
                      name="vp-save-kind"
                      disabled={openWindowTabCount < 1}
                      checked={vpSaveKind === 'tabset'}
                      onChange={() => setVpSaveKind('tabset')}
                    />
                    <span><strong>{t('열린 Window 탭 세트 ({{count}}개)', { count: openWindowTabCount })}</strong> {t('— 탭 이름·순서·각 뷰 구성을 한 번에 저장')}</span>
                  </label>
                </div>

                <div className="fp-reuse-grid-2">
                  <label className="fp-reuse-field">
                    <span>{t('뷰어 프리셋 이름')}</span>
                    <input
                      type="text"
                      maxLength={120}
                      placeholder={vpSaveKind === 'tabset' ? t('예: 기본 · BIST · Density 3탭 세트') : t('예: BIST 그룹 + Halo 점검')}
                      value={vpSaveName}
                      onChange={e => setVpSaveName(e.target.value)}
                    />
                  </label>
                  <label className="fp-reuse-field">
                    <span>{t('저장 범위')}</span>
                    <select
                      aria-label={t('뷰어 프리셋 저장 범위')}
                      value={canManageSharedViewerPresets ? vpSaveScope : 'personal'}
                      onChange={e => setVpSaveScope(e.target.value as ChecklistPresetScope)}
                    >
                      <option value="personal">{t('내 프리셋 (본인 전용 · 모든 프로젝트 공용)')}</option>
                      {canManageSharedViewerPresets && <option value="shared">{t('팀 표준 프리셋 (전체 공유 · 관리자)')}</option>}
                    </select>
                  </label>
                </div>

                <label className="fp-reuse-field">
                  <span>{t('설명 (선택)')}</span>
                  <input
                    type="text"
                    maxLength={500}
                    placeholder={t('용도·추천 PnR Step 등 간단한 메모')}
                    value={vpSaveDesc}
                    onChange={e => setVpSaveDesc(e.target.value)}
                  />
                </label>

                {canManageSharedViewerPresets && vpSaveScope === 'shared' && (
                  <div className="fp-reuse-sec-note">
                    <ShieldCheck size={13} aria-hidden="true" />
                    <span>{t('보안 보호: 팀 표준 뷰어 프리셋은 프로젝트별 인스턴스 경로·선택 상태·카메라 좌표·CTS Clock/Bound 이름을 자동 제거하고 레이어·색상·Density·CTS 표시 모드·와일드카드 패턴만 공유합니다.')}</span>
                  </div>
                )}

                <div className="fp-reuse-actions">
                  <Button
                    size="sm"
                    disabled={vpSaving || !hasActiveVersion || !vpSaveName.trim()}
                    onClick={() => void handleSaveViewerPresetInDialog()}
                  >
                    <Bookmark size={13} /><StableLabel reserve={t('뷰어 프리셋으로 저장')}>{vpSaving ? t('저장 중…') : t('뷰어 프리셋으로 저장')}</StableLabel>
                  </Button>
                </div>
              </section>

              <section className="fp-reuse-card">
                <div className="fp-reuse-card-head">
                  <h4>{t('저장된 뷰어 프리셋')}</h4>
                  <div className="fp-row-btns">
                    <div className="fp-reuse-filter-pills">
                      <button type="button" className={vpFilter === 'all' ? 'is-active' : undefined} onClick={() => setVpFilter('all')}>
                        {t('전체 ({{enrichedCount}})', { enrichedCount: sharedViewerPresets.length + personalViewerPresets.length })}
                      </button>
                      <button type="button" className={vpFilter === 'shared' ? 'is-active' : undefined} onClick={() => setVpFilter('shared')}>
                        {t('팀 표준 ({{sharedPresetCount}})', { sharedPresetCount: sharedViewerPresets.length })}
                      </button>
                      <button type="button" className={vpFilter === 'personal' ? 'is-active' : undefined} onClick={() => setVpFilter('personal')}>
                        {t('내 프리셋 ({{personalPresetCount}})', { personalPresetCount: personalViewerPresets.length })}
                      </button>
                    </div>
                    <button type="button" className="fp-link-btn" onClick={() => void onRefreshViewerPresets()} disabled={viewerPresetsLoading}>
                      <RefreshCw size={11} aria-hidden="true" />{t('새로고침')}
                    </button>
                  </div>
                </div>

                <div className="fp-reuse-subopts fp-reuse-preset-opts">
                  <label className="fp-tpl-check">
                    <input
                      type="checkbox"
                      checked={vpPreserveCamera}
                      onChange={e => setVpPreserveCamera(e.target.checked)}
                    />
                    <span>{t('카메라(확대·이동 위치) 유지 (동일 Die 크기 버전 간 비교 시 권장)')}</span>
                  </label>
                </div>

                {viewerPresetsLoading && visibleViewerPresets.length === 0 ? (
                  <small className="text-muted-foreground">{t('뷰어 프리셋을 불러오는 중…')}</small>
                ) : visibleViewerPresets.length === 0 ? (
                  <small className="text-muted-foreground">{t('저장된 뷰어 프리셋이 없습니다. 위에서 현재 뷰나 열린 Window 탭 세트를 저장해 보세요.')}</small>
                ) : (
                  <div className="fp-reuse-preset-list">
                    {visibleViewerPresets.map(preset => {
                      const canDel = preset.scope === 'personal' || canManageSharedViewerPresets
                      const isTabset = preset.preset_kind === 'tabset'
                      const tags = formatViewerPresetTags(preset.summary, preset.preset_kind)
                      return (
                        <div key={`${preset.scope}:${preset.id}`} className="fp-reuse-preset-row">
                          <div className="fp-reuse-preset-main">
                            <div className="fp-reuse-preset-title">
                              <Badge variant={preset.scope === 'shared' ? 'secondary' : 'outline'}>
                                {preset.scope === 'shared'
                                  ? <><Globe2 size={10} />{t('팀 표준')}</>
                                  : <><User size={10} />{t('내 프리셋')}</>}
                              </Badge>
                              <Badge variant="outline">
                                {isTabset ? <><LayoutGrid size={10} />{t('탭 세트 ({{viewCount}})', { viewCount: preset.views.length })}</> : t('단일 뷰')}
                              </Badge>
                              <strong>{preset.name}</strong>
                              <small>{preset.updated_by} · {fmtDate(preset.updated_at)}</small>
                            </div>
                            {preset.description && <p className="fp-reuse-preset-desc">{preset.description}</p>}
                            <div className="fp-reuse-chips">
                              {tags.map(tag => (
                                <Badge key={tag} variant="outline">{tag}</Badge>
                              ))}
                              {isTabset && (
                                <small className="text-muted-foreground">{t('탭: {{views}}', { views: preset.views.map(v => v.title).join(' · ') })}</small>
                              )}
                              {preset.source_project_name && (
                                <small className="text-muted-foreground">{t('출처: {{sourceProjectName}}{{sourceBlockName}}', { sourceProjectName: preset.source_project_name, sourceBlockName: preset.source_block_name ? `/${preset.source_block_name}` : '' })}</small>
                              )}
                            </div>
                          </div>
                          <div className="fp-reuse-preset-btns">
                            {isTabset ? (
                              <>
                                <Button
                                  size="sm"
                                  disabled={!hasActiveVersion}
                                  title={t('기존 Window 탭을 이 세트로 교체 (체크리스트 탭은 유지)')}
                                  onClick={() => handleApplyViewerPresetInDialog(preset, 'replace-windows', preset.scope === 'shared' ? `${t('[팀 표준]')} ` : `${t('[내 프리셋]')} `)}
                                >
                                  {t('세트 적용')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={!hasActiveVersion}
                                  title={t('현재 탭을 유지하고 뒤에 추가')}
                                  onClick={() => handleApplyViewerPresetInDialog(preset, 'append-tabs', preset.scope === 'shared' ? `${t('[팀 표준]')} ` : `${t('[내 프리셋]')} `)}
                                >
                                  <Plus size={12} />{t('추가')}
                                </Button>
                              </>
                            ) : (
                              <>
                                <Button
                                  size="sm"
                                  disabled={!hasActiveVersion}
                                  onClick={() => handleApplyViewerPresetInDialog(preset, 'current', preset.scope === 'shared' ? `${t('[팀 표준]')} ` : `${t('[내 프리셋]')} `)}
                                >
                                  {t('적용')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={!hasActiveVersion}
                                  title={t('새 Window 탭으로 열기')}
                                  onClick={() => handleApplyViewerPresetInDialog(preset, 'new-tab', preset.scope === 'shared' ? `${t('[팀 표준]')} ` : `${t('[내 프리셋]')} `)}
                                >
                                  <Plus size={12} />{t('새 탭')}
                                </Button>
                              </>
                            )}
                            <button
                              type="button"
                              className="fp-icon-btn"
                              title={t('이 프리셋을 JSON 파일로 내보내기')}
                              aria-label={t('{{name}} JSON 내보내기', { name: preset.name })}
                              onClick={() => handleDownloadViewerPresetJson(preset)}
                            >
                              <Download size={13} />
                            </button>
                            {canDel && (
                              <button
                                type="button"
                                className="fp-icon-btn"
                                title={t('뷰어 프리셋 삭제')}
                                aria-label={t('{{label}} 삭제', { label: preset.name })}
                                onClick={() => void handleDeleteViewerPresetInDialog(preset)}
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* ── TAB 4: JSON Export / Import ────────────────────────────── */}
          {tab === 'json' && (
            <div className="fp-reuse-section-stack">
              <section className="fp-reuse-card">
                <div className="fp-reuse-card-head">
                  <h4>{t('현재 설정 JSON 내보내기')}</h4>
                  <div className="fp-reuse-filter-pills">
                    <button
                      type="button"
                      className={jsonExportMode === 'checklist' ? 'is-active' : undefined}
                      onClick={() => setJsonExportMode('checklist')}
                    >
                      {t('체크리스트 설정')}
                    </button>
                    <button
                      type="button"
                      disabled={!hasActiveVersion}
                      className={jsonExportMode === 'viewer-single' ? 'is-active' : undefined}
                      onClick={() => setJsonExportMode('viewer-single')}
                    >
                      {t('뷰어 (현재 뷰)')}
                    </button>
                    <button
                      type="button"
                      disabled={!hasActiveVersion || openWindowTabCount < 1}
                      className={jsonExportMode === 'viewer-tabset' ? 'is-active' : undefined}
                      onClick={() => setJsonExportMode('viewer-tabset')}
                    >
                      {t('뷰어 (Window {{openWindowTabCount}}탭)', { openWindowTabCount })}
                    </button>
                  </div>
                </div>
                <div className="fp-reuse-inline-checks">
                  {jsonExportMode === 'checklist' && (
                    <>
                      <label className="fp-tpl-check">
                        <input type="checkbox" checked={jsonExpTpl} onChange={e => setJsonExpTpl(e.target.checked)} />
                        <span>{t('체크리스트 항목 템플릿')}</span>
                      </label>
                      <label className="fp-tpl-check">
                        <input type="checkbox" checked={jsonExpViews} onChange={e => setJsonExpViews(e.target.checked)} />
                        <span>{t('항목별 뷰 · Data Chain · CTS 설정')}</span>
                      </label>
                      <label className="fp-tpl-check">
                        <input
                          type="checkbox"
                          disabled={jsonExpStrip || ahbSramList.length === 0}
                          checked={!jsonExpStrip && jsonExpAhb && ahbSramList.length > 0}
                          onChange={e => setJsonExpAhb(e.target.checked)}
                        />
                        <span>{t('AHB SRAM 목록 ({{ahbSramListCount}})', { ahbSramListCount: ahbSramList.length })}</span>
                      </label>
                    </>
                  )}
                  <label className="fp-tpl-check">
                    <input type="checkbox" checked={jsonExpStrip} onChange={e => setJsonExpStrip(e.target.checked)} />
                    <span>{t('프로젝트별 경로 제외 (외부/타팀 공유용)')}</span>
                  </label>
                </div>
                <div className="fp-reuse-actions">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={jsonExportMode === 'checklist' ? (!jsonExpTpl && !jsonExpViews && !jsonExpAhb) : !hasActiveVersion}
                    onClick={handleDownloadJson}
                  >
                    <Download size={13} />{t('JSON 파일 다운로드')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={jsonExportMode === 'checklist' ? (!jsonExpTpl && !jsonExpViews && !jsonExpAhb) : !hasActiveVersion}
                    onClick={() => void handleCopyJson()}
                  >
                    {jsonCopied ? <><Check size={13} />{t('복사됨')}</> : <><Copy size={13} />{t('클립보드 복사')}</>}
                  </Button>
                </div>
              </section>

              <section className="fp-reuse-card">
                <div className="fp-reuse-card-head">
                  <h4>{t('JSON 파일 / 텍스트에서 가져오기')}</h4>
                  <div>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".json,application/json"
                      className="sr-only"
                      onChange={e => {
                        void handleJsonFilePick(e.target.files?.[0] || null)
                        e.currentTarget.value = ''
                      }}
                    />
                    <Button size="sm" variant="outline" onClick={() => fileInputRef.current?.click()}>
                      <Upload size={12} />{t('파일 선택')}
                    </Button>
                  </div>
                </div>

                <textarea
                  rows={5}
                  className="fp-reuse-json-area"
                  placeholder={t('체크리스트 설정 JSON 또는 뷰어 프리셋 JSON을 붙여넣거나 위 "파일 선택"으로 불러오세요.')}
                  value={jsonPasteText}
                  onChange={e => handleJsonTextChange(e.target.value)}
                />
                {jsonParseErr && <small className="fp-reuse-err-inline">{jsonParseErr}</small>}
                {jsonViewerParsed && (() => {
                  const sum = summarizeViewerPresetViews(jsonViewerParsed.views)
                  const tags = formatViewerPresetTags(sum, jsonViewerParsed.preset_kind)
                  const isTabset = jsonViewerParsed.preset_kind === 'tabset'
                  const label = jsonViewerParsed.name || jsonViewerParsed.source_label
                  return (
                    <div className="fp-reuse-preview">
                      <div className="fp-reuse-preview-head">
                        <span><strong>{label}</strong> {t('뷰어 프리셋 검증 완료')}</span>
                        <div className="fp-reuse-chips">
                          <Badge variant="secondary">{isTabset ? t('Window 탭 세트 ({{viewCount}})', { viewCount: jsonViewerParsed.views.length }) : t('단일 뷰')}</Badge>
                          {tags.map(tag => <Badge key={tag} variant="outline">{tag}</Badge>)}
                        </div>
                      </div>
                      {isTabset && (
                        <small className="text-muted-foreground">{t('탭 구성: {{views}}', { views: jsonViewerParsed.views.map(v => v.title).join(' · ') })}</small>
                      )}
                      <div className="fp-reuse-subopts">
                        <label className="fp-tpl-check">
                          <input type="checkbox" checked={vpPreserveCamera} onChange={e => setVpPreserveCamera(e.target.checked)} />
                          <span>{t('카메라(확대·이동 위치) 유지')}</span>
                        </label>
                      </div>
                      <div className="fp-reuse-actions">
                        {isTabset ? (
                          <>
                            <Button
                              size="sm"
                              disabled={!hasActiveVersion}
                              onClick={() => handleApplyViewerPresetInDialog({
                                name: label,
                                preset_kind: 'tabset',
                                views: jsonViewerParsed.views,
                                active_view_index: jsonViewerParsed.active_view_index,
                              }, 'replace-windows', '[JSON] ')}
                            >
                              {t('Window 탭 세트 적용')}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={!hasActiveVersion}
                              onClick={() => handleApplyViewerPresetInDialog({
                                name: label,
                                preset_kind: 'tabset',
                                views: jsonViewerParsed.views,
                                active_view_index: jsonViewerParsed.active_view_index,
                              }, 'append-tabs', '[JSON] ')}
                            >
                              <Plus size={12} />{t('기존 탭에 추가')}
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button
                              size="sm"
                              disabled={!hasActiveVersion}
                              onClick={() => handleApplyViewerPresetInDialog({
                                name: label,
                                preset_kind: 'single',
                                views: jsonViewerParsed.views,
                                active_view_index: 0,
                              }, 'current', '[JSON] ')}
                            >
                              {t('현재 탭에 적용')}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={!hasActiveVersion}
                              onClick={() => handleApplyViewerPresetInDialog({
                                name: label,
                                preset_kind: 'single',
                                views: jsonViewerParsed.views,
                                active_view_index: 0,
                              }, 'new-tab', '[JSON] ')}
                            >
                              <Plus size={12} />{t('새 Window 탭 열기')}
                            </Button>
                          </>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={vpSaving}
                          onClick={() => void handleSaveViewerJsonToLibrary()}
                        >
                          <Bookmark size={12} /><StableLabel reserve={t('내 프리셋에 저장')}>{vpSaving ? t('저장 중…') : t('내 프리셋에 저장')}</StableLabel>
                        </Button>
                      </div>
                    </div>
                  )
                })()}
                {jsonParsed && (() => {
                  const sum = summarizeChecklistViewsClient(
                    jsonParsed.checklist_views || {},
                    jsonParsed.custom_views || [],
                    jsonParsed.ahb_sram_list || [],
                  )
                  return (
                    <div className="fp-reuse-preview">
                      <div className="fp-reuse-preview-head">
                        <span><strong>{jsonParsed.source_label}</strong> {t('검증 완료')}</span>
                        <div className="fp-reuse-chips">
                          {jsonParsed.checklist_template && <Badge variant="outline">{summarizeTpl(jsonParsed.checklist_template)}</Badge>}
                          {sum.total_view_count > 0 && <Badge variant="outline">{t('뷰 {{count}}개', { count: sum.total_view_count })}</Badge>}
                          {sum.data_chain_group_count > 0 && <Badge variant="outline">{t('DataChain 그룹 {{count}}개', { count: sum.data_chain_group_count })}</Badge>}
                          {sum.ahb_sram_count > 0 && <Badge variant="outline">{t('AHB {{count}}개', { count: sum.ahb_sram_count })}</Badge>}
                        </div>
                      </div>
                      <div className="fp-reuse-subopts">
                        <label>
                          <span>{t('스코프')}</span>
                          <select value={templateScope} onChange={e => setTemplateScope(e.target.value as 'current' | 'both')}>
                            <option value="current">{t('현재 ({{isTop}})만', { isTop: isTop ? 'TOP' : 'Sub-block' })}</option>
                            <option value="both">{t('TOP + Sub 전체')}</option>
                          </select>
                        </label>
                        <label>
                          <span>{t('항목 반영')}</span>
                          <select value={templateMode} onChange={e => setTemplateMode(e.target.value as 'merge' | 'replace')}>
                            <option value="merge">{t('기존에 병합 (권장)')}</option>
                            <option value="replace">{t('덮어쓰기')}</option>
                          </select>
                        </label>
                      </div>
                      <div className="fp-reuse-actions">
                        <Button size="sm" disabled={busy || !canWrite} onClick={() => void handleApplyJson(false)}>
                          {t('JSON 설정 적용')}
                        </Button>
                        {hasActiveVersion && (
                          <Button size="sm" variant="outline" disabled={busy || !canWrite} onClick={() => void handleApplyJson(true)}>
                            <Save size={13} />{t('적용 후 리뷰 저장')}
                          </Button>
                        )}
                      </div>
                    </div>
                  )
                })()}
              </section>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
