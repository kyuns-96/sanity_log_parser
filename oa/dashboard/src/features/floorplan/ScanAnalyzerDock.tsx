import { StableLabel } from '@/components/ui/stable-label'
import { useMemo, useState } from 'react'
import {
  SCAN_ELEMENT_META,
  type OccClusterEntry,
  type ScanChainSummary,
  type ScanElementEntry,
  type ScanElementKindFilter,
  type ScanLongHopEntry,
  type ScanPackStore,
  type ScanPanelTab,
  type ScanViewState,
} from './scanPack'
import { Trans, useTranslation } from 'react-i18next'

export interface ScanAnalyzerDockProps {
  scanPackStore: ScanPackStore | null
  loading: boolean
  scanView: ScanViewState
  activeTab: ScanPanelTab
  onTabChange: (tab: ScanPanelTab) => void
  onChangeScanView: (patch: Partial<ScanViewState> | ((prev: ScanViewState) => ScanViewState)) => void
  onFocusBbox: (bbox: [number, number, number, number], padFactor?: number) => void
  onFocusPoint: (xUm: number, yUm: number, minZoom?: number) => void
}

type ChainSortKey = 'cross_macro' | 'wl' | 'detour' | 'long_hops' | 'bits'
type ElementSortKey = 'pin_dist' | 'intra_span' | 'name'

function fmtUm(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return v >= 1000 ? `${(v / 1000).toFixed(2)}mm` : `${v.toFixed(1)}μm`
}

export function ScanAnalyzerDock({
  scanPackStore,
  loading,
  scanView,
  activeTab,
  onTabChange,
  onChangeScanView,
  onFocusBbox,
  onFocusPoint,
}: ScanAnalyzerDockProps) {
  const { t } = useTranslation()
  const [chainQuery, setChainQuery] = useState('')
  const [chainSort, setChainSort] = useState<ChainSortKey>('cross_macro')
  const [elQuery, setElQuery] = useState('')
  const [elSort, setElSort] = useState<ElementSortKey>('pin_dist')
  const [onlyMacroChannel, setOnlyMacroChannel] = useState(false)

  const occResult = useMemo(() => {
    if (!scanPackStore) return null
    return scanPackStore.getOccAnalysis(scanView.occClusterThresholdUm)
  }, [scanPackStore, scanView.occClusterThresholdUm])

  const effectiveThresholdUm = occResult?.summary.default_threshold_um ?? 25

  const filteredChains = useMemo(() => {
    if (!scanPackStore) return [] as ScanChainSummary[]
    const q = chainQuery.trim().toLowerCase()
    const rows = scanPackStore.index.chains.filter(ch => {
      if (scanView.partition && (ch.partition || 'default') !== scanView.partition) return false
      if (scanView.showCrossMacroOnly && ch.cross_macro_hop_count <= 0) return false
      if (q && !ch.name.toLowerCase().includes(q) && !(ch.partition || '').toLowerCase().includes(q)) return false
      return true
    })
    return rows.slice().sort((a, b) => {
      switch (chainSort) {
        case 'cross_macro':
          return (b.cross_macro_hop_count - a.cross_macro_hop_count) || (b.total_wl_um - a.total_wl_um)
        case 'detour':
          return (b.detour_ratio - a.detour_ratio) || (b.total_wl_um - a.total_wl_um)
        case 'long_hops':
          return (b.long_hop_count - a.long_hop_count) || (b.max_hop_um - a.max_hop_um)
        case 'bits':
          return (b.bit_count - a.bit_count) || a.name.localeCompare(b.name)
        case 'wl':
        default:
          return b.total_wl_um - a.total_wl_um
      }
    })
  }, [scanPackStore, chainQuery, chainSort, scanView.partition, scanView.showCrossMacroOnly])

  const filteredLongHops = useMemo(() => {
    if (!scanPackStore) return [] as ScanLongHopEntry[]
    const q = chainQuery.trim().toLowerCase()
    return scanPackStore.index.long_hops.filter(h => {
      if (scanView.showCrossMacroOnly && !h.crosses_macro) return false
      if (scanView.partition) {
        const ch = scanPackStore.chainById.get(h.chain_id)
        if (ch && (ch.partition || 'default') !== scanView.partition) return false
      }
      if (q && !h.chain_name.toLowerCase().includes(q) && !(h.crossed_macro_name || '').toLowerCase().includes(q)) return false
      return true
    })
  }, [scanPackStore, chainQuery, scanView.partition, scanView.showCrossMacroOnly])

  const filteredElements = useMemo(() => {
    if (!scanPackStore) return [] as ScanElementEntry[]
    const q = elQuery.trim().toLowerCase()
    const ek = scanView.elementKind
    const rows = scanPackStore.index.dft_elements.filter(el => {
      if (onlyMacroChannel && !el.in_macro_channel) return false
      if (ek !== 'all') {
        if (ek === 'edt') {
          if (el.kind !== 'edt' && el.kind !== 'edt_decomp' && el.kind !== 'edt_comp') return false
        } else if (el.kind !== ek) {
          return false
        }
      }
      if (q && !el.name.toLowerCase().includes(q) && !el.hier_path.toLowerCase().includes(q)) return false
      return true
    })
    return rows.slice().sort((a, b) => {
      if (elSort === 'pin_dist') return (b.nearest_pin_um ?? -1) - (a.nearest_pin_um ?? -1)
      if (elSort === 'intra_span') return b.intra_span_um - a.intra_span_um
      return a.name.localeCompare(b.name)
    })
  }, [scanPackStore, elQuery, elSort, scanView.elementKind, onlyMacroChannel])

  if (loading) {
    return (
      <div className="fp-scan-dock" style={{ padding: 14, fontSize: 12, opacity: 0.8 }}>
        {t('Scan 팩(`DAFPSCAN`)을 불러오는 중…')}
      </div>
    )
  }

  if (!scanPackStore || !occResult) {
    return (
      <div className="fp-scan-dock" style={{ padding: 14, fontSize: 12, lineHeight: 1.55 }}>
        <div style={{ fontWeight: 700, marginBottom: 6 }}>{t('Scan / DFT 데이터가 아직 업로드되지 않았습니다')}</div>
        <p style={{ margin: '0 0 8px', opacity: 0.8 }}>
          <Trans t={t} i18nKey="VWP CLI에서 <code>--scan-def <file.scandef></code>, <code2>--scan-map <map.json></code2> 또는 사내 <code3>--use-corporate-scan-resolver</code3>로 추출하면 OCC 군집, Scan Chain Flyline/Reorder 품질, EDT·WBR·Lockup 배치를 이 패널에서 바로 검토할 수 있습니다." components={{ code: <code />, code2: <code />, code3: <code /> }} />
        </p>
      </div>
    )
  }

  const { index } = scanPackStore
  const { totals } = index
  const occSum = occResult.summary
  const dieW = Math.max(1, index.die_bbox_um[2] - index.die_bbox_um[0])
  const dieH = Math.max(1, index.die_bbox_um[3] - index.die_bbox_um[1])
  const maxThreshSlider = Math.max(100, Math.round(Math.hypot(dieW, dieH) * 0.35))
  const selectedChainSet = new Set(scanView.selectedChainIds)

  const focusCluster = (cl: OccClusterEntry) => {
    onChangeScanView({ enabled: true, showOcc: true, showOccClusters: true, selectedClusterId: cl.cluster_id })
    onFocusBbox(cl.bbox_um, 0.32)
  }

  const focusElement = (el: ScanElementEntry) => {
    onChangeScanView({
      enabled: true,
      showOcc: el.kind === 'occ' ? true : scanView.showOcc,
      showDftElements: el.kind !== 'occ' ? true : scanView.showDftElements,
    })
    const [x0, y0, x1, y1] = el.bbox_um
    if (x1 - x0 > 4 || y1 - y0 > 4) {
      onFocusBbox(el.bbox_um, 0.35)
    } else {
      onFocusPoint(el.cx_um, el.cy_um, 6)
    }
  }

  const focusHop = (hop: ScanLongHopEntry) => {
    onChangeScanView(prev => ({
      ...prev,
      enabled: true,
      showLongHops: true,
      showChains: true,
      selectedChainIds: prev.selectedChainIds.includes(hop.chain_id)
        ? prev.selectedChainIds
        : [...prev.selectedChainIds.slice(-11), hop.chain_id],
      highlightedHop: { chainId: hop.chain_id, hopIndex: hop.hop_index },
    }))
    const bx0 = Math.min(hop.x0_um, hop.x1_um)
    const by0 = Math.min(hop.y0_um, hop.y1_um)
    const bx1 = Math.max(hop.x0_um, hop.x1_um)
    const by1 = Math.max(hop.y0_um, hop.y1_um)
    onFocusBbox([bx0, by0, bx1, by1], 0.32)
  }

  const toggleChainSelect = (cid: number) => {
    onChangeScanView(prev => {
      const has = prev.selectedChainIds.includes(cid)
      const nextIds = has ? prev.selectedChainIds.filter(x => x !== cid) : [...prev.selectedChainIds, cid]
      return { ...prev, enabled: true, showChains: true, selectedChainIds: nextIds }
    })
  }

  const chipStyle = (active: boolean): React.CSSProperties => ({
    padding: '3px 7px',
    borderRadius: 5,
    fontSize: 11,
    fontWeight: 600,
    cursor: 'pointer',
    border: `1px solid ${active ? 'var(--accent, #2563eb)' : 'var(--border, rgba(148,163,184,0.3))'}`,
    background: active ? 'color-mix(in srgb, var(--accent, #2563eb) 16%, transparent)' : 'transparent',
    color: 'inherit',
  })

  const kpiCardStyle = (warn?: boolean): React.CSSProperties => ({
    padding: '6px 8px',
    borderRadius: 6,
    border: `1px solid ${warn ? 'rgba(239, 68, 68, 0.45)' : 'var(--border, rgba(148,163,184,0.22))'}`,
    background: warn ? 'rgba(239, 68, 68, 0.08)' : 'rgba(148, 163, 184, 0.05)',
  })

  return (
    <div className="fp-scan-dock" style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '10px 12px', fontSize: 12 }}>
      {/* Top Master Bar */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <strong style={{ fontSize: 13 }}>Scan / DFT Review</strong>
          <span style={{ fontSize: 10.5, opacity: 0.72, padding: '1px 5px', borderRadius: 4, border: '1px solid var(--border, rgba(148,163,184,0.3))' }}>
            {index.source_tool.toUpperCase()}
          </span>
        </div>
        <button
          type="button"
          style={{
            padding: '4px 10px',
            borderRadius: 6,
            fontSize: 11.5,
            fontWeight: 700,
            cursor: 'pointer',
            border: '1px solid',
            borderColor: scanView.enabled ? '#f97316' : 'var(--border, rgba(148,163,184,0.35))',
            background: scanView.enabled ? '#f97316' : 'transparent',
            color: scanView.enabled ? '#fff' : 'inherit',
          }}
          onClick={() => onChangeScanView({ enabled: !scanView.enabled })}
        >
          <StableLabel reserve={t('오버레이 OFF')}>{scanView.enabled ? t('오버레이 ON') : t('오버레이 OFF')}</StableLabel>
        </button>
      </div>

      {/* Layer toggles */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
        <button type="button" style={chipStyle(scanView.showOcc)} onClick={() => onChangeScanView({ enabled: true, showOcc: !scanView.showOcc })}>
          OCC ({occSum.occ_count})
        </button>
        <button type="button" style={chipStyle(scanView.showOccClusters)} onClick={() => onChangeScanView({ enabled: true, showOcc: true, showOccClusters: !scanView.showOccClusters })}>
          {t('군집 링 ({{clusterCount}})', { clusterCount: occSum.cluster_count })}
        </button>
        <button type="button" style={chipStyle(scanView.showOccCtsLinks)} onClick={() => onChangeScanView({ enabled: true, showOcc: true, showOccCtsLinks: !scanView.showOccCtsLinks })}>
          OCC↔CTS
        </button>
        <button type="button" style={chipStyle(scanView.showChains)} onClick={() => onChangeScanView({ enabled: true, showChains: !scanView.showChains })}>
          Chain ({totals.chain_count})
        </button>
        <button type="button" style={chipStyle(scanView.showLongHops)} onClick={() => onChangeScanView({ enabled: true, showLongHops: !scanView.showLongHops })}>
          {t('이상 홉 ({{longHopCount}})', { longHopCount: index.long_hops.length })}
        </button>
        <button type="button" style={chipStyle(scanView.showDftElements)} onClick={() => onChangeScanView({ enabled: true, showDftElements: !scanView.showDftElements })}>
          EDT/WBR/Lockup ({index.dft_elements.length})
        </button>
      </div>

      {/* Sub-tabs */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4 }}>
        {(
          [
            ['occ', t('OCC 군집 ({{clusterCount}}/{{occCount}})', { clusterCount: occSum.cluster_count, occCount: occSum.occ_count })],
            ['chains', `Chains (${totals.chain_count})`],
            ['elements', t('DFT 요소 ({{dftElementCount}})', { dftElementCount: index.dft_elements.length })],
          ] as [ScanPanelTab, string][]
        ).map(([tid, label]) => (
          <button
            key={tid}
            type="button"
            onClick={() => onTabChange(tid)}
            style={{
              padding: '5px 6px',
              borderRadius: 6,
              fontSize: 11,
              fontWeight: activeTab === tid ? 700 : 500,
              cursor: 'pointer',
              border: `1px solid ${activeTab === tid ? 'var(--accent, #2563eb)' : 'var(--border, rgba(148,163,184,0.28))'}`,
              background: activeTab === tid ? 'color-mix(in srgb, var(--accent, #2563eb) 14%, transparent)' : 'transparent',
              color: 'inherit',
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {/* TAB 1: OCC CLUSTERING */}
      {activeTab === 'occ' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {occSum.occ_count === 0 ? (
            <div style={{ padding: 10, borderRadius: 6, border: '1px dashed var(--border, rgba(148,163,184,0.35))', opacity: 0.8 }}>
              <Trans t={t} i18nKey="식별된 OCC Controller가 없습니다. 사내 <code>FloorplanScanResolver</code> 또는 <code2>--scan-map</code2>으로 OCC 인스턴스를 지정하세요." components={{ code: <code />, code2: <code /> }} />
            </div>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
                <div style={kpiCardStyle(occSum.cluster_count > 0)}>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>{t('OCC 군집 수')}</div>
                  <div style={{ fontSize: 15, fontWeight: 800, color: occSum.cluster_count > 0 ? '#ef4444' : '#10b981' }}>
                    {t('{{count}}개', { count: occSum.cluster_count })}
                  </div>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>{t('{{clusteredOccCount}}/{{occCount}} 뭉침', { clusteredOccCount: occSum.clustered_occ_count, occCount: occSum.occ_count })}</div>
                </div>
                <div style={kpiCardStyle(occSum.min_pair_um !== null && occSum.min_pair_um < effectiveThresholdUm)}>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>{t('최소 OCC 간격')}</div>
                  <div style={{ fontSize: 14, fontWeight: 700 }}>{fmtUm(occSum.min_pair_um)}</div>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>{t('중앙 NND {{medianNndUm}}', { medianNndUm: fmtUm(occSum.median_nnd_um) })}</div>
                </div>
                <div style={kpiCardStyle(occSum.occ_count >= 3 && occSum.spread_area_ratio < 0.05)}>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>{t('OCC 분포 면적비')}</div>
                  <div style={{ fontSize: 14, fontWeight: 700 }}>{(occSum.spread_area_ratio * 100).toFixed(1)}%</div>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>{t('최대 간격 {{maxPairUm}}', { maxPairUm: fmtUm(occSum.max_pair_um) })}</div>
                </div>
              </div>

              {/* Interactive Threshold Control */}
              <div style={{ padding: '8px 10px', borderRadius: 6, border: '1px solid var(--border, rgba(148,163,184,0.24))', display: 'flex', flexDirection: 'column', gap: 5 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11 }}>
                  <span style={{ fontWeight: 600 }}>{t('군집 판정 거리 임계값')}</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <input
                      type="number"
                      min={1}
                      max={50000}
                      step={5}
                      value={Math.round(effectiveThresholdUm)}
                      onChange={e => {
                        const v = Number(e.target.value)
                        if (Number.isFinite(v) && v >= 1) onChangeScanView({ enabled: true, occClusterThresholdUm: v })
                      }}
                      style={{ width: 64, padding: '2px 5px', fontSize: 11, borderRadius: 4, border: '1px solid var(--border, rgba(148,163,184,0.4))', background: 'transparent', color: 'inherit' }}
                    />
                    <span>μm</span>
                  </div>
                </div>
                <input
                  type="range"
                  min={5}
                  max={maxThreshSlider}
                  step={5}
                  value={Math.min(maxThreshSlider, Math.round(effectiveThresholdUm))}
                  onChange={e => onChangeScanView({ enabled: true, occClusterThresholdUm: Number(e.target.value) })}
                />
              </div>

              {/* Detected Clusters */}
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 5 }}>
                  {t('탐지된 OCC 뭉침 군집 ({{clusterCount}})', { clusterCount: occSum.clusters.length })}
                </div>
                {occSum.clusters.length === 0 ? (
                  <div style={{ fontSize: 11.5, padding: '8px 10px', borderRadius: 6, background: 'rgba(16, 185, 129, 0.1)', color: '#10b981', fontWeight: 600 }}>
                    {t('임계 거리({{effectiveThresholdUm}}μm) 이내에 뭉친 OCC 군집이 없습니다.', { effectiveThresholdUm: effectiveThresholdUm.toFixed(0) })}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    {occSum.clusters.map(cl => {
                      const isSel = scanView.selectedClusterId === cl.cluster_id
                      const members = cl.occ_ids.map(id => scanPackStore.occById.get(id)?.name || `OCC#${id}`)
                      return (
                        <button
                          key={cl.cluster_id}
                          type="button"
                          onClick={() => focusCluster(cl)}
                          style={{
                            textAlign: 'left',
                            padding: '7px 9px',
                            borderRadius: 6,
                            cursor: 'pointer',
                            border: `1px solid ${isSel ? '#dc2626' : 'rgba(239, 68, 68, 0.4)'}`,
                            background: isSel ? 'rgba(239, 68, 68, 0.14)' : 'rgba(239, 68, 68, 0.06)',
                            color: 'inherit',
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
                            <strong style={{ color: '#ef4444' }}>{t('Cluster #{{clusterId}} · OCC {{count}}개', { clusterId: cl.cluster_id + 1, count: cl.size })}</strong>
                            <span style={{ fontSize: 10.5, opacity: 0.85 }}>
                              span {fmtUm(cl.span_um)} · min {fmtUm(cl.min_pair_um)}
                            </span>
                          </div>
                          <div style={{ fontSize: 10.5, opacity: 0.82, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {members.join(', ')}
                          </div>
                          {cl.clock_domains.length > 0 && (
                            <div style={{ fontSize: 10, opacity: 0.72, marginTop: 2 }}>
                              Clocks: {cl.clock_domains.join(', ')}
                            </div>
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* Per-OCC list */}
              <div>
                <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 5 }}>
                  {t('OCC Controller 목록 ({{occElementCount}})', { occElementCount: index.occ_elements.length })}
                </div>
                <div style={{ maxHeight: 240, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {index.occ_elements
                    .slice()
                    .sort((a, b) => (a.nearest_peer_um ?? 1e9) - (b.nearest_peer_um ?? 1e9))
                    .map(occ => {
                      const cid = occResult.clusterByOccId.get(occ.id)
                      return (
                        <button
                          key={occ.id}
                          type="button"
                          onClick={() => focusElement(occ)}
                          style={{
                            textAlign: 'left',
                            padding: '5px 8px',
                            borderRadius: 5,
                            cursor: 'pointer',
                            border: '1px solid var(--border, rgba(148,163,184,0.22))',
                            background: cid !== undefined ? 'rgba(239, 68, 68, 0.06)' : 'transparent',
                            color: 'inherit',
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                            <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {occ.name}
                            </span>
                            {cid !== undefined && (
                              <span style={{ fontSize: 10, padding: '1px 5px', borderRadius: 4, background: '#ef4444', color: '#fff', fontWeight: 700 }}>
                                C#{cid + 1}
                              </span>
                            )}
                          </div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 10.5, opacity: 0.78, marginTop: 2 }}>
                            <span>NND {fmtUm(occ.nearest_peer_um)}</span>
                            <span>{t('내부 {{intraSpanUm}}', { intraSpanUm: fmtUm(occ.intra_span_um) })}</span>
                            {occ.clock_domain && <span>CLK {occ.clock_domain}</span>}
                            {occ.cts_dist_um !== null && <span>CTS {fmtUm(occ.cts_dist_um)}</span>}
                          </div>
                        </button>
                      )
                    })}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 2: SCAN CHAINS */}
      {activeTab === 'chains' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {!index.has_scan_def ? (
            <div style={{ padding: 10, borderRadius: 6, border: '1px dashed var(--border, rgba(148,163,184,0.35))', opacity: 0.8 }}>
              <Trans t={t} i18nKey="Scan DEF(`SCANCHAINS`) 데이터가 포함되지 않았습니다. VWP CLI에서 <code>--scan-def <file.scandef></code>를 지정하면 체인 Flyline·Reorder Detour·Macro 횡단 분석이 활성화됩니다." components={{ code: <code /> }} />
            </div>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
                <div style={kpiCardStyle(totals.mean_detour_ratio >= 2.2)}>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>{t('평균 Detour')}</div>
                  <div style={{ fontSize: 15, fontWeight: 800, color: totals.mean_detour_ratio >= 2.2 ? '#ef4444' : '#10b981' }}>
                    {totals.mean_detour_ratio.toFixed(2)}x
                  </div>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>{t('총 WL {{totalWirelengthUm}}', { totalWirelengthUm: fmtUm(totals.total_wirelength_um) })}</div>
                </div>
                <div style={kpiCardStyle(totals.total_cross_macro_hops > 0)}>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>{t('Macro 횡단 홉')}</div>
                  <div style={{ fontSize: 15, fontWeight: 800, color: totals.total_cross_macro_hops > 0 ? '#ef4444' : '#10b981' }}>
                    {totals.total_cross_macro_hops}
                  </div>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>{t('장거리 {{totalLongHops}} (max {{maxHopUm}})', { totalLongHops: totals.total_long_hops, maxHopUm: fmtUm(totals.max_hop_um) })}</div>
                </div>
                <div style={kpiCardStyle(totals.imbalance_pct >= 15)}>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>Bit Balance</div>
                  <div style={{ fontSize: 14, fontWeight: 700 }}>{totals.min_chain_bits}~{totals.max_chain_bits}</div>
                  <div style={{ fontSize: 10, opacity: 0.72 }}>
                    {t('편차 {{imbalancePct}}%{{scanCoveragePct}}', { imbalancePct: totals.imbalance_pct.toFixed(1), scanCoveragePct: totals.scan_coverage_pct !== null ? ` · Cov ${totals.scan_coverage_pct.toFixed(1)}%` : '' })}
                  </div>
                </div>
              </div>

              {/* Filter & Sort controls */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
                <input
                  type="text"
                  placeholder={t('체인/파티션 검색…')}
                  value={chainQuery}
                  onChange={e => setChainQuery(e.target.value)}
                  style={{ flex: '1 1 110px', padding: '4px 7px', fontSize: 11, borderRadius: 5, border: '1px solid var(--border, rgba(148,163,184,0.35))', background: 'transparent', color: 'inherit' }}
                />
                {index.partitions.length > 1 && (
                  <select
                    value={scanView.partition ?? ''}
                    onChange={e => onChangeScanView({ enabled: true, partition: e.target.value || null })}
                    style={{ padding: '4px 6px', fontSize: 11, borderRadius: 5, border: '1px solid var(--border, rgba(148,163,184,0.35))', background: 'transparent', color: 'inherit' }}
                  >
                    <option value="">{t('전체 Partition')}</option>
                    {index.partitions.map(p => (
                      <option key={p.name} value={p.name}>{p.name} ({p.chain_count})</option>
                    ))}
                  </select>
                )}
                <select
                  value={chainSort}
                  onChange={e => setChainSort(e.target.value as ChainSortKey)}
                  style={{ padding: '4px 6px', fontSize: 11, borderRadius: 5, border: '1px solid var(--border, rgba(148,163,184,0.35))', background: 'transparent', color: 'inherit' }}
                >
                  <option value="cross_macro">{t('Macro 횡단순')}</option>
                  <option value="detour">{t('Detour 높은순')}</option>
                  <option value="wl">{t('총 WL 긴순')}</option>
                  <option value="long_hops">{t('장거리 홉순')}</option>
                  <option value="bits">{t('Bit 수순')}</option>
                </select>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
                <button
                  type="button"
                  style={chipStyle(scanView.showCrossMacroOnly)}
                  onClick={() => onChangeScanView({ enabled: true, showCrossMacroOnly: !scanView.showCrossMacroOnly })}
                >
                  {t('Macro 횡단만')}
                </button>
                <button
                  type="button"
                  style={chipStyle(false)}
                  onClick={() => onChangeScanView({ enabled: true, showChains: true, selectedChainIds: filteredChains.slice(0, 12).map(c => c.id) })}
                >
                  {t('상위 12개 Flyline')}
                </button>
                <button
                  type="button"
                  disabled={scanView.selectedChainIds.length === 0}
                  className="fp-scan-reset"
                  style={chipStyle(false)}
                  onClick={() => onChangeScanView({ selectedChainIds: [], highlightedHop: null })}
                >
                  <StableLabel reserve={t('선택 초기화 (99)')}>{t('선택 초기화 ({{selectedChainIdCount}})', { selectedChainIdCount: scanView.selectedChainIds.length })}</StableLabel>
                </button>
              </div>

              {/* Chain Table */}
              <div style={{ maxHeight: 210, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                {filteredChains.slice(0, 80).map(ch => {
                  const isSel = selectedChainSet.has(ch.id)
                  return (
                    <div
                      key={ch.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                        padding: '5px 7px',
                        borderRadius: 5,
                        border: `1px solid ${isSel ? 'var(--accent, #2563eb)' : 'var(--border, rgba(148,163,184,0.22))'}`,
                        background: isSel ? 'color-mix(in srgb, var(--accent, #2563eb) 10%, transparent)' : 'transparent',
                      }}
                    >
                      <label style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1, cursor: 'pointer' }}>
                        <input type="checkbox" checked={isSel} onChange={() => toggleChainSelect(ch.id)} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {ch.name}
                          </div>
                          <div style={{ fontSize: 10, opacity: 0.76, display: 'flex', gap: 7, flexWrap: 'wrap' }}>
                            <span>{ch.bit_count}b</span>
                            <span>WL {fmtUm(ch.total_wl_um)}</span>
                            <span style={{ color: ch.detour_ratio >= 2.2 ? '#ef4444' : undefined, fontWeight: ch.detour_ratio >= 2.2 ? 700 : 400 }}>
                              {ch.detour_ratio.toFixed(2)}x
                            </span>
                            {ch.cross_macro_hop_count > 0 && (
                              <span style={{ color: '#ef4444', fontWeight: 700 }}>{t('횡단 {{crossMacroHopCount}}', { crossMacroHopCount: ch.cross_macro_hop_count })}</span>
                            )}
                          </div>
                        </div>
                      </label>
                      {ch.bbox_um && (
                        <button
                          type="button"
                          style={{ padding: '2px 6px', fontSize: 10.5, borderRadius: 4, cursor: 'pointer', border: '1px solid var(--border, rgba(148,163,184,0.35))', background: 'transparent', color: 'inherit' }}
                          onClick={() => {
                            onChangeScanView(prev => ({
                              ...prev,
                              enabled: true,
                              showChains: true,
                              selectedChainIds: prev.selectedChainIds.includes(ch.id) ? prev.selectedChainIds : [...prev.selectedChainIds.slice(-11), ch.id],
                            }))
                            onFocusBbox(ch.bbox_um!, 0.28)
                          }}
                        >
                          {t('보기')}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>

              {/* Top Cross-Macro / Long Hops */}
              {filteredLongHops.length > 0 && (
                <div>
                  <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4 }}>
                    {t('Macro 횡단 · 장거리 이상 홉 ({{filteredLongHopCount}})', { filteredLongHopCount: filteredLongHops.length })}
                  </div>
                  <div style={{ maxHeight: 160, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {filteredLongHops.slice(0, 40).map(hop => {
                      const isHi =
                        scanView.highlightedHop?.chainId === hop.chain_id &&
                        scanView.highlightedHop?.hopIndex === hop.hop_index
                      return (
                        <button
                          key={`${hop.chain_id}-${hop.hop_index}`}
                          type="button"
                          onClick={() => focusHop(hop)}
                          style={{
                            textAlign: 'left',
                            padding: '5px 7px',
                            borderRadius: 5,
                            cursor: 'pointer',
                            border: `1px solid ${isHi ? '#ef4444' : 'var(--border, rgba(148,163,184,0.22))'}`,
                            background: hop.crosses_macro ? 'rgba(239, 68, 68, 0.07)' : 'rgba(245, 158, 11, 0.07)',
                            color: 'inherit',
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                            <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {hop.chain_name} #{hop.hop_index}
                            </span>
                            <strong style={{ color: hop.crosses_macro ? '#ef4444' : '#f59e0b' }}>
                              {fmtUm(hop.manhattan_um)}
                            </strong>
                          </div>
                          {hop.crosses_macro && (
                            <div style={{ fontSize: 10, opacity: 0.78, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {t('Macro 횡단: {{crossedMacroName}}', { crossedMacroName: hop.crossed_macro_name || 'Hard Macro' })}
                            </div>
                          )}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 3: DFT ELEMENTS (EDT / WBR / LOCKUP / SIB / PSE) */}
      {activeTab === 'elements' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {(
              [
                ['all', t('전체 ({{enrichedCount}})', { enrichedCount: index.dft_elements.length })],
                ['edt', `EDT (${totals.edt_count})`],
                ['wbr', `WBR (${totals.wbr_count})`],
                ['lockup', `Lockup (${totals.lockup_count})`],
                ['sib', `SIB (${totals.sib_count})`],
                ['pse', `PSE (${totals.pse_count})`],
              ] as [ScanElementKindFilter, string][]
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                style={chipStyle(scanView.elementKind === k)}
                onClick={() => onChangeScanView({ enabled: true, showDftElements: true, elementKind: k })}
              >
                {lbl}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
            <input
              type="text"
              placeholder={t('EDT/WBR/Lockup 검색…')}
              value={elQuery}
              onChange={e => setElQuery(e.target.value)}
              style={{ flex: 1, padding: '4px 7px', fontSize: 11, borderRadius: 5, border: '1px solid var(--border, rgba(148,163,184,0.35))', background: 'transparent', color: 'inherit' }}
            />
            <select
              value={elSort}
              onChange={e => setElSort(e.target.value as ElementSortKey)}
              style={{ padding: '4px 6px', fontSize: 11, borderRadius: 5, border: '1px solid var(--border, rgba(148,163,184,0.35))', background: 'transparent', color: 'inherit' }}
            >
              <option value="pin_dist">{t('핀 거리 먼순')}</option>
              <option value="intra_span">{t('내부 분산 큰순')}</option>
              <option value="name">{t('이름순')}</option>
            </select>
            <button type="button" style={chipStyle(onlyMacroChannel)} onClick={() => setOnlyMacroChannel(v => !v)}>
              {t('채널 끼임')}
            </button>
          </div>

          {filteredElements.length === 0 ? (
            <div style={{ padding: 10, fontSize: 11.5, opacity: 0.75 }}>{t('조건에 맞는 DFT 요소가 없습니다.')}</div>
          ) : (
            <div style={{ maxHeight: 320, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
              {filteredElements.slice(0, 120).map(el => {
                const meta = SCAN_ELEMENT_META[el.kind] ?? SCAN_ELEMENT_META.other
                return (
                  <button
                    key={el.id}
                    type="button"
                    onClick={() => focusElement(el)}
                    style={{
                      textAlign: 'left',
                      padding: '5px 8px',
                      borderRadius: 5,
                      cursor: 'pointer',
                      border: `1px solid ${el.in_macro_channel ? 'rgba(239,68,68,0.45)' : 'var(--border, rgba(148,163,184,0.22))'}`,
                      background: el.in_macro_channel ? 'rgba(239,68,68,0.06)' : 'transparent',
                      color: 'inherit',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {el.name}
                      </span>
                      <span style={{ fontSize: 10, padding: '1px 5px', borderRadius: 4, background: meta.color, color: '#fff', fontWeight: 700 }}>
                        {meta.short}
                      </span>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 10.5, opacity: 0.78, marginTop: 2 }}>
                      <span>{t('셀 {{cellCount}}', { cellCount: el.cell_count })}</span>
                      <span>span {fmtUm(el.intra_span_um)}</span>
                      {el.nearest_pin_um !== null && (
                        <span>{t('핀 {{nearestPinName}}{{nearestPinUm}}', { nearestPinName: el.nearest_pin_name ? `${el.nearest_pin_name} ` : '', nearestPinUm: fmtUm(el.nearest_pin_um) })}</span>
                      )}
                      {el.in_macro_channel && <span style={{ color: '#ef4444', fontWeight: 700 }}>{t('Macro 채널 끼임')}</span>}
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
