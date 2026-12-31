import type {
  BistGroupSummary,
  BlockageKind,
  CapturedCanvasSnapshot,
  ColorBy,
  FlylineDirection,
  FlylineMode,
  MacroBox,
  MacroOverride,
  ModuleRegionSummary,
  PinMarker,
} from '../floorplanApi'
import type { DensityMapMode, DriveFocusBucket, HeatmapCellScope, VtFilterMode, VtFocusClass } from '../densityMap'
import type { NetRouteOverlayMode } from '../netRoutePack'
import type { MatchedNetPin } from '../pinPack'
import type { PinColorMode } from '../pinGl'
import type { ResolvedPtTimingPath } from '../ptTiming'
import type { StaHeatmapMetric, StaRootCause } from '../staFloorplanAnalysis'
import type { ModuleLayer } from '../moduleContours'
import type { RulerItem } from '../rulerGeometry'
import type { BoundResizeHandle } from '../boundCommands'
import type { CellPackCellHit } from '../cellPack'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import type { InstanceTerritoryMode } from '../stdUtilization'
import type { ResolvedPinMarker } from './helpers'
import i18n from '@/lib/i18n'

export type CanvasTool = 'inspect' | 'ruler' | 'util' | 'capture' | 'pin' | 'sandbox'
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
  vtSplitLlp: boolean
  vtFocusClass: VtFocusClass
  vtFilterMode: VtFilterMode
  targetLvtPct: number | null
  heatmapCellScope: HeatmapCellScope
  driveFocusBucket: DriveFocusBucket
  driveMinPct: number
  driveRelativeScale: boolean
  driveExcludeClock: boolean
  driveShowHotspots: boolean
  hasVtData: boolean
  hasDriveData: boolean
  hasKindRatioData: boolean
  routingLayerId: number
  routingMinPct: number
  modLegendOpen: boolean
  ctsLegendOpen: boolean
  ptPanelOpen: boolean
  ptShowWaypoints: boolean
  ptPathCount: number
  hasDbSta: boolean
  staActive: boolean
  staScenarioCount: number
  staScenario: string
  staCheckFilter: 'all' | 'setup' | 'hold'
  staCauseFilter: StaRootCause
  staHeatmapMetric: StaHeatmapMetric
  staShowBundles: boolean
  staShowClockPaths: boolean
  staSetupWnsPs: number | null
  staHoldWnsPs: number | null
  staSetupNvp: number
  staHoldNvp: number
  rulerCount: number
  rulerSubMode: 'measure' | 'chop'
  rulerAutoChop: boolean
  rulerChannelsOnly: boolean
  rulerSnapOn: boolean
  rulerManhattan: boolean
  utilProbeCount: number
  utilInspectInstancePath: string | null
  utilTerritoryMode: InstanceTerritoryMode
  showPhysicalPins: boolean
  pinColorMode: PinColorMode
  netRouteEnabled: boolean
  netRouteMode: NetRouteOverlayMode
  netRouteShowVias: boolean
  netRouteOpacity: number
  netRouteShowDiffContext: boolean
  netRouteLayerMask: number
  netRouteSearchQuery: string
  netRouteSearchKind: 'prefix' | 'exact'
  netRouteMatchedPinCount: number
  flylineEnabled: boolean
  flylineMode: FlylineMode
  flylineDirection: FlylineDirection
  flylineMaxFanout: number
  flylineMaxDepth: number
  flylineBundleByModule: boolean
  flylineMinDistanceUm: number
  flylinePinnedTargets: string[] | null
  flylineShownLines: number
  flylineFaninCount: number
  flylineFanoutCount: number
  cellSelectMode: boolean
  selectedCellsCount: number
  /** Shortest boundary distance (µm) when exactly two cells are selected, else `null`. */
  selectedCellsPairDistanceUm: number | null
  paintedCellsCount: number
  snapEnabled: boolean
  snapUm: number
}

export interface CaptureStageRect {
  x: number
  y: number
  w: number
  h: number
}

export interface ClipboardCaptureResult {
  ok: boolean
  copied: boolean
  snapshot: CapturedCanvasSnapshot | null
  widthPx?: number
  heightPx?: number
  detail: string
}

export interface CanvasHandle {
  capture: CanvasCaptureFn
  copyCaptureToClipboard: (opts?: {
    cropStageRect?: CaptureStageRect
    cropBboxUm?: [number, number, number, number]
    caption?: string
    includeLegend?: boolean
  }) => Promise<ClipboardCaptureResult>
  applyViewState: (next: Partial<CanvasViewState>) => void
  setCamera: (next: { zoom: number; panX: number; panY: number }) => void
  getViewState: () => CanvasViewState
  getStageSize: () => { w: number; h: number }
  getRulers: () => RulerItem[]
  focusPoint: (xUm: number, yUm: number, minZoom?: number) => void
  focusBbox: (bbox: [number, number, number, number], paddingRatio?: number) => void
  fitToDie: () => void
  setHeatmapOptions: (opts: {
    cellScope?: HeatmapCellScope
    vtMinLvtPct?: number
    vtSplitLlp?: boolean
    vtFocusClass?: VtFocusClass
    vtFilterMode?: VtFilterMode
    vtTargetPct?: number | null
    driveFocusBucket?: DriveFocusBucket
    driveMinPct?: number
    driveRelativeScale?: boolean
    driveExcludeClock?: boolean
    driveShowHotspots?: boolean
    routingLayerId?: number
    routingMinPct?: number
  }) => void
  setFloatingPanels: (opts: { modLegendOpen?: boolean; ctsLegendOpen?: boolean; ptPanelOpen?: boolean }) => void
  setPhysicalPinsState: (opts: { enabled?: boolean; colorMode?: PinColorMode }) => void
  setNetRoutesState: (opts: {
    enabled?: boolean
    mode?: NetRouteOverlayMode
    showVias?: boolean
    opacity?: number
    showDiffContext?: boolean
    forceViewport?: boolean
    layers?: string[] | 'all' | 'none'
  }) => { ok: boolean; detail: string }
  searchNetRoutes: (
    query: string,
    kind?: 'prefix' | 'exact',
    enable?: boolean,
    /** Move the camera to the returned routes, or to `fallbackBbox` when no route is found. */
    fit?: { fallbackBbox: [number, number, number, number] | null },
  ) => { ok: boolean; detail: string }
  setFlylineState: (opts: {
    enabled?: boolean
    mode?: FlylineMode
    direction?: FlylineDirection
    maxFanout?: number
    maxDepth?: number
    bundleByModule?: boolean
    minDistanceUm?: number
    targets?: string[] | null
    clear?: boolean
  }) => { ok: boolean; detail: string }
  getMatchedNetPins: () => MatchedNetPin[]
  focusMatchedNetPin: (opts: { pinId?: string; index?: number; pinName?: string }) => { ok: boolean; detail: string }
  controlCellsSelection: (cmd: {
    mode?: 'replace' | 'add' | 'clear'
    entries?: ResolvedCellNameEntry[]
    focus?: boolean
    selectMode?: boolean
  }) => { ok: boolean; count: number; detail: string }
  controlCellsPaint: (cmd: {
    action: 'paint' | 'unpaint' | 'clear_color' | 'clear_all' | 'select_color' | 'focus_selected'
    color?: string
    fillStyle?: 'outline' | 'fill'
    focus?: boolean
  }) => { ok: boolean; detail: string }
  resetFlowOffsets: () => void
  fitCtsLongestPaths: () => { ok: boolean; detail: string }
  setSandboxSnapOptions: (opts: { enabled?: boolean; gridUm?: 0 | 1 | 5 | 10 }) => void
  runSandboxHistory: (direction: 'undo' | 'redo') => { ok: boolean; detail: string }
  exportSandboxTcl: (format: 'innovus' | 'icc2' | 'csv', onlyChanged?: boolean, cleanSlate?: boolean) => { ok: boolean; detail: string }
  addRuler: (x1: number, y1: number, x2: number, y2: number, opts?: { manhattan?: boolean }) => void
  setRulers: (items: RulerItem[]) => void
  clearRulers: () => void
  setRulerOptions: (opts: {
    subMode?: 'measure' | 'chop'
    autoChop?: boolean
    channelsOnly?: boolean
    snapOn?: boolean
    manhattan?: boolean
    explode?: boolean
    undo?: boolean
    removeIndex?: number
  }) => { ok: boolean; detail: string }
  controlPtTiming: (cmd: PtTimingControlCommand) => { ok: boolean; detail: string }
  getPtPaths: () => ResolvedPtTimingPath[]
  getCanvasAuxState: () => CanvasAuxStateSnapshot
}

export interface PtTimingControlCommand {
  action:
    | 'fit_all'
    | 'select'
    | 'toggle_waypoints'
    | 'color_hierarchies'
    | 'open_panel'
    | 'close_panel'
    | 'open_import'
    | 'import_text'
    | 'toggle_path'
    | 'remove_path'
    | 'clear_all'
    | 'focus_stage'
    | 'load_db'
    | 'set_sta_filter'
    | 'set_sta_overlay'
  pathId?: string
  showWaypoints?: boolean
  reportText?: string
  importMode?: 'replace' | 'append'
  timeUnit?: 'ps' | 'ns'
  stageIndex?: number
  scenario?: string
  mode?: string
  checkType?: 'all' | 'setup' | 'hold'
  cause?: StaRootCause
  topN?: number
  heatmap?: StaHeatmapMetric
  showBundles?: boolean
  showClockPaths?: boolean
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
  cropStageRect?: CaptureStageRect
  cropBboxUm?: [number, number, number, number]
  includeLegend?: boolean
}) => Promise<CapturedCanvasSnapshot | null>


export type MacroKind = MacroBox['kind']
export type LayerKey = CanvasLayerKey
export const DEFAULT_CANVAS_LAYERS: Record<LayerKey, boolean> = {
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

export const KIND_ORDER: MacroKind[] = ['sram', 'macro', 'subblock']
export const KIND_LABEL: Record<MacroKind, string> = { sram: 'SRAM', macro: 'Macro', subblock: 'Sub-block' }

export const DENSITY_MODE_ORDER: DensityMapMode[] = ['off', 'cell_fc', 'cell_kind_ratio', 'vt_ratio', 'drive_strength', 'routing_density', 'power_density', 'ppa_area_delta', 'ppa_power_delta']
export const HUD_HEATMAP_MODES: readonly { mode: DensityMapMode; label: string }[] = [
  { mode: 'cell_fc', label: 'Cell Density' },
  { mode: 'cell_kind_ratio', label: 'Combi/FF' },
  { mode: 'vt_ratio', label: 'Vth (LVT)' },
  { mode: 'drive_strength', label: 'Drive' },
  { mode: 'power_density', label: 'Power' },
  { mode: 'ppa_power_delta', label: 'Power Δ' },
  { mode: 'ppa_area_delta', label: 'Area Δ' },
]

export const LAYER_ITEMS: { key: LayerKey; label: string }[] = [
  { key: 'cellOutline', get label() { return i18n.t('전체 셀 윤곽') } },
  { key: 'labels', get label() { return i18n.t('이름 라벨') } },
  { key: 'notches', get label() { return i18n.t('Pin-1 방향') } },
  { key: 'halo', label: 'Halo · Blockage' },
  { key: 'bounds', label: 'Floorplan Bounds' },
  { key: 'pins', label: 'IO Pin' },
  { key: 'pinLabels', get label() { return i18n.t('IO Pin 이름 라벨') } },
  { key: 'datapaths', label: 'Data-path' },
  { key: 'reviewPins', get label() { return i18n.t('리뷰 핀') } },
]

export const TOOL_HINT: Record<CanvasTool, string> = {
  get inspect() { return i18n.t('드래그 이동 · 휠 확대/축소 · 우클릭 드래그 영역 확대 · F 화면 맞춤 · ? 단축키') },
  get ruler() { return i18n.t('드래그·클릭 측정(자유/대각선) · Shift+드래그: 가로·세로 맨하탄 · 우클릭 드래그 확대 · 더블클릭 채널 측정 · C: Chop · Alt: 스냅 해제 · Shift+K: 전체 삭제 · Esc 선택으로') },
  get util() { return i18n.t('드래그: 사각형 영역 측정 · 변 우클릭: 꼭짓점 추가/L자 깎기 · 꼭짓점 우클릭: 제거 · 변/코너 드래그: 90° 직교 편집 · Shift+U 전체 삭제 · Esc 선택으로') },
  get capture() { return i18n.t('드래그: 사각형 영역을 이미지로 클립보드 복사 · Shift+S: 현재 화면 전체 복사 · 우클릭 드래그 영역 확대 · Esc 선택으로') },
  get pin() { return i18n.t('리뷰 핀을 놓을 위치를 클릭하세요 · 우클릭 드래그 영역 확대 · 방향키·Space+드래그 이동 · Esc 선택으로') },
  get sandbox() { return i18n.t('빈 곳 드래그 영역 선택 · 우클릭 드래그 영역 확대 · Shift/Ctrl+클릭 추가 · 방향키 매크로 이동(미선택·Space+방향키 화면 이동) · Alt 스냅 해제 · Esc 선택으로') },
}

export type ArrowKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'
export const ARROW_KEYS = new Set<string>(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'])
export const ARROW_PAN_HOLD_DELAY_MS = 150

export type AlignEdge = 'left' | 'right' | 'bottom' | 'top' | 'hcenter' | 'vcenter'
export type Box = { x0: number; y0: number; x1: number; y1: number; hl: number; hb: number; hr: number; ht: number }
export type SnapHit = { offset: number; dist: number; line: number; kind: 'align' | 'abut' | 'die'; span: [number, number] }
export type Guide = { axis: 'x' | 'y'; line: number; kind: SnapHit['kind']; span: [number, number] }
export type MacroOrigin = { llx: number; lly: number; orient: MacroBox['orient']; halo_um: MacroBox['halo_um'] }
export interface StageContextMenuTarget {
  clientX: number
  clientY: number
  macroInst?: string
}

export type DragState =
  | { kind: 'pan'; startX: number; startY: number; umPerPx: number; origPan: { x: number; y: number }; moved: boolean; clearOnClick: boolean; toggleCell?: boolean }
  | { kind: 'marquee'; startX: number; startY: number; additive: boolean; moved: boolean; target: 'macros' | 'cells' | 'auto' }
  | { kind: 'zoom-box'; startX: number; startY: number; moved: boolean; contextMacroInst?: string }
  | { kind: 'capture-box'; startX: number; startY: number; moved: boolean }
  | { kind: 'macro'; startUmX: number; startUmY: number; origins: Map<string, MacroOrigin>; group: Box; statics: Box[] }
  | { kind: 'ruler-draw'; startClientX: number; startClientY: number; x1: number; y1: number; moved: boolean }
  | { kind: 'ruler-chop'; startClientX: number; startClientY: number; startUmX: number; startUmY: number; moved: boolean }
  | { kind: 'bound-draw'; startUmX: number; startUmY: number; curUmX: number; curUmY: number; moved: boolean }
  | { kind: 'bound-move'; boundId: string; startUmX: number; startUmY: number; origPoints: [number, number][]; origExtra?: [number, number][][]; moved: boolean }
  | { kind: 'bound-resize'; boundId: string; handle: BoundResizeHandle; origBbox: [number, number, number, number]; moved: boolean }
  | { kind: 'blockage-draw'; blockageKind: BlockageKind; startUmX: number; startUmY: number; curUmX: number; curUmY: number; moved: boolean }
  | { kind: 'blockage-move'; blockageId: string; startUmX: number; startUmY: number; origPoints: [number, number][]; moved: boolean }
  | { kind: 'blockage-resize'; blockageId: string; handle: BoundResizeHandle; origBbox: [number, number, number, number]; moved: boolean }
  | { kind: 'halo-resize'; instName: string; edge: 'left' | 'bottom' | 'right' | 'top'; startUmX: number; startUmY: number; origHalo: [number, number, number, number]; macroBbox: [number, number, number, number]; moved: boolean }
  | { kind: 'util-rect-draw'; startUmX: number; startUmY: number; curUmX: number; curUmY: number; moved: boolean }
  | { kind: 'util-move'; probeId: string; startUmX: number; startUmY: number; origPoints: [number, number][]; moved: boolean }
  | { kind: 'util-resize'; probeId: string; handle: BoundResizeHandle; origBbox: [number, number, number, number]; moved: boolean }
  | { kind: 'util-poly-edge'; probeId: string; edgeIndex: number; origPoints: [number, number][]; isVert: boolean; origCoord: number; moved: boolean }
  | { kind: 'util-poly-vertex'; probeId: string; vertexIndex: number; origPoints: [number, number][]; origX: number; origY: number; moved: boolean }

export const BIST_PILL_PREFIX = 'bist:'

export const SNAP_PX = 8
export const MIN_ZOOM = 0.25
export const MAX_ZOOM = 100_000
export const MAX_ZOOM_ABS = 1_000_000


export const PIN_MARKER_HALF = 6.5
export const PIN_MARKER_SIZE = PIN_MARKER_HALF * 2
/** Target world-space dyadic cell width (in screen px) for overlapping IO pin deduplication. */
export const PIN_DEDUP_CELL_PX = 5.5
/** Safety cap on simultaneous port name labels when the IO Pin label layer is enabled. */
export const PIN_LABEL_MAX_COUNT = 200
/** Maximum representative port names stored per zoomed-out IO pin cluster for hover inspection. */
export const PIN_CLUSTER_SAMPLE_LIMIT = 6

export const PIN_SIDE_ORDER: Record<string, number> = { L: 0, T: 1, R: 2, B: 3 }
export const PIN_DIR_ORDER: Record<string, number> = { I: 0, O: 1, IO: 2, F: 3 }
export const PIN_SIDE_LABEL: Record<PinMarker['side'], string> = {
  get L() { return i18n.t('왼쪽 (L)') },
  get R() { return i18n.t('오른쪽 (R)') },
  get T() { return i18n.t('상단 (T)') },
  get B() { return i18n.t('하단 (B)') },
}
export const PIN_DIRECTION_KR: Record<PinMarker['direction'], string> = {
  get INPUT() { return i18n.t('입력') },
  get OUTPUT() { return i18n.t('출력') },
  get INOUT() { return i18n.t('양방향') },
  get FEEDTHRU() { return i18n.t('관통') },
}

export const PIN_MARKER_GLYPHS = {
  input: { label: 'I', path: 'M-2-3.2H2M0-3.2V3.2M-2 3.2H2' },
  output: { label: 'O', path: 'M-2.35-1.2A2.35 2 0 0 1 2.35-1.2V1.2A2.35 2 0 0 1-2.35 1.2Z' },
  inout: { label: 'IO', path: 'M-4.05-2.9H-2.25M-3.15-2.9V2.9M-4.05 2.9H-2.25M-0.15-1A2.05 1.9 0 0 1 3.95-1V1A2.05 1.9 0 0 1-0.15 1Z' },
  feedthru: { label: 'F', path: 'M2.1-3.2H-2V3.2M-2 0H1.4' },
} as const


export interface IndexedPin {
  id: number
  pin: PinMarker
  marker: ResolvedPinMarker
}

export interface VisiblePinEntry {
  id: number
  pin: PinMarker
  marker: ResolvedPinMarker
  clusterCount: number
  sampleNames: string[]
  clusterLayers: string[]
  showLabel: boolean
}


export type CellLabelMode = 'auto' | 'number' | 'focus' | 'off'

export const EMPTY_OFFSET_MAP: Record<string, [number, number]> = {}
export const EMPTY_RULERS: RulerItem[] = []


export interface BistVisualGroup {
  key: string
  bist: BistGroupSummary
  color: string
  ctrlPaths: string[]
  ctrlNodeIds: number[]
  ctrlCellCount: number
  ctrlMacroCount: number
  ctrlRegions: ModuleRegionSummary[]
  areaUm2: number
  anchor: { x: number; y: number; bbox: [number, number, number, number] } | null
}

export interface CellLegendItem {
  key: string
  layer: ModuleLayer
  groupName: string | null
  memberPaths: string[]
  cellCount: number
  macroCount: number
  pinCount?: number
  areaUm2: number
  anchor: { x: number; y: number; bbox: [number, number, number, number] } | null
  /** Where the name goes for macros and pins: on one in their midst, since the centre may lie on empty ground. */
  mark?: { x: number; y: number }
  isSelectionPreview?: boolean
}

export interface HoveredCellInfo {
  hit: CellPackCellHit
  layerColor: string | null
  layerLabel: string | null
  groupName: string | null
  bistGroup: string | null
  isHighlightedLayer: boolean
  resolvedName: ResolvedCellNameEntry | null
  nameLoading: boolean
  hasNamePack: boolean
}

export type { ColorBy, DriveFocusBucket, MacroOverride, VtFilterMode, CapturedCanvasSnapshot }
