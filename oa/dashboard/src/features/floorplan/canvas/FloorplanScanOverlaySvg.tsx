import { memo, useEffect, useMemo, useState } from 'react'
import {
  SCAN_CHAIN_PALETTE,
  SCAN_ELEMENT_META,
  SCAN_NODE_FLAG_CROSS_MACRO,
  SCAN_NODE_FLAG_LONG_HOP,
  type DecodedScanChainPolyline,
  type OccClusterEntry,
  type ScanElementEntry,
  type ScanLongHopEntry,
  type ScanPackStore,
  type ScanViewState,
} from '../scanPack'
import {
  DASH_CLIP_THRESHOLD_PX,
  renderClippedDashedPolyline,
  renderClippedDashedSegment,
  svgRectCorners,
  type SvgClipRect,
} from './helpers'
import { useTranslation } from 'react-i18next'

export interface FloorplanScanOverlaySvgProps {
  scanPackStore: ScanPackStore
  scanView: ScanViewState
  isDarkTheme: boolean
  k?: number
  px: (screenPx: number) => number
  screen: (x: number, y: number) => string
  clipRect?: SvgClipRect
  onSelectCluster?: (cluster: OccClusterEntry) => void
  onSelectElement?: (el: ScanElementEntry) => void
  onSelectHop?: (hop: ScanLongHopEntry) => void
}

const MAX_AUTO_POLYLINE_CHAINS = 12

export const FloorplanScanOverlaySvg = memo(function FloorplanScanOverlaySvg({
  scanPackStore,
  scanView,
  isDarkTheme,
  k,
  px,
  screen,
  clipRect,
  onSelectCluster,
  onSelectElement,
  onSelectHop,
}: FloorplanScanOverlaySvgProps) {
  const { t } = useTranslation()
  const [polyTick, setPolyTick] = useState(0)

  const occResult = useMemo(
    () => scanPackStore.getOccAnalysis(scanView.occClusterThresholdUm),
    [scanPackStore, scanView.occClusterThresholdUm],
  )

  const targetChainIds = useMemo(() => {
    if (!scanView.enabled || !scanView.showChains) return [] as number[]
    if (scanView.selectedChainIds.length > 0) return scanView.selectedChainIds.slice(0, 64)
    const filtered = scanPackStore.index.chains.filter(c => {
      if (scanView.partition && (c.partition || 'default') !== scanView.partition) return false
      if (scanView.showCrossMacroOnly && c.cross_macro_hop_count <= 0) return false
      return c.part_no !== null && c.length > 0
    })
    return filtered
      .slice()
      .sort((a, b) => (b.cross_macro_hop_count - a.cross_macro_hop_count) || (b.total_wl_um - a.total_wl_um))
      .slice(0, MAX_AUTO_POLYLINE_CHAINS)
      .map(c => c.id)
  }, [scanPackStore, scanView.enabled, scanView.showChains, scanView.selectedChainIds, scanView.partition, scanView.showCrossMacroOnly])

  useEffect(() => {
    if (!scanView.enabled || !scanView.showChains || targetChainIds.length === 0) return
    const missing = targetChainIds.filter(id => !scanPackStore.getPolyline(id))
    if (missing.length === 0) return
    const ctrl = new AbortController()
    void scanPackStore.preloadChainPolylines(missing, ctrl.signal).then(loaded => {
      if (!ctrl.signal.aborted && loaded.size > 0) setPolyTick(t => t + 1)
    })
    return () => ctrl.abort()
  }, [scanPackStore, scanView.enabled, scanView.showChains, targetChainIds])

  const loadedPolylines = useMemo(() => {
    void polyTick
    const out: { chainId: number; color: string; poly: DecodedScanChainPolyline }[] = []
    targetChainIds.forEach((cid, idx) => {
      const p = scanPackStore.getPolyline(cid)
      if (p && p.xs.length >= 2) {
        out.push({ chainId: cid, color: SCAN_CHAIN_PALETTE[idx % SCAN_CHAIN_PALETTE.length], poly: p })
      }
    })
    return out
  }, [scanPackStore, targetChainIds, polyTick])

  const visibleLongHops = useMemo(() => {
    if (!scanView.enabled || !scanView.showLongHops) return [] as ScanLongHopEntry[]
    const selSet = scanView.selectedChainIds.length > 0 ? new Set(scanView.selectedChainIds) : null
    return scanPackStore.index.long_hops
      .filter(h => {
        if (scanView.showCrossMacroOnly && !h.crosses_macro) return false
        if (selSet && !selSet.has(h.chain_id)) return false
        if (scanView.partition) {
          const ch = scanPackStore.chainById.get(h.chain_id)
          if (ch && (ch.partition || 'default') !== scanView.partition) return false
        }
        return true
      })
      .slice(0, 120)
  }, [scanPackStore, scanView.enabled, scanView.showLongHops, scanView.showCrossMacroOnly, scanView.selectedChainIds, scanView.partition])

  const visibleDftElements = useMemo(() => {
    if (!scanView.enabled || !scanView.showDftElements) return [] as ScanElementEntry[]
    const ek = scanView.elementKind
    if (ek === 'occ') return []
    return scanPackStore.index.dft_elements.filter(el => {
      if (ek === 'all') return true
      if (ek === 'edt') return el.kind === 'edt' || el.kind === 'edt_decomp' || el.kind === 'edt_comp'
      return el.kind === ek
    })
  }, [scanPackStore, scanView.enabled, scanView.showDftElements, scanView.elementKind])

  if (!scanView.enabled) return null

  const effK = k ?? px(1)
  const haloStroke = isDarkTheme ? 'rgba(15, 23, 42, 0.9)' : 'rgba(255, 255, 255, 0.92)'
  const labelBg = isDarkTheme ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.92)'
  const labelInk = isDarkTheme ? '#f8fafc' : '#0f172a'

  return (
    <g className="fp-scan-overlay-layer" aria-label="Floorplan Scan / DFT Review Overlay">
      {/* 1. Scan Chain Polylines */}
      {scanView.showChains && loadedPolylines.map(({ chainId, color, poly }) => {
        const pts: string[] = []
        for (let i = 0; i < poly.xs.length; i++) {
          pts.push(`${poly.xs[i].toFixed(1)},${(-poly.ys[i]).toFixed(1)}`)
        }
        const abnormalSegs: { x0: number; y0: number; x1: number; y1: number; cross: boolean; key: string }[] = []
        for (let i = 0; i < poly.xs.length - 1; i++) {
          const fl = poly.flags[i]
          const isCross = (fl & SCAN_NODE_FLAG_CROSS_MACRO) !== 0
          const isLong = (fl & SCAN_NODE_FLAG_LONG_HOP) !== 0
          if (isCross || isLong) {
            abnormalSegs.push({
              x0: poly.xs[i],
              y0: -poly.ys[i],
              x1: poly.xs[i + 1],
              y1: -poly.ys[i + 1],
              cross: isCross,
              key: `${chainId}-${i}`,
            })
          }
        }
        return (
          <g key={`scan-poly-${chainId}`} pointerEvents="none">
            {!scanView.showCrossMacroOnly && (
              <polyline
                points={pts.join(' ')}
                fill="none"
                stroke={color}
                strokeWidth={px(1.35)}
                strokeOpacity={0.68}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}
            {abnormalSegs.map(s =>
              renderClippedDashedSegment({
                key: s.key,
                x1: s.x0,
                y1: s.y0,
                x2: s.x1,
                y2: s.y1,
                clipRect,
                k: effK,
                stroke: s.cross ? '#ef4444' : '#f59e0b',
                strokeWidth: px(s.cross ? 2.4 : 1.9),
                dashArray: s.cross ? `${px(5)} ${px(3)}` : undefined,
                dashPeriod: s.cross ? px(8) : 0,
                strokeOpacity: 0.92,
              }),
            )}
            {/* Chain start / stop markers */}
            <circle cx={poly.xs[0]} cy={-poly.ys[0]} r={px(3.2)} fill="#22c55e" stroke={haloStroke} strokeWidth={px(1.1)} />
            <rect
              x={poly.xs[poly.xs.length - 1] - px(3)}
              y={-poly.ys[poly.ys.length - 1] - px(3)}
              width={px(6)}
              height={px(6)}
              fill="#ef4444"
              stroke={haloStroke}
              strokeWidth={px(1.1)}
            />
          </g>
        )
      })}

      {/* 2. Standalone Long / Cross-Macro Hop Highlights (visible even before polylines load) */}
      {scanView.showLongHops && visibleLongHops.map(hop => {
        const isHi =
          scanView.highlightedHop?.chainId === hop.chain_id &&
          scanView.highlightedHop?.hopIndex === hop.hop_index
        const stroke = hop.crosses_macro ? '#ef4444' : '#f59e0b'
        return (
          <g
            key={`scan-hop-${hop.chain_id}-${hop.hop_index}`}
            style={{ cursor: 'pointer' }}
            onClick={ev => {
              ev.stopPropagation()
              onSelectHop?.(hop)
            }}
          >
            <title>
              {`${hop.chain_name} hop #${hop.hop_index} · ${hop.manhattan_um.toFixed(1)}μm${hop.crosses_macro ? ` ${t('· Macro 횡단({{crossedMacroName}})', { crossedMacroName: hop.crossed_macro_name || '' })}` : ''}`}
            </title>
            {isHi && (
              <line
                x1={hop.x0_um}
                y1={-hop.y0_um}
                x2={hop.x1_um}
                y2={-hop.y1_um}
                stroke={haloStroke}
                strokeWidth={px(6)}
                strokeLinecap="round"
              />
            )}
            {renderClippedDashedSegment({
              x1: hop.x0_um,
              y1: -hop.y0_um,
              x2: hop.x1_um,
              y2: -hop.y1_um,
              clipRect,
              k: effK,
              stroke,
              strokeWidth: px(isHi ? 3.2 : (hop.crosses_macro ? 2.0 : 1.4)),
              dashArray: hop.crosses_macro ? `${px(5)} ${px(3)}` : `${px(3)} ${px(2)}`,
              dashPeriod: hop.crosses_macro ? px(8) : px(5),
              strokeOpacity: isHi ? 1 : 0.85,
              pointerEvents: 'stroke',
            })}
            {isHi && (
              <>
                <circle cx={hop.x0_um} cy={-hop.y0_um} r={px(4.5)} fill={stroke} stroke={haloStroke} strokeWidth={px(1.4)} />
                <circle cx={hop.x1_um} cy={-hop.y1_um} r={px(4.5)} fill={stroke} stroke={haloStroke} strokeWidth={px(1.4)} />
              </>
            )}
          </g>
        )
      })}

      {/* 3. DFT Elements (EDT, WBR, Lockup, SIB, PSE) */}
      {scanView.showDftElements && visibleDftElements.map(el => {
        const meta = SCAN_ELEMENT_META[el.kind] ?? SCAN_ELEMENT_META.other
        const [bx0, by0, bx1, by1] = el.bbox_um
        const bw = Math.max(px(4), bx1 - bx0)
        const bh = Math.max(px(4), by1 - by0)
        return (
          <g
            key={`scan-dft-${el.id}`}
            style={{ cursor: 'pointer' }}
            onClick={ev => {
              ev.stopPropagation()
              onSelectElement?.(el)
            }}
          >
            <title>
              {`${meta.label}: ${el.name} (${el.cell_count} cells, span ${el.intra_span_um.toFixed(1)}μm${el.nearest_pin_um !== null ? `, pin ${el.nearest_pin_name} ${el.nearest_pin_um.toFixed(1)}μm` : ''}${el.in_macro_channel ? ` ${t('· Macro 채널 끼임')}` : ''})`}
            </title>
            {el.nearest_pin_pos_um && (el.kind === 'edt' || el.kind === 'edt_decomp' || el.kind === 'edt_comp' || el.kind === 'wbr') && (
              renderClippedDashedSegment({
                x1: el.cx_um,
                y1: -el.cy_um,
                x2: el.nearest_pin_pos_um[0],
                y2: -el.nearest_pin_pos_um[1],
                clipRect,
                k: effK,
                stroke: meta.color,
                strokeWidth: px(1.2),
                dashArray: `${px(3)} ${px(3)}`,
                dashPeriod: px(6),
                strokeOpacity: 0.65,
              })
            )}
            {bx1 - bx0 > 0.5 && by1 - by0 > 0.5 && (
              <rect
                x={bx0}
                y={-by1}
                width={bw}
                height={bh}
                fill={meta.color}
                fillOpacity={0.14}
                stroke={meta.color}
                strokeWidth={px(1.3)}
              />
            )}
            <g transform={screen(el.cx_um, -el.cy_um)}>
              <polygon
                points="0,-5.5 5.5,0 0,5.5 -5.5,0"
                fill={meta.color}
                stroke={haloStroke}
                strokeWidth={1.3}
              />
              {el.in_macro_channel && (
                <circle r={8} fill="none" stroke="#ef4444" strokeWidth={1.5} strokeDasharray="3 2" />
              )}
            </g>
          </g>
        )
      })}

      {/* 4. OCC Cluster Envelopes & Warning Rings */}
      {scanView.showOcc && scanView.showOccClusters && occResult.summary.clusters.map(cl => {
        const [bx0, by0, bx1, by1] = cl.bbox_um
        const pad = Math.max(px(10), 4)
        const isSel = scanView.selectedClusterId === cl.cluster_id
        const badgeTxt = t('OCC 군집 #{{clusterId}} · {{count}}개 ({{spanUm}}μm)', { clusterId: cl.cluster_id + 1, count: cl.size, spanUm: cl.span_um.toFixed(0) })
        const rx = bx0 - pad
        const ry = -(by1 + pad)
        const rw = Math.max(px(20), bx1 - bx0 + pad * 2)
        const rh = Math.max(px(20), by1 - by0 + pad * 2)
        const clipClusterDash = Boolean(clipRect && effK > 0 && (2 * (rw + rh)) / effK > DASH_CLIP_THRESHOLD_PX)
        return (
          <g
            key={`occ-cluster-${cl.cluster_id}`}
            style={{ cursor: 'pointer' }}
            onClick={ev => {
              ev.stopPropagation()
              onSelectCluster?.(cl)
            }}
          >
            <title>
              {`${badgeTxt} · min pair ${cl.min_pair_um.toFixed(1)}μm · mean ${cl.mean_pair_um.toFixed(1)}μm${cl.clock_domains.length ? ` · clocks: ${cl.clock_domains.join(', ')}` : ''}`}
            </title>
            <rect
              x={rx}
              y={ry}
              width={rw}
              height={rh}
              rx={px(8)}
              fill="#ef4444"
              fillOpacity={isSel ? 0.18 : 0.10}
              stroke={clipClusterDash ? 'none' : (isSel ? '#dc2626' : '#f97316')}
              strokeWidth={clipClusterDash ? undefined : px(isSel ? 2.6 : 1.9)}
              strokeDasharray={clipClusterDash ? undefined : `${px(6)} ${px(3)}`}
            />
            {clipClusterDash && clipRect && renderClippedDashedPolyline({
              keyPrefix: `occ-cl-${cl.cluster_id}`,
              svgPts: svgRectCorners(rx, ry, rx + rw, ry + rh),
              closed: true,
              clipRect,
              stroke: isSel ? '#dc2626' : '#f97316',
              strokeWidth: px(isSel ? 2.6 : 1.9),
              dashArray: `${px(6)} ${px(3)}`,
              dashPeriod: px(9),
            })}
            <g transform={screen(cl.cx_um, -(by1 + pad))}>
              <rect
                x={-Math.min(110, badgeTxt.length * 3.3 + 8)}
                y={-22}
                width={Math.min(220, badgeTxt.length * 6.6 + 16)}
                height={18}
                rx={4}
                fill={isSel ? '#dc2626' : '#ea580c'}
                stroke={haloStroke}
                strokeWidth={1}
              />
              <text
                x={0}
                y={-9.5}
                textAnchor="middle"
                fill="#ffffff"
                fontSize={10.5}
                fontWeight={700}
              >
                {badgeTxt}
              </text>
            </g>
          </g>
        )
      })}

      {/* 5. OCC Controllers & OCC -> CTS Clock Domain Flylines */}
      {scanView.showOcc && scanPackStore.index.occ_elements.map(occ => {
        const cid = occResult.clusterByOccId.get(occ.id)
        const isClustered = cid !== undefined
        const col = isClustered ? '#ef4444' : '#f97316'
        const [bx0, by0, bx1, by1] = occ.bbox_um
        const shortName = occ.name.length > 20 ? `${occ.name.slice(0, 18)}…` : occ.name
        return (
          <g
            key={`scan-occ-${occ.id}`}
            style={{ cursor: 'pointer' }}
            onClick={ev => {
              ev.stopPropagation()
              onSelectElement?.(occ)
            }}
          >
            <title>
              {`OCC: ${occ.name} (${occ.cell_count} cells, span ${occ.intra_span_um.toFixed(1)}μm${occ.nearest_peer_um !== null ? t(', 최근접 OCC {{nearestPeerUm}}μm', { nearestPeerUm: occ.nearest_peer_um.toFixed(1) }) : ''}${occ.clock_domain ? `, clk ${occ.clock_domain}` : ''}${occ.cts_dist_um !== null ? t(', CTS 거리 {{ctsDistUm}}μm', { ctsDistUm: occ.cts_dist_um.toFixed(1) }) : ''})`}
            </title>
            {scanView.showOccCtsLinks && occ.cts_root_um && (
              <g pointerEvents="none">
                {renderClippedDashedSegment({
                  x1: occ.cx_um,
                  y1: -occ.cy_um,
                  x2: occ.cts_root_um[0],
                  y2: -occ.cts_root_um[1],
                  clipRect,
                  k: effK,
                  stroke: '#38bdf8',
                  strokeWidth: px(1.5),
                  dashArray: `${px(4)} ${px(3)}`,
                  dashPeriod: px(7),
                  strokeOpacity: 0.85,
                })}
                <circle
                  cx={occ.cts_root_um[0]}
                  cy={-occ.cts_root_um[1]}
                  r={px(3.5)}
                  fill="#38bdf8"
                  stroke={haloStroke}
                  strokeWidth={px(1.1)}
                />
              </g>
            )}
            {bx1 - bx0 > 0.5 && by1 - by0 > 0.5 && (
              <rect
                x={bx0}
                y={-by1}
                width={bx1 - bx0}
                height={by1 - by0}
                fill={col}
                fillOpacity={0.22}
                stroke={col}
                strokeWidth={px(1.6)}
              />
            )}
            <g transform={screen(occ.cx_um, -occ.cy_um)}>
              <circle r={6.5} fill={col} stroke={haloStroke} strokeWidth={1.6} />
              <text y={3} textAnchor="middle" fill="#ffffff" fontSize={8} fontWeight={800}>O</text>
              <g transform="translate(9, -8)">
                <rect
                  x={0}
                  y={0}
                  width={Math.min(148, Math.max(46, shortName.length * 6.2 + 10))}
                  height={16}
                  rx={3}
                  fill={labelBg}
                  stroke={col}
                  strokeWidth={0.9}
                />
                <text x={5} y={11.5} fill={labelInk} fontSize={9.5} fontWeight={600}>
                  {shortName}
                </text>
              </g>
            </g>
          </g>
        )
      })}
    </g>
  )
})
