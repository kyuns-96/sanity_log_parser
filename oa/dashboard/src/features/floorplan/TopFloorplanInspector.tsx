import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Box,
  Cable,
  Database,
  Download,
  FilePlus2,
  FileSpreadsheet,
  Layers,
  LoaderCircle,
  Pentagon,
  Plus,
  RefreshCw,
  Save,
  Shapes,
  Scissors,
  Search,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { downloadText } from '@/lib/download'
import { clamp, round1, round2 } from '@/lib/math'
import type { Orient, PinMarker } from './floorplanApi'
import {
  TOP_BUS_PROTOCOLS,
  TOP_BUS_PROTOCOL_COLORS,
  TOP_IO_INST,
  TOP_SUBBLOCK_PALETTE,
  computeAutoFitSize,
  computeSubblockUtil,
  computeTopPlanSummary,
  evaluateTopPlanCollisions,
  exportTopPlanCsv,
  exportTopPlanTcl,
  inferProtocolFromName,
  matchTopCatalogBlock,
  parseTopBusCsv,
  resizeBusLinksForSubblock,
  resizeSubblockEntry,
  utilSeverityColor,
  type ResolvedTopBusGeometry,
  type SubblockMacroLayoutResult,
  type TopBusLink,
  type TopBusProtocol,
  type TopCatalogData,
  type TopFloorplanPlan,
  type TopSubblockBundle,
  type TopSubblockEntry,
} from './topFloorplan'
import {
  carveCornerNotchWithMacroClamp,
  clampNumericSubblockResize,
  countCornerVertices,
  getSubblockLocalPolygon,
  polygonAreaRatio,
  resetSubblockToRectangle,
  worldCornerToLocalCorner,
  type CornerKey,
} from './topFloorplanPolygon'
import { readableTextOn } from './topBusLabelLayout'
import { Trans, useTranslation } from 'react-i18next'

export type TopInspectorTab = 'subblocks' | 'buses' | 'summary'

interface TopFloorplanInspectorProps {
  plan: TopFloorplanPlan
  catalog: TopCatalogData | null
  bundlesByFpId: Record<string, TopSubblockBundle>
  macroLayoutsByInst: Record<string, SubblockMacroLayoutResult>
  loadingBundleFpId: string
  resolvedBuses: ResolvedTopBusGeometry[]
  selectedInst: string
  onSelectInst: (inst: string) => void
  selectedBusId: string
  onSelectBusId: (busId: string) => void
  hoveredBusId: string
  onHoverBusId: (busId: string) => void
  focusConnectedOnly: boolean
  onToggleFocusConnectedOnly: () => void
  protocolFilter: TopBusProtocol | 'ALL'
  onProtocolFilterChange: (p: TopBusProtocol | 'ALL') => void
  inspectorTab: TopInspectorTab
  onInspectorTabChange: (t: TopInspectorTab) => void
  onCommitPlanChange: (next: TopFloorplanPlan) => void
  onSwapSubblockToRealDb: (instName: string, blockId: string, blockName: string, fpVersionId: string) => Promise<void>
  onSwitchSubblockToBlackbox: (instName: string) => void
  onSavePlan: () => Promise<boolean>
  onDeletePlan: (planId: string) => Promise<void>
  onSelectSavedPlan: (planId: string) => void
  onCreateBlankPlan: (dieW: number, dieH: number, populateBlocks: boolean) => void
  onResetFromBaseDef?: () => void
  hasBaseDef: boolean
  savingPlan: boolean
  isDirty: boolean
  canWrite: boolean
  onFocusPoint: (x: number, y: number) => void
  onOpenAutoPartition?: () => void
  onOpenVisioExport?: () => void
  onOpenVisioImport?: () => void
  onOpenDrawing?: () => void
  onNotify?: (msg: string) => void
}

const ORIENTS: Orient[] = ['N', 'S', 'E', 'W', 'FN', 'FS', 'FE', 'FW']
const SIDES: ('L' | 'R' | 'B' | 'T')[] = ['L', 'R', 'B', 'T']

function fmtArea(um2: number): string {
  if (!Number.isFinite(um2) || um2 <= 0) return '0 µm²'
  if (um2 >= 1_000_000) return `${(um2 / 1_000_000).toFixed(3)} mm²`
  return `${Math.round(um2).toLocaleString()} µm²`
}

interface TopNumericInputProps {
  value: number
  min?: number
  max?: number
  step?: number
  disabled?: boolean
  resetKey?: string
  onCommit: (next: number) => void
}

/**
 * Controlled numeric input with local draft string while editing.
 * Never clamps or snaps mid-keystroke so users can clear (e.g. `200` -> ``) and retype (`300`)
 * freely without intermediate values snapping back to `min` or polluting Undo history.
 */
function TopNumericInput({ value, min, max, step, disabled, resetKey, onCommit }: TopNumericInputProps) {
  const formatVal = (n: number) => (Number.isFinite(n) ? String(n) : '')
  const [draft, setDraft] = useState<string>(() => formatVal(value))
  const [commitTick, setCommitTick] = useState(0)
  const focusedRef = useRef(false)
  const skipNextBlurRef = useRef(false)
  const lastCommittedRef = useRef<number>(value)

  useEffect(() => {
    focusedRef.current = false
    setDraft(formatVal(value))
    lastCommittedRef.current = value
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset draft when editing target switches
  }, [resetKey])

  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(formatVal(value))
      lastCommittedRef.current = value
    }
  }, [value, commitTick])

  const clampValue = (n: number) => {
    let next = n
    if (min !== undefined) next = Math.max(min, next)
    if (max !== undefined) next = Math.min(max, next)
    return next
  }

  const commitDraft = (raw: string) => {
    const trimmed = raw.trim()
    if (trimmed === '') {
      setDraft(formatVal(value))
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) {
      setDraft(formatVal(value))
      return
    }
    const next = clampValue(parsed)
    setDraft(formatVal(next))
    if (next !== value || next !== lastCommittedRef.current) {
      lastCommittedRef.current = next
      onCommit(next)
    }
    setCommitTick(t => t + 1)
  }

  return (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      value={draft}
      onFocus={() => {
        focusedRef.current = true
      }}
      onChange={e => {
        const raw = e.target.value
        setDraft(raw)
        // Only commit immediately for native spinner / ArrowUp / ArrowDown step changes (no typing inputType)
        const inputType = (e.nativeEvent as InputEvent | undefined)?.inputType
        if (!inputType && raw.trim() !== '') {
          const parsed = Number(raw.trim())
          if (Number.isFinite(parsed)) {
            const next = clampValue(parsed)
            if (next !== lastCommittedRef.current) {
              lastCommittedRef.current = next
              onCommit(next)
            }
          }
        }
      }}
      onBlur={() => {
        focusedRef.current = false
        if (skipNextBlurRef.current) {
          skipNextBlurRef.current = false
          return
        }
        commitDraft(draft)
      }}
      onKeyDown={e => {
        if (e.key === 'Enter') {
          e.preventDefault()
          skipNextBlurRef.current = true
          focusedRef.current = false
          commitDraft(draft)
          e.currentTarget.blur()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          skipNextBlurRef.current = true
          focusedRef.current = false
          setDraft(formatVal(value))
          e.currentTarget.blur()
        }
      }}
    />
  )
}

export function TopFloorplanInspector({
  plan,
  catalog,
  bundlesByFpId,
  macroLayoutsByInst,
  loadingBundleFpId,
  resolvedBuses,
  selectedInst,
  onSelectInst,
  selectedBusId,
  onSelectBusId,
  hoveredBusId,
  onHoverBusId,
  focusConnectedOnly,
  onToggleFocusConnectedOnly,
  protocolFilter,
  onProtocolFilterChange,
  inspectorTab,
  onInspectorTabChange,
  onCommitPlanChange,
  onSwapSubblockToRealDb,
  onSwitchSubblockToBlackbox,
  onSavePlan,
  onDeletePlan,
  onSelectSavedPlan,
  onCreateBlankPlan,
  onResetFromBaseDef,
  hasBaseDef,
  savingPlan,
  isDirty,
  canWrite,
  onFocusPoint,
  onOpenAutoPartition,
  onOpenVisioExport,
  onOpenVisioImport,
  onOpenDrawing,
  onNotify,
}: TopFloorplanInspectorProps) {
  const { t } = useTranslation()
  const [showNewBlankForm, setShowNewBlankForm] = useState(false)
  const [blankDieW, setBlankDieW] = useState('3000')
  const [blankDieH, setBlankDieH] = useState('2400')
  const [blankPopulate, setBlankPopulate] = useState(true)

  const [showAddBbForm, setShowAddBbForm] = useState(false)
  const [bbName, setBbName] = useState('')
  const [bbMaster, setBbMaster] = useState('')
  const [bbW, setBbW] = useState('600')
  const [bbH, setBbH] = useState('500')
  const [bbStdArea, setBbStdArea] = useState('160000')
  const [bbMacroArea, setBbMacroArea] = useState('35000')

  const [newPinName, setNewPinName] = useState('')
  const [newPinDir, setNewPinDir] = useState<PinMarker['direction']>('INOUT')
  const [newPinSide, setNewPinSide] = useState<'L' | 'R' | 'B' | 'T'>('R')

  const [busSearch, setBusSearch] = useState('')
  const [busSourceFilter, setBusSourceFilter] = useState<'all' | TopBusLink['source']>('all')
  const [showAddBusForm, setShowAddBusForm] = useState(false)
  const [busFormName, setBusFormName] = useState('AHB_M0')
  const [busFormProto, setBusFormProto] = useState<TopBusProtocol>('AHB')
  const [busFormSrc, setBusFormSrc] = useState('')
  const [busFormDst, setBusFormDst] = useState('')
  const [busFormBits, setBusFormBits] = useState('128')
  const [busFormSrcSide, setBusFormSrcSide] = useState<'AUTO' | 'L' | 'R' | 'B' | 'T'>('R')
  const [busFormDstSide, setBusFormDstSide] = useState<'AUTO' | 'L' | 'R' | 'B' | 'T'>('L')

  const [showCsvImport, setShowCsvImport] = useState(false)
  const [csvText, setCsvText] = useState('')
  const [csvErrors, setCsvErrors] = useState<string[]>([])
  const [expandedBusId, setExpandedBusId] = useState('')

  const unitArea = catalog?.unit_area ?? null
  const nonTopCatalogBlocks = useMemo(
    () => (catalog?.blocks || []).filter(b => !b.is_top),
    [catalog?.blocks],
  )
  const allCatalogBlocks = catalog?.blocks || []

  const selectedSb = useMemo(
    () => plan.subblocks.find(s => s.inst_name === selectedInst) || null,
    [plan.subblocks, selectedInst],
  )
  const selectedUtil = useMemo(
    () => (selectedSb ? computeSubblockUtil(selectedSb, plan.target_util_pct) : null),
    [selectedSb, plan.target_util_pct, t],
  )
  const selectedBundle = selectedSb?.bound_fp_version_id ? bundlesByFpId[selectedSb.bound_fp_version_id] : undefined
  const selectedMacroLayout = selectedSb ? macroLayoutsByInst[selectedSb.inst_name] : undefined

  const collisions = useMemo(() => evaluateTopPlanCollisions(plan), [plan])
  const summary = useMemo(() => computeTopPlanSummary(plan, resolvedBuses), [plan, resolvedBuses, t])
  const macroOverflowBlocks = useMemo(
    () => plan.subblocks.filter(sb => (macroLayoutsByInst[sb.inst_name]?.overflowCount || 0) > 0),
    [plan.subblocks, macroLayoutsByInst],
  )

  const updateSubblock = (instName: string, updater: (sb: TopSubblockEntry) => TopSubblockEntry) => {
    const prev = plan.subblocks.find(s => s.inst_name === instName)
    if (!prev) return
    const nextSb = updater(prev)
    let nextLinks = plan.bus_links
    if (nextSb.inst_name !== prev.inst_name) {
      nextLinks = nextLinks.map(l => ({
        ...l,
        src_inst: l.src_inst === prev.inst_name ? nextSb.inst_name : l.src_inst,
        dst_inst: l.dst_inst === prev.inst_name ? nextSb.inst_name : l.dst_inst,
      }))
    }
    if (Math.abs(nextSb.width - prev.width) > 1e-4 || Math.abs(nextSb.height - prev.height) > 1e-4) {
      nextLinks = resizeBusLinksForSubblock(nextLinks, nextSb.inst_name, prev.width, prev.height, nextSb.width, nextSb.height)
    }
    const nextSubblocks = plan.subblocks.map(s => (s.inst_name === instName ? nextSb : s))
    onCommitPlanChange({ ...plan, subblocks: nextSubblocks, bus_links: nextLinks })
    if (nextSb.inst_name !== prev.inst_name && selectedInst === prev.inst_name) {
      onSelectInst(nextSb.inst_name)
    }
  }

  const handleResizeNumeric = (sb: TopSubblockEntry, nextW: number, nextH: number) => {
    if (sb.kind !== 'subblock' || !Number.isFinite(nextW) || !Number.isFinite(nextH) || nextW < 20 || nextH < 20) return
    const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
    const guarded = clampNumericSubblockResize(sb, nextW, nextH, bundle)
    if (guarded.clamped && guarded.clampReason) {
      onNotify?.(guarded.clampReason)
    }
    updateSubblock(sb.inst_name, () => guarded.subblock)
  }

  const handleRestoreOriginalDb = (sb: TopSubblockEntry, bundle: TopSubblockBundle) => {
    if (!sb.orig_db_width || !sb.orig_db_height) return
    const origPoly: [number, number][] | null = bundle.die_polygon && bundle.die_polygon.length >= 3
      ? bundle.die_polygon.map(([px, py]) => [
          round2(px - bundle.die_bbox[0]),
          round2(py - bundle.die_bbox[1]),
        ])
      : null
    updateSubblock(sb.inst_name, cur => {
      const resized = resizeSubblockEntry(cur, sb.orig_db_width!, sb.orig_db_height!)
      return { ...resized, core_margin_um: 0, polygon: origPoly }
    })
  }

  const handleCarveCorner = (sb: TopSubblockEntry, worldCorner: CornerKey) => {
    const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
    const localCorner = worldCornerToLocalCorner(worldCorner, sb.orient)
    const res = carveCornerNotchWithMacroClamp(sb, localCorner, bundle, 10)
    if (!res.subblock) {
      onNotify?.(res.reason || t('이 코너를 L자로 깎을 수 없습니다.'))
      return
    }
    updateSubblock(sb.inst_name, () => res.subblock!)
  }

  const handleResetToRect = (sb: TopSubblockEntry) => {
    updateSubblock(sb.inst_name, cur => resetSubblockToRectangle(cur))
  }

  const handleScaleNudge = (sb: TopSubblockEntry, areaFactor: number) => {
    if (sb.kind !== 'subblock') return
    const dimScale = Math.sqrt(areaFactor)
    handleResizeNumeric(sb, round1(sb.width * dimScale), round1(sb.height * dimScale))
  }

  const handleAutoFitUtil = (sb: TopSubblockEntry, axis: 'both' | 'width' | 'height') => {
    if (sb.kind !== 'subblock') return
    const target = sb.target_util_pct ?? plan.target_util_pct
    const layout = macroLayoutsByInst[sb.inst_name]
    const fitted = computeAutoFitSize(
      sb,
      target,
      axis,
      layout && layout.totalCount > 0
        ? { minWidth: layout.minRequiredWidth, minHeight: layout.minRequiredHeight }
        : undefined,
    )
    if (!fitted) return
    handleResizeNumeric(sb, fitted.width, fitted.height)
  }

  const handleAddBlackbox = () => {
    const rawName = (bbName.trim() || `u_blk_${plan.subblocks.length + 1}`).replace(/\s+/g, '_')
    let inst = rawName
    let n = 2
    const existing = new Set(plan.subblocks.map(s => s.inst_name))
    while (existing.has(inst)) inst = `${rawName}_${n++}`
    const w = Math.max(40, Number(bbW) || 500)
    const h = Math.max(40, Number(bbH) || 400)
    const stdA = Math.max(0, Number(bbStdArea) || 0)
    const macA = Math.max(0, Number(bbMacroArea) || 0)
    const master = bbMaster.trim() || inst.replace(/^u_/i, '').toUpperCase()
    const matchedBlk = matchTopCatalogBlock(inst, master, nonTopCatalogBlocks)
    const nextEntry: TopSubblockEntry = {
      id: inst,
      inst_name: inst,
      master,
      kind: 'subblock',
      mode: 'blackbox',
      llx: Math.max(20, Math.round((plan.die_width_um - w) * 0.5)),
      lly: Math.max(20, Math.round((plan.die_height_um - h) * 0.5)),
      width: w,
      height: h,
      orient: 'N',
      halo_um: [15, 15, 15, 15],
      core_margin_um: 0,
      polygon: null,
      color: TOP_SUBBLOCK_PALETTE[plan.subblocks.length % TOP_SUBBLOCK_PALETTE.length],
      locked: false,
      bound_block_id: matchedBlk?.block_id ?? null,
      bound_block_name: matchedBlk?.block_name ?? null,
      est_std_area_um2: stdA,
      est_macro_area_um2: macA,
      area_source: 'manual',
      target_util_pct: null,
      custom_pins: [],
    }
    onCommitPlanChange({ ...plan, subblocks: [...plan.subblocks, nextEntry] })
    onSelectInst(inst)
    setShowAddBbForm(false)
    setBbName('')
    setBbMaster('')
  }

  const handleDeleteSubblock = (instName: string) => {
    const nextSubblocks = plan.subblocks.filter(s => s.inst_name !== instName)
    const nextLinks = plan.bus_links.filter(l => l.src_inst !== instName && l.dst_inst !== instName)
    onCommitPlanChange({ ...plan, subblocks: nextSubblocks, bus_links: nextLinks })
    if (selectedInst === instName) onSelectInst(nextSubblocks[0]?.inst_name || '')
  }

  const handleAddCustomPin = () => {
    if (!selectedSb || !newPinName.trim()) return
    const side = newPinSide
    const existingOnSide = (selectedSb.custom_pins || []).filter(p => p.side === side).length
    const frac = clamp(0.2 + ((existingOnSide * 0.16) % 0.68), 0.12, 0.88)
    const px = side === 'L' ? 0 : side === 'R' ? selectedSb.width : round1(selectedSb.width * frac)
    const py = side === 'B' ? 0 : side === 'T' ? selectedSb.height : round1(selectedSb.height * frac)
    const pin: PinMarker = {
      name: newPinName.trim(),
      direction: newPinDir,
      x: px,
      y: py,
      side,
    }
    updateSubblock(selectedSb.inst_name, cur => ({
      ...cur,
      custom_pins: [...(cur.custom_pins || []), pin],
    }))
    setNewPinName('')
  }

  const handleApplyAreaUploadToSelected = (blockId: string, uploadId: string) => {
    if (!selectedSb) return
    const blk = allCatalogBlocks.find(b => b.block_id === blockId)
    const up = blk?.area_uploads.find(u => u.id === uploadId)
    if (!up) return
    updateSubblock(selectedSb.inst_name, cur => ({
      ...cur,
      bound_block_id: blk?.block_id ?? cur.bound_block_id,
      bound_block_name: blk?.block_name ?? cur.bound_block_name,
      bound_area_upload_id: up.id,
      est_std_area_um2: Math.max(0, Number(up.logic_area || 0)),
      est_macro_area_um2: Math.max(0, Number(up.sram_area || 0)),
      area_source: 'area_db',
    }))
  }

  const handleAddBusLink = () => {
    const src = busFormSrc || selectedInst || plan.subblocks[0]?.inst_name || ''
    const dst = busFormDst || plan.subblocks.find(s => s.inst_name !== src)?.inst_name || TOP_IO_INST
    if (!src || !dst || src === dst) return
    const name = busFormName.trim() || `${busFormProto}_${src}_${dst}`
    const newLink: TopBusLink = {
      id: `manual_bus_${Date.now()}`,
      bus_name: name,
      protocol: busFormProto,
      src_inst: src,
      dst_inst: dst,
      bit_width: Math.max(1, Number(busFormBits) || 32),
      src_side: busFormSrcSide === 'AUTO' ? null : busFormSrcSide,
      dst_side: busFormDstSide === 'AUTO' ? null : busFormDstSide,
      source: 'manual',
    }
    onCommitPlanChange({ ...plan, bus_links: [newLink, ...plan.bus_links] })
    onSelectBusId(newLink.id)
    setShowAddBusForm(false)
  }

  const handleImportBusCsv = () => {
    const { links, errors } = parseTopBusCsv(csvText, plan.subblocks)
    setCsvErrors(errors)
    if (links.length > 0) {
      onCommitPlanChange({ ...plan, bus_links: [...links, ...plan.bus_links] })
      if (errors.length === 0) {
        setShowCsvImport(false)
        setCsvText('')
      }
    }
  }

  const updateBusLink = (busId: string, patch: Partial<TopBusLink>) => {
    onCommitPlanChange({
      ...plan,
      bus_links: plan.bus_links.map(l => (l.id === busId ? { ...l, ...patch } : l)),
    })
  }

  const deleteBusLink = (busId: string) => {
    onCommitPlanChange({
      ...plan,
      bus_links: plan.bus_links.filter(l => l.id !== busId),
    })
    if (selectedBusId === busId) onSelectBusId('')
  }

  // Filtered & sorted buses for Port / Bus tab
  const filteredBuses = useMemo(() => {
    const q = busSearch.trim().toLowerCase()
    const list = resolvedBuses.filter(b => {
      if (protocolFilter !== 'ALL' && b.link.protocol !== protocolFilter) return false
      if (busSourceFilter !== 'all' && b.link.source !== busSourceFilter) return false
      if (focusConnectedOnly && selectedInst && b.link.src_inst !== selectedInst && b.link.dst_inst !== selectedInst) {
        return false
      }
      if (q) {
        const hay = `${b.link.bus_name} ${b.link.protocol} ${b.link.src_inst} ${b.link.dst_inst} ${(b.link.src_pins || []).join(' ')} ${(b.link.dst_pins || []).join(' ')}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
    // Put buses connected to selectedInst first, then detours, then wider buses
    return [...list].sort((a, b) => {
      const aConn = selectedInst && (a.link.src_inst === selectedInst || a.link.dst_inst === selectedInst) ? 0 : 1
      const bConn = selectedInst && (b.link.src_inst === selectedInst || b.link.dst_inst === selectedInst) ? 0 : 1
      if (aConn !== bConn) return aConn - bConn
      const aDet = a.facing === 'detour' ? 0 : 1
      const bDet = b.facing === 'detour' ? 0 : 1
      if (aDet !== bDet) return aDet - bDet
      return b.link.bit_width - a.link.bit_width
    })
  }, [resolvedBuses, protocolFilter, busSourceFilter, focusConnectedOnly, selectedInst, busSearch])

  const selectedBlockBuses = useMemo(() => {
    if (!selectedInst) return []
    return resolvedBuses.filter(b => b.link.src_inst === selectedInst || b.link.dst_inst === selectedInst)
  }, [resolvedBuses, selectedInst])

  const instLabel = (inst: string) => (inst === TOP_IO_INST ? 'TOP IO' : inst)

  return (
    <aside className="fp-top-inspector" aria-label={t('TOP Floorplan 인스펙터')}>
      {/* Plan Header / Switcher / Save */}
      <div className="fp-top-plan-bar">
        <div className="fp-top-plan-row">
          <input
            type="text"
            className="fp-top-plan-title-input"
            value={plan.title}
            onChange={e => onCommitPlanChange({ ...plan, title: e.target.value })}
            aria-label={t('TOP 계획 이름')}
            placeholder={t('TOP 계획 제목')}
          />
          <Button
            size="sm"
            disabled={savingPlan || !canWrite}
            onClick={() => void onSavePlan()}
            title={canWrite ? t('현재 TOP Floorplan 계획을 DB에 저장') : t('쓰기 권한 필요')}
          >
            {savingPlan ? <LoaderCircle size={13} className="spin" /> : <Save size={13} />}
            <StableLabel reserve={t('저장*')}>{isDirty ? t('저장*') : t('저장')}</StableLabel>
          </Button>
        </div>

        <div className="fp-top-plan-actions">
          {(catalog?.top_plans.length || 0) > 0 && (
            <select
              className="fp-top-plan-select"
              value={plan.id || ''}
              onChange={e => {
                if (e.target.value) onSelectSavedPlan(e.target.value)
              }}
              aria-label={t('저장된 TOP 계획 불러오기')}
            >
              <option value="">{t('저장된 TOP 계획 ({{topPlanCount}})', { topPlanCount: catalog?.top_plans.length })}</option>
              {(catalog?.top_plans || []).map(tp => (
                <option key={tp.id} value={tp.id}>
                  {t('{{title}} ({{subblockCount}}블록 · {{busLinkCount}}버스)', { title: tp.title, subblockCount: tp.subblocks.length, busLinkCount: tp.bus_links.length })}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="fp-top-mini-btn"
            onClick={() => setShowNewBlankForm(v => !v)}
            title={t('DEF 없이 원하는 Die 크기로 백지 TOP What-if 계획 시작')}
          >
            <FilePlus2 size={12} /><span>{t('백지 TOP')}</span>
          </button>
          {onOpenAutoPartition && (
            <button
              type="button"
              className="fp-top-mini-btn"
              data-testid="top-auto-partition-btn"
              onClick={onOpenAutoPartition}
              title={t('TritonPart · RPolyPlan · WISP 기반 TOP Sub-block 자동 파티셔닝 & L자 직교 Shaping')}
            >
              <Layers size={12} /><span>{t('자동 분할 · L자')}</span>
            </button>
          )}
          {onOpenVisioImport && (
            <button
              type="button"
              className="fp-top-mini-btn"
              data-testid="top-visio-import-btn"
              onClick={onOpenVisioImport}
              title={t('Visio (.vsdx) 도면을 불러오거나 현재 TOP 계획에 병합')}
            >
              <Upload size={12} /><span>{t('Visio 가져오기')}</span>
            </button>
          )}
          {onOpenDrawing && (
            <button
              type="button"
              className="fp-top-mini-btn"
              data-testid="top-drawing-open-btn"
              onClick={onOpenDrawing}
              title={t('가져온 Visio 도면에서 Die · Macro · Pad를 다시 고르기')}
            >
              <Shapes size={12} /><span>{t('도면 정리')}</span>
            </button>
          )}
          {onOpenVisioExport && (
            <button
              type="button"
              className="fp-top-mini-btn"
              data-testid="top-visio-export-btn"
              onClick={onOpenVisioExport}
              title={t('현재 TOP 계획을 Visio (.vsdx) 도면으로 내보내기')}
            >
              <Download size={12} /><span>Visio</span>
            </button>
          )}
          {hasBaseDef && onResetFromBaseDef && (
            <button
              type="button"
              className="fp-top-mini-btn"
              onClick={onResetFromBaseDef}
              title={t('현재 선택된 TOP DEF 기준으로 초기화')}
            >
              <RefreshCw size={12} /><span>{t('DEF 기준')}</span>
            </button>
          )}
          {plan.id && canWrite && (
            <button
              type="button"
              className="fp-top-mini-btn is-danger"
              onClick={() => void onDeletePlan(plan.id!)}
              title={t('현재 저장된 TOP 계획 삭제')}
            >
              <Trash2 size={12} />
            </button>
          )}
        </div>

        {showNewBlankForm && (
          <div className="fp-top-inline-card">
            <div className="fp-top-inline-title">{t('새 백지 TOP What-if 생성')}</div>
            <div className="fp-top-grid-2">
              <label>
                <span>Die W (µm)</span>
                <input type="number" min={200} step={100} value={blankDieW} onChange={e => setBlankDieW(e.target.value)} />
              </label>
              <label>
                <span>Die H (µm)</span>
                <input type="number" min={200} step={100} value={blankDieH} onChange={e => setBlankDieH(e.target.value)} />
              </label>
            </div>
            <label className="fp-top-check-row">
              <input type="checkbox" checked={blankPopulate} onChange={e => setBlankPopulate(e.target.checked)} />
              <span>{t('프로젝트 하위 블록({{count}}개) 자동 배치', { count: nonTopCatalogBlocks.length })}</span>
            </label>
            <div className="fp-top-inline-footer">
              <button type="button" className="fp-top-mini-btn" onClick={() => setShowNewBlankForm(false)}>{t('취소')}</button>
              <Button
                size="sm"
                onClick={() => {
                  onCreateBlankPlan(Number(blankDieW) || 3000, Number(blankDieH) || 2400, blankPopulate)
                  setShowNewBlankForm(false)
                }}
              >
                {t('생성')}
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* 3-Tab Switcher */}
      <div className="fp-top-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={inspectorTab === 'subblocks'}
          className={`fp-top-tab${inspectorTab === 'subblocks' ? ' is-active' : ''}`}
          onClick={() => onInspectorTabChange('subblocks')}
        >
          <Box size={13} /><span>Sub-blocks ({plan.subblocks.length})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={inspectorTab === 'buses'}
          className={`fp-top-tab${inspectorTab === 'buses' ? ' is-active' : ''}`}
          onClick={() => onInspectorTabChange('buses')}
        >
          <Cable size={13} /><span>Port / Bus ({resolvedBuses.length})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={inspectorTab === 'summary'}
          className={`fp-top-tab${inspectorTab === 'summary' ? ' is-active' : ''}`}
          onClick={() => onInspectorTabChange('summary')}
        >
          <Layers size={13} /><span>{t('요약 · Export')}</span>
        </button>
      </div>

      {/* Tab Body */}
      <div className="fp-top-tab-body">
        {/* ================= TAB 1: SUB-BLOCKS ================= */}
        {inspectorTab === 'subblocks' && (
          <div className="fp-top-section-stack">
            {/* Die Size & Target Util Strip */}
            <div className="fp-top-card">
              <div className="fp-top-card-head">
                <strong>{t('TOP Die · 목표 Util')}</strong>
                <button type="button" className="fp-top-mini-btn is-accent" onClick={() => setShowAddBbForm(v => !v)}>
                  <Plus size={12} /><span>{t('Black-box 추가')}</span>
                </button>
              </div>
              <div className="fp-top-grid-3">
                <label>
                  <span>Die W (µm)</span>
                  <TopNumericInput
                    min={200}
                    step={50}
                    value={plan.die_width_um}
                    resetKey={plan.id}
                    onCommit={v => {
                      const nextPoly: [number, number][] = [[0, 0], [v, 0], [v, plan.die_height_um], [0, plan.die_height_um]]
                      onCommitPlanChange({ ...plan, die_width_um: v, die_polygon: nextPoly })
                    }}
                  />
                </label>
                <label>
                  <span>Die H (µm)</span>
                  <TopNumericInput
                    min={200}
                    step={50}
                    value={plan.die_height_um}
                    resetKey={plan.id}
                    onCommit={v => {
                      const nextPoly: [number, number][] = [[0, 0], [plan.die_width_um, 0], [plan.die_width_um, v], [0, v]]
                      onCommitPlanChange({ ...plan, die_height_um: v, die_polygon: nextPoly })
                    }}
                  />
                </label>
                <label>
                  <span>{t('목표 Util (%)')}</span>
                  <TopNumericInput
                    min={20}
                    max={95}
                    step={1}
                    value={plan.target_util_pct}
                    resetKey={plan.id}
                    onCommit={v => onCommitPlanChange({ ...plan, target_util_pct: v })}
                  />
                </label>
              </div>

              {showAddBbForm && (
                <div className="fp-top-inline-card">
                  <div className="fp-top-inline-title">{t('새 Black-box Sub-block 추가')}</div>
                  <div className="fp-top-grid-2">
                    <label>
                      <span>{t('Instance명')}</span>
                      <input type="text" placeholder="u_isp_dma" value={bbName} onChange={e => setBbName(e.target.value)} />
                    </label>
                    <label>
                      <span>{t('Master / 블록명')}</span>
                      <input type="text" placeholder="ISP_DMA" value={bbMaster} onChange={e => setBbMaster(e.target.value)} />
                    </label>
                    <label>
                      <span>Width (µm)</span>
                      <input type="number" min={40} value={bbW} onChange={e => setBbW(e.target.value)} />
                    </label>
                    <label>
                      <span>Height (µm)</span>
                      <input type="number" min={40} value={bbH} onChange={e => setBbH(e.target.value)} />
                    </label>
                    <label>
                      <span>{t('예상 STD Area (µm²)')}</span>
                      <input type="number" min={0} step={5000} value={bbStdArea} onChange={e => setBbStdArea(e.target.value)} />
                    </label>
                    <label>
                      <span>{t('예상 Macro Area (µm²)')}</span>
                      <input type="number" min={0} step={5000} value={bbMacroArea} onChange={e => setBbMacroArea(e.target.value)} />
                    </label>
                  </div>
                  <div className="fp-top-inline-footer">
                    <button type="button" className="fp-top-mini-btn" onClick={() => setShowAddBbForm(false)}>{t('취소')}</button>
                    <Button size="sm" onClick={handleAddBlackbox}>{t('추가')}</Button>
                  </div>
                </div>
              )}
            </div>

            {/* Sub-block List */}
            <div className="fp-top-sb-list" role="listbox" aria-label={t('배치된 Sub-block 목록')}>
              {plan.subblocks.map(sb => {
                const u = computeSubblockUtil(sb, plan.target_util_pct)
                const isSel = sb.inst_name === selectedInst
                const uCol = utilSeverityColor(u.severity)
                const barPct = u.stdUtilPct !== null ? clamp(u.stdUtilPct, 0, 100) : 0
                const sbMacroOverflow = macroLayoutsByInst[sb.inst_name]?.overflowCount || 0
                const hasWarn = collisions.oobSet.has(sb.inst_name) || collisions.overlapSet.has(sb.inst_name) || sbMacroOverflow > 0
                return (
                  <button
                    key={sb.id}
                    type="button"
                    role="option"
                    aria-selected={isSel}
                    className={`fp-top-sb-row${sb.kind === 'macro' ? ' is-macro' : ''}${isSel ? ' is-selected' : ''}${hasWarn ? ' is-hazard' : ''}`}
                    onClick={() => onSelectInst(sb.inst_name)}
                  >
                    <div className="fp-top-sb-row-top">
                      <span className="fp-top-sb-dot" style={{ background: sb.color }} />
                      <strong className="fp-top-sb-name" title={sb.inst_name}>{sb.inst_name}</strong>
                      <span className={`fp-top-mode-pill ${sb.mode === 'real_db' ? 'is-db' : 'is-bb'}`}>
                        {sb.mode === 'real_db' ? t('실제 DB') : sb.kind === 'macro' ? 'Macro' : 'Black-box'}
                      </span>
                      {sbMacroOverflow > 0 && (
                        <span className="fp-top-util-pill" style={{ background: '#dc2626' }}>
                          {t('매크로 초과 {{totalMacroOverflow}}', { totalMacroOverflow: sbMacroOverflow })}
                        </span>
                      )}
                      {sb.kind === 'subblock' && (
                        <span className="fp-top-util-pill" style={{ background: uCol }}>
                          {u.severity === 'empty'
                            ? '—'
                            : u.stdUtilPct !== null && u.stdUtilPct < 999
                              ? `${u.stdUtilPct.toFixed(1)}%`
                              : t('초과')}
                        </span>
                      )}
                    </div>
                    <div className="fp-top-sb-row-meta">
                      <span>{sb.width.toFixed(0)} × {sb.height.toFixed(0)} µm · {sb.orient}</span>
                      {sb.kind === 'subblock' && u.totalUtilPct !== null && (
                        <span>Tot {u.totalUtilPct.toFixed(0)}%</span>
                      )}
                    </div>
                    {sb.kind === 'subblock' && u.severity !== 'empty' && (
                      <div className="fp-top-util-bar">
                        <div className="fp-top-util-bar-fill" style={{ width: `${barPct}%`, background: uCol }} />
                      </div>
                    )}
                  </button>
                )
              })}
              {plan.subblocks.length === 0 && (
                <div className="fp-top-empty-note">{t('배치된 Sub-block이 없습니다. 위의 [Black-box 추가]로 시작하세요.')}</div>
              )}
            </div>

            {/* Selected Sub-block Detail Editor */}
            {selectedSb && selectedUtil && (
              <div className="fp-top-card fp-top-detail-card">
                <div className="fp-top-card-head">
                  <div>
                    <strong>{selectedSb.inst_name}</strong>
                    <span className="fp-top-muted"> · {selectedSb.master}</span>
                  </div>
                  <button
                    type="button"
                    className="fp-top-mini-btn is-danger"
                    onClick={() => handleDeleteSubblock(selectedSb.inst_name)}
                    title={t('이 Sub-block 삭제')}
                  >
                    <Trash2 size={12} /><span>{t('삭제')}</span>
                  </button>
                </div>

                {/* 1) Mode Switcher: Black-box vs Real DB Swap (BLK sub-blocks only) */}
                {selectedSb.kind !== 'subblock' ? (
                  <div className="fp-top-empty-note">
                    {t('고정 Macro · LEF 크기 고정 · 위치·방향만 편집합니다 (Black-box / 실제 DB 교체 대상 아님)')}
                  </div>
                ) : (
                <div className="fp-top-mode-switch" role="group" aria-label={t('Sub-block DB 모드 선택')}>
                  <button
                    type="button"
                    className={`fp-top-mode-btn${selectedSb.mode === 'blackbox' ? ' is-active' : ''}`}
                    onClick={() => onSwitchSubblockToBlackbox(selectedSb.inst_name)}
                  >
                    <Box size={13} /><span>Black-box</span>
                  </button>
                  <button
                    type="button"
                    className={`fp-top-mode-btn${selectedSb.mode === 'real_db' ? ' is-active' : ''}`}
                    onClick={() => {
                      const fpBlocks = nonTopCatalogBlocks.filter(b => b.fp_versions.length > 0)
                      const defBlk = fpBlocks.find(b => b.block_id === selectedSb.bound_block_id)
                        || matchTopCatalogBlock(selectedSb.inst_name, selectedSb.master, fpBlocks)
                        || fpBlocks[0]
                      if (defBlk && defBlk.fp_versions[0]) {
                        void onSwapSubblockToRealDb(selectedSb.inst_name, defBlk.block_id, defBlk.block_name, defBlk.fp_versions[0].id)
                      } else {
                        updateSubblock(selectedSb.inst_name, cur => ({ ...cur, mode: 'real_db' }))
                      }
                    }}
                  >
                    <Database size={13} /><span>{t('실제 DB 갈아끼기')}</span>
                  </button>
                </div>
                )}

                {selectedSb.mode === 'real_db' ? (
                  <div className="fp-top-subpanel">
                    <div className="fp-top-grid-2">
                      <label>
                        <span>{t('연동할 블록')}</span>
                        <select
                          value={selectedSb.bound_block_id || ''}
                          onChange={e => {
                            const blk = nonTopCatalogBlocks.find(b => b.block_id === e.target.value)
                            if (blk && blk.fp_versions[0]) {
                              void onSwapSubblockToRealDb(selectedSb.inst_name, blk.block_id, blk.block_name, blk.fp_versions[0].id)
                            }
                          }}
                        >
                          <option value="">{t('블록 선택…')}</option>
                          {nonTopCatalogBlocks.map(b => (
                            <option key={b.block_id} value={b.block_id} disabled={b.fp_versions.length === 0}>
                              {b.block_name} ({b.fp_versions.length} FP DB · {b.area_uploads.length} Area)
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span>{t('Floorplan DB 버전')}</span>
                        <select
                          value={selectedSb.bound_fp_version_id || ''}
                          onChange={e => {
                            const blk = nonTopCatalogBlocks.find(b => b.block_id === selectedSb.bound_block_id)
                            if (blk && e.target.value) {
                              void onSwapSubblockToRealDb(selectedSb.inst_name, blk.block_id, blk.block_name, e.target.value)
                            }
                          }}
                        >
                          <option value="">{t('버전 선택…')}</option>
                          {(nonTopCatalogBlocks.find(b => b.block_id === selectedSb.bound_block_id)?.fp_versions || []).map(fv => (
                            <option key={fv.id} value={fv.id}>
                              {fv.fp_ver} ({Math.round(fv.stats?.die_width_um || 0)}×{Math.round(fv.stats?.die_height_um || 0)}µm)
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    {loadingBundleFpId && loadingBundleFpId === selectedSb.bound_fp_version_id && (
                      <div className="fp-top-loading-inline">
                        <LoaderCircle size={13} className="spin" /> {t('실제 Sub-block DB(매크로·포트·외곽)를 불러오는 중…')}
                      </div>
                    )}
                    {selectedBundle && (
                      <>
                        <div className="fp-top-db-meta-strip">
                          <span>{t('내부 매크로')} <strong>{selectedBundle.macros.length}</strong></span>
                          <span>{t('경계 포트')} <strong>{selectedBundle.pins.length}</strong></span>
                          <span>{t('원본')} <strong>{Math.round(selectedSb.orig_db_width || 0)}×{Math.round(selectedSb.orig_db_height || 0)}µm</strong></span>
                          {selectedSb.orig_db_width && selectedSb.orig_db_height &&
                            (Math.abs(selectedSb.width - selectedSb.orig_db_width) > 0.5 ||
                              Math.abs(selectedSb.height - selectedSb.orig_db_height) > 0.5 ||
                              (selectedMacroLayout?.relocatedCount || 0) > 0 ||
                              Boolean(selectedSb.polygon && selectedSb.polygon.length !== (selectedBundle.die_polygon?.length || 4))) && (
                            <button
                              type="button"
                              className="fp-top-mini-btn"
                              onClick={() => handleRestoreOriginalDb(selectedSb, selectedBundle)}
                            >
                              {t('원본 1:1 복원')}
                            </button>
                          )}
                        </div>
                        {selectedMacroLayout && selectedMacroLayout.totalCount > 0 && (
                          <div
                            className={`fp-top-macro-status${
                              selectedMacroLayout.overflowCount > 0
                                ? ' is-overflow'
                                : selectedMacroLayout.relocatedCount > 0
                                  ? ' is-relocated'
                                  : ''
                            }`}
                            data-testid="top-macro-layout-status"
                          >
                            {selectedMacroLayout.overflowCount > 0 ? (
                              <>
                                <AlertTriangle size={12} aria-hidden="true" />
                                <span>
                                  <Trans t={t} i18nKey="내부 매크로 <strong>{{overflowCount}}/{{totalCount}}개</strong> 배치 불가 (크기·방향 고정 · 단일 최대 {{minRequiredWidth}}×{{minRequiredHeight}}µm)" values={{ overflowCount: selectedMacroLayout.overflowCount, totalCount: selectedMacroLayout.totalCount, minRequiredWidth: Math.ceil(selectedMacroLayout.minRequiredWidth), minRequiredHeight: Math.ceil(selectedMacroLayout.minRequiredHeight) }} components={{ strong: <strong /> }} />
                                </span>
                              </>
                            ) : selectedMacroLayout.relocatedCount > 0 ? (
                              <span>
                                {t('내부 매크로 {{totalCount}}개 크기·방향 고정 자동 배치 ({{relocatedCount}}개 위치 조정됨)', { totalCount: selectedMacroLayout.totalCount, relocatedCount: selectedMacroLayout.relocatedCount })}
                              </span>
                            ) : (
                              <span>{t('내부 매크로 {{count}}개 크기·방향 고정 유지', { count: selectedMacroLayout.totalCount })}</span>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                ) : (
                  <div className="fp-top-subpanel">
                    <div className="fp-top-grid-2">
                      <label>
                        <span>{t('Instance명')}</span>
                        <input
                          type="text"
                          value={selectedSb.inst_name}
                          onChange={e => {
                            const v = e.target.value.trim()
                            if (v && !plan.subblocks.some(s => s.inst_name === v && s.id !== selectedSb.id)) {
                              updateSubblock(selectedSb.inst_name, cur => ({ ...cur, inst_name: v }))
                            }
                          }}
                        />
                      </label>
                      <label>
                        <span>{t('구분')}</span>
                        <select
                          value={selectedSb.kind}
                          onChange={e => updateSubblock(selectedSb.inst_name, cur => ({ ...cur, kind: e.target.value as TopSubblockEntry['kind'] }))}
                        >
                          <option value="subblock">Sub-block</option>
                          <option value="macro">Macro</option>
                        </select>
                      </label>
                    </div>
                    {/* Pull synthesis/P&R Area DB into Black-box */}
                    {nonTopCatalogBlocks.some(b => b.area_uploads.length > 0) && (
                      <label className="fp-top-full-field">
                        <span>{t('Area/Power DB 면적 불러오기 (선택)')}</span>
                        <select
                          value=""
                          onChange={e => {
                            const [bid, uid] = e.target.value.split('::')
                            if (bid && uid) handleApplyAreaUploadToSelected(bid, uid)
                          }}
                        >
                          <option value="">{t('합성/P&R Area 리포트에서 STD·SRAM 면적 적용…')}</option>
                          {nonTopCatalogBlocks.map(b =>
                            b.area_uploads.map(u => (
                              <option key={u.id} value={`${b.block_id}::${u.id}`}>
                                [{b.block_name}] {u.original_filename} (STD {fmtArea(Number(u.logic_area || 0))} / SRAM {fmtArea(Number(u.sram_area || 0))})
                              </option>
                            )),
                          )}
                        </select>
                      </label>
                    )}
                  </div>
                )}

                {/* 2) Live Utilization Breakdown Card */}
                {selectedSb.kind === 'subblock' && (
                  <div className="fp-top-util-card" style={{ borderColor: utilSeverityColor(selectedUtil.severity) }}>
                    <div className="fp-top-util-card-head">
                      <div>
                        <span className="fp-top-util-kicker">{t('실시간 Utilization')}</span>
                        <div className="fp-top-util-big" style={{ color: utilSeverityColor(selectedUtil.severity) }}>
                          {selectedUtil.severity === 'empty'
                            ? '—'
                            : selectedUtil.stdUtilPct !== null && selectedUtil.stdUtilPct < 999
                              ? `${selectedUtil.stdUtilPct.toFixed(1)}%`
                              : t('초과!')}
                          <span className="fp-top-util-sub">
                            Std Util
                            {selectedUtil.deltaStdUtilPct !== null && (
                              <em className={selectedUtil.deltaStdUtilPct > 0 ? 'is-up' : 'is-down'}>
                                ({selectedUtil.deltaStdUtilPct >= 0 ? '+' : ''}{selectedUtil.deltaStdUtilPct.toFixed(1)}%p vs DB)
                              </em>
                            )}
                          </span>
                        </div>
                      </div>
                      <div className="fp-top-util-right">
                        <span className="fp-top-util-badge" style={{ background: utilSeverityColor(selectedUtil.severity) }}>
                          {selectedUtil.statusLabel}
                        </span>
                        <span className="fp-top-util-tot">
                          Total Util <strong>{selectedUtil.totalUtilPct !== null ? `${selectedUtil.totalUtilPct.toFixed(1)}%` : '—'}</strong>
                        </span>
                      </div>
                    </div>

                    {/* Stacked Area Distribution Bar */}
                    {selectedUtil.coreAreaUm2 > 0 && (
                      <div className="fp-top-area-stack-bar" title={t('Macro(보라) + STD(파랑/상태색) / Core Area')}>
                        <div
                          className="fp-top-area-seg is-macro"
                          style={{ width: `${Math.min(100, (selectedUtil.macroAreaUm2 / selectedUtil.coreAreaUm2) * 100)}%` }}
                        />
                        <div
                          className="fp-top-area-seg is-std"
                          style={{
                            width: `${Math.min(100, (selectedUtil.stdAreaUm2 / selectedUtil.coreAreaUm2) * 100)}%`,
                            background: utilSeverityColor(selectedUtil.severity),
                          }}
                        />
                      </div>
                    )}

                    <div className="fp-top-util-metrics">
                      <div><span>{t('블록 면적')}</span><strong>{fmtArea(selectedUtil.grossAreaUm2)}</strong></div>
                      <div><span>{t('가용 STD 면적')}</span><strong>{fmtArea(Math.max(0, selectedUtil.availStdAreaUm2))}</strong></div>
                      <div><span>STD Area</span><strong>{fmtArea(selectedUtil.stdAreaUm2)}</strong></div>
                      <div><span>Macro Area</span><strong>{fmtArea(selectedUtil.macroAreaUm2)}</strong></div>
                    </div>

                    {/* Editable STD Area / Gate Count / Macro Area (What-if for Black-box or Real DB override) */}
                    <div className="fp-top-grid-2" style={{ marginTop: 8 }}>
                      <label>
                        <span>{selectedSb.mode === 'blackbox' ? t('예상 STD Area (µm²)') : 'STD Area (µm²)'}</span>
                        <TopNumericInput
                          min={0}
                          step={5000}
                          value={Math.round(selectedSb.est_std_area_um2)}
                          resetKey={selectedSb.inst_name}
                          onCommit={v => updateSubblock(selectedSb.inst_name, cur => ({
                            ...cur,
                            est_std_area_um2: v,
                            area_source: cur.mode === 'blackbox' ? 'manual' : cur.area_source,
                          }))}
                        />
                      </label>
                      <label>
                        <span>Macro/SRAM Area (µm²)</span>
                        <TopNumericInput
                          min={0}
                          step={5000}
                          value={Math.round(selectedSb.est_macro_area_um2)}
                          resetKey={selectedSb.inst_name}
                          onCommit={v => updateSubblock(selectedSb.inst_name, cur => ({
                            ...cur,
                            est_macro_area_um2: v,
                          }))}
                        />
                      </label>
                    </div>
                    {unitArea && unitArea > 0 && (
                      <label className="fp-top-full-field" style={{ marginTop: 6 }}>
                        <span>{t('예상 Gate Count (kG, unit_area={{unitArea}} µm² 기준 자동 환산)', { unitArea })}</span>
                        <TopNumericInput
                          min={0}
                          step={10}
                          value={Math.round((selectedSb.est_std_area_um2 / unitArea) / 100) / 10}
                          resetKey={selectedSb.inst_name}
                          onCommit={kg => {
                            updateSubblock(selectedSb.inst_name, cur => ({
                              ...cur,
                              est_std_area_um2: Math.round(kg * 1000 * unitArea),
                              area_source: 'manual',
                            }))
                          }}
                        />
                      </label>
                    )}
                  </div>
                )}

                {/* 3) Size & Position Controls + Auto-Fit to Target Util */}
                <div className="fp-top-subpanel">
                  <div className="fp-top-grid-4">
                    <label>
                      <span>X (µm)</span>
                      <TopNumericInput
                        step={10}
                        value={round1(selectedSb.llx)}
                        disabled={selectedSb.locked}
                        resetKey={selectedSb.inst_name}
                        onCommit={v => updateSubblock(selectedSb.inst_name, cur => ({ ...cur, llx: v }))}
                      />
                    </label>
                    <label>
                      <span>Y (µm)</span>
                      <TopNumericInput
                        step={10}
                        value={round1(selectedSb.lly)}
                        disabled={selectedSb.locked}
                        resetKey={selectedSb.inst_name}
                        onCommit={v => updateSubblock(selectedSb.inst_name, cur => ({ ...cur, lly: v }))}
                      />
                    </label>
                    <label>
                      <span>Width (µm){selectedSb.kind !== 'subblock' ? ` ${t('· 고정')}` : ''}</span>
                      <TopNumericInput
                        min={20}
                        step={10}
                        value={round1(selectedSb.width)}
                        disabled={selectedSb.locked || selectedSb.kind !== 'subblock'}
                        resetKey={selectedSb.inst_name}
                        onCommit={v => handleResizeNumeric(selectedSb, v, selectedSb.height)}
                      />
                    </label>
                    <label>
                      <span>Height (µm){selectedSb.kind !== 'subblock' ? ` ${t('· 고정')}` : ''}</span>
                      <TopNumericInput
                        min={20}
                        step={10}
                        value={round1(selectedSb.height)}
                        disabled={selectedSb.locked || selectedSb.kind !== 'subblock'}
                        resetKey={selectedSb.inst_name}
                        onCommit={v => handleResizeNumeric(selectedSb, selectedSb.width, v)}
                      />
                    </label>
                  </div>
                  {selectedSb.kind !== 'subblock' && (
                    <div className="fp-top-fixed-size-note" data-testid="top-fixed-size-note">
                      {t('Macro는 물리 크기가 고정되어 이동·회전만 가능합니다.')}
                    </div>
                  )}

                  <div className="fp-top-grid-2" style={{ marginTop: 6 }}>
                    <label>
                      <span>{t('방향 (Orient)')}</span>
                      <select
                        value={selectedSb.orient}
                        disabled={selectedSb.locked}
                        onChange={e => updateSubblock(selectedSb.inst_name, cur => ({ ...cur, orient: e.target.value as Orient }))}
                      >
                        {ORIENTS.map(o => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </label>
                    <label>
                      <span>Core Margin (µm)</span>
                      <TopNumericInput
                        min={0}
                        step={2}
                        value={selectedSb.core_margin_um || 0}
                        resetKey={selectedSb.inst_name}
                        onCommit={v => updateSubblock(selectedSb.inst_name, cur => ({ ...cur, core_margin_um: v }))}
                      />
                    </label>
                  </div>

                  {selectedSb.kind === 'subblock' && !selectedSb.locked && (
                    <div className="fp-top-resize-helpers">
                      <div className="fp-top-helper-row">
                        <span className="fp-top-helper-lbl">{t('면적 증감')}</span>
                        <button type="button" className="fp-top-mini-btn" onClick={() => handleScaleNudge(selectedSb, 0.9)}>-10%</button>
                        <button type="button" className="fp-top-mini-btn" onClick={() => handleScaleNudge(selectedSb, 0.95)}>-5%</button>
                        <button type="button" className="fp-top-mini-btn" onClick={() => handleScaleNudge(selectedSb, 1.05)}>+5%</button>
                        <button type="button" className="fp-top-mini-btn" onClick={() => handleScaleNudge(selectedSb, 1.1)}>+10%</button>
                      </div>
                      <div className="fp-top-helper-row">
                        <span className="fp-top-helper-lbl"><Sparkles size={11} /> {t('목표 {{targetUtilPct}}% 맞춤', { targetUtilPct: plan.target_util_pct })}</span>
                        <button type="button" className="fp-top-mini-btn is-accent" onClick={() => handleAutoFitUtil(selectedSb, 'both')}>{t('비율유지')}</button>
                        <button type="button" className="fp-top-mini-btn" onClick={() => handleAutoFitUtil(selectedSb, 'width')}>{t('W조절')}</button>
                        <button type="button" className="fp-top-mini-btn" onClick={() => handleAutoFitUtil(selectedSb, 'height')}>{t('H조절')}</button>
                      </div>
                      {(() => {
                        const localPoly = getSubblockLocalPolygon(selectedSb)
                        const cornerCnt = countCornerVertices(localPoly)
                        const isPoly = cornerCnt > 4 || localPoly.length > 4
                        const areaPct = Math.round(polygonAreaRatio(selectedSb) * 100)
                        return (
                          <div className="fp-top-poly-panel" data-testid="top-inspector-poly-panel">
                            <div className="fp-top-poly-head">
                              <span className="fp-top-helper-lbl">
                                <Pentagon size={11} />
                                {isPoly ? t('직교 폴리곤 ({{cornerCnt}}꼭짓점 · {{areaPct}}%)', { cornerCnt, areaPct }) : t('외곽: 직사각형 (4꼭짓점)')}
                              </span>
                              {isPoly && (
                                <button
                                  type="button"
                                  className="fp-top-mini-btn"
                                  onClick={() => handleResetToRect(selectedSb)}
                                >
                                  <Square size={11} /><span>{t('직사각형 복원')}</span>
                                </button>
                              )}
                            </div>
                            <div className="fp-top-helper-row">
                              <span className="fp-top-helper-lbl"><Scissors size={11} /> {t('L자 깎기')}</span>
                              <button type="button" className="fp-top-mini-btn" onClick={() => handleCarveCorner(selectedSb, 'nw')}>{t('↖ 좌상')}</button>
                              <button type="button" className="fp-top-mini-btn" onClick={() => handleCarveCorner(selectedSb, 'ne')}>{t('↗ 우상')}</button>
                              <button type="button" className="fp-top-mini-btn" onClick={() => handleCarveCorner(selectedSb, 'sw')}>{t('↙ 좌하')}</button>
                              <button type="button" className="fp-top-mini-btn" onClick={() => handleCarveCorner(selectedSb, 'se')}>{t('↘ 우하')}</button>
                            </div>
                            <div className="fp-top-poly-tip">
                              {t('캔버스 변 우클릭 = 꼭짓점 추가 · 꼭짓점 우클릭 = 제거 · 변/코너 드래그 = L자 조정')}
                            </div>
                          </div>
                        )
                      })()}
                    </div>
                  )}
                </div>

                {/* 4) Black-box Custom Ports (when in black-box mode) */}
                {selectedSb.mode === 'blackbox' && (
                  <div className="fp-top-subpanel">
                    <div className="fp-top-card-head">
                      <span>{t('{{kind}} 경계 포트 ({{customPinCount}})', { kind: selectedSb.kind === 'subblock' ? 'Black-box' : t('고정 IP'), customPinCount: selectedSb.custom_pins.length })}</span>
                    </div>
                    <div className="fp-top-pin-add-row">
                      <input
                        type="text"
                        placeholder="ahb_m0_haddr[31:0]"
                        value={newPinName}
                        onChange={e => setNewPinName(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') handleAddCustomPin() }}
                      />
                      <select value={newPinDir} onChange={e => setNewPinDir(e.target.value as PinMarker['direction'])}>
                        <option value="OUTPUT">OUT</option>
                        <option value="INPUT">IN</option>
                        <option value="INOUT">IO</option>
                      </select>
                      <select value={newPinSide} onChange={e => setNewPinSide(e.target.value as 'L' | 'R' | 'B' | 'T')}>
                        {SIDES.map(s => <option key={s} value={s}>{s}</option>)}
                      </select>
                      <button type="button" className="fp-top-mini-btn is-accent" onClick={handleAddCustomPin}>
                        <Plus size={12} />
                      </button>
                    </div>
                    {selectedSb.custom_pins.length > 0 && (
                      <div className="fp-top-pin-chips">
                        {selectedSb.custom_pins.map((p, idx) => (
                          <span key={`${p.name}-${idx}`} className="fp-top-pin-chip">
                            <b>{p.side}</b> {p.name} ({p.direction[0]})
                            <button
                              type="button"
                              onClick={() => updateSubblock(selectedSb.inst_name, cur => ({
                                ...cur,
                                custom_pins: cur.custom_pins.filter((_, i) => i !== idx),
                              }))}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* ================= TAB 2: PORT / BUS REVIEW ================= */}
        {inspectorTab === 'buses' && (
          <div className="fp-top-section-stack">
            {/* Selected block bus spotlight summary */}
            {selectedInst && (
              <div className="fp-top-spotlight-banner">
                <div>
                  <Trans t={t} i18nKey="<strong>{{selectedInst}}</strong> 연결 버스 <strong2>{{selectedBlockBuseCount}}</strong2>개 · 총 <strong3>{{reduce}}b</strong3> · WL <strong4>{{reduce2}} mm</strong4>" values={{ selectedInst, selectedBlockBuseCount: selectedBlockBuses.length, reduce: selectedBlockBuses.reduce((s, b) => s + b.link.bit_width, 0).toLocaleString(), reduce2: (selectedBlockBuses.reduce((s, b) => s + b.manhattanUm, 0) / 1000).toFixed(2) }} components={{ strong: <strong />, strong2: <strong />, strong3: <strong />, strong4: <strong /> }} />
                </div>
                <label className="fp-top-check-row" style={{ marginTop: 4 }}>
                  <input type="checkbox" checked={focusConnectedOnly} onChange={onToggleFocusConnectedOnly} />
                  <span>{t('{{selectedInst}}에 연결된 버스만 강조/필터', { selectedInst })}</span>
                </label>
              </div>
            )}

            {/* Action buttons: Add Bus, CSV Import (bus connectivity comes from the corporate VWP resolver) */}
            <div className="fp-top-bus-actions">
              <button
                type="button"
                className="fp-top-mini-btn"
                onClick={() => {
                  if (!busFormSrc && selectedInst) setBusFormSrc(selectedInst)
                  setShowAddBusForm(v => !v)
                }}
              >
                <Plus size={12} /><span>{t('버스 추가')}</span>
              </button>
              <button type="button" className="fp-top-mini-btn" onClick={() => setShowCsvImport(v => !v)}>
                <FileSpreadsheet size={12} /><span>{t('CSV 가져오기')}</span>
              </button>
            </div>

            {/* Add Manual Bus Inline Form */}
            {showAddBusForm && (
              <div className="fp-top-inline-card">
                <div className="fp-top-inline-title">{t('수동 Port / Bus 연결 추가')}</div>
                <div className="fp-top-grid-2">
                  <label>
                    <span>{t('Bus 이름')}</span>
                    <input
                      type="text"
                      value={busFormName}
                      onChange={e => {
                        setBusFormName(e.target.value)
                        const inf = inferProtocolFromName(e.target.value)
                        if (inf !== 'OTHER') setBusFormProto(inf)
                      }}
                    />
                  </label>
                  <label>
                    <span>{t('프로토콜')}</span>
                    <select value={busFormProto} onChange={e => setBusFormProto(e.target.value as TopBusProtocol)}>
                      {TOP_BUS_PROTOCOLS.map(p => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </label>
                  <label>
                    <span>From (Source)</span>
                    <select value={busFormSrc || selectedInst || plan.subblocks[0]?.inst_name || ''} onChange={e => setBusFormSrc(e.target.value)}>
                      {plan.subblocks.map(s => <option key={s.id} value={s.inst_name}>{s.inst_name}</option>)}
                      <option value={TOP_IO_INST}>TOP IO</option>
                    </select>
                  </label>
                  <label>
                    <span>To (Target)</span>
                    <select value={busFormDst || plan.subblocks.find(s => s.inst_name !== (busFormSrc || selectedInst))?.inst_name || TOP_IO_INST} onChange={e => setBusFormDst(e.target.value)}>
                      {plan.subblocks.map(s => <option key={s.id} value={s.inst_name}>{s.inst_name}</option>)}
                      <option value={TOP_IO_INST}>TOP IO</option>
                    </select>
                  </label>
                  <label>
                    <span>{t('From 포트 변')}</span>
                    <select value={busFormSrcSide} onChange={e => setBusFormSrcSide(e.target.value as 'AUTO' | 'L' | 'R' | 'B' | 'T')}>
                      <option value="AUTO">{t('자동(최근접)')}</option>
                      {SIDES.map(s => <option key={s} value={s}>{t('{{value}} 변', { value: s })}</option>)}
                    </select>
                  </label>
                  <label>
                    <span>{t('To 포트 변')}</span>
                    <select value={busFormDstSide} onChange={e => setBusFormDstSide(e.target.value as 'AUTO' | 'L' | 'R' | 'B' | 'T')}>
                      <option value="AUTO">{t('자동(최근접)')}</option>
                      {SIDES.map(s => <option key={s} value={s}>{t('{{value}} 변', { value: s })}</option>)}
                    </select>
                  </label>
                  <label>
                    <span>Bit Width</span>
                    <input type="number" min={1} value={busFormBits} onChange={e => setBusFormBits(e.target.value)} />
                  </label>
                </div>
                <div className="fp-top-inline-footer">
                  <button type="button" className="fp-top-mini-btn" onClick={() => setShowAddBusForm(false)}>{t('취소')}</button>
                  <Button size="sm" onClick={handleAddBusLink}>{t('추가')}</Button>
                </div>
              </div>
            )}

            {/* CSV Import Box */}
            {showCsvImport && (
              <div className="fp-top-inline-card">
                <div className="fp-top-inline-title">{t('CSV Bus 연결 붙여넣기')}</div>
                <textarea
                  rows={4}
                  className="fp-top-csv-area"
                  placeholder={'bus_name,protocol,src,dst,bits,src_side,dst_side\nAHB_CPU_GPU,AHB,u_cpu_core,u_gpu_shader,128,R,L\nAXI_GPU_DDR,AXI,u_gpu_shader,u_ddr_phy_0,256,B,T'}
                  value={csvText}
                  onChange={e => setCsvText(e.target.value)}
                />
                {csvErrors.length > 0 && (
                  <div className="fp-top-csv-err">{csvErrors.join(' / ')}</div>
                )}
                <div className="fp-top-inline-footer">
                  <button type="button" className="fp-top-mini-btn" onClick={() => setShowCsvImport(false)}>{t('닫기')}</button>
                  <Button size="sm" onClick={handleImportBusCsv}>{t('가져오기')}</Button>
                </div>
              </div>
            )}

            {/* Protocol & Search Filters */}
            <div className="fp-top-proto-chips">
              <button
                type="button"
                className={`fp-top-proto-chip${protocolFilter === 'ALL' ? ' is-active' : ''}`}
                onClick={() => onProtocolFilterChange('ALL')}
              >
                {t('전체 ({{enrichedCount}})', { enrichedCount: resolvedBuses.length })}
              </button>
              {TOP_BUS_PROTOCOLS.map(proto => {
                const cnt = resolvedBuses.filter(b => b.link.protocol === proto).length
                if (cnt === 0) return null
                return (
                  <button
                    key={proto}
                    type="button"
                    className={`fp-top-proto-chip${protocolFilter === proto ? ' is-active' : ''}`}
                    style={protocolFilter === proto ? { background: TOP_BUS_PROTOCOL_COLORS[proto], color: '#fff', borderColor: TOP_BUS_PROTOCOL_COLORS[proto] } : undefined}
                    onClick={() => onProtocolFilterChange(protocolFilter === proto ? 'ALL' : proto)}
                  >
                    {proto} ({cnt})
                  </button>
                )
              })}
            </div>

            <div className="fp-top-search-row">
              <div className="fp-top-search-wrap">
                <Search size={12} />
                <input
                  type="text"
                  placeholder={t('버스명 · 블록명 · 포트명 검색…')}
                  value={busSearch}
                  onChange={e => setBusSearch(e.target.value)}
                />
              </div>
              <select
                value={busSourceFilter}
                onChange={e => setBusSourceFilter(e.target.value as 'all' | TopBusLink['source'])}
                aria-label={t('버스 출처 필터')}
              >
                <option value="all">{t('전체 출처')}</option>
                <option value="corporate">{t('사내 연결')}</option>
                <option value="manual">{t('수동')}</option>
                <option value="csv">CSV</option>
              </select>
            </div>

            {/* Bus Cards */}
            <div className="fp-top-bus-list">
              {filteredBuses.map(bus => {
                const isSel = bus.link.id === selectedBusId
                const isHov = bus.link.id === hoveredBusId
                const isExp = expandedBusId === bus.link.id
                return (
                  <div
                    key={bus.link.id}
                    className={`fp-top-bus-card${isSel ? ' is-selected' : ''}${isHov ? ' is-hovered' : ''}${bus.facing === 'detour' ? ' is-detour' : ''}`}
                    onMouseEnter={() => onHoverBusId(bus.link.id)}
                    onMouseLeave={() => onHoverBusId('')}
                    onClick={() => {
                      onSelectBusId(isSel ? '' : bus.link.id)
                      const mx = (bus.srcWorld[0] + bus.dstWorld[0]) * 0.5
                      const my = (bus.srcWorld[1] + bus.dstWorld[1]) * 0.5
                      if (!isSel) onFocusPoint(mx, my)
                    }}
                  >
                    <div className="fp-top-bus-card-head">
                      <span className="fp-top-proto-tag" style={{ background: bus.color, color: readableTextOn(bus.color) }}>{bus.link.protocol}</span>
                      <strong className="fp-top-bus-title">{bus.link.bus_name}</strong>
                      <span className="fp-top-bus-bits">{bus.link.bit_width}b</span>
                      <button
                        type="button"
                        className="fp-top-bus-del"
                        onClick={e => {
                          e.stopPropagation()
                          deleteBusLink(bus.link.id)
                        }}
                        title={t('버스 연결 제거')}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>

                    <div className="fp-top-bus-route">
                      <button
                        type="button"
                        className="fp-top-bus-ep"
                        onClick={e => {
                          e.stopPropagation()
                          if (bus.link.src_inst !== TOP_IO_INST) onSelectInst(bus.link.src_inst)
                        }}
                      >
                        {instLabel(bus.link.src_inst)} {bus.srcWorldSide ? `[${bus.srcWorldSide}]` : ''}
                      </button>
                      <ArrowRight size={11} />
                      <button
                        type="button"
                        className="fp-top-bus-ep"
                        onClick={e => {
                          e.stopPropagation()
                          if (bus.link.dst_inst !== TOP_IO_INST) onSelectInst(bus.link.dst_inst)
                        }}
                      >
                        {instLabel(bus.link.dst_inst)} {bus.dstWorldSide ? `[${bus.dstWorldSide}]` : ''}
                      </button>
                    </div>

                    <div className="fp-top-bus-foot">
                      <span>WL <strong>{Math.round(bus.manhattanUm)} µm</strong></span>
                      <span className={`fp-top-facing-pill is-${bus.facing}`}>{bus.facingLabel}</span>
                      <span className="fp-top-src-pill">{bus.link.source}</span>
                      {((bus.link.src_pins?.length || 0) > 0 || (bus.link.dst_pins?.length || 0) > 0) && (
                        <button
                          type="button"
                          className="fp-top-link-btn"
                          onClick={e => {
                            e.stopPropagation()
                            setExpandedBusId(isExp ? '' : bus.link.id)
                          }}
                        >
                          {t('포트 {{isExp}}', { isExp: isExp ? t('접기') : t('보기') })}
                        </button>
                      )}
                    </div>

                    {/* Quick port edge reassignment for what-if port placement review */}
                    {isSel && (
                      <div className="fp-top-bus-side-edit" onClick={e => e.stopPropagation()}>
                        <label>
                          <span>{t('Src 변')}</span>
                          <select
                            value={bus.link.src_side || ''}
                            onChange={e => updateBusLink(bus.link.id, {
                              src_side: (e.target.value || null) as TopBusLink['src_side'],
                              src_local_xy: null,
                              src_span: null,
                            })}
                          >
                            <option value="">{t('자동')}</option>
                            {SIDES.map(s => <option key={s} value={s}>{s}</option>)}
                          </select>
                        </label>
                        <label>
                          <span>{t('Dst 변')}</span>
                          <select
                            value={bus.link.dst_side || ''}
                            onChange={e => updateBusLink(bus.link.id, {
                              dst_side: (e.target.value || null) as TopBusLink['dst_side'],
                              dst_local_xy: null,
                              dst_span: null,
                            })}
                          >
                            <option value="">{t('자동')}</option>
                            {SIDES.map(s => <option key={s} value={s}>{s}</option>)}
                          </select>
                        </label>
                      </div>
                    )}

                    {isExp && (
                      <div className="fp-top-bus-pins-box" onClick={e => e.stopPropagation()}>
                        <div><strong>Src:</strong> {(bus.link.src_pins || []).slice(0, 8).join(', ') || '—'}</div>
                        <div><strong>Dst:</strong> {(bus.link.dst_pins || []).slice(0, 8).join(', ') || '—'}</div>
                      </div>
                    )}
                  </div>
                )
              })}
              {filteredBuses.length === 0 && (
                <div className="fp-top-empty-note">
                  {t('표시할 Bus 연결이 없습니다. [포트명 자동매칭] 또는 [버스 추가]로 BLK_A ↔ BLK_B 연결을 검토하세요.')}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ================= TAB 3: SUMMARY & EXPORT ================= */}
        {inspectorTab === 'summary' && (
          <div className="fp-top-section-stack">
            <div className="fp-top-card">
              <div className="fp-top-card-head"><strong>{t('TOP Floorplan 종합 지표')}</strong></div>
              <div className="fp-top-kpi-grid">
                <div className="fp-top-kpi-box">
                  <span>{t('Die 면적')}</span>
                  <strong>{(summary.dieAreaUm2 / 1e6).toFixed(3)} mm²</strong>
                </div>
                <div className="fp-top-kpi-box">
                  <span>{t('Sub-block 점유 / 채널')}</span>
                  <strong>{summary.packingRatioPct.toFixed(1)}% / {summary.freeChannelPct.toFixed(1)}%</strong>
                </div>
                <div className="fp-top-kpi-box">
                  <span>{t('가중 Std Util')}</span>
                  <strong>{summary.weightedStdUtilPct !== null ? `${summary.weightedStdUtilPct.toFixed(1)}%` : '—'}</strong>
                </div>
                <div className="fp-top-kpi-box">
                  <span>{t('총 Bus WL / 우회')}</span>
                  <strong>{t('{{totalBusManhattanUm}} mm / {{count}}건', { totalBusManhattanUm: (summary.totalBusManhattanUm / 1000).toFixed(2), count: summary.detourBusCount })}</strong>
                </div>
              </div>
            </div>

            {/* Collision, OOB & Fixed-Macro Overflow Diagnostics */}
            {(collisions.overlaps.length > 0 || collisions.outOfBounds.length > 0 || macroOverflowBlocks.length > 0) && (
              <div className="fp-top-card is-danger-card">
                <div className="fp-top-card-head">
                  <strong>
                    <AlertTriangle size={13} /> {t('배치 충돌 · Die 이탈 · 매크로 초과 ({{overlapCount}})', { overlapCount: collisions.overlaps.length + collisions.outOfBounds.length + macroOverflowBlocks.length })}
                  </strong>
                </div>
                <ul className="fp-top-diag-list">
                  {collisions.outOfBounds.map(inst => (
                    <li key={`oob-${inst}`}>
                      <button type="button" onClick={() => onSelectInst(inst)}>
                        {t('Die 이탈:')} <strong>{inst}</strong>
                      </button>
                    </li>
                  ))}
                  {collisions.overlaps.map((ov, idx) => (
                    <li key={`ov-${idx}`}>
                      <button type="button" onClick={() => onSelectInst(ov.a)}>
                        {t('겹침(Halo 포함):')} <strong>{ov.a}</strong> ↔ <strong>{ov.b}</strong>
                      </button>
                    </li>
                  ))}
                  {macroOverflowBlocks.map(sb => {
                    const lay = macroLayoutsByInst[sb.inst_name]
                    return (
                      <li key={`mac-ov-${sb.inst_name}`}>
                        <button
                          type="button"
                          onClick={() => {
                            onSelectInst(sb.inst_name)
                            onInspectorTabChange('subblocks')
                          }}
                        >
                          {t('내부 매크로 배치 불가:')} <strong>{sb.inst_name}</strong> {t('({{overflowCount}}/{{count}}개)', { overflowCount: lay.overflowCount, count: lay.totalCount })}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}

            {/* Sub-block Utilization Comparison Table */}
            <div className="fp-top-card">
              <div className="fp-top-card-head"><strong>{t('Sub-block 사이즈 · Utilization 요약')}</strong></div>
              <div className="fp-top-table-wrap">
                <table className="fp-top-table">
                  <thead>
                    <tr>
                      <th>{t('블록')}</th>
                      <th>{t('모드')}</th>
                      <th>{t('크기 (µm)')}</th>
                      <th>Std Util</th>
                      <th>Tot Util</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plan.subblocks.map(sb => {
                      const u = computeSubblockUtil(sb, plan.target_util_pct)
                      return (
                        <tr
                          key={sb.id}
                          className={sb.inst_name === selectedInst ? 'is-selected' : ''}
                          onClick={() => {
                            onSelectInst(sb.inst_name)
                            onInspectorTabChange('subblocks')
                          }}
                        >
                          <td><strong>{sb.inst_name}</strong></td>
                          <td>{sb.mode === 'real_db' ? 'DB' : sb.kind === 'macro' ? 'MACRO' : 'BB'}</td>
                          <td>{sb.width.toFixed(0)}×{sb.height.toFixed(0)}</td>
                          <td style={{ color: utilSeverityColor(u.severity), fontWeight: 700 }}>
                            {sb.kind !== 'subblock' || u.severity === 'empty'
                              ? '—'
                              : u.stdUtilPct !== null && u.stdUtilPct < 999
                                ? `${u.stdUtilPct.toFixed(1)}%`
                                : t('초과')}
                          </td>
                          <td>{sb.kind === 'subblock' && u.totalUtilPct !== null ? `${u.totalUtilPct.toFixed(1)}%` : '—'}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Export Controls */}
            <div className="fp-top-card">
              <div className="fp-top-card-head"><strong>{t('내보내기 · 스크립트 생성')}</strong></div>
              <div className="fp-top-export-grid">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => downloadText(exportTopPlanCsv(plan), `${plan.title.replace(/[^A-Za-z0-9_-]+/g, '_')}_top_summary.csv`, 'text/csv;charset=utf-8')}
                >
                  <Download size={13} /><span>{t('Util · 크기 요약 CSV')}</span>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => downloadText(exportTopPlanTcl(plan, 'innovus'), `${plan.title.replace(/[^A-Za-z0-9_-]+/g, '_')}_innovus.tcl`)}
                >
                  <Download size={13} /><span>Innovus Tcl</span>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => downloadText(exportTopPlanTcl(plan, 'icc2'), `${plan.title.replace(/[^A-Za-z0-9_-]+/g, '_')}_icc2.tcl`)}
                >
                  <Download size={13} /><span>ICC2 / FC Tcl</span>
                </Button>
                {onOpenVisioExport && (
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="top-summary-visio-export-btn"
                    onClick={onOpenVisioExport}
                  >
                    <Download size={13} /><span>{t('Visio (.vsdx) 내보내기')}</span>
                  </Button>
                )}
                {onOpenAutoPartition && (
            <button
              type="button"
              className="fp-top-mini-btn"
              data-testid="top-auto-partition-btn"
              onClick={onOpenAutoPartition}
              title={t('TritonPart · RPolyPlan · WISP 기반 TOP Sub-block 자동 파티셔닝 & L자 직교 Shaping')}
            >
              <Layers size={12} /><span>{t('자동 분할 · L자')}</span>
            </button>
          )}
          {onOpenVisioImport && (
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="top-summary-visio-import-btn"
                    onClick={onOpenVisioImport}
                  >
                    <Upload size={13} /><span>{t('Visio (.vsdx) 가져오기')}</span>
                  </Button>
                )}
                <Button size="sm" disabled={savingPlan || !canWrite} onClick={() => void onSavePlan()}>
                  <Save size={13} /><span>{t('DB에 계획 저장')}</span>
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}
