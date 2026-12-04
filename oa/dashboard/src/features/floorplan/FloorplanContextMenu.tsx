import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeftRight,
  Columns2,
  GitBranch,
  LayoutGrid,
  Link2,
  Plus,
  Rows2,
  Scan,
  Square,
  Unlink2,
  X,
} from 'lucide-react'
import { MAX_SPLIT_PANES, type SplitAxis } from './splitLayout'

export interface FloorplanContextMenuState {
  paneId: string
  paneLabel: string
  contextSummary?: string
  clientX: number
  clientY: number
  source: 'canvas' | 'tab' | 'header'
}

interface FloorplanContextMenuProps {
  menu: FloorplanContextMenuState | null
  paneCount: number
  isSplit: boolean
  cameraSync: boolean
  canAddWindowTab?: boolean
  hasCtsPack?: boolean
  paneViewMode?: 'layout' | 'cts_tree'
  onClose: () => void
  onSplit: (paneId: string, axis: SplitAxis) => void
  onSplitCtsTree?: (paneId: string, axis: SplitAxis) => void
  onTogglePaneViewMode?: (paneId: string, nextMode: 'layout' | 'cts_tree') => void
  onClosePane: (paneId: string) => void
  onUnsplitAll: () => void
  onSwapPanes?: () => void
  onToggleCameraSync: () => void
  onFitPane: (paneId: string) => void
  onFitAllPanes: () => void
  onAddWindowTab?: () => void
}

export function FloorplanContextMenu({
  menu,
  paneCount,
  isSplit,
  cameraSync,
  canAddWindowTab,
  hasCtsPack = false,
  paneViewMode = 'layout',
  onClose,
  onSplit,
  onSplitCtsTree,
  onTogglePaneViewMode,
  onClosePane,
  onUnsplitAll,
  onSwapPanes,
  onToggleCameraSync,
  onFitPane,
  onFitAllPanes,
  onAddWindowTab,
}: FloorplanContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>(() => ({
    left: menu?.clientX ?? 0,
    top: menu?.clientY ?? 0,
  }))

  useLayoutEffect(() => {
    if (!menu) return
    const pad = 10
    const el = menuRef.current
    const mw = el?.offsetWidth || 248
    const mh = el?.offsetHeight || 260
    const maxL = Math.max(pad, window.innerWidth - mw - pad)
    const maxT = Math.max(pad, window.innerHeight - mh - pad)
    setPos({
      left: Math.max(pad, Math.min(maxL, menu.clientX + 2)),
      top: Math.max(pad, Math.min(maxT, menu.clientY + 2)),
    })
  }, [menu])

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

  const content = (
    <div
      ref={menuRef}
      className="fp-ctx-menu"
      role="menu"
      aria-label="Floorplan 창 분할 메뉴"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onContextMenu={e => e.preventDefault()}
    >
      <div className="fp-ctx-menu-head">
        <strong>{menu.paneLabel}</strong>
        {menu.contextSummary && <span title={menu.contextSummary}>{menu.contextSummary}</span>}
      </div>

      <button
        type="button"
        role="menuitem"
        className="fp-ctx-item"
        disabled={atMaxPanes}
        onClick={() => run(() => onSplit(menu.paneId, 'row'))}
      >
        <Columns2 size={14} aria-hidden="true" />
        <span className="fp-ctx-item-label">좌우 분할</span>
        <span className="fp-ctx-item-hint">{atMaxPanes ? `최대 ${MAX_SPLIT_PANES}분할` : 'Left | Right'}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="fp-ctx-item"
        disabled={atMaxPanes}
        onClick={() => run(() => onSplit(menu.paneId, 'col'))}
      >
        <Rows2 size={14} aria-hidden="true" />
        <span className="fp-ctx-item-label">상하 분할</span>
        <span className="fp-ctx-item-hint">{atMaxPanes ? `최대 ${MAX_SPLIT_PANES}분할` : 'Top / Bottom'}</span>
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
            <span className="fp-ctx-item-label">좌우 분할로 CTS Tree 보기</span>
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
            <span className="fp-ctx-item-label">상하 분할로 CTS Tree 보기</span>
            <span className="fp-ctx-item-hint">Top / Tree</span>
          </button>
        </>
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
            {paneViewMode === 'cts_tree' ? '이 창을 도면으로 전환' : '이 창을 CTS Tree로 전환'}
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
          <span className="fp-ctx-item-label">{cameraSync ? '줌·팬 동기화 끄기' : '줌·팬 동기화 켜기'}</span>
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
        <span className="fp-ctx-item-label">{isSplit ? '이 창 화면 맞춤' : '화면 맞춤'}</span>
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
          <span className="fp-ctx-item-label">모든 분할 창 화면 맞춤</span>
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
          <span className="fp-ctx-item-label">분할 창 위치 바꾸기</span>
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
          <span className="fp-ctx-item-label">새 Window 탭 열기</span>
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
            <span className="fp-ctx-item-label">이 분할 창 닫기</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="fp-ctx-item"
            onClick={() => run(onUnsplitAll)}
          >
            <Square size={14} aria-hidden="true" />
            <span className="fp-ctx-item-label">분할 해제 (단일 창으로)</span>
          </button>
        </>
      )}

      <div className="fp-ctx-menu-foot">
        우클릭 드래그 = 영역 줌 (Innovus)
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
