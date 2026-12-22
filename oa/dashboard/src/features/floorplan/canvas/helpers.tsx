import type { ReactNode } from 'react'
import { orientedSize, type EffectiveMacroBox } from '../floorplanApi'
import type { CellPackStore } from '../cellPack'
import { DENSITY_MAP_META, type DensityMapMode } from '../densityMap'
import {
  bboxIntersectsRect,
  clipPolygonToRect,
  clipPolylineToRect,
  clipSegmentToRect,
  DASH_CLIP_THRESHOLD_PX,
  polylinePerimeter,
  svgPointsAttr,
  svgRectCorners,
  type SvgClipRect,
} from '../topCanvasHelpers'
import { MIN_ZOOM, PIN_MARKER_GLYPHS, type Box, type LayerKey } from './types'

export {
  DASH_CLIP_THRESHOLD_PX,
  polylinePerimeter,
  svgRectCorners,
  type SvgClipRect,
}

export function makeSvgClipRect(
  vbX: number,
  vbY: number,
  vbW: number,
  vbH: number,
  padUm: number,
): SvgClipRect {
  return {
    x0: vbX - padUm,
    y0: vbY - padUm,
    x1: vbX + vbW + padUm,
    y1: vbY + vbH + padUm,
  }
}

export function renderClippedDashedPolyline(opts: {
  keyPrefix: string
  svgPts: readonly [number, number][]
  closed: boolean
  clipRect: SvgClipRect
  dashArray: string
  dashPeriod: number
  strokeWidth: number
  stroke?: string
  strokeOpacity?: number
  className?: string
  strokeLinecap?: 'round' | 'butt' | 'square'
  strokeLinejoin?: 'round' | 'miter' | 'bevel'
}) {
  const segs = clipPolylineToRect(opts.svgPts, opts.closed, opts.clipRect)
  if (segs.length === 0) return null
  const { dashPeriod } = opts
  return segs.map((seg, i) => (
    <line
      key={`${opts.keyPrefix}-${i}`}
      x1={seg.x1}
      y1={seg.y1}
      x2={seg.x2}
      y2={seg.y2}
      className={opts.className}
      fill="none"
      stroke={opts.stroke}
      strokeOpacity={opts.strokeOpacity}
      strokeWidth={opts.strokeWidth}
      strokeDasharray={opts.dashArray}
      strokeDashoffset={dashPeriod > 0 ? -(seg.offsetDist % dashPeriod) : undefined}
      strokeLinecap={opts.strokeLinecap}
      strokeLinejoin={opts.strokeLinejoin}
      pointerEvents="none"
    />
  ))
}

export function renderClippedDashedSegment(opts: {
  key?: string | number
  x1: number
  y1: number
  x2: number
  y2: number
  clipRect?: SvgClipRect | null
  k: number
  dashArray?: string
  dashPeriod?: number
  strokeWidth: number
  stroke?: string
  strokeOpacity?: number
  className?: string
  strokeLinecap?: 'round' | 'butt' | 'square'
  pointerEvents?: 'none' | 'auto' | 'stroke' | 'all'
}) {
  const len = Math.hypot(opts.x2 - opts.x1, opts.y2 - opts.y1)
  const needsClip = Boolean(opts.dashArray && opts.clipRect && opts.k > 0 && len / opts.k > DASH_CLIP_THRESHOLD_PX)
  const clipped = needsClip && opts.clipRect
    ? clipSegmentToRect(opts.x1, opts.y1, opts.x2, opts.y2, opts.clipRect)
    : { x1: opts.x1, y1: opts.y1, x2: opts.x2, y2: opts.y2, startDist: 0 }
  if (!clipped) return null
  const period = opts.dashPeriod ?? 0
  return (
    <line
      key={opts.key}
      x1={clipped.x1}
      y1={clipped.y1}
      x2={clipped.x2}
      y2={clipped.y2}
      className={opts.className}
      stroke={opts.stroke}
      strokeOpacity={opts.strokeOpacity}
      strokeWidth={opts.strokeWidth}
      strokeDasharray={opts.dashArray}
      strokeDashoffset={opts.dashArray && clipped.startDist > 0 && period > 0 ? -(clipped.startDist % period) : undefined}
      strokeLinecap={opts.strokeLinecap}
      pointerEvents={opts.pointerEvents ?? 'none'}
    />
  )
}

export function renderClippedHatchPolygon(opts: {
  svgPts: readonly [number, number][]
  svgPointsStr: string
  svgBbox: SvgClipRect
  fillUrl: string
  vbW: number
  vbH: number
  clipRect: SvgClipRect
  className?: string
}) {
  const { svgBbox, clipRect } = opts
  if (!bboxIntersectsRect(svgBbox.x0, svgBbox.y0, svgBbox.x1, svgBbox.y1, clipRect)) return null
  if (svgBbox.x1 - svgBbox.x0 <= opts.vbW * 2 && svgBbox.y1 - svgBbox.y0 <= opts.vbH * 2) {
    return (
      <polygon
        points={opts.svgPointsStr}
        className={opts.className}
        fill={opts.fillUrl}
        stroke="none"
        pointerEvents="none"
      />
    )
  }
  const clipped = clipPolygonToRect(opts.svgPts, clipRect)
  if (clipped.length < 3) return null
  return (
    <polygon
      points={svgPointsAttr(clipped)}
      className={opts.className}
      fill={opts.fillUrl}
      stroke="none"
      pointerEvents="none"
    />
  )
}

export function renderClippedHatchRect(opts: {
  x: number
  y: number
  width: number
  height: number
  fillUrl: string
  vbW: number
  vbH: number
  clipRect: SvgClipRect
  className?: string
}) {
  const x0 = opts.x
  const y0 = opts.y
  const x1 = opts.x + opts.width
  const y1 = opts.y + opts.height
  const { clipRect } = opts
  if (!bboxIntersectsRect(x0, y0, x1, y1, clipRect)) return null
  if (opts.width <= opts.vbW * 2 && opts.height <= opts.vbH * 2) {
    return (
      <rect
        x={x0}
        y={y0}
        width={opts.width}
        height={opts.height}
        className={opts.className}
        fill={opts.fillUrl}
        stroke="none"
        pointerEvents="none"
      />
    )
  }
  const ix0 = Math.max(x0, clipRect.x0)
  const iy0 = Math.max(y0, clipRect.y0)
  const ix1 = Math.min(x1, clipRect.x1)
  const iy1 = Math.min(y1, clipRect.y1)
  if (ix1 <= ix0 || iy1 <= iy0) return null
  return (
    <rect
      x={ix0}
      y={iy0}
      width={ix1 - ix0}
      height={iy1 - iy0}
      className={opts.className}
      fill={opts.fillUrl}
      stroke="none"
      pointerEvents="none"
    />
  )
}

export function normalizeHierPath(raw: string, sep: string): string {
  const trimmed = raw.trim().replace(/\\/g, '')
  if (!trimmed) return ''
  const unified = sep === '/' ? trimmed.replace(/\./g, '/') : trimmed.replace(/\//g, sep)
  return unified.split(sep).filter(Boolean).join(sep)
}

export function matchControllerPath(candidate: string, ctrlPaths: string[], sep: string): boolean {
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

export function resolveControllerCellNodes(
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

export function niceStep(raw: number) {
  if (!(raw > 0)) return 1
  const p = 10 ** Math.floor(Math.log10(raw))
  const n = raw / p
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * p
}

export function formatLength(um: number) {
  if (um >= 1000) return `${Number((um / 1000).toPrecision(3))} mm`
  if (um > 0 && um < 0.1) return `${Number((um * 1000).toPrecision(3))} nm`
  return `${Number(um.toPrecision(3))} µm`
}

export function formatUm(v: number) {
  return Number.isInteger(v) ? String(v) : v.toFixed(2)
}

export function formatCellUm(v: number) {
  if (!Number.isFinite(v)) return '—'
  if (Math.abs(v) < 10) return Number(v.toFixed(3)).toString()
  return Number(v.toFixed(2)).toString()
}

export function formatArea(um2: number) {
  if (um2 >= 1_000_000) return `${(um2 / 1_000_000).toFixed(2)} mm²`
  if (um2 >= 1000) return `${(um2 / 1000).toFixed(1)}k µm²`
  return `${Math.round(um2)} µm²`
}

export function formatCellArea(um2: number) {
  if (!Number.isFinite(um2)) return '—'
  if (um2 < 1) return `${um2.toFixed(3)} µm²`
  if (um2 < 100) return `${um2.toFixed(2)} µm²`
  return formatArea(um2)
}

export function truncate(text: string, maxChars: number) {
  if (maxChars <= 1) return ''
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text
}

export function round2(v: number) {
  return Number(v.toFixed(2))
}

export function macroBox(m: EffectiveMacroBox): Box {
  const [ow, oh] = orientedSize(m.width, m.height, m.orient)
  const [hl, hb, hr, ht] = m.halo_um
  return { x0: m.llx, y0: m.lly, x1: m.llx + ow, y1: m.lly + oh, hl, hb, hr, ht }
}

export function scrollOffset(el: HTMLElement) {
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

export function resolvePinMarker(direction?: string) {
  const dir = String(direction || '').trim().toUpperCase()
  if (dir === 'INPUT' || dir === 'IN') return { dirClass: 'dir-input', ...PIN_MARKER_GLYPHS.input }
  if (dir === 'OUTPUT' || dir === 'OUT') return { dirClass: 'dir-output', ...PIN_MARKER_GLYPHS.output }
  if (dir === 'FEEDTHRU') return { dirClass: 'dir-feedthru', ...PIN_MARKER_GLYPHS.feedthru }
  return { dirClass: 'dir-inout', ...PIN_MARKER_GLYPHS.inout }
}

export type ResolvedPinMarker = ReturnType<typeof resolvePinMarker>

export function resolvePinMarkerScale(zoom: number): number {
  const safeZoom = Math.max(zoom, MIN_ZOOM)
  // Compact square markers when zoomed out (0.5x ≈ 6.5px, 1.0x ≈ 8px), ramping smoothly to full 13px at detail zoom (5.5x+).
  const t = Math.max(0, Math.log2(safeZoom / 0.6))
  return Math.min(1, Math.max(0.5, 0.5 + t * 0.155))
}

export function LayerSwatch({ layer }: { layer: LayerKey }) {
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

export function DensitySwatch({ mode }: { mode: DensityMapMode }) {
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

export function IconButton({ label, onClick, disabled, pressed, children }: { label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; children: ReactNode }) {
  return (
    <button type="button" className="fp-ibtn" title={label} aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  )
}

export function hexWithAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const a = Math.max(0, Math.min(255, Math.round(alpha * 255))).toString(16).padStart(2, '0')
  if (clean.length === 3) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${a}`
  }
  if (clean.length >= 6) return `#${clean.slice(0, 6)}${a}`
  return hex
}


export function clipRayToNodeBoundary(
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

export function distPointToBox(px: number, py: number, b: { x0: number; y0: number; x1: number; y1: number }): number {
  const dx = px < b.x0 ? b.x0 - px : px > b.x1 ? px - b.x1 : 0
  const dy = py < b.y0 ? b.y0 - py : py > b.y1 ? py - b.y1 : 0
  return Math.hypot(dx, dy)
}

/** Compute shortest unique trailing path suffix for each visible instance so pills stay compact on-core. */
export function computeShortLabels(paths: string[], sep = '/'): Map<string, string> {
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
