import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeftRight,
  CircuitBoard,
  Columns2,
  Cable,
  FlipHorizontal2,
  FlipVertical2,
  GitBranch,
  LayoutGrid,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Rows2,
  Scan,
  Square,
  Undo2,
  Unlink2,
  Unlock,
  X,
} from 'lucide-react'
import { ALL_ORIENTS, DEF_TO_ICC2, type MacroOrientOp, type Orient } from './floorplanApi'
import { MAX_SPLIT_PANES, type SplitAxis } from './splitLayout'
import { useTranslation } from 'react-i18next'

export interface FloorplanContextMacroInfo {
  instName: string
  master: string
  kind: 'sram' | 'macro' | 'subblock'
  orient: Orient
  targetInsts: string[]
  unlockedCount: number
  allLocked: boolean
  anyChanged: boolean
  sharedOrient: Orient | null
  canWrite: boolean
}

export interface FloorplanContextMenuState {
  paneId: string
  paneLabel: string
  contextSummary?: string
  clientX: number
  clientY: number
  source: 'canvas' | 'tab' | 'header'
  macroInst?: string
}

interface FloorplanContextMenuProps {
  menu: FloorplanContextMenuState | null
  macroContext?: FloorplanContextMacroInfo | null
  paneCount: number
  isSplit: boolean
  cameraSync: boolean
  canAddWindowTab?: boolean
  hasCtsPack?: boolean
  hasConnectivityPack?: boolean
  paneViewMode?: 'layout' | 'cts_tree' | 'schematic' | 'top_bus'
  onClose: () => void
  onOrientMacros?: (paneId: string, targets: string[], op: MacroOrientOp, orient?: Orient) => void
  onToggleLockMacros?: (paneId: string, targets: string[]) => void
  onResetMacros?: (paneId: string, targets: string[]) => void
  onSplit: (paneId: string, axis: SplitAxis) => void
  onSplitCtsTree?: (paneId: string, axis: SplitAxis) => void
  onSplitSchematic?: (paneId: string, axis: SplitAxis, target?: string) => void
  onTogglePaneViewMode?: (paneId: string, nextMode: 'layout' | 'cts_tree' | 'schematic' | 'top_bus') => void
  onClosePane: (paneId: string) => void
  onUnsplitAll: () => void
  onSwapPanes?: () => void
  onToggleCameraSync: () => void
  onFitPane: (paneId: string) => void
  onFitAllPanes: () => void
  onAddWindowTab?: () => void
}

const MACRO_KIND_LABEL: Record<'sram' | 'macro' | 'subblock', string> = {
  sram: 'SRAM',
  macro: 'Macro',
  subblock: 'Sub-block',
}

export function FloorplanContextMenu({
  menu,
  macroContext = null,
  paneCount,
  isSplit,
  cameraSync,
  canAddWindowTab,
  hasCtsPack = false,
  hasConnectivityPack = false,
  paneViewMode = 'layout',
  onClose,
  onOrientMacros,
  onToggleLockMacros,
  onResetMacros,
  onSplit,
  onSplitCtsTree,
  onSplitSchematic,
  onTogglePaneViewMode,
  onClosePane,
  onUnsplitAll,
  onSwapPanes,
  onToggleCameraSync,
  onFitPane,
  onFitAllPanes,
  onAddWindowTab,
}: FloorplanContextMenuProps) {
  const { t } = useTranslation()
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>(() => ({
    left: menu?.clientX ?? 0,
    top: menu?.clientY ?? 0,
  }))

  useLayoutEffect(() => {
    if (!menu) return
    const pad = 10
    const el = menuRef.current
    const mw = el?.offsetWidth || 268
    const mh = el?.offsetHeight || (macroContext ? 460 : 260)
    const maxL = Math.max(pad, window.innerWidth - mw - pad)
    const maxT = Math.max(pad, window.innerHeight - mh - pad)
    setPos({
      left: Math.max(pad, Math.min(maxL, menu.clientX + 2)),
      top: Math.max(pad, Math.min(maxT, menu.clientY + 2)),
    })
  }, [menu, macroContext])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current?.contains(e.target as Node | null)) return
      onClose()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    const onResize = () => onClose()
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [menu, onClose])

  if (!menu) return null

  const atMaxPanes = paneCount >= MAX_SPLIT_PANES

  const run = (fn: () => void) => {
    onClose()
    fn()
  }

  const canOrientMacro = Boolean(macroContext && macroContext.canWrite && macroContext.unlockedCount > 0 && onOrientMacros)
  const canLockMacro = Boolean(macroContext && macroContext.canWrite && macroContext.targetInsts.length > 0 && onToggleLockMacros)
  const canResetMacro = Boolean(macroContext && macroContext.canWrite && macroContext.anyChanged && onResetMacros)
  const orientDisabledReason = !macroContext
    ? undefined
    : !macroContext.canWrite
      ? t('읽기 전용')
      : macroContext.unlockedCount === 0
        ? t('잠금됨')
        : undefined

  const content = (
    <div
      ref={menuRef}
      className="fp-ctx-menu"
      role="menu"
      aria-label={macroContext ? t('{{instName}} 매크로 편집 메뉴', { instName: macroContext.instName }) : t('Floorplan 창 분할 메뉴')}
      data-testid="floorplan-context-menu"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onContextMenu={e => e.preventDefault()}
    >
      {macroContext ? (
        <>
          <div className="fp-ctx-menu-head">
            <div className="fp-ctx-macro-title-row">
              <strong title={macroContext.instName}>{macroContext.instName}</strong>
              {macroContext.targetInsts.length > 1 && (
                <span className="fp-ctx-macro-badge">{t('{{count}}개 선택', { count: macroContext.targetInsts.length })}</span>
              )}
            </div>
            <span title={`${macroContext.master} · ${macroContext.orient} (${DEF_TO_ICC2[macroContext.orient]})`}>
              {MACRO_KIND_LABEL[macroContext.kind]} · {macroContext.orient} ({DEF_TO_ICC2[macroContext.orient]}) · {macroContext.master}
            </span>
          </div>

          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item"
            disabled={!canOrientMacro}
            title={orientDisabledReason ? `${orientDisabledReason}` : t('선택한 매크로를 시계 방향 90° 회전 (R)')}
            onClick={() => run(() => onOrientMacros?.(menu.paneId, macroContext.targetInsts, 'rotate_cw'))}
          >
            <RotateCw size={14} aria-hidden="true" />
            <span className="fp-ctx-item-label">{t('시계 방향 90° 회전')}</span>
            <span className="fp-ctx-item-hint">{orientDisabledReason ?? 'CW · R'}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item"
            disabled={!canOrientMacro}
            title={orientDisabledReason ? `${orientDisabledReason}` : t('선택한 매크로를 반시계 방향 90° 회전 (Shift+R)')}
            onClick={() => run(() => onOrientMacros?.(menu.paneId, macroContext.targetInsts, 'rotate_90'))}
          >
            <RotateCcw size={14} aria-hidden="true" />
            <span className="fp-ctx-item-label">{t('반시계 방향 90° 회전')}</span>
            <span className="fp-ctx-item-hint">{orientDisabledReason ?? 'CCW'}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item"
            disabled={!canOrientMacro}
            title={orientDisabledReason ? `${orientDisabledReason}` : t('선택한 매크로를 180° 회전')}
            onClick={() => run(() => onOrientMacros?.(menu.paneId, macroContext.targetInsts, 'rotate_180'))}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span className="fp-ctx-item-label">{t('180° 회전')}</span>
            <span className="fp-ctx-item-hint">{orientDisabledReason ?? 'R180'}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item"
            disabled={!canOrientMacro}
            title={orientDisabledReason ? `${orientDisabledReason}` : t('선택한 매크로를 좌우 반전 (DEF FN / ICC2 MY)')}
            onClick={() => run(() => onOrientMacros?.(menu.paneId, macroContext.targetInsts, 'flip_x'))}
          >
            <FlipHorizontal2 size={14} aria-hidden="true" />
            <span className="fp-ctx-item-label">{t('좌우 반전 (Flip X)')}</span>
            <span className="fp-ctx-item-hint">{orientDisabledReason ?? 'MY'}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item"
            disabled={!canOrientMacro}
            title={orientDisabledReason ? `${orientDisabledReason}` : t('선택한 매크로를 상하 반전 (DEF FS / ICC2 MX)')}
            onClick={() => run(() => onOrientMacros?.(menu.paneId, macroContext.targetInsts, 'flip_y'))}
          >
            <FlipVertical2 size={14} aria-hidden="true" />
            <span className="fp-ctx-item-label">{t('상하 반전 (Flip Y)')}</span>
            <span className="fp-ctx-item-hint">{orientDisabledReason ?? 'MX'}</span>
          </button>

          <div className="fp-ctx-orient-block" role="group" aria-label={t('방향 직접 선택')}>
            <div className="fp-ctx-section-label">{t('방향 직접 지정 (DEF / ICC2)')}</div>
            <div className="fp-ctx-orient-grid">
              {ALL_ORIENTS.map(ori => {
                const isCur = macroContext.sharedOrient === ori
                return (
                  <button
                    key={ori}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isCur}
                    className={`fp-ctx-orient-btn${isCur ? ' is-active' : ''}`}
                    disabled={!canOrientMacro}
                    title={`${ori} (${DEF_TO_ICC2[ori]})`}
                    onClick={() => run(() => onOrientMacros?.(menu.paneId, macroContext.targetInsts, 'set', ori))}
                  >
                    <strong>{ori}</strong>
                    <span>{DEF_TO_ICC2[ori]}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item"
            disabled={!canLockMacro}
            onClick={() => run(() => onToggleLockMacros?.(menu.paneId, macroContext.targetInsts))}
          >
            {macroContext.allLocked ? <Unlock size={14} aria-hidden="true" /> : <Lock size={14} aria-hidden="true" />}
            <span className="fp-ctx-item-label">{macroContext.allLocked ? t('위치 잠금 해제') : t('위치 잠금')}</span>
            <span className="fp-ctx-item-hint">{macroContext.allLocked ? 'LOCKED' : 'UNLOCKED'}</span>
          </button>

          {macroContext.anyChanged && (
            <button
              type="button"
              role="menuitem"
              className="fp-ctx-item"
              disabled={!canResetMacro}
              onClick={() => run(() => onResetMacros?.(menu.paneId, macroContext.targetInsts))}
            >
              <Undo2 size={14} aria-hidden="true" />
              <span className="fp-ctx-item-label">{t('원래 방향·위치로 복원')}</span>
              <span className="fp-ctx-item-hint">Reset</span>
            </button>
          )}

          {hasConnectivityPack && onSplitSchematic && (
            <button
              type="button"
              role="menuitem"
              className="fp-ctx-item"
              onClick={() => run(() => onSplitSchematic(menu.paneId, 'row', macroContext.instName))}
            >
              <CircuitBoard size={14} aria-hidden="true" />
              <span className="fp-ctx-item-label">{t('Schematic Trace로 연결 추적')}</span>
              <span className="fp-ctx-item-hint">Left | Sch</span>
            </button>
          )}

          <div className="fp-ctx-sep" role="separator" />
          <div className="fp-ctx-section-label">{menu.paneLabel}</div>
        </>
      ) : (
        <div className="fp-ctx-menu-head">
          <strong>{menu.paneLabel}</strong>
          {menu.contextSummary && <span title={menu.contextSummary}>{menu.contextSummary}</span>}
        </div>
      )}

      <button
        type="button"
        role="menuitem"
        className="fp-ctx-item"
        disabled={atMaxPanes}
        onClick={() => run(() => onSplit(menu.paneId, 'row'))}
      >
        <Columns2 size={14} aria-hidden="true" />
        <span className="fp-ctx-item-label">{t('좌우 분할')}</span>
        <span className="fp-ctx-item-hint">{atMaxPanes ? t('최대 {{count}}분할', { count: MAX_SPLIT_PANES }) : 'Left | Right'}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="fp-ctx-item"
        disabled={atMaxPanes}
        onClick={() => run(() => onSplit(menu.paneId, 'col'))}
      >
        <Rows2 size={14} aria-hidden="true" />
        <span className="fp-ctx-item-label">{t('상하 분할')}</span>
        <span className="fp-ctx-item-hint">{atMaxPanes ? t('최대 {{count}}분할', { count: MAX_SPLIT_PANES }) : 'Top / Bottom'}</span>
      </button>

      {hasCtsPack && onSplitCtsTree && (
        <>
          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item"
            disabled={atMaxPanes}
            onClick={() => run(() => onSplitCtsTree(menu.paneId, 'row'))}
          >
            <GitBranch size={14} aria-hidden="true" />
            <span className="fp-ctx-item-label">{t('좌우 분할로 CTS Tree 보기')}</span>
            <span className="fp-ctx-item-hint">Left | Tree</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item"
            disabled={atMaxPanes}
            onClick={() => run(() => onSplitCtsTree(menu.paneId, 'col'))}
          >
            <GitBranch size={14} aria-hidden="true" />
            <span className="fp-ctx-item-label">{t('상하 분할로 CTS Tree 보기')}</span>
            <span className="fp-ctx-item-hint">Top / Tree</span>
          </button>
        </>
      )}

      {hasConnectivityPack && onSplitSchematic && (
        <button
          type="button"
          role="menuitem"
          className="fp-ctx-item"
          onClick={() => run(() => onSplitSchematic(menu.paneId, 'row'))}
        >
          <CircuitBoard size={14} aria-hidden="true" />
          <span className="fp-ctx-item-label">{t('좌우 분할로 Schematic Trace 보기')}</span>
          <span className="fp-ctx-item-hint">Left | Sch</span>
        </button>
      )}

      {isSplit && onTogglePaneViewMode && (paneViewMode === 'cts_tree' || hasCtsPack) && (
        <button
          type="button"
          role="menuitem"
          className="fp-ctx-item"
          onClick={() => run(() => onTogglePaneViewMode(menu.paneId, paneViewMode === 'cts_tree' ? 'layout' : 'cts_tree'))}
        >
          {paneViewMode === 'cts_tree'
            ? <LayoutGrid size={14} aria-hidden="true" />
            : <GitBranch size={14} aria-hidden="true" />}
          <span className="fp-ctx-item-label">
            {paneViewMode === 'cts_tree' ? t('이 창을 도면으로 전환') : t('이 창을 CTS Tree로 전환')}
          </span>
        </button>
      )}

      {isSplit && onTogglePaneViewMode && (paneViewMode === 'schematic' || hasConnectivityPack) && (
        <button
          type="button"
          role="menuitem"
          className="fp-ctx-item"
          onClick={() => run(() => onTogglePaneViewMode(menu.paneId, paneViewMode === 'schematic' ? 'layout' : 'schematic'))}
        >
          {paneViewMode === 'schematic'
            ? <LayoutGrid size={14} aria-hidden="true" />
            : <CircuitBoard size={14} aria-hidden="true" />}
          <span className="fp-ctx-item-label">
            {paneViewMode === 'schematic' ? t('이 창을 도면으로 전환') : t('이 창을 Schematic Trace로 전환')}
          </span>
        </button>
      )}

      {isSplit && onTogglePaneViewMode && (
        <button
          type="button"
          role="menuitem"
          className="fp-ctx-item"
          onClick={() => run(() => onTogglePaneViewMode(menu.paneId, paneViewMode === 'top_bus' ? 'layout' : 'top_bus'))}
        >
          {paneViewMode === 'top_bus'
            ? <LayoutGrid size={14} aria-hidden="true" />
            : <Cable size={14} aria-hidden="true" />}
          <span className="fp-ctx-item-label">
            {paneViewMode === 'top_bus' ? t('이 창을 도면으로 전환') : t('이 창을 TOP Bus 뷰로 전환')}
          </span>
        </button>
      )}

      <div className="fp-ctx-sep" role="separator" />

      {isSplit && (
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={cameraSync}
          className={`fp-ctx-item${cameraSync ? ' is-active' : ''}`}
          onClick={() => run(onToggleCameraSync)}
        >
          {cameraSync ? <Unlink2 size={14} aria-hidden="true" /> : <Link2 size={14} aria-hidden="true" />}
          <span className="fp-ctx-item-label">{cameraSync ? t('줌·팬 동기화 끄기') : t('줌·팬 동기화 켜기')}</span>
          <span className="fp-ctx-item-hint">{cameraSync ? 'ON' : 'OFF'}</span>
        </button>
      )}

      <button
        type="button"
        role="menuitem"
        className="fp-ctx-item"
        onClick={() => run(() => onFitPane(menu.paneId))}
      >
        <Scan size={14} aria-hidden="true" />
        <span className="fp-ctx-item-label">{isSplit ? t('이 창 화면 맞춤') : t('화면 맞춤')}</span>
        <span className="fp-ctx-item-hint">F</span>
      </button>

      {isSplit && (
        <button
          type="button"
          role="menuitem"
          className="fp-ctx-item"
          onClick={() => run(onFitAllPanes)}
        >
          <Scan size={14} aria-hidden="true" />
          <span className="fp-ctx-item-label">{t('모든 분할 창 화면 맞춤')}</span>
        </button>
      )}

      {paneCount === 2 && onSwapPanes && (
        <button
          type="button"
          role="menuitem"
          className="fp-ctx-item"
          onClick={() => run(onSwapPanes)}
        >
          <ArrowLeftRight size={14} aria-hidden="true" />
          <span className="fp-ctx-item-label">{t('분할 창 위치 바꾸기')}</span>
        </button>
      )}

      {!isSplit && canAddWindowTab && onAddWindowTab && (
        <button
          type="button"
          role="menuitem"
          className="fp-ctx-item"
          onClick={() => run(onAddWindowTab)}
        >
          <Plus size={14} aria-hidden="true" />
          <span className="fp-ctx-item-label">{t('새 Window 탭 열기')}</span>
        </button>
      )}

      {isSplit && (
        <>
          <div className="fp-ctx-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item is-danger"
            onClick={() => run(() => onClosePane(menu.paneId))}
          >
            <X size={14} aria-hidden="true" />
            <span className="fp-ctx-item-label">{t('이 분할 창 닫기')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item"
            onClick={() => run(onUnsplitAll)}
          >
            <Square size={14} aria-hidden="true" />
            <span className="fp-ctx-item-label">{t('분할 해제 (단일 창으로)')}</span>
          </button>
        </>
      )}

      <div className="fp-ctx-menu-foot">
        {t('우클릭 드래그 = 영역 줌 (Innovus)')}
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
