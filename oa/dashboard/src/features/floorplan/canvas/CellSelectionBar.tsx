import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  BoxSelect,
  Check,
  ChevronDown,
  ChevronRight,
  Crosshair,
  Eraser,
  Layers,
  Paintbrush,
  Palette,
  Sparkles,
  Square,
  SquareDashed,
  Trash2,
  X,
} from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import type { CellPackStore, CellTreeNode } from '../cellPack'
import type { CellNamePackStore } from '../cellNamePack'
import type { ModuleRegionSummary } from '../floorplanApi'
import type { ColorFillStyle, ModuleLayer } from '../moduleContours'
import { compileSearchPattern, scoreMatch } from '../checklistReuse'
import {
  buildUnifiedPaintedColorGroups,
  getAncestorModulePaths,
  type ClickModuleOptions,
  type UnifiedPaintedColorGroup,
} from '../paintHelpers'
import {
  CELL_PAINT_PALETTE,
  type PaintedCellItem,
  type SelectedCellItem,
} from './cellPaintOverlay'
import { formatCellArea, formatCellUm } from './helpers'
import { useInstanceCopyMenu } from '../InstanceCopyContextMenu'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export interface CellSelectionBarProps {
  cellPackStore: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  moduleRegions: readonly ModuleRegionSummary[]
  moduleLayers: readonly ModuleLayer[]
  selectedModules: readonly string[]
  onSelectModules: (next: string[]) => void
  onClickModule?: (path: string, options?: boolean | ClickModuleOptions) => void
  onSelectModulesDistinct?: (paths: string[]) => void
  selectedMacros: readonly string[]
  cellSelectMode: boolean
  onToggleCellSelectMode: () => void
  selectedCells: ReadonlyMap<string, SelectedCellItem>
  selectionTruncated: boolean
  paintedCells: ReadonlyMap<string, PaintedCellItem>
  onPaintSelected: (color: string) => void
  onPaintSelectedDistinct?: () => void
  onSetSelectedFillStyle?: (style: ColorFillStyle) => void
  /** Fast 60fps Canvas2D-only preview while dragging the native color picker (cells only). */
  onPreviewPaintSelected?: (color: string | null) => void
  onUnpaintSelected: () => void
  onFocusSelected: () => void
  onClearSelection: () => void
  onSelectPaintedColor: (color: string, focus?: boolean) => void
  onClearPaintedColor: (color: string) => void
  onClearAllPainted: () => void
  onMouseEnterBar: () => void
  topOffset?: number
}

const KIND_SHORT: Record<'std' | 'ff' | 'lat', string> = {
  ff: 'FF',
  lat: 'LAT',
  std: 'STD',
}

const PRESET_HEX_SET = new Set(CELL_PAINT_PALETTE.map(p => p.hex.toLowerCase()))
const COLOR_PICKER_COMMIT_IDLE_MS = 240

function formatCompactArea(a: number): string {
  if (a >= 1_000_000) return `${(a / 1_000_000).toFixed(2)}mm²`
  if (a >= 1000) return `${(a / 1000).toFixed(1)}kµm²`
  return `${Math.round(a)}µm²`
}

function formatGroupChipLabel(grp: UnifiedPaintedColorGroup): string {
  const parts: string[] = []
  if (grp.modulePaths.length > 0) parts.push(i18n.t('모듈 {{modulePathCount}}', { modulePathCount: grp.modulePaths.length }))
  if (grp.macroPaths.length > 0) parts.push(i18n.t('매크로 {{macroPathCount}}', { macroPathCount: grp.macroPaths.length }))
  if (grp.cellCount > 0) parts.push(i18n.t('셀 {{cellCount}}', { cellCount: grp.cellCount.toLocaleString() }))
  return parts.join('·') || String(grp.totalCount)
}

function formatGroupChipTitle(grp: UnifiedPaintedColorGroup): string {
  const lines: string[] = []
  if (grp.modulePaths.length > 0) {
    const sample = grp.modulePaths.slice(0, 4).join(', ')
    const extra = grp.modulePaths.length > 4 ? ` ${i18n.t('외 {{count}}개', { count: grp.modulePaths.length - 4 })}` : ''
    lines.push(i18n.t('모듈 {{count}}개: {{sample}}{{extra}}', { count: grp.modulePaths.length, sample, extra }))
  }
  if (grp.macroPaths.length > 0) {
    lines.push(i18n.t('매크로 {{count}}개', { count: grp.macroPaths.length }))
  }
  if (grp.cellCount > 0) {
    lines.push(i18n.t('개별 셀 {{count}}개', { count: grp.cellCount.toLocaleString() }))
  }
  lines.push(i18n.t('클릭: 이 색 대상 선택 · 더블클릭: 위치로 이동'))
  return lines.join('\n')
}

function PaintedColorChips({
  groups,
  onSelectPaintedColor,
  onClearPaintedColor,
}: {
  groups: readonly UnifiedPaintedColorGroup[]
  onSelectPaintedColor: (color: string, focus?: boolean) => void
  onClearPaintedColor: (color: string) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      {groups.map(grp => (
        <span key={grp.color} className="fp-cell-painted-chip">
          <button
            type="button"
            className="fp-cell-painted-chip-main"
            title={formatGroupChipTitle(grp)}
            onClick={() => onSelectPaintedColor(grp.color, false)}
            onDoubleClick={() => onSelectPaintedColor(grp.color, true)}
          >
            <i style={{ backgroundColor: grp.color }} aria-hidden="true" />
            <span>{formatGroupChipLabel(grp)}</span>
          </button>
          <button
            type="button"
            className="fp-cell-painted-chip-x"
            aria-label={t('이 색상 색칠 지우기')}
            title={t('이 색상 색칠 해제')}
            onClick={() => onClearPaintedColor(grp.color)}
          >
            <X size={9} aria-hidden="true" />
          </button>
        </span>
      ))}
    </>
  )
}

export const CellSelectionBar = memo(function CellSelectionBar({
  cellPackStore,
  cellNamePackStore = null,
  moduleRegions,
  moduleLayers,
  selectedModules,
  onSelectModules,
  onClickModule,
  onSelectModulesDistinct,
  selectedMacros,
  cellSelectMode,
  onToggleCellSelectMode,
  selectedCells,
  selectionTruncated,
  paintedCells,
  onPaintSelected,
  onPaintSelectedDistinct,
  onSetSelectedFillStyle,
  onPreviewPaintSelected,
  onUnpaintSelected,
  onFocusSelected,
  onClearSelection,
  onSelectPaintedColor,
  onClearPaintedColor,
  onClearAllPainted,
  onMouseEnterBar,
  topOffset = 0,
}: CellSelectionBarProps) {
  const { t } = useTranslation()
  const selCellCount = selectedCells.size
  const selModCount = selectedModules.length
  const selMacroCount = selectedMacros.length
  const fullHierTree = cellNamePackStore?.hierTree ?? null
  const hasModules = Boolean((fullHierTree && fullHierTree.rootIds.length > 0) || (cellPackStore && cellPackStore.treeRoots.length > 0) || moduleRegions.length > 0)

  const selKind: 'cell' | 'module' | 'macro' | 'none' =
    selCellCount > 0
      ? 'cell'
      : selModCount > 0
        ? 'module'
        : selMacroCount > 0
          ? 'macro'
          : 'none'
  const selCount = selKind === 'cell' ? selCellCount : selKind === 'module' ? selModCount : selMacroCount

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const [pickerExpanded, setPickerExpanded] = useState<Set<string>>(() => new Set())
  const [pickerLimit, setPickerLimit] = useState(80)
  const barRootRef = useRef<HTMLDivElement | null>(null)
  const pickerInputRef = useRef<HTMLInputElement | null>(null)
  const copyMenu = useInstanceCopyMenu()
  const copyMenuOpenRef = useRef(false)
  copyMenuOpenRef.current = copyMenu.isOpen
  const hierSep = cellNamePackStore?.index.hier_separator || cellPackStore?.index.hier_separator || '/'

  const colorInputRef = useRef<HTMLInputElement | null>(null)
  const customLabelRef = useRef<HTMLLabelElement | null>(null)
  const pendingColorRef = useRef<string | null>(null)
  const commitTimerRef = useRef<number | null>(null)
  const isPickerActiveRef = useRef(false)
  const onPaintSelectedRef = useRef(onPaintSelected)
  onPaintSelectedRef.current = onPaintSelected
  const onPreviewPaintSelectedRef = useRef(onPreviewPaintSelected)
  onPreviewPaintSelectedRef.current = onPreviewPaintSelected

  const cancelPendingCommit = () => {
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current)
      commitTimerRef.current = null
    }
  }

  const flushColorCommit = (explicitColor?: string) => {
    cancelPendingCommit()
    const color = explicitColor ?? pendingColorRef.current
    pendingColorRef.current = null
    isPickerActiveRef.current = false
    if (color) {
      if (customLabelRef.current && PRESET_HEX_SET.has(color.toLowerCase())) {
        customLabelRef.current.style.backgroundColor = ''
      }
      onPreviewPaintSelectedRef.current?.(null)
      onPaintSelectedRef.current(color)
    }
  }

  useEffect(() => {
    cancelPendingCommit()
    pendingColorRef.current = null
    isPickerActiveRef.current = false
    if (customLabelRef.current) customLabelRef.current.style.backgroundColor = ''
    onPreviewPaintSelectedRef.current?.(null)
  }, [selectedCells, selectedModules, selectedMacros])

  useEffect(() => {
    return () => {
      cancelPendingCommit()
      onPreviewPaintSelectedRef.current?.(null)
    }
  }, [])

  // Close module picker popover on outside click or Escape
  useEffect(() => {
    if (!pickerOpen) return
    const t = window.setTimeout(() => pickerInputRef.current?.focus(), 0)
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (barRootRef.current?.contains(target)) return
      if (target?.closest?.('[data-fp-instance-ctx-menu="true"]')) return
      setPickerOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (copyMenuOpenRef.current) return
        e.preventDefault()
        e.stopPropagation()
        setPickerOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.clearTimeout(t)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [pickerOpen])

  const prevPickerOpenRef = useRef(pickerOpen)
  useEffect(() => {
    if (prevPickerOpenRef.current && !pickerOpen) {
      copyMenu.closeMenu()
    }
    prevPickerOpenRef.current = pickerOpen
  }, [pickerOpen, copyMenu.closeMenu])

  useEffect(() => {
    setPickerLimit(80)
  }, [pickerQuery])

  const moduleLayerByPath = useMemo(() => {
    const map = new Map<string, ModuleLayer>()
    for (let i = 0; i < moduleLayers.length; i++) {
      map.set(moduleLayers[i].path, moduleLayers[i])
    }
    return map
  }, [moduleLayers])

  const selectedModSet = useMemo(() => new Set(selectedModules), [selectedModules])

  const regionByPath = useMemo(
    () => new Map(moduleRegions.map(r => [r.hier_path, r])),
    [moduleRegions],
  )

  const cellStats = useMemo(() => {
    let ff = 0
    let lat = 0
    let std = 0
    let areaUm2 = 0
    let anyPainted = false
    let uniformColor: string | null = null
    let uniformInit = false
    let sole: SelectedCellItem | null = null
    for (const c of selectedCells.values()) {
      if (selectedCells.size === 1) sole = c
      if (c.kind === 'ff') ff++
      else if (c.kind === 'lat') lat++
      else std++
      areaUm2 += c.areaUm2
      const p = paintedCells.get(c.key)
      if (p) {
        anyPainted = true
        if (!uniformInit) {
          uniformColor = p.color.toLowerCase()
          uniformInit = true
        } else if (uniformColor !== p.color.toLowerCase()) {
          uniformColor = null
        }
      } else {
        uniformColor = null
        uniformInit = true
      }
    }
    return { ff, lat, std, areaUm2, anyPainted, uniformColor, sole }
  }, [selectedCells, paintedCells])

  // Compute ancestor module paths for selected cells so users can jump straight from a cell to its module!
  const cellAncestorModules = useMemo(() => {
    if (selKind !== 'cell' || !hasModules) return [] as string[]
    const sample = cellStats.sole || selectedCells.values().next().value
    if (!sample) return [] as string[]
    const rawParent = sample.resolvedName?.parentPath || sample.nodePath
    return getAncestorModulePaths(rawParent, cellPackStore, moduleRegions, cellNamePackStore)
  }, [selKind, hasModules, cellStats.sole, selectedCells, cellPackStore, moduleRegions, cellNamePackStore])

  const moduleOrMacroStats = useMemo(() => {
    const paths = selKind === 'module' ? selectedModules : selKind === 'macro' ? selectedMacros : []
    let cellCount = 0
    let areaUm2 = 0
    let anyPainted = false
    let uniformColor: string | null = null
    let uniformInit = false
    let fillCount = 0
    let outlineCount = 0
    for (const p of paths) {
      if (selKind === 'module') {
        const node = cellPackStore?.treeByPath.get(p)
        if (node) {
          cellCount += node.subtreeCellCount
          areaUm2 += node.subtreeAreaUm2
        } else if (fullHierTree) {
          const hid = fullHierTree.findIdByPath(p)
          if (hid >= 0) cellCount += fullHierTree.cellCounts[hid]
        } else {
          const mr = regionByPath.get(p)
          if (mr) {
            cellCount += mr.cell_count
            areaUm2 += mr.area_um2
          }
        }
      }
      const l = moduleLayerByPath.get(p)
      if (l) {
        anyPainted = true
        const effectiveStyle: ColorFillStyle = l.fillStyle ?? (l.isMacro ? 'outline' : 'fill')
        if (effectiveStyle === 'outline') outlineCount++
        else fillCount++
        const lc = l.color.toLowerCase()
        if (!uniformInit) {
          uniformColor = lc
          uniformInit = true
        } else if (uniformColor !== lc) {
          uniformColor = null
        }
      } else {
        uniformColor = null
        uniformInit = true
      }
    }
    const uniformStyle: ColorFillStyle | null =
      anyPainted && fillCount > 0 && outlineCount === 0
        ? 'fill'
        : anyPainted && outlineCount > 0 && fillCount === 0
          ? 'outline'
          : null
    return { cellCount, areaUm2, anyPainted, uniformColor, uniformStyle }
  }, [selKind, selectedModules, selectedMacros, cellPackStore, fullHierTree, regionByPath, moduleLayerByPath])

  const activeAnyPainted = selKind === 'cell' ? cellStats.anyPainted : moduleOrMacroStats.anyPainted
  const activeUniformColor = selKind === 'cell' ? cellStats.uniformColor : moduleOrMacroStats.uniformColor

  const unifiedPaintedGroups = useMemo(
    () => buildUnifiedPaintedColorGroups(moduleLayers, paintedCells),
    [moduleLayers, paintedCells],
  )
  const paintedTotal = useMemo(
    () => unifiedPaintedGroups.reduce((acc, g) => acc + g.totalCount, 0),
    [unifiedPaintedGroups],
  )

  const customActiveColor = activeUniformColor && !PRESET_HEX_SET.has(activeUniformColor)
    ? activeUniformColor
    : '#ef4444'

  useEffect(() => {
    if (isPickerActiveRef.current) return
    if (colorInputRef.current && colorInputRef.current.value.toLowerCase() !== customActiveColor.toLowerCase()) {
      colorInputRef.current.value = customActiveColor
    }
  }, [customActiveColor, selCount])

  useEffect(() => {
    const el = colorInputRef.current
    if (!el) return
    const handleNativeChange = () => {
      flushColorCommit(el.value)
    }
    el.addEventListener('change', handleNativeChange)
    return () => {
      el.removeEventListener('change', handleNativeChange)
    }
  }, [selCount > 0])

  // Flattened hierarchy entries for picker search (computed lazily only when picker is open and no full HTR1 tree)
  const flatPickerModules = useMemo(() => {
    if (!pickerOpen || fullHierTree) return [] as { path: string; name: string; cellCount: number; areaUm2: number }[]
    if (cellPackStore) {
      const out: { path: string; name: string; cellCount: number; areaUm2: number }[] = []
      const walk = (nodes: CellTreeNode[]) => {
        for (const n of nodes) {
          out.push({
            path: n.node.path,
            name: n.node.name,
            cellCount: n.subtreeCellCount,
            areaUm2: n.subtreeAreaUm2,
          })
          if (n.children.length) walk(n.children)
        }
      }
      walk(cellPackStore.treeRoots)
      return out
    }
    return moduleRegions.map(mr => ({
      path: mr.hier_path,
      name: mr.hier_path.split('/').pop() || mr.hier_path,
      cellCount: mr.cell_count,
      areaUm2: mr.area_um2,
    }))
  }, [pickerOpen, fullHierTree, cellPackStore, moduleRegions])

  const compiledPickerPat = useMemo(
    () => (pickerOpen && pickerQuery.trim() ? compileSearchPattern(pickerQuery) : null),
    [pickerOpen, pickerQuery],
  )

  const matchedPickerModules = useMemo(() => {
    if (!pickerOpen || !pickerQuery.trim()) return null
    if (fullHierTree) {
      const res = fullHierTree.searchNodes(pickerQuery.trim(), { limit: Math.max(200, pickerLimit + 80) })
      return res.items.map(hit => {
        const cp = cellPackStore?.treeByPath.get(hit.path)
        return {
          path: hit.path,
          name: hit.name,
          cellCount: hit.cellCount,
          areaUm2: cp ? cp.subtreeAreaUm2 : 0,
          score: hit.score,
        }
      })
    }
    if (!compiledPickerPat) return null
    const hits: { path: string; name: string; cellCount: number; areaUm2: number; score: number }[] = []
    for (const item of flatPickerModules) {
      const sc = scoreMatch(item.path, item.name, compiledPickerPat)
      if (sc !== null) hits.push({ ...item, score: sc })
    }
    hits.sort((a, b) => (b.score - a.score) || (b.areaUm2 - a.areaUm2) || a.path.localeCompare(b.path))
    return hits
  }, [pickerOpen, pickerQuery, fullHierTree, pickerLimit, cellPackStore, compiledPickerPat, flatPickerModules])

  const topLevelModulePaths = useMemo(() => {
    if (cellPackStore) {
      const d1 = cellPackStore.treeRoots.filter(r => r.node.depth === 1)
      const roots = d1.length ? d1 : cellPackStore.treeRoots
      return roots.map(r => r.node.path)
    }
    return moduleRegions.slice(0, 16).map(mr => mr.hier_path)
  }, [cellPackStore, moduleRegions])

  if (!hasModules && !cellPackStore && selCount === 0 && paintedTotal === 0) {
    return null
  }

  const expanded = selCount > 0 || cellSelectMode

  const toggleModuleInSelection = (path: string, options: boolean | ClickModuleOptions = false) => {
    if (onClickModule) {
      onClickModule(path, options)
      return
    }
    const isolate = typeof options === 'boolean' ? options : Boolean(options.isolate)
    const ensureOn = typeof options === 'object' && Boolean(options.ensureOn)
    if (!isolate) {
      if (selectedModSet.has(path)) {
        if (!ensureOn) onSelectModules(selectedModules.filter(p => p !== path))
      } else {
        onSelectModules([...selectedModules, path])
      }
    } else if (selectedModules.length === 1 && selectedModules[0] === path) {
      if (!ensureOn) onSelectModules([])
    } else {
      onSelectModules([path])
    }
  }

  const toggleModuleCheckbox = (path: string) => {
    if (moduleLayerByPath.has(path) && !selectedModSet.has(path)) {
      onSelectModules([...selectedModules, path])
      return
    }
    toggleModuleInSelection(path, false)
  }

  const renderPickerHierNode = (nid: number): ReactNode => {
    if (!fullHierTree) return null
    const path = fullHierTree.getPath(nid)
    const name = fullHierTree.names[nid]
    const depth = fullHierTree.depths[nid]
    const cellCount = fullHierTree.cellCounts[nid]
    const hasKids = fullHierTree.hasChildren(nid)
    const isExp = pickerExpanded.has(path)
    const isSel = selectedModSet.has(path)
    const layer = moduleLayerByPath.get(path)
    const cp = cellPackStore?.treeByPath.get(path)
    return (
      <div key={path} className="fp-mod-picker-node">
        <div
          className={`fp-mod-picker-row${isSel ? ' is-selected' : ''}${layer ? ' is-painted' : ''}`}
          style={{ paddingLeft: `${Math.min(7, Math.max(0, depth - 1)) * 11 + 4}px` }}
          onContextMenu={e =>
            copyMenu.openMenu(e, {
              fullPath: path,
              leafName: name,
              separator: hierSep,
              badge: 'MOD',
            })
          }
        >
          {hasKids ? (
            <button
              type="button"
              className="fp-mod-picker-chev"
              aria-label={isExp ? t('{{name}} 접기', { name }) : t('{{name}} 펼치기', { name })}
              onClick={() => setPickerExpanded(prev => {
                const next = new Set(prev)
                if (next.has(path)) next.delete(path)
                else next.add(path)
                return next
              })}
            >
              {isExp ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          ) : (
            <span className="fp-mod-picker-spacer" aria-hidden="true" />
          )}
          <button
            type="button"
            role="checkbox"
            aria-checked={isSel}
            aria-label={t('{{name}} 다중 선택 토글', { name })}
            className={`fp-mod-check${isSel ? ' is-checked' : ''}`}
            onClick={e => {
              e.stopPropagation()
              toggleModuleCheckbox(path)
            }}
          >
            {isSel && <Check size={9} strokeWidth={3} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="fp-mod-picker-btn"
            title={t('{{path}} ({{cellCount}} cells{{subtreeAreaUm2}}) — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사', { path, cellCount: cellCount.toLocaleString(), subtreeAreaUm2: cp ? ` · ${formatCompactArea(cp.subtreeAreaUm2)}` : '' })}
            onClick={e => toggleModuleInSelection(path, e.altKey)}
          >
            <span className="fp-mod-picker-name">{name}</span>
            {layer && (
              <i
                className="fp-mod-picker-dot"
                style={{ backgroundColor: layer.color }}
                title={t('색칠됨 ({{color}})', { color: layer.color })}
                aria-hidden="true"
              />
            )}
            <small className="fp-mod-picker-meta">{cellCount.toLocaleString()}</small>
          </button>
        </div>
        {hasKids && isExp && fullHierTree.getChildren(nid).slice(0, 80).map(renderPickerHierNode)}
      </div>
    )
  }

  const renderPickerTreeNode = (t: CellTreeNode): ReactNode => {
    const hasKids = t.children.length > 0
    const isExp = pickerExpanded.has(t.node.path)
    const isSel = selectedModSet.has(t.node.path)
    const layer = moduleLayerByPath.get(t.node.path)
    return (
      <div key={t.node.path} className="fp-mod-picker-node">
        <div
          className={`fp-mod-picker-row${isSel ? ' is-selected' : ''}${layer ? ' is-painted' : ''}`}
          style={{ paddingLeft: `${Math.min(4, Math.max(0, t.node.depth - 1)) * 12 + 4}px` }}
          onContextMenu={e =>
            copyMenu.openMenu(e, {
              fullPath: t.node.path,
              leafName: t.node.name,
              separator: hierSep,
              badge: 'MOD',
            })
          }
        >
          {hasKids ? (
            <button
              type="button"
              className="fp-mod-picker-chev"
              aria-label={isExp ? i18n.t('{{name}} 접기', { name: t.node.name }) : i18n.t('{{name}} 펼치기', { name: t.node.name })}
              onClick={() => setPickerExpanded(prev => {
                const next = new Set(prev)
                if (next.has(t.node.path)) next.delete(t.node.path)
                else next.add(t.node.path)
                return next
              })}
            >
              {isExp ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          ) : (
            <span className="fp-mod-picker-spacer" aria-hidden="true" />
          )}
          <button
            type="button"
            role="checkbox"
            aria-checked={isSel}
            aria-label={i18n.t('{{name}} 다중 선택 토글', { name: t.node.name })}
            className={`fp-mod-check${isSel ? ' is-checked' : ''}`}
            onClick={e => {
              e.stopPropagation()
              toggleModuleCheckbox(t.node.path)
            }}
          >
            {isSel && <Check size={9} strokeWidth={3} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="fp-mod-picker-btn"
            title={i18n.t('{{path}} ({{subtreeCellCount}} cells · {{subtreeAreaUm2}}) — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사', { path: t.node.path, subtreeCellCount: t.subtreeCellCount.toLocaleString(), subtreeAreaUm2: formatCompactArea(t.subtreeAreaUm2) })}
            onClick={e => toggleModuleInSelection(t.node.path, e.altKey)}
          >
            <span className="fp-mod-picker-name">{t.node.name}</span>
            {layer && (
              <i
                className="fp-mod-picker-dot"
                style={{ backgroundColor: layer.color }}
                title={i18n.t('색칠됨 ({{color}})', { color: layer.color })}
                aria-hidden="true"
              />
            )}
            <small className="fp-mod-picker-meta">{t.subtreeCellCount.toLocaleString()}</small>
          </button>
        </div>
        {hasKids && isExp && t.children.slice(0, 80).map(renderPickerTreeNode)}
      </div>
    )
  }

  return (
    <div
      ref={barRootRef}
      className={`fp-cell-select-bar${expanded ? ' is-expanded' : ''}${pickerOpen && hasModules ? ' is-picking' : ''}`}
      style={topOffset > 0 ? { top: 10 + topOffset } : undefined}
      role="region"
      aria-label={t('통합 선택 및 색칠 도구')}
      onMouseEnter={onMouseEnterBar}
      onMouseDown={e => e.stopPropagation()}
    >
      <div className="fp-cell-select-row">
        {hasModules && (
          <button
            type="button"
            className={`fp-cell-mode-btn${pickerOpen || selKind === 'module' ? ' is-on' : ''}`}
            aria-expanded={pickerOpen}
            aria-haspopup="dialog"
            title={t('모듈(Instance 계층)을 선택해 눈에 띄는 색상으로 칠합니다')}
            onClick={() => setPickerOpen(v => !v)}
          >
            <Layers size={13} aria-hidden="true" />
            <span>{t('모듈 선택')}</span>
            {(selKind === 'module' || pickerOpen) && <b className="fp-cell-mode-badge" style={selKind === 'module' ? undefined : { visibility: 'hidden' }}>{selKind === 'module' ? selModCount : 0}</b>}
            <ChevronDown size={11} aria-hidden="true" />
          </button>
        )}

        {Boolean(cellPackStore) && (
          <button
            type="button"
            className={`fp-cell-mode-btn${cellSelectMode ? ' is-on' : ''}`}
            aria-pressed={cellSelectMode}
            title={
              cellSelectMode
                ? t('셀 다중선택 모드 켜짐 — 드래그로 영역 선택 · 클릭으로 개별 추가/제거 · Space+드래그 이동 (Esc 종료)')
                : t('셀 다중선택 모드 켜기 (드래그 영역 선택 · 클릭 토글 · 줌인 시 Shift+드래그 / Shift·Ctrl+클릭 가능)')
            }
            onClick={() => {
              setPickerOpen(false)
              onToggleCellSelectMode()
            }}
          >
            <BoxSelect size={13} aria-hidden="true" />
            <span>{t('셀 다중선택')}</span>
          </button>
        )}

        {expanded && (
          <>
            {selCount === 0 ? (
              <span className="fp-cell-sel-hint">
                {t('드래그로 영역 선택 · 클릭으로 셀 추가/해제')}
              </span>
            ) : selKind === 'module' ? (
              <div
                className="fp-cell-sel-summary"
                onContextMenu={
                  selModCount === 1
                    ? e =>
                        copyMenu.openMenu(e, {
                          fullPath: selectedModules[0],
                          separator: hierSep,
                          badge: 'MOD',
                        })
                    : undefined
                }
              >
                <span className="fp-sel-scope-tag is-mod">MOD</span>
                {selModCount === 1 ? (
                  <span className="fp-cell-sel-name" title={t('{{path}} — 우클릭: 경로·이름 복사', { path: selectedModules[0] })}>
                    {selectedModules[0].split('/').slice(-2).join('/')}
                  </span>
                ) : (
                  <span className="fp-cell-sel-count">
                    <Trans t={t} i18nKey="<b>{{selModCount}}</b>개 모듈 선택" values={{ selModCount: selModCount.toLocaleString() }} components={{ b: <b /> }} />
                  </span>
                )}
                {moduleOrMacroStats.cellCount > 0 && (
                  <span className="fp-cell-sel-meta">
                    {moduleOrMacroStats.cellCount.toLocaleString()} cells{moduleOrMacroStats.areaUm2 > 0 ? ` · ${formatCompactArea(moduleOrMacroStats.areaUm2)}` : ''}
                  </span>
                )}
              </div>
            ) : selKind === 'macro' ? (
              <div
                className="fp-cell-sel-summary"
                onContextMenu={
                  selMacroCount === 1
                    ? e =>
                        copyMenu.openMenu(e, {
                          fullPath: selectedMacros[0],
                          separator: hierSep,
                          badge: 'MACRO',
                        })
                    : undefined
                }
              >
                <span className="fp-sel-scope-tag is-macro">MACRO</span>
                {selMacroCount === 1 ? (
                  <span className="fp-cell-sel-name" title={t('{{path}} — 우클릭: 경로·이름 복사', { path: selectedMacros[0] })}>
                    {selectedMacros[0].split('/').pop() || selectedMacros[0]}
                  </span>
                ) : (
                  <span className="fp-cell-sel-count">
                    <Trans t={t} i18nKey="<b>{{selMacroCount}}</b>개 매크로 선택" values={{ selMacroCount: selMacroCount.toLocaleString() }} components={{ b: <b /> }} />
                  </span>
                )}
              </div>
            ) : selCellCount === 1 && cellStats.sole ? (
              <div
                className="fp-cell-sel-summary"
                onContextMenu={e => {
                  const sole = cellStats.sole
                  if (!sole) return
                  copyMenu.openMenu(e, {
                    fullPath: sole.resolvedName?.fullPath || sole.nodePath,
                    leafName: sole.resolvedName?.leafName,
                    separator: hierSep,
                    badge: KIND_SHORT[sole.kind],
                  })
                }}
              >
                <span className={`fp-cell-kind-tag is-${cellStats.sole.kind}`}>
                  {KIND_SHORT[cellStats.sole.kind]}
                </span>
                <span
                  className="fp-cell-sel-name"
                  title={t('{{path}} — 우클릭: 경로·이름 복사', { path: cellStats.sole.resolvedName?.fullPath || `${cellStats.sole.nodePath} (${formatCellUm(cellStats.sole.llx)}, ${formatCellUm(cellStats.sole.lly)} µm)` })}
                >
                  {cellStats.sole.resolvedName?.leafName || cellStats.sole.nodePath}
                </span>
                <span className="fp-cell-sel-meta">
                  {formatCellUm(cellStats.sole.width)}×{formatCellUm(cellStats.sole.height)}µm
                </span>
              </div>
            ) : (
              <div className="fp-cell-sel-summary">
                <span className="fp-cell-sel-count">
                  <Trans t={t} i18nKey="<b>{{selCellCount}}{{selectionTruncated}}</b>개 셀 선택" values={{ selCellCount: selCellCount.toLocaleString(), selectionTruncated: selectionTruncated ? '+' : '' }} components={{ b: <b /> }} />
                </span>
                <span className="fp-cell-sel-meta">
                  {cellStats.ff > 0 ? `FF ${cellStats.ff.toLocaleString()}` : ''}
                  {cellStats.ff > 0 && (cellStats.lat > 0 || cellStats.std > 0) ? ' · ' : ''}
                  {cellStats.lat > 0 ? `LAT ${cellStats.lat.toLocaleString()}` : ''}
                  {cellStats.lat > 0 && cellStats.std > 0 ? ' · ' : ''}
                  {cellStats.std > 0 ? `STD ${cellStats.std.toLocaleString()}` : ''}
                  {' · '}{formatCellArea(cellStats.areaUm2)}
                </span>
              </div>
            )}

            {selKind === 'cell' && cellAncestorModules.length > 0 && (
              <>
                <i className="fp-cell-sel-sep" aria-hidden="true" />
                <div className="fp-cell-mod-crumbs" role="group" aria-label={t('소속 모듈로 선택 확장')}>
                  <span className="fp-cell-mod-crumbs-lbl" title={t('이 셀이 속한 모듈 전체를 선택해 한 번에 색칠합니다')}>
                    {t('모듈 확장:')}
                  </span>
                  {cellAncestorModules.slice(-3).map((ancPath, idx) => {
                    const seg = ancPath.split('/').pop() || ancPath
                    const isTruncatedStart = idx === 0 && cellAncestorModules.length > 3
                    return (
                      <span key={ancPath} className="fp-cell-mod-crumb-wrap">
                        {isTruncatedStart && <span className="fp-cell-mod-crumb-sep">…/</span>}
                        {idx > 0 && <span className="fp-cell-mod-crumb-sep">/</span>}
                        <button
                          type="button"
                          className="fp-cell-mod-crumb-btn"
                          title={t('모듈 "{{ancPath}}" 전체를 즉시 색칠·라벨 표시하기 · 우클릭: 경로·이름 복사', { ancPath })}
                          onClick={() => (onClickModule ? onClickModule(ancPath, { ensureOn: true }) : toggleModuleInSelection(ancPath, { ensureOn: true }))}
                          onContextMenu={e =>
                            copyMenu.openMenu(e, {
                              fullPath: ancPath,
                              leafName: seg,
                              separator: hierSep,
                              badge: 'MOD',
                            })
                          }
                        >
                          {seg}
                        </button>
                      </span>
                    )
                  })}
                </div>
              </>
            )}

            {selCount > 0 && (
              <>
                <i className="fp-cell-sel-sep" aria-hidden="true" />
                <div className="fp-cell-paint-palette" role="group" aria-label={t('선택 대상 색칠')}>
                  <span className="fp-cell-paint-label" title={t('선택한 대상에 색상을 칠합니다')}>
                    <Paintbrush size={12} aria-hidden="true" />
                  </span>
                  {CELL_PAINT_PALETTE.map(sw => {
                    const active = activeUniformColor === sw.hex.toLowerCase()
                    return (
                      <button
                        key={sw.hex}
                        type="button"
                        className={`fp-cell-swatch${active ? ' is-active' : ''}`}
                        style={{ backgroundColor: sw.hex }}
                        aria-label={t('{{label}}으로 색칠', { label: sw.label })}
                        title={t('{{label}} 색칠 ({{count}}개)', { label: sw.label, count: selCount.toLocaleString() })}
                        onClick={() => {
                          cancelPendingCommit()
                          pendingColorRef.current = null
                          isPickerActiveRef.current = false
                          if (customLabelRef.current) customLabelRef.current.style.backgroundColor = ''
                          onPreviewPaintSelected?.(null)
                          onPaintSelected(sw.hex)
                        }}
                      >
                        {active && <Check size={10} strokeWidth={3} aria-hidden="true" />}
                      </button>
                    )
                  })}
                  <label
                    ref={customLabelRef}
                    className={`fp-cell-swatch is-custom${activeUniformColor && !PRESET_HEX_SET.has(activeUniformColor) ? ' is-active' : ''}`}
                    title={t('직접 색상 선택')}
                    style={activeUniformColor && !PRESET_HEX_SET.has(activeUniformColor) ? { backgroundColor: activeUniformColor } : undefined}
                  >
                    <Palette size={11} aria-hidden="true" />
                    <input
                      ref={colorInputRef}
                      type="color"
                      aria-label={t('직접 색상 선택하여 색칠')}
                      defaultValue={customActiveColor}
                      onChange={e => {
                        const val = e.target.value
                        isPickerActiveRef.current = true
                        pendingColorRef.current = val
                        if (customLabelRef.current) {
                          customLabelRef.current.style.backgroundColor = val
                        }
                        if (selKind === 'cell' && onPreviewPaintSelected) {
                          onPreviewPaintSelected(val)
                          cancelPendingCommit()
                          commitTimerRef.current = window.setTimeout(() => {
                            commitTimerRef.current = null
                            flushColorCommit()
                          }, COLOR_PICKER_COMMIT_IDLE_MS)
                        } else {
                          cancelPendingCommit()
                          commitTimerRef.current = window.setTimeout(() => {
                            commitTimerRef.current = null
                            flushColorCommit()
                          }, COLOR_PICKER_COMMIT_IDLE_MS)
                        }
                      }}
                      onBlur={() => {
                        if (pendingColorRef.current) flushColorCommit()
                        else isPickerActiveRef.current = false
                      }}
                    />
                  </label>

                  {(selKind === 'module' || selKind === 'macro') && selCount >= 2 && onPaintSelectedDistinct && (
                    <button
                      type="button"
                      className="fp-cell-bar-btn"
                      title={t('선택한 {{count}}개 항목을 서로 다른 고대비 색으로 한꺼번에 색칠', { count: selCount })}
                      onClick={onPaintSelectedDistinct}
                    >
                      <Sparkles size={11} aria-hidden="true" />
                      <span>{t('각각')}</span>
                    </button>
                  )}

                  {(selKind === 'module' || selKind === 'macro') && onSetSelectedFillStyle && (
                    <button
                      type="button"
                      className="fp-cell-bar-btn"
                      disabled={!activeAnyPainted}
                      title={
                        moduleOrMacroStats.uniformStyle === 'outline'
                          ? t('내부 전체 채우기로 전환')
                          : t('윤곽선만 표시로 전환')
                      }
                      onClick={() => {
                        const nextStyle: ColorFillStyle = moduleOrMacroStats.uniformStyle === 'outline' ? 'fill' : 'outline'
                        onSetSelectedFillStyle(nextStyle)
                      }}
                    >
                      {moduleOrMacroStats.uniformStyle === 'outline'
                        ? <Square size={11} aria-hidden="true" />
                        : <SquareDashed size={11} aria-hidden="true" />}
                      <StableLabel reserve={t('윤곽선')}>{moduleOrMacroStats.uniformStyle === 'outline' ? t('채우기') : t('윤곽선')}</StableLabel>
                    </button>
                  )}

                  <button
                    type="button"
                    className="fp-cell-bar-btn"
                    disabled={!activeAnyPainted}
                    title={t('선택한 대상의 색칠 지우기')}
                    aria-label={t('선택 대상 색칠 지우기')}
                    onClick={() => {
                      cancelPendingCommit()
                      pendingColorRef.current = null
                      isPickerActiveRef.current = false
                      if (customLabelRef.current) customLabelRef.current.style.backgroundColor = ''
                      onPreviewPaintSelected?.(null)
                      onUnpaintSelected()
                    }}
                  >
                    <Eraser size={12} aria-hidden="true" />
                    <span>{t('지우기')}</span>
                  </button>
                </div>

                <i className="fp-cell-sel-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="fp-cell-bar-icon-btn"
                  title={t('선택한 대상 위치로 확대 이동')}
                  aria-label={t('선택 대상 위치로 이동')}
                  onClick={onFocusSelected}
                >
                  <Crosshair size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="fp-cell-bar-icon-btn"
                  title={t('선택 해제 (Esc)')}
                  aria-label={t('선택 해제')}
                  onClick={onClearSelection}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </>
            )}
          </>
        )}

        {!expanded && paintedTotal > 0 && (
          <>
            {(hasModules || Boolean(cellPackStore)) && <i className="fp-cell-sel-sep" aria-hidden="true" />}
            <div className="fp-cell-painted-inline">
              <span className="fp-cell-painted-title">
                <Paintbrush size={11} aria-hidden="true" />
                {t('색칠')} <b>{paintedTotal.toLocaleString()}</b>
              </span>
              <PaintedColorChips
                groups={unifiedPaintedGroups}
                onSelectPaintedColor={onSelectPaintedColor}
                onClearPaintedColor={onClearPaintedColor}
              />
              <button
                type="button"
                className="fp-cell-bar-btn is-danger"
                title={t('모든 모듈·매크로·셀 색칠 초기화')}
                aria-label={t('전체 색칠 초기화')}
                onClick={onClearAllPainted}
              >
                <Trash2 size={11} aria-hidden="true" />
              </button>
            </div>
          </>
        )}
      </div>

      {expanded && paintedTotal > 0 && (
        <div className="fp-cell-painted-strip">
          <span className="fp-cell-painted-title">
            {t('색칠됨')} <b>{paintedTotal.toLocaleString()}</b>
          </span>
          <div className="fp-cell-painted-chips">
            <PaintedColorChips
              groups={unifiedPaintedGroups}
              onSelectPaintedColor={onSelectPaintedColor}
              onClearPaintedColor={onClearPaintedColor}
            />
          </div>
          <button
            type="button"
            className="fp-cell-bar-btn is-danger fp-cell-painted-clear-all"
            title={t('모든 모듈·매크로·셀 색칠 해제')}
            onClick={onClearAllPainted}
          >
            <Trash2 size={11} aria-hidden="true" />
            <span>{t('전체 색칠 해제')}</span>
          </button>
        </div>
      )}

      {pickerOpen && hasModules && (
        <div className="fp-mod-picker-pop" role="dialog" aria-label={t('모듈 선택기')}>
          <div className="fp-mod-picker-head">
            <input
              ref={pickerInputRef}
              type="search"
              className="fp-mod-picker-search"
              placeholder={t('모듈 계층 검색… (* 와일드카드)')}
              value={pickerQuery}
              onChange={e => setPickerQuery(e.target.value)}
            />
            <button
              type="button"
              className="fp-cell-bar-icon-btn"
              aria-label={t('모듈 선택기 닫기')}
              onClick={() => setPickerOpen(false)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
          <div className="fp-mod-picker-actions">
            {matchedPickerModules !== null ? (
              <>
                <span className="fp-mod-picker-count">{t('{{count}}건 일치', { count: matchedPickerModules.length.toLocaleString() })}</span>
                {matchedPickerModules.length > 0 && (
                  <button
                    type="button"
                    className="fp-cell-bar-btn"
                    onClick={() => {
                      const paths = matchedPickerModules.slice(0, 64).map(m => m.path)
                      if (onSelectModulesDistinct) onSelectModulesDistinct(paths)
                      else onSelectModules(paths)
                    }}
                  >
                    {t('일치 {{count}}개 색칠', { count: Math.min(64, matchedPickerModules.length) })}
                  </button>
                )}
              </>
            ) : (
              <>
                {topLevelModulePaths.length > 0 && (
                  <button
                    type="button"
                    className="fp-cell-bar-btn"
                    title={t('최상위 모듈을 서로 다른 고대비 색상과 라벨로 한꺼번에 표시합니다')}
                    onClick={() => {
                      if (onSelectModulesDistinct) onSelectModulesDistinct(topLevelModulePaths)
                      else onSelectModules(topLevelModulePaths)
                    }}
                  >
                    {t('최상위 {{count}}개 모두 색칠', { count: topLevelModulePaths.length })}
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              disabled={selModCount === 0}
              className="fp-cell-bar-btn"
              style={{ marginLeft: 'auto' }}
              onClick={() => onSelectModules([])}
            >
              {t('선택 해제')}
            </button>
          </div>
          <div className="fp-mod-picker-list">
            {matchedPickerModules !== null ? (
              matchedPickerModules.length === 0 ? (
                <div className="fp-mod-picker-empty">{t('일치하는 모듈이 없습니다.')}</div>
              ) : (
                <>
                  {matchedPickerModules.slice(0, pickerLimit).map(item => {
                    const isSel = selectedModSet.has(item.path)
                    const layer = moduleLayerByPath.get(item.path)
                    return (
                      <div
                        key={item.path}
                        className={`fp-mod-picker-row${isSel ? ' is-selected' : ''}${layer ? ' is-painted' : ''}`}
                        onContextMenu={e =>
                          copyMenu.openMenu(e, {
                            fullPath: item.path,
                            leafName: item.name,
                            separator: hierSep,
                            badge: 'MOD',
                          })
                        }
                      >
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={isSel}
                          aria-label={t('{{name}} 다중 선택 토글', { name: item.name })}
                          className={`fp-mod-check${isSel ? ' is-checked' : ''}`}
                          onClick={e => {
                            e.stopPropagation()
                            toggleModuleCheckbox(item.path)
                          }}
                        >
                          {isSel && <Check size={9} strokeWidth={3} aria-hidden="true" />}
                        </button>
                        <button
                          type="button"
                          className="fp-mod-picker-btn"
                          title={t('{{path}} ({{subtreeCellCount}} cells · {{subtreeAreaUm2}}) — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사', { path: item.path, subtreeCellCount: item.cellCount.toLocaleString(), subtreeAreaUm2: formatCompactArea(item.areaUm2) })}
                          onClick={e => toggleModuleInSelection(item.path, e.altKey)}
                        >
                          <span className="fp-mod-picker-name">{item.path}</span>
                          {layer && (
                            <i
                              className="fp-mod-picker-dot"
                              style={{ backgroundColor: layer.color }}
                              aria-hidden="true"
                            />
                          )}
                          <small className="fp-mod-picker-meta">{item.cellCount.toLocaleString()}</small>
                        </button>
                      </div>
                    )
                  })}
                  {matchedPickerModules.length > pickerLimit && (
                    <button
                      type="button"
                      className="fp-mod-picker-more"
                      onClick={() => setPickerLimit(n => n + 80)}
                    >
                      {t('+ {{count}}개 더 보기', { count: Math.min(80, matchedPickerModules.length - pickerLimit) })}
                    </button>
                  )}
                </>
              )
            ) : fullHierTree && fullHierTree.rootIds.length > 0 ? (
              fullHierTree.rootIds.slice(0, pickerLimit).map(renderPickerHierNode)
            ) : cellPackStore ? (
              cellPackStore.treeRoots.slice(0, pickerLimit).map(renderPickerTreeNode)
            ) : (
              moduleRegions.slice(0, pickerLimit).map(mr => {
                const isSel = selectedModSet.has(mr.hier_path)
                const layer = moduleLayerByPath.get(mr.hier_path)
                return (
                  <div
                    key={mr.hier_path}
                    className={`fp-mod-picker-row${isSel ? ' is-selected' : ''}${layer ? ' is-painted' : ''}`}
                    onContextMenu={e =>
                      copyMenu.openMenu(e, {
                        fullPath: mr.hier_path,
                        separator: hierSep,
                        badge: 'MOD',
                      })
                    }
                  >
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={isSel}
                      className={`fp-mod-check${isSel ? ' is-checked' : ''}`}
                      onClick={e => {
                        e.stopPropagation()
                        toggleModuleCheckbox(mr.hier_path)
                      }}
                    >
                      {isSel && <Check size={9} strokeWidth={3} aria-hidden="true" />}
                    </button>
                    <button
                      type="button"
                      className="fp-mod-picker-btn"
                      title={t('{{hierPath}} ({{cellCount}} cells) — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사', { hierPath: mr.hier_path, cellCount: mr.cell_count.toLocaleString() })}
                      onClick={e => toggleModuleInSelection(mr.hier_path, e.altKey)}
                    >
                      <span className="fp-mod-picker-name">{mr.hier_path}</span>
                      {layer && (
                        <i className="fp-mod-picker-dot" style={{ backgroundColor: layer.color }} aria-hidden="true" />
                      )}
                      <small className="fp-mod-picker-meta">{mr.cell_count.toLocaleString()}</small>
                    </button>
                  </div>
                )
              })
            )}
          </div>
        </div>
      )}
      {copyMenu.portalNode}
    </div>
  )
})
