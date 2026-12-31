import { useMemo } from 'react'
import { clamp, round1 } from '@/lib/math'
import {
  computeDriveModuleRankings,
  computeVtTargetThresholds,
  formatVtPct,
  hasDriveHeatmapData,
  hasKindRatioHeatmapData,
  hasVtHeatmapData,
  sortDriveModuleRankings,
  VT_DETAIL_CLASS_MAP,
  type DriveModuleSortMode,
} from '../densityMap'
import { DriveStrengthCard, VtTargetAndHeatmapBlock } from './InspectorHeatmapCards'
import { fmtMetric, num } from './InspectorPrimitives'
import type { ActiveMetricSliceInfo, FloorplanInspectorProps, VtTargetEditorState } from './inspectorTypes'
import { useTranslation } from 'react-i18next'

export function InspectorMetricsTab({
  inspectorProps,
  vtEditor,
  vtSplitLlp,
  onVtSplitLlpChange,
  driveModSort,
  onDriveModSortChange,
}: {
  inspectorProps: FloorplanInspectorProps
  vtEditor: VtTargetEditorState
  vtSplitLlp: boolean
  onVtSplitLlpChange: (split: boolean) => void
  driveModSort: DriveModuleSortMode
  onDriveModSortChange: (next: DriveModuleSortMode) => void
}) {
  const { t } = useTranslation()
  const {
    scene,
    cellPackStore = null,
    ctsView,
    metrics,
    cellComposition = null,
    ppaContext = null,
    selectedModule,
    onSelectModule,
    onFocusModule,
    onFocusCtsPoint,
    availableUploads,
    selectedUploadId,
    onSelectUploadId,
    activeDensityMap = 'off',
    onToggleDensityMap,
    targetLvtPct = null,
    onHighlightPpaFindings,
    onOpenPpaSplitCompare,
    onFocusPpaHier,
  } = inspectorProps

  const ctsEnabled = Boolean(ctsView?.enabled)
  const vtTargetThresholds = useMemo(
    () => computeVtTargetThresholds(vtEditor.effectiveTargetLvtPct),
    [vtEditor.effectiveTargetLvtPct],
  )

  const activeMetricSlice: ActiveMetricSliceInfo = useMemo(() => {
    if (!metrics) return { label: t('연결된 CSV 없음'), slice: null, matchedPath: '' }
    if (selectedModule) {
      const cleanPath = (raw: string | null | undefined) => String(raw || '').replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
      const cleanSel = cleanPath(selectedModule)
      const rootPrefix = cleanPath(metrics.root_path)
      const stripRoot = (p: string) => (rootPrefix && p.startsWith(`${rootPrefix}/`) ? p.slice(rootPrefix.length + 1) : p)
      const byPath = new Map<string, (typeof metrics.instances)[number]>()
      for (const inst of metrics.instances) {
        const cp = cleanPath(inst.path)
        if (!cp) continue
        if (!byPath.has(cp)) byPath.set(cp, inst)
        const sp = stripRoot(cp)
        if (sp && !byPath.has(sp)) byPath.set(sp, inst)
      }
      const exact = byPath.get(cleanSel)
      if (exact) return { label: `Instance: ${exact.path}`, slice: exact, matchedPath: exact.path }
      let cur = cleanSel
      while (cur.includes('/')) {
        cur = cur.slice(0, cur.lastIndexOf('/'))
        const anc = byPath.get(cur)
        if (anc) return { label: t('Instance: {{path}} (상위)', { path: anc.path }), slice: anc, matchedPath: anc.path }
      }
      if (cleanSel && !cleanSel.includes('/')) {
        const byName = metrics.instances.find(i => i.name === cleanSel)
        if (byName) return { label: `Instance: ${byName.path}`, slice: byName, matchedPath: byName.path }
      }
    }
    return { label: t('블록 전체 (Root)'), slice: metrics.root, matchedPath: '' }
  }, [metrics, selectedModule, t])

  const canShowKindRatioHeatmap = useMemo(() => hasKindRatioHeatmapData(scene, cellPackStore), [scene, cellPackStore])
  const canShowVtHeatmap = useMemo(() => hasVtHeatmapData(scene, metrics, cellPackStore), [scene, metrics, cellPackStore])
  const canShowDriveHeatmap = useMemo(() => hasDriveHeatmapData(scene, metrics, cellPackStore), [scene, metrics, cellPackStore])

  const activeCompModule = useMemo(() => {
    if (!cellComposition || !selectedModule) return null
    const cleanSel = selectedModule.replace(/\\/g, '').replace(/^\/+|\/+$/g, '').toLowerCase()
    if (!cleanSel) return null
    const exact = cellComposition.modules.find(m => m.path.toLowerCase() === cleanSel)
    if (exact) return exact
    let cur = cleanSel
    while (cur.includes('/')) {
      cur = cur.slice(0, cur.lastIndexOf('/'))
      const anc = cellComposition.modules.find(m => m.path.toLowerCase() === cur)
      if (anc) return anc
    }
    return null
  }, [cellComposition, selectedModule])

  const vth = activeMetricSlice.slice?.vth || {}
  const lvtReg = num(vth.vt_lvt_pct)
  const lvtLlp = num(vth.vt_lvt_llp_pct)
  const rvtReg = num(vth.vt_rvt_pct)
  const rvtLlp = num(vth.vt_rvt_llp_pct)
  const hvtReg = num(vth.vt_hvt_pct)
  const hvtLlp = num(vth.vt_hvt_llp_pct)
  const lvt = round1(lvtReg + lvtLlp)
  const rvt = round1(rvtReg + rvtLlp)
  const hvt = round1(hvtReg + hvtLlp)
  const hasLvtValue = vth.vt_lvt_pct != null || vth.vt_lvt_llp_pct != null
  const hasRvtValue = vth.vt_rvt_pct != null || vth.vt_rvt_llp_pct != null
  const hasHvtValue = vth.vt_hvt_pct != null || vth.vt_hvt_llp_pct != null
  const hasSliceLlp = lvtLlp > 0 || rvtLlp > 0 || hvtLlp > 0
  const vthBarTotal = lvt + rvt + hvt
  const vthBarScale = vthBarTotal > 100 ? 100 / vthBarTotal : 1

  const drv = activeMetricSlice.slice?.drive || {}
  const sumDrvBins = (keys: readonly string[]): number | null => {
    const bins = drv.bins
    if (!bins) return null
    let total = 0
    let found = false
    for (const k of keys) {
      const raw = bins[k]
      if (raw == null || raw === '') continue
      const n = Number(raw)
      if (Number.isFinite(n)) {
        total += n
        found = true
      }
    }
    return found ? round1(clamp(total, 0, 100)) : null
  }
  const drvSub1xVal = drv.drv_sub1x_pct ?? sumDrvBins(['D0P5', 'D0P7']) ?? scene?.stats?.drive_sub1x_area_pct ?? null
  const drvD1d3Val = drv.drv_d1_d3_pct ?? sumDrvBins(['D1', 'D2', 'D3']) ?? scene?.stats?.drive_d1_d3_area_pct ?? null
  const drvD4PlusVal = drv.drv_d4_plus_pct ?? sumDrvBins(['D4', 'D5', 'D6', 'D7', 'D8', 'D10', 'D12', 'D14', 'D16']) ?? scene?.stats?.drive_d4_plus_area_pct ?? null
  const drvD8PlusVal = sumDrvBins(['D8', 'D10', 'D12', 'D14', 'D16']) ?? (scene?.stats?.drive_d8_plus_area_pct != null ? scene.stats.drive_d8_plus_area_pct : null)
  const drvSub1x = num(drvSub1xVal)
  const drvD1d3 = num(drvD1d3Val)
  const drvD4Plus = num(drvD4PlusVal)
  const drvD8Plus = Math.min(drvD4Plus, num(drvD8PlusVal))
  const drvD4ToD7 = Math.max(0, drvD4Plus - drvD8Plus)
  const drvBarTotal = drvSub1x + drvD1d3 + drvD4Plus
  const drvBarScale = drvBarTotal > 100 ? 100 / drvBarTotal : 1

  const drvMeanX: number | null = useMemo(() => {
    if (scene?.stats?.drive_mean_x != null && Number.isFinite(Number(scene.stats.drive_mean_x)) && Number(scene.stats.drive_mean_x) > 0) {
      return round1(Number(scene.stats.drive_mean_x))
    }
    if (drvBarTotal <= 0) return null
    const est = drvD8PlusVal != null
      ? (drvSub1x * 0.65 + drvD1d3 * 1.75 + drvD4ToD7 * 4.8 + drvD8Plus * 10.6) / drvBarTotal
      : (drvSub1x * 0.65 + drvD1d3 * 1.75 + drvD4Plus * 5.2) / drvBarTotal
    return round1(est)
  }, [scene?.stats?.drive_mean_x, drvBarTotal, drvD8PlusVal, drvSub1x, drvD1d3, drvD4ToD7, drvD8Plus, drvD4Plus])

  const drvBins = Object.entries(drv.bins || {})

  const drvClockSplit = useMemo(() => {
    if (!scene) return null
    const g = scene.density_grid_size
    const expected = g > 0 ? g * g : 0
    const dg = scene.drive_density_grids
    if (
      expected <= 0
      || !dg
      || !Array.isArray(dg.d4_plus) || dg.d4_plus.length !== expected
      || !Array.isArray(dg.logic_d4_plus) || dg.logic_d4_plus.length !== expected
      || !dg.logic_d4_plus.some(v => v > 0)
    ) {
      return null
    }
    const dens = scene.density_grid.length === expected ? scene.density_grid : null
    let allSum = 0
    let logicSum = 0
    let wSum = 0
    for (let i = 0; i < expected; i++) {
      const a = Number(dg.d4_plus[i]) || 0
      const l = Number(dg.logic_d4_plus[i]) || 0
      const d = dens ? (Number(dens[i]) || 0) : 100
      if (d <= 0 && a <= 0 && l <= 0) continue
      const w = Math.max(1, d)
      allSum += a * w
      logicSum += l * w
      wSum += w
    }
    if (wSum <= 0) return null
    const allPct = round1(allSum / wSum)
    const logicPct = round1(logicSum / wSum)
    const clockDiffPct = Math.max(0, round1(allPct - logicPct))
    return { allPct, logicPct, clockDiffPct }
  }, [scene])

  const driveModuleRankingsRaw = useMemo(() => {
    if (!scene || !canShowDriveHeatmap) return []
    const g = scene.density_grid_size
    const expected = g > 0 ? g * g : 0
    const dg = scene.drive_density_grids
    const hasDefGrid = Boolean(
      expected > 0
      && dg
      && Array.isArray(dg.d4_plus) && dg.d4_plus.length === expected
      && dg.d4_plus.some(v => v > 0),
    )
    let sub1xArr: Float32Array | null = null
    let d1d3Arr: Float32Array | null = null
    let d4Arr: Float32Array | null = null
    let d8Arr: Float32Array | null = null
    let meanXArr: Float32Array | null = null
    let lvtArr: Float32Array | null = null
    if (hasDefGrid && dg) {
      sub1xArr = new Float32Array(expected)
      d1d3Arr = new Float32Array(expected)
      d4Arr = new Float32Array(expected)
      meanXArr = new Float32Array(expected)
      const hasD8 = Array.isArray(dg.d8_plus) && dg.d8_plus.length === expected && dg.d8_plus.some(v => v > 0)
      const hasMx = Array.isArray(dg.mean_x10) && dg.mean_x10.length === expected && dg.mean_x10.some(v => v > 0)
      if (hasD8) d8Arr = new Float32Array(expected)
      const vtL = scene.vt_density_grids?.lvt
      const vtLL = scene.vt_density_grids?.lvt_llp
      const hasDefLvt = Boolean(
        (Array.isArray(vtL) && vtL.length === expected && vtL.some(v => v > 0))
        || (Array.isArray(vtLL) && vtLL.length === expected && vtLL.some(v => v > 0)),
      )
      if (hasDefLvt) lvtArr = new Float32Array(expected)
      for (let i = 0; i < expected; i++) {
        const s = (dg.sub1x?.[i] ?? 0) / 100
        const m = (dg.d1_d3?.[i] ?? 0) / 100
        const h = (dg.d4_plus?.[i] ?? 0) / 100
        const d8 = hasD8 ? Math.min(h, (dg.d8_plus?.[i] ?? 0) / 100) : 0
        sub1xArr[i] = s
        d1d3Arr[i] = m
        d4Arr[i] = h
        if (d8Arr) d8Arr[i] = d8
        if (lvtArr) lvtArr[i] = Math.min(1, ((vtL?.[i] ?? 0) + (vtLL?.[i] ?? 0)) / 100)
        const tot = s + m + h
        meanXArr[i] = hasMx && (dg.mean_x10?.[i] ?? 0) > 0
          ? (dg.mean_x10![i] / 10)
          : (tot > 0.01 ? (s * 0.65 + m * 1.75 + Math.max(0, h - d8) * 4.8 + d8 * 10.6) / tot : 0)
      }
    }
    return computeDriveModuleRankings(
      scene,
      metrics,
      'all',
      sub1xArr,
      d1d3Arr,
      d4Arr,
      d8Arr,
      meanXArr,
      hasDefGrid ? g : 0,
      hasDefGrid ? g : 0,
      raw => {
        if (raw === null || raw === undefined || raw === '') return null
        const n = Number(raw)
        return Number.isFinite(n) ? clamp(n, 0, 100) : null
      },
      {
        lvtBins: lvtArr,
        ppaContext,
        vtTargetLvtPct: vtTargetThresholds.targetPct,
      },
    )
  }, [scene, metrics, canShowDriveHeatmap, ppaContext, vtTargetThresholds.targetPct, t])

  const hasDriveModulePower = useMemo(
    () => driveModuleRankingsRaw.some(m => m.powerMw !== null),
    [driveModuleRankingsRaw],
  )
  const effectiveDriveModSort: DriveModuleSortMode =
    driveModSort === 'power' && !hasDriveModulePower ? 'impact' : driveModSort
  const driveModuleRankings = useMemo(
    () => sortDriveModuleRankings(driveModuleRankingsRaw, effectiveDriveModSort).slice(0, 6),
    [driveModuleRankingsRaw, effectiveDriveModSort],
  )

  const rootD4PlusPct = useMemo(() => {
    const rDrv = metrics?.root?.drive
    if (rDrv?.drv_d4_plus_pct != null && Number.isFinite(Number(rDrv.drv_d4_plus_pct))) {
      return round1(Number(rDrv.drv_d4_plus_pct))
    }
    if (scene?.stats?.drive_d4_plus_area_pct != null && Number.isFinite(Number(scene.stats.drive_d4_plus_area_pct))) {
      return round1(Number(scene.stats.drive_d4_plus_area_pct))
    }
    return null
  }, [metrics?.root?.drive, scene?.stats?.drive_d4_plus_area_pct])

  const selectedDriveModuleInfo = useMemo(() => {
    if (!activeMetricSlice.matchedPath) return null
    const clean = activeMetricSlice.matchedPath.replace(/^\/+|\/+$/g, '').toLowerCase()
    return driveModuleRankingsRaw.find(m => m.path.toLowerCase() === clean) ?? null
  }, [activeMetricSlice.matchedPath, driveModuleRankingsRaw])

  return (
    <div className="fp-tab-body">
      <section className="fp-card">
        <div className="fp-card-head fp-metric-head">
          <strong className="fp-metric-slice-label" title={activeMetricSlice.label}>{activeMetricSlice.label}</strong>
          {availableUploads.length > 0 && (
            <select className="fp-upload-select" value={selectedUploadId} onChange={e => onSelectUploadId(e.target.value)}>
              {availableUploads.map(u => {
                const stepTag = (u.step || u.design_stage) ? `[${String(u.step || u.design_stage).toUpperCase()}] ` : ''
                return <option key={u.id} value={u.id}>{stepTag}{u.process_label} · {u.original_filename}</option>
              })}
            </select>
          )}
        </div>
        {metrics && metrics.instances.length > 0 && (
          <select className="fp-inst-select" value={activeMetricSlice.matchedPath} onChange={e => onSelectModule(e.target.value)}>
            <option value="">{t('블록 전체 (Root 요약)')}</option>
            {metrics.instances.map(inst => (
              <option key={inst.path} value={inst.path}>{'  '.repeat(Math.max(0, inst.depth - 1))}{inst.path}</option>
            ))}
          </select>
        )}
      </section>

      {metrics?.stage_mismatch && (
        <section className="fp-card" style={{ borderColor: 'var(--warn, #d97706)', background: 'rgba(245, 158, 11, 0.08)' }}>
          <strong style={{ fontSize: '12px', color: 'var(--warn, #b45309)' }}>{t('단계 불일치 주의')}</strong>
          <p className="text-muted-foreground" style={{ fontSize: '11px', marginTop: '4px' }}>
            {metrics.fallback_block_latest
              ? t('현재 버전과 일치하는 Area/Power CSV가 없어 같은 블록의 최신 CSV를 대체 표시 중입니다.')
              : t('연결된 CSV 단계({{areaDesignStage}})와 도면 단계({{fpDesignStage}})가 다릅니다. 계층 구조가 일부 어긋날 수 있습니다.', { areaDesignStage: String(metrics.area_design_stage || '?').toUpperCase(), fpDesignStage: String(metrics.fp_design_stage || '?').toUpperCase() })}
          </p>
        </section>
      )}

      {cellComposition && cellComposition.has_area_breakdown && (() => {
        const mod = activeCompModule
        const tot = cellComposition.totals
        const den = cellComposition.denominators
        const scopeLabel = mod ? `Instance: ${mod.path}` : t('블록 전체 (DEF/DAFPCELL)')
        const combA = mod ? mod.comb_area_um2 : (tot.comb.area_um2 ?? 0)
        const ffA = mod ? mod.ff_area_um2 : (tot.ff.area_um2 ?? 0)
        const latA = mod ? mod.lat_area_um2 : (tot.lat.area_um2 ?? 0)
        const clkA = mod ? mod.clk_area_um2 : (tot.clk.area_um2 ?? 0)
        const stdA = mod ? mod.cell_area_um2 : (den.std_cell_area_um2 || (combA + ffA + latA + clkA))
        const combPct = mod ? (mod.comb_area_pct ?? 0) : (tot.comb.pct_of_std ?? 0)
        const ffPct = mod ? (mod.ff_area_pct ?? 0) : (tot.ff.pct_of_std ?? 0)
        const latPct = stdA > 0 ? round1((latA / stdA) * 100) : 0
        const clkPct = mod ? (mod.clk_area_pct ?? 0) : (tot.clk.pct_of_std ?? 0)
        const combCnt = mod ? mod.comb_count : tot.comb.count
        const ffCnt = mod ? mod.ff_count : tot.ff.count
        const latCnt = mod ? mod.lat_count : tot.lat.count
        const clkCnt = mod ? mod.clk_count : tot.clk.count
        const combLvt = mod ? mod.comb_lvt_pct : tot.comb.vth?.lvt_all_pct
        const ffLvt = mod ? mod.ff_lvt_pct : tot.ff.vth?.lvt_all_pct
        const combD4 = mod ? mod.comb_d4_plus_pct : tot.comb.drive?.d4_plus_pct
        const ffD4 = mod ? mod.ff_d4_plus_pct : tot.ff.drive?.d4_plus_pct
        const ffPctOfTotal = !mod ? tot.ff.pct_of_total_cell : (den.total_cell_area_um2 > 0 ? round1((ffA / den.total_cell_area_um2) * 100) : null)
        const ffPctOfDie = !mod ? tot.ff.pct_of_die : (den.die_area_um2 > 0 ? round1((ffA / den.die_area_um2) * 100) : null)
        return (
          <section className="fp-card" aria-label={t('Combi · F/F · Latch · Clock 셀 면적 구성')}>
            <div className="fp-card-head">
              <div>
                <h4>{t('Combi · F/F 면적 구성')}</h4>
                <small className="fp-card-sub" title={scopeLabel}>{scopeLabel}</small>
              </div>
              {onToggleDensityMap && canShowKindRatioHeatmap && (
                <button
                  type="button"
                  className={`fp-vt-llp-toggle${activeDensityMap === 'cell_kind_ratio' ? ' is-active' : ''}`}
                  aria-pressed={activeDensityMap === 'cell_kind_ratio'}
                  title={t('도면 위에서 구역별 Combi vs F/F 면적 비율을 히트맵으로 확인합니다')}
                  onClick={() => onToggleDensityMap(activeDensityMap === 'cell_kind_ratio' ? 'off' : 'cell_kind_ratio')}
                >
                  {activeDensityMap === 'cell_kind_ratio' ? t('Combi/FF 끄기') : t('Combi/FF 맵')}
                </button>
              )}
            </div>

            <div className="fp-vth-bar" aria-label={t('Combi · F/F · Latch · Clock 면적 비중 바')} style={{ marginBottom: 6 }}>
              {combPct > 0 && <span style={{ width: `${Math.min(100, combPct)}%`, background: '#3b82f6' }} title={`Combi ${combPct.toFixed(1)}%`} />}
              {ffPct > 0 && <span style={{ width: `${Math.min(100, ffPct)}%`, background: '#ec4899' }} title={`F/F ${ffPct.toFixed(1)}%`} />}
              {latPct > 0 && <span style={{ width: `${Math.min(100, latPct)}%`, background: '#a855f7' }} title={`Latch ${latPct.toFixed(1)}%`} />}
              {clkPct > 0 && <span style={{ width: `${Math.min(100, clkPct)}%`, background: '#14b8a6' }} title={`Clock ${clkPct.toFixed(1)}%`} />}
            </div>

            <div className="fp-vth-legend" style={{ marginBottom: 8, flexWrap: 'wrap', gap: '4px 10px' }}>
              <span><i style={{ background: '#3b82f6' }} />Combi <b>{combPct.toFixed(1)}%</b></span>
              <span><i style={{ background: '#ec4899' }} />F/F <b>{ffPct.toFixed(1)}%</b></span>
              {latA > 0 && <span><i style={{ background: '#a855f7' }} />Latch <b>{latPct.toFixed(1)}%</b></span>}
              {clkA > 0 && <span><i style={{ background: '#14b8a6' }} />Clock <b>{clkPct.toFixed(1)}%</b></span>}
            </div>

            <div className="fp-metric-grid" style={{ marginBottom: 6 }}>
              <div>
                <span>{t('F/F 면적 (Logic 대비)')}</span>
                <strong>{fmtMetric(ffA, ' µm²')} ({ffPct.toFixed(1)}%)</strong>
              </div>
              <div>
                <span>{t('Combi 면적 (Logic 대비)')}</span>
                <strong>{fmtMetric(combA, ' µm²')} ({combPct.toFixed(1)}%)</strong>
              </div>
              <div>
                <span>{t('F/F 비중 (전체셀 / Die)')}</span>
                <strong>
                  {ffPctOfTotal != null ? `${ffPctOfTotal.toFixed(1)}%` : '—'}
                  {' / '}
                  {ffPctOfDie != null ? `${ffPctOfDie.toFixed(1)}%` : '—'}
                </strong>
              </div>
              <div>
                <span>{t('셀 수 (Combi / F/F)')}</span>
                <strong>{combCnt.toLocaleString()} / {ffCnt.toLocaleString()}</strong>
              </div>
              {(clkCnt > 0 || latCnt > 0) && (
                <div className="col-span-2">
                  <span>Clock · Latch</span>
                  <strong>
                    Clock {fmtMetric(clkA, ' µm²')} ({clkCnt.toLocaleString()})
                    {latCnt > 0 ? ` · Latch ${fmtMetric(latA, ' µm²')} (${latCnt.toLocaleString()})` : ''}
                  </strong>
                </div>
              )}
            </div>

            {(combLvt != null || ffLvt != null || combD4 != null || ffD4 != null) && (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 1fr',
                  gap: 6,
                  paddingTop: 6,
                  borderTop: '1px dashed var(--line, rgba(148,163,184,0.28))',
                  fontSize: 11,
                }}
              >
                <div>
                  <span className="text-muted">Combi LVT / D4+</span>
                  <div><b>{combLvt != null ? `${combLvt.toFixed(1)}%` : '—'}</b> / <b>{combD4 != null ? `${combD4.toFixed(1)}%` : '—'}</b></div>
                </div>
                <div>
                  <span className="text-muted">F/F LVT / D4+</span>
                  <div><b>{ffLvt != null ? `${ffLvt.toFixed(1)}%` : '—'}</b> / <b>{ffD4 != null ? `${ffD4.toFixed(1)}%` : '—'}</b></div>
                </div>
              </div>
            )}
          </section>
        )
      })()}

      {activeMetricSlice.slice ? (
        <>
          <section className="fp-card">
            <h4>Area · Gate Count</h4>
            <div className="fp-metric-grid">
              <div><span>Total Area</span><strong>{fmtMetric(activeMetricSlice.slice.area.total_area, ' µm²')}</strong></div>
              <div><span>Logic Area</span><strong>{fmtMetric(activeMetricSlice.slice.area.logic_area, ' µm²')}</strong></div>
              <div><span>SRAM Area</span><strong>{fmtMetric(activeMetricSlice.slice.area.sram_area, ' µm²')}</strong></div>
              <div><span>{t('CTS 비중')}</span><strong>{fmtMetric(activeMetricSlice.slice.area.cts_area_pct, '%')}</strong></div>
              {activeMetricSlice.slice.area.gate_count != null && (
                <div className="col-span-2"><span>{t('환산 Gate Count')}</span><strong>{fmtMetric(activeMetricSlice.slice.area.gate_count, ' G')}</strong></div>
              )}
            </div>
          </section>

          {activeMetricSlice.slice.power && (activeMetricSlice.slice.power.total_mw != null || activeMetricSlice.slice.power.internal_mw != null) && (
            <section className="fp-card">
              <div className="fp-card-head">
                <h4>Power (mW)</h4>
                {onToggleDensityMap && (
                  <button
                    type="button"
                    className={`fp-vt-llp-toggle${activeDensityMap === 'power_density' ? ' is-active' : ''}`}
                    onClick={() => onToggleDensityMap(activeDensityMap === 'power_density' ? 'off' : 'power_density')}
                  >
                    {activeDensityMap === 'power_density' ? t('Power 히트맵 끄기') : t('Power 히트맵')}
                  </button>
                )}
              </div>
              <div className="fp-metric-grid">
                <div><span>Total</span><strong>{fmtMetric(activeMetricSlice.slice.power.total_mw, ' mW')}</strong></div>
                <div><span>Internal</span><strong>{fmtMetric(activeMetricSlice.slice.power.internal_mw, ' mW')}</strong></div>
                <div><span>Switching</span><strong>{fmtMetric(activeMetricSlice.slice.power.switching_mw, ' mW')}</strong></div>
                <div><span>Leakage</span><strong>{fmtMetric(activeMetricSlice.slice.power.leakage_mw, ' mW')}</strong></div>
                {activeMetricSlice.slice.power.logic_mw != null && <div><span>Logic</span><strong>{fmtMetric(activeMetricSlice.slice.power.logic_mw, ' mW')}</strong></div>}
                {activeMetricSlice.slice.power.sram_mw != null && <div><span>SRAM</span><strong>{fmtMetric(activeMetricSlice.slice.power.sram_mw, ' mW')}</strong></div>}
                {activeMetricSlice.slice.power.comb_mw != null && <div><span>Combi</span><strong>{fmtMetric(activeMetricSlice.slice.power.comb_mw, ' mW')}</strong></div>}
                {activeMetricSlice.slice.power.seq_mw != null && <div><span>Seq (F/F)</span><strong>{fmtMetric(activeMetricSlice.slice.power.seq_mw, ' mW')}</strong></div>}
                {activeMetricSlice.slice.power.cts_mw != null && <div><span>CTS (Clock)</span><strong>{fmtMetric(activeMetricSlice.slice.power.cts_mw, ' mW')}</strong></div>}
              </div>
            </section>
          )}

          <section className="fp-card">
            <div className="fp-card-head">
              <div>
                <h4>{t('Vth (LVT Ratio) 분포')}</h4>
                <small className="fp-card-sub">{t('Std-cell 전용 면적 기준')}</small>
              </div>
              <div className="fp-vth-head-right">
                <strong>LVT {hasLvtValue ? `${formatVtPct(lvt)}%` : '-'}</strong>
                {hasLvtValue && (() => {
                  const delta = round1(lvt - vtTargetThresholds.targetPct)
                  if (lvt >= vtTargetThresholds.targetPct) {
                    return (
                      <span
                        className="fp-vth-status-badge is-over"
                        title={t('블록 목표 LVT({{targetPct}}%) 대비 +{{delta}}%p 초과', { targetPct: formatVtPct(vtTargetThresholds.targetPct), delta: formatVtPct(delta) })}
                      >
                        {t('초과 +{{delta}}%p', { delta: formatVtPct(delta) })}
                      </span>
                    )
                  }
                  if (lvt >= vtTargetThresholds.nearPct) {
                    return (
                      <span
                        className="fp-vth-status-badge is-near"
                        title={t('블록 목표 LVT({{targetPct}}%) 근접 구간 (≥{{nearPct}}%)', { targetPct: formatVtPct(vtTargetThresholds.targetPct), nearPct: formatVtPct(vtTargetThresholds.nearPct) })}
                      >
                        {t('목표 근접')}
                      </span>
                    )
                  }
                  return (
                    <span
                      className="fp-vth-status-badge is-safe"
                      title={t('블록 목표 LVT({{targetPct}}%) 이내', { targetPct: formatVtPct(vtTargetThresholds.targetPct) })}
                    >
                      {t('목표 이내')}
                    </span>
                  )
                })()}
              </div>
            </div>
            <div className="fp-vth-bar-wrap">
              <div className="fp-vth-bar" aria-label={vtSplitLlp ? t('Vth 세부 비율 바 (LLP 구분)') : t('Vth 비율 바')}>
                {vtSplitLlp ? (
                  <>
                    {lvtReg > 0 && <span style={{ width: `${lvtReg * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.lvt.color }} title={`LVT ${formatVtPct(lvtReg)}%`} />}
                    {lvtLlp > 0 && <span style={{ width: `${lvtLlp * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.lvt_llp.color }} title={`LVT_LLP ${formatVtPct(lvtLlp)}%`} />}
                    {rvtReg > 0 && <span style={{ width: `${rvtReg * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.rvt.color }} title={`RVT ${formatVtPct(rvtReg)}%`} />}
                    {rvtLlp > 0 && <span style={{ width: `${rvtLlp * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.rvt_llp.color }} title={`RVT_LLP ${formatVtPct(rvtLlp)}%`} />}
                    {hvtReg > 0 && <span style={{ width: `${hvtReg * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.hvt.color }} title={`HVT ${formatVtPct(hvtReg)}%`} />}
                    {hvtLlp > 0 && <span style={{ width: `${hvtLlp * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.hvt_llp.color }} title={`HVT_LLP ${formatVtPct(hvtLlp)}%`} />}
                  </>
                ) : (
                  <>
                    {lvt > 0 && <span style={{ width: `${lvt * vthBarScale}%`, background: '#f59e0b' }} title={`LVT ${formatVtPct(lvt)}%`} />}
                    {rvt > 0 && <span style={{ width: `${rvt * vthBarScale}%`, background: '#2563eb' }} title={`RVT ${formatVtPct(rvt)}%`} />}
                    {hvt > 0 && <span style={{ width: `${hvt * vthBarScale}%`, background: '#16a34a' }} title={`HVT ${formatVtPct(hvt)}%`} />}
                  </>
                )}
              </div>
              <span
                className="fp-vth-target-mark"
                style={{ left: `${Math.min(100, vtTargetThresholds.targetPct * vthBarScale)}%` }}
                title={t('블록 목표 LVT {{targetPct}}%{{isCustomTarget}}', { targetPct: formatVtPct(vtTargetThresholds.targetPct), isCustomTarget: vtTargetThresholds.isCustomTarget ? '' : ` ${t('(기본값)')}` })}
                aria-hidden="true"
              />
            </div>
            <div className="fp-vth-legend-bar">
              {!vtSplitLlp ? (
                <div className="fp-vth-legend">
                  <span><i style={{ background: '#f59e0b' }} />LVT {hasLvtValue ? `${formatVtPct(lvt)}%` : '-'}</span>
                  <span><i style={{ background: '#2563eb' }} />RVT {hasRvtValue ? `${formatVtPct(rvt)}%` : '-'}</span>
                  <span><i style={{ background: '#16a34a' }} />HVT {hasHvtValue ? `${formatVtPct(hvt)}%` : '-'}</span>
                </div>
              ) : (
                <span className="fp-vth-heatmap-lbl">{t('세부 분포 (일반 · LLP)')}</span>
              )}
              <button
                type="button"
                className={`fp-vt-llp-toggle${vtSplitLlp ? ' is-active' : ''}`}
                aria-pressed={vtSplitLlp}
                title={t('LVT_LLP · RVT_LLP · HVT_LLP를 일반 Vth와 구분해 상세히 봅니다 (히트맵 연동)')}
                onClick={() => onVtSplitLlpChange(!vtSplitLlp)}
              >
                {t('LLP 구분')}
              </button>
            </div>
            {vtSplitLlp && (
              <div className="fp-vth-llp-table" aria-label={t('Vth 세부 분포 (LLP 구분)')}>
                <div className="fp-vth-llp-row">
                  <span><i style={{ background: VT_DETAIL_CLASS_MAP.lvt.color }} />LVT <b>{fmtMetric(vth.vt_lvt_pct, '%')}</b></span>
                  <span><i style={{ background: VT_DETAIL_CLASS_MAP.lvt_llp.color }} />LVT_LLP <b>{vth.vt_lvt_llp_pct != null ? fmtMetric(vth.vt_lvt_llp_pct, '%') : '0%'}</b></span>
                  <em className="fp-vth-llp-sum">{t('합 {{lvt}}', { lvt: hasLvtValue ? `${formatVtPct(lvt)}%` : '-' })}</em>
                </div>
                <div className="fp-vth-llp-row">
                  <span><i style={{ background: VT_DETAIL_CLASS_MAP.rvt.color }} />RVT <b>{fmtMetric(vth.vt_rvt_pct, '%')}</b></span>
                  <span><i style={{ background: VT_DETAIL_CLASS_MAP.rvt_llp.color }} />RVT_LLP <b>{vth.vt_rvt_llp_pct != null ? fmtMetric(vth.vt_rvt_llp_pct, '%') : '0%'}</b></span>
                  <em className="fp-vth-llp-sum">{t('합 {{lvt}}', { lvt: hasRvtValue ? `${formatVtPct(rvt)}%` : '-' })}</em>
                </div>
                <div className="fp-vth-llp-row">
                  <span><i style={{ background: VT_DETAIL_CLASS_MAP.hvt.color }} />HVT <b>{fmtMetric(vth.vt_hvt_pct, '%')}</b></span>
                  <span><i style={{ background: VT_DETAIL_CLASS_MAP.hvt_llp.color }} />HVT_LLP <b>{vth.vt_hvt_llp_pct != null ? fmtMetric(vth.vt_hvt_llp_pct, '%') : '0%'}</b></span>
                  <em className="fp-vth-llp-sum">{t('합 {{lvt}}', { lvt: hasHvtValue ? `${formatVtPct(hvt)}%` : '-' })}</em>
                </div>
                {!hasSliceLlp && (
                  <small className="fp-vth-target-hint">{t('이 CSV에는 LLP 항목이 0%이거나 별도 기록되지 않았습니다.')}</small>
                )}
              </div>
            )}
            <VtTargetAndHeatmapBlock
              vtEditor={vtEditor}
              vtTargetThresholds={vtTargetThresholds}
              targetLvtPct={targetLvtPct}
              actualLvtPct={hasLvtValue ? lvt : null}
              activeDensityMap={activeDensityMap}
              canShowVtHeatmap={canShowVtHeatmap}
              ctsEnabled={ctsEnabled}
              onToggleDensityMap={onToggleDensityMap}
            />
          </section>

          <DriveStrengthCard
            hasSlice
            drvMeanX={drvMeanX}
            drvSub1xVal={drvSub1xVal}
            drvD1d3Val={drvD1d3Val}
            drvD4PlusVal={drvD4PlusVal}
            drvD8PlusVal={drvD8PlusVal}
            drvSub1x={drvSub1x}
            drvD1d3={drvD1d3}
            drvD4ToD7={drvD4ToD7}
            drvD8Plus={drvD8Plus}
            drvBarTotal={drvBarTotal}
            drvBarScale={drvBarScale}
            drvBins={drvBins}
            drvClockSplit={drvClockSplit}
            matchedPath={activeMetricSlice.matchedPath}
            rootD4PlusPct={rootD4PlusPct}
            selectedDriveModuleInfo={selectedDriveModuleInfo}
            activeDensityMap={activeDensityMap}
            canShowDriveHeatmap={canShowDriveHeatmap}
            onToggleDensityMap={onToggleDensityMap}
            driveModuleRankings={driveModuleRankings}
            effectiveDriveModSort={effectiveDriveModSort}
            hasDriveModulePower={hasDriveModulePower}
            onDriveModSortChange={onDriveModSortChange}
            onFocusModule={onFocusModule}
            onSelectModule={onSelectModule}
            onFocusCtsPoint={onFocusCtsPoint}
          />
        </>
      ) : (
        <>
          {(canShowVtHeatmap || vtEditor.canPersistTargetLvt) && (
            <section className="fp-card">
              <div className="fp-card-head">
                <div>
                  <h4>{t('Vth 목표 · Std-cell 히트맵')}</h4>
                  <small className="fp-card-sub">{t('Std-cell 전용 면적 기준')}</small>
                </div>
                <button
                  type="button"
                  className={`fp-vt-llp-toggle${vtSplitLlp ? ' is-active' : ''}`}
                  aria-pressed={vtSplitLlp}
                  title={t('LVT_LLP · RVT_LLP · HVT_LLP 구분 보기 켜기/끄기')}
                  onClick={() => onVtSplitLlpChange(!vtSplitLlp)}
                >
                  {t('LLP 구분')}
                </button>
              </div>
              <VtTargetAndHeatmapBlock
                vtEditor={vtEditor}
                vtTargetThresholds={vtTargetThresholds}
                targetLvtPct={targetLvtPct}
                activeDensityMap={activeDensityMap}
                canShowVtHeatmap={canShowVtHeatmap}
                ctsEnabled={ctsEnabled}
                onToggleDensityMap={onToggleDensityMap}
              />
            </section>
          )}
          {canShowDriveHeatmap && (
            <DriveStrengthCard
              hasSlice={false}
              drvMeanX={drvMeanX}
              drvSub1xVal={drvSub1xVal}
              drvD1d3Val={drvD1d3Val}
              drvD4PlusVal={drvD4PlusVal}
              drvD8PlusVal={drvD8PlusVal}
              drvSub1x={drvSub1x}
              drvD1d3={drvD1d3}
              drvD4ToD7={drvD4ToD7}
              drvD8Plus={drvD8Plus}
              drvBarTotal={drvBarTotal}
              drvBarScale={drvBarScale}
              drvBins={drvBins}
              drvClockSplit={drvClockSplit}
              matchedPath=""
              rootD4PlusPct={rootD4PlusPct}
              selectedDriveModuleInfo={null}
              activeDensityMap={activeDensityMap}
              canShowDriveHeatmap={canShowDriveHeatmap}
              onToggleDensityMap={onToggleDensityMap}
              driveModuleRankings={driveModuleRankings}
              effectiveDriveModSort={effectiveDriveModSort}
              hasDriveModulePower={hasDriveModulePower}
              onDriveModSortChange={onDriveModSortChange}
              onFocusModule={onFocusModule}
              onSelectModule={onSelectModule}
              onFocusCtsPoint={onFocusCtsPoint}
            />
          )}
          <p className="text-muted-foreground">{t('이 블록에 연결된 Area/Power CSV가 있으면 Area · LVT · Drive 분포가 자동 표시됩니다.')}</p>
        </>
      )}

      {ppaContext && (ppaContext.has_comparison || ppaContext.tracking) && (
        <section className="fp-card" aria-label={t('PPA 비교 및 AI 이상치 연동')}>
          <div className="fp-card-head">
            <h4>{t('PPA 비교 · AI 이상치')}</h4>
            {ppaContext.tracking && (
              <small className="fp-card-sub">
                {t('{{netVer}} · 완료 {{completedSlots}}/{{slotCount}}', { netVer: ppaContext.tracking.net_ver || t('추적'), completedSlots: ppaContext.tracking.completed_slots, slotCount: ppaContext.tracking.slot_count })}
              </small>
            )}
          </div>
          {ppaContext.root_delta && (
            <div className="fp-metric-grid" style={{ marginBottom: '8px' }}>
              <div>
                <span>Logic Area Δ</span>
                <strong>
                  {ppaContext.root_delta.logic_area_delta_pct != null
                    ? `${ppaContext.root_delta.logic_area_delta_pct >= 0 ? '+' : ''}${ppaContext.root_delta.logic_area_delta_pct}%`
                    : '-'}
                </strong>
              </div>
              <div>
                <span>Total Power Δ</span>
                <strong>
                  {ppaContext.root_delta.power_delta_mw != null
                    ? `${ppaContext.root_delta.power_delta_mw >= 0 ? '+' : ''}${ppaContext.root_delta.power_delta_mw} mW`
                    : '-'}
                  {ppaContext.root_delta.power_delta_pct != null
                    ? ` (${ppaContext.root_delta.power_delta_pct >= 0 ? '+' : ''}${ppaContext.root_delta.power_delta_pct}%)`
                    : ''}
                </strong>
              </div>
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '8px' }}>
            {onToggleDensityMap && ppaContext.per_hier_deltas.some(d => d.power_delta_pct != null) && (
              <button
                type="button"
                className={`fp-vt-llp-toggle${activeDensityMap === 'ppa_power_delta' ? ' is-active' : ''}`}
                onClick={() => onToggleDensityMap(activeDensityMap === 'ppa_power_delta' ? 'off' : 'ppa_power_delta')}
              >
                {t('Power Δ 히트맵')}
              </button>
            )}
            {onToggleDensityMap && ppaContext.per_hier_deltas.some(d => d.area_delta_pct != null) && (
              <button
                type="button"
                className={`fp-vt-llp-toggle${activeDensityMap === 'ppa_area_delta' ? ' is-active' : ''}`}
                onClick={() => onToggleDensityMap(activeDensityMap === 'ppa_area_delta' ? 'off' : 'ppa_area_delta')}
              >
                {t('Area Δ 히트맵')}
              </button>
            )}
            {onHighlightPpaFindings && (ppaContext.triage?.findings?.length ?? 0) > 0 && (
              <button
                type="button"
                className="fp-vt-llp-toggle"
                onClick={() => onHighlightPpaFindings(['unexpected', 'needs_review'])}
                title={t('이상·확인 필요 모듈을 도면에 색상으로 일괄 하이라이트')}
              >
                {t('이상치 하이라이트 ({{unexpected}})', { unexpected: (ppaContext.triage?.counts?.unexpected ?? 0) + (ppaContext.triage?.counts?.needs_review ?? 0) })}
              </button>
            )}
            {onOpenPpaSplitCompare && ppaContext.baseline_fp_version_id && (
              <button
                type="button"
                className="fp-vt-llp-toggle"
                onClick={onOpenPpaSplitCompare}
                title={t('기준 프로젝트/버전 도면과 현재 도면을 Split View로 나란히 비교')}
              >
                {t('기준 도면 Split 비교')}
              </button>
            )}
          </div>
          {ppaContext.triage && ppaContext.triage.findings.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '240px', overflowY: 'auto' }}>
              {ppaContext.triage.findings
                .filter(f => f.verdict === 'unexpected' || f.verdict === 'needs_review')
                .slice(0, 20)
                .map(f => {
                  const path = f.current_path || f.baseline_path || ''
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => {
                        if (path) {
                          if (onFocusPpaHier) onFocusPpaHier(path)
                          else onSelectModule(path)
                        }
                      }}
                      style={{
                        textAlign: 'left',
                        padding: '5px 7px',
                        borderRadius: '6px',
                        border: `1px solid ${f.verdict === 'unexpected' ? 'rgba(220,38,38,0.4)' : 'rgba(217,119,6,0.4)'}`,
                        background: f.verdict === 'unexpected' ? 'rgba(220,38,38,0.06)' : 'rgba(217,119,6,0.06)',
                        cursor: 'pointer',
                        fontSize: '11px',
                      }}
                      title={f.explanation}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '6px' }}>
                        <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          [{f.verdict === 'unexpected' ? t('이상') : t('확인')}] {path}
                        </strong>
                        <span style={{ flexShrink: 0, fontFamily: 'monospace' }}>
                          {f.power_delta_mw != null ? `${f.power_delta_mw >= 0 ? '+' : ''}${f.power_delta_mw}mW` : (f.area_delta_pct != null ? `${f.area_delta_pct >= 0 ? '+' : ''}${f.area_delta_pct}%` : '')}
                        </span>
                      </div>
                      {f.explanation && (
                        <div className="text-muted-foreground" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: '2px' }}>
                          {f.explanation}
                        </div>
                      )}
                    </button>
                  )
                })}
            </div>
          )}
        </section>
      )}
    </div>
  )
}
