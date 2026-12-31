import { shortcutLabel } from '@/lib/shortcuts'
import { memo, type RefObject } from 'react'
import { Popover } from 'radix-ui'
import {
  AlertTriangle,
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalDistributeStart,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeStart,
  Cable,
  Check,
  ChevronDown,
  Download,
  FlipHorizontal2,
  FlipVertical2,
  Layers,
  Lock,
  Magnet,
  Maximize2,
  Minimize2,
  MousePointer2,
  Move,
  Pentagon,
  Redo2,
  RotateCcw,
  RotateCw,
  Ruler,
  Save,
  Scan,
  Scissors,
  Trash2,
  Undo2,
  Unlock,
  X,
} from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { IconButton, formatUm } from './canvas/helpers'
import {
  type TopFloorplanPlan,
} from './topFloorplan'
import {
  TOP_LAYER_META,
  TOP_NAME_OPTION_META,
  TOP_TOOL_HINT,
  type TopCanvasLayers,
  type TopCanvasTool,
  type TopQuickSelectFilter,
} from './topCanvasHelpers'
import type { TopAlignEdge } from './topCommandSchema'
import { Trans, useTranslation } from 'react-i18next'

export interface TopFloorplanCanvasHeaderProps {
  dieW: number
  dieH: number
  summary: {
    dieAreaUm2: number
    packingRatioPct: number
    freeChannelPct: number
    overUtilBlockCount: number
    weightedStdUtilPct: number | null
    weightedTotalUtilPct: number | null
    totalBusCount: number
    totalBusBits: number
    totalBusManhattanUm: number
    detourBusCount: number
  }
  overlapCount: number
  oobCount: number
  totalMacroOverflow: number
  tool: TopCanvasTool
  onToolChange: (next: TopCanvasTool) => void
  rulerCount: number
  layers: TopCanvasLayers
  onToggleLayer: (key: keyof TopCanvasLayers) => void
  autoCarveL: boolean
  onToggleAutoCarveL: () => void
  focusConnectedOnly: boolean
  onToggleFocusConnectedOnly: () => void
  onFitView: () => void
  isFullscreen: boolean
  onToggleFullscreen: () => void
  embeddedReadOnly?: boolean
}

export const TopFloorplanCanvasHeader = memo(function TopFloorplanCanvasHeader({
  dieW,
  dieH,
  summary,
  overlapCount,
  oobCount,
  totalMacroOverflow,
  tool,
  onToolChange,
  rulerCount,
  layers,
  onToggleLayer,
  autoCarveL,
  onToggleAutoCarveL,
  focusConnectedOnly,
  onToggleFocusConnectedOnly,
  onFitView,
  isFullscreen,
  onToggleFullscreen,
  embeddedReadOnly = false,
}: TopFloorplanCanvasHeaderProps) {
  const { t } = useTranslation()
  const layersOn = TOP_LAYER_META.filter(m => layers[m.key]).length

  return (
    <>
      {/* Compact TOP KPI strip */}
      <div className="fp-top-kpi-strip" aria-label={t('TOP Floorplan KPI 요약')}>
        <span className="fp-top-kpi-chip">
          <strong>Die</strong> {dieW.toFixed(0)} × {dieH.toFixed(0)} µm ({(summary.dieAreaUm2 / 1e6).toFixed(2)} mm²)
        </span>
        <span className="fp-top-kpi-chip">
          <strong>{t('배치 점유')}</strong> {t('{{packingRatioPct}}% · 채널 여유 {{freeChannelPct}}%', { packingRatioPct: summary.packingRatioPct.toFixed(1), freeChannelPct: summary.freeChannelPct.toFixed(1) })}
        </span>
        <span className={`fp-top-kpi-chip ${summary.overUtilBlockCount > 0 ? 'is-danger' : ''}`}>
          <strong>{t('가중 Std Util')}</strong> {summary.weightedStdUtilPct !== null ? `${summary.weightedStdUtilPct.toFixed(1)}%` : '—'}
          {summary.weightedTotalUtilPct !== null ? ` (Tot ${summary.weightedTotalUtilPct.toFixed(1)}%)` : ''}
        </span>
        <span className={`fp-top-kpi-chip ${summary.detourBusCount > 0 ? 'is-warn' : ''}`}>
          <strong>Bus</strong> {t('{{count}}개 · {{totalBusBits}}b · WL {{totalBusManhattanUm}} mm{{detourBusCount}}', { count: summary.totalBusCount, totalBusBits: summary.totalBusBits.toLocaleString(), totalBusManhattanUm: (summary.totalBusManhattanUm / 1000).toFixed(2), detourBusCount: summary.detourBusCount > 0 ? ` ${t('· 우회 {{detourBusCount}}', { detourBusCount: summary.detourBusCount })}` : '' })}
        </span>
        {(overlapCount > 0 || oobCount > 0) && (
          <span className="fp-top-kpi-chip is-danger">
            <AlertTriangle size={12} aria-hidden="true" />
            {t('겹침 {{overlapCount}} · Die 이탈 {{oobCount}}', { overlapCount, oobCount })}
          </span>
        )}
        {totalMacroOverflow > 0 && (
          <span className="fp-top-kpi-chip is-danger" data-testid="top-kpi-macro-overflow">
            <AlertTriangle size={12} aria-hidden="true" />
            {t('매크로 배치 불가 {{count}}건', { count: totalMacroOverflow })}
          </span>
        )}
      </div>

      {/* Shared Floorplan Canvas Toolbar (same structure & classes as Macro Place) */}
      <div className="fp-canvas-toolbar" role="toolbar" aria-label={t('TOP 도면 도구')}>
        <div className="fp-seg" role="group" aria-label={t('도구')}>
          <button
            type="button"
            aria-pressed={tool === 'inspect'}
            data-testid="top-inspect-mode-btn"
            title={t('선택 · 정보 보기 (블록 이동 잠금 · 빈 공간 드래그 화면 이동 · Shift+드래그 다중 선택)')}
            onClick={() => onToolChange('inspect')}
          >
            <MousePointer2 size={14} aria-hidden="true" />{t('선택')}
          </button>
          <button
            type="button"
            aria-pressed={tool === 'ruler'}
            title={t('자 거리 측정 (단축키 K · 모두 지우기 Shift+K)')}
            onClick={() => onToolChange(tool === 'ruler' ? 'inspect' : 'ruler')}
          >
            <Ruler size={14} aria-hidden="true" />{t('자')}
            {rulerCount > 0 && <span className="fp-menu-count">{rulerCount}</span>}
          </button>
          <button
            type="button"
            aria-pressed={tool === 'bus'}
            title={t('버스 집중 검토 — 블록 클릭 시 연결된 AHB/AXI/APB 버스 강조')}
            onClick={() => onToolChange(tool === 'bus' ? 'inspect' : 'bus')}
          >
            <Cable size={14} aria-hidden="true" />{t('버스')}
          </button>
          {!embeddedReadOnly && (
            <>
              <button
                type="button"
                aria-pressed={tool === 'place'}
                data-testid="top-place-mode-btn"
                title={t('Sub-block 배치 모드 — 드래그 이동 · 다중 선택 · 리사이즈 · 정렬/배열 (Esc 선택으로)')}
                onClick={() => onToolChange(tool === 'place' ? 'inspect' : 'place')}
              >
                <Move size={14} aria-hidden="true" />{t('배치')}
              </button>
              <button
                type="button"
                aria-pressed={tool === 'polygon'}
                title={t('직교 폴리곤 편집 — 변·꼭짓점 직접 드래그, 변 우클릭 꼭짓점 추가, 꼭짓점 우클릭 제거 (Esc 선택으로)')}
                data-testid="top-polygon-mode-btn"
                onClick={() => onToolChange(tool === 'polygon' ? 'inspect' : 'polygon')}
              >
                <Pentagon size={14} aria-hidden="true" />{t('폴리곤')}
              </button>
            </>
          )}
        </div>

        <Popover.Root>
          <Popover.Trigger asChild>
            <button type="button" className="fp-menu-trigger" title={t('TOP 표시 레이어 설정')}>
              <Layers size={14} aria-hidden="true" /><Trans t={t} i18nKey="표시<span>{{layersOn}}/{{tOPLAYERMETACount}}</span>" values={{ layersOn, tOPLAYERMETACount: TOP_LAYER_META.length }} components={{ span: <span className="fp-menu-count" /> }} />
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content className="fp-layer-menu" align="start" sideOffset={6} collisionPadding={12}>
              <div className="fp-layer-menu-label">{t('TOP 표시 레이어')}</div>
              {TOP_LAYER_META.map(item => {
                const checked = layers[item.key]
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    data-state={checked ? 'checked' : 'unchecked'}
                    className="fp-layer-option fp-display-option"
                    onClick={() => onToggleLayer(item.key)}
                  >
                    <span>{item.label}</span>
                    {checked && <span className="fp-layer-check"><Check size={14} aria-hidden="true" /></span>}
                  </button>
                )
              })}
              <div className="fp-layer-menu-label">{t('이름 표시')}</div>
              {TOP_NAME_OPTION_META.map(item => {
                const checked = layers[item.key]
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    data-state={checked ? 'checked' : 'unchecked'}
                    className="fp-layer-option fp-display-option"
                    onClick={() => onToggleLayer(item.key)}
                  >
                    <span>{item.label}</span>
                    {checked && <span className="fp-layer-check"><Check size={14} aria-hidden="true" /></span>}
                  </button>
                )
              })}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>

        <button
          type="button"
          className={`fp-menu-trigger${focusConnectedOnly ? ' is-on' : ''}`}
          aria-pressed={focusConnectedOnly}
          title={t('선택한 Sub-block에 연결된 버스만 강조하고 나머지는 흐리게 표시')}
          onClick={onToggleFocusConnectedOnly}
        >
          <Cable size={13} aria-hidden="true" />{t('연결 버스만')}
        </button>

        {!embeddedReadOnly && (tool === 'place' || tool === 'polygon') && (
          <button
            type="button"
            className={`fp-menu-trigger${autoCarveL ? ' is-on' : ''}`}
            aria-pressed={autoCarveL}
            data-testid="top-auto-carve-l-btn"
            title={t('리사이즈 시 매크로 때문에 더 못 줄이면 빈 영역을 자동으로 L자로 깎습니다')}
            onClick={onToggleAutoCarveL}
          >
            <Scissors size={13} aria-hidden="true" />{t('L자 자동 깎기')}
          </button>
        )}

        <span className="fp-push-right" />

        <button
          type="button"
          className="fp-menu-trigger"
          title={t('화면 맞춤 (F)')}
          onClick={onFitView}
        >
          <Scan size={13} aria-hidden="true" />{t('맞춤')}
        </button>
        {!embeddedReadOnly && (
          <button
            type="button"
            className={`fp-menu-trigger${isFullscreen ? ' is-on' : ''}`}
            aria-pressed={isFullscreen}
            title={isFullscreen ? t('전체화면 종료 (Esc)') : t('TOP 캔버스 전체화면')}
            onClick={onToggleFullscreen}
          >
            {isFullscreen ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
            <span>{isFullscreen ? t('종료') : t('전체화면')}</span>
          </button>
        )}
      </div>
    </>
  )
})

export interface TopFloorplanPlacementSubbarProps {
  plan: TopFloorplanPlan
  tool: TopCanvasTool
  selectedCount: number
  anySelectedUnlocked: boolean
  allSelectedLocked: boolean
  hasSubblockKind: boolean
  hasMacroKind: boolean
  hasRealDb: boolean
  hasBlackbox: boolean
  lockedCount: number
  overlapCount: number
  oobCount: number
  totalMacroOverflow: number
  channelGapUm: string
  onChannelGapUmChange: (v: string) => void
  onQuickSelect: (filter: TopQuickSelectFilter) => void
  onClearSelection: () => void
  onFlipX: () => void
  onFlipY: () => void
  onRotateCcw: () => void
  onRotateCw: () => void
  onToggleLock: () => void
  onAlign: (edge: TopAlignEdge) => void
  onStack: (axis: 'x' | 'y') => void
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  snapEnabled: boolean
  onToggleSnapEnabled: () => void
  snapGrid: number
  onSnapGridChange: (v: number) => void
  canWrite: boolean
  isDirty: boolean
  savingPlan: boolean
  onSavePlan: () => Promise<boolean>
  onExport: (format: 'innovus' | 'icc2' | 'csv' | 'visio') => void
  // Ruler bar props
  rulerAutoChop: boolean
  onToggleRulerAutoChop: () => void
  rulerChannelsOnly: boolean
  onToggleRulerChannelsOnly: () => void
  rulerCount: number
  onRemoveLastRuler: () => void
  onClearRulers: () => void
}

export const TopFloorplanPlacementSubbar = memo(function TopFloorplanPlacementSubbar({
  plan,
  tool,
  selectedCount,
  anySelectedUnlocked,
  allSelectedLocked,
  hasSubblockKind,
  hasMacroKind,
  hasRealDb,
  hasBlackbox,
  lockedCount,
  overlapCount,
  oobCount,
  totalMacroOverflow,
  channelGapUm,
  onChannelGapUmChange,
  onQuickSelect,
  onClearSelection,
  onFlipX,
  onFlipY,
  onRotateCcw,
  onRotateCw,
  onToggleLock,
  onAlign,
  onStack,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  snapEnabled,
  onToggleSnapEnabled,
  snapGrid,
  onSnapGridChange,
  canWrite,
  isDirty,
  savingPlan,
  onSavePlan,
  onExport,
  rulerAutoChop,
  onToggleRulerAutoChop,
  rulerChannelsOnly,
  onToggleRulerChannelsOnly,
  rulerCount,
  onRemoveLastRuler,
  onClearRulers,
}: TopFloorplanPlacementSubbarProps) {
  const { t } = useTranslation()
  const hasWarnings = overlapCount > 0 || oobCount > 0 || totalMacroOverflow > 0

  if (tool === 'ruler') {
    return (
      <div className="fp-stage-subbar">
        <div className="fp-sandbox fp-ruler-bar" aria-label={t('TOP 자 측정 도구바')}>
          <div className="fp-sandbox-row">
            <button
              type="button"
              className={`fp-ruler-chip${rulerAutoChop ? ' is-on' : ''}`}
              aria-pressed={rulerAutoChop}
              title={t('Sub-block·다각형·Die 경계를 지날 때 구간별로 자동 분할(Chop)해 채널 간격과 블록 폭을 표시합니다')}
              onClick={onToggleRulerAutoChop}
            >
              {t('자동 Chop')}
            </button>
            <button
              type="button"
              className={`fp-ruler-chip${rulerChannelsOnly ? ' is-on' : ''}`}
              aria-pressed={rulerChannelsOnly}
              disabled={!rulerAutoChop}
              title={t('블록 내부 구간을 숨기고 빈 채널 간격만 표시합니다')}
              onClick={onToggleRulerChannelsOnly}
            >
              {t('채널만 표시')}
            </button>
            <i className="fp-divider" aria-hidden="true" />
            <span className="fp-sb-meta"><Trans t={t} i18nKey="자 <b>{{rulerCount}}</b>개" values={{ rulerCount }} components={{ b: <b /> }} /></span>
            <button
              type="button"
              className="fp-sb-mini-btn"
              disabled={rulerCount === 0}
              onClick={onRemoveLastRuler}
            >
              {t('마지막 삭제')}
            </button>
            <button
              type="button"
              className="fp-sb-mini-btn"
              disabled={rulerCount === 0}
              title={t('모든 자 지우기 (Shift+K)')}
              onClick={onClearRulers}
            >
              <Trash2 size={13} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 3 }} />
              {t('모두 지우기')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (tool !== 'place' && tool !== 'polygon') {
    return null
  }

  return (
    <div className="fp-stage-subbar">
      <div className="fp-sandbox" aria-label={t('TOP Sub-block 배치 툴바')}>
        <div className="fp-sandbox-row">
          <span className="fp-sb-count"><Trans t={t} i18nKey="<b>{{selectedCount}}</b>개 선택" values={{ selectedCount }} components={{ b: <b /> }} /></span>
          <div className="fp-seg is-small" role="group" aria-label={t('빠른 선택')}>
            <button type="button" title="Ctrl+A" onClick={() => onQuickSelect('all')}>
              {t('전체')} <span className="fp-num">{plan.subblocks.length}</span>
            </button>
            {hasSubblockKind && (
              <button type="button" onClick={() => onQuickSelect('subblock')}>Sub-block</button>
            )}
            {hasMacroKind && (
              <button type="button" onClick={() => onQuickSelect('macro')}>Macro</button>
            )}
            {hasRealDb && (
              <button type="button" onClick={() => onQuickSelect('real_db')}>Real DB</button>
            )}
            {hasBlackbox && (
              <button type="button" onClick={() => onQuickSelect('blackbox')}>Black-box</button>
            )}
          </div>
          <IconButton label={t('선택 해제 (Esc)')} disabled={selectedCount === 0} onClick={onClearSelection}>
            <X size={15} />
          </IconButton>

          <i className="fp-divider" aria-hidden="true" />
          <span className="fp-sb-label">{t('방향')}</span>
          <IconButton label={t('좌우 미러링 (MY)')} disabled={!anySelectedUnlocked} onClick={onFlipX}>
            <FlipHorizontal2 size={15} />
          </IconButton>
          <IconButton label={t('상하 미러링 (MX)')} disabled={!anySelectedUnlocked} onClick={onFlipY}>
            <FlipVertical2 size={15} />
          </IconButton>
          <IconButton label={t('반시계 90° 회전 (Shift+R)')} disabled={!anySelectedUnlocked} onClick={onRotateCcw}>
            <RotateCcw size={14} />
          </IconButton>
          <IconButton label={t('시계 90° 회전 (R)')} disabled={!anySelectedUnlocked} onClick={onRotateCw}>
            <RotateCw size={15} />
          </IconButton>
          <IconButton
            label={allSelectedLocked ? t('잠금 해제') : t('위치·크기 잠금 (정렬·배열 기준점)')}
            pressed={allSelectedLocked && selectedCount > 0}
            disabled={selectedCount === 0}
            onClick={onToggleLock}
          >
            {allSelectedLocked && selectedCount > 0 ? <Unlock size={15} /> : <Lock size={15} />}
          </IconButton>

          <i className="fp-divider" aria-hidden="true" />
          <span className="fp-sb-label">{t('정렬')}</span>
          <IconButton label={t('왼쪽 맞춤')} disabled={selectedCount < 2} onClick={() => onAlign('left')}>
            <AlignStartVertical size={15} />
          </IconButton>
          <IconButton label={t('가로 가운데 맞춤')} disabled={selectedCount < 2} onClick={() => onAlign('hcenter')}>
            <AlignCenterVertical size={15} />
          </IconButton>
          <IconButton label={t('오른쪽 맞춤')} disabled={selectedCount < 2} onClick={() => onAlign('right')}>
            <AlignEndVertical size={15} />
          </IconButton>
          <IconButton label={t('위쪽 맞춤')} disabled={selectedCount < 2} onClick={() => onAlign('top')}>
            <AlignStartHorizontal size={15} />
          </IconButton>
          <IconButton label={t('세로 가운데 맞춤')} disabled={selectedCount < 2} onClick={() => onAlign('vcenter')}>
            <AlignCenterHorizontal size={15} />
          </IconButton>
          <IconButton label={t('아래쪽 맞춤')} disabled={selectedCount < 2} onClick={() => onAlign('bottom')}>
            <AlignEndHorizontal size={15} />
          </IconButton>
          <IconButton label={t('가로 배열 (채널 간격)')} disabled={selectedCount < 2} onClick={() => onStack('x')}>
            <AlignHorizontalDistributeStart size={15} />
          </IconButton>
          <IconButton label={t('세로 배열 (채널 간격)')} disabled={selectedCount < 2} onClick={() => onStack('y')}>
            <AlignVerticalDistributeStart size={15} />
          </IconButton>
          <label className="fp-field" title={t('배열 시 Sub-block 사이 채널 간격 (µm)')}>
            <span>{t('채널')}</span>
            <input
              type="number"
              min={0}
              max={2000}
              value={channelGapUm}
              onChange={e => onChannelGapUmChange(e.target.value)}
            />
            <em>µm</em>
          </label>
        </div>

        <div className="fp-sandbox-row is-foot">
          <IconButton label={t('실행 취소 ({{shortcutLabel}})', { shortcutLabel: shortcutLabel('mod+Z') })} disabled={!canUndo} onClick={onUndo}>
            <Undo2 size={15} />
          </IconButton>
          <IconButton label={t('다시 실행 ({{shortcutLabel}})', { shortcutLabel: shortcutLabel('mod+shift+Z') })} disabled={!canRedo} onClick={onRedo}>
            <Redo2 size={15} />
          </IconButton>
          <i className="fp-divider" aria-hidden="true" />
          <IconButton
            label={t('자석 스냅 {{snapEnabled}} — 다른 블록·Die 경계에 자동 맞춤 (드래그 중 Alt로 일시 해제)', { snapEnabled: snapEnabled ? t('켜짐') : t('꺼짐') })}
            pressed={snapEnabled}
            onClick={onToggleSnapEnabled}
          >
            <Magnet size={15} />
          </IconButton>
          <label className="fp-field is-tight">
            <span>{t('그리드')}</span>
            <select value={snapGrid} onChange={e => onSnapGridChange(Number(e.target.value))}>
              <option value={0}>{t('자유')}</option>
              <option value={1}>1 µm</option>
              <option value={5}>5 µm</option>
              <option value={10}>10 µm</option>
              <option value={25}>25 µm</option>
              <option value={50}>50 µm</option>
            </select>
          </label>
          <i className="fp-divider" aria-hidden="true" />
          <span className={`fp-sb-status${hasWarnings ? ' is-warn' : ''}`}>
            <i aria-hidden="true" />
            {hasWarnings
              ? [
                  oobCount > 0 ? t('이탈 {{outlierCount}}', { outlierCount: oobCount }) : null,
                  overlapCount > 0 ? t('충돌 {{overlapCount}}', { overlapCount }) : null,
                  totalMacroOverflow > 0 ? t('매크로 초과 {{totalMacroOverflow}}', { totalMacroOverflow }) : null,
                ].filter(Boolean).join(' · ')
              : t('충돌 없음')}
          </span>
          <span className="fp-sb-meta">
            <Trans t={t} i18nKey="블록 <b>{{subblockCount}}</b> · 잠금 <b2>{{lockedCount}}</b2><detail />" values={{ subblockCount: plan.subblocks.length, lockedCount }} components={{ b: <b />, b2: <b />, detail: <>{isDirty ? <> · <b>{t('미저장 변경')}</b></> : null}</> }} />
          </span>
          <span className="fp-push-right" />
          {canWrite && (
            <>
              <Button
                size="sm"
                disabled={savingPlan}
                onClick={() => void onSavePlan()}
                title={t('현재 TOP 계획을 DB에 저장')}
              >
                <Save size={13} /><StableLabel reserve={t('계획 저장*')}>{savingPlan ? t('저장 중…') : isDirty ? t('계획 저장*') : t('계획 저장')}</StableLabel>
              </Button>
              <i className="fp-divider" aria-hidden="true" />
            </>
          )}
          <span className="fp-sb-label" title={t('Tcl/CSV/Visio 내보내기')}><Download size={14} aria-hidden="true" /></span>
          <div className="fp-seg is-small" role="group" aria-label={t('TOP 내보내기 형식')}>
            <button type="button" title={t('Innovus Tcl 내려받기')} onClick={() => onExport('innovus')}>Innovus</button>
            <button type="button" title={t('ICC2 Tcl 내려받기')} onClick={() => onExport('icc2')}>ICC2</button>
            <button type="button" title={t('CSV 내려받기')} onClick={() => onExport('csv')}>CSV</button>
            <button type="button" title={t('Visio (.vsdx) 내보내기 옵션')} data-testid="top-subbar-visio-export-btn" onClick={() => onExport('visio')}>Visio</button>
          </div>
        </div>
      </div>
    </div>
  )
})

export interface TopFloorplanCanvasFooterProps {
  tool: TopCanvasTool
  readoutRef: RefObject<HTMLSpanElement | null>
  dieW: number
  dieH: number
  zoom: number
}

export const TopFloorplanCanvasFooter = memo(function TopFloorplanCanvasFooter({
  tool,
  readoutRef,
  dieW,
  dieH,
  zoom,
}: TopFloorplanCanvasFooterProps) {
  const { t } = useTranslation()
  return (
    <div className="fp-statusbar">
      <div className="fp-legend">
        <span><i className="fp-swatch" style={{ background: '#16a34a' }} aria-hidden="true" />{t('적정')}</span>
        <span><i className="fp-swatch" style={{ background: '#d97706' }} aria-hidden="true" />{t('주의')}</span>
        <span><i className="fp-swatch" style={{ background: '#dc2626' }} aria-hidden="true" />{t('과밀')}</span>
        <span>{t('버스: 버스별 색 · 선 굵기 ∝ bit 수 · 점선 = 우회')}</span>
      </div>
      <span className="fp-status-hint" title={TOP_TOOL_HINT[tool]}>{TOP_TOOL_HINT[tool]}</span>
      <div className="fp-readout">
        <span>X, Y <b ref={readoutRef}>—</b> µm</span>
        <span>Die <b>{formatUm(dieW)} × {formatUm(dieH)}</b> µm</span>
        <span><b>{Math.round(zoom * 100).toLocaleString()}</b>%</span>
      </div>
    </div>
  )
})
