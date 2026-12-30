import {
  FlipHorizontal2,
  FlipVertical2,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scissors,
  Square,
  Trash2,
  Unlock,
} from 'lucide-react'
import {
  ALL_ORIENTS,
  DEF_TO_ICC2,
  type MacroOrientOp,
  type Orient,
} from '../floorplanApi'
import type { TopSubblockEntry } from '../topFloorplan'
import {
  localCornerToWorldCorner,
  type CornerKey,
} from '../topFloorplanPolygon'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export interface PolygonContextMenuState {
  x: number
  y: number
  instName: string
  kind: 'edge' | 'vertex' | 'block'
  edgeIndex?: number
  vertexIndex?: number
  clickLocalU?: number
  clickLocalV?: number
  isCollinear?: boolean
  canRemoveVertex?: boolean
  suggestedCorner?: CornerKey | null
  isPolygon: boolean
}

const CORNER_LABEL: Record<CornerKey, string> = {
  get nw() { return i18n.t('좌상(NW)') },
  get ne() { return i18n.t('우상(NE)') },
  get se() { return i18n.t('우하(SE)') },
  get sw() { return i18n.t('좌하(SW)') },
}

export interface TopCanvasContextMenuProps {
  contextMenu: PolygonContextMenuState | null
  subblocks: readonly TopSubblockEntry[]
  activeSelectionSet: ReadonlySet<string>
  onClose: () => void
  onOrientTargetBlocks: (targets: string[], op: MacroOrientOp, explicitOrient?: Orient) => void
  onToggleLockTargetBlocks: (targets: string[]) => void
  onInsertVertex: (sb: TopSubblockEntry, edgeIndex: number, clickU: number, clickV: number) => void
  onCarveCorner: (sb: TopSubblockEntry, corner: CornerKey) => void
  onRemoveVertex: (sb: TopSubblockEntry, vertexIndex: number) => void
  onResetRect: (sb: TopSubblockEntry) => void
}

export function TopCanvasContextMenu({
  contextMenu,
  subblocks,
  activeSelectionSet,
  onClose,
  onOrientTargetBlocks,
  onToggleLockTargetBlocks,
  onInsertVertex,
  onCarveCorner,
  onRemoveVertex,
  onResetRect,
}: TopCanvasContextMenuProps) {
  const { t } = useTranslation()
  if (!contextMenu) return null
  const targetSb = subblocks.find(s => s.inst_name === contextMenu.instName)
  if (!targetSb) return null

  const targetInsts =
    contextMenu.kind === 'block' && activeSelectionSet.has(targetSb.inst_name) && activeSelectionSet.size > 1
      ? Array.from(activeSelectionSet).filter(n => subblocks.some(s => s.inst_name === n))
      : [targetSb.inst_name]
  const targetBlocks = targetInsts
    .map(n => subblocks.find(s => s.inst_name === n))
    .filter((s): s is TopSubblockEntry => Boolean(s))
  const unlockedCount = targetBlocks.filter(s => !s.locked).length
  const allLocked = targetBlocks.length > 0 && targetBlocks.every(s => s.locked)
  const firstOri = targetBlocks[0]?.orient ?? targetSb.orient
  const sharedOrient = targetBlocks.every(s => s.orient === firstOri) ? firstOri : null
  const canOrientBlock = unlockedCount > 0

  return (
    <div
      className="fp-top-context-menu"
      role="menu"
      aria-label={contextMenu.kind === 'block' ? t('{{instName}} 방향·편집 메뉴', { instName: targetSb.inst_name }) : t('폴리곤 편집 메뉴')}
      data-testid="top-polygon-context-menu"
      style={{ left: contextMenu.x, top: contextMenu.y }}
      onClick={e => e.stopPropagation()}
      onContextMenu={e => e.preventDefault()}
    >
      <div className="fp-top-ctx-header">
        <strong title={targetSb.inst_name}>{targetSb.inst_name}</strong>
        <span>
          {contextMenu.kind === 'block'
            ? `${targetInsts.length > 1 ? `${t('{{count}}개 선택 ·', { count: targetInsts.length })} ` : ''}${targetSb.kind === 'macro' ? 'Macro' : 'Sub-block'} · ${targetSb.orient} (${DEF_TO_ICC2[targetSb.orient]})`
            : contextMenu.kind === 'edge'
              ? t('변 편집')
              : contextMenu.isCollinear
                ? t('분할 꼭짓점')
                : t('코너 꼭짓점')}
        </span>
      </div>
      {contextMenu.kind === 'block' && (
        <>
          <button
            type="button"
            role="menuitem"
            className="fp-top-ctx-item"
            disabled={!canOrientBlock}
            onClick={() => {
              onOrientTargetBlocks(targetInsts, 'rotate_cw')
              onClose()
            }}
          >
            <RotateCw size={13} />
            <span className="fp-top-ctx-label">{t('시계 방향 90° 회전')}</span>
            <span className="fp-top-ctx-hint">{canOrientBlock ? 'CW · R' : t('잠금됨')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="fp-top-ctx-item"
            disabled={!canOrientBlock}
            onClick={() => {
              onOrientTargetBlocks(targetInsts, 'rotate_90')
              onClose()
            }}
          >
            <RotateCcw size={13} />
            <span className="fp-top-ctx-label">{t('반시계 방향 90° 회전')}</span>
            <span className="fp-top-ctx-hint">{canOrientBlock ? 'CCW' : t('잠금됨')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="fp-top-ctx-item"
            disabled={!canOrientBlock}
            onClick={() => {
              onOrientTargetBlocks(targetInsts, 'rotate_180')
              onClose()
            }}
          >
            <RefreshCw size={13} />
            <span className="fp-top-ctx-label">{t('180° 회전')}</span>
            <span className="fp-top-ctx-hint">{canOrientBlock ? 'R180' : t('잠금됨')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="fp-top-ctx-item"
            disabled={!canOrientBlock}
            onClick={() => {
              onOrientTargetBlocks(targetInsts, 'flip_x')
              onClose()
            }}
          >
            <FlipHorizontal2 size={13} />
            <span className="fp-top-ctx-label">{t('좌우 반전 (Flip X)')}</span>
            <span className="fp-top-ctx-hint">{canOrientBlock ? 'MY' : t('잠금됨')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="fp-top-ctx-item"
            disabled={!canOrientBlock}
            onClick={() => {
              onOrientTargetBlocks(targetInsts, 'flip_y')
              onClose()
            }}
          >
            <FlipVertical2 size={13} />
            <span className="fp-top-ctx-label">{t('상하 반전 (Flip Y)')}</span>
            <span className="fp-top-ctx-hint">{canOrientBlock ? 'MX' : t('잠금됨')}</span>
          </button>
          <div className="fp-top-ctx-orient-grid" role="group" aria-label={t('방향 직접 선택')}>
            {ALL_ORIENTS.map(ori => {
              const isCur = sharedOrient === ori
              return (
                <button
                  key={ori}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isCur}
                  className={`fp-top-ctx-orient-btn${isCur ? ' is-active' : ''}`}
                  disabled={!canOrientBlock}
                  title={`${ori} (${DEF_TO_ICC2[ori]})`}
                  onClick={() => {
                    onOrientTargetBlocks(targetInsts, 'set', ori)
                    onClose()
                  }}
                >
                  <strong>{ori}</strong>
                  <span>{DEF_TO_ICC2[ori]}</span>
                </button>
              )
            })}
          </div>
          <div className="fp-top-ctx-sep" />
          <button
            type="button"
            role="menuitem"
            className="fp-top-ctx-item"
            onClick={() => {
              onToggleLockTargetBlocks(targetInsts)
              onClose()
            }}
          >
            {allLocked ? <Unlock size={13} /> : <Lock size={13} />}
            <span className="fp-top-ctx-label">{allLocked ? t('위치 잠금 해제') : t('위치 잠금')}</span>
            <span className="fp-top-ctx-hint">{allLocked ? 'LOCKED' : 'UNLOCKED'}</span>
          </button>
        </>
      )}
      {contextMenu.kind === 'edge' && contextMenu.edgeIndex !== undefined && (
        <>
          <button
            type="button"
            role="menuitem"
            className="fp-top-ctx-item"
            onClick={() => {
              onInsertVertex(
                targetSb,
                contextMenu.edgeIndex!,
                contextMenu.clickLocalU ?? 0,
                contextMenu.clickLocalV ?? 0,
              )
              onClose()
            }}
          >
            <Plus size={13} />
            <span>{t('여기에 꼭짓점 추가 (변 분할)')}</span>
          </button>
          {contextMenu.suggestedCorner && (
            <button
              type="button"
              role="menuitem"
              className="fp-top-ctx-item"
              onClick={() => {
                onCarveCorner(targetSb, contextMenu.suggestedCorner!)
                onClose()
              }}
            >
              <Scissors size={13} />
              <span>{t('{{roiCornerLabels}} 코너 L자 깎기', { roiCornerLabels: CORNER_LABEL[localCornerToWorldCorner(contextMenu.suggestedCorner, targetSb.orient)] })}</span>
            </button>
          )}
        </>
      )}
      {contextMenu.kind === 'vertex' && contextMenu.vertexIndex !== undefined && (
        <button
          type="button"
          role="menuitem"
          className="fp-top-ctx-item is-danger"
          disabled={!contextMenu.canRemoveVertex}
          title={contextMenu.canRemoveVertex ? t('선택한 꼭짓점을 제거하고 인접 변을 합칩니다') : t('사각형(4개 꼭짓점) 이하로는 제거할 수 없습니다')}
          onClick={() => {
            onRemoveVertex(targetSb, contextMenu.vertexIndex!)
            onClose()
          }}
        >
          <Trash2 size={13} />
          <span>{contextMenu.isCollinear ? t('분할 꼭짓점 제거') : t('꼭짓점 제거 (계단 합치기)')}</span>
        </button>
      )}
      {contextMenu.isPolygon && (
        <>
          <div className="fp-top-ctx-sep" />
          <button
            type="button"
            role="menuitem"
            className="fp-top-ctx-item"
            onClick={() => {
              onResetRect(targetSb)
              onClose()
            }}
          >
            <Square size={13} />
            <span>{t('직사각형으로 복원')}</span>
          </button>
        </>
      )}
    </div>
  )
}
