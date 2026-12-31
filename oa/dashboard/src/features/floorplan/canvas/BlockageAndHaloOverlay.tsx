/**
 * Interactive Selection Overlay for the active Floorplan Blockage & Macro Halo Handles.
 *
 * Unselected placement blockages are rendered at the very bottom of the base `<svg className="fp-svg">`
 * (underneath Hard Macros and WebGL std-cells, with zero labels). This lightweight overlay mounts
 * ONLY when a blockage is actively selected, a new blockage is being drawn, or a single macro is
 * selected for 4-side Halo edge dragging.
 */

import { useState, type MouseEvent, type MutableRefObject } from 'react'
import { Copy, RotateCcw, ShieldBan, Trash2, X } from 'lucide-react'
import type { BoundResizeHandle } from '../boundCommands'
import {
  macroWorldPolygon,
  offsetPolygonHalo,
  orientedSize,
  type BlockageKind,
  type EditableBlockage,
  type EffectiveMacroBox,
} from '../floorplanApi'
import {
  BLOCKAGE_KIND_META,
  blockageBbox,
  isAxisAlignedBlockageRect,
  makeRectPoints,
} from './blockageModel'
import type { CanvasTool, DragState, LayerKey } from './types'
import {
  DASH_CLIP_THRESHOLD_PX,
  formatUm,
  makeSvgClipRect,
  polylinePerimeter,
  renderClippedDashedPolyline,
  svgRectCorners,
} from './helpers'
import { useTranslation } from 'react-i18next'

export interface BlockageTransformDraft {
  blockageId: string
  points: [number, number][]
}

export interface HaloResizeDraft {
  instName: string
  edge: 'left' | 'bottom' | 'right' | 'top'
  uniform: boolean
  halo_um: [number, number, number, number]
}

export interface BlockageAndHaloOverlayProps {
  layers: Record<LayerKey, boolean>
  ctsActive: boolean
  blockages: EditableBlockage[]
  selectedBlockageId: string | null
  blockageDrawKind: BlockageKind | null
  blockageDrawDraft: [number, number, number, number] | null
  blockageTransformDraft: BlockageTransformDraft | null
  selectedHaloMacro: EffectiveMacroBox | null
  haloResizeDraft: HaloResizeDraft | null
  isOffscreenCapture: boolean
  canWrite: boolean
  tool: CanvasTool
  boundDrawMode?: boolean
  cellSelectMode?: boolean
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  k: number
  px: (n: number) => number
  screen: (x: number, y: number) => string
  isDarkTheme: boolean
  spaceRef: MutableRefObject<boolean>
  onSelectBlockage: (id: string | null) => void
  clientToUm: (clientX: number, clientY: number) => [number, number]
  stopArrowPan: () => void
  setCanvasDrag: (next: DragState | null) => void
}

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

function blockagePalette(kind: BlockageKind, dark: boolean) {
  if (kind === 'blockage') {
    return {
      stroke: dark ? '#f87171' : '#dc2626',
      fill: dark ? 'rgba(248, 113, 113, 0.14)' : 'rgba(220, 38, 38, 0.10)',
    }
  }
  if (kind === 'partial_blockage') {
    return {
      stroke: dark ? '#a78bfa' : '#7c3aed',
      fill: dark ? 'rgba(167, 139, 250, 0.14)' : 'rgba(124, 58, 237, 0.10)',
    }
  }
  return {
    stroke: dark ? '#fbbf24' : '#d97706',
    fill: dark ? 'rgba(251, 191, 36, 0.14)' : 'rgba(217, 119, 6, 0.10)',
  }
}

export function BlockageAndHaloOverlay({
  layers,
  ctsActive,
  blockages,
  selectedBlockageId,
  blockageDrawKind,
  blockageDrawDraft,
  blockageTransformDraft,
  selectedHaloMacro,
  haloResizeDraft,
  isOffscreenCapture,
  canWrite,
  tool,
  boundDrawMode = false,
  cellSelectMode = false,
  vbX,
  vbY,
  vbW,
  vbH,
  k,
  px,
  screen,
  isDarkTheme,
  spaceRef,
  onSelectBlockage,
  clientToUm,
  stopArrowPan,
  setCanvasDrag,
}: BlockageAndHaloOverlayProps) {
  const { t } = useTranslation()
  const showHaloLayer = !ctsActive && (layers.halo || Boolean(blockageDrawKind) || Boolean(blockageDrawDraft))
  const selectedBlk = (!isOffscreenCapture && showHaloLayer && selectedBlockageId)
    ? blockages.find(b => b.id === selectedBlockageId) ?? null
    : null
  const showDrawDraft = !isOffscreenCapture && Boolean(blockageDrawDraft && blockageDrawKind)
  const showHaloHandles = !isOffscreenCapture && showHaloLayer && canWrite && Boolean(selectedHaloMacro) && (tool === 'inspect' || tool === 'sandbox') && !boundDrawMode && !blockageDrawKind && !cellSelectMode

  if (!selectedBlk && !showDrawDraft && !showHaloHandles) return null

  const allowSelect = !isOffscreenCapture && (tool === 'inspect' || tool === 'sandbox') && !boundDrawMode && !blockageDrawKind && !cellSelectMode
  const allowEdit = allowSelect && canWrite
  const clipRect = makeSvgClipRect(vbX, vbY, vbW, vbH, Math.max(k * 16, 2))

  return (
    <svg
      viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
      preserveAspectRatio="xMidYMid meet"
      className="fp-blockage-overlay"
      aria-label={t('선택된 Blockage 및 Halo 편집 오버레이')}
    >
      {/* 1. Active Selected Blockage: highlight outline + move hit area + 8 resize handles (no permanent text label) */}
      {selectedBlk && (() => {
        const blk = selectedBlk
        const pts = blockageTransformDraft && blockageTransformDraft.blockageId === blk.id
          ? blockageTransformDraft.points
          : blk.points
        if (pts.length < 3) return null
        const [bx0, by0, bx1, by1] = blockageBbox(pts)
        const pal = blockagePalette(blk.kind, isDarkTheme)
        const isRect = isAxisAlignedBlockageRect(pts)
        const dash = blk.kind === 'soft_blockage'
          ? `${px(5)} ${px(3)}`
          : blk.kind === 'partial_blockage'
            ? `${px(6)} ${px(2.5)} ${px(1.8)} ${px(2.5)}`
            : undefined
        const dashPeriod = blk.kind === 'soft_blockage' ? px(8) : blk.kind === 'partial_blockage' ? px(12.8) : 0
        const svgPts = pts.map(([x, y]) => [x, -y] as [number, number])
        const ptsStr = svgPts.map(([x, y]) => `${x},${y}`).join(' ')
        const clipBlkDash = Boolean(dash && polylinePerimeter(svgPts, true) / k > DASH_CLIP_THRESHOLD_PX)

        const handles: { h: BoundResizeHandle; x: number; y: number }[] = (allowEdit && isRect)
          ? [
              { h: 'nw', x: bx0, y: by1 },
              { h: 'n', x: (bx0 + bx1) * 0.5, y: by1 },
              { h: 'ne', x: bx1, y: by1 },
              { h: 'e', x: bx1, y: (by0 + by1) * 0.5 },
              { h: 'se', x: bx1, y: by0 },
              { h: 's', x: (bx0 + bx1) * 0.5, y: by0 },
              { h: 'sw', x: bx0, y: by0 },
              { h: 'w', x: bx0, y: (by0 + by1) * 0.5 },
            ]
          : []

        const onBodyMouseDown = (e: MouseEvent<SVGPolygonElement>) => {
          if (e.button !== 0 || spaceRef.current || !allowSelect) return
          e.stopPropagation()
          onSelectBlockage(blk.id)
          if (!allowEdit) return
          stopArrowPan()
          const [sx, sy] = clientToUm(e.clientX, e.clientY)
          setCanvasDrag({
            kind: 'blockage-move',
            blockageId: blk.id,
            startUmX: sx,
            startUmY: sy,
            origPoints: blk.points.map(([x, y]) => [x, y] as [number, number]),
            moved: false,
          })
        }

        const onHandleMouseDown = (e: MouseEvent<SVGRectElement>, handle: BoundResizeHandle) => {
          if (e.button !== 0 || spaceRef.current || !allowEdit) return
          e.stopPropagation()
          onSelectBlockage(blk.id)
          stopArrowPan()
          setCanvasDrag({
            kind: 'blockage-resize',
            blockageId: blk.id,
            handle,
            origBbox: blockageBbox(blk.points),
            moved: false,
          })
        }

        return (
          <g key={blk.id} className="fp-edit-blockage is-selected">
            <polygon
              points={ptsStr}
              fill={pal.fill}
              stroke={clipBlkDash ? 'none' : pal.stroke}
              strokeWidth={clipBlkDash ? undefined : px(2.2)}
              strokeDasharray={clipBlkDash ? undefined : dash}
              strokeLinejoin="miter"
              style={allowSelect ? { pointerEvents: 'auto', cursor: allowEdit ? 'move' : 'pointer' } : { pointerEvents: 'none' }}
              onMouseDown={onBodyMouseDown}
            />
            {clipBlkDash && renderClippedDashedPolyline({
              keyPrefix: `sel-blk-${blk.id}`,
              svgPts,
              closed: true,
              clipRect,
              stroke: pal.stroke,
              strokeWidth: px(2.2),
              dashArray: dash!,
              dashPeriod,
              strokeLinejoin: 'miter',
            })}

            {/* Compact dimension readout while selected */}
            <g transform={screen((bx0 + bx1) * 0.5, -by0)} pointerEvents="none">
              <rect
                x={-48}
                y={5}
                width={96}
                height={16}
                rx={3.5}
                fill={isDarkTheme ? 'rgba(15, 23, 42, 0.92)' : 'rgba(15, 23, 42, 0.86)'}
              />
              <text
                x={0}
                y={16}
                textAnchor="middle"
                fontSize={9.5}
                fontWeight={600}
                fontFamily="var(--font-mono)"
                fill="#ffffff"
              >
                {formatUm(bx1 - bx0)}×{formatUm(by1 - by0)}µm
              </text>
            </g>

            {/* 8 Resize handles */}
            {handles.map(({ h, x, y }) => (
              <g key={h} transform={screen(x, -y)}>
                <rect
                  x={-4.5}
                  y={-4.5}
                  width={9}
                  height={9}
                  rx={1.5}
                  fill={isDarkTheme ? '#0f172a' : '#ffffff'}
                  stroke={pal.stroke}
                  strokeWidth={1.8}
                  style={{ pointerEvents: 'auto', cursor: HANDLE_CURSORS[h] }}
                  onMouseDown={e => onHandleMouseDown(e, h)}
                />
              </g>
            ))}
          </g>
        )
      })()}

      {/* 2. Live Draft Rectangle when Drawing a New Blockage */}
      {blockageDrawDraft && blockageDrawKind && (() => {
        const [x0, y0, x1, y1] = blockageDrawDraft
        const lx = Math.min(x0, x1)
        const rx = Math.max(x0, x1)
        const by = Math.min(y0, y1)
        const ty = Math.max(y0, y1)
        const pal = blockagePalette(blockageDrawKind, isDarkTheme)
        const draftW = Math.max(0.1, rx - lx)
        const draftH = Math.max(0.1, ty - by)
        const clipDraftDash = (2 * (draftW + draftH)) / k > DASH_CLIP_THRESHOLD_PX
        return (
          <g pointerEvents="none">
            <rect
              x={lx}
              y={-ty}
              width={draftW}
              height={draftH}
              fill={pal.fill}
              stroke={clipDraftDash ? 'none' : pal.stroke}
              strokeWidth={clipDraftDash ? undefined : px(2)}
              strokeDasharray={clipDraftDash ? undefined : `${px(5)} ${px(3)}`}
            />
            {clipDraftDash && renderClippedDashedPolyline({
              keyPrefix: 'blk-draw-draft',
              svgPts: svgRectCorners(lx, -ty, lx + draftW, -ty + draftH),
              closed: true,
              clipRect,
              stroke: pal.stroke,
              strokeWidth: px(2),
              dashArray: `${px(5)} ${px(3)}`,
              dashPeriod: px(8),
            })}
            <g transform={screen((lx + rx) * 0.5, -ty)}>
              <rect x={-56} y={-22} width={112} height={17} rx={4} fill={pal.stroke} />
              <text x={0} y={-10.5} textAnchor="middle" fontSize={10} fontWeight={700} fill="#ffffff" fontFamily="var(--font-mono)">
                {BLOCKAGE_KIND_META[blockageDrawKind].shortLabel} {formatUm(rx - lx)}×{formatUm(ty - by)}µm
              </text>
            </g>
          </g>
        )
      })()}

      {/* 3. Selected Macro Interactive Halo Edge Resize Handles (drag outward to add/expand, inward to shrink/delete) */}
      {showHaloHandles && selectedHaloMacro && (() => {
        const m = selectedHaloMacro
        const [ow, oh] = orientedSize(m.width, m.height, m.orient)
        const activeHalo = haloResizeDraft && haloResizeDraft.instName === m.inst_name
          ? haloResizeDraft.halo_um
          : m.halo_um
        const [hl, hb, hr, ht] = activeHalo
        const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
        const worldPoly = isPoly ? macroWorldPolygon(m) : null
        const mx0 = m.llx
        const my0 = m.lly
        const mx1 = m.llx + ow
        const my1 = m.lly + oh
        const hx0 = mx0 - hl
        const hy0 = my0 - hb
        const hx1 = mx1 + hr
        const hy1 = my1 + ht
        const haloColor = isDarkTheme ? '#38bdf8' : '#0284c7'
        const hasHalo = hl > 0 || hb > 0 || hr > 0 || ht > 0
        const haloSvgPts = isPoly && worldPoly && hasHalo
          ? offsetPolygonHalo(worldPoly, activeHalo).map(([x, y]) => [x, -y] as [number, number])
          : null
        const polyStr = haloSvgPts ? haloSvgPts.map(([x, y]) => `${x},${y}`).join(' ') : ''
        const haloW = Math.max(0.1, hx1 - hx0)
        const haloH = Math.max(0.1, hy1 - hy0)
        const haloPerim = hasHalo
          ? (haloSvgPts ? polylinePerimeter(haloSvgPts, true) : 2 * (haloW + haloH))
          : 0
        const clipHaloDash = hasHalo && haloPerim / k > DASH_CLIP_THRESHOLD_PX

        const edges: { edge: 'left' | 'bottom' | 'right' | 'top'; x: number; y: number; val: number; cursor: string; label: string }[] = [
          { edge: 'left', x: hx0, y: (hy0 + hy1) * 0.5, val: hl, cursor: 'ew-resize', label: 'L' },
          { edge: 'right', x: hx1, y: (hy0 + hy1) * 0.5, val: hr, cursor: 'ew-resize', label: 'R' },
          { edge: 'top', x: (hx0 + hx1) * 0.5, y: hy1, val: ht, cursor: 'ns-resize', label: 'T' },
          { edge: 'bottom', x: (hx0 + hx1) * 0.5, y: hy0, val: hb, cursor: 'ns-resize', label: 'B' },
        ]

        const macroMinPx = Math.min((mx1 - mx0) / Math.max(k, 1e-6), (my1 - my0) / Math.max(k, 1e-6))
        const showHaloHandles = macroMinPx >= 34 || haloResizeDraft?.instName === m.inst_name

        return (
          <g className="fp-halo-edit-group" data-halo-macro-inst={m.inst_name}>
            {hasHalo && (
              clipHaloDash ? (
                renderClippedDashedPolyline({
                  keyPrefix: `sel-halo-${m.inst_name}`,
                  svgPts: isPoly && haloSvgPts ? haloSvgPts : svgRectCorners(hx0, -hy1, hx0 + haloW, -hy1 + haloH),
                  closed: true,
                  clipRect,
                  stroke: haloColor,
                  strokeWidth: px(1.8),
                  dashArray: `${px(4)} ${px(2.5)}`,
                  dashPeriod: px(6.5),
                })
              ) : isPoly && polyStr ? (
                <polygon
                  points={polyStr}
                  fill="none"
                  stroke={haloColor}
                  strokeWidth={px(1.8)}
                  strokeDasharray={`${px(4)} ${px(2.5)}`}
                  pointerEvents="none"
                />
              ) : (
                <rect
                  x={hx0}
                  y={-hy1}
                  width={haloW}
                  height={haloH}
                  fill="none"
                  stroke={haloColor}
                  strokeWidth={px(1.8)}
                  strokeDasharray={`${px(4)} ${px(2.5)}`}
                  pointerEvents="none"
                />
              )
            )}

            {showHaloHandles && edges.map(({ edge, x, y, val, cursor, label }) => {
              const isHoriz = edge === 'top' || edge === 'bottom'
              const isActiveEdge = haloResizeDraft?.instName === m.inst_name && (haloResizeDraft.edge === edge || haloResizeDraft.uniform)
              return (
                <g key={edge} transform={screen(x, -y)}>
                  <rect
                    x={isHoriz ? -11 : -4.5}
                    y={isHoriz ? -4.5 : -11}
                    width={isHoriz ? 22 : 9}
                    height={isHoriz ? 9 : 22}
                    rx={3}
                    fill={isActiveEdge ? haloColor : (isDarkTheme ? '#0f172a' : '#ffffff')}
                    stroke={haloColor}
                    strokeWidth={1.8}
                    style={{ pointerEvents: 'auto', cursor }}
                    onMouseDown={e => {
                      if (e.button !== 0 || spaceRef.current) return
                      e.stopPropagation()
                      stopArrowPan()
                      const [sx, sy] = clientToUm(e.clientX, e.clientY)
                      setCanvasDrag({
                        kind: 'halo-resize',
                        instName: m.inst_name,
                        edge,
                        startUmX: sx,
                        startUmY: sy,
                        origHalo: [...m.halo_um] as [number, number, number, number],
                        macroBbox: [mx0, my0, mx1, my1],
                        moved: false,
                      })
                    }}
                  >
                    <title>{t('Halo {{label}} ({{val}} µm) — 드래그하여 조절 · Shift+드래그 시 4면 동시 조절', { label, val: val.toFixed(1) })}</title>
                  </rect>
                </g>
              )
            })}

            {haloResizeDraft && haloResizeDraft.instName === m.inst_name && (() => {
              const txt = haloResizeDraft.uniform
                ? t('Halo 전체: {{haloUm}} µm', { haloUm: haloResizeDraft.halo_um[0].toFixed(1) })
                : `Halo L:${hl.toFixed(1)} B:${hb.toFixed(1)} R:${hr.toFixed(1)} T:${ht.toFixed(1)} µm`
              const pw = Math.max(118, txt.length * 6.4 + 14)
              return (
                <g transform={screen((hx0 + hx1) * 0.5, -hy1)} pointerEvents="none">
                  <rect x={-pw * 0.5} y={-24} width={pw} height={18} rx={4} fill={haloColor} />
                  <text x={0} y={-12} textAnchor="middle" fontSize={10} fontWeight={700} fill="#ffffff" fontFamily="var(--font-mono)">
                    {txt}
                  </text>
                </g>
              )
            })()}
          </g>
        )
      })()}
    </svg>
  )
}

export interface BlockageSelectionBarProps {
  blockage: EditableBlockage
  canWrite: boolean
  onUpdate: (next: EditableBlockage) => void
  onDuplicate: (blk: EditableBlockage) => void
  onResetDef?: (sourceKey: string) => void
  onDelete: (blk: EditableBlockage) => void
  onClose: () => void
  topOffset?: number
}

export function BlockageSelectionBar({
  blockage,
  canWrite,
  onUpdate,
  onDuplicate,
  onResetDef,
  onDelete,
  onClose,
  topOffset = 0,
}: BlockageSelectionBarProps) {
  const { t } = useTranslation()
  const [bx0, by0, bx1, by1] = blockageBbox(blockage.points)
  const isRect = isAxisAlignedBlockageRect(blockage.points)
  const [nameDraft, setNameDraft] = useState(blockage.name)
  const [prevId, setPrevId] = useState(blockage.id)
  if (prevId !== blockage.id) {
    setPrevId(blockage.id)
    setNameDraft(blockage.name)
  }

  function updateCoord(idx: 0 | 1 | 2 | 3, raw: string) {
    const v = Number(raw)
    if (!Number.isFinite(v)) return
    const nextBox: [number, number, number, number] = [bx0, by0, bx1, by1]
    nextBox[idx] = v
    if (nextBox[2] - nextBox[0] < 2 || nextBox[3] - nextBox[1] < 2) return
    onUpdate({
      ...blockage,
      points: makeRectPoints(nextBox[0], nextBox[1], nextBox[2], nextBox[3]),
    })
  }

  return (
    <div
      className="fp-blk-edit-bar"
      style={topOffset > 0 ? { top: 10 + topOffset } : undefined}
      role="region"
      aria-label={t('선택된 Blockage 편집 도구')}
      onMouseDown={e => e.stopPropagation()}
    >
      <div className="fp-blk-edit-row">
        <span className={`fp-blk-kind-pill is-${blockage.kind}`}>
          <ShieldBan size={11} aria-hidden="true" />
          {BLOCKAGE_KIND_META[blockage.kind].shortLabel}
        </span>

        <input
          type="text"
          className="fp-blk-name-input"
          aria-label={t('Blockage 이름')}
          disabled={!canWrite}
          value={nameDraft}
          onChange={e => setNameDraft(e.target.value)}
          onBlur={() => {
            const trimmed = nameDraft.trim()
            if (trimmed && trimmed !== blockage.name) {
              onUpdate({ ...blockage, name: trimmed })
            } else {
              setNameDraft(blockage.name)
            }
          }}
          onKeyDown={e => {
            if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur()
          }}
        />

        <div className="fp-seg is-small" role="group" aria-label={t('Blockage 종류')}>
          {(['soft_blockage', 'blockage', 'partial_blockage'] as const).map(k => (
            <button
              key={k}
              type="button"
              disabled={!canWrite}
              aria-pressed={blockage.kind === k}
              title={BLOCKAGE_KIND_META[k].description}
              onClick={() => onUpdate({
                ...blockage,
                kind: k,
                max_density_pct: k === 'partial_blockage' ? (blockage.max_density_pct ?? 50) : null,
              })}
            >
              {k === 'soft_blockage' ? 'Soft' : k === 'blockage' ? 'Hard' : 'Partial'}
            </button>
          ))}
        </div>

        {blockage.kind === 'partial_blockage' && (
          <label className="fp-blk-num-field" title={t('최대 셀 밀도 (%)')}>
            <span>{t('밀도')}</span>
            <input
              type="number"
              min={1}
              max={99}
              step={5}
              disabled={!canWrite}
              value={Math.round(blockage.max_density_pct ?? 50)}
              onChange={e => {
                const v = Math.max(1, Math.min(99, Math.round(Number(e.target.value) || 50)))
                onUpdate({ ...blockage, max_density_pct: v })
              }}
            />
            <em>%</em>
          </label>
        )}

        {isRect && canWrite && (
          <div className="fp-blk-coords" aria-label={t('Blockage 좌표')}>
            <label className="fp-blk-num-field">
              <span>X0</span>
              <input type="number" step={1} value={Number(bx0.toFixed(1))} onChange={e => updateCoord(0, e.target.value)} />
            </label>
            <label className="fp-blk-num-field">
              <span>Y0</span>
              <input type="number" step={1} value={Number(by0.toFixed(1))} onChange={e => updateCoord(1, e.target.value)} />
            </label>
            <label className="fp-blk-num-field">
              <span>X1</span>
              <input type="number" step={1} value={Number(bx1.toFixed(1))} onChange={e => updateCoord(2, e.target.value)} />
            </label>
            <label className="fp-blk-num-field">
              <span>Y1</span>
              <input type="number" step={1} value={Number(by1.toFixed(1))} onChange={e => updateCoord(3, e.target.value)} />
            </label>
          </div>
        )}

        <div className="fp-blk-edit-actions">
          {canWrite && (
            <button
              type="button"
              className="fp-cell-bar-btn"
              title={t('Blockage 복제')}
              onClick={() => onDuplicate(blockage)}
            >
              <Copy size={11} aria-hidden="true" />
              <span>{t('복제')}</span>
            </button>
          )}
          {canWrite && blockage.source_key && blockage.modified && onResetDef && (
            <button
              type="button"
              className="fp-cell-bar-btn"
              title={t('DEF 원본 Blockage로 되돌리기')}
              onClick={() => onResetDef(blockage.source_key!)}
            >
              <RotateCcw size={11} aria-hidden="true" />
              <span>{t('원복')}</span>
            </button>
          )}
          {canWrite && (
            <button
              type="button"
              className="fp-cell-bar-btn is-danger"
              title={t('Blockage 삭제 (Delete)')}
              aria-label={t('Blockage 삭제')}
              onClick={() => onDelete(blockage)}
            >
              <Trash2 size={11} aria-hidden="true" />
              <span>{t('삭제')}</span>
            </button>
          )}
          <button
            type="button"
            className="fp-cell-bar-icon-btn"
            title={t('선택 해제 (Esc)')}
            aria-label={t('Blockage 선택 해제')}
            onClick={onClose}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  )
}
