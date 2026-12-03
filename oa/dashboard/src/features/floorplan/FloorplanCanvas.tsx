import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { DropdownMenu } from 'radix-ui'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalDistributeStart,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeStart,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Crosshair,
  Download,
  Eye,
  EyeOff,
  FlipHorizontal2,
  FlipVertical2,
  GitBranch,
  Layers,
  LoaderCircle,
  Lock,
  Magnet,
  MapPin,
  Maximize2,
  Minimize2,
  Minus,
  MousePointer2,
  Move,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  Route,
  Ruler,
  Save,
  Scan,
  Scissors,
  SplitSquareHorizontal,
  Trash2,
  Undo2,
  Unlock,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  BIST_PALETTE,
  DEF_TO_ICC2,
  evaluateSandboxState,
  flipOrientX,
  flipOrientY,
  generateClientTcl,
  largestInteriorRect,
  macroWorldPolygon,
  normalizeOffsetMap,
  offsetPolygonHalo,
  orientedSize,
  pin1Offset,
  pointInPolygon,
  polygonArea,
  rotateOrient90,
  type CapturedCanvasSnapshot,
  type ColorBy,
  type DatapathFlow,
  type EffectiveMacroBox,
  type FloorplanMetricsData,
  type FloorplanScene,
  type MacroBox,
  type MacroOverride,
  type PinMarker,
  type ReviewPin,
} from './floorplanApi'
import {
  drawModuleDetailCanvas,
  getLodTier,
  LOD_LABEL,
  moduleLayerFocusKey,
  prepareModuleRegion,
  type ModuleLayer,
  type PreparedModuleRegion,
} from './moduleContours'
import type { CellPackStore } from './cellPack'
import { CellPlacementRenderer, type CellHighlightLayer, type CellRenderMode } from './cellGl'
import {
  CTS_DEPTH_PALETTE,
  CTS_SINK_FLAG_MACRO_CLK,
  CTS_SINK_FLAG_OUT_OF_BOUND,
  type CtsMacroSink,
  type CtsPackStore,
  type CtsViewState,
  clockColorHex,
  depthColorHex,
  metalColorHex,
} from './ctsPack'
import { CtsOverlayRenderer, resolveCtsSinkColorHex } from './ctsGl'
import {
  ROUTING_DENSITY_GRADIENT_CSS,
  ROUTING_DENSITY_TICKS,
  type RoutingPackStore,
} from './routingPack'
import {
  buildVtLegendSpec,
  computeDensityDeltaMap,
  computeDensityMap,
  DEFAULT_VT_TARGET_LVT_PCT,
  DENSITY_DELTA_GRADIENT_CSS,
  DENSITY_DELTA_TICKS,
  DENSITY_MAP_META,
  DRIVE_FOCUS_META,
  DRIVE_FOCUS_ORDER,
  formatVtPct,
  hasDriveHeatmapData,
  hasVtHeatmapData,
  isDriveDensityMapMode,
  isVtDensityMapMode,
  isVtLvtFocus,
  normalizeDensityMapMode,
  sampleDensityAtUm,
  sampleDensityDeltaAtUm,
  sampleDriveAtUm,
  sampleVtAtUm,
  VT_DETAIL_CLASS_MAP,
  VT_DETAIL_CLASSES,
  type DensityMapMode,
  type DriveFocusBucket,
  type VtFilterMode,
  type VtFocusClass,
} from './densityMap'
import {
  buildRulerObstacles,
  chopRulersByBox,
  computeChopSegments,
  expandChannelRuler,
  explodeRulerSegments,
  findClosestRulerHit,
  formatRulerDim,
  getRulerElbow,
  getRulerLegs,
  resolveRulerEnd,
  snapRulerPoint,
  splitRulerAtParam,
  type ChopSegment,
  type RulerDragGuide,
  type RulerItem,
  type RulerSnapResult,
} from './rulerGeometry'
import { FloatingLegendPanel } from './FloatingLegendPanel'
import { PtTimingImportDialog } from './PtTimingImportDialog'
import {
  PT_RESOLUTION_LABEL,
  extractPtLookupCandidates,
  formatPtTime,
  resolvePtTimingPaths,
  shortPtName,
  type PtTimingPath,
  type ResolvedPtTimingPath,
} from './ptTiming'
import type { CellNameKind, CellNamePackStore, ResolvedCellNameEntry } from './cellNamePack'
import {
  USER_BOUND_PALETTE,
  USER_BOUND_TYPE_LABELS,
  allBoundPolygons,
  boundBbox,
  isAxisAlignedRect,
  resizeRectFromHandle,
  translateBoundPoints,
  userBoundToolLabel,
  type BoundContainmentSummary,
  type BoundResizeHandle,
  type UserFloorplanBound,
} from './boundCommands'

export type CanvasTool = 'inspect' | 'ruler' | 'pin' | 'sandbox'
export type CanvasLayerKey = 'cellOutline' | 'density' | 'halo' | 'bounds' | 'notches' | 'labels' | 'pins' | 'pinLabels' | 'datapaths' | 'reviewPins' | 'diffOverlay'

export interface CanvasViewState {
  layers: Record<CanvasLayerKey, boolean>
  densityMap?: DensityMapMode
  zoom: number
  panX: number
  panY: number
  cellOpacity: number
  cellBlurStrength: number
  cellLabelMode: 'auto' | 'number' | 'focus' | 'off'
  groupPillOffsets?: Record<string, [number, number]>
  groupFlowArcOffsets?: Record<string, [number, number]>
}

export interface CanvasCameraSnapshot {
  zoom: number
  panX: number
  panY: number
  dieW: number
  dieH: number
}

export interface CanvasAuxStateSnapshot {
  vtMinLvtPct: number
  routingLayerId: number
  routingMinPct: number
  modLegendOpen: boolean
  ctsLegendOpen: boolean
  ptPanelOpen: boolean
  ptShowWaypoints: boolean
  ptPathCount: number
  rulerCount: number
}

export interface CanvasHandle {
  capture: CanvasCaptureFn
  applyViewState: (next: Partial<CanvasViewState>) => void
  setCamera: (next: { zoom: number; panX: number; panY: number }) => void
  getViewState: () => CanvasViewState
  getStageSize: () => { w: number; h: number }
  getRulers: () => RulerItem[]
  focusPoint: (xUm: number, yUm: number, minZoom?: number) => void
  focusBbox: (bbox: [number, number, number, number], paddingRatio?: number) => void
  fitToDie: () => void
  setHeatmapOptions: (opts: { vtMinLvtPct?: number; routingLayerId?: number; routingMinPct?: number }) => void
  setFloatingPanels: (opts: { modLegendOpen?: boolean; ctsLegendOpen?: boolean; ptPanelOpen?: boolean }) => void
  addRuler: (x1: number, y1: number, x2: number, y2: number, opts?: { manhattan?: boolean }) => void
  setRulers: (items: RulerItem[]) => void
  clearRulers: () => void
  controlPtTiming: (cmd: {
    action: 'fit_all' | 'select' | 'toggle_waypoints' | 'color_hierarchies' | 'open_panel' | 'close_panel'
    pathId?: string
    showWaypoints?: boolean
  }) => { ok: boolean; detail: string }
  getCanvasAuxState: () => CanvasAuxStateSnapshot
}

export interface ActiveChecklistBanner {
  badgeLabel: string
  itemTitle: string
  viewIndex: number
  viewCount: number
  viewCaption: string
}

export interface ViewerTabItem {
  id: string
  kind: 'window' | 'checklist' | 'custom'
  label: string
  badge?: string
  subBadge?: string
  title?: string
  ctsActive?: boolean
  closable: boolean
  renameable?: boolean
}

export type CanvasCaptureFn = (opts?: {
  filename?: string
  caption?: string
  checklistItemId?: string | null
}) => Promise<CapturedCanvasSnapshot | null>

interface FloorplanCanvasProps {
  scene: FloorplanScene
  compareScene: FloorplanScene | null
  metrics?: FloorplanMetricsData | null
  cellPackStore?: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  cellKindFilter?: 'all' | CellNameKind
  highlightedCell?: ResolvedCellNameEntry | null
  onSelectCell?: (cell: ResolvedCellNameEntry | null) => void
  compareCellPackStore?: CellPackStore | null
  densityDeltaOn?: boolean
  onDensityDeltaChange?: (on: boolean) => void
  onDensityMapChange?: (mode: DensityMapMode) => void
  targetLvtPct?: number | null
  canEditTargetLvt?: boolean
  onSaveTargetLvtPct?: (next: number | null) => Promise<void> | void
  vtSplitLlp?: boolean
  onVtSplitLlpChange?: (split: boolean) => void
  ctsPackStore?: CtsPackStore | null
  routingPackStore?: RoutingPackStore | null
  ctsView?: CtsViewState
  onCtsViewChange?: (next: CtsViewState) => void
  ctsDockOpen?: boolean
  ctsDockTab?: 'sinks' | 'tree'
  onToggleCtsDock?: (tab?: 'sinks' | 'tree') => void
  onOpenCtsDockTab?: (tab: 'sinks' | 'tree') => void
  ctsHoveredNodeId?: number | null
  ctsHoveredSinkIdx?: number | null
  onCtsHoverSink?: (sinkIdx: number | null) => void
  bottomDock?: ReactNode
  viewerPresetSlot?: ReactNode
  stageLoading?: boolean
  stageLoadingMode?: 'blocking' | 'background'
  stageLoadingLabel?: string
  canvasHandleRef?: MutableRefObject<CanvasHandle | null>
  /** Offscreen quiet batch-capture mode: locks stage size, uses `captureViewState`, skips interactive chrome & global listeners. */
  captureStageSize?: { w: number; h: number } | null
  captureViewState?: CanvasViewState | null
  initialRulers?: RulerItem[]
  onViewStateChange?: (state: CanvasViewState) => void
  activeChecklistBanner?: ActiveChecklistBanner | null
  onAddActiveChecklistView?: () => void
  onClearChecklistView?: () => void
  onAddCustomView?: () => void
  customViewCount?: number
  viewerTabs?: ViewerTabItem[]
  activeViewerTabId?: string
  pendingViewerTabId?: string | null
  onSelectViewerTab?: (tabId: string) => void
  onCloseViewerTab?: (tabId: string) => void
  onAddWindowTab?: () => void
  onRenameViewerTab?: (tabId: string, nextTitle: string) => void
  onReorderViewerTabs?: (fromTabId: string, toIndex: number) => void
  tool: CanvasTool
  onToolChange: (tool: CanvasTool) => void
  selectedInst: string
  onSelectInst: (inst: string) => void
  selectedModule: string
  moduleLayers: ModuleLayer[]
  onToggleModuleLayer: (path: string) => void
  onFocusModule: (path: string) => void
  selectedBistGroup: string
  onSelectBistGroup?: (group: string) => void
  selectedSet: Set<string>
  onSelectedSetChange: (next: Set<string>) => void
  colorBy: ColorBy
  onColorByChange: (next: ColorBy) => void
  ahbHighlightInsts?: Set<string>
  overrides: Map<string, MacroOverride>
  onOverridesChange: (next: Map<string, MacroOverride>) => void
  datapaths: DatapathFlow[]
  reviewPins: ReviewPin[]
  onAddPinAt: (xUm: number, yUm: number) => void
  /** False on pure-viewing Window tabs (hides Review Pin & Confluence add-view actions). */
  allowReviewTools?: boolean
  canWrite: boolean
  onlyChangedTcl: boolean
  onOnlyChangedTclChange: (val: boolean) => void
  onSaveProposal: (title: string, note: string) => Promise<void>
  isFullscreen?: boolean
  onToggleFullscreen?: () => void
  fullscreenContextLabel?: string
  fillContainer?: boolean
  isPaneActive?: boolean
  onCameraChange?: (camera: CanvasCameraSnapshot) => void
  onStageContextMenu?: (pos: { clientX: number; clientY: number }) => void
  onViewerTabContextMenu?: (tabId: string, pos: { clientX: number; clientY: number }) => void
  tabbarExtraActions?: ReactNode
  floatingNavRightSpan?: number
  floatingPanelZIndex?: { mod: number; cts: number; pt: number }
  onFocusFloatingPanel?: (panel: 'mod' | 'cts' | 'pt') => void
  userBounds?: UserFloorplanBound[]
  boundAnalyses?: Map<string, BoundContainmentSummary>
  selectedUserBoundId?: string | null
  onSelectUserBound?: (id: string | null) => void
  showUserBoundViolations?: boolean
  boundDrawMode?: boolean
  onCancelBoundDrawMode?: () => void
  onFinishDrawBound?: (bbox: [number, number, number, number]) => void
  onUpdateUserBoundGeometry?: (
    id: string,
    nextPoints: [number, number][],
    nextExtraPolygons?: [number, number][][],
  ) => void
}

type MacroKind = MacroBox['kind']
type LayerKey = CanvasLayerKey
const DEFAULT_CANVAS_LAYERS: Record<LayerKey, boolean> = {
  cellOutline: true,
  density: false,
  halo: false,
  bounds: false,
  notches: true,
  labels: true,
  pins: true,
  pinLabels: false,
  datapaths: false,
  reviewPins: false,
  diffOverlay: false,
}

const KIND_ORDER: MacroKind[] = ['sram', 'ip', 'macro', 'subblock']
const KIND_LABEL: Record<MacroKind, string> = { sram: 'SRAM', ip: 'Hard IP', macro: 'Macro', subblock: 'Sub-block' }

const DENSITY_MODE_ORDER: DensityMapMode[] = ['off', 'cell_fc', 'vt_ratio', 'drive_strength', 'routing_density']
const HUD_HEATMAP_MODES: readonly { mode: DensityMapMode; label: string }[] = [
  { mode: 'cell_fc', label: 'Cell Density' },
  { mode: 'vt_ratio', label: 'Vth (LVT)' },
  { mode: 'drive_strength', label: 'Drive (D4+)' },
]

const LAYER_ITEMS: { key: LayerKey; label: string }[] = [
  { key: 'cellOutline', label: '전체 셀 윤곽' },
  { key: 'labels', label: '이름 라벨' },
  { key: 'notches', label: 'Pin-1 방향' },
  { key: 'halo', label: 'Halo · Blockage' },
  { key: 'bounds', label: 'Floorplan Bounds' },
  { key: 'pins', label: 'IO Pin' },
  { key: 'pinLabels', label: 'IO Pin 이름 라벨' },
  { key: 'datapaths', label: 'Data-path' },
  { key: 'reviewPins', label: '리뷰 핀' },
]

const TOOL_HINT: Record<CanvasTool, string> = {
  inspect: '드래그·방향키 이동(Shift 가속) · 우클릭 드래그 영역 확대 · Shift+드래그 영역 선택 · 휠 확대/축소 · K 자 측정 · F 화면 맞춤 · Esc 포커스 해제',
  ruler: '드래그·클릭 측정(자유/대각선) · Shift+드래그: 가로·세로 맨하탄 · 우클릭 드래그 확대 · 더블클릭 채널 측정 · C: Chop · Alt: 스냅 해제 · Shift+K: 전체 삭제 · Esc 취소',
  pin: '리뷰 핀을 놓을 위치를 클릭하세요 · 우클릭 드래그 영역 확대 · 방향키·Space+드래그 이동 · Esc 취소',
  sandbox: '빈 곳 드래그 영역 선택 · 우클릭 드래그 영역 확대 · Shift/Ctrl+클릭 추가 · 방향키 매크로 이동(미선택·Space+방향키 화면 이동) · Alt 스냅 해제 · Esc 선택 해제',
}

type ArrowKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'
const ARROW_KEYS = new Set<string>(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'])
const ARROW_PAN_HOLD_DELAY_MS = 150

type AlignEdge = 'left' | 'right' | 'bottom' | 'top' | 'hcenter' | 'vcenter'
type Box = { x0: number; y0: number; x1: number; y1: number; hl: number; hb: number; hr: number; ht: number }
type SnapHit = { offset: number; dist: number; line: number; kind: 'align' | 'abut' | 'die'; span: [number, number] }
type Guide = { axis: 'x' | 'y'; line: number; kind: SnapHit['kind']; span: [number, number] }
type MacroOrigin = { llx: number; lly: number; orient: MacroBox['orient']; halo_um: MacroBox['halo_um'] }
type DragState =
  | { kind: 'pan'; startX: number; startY: number; umPerPx: number; origPan: { x: number; y: number }; moved: boolean; clearOnClick: boolean }
  | { kind: 'marquee'; startX: number; startY: number; additive: boolean; moved: boolean }
  | { kind: 'zoom-box'; startX: number; startY: number; moved: boolean }
  | { kind: 'macro'; startUmX: number; startUmY: number; origins: Map<string, MacroOrigin>; group: Box; statics: Box[] }
  | { kind: 'ruler-draw'; startClientX: number; startClientY: number; x1: number; y1: number; moved: boolean }
  | { kind: 'ruler-chop'; startClientX: number; startClientY: number; startUmX: number; startUmY: number; moved: boolean }
  | { kind: 'bound-draw'; startUmX: number; startUmY: number; curUmX: number; curUmY: number; moved: boolean }
  | { kind: 'bound-move'; boundId: string; startUmX: number; startUmY: number; origPoints: [number, number][]; origExtra?: [number, number][][]; moved: boolean }
  | { kind: 'bound-resize'; boundId: string; handle: BoundResizeHandle; origBbox: [number, number, number, number]; moved: boolean }

const BIST_PILL_PREFIX = 'bist:'

function normalizeHierPath(raw: string, sep: string): string {
  const trimmed = raw.trim().replace(/\\/g, '')
  if (!trimmed) return ''
  const unified = sep === '/' ? trimmed.replace(/\./g, '/') : trimmed.replace(/\//g, sep)
  return unified.split(sep).filter(Boolean).join(sep)
}

function matchControllerPath(candidate: string, ctrlPaths: string[], sep: string): boolean {
  if (!candidate || !ctrlPaths.length) return false
  const norm = normalizeHierPath(candidate, sep)
  if (!norm) return false
  const normLower = norm.toLowerCase()
  const leaf = norm.split(sep).pop() || norm
  const leafLower = leaf.toLowerCase()
  for (const cp of ctrlPaths) {
    const cpLower = cp.toLowerCase()
    if (norm === cp || norm.startsWith(cp + sep) || normLower === cpLower || normLower.startsWith(cpLower + sep)) {
      return true
    }
    if (!cp.includes(sep) && (leaf === cp || leafLower === cpLower)) {
      return true
    }
  }
  return false
}

function resolveControllerCellNodes(
  store: CellPackStore,
  ctrlPaths: string[],
): { nodeIds: number[]; matchedPaths: string[]; cellCount: number; areaUm2: number } {
  if (!ctrlPaths.length) return { nodeIds: [], matchedPaths: [], cellCount: 0, areaUm2: 0 }
  const sep = store.index.hier_separator || '/'
  const nodeSet = new Set<number>()
  const matchedPaths: string[] = []
  const matchedPathSet = new Set<string>()
  const addEntry = (path: string, ids: number[]) => {
    for (let i = 0; i < ids.length; i++) nodeSet.add(ids[i])
    if (!matchedPathSet.has(path)) {
      matchedPathSet.add(path)
      matchedPaths.push(path)
    }
  }

  for (const cp of ctrlPaths) {
    const exact = store.treeByPath.get(cp)
    if (exact && exact.descendantIds.length > 0) {
      addEntry(exact.node.path, exact.descendantIds)
      continue
    }
    const cpLower = cp.toLowerCase()
    const cpPrefix = cp + sep
    const cpPrefixLower = cpLower + sep
    const isLeafOnly = !cp.includes(sep)
    let matchedAny = false
    for (const nd of store.index.nodes) {
      if (nd.path === '(top)') continue
      const pLower = nd.path.toLowerCase()
      if (nd.path === cp || pLower === cpLower || nd.path.startsWith(cpPrefix) || pLower.startsWith(cpPrefixLower)) {
        const entry = store.treeById.get(nd.id)
        addEntry(nd.path, entry ? entry.descendantIds : [nd.id])
        matchedAny = true
      }
    }
    if (!matchedAny && isLeafOnly) {
      for (const nd of store.index.nodes) {
        if (nd.path === '(top)') continue
        if (nd.name === cp || nd.name.toLowerCase() === cpLower) {
          const entry = store.treeById.get(nd.id)
          addEntry(nd.path, entry ? entry.descendantIds : [nd.id])
        }
      }
    }
  }

  let cellCount = 0
  let areaUm2 = 0
  for (const nid of nodeSet) {
    const entry = store.treeById.get(nid)
    if (entry) {
      cellCount += entry.node.cell_count
      areaUm2 += entry.node.cell_area_um2
    }
  }
  return { nodeIds: Array.from(nodeSet), matchedPaths, cellCount, areaUm2 }
}

const SNAP_PX = 8
const MIN_ZOOM = 0.5
const MAX_ZOOM = 64

/** 1·2·5 × 10ⁿ step closest to the given raw length. */
function niceStep(raw: number) {
  if (!(raw > 0)) return 1
  const p = 10 ** Math.floor(Math.log10(raw))
  const n = raw / p
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * p
}

function formatLength(um: number) {
  if (um >= 1000) return `${Number((um / 1000).toPrecision(3))} mm`
  return `${Number(um.toPrecision(3))} µm`
}

function formatUm(v: number) {
  return Number.isInteger(v) ? String(v) : v.toFixed(2)
}

function formatArea(um2: number) {
  if (um2 >= 1_000_000) return `${(um2 / 1_000_000).toFixed(2)} mm²`
  if (um2 >= 1000) return `${(um2 / 1000).toFixed(1)}k µm²`
  return `${Math.round(um2)} µm²`
}

function truncate(text: string, maxChars: number) {
  if (maxChars <= 1) return ''
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text
}

function round2(v: number) {
  return Number(v.toFixed(2))
}

function macroBox(m: EffectiveMacroBox): Box {
  const [ow, oh] = orientedSize(m.width, m.height, m.orient)
  const [hl, hb, hr, ht] = m.halo_um
  return { x0: m.llx, y0: m.lly, x1: m.llx + ow, y1: m.lly + oh, hl, hb, hr, ht }
}

function scrollOffset(el: HTMLElement) {
  let total = window.scrollY
  for (
    let node = el.parentElement;
    node && node !== document.documentElement && node !== document.body;
    node = node.parentElement
  ) {
    total += node.scrollTop
  }
  return total
}

const PIN_MARKER_HALF = 6.5
const PIN_MARKER_SIZE = PIN_MARKER_HALF * 2
/** Target world-space dyadic cell width (in screen px) for overlapping IO pin deduplication. */
const PIN_DEDUP_CELL_PX = 5.5
/** Safety cap on simultaneous port name labels when the IO Pin label layer is enabled. */
const PIN_LABEL_MAX_COUNT = 200
/** Maximum representative port names stored per zoomed-out IO pin cluster for hover inspection. */
const PIN_CLUSTER_SAMPLE_LIMIT = 6

const PIN_SIDE_ORDER: Record<string, number> = { L: 0, T: 1, R: 2, B: 3 }
const PIN_DIR_ORDER: Record<string, number> = { I: 0, O: 1, IO: 2, F: 3 }
const PIN_SIDE_LABEL: Record<PinMarker['side'], string> = {
  L: '왼쪽 (L)',
  R: '오른쪽 (R)',
  T: '상단 (T)',
  B: '하단 (B)',
}
const PIN_DIRECTION_KR: Record<PinMarker['direction'], string> = {
  INPUT: '입력',
  OUTPUT: '출력',
  INOUT: '양방향',
  FEEDTHRU: '관통',
}

const PIN_MARKER_GLYPHS = {
  input: { label: 'I', path: 'M-2-3.2H2M0-3.2V3.2M-2 3.2H2' },
  output: { label: 'O', path: 'M-2.35-1.2A2.35 2 0 0 1 2.35-1.2V1.2A2.35 2 0 0 1-2.35 1.2Z' },
  inout: { label: 'IO', path: 'M-4.05-2.9H-2.25M-3.15-2.9V2.9M-4.05 2.9H-2.25M-0.15-1A2.05 1.9 0 0 1 3.95-1V1A2.05 1.9 0 0 1-0.15 1Z' },
  feedthru: { label: 'F', path: 'M2.1-3.2H-2V3.2M-2 0H1.4' },
} as const

function resolvePinMarker(direction?: string) {
  const dir = String(direction || '').trim().toUpperCase()
  if (dir === 'INPUT' || dir === 'IN') return { dirClass: 'dir-input', ...PIN_MARKER_GLYPHS.input }
  if (dir === 'OUTPUT' || dir === 'OUT') return { dirClass: 'dir-output', ...PIN_MARKER_GLYPHS.output }
  if (dir === 'FEEDTHRU') return { dirClass: 'dir-feedthru', ...PIN_MARKER_GLYPHS.feedthru }
  return { dirClass: 'dir-inout', ...PIN_MARKER_GLYPHS.inout }
}

type ResolvedPinMarker = ReturnType<typeof resolvePinMarker>

interface IndexedPin {
  id: number
  pin: PinMarker
  marker: ResolvedPinMarker
}

interface VisiblePinEntry {
  id: number
  pin: PinMarker
  marker: ResolvedPinMarker
  clusterCount: number
  sampleNames: string[]
  clusterLayers: string[]
  showLabel: boolean
}

function resolvePinMarkerScale(zoom: number): number {
  const safeZoom = Math.max(zoom, MIN_ZOOM)
  // Compact square markers when zoomed out (0.5x ≈ 6.5px, 1.0x ≈ 8px), ramping smoothly to full 13px at detail zoom (5.5x+).
  const t = Math.max(0, Math.log2(safeZoom / 0.6))
  return Math.min(1, Math.max(0.5, 0.5 + t * 0.155))
}

function LayerSwatch({ layer }: { layer: LayerKey }) {
  return (
    <svg className="fp-layer-swatch" viewBox="0 0 16 16" aria-hidden="true">
      {layer === 'cellOutline' && (
        <>
          <rect x="1.5" y="2" width="5.5" height="3.5" rx="0.5" className="sw-cell-outline" />
          <rect x="8.5" y="2" width="6" height="3.5" rx="0.5" className="sw-cell-outline" />
          <rect x="1.5" y="7" width="8" height="3.5" rx="0.5" className="sw-cell-outline" />
          <rect x="11" y="7" width="3.5" height="3.5" rx="0.5" className="sw-cell-outline" />
          <rect x="1.5" y="12" width="13" height="2.5" rx="0.5" className="sw-cell-outline" />
        </>
      )}
      {layer === 'labels' && <path d="M3 4h10M3 8h7M3 12h9" />}
      {layer === 'notches' && <><rect x="2.5" y="2.5" width="11" height="11" className="sw-box" /><path d="M2.5 13.5v-5l5 5z" className="sw-fill" /></>}
      {layer === 'halo' && <><rect x="1.5" y="1.5" width="13" height="13" className="sw-dash" /><rect x="4.5" y="4.5" width="7" height="7" className="sw-box" /></>}
      {layer === 'bounds' && <rect x="2" y="2" width="12" height="12" rx="1.5" style={{ fill: '#7c3aed22', stroke: '#7c3aed', strokeWidth: 1.5 }} />}
      {layer === 'density' && <rect x="1.5" y="1.5" width="13" height="13" rx="2" className="sw-density" />}
      {layer === 'pins' && (
        <>
          <rect x="2.5" y="2.5" width="11" height="11" rx="1.25" className="sw-pin-box" />
          <path d="M6.2 5.2h3.6M8 5.2v5.6M6.2 10.8h3.6" className="sw-pin-glyph" />
        </>
      )}
      {layer === 'pinLabels' && (
        <>
          <rect x="1.5" y="4" width="6.5" height="8" rx="1" className="sw-pin-box" />
          <path d="M3.7 6.2h2.1M4.75 6.2v3.6M3.7 9.8h2.1" className="sw-pin-glyph" />
          <path d="M10 6h4.5M10 10h3.5" />
        </>
      )}
      {layer === 'datapaths' && <path d="M2 12 7 6l3 3 4-5" className="sw-line" />}
      {layer === 'reviewPins' && <circle cx="8" cy="8" r="5" className="sw-fill" />}
      {layer === 'diffOverlay' && <><rect x="1.5" y="3.5" width="9" height="9" className="sw-dash" /><rect x="5.5" y="1.5" width="9" height="9" className="sw-box" /></>}
    </svg>
  )
}

function DensitySwatch({ mode }: { mode: DensityMapMode }) {
  if (mode === 'off') {
    return (
      <svg className="fp-layer-swatch" viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2" y="2" width="12" height="12" rx="2" className="sw-dash" />
        <path d="M4 12 12 4" />
      </svg>
    )
  }
  return <span className="fp-density-mini-grad" style={{ background: DENSITY_MAP_META[mode].gradientCss }} aria-hidden="true" />
}

function IconButton({ label, onClick, disabled, pressed, children }: { label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; children: ReactNode }) {
  return (
    <button type="button" className="fp-ibtn" title={label} aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  )
}

function hexWithAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const a = Math.max(0, Math.min(255, Math.round(alpha * 255))).toString(16).padStart(2, '0')
  if (clean.length === 3) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${a}`
  }
  if (clean.length >= 6) return `#${clean.slice(0, 6)}${a}`
  return hex
}

type CellLabelMode = 'auto' | 'number' | 'focus' | 'off'

function clipRayToNodeBoundary(
  cx: number,
  cy: number,
  tx: number,
  ty: number,
  shape: 'rect' | 'circle',
  hw: number,
  hh: number,
): [number, number] {
  const vx = tx - cx
  const vy = ty - cy
  const len = Math.hypot(vx, vy)
  if (len < 1e-3) return [cx, cy]
  if (shape === 'circle') {
    const d = Math.min(len * 0.45, hw)
    return [cx + (vx / len) * d, cy + (vy / len) * d]
  }
  const sx = Math.abs(vx) > 1e-4 ? hw / Math.abs(vx) : Infinity
  const sy = Math.abs(vy) > 1e-4 ? hh / Math.abs(vy) : Infinity
  const s = Math.min(Math.min(sx, sy), 0.82)
  return [cx + vx * s, cy + vy * s]
}

function distPointToBox(px: number, py: number, b: { x0: number; y0: number; x1: number; y1: number }): number {
  const dx = px < b.x0 ? b.x0 - px : px > b.x1 ? px - b.x1 : 0
  const dy = py < b.y0 ? b.y0 - py : py > b.y1 ? py - b.y1 : 0
  return Math.hypot(dx, dy)
}

/** Compute shortest unique trailing path suffix for each visible instance so pills stay compact on-core. */
function computeShortLabels(paths: string[], sep = '/'): Map<string, string> {
  const parts = paths.map(p => p.split(sep).filter(Boolean))
  const depths = paths.map(() => 1)
  for (let round = 0; round < 12; round++) {
    const groups = new Map<string, number[]>()
    for (let i = 0; i < paths.length; i++) {
      const segs = parts[i]
      const key = segs.length ? segs.slice(-depths[i]).join(sep) : paths[i]
      const arr = groups.get(key)
      if (arr) arr.push(i)
      else groups.set(key, [i])
    }
    let changed = false
    for (const idxs of groups.values()) {
      if (idxs.length <= 1) continue
      for (const i of idxs) {
        if (depths[i] < parts[i].length) {
          depths[i] += 1
          changed = true
        }
      }
    }
    if (!changed) break
  }
  const out = new Map<string, string>()
  for (let i = 0; i < paths.length; i++) {
    const segs = parts[i]
    out.set(paths[i], segs.length ? segs.slice(-depths[i]).join(sep) : paths[i])
  }
  return out
}

const EMPTY_OFFSET_MAP: Record<string, [number, number]> = {}
const EMPTY_RULERS: RulerItem[] = []

export function FloorplanCanvas({
  scene,
  compareScene,
  metrics = null,
  cellPackStore = null,
  cellNamePackStore = null,
  cellKindFilter = 'all',
  highlightedCell = null,
  onSelectCell,
  compareCellPackStore = null,
  densityDeltaOn = false,
  onDensityDeltaChange,
  onDensityMapChange,
  targetLvtPct = null,
  canEditTargetLvt,
  onSaveTargetLvtPct,
  vtSplitLlp: vtSplitLlpProp,
  onVtSplitLlpChange,
  ctsPackStore = null,
  routingPackStore = null,
  ctsView,
  onCtsViewChange,
  ctsDockOpen = false,
  ctsDockTab = 'sinks',
  onToggleCtsDock,
  onOpenCtsDockTab,
  ctsHoveredNodeId = null,
  ctsHoveredSinkIdx = null,
  onCtsHoverSink,
  bottomDock = null,
  viewerPresetSlot = null,
  stageLoading = false,
  stageLoadingMode = 'background',
  stageLoadingLabel = '',
  canvasHandleRef,
  captureStageSize = null,
  captureViewState = null,
  initialRulers,
  onViewStateChange,
  activeChecklistBanner = null,
  onAddActiveChecklistView,
  onClearChecklistView,
  onAddCustomView,
  customViewCount = 0,
  viewerTabs,
  activeViewerTabId = '',
  pendingViewerTabId = null,
  onSelectViewerTab,
  onCloseViewerTab,
  onAddWindowTab,
  onRenameViewerTab,
  onReorderViewerTabs,
  tool,
  onToolChange,
  selectedInst,
  onSelectInst,
  selectedModule,
  moduleLayers,
  onToggleModuleLayer,
  onFocusModule,
  selectedBistGroup,
  onSelectBistGroup,
  selectedSet,
  onSelectedSetChange,
  colorBy,
  onColorByChange,
  ahbHighlightInsts,
  overrides,
  onOverridesChange,
  datapaths,
  reviewPins,
  onAddPinAt,
  allowReviewTools = true,
  canWrite,
  onlyChangedTcl,
  onOnlyChangedTclChange,
  onSaveProposal,
  isFullscreen = false,
  onToggleFullscreen,
  fullscreenContextLabel,
  fillContainer = false,
  isPaneActive = true,
  onCameraChange,
  onStageContextMenu,
  onViewerTabContextMenu,
  tabbarExtraActions,
  floatingNavRightSpan = 0,
  floatingPanelZIndex,
  onFocusFloatingPanel,
  userBounds,
  boundAnalyses,
  selectedUserBoundId = null,
  onSelectUserBound,
  showUserBoundViolations = true,
  boundDrawMode = false,
  onCancelBoundDrawMode,
  onFinishDrawBound,
  onUpdateUserBoundGeometry,
}: FloorplanCanvasProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDarkTheme = colorTheme === 'dark'
  const svgRef = useRef<SVGSVGElement>(null)
  const detailCanvasRef = useRef<HTMLCanvasElement>(null)
  const cellGlCanvasRef = useRef<HTMLCanvasElement>(null)
  const cellRendererRef = useRef<CellPlacementRenderer | null>(null)
  const ctsGlCanvasRef = useRef<HTMLCanvasElement>(null)
  const ctsRendererRef = useRef<CtsOverlayRenderer | null>(null)
  const isOffscreenCapture = Boolean(captureStageSize)
  const [cellPackRev, setCellPackRev] = useState(0)
  const [cellRenderMode, setCellRenderMode] = useState<CellRenderMode>('idle')
  const [cellOpacityState, setCellOpacity] = useState(1.0)
  const [cellBlurStrengthState, setCellBlurStrength] = useState(1.0)
  const [cellLabelModeState, setCellLabelMode] = useState<CellLabelMode>('auto')
  const [hoveredModule, setHoveredModule] = useState('')
  const [hoveredBistGroup, setHoveredBistGroup] = useState('')
  const [groupPillOffsetsState, setGroupPillOffsets] = useState<Record<string, [number, number]>>({})
  const [groupFlowArcOffsetsState, setGroupFlowArcOffsets] = useState<Record<string, [number, number]>>({})
  const [boundDrawDraft, setBoundDrawDraft] = useState<[number, number, number, number] | null>(null)
  const [boundTransformDraft, setBoundTransformDraft] = useState<{
    boundId: string
    points: [number, number][]
    extra_polygons?: [number, number][][]
  } | null>(null)
  const boundTransformDraftRef = useRef(boundTransformDraft)
  boundTransformDraftRef.current = boundTransformDraft
  const cellOpacity = captureViewState ? captureViewState.cellOpacity : cellOpacityState
  const cellBlurStrength = captureViewState ? captureViewState.cellBlurStrength : cellBlurStrengthState
  const cellLabelMode = captureViewState ? captureViewState.cellLabelMode : cellLabelModeState
  const groupPillOffsets = captureViewState ? (captureViewState.groupPillOffsets ?? EMPTY_OFFSET_MAP) : groupPillOffsetsState
  const groupFlowArcOffsets = captureViewState ? (captureViewState.groupFlowArcOffsets ?? EMPTY_OFFSET_MAP) : groupFlowArcOffsetsState
  const [hoveredFlowSegId, setHoveredFlowSegId] = useState('')
  const [draggingFlowId, setDraggingFlowId] = useState('')
  const [modLegendOpen, setModLegendOpen] = useState(true)
  const [ctsLegendOpen, setCtsLegendOpen] = useState(true)
  const [frontLegend, setFrontLegend] = useState<'mod' | 'cts' | 'pt'>('mod')
  const [ptPaths, setPtPaths] = useState<PtTimingPath[]>([])
  const [hiddenPtPathIds, setHiddenPtPathIds] = useState<Set<string>>(() => new Set())
  const [selectedPtPathId, setSelectedPtPathId] = useState('')
  const [hoveredPtPathId, setHoveredPtPathId] = useState('')
  const [hoveredPtOnCanvas, setHoveredPtOnCanvas] = useState(false)
  const [ptShowWaypoints, setPtShowWaypoints] = useState(false)
  const [ptPanelOpen, setPtPanelOpen] = useState(false)
  const [ptImportOpen, setPtImportOpen] = useState(false)
  const [expandedPtStagesId, setExpandedPtStagesId] = useState('')
  const [modLegendRightSpan, setModLegendRightSpan] = useState(0)
  const [legendInteracting, setLegendInteracting] = useState(false)
  const legendInteractingRef = useRef(false)
  const flowDragRef = useRef<{ kind: 'pill' | 'arc'; id: string } | null>(null)
  const flowDragCleanupRef = useRef<(() => void) | null>(null)
  const pendingFlowHoverSyncRef = useRef<{ x: number; y: number } | null>(null)
  const flowDragMovedRef = useRef(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const marqueeRef = useRef<HTMLDivElement>(null)
  const activeTabElRef = useRef<HTMLDivElement | null>(null)
  const tabTrackRef = useRef<HTMLDivElement>(null)
  const tabElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const viewerTabsRef = useRef<ViewerTabItem[]>(viewerTabs || [])
  viewerTabsRef.current = viewerTabs || []
  const onReorderViewerTabsRef = useRef(onReorderViewerTabs)
  onReorderViewerTabsRef.current = onReorderViewerTabs
  const tabDragCleanupRef = useRef<(() => void) | null>(null)
  const suppressTabClickRef = useRef(false)
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameDoneRef = useRef(false)
  const [tabDragState, setTabDragState] = useState<{
    tabId: string
    fromIndex: number
    insertSlot: number
    indicatorX: number | null
    pointerX: number
    pointerY: number
    startY: number
    top: number
    trackLeft: number
    trackRight: number
    offsetX: number
    width: number
    height: number
  } | null>(null)

  useEffect(() => {
    if (isOffscreenCapture || !activeViewerTabId) return
    activeTabElRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [isOffscreenCapture, activeViewerTabId])

  useEffect(() => {
    if (!renamingTabId) return
    const input = renameInputRef.current
    if (input) {
      input.focus()
      input.select()
    }
  }, [renamingTabId])

  useEffect(() => {
    if (!renamingTabId) return
    const stillValid = Boolean(viewerTabs?.some(t => t.id === renamingTabId && t.renameable))
    if (!stillValid) setRenamingTabId(null)
  }, [viewerTabs, renamingTabId])

  useEffect(() => () => {
    tabDragCleanupRef.current?.()
  }, [])

  function startRenamingTab(tab: ViewerTabItem) {
    if (!tab.renameable || !onRenameViewerTab) return
    if (renamingTabId === tab.id) return
    renameDoneRef.current = false
    setRenamingTabId(tab.id)
    setRenameDraft(tab.label)
  }

  function commitRenamingTab(tabId: string) {
    if (renameDoneRef.current) return
    renameDoneRef.current = true
    const trimmed = renameDraft.trim()
    setRenamingTabId(null)
    if (trimmed && onRenameViewerTab) {
      onRenameViewerTab(tabId, trimmed)
    }
  }

  function cancelRenamingTab() {
    renameDoneRef.current = true
    setRenamingTabId(null)
  }

  function handleTabPointerDown(e: ReactPointerEvent<HTMLDivElement>, tab: ViewerTabItem, tabIndex: number) {
    if (e.button !== 0) return
    if (!onReorderViewerTabsRef.current || viewerTabsRef.current.length <= 1) return
    if (renamingTabId === tab.id) return
    const target = e.target as HTMLElement | null
    if (target?.closest('.fp-vtab-close, input, textarea')) return
    const el = tabElsRef.current.get(tab.id)
    if (!el) return

    tabDragCleanupRef.current?.()
    const rect = el.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const offsetX = startX - rect.left
    let started = false
    let currentSlot = tabIndex

    const computeInsertSlot = (clientX: number): number => {
      const tabs = viewerTabsRef.current
      const fromIdx = tabs.findIndex(x => x.id === tab.id)
      for (let i = 0; i < tabs.length; i += 1) {
        const tabEl = tabElsRef.current.get(tabs[i].id)
        if (!tabEl) continue
        const r = tabEl.getBoundingClientRect()
        const mid = r.left + r.width / 2
        if (fromIdx >= 0 && i < fromIdx ? clientX <= mid : clientX < mid) return i
      }
      return tabs.length
    }

    const cleanup = (cancel: boolean) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', onCancel)
      tabDragCleanupRef.current = null
      document.body.classList.remove('fp-tab-dragging')
      setTabDragState(null)
      if (!started) return
      window.setTimeout(() => {
        suppressTabClickRef.current = false
      }, 0)
      if (cancel) return
      const tabs = viewerTabsRef.current
      const latestFrom = tabs.findIndex(x => x.id === tab.id)
      if (latestFrom < 0) return
      const clampedSlot = Math.max(0, Math.min(tabs.length, currentSlot))
      if (clampedSlot !== latestFrom && clampedSlot !== latestFrom + 1) {
        const destIdx = clampedSlot > latestFrom ? clampedSlot - 1 : clampedSlot
        onReorderViewerTabsRef.current?.(tab.id, destIdx)
      }
    }

    const onMove = (ev: PointerEvent) => {
      if (!started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return
        started = true
        suppressTabClickRef.current = true
        window.getSelection()?.removeAllRanges()
        document.body.classList.add('fp-tab-dragging')
      }
      const track = tabTrackRef.current
      if (track) {
        const tr = track.getBoundingClientRect()
        if (ev.clientX < tr.left + 28 && track.scrollLeft > 0) {
          track.scrollLeft -= 14
        } else if (ev.clientX > tr.right - 28 && track.scrollLeft + track.clientWidth < track.scrollWidth) {
          track.scrollLeft += 14
        }
      }
      const latestFrom = viewerTabsRef.current.findIndex(x => x.id === tab.id)
      const effectiveFrom = latestFrom >= 0 ? latestFrom : tabIndex
      currentSlot = computeInsertSlot(ev.clientX)
      const tabsNow = viewerTabsRef.current
      let indicatorX: number | null = null
      if (currentSlot !== effectiveFrom && currentSlot !== effectiveFrom + 1 && tabsNow.length > 0) {
        if (currentSlot < tabsNow.length) {
          const targetEl = tabElsRef.current.get(tabsNow[currentSlot].id)
          if (targetEl) indicatorX = targetEl.getBoundingClientRect().left - 1.5
        } else {
          const lastEl = tabElsRef.current.get(tabsNow[tabsNow.length - 1].id)
          if (lastEl) indicatorX = lastEl.getBoundingClientRect().right + 1.5
        }
      }
      const tr = track?.getBoundingClientRect()
      const liveRect = tabElsRef.current.get(tab.id)?.getBoundingClientRect()
      setTabDragState({
        tabId: tab.id,
        fromIndex: effectiveFrom,
        insertSlot: currentSlot,
        indicatorX,
        pointerX: ev.clientX,
        pointerY: ev.clientY,
        startY,
        top: liveRect ? liveRect.top : (tr ? tr.top : rect.top),
        trackLeft: tr ? tr.left : rect.left,
        trackRight: tr ? tr.right : rect.right,
        offsetX,
        width: liveRect ? liveRect.width : rect.width,
        height: liveRect ? liveRect.height : rect.height,
      })
    }

    const onUp = () => cleanup(false)
    const onCancel = () => cleanup(true)
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        cleanup(true)
      }
    }

    tabDragCleanupRef.current = () => cleanup(true)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', onCancel)
  }
  const spaceRef = useRef(false)
  const pointerInsideRef = useRef(false)
  /** A plain click on a macro that is already part of a multi-selection narrows the selection on release. */
  const narrowRef = useRef<{ name: string; x: number; y: number } | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const subbarRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const readoutRef = useRef<HTMLSpanElement>(null)
  const densityReadoutRef = useRef<HTMLSpanElement>(null)
  const pointerRef = useRef({ x: 0, y: 0 })
  const [viewState, setView] = useState({ zoom: 1, panX: 0, panY: 0 })
  const [stageSizeState, setStageSize] = useState({ w: 1000, h: 640 })
  const view = useMemo(
    () => (captureViewState ? { zoom: captureViewState.zoom, panX: captureViewState.panX, panY: captureViewState.panY } : viewState),
    [captureViewState, viewState],
  )
  const stageSize = useMemo(
    () => (captureStageSize ? { w: Math.max(1, Math.round(captureStageSize.w)), h: Math.max(1, Math.round(captureStageSize.h)) } : stageSizeState),
    [captureStageSize, stageSizeState],
  )
  const stageSizeRef = useRef(stageSize)
  stageSizeRef.current = stageSize
  const panMetricRef = useRef({ k: 1, w: 1000, h: 640 })
  const arrowPanRef = useRef<{
    keys: Set<ArrowKey>
    shift: boolean
    rafId: number | null
    holdSince: number
    lastFrame: number
  }>({ keys: new Set(), shift: false, rafId: null, holdSince: 0, lastFrame: 0 })

  function stopArrowPan() {
    const ap = arrowPanRef.current
    if (ap.rafId !== null) {
      cancelAnimationFrame(ap.rafId)
      ap.rafId = null
    }
    ap.keys.clear()
    ap.shift = false
  }

  function startArrowPanLoop() {
    const ap = arrowPanRef.current
    if (ap.rafId !== null) return
    const tick = (now: number) => {
      const cur = arrowPanRef.current
      if (!cur.keys.size) {
        cur.rafId = null
        return
      }
      const dtSec = Math.min(0.05, Math.max(0, (now - cur.lastFrame) / 1000))
      cur.lastFrame = now
      if (now - cur.holdSince >= ARROW_PAN_HOLD_DELAY_MS && dtSec > 0) {
        const vx = (cur.keys.has('ArrowRight') ? 1 : 0) - (cur.keys.has('ArrowLeft') ? 1 : 0)
        const vy = (cur.keys.has('ArrowDown') ? 1 : 0) - (cur.keys.has('ArrowUp') ? 1 : 0)
        if (vx !== 0 || vy !== 0) {
          const inv = vx !== 0 && vy !== 0 ? Math.SQRT1_2 : 1
          const { k: curK, w, h } = panMetricRef.current
          const speedPx = Math.max(520, Math.min(w, h) * 0.85) * (cur.shift ? 2.5 : 1)
          const dxUm = vx * inv * speedPx * dtSec * curK
          const dyUm = vy * inv * speedPx * dtSec * curK
          setView(prev => ({ ...prev, panX: prev.panX + dxUm, panY: prev.panY + dyUm }))
        }
      }
      cur.rafId = requestAnimationFrame(tick)
    }
    ap.rafId = requestAnimationFrame(tick)
  }
  const [stageHeight, setStageHeight] = useState(560)
  const [subbarHeight, setSubbarHeight] = useState(0)
  const [hoveredName, setHoveredName] = useState('')
  const [hoveredPinId, setHoveredPinId] = useState<number | null>(null)
  const [sinkTipPos, setSinkTipPos] = useState<{ x: number; y: number } | null>(null)
  const [densityMapState, setDensityMap] = useState<DensityMapMode>('off')
  const [vtFilterMode, setVtFilterMode] = useState<VtFilterMode>('all')
  const [vtSplitLlpLocal, setVtSplitLlpLocal] = useState<boolean>(false)
  const [vtFocusClass, setVtFocusClass] = useState<VtFocusClass>('all')
  const vtSplitLlp = vtSplitLlpProp ?? vtSplitLlpLocal
  const setVtSplitLlp = (next: boolean) => {
    setVtSplitLlpLocal(next)
    onVtSplitLlpChange?.(next)
    if (!next) setVtFocusClass('all')
  }
  const [vtTargetDraft, setVtTargetDraft] = useState<string>(() => (targetLvtPct != null ? formatVtPct(targetLvtPct) : ''))
  const [vtTargetSaving, setVtTargetSaving] = useState(false)
  const [vtTargetSavedFlash, setVtTargetSavedFlash] = useState(false)
  const vtTargetFlashTimerRef = useRef<number | null>(null)
  const [driveFocusBucket, setDriveFocusBucket] = useState<DriveFocusBucket>('all')
  const [driveMinPct, setDriveMinPct] = useState<number>(0)
  const [routingLayerId, setRoutingLayerId] = useState<number>(0)
  const [routingMinPct, setRoutingMinPct] = useState<number>(0)
  useEffect(() => {
    setVtFilterMode('all')
    setVtFocusClass('all')
    setDriveFocusBucket('all')
    setDriveMinPct(0)
  }, [scene])
  useEffect(() => {
    if (!vtSplitLlp) setVtFocusClass('all')
  }, [vtSplitLlp])
  useEffect(() => {
    setVtTargetDraft(targetLvtPct != null ? formatVtPct(targetLvtPct) : '')
  }, [targetLvtPct, scene.design_name])
  useEffect(() => () => {
    if (vtTargetFlashTimerRef.current !== null) window.clearTimeout(vtTargetFlashTimerRef.current)
  }, [])
  const canPersistTargetLvt = Boolean((canEditTargetLvt ?? canWrite) && onSaveTargetLvtPct)
  const parsedVtTargetDraft = useMemo(() => {
    const trimmed = vtTargetDraft.trim()
    if (!trimmed) return null
    const n = Number(trimmed)
    if (!Number.isFinite(n) || n < 0.1 || n > 100) return undefined
    return Math.round(n * 10) / 10
  }, [vtTargetDraft])
  const effectiveTargetLvtPct = captureViewState
    ? (targetLvtPct ?? null)
    : (parsedVtTargetDraft === undefined ? (targetLvtPct ?? null) : parsedVtTargetDraft)
  const vtTargetDirty =
    parsedVtTargetDraft !== undefined
    && parsedVtTargetDraft !== null
    && parsedVtTargetDraft !== (targetLvtPct ?? null)
  const commitVtTarget = async (nextVal: number | null) => {
    if (!canPersistTargetLvt || !onSaveTargetLvtPct || vtTargetSaving) return
    if (nextVal === (targetLvtPct ?? null)) {
      setVtTargetDraft(nextVal != null ? formatVtPct(nextVal) : '')
      return
    }
    setVtTargetSaving(true)
    try {
      await onSaveTargetLvtPct(nextVal)
      setVtTargetDraft(nextVal != null ? formatVtPct(nextVal) : '')
      setVtTargetSavedFlash(true)
      if (vtTargetFlashTimerRef.current !== null) window.clearTimeout(vtTargetFlashTimerRef.current)
      vtTargetFlashTimerRef.current = window.setTimeout(() => setVtTargetSavedFlash(false), 1600)
    } catch {
      setVtTargetDraft(targetLvtPct != null ? formatVtPct(targetLvtPct) : '')
    } finally {
      setVtTargetSaving(false)
    }
  }
  useEffect(() => {
    if (!routingPackStore) {
      setRoutingLayerId(0)
      setRoutingMinPct(0)
      return
    }
    setRoutingLayerId(routingPackStore.getDefaultLayerId())
    setRoutingMinPct(0)
  }, [routingPackStore])
  const [layersState, setLayers] = useState<Record<LayerKey, boolean>>({
    cellOutline: true,
    density: false,
    halo: true,
    bounds: true,
    notches: true,
    labels: false,
    pins: true,
    pinLabels: false,
    datapaths: false,
    reviewPins: false,
    diffOverlay: true,
  })
  const densityMap: DensityMapMode = captureViewState ? normalizeDensityMapMode(captureViewState.densityMap) : densityMapState
  const hasVtData = useMemo(() => hasVtHeatmapData(scene, metrics), [scene, metrics])
  const hasDriveData = useMemo(() => hasDriveHeatmapData(scene, metrics), [scene, metrics])
  const selectDensityMap = (next: DensityMapMode) => {
    const mode = normalizeDensityMapMode(next)
    if (mode !== 'off' && densityDeltaOn) onDensityDeltaChange?.(false)
    setDensityMap(mode)
  }
  useEffect(() => {
    if (!captureViewState) onDensityMapChange?.(densityMap)
  }, [captureViewState, densityMap, onDensityMapChange])
  const layers = useMemo(
    () => (captureViewState ? { ...DEFAULT_CANVAS_LAYERS, ...captureViewState.layers } : layersState),
    [captureViewState, layersState],
  )
  const [snapUm, setSnapUm] = useState(5)
  const [channelGapUm, setChannelGapUm] = useState('15')
  const setSelectedSet = onSelectedSetChange
  const [proposalTitle, setProposalTitle] = useState('')
  const [savingProp, setSavingProp] = useState(false)
  const [snapEnabled, setSnapEnabled] = useState(true)
  const [guides, setGuides] = useState<Guide[]>([])
  const [, setHistTick] = useState(0)
  const histRef = useRef({ undo: [] as Map<string, MacroOverride>[], redo: [] as Map<string, MacroOverride>[], prev: overrides, applying: false, inDrag: false, dragPushed: false })

  // EDA Ruler & Chop state
  const [rulerState, setRulerState] = useState<{ items: RulerItem[]; undo: RulerItem[][] }>({ items: [], undo: [] })
  const rulers = isOffscreenCapture ? (initialRulers ?? EMPTY_RULERS) : rulerState.items
  const rulersRef = useRef(rulers)
  rulersRef.current = rulers
  const rulerUndoCount = rulerState.undo.length
  const rulerSeqRef = useRef(1)
  const [rulerSubMode, setRulerSubMode] = useState<'measure' | 'chop'>('measure')
  const [rulerAutoChop, setRulerAutoChop] = useState(true)
  const [rulerChannelsOnly, setRulerChannelsOnly] = useState(false)
  const [rulerSnapOn, setRulerSnapOn] = useState(true)
  const [rulerManhattan, setRulerManhattan] = useState(false)
  const [rulerDraft, setRulerDraft] = useState<{ x1: number; y1: number; x2: number; y2: number; manhattan?: 'hv' | 'vh'; clickMode: boolean } | null>(null)
  const rulerGuideRef = useRef<RulerDragGuide>({ primaryAxis: null, unfolded: false })
  const rulerLastPtrRef = useRef<{ clientX: number; clientY: number } | null>(null)
  const [rulerSnapPreview, setRulerSnapPreview] = useState<RulerSnapResult | null>(null)
  const [chopHover, setChopHover] = useState<{ rulerId: string; x: number; y: number; t: number } | null>(null)
  const [chopBox, setChopBox] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null)

  const makeRulerId = () => `r-${rulerSeqRef.current++}`

  function commitRulers(updater: (prev: RulerItem[]) => RulerItem[]) {
    setRulerState(state => {
      const next = updater(state.items)
      if (next === state.items) return state
      return { items: next, undo: [...state.undo.slice(-29), state.items] }
    })
  }

  function undoRulers() {
    setRulerState(state => {
      if (!state.undo.length) return state
      return { items: state.undo[state.undo.length - 1], undo: state.undo.slice(0, -1) }
    })
  }

  useEffect(() => {
    setCanvasDrag(null)
    if (tool !== 'ruler') {
      setRulerDraft(null)
      setChopBox(null)
      setChopHover(null)
      setRulerSnapPreview(null)
      rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      rulerLastPtrRef.current = null
    } else {
      setHoveredName('')
      setHoveredPinId(null)
    }
  }, [tool])

  const suppressViewSyncRef = useRef(false)
  const applyGenRef = useRef(0)
  const viewSyncTimerRef = useRef<number | null>(null)
  const onViewStateChangeRef = useRef(onViewStateChange)
  onViewStateChangeRef.current = onViewStateChange
  const onCameraChangeRef = useRef(onCameraChange)
  onCameraChangeRef.current = onCameraChange
  const suppressCameraBroadcastRef = useRef(false)

  const currentViewStateRef = useRef<CanvasViewState>({
    layers,
    densityMap,
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
    cellOpacity,
    cellBlurStrength,
    cellLabelMode,
    groupPillOffsets,
    groupFlowArcOffsets,
  })
  currentViewStateRef.current = {
    layers,
    densityMap,
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
    cellOpacity,
    cellBlurStrength,
    cellLabelMode,
    groupPillOffsets,
    groupFlowArcOffsets,
  }

  function releaseViewSyncSuppression(gen: number) {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (applyGenRef.current === gen) {
          suppressViewSyncRef.current = false
        }
      })
    })
  }

  function emitViewStateNow(state: CanvasViewState) {
    if (viewSyncTimerRef.current !== null) {
      window.clearTimeout(viewSyncTimerRef.current)
      viewSyncTimerRef.current = null
    }
    if (suppressViewSyncRef.current) return
    onViewStateChangeRef.current?.({
      ...state,
      layers: { ...state.layers },
      groupPillOffsets: normalizeOffsetMap(state.groupPillOffsets),
      groupFlowArcOffsets: normalizeOffsetMap(state.groupFlowArcOffsets),
    })
  }

  useEffect(() => {
    if (isOffscreenCapture) return
    stopArrowPan()
    if (viewSyncTimerRef.current !== null) {
      window.clearTimeout(viewSyncTimerRef.current)
      viewSyncTimerRef.current = null
    }
    const gen = ++applyGenRef.current
    suppressViewSyncRef.current = true
    currentViewStateRef.current = {
      ...currentViewStateRef.current,
      densityMap: 'off',
      zoom: 1,
      panX: 0,
      panY: 0,
      groupPillOffsets: {},
      groupFlowArcOffsets: {},
    }
    flowDragCleanupRef.current?.()
    suppressCameraBroadcastRef.current = true
    setView({ zoom: 1, panX: 0, panY: 0 })
    setDensityMap('off')
    setHoveredName('')
    setHoveredModule('')
    setGroupPillOffsets({})
    setGroupFlowArcOffsets({})
    setHoveredFlowSegId('')
    setDraggingFlowId('')
    setSelectedSet(new Set())
    setRulerState({ items: [], undo: [] })
    setRulerDraft(null)
    setChopBox(null)
    setChopHover(null)
    setRulerSnapPreview(null)
    rulerGuideRef.current = { primaryAxis: null, unfolded: false }
    rulerLastPtrRef.current = null
    histRef.current = { undo: [], redo: [], prev: overrides, applying: false, inDrag: false, dragPushed: false }
    setHistTick(t => t + 1)
    releaseViewSyncSuppression(gen)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- history restarts with the scene only
  }, [scene.design_name, scene.fp_ver])

  // Sync discrete layer/display edits immediately; debounce high-frequency pan/zoom/drag offsets to avoid full-page re-renders per frame
  useEffect(() => {
    if (isOffscreenCapture || suppressViewSyncRef.current) return
    onViewStateChangeRef.current?.(currentViewStateRef.current)
  }, [isOffscreenCapture, layers, densityMap, cellOpacity, cellBlurStrength, cellLabelMode])

  useEffect(() => {
    if (isOffscreenCapture || suppressViewSyncRef.current) return
    if (viewSyncTimerRef.current !== null) window.clearTimeout(viewSyncTimerRef.current)
    viewSyncTimerRef.current = window.setTimeout(() => {
      viewSyncTimerRef.current = null
      if (!suppressViewSyncRef.current) {
        onViewStateChangeRef.current?.(currentViewStateRef.current)
      }
    }, 160)
    return () => {
      if (viewSyncTimerRef.current !== null) {
        window.clearTimeout(viewSyncTimerRef.current)
        viewSyncTimerRef.current = null
      }
    }
  }, [isOffscreenCapture, view.zoom, view.panX, view.panY, groupPillOffsets, groupFlowArcOffsets])

  useEffect(() => {
    if (hoveredModule && !moduleLayers.some(l => moduleLayerFocusKey(l) === hoveredModule || l.path === hoveredModule)) {
      setHoveredModule('')
    }
  }, [hoveredModule, moduleLayers])

  // Placement history: one entry per discrete edit, one per macro drag (inspector edits included).
  useEffect(() => {
    const h = histRef.current
    if (h.prev === overrides) return
    if (h.applying) {
      h.applying = false
    } else if (!h.inDrag || !h.dragPushed) {
      h.undo.push(h.prev)
      if (h.undo.length > 100) h.undo.shift()
      h.redo = []
      if (h.inDrag) h.dragPushed = true
      setHistTick(t => t + 1)
    }
    h.prev = overrides
  }, [overrides])

  // The stage fills the remaining viewport height; tool sub-toolbars float over the stage top so
  // switching tools never resizes the stage or shifts/zooms the floorplan camera.
  const hasBottomDock = Boolean(bottomDock)
  const hasStageSubbar = !isOffscreenCapture && (tool === 'sandbox' || tool === 'ruler')
  useLayoutEffect(() => {
    if (isOffscreenCapture || isFullscreen || fillContainer) return
    function measure() {
      const el = stageRef.current
      if (!el) return
      const top = el.getBoundingClientRect().top + scrollOffset(el)
      const dockReserve = hasBottomDock ? 276 : 0
      const nextH = Math.max(hasBottomDock ? 340 : 480, Math.round(window.innerHeight - top - 58 - dockReserve))
      setStageHeight(prev => (prev === nextH ? prev : nextH))
      const nextW = Math.round(el.clientWidth || el.getBoundingClientRect().width)
      if (nextW > 0) {
        setStageSize(prev => (prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH }))
      }
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [isOffscreenCapture, isFullscreen, fillContainer, hasBottomDock])

  useLayoutEffect(() => {
    if (!hasStageSubbar) {
      setSubbarHeight(0)
      return
    }
    const el = subbarRef.current
    if (!el) return
    const sync = () => {
      const nextH = Math.round(el.getBoundingClientRect().height)
      setSubbarHeight(prev => (prev === nextH ? prev : nextH))
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasStageSubbar, tool])

  useEffect(() => {
    if (isOffscreenCapture) return
    const el = stageRef.current
    if (!el) return
    const ro = new ResizeObserver(entries => {
      const r = entries[0]?.contentRect
      if (!r) return
      const nextW = Math.round(r.width)
      const nextH = Math.round(r.height)
      if (nextW > 0 && nextH > 0) {
        setStageSize(prev => (prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH }))
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [isOffscreenCapture])

  const dragRef = useRef<DragState | null>(null)
  const suppressContextMenuUntilRef = useRef(0)
  function setCanvasDrag(next: DragState | null) {
    dragRef.current = next
    stageRef.current?.classList.toggle('is-canvas-dragging', next !== null)
    stageRef.current?.classList.toggle('is-zoom-boxing', next?.kind === 'zoom-box')
  }

  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(x1 - x0, 10)
  const dh = Math.max(y1 - y0, 10)

  useEffect(() => {
    if (isOffscreenCapture) return
    if (suppressCameraBroadcastRef.current) {
      suppressCameraBroadcastRef.current = false
      return
    }
    onCameraChangeRef.current?.({
      zoom: view.zoom,
      panX: view.panX,
      panY: view.panY,
      dieW: dw,
      dieH: dh,
    })
  }, [isOffscreenCapture, view.zoom, view.panX, view.panY, dw, dh])
  const pad = Math.max(dw, dh) * 0.07
  const fitW = dw + pad * 2
  const fitH = dh + pad * 2
  const aspect = stageSize.w / Math.max(stageSize.h, 1)
  const baseW = fitW / fitH > aspect ? fitW : fitH * aspect
  const baseH = baseW / aspect
  const centerX = (x0 + x1) / 2
  const centerY = -(y0 + y1) / 2
  const vbW = baseW / view.zoom
  const vbH = baseH / view.zoom
  const vbX = centerX - vbW / 2 + view.panX
  const vbY = centerY - vbH / 2 + view.panY
  /** µm per screen pixel at the current zoom. */
  const k = vbW / Math.max(stageSize.w, 1)
  panMetricRef.current = { k, w: stageSize.w, h: stageSize.h }
  const lod = getLodTier(view.zoom)
  const px = (n: number) => n * k
  const screen = (x: number, y: number) => `translate(${x} ${y}) scale(${k})`

  const sandbox = useMemo(() => evaluateSandboxState(scene, overrides), [scene, overrides])

  const [ptExactCellHits, setPtExactCellHits] = useState<Map<string, ResolvedCellNameEntry> | null>(null)
  const cellPickReqRef = useRef(0)

  // Clear imported PrimeTime paths when switching to a different design block; keep them across
  // PnR steps of the same block so paths re-resolve automatically onto each step's placement.
  useEffect(() => {
    setPtPaths([])
    setHiddenPtPathIds(new Set())
    setSelectedPtPathId('')
    setHoveredPtPathId('')
    setExpandedPtStagesId('')
    setPtPanelOpen(false)
    setPtExactCellHits(null)
  }, [scene.design_name])

  // On-demand browser lookup for exact std-cell / FF / LAT coordinates of imported PrimeTime paths
  useEffect(() => {
    if (isOffscreenCapture || !cellNamePackStore || ptPaths.length === 0) {
      setPtExactCellHits(null)
      return
    }
    const ctrl = new AbortController()
    const candidates = extractPtLookupCandidates(ptPaths)
    void cellNamePackStore
      .lookupExactBatch(candidates, ctrl.signal)
      .then(hits => {
        if (!ctrl.signal.aborted) setPtExactCellHits(hits)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setPtExactCellHits(null)
      })
    return () => ctrl.abort()
  }, [isOffscreenCapture, cellNamePackStore, ptPaths])

  const resolvedPtPaths = useMemo(
    () => (
      isOffscreenCapture || ptPaths.length === 0
        ? []
        : resolvePtTimingPaths(ptPaths, scene, sandbox.effectiveMacros, cellPackStore, ctsPackStore, ptExactCellHits)
    ),
    [isOffscreenCapture, ptPaths, scene, sandbox.effectiveMacros, cellPackStore, ctsPackStore, ptExactCellHits],
  )
  const visiblePtPaths = useMemo(
    () => resolvedPtPaths.filter(rp => rp.resolved && !hiddenPtPathIds.has(rp.path.id)),
    [resolvedPtPaths, hiddenPtPathIds],
  )
  const ptResolvedCount = useMemo(
    () => resolvedPtPaths.filter(rp => rp.resolved).length,
    [resolvedPtPaths],
  )
  const ptViolatedCount = useMemo(
    () => resolvedPtPaths.filter(rp => rp.path.status === 'VIOLATED').length,
    [resolvedPtPaths],
  )

  function handleApplyPtPaths(incoming: PtTimingPath[], mode: 'replace' | 'append') {
    if (!incoming.length) return
    setPtPaths(prev => {
      if (mode === 'append' && prev.length > 0) {
        const merged = [...prev, ...incoming]
        return merged.map((p, idx) => ({ ...p, index: idx }))
      }
      return incoming.map((p, idx) => ({ ...p, index: idx }))
    })
    if (mode === 'replace') {
      setHiddenPtPathIds(new Set())
      setSelectedPtPathId('')
      setExpandedPtStagesId('')
    }
    setPtPanelOpen(true)
    setFrontLegend('pt')
  }

  function clearAllPtPaths() {
    setPtPaths([])
    setHiddenPtPathIds(new Set())
    setSelectedPtPathId('')
    setHoveredPtPathId('')
    setExpandedPtStagesId('')
    setPtPanelOpen(false)
  }

  function removePtPath(id: string) {
    setPtPaths(prev => prev.filter(p => p.id !== id).map((p, idx) => ({ ...p, index: idx })))
    setHiddenPtPathIds(prev => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    if (selectedPtPathId === id) setSelectedPtPathId('')
    if (hoveredPtPathId === id) setHoveredPtPathId('')
    if (expandedPtStagesId === id) setExpandedPtStagesId('')
  }

  function togglePtPathVisibility(id: string) {
    setHiddenPtPathIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function fitPtPaths(targets: ResolvedPtTimingPath[]) {
    const xs: number[] = []
    const ys: number[] = []
    for (const rp of targets) {
      if (!rp.resolved || rp.start.x === null || rp.start.y === null || rp.end.x === null || rp.end.y === null) continue
      if (ptShowWaypoints && rp.waypoints.length >= 2) {
        for (const wp of rp.waypoints) {
          xs.push(wp.x)
          ys.push(wp.y)
        }
      } else {
        xs.push(rp.start.x, rp.end.x)
        ys.push(rp.start.y, rp.end.y)
      }
    }
    if (!xs.length) return
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)
    const spanX = Math.max(maxX - minX, Math.min(dw, dh) * 0.08)
    const spanY = Math.max(maxY - minY, Math.min(dw, dh) * 0.08)
    const padX = Math.max(24, spanX * 0.3)
    const padY = Math.max(24, spanY * 0.3)
    const targetW = spanX + padX * 2
    const targetH = spanY + padY * 2
    const nextZoom = Math.min(Math.min(MAX_ZOOM, 12), Math.max(1, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (minX + maxX) * 0.5
    const midY = (minY + maxY) * 0.5
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
  }

  function focusPtCoord(xUm: number, yUm: number) {
    setView(prev => ({
      zoom: Math.max(prev.zoom, 2.2),
      panX: xUm - centerX,
      panY: -yUm - centerY,
    }))
  }
  const allCellNodeIds = useMemo(
    () => (cellPackStore ? Array.from(cellPackStore.coverageMetaByNode.keys()) : []),
    [cellPackStore],
  )
  const compareAllCellNodeIds = useMemo(
    () => (compareCellPackStore ? Array.from(compareCellPackStore.coverageMetaByNode.keys()) : []),
    [compareCellPackStore],
  )
  const [compareCellPackRev, setCompareCellPackRev] = useState(0)
  useEffect(() => {
    if (!cellPackStore || !allCellNodeIds.length) return
    if (densityMap !== 'off' || densityDeltaOn || layers.cellOutline) {
      cellPackStore.ensureCoverage(allCellNodeIds, () => setCellPackRev(v => v + 1))
    }
  }, [cellPackStore, allCellNodeIds, densityMap, densityDeltaOn, layers.cellOutline])
  useEffect(() => {
    if (!compareCellPackStore || !compareAllCellNodeIds.length || !densityDeltaOn) return
    compareCellPackStore.ensureCoverage(compareAllCellNodeIds, () => setCompareCellPackRev(v => v + 1))
  }, [compareCellPackStore, compareAllCellNodeIds, densityDeltaOn])

  const densityDeltaResult = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || !densityDeltaOn || !compareScene) return null
    return computeDensityDeltaMap(
      scene,
      cellPackStore,
      allCellNodeIds,
      compareScene,
      compareCellPackStore,
      compareAllCellNodeIds,
    )
  }, [ctsPackStore, ctsView?.enabled, densityDeltaOn, compareScene, scene, cellPackStore, allCellNodeIds, cellPackRev, compareCellPackStore, compareAllCellNodeIds, compareCellPackRev])

  const densityMapResult = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || densityDeltaResult || densityMap === 'off' || densityMap === 'routing_density') return null
    return computeDensityMap(
      densityMap,
      scene,
      cellPackStore,
      allCellNodeIds,
      metrics,
      vtFilterMode,
      effectiveTargetLvtPct,
      vtSplitLlp,
      vtFocusClass,
      driveFocusBucket,
      driveMinPct,
    )
  }, [ctsPackStore, ctsView?.enabled, densityDeltaResult, densityMap, scene, cellPackStore, allCellNodeIds, cellPackRev, metrics, vtFilterMode, effectiveTargetLvtPct, vtSplitLlp, vtFocusClass, driveFocusBucket, driveMinPct])
  const vtLegendSpec = useMemo(
    () => (
      densityMapResult?.vtBreakdown
        ? buildVtLegendSpec(
            densityMapResult.vtBreakdown.targetLvtPct,
            densityMapResult.vtBreakdown.splitLlp,
            densityMapResult.vtBreakdown.focusClass,
          )
        : null
    ),
    [
      densityMapResult?.vtBreakdown?.targetLvtPct,
      densityMapResult?.vtBreakdown?.splitLlp,
      densityMapResult?.vtBreakdown?.focusClass,
    ],
  )

  const routingHeatmapResult = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || densityDeltaResult || densityMap !== 'routing_density' || !routingPackStore) return null
    return routingPackStore.renderLayerHeatmap(routingLayerId, routingMinPct)
  }, [ctsPackStore, ctsView?.enabled, densityDeltaResult, densityMap, routingPackStore, routingLayerId, routingMinPct])
  const isCtsEnabled = Boolean(ctsPackStore && ctsView?.enabled)
  const activeFocusBist = !isCtsEnabled && colorBy === 'bist' ? (hoveredBistGroup || selectedBistGroup) : ''

  useEffect(() => {
    if (colorBy !== 'bist' || isCtsEnabled) setHoveredBistGroup('')
  }, [colorBy, isCtsEnabled])

  const bistColorMap = useMemo(() => {
    const m = new Map<string, string>()
    sandbox.liveBist.forEach((b, idx) => m.set(b.bist_group, BIST_PALETTE[idx % BIST_PALETTE.length]))
    return m
  }, [sandbox.liveBist])

  const regionByPath = useMemo(() => new Map(scene.module_regions.map(mr => [mr.hier_path, mr])), [scene.module_regions])
  const preparedCache = useMemo(() => new Map<string, PreparedModuleRegion>(), [scene.module_regions, scene.die_bbox])

  // BIST group visual aggregation: SRAM memories + controller std-cells + controller macros + area-weighted centroid
  const { bistVisualGroups, bistControllerMacroMap } = useMemo(() => {
    const ctrlMacroMap = new Map<string, { bistGroup: string; color: string; controller: string }>()
    if (isCtsEnabled || colorBy !== 'bist' || !sandbox.liveBist.length) {
      return {
        bistVisualGroups: [] as Array<{
          key: string
          bist: (typeof sandbox.liveBist)[number]
          color: string
          ctrlPaths: string[]
          ctrlNodeIds: number[]
          ctrlCellCount: number
          ctrlMacroCount: number
          ctrlRegions: (typeof scene.module_regions)[number][]
          areaUm2: number
          anchor: { x: number; y: number; bbox: [number, number, number, number] } | null
        }>,
        bistControllerMacroMap: ctrlMacroMap,
      }
    }
    const sep = cellPackStore?.index.hier_separator || '/'
    const membersByGroup = new Map<string, MacroBox[]>()
    for (const m of sandbox.effectiveMacros) {
      if (!m.bist_group) continue
      const arr = membersByGroup.get(m.bist_group) || []
      arr.push(m)
      membersByGroup.set(m.bist_group, arr)
    }

    const groups = sandbox.liveBist.map(b => {
      const color = bistColorMap.get(b.bist_group) || BIST_PALETTE[0]
      const memMacros = membersByGroup.get(b.bist_group) || []
      const ctrlSet = new Set<string>()
      const addCtrl = (raw?: string | null) => {
        if (!raw) return
        const norm = normalizeHierPath(raw, sep)
        if (norm) ctrlSet.add(norm)
      }
      addCtrl(b.controller)
      for (const m of memMacros) addCtrl(m.bist_controller)
      const ctrlPaths = Array.from(ctrlSet)

      let sumWX = 0
      let sumWY = 0
      let sumW = 0
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      let areaUm2 = 0

      const addMacroExtent = (m: MacroBox) => {
        const [ow, oh] = orientedSize(m.width, m.height, m.orient)
        const mArea = Math.max(1, ow * oh)
        areaUm2 += mArea
        sumWX += (m.llx + ow * 0.5) * mArea
        sumWY += (m.lly + oh * 0.5) * mArea
        sumW += mArea
        if (m.llx < minX) minX = m.llx
        if (m.lly < minY) minY = m.lly
        if (m.llx + ow > maxX) maxX = m.llx + ow
        if (m.lly + oh > maxY) maxY = m.lly + oh
      }

      for (const m of memMacros) addMacroExtent(m)

      let ctrlMacroCount = 0
      if (ctrlPaths.length > 0) {
        for (const m of sandbox.effectiveMacros) {
          if (m.bist_group) continue
          if (ctrlMacroMap.has(m.inst_name)) continue
          if (matchControllerPath(m.inst_name, ctrlPaths, sep)) {
            ctrlMacroMap.set(m.inst_name, {
              bistGroup: b.bist_group,
              color,
              controller: b.controller || ctrlPaths[0],
            })
            ctrlMacroCount += 1
            addMacroExtent(m)
          }
        }
      }

      let ctrlNodeIds: number[] = []
      let ctrlCellCount = 0
      const ctrlRegions: (typeof scene.module_regions)[number][] = []

      if (cellPackStore && ctrlPaths.length > 0) {
        const resolved = resolveControllerCellNodes(cellPackStore, ctrlPaths)
        ctrlNodeIds = resolved.nodeIds
        ctrlCellCount = resolved.cellCount
        areaUm2 += resolved.areaUm2
        for (const mp of resolved.matchedPaths) {
          const anc = cellPackStore.anchorForPath(mp)
          if (!anc) continue
          const entry = cellPackStore.treeByPath.get(mp)
          const w = Math.max(1, entry?.subtreeAreaUm2 || entry?.subtreeCellCount || 1)
          sumWX += anc.x * w
          sumWY += anc.y * w
          sumW += w
          if (anc.bbox[0] < minX) minX = anc.bbox[0]
          if (anc.bbox[1] < minY) minY = anc.bbox[1]
          if (anc.bbox[2] > maxX) maxX = anc.bbox[2]
          if (anc.bbox[3] > maxY) maxY = anc.bbox[3]
        }
      } else if (!cellPackStore && ctrlPaths.length > 0) {
        for (const mr of scene.module_regions) {
          if (!matchControllerPath(mr.hier_path, ctrlPaths, sep)) continue
          ctrlRegions.push(mr)
          ctrlCellCount += mr.cell_count
          areaUm2 += mr.area_um2
          const w = Math.max(1, mr.area_um2 || mr.cell_count || 1)
          sumWX += mr.cx * w
          sumWY += mr.cy * w
          sumW += w
          if (mr.p10_x < minX) minX = mr.p10_x
          if (mr.p10_y < minY) minY = mr.p10_y
          if (mr.p90_x > maxX) maxX = mr.p90_x
          if (mr.p90_y > maxY) maxY = mr.p90_y
        }
      }

      const anchor = sumW > 0 && Number.isFinite(minX)
        ? {
            x: sumWX / sumW,
            y: sumWY / sumW,
            bbox: [minX, minY, maxX, maxY] as [number, number, number, number],
          }
        : null

      return {
        key: `${BIST_PILL_PREFIX}${b.bist_group}`,
        bist: b,
        color,
        ctrlPaths,
        ctrlNodeIds,
        ctrlCellCount,
        ctrlMacroCount,
        ctrlRegions,
        areaUm2,
        anchor,
      }
    })

    return { bistVisualGroups: groups, bistControllerMacroMap: ctrlMacroMap }
  }, [isCtsEnabled, colorBy, sandbox.liveBist, sandbox.effectiveMacros, bistColorMap, cellPackStore, cellPackRev, scene.module_regions])

  const moduleShapes = useMemo(() => {
    if (cellPackStore) return []
    return moduleLayers.flatMap(layer => {
      const mr = regionByPath.get(layer.path)
      if (!mr) return []
      let prepared = preparedCache.get(layer.path)
      if (!prepared) {
        prepared = prepareModuleRegion(mr, scene.die_bbox)
        preparedCache.set(layer.path, prepared)
      }
      const contour = lod === 'coarse' ? prepared.coarse : prepared.fine
      return [{ layer, mr, prepared, contour }]
    })
  }, [cellPackStore, moduleLayers, regionByPath, preparedCache, scene.die_bbox, lod])

  const bistModuleShapes = useMemo(() => {
    if (cellPackStore || !bistVisualGroups.length) return []
    const usedPaths = new Set(moduleLayers.map(l => l.path))
    const out: Array<{ layer: ModuleLayer; mr: (typeof scene.module_regions)[number]; prepared: PreparedModuleRegion; contour: PreparedModuleRegion['coarse'] }> = []
    for (const bg of bistVisualGroups) {
      if (activeFocusBist && activeFocusBist !== bg.bist.bist_group) continue
      for (const mr of bg.ctrlRegions) {
        if (usedPaths.has(mr.hier_path)) continue
        usedPaths.add(mr.hier_path)
        let prepared = preparedCache.get(mr.hier_path)
        if (!prepared) {
          prepared = prepareModuleRegion(mr, scene.die_bbox)
          preparedCache.set(mr.hier_path, prepared)
        }
        const contour = lod === 'coarse' ? prepared.coarse : prepared.fine
        out.push({
          layer: { path: mr.hier_path, color: bg.color, groupId: bg.key, groupName: bg.bist.bist_group },
          mr,
          prepared,
          contour,
        })
      }
    }
    return out
  }, [cellPackStore, bistVisualGroups, moduleLayers, activeFocusBist, preparedCache, scene.die_bbox, lod])

  const allLegacyShapes = useMemo(
    () => (bistModuleShapes.length > 0 ? [...moduleShapes, ...bistModuleShapes] : moduleShapes),
    [moduleShapes, bistModuleShapes],
  )

  const activeFocusModule = hoveredModule || selectedModule

  // Map each Hard Macro to its active highlight layer (exact Macro/Memory match beats parent hierarchy prefix)
  const macroModuleMap = useMemo(() => {
    const out = new Map<string, ModuleLayer>()
    if (!moduleLayers.length || !sandbox.effectiveMacros.length) return out
    const sep = cellPackStore?.index.hier_separator || '/'
    const exactByInst = new Map<string, ModuleLayer>()
    const prefixLayers: ModuleLayer[] = []
    for (const layer of moduleLayers) {
      exactByInst.set(layer.path, layer)
      if (!layer.isMacro) prefixLayers.push(layer)
    }
    prefixLayers.sort((a, b) => b.path.length - a.path.length)
    for (const m of sandbox.effectiveMacros) {
      const exact = exactByInst.get(m.inst_name)
      if (exact) {
        out.set(m.inst_name, exact)
        continue
      }
      for (const layer of prefixLayers) {
        if (m.inst_name.startsWith(layer.path + sep)) {
          out.set(m.inst_name, layer)
          break
        }
      }
    }
    return out
  }, [moduleLayers, sandbox.effectiveMacros, cellPackStore])

  // Merge all grouped std-cell layers + BIST controller std-cells into ONE WebGL2 pass per group
  const cellHighlightLayers: CellHighlightLayer[] = useMemo(() => {
    if (!cellPackStore) return []
    const order: string[] = []
    const grouped = new Map<string, { path: string; color: string; focused: boolean; dimmed?: boolean; nodeSet: Set<number> }>()
    for (const layer of moduleLayers) {
      if (layer.isMacro) continue
      const nodeIds = cellPackStore.descendantIdsForPath(layer.path)
      if (!nodeIds.length) continue
      const fKey = moduleLayerFocusKey(layer)
      const focused = fKey === activeFocusModule || layer.path === activeFocusModule
      let entry = grouped.get(fKey)
      if (!entry) {
        entry = { path: fKey, color: layer.color, focused, dimmed: Boolean(activeFocusBist), nodeSet: new Set<number>() }
        grouped.set(fKey, entry)
        order.push(fKey)
      } else if (focused) {
        entry.focused = true
      }
      for (let i = 0; i < nodeIds.length; i++) {
        entry.nodeSet.add(nodeIds[i])
      }
    }
    if (!isCtsEnabled && colorBy === 'bist' && bistVisualGroups.length > 0) {
      for (const bg of bistVisualGroups) {
        if (!bg.ctrlNodeIds.length) continue
        const focused = activeFocusBist === bg.bist.bist_group
        const dimmed = Boolean(activeFocusBist && !focused) || Boolean(activeFocusModule && moduleLayers.length > 0 && !activeFocusBist)
        grouped.set(bg.key, {
          path: bg.key,
          color: bg.color,
          focused,
          dimmed,
          nodeSet: new Set(bg.ctrlNodeIds),
        })
        order.push(bg.key)
      }
    }
    return order.map(k => {
      const e = grouped.get(k)!
      return {
        path: e.path,
        color: e.color,
        focused: e.focused,
        dimmed: e.dimmed,
        nodeIds: Array.from(e.nodeSet),
      }
    })
  }, [cellPackStore, moduleLayers, activeFocusModule, isCtsEnabled, colorBy, bistVisualGroups, activeFocusBist])

  // Aggregate grouped instances + memories into ONE clean legend & on-core label per group
  const cellLegendItems = useMemo(() => {
    if (!moduleLayers.length) return []
    const macroByInst = new Map(sandbox.effectiveMacros.map(m => [m.inst_name, m]))
    type Acc = {
      key: string
      layer: ModuleLayer
      groupName: string | null
      memberPaths: string[]
      cellCount: number
      areaUm2: number
      macroCount: number
      sumWX: number
      sumWY: number
      sumW: number
      minX: number
      minY: number
      maxX: number
      maxY: number
    }
    const order: string[] = []
    const byKey = new Map<string, Acc>()

    for (const layer of moduleLayers) {
      const key = moduleLayerFocusKey(layer)
      let acc = byKey.get(key)
      if (!acc) {
        acc = {
          key,
          layer,
          groupName: layer.groupId ? (layer.groupName || '그룹') : null,
          memberPaths: [],
          cellCount: 0,
          areaUm2: 0,
          macroCount: 0,
          sumWX: 0,
          sumWY: 0,
          sumW: 0,
          minX: Infinity,
          minY: Infinity,
          maxX: -Infinity,
          maxY: -Infinity,
        }
        byKey.set(key, acc)
        order.push(key)
      }
      acc.memberPaths.push(layer.path)
      if (layer.groupId && layer.groupName) acc.groupName = layer.groupName

      const mac = macroByInst.get(layer.path)
      if (mac) {
        const [ow, oh] = orientedSize(mac.width, mac.height, mac.orient)
        const mArea = Math.max(1, ow * oh)
        const cx = mac.llx + ow * 0.5
        const cy = mac.lly + oh * 0.5
        acc.macroCount += 1
        acc.areaUm2 += mArea
        acc.sumWX += cx * mArea
        acc.sumWY += cy * mArea
        acc.sumW += mArea
        if (mac.llx < acc.minX) acc.minX = mac.llx
        if (mac.lly < acc.minY) acc.minY = mac.lly
        if (mac.llx + ow > acc.maxX) acc.maxX = mac.llx + ow
        if (mac.lly + oh > acc.maxY) acc.maxY = mac.lly + oh
        continue
      }

      if (cellPackStore) {
        const entry = cellPackStore.treeByPath.get(layer.path)
        const anc = cellPackStore.anchorForPath(layer.path)
        if (entry) {
          acc.cellCount += entry.subtreeCellCount
          acc.areaUm2 += entry.subtreeAreaUm2
        }
        if (anc) {
          const w = Math.max(1, entry?.subtreeAreaUm2 || entry?.subtreeCellCount || 1)
          acc.sumWX += anc.x * w
          acc.sumWY += anc.y * w
          acc.sumW += w
          if (anc.bbox[0] < acc.minX) acc.minX = anc.bbox[0]
          if (anc.bbox[1] < acc.minY) acc.minY = anc.bbox[1]
          if (anc.bbox[2] > acc.maxX) acc.maxX = anc.bbox[2]
          if (anc.bbox[3] > acc.maxY) acc.maxY = anc.bbox[3]
        }
      } else {
        const mr = regionByPath.get(layer.path)
        if (mr) {
          const w = Math.max(1, mr.area_um2 || mr.cell_count || 1)
          acc.cellCount += mr.cell_count
          acc.areaUm2 += mr.area_um2
          acc.sumWX += mr.cx * w
          acc.sumWY += mr.cy * w
          acc.sumW += w
          if (mr.p10_x < acc.minX) acc.minX = mr.p10_x
          if (mr.p10_y < acc.minY) acc.minY = mr.p10_y
          if (mr.p90_x > acc.maxX) acc.maxX = mr.p90_x
          if (mr.p90_y > acc.maxY) acc.maxY = mr.p90_y
        }
      }
    }

    return order.flatMap(key => {
      const acc = byKey.get(key)!
      const hasAnchor = acc.sumW > 0 && Number.isFinite(acc.minX)
      const anchor = hasAnchor
        ? {
            x: acc.sumWX / acc.sumW,
            y: acc.sumWY / acc.sumW,
            bbox: [acc.minX, acc.minY, acc.maxX, acc.maxY] as [number, number, number, number],
          }
        : null
      if (!anchor && acc.cellCount === 0 && acc.macroCount === 0) return []
      return [{
        key: acc.key,
        layer: acc.layer,
        groupName: acc.groupName,
        memberPaths: acc.memberPaths,
        cellCount: acc.cellCount,
        macroCount: acc.macroCount,
        areaUm2: acc.areaUm2,
        anchor,
      }]
    })
  }, [cellPackStore, moduleLayers, sandbox.effectiveMacros, regionByPath])

  // Ordered map of colored Data Chain groups (1, 2, 3 ...) shared by pills, arrows, and legend
  const groupOrderByKey = useMemo(() => {
    const map = new Map<string, number>()
    let idx = 0
    for (const it of cellLegendItems) {
      if ((it.layer.groupId || it.groupName) && it.anchor) {
        idx += 1
        map.set(it.key, idx)
      }
    }
    return map
  }, [cellLegendItems])

  // Direct-on-core centered labels for Instance groups AND BIST groups (collision-free slots + drag offsets)
  const cellLabelLayout = useMemo(() => {
    const hasModules = cellLegendItems.length > 0
    const hasBist = !isCtsEnabled && colorBy === 'bist' && bistVisualGroups.length > 0
    if (cellLabelMode === 'off' || (!hasModules && !hasBist) || !(k > 0)) {
      return { items: [], hiddenCount: 0 }
    }
    const invK = 1 / k
    const W = stageSize.w
    const H = stageSize.h
    const pad = 8
    const sep = cellPackStore?.index.hier_separator || '/'
    const ungroupedPaths = cellLegendItems.filter(it => !it.groupName).map(it => it.layer.path)
    const shortLabels = computeShortLabels(ungroupedPaths, sep)
    const hasActiveFocus = cellLegendItems.length > 1 && cellLegendItems.some(it => it.key === activeFocusModule)
    const hasBistFocus = Boolean(activeFocusBist)
    const onlyFocus = cellLabelMode === 'focus'
    const numMode = cellLabelMode === 'number'
    const showGroupOrder = groupOrderByKey.size >= 2

    type Candidate = {
      kind: 'module' | 'bist'
      key: string
      layer: ModuleLayer
      groupName: string | null
      bistGroup: string | null
      bistMemberCount: number
      bistMaxSpanUm: number
      bistController: string | null
      bistCtrlMacroCount: number
      isGroup: boolean
      grpOrder: number | undefined
      isNumOnly: boolean
      hasManualOffset: boolean
      memberPaths: string[]
      label: string
      cellCount: number
      macroCount: number
      areaUm2: number
      selected: boolean
      focused: boolean
      hovered: boolean
      dimmed: boolean
      rawAx: number
      rawAy: number
      ax: number
      ay: number
      sbx0: number
      sby0: number
      sbx1: number
      sby1: number
      compact: boolean
      pillW: number
      pillH: number
    }

    const makeCandidate = (
      entry: (typeof cellLegendItems)[number],
      useFullPath: boolean,
    ): Candidate | null => {
      const { key, layer, groupName, memberPaths, cellCount, macroCount, areaUm2, anchor } = entry
      if (!anchor) return null
      const isGroup = Boolean(layer.groupId || groupName)
      const grpOrder = groupOrderByKey.get(key)
      const manualOff = groupPillOffsets[key]
      const rawAx = (anchor.x - vbX) * invK
      const rawAy = (-anchor.y - vbY) * invK
      const ax = manualOff ? (anchor.x + manualOff[0] - vbX) * invK : rawAx
      const ay = manualOff ? (-(anchor.y + manualOff[1]) - vbY) * invK : rawAy
      if (ax < -40 || ax > W + 40 || ay < -40 || ay > H + 40) return null
      const [bx0, by0, bx1, by1] = anchor.bbox
      const sbx0 = (bx0 - vbX) * invK
      const sbx1 = (bx1 - vbX) * invK
      const sby0 = (-by1 - vbY) * invK
      const sby1 = (-by0 - vbY) * invK
      const bwPx = Math.max(0, sbx1 - sbx0)
      const bhPx = Math.max(0, sby1 - sby0)
      const compact = bwPx < 36 && bhPx < 24
      const label = groupName
        ? groupName
        : (useFullPath ? layer.path : (shortLabels.get(layer.path) || layer.path))
      const isNumOnly = numMode && Boolean(grpOrder)
      const pillH = isNumOnly ? 22 : 20
      const maxW = useFullPath ? 260 : 176
      const extraLeft = isGroup && showGroupOrder ? 30 : 22
      const pillW = isNumOnly ? 22 : Math.min(maxW, Math.max(46, label.length * 6.8 + extraLeft))
      return {
        kind: 'module',
        key,
        layer,
        groupName,
        bistGroup: null,
        bistMemberCount: 0,
        bistMaxSpanUm: 0,
        bistController: null,
        bistCtrlMacroCount: 0,
        isGroup,
        grpOrder,
        isNumOnly,
        hasManualOffset: Boolean(manualOff),
        memberPaths,
        label,
        cellCount,
        macroCount,
        areaUm2,
        selected: key === selectedModule,
        focused: key === activeFocusModule,
        hovered: key === hoveredModule,
        dimmed: (hasActiveFocus && key !== activeFocusModule) || hasBistFocus,
        rawAx,
        rawAy,
        ax,
        ay,
        sbx0,
        sby0,
        sbx1,
        sby1,
        compact,
        pillW,
        pillH,
      }
    }

    const makeBistCandidate = (bg: (typeof bistVisualGroups)[number]): Candidate | null => {
      if (!bg.anchor) return null
      const { key, bist, color, ctrlPaths, ctrlCellCount, ctrlMacroCount, areaUm2, anchor } = bg
      const manualOff = groupPillOffsets[key]
      const rawAx = (anchor.x - vbX) * invK
      const rawAy = (-anchor.y - vbY) * invK
      const ax = manualOff ? (anchor.x + manualOff[0] - vbX) * invK : rawAx
      const ay = manualOff ? (-(anchor.y + manualOff[1]) - vbY) * invK : rawAy
      if (ax < -40 || ax > W + 40 || ay < -40 || ay > H + 40) return null
      const [bx0, by0, bx1, by1] = anchor.bbox
      const sbx0 = (bx0 - vbX) * invK
      const sbx1 = (bx1 - vbX) * invK
      const sby0 = (-by1 - vbY) * invK
      const sby1 = (-by0 - vbY) * invK
      const bwPx = Math.max(0, sbx1 - sbx0)
      const bhPx = Math.max(0, sby1 - sby0)
      const compact = bwPx < 36 && bhPx < 24
      const label = bist.bist_group
      const isFocused = bist.bist_group === activeFocusBist
      const pillH = 20
      const maxW = isFocused ? 260 : 176
      const pillW = Math.min(maxW, Math.max(46, label.length * 6.8 + 22))
      return {
        kind: 'bist',
        key,
        layer: { path: bist.bist_group, color, groupId: key, groupName: bist.bist_group },
        groupName: bist.bist_group,
        bistGroup: bist.bist_group,
        bistMemberCount: bist.member_count,
        bistMaxSpanUm: bist.max_manhattan_span_um,
        bistController: bist.controller || ctrlPaths[0] || null,
        bistCtrlMacroCount: ctrlMacroCount,
        isGroup: true,
        grpOrder: undefined,
        isNumOnly: false,
        hasManualOffset: Boolean(manualOff),
        memberPaths: ctrlPaths,
        label,
        cellCount: ctrlCellCount,
        macroCount: bist.member_count + ctrlMacroCount,
        areaUm2,
        selected: bist.bist_group === selectedBistGroup,
        focused: isFocused,
        hovered: bist.bist_group === hoveredBistGroup,
        dimmed: Boolean(activeFocusBist && activeFocusBist !== bist.bist_group) || (hasActiveFocus && !activeFocusBist),
        rawAx,
        rawAy,
        ax,
        ay,
        sbx0,
        sby0,
        sbx1,
        sby1,
        compact,
        pillW,
        pillH,
      }
    }

    const candidates: Candidate[] = cellLegendItems.flatMap(entry => {
      if (onlyFocus && entry.key !== activeFocusModule) return []
      // In 'number' mode, keep non-group single instances hidden unless focused/hovered so the floorplan stays ultra-clean
      if (numMode && !groupOrderByKey.has(entry.key) && entry.key !== activeFocusModule && entry.key !== hoveredModule) return []
      const useFullPath = entry.key === selectedModule || (onlyFocus && entry.key === hoveredModule)
      const cand = makeCandidate(entry, useFullPath)
      return cand ? [cand] : []
    })

    if (hasBist) {
      for (const bg of bistVisualGroups) {
        if (onlyFocus && bg.bist.bist_group !== activeFocusBist) continue
        const cand = makeBistCandidate(bg)
        if (cand) candidates.push(cand)
      }
    }

    // Stable priority: manually positioned first, then locked selection, then groups in Data Chain order, then area descending
    candidates.sort((a, b) => {
      if (a.hasManualOffset !== b.hasManualOffset) return a.hasManualOffset ? -1 : 1
      if (a.selected !== b.selected) return a.selected ? -1 : 1
      if (a.isGroup !== b.isGroup) return a.isGroup ? -1 : 1
      if (a.grpOrder !== undefined && b.grpOrder !== undefined) return a.grpOrder - b.grpOrder
      return (b.areaUm2 || b.cellCount) - (a.areaUm2 || a.cellCount)
    })

    const placedBoxes: { x0: number; y0: number; x1: number; y1: number }[] = []
    const overlaps = (x0: number, y0: number, x1: number, y1: number) =>
      placedBoxes.some(b => x0 < b.x1 && x1 > b.x0 && y0 < b.y1 && y1 > b.y0)

    const items: Array<{
      kind: 'module' | 'bist'
      key: string
      layer: ModuleLayer
      groupName: string | null
      bistGroup: string | null
      bistMemberCount: number
      bistMaxSpanUm: number
      bistController: string | null
      bistCtrlMacroCount: number
      isNumOnly: boolean
      hasManualOffset: boolean
      memberPaths: string[]
      label: string
      cellCount: number
      macroCount: number
      areaUm2: number
      focused: boolean
      hovered: boolean
      dimmed: boolean
      rawAx: number
      rawAy: number
      ax: number
      ay: number
      px: number
      py: number
      pillW: number
      pillH: number
      compact: boolean
    }> = []
    const placedKeys = new Set<string>()
    let hiddenCount = 0

    const slotsFor = (
      ax: number,
      ay: number,
      pillW: number,
      pillH: number,
      compact: boolean,
      isGroup: boolean,
    ): [number, number][] => {
      const clampX = (x: number) => Math.max(pad, Math.min(W - pillW - pad, x))
      const clampY = (y: number) => Math.max(pad, Math.min(H - pillH - pad, y))
      if (compact && !isGroup) {
        return [
          [clampX(ax - pillW / 2), clampY(ay - pillH - 6)],
          [clampX(ax - pillW / 2), clampY(ay + 6)],
          [clampX(ax + 7), clampY(ay - pillH / 2)],
          [clampX(ax - pillW - 7), clampY(ay - pillH / 2)],
        ]
      }
      const list: [number, number][] = [
        [clampX(ax - pillW / 2), clampY(ay - pillH / 2)],
        [clampX(ax - pillW / 2), clampY(ay - pillH - 6)],
        [clampX(ax - pillW / 2), clampY(ay + 6)],
        [clampX(ax + pillW * 0.5 + 8), clampY(ay - pillH / 2)],
        [clampX(ax - pillW * 1.5 - 8), clampY(ay - pillH / 2)],
      ]
      if (isGroup) {
        list.push(
          [clampX(ax - pillW / 2), clampY(ay - pillH * 2 - 12)],
          [clampX(ax - pillW / 2), clampY(ay + pillH + 12)],
          [clampX(ax + 12), clampY(ay - pillH - 8)],
          [clampX(ax - pillW - 12), clampY(ay + 8)],
        )
      }
      return list
    }

    let fallbackIdx = 0
    for (const item of candidates) {
      const { ax, ay, rawAx, rawAy, pillW, pillH, compact, isGroup, isNumOnly, hasManualOffset, selected, sbx0, sby0, sbx1, sby1 } = item
      const clampX = (x: number) => Math.max(pad, Math.min(W - pillW - pad, x))
      const clampY = (y: number) => Math.max(pad, Math.min(H - pillH - pad, y))

      let chosen: [number, number] | null = null
      if (hasManualOffset) {
        // Respect exact user-dragged position without snapping away
        chosen = [clampX(ax - pillW / 2), clampY(ay - pillH / 2)]
      } else {
        const slots = slotsFor(ax, ay, pillW, pillH, compact, isGroup)
        for (let si = 0; si < slots.length; si++) {
          const [cx, cy] = slots[si]
          if (!compact && !isGroup && si > 0 && (cx + pillW < sbx0 || cx > sbx1 || cy + pillH < sby0 || cy > sby1)) {
            continue
          }
          if (!overlaps(cx - 3, cy - 3, cx + pillW + 3, cy + pillH + 3)) {
            chosen = [cx, cy]
            break
          }
        }
        if (!chosen) {
          if (isGroup || selected || onlyFocus || numMode) {
            // Keep colored groups visible even if many share an identical centroid
            const shiftY = isGroup ? ((fallbackIdx++ % 4) + 1) * (pillH + 6) : 0
            chosen = [clampX(ax - pillW / 2), clampY(ay - pillH / 2 - shiftY)]
          } else {
            hiddenCount += 1
            continue
          }
        }
      }

      const [px, py] = chosen
      placedBoxes.push({ x0: px - 3, y0: py - 3, x1: px + pillW + 3, y1: py + pillH + 3 })
      placedKeys.add(item.key)
      items.push({
        kind: item.kind,
        key: item.key,
        layer: item.layer,
        groupName: item.groupName,
        bistGroup: item.bistGroup,
        bistMemberCount: item.bistMemberCount,
        bistMaxSpanUm: item.bistMaxSpanUm,
        bistController: item.bistController,
        bistCtrlMacroCount: item.bistCtrlMacroCount,
        isNumOnly,
        hasManualOffset,
        memberPaths: item.memberPaths,
        label: item.label,
        cellCount: item.cellCount,
        macroCount: item.macroCount,
        areaUm2: item.areaUm2,
        focused: item.focused,
        hovered: item.hovered,
        dimmed: item.dimmed,
        rawAx,
        rawAy,
        ax,
        ay,
        px,
        py,
        pillW,
        pillH,
        compact,
      })
    }

    // If a legend-hovered item was culled in crowded auto mode, reveal it on top at its real core
    if (hoveredModule && !placedKeys.has(hoveredModule)) {
      const entry = cellLegendItems.find(it => it.key === hoveredModule)
      const hovCand = entry ? makeCandidate(entry, true) : null
      if (hovCand) {
        const [px, py] = slotsFor(hovCand.ax, hovCand.ay, hovCand.pillW, hovCand.pillH, hovCand.compact, hovCand.isGroup)[0]
        items.push({
          kind: 'module',
          key: hovCand.key,
          layer: hovCand.layer,
          groupName: hovCand.groupName,
          bistGroup: null,
          bistMemberCount: 0,
          bistMaxSpanUm: 0,
          bistController: null,
          bistCtrlMacroCount: 0,
          isNumOnly: hovCand.isNumOnly,
          hasManualOffset: hovCand.hasManualOffset,
          memberPaths: hovCand.memberPaths,
          label: hovCand.label,
          cellCount: hovCand.cellCount,
          macroCount: hovCand.macroCount,
          areaUm2: hovCand.areaUm2,
          focused: true,
          hovered: true,
          dimmed: false,
          rawAx: hovCand.rawAx,
          rawAy: hovCand.rawAy,
          ax: hovCand.ax,
          ay: hovCand.ay,
          px,
          py,
          pillW: hovCand.pillW,
          pillH: hovCand.pillH,
          compact: hovCand.compact,
        })
      }
    }

    return { items, hiddenCount }
  }, [
    cellPackStore,
    cellLabelMode,
    cellLegendItems,
    isCtsEnabled,
    colorBy,
    bistVisualGroups,
    groupOrderByKey,
    groupPillOffsets,
    k,
    vbX,
    vbY,
    stageSize.w,
    stageSize.h,
    activeFocusModule,
    hoveredModule,
    selectedModule,
    activeFocusBist,
    hoveredBistGroup,
    selectedBistGroup,
  ])

  // Ordered colored Data Chain group flow arrows (Group 1 -> Group 2 -> Group 3 ...)
  // Automatically routes around close/overlapping pills with curved Bezier arcs + supports manual pill/curve drag
  const groupFlowOverlay = useMemo(() => {
    const orderedGroups = cellLegendItems.filter(it => Boolean(it.layer.groupId || it.groupName) && Boolean(it.anchor))
    const orderByKey = groupOrderByKey
    const isCtsOn = Boolean(ctsPackStore && ctsView?.enabled)
    type FlowNode = {
      key: string
      order: number
      sx: number
      sy: number
      rawSx: number
      rawSy: number
      hasPill: boolean
      hasManualOffset: boolean
      shape: 'rect' | 'circle'
      hw: number
      hh: number
      color: string
      dimmed: boolean
    }
    type FlowSeg = {
      id: string
      fromKey: string
      toKey: string
      x1: number
      y1: number
      qx: number
      qy: number
      x2: number
      y2: number
      baseMx: number
      baseMy: number
      mx: number
      my: number
      angleDeg: number
      color: string
      dimmed: boolean
      highlighted: boolean
      isManual: boolean
      ux: number
      uy: number
    }
    if (isCtsOn || !layers.datapaths || orderedGroups.length < 2 || !(k > 0)) {
      return { orderByKey, nodes: [] as FlowNode[], segments: [] as FlowSeg[] }
    }
    const invK = 1 / k
    const W = Math.max(1, stageSize.w)
    const H = Math.max(1, stageSize.h)
    const hasFocus = Boolean(activeFocusModule && orderedGroups.some(g => g.key === activeFocusModule))
    const placedByKey = new Map(cellLabelLayout.items.map(it => [it.key, it]))
    const allPillBoxes = cellLabelLayout.items.map(it => ({
      key: it.key,
      x0: it.px,
      y0: it.py,
      x1: it.px + it.pillW,
      y1: it.py + it.pillH,
    }))

    const nodes: FlowNode[] = orderedGroups.map((g, idx) => {
      const rawSx = (g.anchor!.x - vbX) * invK
      const rawSy = (-g.anchor!.y - vbY) * invK
      const placed = placedByKey.get(g.key)
      const manualOff = groupPillOffsets[g.key]
      if (placed) {
        return {
          key: g.key,
          order: idx + 1,
          sx: placed.px + placed.pillW * 0.5,
          sy: placed.py + placed.pillH * 0.5,
          rawSx,
          rawSy,
          hasPill: true,
          hasManualOffset: placed.hasManualOffset,
          shape: placed.isNumOnly ? 'circle' : 'rect',
          hw: placed.pillW * 0.5 + 4,
          hh: placed.pillH * 0.5 + 4,
          color: g.layer.color,
          dimmed: hasFocus && g.key !== activeFocusModule,
        }
      }
      const sx = manualOff ? (g.anchor!.x + manualOff[0] - vbX) * invK : rawSx
      const sy = manualOff ? (-(g.anchor!.y + manualOff[1]) - vbY) * invK : rawSy
      return {
        key: g.key,
        order: idx + 1,
        sx,
        sy,
        rawSx,
        rawSy,
        hasPill: false,
        hasManualOffset: Boolean(manualOff),
        shape: 'circle',
        hw: 7,
        hh: 7,
        color: g.layer.color,
        dimmed: hasFocus && g.key !== activeFocusModule,
      }
    })

    const minClearanceToBoxes = (px: number, py: number) => {
      if (!allPillBoxes.length) return 999
      let best = Infinity
      for (const b of allPillBoxes) {
        const d = distPointToBox(px, py, b)
        if (d < best) best = d
      }
      return best
    }

    const segments: FlowSeg[] = []
    for (let i = 0; i < nodes.length - 1; i++) {
      const a = nodes[i]
      const b = nodes[i + 1]
      const segId = `${a.key}->${b.key}`
      const dx = b.sx - a.sx
      const dy = b.sy - a.sy
      const dist = Math.hypot(dx, dy)
      const baseMx = (a.sx + b.sx) * 0.5
      const baseMy = (a.sy + b.sy) * 0.5
      const segDimmed = hasFocus && a.key !== activeFocusModule && b.key !== activeFocusModule
      const highlighted = Boolean(
        draggingFlowId === segId ||
        hoveredFlowSegId === segId ||
        (hoveredModule && (a.key === hoveredModule || b.key === hoveredModule)),
      )
      const arcOff = groupFlowArcOffsets[segId]

      // Identical-coordinate fallback (e.g., labels OFF + exact same centroid) -> crisp mini loop arc
      if (dist < 4 && !arcOff) {
        const sx1 = a.sx + 5
        const sy1 = a.sy - 2
        const sx2 = a.sx + 2
        const sy2 = a.sy - 5
        const qx = a.sx + 40
        const qy = a.sy - 40
        const mx = 0.25 * sx1 + 0.5 * qx + 0.25 * sx2
        const my = 0.25 * sy1 + 0.5 * qy + 0.25 * sy2
        segments.push({
          id: segId,
          fromKey: a.key,
          toKey: b.key,
          x1: sx1,
          y1: sy1,
          qx,
          qy,
          x2: sx2,
          y2: sy2,
          baseMx,
          baseMy,
          mx,
          my,
          angleDeg: 135,
          color: a.color,
          dimmed: segDimmed,
          highlighted,
          isManual: false,
          ux: 0.707,
          uy: -0.707,
        })
        continue
      }

      const ux = dist >= 1 ? dx / dist : 1
      const uy = dist >= 1 ? dy / dist : 0
      const nx = -uy
      const ny = ux

      let targetMx = baseMx
      let targetMy = baseMy
      if (arcOff) {
        targetMx = baseMx + arcOff[0] * invK
        targetMy = baseMy - arcOff[1] * invK
      } else {
        const [s0x, s0y] = clipRayToNodeBoundary(a.sx, a.sy, b.sx, b.sy, a.shape, a.hw, a.hh)
        const [e0x, e0y] = clipRayToNodeBoundary(b.sx, b.sy, a.sx, a.sy, b.shape, b.hw, b.hh)
        const edgeGap = Math.hypot(e0x - s0x, e0y - s0y)
        const straightClear = minClearanceToBoxes(baseMx, baseMy)

        // Check if straight segment passes through a third pill
        let blockedByOther = false
        for (const box of allPillBoxes) {
          if (box.key === a.key || box.key === b.key) continue
          for (const t of [0.3, 0.5, 0.7]) {
            const px = a.sx + dx * t
            const py = a.sy + dy * t
            if (distPointToBox(px, py, box) < 10) {
              blockedByOther = true
              break
            }
          }
          if (blockedByOther) break
        }

        // Check if an earlier segment runs near/antiparallel to this segment
        const overlapsPrev = segments.find(prev => {
          const midDist = Math.hypot(prev.baseMx - baseMx, prev.baseMy - baseMy)
          const align = Math.abs(prev.ux * ux + prev.uy * uy)
          return midDist < 48 && align > 0.8
        })

        if (straightClear < 18 || edgeGap < 44 || blockedByOther || overlapsPrev) {
          const projA = Math.abs(nx) * a.hw + Math.abs(ny) * a.hh
          const projB = Math.abs(nx) * b.hw + Math.abs(ny) * b.hh
          const neededBow = Math.max(
            28,
            Math.max(projA, projB) + 18,
            blockedByOther ? Math.min(72, Math.max(38, dist * 0.16)) : 0,
          )
          const bow = Math.min(115, neededBow)

          const scoreSide = (sign: number) => {
            const cx = baseMx + sign * nx * bow
            const cy = baseMy + sign * ny * bow
            let sc = Math.min(60, minClearanceToBoxes(cx, cy))
            if (cx < 24 || cx > W - 24 || cy < 24 || cy > H - 24) sc -= 80
            if (overlapsPrev) {
              const prevSide = (overlapsPrev.mx - overlapsPrev.baseMx) * nx + (overlapsPrev.my - overlapsPrev.baseMy) * ny
              if (prevSide * sign > 0) sc -= 60
            }
            // Gentle visual preference for arching upward (smaller screen Y)
            if (sign * ny < -0.1) sc += 3
            return sc
          }
          const bestSign = scoreSide(1) >= scoreSide(-1) ? 1 : -1
          targetMx = baseMx + bestSign * nx * bow
          targetMy = baseMy + bestSign * ny * bow
        }
      }

      // Quadratic Bezier control point Q such that curve midpoint passes cleanly through (targetMx, targetMy)
      const qx = 2 * targetMx - 0.5 * (a.sx + b.sx)
      const qy = 2 * targetMy - 0.5 * (a.sy + b.sy)
      const [sx1, sy1] = clipRayToNodeBoundary(a.sx, a.sy, qx, qy, a.shape, a.hw, a.hh)
      const [sx2, sy2] = clipRayToNodeBoundary(b.sx, b.sy, qx, qy, b.shape, b.hw, b.hh)
      const mx = 0.25 * sx1 + 0.5 * qx + 0.25 * sx2
      const my = 0.25 * sy1 + 0.5 * qy + 0.25 * sy2
      const tx = sx2 - sx1
      const ty = sy2 - sy1
      const angleDeg = (Math.atan2(Math.hypot(tx, ty) > 1 ? ty : dy, Math.hypot(tx, ty) > 1 ? tx : dx) * 180) / Math.PI

      segments.push({
        id: segId,
        fromKey: a.key,
        toKey: b.key,
        x1: sx1,
        y1: sy1,
        qx,
        qy,
        x2: sx2,
        y2: sy2,
        baseMx,
        baseMy,
        mx,
        my,
        angleDeg,
        color: a.color,
        dimmed: segDimmed,
        highlighted,
        isManual: Boolean(arcOff),
        ux,
        uy,
      })
    }

    return { orderByKey, nodes, segments }
  }, [
    cellLegendItems,
    groupOrderByKey,
    cellLabelLayout.items,
    groupPillOffsets,
    groupFlowArcOffsets,
    ctsPackStore,
    ctsView?.enabled,
    layers.datapaths,
    k,
    vbX,
    vbY,
    stageSize.w,
    stageSize.h,
    activeFocusModule,
    hoveredModule,
    hoveredFlowSegId,
    draggingFlowId,
  ])

  const hasCustomFlowOffsets = useMemo(() => {
    const activePillKeys = new Set([
      ...cellLegendItems.map(it => it.key),
      ...bistVisualGroups.map(bg => bg.key),
    ])
    if (Object.keys(groupPillOffsets).some(key => activePillKeys.has(key))) return true
    const activeSegIds = new Set(groupFlowOverlay.segments.map(seg => seg.id))
    return Object.keys(groupFlowArcOffsets).some(id => activeSegIds.has(id))
  }, [cellLegendItems, bistVisualGroups, groupFlowOverlay.segments, groupPillOffsets, groupFlowArcOffsets])

  function resetAllFlowOffsets() {
    setGroupPillOffsets({})
    setGroupFlowArcOffsets({})
    const nextState: CanvasViewState = {
      ...currentViewStateRef.current,
      groupPillOffsets: {},
      groupFlowArcOffsets: {},
    }
    currentViewStateRef.current = nextState
    emitViewStateNow(nextState)
  }

  function syncFlowHoverAt(clientX: number, clientY: number) {
    if (flowDragRef.current) return
    const el = document.elementFromPoint(clientX, clientY)
    const pillKey = el?.closest<HTMLElement>('[data-pill-key]')?.dataset.pillKey || ''
    const segId = el?.closest<Element>('[data-flow-seg-id]')?.getAttribute('data-flow-seg-id') || ''
    if (pillKey.startsWith(BIST_PILL_PREFIX)) {
      setHoveredBistGroup(pillKey.slice(BIST_PILL_PREFIX.length))
      setHoveredModule('')
    } else {
      setHoveredBistGroup('')
      setHoveredModule(pillKey)
    }
    setHoveredFlowSegId(segId)
  }

  useLayoutEffect(() => {
    if (draggingFlowId) return
    const pending = pendingFlowHoverSyncRef.current
    if (!pending) return
    pendingFlowHoverSyncRef.current = null
    syncFlowHoverAt(pending.x, pending.y)
  }, [draggingFlowId])

  useEffect(() => () => {
    flowDragCleanupRef.current?.()
  }, [])

  function startPillDrag(
    e: React.MouseEvent,
    item: { key: string; rawAx: number; rawAy: number; px: number; py: number; pillW: number; pillH: number },
  ) {
    if (e.button !== 0 || tool !== 'inspect') return
    e.stopPropagation()
    e.preventDefault()
    flowDragCleanupRef.current?.()
    pendingFlowHoverSyncRef.current = null
    flowDragRef.current = { kind: 'pill', id: item.key }
    if (hoveredName) setHoveredName('')
    if (hoveredFlowSegId) setHoveredFlowSegId('')
    if (item.key.startsWith(BIST_PILL_PREFIX)) {
      const bName = item.key.slice(BIST_PILL_PREFIX.length)
      if (hoveredModule) setHoveredModule('')
      if (hoveredBistGroup !== bName) setHoveredBistGroup(bName)
    } else {
      if (hoveredBistGroup) setHoveredBistGroup('')
      if (hoveredModule !== item.key) setHoveredModule(item.key)
    }

    const startX = e.clientX
    const startY = e.clientY
    const placedCx = item.px + item.pillW * 0.5
    const placedCy = item.py + item.pillH * 0.5
    const origDxUm = (placedCx - item.rawAx) * k
    const origDyUm = -(placedCy - item.rawAy) * k
    const kSnap = k
    let moved = false
    let finalOffset: [number, number] | null = null

    const onMove = (ev: globalThis.MouseEvent) => {
      const dxPx = ev.clientX - startX
      const dyPx = ev.clientY - startY
      if (!moved && Math.hypot(dxPx, dyPx) < 4) return
      if (!moved) {
        moved = true
        flowDragMovedRef.current = true
        setDraggingFlowId(item.key)
      }
      const nextDx = round2(origDxUm + dxPx * kSnap)
      const nextDy = round2(origDyUm - dyPx * kSnap)
      if (!Number.isFinite(nextDx) || !Number.isFinite(nextDy)) return
      finalOffset = [nextDx, nextDy]
      const nextOffsets = { ...(currentViewStateRef.current.groupPillOffsets || {}), [item.key]: finalOffset }
      currentViewStateRef.current = { ...currentViewStateRef.current, groupPillOffsets: nextOffsets }
      setGroupPillOffsets(prev => ({
        ...prev,
        [item.key]: finalOffset!,
      }))
    }
    const detach = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onBlur)
      if (flowDragCleanupRef.current === cleanup) flowDragCleanupRef.current = null
      flowDragRef.current = null
    }
    const cleanup = () => {
      detach()
      pendingFlowHoverSyncRef.current = null
      flowDragMovedRef.current = false
    }
    const commitIfMoved = () => {
      if (moved && finalOffset) {
        const nextOffsets = { ...(currentViewStateRef.current.groupPillOffsets || {}), [item.key]: finalOffset }
        const nextState: CanvasViewState = { ...currentViewStateRef.current, groupPillOffsets: nextOffsets }
        currentViewStateRef.current = nextState
        emitViewStateNow(nextState)
        window.setTimeout(() => { flowDragMovedRef.current = false }, 0)
      }
    }
    const onUp = (ev: globalThis.MouseEvent) => {
      detach()
      commitIfMoved()
      if (stageRef.current?.classList.contains('is-flow-dragging')) {
        pendingFlowHoverSyncRef.current = { x: ev.clientX, y: ev.clientY }
        setDraggingFlowId('')
      } else {
        setDraggingFlowId('')
        syncFlowHoverAt(ev.clientX, ev.clientY)
      }
    }
    const onBlur = () => {
      detach()
      pendingFlowHoverSyncRef.current = null
      commitIfMoved()
      flowDragMovedRef.current = false
      setDraggingFlowId('')
      setHoveredModule('')
      setHoveredBistGroup('')
      setHoveredFlowSegId('')
      setHoveredName('')
    }
    flowDragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onBlur)
  }

  function startArcDrag(
    e: React.MouseEvent,
    seg: { id: string; baseMx: number; baseMy: number; mx: number; my: number },
  ) {
    if (e.button !== 0 || tool !== 'inspect') return
    e.stopPropagation()
    e.preventDefault()
    flowDragCleanupRef.current?.()
    pendingFlowHoverSyncRef.current = null
    flowDragRef.current = { kind: 'arc', id: seg.id }
    if (hoveredName) setHoveredName('')
    if (hoveredModule) setHoveredModule('')
    if (hoveredFlowSegId !== seg.id) setHoveredFlowSegId(seg.id)

    const startX = e.clientX
    const startY = e.clientY
    const origDxUm = (seg.mx - seg.baseMx) * k
    const origDyUm = -(seg.my - seg.baseMy) * k
    const kSnap = k
    let moved = false
    let finalOffset: [number, number] | null = null

    const onMove = (ev: globalThis.MouseEvent) => {
      const dxPx = ev.clientX - startX
      const dyPx = ev.clientY - startY
      if (!moved && Math.hypot(dxPx, dyPx) < 3) return
      if (!moved) {
        moved = true
        setDraggingFlowId(seg.id)
      }
      const nextDx = round2(origDxUm + dxPx * kSnap)
      const nextDy = round2(origDyUm - dyPx * kSnap)
      if (!Number.isFinite(nextDx) || !Number.isFinite(nextDy)) return
      finalOffset = [nextDx, nextDy]
      const nextOffsets = { ...(currentViewStateRef.current.groupFlowArcOffsets || {}), [seg.id]: finalOffset }
      currentViewStateRef.current = { ...currentViewStateRef.current, groupFlowArcOffsets: nextOffsets }
      setGroupFlowArcOffsets(prev => ({
        ...prev,
        [seg.id]: finalOffset!,
      }))
    }
    const detach = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onBlur)
      if (flowDragCleanupRef.current === cleanup) flowDragCleanupRef.current = null
      flowDragRef.current = null
    }
    const cleanup = () => {
      detach()
      pendingFlowHoverSyncRef.current = null
    }
    const commitIfMoved = () => {
      if (moved && finalOffset) {
        const nextOffsets = { ...(currentViewStateRef.current.groupFlowArcOffsets || {}), [seg.id]: finalOffset }
        const nextState: CanvasViewState = { ...currentViewStateRef.current, groupFlowArcOffsets: nextOffsets }
        currentViewStateRef.current = nextState
        emitViewStateNow(nextState)
      }
    }
    const onUp = (ev: globalThis.MouseEvent) => {
      detach()
      commitIfMoved()
      if (stageRef.current?.classList.contains('is-flow-dragging')) {
        pendingFlowHoverSyncRef.current = { x: ev.clientX, y: ev.clientY }
        setDraggingFlowId('')
      } else {
        setDraggingFlowId('')
        syncFlowHoverAt(ev.clientX, ev.clientY)
      }
    }
    const onBlur = () => {
      detach()
      pendingFlowHoverSyncRef.current = null
      commitIfMoved()
      setDraggingFlowId('')
      setHoveredModule('')
      setHoveredBistGroup('')
      setHoveredFlowSegId('')
      setHoveredName('')
    }
    flowDragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onBlur)
  }

  // Expose live high-DPI canvas snapshot capture (SVG + WebGL2 Cell View + Hard Macro colors + labels)
  const captureFnRef = useRef<CanvasCaptureFn>(async () => null)
  captureFnRef.current = async opts => {
    const svg = svgRef.current
    const stage = stageRef.current
    if (!svg || !stage) return null
    const srcW = Math.max(1, stageSize.w)
    const srcH = Math.max(1, stageSize.h)
    const maxOutW = 1400
    const scale = Math.min(2, maxOutW / srcW)
    const outW = Math.max(1, Math.round(srcW * scale))
    const hasCtsFooter = Boolean(ctsPackStore && ctsView?.enabled)
    const hasDensityFooter = Boolean(densityMapResult || routingHeatmapResult)
    const hasBistFooter = !hasCtsFooter && moduleLayers.length === 0 && colorBy === 'bist' && bistVisualGroups.length > 0
    const legendRows = moduleLayers.length > 0
      ? Math.min(2, Math.ceil(moduleLayers.length / 6))
      : hasBistFooter
        ? Math.min(2, Math.ceil(bistVisualGroups.length / 6))
        : (hasCtsFooter || hasDensityFooter ? 1 : 0)
    const footerH = legendRows > 0 ? Math.round((legendRows * 22 + 12) * scale) : 0
    const outH = Math.max(1, Math.round(srcH * scale)) + footerH

    const cs = getComputedStyle(stage)
    const cssVarNames = [
      '--fp-paper', '--fp-die', '--fp-die-line', '--fp-grid-minor', '--fp-grid-major',
      '--fp-halo', '--fp-ghost', '--fp-region', '--fp-danger', '--fp-warn', '--fp-locked',
      '--fp-changed', '--fp-select', '--fp-sram-fill', '--fp-sram-line', '--fp-ip-fill',
      '--fp-ip-line', '--fp-macro-fill', '--fp-macro-line', '--fp-subblock-fill',
      '--fp-subblock-line', '--fp-pin-io', '--fp-pin-in', '--fp-pin-out',
      '--fp-cts-macro-fill', '--fp-cts-macro-line', '--fp-cts-trace-ink',
      '--fp-cts-trace-halo', '--fp-cts-stage-ink', '--fp-cts-stage-fill',
      '--ink', '--text-secondary', '--text-muted', '--success', '--surface', '--line',
    ]
    const varDecls = cssVarNames
      .map(v => `${v}:${cs.getPropertyValue(v).trim() || '#64748b'};`)
      .join('')
    const inlineSvgCss = `:root{${varDecls}}
      .fp-die-fill{fill:var(--fp-die);} .fp-die-line{fill:none;stroke:var(--fp-die-line);}
      .fp-grid-minor{fill:none;stroke:var(--fp-grid-minor);} .fp-grid-major{fill:none;stroke:var(--fp-grid-major);}
      .fp-density{fill:#2563eb;fill-opacity:.14;} .fp-hatch-danger{stroke:var(--fp-danger);stroke-opacity:.55;}
      .fp-hatch-warn{stroke:var(--fp-warn);stroke-opacity:.5;}
      .fp-die-title{font-family:sans-serif;font-size:13px;font-weight:700;fill:var(--ink);}
      .fp-die-sub{font-family:monospace;font-weight:500;fill:var(--text-muted);}
      .fp-coord{font-family:monospace;font-size:11px;fill:var(--text-muted);}
      .fp-halo{fill:none;stroke:var(--fp-halo);} .fp-ghost{fill:none;stroke:var(--fp-ghost);}
      .fp-region{fill:var(--fp-region);fill-opacity:.06;stroke:var(--fp-region);}
      .fp-blockage{stroke:var(--fp-danger);} .fp-soft-blockage{stroke:var(--fp-warn);}
      .fp-region-label,.fp-pin-label,.fp-waypoint-label{font-family:monospace;font-size:11px;font-weight:600;paint-order:stroke;stroke:var(--fp-die);stroke-width:3px;stroke-linejoin:round;}
      .fp-region-label{fill:var(--fp-region);} .fp-region-label.is-danger{fill:var(--fp-danger);} .fp-region-label.is-warn{fill:var(--fp-warn);}
      .fp-macro-name{font-family:monospace;font-size:11.5px;font-weight:600;fill:var(--ink);}
      .fp-macro-master{font-family:monospace;font-size:10.5px;fill:var(--text-muted);}
      .fp-cts-trace-lbl{font-family:monospace;font-size:11px;font-weight:700;fill:var(--fp-cts-trace-ink);paint-order:stroke;stroke:var(--fp-cts-trace-halo);stroke-width:3.5px;stroke-linejoin:round;}
      .fp-cts-stage-lbl{font-family:monospace;font-size:9.5px;font-weight:600;fill:var(--fp-cts-stage-ink);paint-order:stroke;stroke:var(--fp-cts-trace-halo);stroke-width:3px;stroke-linejoin:round;}
      .fp-io-pin{color:var(--fp-pin-io);} .fp-io-pin.dir-input{color:var(--fp-pin-in);} .fp-io-pin.dir-output{color:var(--fp-pin-out);}
      .fp-io-pin .fp-pin-hit{fill:transparent;stroke:none;}
      .fp-io-pin .fp-pin-box{fill:var(--fp-die);stroke:currentColor;stroke-width:1.3;}
      .fp-io-pin .fp-pin-glyph{fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round;}
      .fp-io-pin.dir-inout .fp-pin-glyph{stroke-width:1.15;}
      .fp-pin-label,.fp-waypoint-label{fill:var(--text-secondary);}
      .fp-waypoint{fill:var(--fp-die);stroke-width:1.75;}
      .fp-review-pin path{stroke:var(--fp-die);stroke-width:1.5;} .fp-review-pin text{font-family:sans-serif;font-size:11px;font-weight:700;fill:var(--fp-die);}
      .fp-review-pin.sev-action path{fill:var(--fp-danger);} .fp-review-pin.sev-warn path{fill:var(--fp-warn);} .fp-review-pin.sev-ok path{fill:var(--success);} .fp-review-pin.sev-resolved path{fill:var(--fp-ghost);}
      .fp-mod-marker circle{fill:currentColor;stroke:var(--fp-die);stroke-width:1.5;}
      .fp-mod-marker text{font-family:monospace;font-size:11.5px;font-weight:600;fill:currentColor;paint-order:stroke;stroke:var(--fp-die);stroke-width:3px;stroke-linejoin:round;}
      .fp-selection>rect,.fp-selection>polygon{fill:none;stroke:var(--fp-select);} .fp-handle{fill:var(--fp-die);stroke:var(--fp-select);stroke-width:1.25;}
      .fp-ahb-unified-label>rect:first-child{fill:var(--fp-die);stroke:#7c3aed;stroke-width:1.5;} .fp-ahb-unified-label .fp-ahb-swatch{fill:#7c3aed22;stroke:#7c3aed;stroke-width:2;} .fp-ahb-unified-label text{font-family:monospace;font-size:11px;font-weight:700;fill:#5b21b6;}
      .fp-lock-badge>rect:first-child{fill:var(--fp-locked);} .fp-lock-badge path{fill:none;stroke:var(--fp-die);stroke-width:1.4;} .fp-lock-badge .fp-lock-body{fill:var(--fp-die);}
      .fp-ruler-line-channel{stroke:#d97706;stroke-linecap:butt;} .fp-ruler-line-macro{stroke:#6366f1;stroke-linecap:butt;} .fp-ruler-line-blockage{stroke:#dc2626;stroke-linecap:butt;}
      .fp-ruler-tick{stroke:#b45309;} .fp-ruler-cut-tick{stroke:#dc2626;}
      .fp-ruler-elbow{fill:none;stroke:#b45309;} .fp-ruler-elbow-dot{fill:#d97706;}
      .fp-ruler-pill>rect{fill:#fffbeb;stroke:#d97706;stroke-width:1.25;} .fp-ruler-pill>text{font-family:monospace;font-size:10.5px;font-weight:700;fill:#92400e;}
      .fp-ruler-pill.is-macro>rect{fill:#eef2ff;stroke:#6366f1;} .fp-ruler-pill.is-macro>text{fill:#3730a3;}
      .fp-ruler-pill.is-blockage>rect{fill:#fef2f2;stroke:#dc2626;} .fp-ruler-pill.is-blockage>text{fill:#991b1b;}
      .fp-ruler-pill.is-total>rect{fill:#0f172a;stroke:#0f172a;} .fp-ruler-pill.is-total>text{fill:#ffffff;}
      .fp-ruler-del,.fp-ruler-interactive-only{display:none;}`

    const stageOutH = outH - footerH
    const clone = svg.cloneNode(true) as SVGSVGElement
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    clone.setAttribute('width', String(outW))
    clone.setAttribute('height', String(stageOutH))
    const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style')
    styleEl.textContent = inlineSvgCss
    clone.insertBefore(styleEl, clone.firstChild)

    const svgXml = new XMLSerializer().serializeToString(clone)
    // Use data: URI instead of blob: URI so strict OA CSP (img-src 'self' data:) never blocks SVG rasterization
    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgXml)}`
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Failed to rasterize floorplan SVG'))
      el.src = svgDataUrl
    })
    const out = document.createElement('canvas')
    out.width = outW
    out.height = outH
    const ctx = out.getContext('2d')
    if (!ctx) return null

      const paper = cs.getPropertyValue('--fp-paper').trim() || '#f8fafc'
      ctx.fillStyle = paper
      ctx.fillRect(0, 0, outW, outH)
      ctx.drawImage(img, 0, 0, outW, stageOutH)

      const cellCanvas = cellPackStore ? cellGlCanvasRef.current : detailCanvasRef.current
      const hasCellDraw = cellHighlightLayers.length > 0 || moduleLayers.length > 0 || allLegacyShapes.length > 0 || (Boolean(cellPackStore) && layers.cellOutline && !hasCtsFooter)
      if (hasCellDraw && cellCanvas && cellCanvas.width > 0 && cellCanvas.height > 0) {
        ctx.drawImage(cellCanvas, 0, 0, outW, stageOutH)
      }
      if (ctsPackStore && ctsView?.enabled && ctsGlCanvasRef.current && ctsGlCanvasRef.current.width > 0 && ctsGlCanvasRef.current.height > 0) {
        ctx.drawImage(ctsGlCanvasRef.current, 0, 0, outW, stageOutH)
      }

      // Draw visible user command bounds & out-of-bound warning zones on top of std-cell canvas for crisp Confluence captures
      const showUserBoundsInCapture = (layers.bounds || Boolean(ctsView?.enabled && ctsView.showBounds)) && Boolean(userBounds?.length)
      if (showUserBoundsInCapture && userBounds) {
        const sxOf = (ux: number) => ((ux - vbX) / vbW) * stageSize.w
        const syOf = (uy: number) => ((-uy - vbY) / vbH) * stageSize.h
        const macroByName = new Map(sandbox.effectiveMacros.map(m => [m.inst_name, m]))
        ctx.save()
        ctx.scale(scale, scale)
        ctx.beginPath()
        ctx.rect(0, 0, stageSize.w, stageSize.h)
        ctx.clip()

        for (let bi = 0; bi < userBounds.length; bi++) {
          const ub = userBounds[bi]
          if (ub.visible === false) continue
          const color = ub.color || USER_BOUND_PALETTE[bi % USER_BOUND_PALETTE.length]
          const analysis = boundAnalyses?.get(ub.id)
          const polys = allBoundPolygons(ub)

          // Out-of-bound zones & macros first (under bound border)
          if (showUserBoundViolations && analysis) {
            if (analysis.outsideZones.length > 0) {
              for (const z of analysis.outsideZones) {
                const zx = sxOf(z.x0)
                const zy = syOf(z.y1)
                const zw = Math.max(2, sxOf(z.x1) - zx)
                const zh = Math.max(2, syOf(z.y0) - zy)
                ctx.fillStyle = `rgba(239, 68, 68, ${(0.18 + 0.24 * z.intensity).toFixed(2)})`
                ctx.fillRect(zx, zy, zw, zh)
                ctx.strokeStyle = 'rgba(220, 38, 38, 0.72)'
                ctx.lineWidth = 1
                ctx.strokeRect(zx, zy, zw, zh)
              }
            }
            for (const mName of analysis.outsideMacros) {
              const m = macroByName.get(mName)
              if (!m) continue
              const mPoly = macroWorldPolygon(m)
              if (mPoly.length < 3) continue
              ctx.save()
              ctx.beginPath()
              mPoly.forEach(([pxu, pyu], kIdx) => {
                const pxS = sxOf(pxu)
                const pyS = syOf(pyu)
                if (kIdx === 0) ctx.moveTo(pxS, pyS)
                else ctx.lineTo(pxS, pyS)
              })
              ctx.closePath()
              ctx.fillStyle = 'rgba(239, 68, 68, 0.20)'
              ctx.fill()
              ctx.strokeStyle = '#dc2626'
              ctx.lineWidth = 2.2
              ctx.setLineDash([4, 3])
              ctx.stroke()
              ctx.restore()
            }
          }

          // Bound polygons
          for (const poly of polys) {
            if (poly.length < 3) continue
            ctx.save()
            ctx.beginPath()
            poly.forEach(([pxu, pyu], kIdx) => {
              const pxS = sxOf(pxu)
              const pyS = syOf(pyu)
              if (kIdx === 0) ctx.moveTo(pxS, pyS)
              else ctx.lineTo(pxS, pyS)
            })
            ctx.closePath()
            ctx.fillStyle = color
            ctx.globalAlpha = isDarkTheme ? 0.14 : 0.10
            ctx.fill()
            ctx.globalAlpha = 0.96
            ctx.strokeStyle = color
            ctx.lineWidth = ub.bound_type === 'fence' || ub.bound_type === 'exclusive' ? 2.4 : 2.0
            if (ub.bound_type === 'guide' || ub.bound_type === 'region') ctx.setLineDash([7, 4])
            else if (ub.bound_type === 'soft') ctx.setLineDash([3, 3])
            ctx.stroke()
            ctx.restore()
          }

          // Crisp label badge at top-left of bound
          const [bx0, , bx1, by1] = boundBbox(ub)
          const boxPxW = Math.abs(sxOf(bx1) - sxOf(bx0))
          if (boxPxW >= 42) {
            const pctPart = analysis && analysis.insidePct !== null
              ? ` · ${analysis.insidePct.toFixed(1)}%${analysis.outsideMacros.length > 0 ? ` (M-${analysis.outsideMacros.length})` : ''}`
              : ''
            const label = `${ub.name} [${userBoundToolLabel(ub.source_tool)}·${USER_BOUND_TYPE_LABELS[ub.bound_type]}]${pctPart}`
            ctx.save()
            ctx.font = '700 10.5px ui-monospace, SFMono-Regular, Menlo, monospace'
            const tw = ctx.measureText(label).width
            const lx = Math.max(4, Math.min(stageSize.w - tw - 16, sxOf(bx0)))
            const rawTopY = syOf(by1) - 22
            const ly = rawTopY >= 4 ? rawTopY : Math.min(stageSize.h - 22, syOf(by1) + 4)
            const pillW = tw + 12
            const pillH = 18
            ctx.fillStyle = isDarkTheme ? 'rgba(15, 23, 42, 0.90)' : 'rgba(255, 255, 255, 0.94)'
            ctx.strokeStyle = analysis?.status === 'fail' ? '#dc2626' : color
            ctx.lineWidth = 1.4
            ctx.beginPath()
            ctx.roundRect(lx, ly, pillW, pillH, 4)
            ctx.fill()
            ctx.stroke()
            ctx.fillStyle = analysis?.status === 'fail' ? (isDarkTheme ? '#fca5a5' : '#b91c1c') : (isDarkTheme ? '#f8fafc' : '#0f172a')
            ctx.textBaseline = 'middle'
            ctx.fillText(label, lx + 6, ly + pillH * 0.5 + 0.5)
            ctx.restore()
          }
        }
        ctx.restore()
      }

      // Draw crisp direct-on-core Instance / Group labels on top of captured cell view
      if (cellLabelLayout.items.length > 0) {
        ctx.save()
        ctx.scale(scale, scale)
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.textBaseline = 'middle'
        for (const it of cellLabelLayout.items) {
          const grpOrder = groupFlowOverlay.segments.length > 0 || it.isNumOnly ? groupOrderByKey.get(it.key) : undefined
          ctx.save()
          ctx.globalAlpha = it.dimmed ? 0.25 : 1
          if (it.hasManualOffset && Math.hypot(it.px + it.pillW * 0.5 - it.rawAx, it.py + it.pillH * 0.5 - it.rawAy) > 12) {
            ctx.save()
            ctx.strokeStyle = it.layer.color
            ctx.globalAlpha *= 0.45
            ctx.lineWidth = 1.2
            ctx.setLineDash([3, 3])
            ctx.beginPath()
            ctx.moveTo(it.rawAx, it.rawAy)
            ctx.lineTo(it.px + it.pillW * 0.5, it.py + it.pillH * 0.5)
            ctx.stroke()
            ctx.setLineDash([])
            ctx.beginPath()
            ctx.arc(it.rawAx, it.rawAy, 3, 0, Math.PI * 2)
            ctx.fillStyle = it.layer.color
            ctx.fill()
            ctx.restore()
          }
          if (it.isNumOnly && grpOrder) {
            const cx = it.px + it.pillW / 2
            const cy = it.py + it.pillH / 2
            ctx.beginPath()
            ctx.arc(cx, cy, 10.5, 0, Math.PI * 2)
            ctx.fillStyle = it.layer.color
            ctx.fill()
            ctx.lineWidth = it.focused ? 2.4 : 1.8
            ctx.strokeStyle = '#ffffff'
            ctx.stroke()
            ctx.fillStyle = '#ffffff'
            ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace'
            ctx.textAlign = 'center'
            ctx.fillText(String(grpOrder), cx, cy + 0.5)
            ctx.textAlign = 'left'
            ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
            ctx.restore()
            continue
          }
          const pillH = it.pillH
          const textW = ctx.measureText(it.label).width
          const leftPad = grpOrder ? 23 : 16
          const pillW = Math.min(it.focused ? 260 : 176, Math.max(46, textW + leftPad + 10))
          if (it.compact) {
            ctx.beginPath()
            ctx.arc(it.rawAx, it.rawAy, 3.5, 0, Math.PI * 2)
            ctx.fillStyle = it.layer.color
            ctx.fill()
            ctx.lineWidth = 1.5
            ctx.strokeStyle = '#ffffff'
            ctx.stroke()
          }
          ctx.fillStyle = 'rgba(255,255,255,0.94)'
          ctx.strokeStyle = it.focused ? it.layer.color : '#cbd5e1'
          ctx.lineWidth = it.focused ? 1.5 : 1
          ctx.beginPath()
          if (typeof ctx.roundRect === 'function') ctx.roundRect(it.px, it.py, pillW, pillH, 4)
          else ctx.rect(it.px, it.py, pillW, pillH)
          ctx.fill()
          ctx.stroke()
          ctx.fillStyle = it.layer.color
          ctx.fillRect(it.px, it.py, 3, pillH)
          if (grpOrder) {
            ctx.beginPath()
            ctx.arc(it.px + 12, it.py + pillH / 2, 6.5, 0, Math.PI * 2)
            ctx.fill()
            ctx.fillStyle = '#ffffff'
            ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace'
            ctx.textAlign = 'center'
            ctx.fillText(String(grpOrder), it.px + 12, it.py + pillH / 2 + 0.5)
            ctx.textAlign = 'left'
            ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
          } else {
            ctx.beginPath()
            ctx.arc(it.px + 9, it.py + pillH / 2, 3, 0, Math.PI * 2)
            ctx.fill()
          }
          ctx.fillStyle = '#0f172a'
          ctx.fillText(it.label, it.px + leftPad, it.py + pillH / 2 + 0.5, pillW - leftPad - 6)
          ctx.restore()
        }
        ctx.restore()
      }

      // Draw ordered colored group Data Path curved arrows cleanly between pill boundaries
      if (groupFlowOverlay.segments.length > 0) {
        ctx.save()
        ctx.scale(scale, scale)
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        for (const seg of groupFlowOverlay.segments) {
          ctx.save()
          ctx.globalAlpha = seg.dimmed ? 0.22 : 1
          ctx.strokeStyle = 'rgba(255,255,255,0.92)'
          ctx.lineWidth = 5.5
          ctx.beginPath()
          ctx.moveTo(seg.x1, seg.y1)
          ctx.quadraticCurveTo(seg.qx, seg.qy, seg.x2, seg.y2)
          ctx.stroke()

          ctx.strokeStyle = '#0f172a'
          ctx.lineWidth = 2.4
          ctx.beginPath()
          ctx.moveTo(seg.x1, seg.y1)
          ctx.quadraticCurveTo(seg.qx, seg.qy, seg.x2, seg.y2)
          ctx.stroke()

          ctx.translate(seg.mx, seg.my)
          ctx.rotate((seg.angleDeg * Math.PI) / 180)
          ctx.beginPath()
          ctx.moveTo(-8, -5.5)
          ctx.lineTo(5, 0)
          ctx.lineTo(-8, 5.5)
          ctx.lineTo(-5, 0)
          ctx.closePath()
          ctx.strokeStyle = 'rgba(255,255,255,0.95)'
          ctx.lineWidth = 2.2
          ctx.stroke()
          ctx.fillStyle = '#0f172a'
          ctx.fill()
          ctx.restore()
        }
        for (const nd of groupFlowOverlay.nodes) {
          if (nd.hasPill) continue
          ctx.save()
          ctx.globalAlpha = nd.dimmed ? 0.25 : 1
          ctx.beginPath()
          ctx.arc(nd.sx, nd.sy, 4.2, 0, Math.PI * 2)
          ctx.fillStyle = nd.color
          ctx.fill()
          ctx.lineWidth = 1.8
          ctx.strokeStyle = '#ffffff'
          ctx.stroke()
          ctx.restore()
        }
        ctx.restore()
      }

      // Draw clean color legend strip at bottom when Instance coloring or CTS overlay is active
      if (footerH > 0) {
        ctx.save()
        const footerBg = cs.getPropertyValue('--surface').trim() || (isDarkTheme ? '#172437' : '#ffffff')
        const footerLine = cs.getPropertyValue('--line').trim() || (isDarkTheme ? '#334861' : '#e2e8f0')
        const footerInk = cs.getPropertyValue('--ink').trim() || (isDarkTheme ? '#e7effb' : '#0f172a')
        const footerText = cs.getPropertyValue('--text-secondary').trim() || (isDarkTheme ? '#bdcce2' : '#334155')
        const footerMuted = cs.getPropertyValue('--text-muted').trim() || (isDarkTheme ? '#a3b6d0' : '#64748b')
        ctx.fillStyle = footerBg
        ctx.fillRect(0, stageOutH, outW, footerH)
        ctx.fillStyle = footerLine
        ctx.fillRect(0, stageOutH, outW, 1)
        ctx.scale(scale, scale)
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.textBaseline = 'middle'
        let cx = 12
        let cy = srcH + 16
        if (moduleLayers.length > 0) {
          const footerEntries: { label: string; color: string }[] = []
          const seenKeys = new Set<string>()
          for (const l of moduleLayers) {
            const fk = moduleLayerFocusKey(l)
            if (seenKeys.has(fk)) continue
            seenKeys.add(fk)
            const ord = groupFlowOverlay.segments.length > 0 ? groupFlowOverlay.orderByKey.get(fk) : undefined
            const rawLabel = l.groupId && l.groupName ? `${ord ? `${ord}. ` : ''}${l.groupName}` : l.path
            const label = rawLabel.length > 26 ? `…${rawLabel.slice(-24)}` : rawLabel
            footerEntries.push({ label, color: l.color })
          }
          const maxPerRow = Math.min(footerEntries.length, 12)
          for (let i = 0; i < maxPerRow; i++) {
            const { label, color } = footerEntries[i]
            const itemW = ctx.measureText(label).width + 24
            if (cx + itemW > srcW - 12) {
              cx = 12
              cy += 22
              if (cy > srcH + footerH / scale - 6) break
            }
            ctx.fillStyle = color
            ctx.fillRect(cx, cy - 4, 8, 8)
            ctx.fillStyle = footerText
            ctx.fillText(label, cx + 12, cy)
            cx += itemW + 8
          }
        } else if (hasBistFooter) {
          const maxPerRow = Math.min(bistVisualGroups.length, 12)
          for (let i = 0; i < maxPerRow; i++) {
            const bg = bistVisualGroups[i]
            const rawLabel = bg.bist.bist_group
            const label = rawLabel.length > 26 ? `${rawLabel.slice(0, 24)}…` : rawLabel
            const itemW = ctx.measureText(label).width + 24
            if (cx + itemW > srcW - 12) {
              cx = 12
              cy += 22
              if (cy > srcH + footerH / scale - 6) break
            }
            ctx.fillStyle = bg.color
            ctx.fillRect(cx, cy - 4, 8, 8)
            ctx.fillStyle = footerText
            ctx.fillText(label, cx + 12, cy)
            cx += itemW + 8
          }
        } else if (ctsPackStore && ctsView?.enabled) {
          const maxD = Math.min(8, ctsPackStore.index.totals.max_depth)
          const modeLabel = ctsView.colorBy === 'depth' ? 'CTS Depth:'
            : ctsView.colorBy === 'latency' ? 'CTS Latency (Early→Late):'
            : ctsView.colorBy === 'skew' ? 'CTS Skew (-Early / 0 / +Late):'
            : ctsView.colorBy === 'bound' ? 'CTS Bound:'
            : ctsView.colorBy === 'clock' ? 'CTS Clock:'
            : 'CTS Slew:'
          ctx.fillStyle = footerInk
          ctx.fillText(modeLabel, cx, cy)
          cx += ctx.measureText(modeLabel).width + 10
          if (ctsView.colorBy === 'depth') {
            for (let d = 0; d <= maxD; d++) {
              ctx.fillStyle = depthColorHex(d, isDarkTheme)
              ctx.fillRect(cx, cy - 4, 9, 9)
              ctx.fillStyle = footerText
              const t = `L${d}`
              ctx.fillText(t, cx + 12, cy)
              cx += ctx.measureText(t).width + 20
            }
          } else if (ctsView.colorBy === 'bound') {
            ctx.fillStyle = isDarkTheme ? '#60a5fa' : '#2563eb'; ctx.fillRect(cx, cy - 4, 9, 9); ctx.fillStyle = footerText; ctx.fillText('Bound 정상', cx + 12, cy); cx += 88
            ctx.fillStyle = isDarkTheme ? '#f87171' : '#dc2626'; ctx.fillRect(cx, cy - 4, 9, 9); ctx.fillStyle = footerText; ctx.fillText('Bound 이탈', cx + 12, cy); cx += 88
          } else if (ctsView.colorBy === 'clock') {
            for (const ck of ctsPackStore.index.clocks.slice(0, 6)) {
              ctx.fillStyle = clockColorHex(ck.id, isDarkTheme); ctx.fillRect(cx, cy - 4, 9, 9); ctx.fillStyle = footerText; ctx.fillText(ck.name, cx + 12, cy)
              cx += ctx.measureText(ck.name).width + 22
            }
          } else {
            const grad = ctx.createLinearGradient(cx, 0, cx + 130, 0)
            grad.addColorStop(0, isDarkTheme ? '#60a5fa' : '#1d4ed8')
            grad.addColorStop(0.5, isDarkTheme ? '#4ade80' : '#16a34a')
            grad.addColorStop(1, isDarkTheme ? '#f87171' : '#dc2626')
            ctx.fillStyle = grad
            ctx.fillRect(cx, cy - 4, 130, 8)
            cx += 140
          }
          if (ctsView.showTrunkRoutes || ctsView.showLeafRoutes) {
            ctx.fillStyle = footerMuted
            ctx.fillText(`| Route: ${ctsView.routeColorBy === 'metal' ? ctsPackStore.index.metal_layers.join('/') : ctsView.routeColorBy}`, cx + 4, cy)
          }
        } else if (routingHeatmapResult) {
          const lay = routingHeatmapResult.layer
          const labelText = `Routing Density [${lay.name}] (${routingHeatmapResult.cols}×${routingHeatmapResult.rows} · ${routingHeatmapResult.binUmW.toFixed(1)}×${routingHeatmapResult.binUmH.toFixed(1)}µm):`
          ctx.fillStyle = footerInk
          ctx.fillText(labelText, cx, cy)
          cx += ctx.measureText(labelText).width + 10
          const grad = ctx.createLinearGradient(cx, 0, cx + 140, 0)
          grad.addColorStop(0, '#1d4ed8')
          grad.addColorStop(0.25, '#06b6d4')
          grad.addColorStop(0.5, '#10b981')
          grad.addColorStop(0.72, '#facc15')
          grad.addColorStop(0.88, '#f97316')
          grad.addColorStop(0.96, '#dc2626')
          grad.addColorStop(1, '#c026d3')
          ctx.fillStyle = grad
          ctx.fillRect(cx, cy - 4, 140, 8)
          cx += 148
          ctx.fillStyle = footerMuted
          ctx.fillText(`최대 ${lay.peak_pct}% · 평균 ${lay.mean_pct}% · P95 ${lay.p95_pct}%`, cx + 4, cy)
        } else if (densityMapResult) {
          const meta = DENSITY_MAP_META[densityMapResult.mode]
          const drv = densityMapResult.driveBreakdown
          const drvMeta = drv ? DRIVE_FOCUS_META[drv.focusBucket] : null
          const srcTag = densityMapResult.source === 'csv_hierarchy' ? ' · CSV 계층' : ''
          const vt = densityMapResult.vtBreakdown
          const basisTag = vt
            ? (vt.splitLlp ? (vt.focusClass !== 'all' ? ` · ${VT_DETAIL_CLASS_MAP[vt.focusClass].label} · Std-cell` : ' · LLP 구분 · Std-cell') : ' · Std-cell 기준')
            : drv
              ? ' · Std-cell 기준'
              : ''
          const titleShort = drvMeta ? drvMeta.shortLabel : meta.shortLabel
          const labelText = `${titleShort} (${Math.round(densityMapResult.binUmW)}×${Math.round(densityMapResult.binUmH)}µm${basisTag}${srcTag}):`
          ctx.fillStyle = footerInk
          ctx.fillText(labelText, cx, cy)
          cx += ctx.measureText(labelText).width + 10
          const grad = ctx.createLinearGradient(cx, 0, cx + 140, 0)
          const gradStops = vtLegendSpec ? vtLegendSpec.stops : (drvMeta ? drvMeta.stops : meta.stops)
          for (const [stop, r, gCol, b] of gradStops) {
            grad.addColorStop(stop, `rgb(${r},${gCol},${b})`)
          }
          ctx.fillStyle = grad
          ctx.fillRect(cx, cy - 4, 140, 8)
          cx += 148
          ctx.fillStyle = footerMuted
          const summaryText = vt
            ? (vt.splitLlp && vt.focusClass !== 'all' && !isVtLvtFocus(vt.focusClass)
                ? `${VT_DETAIL_CLASS_MAP[vt.focusClass].label} 최대 ${vt.focusPeakPct}% · 평균 ${vt.focusMeanPct}%`
                : vt.splitLlp
                  ? `목표 ${formatVtPct(vt.targetLvtPct)}% · 초과 ${vt.overBins} · 근접 ${vt.nearBins} · L ${vt.meanLvtRegPct}+${vt.meanLvtLlpPct}% · R ${vt.meanRvtRegPct}+${vt.meanRvtLlpPct}% · H ${vt.meanHvtRegPct}+${vt.meanHvtLlpPct}%`
                  : `목표 ${formatVtPct(vt.targetLvtPct)}% · 초과 ${vt.overBins} · 근접 ${vt.nearBins} · LVT 최대 ${densityMapResult.peakPct}% · 평균 L${vt.meanLvtPct}%/R${vt.meanRvtPct}%/H${vt.meanHvtPct}%`)
            : drv && drvMeta
              ? `${drvMeta.peakLabel} ${densityMapResult.peakPct}% · 평균 Sub1x ${drv.meanSub1xPct}% / D1~3 ${drv.meanD1d3Pct}% / D4+ ${drv.meanD4PlusPct}%`
              : `최대 ${densityMapResult.peakPct}% · 평균 ${densityMapResult.meanPct}%`
          ctx.fillText(summaryText, cx + 4, cy)
        }
        ctx.restore()
      }

      let dataUrl = out.toDataURL('image/png')
      let b64 = dataUrl.split(',', 2)[1] || ''
      let byteLength = Math.floor((b64.length * 3) / 4)
      if (byteLength > 4 * 1024 * 1024) {
        const shrink = document.createElement('canvas')
        shrink.width = Math.max(1, Math.round(out.width * 0.72))
        shrink.height = Math.max(1, Math.round(out.height * 0.72))
        const sctx = shrink.getContext('2d')
        if (sctx) {
          sctx.drawImage(out, 0, 0, shrink.width, shrink.height)
          dataUrl = shrink.toDataURL('image/png')
          b64 = dataUrl.split(',', 2)[1] || ''
          byteLength = Math.floor((b64.length * 3) / 4)
        }
      }
      const modeDesc = moduleLayers.length > 0
        ? `셀 뷰 · Instance ${moduleLayers.length}개 색칠 (${Math.round(view.zoom * 100)}%)`
        : densityMapResult
          ? `${densityMapResult.driveBreakdown ? DRIVE_FOCUS_META[densityMapResult.driveBreakdown.focusBucket].shortLabel : DENSITY_MAP_META[densityMapResult.mode].shortLabel} (${Math.round(view.zoom * 100)}%)`
          : `${colorBy === 'bist' ? 'BIST' : '기본 배치'} (${Math.round(view.zoom * 100)}%)`
      return {
        id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        filename: opts?.filename || `fp_live_view_${Date.now().toString(36)}.png`,
        caption: opts?.caption || `${scene.design_name} ${scene.fp_ver} — ${modeDesc}`,
        mime_type: 'image/png',
        content_base64: b64,
        data_url: dataUrl,
        byte_length: byteLength,
        checklist_item_id: opts?.checklistItemId ?? null,
        captured_at: new Date().toLocaleTimeString('ko-KR', { hour12: false }),
      }
  }

  const canvasAuxRef = useRef({
    vtFilterMode,
    effectiveTargetLvtPct,
    targetLvtPct: targetLvtPct ?? null,
    routingLayerId,
    routingMinPct,
    modLegendOpen,
    ctsLegendOpen,
    ptPanelOpen,
    ptShowWaypoints,
    ptPathsCount: ptPaths.length,
    resolvedPtPaths,
    visiblePtPaths,
    dw,
    dh,
    baseW,
    baseH,
    centerX,
    centerY,
    rulerAutoChop,
    rulerChannelsOnly,
    moduleLayers,
    onToggleModuleLayer,
  })
  canvasAuxRef.current = {
    vtFilterMode,
    effectiveTargetLvtPct,
    targetLvtPct: targetLvtPct ?? null,
    routingLayerId,
    routingMinPct,
    modLegendOpen,
    ctsLegendOpen,
    ptPanelOpen,
    ptShowWaypoints,
    ptPathsCount: ptPaths.length,
    resolvedPtPaths,
    visiblePtPaths,
    dw,
    dh,
    baseW,
    baseH,
    centerX,
    centerY,
    rulerAutoChop,
    rulerChannelsOnly,
    moduleLayers,
    onToggleModuleLayer,
  }

  useEffect(() => {
    if (!canvasHandleRef) return
    canvasHandleRef.current = {
      capture: opts => captureFnRef.current(opts),
      getViewState: () => ({
        ...currentViewStateRef.current,
        layers: { ...currentViewStateRef.current.layers },
        groupPillOffsets: normalizeOffsetMap(currentViewStateRef.current.groupPillOffsets),
        groupFlowArcOffsets: normalizeOffsetMap(currentViewStateRef.current.groupFlowArcOffsets),
      }),
      getStageSize: () => ({ w: stageSizeRef.current.w, h: stageSizeRef.current.h }),
      getRulers: () => rulersRef.current.map(r => ({ ...r })),
      applyViewState: next => {
        stopArrowPan()
        if (viewSyncTimerRef.current !== null) {
          window.clearTimeout(viewSyncTimerRef.current)
          viewSyncTimerRef.current = null
        }
        const gen = ++applyGenRef.current
        suppressViewSyncRef.current = true
        const nextLayers = next.layers ? { ...DEFAULT_CANVAS_LAYERS, ...next.layers } : currentViewStateRef.current.layers
        const nextDensityMap: DensityMapMode = next.densityMap !== undefined
          ? normalizeDensityMapMode(next.densityMap)
          : (next.layers ? (next.layers.density ? 'cell_fc' : 'off') : normalizeDensityMapMode(currentViewStateRef.current.densityMap))
        const nextZoom = next.zoom ?? currentViewStateRef.current.zoom
        const nextPanX = next.panX ?? currentViewStateRef.current.panX
        const nextPanY = next.panY ?? currentViewStateRef.current.panY
        const nextCellOpacity = next.cellOpacity ?? currentViewStateRef.current.cellOpacity
        const nextCellBlurStrength = next.cellBlurStrength ?? currentViewStateRef.current.cellBlurStrength
        const nextCellLabelMode = next.cellLabelMode ?? currentViewStateRef.current.cellLabelMode
        const nextPillOffsets = next.groupPillOffsets !== undefined
          ? normalizeOffsetMap(next.groupPillOffsets)
          : normalizeOffsetMap(currentViewStateRef.current.groupPillOffsets)
        const nextArcOffsets = next.groupFlowArcOffsets !== undefined
          ? normalizeOffsetMap(next.groupFlowArcOffsets)
          : normalizeOffsetMap(currentViewStateRef.current.groupFlowArcOffsets)

        currentViewStateRef.current = {
          layers: { ...nextLayers },
          densityMap: nextDensityMap,
          zoom: nextZoom,
          panX: nextPanX,
          panY: nextPanY,
          cellOpacity: nextCellOpacity,
          cellBlurStrength: nextCellBlurStrength,
          cellLabelMode: nextCellLabelMode,
          groupPillOffsets: nextPillOffsets,
          groupFlowArcOffsets: nextArcOffsets,
        }

        if (next.layers) setLayers(nextLayers)
        if (next.densityMap !== undefined || next.layers) setDensityMap(nextDensityMap)
        if (next.zoom !== undefined || next.panX !== undefined || next.panY !== undefined) {
          setView(prev => ({
            zoom: next.zoom ?? prev.zoom,
            panX: next.panX ?? prev.panX,
            panY: next.panY ?? prev.panY,
          }))
        }
        if (next.cellOpacity !== undefined) setCellOpacity(next.cellOpacity)
        if (next.cellBlurStrength !== undefined) setCellBlurStrength(next.cellBlurStrength)
        if (next.cellLabelMode !== undefined) setCellLabelMode(next.cellLabelMode)
        if (next.groupPillOffsets !== undefined) setGroupPillOffsets(nextPillOffsets)
        if (next.groupFlowArcOffsets !== undefined) setGroupFlowArcOffsets(nextArcOffsets)
        setHoveredName('')
        setHoveredPinId(null)
        setHoveredModule('')
        releaseViewSyncSuppression(gen)
      },
      setCamera: next => {
        const cur = currentViewStateRef.current
        if (
          Math.abs(cur.zoom - next.zoom) < 1e-4 &&
          Math.abs(cur.panX - next.panX) < 1e-3 &&
          Math.abs(cur.panY - next.panY) < 1e-3
        ) {
          return
        }
        suppressCameraBroadcastRef.current = true
        currentViewStateRef.current = {
          ...cur,
          zoom: next.zoom,
          panX: next.panX,
          panY: next.panY,
        }
        setView({ zoom: next.zoom, panX: next.panX, panY: next.panY })
      },
      focusPoint: (xUm, yUm, minZoom = 1.6) => {
        setView(prev => ({
          zoom: Math.max(prev.zoom, minZoom),
          panX: xUm - centerX,
          panY: -yUm - centerY,
        }))
      },
      focusBbox: (bbox, paddingRatio = 0.28) => {
        const aux = canvasAuxRef.current
        const [bx0, by0, bx1, by1] = bbox
        const minX = Math.min(bx0, bx1)
        const maxX = Math.max(bx0, bx1)
        const minY = Math.min(by0, by1)
        const maxY = Math.max(by0, by1)
        const spanX = Math.max(maxX - minX, Math.min(aux.dw, aux.dh) * 0.06)
        const spanY = Math.max(maxY - minY, Math.min(aux.dw, aux.dh) * 0.06)
        const pad = Math.max(0.05, Math.min(1, paddingRatio))
        const padX = Math.max(12, spanX * pad)
        const padY = Math.max(12, spanY * pad)
        const targetW = spanX + padX * 2
        const targetH = spanY + padY * 2
        const nextZoom = Math.min(MAX_ZOOM, Math.max(1, Math.min(aux.baseW / targetW, aux.baseH / targetH)))
        const midX = (minX + maxX) * 0.5
        const midY = (minY + maxY) * 0.5
        stopArrowPan()
        setView({
          zoom: Number(nextZoom.toFixed(4)),
          panX: midX - aux.centerX,
          panY: -midY - aux.centerY,
        })
      },
      fitToDie: () => {
        stopArrowPan()
        setView({ zoom: 1, panX: 0, panY: 0 })
      },
      setHeatmapOptions: opts => {
        if (opts.vtMinLvtPct !== undefined) {
          const clamped = Math.max(0, Math.min(100, Math.round(opts.vtMinLvtPct)))
          if (clamped <= 0) {
            setVtFilterMode('all')
            const saved = canvasAuxRef.current.targetLvtPct
            setVtTargetDraft(saved != null ? formatVtPct(saved) : '')
          } else {
            setVtTargetDraft(formatVtPct(Math.max(0.1, clamped)))
            setVtFilterMode('over')
          }
        }
        if (opts.routingLayerId !== undefined) setRoutingLayerId(opts.routingLayerId)
        if (opts.routingMinPct !== undefined) setRoutingMinPct(Math.max(0, Math.min(150, Math.round(opts.routingMinPct))))
      },
      setFloatingPanels: opts => {
        if (opts.modLegendOpen !== undefined) setModLegendOpen(opts.modLegendOpen)
        if (opts.ctsLegendOpen !== undefined) setCtsLegendOpen(opts.ctsLegendOpen)
        if (opts.ptPanelOpen !== undefined) setPtPanelOpen(opts.ptPanelOpen)
      },
      addRuler: (x1, y1, x2, y2, opts) => {
        const aux = canvasAuxRef.current
        const nextItem: RulerItem = {
          id: makeRulerId(),
          x1,
          y1,
          x2,
          y2,
          manhattan: opts?.manhattan ? 'hv' : undefined,
          autoChop: aux.rulerAutoChop,
          channelsOnly: aux.rulerChannelsOnly,
        }
        commitRulers(prev => [...prev, nextItem])
      },
      setRulers: items => {
        setRulerState({ items: items.map(r => ({ ...r })), undo: [] })
      },
      clearRulers: () => {
        commitRulers(() => [])
        setRulerDraft(null)
      },
      controlPtTiming: cmd => {
        const aux = canvasAuxRef.current
        if (cmd.action === 'open_panel') {
          setPtPanelOpen(true)
          return { ok: true, detail: 'PT 타이밍 패널 열기' }
        }
        if (cmd.action === 'close_panel') {
          setPtPanelOpen(false)
          return { ok: true, detail: 'PT 타이밍 패널 닫기' }
        }
        if (cmd.action === 'toggle_waypoints') {
          setPtShowWaypoints(prev => (cmd.showWaypoints !== undefined ? cmd.showWaypoints : !prev))
          return { ok: true, detail: 'PT 경유지 표시 전환' }
        }
        if (!aux.resolvedPtPaths.length) {
          return { ok: false, detail: '임포트된 PT 타이밍 경로가 없습니다.' }
        }
        if (cmd.action === 'fit_all') {
          fitPtPaths(aux.visiblePtPaths.length ? aux.visiblePtPaths : aux.resolvedPtPaths)
          return { ok: true, detail: `PT 경로 ${aux.visiblePtPaths.length || aux.resolvedPtPaths.length}개 맞춤 확대` }
        }
        const target = cmd.pathId
          ? aux.resolvedPtPaths.find(rp => rp.path.id === cmd.pathId || String(rp.path.index + 1) === cmd.pathId)
          : aux.resolvedPtPaths[0]
        if (!target) {
          return { ok: false, detail: `PT 경로 '${cmd.pathId}'를 찾지 못했습니다.` }
        }
        if (cmd.action === 'select') {
          setSelectedPtPathId(target.path.id)
          setPtPanelOpen(true)
          fitPtPaths([target])
          return { ok: true, detail: `PT 경로 #${target.path.index + 1} 선택 및 확대` }
        }
        if (cmd.action === 'color_hierarchies') {
          const hiers = Array.from(new Set([target.start.hierPath, target.end.hierPath].filter((h): h is string => Boolean(h))))
          if (!hiers.length) return { ok: false, detail: '매칭된 계층이 없습니다.' }
          for (const h of hiers) {
            if (!aux.moduleLayers.some(l => l.path === h)) aux.onToggleModuleLayer(h)
          }
          return { ok: true, detail: `PT 경로 계층 ${hiers.length}개 색칠` }
        }
        return { ok: false, detail: '알 수 없는 PT 동작입니다.' }
      },
      getCanvasAuxState: () => {
        const aux = canvasAuxRef.current
        const effTarget = aux.effectiveTargetLvtPct ?? DEFAULT_VT_TARGET_LVT_PCT
        const vtMinLvtPct = aux.vtFilterMode === 'over'
          ? Math.round(effTarget)
          : aux.vtFilterMode === 'near'
            ? Math.round(effTarget * 0.8)
            : 0
        return {
          vtMinLvtPct,
          routingLayerId: aux.routingLayerId,
          routingMinPct: aux.routingMinPct,
          modLegendOpen: aux.modLegendOpen,
          ctsLegendOpen: aux.ctsLegendOpen,
          ptPanelOpen: aux.ptPanelOpen,
          ptShowWaypoints: aux.ptShowWaypoints,
          ptPathCount: aux.ptPathsCount,
          rulerCount: rulersRef.current.length,
        }
      },
    }
    return () => { canvasHandleRef.current = null }
  }, [canvasHandleRef, centerX, centerY])

  useEffect(() => {
    return () => {
      cellRendererRef.current?.dispose()
      cellRendererRef.current = null
      ctsRendererRef.current?.dispose()
      ctsRendererRef.current = null
    }
  }, [])

  const ctsActive = Boolean(ctsPackStore && ctsView?.enabled)
  const ctsBoundByName = useMemo(
    () => (ctsPackStore ? new Map(ctsPackStore.index.bounds.map(b => [b.name, b])) : null),
    [ctsPackStore],
  )
  const preparedRegions = useMemo(
    () => scene.regions.map((reg, idx) => {
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      const pts: string[] = new Array(reg.points.length)
      for (let i = 0; i < reg.points.length; i++) {
        const [pxu, pyu] = reg.points[i]
        if (pxu < minX) minX = pxu
        if (pxu > maxX) maxX = pxu
        if (pyu < minY) minY = pyu
        if (pyu > maxY) maxY = pyu
        pts[i] = `${pxu},${-pyu}`
      }
      return { reg, idx, pointsStr: pts.join(' '), minX, maxX, minY, maxY }
    }),
    [scene.regions],
  )

  const ctsSubtreeNodeIds = useMemo(
    () => (ctsPackStore && ctsView?.selectedNodeId !== null && ctsView?.selectedNodeId !== undefined
      ? ctsPackStore.collectSubtreeNodeIds(ctsView.selectedNodeId)
      : null),
    [ctsPackStore, ctsView?.selectedNodeId],
  )

  const ctsMacroSinkBindings = useMemo(() => {
    const indexed: { macroInst: string; ms: CtsMacroSink; sinkIdx: number | null }[] = []
    const spatial: { macroInst: string; sinkIdx: number }[] = []
    if (!ctsPackStore || sandbox.effectiveMacros.length === 0) return { indexed, spatial }

    const normName = (raw: string) => raw.replace(/\\/g, '').trim().replace(/^\/+/, '')
    const exactMap = new Map<string, string>()
    const normMap = new Map<string, string>()
    const shortCounts = new Map<string, number>()
    const shortMap = new Map<string, string>()

    type HardMacroGeom = {
      inst: string
      x0: number
      y0: number
      x1: number
      y1: number
      poly: [number, number][] | null
    }
    const hardGeoms: HardMacroGeom[] = []
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity

    for (const m of sandbox.effectiveMacros) {
      exactMap.set(m.inst_name, m.inst_name)
      const nm = normName(m.inst_name)
      normMap.set(nm, m.inst_name)
      const sh = nm.split('/').pop() || nm
      shortCounts.set(sh, (shortCounts.get(sh) || 0) + 1)
      shortMap.set(sh, m.inst_name)

      if (m.kind !== 'subblock') {
        const [ow, oh] = orientedSize(m.width, m.height, m.orient)
        const poly = m.polygon && m.polygon.length >= 3 ? macroWorldPolygon(m) : null
        let gx0 = m.llx, gy0 = m.lly, gx1 = m.llx + ow, gy1 = m.lly + oh
        if (poly) {
          gx0 = Infinity; gy0 = Infinity; gx1 = -Infinity; gy1 = -Infinity
          for (const [pxu, pyu] of poly) {
            if (pxu < gx0) gx0 = pxu
            if (pyu < gy0) gy0 = pyu
            if (pxu > gx1) gx1 = pxu
            if (pyu > gy1) gy1 = pyu
          }
        }
        hardGeoms.push({ inst: m.inst_name, x0: gx0, y0: gy0, x1: gx1, y1: gy1, poly })
        if (gx0 < minX) minX = gx0
        if (gy0 < minY) minY = gy0
        if (gx1 > maxX) maxX = gx1
        if (gy1 > maxY) maxY = gy1
      }
    }

    const GRID = 32
    const spanX = Math.max(1, maxX - minX)
    const spanY = Math.max(1, maxY - minY)
    const buckets = new Map<number, number[]>()
    for (let gi = 0; gi < hardGeoms.length; gi++) {
      const g = hardGeoms[gi]
      const pad = 2.0
      const bx0 = Math.max(0, Math.min(GRID - 1, Math.floor(((g.x0 - pad) - minX) / spanX * GRID)))
      const bx1 = Math.max(0, Math.min(GRID - 1, Math.floor(((g.x1 + pad) - minX) / spanX * GRID)))
      const by0 = Math.max(0, Math.min(GRID - 1, Math.floor(((g.y0 - pad) - minY) / spanY * GRID)))
      const by1 = Math.max(0, Math.min(GRID - 1, Math.floor(((g.y1 + pad) - minY) / spanY * GRID)))
      for (let bx = bx0; bx <= bx1; bx++) {
        for (let by = by0; by <= by1; by++) {
          const bk = bx * GRID + by
          let arr = buckets.get(bk)
          if (!arr) { arr = []; buckets.set(bk, arr) }
          arr.push(gi)
        }
      }
    }

    const findHardMacroAt = (pxu: number, pyu: number, margin: number): string | null => {
      if (hardGeoms.length === 0) return null
      if (pxu < minX - margin || pxu > maxX + margin || pyu < minY - margin || pyu > maxY + margin) return null
      const bx = Math.max(0, Math.min(GRID - 1, Math.floor(((pxu - minX) / spanX) * GRID)))
      const by = Math.max(0, Math.min(GRID - 1, Math.floor(((pyu - minY) / spanY) * GRID)))
      const cands = buckets.get(bx * GRID + by)
      if (!cands) return null
      let bestInst: string | null = null
      let bestD2 = Infinity
      for (let ci = 0; ci < cands.length; ci++) {
        const g = hardGeoms[cands[ci]]
        if (margin <= 0) {
          const eps = Math.min(0.05, (g.x1 - g.x0) * 0.01, (g.y1 - g.y0) * 0.01)
          if (pxu <= g.x0 + eps || pxu >= g.x1 - eps || pyu <= g.y0 + eps || pyu >= g.y1 - eps) continue
          if (g.poly && !pointInPolygon(pxu, pyu, g.poly, false, 0.02)) continue
          return g.inst
        }
        if (pxu < g.x0 - margin || pxu > g.x1 + margin || pyu < g.y0 - margin || pyu > g.y1 + margin) continue
        const dx = pxu >= g.x0 && pxu <= g.x1 ? 0 : Math.min(Math.abs(pxu - g.x0), Math.abs(pxu - g.x1))
        const dy = pyu >= g.y0 && pyu <= g.y1 ? 0 : Math.min(Math.abs(pyu - g.y0), Math.abs(pyu - g.y1))
        if (dx === 0 && dy === 0 && g.poly && pointInPolygon(pxu, pyu, g.poly, true, 0.05)) return g.inst
        const d2 = dx * dx + dy * dy
        if (d2 <= margin * margin && d2 < bestD2) {
          bestD2 = d2
          bestInst = g.inst
        }
      }
      return bestInst
    }

    const resolveMacroInst = (rawInst: string, mx: number, my: number): string | null => {
      if (rawInst) {
        const ex = exactMap.get(rawInst)
        if (ex) return ex
        const nm = normName(rawInst)
        const nr = normMap.get(nm)
        if (nr) return nr
        const slash = nm.lastIndexOf('/')
        if (slash > 0) {
          const parentNr = normMap.get(nm.slice(0, slash))
          if (parentNr) return parentNr
        }
        const sh = nm.split('/').pop() || nm
        if (shortCounts.get(sh) === 1) return shortMap.get(sh) || null
        if (slash > 0) {
          const pSh = nm.slice(0, slash).split('/').pop() || ''
          if (pSh && shortCounts.get(pSh) === 1) return shortMap.get(pSh) || null
        }
      }
      return findHardMacroAt(mx, my, 2.0)
    }

    const sinkIdxByMacroSink = new Map<CtsMacroSink, number>()
    const boundSinkIdxSet = new Set<number>()
    for (const [sIdx, msObj] of ctsPackStore.macroSinkBySinkIdx.entries()) {
      if (!sinkIdxByMacroSink.has(msObj)) sinkIdxByMacroSink.set(msObj, sIdx)
      boundSinkIdxSet.add(sIdx)
    }

    for (const ms of ctsPackStore.index.macro_sinks) {
      const targetInst = resolveMacroInst(ms.macro_inst, ms.x, ms.y)
      if (targetInst) {
        indexed.push({ macroInst: targetInst, ms, sinkIdx: sinkIdxByMacroSink.get(ms) ?? null })
      }
    }

    // Also recover SRAM / Hard Macro sinks stored in SoA `sinks` without a matching `index.macro_sinks` row
    // (covers legacy packs or dumps where `is_macro` was unset or `macro_inst` was omitted).
    if (hardGeoms.length > 0 && ctsPackStore.sinks.count > 0) {
      const s = ctsPackStore.sinks
      for (let i = 0; i < s.count; i++) {
        if (boundSinkIdxSet.has(i)) continue
        const isMacFlag = (s.flags[i] & CTS_SINK_FLAG_MACRO_CLK) !== 0
        const hitInst = findHardMacroAt(s.xUm[i], s.yUm[i], isMacFlag ? 2.0 : 0.0)
        if (hitInst) {
          spatial.push({ macroInst: hitInst, sinkIdx: i })
        }
      }
    }

    return { indexed, spatial }
  }, [ctsPackStore, sandbox.effectiveMacros])

  const ctsMacroOutlineMap = useMemo(() => {
    const out = new Map<string, { color: string; isSelected: boolean; isSibling: boolean; dimmed: boolean; primarySinkIdx: number | null; outOfBound: boolean }>()
    if (!ctsPackStore || !ctsView?.enabled || !ctsView.showMacroSinks) return out
    const activeClockIds = ctsPackStore.resolveActiveClockIds(ctsView)
    const selSinkIdx = ctsView.selectedSinkIdx
    const selSinkParent = selSinkIdx !== null && selSinkIdx >= 0 && selSinkIdx < ctsPackStore.sinks.count
      ? ctsPackStore.sinks.parentNodeId[selSinkIdx]
      : null

    const upsert = (
      macroInst: string,
      color: string,
      sinkIdx: number | null,
      parentNodeId: number,
      outOfBound: boolean,
    ) => {
      const isSel = selSinkIdx !== null && sinkIdx !== null && sinkIdx === selSinkIdx
      const isSib = selSinkParent !== null && parentNodeId === selSinkParent
      const dimmed = selSinkIdx !== null && !isSel && !isSib
      const prev = out.get(macroInst)
      if (!prev) {
        out.set(macroInst, { color, isSelected: isSel, isSibling: isSib, dimmed, primarySinkIdx: sinkIdx, outOfBound })
        return
      }
      const nextSel = prev.isSelected || isSel
      const nextSib = prev.isSibling || isSib
      const nextDim = selSinkIdx !== null && !nextSel && !nextSib
      const promoteColor = isSel || (!prev.isSelected && outOfBound && !prev.outOfBound)
      out.set(macroInst, {
        color: promoteColor ? color : prev.color,
        isSelected: nextSel,
        isSibling: nextSib,
        dimmed: nextDim,
        primarySinkIdx: isSel ? sinkIdx : (prev.primarySinkIdx ?? sinkIdx),
        outOfBound: prev.outOfBound || outOfBound,
      })
    }

    for (const { macroInst, ms, sinkIdx } of ctsMacroSinkBindings.indexed) {
      if (activeClockIds !== null && !activeClockIds.has(ms.clock_id)) continue
      if (ctsView.selectedDepth !== null && ms.depth !== ctsView.selectedDepth) continue
      if (ctsView.selectedBoundId !== null && ms.bound_id !== ctsView.selectedBoundId) continue
      if (ctsSubtreeNodeIds && ctsSubtreeNodeIds.size > 0 && !ctsSubtreeNodeIds.has(ms.parent_node_id)) continue
      if (ctsView.latencyRangePs && ms.arrival_ps !== null && (ms.arrival_ps < ctsView.latencyRangePs[0] || ms.arrival_ps > ctsView.latencyRangePs[1])) continue
      if (ctsView.skewRangePs && ms.skew_ps !== null && (ms.skew_ps < ctsView.skewRangePs[0] || ms.skew_ps > ctsView.skewRangePs[1])) continue
      const color = resolveCtsSinkColorHex(ctsPackStore, ctsView, {
        clockId: ms.clock_id,
        depth: ms.depth,
        arrivalPs: ms.arrival_ps,
        skewPs: ms.skew_ps,
        slewPs: ms.slew_ps,
        boundId: ms.bound_id,
        outOfBound: ms.out_of_bound,
      }, isDarkTheme)
      upsert(macroInst, color, sinkIdx, ms.parent_node_id, ms.out_of_bound)
    }

    const s = ctsPackStore.sinks
    for (const { macroInst, sinkIdx } of ctsMacroSinkBindings.spatial) {
      const cid = s.clockId[sinkIdx]
      if (activeClockIds !== null && !activeClockIds.has(cid)) continue
      const dep = s.depth[sinkIdx]
      if (ctsView.selectedDepth !== null && dep !== ctsView.selectedDepth) continue
      const bid = s.boundId[sinkIdx]
      if (ctsView.selectedBoundId !== null && bid !== ctsView.selectedBoundId) continue
      const pNid = s.parentNodeId[sinkIdx]
      if (ctsSubtreeNodeIds && ctsSubtreeNodeIds.size > 0 && !ctsSubtreeNodeIds.has(pNid)) continue
      const arr = Number.isFinite(s.arrivalPs[sinkIdx]) ? s.arrivalPs[sinkIdx] : null
      const skw = Number.isFinite(s.skewPs[sinkIdx]) ? s.skewPs[sinkIdx] : null
      const slw = s.slewPs[sinkIdx] > 0 ? s.slewPs[sinkIdx] : null
      if (ctsView.latencyRangePs && arr !== null && (arr < ctsView.latencyRangePs[0] || arr > ctsView.latencyRangePs[1])) continue
      if (ctsView.skewRangePs && skw !== null && (skw < ctsView.skewRangePs[0] || skw > ctsView.skewRangePs[1])) continue
      const oob = (s.flags[sinkIdx] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0
      const color = resolveCtsSinkColorHex(ctsPackStore, ctsView, {
        clockId: cid,
        depth: dep,
        arrivalPs: arr,
        skewPs: skw,
        slewPs: slw,
        boundId: bid,
        outOfBound: oob,
      }, isDarkTheme)
      upsert(macroInst, color, sinkIdx, pNid, oob)
    }

    return out
  }, [ctsPackStore, ctsView, ctsSubtreeNodeIds, ctsMacroSinkBindings, isDarkTheme])

  const selectedSinkPath = useMemo(() => {
    if (!ctsPackStore || !ctsView?.enabled || ctsView.selectedSinkIdx === null || ctsView.selectedSinkIdx === undefined) return []
    return ctsPackStore.getSinkPathToRoot(ctsView.selectedSinkIdx)
  }, [ctsPackStore, ctsView?.enabled, ctsView?.selectedSinkIdx])

  const hoveredSinkRec = useMemo(() => {
    if (!ctsPackStore || !ctsView?.enabled || ctsHoveredSinkIdx === null || ctsHoveredSinkIdx === undefined) return null
    return ctsPackStore.getSinkRecord(ctsHoveredSinkIdx)
  }, [ctsPackStore, ctsView?.enabled, ctsHoveredSinkIdx])

  useLayoutEffect(() => {
    const canvas = ctsGlCanvasRef.current
    if (!canvas) return
    if (!ctsPackStore || !ctsView?.enabled) {
      ctsRendererRef.current?.clear()
      return
    }
    if (!ctsRendererRef.current) {
      ctsRendererRef.current = new CtsOverlayRenderer(canvas)
    }
    ctsRendererRef.current.render(ctsPackStore, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      zoom: view.zoom,
      view: ctsView,
      subtreeNodeIds: ctsSubtreeNodeIds,
      hoveredNodeId: ctsHoveredNodeId,
      hoveredSinkIdx: ctsHoveredSinkIdx,
      darkMode: isDarkTheme,
    })
  }, [ctsPackStore, ctsView, ctsSubtreeNodeIds, ctsHoveredNodeId, ctsHoveredSinkIdx, stageSize.w, stageSize.h, vbX, vbY, vbW, vbH, view.zoom, isDarkTheme])

  // WebGL2 EDA std-cell renderer when `cellPackStore` is active
  useLayoutEffect(() => {
    if (!cellPackStore) {
      cellRendererRef.current?.dispose()
      cellRendererRef.current = null
      setCellRenderMode('idle')
      return
    }
    const canvas = cellGlCanvasRef.current
    if (!canvas) return
    if (!cellRendererRef.current) {
      cellRendererRef.current = new CellPlacementRenderer(canvas)
    }
    const cellKindMask =
      cellKindFilter === 'ff' ? 2
      : cellKindFilter === 'lat' ? 4
      : cellKindFilter === 'std' ? 1
      : 7
    const mode = cellRendererRef.current.render(cellPackStore, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      k,
      zoom: view.zoom,
      baseOpacity: cellOpacity,
      blurStrength: cellBlurStrength,
      kindMask: cellKindMask,
      layers: cellHighlightLayers,
      backgroundOutline: !ctsActive && layers.cellOutline && allCellNodeIds.length > 0
        ? {
            nodeIds: allCellNodeIds,
            color: '#64748b',
            opacity: activeFocusModule || activeFocusBist || densityMap !== 'off'
              ? 0.12
              : (cellHighlightLayers.length > 0 || moduleLayers.length > 0 ? 0.16 : 0.30),
          }
        : null,
      onDataReady: () => setCellPackRev(v => v + 1),
    })
    setCellRenderMode(prev => (prev === mode ? prev : mode))
  }, [
    cellPackStore,
    cellPackRev,
    cellKindFilter,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    view.zoom,
    cellOpacity,
    cellBlurStrength,
    cellHighlightLayers,
    ctsActive,
    layers.cellOutline,
    allCellNodeIds,
    activeFocusModule,
    activeFocusBist,
    densityMap,
    moduleLayers.length,
  ])

  // Legacy 102 fallback canvas when `cellPackStore` is absent (pre-103 DB scenes)
  useLayoutEffect(() => {
    if (cellPackStore) return
    const canvas = detailCanvasRef.current
    if (!canvas) return
    drawModuleDetailCanvas(canvas, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      k,
      zoom: view.zoom,
      lod,
      dieBbox: scene.die_bbox,
      diePolygon: scene.die_polygon,
      macros: sandbox.effectiveMacros,
      entries: allLegacyShapes,
      selectedModule,
    })
  }, [
    cellPackStore,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    view.zoom,
    lod,
    scene.die_bbox,
    scene.die_polygon,
    sandbox.effectiveMacros,
    allLegacyShapes,
    selectedModule,
  ])

  const indexedPins = useMemo<IndexedPin[]>(() => {
    if (!scene.pins.length) return []
    return scene.pins
      .map((pin, origIdx) => ({ pin, origIdx, marker: resolvePinMarker(pin.direction) }))
      .sort((a, b) => {
        const sa = PIN_SIDE_ORDER[a.pin.side] ?? 4
        const sb = PIN_SIDE_ORDER[b.pin.side] ?? 4
        if (sa !== sb) return sa - sb
        const vertical = a.pin.side === 'L' || a.pin.side === 'R'
        const pa = vertical ? a.pin.y : a.pin.x
        const pb = vertical ? b.pin.y : b.pin.x
        if (pa !== pb) return pa - pb
        const qa = vertical ? a.pin.x : a.pin.y
        const qb = vertical ? b.pin.x : b.pin.y
        if (qa !== qb) return qa - qb
        const da = PIN_DIR_ORDER[a.marker.label] ?? 4
        const db = PIN_DIR_ORDER[b.marker.label] ?? 4
        if (da !== db) return da - db
        return a.pin.name.localeCompare(b.pin.name) || (a.origIdx - b.origIdx)
      })
      .map((entry, sortedIdx) => ({
        id: sortedIdx,
        pin: entry.pin,
        marker: entry.marker,
      }))
  }, [scene.pins])

  const pinMarkerScale = resolvePinMarkerScale(view.zoom)

  const visiblePins = useMemo<VisiblePinEntry[]>(() => {
    if (!layers.pins || !indexedPins.length) return []
    // World-space dyadic quadtree deduplication:
    // cellUm = 2^floor(log2(k * PIN_DEDUP_CELL_PX)) stays invariant across pans and within each 2× zoom octave,
    // and nests strictly across octaves (floor(x / 2c) === floor(floor(x / c) / 2)) so overlapping ports merge
    // monotonically by (cell, direction) without index-shift flickering or dropping isolated edge clusters.
    const rawCellUm = Math.max(k * PIN_DEDUP_CELL_PX, 1e-4)
    const cellUm = Math.pow(2, Math.floor(Math.log2(rawCellUm)))
    const allowLabels = Boolean(layers.pins && layers.pinLabels)
    const labelStepX = allowLabels ? Math.pow(2, Math.ceil(Math.log2(Math.max(k * 72, 1e-4)))) : 0
    const labelStepY = allowLabels ? Math.pow(2, Math.ceil(Math.log2(Math.max(k * 14, 1e-4)))) : 0

    const renderMargin = k * 28
    const scanMargin = Math.max(renderMargin, cellUm * 2, allowLabels ? labelStepX : 0)
    const scanMinX = vbX - scanMargin
    const scanMaxX = vbX + vbW + scanMargin
    const scanMinY = -(vbY + vbH) - scanMargin
    const scanMaxY = -vbY + scanMargin

    const renderMinX = vbX - renderMargin
    const renderMaxX = vbX + vbW + renderMargin
    const renderMinY = -(vbY + vbH) - renderMargin
    const renderMaxY = -vbY + renderMargin

    const cellMap = new Map<string, VisiblePinEntry>()
    const deduped: VisiblePinEntry[] = []

    for (let i = 0; i < indexedPins.length; i += 1) {
      const entry = indexedPins[i]
      const p = entry.pin
      if (p.x < scanMinX || p.x > scanMaxX || p.y < scanMinY || p.y > scanMaxY) continue
      const gx = Math.floor(p.x / cellUm)
      const gy = Math.floor(p.y / cellUm)
      const key = `${gx},${gy},${entry.marker.label}`
      const existing = cellMap.get(key)
      if (existing) {
        existing.clusterCount += 1
        if (existing.sampleNames.length < PIN_CLUSTER_SAMPLE_LIMIT) existing.sampleNames.push(p.name)
        if (p.layer && existing.clusterLayers.length < 4 && !existing.clusterLayers.includes(p.layer)) {
          existing.clusterLayers.push(p.layer)
        }
      } else {
        const next: VisiblePinEntry = {
          id: entry.id,
          pin: p,
          marker: entry.marker,
          clusterCount: 1,
          sampleNames: [p.name],
          clusterLayers: p.layer ? [p.layer] : [],
          showLabel: false,
        }
        cellMap.set(key, next)
        deduped.push(next)
      }
    }

    if (allowLabels && deduped.length > 0) {
      const crowdedLabelSlots = new Set<string>()
      for (let i = 0; i < deduped.length; i += 1) {
        const item = deduped[i]
        if (item.clusterCount > 1) {
          const lx = Math.floor(item.pin.x / labelStepX)
          const ly = Math.floor(item.pin.y / labelStepY)
          crowdedLabelSlots.add(`${lx},${ly}`)
        }
      }
      const usedLabelSlots = new Set<string>()
      let shownLabels = 0
      for (let i = 0; i < deduped.length; i += 1) {
        const item = deduped[i]
        if (item.clusterCount > 1) continue
        const p = item.pin
        const lx = Math.floor(p.x / labelStepX)
        const ly = Math.floor(p.y / labelStepY)
        const lkey = `${lx},${ly}`
        if (crowdedLabelSlots.has(lkey) || usedLabelSlots.has(lkey)) continue
        usedLabelSlots.add(lkey)
        const inRender = p.x >= renderMinX && p.x <= renderMaxX && p.y >= renderMinY && p.y <= renderMaxY
        if (inRender && shownLabels < PIN_LABEL_MAX_COUNT) {
          item.showLabel = true
          shownLabels += 1
        }
      }
    }

    return deduped.filter(item => {
      const p = item.pin
      return p.x >= renderMinX && p.x <= renderMaxX && p.y >= renderMinY && p.y <= renderMaxY
    })
  }, [layers.pins, layers.pinLabels, indexedPins, vbX, vbY, vbW, vbH, k])

  const activeTargets = useMemo(() => {
    const names = selectedSet.size ? [...selectedSet] : (selectedInst ? [selectedInst] : [])
    return names
      .map(n => sandbox.effectiveMacros.find(m => m.inst_name === n))
      .filter((m): m is EffectiveMacroBox => Boolean(m))
  }, [selectedSet, selectedInst, sandbox.effectiveMacros])

  const kindsPresent = useMemo(() => KIND_ORDER.filter(kind => scene.macros.some(m => m.kind === kind)), [scene.macros])
  const hasSram = kindsPresent.includes('sram')
  const hasNonSram = scene.macros.some(m => m.kind !== 'sram')

  const primaryTarget = activeTargets[0]
  const anySelectedUnlocked = activeTargets.some(m => !m.locked)
  const allSelectedLocked = activeTargets.length > 0 && activeTargets.every(m => m.locked)

  function clientToUm(clientX: number, clientY: number): [number, number] {
    const svg = svgRef.current
    if (!svg) return [0, 0]
    const rect = svg.getBoundingClientRect()
    const rx = (clientX - rect.left) / Math.max(rect.width, 1)
    const ry = (clientY - rect.top) / Math.max(rect.height, 1)
    return [vbX + rx * vbW, -(vbY + ry * vbH)]
  }

  function snap(val: number) {
    return snapUm > 0 ? Math.round(val / snapUm) * snapUm : Number(val.toFixed(2))
  }

  function zoomAt(factor: number, rx = 0.5, ry = 0.5) {
    setView(prev => {
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number((prev.zoom * factor).toFixed(4))))
      if (zoom === prev.zoom) return prev
      const w0 = baseW / prev.zoom, h0 = baseH / prev.zoom
      const ux = centerX - w0 / 2 + prev.panX + rx * w0
      const uy = centerY - h0 / 2 + prev.panY + ry * h0
      const w1 = baseW / zoom, h1 = baseH / zoom
      return { zoom, panX: ux - rx * w1 - centerX + w1 / 2, panY: uy - ry * h1 - centerY + h1 / 2 }
    })
  }

  // Native non-passive listener so wheel zoom never scrolls the page; zoom is anchored at the cursor.
  const wheelRef = useRef<(e: globalThis.WheelEvent) => void>(() => {})
  wheelRef.current = e => {
    e.preventDefault()
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, (e.clientX - rect.left) / Math.max(rect.width, 1), (e.clientY - rect.top) / Math.max(rect.height, 1))
  }
  useEffect(() => {
    if (isOffscreenCapture) return
    const stage = stageRef.current
    if (!stage) return
    const handler = (e: globalThis.WheelEvent) => {
      if ((e.target as Element | null)?.closest('.fp-floating-legend, .fp-mod-legend, .fp-stage-subbar')) return
      wheelRef.current(e)
    }
    stage.addEventListener('wheel', handler, { passive: false })
    return () => stage.removeEventListener('wheel', handler)
  }, [isOffscreenCapture])

  function currentSelection(): Set<string> {
    return selectedSet.size ? selectedSet : new Set(selectedInst ? [selectedInst] : [])
  }

  function clearSelection() {
    setSelectedSet(new Set())
    onSelectInst('')
  }

  function hideMarquee() {
    const box = marqueeRef.current
    if (!box) return
    box.style.display = 'none'
    delete box.dataset.label
    delete box.dataset.labelPos
  }

  function clampClientToStage(clientX: number, clientY: number): [number, number] {
    const rect = svgRef.current?.getBoundingClientRect()
    if (!rect) return [clientX, clientY]
    return [
      Math.max(rect.left, Math.min(rect.right, clientX)),
      Math.max(rect.top, Math.min(rect.bottom, clientY)),
    ]
  }

  function computeZoomBoxResult(startX: number, startY: number, endX: number, endY: number) {
    const [cx1, cy1] = clampClientToStage(startX, startY)
    const [cx2, cy2] = clampClientToStage(endX, endY)
    const [ax, ay] = clientToUm(cx1, cy1)
    const [bx, by] = clientToUm(cx2, cy2)
    const boxW = Math.abs(bx - ax)
    const boxH = Math.abs(by - ay)
    const midX = (ax + bx) / 2
    const midY = (ay + by) / 2
    const padFactor = 1.04
    const rawZoom = Math.min(
      baseW / Math.max(boxW * padFactor, 1e-6),
      baseH / Math.max(boxH * padFactor, 1e-6),
    )
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(rawZoom.toFixed(4))))
    return {
      cx1,
      cy1,
      cx2,
      cy2,
      boxW,
      boxH,
      zoom,
      panX: midX - centerX,
      panY: -midY - centerY,
    }
  }

  function updateZoomBox(drag: Extract<DragState, { kind: 'zoom-box' }>, clientX: number, clientY: number) {
    const stage = stageRef.current
    const box = marqueeRef.current
    if (!stage || !box) return
    const [cx1, cy1] = clampClientToStage(drag.startX, drag.startY)
    const [cx2, cy2] = clampClientToStage(clientX, clientY)
    if (!drag.moved && Math.hypot(cx2 - cx1, cy2 - cy1) <= 5) return
    drag.moved = true
    const r = stage.getBoundingClientRect()
    const left = Math.min(cx1, cx2) - r.left
    const top = Math.min(cy1, cy2) - r.top
    const w = Math.abs(cx2 - cx1)
    const h = Math.abs(cy2 - cy1)
    const res = computeZoomBoxResult(cx1, cy1, cx2, cy2)
    box.style.display = 'block'
    box.style.transform = `translate(${left}px, ${top}px)`
    box.style.width = `${w}px`
    box.style.height = `${h}px`
    box.dataset.mode = 'zoom'
    box.dataset.label = `${formatUm(res.boxW)} × ${formatUm(res.boxH)} µm · ${Math.round(res.zoom * 100)}%`
    box.dataset.labelPos = top < 26 ? 'inside' : 'above'
  }

  function finishZoomBox(drag: Extract<DragState, { kind: 'zoom-box' }>, clientX: number, clientY: number) {
    const [cx1, cy1] = clampClientToStage(drag.startX, drag.startY)
    const [cx2, cy2] = clampClientToStage(clientX, clientY)
    if (Math.abs(cx2 - cx1) < 8 && Math.abs(cy2 - cy1) < 8) return
    const res = computeZoomBoxResult(cx1, cy1, cx2, cy2)
    stopArrowPan()
    setView({ zoom: res.zoom, panX: res.panX, panY: res.panY })
    emitViewStateNow({
      ...currentViewStateRef.current,
      zoom: res.zoom,
      panX: res.panX,
      panY: res.panY,
    })
  }

  function finishMarquee(drag: Extract<DragState, { kind: 'marquee' }>, clientX: number, clientY: number) {
    const [ax, ay] = clientToUm(drag.startX, drag.startY)
    const [bx, by] = clientToUm(clientX, clientY)
    const rx0 = Math.min(ax, bx), rx1 = Math.max(ax, bx), ry0 = Math.min(ay, by), ry1 = Math.max(ay, by)
    // Left→right drag selects fully enclosed macros, right→left selects anything the box touches.
    const enclose = clientX >= drag.startX
    const hits = sandbox.effectiveMacros.filter(m => {
      const b = macroBox(m)
      return enclose
        ? b.x0 >= rx0 && b.x1 <= rx1 && b.y0 >= ry0 && b.y1 <= ry1
        : b.x0 < rx1 && b.x1 > rx0 && b.y0 < ry1 && b.y1 > ry0
    }).map(m => m.inst_name)
    const next = drag.additive ? new Set([...currentSelection(), ...hits]) : new Set(hits)
    setSelectedSet(next)
    onSelectInst(hits[0] ?? (drag.additive ? selectedInst : ''))
  }

  const rulerObstacles = useMemo(
    () => buildRulerObstacles(scene, sandbox.effectiveMacros, { includeHalo: layers.halo, includeBlockages: layers.halo }),
    [scene, sandbox.effectiveMacros, layers.halo],
  )

  type ComputedRulerLeg = {
    x1: number
    y1: number
    x2: number
    y2: number
    allSegs: ChopSegment[]
    visibleSegs: ChopSegment[]
  }

  const computeLegsForRuler = (r: RulerItem): { legs: ComputedRulerLeg[]; totalUm: number } => {
    const rawLegs = getRulerLegs(r)
    const legs: ComputedRulerLeg[] = rawLegs.map(leg => {
      const allSegs = computeChopSegments(leg, rulerObstacles)
      const visibleSegs = leg.autoChop && leg.channelsOnly ? allSegs.filter(s => s.kind === 'channel') : allSegs
      return { x1: leg.x1, y1: leg.y1, x2: leg.x2, y2: leg.y2, allSegs, visibleSegs }
    })
    const totalUm = r.manhattan && legs.length === 2
      ? Math.abs(r.x2 - r.x1) + Math.abs(r.y2 - r.y1)
      : Math.hypot(r.x2 - r.x1, r.y2 - r.y1)
    return { legs, totalUm }
  }

  const computedRulers = useMemo(
    () => rulers.map(r => {
      const { legs, totalUm } = computeLegsForRuler(r)
      return { ruler: r, legs, totalUm }
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- computeLegsForRuler only depends on rulerObstacles
    [rulers, rulerObstacles],
  )

  const draftComputed = useMemo(() => {
    if (!rulerDraft) return null
    const item: RulerItem = {
      id: '__draft__',
      x1: rulerDraft.x1,
      y1: rulerDraft.y1,
      x2: rulerDraft.x2,
      y2: rulerDraft.y2,
      manhattan: rulerDraft.manhattan,
      autoChop: rulerAutoChop,
      channelsOnly: rulerChannelsOnly,
    }
    return { ruler: item, ...computeLegsForRuler(item) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- computeLegsForRuler only depends on rulerObstacles
  }, [rulerDraft, rulerAutoChop, rulerChannelsOnly, rulerObstacles])

  const hasAutoChoppedRuler = useMemo(
    () => computedRulers.some(cr => cr.legs.length > 1 || cr.legs.some(leg => cr.ruler.autoChop && leg.allSegs.length > 1)),
    [computedRulers],
  )

  function resolveLiveRulerEnd(x1: number, y1: number, ux: number, uy: number, shiftKey: boolean, altKey: boolean) {
    const useManhattan = rulerManhattan ? !shiftKey : shiftKey
    const res = resolveRulerEnd(
      x1,
      y1,
      ux,
      uy,
      k,
      useManhattan,
      rulerSnapOn && !altKey,
      rulerObstacles,
      rulers,
      10 * k,
      rulerGuideRef.current,
    )
    rulerGuideRef.current = res.nextGuide
    return res
  }

  function onCanvasDoubleClick(e: MouseEvent<SVGSVGElement>) {
    if (tool !== 'ruler' || rulerSubMode !== 'measure' || e.button !== 0) return
    const [ux, uy] = clientToUm(e.clientX, e.clientY)
    setRulerDraft(null)
    rulerGuideRef.current = { primaryAxis: null, unfolded: false }
    rulerLastPtrRef.current = null
    setCanvasDrag(null)
    const axis: 'x' | 'y' = e.shiftKey ? 'y' : 'x'
    const expanded = expandChannelRuler(ux, uy, axis, scene.die_bbox, rulerObstacles, makeRulerId)
    if (expanded) {
      commitRulers(prev => [...prev, expanded])
    }
  }

  function onCanvasMouseDown(e: MouseEvent<SVGSVGElement>) {
    if (hoveredPinId !== null) setHoveredPinId(null)
    if (hoveredName) setHoveredName('')
    if (e.button === 0 || e.button === 1 || e.button === 2) {
      stageRef.current?.focus({ preventScroll: true })
    }
    if (e.button === 2) {
      e.preventDefault()
      suppressContextMenuUntilRef.current = performance.now() + 400
      stopArrowPan()
      setCanvasDrag({ kind: 'zoom-box', startX: e.clientX, startY: e.clientY, moved: false })
      return
    }
    if (e.button === 1 || (e.button === 0 && spaceRef.current)) {
      e.preventDefault()
      stopArrowPan()
      setCanvasDrag({ kind: 'pan', startX: e.clientX, startY: e.clientY, umPerPx: k, origPan: { x: view.panX, y: view.panY }, moved: false, clearOnClick: false })
      return
    }
    if (e.button !== 0) return
    if (boundDrawMode && canWrite) {
      const [rawX, rawY] = clientToUm(e.clientX, e.clientY)
      const sx = e.altKey ? Number(rawX.toFixed(2)) : Number((Math.round(rawX * 10) / 10).toFixed(2))
      const sy = e.altKey ? Number(rawY.toFixed(2)) : Number((Math.round(rawY * 10) / 10).toFixed(2))
      stopArrowPan()
      setBoundDrawDraft([sx, sy, sx, sy])
      setCanvasDrag({ kind: 'bound-draw', startUmX: sx, startUmY: sy, curUmX: sx, curUmY: sy, moved: false })
      return
    }
    if (tool === 'ruler') {
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      const snapLimit = 10 * k
      if (rulerSubMode === 'chop') {
        setCanvasDrag({ kind: 'ruler-chop', startClientX: e.clientX, startClientY: e.clientY, startUmX: ux, startUmY: uy, moved: false })
        setChopBox(null)
        return
      }
      if (rulerDraft?.clickMode) {
        const res = resolveLiveRulerEnd(rulerDraft.x1, rulerDraft.y1, ux, uy, e.shiftKey, e.altKey)
        const dist = res.manhattan
          ? Math.abs(res.x - rulerDraft.x1) + Math.abs(res.y - rulerDraft.y1)
          : Math.hypot(res.x - rulerDraft.x1, res.y - rulerDraft.y1)
        if (dist >= 0.2) {
          commitRulers(prev => [...prev, {
            id: makeRulerId(),
            x1: rulerDraft.x1,
            y1: rulerDraft.y1,
            x2: res.x,
            y2: res.y,
            manhattan: res.manhattan,
            autoChop: rulerAutoChop,
            channelsOnly: rulerChannelsOnly,
          }])
        }
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
        return
      }
      const start = snapRulerPoint(ux, uy, rulerObstacles, rulers, snapLimit, rulerSnapOn && !e.altKey)
      rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      rulerLastPtrRef.current = { clientX: e.clientX, clientY: e.clientY }
      setRulerSnapPreview(start.snapped ? start : null)
      setRulerDraft({ x1: start.x, y1: start.y, x2: start.x, y2: start.y, clickMode: false })
      setCanvasDrag({ kind: 'ruler-draw', startClientX: e.clientX, startClientY: e.clientY, x1: start.x, y1: start.y, moved: false })
      return
    }
    if (tool === 'pin') {
      if (!allowReviewTools || !canWrite) return
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      onAddPinAt(Number(ux.toFixed(1)), Number(uy.toFixed(1)))
      return
    }
    if (tool === 'sandbox' || e.shiftKey) {
      setCanvasDrag({ kind: 'marquee', startX: e.clientX, startY: e.clientY, additive: e.shiftKey || e.ctrlKey || e.metaKey, moved: false })
      return
    }
    stopArrowPan()
    setCanvasDrag({ kind: 'pan', startX: e.clientX, startY: e.clientY, umPerPx: k, origPan: { x: view.panX, y: view.panY }, moved: false, clearOnClick: true })
  }

  function onMacroMouseDown(e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) {
    if (boundDrawMode || tool === 'pin' || tool === 'ruler' || e.button !== 0 || spaceRef.current) return
    e.stopPropagation()
    stopArrowPan()
    stageRef.current?.focus({ preventScroll: true })
    const toggle = e.shiftKey || e.ctrlKey || e.metaKey
    const nextSel = new Set(currentSelection())
    narrowRef.current = !toggle && nextSel.has(macro.inst_name) && nextSel.size > 1 ? { name: macro.inst_name, x: e.clientX, y: e.clientY } : null
    if (toggle) {
      if (nextSel.has(macro.inst_name)) nextSel.delete(macro.inst_name)
      else nextSel.add(macro.inst_name)
    } else if (!nextSel.has(macro.inst_name)) {
      nextSel.clear()
      nextSel.add(macro.inst_name)
    }
    setSelectedSet(nextSel)
    onSelectInst(nextSel.has(macro.inst_name) ? macro.inst_name : ([...nextSel][0] || ''))

    if (tool === 'inspect' && !toggle && ctsActive && ctsPackStore && ctsView && onCtsViewChange) {
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      const hitSink = ctsView.showSinks
        ? ctsPackStore.findNearestSink(ux, uy, Math.max(10, 14 * k), ctsView, ctsSubtreeNodeIds)
        : null
      const targetSink = hitSink ?? ctsMacroOutlineMap.get(macro.inst_name)?.primarySinkIdx ?? null
      if (targetSink !== null) {
        const nextSink = ctsView.selectedSinkIdx === targetSink ? null : targetSink
        onCtsViewChange({ ...ctsView, selectedSinkIdx: nextSink })
        if (nextSink !== null) onOpenCtsDockTab?.('sinks')
      }
    }

    if (tool === 'sandbox' && canWrite && nextSel.has(macro.inst_name)) {
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      const origins = new Map<string, MacroOrigin>()
      const moving: EffectiveMacroBox[] = []
      for (const name of nextSel) {
        const cur = sandbox.effectiveMacros.find(m => m.inst_name === name)
        if (cur && !cur.locked) {
          origins.set(name, { llx: cur.llx, lly: cur.lly, orient: cur.orient, halo_um: cur.halo_um })
          moving.push(cur)
        }
      }
      if (origins.size > 0) {
        const boxes = moving.map(macroBox)
        const pick = (better: (a: Box, b: Box) => boolean) => boxes.reduce((acc, b) => (better(b, acc) ? b : acc))
        const left = pick((a, b) => a.x0 < b.x0), right = pick((a, b) => a.x1 > b.x1)
        const bottom = pick((a, b) => a.y0 < b.y0), top = pick((a, b) => a.y1 > b.y1)
        const group: Box = { x0: left.x0, x1: right.x1, y0: bottom.y0, y1: top.y1, hl: left.hl, hr: right.hr, hb: bottom.hb, ht: top.ht }
        const statics = sandbox.effectiveMacros.filter(m => !origins.has(m.inst_name)).map(macroBox)
        setCanvasDrag({ kind: 'macro', startUmX: ux, startUmY: uy, origins, group, statics })
        histRef.current.inDrag = true
        histRef.current.dragPushed = false
      }
    }
  }

  /** Nearest snap target for the moving group along one axis: edge/centre alignment, halo-to-halo abutment, die edges. */
  function findSnap(axis: 'x' | 'y', drag: Extract<DragState, { kind: 'macro' }>, dx: number, dy: number): SnapHit | null {
    const g = drag.group
    const cur = axis === 'x' ? dx : dy
    const [a0, a1] = axis === 'x' ? [g.x0, g.x1] : [g.y0, g.y1]
    const [gLo, gHi] = axis === 'x' ? [g.hl, g.hr] : [g.hb, g.ht]
    const [p0, p1] = axis === 'x' ? [g.y0 + dy, g.y1 + dy] : [g.x0 + dx, g.x1 + dx]
    const [pLo, pHi] = axis === 'x' ? [g.hb, g.ht] : [g.hl, g.hr]
    const state: { best: SnapHit | null } = { best: null }
    const limit = SNAP_PX * k
    const consider = (offset: number, line: number, kind: SnapHit['kind'], span: [number, number]) => {
      const dist = Math.abs(offset - cur)
      if (dist <= limit && (!state.best || dist < state.best.dist)) state.best = { offset, dist, line, kind, span }
    }
    for (const sb of drag.statics) {
      const [s0, s1] = axis === 'x' ? [sb.x0, sb.x1] : [sb.y0, sb.y1]
      const [sLo, sHi] = axis === 'x' ? [sb.hl, sb.hr] : [sb.hb, sb.ht]
      const [q0, q1] = axis === 'x' ? [sb.y0, sb.y1] : [sb.x0, sb.x1]
      const [qLo, qHi] = axis === 'x' ? [sb.hb, sb.ht] : [sb.hl, sb.hr]
      const union: [number, number] = [Math.min(p0, q0), Math.max(p1, q1)]
      consider(s0 - a0, s0, 'align', union)
      consider(s1 - a1, s1, 'align', union)
      consider((s0 + s1) / 2 - (a0 + a1) / 2, (s0 + s1) / 2, 'align', union)
      if (p0 - pLo < q1 + qHi && p1 + pHi > q0 - qLo) {
        const overlap: [number, number] = Math.max(p0, q0) < Math.min(p1, q1) ? [Math.max(p0, q0), Math.min(p1, q1)] : union
        consider(s0 - sLo - gHi - a1, s0 - sLo, 'abut', overlap)
        consider(s1 + sHi + gLo - a0, s1 + sHi, 'abut', overlap)
      }
    }
    const [d0, d1] = axis === 'x' ? [x0, x1] : [y0, y1]
    consider(d0 - a0, d0, 'die', [p0, p1])
    consider(d1 - a1, d1, 'die', [p0, p1])
    return state.best
  }

  function updateBoundDrag(
    drag: Extract<DragState, { kind: 'bound-draw' | 'bound-move' | 'bound-resize' }>,
    clientX: number,
    clientY: number,
    altKey: boolean,
  ) {
    const [rawX, rawY] = clientToUm(clientX, clientY)
    const q = (v: number) => (altKey ? Number(v.toFixed(2)) : Number((Math.round(v * 10) / 10).toFixed(2)))
    const ux = q(rawX)
    const uy = q(rawY)
    if (drag.kind === 'bound-draw') {
      if (!drag.moved && Math.hypot(ux - drag.startUmX, uy - drag.startUmY) > Math.max(0.5, 4 * k)) drag.moved = true
      drag.curUmX = ux
      drag.curUmY = uy
      setBoundDrawDraft([
        Math.min(drag.startUmX, ux),
        Math.min(drag.startUmY, uy),
        Math.max(drag.startUmX, ux),
        Math.max(drag.startUmY, uy),
      ])
      return
    }
    if (drag.kind === 'bound-move') {
      const dx = q(ux - drag.startUmX)
      const dy = q(uy - drag.startUmY)
      if (!drag.moved && Math.hypot(dx, dy) > Math.max(0.2, 2.5 * k)) drag.moved = true
      if (!drag.moved) return
      const nextPoints = translateBoundPoints(drag.origPoints, dx, dy)
      const nextExtra = drag.origExtra?.map(ep => translateBoundPoints(ep, dx, dy))
      setBoundTransformDraft({ boundId: drag.boundId, points: nextPoints, extra_polygons: nextExtra })
      return
    }
    if (drag.kind === 'bound-resize') {
      drag.moved = true
      const minSize = Math.max(2, Number((6 * k).toFixed(1)))
      const nextPoints = resizeRectFromHandle(drag.origBbox, drag.handle, ux, uy, minSize)
      setBoundTransformDraft({ boundId: drag.boundId, points: nextPoints })
    }
  }

  function onMouseMove(e: MouseEvent<SVGSVGElement>) {
    pointerInsideRef.current = true
    if (flowDragRef.current) return
    const [ux, uy] = clientToUm(e.clientX, e.clientY)
    if (readoutRef.current) readoutRef.current.textContent = `${ux.toFixed(1)}, ${uy.toFixed(1)}`
    if (densityReadoutRef.current) {
      if (densityDeltaResult) {
        const dd = sampleDensityDeltaAtUm(densityDeltaResult, scene.die_bbox, ux, uy)
        densityReadoutRef.current.textContent = dd !== null ? `${dd > 0 ? '+' : ''}${dd}%p` : '—'
      } else if (routingHeatmapResult && routingPackStore) {
        const rd = routingPackStore.sampleAtUm(routingHeatmapResult.layer.id, ux, uy)
        densityReadoutRef.current.textContent = rd !== null ? `${rd}%` : '—'
      } else if (densityMapResult?.vtBreakdown) {
        const vb = densityMapResult.vtBreakdown
        const vt = sampleVtAtUm(densityMapResult, scene.die_bbox, ux, uy)
        if (vt !== null) {
          const tag = vt.status === 'over'
            ? (vt.deltaPct > 0 ? ` (목표 +${formatVtPct(vt.deltaPct)}%p)` : ' (목표 도달)')
            : vt.status === 'near'
              ? ' (목표 근접)'
              : ''
          if (vb.splitLlp) {
            if (vb.focusClass !== 'all') {
              const clsLabel = VT_DETAIL_CLASS_MAP[vb.focusClass].label
              const focusTag = isVtLvtFocus(vb.focusClass) ? tag : ''
              densityReadoutRef.current.textContent = `${clsLabel} ${vt.focusValPct}%${focusTag} · L ${vt.lvtReg}+${vt.lvtLlp}% · R ${vt.rvtReg}+${vt.rvtLlp}% · H ${vt.hvtReg}+${vt.hvtLlp}%`
            } else {
              densityReadoutRef.current.textContent = `L ${vt.lvtReg}+${vt.lvtLlp}%${tag} · R ${vt.rvtReg}+${vt.rvtLlp}% · H ${vt.hvtReg}+${vt.hvtLlp}%`
            }
          } else {
            densityReadoutRef.current.textContent = `L ${vt.lvt}%${tag} · R ${vt.rvt}% · H ${vt.hvt}%`
          }
        } else {
          densityReadoutRef.current.textContent = '—'
        }
      } else if (densityMapResult?.driveBreakdown) {
        const drv = sampleDriveAtUm(densityMapResult, scene.die_bbox, ux, uy)
        densityReadoutRef.current.textContent = drv !== null ? `Sub1x ${drv.sub1x}% · D1~3 ${drv.d1d3}% · D4+ ${drv.d4Plus}%` : '—'
      } else if (densityMapResult) {
        const d = sampleDensityAtUm(densityMapResult, scene.die_bbox, ux, uy)
        densityReadoutRef.current.textContent = d !== null ? `${d}%` : '—'
      }
    }
    const drag = dragRef.current
    if (!drag) {
      if (tool === 'ruler') {
        const snapLimit = 10 * k
        if (rulerSubMode === 'chop') {
          const hit = findClosestRulerHit(ux, uy, rulers, Math.max(8 * k, 0.5))
          setChopHover(hit ? { rulerId: hit.ruler.id, x: hit.x, y: hit.y, t: hit.t } : null)
          if (rulerSnapPreview) setRulerSnapPreview(null)
        } else {
          if (chopHover) setChopHover(null)
          if (rulerDraft?.clickMode) {
            rulerLastPtrRef.current = { clientX: e.clientX, clientY: e.clientY }
            const res = resolveLiveRulerEnd(rulerDraft.x1, rulerDraft.y1, ux, uy, e.shiftKey, e.altKey)
            setRulerDraft(prev => prev ? { ...prev, x2: res.x, y2: res.y, manhattan: res.manhattan } : null)
            setRulerSnapPreview(res.snap.snapped ? res.snap : null)
          } else {
            const sp = snapRulerPoint(ux, uy, rulerObstacles, rulers, snapLimit, rulerSnapOn && !e.altKey)
            setRulerSnapPreview(sp.snapped ? sp : null)
          }
        }
        return
      }
      if (ctsActive && ctsPackStore && ctsView?.showSinks && tool === 'inspect' && hoveredPinId === null) {
        const hit = ctsPackStore.findNearestSink(ux, uy, Math.max(8, 12 * k), ctsView, ctsSubtreeNodeIds)
        if (hit !== ctsHoveredSinkIdx) onCtsHoverSink?.(hit)
        if (hit !== null && stageRef.current) {
          const r = stageRef.current.getBoundingClientRect()
          setSinkTipPos({ x: e.clientX - r.left, y: e.clientY - r.top })
        } else if (sinkTipPos) {
          setSinkTipPos(null)
        }
      } else if (sinkTipPos) {
        setSinkTipPos(null)
      }
      return
    }
    if (drag.kind === 'ruler-draw') {
      if (!drag.moved && Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY) > 4) drag.moved = true
      rulerLastPtrRef.current = { clientX: e.clientX, clientY: e.clientY }
      const res = resolveLiveRulerEnd(drag.x1, drag.y1, ux, uy, e.shiftKey, e.altKey)
      setRulerDraft({ x1: drag.x1, y1: drag.y1, x2: res.x, y2: res.y, manhattan: res.manhattan, clickMode: false })
      setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      return
    }
    if (drag.kind === 'ruler-chop') {
      if (!drag.moved && Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY) > 4) drag.moved = true
      if (drag.moved) {
        setChopBox({ x1: drag.startUmX, y1: drag.startUmY, x2: ux, y2: uy })
        if (chopHover) setChopHover(null)
      }
      return
    }
    if (drag.kind === 'pan') {
      if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 3) drag.moved = true
      setView(prev => ({
        ...prev,
        panX: drag.origPan.x - (e.clientX - drag.startX) * drag.umPerPx,
        panY: drag.origPan.y - (e.clientY - drag.startY) * drag.umPerPx,
      }))
      return
    }
    if (drag.kind === 'zoom-box') {
      updateZoomBox(drag, e.clientX, e.clientY)
      return
    }
    if (drag.kind === 'bound-draw' || drag.kind === 'bound-move' || drag.kind === 'bound-resize') {
      updateBoundDrag(drag, e.clientX, e.clientY, e.altKey)
      return
    }
    if (drag.kind === 'marquee') {
      const stage = stageRef.current
      const box = marqueeRef.current
      if (!stage || !box) return
      if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) <= 3) return
      drag.moved = true
      const r = stage.getBoundingClientRect()
      box.style.display = 'block'
      box.style.transform = `translate(${Math.min(drag.startX, e.clientX) - r.left}px, ${Math.min(drag.startY, e.clientY) - r.top}px)`
      box.style.width = `${Math.abs(e.clientX - drag.startX)}px`
      box.style.height = `${Math.abs(e.clientY - drag.startY)}px`
      box.dataset.mode = e.clientX >= drag.startX ? 'enclose' : 'touch'
      delete box.dataset.label
      delete box.dataset.labelPos
      return
    }
    const dx = ux - drag.startUmX
    const dy = uy - drag.startUmY
    const snapOn = snapEnabled && !e.altKey
    const hitX = snapOn ? findSnap('x', drag, dx, dy) : null
    const hitY = snapOn ? findSnap('y', drag, hitX ? hitX.offset : dx, dy) : null
    const next = new Map(overrides)
    for (const [name, orig] of drag.origins.entries()) {
      const prevOv = next.get(name)
      next.set(name, {
        inst_name: name,
        llx: hitX ? round2(orig.llx + hitX.offset) : snap(orig.llx + dx),
        lly: hitY ? round2(orig.lly + hitY.offset) : snap(orig.lly + dy),
        orient: orig.orient,
        halo_um: prevOv?.halo_um ?? orig.halo_um,
        locked: false,
      })
    }
    onOverridesChange(next)
    const nextGuides: Guide[] = []
    if (hitX) nextGuides.push({ axis: 'x', line: hitX.line, kind: hitX.kind, span: hitX.span })
    if (hitY) nextGuides.push({ axis: 'y', line: hitY.line, kind: hitY.kind, span: hitY.span })
    if (nextGuides.length || guides.length) setGuides(nextGuides)
  }

  function stopDrag(clientX?: number, clientY?: number, altKey = false, shiftKey = false, button?: number) {
    const drag = dragRef.current
    if (drag?.kind === 'zoom-box' && button !== undefined && button !== 2) return
    const narrow = narrowRef.current
    setCanvasDrag(null)
    narrowRef.current = null
    histRef.current.inDrag = false
    if (narrow && clientX !== undefined && clientY !== undefined && Math.hypot(clientX - narrow.x, clientY - narrow.y) <= 3) {
      setSelectedSet(new Set([narrow.name]))
      onSelectInst(narrow.name)
    }
    if (guides.length) setGuides([])
    if (!drag) return
    if (drag.kind === 'zoom-box') {
      hideMarquee()
      suppressContextMenuUntilRef.current = performance.now() + 300
      if (drag.moved && clientX !== undefined && clientY !== undefined) {
        finishZoomBox(drag, clientX, clientY)
      } else if (!drag.moved && clientX !== undefined && clientY !== undefined) {
        onStageContextMenu?.({ clientX, clientY })
      }
      return
    }
    if (drag.kind === 'bound-draw') {
      const [bx0, by0, bx1, by1] = [
        Math.min(drag.startUmX, drag.curUmX),
        Math.min(drag.startUmY, drag.curUmY),
        Math.max(drag.startUmX, drag.curUmX),
        Math.max(drag.startUmY, drag.curUmY),
      ]
      setBoundDrawDraft(null)
      if (drag.moved && bx1 - bx0 >= 1 && by1 - by0 >= 1) {
        onFinishDrawBound?.([
          Number(bx0.toFixed(2)),
          Number(by0.toFixed(2)),
          Number(bx1.toFixed(2)),
          Number(by1.toFixed(2)),
        ])
      }
      return
    }
    if (drag.kind === 'bound-move' || drag.kind === 'bound-resize') {
      const draft = boundTransformDraftRef.current
      setBoundTransformDraft(null)
      if (drag.moved && draft && draft.boundId === drag.boundId) {
        onUpdateUserBoundGeometry?.(draft.boundId, draft.points, draft.extra_polygons)
      }
      return
    }
    if (drag.kind === 'ruler-draw') {
      if (drag.moved && clientX !== undefined && clientY !== undefined) {
        const [ux, uy] = clientToUm(clientX, clientY)
        const res = resolveLiveRulerEnd(drag.x1, drag.y1, ux, uy, shiftKey, altKey)
        const dist = res.manhattan
          ? Math.abs(res.x - drag.x1) + Math.abs(res.y - drag.y1)
          : Math.hypot(res.x - drag.x1, res.y - drag.y1)
        if (dist >= 0.2) {
          commitRulers(prev => [...prev, {
            id: makeRulerId(),
            x1: drag.x1,
            y1: drag.y1,
            x2: res.x,
            y2: res.y,
            manhattan: res.manhattan,
            autoChop: rulerAutoChop,
            channelsOnly: rulerChannelsOnly,
          }])
        }
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
      } else {
        setRulerDraft(prev => prev ? { ...prev, clickMode: true } : null)
      }
      return
    }
    if (drag.kind === 'ruler-chop') {
      setChopBox(null)
      if (clientX === undefined || clientY === undefined) return
      const [ux, uy] = clientToUm(clientX, clientY)
      if (drag.moved) {
        const { next, affected } = chopRulersByBox(rulers, drag.startUmX, drag.startUmY, ux, uy, makeRulerId)
        if (affected > 0) commitRulers(() => next)
      } else {
        const hit = findClosestRulerHit(ux, uy, rulers, Math.max(10 * k, 0.5))
        if (hit) {
          const pieces = splitRulerAtParam(hit.ruler, hit.t, rulerObstacles, rulerSnapOn ? 10 * k : 0, makeRulerId, hit.legIndex)
          if (pieces.length >= 2) {
            commitRulers(prev => prev.flatMap(r => r.id === hit.ruler.id ? pieces : [r]))
          }
        }
      }
      return
    }
    if (drag.kind === 'marquee') {
      hideMarquee()
      if (drag.moved && clientX !== undefined && clientY !== undefined) finishMarquee(drag, clientX, clientY)
      else if (!drag.additive) clearSelection()
    } else if (drag.kind === 'pan' && drag.moved) {
      emitViewStateNow(currentViewStateRef.current)
    } else if (drag.kind === 'pan' && !drag.moved && drag.clearOnClick) {
      if (ctsPackStore && ctsView?.enabled && onCtsViewChange && clientX !== undefined && clientY !== undefined) {
        const [ux, uy] = clientToUm(clientX, clientY)
        if (ctsView.showSinks) {
          const hitSink = ctsPackStore.findNearestSink(ux, uy, Math.max(8, 13 * k), ctsView, ctsSubtreeNodeIds)
          if (hitSink !== null) {
            onCtsViewChange({ ...ctsView, selectedSinkIdx: ctsView.selectedSinkIdx === hitSink ? null : hitSink })
            if (ctsView.selectedSinkIdx !== hitSink) onOpenCtsDockTab?.('sinks')
            return
          }
        }
        if (ctsView.showClockCells) {
          const hitRadius = Math.max(8, 12 * k)
          let bestId: number | null = null
          let bestDist = hitRadius
          const nd = ctsPackStore.nodes
          const activeClockIds = ctsPackStore.resolveActiveClockIds(ctsView)
          for (let i = 0; i < nd.count; i++) {
            if (activeClockIds !== null && !activeClockIds.has(nd.clockId[i])) continue
            const d = Math.hypot(nd.xUm[i] - ux, nd.yUm[i] - uy)
            if (d < bestDist) {
              bestDist = d
              bestId = nd.nodeId[i]
            }
          }
          if (bestId !== null) {
            onCtsViewChange({ ...ctsView, selectedNodeId: ctsView.selectedNodeId === bestId ? null : bestId })
            return
          }
        }
        if (ctsView.selectedSinkIdx !== null) {
          onCtsViewChange({ ...ctsView, selectedSinkIdx: null })
        }
      } else if (
        cellNamePackStore
        && onSelectCell
        && clientX !== undefined
        && clientY !== undefined
        && (cellRenderMode === 'cells' || k <= 1.2)
      ) {
        const [ux, uy] = clientToUm(clientX, clientY)
        const reqId = ++cellPickReqRef.current
        const radiusUm = Math.max(3.0, 12 * k)
        void cellNamePackStore
          .findNearestCellAt(ux, uy, radiusUm, {
            preferredPrefixes: moduleLayers.map(l => l.path),
            kindFilter: cellKindFilter,
          })
          .then(hit => {
            if (cellPickReqRef.current === reqId) onSelectCell(hit)
          })
          .catch(() => {
            if (cellPickReqRef.current === reqId) onSelectCell(null)
          })
      } else if (highlightedCell && onSelectCell) {
        onSelectCell(null)
      }
      clearSelection()
    }
  }

  function undo() {
    const h = histRef.current
    if (!canWrite || !h.undo.length) return
    const prev = h.undo.pop()!
    h.redo.push(overrides)
    h.applying = true
    onOverridesChange(prev)
    setHistTick(t => t + 1)
  }

  function redo() {
    const h = histRef.current
    if (!canWrite || !h.redo.length) return
    const next = h.redo.pop()!
    h.undo.push(overrides)
    h.applying = true
    onOverridesChange(next)
    setHistTick(t => t + 1)
  }

  function nudge(dxUm: number, dyUm: number) {
    const movable = activeTargets.filter(m => !m.locked)
    if (!movable.length) return
    const next = new Map(overrides)
    for (const m of movable) {
      const prevOv = next.get(m.inst_name)
      next.set(m.inst_name, { inst_name: m.inst_name, llx: round2(m.llx + dxUm), lly: round2(m.lly + dyUm), orient: m.orient, halo_um: prevOv?.halo_um ?? m.halo_um, locked: false })
    }
    onOverridesChange(next)
  }

  const keyRef = useRef<(e: globalThis.KeyboardEvent, isDown: boolean) => void>(() => {})
  keyRef.current = (e, isDown) => {
    if ((e.key === 'Shift' || e.key === 'Alt') && tool === 'ruler' && rulerSubMode === 'measure' && rulerLastPtrRef.current) {
      const drag = dragRef.current
      if (drag?.kind === 'ruler-draw') {
        const [ux, uy] = clientToUm(rulerLastPtrRef.current.clientX, rulerLastPtrRef.current.clientY)
        const res = resolveLiveRulerEnd(drag.x1, drag.y1, ux, uy, e.shiftKey, e.altKey)
        setRulerDraft({ x1: drag.x1, y1: drag.y1, x2: res.x, y2: res.y, manhattan: res.manhattan, clickMode: false })
        setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      } else if (rulerDraft?.clickMode) {
        const [ux, uy] = clientToUm(rulerLastPtrRef.current.clientX, rulerLastPtrRef.current.clientY)
        const res = resolveLiveRulerEnd(rulerDraft.x1, rulerDraft.y1, ux, uy, e.shiftKey, e.altKey)
        setRulerDraft(prev => prev ? { ...prev, x2: res.x, y2: res.y, manhattan: res.manhattan } : null)
        setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      }
    }
    if (!isDown) {
      if (e.key === ' ') {
        spaceRef.current = false
        svgRef.current?.classList.remove('is-space')
        if (tool === 'sandbox' && canWrite && activeTargets.length > 0) stopArrowPan()
        return
      }
      if (e.key === 'Shift') {
        arrowPanRef.current.shift = false
        return
      }
      if (ARROW_KEYS.has(e.key)) {
        const ap = arrowPanRef.current
        ap.keys.delete(e.key as ArrowKey)
        if (ap.keys.size === 0) stopArrowPan()
      }
      return
    }
    if (e.key === 'Shift' && arrowPanRef.current.keys.size > 0) {
      arrowPanRef.current.shift = true
    }
    const target = e.target as HTMLElement | null
    if (target?.closest('input:not([type="range"]), textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"]')) return
    const activeEl = document.activeElement as HTMLElement | null
    const inBottomDock = Boolean(activeEl?.closest('.fp-cts-dock'))
    const inPanel = Boolean(panelRef.current && activeEl && panelRef.current.contains(activeEl) && !inBottomDock)
    if (e.key === 'Escape') {
      if (!isPaneActive && !pointerInsideRef.current && !inPanel) return
      if (dragRef.current?.kind === 'zoom-box') {
        hideMarquee()
        setCanvasDrag(null)
        return
      }
      if (rulerDraft) {
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
        setCanvasDrag(null)
        return
      }
      if (chopBox) {
        setChopBox(null)
        setCanvasDrag(null)
        return
      }
      if (tool === 'ruler' && rulerSubMode === 'chop') {
        setRulerSubMode('measure')
        return
      }
      let didCancel = false
      if (tool === 'pin' || tool === 'ruler') {
        onToolChange('inspect')
        didCancel = true
      }
      if (selectedInst || selectedSet.size > 0) {
        clearSelection()
        didCancel = true
      }
      if (selectedModule) {
        onFocusModule('')
        didCancel = true
      }
      if (hoveredModule) {
        setHoveredModule('')
        didCancel = true
      }
      if (selectedBistGroup) {
        onSelectBistGroup?.('')
        didCancel = true
      }
      if (selectedPtPathId) {
        setSelectedPtPathId('')
        didCancel = true
      }
      if (boundDrawMode) {
        setBoundDrawDraft(null)
        setCanvasDrag(null)
        onCancelBoundDrawMode?.()
        didCancel = true
      } else if (selectedUserBoundId) {
        onSelectUserBound?.(null)
        didCancel = true
      }
      if (ctsView?.enabled && onCtsViewChange && (
        ctsView.selectedNodeId !== null ||
        ctsView.selectedSinkIdx !== null ||
        ctsView.selectedDepth !== null ||
        ctsView.selectedBoundId !== null ||
        ctsView.latencyRangePs !== null ||
        ctsView.skewRangePs !== null
      )) {
        onCtsViewChange({
          ...ctsView,
          selectedNodeId: null,
          selectedSinkIdx: null,
          selectedDepth: null,
          selectedBoundId: null,
          latencyRangePs: null,
          skewRangePs: null,
        })
        didCancel = true
      }
      if (
        !didCancel &&
        !e.defaultPrevented &&
        isFullscreen &&
        onToggleFullscreen &&
        (!target || target.isConnected) &&
        !target?.closest('[role="menu"], [role="menubar"], [role="listbox"], [data-radix-popper-content-wrapper], [aria-expanded="true"]') &&
        !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [data-radix-popper-content-wrapper]')
      ) {
        onToggleFullscreen()
      }
      return
    }
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="menubar"], [role="listbox"], [role="combobox"], [role="slider"], [role="tablist"], [role="tab"], [role="tree"], [role="grid"], [aria-expanded="true"]')) return
    if (!pointerInsideRef.current && !inPanel) return
    const mod = e.ctrlKey || e.metaKey
    const key = e.key.toLowerCase()
    if (e.key === ' ') {
      e.preventDefault()
      spaceRef.current = true
      svgRef.current?.classList.add('is-space')
    } else if (mod && key === 'a') {
      e.preventDefault()
      selectByFilter('all')
    } else if (mod && key === 'z') {
      e.preventDefault()
      if (tool === 'ruler' && !e.shiftKey) undoRulers()
      else if (e.shiftKey) redo()
      else undo()
    } else if (mod && key === 'y') {
      e.preventDefault()
      redo()
    } else if (!mod && key === 'k') {
      e.preventDefault()
      if (e.shiftKey) {
        if (rulers.length) commitRulers(() => [])
        setRulerDraft(null)
      } else {
        onToolChange(tool === 'ruler' ? 'inspect' : 'ruler')
      }
    } else if (!mod && key === 'c' && tool === 'ruler') {
      e.preventDefault()
      setRulerSubMode(m => (m === 'chop' ? 'measure' : 'chop'))
      setRulerDraft(null)
    } else if (!mod && key === 'f') {
      stopArrowPan()
      setView({ zoom: 1, panX: 0, panY: 0 })
    } else if (!mod && !e.altKey && ARROW_KEYS.has(e.key)) {
      e.preventDefault()
      if (tool === 'sandbox' && canWrite && activeTargets.length > 0 && !spaceRef.current) {
        const step = (snapUm || 1) * (e.shiftKey ? 10 : 1)
        if (e.key === 'ArrowLeft') nudge(-step, 0)
        else if (e.key === 'ArrowRight') nudge(step, 0)
        else if (e.key === 'ArrowUp') nudge(0, step)
        else if (e.key === 'ArrowDown') nudge(0, -step)
      } else {
        const arrowKey = e.key as ArrowKey
        const ap = arrowPanRef.current
        ap.shift = e.shiftKey
        if (!ap.keys.has(arrowKey)) {
          const stepPx = Math.max(64, Math.min(stageSize.w, stageSize.h) * 0.1) * (e.shiftKey ? 3 : 1)
          const dx = (arrowKey === 'ArrowRight' ? 1 : arrowKey === 'ArrowLeft' ? -1 : 0) * stepPx * k
          const dy = (arrowKey === 'ArrowDown' ? 1 : arrowKey === 'ArrowUp' ? -1 : 0) * stepPx * k
          setView(prev => ({ ...prev, panX: prev.panX + dx, panY: prev.panY + dy }))
          if (ap.keys.size === 0) {
            const now = performance.now()
            ap.holdSince = now
            ap.lastFrame = now
          }
          ap.keys.add(arrowKey)
          startArrowPanLoop()
        }
      }
    }
  }
  const stopDragRef = useRef(stopDrag)
  stopDragRef.current = stopDrag
  const updateZoomBoxRef = useRef(updateZoomBox)
  updateZoomBoxRef.current = updateZoomBox
  const updateBoundDragRef = useRef(updateBoundDrag)
  updateBoundDragRef.current = updateBoundDrag
  useEffect(() => {
    if (isOffscreenCapture) return
    const down = (e: globalThis.KeyboardEvent) => keyRef.current(e, true)
    const up = (e: globalThis.KeyboardEvent) => keyRef.current(e, false)
    const onWindowMouseMove = (e: globalThis.MouseEvent) => {
      const drag = dragRef.current
      if (drag?.kind === 'zoom-box' && !svgRef.current?.contains(e.target as Node | null)) {
        updateZoomBoxRef.current(drag, e.clientX, e.clientY)
      } else if (drag && (drag.kind === 'bound-draw' || drag.kind === 'bound-move' || drag.kind === 'bound-resize')) {
        updateBoundDragRef.current(drag, e.clientX, e.clientY, e.altKey)
      }
    }
    const onWindowMouseUp = (e: globalThis.MouseEvent) => {
      const drag = dragRef.current
      if (drag?.kind === 'ruler-draw') {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (drag?.kind === 'zoom-box' && e.button === 2) {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (drag && (drag.kind === 'bound-draw' || drag.kind === 'bound-move' || drag.kind === 'bound-resize')) {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      }
    }
    const onWindowContextMenu = (e: globalThis.MouseEvent) => {
      if (dragRef.current?.kind === 'zoom-box' || performance.now() < suppressContextMenuUntilRef.current) {
        e.preventDefault()
      }
    }
    const blur = () => {
      spaceRef.current = false
      svgRef.current?.classList.remove('is-space')
      stopArrowPan()
      if (dragRef.current?.kind === 'zoom-box') {
        hideMarquee()
        setCanvasDrag(null)
      } else if (dragRef.current?.kind === 'ruler-draw') {
        setCanvasDrag(null)
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
      } else if (
        dragRef.current?.kind === 'bound-draw'
        || dragRef.current?.kind === 'bound-move'
        || dragRef.current?.kind === 'bound-resize'
      ) {
        setCanvasDrag(null)
        setBoundDrawDraft(null)
        setBoundTransformDraft(null)
      }
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('mousemove', onWindowMouseMove)
    window.addEventListener('mouseup', onWindowMouseUp)
    window.addEventListener('contextmenu', onWindowContextMenu)
    window.addEventListener('blur', blur)
    return () => {
      stopArrowPan()
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('mousemove', onWindowMouseMove)
      window.removeEventListener('mouseup', onWindowMouseUp)
      window.removeEventListener('contextmenu', onWindowContextMenu)
      window.removeEventListener('blur', blur)
    }
  }, [isOffscreenCapture])

  function transformSelected(fn: (m: EffectiveMacroBox) => Partial<MacroOverride>) {
    if (!activeTargets.length) return
    const next = new Map(overrides)
    for (const cur of activeTargets) {
      if (cur.locked) continue
      const prevOv = next.get(cur.inst_name)
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: cur.llx,
        lly: cur.lly,
        orient: cur.orient,
        halo_um: prevOv?.halo_um ?? cur.halo_um,
        locked: cur.locked,
        ...fn(cur),
      })
    }
    onOverridesChange(next)
  }

  function toggleLockSelected() {
    if (!activeTargets.length) return
    const targetLocked = !allSelectedLocked
    const next = new Map(overrides)
    for (const cur of activeTargets) {
      const prevOv = next.get(cur.inst_name)
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: cur.llx,
        lly: cur.lly,
        orient: cur.orient,
        halo_um: prevOv?.halo_um ?? cur.halo_um,
        locked: targetLocked,
      })
    }
    onOverridesChange(next)
  }

  function alignEdges(edge: AlignEdge) {
    if (activeTargets.length < 2) return
    const horizontal = edge === 'left' || edge === 'right' || edge === 'hcenter'
    const keyOf = (m: EffectiveMacroBox) => {
      const b = macroBox(m)
      switch (edge) {
        case 'left': return b.x0
        case 'right': return b.x1
        case 'hcenter': return (b.x0 + b.x1) / 2
        case 'bottom': return b.y0
        case 'top': return b.y1
        default: return (b.y0 + b.y1) / 2
      }
    }
    const lockedAnchor = activeTargets.find(m => m.locked)
    const values = activeTargets.map(keyOf)
    const refVal = lockedAnchor
      ? keyOf(lockedAnchor)
      : edge === 'left' || edge === 'bottom'
        ? Math.min(...values)
        : edge === 'right' || edge === 'top'
          ? Math.max(...values)
          : values.reduce((a, b) => a + b, 0) / values.length
    const next = new Map(overrides)
    for (const m of activeTargets) {
      if (m.locked) continue
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const size = horizontal ? ow : oh
      const start = edge === 'right' || edge === 'top' ? refVal - size : edge === 'hcenter' || edge === 'vcenter' ? refVal - size / 2 : refVal
      const prevOv = next.get(m.inst_name)
      next.set(m.inst_name, {
        inst_name: m.inst_name,
        llx: horizontal ? round2(start) : m.llx,
        lly: horizontal ? m.lly : round2(start),
        orient: m.orient,
        halo_um: prevOv?.halo_um ?? m.halo_um,
        locked: false,
      })
    }
    onOverridesChange(next)
  }

  function stackSelected(axis: 'x' | 'y') {
    if (activeTargets.length < 2) return
    const gap = Math.max(0, Number(channelGapUm) || 0)
    const sorted = [...activeTargets].sort((a, b) => axis === 'x' ? a.llx - b.llx : a.lly - b.lly)
    const anchor = sorted.find(m => m.locked) || sorted[0]
    let cursor = axis === 'x' ? anchor.llx : anchor.lly
    const next = new Map(overrides)
    for (const m of sorted) {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const prevOv = next.get(m.inst_name)
      if (!m.locked) {
        if (axis === 'x') {
          next.set(m.inst_name, { inst_name: m.inst_name, llx: Number(cursor.toFixed(2)), lly: anchor.lly, orient: m.orient, halo_um: prevOv?.halo_um ?? m.halo_um, locked: false })
        } else {
          next.set(m.inst_name, { inst_name: m.inst_name, llx: anchor.llx, lly: Number(cursor.toFixed(2)), orient: m.orient, halo_um: prevOv?.halo_um ?? m.halo_um, locked: false })
        }
      } else {
        cursor = axis === 'x' ? m.llx : m.lly
      }
      cursor += (axis === 'x' ? ow : oh) + gap
    }
    onOverridesChange(next)
  }

  function selectByFilter(filter: 'all' | 'sram' | 'non_sram' | 'master' | 'bist') {
    const primary = activeTargets[0]
    const matched = sandbox.effectiveMacros.filter(m => {
      if (filter === 'sram') return m.kind === 'sram'
      if (filter === 'non_sram') return m.kind !== 'sram'
      if (filter === 'master') return Boolean(primary) && m.master === primary.master
      if (filter === 'bist') return Boolean(primary?.bist_group) && m.bist_group === primary.bist_group
      return true
    })
    setSelectedSet(new Set(matched.map(m => m.inst_name)))
    const focus = (filter === 'master' || filter === 'bist') && primary ? primary : matched[0]
    if (focus) onSelectInst(focus.inst_name)
  }

  function placePopover() {
    const stage = stageRef.current
    const pop = popoverRef.current
    if (!stage || !pop) return
    const r = stage.getBoundingClientRect()
    const x = pointerRef.current.x - r.left
    const y = pointerRef.current.y - r.top
    let left = x + 16
    let top = y + 18
    if (left + pop.offsetWidth > r.width - 8) left = x - 16 - pop.offsetWidth
    if (top + pop.offsetHeight > r.height - 8) top = y - 14 - pop.offsetHeight
    pop.style.transform = `translate(${Math.round(Math.max(8, left))}px, ${Math.round(Math.max(8, top))}px)`
  }

  function handleLegendInteracting(active: boolean) {
    legendInteractingRef.current = active
    setLegendInteracting(active)
    if (active) setHoveredName('')
  }

  function onMacroHover(e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    if (dragRef.current || flowDragRef.current || legendInteractingRef.current || tool === 'ruler') {
      if (hoveredName) setHoveredName('')
      return
    }
    if (hoveredPinId !== null) setHoveredPinId(null)
    if (hoveredName !== macro.inst_name) setHoveredName(macro.inst_name)
    else placePopover()
  }

  function onPinHover(e: MouseEvent<SVGGElement>, pinEntry: VisiblePinEntry) {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    if (dragRef.current || flowDragRef.current || tool === 'ruler') {
      if (hoveredPinId !== null) setHoveredPinId(null)
      return
    }
    if (hoveredName) setHoveredName('')
    if (hoveredPinId !== pinEntry.id) setHoveredPinId(pinEntry.id)
    else placePopover()
  }

  function onPtPathHover(e: MouseEvent<SVGElement>, pathId: string) {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    if (dragRef.current || flowDragRef.current || legendInteractingRef.current || tool === 'ruler') {
      if (hoveredPtPathId) setHoveredPtPathId('')
      if (hoveredPtOnCanvas) setHoveredPtOnCanvas(false)
      return
    }
    if (hoveredName) setHoveredName('')
    if (hoveredPinId !== null) setHoveredPinId(null)
    if (!hoveredPtOnCanvas) setHoveredPtOnCanvas(true)
    if (hoveredPtPathId !== pathId) setHoveredPtPathId(pathId)
    else placePopover()
  }

  const hoveredPin = hoveredPinId !== null ? visiblePins.find(item => item.id === hoveredPinId) : undefined
  const hoveredPtPath = hoveredPtOnCanvas && hoveredPtPathId ? visiblePtPaths.find(item => item.path.id === hoveredPtPathId) : undefined

  useLayoutEffect(() => {
    if (hoveredName || hoveredPin || hoveredPtPath) placePopover()
  }, [hoveredName, hoveredPin?.id, hoveredPin?.clusterCount, hoveredPtPath?.path.id])

  function downloadClientExport(format: 'innovus' | 'icc2' | 'csv') {
    const content = generateClientTcl(scene, overrides, format, proposalTitle || 'Designer_Draft', onlyChangedTcl)
    const ext = format === 'csv' ? 'csv' : 'tcl'
    const suffix = onlyChangedTcl ? '_delta' : ''
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${scene.design_name}_${scene.fp_ver}_${format}${suffix}.${ext}`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const matchedAhbCount = useMemo(() => {
    if (!ahbHighlightInsts || ahbHighlightInsts.size === 0) return 0
    let count = 0
    for (const m of sandbox.effectiveMacros) {
      const sn = m.inst_name.split('/').pop() || m.inst_name
      if (ahbHighlightInsts.has(m.inst_name) || ahbHighlightInsts.has(sn)) count++
    }
    return count
  }, [ahbHighlightInsts, sandbox.effectiveMacros])

  const hovered = hoveredName ? sandbox.effectiveMacros.find(m => m.inst_name === hoveredName) : undefined
  const hoveredIsAhb = Boolean(
    hovered && ahbHighlightInsts && ahbHighlightInsts.size > 0 &&
    (ahbHighlightInsts.has(hovered.inst_name) || ahbHighlightInsts.has(hovered.inst_name.split('/').pop() || hovered.inst_name)),
  )
  const baseLayerItems = allowReviewTools
    ? LAYER_ITEMS
    : LAYER_ITEMS.filter(item => item.key !== 'reviewPins' && item.key !== 'datapaths')
  const layerItems = compareScene ? [...baseLayerItems, { key: 'diffOverlay' as const, label: `이전 버전 윤곽 (${compareScene.fp_ver})` }] : baseLayerItems
  const layersOn = layerItems.filter(item => layers[item.key]).length
  const hasWarnings = sandbox.outOfBounds.size > 0 || sandbox.overlapping.size > 0
  const hasModLegend =
    Boolean(cellPackStore && cellLegendItems.length > 0)
    || Boolean(!cellPackStore && moduleShapes.length > 0)
    || Boolean(!ctsActive && colorBy === 'bist' && bistVisualGroups.length > 0)
  const hasCtsLegend = Boolean(ctsPackStore && ctsView?.enabled)
  const focusLegend = (panel: 'mod' | 'cts' | 'pt') => {
    setFrontLegend(panel)
    onFocusFloatingPanel?.(panel)
  }
  const toggleModLegend = () => {
    setModLegendOpen(v => {
      const next = !v
      if (next) focusLegend('mod')
      return next
    })
  }
  const toggleCtsLegend = () => {
    setCtsLegendOpen(v => {
      const next = !v
      if (next) focusLegend('cts')
      return next
    })
  }
  const togglePtPanel = () => {
    setPtPanelOpen(v => {
      const next = !v
      if (next) focusLegend('pt')
      return next
    })
  }
  const modLegendZIndex = floatingPanelZIndex?.mod ?? (frontLegend === 'mod' ? 14 : 13)
  const ctsLegendZIndex = floatingPanelZIndex?.cts ?? (frontLegend === 'cts' ? 14 : 13)
  const ptLegendZIndex = floatingPanelZIndex?.pt ?? (frontLegend === 'pt' ? 15 : 13)
  const baseRightEdge =
    isFullscreen && floatingNavRightSpan > 0 && stageSize.w >= floatingNavRightSpan + 300
      ? floatingNavRightSpan + 10
      : 12
  const ctsDefaultRight =
    hasModLegend && modLegendRightSpan > 0 && stageSize.w >= modLegendRightSpan + 220
      ? modLegendRightSpan + 10
      : baseRightEdge
  const ptDefaultRight =
    hasModLegend && modLegendRightSpan > 0 && stageSize.w >= modLegendRightSpan + 360
      ? modLegendRightSpan + 10
      : baseRightEdge
  const hasViewerTabbar = Boolean(viewerTabs && viewerTabs.length > 0)

  const gridMinor = niceStep(k * 22)
  const gridMajor = gridMinor * 5
  const scaleUm = niceStep(k * 110)
  const diePoints = scene.die_polygon.map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ')

  return (
    <div ref={panelRef} className={isOffscreenCapture ? 'fp-offscreen-panel' : 'fp-canvas-panel'}>
      {!isOffscreenCapture && (
        <>
      {viewerTabs && viewerTabs.length > 0 && (
        <div
          className={`fp-view-tabbar${tabDragState ? ' is-dragging-tabs' : ''}`}
          role="tablist"
          aria-label="도면 뷰 탭"
          onContextMenu={e => {
            if (!onViewerTabContextMenu) return
            e.preventDefault()
            onViewerTabContextMenu(activeViewerTabId || viewerTabs[0]?.id || '', { clientX: e.clientX, clientY: e.clientY })
          }}
        >
          <div ref={tabTrackRef} className="fp-view-tabs-track">
            {viewerTabs.map((t, idx) => {
              const isActive = t.id === activeViewerTabId
              const isPending = pendingViewerTabId === t.id
              const canRename = Boolean(t.renameable && onRenameViewerTab)
              const isEditing = canRename && renamingTabId === t.id
              const isDragged = tabDragState?.tabId === t.id
              const hasEffectiveDrop = Boolean(
                tabDragState
                && tabDragState.insertSlot !== tabDragState.fromIndex
                && tabDragState.insertSlot !== tabDragState.fromIndex + 1,
              )
              const isDropBefore = hasEffectiveDrop && tabDragState!.insertSlot === idx
              const isDropAfter = hasEffectiveDrop && idx === viewerTabs.length - 1 && tabDragState!.insertSlot === viewerTabs.length
              const tabTooltip = canRename
                ? `${t.title || t.label}${isActive ? ' · 이름 클릭하여 변경' : ' · 더블클릭으로 이름 변경'}`
                : (t.title || t.label)
              return (
                <div
                  key={t.id}
                  data-tab-id={t.id}
                  ref={el => {
                    if (el) tabElsRef.current.set(t.id, el)
                    else tabElsRef.current.delete(t.id)
                    if (isActive) activeTabElRef.current = el
                  }}
                  className={
                    `fp-vtab is-${t.kind}`
                    + `${isActive ? ' is-active' : ''}`
                    + `${isPending ? ' is-pending' : ''}`
                    + `${isEditing ? ' is-editing' : ''}`
                    + `${isDragged ? ' is-dragging' : ''}`
                    + `${isDropBefore ? ' is-drop-before' : ''}`
                    + `${isDropAfter ? ' is-drop-after' : ''}`
                  }
                  onPointerDown={e => handleTabPointerDown(e, t, idx)}
                  onContextMenu={e => {
                    if (!onViewerTabContextMenu) return
                    e.preventDefault()
                    e.stopPropagation()
                    onViewerTabContextMenu(t.id, { clientX: e.clientX, clientY: e.clientY })
                  }}
                >
                  {isEditing ? (
                    <div className="fp-vtab-btn is-editing" role="tab" aria-selected={isActive}>
                      {isPending ? (
                        <LoaderCircle size={11} className="spin fp-vtab-spin" aria-hidden="true" />
                      ) : (
                        <span className={`fp-vtab-dot${t.ctsActive ? ' is-cts' : ''}`} aria-hidden="true" />
                      )}
                      <input
                        ref={renameInputRef}
                        type="text"
                        size={14}
                        className="fp-vtab-rename-input"
                        value={renameDraft}
                        maxLength={60}
                        aria-label="Window 탭 이름 변경"
                        onChange={e => setRenameDraft(e.target.value)}
                        onBlur={() => commitRenamingTab(t.id)}
                        onKeyDown={e => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            commitRenamingTab(t.id)
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            e.stopPropagation()
                            cancelRenamingTab()
                          }
                        }}
                        onPointerDown={e => e.stopPropagation()}
                        onClick={e => e.stopPropagation()}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className="fp-vtab-btn"
                      title={tabTooltip}
                      onClick={() => {
                        if (suppressTabClickRef.current) return
                        onSelectViewerTab?.(t.id)
                      }}
                      onDoubleClick={e => {
                        if (suppressTabClickRef.current) return
                        if (canRename) {
                          e.stopPropagation()
                          startRenamingTab(t)
                        }
                      }}
                      onMouseDown={e => {
                        if (e.button === 1 && t.closable && onCloseViewerTab) {
                          e.preventDefault()
                          onCloseViewerTab(t.id)
                        }
                      }}
                    >
                      {isPending ? (
                        <LoaderCircle size={11} className="spin fp-vtab-spin" aria-hidden="true" />
                      ) : t.badge ? (
                        <span className={`fp-vtab-badge is-${t.kind}`}>{t.badge}</span>
                      ) : (
                        <span className={`fp-vtab-dot${t.ctsActive ? ' is-cts' : ''}`} aria-hidden="true" />
                      )}
                      <span
                        className={`fp-vtab-label${canRename && isActive ? ' is-renameable' : ''}`}
                        title={canRename && isActive ? `${t.title || t.label} · 클릭하여 이름 변경` : undefined}
                        onClick={e => {
                          if (suppressTabClickRef.current) {
                            e.stopPropagation()
                            return
                          }
                          if (canRename && isActive) {
                            e.stopPropagation()
                            startRenamingTab(t)
                          }
                        }}
                      >
                        {t.label}
                      </span>
                      {t.ctsActive && t.kind === 'window' && <span className="fp-vtab-cts">CTS</span>}
                      {t.subBadge && <span className="fp-vtab-sub">{t.subBadge}</span>}
                    </button>
                  )}
                  {t.closable && onCloseViewerTab && (
                    <button
                      type="button"
                      className="fp-vtab-close"
                      aria-label={`${t.badge ? `${t.badge} ` : ''}${t.label} 탭 닫기`}
                      title="탭 닫기"
                      onPointerDown={e => e.stopPropagation()}
                      onClick={e => {
                        e.stopPropagation()
                        onCloseViewerTab(t.id)
                      }}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )
            })}
          </div>
          {tabDragState && (() => {
            const dragTab = viewerTabs.find(t => t.id === tabDragState.tabId)
            if (!dragTab) return null
            const isDragActive = dragTab.id === activeViewerTabId
            const ghostTop = Math.round(tabDragState.top + Math.max(-5, Math.min(5, tabDragState.pointerY - tabDragState.startY)))
            const rawLeft = tabDragState.pointerX - tabDragState.offsetX
            const maxLeft = Math.max(tabDragState.trackLeft, tabDragState.trackRight - tabDragState.width)
            const ghostLeft = Math.round(Math.max(tabDragState.trackLeft, Math.min(maxLeft, rawLeft)))
            const clampedIndX = tabDragState.indicatorX !== null
              ? Math.round(Math.max(tabDragState.trackLeft + 1, Math.min(tabDragState.trackRight - 2, tabDragState.indicatorX)))
              : null
            return (
              <>
                <div
                  className={`fp-vtab-drag-ghost is-${dragTab.kind}${isDragActive ? ' is-active' : ''}`}
                  style={{
                    left: `${ghostLeft}px`,
                    top: `${ghostTop}px`,
                    width: `${Math.round(tabDragState.width)}px`,
                    height: `${Math.round(tabDragState.height)}px`,
                  }}
                  aria-hidden="true"
                >
                  {dragTab.badge ? (
                    <span className={`fp-vtab-badge is-${dragTab.kind}`}>{dragTab.badge}</span>
                  ) : (
                    <span className={`fp-vtab-dot${dragTab.ctsActive ? ' is-cts' : ''}`} />
                  )}
                  <span className="fp-vtab-label">{dragTab.label}</span>
                  {dragTab.ctsActive && dragTab.kind === 'window' && <span className="fp-vtab-cts">CTS</span>}
                  {dragTab.subBadge && <span className="fp-vtab-sub">{dragTab.subBadge}</span>}
                </div>
                {clampedIndX !== null && (
                  <div
                    className="fp-vtab-drop-line"
                    style={{
                      left: `${clampedIndX}px`,
                      top: `${Math.round(tabDragState.top + 2)}px`,
                      height: `${Math.max(18, Math.round(tabDragState.height - 4))}px`,
                    }}
                    aria-hidden="true"
                  />
                )}
              </>
            )
          })()}
          {onAddWindowTab && (
            <button
              type="button"
              className="fp-vtab-add"
              title="새 Window 탭 열기"
              aria-label="새 Window 탭 열기"
              onClick={onAddWindowTab}
            >
              <Plus size={13} aria-hidden="true" />
            </button>
          )}
          {(tabbarExtraActions || onToggleFullscreen || (isFullscreen && fullscreenContextLabel)) && (
            <div className="fp-view-tabbar-actions">
              {isFullscreen && fullscreenContextLabel && (
                <span className="fp-fs-context-pill" title={fullscreenContextLabel}>{fullscreenContextLabel}</span>
              )}
              {tabbarExtraActions}
              {onToggleFullscreen && (
                <button
                  type="button"
                  className={`fp-vtab-action-btn fp-fs-toggle-btn${isFullscreen ? ' is-on' : ''}`}
                  aria-pressed={isFullscreen}
                  title={isFullscreen ? '전체화면 모드 종료 (Esc)' : '전체화면 모드 켜기 (우측 네비게이션 플로팅)'}
                  onClick={onToggleFullscreen}
                >
                  {isFullscreen ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
                  <span>{isFullscreen ? '전체화면 종료' : '전체화면'}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div className="fp-canvas-toolbar" role="toolbar" aria-label="도면 도구">
        <div className="fp-seg" role="group" aria-label="도구">
          <button type="button" aria-pressed={tool === 'inspect'} onClick={() => onToolChange('inspect')}>
            <MousePointer2 size={14} aria-hidden="true" />선택
          </button>
          <button
            type="button"
            aria-pressed={tool === 'ruler'}
            title="자 · Chop 거리 측정 (단축키 K · 모두 지우기 Shift+K)"
            onClick={() => onToolChange(tool === 'ruler' ? 'inspect' : 'ruler')}
          >
            <Ruler size={14} aria-hidden="true" />자
            {rulers.length > 0 && <span className="fp-menu-count">{rulers.length}</span>}
          </button>
          {canWrite && allowReviewTools && (
            <button type="button" aria-pressed={tool === 'pin'} onClick={() => onToolChange('pin')}>
              <MapPin size={14} aria-hidden="true" />리뷰 핀
            </button>
          )}
          <button type="button" aria-pressed={tool === 'sandbox'} onClick={() => onToolChange('sandbox')}>
            <Move size={14} aria-hidden="true" />Macro 배치
          </button>
        </div>

        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger asChild>
            <button type="button" className="fp-menu-trigger">
              <Layers size={14} aria-hidden="true" />레이어<span className="fp-menu-count">{layersOn}/{layerItems.length}</span>
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="fp-layer-menu" align="start" sideOffset={6} collisionPadding={12}>
              <DropdownMenu.Label className="fp-layer-menu-label">색상 기준</DropdownMenu.Label>
              <DropdownMenu.RadioGroup value={colorBy} onValueChange={value => onColorByChange(value as ColorBy)}>
                {([
                  ['kind', '매크로 종류', true],
                  ['bist', 'BIST 그룹', scene.bist_summary.length > 0],
                ] as const).map(([value, label, enabled]) => (
                  <DropdownMenu.RadioItem key={value} value={value} disabled={!enabled} className="fp-layer-option" onSelect={e => e.preventDefault()}>
                    <svg className="fp-layer-swatch" viewBox="0 0 16 16" aria-hidden="true">
                      {value === 'kind' && <><rect x="1.5" y="1.5" width="6" height="6" className="sw-box" /><rect x="8.5" y="8.5" width="6" height="6" className="sw-ip" /></>}
                      {value === 'bist' && <><rect x="1.5" y="1.5" width="6" height="6" className="sw-b1" /><rect x="8.5" y="8.5" width="6" height="6" className="sw-b2" /></>}
                    </svg>
                    <span>{label}</span>
                    <DropdownMenu.ItemIndicator className="fp-layer-check"><Check size={14} aria-hidden="true" /></DropdownMenu.ItemIndicator>
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
              <DropdownMenu.Separator className="fp-layer-sep" />
              <DropdownMenu.Label className="fp-layer-menu-label">Std-Cell Heatmap</DropdownMenu.Label>
              <DropdownMenu.RadioGroup value={densityMap} onValueChange={value => selectDensityMap(normalizeDensityMapMode(value))}>
                {DENSITY_MODE_ORDER.map(mode => {
                  const meta = DENSITY_MAP_META[mode]
                  const vtMissing = isVtDensityMapMode(mode) && !hasVtData
                  const driveMissing = isDriveDensityMapMode(mode) && !hasDriveData
                  const routingMissing = mode === 'routing_density' && !routingPackStore
                  const disabled = vtMissing || driveMissing || routingMissing
                  const label = mode === 'routing_density' && routingPackStore
                    ? `Routing Density (${routingPackStore.index.grid_cols}×${routingPackStore.index.grid_rows})`
                    : `${meta.label}${(vtMissing || driveMissing) ? ' (없음)' : ''}`
                  return (
                    <DropdownMenu.RadioItem
                      key={mode}
                      value={mode}
                      disabled={disabled}
                      title={
                        vtMissing
                          ? 'DEF VT 그리드 또는 Area CSV 연결 시 표시됩니다'
                          : driveMissing
                            ? 'DEF Drive 그리드 또는 Area CSV 연결 시 표시됩니다'
                            : undefined
                      }
                      className="fp-layer-option"
                      onSelect={e => e.preventDefault()}
                    >
                      <DensitySwatch mode={mode} />
                      <span>{label}</span>
                      <DropdownMenu.ItemIndicator className="fp-layer-check"><Check size={14} aria-hidden="true" /></DropdownMenu.ItemIndicator>
                    </DropdownMenu.RadioItem>
                  )
                })}
              </DropdownMenu.RadioGroup>
              <DropdownMenu.Separator className="fp-layer-sep" />
              <DropdownMenu.Label className="fp-layer-menu-label">표시 레이어</DropdownMenu.Label>
              {layerItems.map(item => (
                <DropdownMenu.CheckboxItem
                  key={item.key}
                  className="fp-layer-option"
                  checked={layers[item.key]}
                  onCheckedChange={checked => {
                    const on = checked === true
                    setLayers(prev => {
                      if (item.key === 'pinLabels' && on && !prev.pins) {
                        return { ...prev, pins: true, pinLabels: true }
                      }
                      if (item.key === 'pins' && !on && prev.pinLabels) {
                        return { ...prev, pins: false, pinLabels: false }
                      }
                      return { ...prev, [item.key]: on }
                    })
                  }}
                  onSelect={e => e.preventDefault()}
                >
                  <LayerSwatch layer={item.key} />
                  <span>{item.label}</span>
                  <DropdownMenu.ItemIndicator className="fp-layer-check"><Check size={14} aria-hidden="true" /></DropdownMenu.ItemIndicator>
                </DropdownMenu.CheckboxItem>
              ))}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        {viewerPresetSlot}

        {(densityMap === 'cell_fc' || densityMap === 'vt_ratio' || densityMap === 'drive_strength') && !ctsActive && (
          <div className="fp-density-chip" title={`${DENSITY_MAP_META[densityMap].label} 활성 중 — 클릭하여 끄기`}>
            <DensitySwatch mode={densityMap} />
            <span>
              {densityMapResult?.vtBreakdown
                ? (() => {
                    const vb = densityMapResult.vtBreakdown
                    if (vb.splitLlp && vb.focusClass !== 'all') {
                      const cls = VT_DETAIL_CLASS_MAP[vb.focusClass].label
                      return isVtLvtFocus(vb.focusClass)
                        ? `Vth(${cls}) · 목표 ${formatVtPct(vb.targetLvtPct)}%`
                        : `Vth · ${cls}`
                    }
                    return vb.splitLlp
                      ? `Vth(LLP) · 목표 ${formatVtPct(vb.targetLvtPct)}%`
                      : `Vth · 목표 ${formatVtPct(vb.targetLvtPct)}%`
                  })()
                : densityMap === 'drive_strength'
                  ? DRIVE_FOCUS_META[driveFocusBucket].shortLabel
                  : DENSITY_MAP_META[densityMap].shortLabel}
              {(isVtDensityMapMode(densityMap) || isDriveDensityMapMode(densityMap)) && !densityMapResult && !densityDeltaOn ? ' (데이터 없음)' : ''}
            </span>
            <button type="button" className="fp-preset-x" aria-label="Heatmap 끄기" onClick={() => selectDensityMap('off')}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {routingPackStore && (
          <button
            type="button"
            className={`fp-menu-trigger fp-cts-tb-btn${densityMap === 'routing_density' && !ctsActive ? ' is-on' : ''}`}
            aria-pressed={densityMap === 'routing_density' && !ctsActive}
            title={`고해상도 Routing Density (${routingPackStore.index.grid_cols}×${routingPackStore.index.grid_rows} · ${routingPackStore.index.totals.metal_layer_count} 메탈 레이어) 켜기/끄기`}
            onClick={() => {
              const turningOn = !(densityMap === 'routing_density' && !ctsActive)
              if (turningOn) {
                if (ctsView?.enabled && onCtsViewChange) onCtsViewChange({ ...ctsView, enabled: false })
                if (densityDeltaOn && onDensityDeltaChange) onDensityDeltaChange(false)
                setDensityMap('routing_density')
              } else {
                setDensityMap('off')
              }
            }}
          >
            <Route size={14} aria-hidden="true" />
            Routing {routingPackStore.index.grid_cols}²
            <span className="fp-menu-count">{routingPackStore.index.totals.metal_layer_count}L</span>
          </button>
        )}

        {ctsPackStore && ctsView && onCtsViewChange && (
          <div className="fp-cts-tb-group" role="group" aria-label="CTS Clock Tree 분석">
            <button
              type="button"
              className={`fp-menu-trigger fp-cts-tb-btn${ctsView.enabled ? ' is-on' : ''}`}
              aria-pressed={ctsView.enabled}
              title="Clock Tree 오버레이(Depth별 색칠 · Sink-Pin · Clock Routing · Bounds) 켜기/끄기"
              onClick={() => onCtsViewChange({ ...ctsView, enabled: !ctsView.enabled })}
            >
              <GitBranch size={14} aria-hidden="true" />
              CTS · Clock Tree
              <span className="fp-menu-count">{ctsPackStore.index.totals.clock_count}</span>
            </button>
            {ctsView.enabled && onToggleCtsDock && (
              <>
                <button
                  type="button"
                  className={`fp-menu-trigger fp-cts-dock-btn${ctsDockOpen && ctsDockTab === 'sinks' ? ' is-on' : ''}`}
                  aria-pressed={ctsDockOpen && ctsDockTab === 'sinks'}
                  title="오른쪽 패널에서 Sink Pins 테이블 · 클럭 경로 추적 보기"
                  onClick={() => onToggleCtsDock('sinks')}
                >
                  Sink Pins
                  <span className="fp-menu-count">{ctsPackStore.uniqueSinkCount.toLocaleString()}</span>
                </button>
                <button
                  type="button"
                  className={`fp-menu-trigger fp-cts-dock-btn${ctsDockOpen && ctsDockTab === 'tree' ? ' is-on' : ''}`}
                  aria-pressed={ctsDockOpen && ctsDockTab === 'tree'}
                  title="오른쪽 패널에서 Clock Tree 계층도 · Latency Graph 보기"
                  onClick={() => onToggleCtsDock('tree')}
                >
                  Clock Tree
                </button>
              </>
            )}
          </div>
        )}

        <button
          type="button"
          className={`fp-menu-trigger fp-timing-tb-btn${ptPanelOpen || visiblePtPaths.length > 0 ? ' is-on' : ''}`}
          aria-pressed={ptPanelOpen}
          title={ptPaths.length > 0
            ? 'PrimeTime Timing 경로 패널 열기/닫기'
            : 'PrimeTime Timing Report를 붙여넣어 도면에 Start → End 경로를 표시합니다'}
          onClick={() => {
            if (ptPaths.length === 0) {
              setPtImportOpen(true)
            } else {
              togglePtPanel()
            }
          }}
        >
          <Route size={14} aria-hidden="true" />
          <span>PT Timing</span>
          {ptPaths.length > 0 && (
            <span className="fp-menu-count">{visiblePtPaths.length}/{ptPaths.length}</span>
          )}
        </button>

        {activeChecklistBanner ? (
          <div className="fp-preset-chip" title={`${activeChecklistBanner.badgeLabel} (${activeChecklistBanner.itemTitle}) Cell 뷰어 화면 편집 중 — 도면 변경이 Confluence 스크린샷에 자동 반영됩니다`}>
            <span className="fp-preset-dot" aria-hidden="true" />
            {viewerTabs && viewerTabs.length > 0 ? (
              <span>
                <strong>{activeChecklistBanner.badgeLabel}</strong>
                {activeChecklistBanner.viewCount > 1 ? ` (${activeChecklistBanner.viewIndex + 1}/${activeChecklistBanner.viewCount})` : ''}
                <small className="fp-preset-hint"> · 자동 반영</small>
              </span>
            ) : (
              <span>
                <strong>{activeChecklistBanner.badgeLabel}</strong> {activeChecklistBanner.viewCaption}
                {activeChecklistBanner.viewCount > 1 ? ` (${activeChecklistBanner.viewIndex + 1}/${activeChecklistBanner.viewCount})` : ''}
                <small className="fp-preset-hint"> · 자동 반영</small>
              </span>
            )}
            {onAddActiveChecklistView && (
              <button type="button" className="fp-preset-cap" onClick={onAddActiveChecklistView}>
                <Plus size={12} aria-hidden="true" />뷰 추가
              </button>
            )}
            {!(viewerTabs && viewerTabs.length > 0) && onClearChecklistView && (
              <button type="button" className="fp-preset-x" aria-label="뷰 편집 종료" onClick={onClearChecklistView}>
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        ) : (
          canWrite && allowReviewTools && onAddCustomView && (
            <button
              type="button"
              className="fp-toolbar-add-view-btn"
              title="현재 도면 화면(색칠·확대·레이어 포함)을 Confluence Floorplan 스크린샷 뷰로 추가합니다"
              onClick={onAddCustomView}
            >
              <Plus size={13} aria-hidden="true" />
              <span>Confluence 뷰 추가</span>
              {customViewCount > 0 && <span className="fp-menu-count">{customViewCount}</span>}
            </button>
          )
        )}

        {compareScene && layers.diffOverlay && (
          <span className="fp-compare-note" title={`${compareScene.fp_ver} 윤곽 비교 중`}>
            <i aria-hidden="true" />
            {compareScene.fp_ver.includes('@') ? compareScene.fp_ver.split('@').pop()!.toUpperCase() : compareScene.fp_ver} 윤곽 비교 중
          </span>
        )}
        {compareScene && !ctsActive && onDensityDeltaChange && (
          <button
            type="button"
            className={`fp-delta-btn${densityDeltaOn ? ' is-active' : ''}`}
            aria-pressed={densityDeltaOn}
            title="비교 대상 대비 Std-cell 밀도 증감(현재 − 비교) 히트맵을 토글합니다"
            onClick={() => onDensityDeltaChange(!densityDeltaOn)}
          >
            Δ 밀도
          </button>
        )}

        {!hasViewerTabbar && onToggleFullscreen && (
          <div className="fp-toolbar-legend-toggles" role="group" aria-label="화면 표시">
            <button
              type="button"
              className={`fp-menu-trigger fp-legend-tb-btn fp-fs-toggle-btn${isFullscreen ? ' is-on' : ''}`}
              aria-pressed={isFullscreen}
              title={isFullscreen ? '전체화면 모드 종료 (Esc)' : '전체화면 모드 켜기 (우측 네비게이션 플로팅)'}
              onClick={onToggleFullscreen}
            >
              {isFullscreen ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
              <span>{isFullscreen ? '전체화면 종료' : '전체화면'}</span>
            </button>
          </div>
        )}
      </div>
        </>
      )}

      <div
        ref={stageRef}
        className={isOffscreenCapture ? 'fp-offscreen-stage' : `fp-svg-stage${draggingFlowId ? ' is-flow-dragging' : ''}${legendInteracting ? ' is-legend-interacting' : ''}`}
        tabIndex={isOffscreenCapture ? undefined : -1}
        style={isOffscreenCapture ? { width: stageSize.w, height: stageSize.h } : (isFullscreen || fillContainer) ? undefined : { height: stageHeight }}
        onMouseEnter={isOffscreenCapture ? undefined : () => { pointerInsideRef.current = true }}
        onMouseLeave={isOffscreenCapture ? undefined : () => { pointerInsideRef.current = false }}
      >
        <svg
          ref={svgRef}
          viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
          preserveAspectRatio="none"
          className={`fp-svg mode-${tool}${tool === 'ruler' && rulerSubMode === 'chop' ? ' is-chop' : ''}${boundDrawMode ? ' is-bound-draw' : ''}`}
          onMouseDown={onCanvasMouseDown}
          onContextMenu={e => e.preventDefault()}
          onDoubleClick={onCanvasDoubleClick}
          onMouseMove={onMouseMove}
          onMouseUp={e => stopDrag(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)}
          onMouseLeave={e => {
            const dk = dragRef.current?.kind
            if (
              dk !== 'ruler-draw'
              && dk !== 'zoom-box'
              && dk !== 'bound-draw'
              && dk !== 'bound-move'
              && dk !== 'bound-resize'
            ) {
              stopDrag(e.clientX, e.clientY, e.altKey, e.shiftKey)
            }
            setHoveredName('')
            setHoveredPinId(null)
            setHoveredPtPathId('')
            setHoveredPtOnCanvas(false)
            setRulerSnapPreview(null)
            setChopHover(null)
            setSinkTipPos(null)
            onCtsHoverSink?.(null)
            if (readoutRef.current) readoutRef.current.textContent = '—'
          }}
        >
          <defs>
            <pattern id={`${uid}-grid-minor`} width={gridMinor} height={gridMinor} patternUnits="userSpaceOnUse">
              <path d={`M ${gridMinor} 0 L 0 0 0 ${gridMinor}`} className="fp-grid-minor" strokeWidth={px(2)} />
            </pattern>
            <pattern id={`${uid}-grid-major`} width={gridMajor} height={gridMajor} patternUnits="userSpaceOnUse">
              <path d={`M ${gridMajor} 0 L 0 0 0 ${gridMajor}`} className="fp-grid-major" strokeWidth={px(2)} />
            </pattern>
            <pattern id={`${uid}-hatch-danger`} width={px(6)} height={px(6)} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1={0} y1={0} x2={0} y2={px(6)} className="fp-hatch-danger" strokeWidth={px(1.25)} />
            </pattern>
            <pattern id={`${uid}-hatch-warn`} width={px(7)} height={px(7)} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1={0} y1={0} x2={0} y2={px(7)} className="fp-hatch-warn" strokeWidth={px(1)} />
            </pattern>
            <clipPath id={`${uid}-die`}>
              <polygon points={diePoints} />
            </clipPath>
            {allLegacyShapes.length > 0 && (
              <mask id={`${uid}-cells`} maskUnits="userSpaceOnUse" x={vbX} y={vbY} width={vbW} height={vbH}>
                <rect x={vbX} y={vbY} width={vbW} height={vbH} fill="white" />
                {sandbox.effectiveMacros.map(m => {
                  if (m.polygon && m.polygon.length >= 3) {
                    const pts = macroWorldPolygon(m).map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ')
                    return <polygon key={m.inst_name} points={pts} fill="black" />
                  }
                  const b = macroBox(m)
                  return <rect key={m.inst_name} x={b.x0} y={-b.y1} width={b.x1 - b.x0} height={b.y1 - b.y0} fill="black" />
                })}
              </mask>
            )}
          </defs>

          {/* Die, Cell Density Map and µm grid */}
          <polygon points={diePoints} className="fp-die-fill" />
          {densityMapResult && (
            <image
              href={densityMapResult.dataUrl}
              x={x0}
              y={-(y0 + dh)}
              width={dw}
              height={dh}
              preserveAspectRatio="none"
              clipPath={`url(#${uid}-die)`}
              pointerEvents="none"
              style={{ imageRendering: 'auto' }}
            />
          )}
          {routingHeatmapResult && (
            <image
              href={routingHeatmapResult.dataUrl}
              x={x0}
              y={-(y0 + dh)}
              width={dw}
              height={dh}
              preserveAspectRatio="none"
              clipPath={`url(#${uid}-die)`}
              pointerEvents="none"
              style={{ imageRendering: view.zoom >= 4 ? 'pixelated' : 'auto' }}
            />
          )}
          {densityDeltaResult && (
            <image
              href={densityDeltaResult.dataUrl}
              x={x0}
              y={-(y0 + dh)}
              width={dw}
              height={dh}
              preserveAspectRatio="none"
              clipPath={`url(#${uid}-die)`}
              pointerEvents="none"
              style={{ imageRendering: 'auto' }}
            />
          )}
          <rect x={vbX} y={vbY} width={vbW} height={vbH} fill={`url(#${uid}-grid-minor)`} pointerEvents="none" />
          <rect x={vbX} y={vbY} width={vbW} height={vbH} fill={`url(#${uid}-grid-major)`} pointerEvents="none" />
          <polygon points={diePoints} className="fp-die-line" strokeWidth={px(1.25)} />

          <g pointerEvents="none" className="fp-die-annot">
            <g transform={screen(x0, -y1)}>
              <text x={0} y={-10} className="fp-die-title">
                {scene.design_name}<tspan dx={8} className="fp-die-sub">{scene.fp_ver}</tspan>
              </text>
            </g>
            {matchedAhbCount > 0 && (
              <g transform={screen((x0 + x1) * 0.5, -y1)} className="fp-ahb-unified-label">
                <rect x={-96} y={-25} width={192} height={20} rx={5} />
                <rect x={-86} y={-20} width={10} height={10} rx={2} className="fp-ahb-swatch" />
                <text x={-70} y={-11}>AHB Access Memory ({matchedAhbCount})</text>
              </g>
            )}
            <g transform={screen(x1, -y1)}>
              <text x={0} y={-10} textAnchor="end" className="fp-coord">{formatUm(x1)}, {formatUm(y1)}</text>
            </g>
            <g transform={screen(x0, -y0)}>
              <text x={0} y={18} className="fp-coord">{formatUm(x0)}, {formatUm(y0)}</text>
            </g>
          </g>

          {/* Std-cell hierarchy placement contours — EDA zoom-dependent LOD (coarse → regional → detail) */}
          {allLegacyShapes.length > 0 && (
            <g clipPath={`url(#${uid}-die)`} mask={`url(#${uid}-cells)`} pointerEvents="none">
              {allLegacyShapes.map(({ layer, mr, prepared, contour }) => {
                const focused = layer.path === selectedModule || (Boolean(layer.groupName) && layer.groupName === activeFocusBist)
                const outerFillOp = lod === 'detail'
                  ? (focused ? 0.05 : 0.025) * contour.fillScale
                  : lod === 'regional'
                    ? (focused ? 0.13 : 0.075) * contour.fillScale
                    : (focused ? 0.21 : 0.125) * contour.fillScale
                const coreFillOp = lod === 'detail'
                  ? 0
                  : lod === 'regional'
                    ? (focused ? 0.15 : 0.09) * contour.fillScale
                    : (focused ? 0.29 : 0.18) * contour.fillScale
                const hasPoints = Boolean(prepared.pointsUm && prepared.pointsUm.length > 0)
                return (
                  <g key={layer.path}>
                    {contour.outer ? (
                      <path
                        d={contour.outer}
                        fillRule="evenodd"
                        style={{ fill: layer.color, stroke: layer.color }}
                        fillOpacity={outerFillOp}
                        strokeOpacity={lod === 'detail' ? (focused ? 0.72 : 0.45) : 0.9}
                        strokeDasharray={lod === 'detail' ? `${px(4)} ${px(3)}` : undefined}
                        strokeWidth={px(focused ? 1.9 : 1.2)}
                        strokeLinejoin="round"
                      />
                    ) : (
                      (!hasPoints || focused) && (
                        <circle
                          cx={mr.cx}
                          cy={-mr.cy}
                          r={Math.max(prepared.equivRadiusUm, px(7))}
                          style={{ fill: layer.color, stroke: layer.color }}
                          fillOpacity={hasPoints ? 0.04 : 0.12}
                          strokeOpacity={0.75}
                          strokeDasharray={`${px(4)} ${px(3)}`}
                          strokeWidth={px(focused ? 1.6 : 1.1)}
                        />
                      )
                    )}
                    {contour.core && coreFillOp > 0 && (
                      <path d={contour.core} fillRule="evenodd" style={{ fill: layer.color }} fillOpacity={coreFillOp} />
                    )}
                  </g>
                )
              })}
            </g>
          )}

          {/* Floorplan Bounds (FENCE / GUIDE / EXCLUSIVE / SOFT / MOVEBOUND) & Blockages (viewport-culled, precomputed geometry) */}
          {preparedRegions.map(({ reg, idx, pointsStr, minX, maxX, minY, maxY }) => {
            const isHard = reg.kind === 'blockage'
            const isSoftBlk = reg.kind === 'soft_blockage'
            const isBlockage = isHard || isSoftBlk
            if (isBlockage && (ctsActive || !layers.halo)) return null
            if (!isBlockage && !layers.bounds && !(ctsView?.enabled && ctsView.showBounds)) return null
            if (maxX < vbX || minX > vbX + vbW || -minY < vbY || -maxY > vbY + vbH) return null
            const bType = reg.bound_type || (isBlockage ? reg.kind : 'region')
            const ctsBound = !isBlockage && ctsBoundByName ? ctsBoundByName.get(reg.name) : undefined
            const isBoundSelected = Boolean(ctsBound && ctsView?.selectedBoundId === ctsBound.id)
            const isBoundDimmed = Boolean(ctsView?.enabled && ctsView.selectedBoundId !== null && (!ctsBound || ctsBound.id !== ctsView.selectedBoundId))
            const isFocusDimmed = Boolean((activeFocusModule && moduleLayers.length > 0) || activeFocusBist)
            const isRegionDimmed = isBoundDimmed || isFocusDimmed
            const boundColor = bType === 'fence' ? (isDarkTheme ? '#a78bfa' : '#7c3aed')
              : bType === 'exclusive' ? (isDarkTheme ? '#f472b6' : '#db2777')
              : bType === 'guide' ? (isDarkTheme ? '#38bdf8' : '#0284c7')
              : bType === 'soft' || bType === 'movebound' ? (isDarkTheme ? '#2dd4bf' : '#0d9488')
              : (isDarkTheme ? '#818cf8' : '#4f46e5')
            const dash = isHard ? undefined
              : isSoftBlk ? `${px(4)} ${px(3)}`
              : bType === 'fence' || bType === 'exclusive' ? undefined
              : bType === 'soft' ? `${px(2.5)} ${px(2.5)}`
              : `${px(6)} ${px(3.5)}`
            const badgeText = isBlockage
              ? ''
              : `${reg.name} [${bType.toUpperCase()}]${ctsBound ? ` · ${ctsBound.sink_count.toLocaleString()} sinks${ctsBound.violation_sink_count > 0 ? ` · 이탈 ${ctsBound.violation_sink_count}` : ''}` : ''}`
            return (
              <g key={`${reg.name}-${idx}`} pointerEvents="none" opacity={isRegionDimmed ? 0.22 : 1}>
                <polygon
                  points={pointsStr}
                  className={isHard ? 'fp-blockage' : isSoftBlk ? 'fp-soft-blockage' : 'fp-region fp-bound-poly'}
                  fill={isHard ? `url(#${uid}-hatch-danger)` : isSoftBlk ? `url(#${uid}-hatch-warn)` : boundColor}
                  fillOpacity={isBlockage ? undefined : (isBoundSelected ? (isDarkTheme ? 0.14 : 0.08) : (ctsActive ? (isDarkTheme ? 0.05 : 0.02) : (isDarkTheme ? 0.08 : 0.05)))}
                  stroke={isBlockage ? undefined : boundColor}
                  strokeDasharray={dash}
                  strokeWidth={px(isBoundSelected ? 2.0 : (ctsActive ? 1.15 : (bType === 'fence' || bType === 'exclusive' ? 1.8 : 1.2)))}
                />
                {!isBlockage && (maxX - minX) / k > 70 && (
                  <g transform={screen(minX, -maxY)}>
                    <text
                      x={5}
                      y={14}
                      className="fp-region-label"
                      style={{ fill: boundColor }}
                    >
                      {badgeText}
                    </text>
                  </g>
                )}
              </g>
            )
          })}

          {/* Previous FP_VER outlines */}
          {compareScene && layers.diffOverlay && compareScene.macros.map(pm => {
            if (pm.polygon && pm.polygon.length >= 3) {
              const pts = macroWorldPolygon(pm).map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ')
              return (
                <polygon
                  key={`prev-${pm.inst_name}`}
                  points={pts}
                  className="fp-ghost"
                  strokeDasharray={`${px(3)} ${px(3)}`}
                  strokeWidth={px(1)}
                  pointerEvents="none"
                />
              )
            }
            const [ow, oh] = orientedSize(pm.width, pm.height, pm.orient)
            return (
              <rect
                key={`prev-${pm.inst_name}`}
                x={pm.llx}
                y={-(pm.lly + oh)}
                width={ow}
                height={oh}
                className="fp-ghost"
                strokeDasharray={`${px(3)} ${px(3)}`}
                strokeWidth={px(1)}
                pointerEvents="none"
              />
            )
          })}

          {/* Hard macros: SRAM / Hard IP / custom macro / sub-block (BIST memories + controller macros colored without dashed boxes) */}
          {sandbox.effectiveMacros.map(m => {
            const kind: MacroKind = KIND_LABEL[m.kind] ? m.kind : 'macro'
            const [ow, oh] = orientedSize(m.width, m.height, m.orient)
            const rx = m.llx
            const ry = -(m.lly + oh)
            const wPx = ow / k
            const hPx = oh / k
            const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
            const worldPoly = isPoly ? macroWorldPolygon(m) : null
            const polyPoints = worldPoly ? worldPoly.map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ') : ''
            const isSelected = m.inst_name === selectedInst || selectedSet.has(m.inst_name)
            const isHovered = m.inst_name === hoveredName
            const ctrlBistInfo = colorBy === 'bist' ? bistControllerMacroMap.get(m.inst_name) : undefined
            const effBistGroup = m.bist_group || ctrlBistInfo?.bistGroup || ''
            const isBistFocused = Boolean(activeFocusBist && effBistGroup === activeFocusBist)
            const bistDimmed = Boolean(activeFocusBist && effBistGroup !== activeFocusBist)
            const modLayer = !activeFocusBist ? macroModuleMap.get(m.inst_name) : undefined
            const modFocusKey = modLayer ? moduleLayerFocusKey(modLayer) : ''
            const isModFocused = Boolean(activeFocusModule && modLayer && (modFocusKey === activeFocusModule || modLayer.path === activeFocusModule))
            const modDimmed = Boolean(activeFocusModule && moduleLayers.length > 0 && !isModFocused)
            const dimmed = bistDimmed || modDimmed
            const hasCollision = sandbox.outOfBounds.has(m.inst_name) || sandbox.overlapping.has(m.inst_name)
            const bCol = colorBy === 'bist' && effBistGroup ? (ctrlBistInfo?.color || bistColorMap.get(effBistGroup)) : undefined
            const shortName = m.inst_name.split('/').pop() || m.inst_name
            const isAhbHighlighted = Boolean(
              ahbHighlightInsts && ahbHighlightInsts.size > 0 &&
              (ahbHighlightInsts.has(m.inst_name) || ahbHighlightInsts.has(shortName)),
            )
            const accentCol = modLayer ? modLayer.color : bCol
            const ctsMacroEntry = ctsActive ? ctsMacroOutlineMap.get(m.inst_name) : undefined
            const ctsMacroCol = ctsMacroEntry?.color
            const ctsMacroDimmed = Boolean(ctsMacroEntry?.dimmed)
            const line = hasCollision
              ? 'var(--fp-danger)'
              : ctsActive
                ? (ctsMacroCol ? (ctsMacroDimmed ? hexWithAlpha(ctsMacroCol, 0.35) : ctsMacroCol) : 'var(--fp-cts-macro-line)')
                : isAhbHighlighted
                  ? '#7c3aed'
                  : m.locked
                    ? 'var(--fp-locked)'
                    : accentCol || (m.changed ? 'var(--fp-changed)' : `var(--fp-${kind}-line)`)
            const fill = ctsActive
              ? (ctsMacroCol
                  ? hexWithAlpha(
                      ctsMacroCol,
                      ctsMacroEntry?.isSelected
                        ? (isDarkTheme ? 0.36 : 0.26)
                        : ctsMacroDimmed
                          ? (isDarkTheme ? 0.08 : 0.05)
                          : (isDarkTheme ? 0.26 : 0.16),
                    )
                  : 'var(--fp-cts-macro-fill)')
              : modLayer
                ? hexWithAlpha(modLayer.color, isModFocused ? Math.min(0.56, Math.max(0.24, cellOpacity * 0.62)) : Math.min(0.40, Math.max(0.14, cellOpacity * 0.42)))
                : bCol
                  ? hexWithAlpha(bCol, isBistFocused ? Math.min(0.56, Math.max(0.26, cellOpacity * 0.62)) : Math.min(0.40, Math.max(0.20, cellOpacity * 0.42)))
                  : isAhbHighlighted
                    ? '#7c3aed18'
                    : `var(--fp-${kind}-fill)`
            const [hl, hb, hr, ht] = m.halo_um
            const hasHalo = hl > 0 || hb > 0 || hr > 0 || ht > 0
            const haloPoints = isPoly && worldPoly && hasHalo
              ? offsetPolygonHalo(worldPoly, m.halo_um).map(([hx, hy]) => `${hx},${-hy}`).join(' ')
              : ''
            const [nx, ny] = pin1Offset(m.width, m.height, m.orient)
            const p1UmX = m.llx + nx
            const p1UmY = m.lly + ny
            const ix = nx === 0 ? 1 : -1
            const cadIy = ny === 0 ? 1 : -1
            const iy = -cadIy
            const p1InsidePoly = !worldPoly || (
              pointInPolygon(p1UmX, p1UmY, worldPoly, true, 0.05) &&
              pointInPolygon(p1UmX + ix * Math.min(0.5, ow * 0.05), p1UmY + cadIy * Math.min(0.5, oh * 0.05), worldPoly, true, 0.02)
            )
            let p1SnapPt: [number, number] | null = null
            if (worldPoly && !p1InsidePoly) {
              let bestD = Infinity
              for (const pt of worldPoly) {
                const d = (pt[0] - p1UmX) ** 2 + (pt[1] - p1UmY) ** 2
                if (d < bestD) { bestD = d; p1SnapPt = pt }
              }
            }
            const notch = Math.min(px(10), Math.min(ow, oh) * 0.3)
            const ncx = p1UmX
            const ncy = -p1UmY
            const [labX0, labY0, labX1, labY1] = worldPoly ? largestInteriorRect(worldPoly) : [m.llx, m.lly, m.llx + ow, m.lly + oh]
            const labWPx = (labX1 - labX0) / k
            const labHPx = (labY1 - labY0) / k
            const showName = layers.labels && labWPx > 44 && labHPx > 20
            const showMaster = showName && labHPx > 40
            const strokePx = ctsActive
              ? (ctsMacroEntry?.isSelected ? 2.6 : ctsMacroCol ? (ctsMacroDimmed ? 1.1 : 2.2) : isSelected || isHovered ? 1.5 : 0.85)
              : isAhbHighlighted
                ? 2.75
                : isSelected || isBistFocused || isModFocused
                  ? 2
                  : isHovered
                    ? 1.75
                    : m.changed
                      ? 1.5
                      : modLayer || bCol
                        ? 1.35
                        : 1
            const selPolyPoints = isSelected && worldPoly
              ? offsetPolygonHalo(worldPoly, [px(3), px(3), px(3), px(3)]).map(([sx, sy]) => `${sx},${-sy}`).join(' ')
              : ''

            return (
              <g
                key={m.inst_name}
                className={`fp-macro-node${m.locked ? ' is-locked' : ''}`}
                onMouseDown={e => { setHoveredName(''); onMacroMouseDown(e, m) }}
                onMouseEnter={e => onMacroHover(e, m)}
                onMouseMove={e => onMacroHover(e, m)}
                onMouseLeave={() => setHoveredName(prev => (prev === m.inst_name ? '' : prev))}
              >
                {/* Opaque solid die-paper backing stays opacity=1 even when dimmed so blockages behind never bleed through (0 SVG mask cost) */}
                {isPoly ? (
                  <polygon points={polyPoints} style={{ fill: 'var(--fp-die)', stroke: 'none' }} pointerEvents="none" />
                ) : (
                  <rect x={rx} y={ry} width={ow} height={oh} style={{ fill: 'var(--fp-die)', stroke: 'none' }} pointerEvents="none" />
                )}
                <g opacity={dimmed ? 0.28 : 1}>
                {!ctsActive && layers.halo && hasHalo && (lod !== 'coarse' || Math.max(hl, hb, hr, ht) / k >= 1.5) && (
                  isPoly ? (
                    <polygon
                      points={haloPoints}
                      className="fp-halo"
                      strokeDasharray={`${px(2)} ${px(2)}`}
                      strokeWidth={px(1)}
                    />
                  ) : (
                    <rect
                      x={rx - hl}
                      y={ry - ht}
                      width={ow + hl + hr}
                      height={oh + hb + ht}
                      className="fp-halo"
                      strokeDasharray={`${px(2)} ${px(2)}`}
                      strokeWidth={px(1)}
                    />
                  )
                )}
                {isPoly ? (
                  <polygon
                    points={polyPoints}
                    style={{ fill, stroke: line }}
                    strokeDasharray={m.locked ? `${px(5)} ${px(2.5)}` : undefined}
                    strokeWidth={px(strokePx)}
                    strokeLinejoin="miter"
                  />
                ) : (
                  <rect
                    x={rx}
                    y={ry}
                    width={ow}
                    height={oh}
                    style={{ fill, stroke: line }}
                    strokeDasharray={m.locked ? `${px(5)} ${px(2.5)}` : undefined}
                    strokeWidth={px(strokePx)}
                  />
                )}
                {hasCollision && (
                  isPoly ? (
                    <polygon points={polyPoints} fill={`url(#${uid}-hatch-danger)`} pointerEvents="none" />
                  ) : (
                    <rect x={rx} y={ry} width={ow} height={oh} fill={`url(#${uid}-hatch-danger)`} pointerEvents="none" />
                  )
                )}
                {!ctsActive && layers.notches && notch > 0 && (lod !== 'coarse' || Math.min(wPx, hPx) >= 12) && (
                  p1SnapPt ? (
                    <circle
                      cx={p1SnapPt[0]}
                      cy={-p1SnapPt[1]}
                      r={Math.min(px(4), Math.min(ow, oh) * 0.12)}
                      style={{ fill: line }}
                      pointerEvents="none"
                    />
                  ) : (
                    <polygon
                      points={`${ncx},${ncy} ${ncx + ix * notch},${ncy} ${ncx},${ncy + iy * notch}`}
                      style={{ fill: line }}
                      pointerEvents="none"
                    />
                  )
                )}
                {showName && (
                  <g transform={screen(labX0, -labY1)} pointerEvents="none" opacity={ctsActive ? (ctsMacroCol ? 0.84 : 0.48) : 1}>
                    <text x={7} y={17} className="fp-macro-name">
                      {truncate(`${shortName}${m.changed ? ' Δ' : ''}`, Math.floor((labWPx - 14 - (m.locked ? 18 : 0)) / 7.3))}
                    </text>
                    {showMaster && !ctsActive && (
                      <text x={7} y={32} className="fp-macro-master">{truncate(m.master, Math.floor((labWPx - 14) / 6.7))}</text>
                    )}
                  </g>
                )}
                {m.locked && labWPx > 28 && labHPx > 24 && (
                  <g transform={screen(labX1, -labY1)} pointerEvents="none" className="fp-lock-badge">
                    <rect x={-19} y={4} width={15} height={15} rx={3} />
                    <path d="M-14.5 10.5V8.8a2 2 0 0 1 4 0v1.7" />
                    <rect x={-15.75} y={10.5} width={6.5} height={5} rx={1} className="fp-lock-body" />
                  </g>
                )}
                {isSelected && (
                  <g pointerEvents="none" className="fp-selection">
                    {isPoly ? (
                      <polygon points={selPolyPoints} strokeWidth={px(1.4)} strokeLinejoin="miter" />
                    ) : (
                      <rect x={rx - px(3)} y={ry - px(3)} width={ow + px(6)} height={oh + px(6)} strokeWidth={px(1.25)} />
                    )}
                    {[[rx - px(3), ry - px(3)], [rx + ow + px(3), ry - px(3)], [rx - px(3), ry + oh + px(3)], [rx + ow + px(3), ry + oh + px(3)]].map(([hx, hy], hi) => (
                      <g key={hi} transform={screen(hx, hy)}>
                        <rect x={-3.5} y={-3.5} width={7} height={7} className="fp-handle" />
                      </g>
                    ))}
                  </g>
                )}
                </g>
              </g>
            )
          })}

          {moduleShapes.map(({ layer, mr }) => (
            <g key={`mod-${layer.path}`} transform={screen(mr.cx, -mr.cy)} pointerEvents="none" className={`fp-mod-marker${layer.path === selectedModule ? ' is-focused' : ''}`} style={{ color: layer.color }}>
              <circle r={4} />
              <text x={9} y={4}>{layer.path}</text>
            </g>
          ))}

          {guides.map((g, gi) => (g.axis === 'x' ? (
            <line key={gi} x1={g.line} x2={g.line} y1={-g.span[1] - px(16)} y2={-g.span[0] + px(16)} className={`fp-guide is-${g.kind}`} strokeWidth={px(1)} strokeDasharray={g.kind === 'abut' ? `${px(4)} ${px(3)}` : undefined} pointerEvents="none" />
          ) : (
            <line key={gi} y1={-g.line} y2={-g.line} x1={g.span[0] - px(16)} x2={g.span[1] + px(16)} className={`fp-guide is-${g.kind}`} strokeWidth={px(1)} strokeDasharray={g.kind === 'abut' ? `${px(4)} ${px(3)}` : undefined} pointerEvents="none" />
          )))}

          {/* IO pins (Fusion Compiler square [I]/[O]/[IO] markers, dyadic spatial LOD + zoom-scaled markers + opt-in label layer + hover popover) */}
          {layers.pins && visiblePins.map(item => {
            const p = item.pin
            const marker = item.marker
            const markerHalfPx = PIN_MARKER_HALF * pinMarkerScale
            const hitHalf = Math.max(markerHalfPx + 2.5, 6.5)
            const isPinHovered = !isOffscreenCapture && hoveredPin?.id === item.id
            const label = p.side === 'R'
              ? { x: -(markerHalfPx + 4.5), y: 3.5, a: 'end' as const }
              : p.side === 'B'
                ? { x: 0, y: -(markerHalfPx + 4.5), a: 'middle' as const }
                : p.side === 'T'
                  ? { x: 0, y: markerHalfPx + 11.5, a: 'middle' as const }
                  : { x: markerHalfPx + 4.5, y: 3.5, a: 'start' as const }
            const markerTransform = pinMarkerScale < 0.999 ? `scale(${pinMarkerScale.toFixed(4)})` : undefined
            return (
              <g
                key={item.id}
                transform={screen(p.x, -p.y)}
                className={`fp-io-pin ${marker.dirClass}${isPinHovered ? ' is-hovered' : ''}`}
                data-pin-glyph={marker.label}
                data-pin-name={p.name}
                data-pin-scale={pinMarkerScale.toFixed(3)}
                onMouseEnter={isOffscreenCapture ? undefined : e => onPinHover(e, item)}
                onMouseMove={isOffscreenCapture ? undefined : e => onPinHover(e, item)}
                onMouseLeave={isOffscreenCapture ? undefined : () => setHoveredPinId(prev => (prev === item.id ? null : prev))}
              >
                <rect
                  x={-hitHalf}
                  y={-hitHalf}
                  width={hitHalf * 2}
                  height={hitHalf * 2}
                  fill="transparent"
                  stroke="none"
                  className="fp-pin-hit"
                />
                <g transform={markerTransform} pointerEvents="none">
                  <rect x={-PIN_MARKER_HALF} y={-PIN_MARKER_HALF} width={PIN_MARKER_SIZE} height={PIN_MARKER_SIZE} rx={1.25} className="fp-pin-box" />
                  <path d={marker.path} className="fp-pin-glyph" />
                </g>
                {item.showLabel && (
                  <text x={label.x} y={label.y} textAnchor={label.a} className="fp-pin-label" pointerEvents="none">{p.name}</text>
                )}
              </g>
            )
          })}

          {/* Data-path flows (dimmed subtly when live Group Data Chain arrows are active) */}
          {!ctsActive && allowReviewTools && layers.datapaths && datapaths.map(dp => {
            const color = dp.color || 'var(--fp-changed)'
            const pts = dp.waypoints
            const last = pts[pts.length - 1]
            const prev = pts[pts.length - 2]
            const angle = last && prev ? (Math.atan2(-(last.y - prev.y), last.x - prev.x) * 180) / Math.PI : 0
            return (
              <g key={dp.id} pointerEvents="none" opacity={groupFlowOverlay.segments.length > 0 ? 0.2 : 1}>
                <polyline
                  points={pts.map(wp => `${wp.x},${-wp.y}`).join(' ')}
                  fill="none"
                  stroke={color}
                  strokeWidth={px(2.25)}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {pts.map((wp, wi) => (
                  <g key={wi} transform={screen(wp.x, -wp.y)}>
                    {wi < pts.length - 1 || pts.length < 2 ? <circle r={3.5} className="fp-waypoint" style={{ stroke: color }} /> : null}
                    {layers.labels && wp.label && <text x={7} y={-7} className="fp-waypoint-label">{wp.label}</text>}
                  </g>
                ))}
                {last && prev && (
                  <g transform={`${screen(last.x, -last.y)} rotate(${angle})`}>
                    <path d="M-10 -5 L0 0 L-10 5 Z" style={{ fill: color }} />
                  </g>
                )}
              </g>
            )
          })}

          {/* Review pins (hidden in clean CTS mode and pure-viewing Window tabs) */}
          {!ctsActive && allowReviewTools && layers.reviewPins && reviewPins.map(pin => (
            <g key={pin.id} pointerEvents="none" transform={screen(pin.x, -pin.y)} className={`fp-review-pin sev-${pin.resolved ? 'resolved' : (pin.severity === 'PASS' ? 'ok' : pin.severity.toLowerCase())}`}>
              <path d="M0 0C-1.6-4.2-9-8.6-9-16.5A9 9 0 1 1 9-16.5C9-8.6 1.6-4.2 0 0Z" />
              <text x={0} y={-12.8} textAnchor="middle">{pin.number}</text>
            </g>
          ))}

          {/* Imported PrimeTime Timing Paths (Start → End / optional intermediate waypoints) */}
          {visiblePtPaths.length > 0 && (() => {
            const activePtId = hoveredPtPathId || selectedPtPathId
            // Count overlapping Start-End pairs so duplicate pairs fan out gently with Bezier bow
            const pairTotals = new Map<string, number>()
            const pairIndex = new Map<string, number>()
            for (const rp of visiblePtPaths) {
              const key = `${Math.round(rp.start.x!)},${Math.round(rp.start.y!)}:${Math.round(rp.end.x!)},${Math.round(rp.end.y!)}`
              pairTotals.set(key, (pairTotals.get(key) || 0) + 1)
            }
            // Render unfocused paths first, focused/hovered path last so it sits crisply on top
            const ordered = [...visiblePtPaths].sort((a, b) => {
              const aFocus = a.path.id === activePtId ? 1 : 0
              const bFocus = b.path.id === activePtId ? 1 : 0
              return aFocus - bFocus
            })
            const multiVisible = visiblePtPaths.length > 1
            const interactive = tool === 'inspect'

            return (
              <g className="fp-pt-paths-layer">
                {ordered.map(rp => {
                  const sx = rp.start.x!
                  const sy = rp.start.y!
                  const ex = rp.end.x!
                  const ey = rp.end.y!
                  const isSelected = rp.path.id === selectedPtPathId
                  const isHovered = rp.path.id === hoveredPtPathId
                  const isFocused = isSelected || isHovered
                  const isDimmed = Boolean(activePtId && !isFocused)
                  const pathOpacity = isDimmed ? 0.24 : 1

                  const pairKey = `${Math.round(sx)},${Math.round(sy)}:${Math.round(ex)},${Math.round(ey)}`
                  const slot = pairIndex.get(pairKey) || 0
                  pairIndex.set(pairKey, slot + 1)
                  const totalOnPair = pairTotals.get(pairKey) || 1
                  const bowSign = totalOnPair > 1 ? slot - (totalOnPair - 1) * 0.5 : 0

                  const useHops = ptShowWaypoints && rp.waypoints.length > 2
                  const numTag = `#${rp.path.index + 1}`
                  const slackShort = rp.path.slack !== null ? formatPtTime(rp.path.slack, rp.path.timeUnit, true) : ''
                  const distUm = useHops ? rp.hopManhattanUm : rp.manhattanUm
                  const distShort = distUm !== null
                    ? `${distUm >= 10 ? Math.round(distUm).toLocaleString() : Number(distUm.toFixed(1))} µm`
                    : ''
                  const pillText = [numTag, slackShort, distShort].filter(Boolean).join(' · ')
                  const pillW = Math.max(54, pillText.length * 6.5 + 14)
                  const segSpanPx = Math.hypot(ex - sx, ey - sy) / Math.max(k, 1e-6)
                  const pillTopY = segSpanPx < pillW + 28 ? -29 : -22

                  const handleMouseMove = (e: MouseEvent<SVGElement>) => {
                    if (!interactive) return
                    onPtPathHover(e, rp.path.id)
                  }
                  const handleMouseLeave = () => {
                    setHoveredPtOnCanvas(false)
                    setHoveredPtPathId(prev => (prev === rp.path.id ? '' : prev))
                  }
                  const handleClick = (e: MouseEvent<SVGElement>) => {
                    if (!interactive) return
                    e.stopPropagation()
                    setSelectedPtPathId(prev => (prev === rp.path.id ? '' : rp.path.id))
                    if (!ptPanelOpen) {
                      setPtPanelOpen(true)
                      setFrontLegend('pt')
                    }
                  }

                  // Compute geometry for direct Start->End (straight or gentle bow for overlapping pairs) vs waypoints
                  let pathD = ''
                  let midX = (sx + ex) * 0.5
                  let midY = (sy + ey) * 0.5
                  let endAngleDeg = 0

                  if (!rp.sameLocation) {
                    if (useHops) {
                      pathD = rp.waypoints.map((wp, wi) => `${wi === 0 ? 'M' : 'L'} ${wp.x} ${-wp.y}`).join(' ')
                      const midIdx = Math.floor(rp.waypoints.length / 2)
                      const pA = rp.waypoints[Math.max(0, midIdx - 1)]
                      const pB = rp.waypoints[midIdx]
                      midX = (pA.x + pB.x) * 0.5
                      midY = (pA.y + pB.y) * 0.5
                      const prevWp = rp.waypoints[rp.waypoints.length - 2]
                      endAngleDeg = (Math.atan2(-(ey - prevWp.y), ex - prevWp.x) * 180) / Math.PI
                    } else {
                      const vx = ex - sx
                      const vy = -(ey - sy)
                      const len = Math.max(Math.hypot(vx, vy), 1e-6)
                      const nx = -vy / len
                      const ny = vx / len
                      const bowUm = bowSign * Math.min(len * 0.18, Math.max(len * 0.08, px(26)))
                      if (Math.abs(bowUm) > 1e-3) {
                        const cx = (sx + ex) * 0.5 + nx * bowUm
                        const cySvg = -((sy + ey) * 0.5) + ny * bowUm
                        pathD = `M ${sx} ${-sy} Q ${cx} ${cySvg} ${ex} ${-ey}`
                        // Point at t = 0.5 on quadratic Bezier
                        midX = 0.25 * sx + 0.5 * cx + 0.25 * ex
                        midY = -(0.25 * (-sy) + 0.5 * cySvg + 0.25 * (-ey))
                        endAngleDeg = (Math.atan2(-ey - cySvg, ex - cx) * 180) / Math.PI
                      } else {
                        pathD = `M ${sx} ${-sy} L ${ex} ${-ey}`
                        endAngleDeg = (Math.atan2(vy, vx) * 180) / Math.PI
                      }
                    }
                  }

                  const sBadge = multiVisible ? `S${rp.path.index + 1}` : 'S'
                  const eBadge = multiVisible ? `E${rp.path.index + 1}` : 'E'
                  const sPillW = Math.max(20, sBadge.length * 7 + 8)
                  const ePillW = Math.max(20, eBadge.length * 7 + 8)
                  const showMidPill = isFocused || visiblePtPaths.length <= 6

                  return (
                    <g key={rp.path.id} opacity={pathOpacity} className={`fp-pt-path${isFocused ? ' is-focused' : ''}`}>
                      {/* Focused Start / End physical footprint highlight */}
                      {isFocused && rp.start.bbox && (
                        <rect
                          x={rp.start.bbox[0]}
                          y={-rp.start.bbox[3]}
                          width={Math.max(1, rp.start.bbox[2] - rp.start.bbox[0])}
                          height={Math.max(1, rp.start.bbox[3] - rp.start.bbox[1])}
                          className="fp-pt-bbox is-start"
                          stroke={rp.color}
                          strokeWidth={px(1.75)}
                          strokeDasharray={`${px(5)} ${px(3)}`}
                          pointerEvents="none"
                        />
                      )}
                      {isFocused && rp.end.bbox && (
                        <rect
                          x={rp.end.bbox[0]}
                          y={-rp.end.bbox[3]}
                          width={Math.max(1, rp.end.bbox[2] - rp.end.bbox[0])}
                          height={Math.max(1, rp.end.bbox[3] - rp.end.bbox[1])}
                          className="fp-pt-bbox is-end"
                          stroke={rp.color}
                          strokeWidth={px(1.75)}
                          strokeDasharray={`${px(5)} ${px(3)}`}
                          pointerEvents="none"
                        />
                      )}

                      {rp.sameLocation ? (
                        <g
                          transform={screen(sx, -sy)}
                          style={{ cursor: interactive ? 'pointer' : undefined }}
                          pointerEvents={interactive ? 'all' : 'none'}
                          onMouseMove={handleMouseMove}
                          onMouseLeave={handleMouseLeave}
                          onClick={handleClick}
                        >
                          <circle r={isFocused ? 18 : 14} fill="none" stroke="var(--fp-die)" strokeWidth={4} opacity={0.9} />
                          <circle r={isFocused ? 18 : 14} fill={rp.color} fillOpacity={0.14} stroke={rp.color} strokeWidth={2} strokeDasharray="4 3" />
                          <rect x={-24} y={-9} width={48} height={18} rx={9} fill={rp.color} stroke="var(--fp-die)" strokeWidth={1.6} />
                          <text x={0} y={3.5} textAnchor="middle" className="fp-pt-badge-txt">
                            {multiVisible ? `S→E ${numTag}` : 'S → E'}
                          </text>
                        </g>
                      ) : (
                        <>
                          {/* Wide transparent hit area for easy hover & click */}
                          {interactive && (
                            <path
                              d={pathD}
                              fill="none"
                              stroke="transparent"
                              strokeWidth={px(13)}
                              pointerEvents="stroke"
                              style={{ cursor: 'pointer' }}
                              onMouseMove={handleMouseMove}
                              onMouseLeave={handleMouseLeave}
                              onClick={handleClick}
                            />
                          )}
                          {/* Contrast halo */}
                          <path
                            d={pathD}
                            fill="none"
                            stroke="var(--fp-die)"
                            strokeWidth={px(isFocused ? 5.2 : 3.8)}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            opacity={0.9}
                            pointerEvents="none"
                          />
                          {/* Primary Start -> End vector */}
                          <path
                            d={pathD}
                            fill="none"
                            stroke={rp.color}
                            strokeWidth={px(isFocused ? 2.8 : 2.1)}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            pointerEvents="none"
                          />
                          {/* Intermediate waypoint markers when waypoint mode is active (FF=square, LAT=diamond, STD=dot) */}
                          {useHops && rp.waypoints.slice(1, -1).map((wp, wi) => (
                            <g key={wi} transform={screen(wp.x, -wp.y)} pointerEvents="none">
                              {wp.kind === 'cell_ff' ? (
                                <rect
                                  x={isFocused ? -4.5 : -3.5}
                                  y={isFocused ? -4.5 : -3.5}
                                  width={isFocused ? 9 : 7}
                                  height={isFocused ? 9 : 7}
                                  rx={1.5}
                                  fill="#2563eb"
                                  stroke="var(--fp-die)"
                                  strokeWidth={1.6}
                                />
                              ) : wp.kind === 'cell_lat' ? (
                                <polygon
                                  points={isFocused ? '0,-5.5 5.5,0 0,5.5 -5.5,0' : '0,-4.5 4.5,0 0,4.5 -4.5,0'}
                                  fill="#d97706"
                                  stroke="var(--fp-die)"
                                  strokeWidth={1.6}
                                />
                              ) : (
                                <circle r={isFocused ? 4.2 : 3.2} fill="var(--fp-die)" stroke={rp.color} strokeWidth={1.8} />
                              )}
                            </g>
                          ))}
                          {/* Directional arrowhead at End */}
                          <g transform={`${screen(ex, -ey)} rotate(${endAngleDeg})`} pointerEvents="none">
                            <path d="M-21 -5.5 L-10 0 L-21 5.5 Z" fill="var(--fp-die)" stroke="var(--fp-die)" strokeWidth={2} strokeLinejoin="round" />
                            <path d="M-20 -4.8 L-10 0 L-20 4.8 Z" fill={rp.color} />
                          </g>
                          {/* Start marker (S) */}
                          <g
                            transform={screen(sx, -sy)}
                            pointerEvents={interactive ? 'all' : 'none'}
                            style={{ cursor: interactive ? 'pointer' : undefined }}
                            onMouseMove={handleMouseMove}
                            onMouseLeave={handleMouseLeave}
                            onClick={handleClick}
                          >
                            <rect
                              x={-sPillW / 2}
                              y={-9.5}
                              width={sPillW}
                              height={19}
                              rx={9.5}
                              fill="var(--fp-die)"
                              stroke="#16a34a"
                              strokeWidth={isFocused ? 2.4 : 1.9}
                            />
                            <text x={0} y={3.5} textAnchor="middle" className="fp-pt-node-txt is-start">{sBadge}</text>
                          </g>
                          {/* End marker (E) */}
                          <g
                            transform={screen(ex, -ey)}
                            pointerEvents={interactive ? 'all' : 'none'}
                            style={{ cursor: interactive ? 'pointer' : undefined }}
                            onMouseMove={handleMouseMove}
                            onMouseLeave={handleMouseLeave}
                            onClick={handleClick}
                          >
                            <rect
                              x={-ePillW / 2}
                              y={-9.5}
                              width={ePillW}
                              height={19}
                              rx={4}
                              fill={rp.color}
                              stroke="var(--fp-die)"
                              strokeWidth={isFocused ? 2.2 : 1.7}
                            />
                            <text x={0} y={3.5} textAnchor="middle" className="fp-pt-badge-txt">{eBadge}</text>
                          </g>
                          {/* Midpoint slack & distance pill */}
                          {showMidPill && pillText && (
                            <g
                              transform={screen(midX, -midY)}
                              pointerEvents={interactive ? 'all' : 'none'}
                              style={{ cursor: interactive ? 'pointer' : undefined }}
                              onMouseMove={handleMouseMove}
                              onMouseLeave={handleMouseLeave}
                              onClick={handleClick}
                            >
                              <rect
                                x={-pillW / 2}
                                y={pillTopY}
                                width={pillW}
                                height={18}
                                rx={9}
                                fill="var(--fp-die)"
                                stroke={rp.color}
                                strokeWidth={isFocused ? 1.8 : 1.2}
                              />
                              <text x={0} y={pillTopY + 12.5} textAnchor="middle" className="fp-pt-mid-txt" fill={rp.color}>
                                {pillText}
                              </text>
                            </g>
                          )}
                        </>
                      )}
                    </g>
                  )
                })}
              </g>
            )
          })()}

          {/* Selected / Searched Std-Cell Target Crosshair (offscreen capture fallback; live overlay renders above WebGL canvas) */}
          {isOffscreenCapture && highlightedCell && (() => {
            const cColor =
              highlightedCell.kind === 'ff' ? '#2563eb'
              : highlightedCell.kind === 'lat' ? '#d97706'
              : '#0d9488'
            const cKindTag = highlightedCell.kind === 'ff' ? 'FF' : highlightedCell.kind === 'lat' ? 'LAT' : 'CELL'
            const shortLeaf = highlightedCell.leafName.length > 26
              ? `${highlightedCell.leafName.slice(0, 25)}…`
              : highlightedCell.leafName
            const tagText = `${cKindTag} · ${shortLeaf}`
            const tagW = Math.max(68, tagText.length * 6.4 + 16)
            return (
              <g transform={screen(highlightedCell.x, -highlightedCell.y)} pointerEvents="none" className="fp-cell-pin-marker">
                <circle r={11} fill={cColor} fillOpacity={0.16} stroke="var(--fp-die)" strokeWidth={3.5} />
                <circle r={11} fill="none" stroke={cColor} strokeWidth={2} />
                <line x1={-16} y1={0} x2={-6} y2={0} stroke={cColor} strokeWidth={1.8} />
                <line x1={6} y1={0} x2={16} y2={0} stroke={cColor} strokeWidth={1.8} />
                <line x1={0} y1={-16} x2={0} y2={-6} stroke={cColor} strokeWidth={1.8} />
                <line x1={0} y1={6} x2={0} y2={16} stroke={cColor} strokeWidth={1.8} />
                <circle r={2.6} fill={cColor} stroke="var(--fp-die)" strokeWidth={1.2} />
                <rect x={14} y={-22} width={tagW} height={20} rx={5} fill="var(--fp-die)" stroke={cColor} strokeWidth={1.6} />
                <text x={22} y={-8.5} className="fp-cell-pin-lbl" fill={cColor}>{tagText}</text>
              </g>
            )
          })()}

          {/* Selected Sink Pin Root → Sink Clock Path Trace & Hovered Sink Cross-Probe Frame */}
          {ctsActive && selectedSinkPath.length > 0 && (
            <g pointerEvents="none" className="fp-cts-trace-layer">
              {selectedSinkPath.length >= 2 && (
                <polyline
                  points={selectedSinkPath.map(st => `${st.xUm},${-st.yUm}`).join(' ')}
                  fill="none"
                  stroke="var(--fp-cts-trace-ink)"
                  strokeWidth={px(2.4)}
                  strokeDasharray={`${px(6)} ${px(3)}`}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  opacity={0.92}
                />
              )}
              {selectedSinkPath.map((st, idx) => (
                <g key={`stp-${idx}`} transform={screen(st.xUm, -st.yUm)}>
                  {st.kind === 'sink' ? (
                    <>
                      <rect x={-9} y={-7} width={18} height={14} rx={2} fill="none" stroke="var(--fp-cts-trace-ink)" strokeWidth={2.2} />
                      <line x1={-13} y1={0} x2={-9} y2={0} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <line x1={9} y1={0} x2={13} y2={0} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <line x1={0} y1={-11} x2={0} y2={-7} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <line x1={0} y1={7} x2={0} y2={11} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <text x={13} y={-6} className="fp-cts-trace-lbl">
                        {st.idLabel}{st.arrivalPs !== null ? ` · ${st.arrivalPs}ps` : ''}
                      </text>
                    </>
                  ) : (
                    <>
                      <rect x={-5} y={-4} width={10} height={8} rx={1.5} fill="var(--fp-cts-stage-fill)" stroke={depthColorHex(st.depth, isDarkTheme)} strokeWidth={2} />
                      <text x={8} y={3.5} className="fp-cts-stage-lbl">
                        L{st.depth} {st.roleLabel}
                      </text>
                    </>
                  )}
                </g>
              ))}
            </g>
          )}
          {ctsActive && hoveredSinkRec && hoveredSinkRec.sinkIdx !== ctsView?.selectedSinkIdx && (
            <g pointerEvents="none" transform={screen(hoveredSinkRec.xUm, -hoveredSinkRec.yUm)}>
              <rect x={-7} y={-5.5} width={14} height={11} rx={1.5} fill="none" stroke="var(--fp-cts-trace-ink)" strokeWidth={1.8} />
            </g>
          )}

          {/* EDA Measurement Rulers + Auto-Chop / Manual Chop Overlay */}
          {(computedRulers.length > 0 || draftComputed || rulerSnapPreview || chopHover || chopBox) && (
            <g className="fp-ruler-layer">
              {(() => {
                const renderRuler = (
                  keyId: string,
                  ruler: RulerItem,
                  legs: ComputedRulerLeg[],
                  totalUm: number,
                  isDraft: boolean,
                  onDelete?: () => void,
                ) => {
                  const dx = ruler.x2 - ruler.x1
                  const dy = ruler.y2 - ruler.y1
                  const absDx = Math.abs(dx)
                  const absDy = Math.abs(dy)
                  if (Math.hypot(dx, dy) < 0.05) return null
                  const isManhattan = Boolean(ruler.manhattan && legs.length === 2)
                  const elbow = isManhattan ? getRulerElbow(ruler) : null
                  const isDiagonal = !isManhattan && absDx > 0.25 && absDy > 0.25
                  const rulerKind = isManhattan ? 'manhattan' : isDiagonal ? 'diagonal' : 'ortho'
                  const capUm = px(6)
                  const cutUm = px(5)
                  const tickUm = px(3)
                  const tickStep = niceStep(k * 20)
                  const showTotalPill = isManhattan || legs.some(l => l.visibleSegs.length > 1)

                  return (
                    <g
                      key={keyId}
                      data-ruler-id={keyId}
                      data-ruler-kind={rulerKind}
                      className={`fp-ruler-item${isDraft ? ' is-draft' : ''}${isManhattan ? ' is-manhattan' : ''}`}
                    >
                      {legs.map((leg, li) => {
                        const ldx = leg.x2 - leg.x1
                        const ldy = leg.y2 - leg.y1
                        const llen = Math.hypot(ldx, ldy)
                        if (llen < 0.05) return null
                        const ux = ldx / llen
                        const uy = ldy / llen
                        // Perpendicular normal in SVG coords (x right, -y down)
                        const nx = uy
                        const ny = ux
                        const segs = leg.visibleSegs
                        const legIsMulti = segs.length > 1
                        const legIsHoriz = Math.abs(ldx) >= Math.abs(ldy)
                        const legIsPureVert = Math.abs(ldy) > Math.abs(ldx) * 4

                        return (
                          <g key={`${keyId}-leg-${li}`} data-ruler-leg={li}>
                            {/* Guide baseline when multi-chopped or channelsOnly hides obstacle spans */}
                            {(legIsMulti || (ruler.autoChop && ruler.channelsOnly && leg.allSegs.length > segs.length)) && (
                              <line
                                x1={leg.x1}
                                y1={-leg.y1}
                                x2={leg.x2}
                                y2={-leg.y2}
                                stroke="#94a3b8"
                                strokeOpacity={0.35}
                                strokeWidth={px(1)}
                                strokeDasharray={`${px(3)} ${px(3)}`}
                                pointerEvents="none"
                              />
                            )}

                            {segs.map((seg, si) => {
                              const sdx = seg.x2 - seg.x1
                              const sdy = seg.y2 - seg.y1
                              const slen = Math.hypot(sdx, sdy)
                              if (slen < 0.05) return null
                              const sPx = slen / k
                              const midX = (seg.x1 + seg.x2) * 0.5
                              const midY = (seg.y1 + seg.y2) * 0.5
                              const cls = seg.kind === 'macro'
                                ? 'fp-ruler-line-macro'
                                : seg.kind === 'blockage'
                                  ? 'fp-ruler-line-blockage'
                                  : 'fp-ruler-line-channel'
                              const pillCls = seg.kind === 'macro'
                                ? 'fp-ruler-pill is-macro'
                                : seg.kind === 'blockage'
                                  ? 'fp-ruler-pill is-blockage'
                                  : 'fp-ruler-pill'
                              const showTicks = seg.kind === 'channel' && sPx >= 24
                              const tickCount = showTicks ? Math.min(50, Math.floor(slen / tickStep)) : 0
                              const labelText = !isManhattan && !legIsMulti && isDiagonal
                                ? `${formatRulerDim(seg.lengthUm)} (Δx ${formatUm(Math.abs(sdx))} · Δy ${formatUm(Math.abs(sdy))})`
                                : formatRulerDim(seg.lengthUm)
                              const pillW = Math.max(46, labelText.length * 6.8 + 12)
                              const pillH = 18

                              let labelOffX = 0
                              let labelOffY = -14
                              if (isManhattan && elbow) {
                                const touchesElbow = (li === 0 && si === segs.length - 1) || (li === 1 && si === 0)
                                if (legIsHoriz) {
                                  const otherY = li === 0 ? ruler.y2 : ruler.y1
                                  const outerYSign = otherY > leg.y1 ? 1 : -1
                                  const sideSign = !touchesElbow && legIsMulti && si % 2 === 1 ? -outerYSign : outerYSign
                                  labelOffX = 0
                                  labelOffY = 15 * sideSign
                                } else {
                                  const otherX = li === 0 ? ruler.x2 : ruler.x1
                                  const outerXSign = otherX < leg.x1 ? 1 : -1
                                  const sideSign = !touchesElbow && legIsMulti && si % 2 === 1 ? -outerXSign : outerXSign
                                  labelOffX = (pillW / 2 + 8) * sideSign
                                  labelOffY = 0
                                }
                              } else if (legIsPureVert) {
                                const sideSign = legIsMulti && si % 2 === 1 ? -1 : 1
                                labelOffX = (pillW / 2 + 8) * sideSign
                                labelOffY = 0
                              } else {
                                const sideSign = legIsMulti && si % 2 === 1 ? 1 : -1
                                const offPx = legIsMulti ? 15 * sideSign : -14
                                labelOffX = nx * offPx
                                labelOffY = ny * offPx
                              }

                              const skipStartCap = isManhattan && li === 1 && si === 0
                              const skipEndCap = isManhattan && li === 0 && si === segs.length - 1

                              return (
                                <g key={`${keyId}-l${li}-s${si}`} pointerEvents="none">
                                  <line
                                    x1={seg.x1}
                                    y1={-seg.y1}
                                    x2={seg.x2}
                                    y2={-seg.y2}
                                    className={cls}
                                    strokeWidth={px(seg.kind === 'channel' ? 2 : 1.5)}
                                    strokeDasharray={seg.kind === 'channel' ? undefined : `${px(4)} ${px(3)}`}
                                  />
                                  {/* Segment start / chop boundary tick */}
                                  {!skipStartCap && (
                                    <line
                                      x1={seg.x1 - nx * (si === 0 ? capUm : cutUm)}
                                      y1={-seg.y1 - ny * (si === 0 ? capUm : cutUm)}
                                      x2={seg.x1 + nx * (si === 0 ? capUm : cutUm)}
                                      y2={-seg.y1 + ny * (si === 0 ? capUm : cutUm)}
                                      className={si === 0 ? 'fp-ruler-tick' : 'fp-ruler-cut-tick'}
                                      strokeWidth={px(si === 0 ? 1.8 : 1.5)}
                                    />
                                  )}
                                  {/* Segment end / chop boundary tick */}
                                  {!skipEndCap && (
                                    <line
                                      x1={seg.x2 - nx * (si === segs.length - 1 ? capUm : cutUm)}
                                      y1={-seg.y2 - ny * (si === segs.length - 1 ? capUm : cutUm)}
                                      x2={seg.x2 + nx * (si === segs.length - 1 ? capUm : cutUm)}
                                      y2={-seg.y2 + ny * (si === segs.length - 1 ? capUm : cutUm)}
                                      className={si === segs.length - 1 ? 'fp-ruler-tick' : 'fp-ruler-cut-tick'}
                                      strokeWidth={px(si === segs.length - 1 ? 1.8 : 1.5)}
                                    />
                                  )}
                                  {/* Ruler graduation ticks */}
                                  {tickCount > 0 && Array.from({ length: tickCount }, (_, ti) => {
                                    const d = (ti + 1) * tickStep
                                    if (d >= slen - tickStep * 0.25) return null
                                    const tx = seg.x1 + ux * d
                                    const ty = seg.y1 + uy * d
                                    const isMajor = (ti + 1) % 5 === 0
                                    const h = isMajor ? tickUm * 1.45 : tickUm
                                    return (
                                      <line
                                        key={ti}
                                        x1={tx}
                                        y1={-ty}
                                        x2={tx + nx * h}
                                        y2={-ty + ny * h}
                                        className="fp-ruler-tick"
                                        strokeWidth={px(isMajor ? 1.2 : 0.9)}
                                      />
                                    )
                                  })}
                                  {/* Dimension pill */}
                                  {((seg.kind === 'channel' && sPx >= 8) || sPx >= 26 || !legIsMulti) && (
                                    <g transform={screen(midX, -midY)} className={pillCls}>
                                      <rect
                                        x={labelOffX - pillW / 2}
                                        y={labelOffY - pillH / 2}
                                        width={pillW}
                                        height={pillH}
                                        rx={4}
                                      />
                                      <text x={labelOffX} y={labelOffY + 3.5} textAnchor="middle">
                                        {labelText}
                                      </text>
                                    </g>
                                  )}
                                </g>
                              )
                            })}
                          </g>
                        )
                      })}

                      {/* Right-angle CAD elbow marker for Manhattan L-shape ruler */}
                      {isManhattan && elbow && (() => {
                        const [ex, ey] = elbow
                        const ux0 = legs[0].x1 === ex ? 0 : Math.sign(legs[0].x1 - ex)
                        const uy0 = legs[0].y1 === ey ? 0 : -Math.sign(legs[0].y1 - ey)
                        const ux1 = legs[1].x2 === ex ? 0 : Math.sign(legs[1].x2 - ex)
                        const uy1 = legs[1].y2 === ey ? 0 : -Math.sign(legs[1].y2 - ey)
                        const leg0Px = Math.hypot(legs[0].x2 - legs[0].x1, legs[0].y2 - legs[0].y1) / k
                        const leg1Px = Math.hypot(legs[1].x2 - legs[1].x1, legs[1].y2 - legs[1].y1) / k
                        const c = 7
                        return (
                          <g transform={screen(ex, -ey)} pointerEvents="none">
                            {leg0Px >= 16 && leg1Px >= 16 && (
                              <path
                                d={`M ${ux0 * c},${uy0 * c} L ${(ux0 + ux1) * c},${(uy0 + uy1) * c} L ${ux1 * c},${uy1 * c}`}
                                className="fp-ruler-elbow"
                                strokeWidth={1.3}
                              />
                            )}
                            <circle cx={0} cy={0} r={2.5} className="fp-ruler-elbow-dot" />
                          </g>
                        )
                      })()}

                      {/* Overall total span / Manhattan distance pill */}
                      {showTotalPill && (
                        <g transform={screen(ruler.x2, -ruler.y2)} className="fp-ruler-pill is-total" pointerEvents="none">
                          {(() => {
                            const txt = isManhattan
                              ? `M ${formatRulerDim(totalUm)} (Δx ${formatUm(absDx)} + Δy ${formatUm(absDy)})`
                              : isDiagonal
                                ? `총 ${formatRulerDim(totalUm)} (Δx ${formatUm(absDx)} · Δy ${formatUm(absDy)})`
                                : `총 ${formatRulerDim(totalUm)}`
                            const tw = Math.max(54, txt.length * 6.8 + 12)
                            let bx = 10
                            let by = -22
                            if (isManhattan && elbow) {
                              const leg1 = legs[1]
                              const leg1Vert = Math.abs(leg1.y2 - leg1.y1) >= Math.abs(leg1.x2 - leg1.x1)
                              if (leg1Vert) {
                                bx = ruler.x2 < ruler.x1 ? -tw - 10 : 10
                                by = ruler.y2 >= elbow[1] ? -26 : 10
                              } else {
                                bx = ruler.x2 >= elbow[0] ? 12 : -tw - 12
                                by = ruler.y2 >= ruler.y1 ? -24 : 8
                              }
                            }
                            return (
                              <>
                                <rect x={bx} y={by} width={tw} height={18} rx={4} />
                                <text x={bx + tw / 2} y={by + 12.5} textAnchor="middle">{txt}</text>
                              </>
                            )
                          })()}
                        </g>
                      )}

                      {/* Inline delete button on placed rulers (excluded from Confluence PNG) */}
                      {!isDraft && onDelete && tool !== 'sandbox' && (
                        <g
                          transform={screen(ruler.x2, -ruler.y2)}
                          className="fp-ruler-del"
                          onMouseDown={e => { if (e.button === 0) e.stopPropagation() }}
                          onClick={e => { e.stopPropagation(); onDelete() }}
                        >
                          <circle cx={0} cy={0} r={7.5} />
                          <path d="M-2.6,-2.6 L2.6,2.6 M2.6,-2.6 L-2.6,2.6" />
                          <title>이 자 삭제</title>
                        </g>
                      )}
                    </g>
                  )
                }

                return (
                  <>
                    {computedRulers.map(({ ruler, legs, totalUm }) => renderRuler(
                      ruler.id,
                      ruler,
                      legs,
                      totalUm,
                      false,
                      () => commitRulers(prev => prev.filter(r => r.id !== ruler.id)),
                    ))}
                    {draftComputed && renderRuler(
                      '__draft__',
                      draftComputed.ruler,
                      draftComputed.legs,
                      draftComputed.totalUm,
                      true,
                    )}
                  </>
                )
              })()}

              {/* Live snap target reticle */}
              {tool === 'ruler' && rulerSubMode === 'measure' && rulerSnapPreview?.snapped && (
                <g transform={screen(rulerSnapPreview.x, -rulerSnapPreview.y)} pointerEvents="none" className="fp-ruler-snap fp-ruler-interactive-only">
                  {rulerSnapPreview.kind === 'corner' || rulerSnapPreview.kind === 'ruler' ? (
                    <polygon points="0,-6 6,0 0,6 -6,0" />
                  ) : (
                    <>
                      <line x1={-6} y1={0} x2={6} y2={0} />
                      <line x1={0} y1={-6} x2={0} y2={6} />
                      <circle r={3} />
                    </>
                  )}
                  {rulerSnapPreview.label && (
                    <text x={9} y={-7}>{rulerSnapPreview.label}</text>
                  )}
                </g>
              )}

              {/* Live Chop hover cut indicator on placed ruler */}
              {tool === 'ruler' && rulerSubMode === 'chop' && chopHover && !chopBox && (
                <g transform={screen(chopHover.x, -chopHover.y)} pointerEvents="none" className="fp-ruler-chop-mark fp-ruler-interactive-only">
                  <circle r={6} />
                  <line x1={-9} y1={-9} x2={9} y2={9} />
                  <line x1={9} y1={-9} x2={-9} y2={9} />
                  <rect x={10} y={-20} width={44} height={17} rx={4} />
                  <text x={32} y={-8.5} textAnchor="middle">✂ 분할</text>
                </g>
              )}

              {/* Live Chop drag box (cut out / trim intersected rulers) */}
              {chopBox && (
                <g pointerEvents="none" className="fp-ruler-chop-box fp-ruler-interactive-only">
                  <rect
                    x={Math.min(chopBox.x1, chopBox.x2)}
                    y={-Math.max(chopBox.y1, chopBox.y2)}
                    width={Math.abs(chopBox.x2 - chopBox.x1)}
                    height={Math.abs(chopBox.y2 - chopBox.y1)}
                    strokeWidth={px(1.6)}
                    strokeDasharray={`${px(5)} ${px(3)}`}
                  />
                  <g transform={screen(Math.min(chopBox.x1, chopBox.x2), -Math.max(chopBox.y1, chopBox.y2))}>
                    <rect x={0} y={-21} width={86} height={18} rx={4} className="fp-ruler-chop-badge" />
                    <text x={43} y={-8.5} textAnchor="middle">✂ 구간 잘라내기</text>
                  </g>
                </g>
              )}
            </g>
          )}
        </svg>

        {cellPackStore ? (
          <canvas key="cell-gl" ref={cellGlCanvasRef} className="fp-detail-canvas fp-cell-gl-canvas" aria-hidden="true" />
        ) : (
          <canvas key="legacy-2d" ref={detailCanvasRef} className="fp-detail-canvas" aria-hidden="true" />
        )}

        <canvas
          ref={ctsGlCanvasRef}
          className="fp-detail-canvas fp-cts-gl-canvas"
          style={{ display: ctsPackStore && ctsView?.enabled ? 'block' : 'none' }}
          aria-hidden="true"
        />

        {/* User Command Bounds Overlay SVG (sits above std-cell WebGL canvas; root is pointer-events:none so macros/pan stay unobstructed) */}
        {(() => {
          const showLayer = (layers.bounds || Boolean(ctsView?.enabled && ctsView.showBounds)) && Boolean(userBounds?.length)
          if (!showLayer && !boundDrawDraft) return null
          const visibleBounds = showLayer && userBounds ? userBounds.filter(b => b.visible !== false) : []
          if (!visibleBounds.length && !boundDrawDraft) return null
          const macroByName = showUserBoundViolations
            ? new Map(sandbox.effectiveMacros.map(m => [m.inst_name, m]))
            : null
          const HANDLE_CURSORS: Record<BoundResizeHandle, string> = {
            nw: 'nwse-resize',
            se: 'nwse-resize',
            ne: 'nesw-resize',
            sw: 'nesw-resize',
            n: 'ns-resize',
            s: 'ns-resize',
            e: 'ew-resize',
            w: 'ew-resize',
          }
          const allowEdit = !isOffscreenCapture && canWrite && tool === 'inspect' && !boundDrawMode
          const allowSelect = !isOffscreenCapture && tool === 'inspect' && !boundDrawMode

          return (
            <svg
              viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
              preserveAspectRatio="none"
              className="fp-ubound-overlay-svg"
              aria-hidden="true"
            >
              {visibleBounds.map((ub, bi) => {
                const isTransforming = boundTransformDraft?.boundId === ub.id
                const effBound: UserFloorplanBound = isTransforming && boundTransformDraft
                  ? { ...ub, points: boundTransformDraft.points, extra_polygons: boundTransformDraft.extra_polygons }
                  : ub
                const color = ub.color || USER_BOUND_PALETTE[bi % USER_BOUND_PALETTE.length]
                const isSelected = selectedUserBoundId === ub.id
                const analysis = boundAnalyses?.get(ub.id)
                const polys = allBoundPolygons(effBound)
                const [bx0, by0, bx1, by1] = boundBbox(effBound)
                const rect = polys.length === 1 ? isAxisAlignedRect(polys[0]) : null
                const dash =
                  ub.bound_type === 'guide' || ub.bound_type === 'region'
                    ? `${px(7)} ${px(4)}`
                    : ub.bound_type === 'soft'
                      ? `${px(3)} ${px(3)}`
                      : undefined
                const pctPart =
                  !isTransforming && analysis && analysis.insidePct !== null
                    ? ` · ${analysis.insidePct.toFixed(1)}%${analysis.outsideMacros.length > 0 ? ` (M-${analysis.outsideMacros.length})` : ''}`
                    : isTransforming
                      ? ` · ${formatUm(bx1 - bx0)}×${formatUm(by1 - by0)}µm`
                      : ''
                const badgeText = `${ub.name} [${userBoundToolLabel(ub.source_tool)}·${USER_BOUND_TYPE_LABELS[ub.bound_type]}]${pctPart}`
                const badgeW = Math.max(76, badgeText.length * 6.5 + 14)
                const hasFail = !isTransforming && analysis?.status === 'fail'
                const showHandles = isSelected && allowEdit && rect !== null && !(effBound.extra_polygons?.length)

                const startMove = (e: MouseEvent<SVGElement>) => {
                  if (!allowSelect || e.button !== 0 || spaceRef.current) return
                  e.stopPropagation()
                  onSelectUserBound?.(ub.id)
                  if (!allowEdit) return
                  const [ux, uy] = clientToUm(e.clientX, e.clientY)
                  stopArrowPan()
                  setCanvasDrag({
                    kind: 'bound-move',
                    boundId: ub.id,
                    startUmX: ux,
                    startUmY: uy,
                    origPoints: ub.points.map(([x, y]) => [x, y] as [number, number]),
                    origExtra: ub.extra_polygons?.map(ep => ep.map(([x, y]) => [x, y] as [number, number])),
                    moved: false,
                  })
                }

                return (
                  <g key={ub.id} data-user-bound-id={ub.id} data-user-bound-name={ub.name}>
                    {/* Out-of-bound std-cell warning zones */}
                    {showUserBoundViolations && !isTransforming && analysis && analysis.outsideZones.length > 0 && (
                      <g pointerEvents="none" className="fp-ubound-oob-layer">
                        {analysis.outsideZones.map((z, zi) => (
                          <rect
                            key={`oz-${zi}`}
                            x={z.x0}
                            y={-z.y1}
                            width={Math.max(px(2), z.x1 - z.x0)}
                            height={Math.max(px(2), z.y1 - z.y0)}
                            fill="#ef4444"
                            fillOpacity={0.18 + 0.24 * z.intensity}
                            stroke="#dc2626"
                            strokeOpacity={0.78}
                            strokeWidth={px(1.1)}
                          />
                        ))}
                      </g>
                    )}

                    {/* Out-of-bound Hard Macro warning outlines */}
                    {showUserBoundViolations && !isTransforming && analysis && macroByName && analysis.outsideMacros.map(mName => {
                      const m = macroByName.get(mName)
                      if (!m) return null
                      const mPts = macroWorldPolygon(m).map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ')
                      return (
                        <polygon
                          key={`om-${mName}`}
                          points={mPts}
                          fill="#ef4444"
                          fillOpacity={0.18}
                          stroke="#dc2626"
                          strokeWidth={px(2.2)}
                          strokeDasharray={`${px(4)} ${px(3)}`}
                          pointerEvents="none"
                        />
                      )
                    })}

                    {/* Bound polygons */}
                    {polys.map((poly, pi) => {
                      const ptsStr = poly.map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ')
                      return (
                        <g key={`p-${pi}`}>
                          <polygon
                            points={ptsStr}
                            fill={color}
                            fillOpacity={isSelected ? (isDarkTheme ? 0.17 : 0.12) : (isDarkTheme ? 0.11 : 0.08)}
                            stroke={color}
                            strokeWidth={px(isSelected ? 2.6 : (ub.bound_type === 'fence' || ub.bound_type === 'exclusive' ? 2.2 : 1.8))}
                            strokeDasharray={dash}
                            pointerEvents="none"
                          />
                          {allowSelect && (
                            <polygon
                              points={ptsStr}
                              fill="none"
                              stroke="transparent"
                              strokeWidth={px(11)}
                              pointerEvents="stroke"
                              style={{ cursor: allowEdit ? 'move' : 'pointer' }}
                              onMouseDown={startMove}
                            />
                          )}
                        </g>
                      )
                    })}

                    {/* Crisp screen-space header pill placed above top-left corner so box interior & handles stay unobstructed */}
                    {(bx1 - bx0) / k >= 34 && (() => {
                      const topScreenPx = (-by1 - vbY) / k
                      const pillY = topScreenPx >= 26 ? -23 : 4
                      return (
                        <g
                          transform={screen(bx0, -by1)}
                          pointerEvents={allowSelect ? 'all' : 'none'}
                          style={{ cursor: allowEdit ? 'move' : (allowSelect ? 'pointer' : undefined) }}
                          onMouseDown={startMove}
                        >
                          <rect
                            x={0}
                            y={pillY}
                            width={badgeW}
                            height={19}
                            rx={4}
                            className="fp-ubound-badge-rect"
                            stroke={hasFail ? '#dc2626' : color}
                            strokeWidth={isSelected ? 1.8 : 1.3}
                          />
                          <text
                            x={6}
                            y={pillY + 12.5}
                            className={`fp-ubound-badge-txt${hasFail ? ' is-fail' : ''}`}
                          >
                            {badgeText}
                          </text>
                        </g>
                      )
                    })()}

                    {/* 8 interactive resize handles for selected rectangular bound */}
                    {showHandles && rect && (() => {
                      const [rx0, ry0, rx1, ry1] = rect
                      const rmx = (rx0 + rx1) * 0.5
                      const rmy = (ry0 + ry1) * 0.5
                      const handles: { key: BoundResizeHandle; hx: number; hy: number }[] = [
                        { key: 'nw', hx: rx0, hy: ry1 },
                        { key: 'n', hx: rmx, hy: ry1 },
                        { key: 'ne', hx: rx1, hy: ry1 },
                        { key: 'e', hx: rx1, hy: rmy },
                        { key: 'se', hx: rx1, hy: ry0 },
                        { key: 's', hx: rmx, hy: ry0 },
                        { key: 'sw', hx: rx0, hy: ry0 },
                        { key: 'w', hx: rx0, hy: rmy },
                      ]
                      return (
                        <g className="fp-ubound-interactive-only">
                          {handles.map(h => (
                            <g
                              key={h.key}
                              transform={screen(h.hx, -h.hy)}
                              pointerEvents="all"
                              style={{ cursor: HANDLE_CURSORS[h.key] }}
                              data-bound-handle={h.key}
                              onMouseDown={e => {
                                if (e.button !== 0 || spaceRef.current) return
                                e.stopPropagation()
                                stopArrowPan()
                                setCanvasDrag({
                                  kind: 'bound-resize',
                                  boundId: ub.id,
                                  handle: h.key,
                                  origBbox: rect,
                                  moved: false,
                                })
                              }}
                            >
                              <rect x={-6} y={-6} width={12} height={12} fill="transparent" />
                              <rect
                                x={-4}
                                y={-4}
                                width={8}
                                height={8}
                                rx={1.5}
                                fill={isDarkTheme ? '#0f172a' : '#ffffff'}
                                stroke={color}
                                strokeWidth={2}
                              />
                            </g>
                          ))}
                        </g>
                      )
                    })()}
                  </g>
                )
              })}

              {/* Live drag-create preview box */}
              {boundDrawDraft && (() => {
                const [dx0, dy0, dx1, dy1] = boundDrawDraft
                const dwBox = dx1 - dx0
                const dhBox = dy1 - dy0
                const dimLbl = `(${formatUm(dx0)}, ${formatUm(dy0)}) ~ (${formatUm(dx1)}, ${formatUm(dy1)}) · ${formatUm(dwBox)}×${formatUm(dhBox)} µm`
                const lblW = Math.max(120, dimLbl.length * 6.4 + 14)
                return (
                  <g pointerEvents="none" className="fp-ubound-interactive-only">
                    <rect
                      x={dx0}
                      y={-dy1}
                      width={Math.max(px(1), dwBox)}
                      height={Math.max(px(1), dhBox)}
                      fill="#f59e0b"
                      fillOpacity={0.14}
                      stroke="#f59e0b"
                      strokeWidth={px(2.2)}
                      strokeDasharray={`${px(6)} ${px(4)}`}
                    />
                    <g transform={screen(dx0, -dy1)}>
                      <rect
                        x={0}
                        y={-23}
                        width={lblW}
                        height={19}
                        rx={4}
                        fill="#0f172a"
                        stroke="#f59e0b"
                        strokeWidth={1.2}
                      />
                      <text x={7} y={-10} className="fp-ubound-badge-txt" fill="#fef3c7">
                        {dimLbl}
                      </text>
                    </g>
                  </g>
                )
              })()}
            </svg>
          )
        })()}

        {!isOffscreenCapture && boundDrawMode && (
          <div className="fp-bound-draw-banner" role="status">
            <span>Bound 그리기 모드 — 도면에서 드래그하여 영역을 지정하세요 (Esc 취소)</span>
            <button type="button" onClick={() => onCancelBoundDrawMode?.()}>
              <X size={12} />취소
            </button>
          </div>
        )}

        {!isOffscreenCapture && (
          <>
        {hasStageSubbar && (
          <div ref={subbarRef} className="fp-stage-subbar">
            {tool === 'sandbox' && (
              <div className="fp-sandbox" aria-label="Hard Macro 배치 툴바">
                <div className="fp-sandbox-row">
                  <span className="fp-sb-count"><b>{activeTargets.length}</b>개 선택</span>
                  <div className="fp-seg is-small" role="group" aria-label="빠른 선택">
                    <button type="button" title="Ctrl+A" onClick={() => selectByFilter('all')}>전체 <span className="fp-num">{scene.macros.length}</span></button>
                    {hasSram && <button type="button" onClick={() => selectByFilter('sram')}>SRAM</button>}
                    {hasNonSram && <button type="button" onClick={() => selectByFilter('non_sram')}>SRAM 외</button>}
                    <button type="button" disabled={!primaryTarget} title="선택한 Hard Macro와 같은 Master 전체 선택" onClick={() => selectByFilter('master')}>같은 Master</button>
                    {scene.bist_summary.length > 0 && (
                      <button type="button" disabled={!primaryTarget?.bist_group} title="선택한 Hard Macro와 같은 BIST 그룹 전체 선택" onClick={() => selectByFilter('bist')}>같은 BIST</button>
                    )}
                  </div>
                  <IconButton label="선택 해제 (Esc)" disabled={!activeTargets.length} onClick={clearSelection}><X size={15} /></IconButton>
                  <i className="fp-divider" aria-hidden="true" />
                  <span className="fp-sb-label">방향</span>
                  <IconButton label="좌우 미러링 (MY)" disabled={!canWrite || !anySelectedUnlocked} onClick={() => transformSelected(m => ({ orient: flipOrientX(m.orient) }))}><FlipHorizontal2 size={15} /></IconButton>
                  <IconButton label="상하 미러링 (MX)" disabled={!canWrite || !anySelectedUnlocked} onClick={() => transformSelected(m => ({ orient: flipOrientY(m.orient) }))}><FlipVertical2 size={15} /></IconButton>
                  <IconButton label="90° 회전" disabled={!canWrite || !anySelectedUnlocked} onClick={() => transformSelected(m => ({ orient: rotateOrient90(m.orient) }))}><RotateCw size={15} /></IconButton>
                  <IconButton label={allSelectedLocked ? '잠금 해제' : '위치 잠금 (정렬·배열 기준점)'} pressed={allSelectedLocked} disabled={!canWrite || !activeTargets.length} onClick={toggleLockSelected}>
                    {allSelectedLocked ? <Unlock size={15} /> : <Lock size={15} />}
                  </IconButton>
                  <i className="fp-divider" aria-hidden="true" />
                  <span className="fp-sb-label">정렬</span>
                  <IconButton label="왼쪽 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('left')}><AlignStartVertical size={15} /></IconButton>
                  <IconButton label="가로 가운데 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('hcenter')}><AlignCenterVertical size={15} /></IconButton>
                  <IconButton label="오른쪽 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('right')}><AlignEndVertical size={15} /></IconButton>
                  <IconButton label="위쪽 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('top')}><AlignStartHorizontal size={15} /></IconButton>
                  <IconButton label="세로 가운데 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('vcenter')}><AlignCenterHorizontal size={15} /></IconButton>
                  <IconButton label="아래쪽 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('bottom')}><AlignEndHorizontal size={15} /></IconButton>
                  <IconButton label="가로 배열 (채널 간격)" disabled={!canWrite || activeTargets.length < 2} onClick={() => stackSelected('x')}><AlignHorizontalDistributeStart size={15} /></IconButton>
                  <IconButton label="세로 배열 (채널 간격)" disabled={!canWrite || activeTargets.length < 2} onClick={() => stackSelected('y')}><AlignVerticalDistributeStart size={15} /></IconButton>
                  <label className="fp-field" title="배열 시 Hard Macro 사이 채널 간격">
                    <span>채널</span>
                    <input type="number" min={0} max={500} value={channelGapUm} onChange={e => setChannelGapUm(e.target.value)} />
                    <em>µm</em>
                  </label>
                </div>

                <div className="fp-sandbox-row is-foot">
                  <IconButton label="실행 취소 (Ctrl+Z)" disabled={!canWrite || !histRef.current.undo.length} onClick={undo}><Undo2 size={15} /></IconButton>
                  <IconButton label="다시 실행 (Ctrl+Shift+Z)" disabled={!canWrite || !histRef.current.redo.length} onClick={redo}><Redo2 size={15} /></IconButton>
                  <IconButton label="전체 초기화" disabled={!overrides.size} onClick={() => onOverridesChange(new Map())}><RotateCcw size={14} /></IconButton>
                  <i className="fp-divider" aria-hidden="true" />
                  <IconButton label={`자석 스냅 ${snapEnabled ? '켜짐' : '꺼짐'} — 다른 Hard Macro의 Halo 경계·모서리·중심, Die 경계에 붙음 (드래그 중 Alt로 일시 해제)`} pressed={snapEnabled} onClick={() => setSnapEnabled(v => !v)}><Magnet size={15} /></IconButton>
                  <label className="fp-field is-tight">
                    <span>그리드</span>
                    <select value={snapUm} onChange={e => setSnapUm(Number(e.target.value))}>
                      <option value={0}>자유</option>
                      <option value={1}>1 µm</option>
                      <option value={5}>5 µm</option>
                      <option value={10}>10 µm</option>
                    </select>
                  </label>
                  <i className="fp-divider" aria-hidden="true" />
                  <span className={`fp-sb-status${hasWarnings ? ' is-warn' : ''}`}>
                    <i aria-hidden="true" />
                    {hasWarnings ? `경계 이탈 ${sandbox.outOfBounds.size} · 충돌 ${sandbox.overlapping.size}` : '충돌 없음'}
                  </span>
                  <span className="fp-sb-meta">변경 <b>{sandbox.changedCount}</b> · 잠금 <b>{sandbox.lockedCount}</b></span>
                  <span className="fp-push-right" />
                  {canWrite && (
                    <>
                      <input
                        type="text"
                        className="fp-proposal-input"
                        placeholder="제안안 이름"
                        value={proposalTitle}
                        onChange={e => setProposalTitle(e.target.value)}
                      />
                      <Button
                        size="sm"
                        disabled={savingProp || !sandbox.changedCount}
                        onClick={async () => {
                          setSavingProp(true)
                          try {
                            await onSaveProposal(proposalTitle.trim() || `Hard Macro 배치안 (${new Date().toLocaleTimeString('ko-KR')})`, '')
                            setProposalTitle('')
                          } finally {
                            setSavingProp(false)
                          }
                        }}
                      >
                        <Save size={13} />제안안 저장
                      </Button>
                      <i className="fp-divider" aria-hidden="true" />
                    </>
                  )}
                  <span className="fp-sb-label" title="Tcl/CSV 내보내기"><Download size={14} aria-hidden="true" /></span>
                  <div className="fp-seg is-small" role="group" aria-label="내보내기 형식">
                    <button type="button" title="Innovus Tcl 내려받기" onClick={() => downloadClientExport('innovus')}>Innovus</button>
                    <button type="button" title="ICC2 Tcl 내려받기" onClick={() => downloadClientExport('icc2')}>ICC2</button>
                    <button type="button" title="CSV 내려받기" onClick={() => downloadClientExport('csv')}>CSV</button>
                  </div>
                  <label className="fp-check" title="위치·방향·Halo가 수정된 Hard Macro만 Tcl/CSV로 내보냅니다">
                    <input type="checkbox" checked={onlyChangedTcl} onChange={e => onOnlyChangedTclChange(e.target.checked)} />
                    <span>변경분만</span>
                  </label>
                </div>
              </div>
            )}

            {tool === 'ruler' && (
              <div className="fp-sandbox fp-ruler-bar" aria-label="자 · Chop 측정 도구바">
                <div className="fp-sandbox-row">
                  <div className="fp-seg is-small" role="group" aria-label="자 동작 모드">
                    <button
                      type="button"
                      aria-pressed={rulerSubMode === 'measure'}
                      title="드래그하거나 시작·끝점을 클릭해 거리를 측정합니다 (빈 공간 더블클릭: 양쪽 경계까지 자동 측정)"
                      onClick={() => { setRulerSubMode('measure'); setChopBox(null); setChopHover(null) }}
                    >
                      <Ruler size={13} aria-hidden="true" />측정
                    </button>
                    <button
                      type="button"
                      aria-pressed={rulerSubMode === 'chop'}
                      title="Chop 자르기 (단축키 C) — 자 위 클릭: 2개로 분할 / 드래그 영역: 해당 구간 잘라내기"
                      onClick={() => { setRulerSubMode('chop'); setRulerDraft(null) }}
                    >
                      <Scissors size={13} aria-hidden="true" />Chop 자르기
                    </button>
                  </div>

                  <i className="fp-divider" aria-hidden="true" />

                  <button
                    type="button"
                    className={`fp-ruler-chip${rulerAutoChop ? ' is-on' : ''}`}
                    aria-pressed={rulerAutoChop}
                    title="Hard Macro·다각형 매크로·Blockage·Die 경계를 지날 때 구간별로 자동 분할(Chop)해 각 채널 간격과 매크로 폭을 표시합니다"
                    onClick={() => setRulerAutoChop(v => !v)}
                  >
                    <Scissors size={12} aria-hidden="true" />경계 자동 Chop
                  </button>

                  {rulerAutoChop && (
                    <button
                      type="button"
                      className={`fp-ruler-chip${rulerChannelsOnly ? ' is-on' : ''}`}
                      aria-pressed={rulerChannelsOnly}
                      title="자동 Chop 시 매크로·Blockage 내부 구간을 잘라내고 빈 채널 간격만 표시합니다"
                      onClick={() => {
                        const nextVal = !rulerChannelsOnly
                        setRulerChannelsOnly(nextVal)
                        if (rulers.some(r => r.autoChop)) {
                          commitRulers(prev => prev.map(r => (r.autoChop ? { ...r, channelsOnly: nextVal } : r)))
                        }
                      }}
                    >
                      채널만 표시
                    </button>
                  )}

                  <button
                    type="button"
                    className={`fp-ruler-chip${rulerSnapOn ? ' is-on' : ''}`}
                    aria-pressed={rulerSnapOn}
                    title="Hard Macro 모서리·변·Halo·Blockage·Die 경계에 자동 스냅합니다 (Alt 키로 일시 해제)"
                    onClick={() => setRulerSnapOn(v => !v)}
                  >
                    <Magnet size={12} aria-hidden="true" />경계 스냅
                  </button>

                  <button
                    type="button"
                    className={`fp-ruler-chip${rulerManhattan ? ' is-on' : ''}`}
                    aria-pressed={rulerManhattan}
                    title="가로·세로 L자 맨하탄 거리 측정 모드 (기본은 자유 대각선 · Shift+드래그로 즉시 전환)"
                    onClick={() => setRulerManhattan(v => !v)}
                  >
                    {rulerManhattan ? '맨하탄 L자' : '자유 (Shift: 맨하탄)'}
                  </button>

                  <i className="fp-divider" aria-hidden="true" />

                  {hasAutoChoppedRuler && (
                    <button
                      type="button"
                      className="fp-ruler-action-btn"
                      title="자동 Chop되거나 L자로 펼쳐진 구간을 개별 자(Ruler)로 분리 확정해 개별 삭제·재분할할 수 있게 합니다"
                      onClick={() => {
                        commitRulers(prev => prev.flatMap(r => (r.autoChop || r.manhattan ? explodeRulerSegments(r, rulerObstacles, makeRulerId) : [r])))
                      }}
                    >
                      <SplitSquareHorizontal size={13} aria-hidden="true" />구간 개별화
                    </button>
                  )}

                  <span className="fp-sb-count">측정 <b>{rulers.length}</b>개</span>
                  <IconButton label="자 실행 취소 (Ctrl+Z)" disabled={rulerUndoCount === 0} onClick={undoRulers}><Undo2 size={14} /></IconButton>
                  <button
                    type="button"
                    className="fp-ruler-action-btn is-danger"
                    disabled={rulers.length === 0 && !rulerDraft}
                    title="모든 자 지우기 (Shift+K)"
                    onClick={() => {
                      if (rulers.length) commitRulers(() => [])
                      setRulerDraft(null)
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />모두 지우기
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        {cellLabelLayout.items.length > 0 && (
          <div className={`fp-cell-pill-layer${tool !== 'inspect' || boundDrawMode || Boolean(boundTransformDraft) ? ' is-passthrough' : ''}`}>
            {cellLabelLayout.items.map(item => {
              const {
                kind,
                key,
                layer,
                groupName,
                bistGroup,
                bistMemberCount,
                bistMaxSpanUm,
                bistController,
                bistCtrlMacroCount,
                isNumOnly,
                hasManualOffset,
                memberPaths,
                label,
                cellCount,
                macroCount,
                areaUm2,
                focused,
                hovered: isHov,
                dimmed,
                rawAx,
                rawAy,
                px: lx,
                py: ly,
                compact,
              } = item
              const isBist = kind === 'bist' && Boolean(bistGroup)
              const grpOrder = !isBist && (groupFlowOverlay.segments.length > 0 || isNumOnly) ? groupOrderByKey.get(key) : undefined
              const isDraggingThis = draggingFlowId === key
              const pillTitle = isBist
                ? `${bistGroup} · ${bistMemberCount}개 SRAM${bistController ? ` · Controller: ${bistController}${cellCount > 0 ? ` (${cellCount.toLocaleString()} cells)` : (bistCtrlMacroCount > 0 ? ` (${bistCtrlMacroCount} macro)` : '')}` : ''} · 최대 이격 ${bistMaxSpanUm} µm (클릭: 단독 강조 · 드래그: 위치 조정${hasManualOffset ? ' · 더블클릭: 원위치' : ''})`
                : groupName
                  ? `${grpOrder ? `${grpOrder}. ` : ''}${groupName} (${memberPaths.length}개: ${memberPaths.slice(0, 4).join(', ')}) · ${cellCount.toLocaleString()} cells${macroCount > 0 ? ` · ${macroCount} macro` : ''} (클릭: 단독 강조 · 드래그: 위치 조정${hasManualOffset ? ' · 더블클릭: 원위치' : ''})`
                  : `${layer.path} — ${cellCount.toLocaleString()} cells · ${formatArea(areaUm2)} (클릭: 단독 강조 · 드래그: 위치 조정)`
              return (
                <div key={`cell-lbl-${key}`}>
                  {(compact || isHov || hasManualOffset) && (
                    <span
                      className={`fp-cell-anchor-dot${focused ? ' is-focused' : ''}${dimmed ? ' is-dimmed' : ''}`}
                      style={{ left: rawAx, top: rawAy, color: layer.color }}
                      aria-hidden="true"
                    />
                  )}
                  <button
                    type="button"
                    data-pill-key={key}
                    data-bist-group={isBist ? bistGroup || undefined : undefined}
                    className={`fp-cell-pill fp-mod-marker${isNumOnly ? ' is-num-only' : ''}${focused ? ' is-focused' : ''}${dimmed ? ' is-dimmed' : ''}${isDraggingThis ? ' is-dragging' : ''}`}
                    style={isNumOnly
                      ? { left: lx, top: ly, background: layer.color }
                      : {
                          left: lx,
                          top: ly,
                          borderLeftColor: layer.color,
                          ...(focused ? { borderTopColor: layer.color, borderRightColor: layer.color, borderBottomColor: layer.color } : {}),
                        }}
                    title={pillTitle}
                    onMouseDown={e => startPillDrag(e, item)}
                    onDoubleClick={e => {
                      e.stopPropagation()
                      if (!hasManualOffset) return
                      const nextOffsets = { ...(currentViewStateRef.current.groupPillOffsets || {}) }
                      delete nextOffsets[key]
                      const nextState: CanvasViewState = { ...currentViewStateRef.current, groupPillOffsets: nextOffsets }
                      currentViewStateRef.current = nextState
                      setGroupPillOffsets(nextOffsets)
                      emitViewStateNow(nextState)
                    }}
                    onMouseEnter={() => {
                      if (flowDragRef.current) return
                      if (isBist && bistGroup) setHoveredBistGroup(bistGroup)
                      else setHoveredModule(key)
                    }}
                    onMouseLeave={() => {
                      if (flowDragRef.current) return
                      if (isBist && bistGroup) setHoveredBistGroup(prev => (prev === bistGroup ? '' : prev))
                      else setHoveredModule(prev => (prev === key ? '' : prev))
                    }}
                    onClick={() => {
                      if (flowDragMovedRef.current) {
                        flowDragMovedRef.current = false
                        return
                      }
                      if (isBist && bistGroup) {
                        onSelectBistGroup?.(selectedBistGroup === bistGroup ? '' : bistGroup)
                      } else {
                        onFocusModule(key === selectedModule && cellLegendItems.length > 1 ? '' : key)
                      }
                    }}
                  >
                    {isNumOnly && grpOrder ? (
                      <span>{grpOrder}</span>
                    ) : (
                      <>
                        {grpOrder ? (
                          <em className="fp-cell-pill-order" style={{ background: layer.color }}>{grpOrder}</em>
                        ) : (
                          <i style={{ background: layer.color }} aria-hidden="true" />
                        )}
                        <span>{label}</span>
                      </>
                    )}
                  </button>
                </div>
              )
            })}
          </div>
        )}

        {(groupFlowOverlay.segments.length > 0 || cellLabelLayout.items.some(it => it.hasManualOffset)) && (
          <svg
            className="fp-group-flow-overlay"
            width={stageSize.w}
            height={stageSize.h}
            viewBox={`0 0 ${Math.max(1, stageSize.w)} ${Math.max(1, stageSize.h)}`}
            aria-label="그룹 순서 Data Path 화살표"
          >
            {/* Subtle dashed tether showing physical centroid when user dragged a pill away */}
            {cellLabelLayout.items.map(it => {
              if (!it.hasManualOffset) return null
              const cx = it.px + it.pillW * 0.5
              const cy = it.py + it.pillH * 0.5
              if (Math.hypot(cx - it.rawAx, cy - it.rawAy) <= 12) return null
              return (
                <line
                  key={`tether-${it.key}`}
                  x1={it.rawAx}
                  y1={it.rawAy}
                  x2={cx}
                  y2={cy}
                  className="fp-gf-tether"
                  stroke={it.layer.color}
                  opacity={it.dimmed ? 0.15 : 0.45}
                />
              )
            })}

            {groupFlowOverlay.segments.map(seg => {
              const d = `M ${seg.x1} ${seg.y1} Q ${seg.qx} ${seg.qy} ${seg.x2} ${seg.y2}`
              const isDrag = draggingFlowId === seg.id
              return (
                <g
                  key={seg.id}
                  className={`fp-gf-seg${seg.highlighted ? ' is-highlighted' : ''}${isDrag ? ' is-dragging' : ''}`}
                  opacity={seg.dimmed ? 0.22 : 1}
                >
                  <path d={d} className="fp-gf-halo" />
                  <path d={d} className="fp-gf-line" />
                  <g
                    data-flow-seg-id={seg.id}
                    className={`fp-gf-handle${tool === 'inspect' ? ' is-interactive' : ''}${seg.isManual ? ' is-manual' : ''}`}
                    transform={`translate(${seg.mx}, ${seg.my})`}
                    onMouseDown={e => startArcDrag(e, seg)}
                    onMouseEnter={() => {
                      if (!flowDragRef.current) setHoveredFlowSegId(seg.id)
                    }}
                    onMouseLeave={() => {
                      if (!flowDragRef.current) setHoveredFlowSegId(prev => (prev === seg.id ? '' : prev))
                    }}
                    onDoubleClick={e => {
                      e.stopPropagation()
                      if (!seg.isManual) return
                      const nextOffsets = { ...(currentViewStateRef.current.groupFlowArcOffsets || {}) }
                      delete nextOffsets[seg.id]
                      const nextState: CanvasViewState = { ...currentViewStateRef.current, groupFlowArcOffsets: nextOffsets }
                      currentViewStateRef.current = nextState
                      setGroupFlowArcOffsets(nextOffsets)
                      emitViewStateNow(nextState)
                    }}
                  >
                    <title>드래그하여 화살표 곡선 위치 조정{seg.isManual ? ' · 더블클릭으로 자동 경로 복원' : ''}</title>
                    <circle r={12} className="fp-gf-hit" />
                    <circle r={8.5} className="fp-gf-ring" />
                    <g transform={`rotate(${seg.angleDeg})`}>
                      <path d="M-8 -5.5 L5 0 L-8 5.5 L-5 0 Z" className="fp-gf-arrow" />
                    </g>
                  </g>
                </g>
              )
            })}
            {groupFlowOverlay.nodes.map(nd => (
              !nd.hasPill ? (
                <circle
                  key={`gfn-${nd.key}`}
                  cx={nd.sx}
                  cy={nd.sy}
                  r={4.2}
                  fill={nd.color}
                  stroke="#ffffff"
                  strokeWidth={1.8}
                  opacity={nd.dimmed ? 0.25 : 1}
                />
              ) : null
            ))}
          </svg>
        )}

        {!isOffscreenCapture && highlightedCell && k > 0 && (() => {
          const sx = (highlightedCell.x - vbX) / k
          const sy = (-highlightedCell.y - vbY) / k
          if (sx < -60 || sx > stageSize.w + 60 || sy < -60 || sy > stageSize.h + 60) return null
          const cKindTag = highlightedCell.kind === 'ff' ? 'FF' : highlightedCell.kind === 'lat' ? 'LAT' : 'CELL'
          const shortLeaf = highlightedCell.leafName.length > 26
            ? `${highlightedCell.leafName.slice(0, 25)}…`
            : highlightedCell.leafName
          const tagText = `${cKindTag} · ${shortLeaf}`
          const tagW = Math.max(76, Math.round(tagText.length * 6.8 + 18))
          const flipLeft = sx + 16 + tagW > stageSize.w - 12
          const rectX = flipLeft ? -(14 + tagW) : 14
          return (
            <svg
              className="fp-cell-pin-overlay"
              width={stageSize.w}
              height={stageSize.h}
              viewBox={`0 0 ${Math.max(1, stageSize.w)} ${Math.max(1, stageSize.h)}`}
              aria-hidden="true"
            >
              <g transform={`translate(${sx}, ${sy})`} className={`fp-cell-pin-marker is-${highlightedCell.kind}`}>
                <circle r={12} className="fp-cell-pin-halo" />
                <circle r={12} className="fp-cell-pin-ring" />
                <line x1={-18} y1={0} x2={-6} y2={0} className="fp-cell-pin-cross" />
                <line x1={6} y1={0} x2={18} y2={0} className="fp-cell-pin-cross" />
                <line x1={0} y1={-18} x2={0} y2={-6} className="fp-cell-pin-cross" />
                <line x1={0} y1={6} x2={0} y2={18} className="fp-cell-pin-cross" />
                <circle r={3} className="fp-cell-pin-dot" />
                <rect x={rectX} y={-23} width={tagW} height={22} rx={6} className="fp-cell-pin-pill" />
                <text x={rectX + 9} y={-8.5} className="fp-cell-pin-lbl">{tagText}</text>
              </g>
            </svg>
          )
        })()}

        {hasCtsLegend && ctsPackStore && ctsView && (
          <FloatingLegendPanel
            storageKey="design_atlas.fp.cts_legend.v1"
            className="fp-cts-hud"
            ariaLabel="CTS 컬러 범례"
            title={
              <strong>
                CTS · {ctsView.colorBy === 'depth' ? 'Depth(Level)' : ctsView.colorBy === 'latency' ? 'Latency (ps)' : ctsView.colorBy === 'skew' ? 'Skew (ps)' : ctsView.colorBy === 'slew' ? 'Slew (ps)' : ctsView.colorBy === 'bound' ? 'Bound 소속·이탈' : 'Clock 도메인'}
              </strong>
            }
            stageSize={stageSize}
            stageRef={stageRef}
            topInset={subbarHeight}
            defaultTop={12}
            defaultRight={ctsDefaultRight}
            defaultMaxWidth={310}
            defaultMaxHeightRatio={0.45}
            minWidth={196}
            minHeight={82}
            zIndex={ctsLegendZIndex}
            onFocus={() => focusLegend('cts')}
            collapsed={!ctsLegendOpen}
            onToggleCollapse={toggleCtsLegend}
            hideLabel="CTS 범례 숨기기 (한 줄로 접기)"
            hideTitle="숨기기 (한 줄로 접기)"
            expandLabel="CTS 범례 다시 보기"
            expandTitle="다시 보기 (클릭하여 펼치기 · 드래그로 이동)"
            onInteractingChange={handleLegendInteracting}
          >
            <div className="fp-cts-hud-hint">□ Sink 셀 클릭 → 상세</div>
            {ctsView.colorBy === 'depth' ? (
              <div className="fp-cts-swatches">
                {Array.from({ length: Math.min(CTS_DEPTH_PALETTE.length, ctsPackStore.index.totals.max_depth + 1) }, (_, d) => (
                  <button
                    key={d}
                    type="button"
                    className={`fp-cts-sw-btn${ctsView.selectedDepth === d ? ' is-active' : ''}`}
                    onClick={() => onCtsViewChange?.({ ...ctsView, selectedDepth: ctsView.selectedDepth === d ? null : d })}
                  >
                    <i style={{ background: depthColorHex(d, isDarkTheme) }} aria-hidden="true" />L{d}
                  </button>
                ))}
              </div>
            ) : ctsView.colorBy === 'bound' ? (
              <div className="fp-cts-swatches">
                <span><i style={{ background: isDarkTheme ? '#60a5fa' : '#2563eb' }} aria-hidden="true" />Bound 정상</span>
                <span><i style={{ background: isDarkTheme ? '#f87171' : '#dc2626' }} aria-hidden="true" />Bound 이탈 ({ctsPackStore.index.totals.out_of_bound_sinks})</span>
                <span><i style={{ background: '#94a3b8' }} aria-hidden="true" />미지정</span>
              </div>
            ) : ctsView.colorBy === 'clock' ? (
              (() => {
                const activeSet = ctsPackStore.resolveActiveClockIds(ctsView)
                const pool = activeSet !== null
                  ? ctsPackStore.index.clocks.filter(c => activeSet.has(c.id))
                  : ctsPackStore.index.clocks
                const visible = pool.slice(0, 8)
                const hiddenCount = Math.max(0, pool.length - visible.length)
                return (
                  <div className="fp-cts-swatches">
                    {visible.map(ck => (
                      <span key={ck.id}><i style={{ background: clockColorHex(ck.id, isDarkTheme) }} aria-hidden="true" />{ck.name}</span>
                    ))}
                    {hiddenCount > 0 && <span className="fp-cts-hud-more">+ 외 {hiddenCount}개</span>}
                  </div>
                )
              })()
            ) : (
              <div className="fp-cts-grad-wrap">
                <div className={`fp-cts-grad-bar${ctsView.colorBy === 'skew' ? ' is-skew' : ''}`} />
                <div className="fp-cts-grad-ticks">
                  <span>{ctsView.colorBy === 'skew' ? 'Early (-)' : 'Min'}</span>
                  <span>{ctsView.colorBy === 'skew' ? '0 ps' : 'Mid'}</span>
                  <span>{ctsView.colorBy === 'skew' ? 'Late (+)' : 'Max'}</span>
                </div>
              </div>
            )}
            {(ctsView.showTrunkRoutes || ctsView.showLeafRoutes) && ctsView.routeColorBy === 'metal' && (
              <div className="fp-cts-swatches is-metal">
                {ctsPackStore.index.metal_layers.map((m, i) => (
                  <span key={m}><i style={{ background: metalColorHex(m, i, isDarkTheme) }} aria-hidden="true" />{m}</span>
                ))}
              </div>
            )}
          </FloatingLegendPanel>
        )}

        {resolvedPtPaths.length > 0 && (
          <FloatingLegendPanel
            storageKey="design_atlas.fp.pt_timing.v1"
            className="fp-pt-panel"
            ariaLabel="PrimeTime Timing 경로 목록"
            title={
              <span className="fp-pt-panel-title">
                <Route size={13} aria-hidden="true" />
                PT Timing
              </span>
            }
            count={`${visiblePtPaths.length}/${resolvedPtPaths.length}`}
            stageSize={stageSize}
            stageRef={stageRef}
            topInset={subbarHeight}
            defaultTop={12}
            defaultRight={ptDefaultRight}
            defaultMaxWidth={368}
            defaultMaxHeightRatio={0.62}
            minWidth={268}
            minHeight={150}
            zIndex={ptLegendZIndex}
            onFocus={() => focusLegend('pt')}
            collapsed={!ptPanelOpen}
            onToggleCollapse={togglePtPanel}
            hideLabel="PT Timing 패널 숨기기 (한 줄로 접기)"
            hideTitle="숨기기 (한 줄로 접기 · 도면 경로는 유지됩니다)"
            expandLabel="PT Timing 패널 다시 보기"
            expandTitle="다시 보기 (클릭하여 펼치기 · 드래그로 이동)"
            onInteractingChange={handleLegendInteracting}
          >
            <div className="fp-pt-panel-controls">
              <button
                type="button"
                className="fp-pt-ctrl-btn is-primary"
                title="PrimeTime Timing Report를 붙여넣어 경로를 추가하거나 교체합니다"
                onClick={() => setPtImportOpen(true)}
              >
                <ClipboardPaste size={12} aria-hidden="true" />리포트 붙여넣기
              </button>
              <div className="fp-label-seg" role="group" aria-label="경로 표시 방식">
                <button
                  type="button"
                  className={!ptShowWaypoints ? 'is-on' : undefined}
                  aria-pressed={!ptShowWaypoints}
                  title="Startpoint → Endpoint 직선 경로만 깔끔하게 표시"
                  onClick={() => setPtShowWaypoints(false)}
                >
                  Start–End
                </button>
                <button
                  type="button"
                  className={ptShowWaypoints ? 'is-on' : undefined}
                  aria-pressed={ptShowWaypoints}
                  title="리포트의 중간 경유 계층/매크로/좌표를 거쳐 연결"
                  onClick={() => setPtShowWaypoints(true)}
                >
                  경유 포함
                </button>
              </div>
              <button
                type="button"
                className="fp-pt-icon-btn"
                disabled={visiblePtPaths.length === 0}
                aria-label="표시 중인 모든 경로에 화면 맞춤"
                title="표시 중인 모든 경로에 화면 맞춤"
                onClick={() => fitPtPaths(visiblePtPaths)}
              >
                <Scan size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="fp-pt-icon-btn is-danger"
                aria-label="모든 Timing 경로 지우기"
                title="모든 Timing 경로 지우기"
                onClick={clearAllPtPaths}
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            </div>

            <div className="fp-pt-panel-summary">
              <span>도면 매칭 <b>{ptResolvedCount}/{resolvedPtPaths.length}</b></span>
              {ptViolatedCount > 0 && <span className="is-viol">위반 <b>{ptViolatedCount}</b></span>}
              {selectedPtPathId && (
                <button
                  type="button"
                  className="fp-pt-clear-sel"
                  onClick={() => setSelectedPtPathId('')}
                >
                  전체 보기
                </button>
              )}
            </div>

            <div className="fp-pt-path-list">
              {resolvedPtPaths.map(rp => {
                const isHidden = hiddenPtPathIds.has(rp.path.id)
                const isSelected = selectedPtPathId === rp.path.id
                const isExpanded = expandedPtStagesId === rp.path.id
                const distUm = ptShowWaypoints && rp.waypoints.length > 2 ? rp.hopManhattanUm : rp.manhattanUm
                const startHier = rp.start.hierPath
                const endHier = rp.end.hierPath
                const uniqueHiers = Array.from(new Set([startHier, endHier].filter((h): h is string => Boolean(h))))
                const allHiersColored = uniqueHiers.length > 0 && uniqueHiers.every(h => moduleLayers.some(l => l.path === h))

                return (
                  <div
                    key={rp.path.id}
                    className={`fp-pt-card${isSelected ? ' is-selected' : ''}${isHidden ? ' is-hidden' : ''}${!rp.resolved ? ' is-unmatched' : ''}`}
                    onMouseEnter={() => {
                      if (rp.resolved && !isHidden) {
                        setHoveredPtOnCanvas(false)
                        setHoveredPtPathId(rp.path.id)
                      }
                    }}
                    onMouseLeave={() => setHoveredPtPathId(prev => (prev === rp.path.id ? '' : prev))}
                  >
                    <div className="fp-pt-card-head">
                      <button
                        type="button"
                        className="fp-pt-vis-btn"
                        disabled={!rp.resolved}
                        aria-label={isHidden ? `경로 #${rp.path.index + 1} 표시` : `경로 #${rp.path.index + 1} 숨기기`}
                        title={!rp.resolved ? '좌표 미매칭 경로' : isHidden ? '도면에 표시' : '도면에서 숨기기'}
                        onClick={() => togglePtPathVisibility(rp.path.id)}
                      >
                        {isHidden || !rp.resolved ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        className="fp-pt-card-select"
                        onClick={() => {
                          if (!rp.resolved) return
                          if (isHidden) togglePtPathVisibility(rp.path.id)
                          setSelectedPtPathId(prev => (prev === rp.path.id ? '' : rp.path.id))
                        }}
                      >
                        <i className="fp-pt-swatch" style={{ background: rp.color }} aria-hidden="true" />
                        <strong className="fp-pt-card-num">#{rp.path.index + 1}</strong>
                        <span className={`fp-pt-slack is-${rp.path.status.toLowerCase()}`}>
                          {rp.path.slack !== null
                            ? `${formatPtTime(rp.path.slack, rp.path.timeUnit, true)}${rp.path.status === 'VIOLATED' ? ' VIOL' : rp.path.status === 'MET' ? ' MET' : ''}`
                            : rp.path.status !== 'UNKNOWN' ? rp.path.status : 'slack —'}
                        </span>
                        {rp.path.pathGroup && <span className="fp-pt-grp">{rp.path.pathGroup}</span>}
                        {rp.path.pathType && <span className="fp-pt-type">{rp.path.pathType}</span>}
                      </button>
                      <div className="fp-pt-card-acts">
                        {rp.resolved && (
                          <button
                            type="button"
                            className="fp-pt-mini-btn"
                            title="이 경로에 맞게 확대/이동"
                            aria-label={`경로 #${rp.path.index + 1}로 이동`}
                            onClick={() => {
                              if (isHidden) togglePtPathVisibility(rp.path.id)
                              setSelectedPtPathId(rp.path.id)
                              fitPtPaths([rp])
                            }}
                          >
                            <Crosshair size={12} aria-hidden="true" />
                          </button>
                        )}
                        <button
                          type="button"
                          className="fp-pt-mini-btn"
                          title="경로 삭제"
                          aria-label={`경로 #${rp.path.index + 1} 삭제`}
                          onClick={() => removePtPath(rp.path.id)}
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    <div
                      className="fp-pt-endpoints"
                      onClick={() => {
                        if (!rp.resolved) return
                        if (isHidden) togglePtPathVisibility(rp.path.id)
                        setSelectedPtPathId(prev => (prev === rp.path.id ? '' : rp.path.id))
                      }}
                    >
                      <div className="fp-pt-ep-row">
                        <span className="fp-pt-tag is-s">S</span>
                        <code title={rp.start.rawName}>{shortPtName(rp.start.rawName, 34)}</code>
                        <em className={`fp-pt-res-chip is-${rp.start.kind}`} title={rp.start.matchedLabel || '매칭 실패'}>
                          {PT_RESOLUTION_LABEL[rp.start.kind]}
                        </em>
                      </div>
                      <div className="fp-pt-ep-row">
                        <span className="fp-pt-tag is-e">E</span>
                        <code title={rp.end.rawName}>{shortPtName(rp.end.rawName, 34)}</code>
                        <em className={`fp-pt-res-chip is-${rp.end.kind}`} title={rp.end.matchedLabel || '매칭 실패'}>
                          {PT_RESOLUTION_LABEL[rp.end.kind]}
                        </em>
                      </div>
                    </div>

                    <div className="fp-pt-card-foot">
                      {distUm !== null ? (
                        <span>
                          거리 <b>{formatUm(distUm)} µm</b>
                          {rp.sameLocation && ' (동일 계층)'}
                        </span>
                      ) : (
                        <span className="is-warn">현재 블록에서 좌표를 찾지 못함</span>
                      )}
                      {rp.path.arrivalTime !== null && (
                        <span>Arr <b>{formatPtTime(rp.path.arrivalTime, rp.path.timeUnit)}</b></span>
                      )}
                      {uniqueHiers.length > 0 && (
                        <button
                          type="button"
                          className={`fp-pt-foot-btn${allHiersColored ? ' is-on' : ''}`}
                          title={`Start/End 매칭 계층(${uniqueHiers.join(', ')})을 도면에 색칠합니다`}
                          onClick={() => {
                            for (const h of uniqueHiers) {
                              const already = moduleLayers.some(l => l.path === h)
                              if (allHiersColored ? already : !already) {
                                onToggleModuleLayer(h)
                              }
                            }
                          }}
                        >
                          계층 색칠
                        </button>
                      )}
                      {rp.stages.length > 0 && (
                        <button
                          type="button"
                          className={`fp-pt-foot-btn${isExpanded ? ' is-on' : ''}`}
                          onClick={() => setExpandedPtStagesId(prev => (prev === rp.path.id ? '' : rp.path.id))}
                        >
                          {isExpanded ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
                          {rp.stages.length}단계
                        </button>
                      )}
                    </div>

                    {isExpanded && rp.stages.length > 0 && (
                      <div className="fp-pt-stages">
                        {rp.stages.map((rs, si) => {
                          const hasCoord = rs.resolved.x !== null && rs.resolved.y !== null
                          return (
                            <button
                              key={`${rp.path.id}-st-${si}`}
                              type="button"
                              className={`fp-pt-stage-row${hasCoord ? ' is-clickable' : ''}`}
                              disabled={!hasCoord}
                              title={`${rs.stage.point}${rs.stage.cellType ? ` (${rs.stage.cellType})` : ''}${hasCoord ? ` · (${formatUm(rs.resolved.x!)}, ${formatUm(rs.resolved.y!)}) µm — 클릭하여 이동` : ''}`}
                              onClick={() => {
                                if (rs.resolved.x !== null && rs.resolved.y !== null) {
                                  focusPtCoord(rs.resolved.x, rs.resolved.y)
                                }
                              }}
                            >
                              <span className="fp-pt-stage-pt">{shortPtName(rs.stage.point, 26)}</span>
                              <span className="fp-pt-stage-num">{rs.stage.incr !== null ? rs.stage.incr.toFixed(3) : '—'}</span>
                              <span className="fp-pt-stage-num is-arr">
                                {rs.stage.arrival !== null ? rs.stage.arrival.toFixed(3) : '—'}
                                {rs.stage.edge ? ` ${rs.stage.edge}` : ''}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </FloatingLegendPanel>
        )}

        <div ref={marqueeRef} className="fp-marquee" aria-hidden="true" />

        {(cellPackStore && cellLegendItems.length > 0 ? (
            <FloatingLegendPanel
              storageKey="design_atlas.fp.mod_legend.v1"
              className="fp-mod-legend"
              ariaLabel="표시 중인 Instance 위치"
              title={<span>Instance</span>}
              count={cellLegendItems.length}
              stageSize={stageSize}
              stageRef={stageRef}
              topInset={subbarHeight}
              defaultTop={12}
              defaultRight={baseRightEdge}
              defaultMaxWidth={320}
              defaultMaxHeightRatio={0.45}
              minWidth={220}
              minHeight={116}
              zIndex={modLegendZIndex}
              onFocus={() => focusLegend('mod')}
              collapsed={!modLegendOpen}
              onToggleCollapse={toggleModLegend}
              hideLabel="Instance 범례 숨기기 (한 줄로 접기)"
              hideTitle="숨기기 (한 줄로 접기)"
              expandLabel="Instance 범례 다시 보기"
              expandTitle="다시 보기 (클릭하여 펼치기 · 드래그로 이동)"
              onInteractingChange={handleLegendInteracting}
              onAnchoredRightSpanChange={setModLegendRightSpan}
            >
              <div className="fp-legend-label-row">
                <span>라벨</span>
                <div className="fp-label-seg" role="group" aria-label="도면 라벨 표시 모드">
                  {([
                    ['auto', '자동', '겹치지 않는 라벨을 실제 셀 중심에 표시 (드래그로 위치 미세 조정)'],
                    ['number', '번호', '그룹을 컴팩트 원형 번호(①②③)로만 표시해 근접 화살표 시야 확보'],
                    ['focus', '선택', '선택하거나 마우스를 올린 항목 라벨만 표시'],
                    ['off', '끔', '도면 라벨 숨김'],
                  ] as const).map(([mode, text, tip]) => (
                    <button
                      key={mode}
                      type="button"
                      className={cellLabelMode === mode ? 'is-on' : undefined}
                      aria-pressed={cellLabelMode === mode}
                      title={tip}
                      onClick={() => setCellLabelMode(mode)}
                    >
                      {text}
                    </button>
                  ))}
                </div>
              </div>
              <div className="fp-legend-sliders">
                <label className="fp-legend-slider" title="셀·매크로 하이라이트 투명도 조절">
                  <span>투명도</span>
                  <input
                    type="range"
                    min={20}
                    max={100}
                    step={5}
                    value={Math.round(cellOpacity * 100)}
                    onChange={e => setCellOpacity(Number(e.target.value) / 100)}
                  />
                  <b>{Math.round(cellOpacity * 100)}%</b>
                </label>
                <label className="fp-legend-slider" title="줌아웃 시 셀 연결 블러 강도 조절 (0% 끔 · 줌인 시 자동 0%)">
                  <span>블러</span>
                  <input
                    type="range"
                    min={0}
                    max={200}
                    step={10}
                    value={Math.round(cellBlurStrength * 100)}
                    onChange={e => setCellBlurStrength(Number(e.target.value) / 100)}
                  />
                  <b>{cellBlurStrength <= 0.01 ? '끔' : `${Math.round(cellBlurStrength * 100)}%`}</b>
                </label>
              </div>
              {hasCustomFlowOffsets && (
                <div className="fp-legend-reset-bar">
                  <span>라벨·화살표 수동 조정됨</span>
                  <button type="button" onClick={resetAllFlowOffsets}>위치 초기화</button>
                </div>
              )}
              {cellLabelMode === 'auto' && cellLabelLayout.hiddenCount > 0 && (
                <div className="fp-legend-cull-note">겹치는 라벨 {cellLabelLayout.hiddenCount}개 생략 · 줌인 또는 항목 hover 시 표시</div>
              )}
              <div className="fp-mod-legend-list">
                {cellLegendItems.map(({ key, layer, groupName, memberPaths, cellCount, macroCount, areaUm2 }) => {
                  const isFocused = key === selectedModule
                  const isHovered = key === hoveredModule
                  const grpOrder = groupFlowOverlay.segments.length > 0 ? groupFlowOverlay.orderByKey.get(key) : undefined
                  const titleName = groupName || layer.path
                  const metaText = groupName
                    ? `${memberPaths.length}개${cellCount > 0 ? ` · ${cellCount.toLocaleString()}` : ''}${macroCount > 0 ? ` · M${macroCount}` : ''}`
                    : `${cellCount > 0 ? cellCount.toLocaleString() : `M${macroCount}`} · ${formatArea(areaUm2)}`
                  const tip = groupName
                    ? `${grpOrder ? `${grpOrder}. ` : ''}${groupName} (${memberPaths.join(', ')}) — 클릭: 단독 강조/해제`
                    : `${layer.path} — ${cellCount.toLocaleString()} cells · 셀 면적 ${formatArea(areaUm2)} (hover: 위치 강조 · 클릭: 단독 고정/해제)`
                  return (
                    <div
                      key={key}
                      data-pill-key={key}
                      className={`fp-mod-legend-row${isFocused || isHovered ? ' is-focused' : ''}`}
                      onMouseEnter={() => {
                        if (!flowDragRef.current) setHoveredModule(key)
                      }}
                      onMouseLeave={() => {
                        if (!flowDragRef.current) setHoveredModule(prev => (prev === key ? '' : prev))
                      }}
                    >
                      <button
                        type="button"
                        className="fp-mod-legend-name"
                        title={tip}
                        onClick={() => onFocusModule(isFocused && cellLegendItems.length > 1 ? '' : key)}
                      >
                        {grpOrder ? (
                          <em className="fp-cell-pill-order" style={{ background: layer.color }}>{grpOrder}</em>
                        ) : (
                          <i style={{ background: layer.color }} aria-hidden="true" />
                        )}
                        <span>{titleName}</span>
                        <small>{metaText}</small>
                      </button>
                      <button type="button" className="fp-mod-legend-x" aria-label={`${titleName} 숨기기`} title="숨기기" onClick={() => onToggleModuleLayer(key)}><X size={12} /></button>
                    </div>
                  )
                })}
              </div>
            </FloatingLegendPanel>
        ) : !cellPackStore && moduleShapes.length > 0 ? (
            <FloatingLegendPanel
              storageKey="design_atlas.fp.mod_legend.v1"
              className="fp-mod-legend"
              ariaLabel="표시 중인 Instance 위치"
              title={<span>Instance 위치</span>}
              count={moduleShapes.length}
              stageSize={stageSize}
              stageRef={stageRef}
              topInset={subbarHeight}
              defaultTop={12}
              defaultRight={baseRightEdge}
              defaultMaxWidth={320}
              defaultMaxHeightRatio={0.45}
              minWidth={220}
              minHeight={96}
              zIndex={modLegendZIndex}
              onFocus={() => focusLegend('mod')}
              collapsed={!modLegendOpen}
              onToggleCollapse={toggleModLegend}
              hideLabel="Instance 범례 숨기기 (한 줄로 접기)"
              hideTitle="숨기기 (한 줄로 접기)"
              expandLabel="Instance 범례 다시 보기"
              expandTitle="다시 보기 (클릭하여 펼치기 · 드래그로 이동)"
              onInteractingChange={handleLegendInteracting}
              onAnchoredRightSpanChange={setModLegendRightSpan}
            >
              <div className="fp-mod-legend-list">
                {moduleShapes.map(({ layer, mr, prepared, contour }) => {
                  const peakPct = Math.round(prepared.peakOcc * 100)
                  const ptNote = prepared.pointsUm
                    ? (prepared.isExactPoints ? ` · 실제 셀 100% (${prepared.pointsUm.length / 2}점)` : ` · 균등 샘플 ${prepared.pointsUm.length / 2}점`)
                    : ' · 구버전 32×32 추정'
                  const tip = `${layer.path} — ${mr.cell_count.toLocaleString()} cells · 셀 면적 ${formatArea(mr.area_um2)}${contour.outerAreaUm2 > 0 ? ` · 윤곽 ${formatArea(contour.outerAreaUm2)}` : ''} · 최대 타일 점유 ${peakPct}%${ptNote}`
                  return (
                    <div key={layer.path} className={`fp-mod-legend-row${layer.path === selectedModule ? ' is-focused' : ''}`}>
                      <button type="button" className="fp-mod-legend-name" title={tip} onClick={() => onFocusModule(layer.path)}>
                        <i style={{ background: layer.color }} aria-hidden="true" />
                        <span>{layer.path}</span>
                        <small>{mr.cell_count.toLocaleString()} · {formatArea(mr.area_um2)}</small>
                      </button>
                      <button type="button" className="fp-mod-legend-x" aria-label={`${layer.path} 숨기기`} title="숨기기" onClick={() => onToggleModuleLayer(layer.path)}><X size={12} /></button>
                    </div>
                  )
                })}
              </div>
            </FloatingLegendPanel>
        ) : !ctsActive && colorBy === 'bist' && bistVisualGroups.length > 0 ? (
            <FloatingLegendPanel
              storageKey="design_atlas.fp.mod_legend.v1"
              className="fp-mod-legend"
              ariaLabel="표시 중인 BIST 그룹"
              title={<span>BIST</span>}
              count={bistVisualGroups.length}
              stageSize={stageSize}
              stageRef={stageRef}
              topInset={subbarHeight}
              defaultTop={12}
              defaultRight={baseRightEdge}
              defaultMaxWidth={320}
              defaultMaxHeightRatio={0.45}
              minWidth={220}
              minHeight={116}
              zIndex={modLegendZIndex}
              onFocus={() => focusLegend('mod')}
              collapsed={!modLegendOpen}
              onToggleCollapse={toggleModLegend}
              hideLabel="BIST 범례 숨기기 (한 줄로 접기)"
              hideTitle="숨기기 (한 줄로 접기)"
              expandLabel="BIST 범례 다시 보기"
              expandTitle="다시 보기 (클릭하여 펼치기 · 드래그로 이동)"
              onInteractingChange={handleLegendInteracting}
              onAnchoredRightSpanChange={setModLegendRightSpan}
            >
              <div className="fp-legend-label-row">
                <span>라벨</span>
                <div className="fp-label-seg" role="group" aria-label="BIST 라벨 표시 모드">
                  {([
                    ['auto', '자동', '모든 BIST 그룹 라벨을 중심에 표시 (드래그로 위치 미세 조정)'],
                    ['focus', '선택', '선택하거나 마우스를 올린 BIST 그룹 라벨만 표시'],
                    ['off', '끔', '도면 라벨 숨김'],
                  ] as const).map(([mode, text, tip]) => (
                    <button
                      key={mode}
                      type="button"
                      className={(cellLabelMode === 'number' ? 'auto' : cellLabelMode) === mode ? 'is-on' : undefined}
                      aria-pressed={(cellLabelMode === 'number' ? 'auto' : cellLabelMode) === mode}
                      title={tip}
                      onClick={() => setCellLabelMode(mode)}
                    >
                      {text}
                    </button>
                  ))}
                </div>
              </div>
              {cellPackStore && bistVisualGroups.some(bg => bg.ctrlNodeIds.length > 0) && (
                <div className="fp-legend-sliders">
                  <label className="fp-legend-slider" title="BIST 메모리·컨트롤러 하이라이트 투명도 조절">
                    <span>투명도</span>
                    <input
                      type="range"
                      min={20}
                      max={100}
                      step={5}
                      value={Math.round(cellOpacity * 100)}
                      onChange={e => setCellOpacity(Number(e.target.value) / 100)}
                    />
                    <b>{Math.round(cellOpacity * 100)}%</b>
                  </label>
                  <label className="fp-legend-slider" title="줌아웃 시 컨트롤러 셀 연결 블러 강도 조절">
                    <span>블러</span>
                    <input
                      type="range"
                      min={0}
                      max={200}
                      step={10}
                      value={Math.round(cellBlurStrength * 100)}
                      onChange={e => setCellBlurStrength(Number(e.target.value) / 100)}
                    />
                    <b>{cellBlurStrength <= 0.01 ? '끔' : `${Math.round(cellBlurStrength * 100)}%`}</b>
                  </label>
                </div>
              )}
              {hasCustomFlowOffsets && (
                <div className="fp-legend-reset-bar">
                  <span>라벨 위치 수동 조정됨</span>
                  <button type="button" onClick={resetAllFlowOffsets}>위치 초기화</button>
                </div>
              )}
              <div className="fp-mod-legend-list">
                {bistVisualGroups.map(bg => {
                  const isFocused = bg.bist.bist_group === selectedBistGroup
                  const isHovered = bg.bist.bist_group === hoveredBistGroup
                  const ctrlNote = bg.ctrlCellCount > 0
                    ? ` · ${bg.ctrlCellCount.toLocaleString()}c`
                    : (bg.ctrlMacroCount > 0 ? ` · +Ctrl` : '')
                  const tip = `${bg.bist.bist_group} · ${bg.bist.member_count}개 SRAM${bg.bist.controller ? ` · Ctrl: ${bg.bist.controller}${bg.ctrlCellCount > 0 ? ` (${bg.ctrlCellCount.toLocaleString()} cells)` : ''}` : ''} · 최대 이격 ${bg.bist.max_manhattan_span_um} µm (hover: 강조 · 클릭: 단독 고정/해제)`
                  return (
                    <div
                      key={bg.key}
                      data-pill-key={bg.key}
                      className={`fp-mod-legend-row${isFocused || isHovered ? ' is-focused' : ''}`}
                      onMouseEnter={() => {
                        if (!flowDragRef.current) setHoveredBistGroup(bg.bist.bist_group)
                      }}
                      onMouseLeave={() => {
                        if (!flowDragRef.current) setHoveredBistGroup(prev => (prev === bg.bist.bist_group ? '' : prev))
                      }}
                    >
                      <button
                        type="button"
                        className="fp-mod-legend-name"
                        title={tip}
                        onClick={() => onSelectBistGroup?.(isFocused ? '' : bg.bist.bist_group)}
                      >
                        <i style={{ background: bg.color }} aria-hidden="true" />
                        <span>{bg.bist.bist_group}</span>
                        <small>{bg.bist.member_count}M{ctrlNote}</small>
                      </button>
                    </div>
                  )
                })}
              </div>
            </FloatingLegendPanel>
        ) : null)}

        {routingHeatmapResult && routingPackStore && (
          <div className="fp-density-hud is-routing" aria-label="Routing Density 범례">
            <div className="fp-density-hud-head">
              <strong>Routing Density · {routingHeatmapResult.layer.name}</strong>
              <span className="fp-density-bin-tag">
                {routingHeatmapResult.cols}×{routingHeatmapResult.rows} · {routingHeatmapResult.binUmW.toFixed(1)}×{routingHeatmapResult.binUmH.toFixed(1)} µm
              </span>
              <button type="button" className="fp-preset-x" aria-label="Routing Density 닫기" title="Routing Density 끄기" onClick={() => setDensityMap('off')}>
                <X size={12} aria-hidden="true" />
              </button>
            </div>
            <div className="fp-routing-layer-pills" role="group" aria-label="Routing 레이어 선택">
              {routingPackStore.index.layers.map(lay => (
                <button
                  key={lay.id}
                  type="button"
                  className={`fp-routing-pill${lay.id === routingHeatmapResult.layer.id ? ' is-active' : ''}`}
                  aria-pressed={lay.id === routingHeatmapResult.layer.id}
                  title={`${lay.name} (${lay.direction}${lay.pitch_um ? ` · pitch ${lay.pitch_um}µm` : ''}) — 최대 ${lay.peak_pct}% · 평균 ${lay.mean_pct}% · P95 ${lay.p95_pct}%`}
                  onClick={() => setRoutingLayerId(lay.id)}
                >
                  {lay.name}
                  {lay.overflow_bins > 0 && <span className="is-hot-dot" aria-hidden="true" />}
                </button>
              ))}
            </div>
            <div className="fp-routing-filter-row">
              <span>
                {routingHeatmapResult.layer.direction}
                {routingHeatmapResult.layer.pitch_um ? ` · pitch ${routingHeatmapResult.layer.pitch_um}µm` : ''}
                {routingHeatmapResult.layer.segment_count > 0 ? ` · ${(routingHeatmapResult.layer.segment_count / 1000).toFixed(0)}k segs` : ''}
              </span>
              <div className="fp-routing-filter-btns" role="group" aria-label="임계치 필터">
                {([0, 70, 85, 101] as const).map(th => (
                  <button
                    key={th}
                    type="button"
                    className={`fp-routing-filter-btn${routingMinPct === th ? ' is-active' : ''}`}
                    aria-pressed={routingMinPct === th}
                    onClick={() => setRoutingMinPct(th)}
                  >
                    {th === 0 ? '전체' : th === 101 ? '>100%' : `≥${th}%`}
                  </button>
                ))}
              </div>
            </div>
            <div className="fp-density-ramp">
              <div className="fp-density-grad" style={{ background: ROUTING_DENSITY_GRADIENT_CSS }} />
              <div className="fp-density-ticks">
                {ROUTING_DENSITY_TICKS.map(t => <span key={t}>{t}</span>)}
              </div>
            </div>
            <div className="fp-density-kpis">
              <span>최대 <b className={routingHeatmapResult.layer.peak_pct > 100 ? 'is-hot' : ''}>{routingHeatmapResult.layer.peak_pct}%</b></span>
              <span>평균 <b>{routingHeatmapResult.layer.mean_pct}%</b></span>
              <span>P95 <b>{routingHeatmapResult.layer.p95_pct}%</b></span>
              <span>≥85% <b className={routingHeatmapResult.layer.hotspot_bins > 0 ? 'is-hot' : ''}>{routingHeatmapResult.layer.hotspot_bins.toLocaleString()}</b></span>
              <span>&gt;100% <b className={routingHeatmapResult.layer.overflow_bins > 0 ? 'is-hot' : ''}>{routingHeatmapResult.layer.overflow_bins.toLocaleString()}</b></span>
            </div>
          </div>
        )}

        {densityMapResult && (() => {
          const drv = densityMapResult.driveBreakdown
          const drvMeta = drv ? DRIVE_FOCUS_META[drv.focusBucket] : null
          const activeGradientCss = drvMeta ? drvMeta.gradientCss : DENSITY_MAP_META[densityMapResult.mode].gradientCss
          const activeTicks = drvMeta ? drvMeta.ticks : DENSITY_MAP_META[densityMapResult.mode].ticks
          const activeTitle = drvMeta ? drvMeta.shortLabel : DENSITY_MAP_META[densityMapResult.mode].shortLabel
          const activeHotspotCut = drv && drvMeta
            ? (drv.minPct > 0 ? drv.minPct : drvMeta.defaultHotspotPct)
            : 0
          return (
          <div
            className={`fp-density-hud${densityMapResult.vtBreakdown ? ' is-vt' : ''}${densityMapResult.vtBreakdown?.splitLlp ? ' is-llp' : ''}${drv ? ' is-drive' : ''}`}
            aria-label="Std-Cell Heatmap 범례"
          >
            <div className="fp-density-hud-head">
              <strong>{activeTitle}</strong>
              {(densityMapResult.vtBreakdown || drv) && (
                <span
                  className="fp-density-basis-tag"
                  title="Macro · SRAM · Filler를 제외한 Std-cell 전용 면적 기준 비율"
                >
                  Std-cell 기준
                </span>
              )}
              {densityMapResult.source === 'csv_hierarchy' && (
                <span
                  className="fp-density-src-tag"
                  title={
                    drv
                      ? 'DEF Drive 그리드가 없어 Area CSV 계층 Drive Strength 비율(Std-cell 면적 기준)을 셀 위치에 투영해 표시합니다'
                      : 'DEF VT 그리드가 없어 Area CSV 계층 Vth 비율(Std-cell 면적 기준)을 셀 위치에 투영해 표시합니다'
                  }
                >
                  CSV 계층
                </span>
              )}
              <span className="fp-density-bin-tag">{Math.round(densityMapResult.binUmW)}×{Math.round(densityMapResult.binUmH)} µm</span>
              <button type="button" className="fp-preset-x" aria-label="Heatmap 닫기" title="Heatmap 끄기" onClick={() => selectDensityMap('off')}>
                <X size={12} aria-hidden="true" />
              </button>
            </div>
            <div className="fp-density-switch" role="group" aria-label="Std-Cell Heatmap 빠른 전환">
              {HUD_HEATMAP_MODES.map(item => {
                const disabled = (isVtDensityMapMode(item.mode) && !hasVtData) || (isDriveDensityMapMode(item.mode) && !hasDriveData)
                const isActive = densityMap === item.mode
                const disabledTitle = isDriveDensityMapMode(item.mode)
                  ? 'DEF Drive 그리드 또는 Area CSV 연결 시 표시됩니다'
                  : 'DEF VT 그리드 또는 Area CSV 연결 시 표시됩니다'
                return (
                  <button
                    key={item.mode}
                    type="button"
                    className={`fp-density-sw-btn${isActive ? ' is-active' : ''}`}
                    aria-pressed={isActive}
                    disabled={disabled}
                    title={disabled ? disabledTitle : DENSITY_MAP_META[item.mode].label}
                    onClick={() => selectDensityMap(item.mode)}
                  >
                    {item.label}
                  </button>
                )
              })}
            </div>
            {densityMapResult.vtBreakdown && (() => {
              const vt = densityMapResult.vtBreakdown
              const targetLabel = formatVtPct(vt.targetLvtPct)
              const nearLabel = formatVtPct(vt.nearLvtPct)
              const showTargetControls = isVtLvtFocus(vt.focusClass)
              return (
                <>
                  <div className="fp-vt-llp-row">
                    <span title="일반 Vth(LVT·RVT·HVT)와 LLP(LVT_LLP·RVT_LLP·HVT_LLP)를 구분해 상세히 봅니다">
                      Vth 세부 구분
                      {vt.splitLlp && !vt.hasLlpData && <em className="fp-vt-target-default-tag">LLP 0%</em>}
                    </span>
                    <button
                      type="button"
                      className={`fp-vt-llp-toggle${vtSplitLlp ? ' is-active' : ''}`}
                      aria-pressed={vtSplitLlp}
                      title="LVT_LLP · RVT_LLP · HVT_LLP 구분 보기 켜기/끄기"
                      onClick={() => setVtSplitLlp(!vtSplitLlp)}
                    >
                      {vtSplitLlp ? 'LLP 구분 켜짐' : 'LLP 구분'}
                    </button>
                  </div>
                  {vtSplitLlp && (
                    <div className="fp-vt-class-strip" role="group" aria-label="Vth 세부 클래스 선택">
                      <button
                        type="button"
                        className={`fp-vt-cls-btn${vtFocusClass === 'all' ? ' is-active' : ''}`}
                        aria-pressed={vtFocusClass === 'all'}
                        title="6개 클래스(LVT·LVT_LLP·RVT·RVT_LLP·HVT·HVT_LLP) 통합 히트맵"
                        onClick={() => setVtFocusClass('all')}
                      >
                        전체
                      </button>
                      {VT_DETAIL_CLASSES.map(cls => {
                        const active = vtFocusClass === cls.key
                        return (
                          <button
                            key={cls.key}
                            type="button"
                            className={`fp-vt-cls-btn${active ? ' is-active' : ''}`}
                            aria-pressed={active}
                            title={`${cls.label} 단독 히트맵 (Std-cell 면적 기준)`}
                            onClick={() => setVtFocusClass(active ? 'all' : cls.key)}
                          >
                            <i style={{ background: cls.color }} aria-hidden="true" />
                            {cls.shortLabel}
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {showTargetControls && (
                    <>
                      <div className="fp-vt-target-row">
                        <span
                          className="fp-vt-target-lbl"
                          title={
                            vt.isCustomTarget
                              ? `이 블록의 목표 LVT 비율 ${targetLabel}% (근접 ≥${nearLabel}%, 초과 ≥${targetLabel}%)`
                              : `블록 목표 LVT 미설정 상태 — 기본 ${DEFAULT_VT_TARGET_LVT_PCT}% 기준으로 표시 중입니다. 값을 입력해 블록별로 저장하세요.`
                          }
                        >
                          목표 {vt.focusClass === 'lvt_llp' ? 'LVT_LLP' : 'LVT'}
                          {!vt.isCustomTarget && <em className="fp-vt-target-default-tag">기본</em>}
                        </span>
                        <div className="fp-vt-target-ctrl">
                          <label className="fp-vt-target-input-wrap">
                            <input
                              type="number"
                              min={0.1}
                              max={100}
                              step={1}
                              inputMode="decimal"
                              className="fp-vt-target-input"
                              placeholder={String(DEFAULT_VT_TARGET_LVT_PCT)}
                              aria-label="블록 목표 LVT 비율 (%)"
                              title={canPersistTargetLvt ? '블록별 목표 LVT 비율 입력 (Enter 또는 저장)' : '읽기 전용 — 임시 미리보기만 적용됩니다'}
                              value={vtTargetDraft}
                              disabled={vtTargetSaving}
                              onChange={e => {
                                setVtTargetSavedFlash(false)
                                setVtTargetDraft(e.target.value)
                              }}
                              onKeyDown={e => {
                                if (e.key === 'Enter') {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  if (canPersistTargetLvt && parsedVtTargetDraft !== undefined) {
                                    void commitVtTarget(parsedVtTargetDraft)
                                  }
                                } else if (e.key === 'Escape') {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  setVtTargetDraft(targetLvtPct != null ? formatVtPct(targetLvtPct) : '')
                                  e.currentTarget.blur()
                                }
                              }}
                              onBlur={() => {
                                if (!canPersistTargetLvt) return
                                if (vtTargetDirty && parsedVtTargetDraft !== undefined && parsedVtTargetDraft !== null) {
                                  void commitVtTarget(parsedVtTargetDraft)
                                } else if (parsedVtTargetDraft === undefined || (vtTargetDraft.trim() === '' && targetLvtPct != null)) {
                                  setVtTargetDraft(targetLvtPct != null ? formatVtPct(targetLvtPct) : '')
                                }
                              }}
                            />
                            <span className="fp-vt-target-unit">%</span>
                          </label>
                          {canPersistTargetLvt && targetLvtPct != null && (
                            <button
                              type="button"
                              className="fp-vt-target-clear"
                              aria-label="블록 목표 LVT 초기화"
                              title={`저장된 블록 목표 해제 (기본 ${DEFAULT_VT_TARGET_LVT_PCT}%로 복귀)`}
                              disabled={vtTargetSaving}
                              onMouseDown={e => e.preventDefault()}
                              onClick={() => void commitVtTarget(null)}
                            >
                              <X size={11} aria-hidden="true" />
                            </button>
                          )}
                          {canPersistTargetLvt && (
                            <button
                              type="button"
                              className={`fp-vt-target-save${vtTargetDirty ? ' is-dirty' : ''}${vtTargetSavedFlash && !vtTargetDirty ? ' is-saved' : ''}`}
                              disabled={!vtTargetDirty || vtTargetSaving}
                              onMouseDown={e => e.preventDefault()}
                              onClick={() => {
                                if (parsedVtTargetDraft !== undefined && parsedVtTargetDraft !== null) {
                                  void commitVtTarget(parsedVtTargetDraft)
                                }
                              }}
                            >
                              {vtTargetSaving ? '…' : vtTargetSavedFlash && !vtTargetDirty ? '저장됨' : '저장'}
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="fp-routing-filter-row">
                        <span title={`목표(${targetLabel}%) 대비 근접(≥${nearLabel}%)·초과(≥${targetLabel}%) 구간 강조 필터`}>강조 필터</span>
                        <div className="fp-routing-filter-btns" role="group" aria-label="목표 LVT 강조 필터">
                          <button
                            type="button"
                            className={`fp-routing-filter-btn${vtFilterMode === 'all' ? ' is-active' : ''}`}
                            aria-pressed={vtFilterMode === 'all'}
                            title="전체 배경 + 목표 근접(노랑/호박) + 목표 초과(주황/빨강)"
                            onClick={() => setVtFilterMode('all')}
                          >
                            전체
                          </button>
                          <button
                            type="button"
                            className={`fp-routing-filter-btn${vtFilterMode === 'near' ? ' is-active' : ''}`}
                            aria-pressed={vtFilterMode === 'near'}
                            title={`목표 근접 및 초과 구간만 표시 (≥${nearLabel}%)`}
                            onClick={() => setVtFilterMode('near')}
                          >
                            근접 ≥{nearLabel}%
                          </button>
                          <button
                            type="button"
                            className={`fp-routing-filter-btn${vtFilterMode === 'over' ? ' is-active' : ''}`}
                            aria-pressed={vtFilterMode === 'over'}
                            title={`목표 초과 구간만 표시 (≥${targetLabel}%)`}
                            onClick={() => setVtFilterMode('over')}
                          >
                            초과 ≥{targetLabel}%
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </>
              )
            })()}
            {drv && drvMeta && (
              <>
                <div className="fp-routing-filter-row">
                  <span title="통합(Sub-1x·D1~D3 배경 + D4+ 강조) 또는 특정 Drive 구간 단독 집중 보기">구간 보기</span>
                  <div className="fp-routing-filter-btns" role="group" aria-label="Drive Strength 구간 보기">
                    {DRIVE_FOCUS_ORDER.map(bucket => {
                      const bMeta = DRIVE_FOCUS_META[bucket]
                      const isActive = driveFocusBucket === bucket
                      return (
                        <button
                          key={bucket}
                          type="button"
                          className={`fp-routing-filter-btn${isActive ? ' is-active' : ''}`}
                          aria-pressed={isActive}
                          title={
                            bucket === 'all'
                              ? 'Sub-1x·D1~D3 배경 + D4+ 고구동 핫스팟 강조'
                              : bucket === 'sub1x'
                                ? 'Sub-1x (<D1) 저구동 셀 비율 집중 보기'
                                : bucket === 'd1_d3'
                                  ? 'D1~D3 표준 구동 셀 비율 집중 보기'
                                  : 'D4+ (≥D4) 고구동 셀 비율 단독 핫스팟 보기'
                          }
                          onClick={() => {
                            setDriveFocusBucket(bucket)
                            setDriveMinPct(0)
                          }}
                        >
                          {bMeta.label}
                        </button>
                      )
                    })}
                  </div>
                </div>
                <div className="fp-routing-filter-row">
                  <span title="임계치 이상인 Std-cell 영역만 강조 표시">{drvMeta.filterLabel}</span>
                  <div className="fp-routing-filter-btns" role="group" aria-label="Drive Strength 강조 임계치">
                    {drvMeta.thresholds.map(th => (
                      <button
                        key={th}
                        type="button"
                        className={`fp-routing-filter-btn${driveMinPct === th ? ' is-active' : ''}`}
                        aria-pressed={driveMinPct === th}
                        onClick={() => setDriveMinPct(th)}
                      >
                        {th === 0 ? '전체' : `≥${th}%`}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
            <div className="fp-density-ramp">
              <div className="fp-density-grad-wrap">
                <div
                  className="fp-density-grad"
                  style={{ background: vtLegendSpec ? vtLegendSpec.gradientCss : activeGradientCss }}
                />
                {vtLegendSpec && vtLegendSpec.targetStopPct !== null && (
                  <span
                    className="fp-density-target-mark"
                    style={{ left: `${vtLegendSpec.targetStopPct}%` }}
                    title={`블록 목표 LVT ${formatVtPct(densityMapResult.vtBreakdown!.targetLvtPct)}%`}
                    aria-hidden="true"
                  />
                )}
              </div>
              <div className="fp-density-ticks">
                {vtLegendSpec
                  ? vtLegendSpec.ticks.map(t => (
                      <span key={t.label} className={t.isTarget ? 'is-target' : undefined}>{t.label}</span>
                    ))
                  : activeTicks.map(t => <span key={t}>{t}</span>)}
              </div>
            </div>
            {densityMapResult.vtBreakdown ? (() => {
              const vt = densityMapResult.vtBreakdown
              if (vt.splitLlp && vt.focusClass !== 'all' && !isVtLvtFocus(vt.focusClass)) {
                const cls = VT_DETAIL_CLASS_MAP[vt.focusClass]
                return (
                  <div className="fp-density-kpis">
                    <span><i className="fp-vt-kpi-dot" style={{ background: cls.color }} />{cls.label} 최대 <b>{vt.focusPeakPct}%</b></span>
                    <span>평균 <b>{vt.focusMeanPct}%</b></span>
                  </div>
                )
              }
              const peakCls = densityMapResult.peakPct >= vt.targetLvtPct
                ? 'is-hot'
                : densityMapResult.peakPct >= vt.nearLvtPct
                  ? 'is-warn'
                  : ''
              const meanCls = vt.meanLvtPct >= vt.targetLvtPct
                ? 'is-hot'
                : vt.meanLvtPct >= vt.nearLvtPct
                  ? 'is-warn'
                  : ''
              if (vt.splitLlp) {
                const activeLbl = vt.focusClass === 'all' ? 'LVT' : VT_DETAIL_CLASS_MAP[vt.focusClass].label
                return (
                  <div className="fp-density-kpis is-llp-stack">
                    <div className="fp-density-kpi-row">
                      <span>{activeLbl} 최대 <b className={peakCls}>{densityMapResult.peakPct}%</b></span>
                      <span title={`목표(${formatVtPct(vt.targetLvtPct)}%) 초과 bin 수 / 근접(≥${formatVtPct(vt.nearLvtPct)}%) bin 수`}>
                        초과 <b className={vt.overBins > 0 ? 'is-hot' : ''}>{vt.overBins}</b> · 근접 <b className={vt.nearBins > 0 ? 'is-warn' : ''}>{vt.nearBins}</b>
                      </span>
                    </div>
                    <div className="fp-density-kpi-row is-llp-means" title="Std-cell 면적 가중 평균 (일반+LLP %)">
                      <span>L <b className={meanCls}>{vt.meanLvtRegPct}+{vt.meanLvtLlpPct}%</b></span>
                      <span>R <b>{vt.meanRvtRegPct}+{vt.meanRvtLlpPct}%</b></span>
                      <span>H <b>{vt.meanHvtRegPct}+{vt.meanHvtLlpPct}%</b></span>
                    </div>
                  </div>
                )
              }
              return (
                <div className="fp-density-kpis">
                  <span>최대 <b className={peakCls}>{densityMapResult.peakPct}%</b></span>
                  <span title="Std-cell 면적 가중 평균 (LVT / RVT / HVT)">
                    평균 <b className={meanCls}>L{vt.meanLvtPct}%</b>·R{vt.meanRvtPct}%·H{vt.meanHvtPct}%
                  </span>
                  <span title={`목표(${formatVtPct(vt.targetLvtPct)}%) 초과 bin 수 / 근접(≥${formatVtPct(vt.nearLvtPct)}%) bin 수`}>
                    초과 <b className={vt.overBins > 0 ? 'is-hot' : ''}>{vt.overBins}</b> · 근접 <b className={vt.nearBins > 0 ? 'is-warn' : ''}>{vt.nearBins}</b>
                  </span>
                </div>
              )
            })() : drv && drvMeta ? (
              <>
                <div className="fp-density-kpis">
                  <span>
                    {drvMeta.peakLabel}{' '}
                    <b className={(drv.focusBucket === 'all' || drv.focusBucket === 'd4_plus') && densityMapResult.peakPct >= 25 ? 'is-hot' : ''}>
                      {densityMapResult.peakPct}%
                    </b>
                  </span>
                  <span>
                    {drvMeta.hotspotPrefix} ≥{activeHotspotCut}%{' '}
                    <b className={densityMapResult.hotspotBins > 0 ? 'is-hot' : ''}>{densityMapResult.hotspotBins}</b>
                  </span>
                </div>
                <div className="fp-density-kpis-sub" title="Std-cell 면적 가중 평균 (Sub-1x <D1 / D1~D3 / D4+ ≥D4)">
                  <span>평균</span>
                  <span className={drv.focusBucket === 'sub1x' ? 'is-focus' : ''}>
                    <i style={{ background: '#10b981' }} />Sub-1x <b>{drv.meanSub1xPct}%</b>
                  </span>
                  <span className={drv.focusBucket === 'd1_d3' ? 'is-focus' : ''}>
                    <i style={{ background: '#2563eb' }} />D1~D3 <b>{drv.meanD1d3Pct}%</b>
                  </span>
                  <span className={drv.focusBucket === 'all' || drv.focusBucket === 'd4_plus' ? 'is-focus' : ''}>
                    <i style={{ background: '#f97316' }} />D4+ <b>{drv.meanD4PlusPct}%</b>
                  </span>
                </div>
              </>
            ) : (
              <div className="fp-density-kpis">
                <span>최대 <b>{densityMapResult.peakPct}%</b></span>
                <span>평균 <b>{densityMapResult.meanPct}%</b></span>
                <span>{DENSITY_MAP_META[densityMapResult.mode].hotspotLabel} <b className={densityMapResult.hotspotBins > 0 ? 'is-hot' : ''}>{densityMapResult.hotspotBins}</b></span>
              </div>
            )}
          </div>
          )
        })()}

        {densityDeltaResult && (
          <div className="fp-density-hud fp-density-delta-hud" aria-label="Density Δ Map 범례">
            <div className="fp-density-hud-head">
              <strong>Δ 밀도 (현재 − 비교)</strong>
              <span className="fp-density-bin-tag">{Math.round(densityDeltaResult.binUmW)}×{Math.round(densityDeltaResult.binUmH)} µm</span>
              {onDensityDeltaChange && (
                <button type="button" className="fp-preset-x" aria-label="Δ 밀도 맵 닫기" title="Δ 밀도 맵 끄기" onClick={() => onDensityDeltaChange(false)}>
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="fp-density-ramp">
              <div className="fp-density-grad" style={{ background: DENSITY_DELTA_GRADIENT_CSS }} />
              <div className="fp-density-ticks">
                {DENSITY_DELTA_TICKS.map(t => <span key={t}>{t}</span>)}
              </div>
            </div>
            <div className="fp-density-kpis">
              <span>최대 증가 <b className={densityDeltaResult.maxIncPct >= 8 ? 'is-hot' : ''}>+{densityDeltaResult.maxIncPct}%p</b></span>
              <span>최대 감소 <b>{densityDeltaResult.maxDecPct}%p</b></span>
              <span>평균 Δ <b>{densityDeltaResult.meanDeltaPct > 0 ? '+' : ''}{densityDeltaResult.meanDeltaPct}%p</b></span>
              <span>증가(≥+8%p) <b className={densityDeltaResult.incBins > 0 ? 'is-hot' : ''}>{densityDeltaResult.incBins}</b></span>
            </div>
          </div>
        )}

        <div className="fp-scalebar" aria-hidden="true">
          <span style={{ width: scaleUm / k }} />
          <em>{formatLength(scaleUm)}</em>
        </div>

        <div className="fp-zoom-stack" role="group" aria-label="확대/축소">
          <button type="button" title="확대" aria-label="확대" onClick={() => zoomAt(1.4)}><Plus size={15} /></button>
          <button type="button" title="축소" aria-label="축소" onClick={() => zoomAt(1 / 1.4)}><Minus size={15} /></button>
          <button type="button" title="화면 맞춤" aria-label="화면 맞춤" onClick={() => setView({ zoom: 1, panX: 0, panY: 0 })}><Scan size={14} /></button>
        </div>

        {!hoveredPin && ctsActive && hoveredSinkRec && sinkTipPos && (
          <div
            className="fp-macro-popover fp-sink-popover"
            role="tooltip"
            style={{
              transform: `translate(${Math.min(Math.max(10, sinkTipPos.x + 14), Math.max(10, stageSize.w - 255))}px, ${Math.min(Math.max(10, sinkTipPos.y + 14), Math.max(10, stageSize.h - 135))}px)`,
            }}
          >
            <div className="fp-pop-head">
              <span className="fp-cts-kind-tag">{hoveredSinkRec.kind}</span>
              <span className="fp-cts-lvl-tag" style={{ borderColor: depthColorHex(hoveredSinkRec.depth, isDarkTheme), color: depthColorHex(hoveredSinkRec.depth, isDarkTheme) }}>
                L{hoveredSinkRec.depth}
              </span>
              {hoveredSinkRec.outOfBound && <span className="fp-cts-oob-tag">Bound 이탈</span>}
            </div>
            <strong>{hoveredSinkRec.label}</strong>
            <div className="fp-sink-pop-grid">
              <span>Clock: <b>{hoveredSinkRec.clockName}{ctsPackStore && ctsPackStore.isClockGenerated(hoveredSinkRec.clockId) ? ' [G]' : ''}</b></span>
              <span>Skew Grp: <b>{hoveredSinkRec.skewGroupName}</b></span>
              <span>Arrival: <b>{hoveredSinkRec.arrivalPs !== null ? `${hoveredSinkRec.arrivalPs} ps` : '—'}</b></span>
              <span>Skew: <b>{hoveredSinkRec.skewPs !== null ? `${hoveredSinkRec.skewPs >= 0 ? '+' : ''}${hoveredSinkRec.skewPs} ps` : '—'}</b></span>
              <span>Slew: <b>{hoveredSinkRec.slewPs !== null ? `${hoveredSinkRec.slewPs} ps` : '—'}</b></span>
              <span>Bound: <b>{hoveredSinkRec.boundName}</b></span>
            </div>
            <small className="fp-sink-pop-hint">클릭하여 Root → Sink 경로 추적</small>
          </div>
        )}

        {hovered && !(ctsActive && hoveredSinkRec && sinkTipPos) && (
          <div ref={popoverRef} className="fp-macro-popover" role="tooltip">
            <div className="fp-pop-head">
              <span className={`fp-kind-tag kind-${hovered.kind}`}>{KIND_LABEL[hovered.kind] || hovered.kind}</span>
              {hoveredIsAhb && <span className="fp-pop-flag is-ahb">AHB Access</span>}
              {hovered.locked && <span className="fp-pop-flag is-locked"><Lock size={11} aria-hidden="true" />잠금</span>}
              {hovered.changed && <span className="fp-pop-flag is-changed">Δ 변경</span>}
            </div>
            <div className="fp-pop-name">{hovered.inst_name}</div>
            <dl className="fp-pop-grid">
              <dt>Master</dt><dd>{hovered.master}</dd>
              <dt>원점</dt><dd>{formatUm(hovered.llx)}, {formatUm(hovered.lly)} µm</dd>
              <dt>크기</dt><dd>{orientedSize(hovered.width, hovered.height, hovered.orient).map(formatUm).join(' × ')} µm</dd>
              {hovered.polygon && hovered.polygon.length >= 3 && (
                <><dt>형태</dt><dd>다각형 ({hovered.polygon.length}꼭짓점 · 실면적 {formatArea(polygonArea(hovered.polygon))})</dd></>
              )}
              <dt>방향</dt><dd>{hovered.orient} <span className="fp-pop-dim">/ {DEF_TO_ICC2[hovered.orient]}</span></dd>
              <dt>상태</dt><dd>{hovered.status}</dd>
              {hovered.bist_group ? (
                <><dt>BIST</dt><dd>{hovered.bist_group}{hovered.bist_controller ? <span className="fp-pop-dim"> · {hovered.bist_controller}</span> : null}</dd></>
              ) : bistControllerMacroMap.get(hovered.inst_name) ? (
                <><dt>BIST Ctrl</dt><dd>{bistControllerMacroMap.get(hovered.inst_name)!.bistGroup}</dd></>
              ) : null}
            </dl>
            {hovered.attributes && Object.keys(hovered.attributes).length > 0 && (
              <div className="fp-pop-attrs">
                {Object.entries(hovered.attributes).map(([key, value]) => (
                  <span key={key}>{key}=<b>{String(value)}</b></span>
                ))}
              </div>
            )}
          </div>
        )}

        {!hovered && hoveredPin && (
          <div ref={popoverRef} className="fp-macro-popover fp-pin-popover" role="tooltip">
            <div className="fp-pop-head">
              <span className={`fp-pin-dir-tag ${hoveredPin.marker.dirClass}`}>
                <i className="fp-pin-dir-glyph" aria-hidden="true"><b>{hoveredPin.marker.label}</b></i>
                {hoveredPin.pin.direction}
              </span>
              {hoveredPin.clusterCount > 1 && (
                <span className="fp-pop-flag is-pin-cluster">{hoveredPin.clusterCount}개 포트</span>
              )}
            </div>
            <div className="fp-pop-name">
              {hoveredPin.pin.name}
              {hoveredPin.clusterCount > 1 && (
                <span className="fp-pop-dim"> 외 {hoveredPin.clusterCount - 1}개</span>
              )}
            </div>
            <dl className="fp-pop-grid">
              <dt>방향</dt>
              <dd>{PIN_DIRECTION_KR[hoveredPin.pin.direction] || hoveredPin.pin.direction} <span className="fp-pop-dim">/ {hoveredPin.pin.direction}</span></dd>
              <dt>좌표</dt>
              <dd>{formatUm(hoveredPin.pin.x)}, {formatUm(hoveredPin.pin.y)} µm</dd>
              <dt>위치</dt>
              <dd>{PIN_SIDE_LABEL[hoveredPin.pin.side] || hoveredPin.pin.side}</dd>
              {hoveredPin.clusterCount === 1 && hoveredPin.pin.layer && (
                <><dt>레이어</dt><dd>{hoveredPin.pin.layer}</dd></>
              )}
              {hoveredPin.clusterCount > 1 && hoveredPin.clusterLayers.length > 0 && (
                <><dt>레이어</dt><dd>{hoveredPin.clusterLayers.join(', ')}</dd></>
              )}
            </dl>
            {hoveredPin.clusterCount > 1 && (
              <>
                <div className="fp-pin-pop-list">
                  {hoveredPin.sampleNames.map(name => (
                    <span key={name}>{name}</span>
                  ))}
                  {hoveredPin.clusterCount > hoveredPin.sampleNames.length && (
                    <span className="is-more">+{hoveredPin.clusterCount - hoveredPin.sampleNames.length}개 더</span>
                  )}
                </div>
                <small className="fp-sink-pop-hint">확대하면 개별 IO 포트를 확인할 수 있습니다</small>
              </>
            )}
          </div>
        )}

        {!hovered && !hoveredPin && hoveredPtPath && (
          <div ref={popoverRef} className="fp-macro-popover fp-pt-popover" role="tooltip">
            <div className="fp-pop-head">
              <span className="fp-pt-pop-badge" style={{ background: hoveredPtPath.color }}>
                PT #{hoveredPtPath.path.index + 1}
              </span>
              <span className={`fp-pt-slack is-${hoveredPtPath.path.status.toLowerCase()}`}>
                {hoveredPtPath.path.slack !== null
                  ? `slack ${formatPtTime(hoveredPtPath.path.slack, hoveredPtPath.path.timeUnit, true)} (${hoveredPtPath.path.status})`
                  : hoveredPtPath.path.status}
              </span>
              {hoveredPtPath.path.pathGroup && (
                <span className="fp-pop-dim">{hoveredPtPath.path.pathGroup}</span>
              )}
            </div>
            <dl className="fp-pop-grid">
              <dt>Start (S)</dt>
              <dd>
                {hoveredPtPath.start.rawName}
                <span className="fp-pop-dim"> · {PT_RESOLUTION_LABEL[hoveredPtPath.start.kind]}{hoveredPtPath.start.matchedLabel && hoveredPtPath.start.matchedLabel !== hoveredPtPath.start.rawName ? ` (${hoveredPtPath.start.matchedLabel})` : ''}</span>
              </dd>
              <dt>End (E)</dt>
              <dd>
                {hoveredPtPath.end.rawName}
                <span className="fp-pop-dim"> · {PT_RESOLUTION_LABEL[hoveredPtPath.end.kind]}{hoveredPtPath.end.matchedLabel && hoveredPtPath.end.matchedLabel !== hoveredPtPath.end.rawName ? ` (${hoveredPtPath.end.matchedLabel})` : ''}</span>
              </dd>
              {hoveredPtPath.manhattanUm !== null && (
                <>
                  <dt>거리</dt>
                  <dd>
                    Manhattan {formatUm(hoveredPtPath.manhattanUm)} µm
                    {hoveredPtPath.euclideanUm !== null && (
                      <span className="fp-pop-dim"> · 직선 {formatUm(hoveredPtPath.euclideanUm)} µm</span>
                    )}
                  </dd>
                </>
              )}
              {(hoveredPtPath.path.arrivalTime !== null || hoveredPtPath.path.requiredTime !== null) && (
                <>
                  <dt>타이밍</dt>
                  <dd>
                    Arr {formatPtTime(hoveredPtPath.path.arrivalTime, hoveredPtPath.path.timeUnit)}
                    {' · '}Req {formatPtTime(hoveredPtPath.path.requiredTime, hoveredPtPath.path.timeUnit)}
                  </dd>
                </>
              )}
              {hoveredPtPath.path.stages.length > 0 && (
                <>
                  <dt>경로 단계</dt>
                  <dd>{hoveredPtPath.path.stages.length} stages (매칭 {hoveredPtPath.resolvedStageCount})</dd>
                </>
              )}
            </dl>
          </div>
        )}

        {stageLoading && (
          <div
            className={stageLoadingMode === 'blocking' ? 'fp-stage-loading-overlay' : 'fp-stage-loading-toast'}
            style={stageLoadingMode !== 'blocking' && subbarHeight > 0 ? { top: 12 + subbarHeight } : undefined}
            role="status"
            aria-live="polite"
          >
            <div className="fp-stage-loading-chip">
              <LoaderCircle size={stageLoadingMode === 'blocking' ? 18 : 14} className="spin" aria-hidden="true" />
              <span>{stageLoadingLabel || 'Floorplan DB 불러오는 중…'}</span>
            </div>
          </div>
        )}
          </>
        )}
      </div>

      {!isOffscreenCapture && (
        <>
      {bottomDock}

      <div className="fp-statusbar">
        <div className="fp-legend">
          {kindsPresent.map(kind => (
            <span key={kind}><i className={`fp-swatch k-${kind}`} aria-hidden="true" />{KIND_LABEL[kind]}</span>
          ))}
        </div>
        <span className="fp-status-hint">{TOOL_HINT[tool]}</span>
        <div className="fp-readout">
          <span>X, Y <b ref={readoutRef}>—</b> µm</span>
          {densityDeltaResult ? (
            <span className="fp-readout-density">Δ 밀도 <b ref={densityReadoutRef}>—</b></span>
          ) : routingHeatmapResult ? (
            <span className="fp-readout-density">배선({routingHeatmapResult.layer.name}) <b ref={densityReadoutRef}>—</b></span>
          ) : densityMapResult ? (
            <span className="fp-readout-density">
              {densityMapResult.vtBreakdown
                ? 'Vth(Std-cell)'
                : densityMapResult.driveBreakdown
                  ? 'Drive(Std-cell)'
                  : DENSITY_MAP_META[densityMapResult.mode].readoutLabel}{' '}
              <b ref={densityReadoutRef}>—</b>
            </span>
          ) : null}
          <span>Die <b>{formatUm(dw)} × {formatUm(dh)}</b> µm</span>
          {cellPackStore ? (
            <span
              className={`fp-lod-badge ${cellRenderMode === 'cells' ? 'is-detail' : cellRenderMode === 'coverage' ? 'is-regional' : ''}`}
              title="실제 Std-cell 사각형 배치 뷰 (줌아웃: L0 면적 개요 · 줌인: 개별 셀 사각형 + 1px 테두리)"
            >
              {cellRenderMode === 'cells' ? (
                <>셀 뷰 <b>셀</b></>
              ) : cellRenderMode === 'coverage' ? (
                <>셀 뷰 <b>L0 개요</b></>
              ) : (
                <>셀 팩 <b>{cellPackStore.index.totals.cell_count.toLocaleString()}</b></>
              )}
            </span>
          ) : (
            <span className={`fp-lod-badge is-${lod}`} title="줌 배율에 따라 광역(뭉갬) → 구역(64×64) → 정밀(타일·셀) 단계로 자동 전환됩니다">LOD <b>{LOD_LABEL[lod]}</b></span>
          )}
          <span><b>{Math.round(view.zoom * 100)}</b>%</span>
        </div>
      </div>
      <PtTimingImportDialog
        open={ptImportOpen}
        onOpenChange={setPtImportOpen}
        scene={scene}
        effectiveMacros={sandbox.effectiveMacros}
        cellPackStore={cellPackStore}
        cellNamePackStore={cellNamePackStore}
        ctsPackStore={ctsPackStore}
        existingPathCount={ptPaths.length}
        onApplyPaths={handleApplyPtPaths}
      />
        </>
      )}
    </div>
  )
}
