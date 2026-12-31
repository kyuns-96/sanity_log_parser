import { clamp, round1, round2 } from '@/lib/math'
import {
  DEF_TO_ICC2,
  polygonArea,
  type FloorplanScene,
} from '../floorplanApi'
import {
  evaluateTopPlanCollisions,
  subblockAreaFactor,
  subblockGrossArea,
  TOP_BUS_PROTOCOLS,
  TOP_IO_INST,
  TOP_SUBBLOCK_PALETTE,
  type ResolvedTopBusGeometry,
  type TopBusLink,
  type TopBusProtocol,
  type TopCatalogBlock,
  type TopCatalogData,
  type TopFloorplanPlan,
  type TopSubblockBundle,
  type TopSubblockEntry,
} from './topCollisionAndEndpoints'
import i18n from '@/lib/i18n'

export type UtilSeverity = 'empty' | 'low' | 'ok' | 'warn' | 'critical' | 'overflow'

export interface SubblockUtilMetrics {
  grossAreaUm2: number
  coreAreaUm2: number
  macroAreaUm2: number
  availStdAreaUm2: number
  stdAreaUm2: number
  stdUtilPct: number | null
  totalUtilPct: number | null
  origStdUtilPct: number | null
  deltaStdUtilPct: number | null
  areaRatioVsOrig: number | null
  severity: UtilSeverity
  statusLabel: string
}

export interface TopPlanSummaryMetrics {
  dieAreaUm2: number
  subblockGrossAreaUm2: number
  packingRatioPct: number
  freeChannelAreaUm2: number
  freeChannelPct: number
  totalStdAreaUm2: number
  totalMacroAreaUm2: number
  weightedStdUtilPct: number | null
  weightedTotalUtilPct: number | null
  totalBusCount: number
  totalBusBits: number
  totalBusManhattanUm: number
  detourBusCount: number
  overUtilBlockCount: number
}

// ---------------------------------------------------------------------------
// Utilization Calculator (Std Util + Total Util + Auto-Fit Size)
// ---------------------------------------------------------------------------

export function computeSubblockUtil(
  sb: TopSubblockEntry,
  planTargetUtilPct = 70,
): SubblockUtilMetrics {
  const grossAreaUm2 = subblockGrossArea(sb)
  const m = Math.max(0, sb.core_margin_um || 0)
  const effW = Math.max(0, sb.width - 2 * m)
  const effH = Math.max(0, sb.height - 2 * m)
  const areaFactor = subblockAreaFactor(sb)
  const coreAreaUm2 = m > 0 ? effW * effH * areaFactor : grossAreaUm2

  const stdAreaUm2 = Math.max(0, sb.est_std_area_um2 || 0)
  const macroAreaUm2 = Math.max(0, sb.est_macro_area_um2 || 0)
  const availStdAreaUm2 = coreAreaUm2 - macroAreaUm2

  let stdUtilPct: number | null = null
  let totalUtilPct: number | null = null

  if (coreAreaUm2 > 0) {
    totalUtilPct = ((stdAreaUm2 + macroAreaUm2) / coreAreaUm2) * 100
  }
  if (stdAreaUm2 === 0 && macroAreaUm2 === 0) {
    stdUtilPct = coreAreaUm2 > 0 ? 0 : null
  } else if (availStdAreaUm2 > 1e-3) {
    stdUtilPct = (stdAreaUm2 / availStdAreaUm2) * 100
  } else if (stdAreaUm2 > 0 || macroAreaUm2 > coreAreaUm2) {
    stdUtilPct = 999
  } else {
    stdUtilPct = 0
  }

  let origStdUtilPct: number | null = null
  let deltaStdUtilPct: number | null = null
  let areaRatioVsOrig: number | null = null
  if (sb.orig_db_width && sb.orig_db_height && sb.orig_db_width > 0 && sb.orig_db_height > 0) {
    const origGross = sb.orig_db_width * sb.orig_db_height * areaFactor
    const origEffW = Math.max(0, sb.orig_db_width - 2 * m)
    const origEffH = Math.max(0, sb.orig_db_height - 2 * m)
    const origCore = m > 0 ? origEffW * origEffH * areaFactor : origGross
    const origAvail = origCore - macroAreaUm2
    if (origGross > 0) areaRatioVsOrig = grossAreaUm2 / origGross
    if (origAvail > 1e-3) {
      origStdUtilPct = (stdAreaUm2 / origAvail) * 100
      if (stdUtilPct !== null && stdUtilPct < 999) {
        deltaStdUtilPct = stdUtilPct - origStdUtilPct
      }
    }
  }

  const target = sb.target_util_pct ?? planTargetUtilPct
  let severity: UtilSeverity = 'empty'
  let statusLabel = i18n.t('면적 미입력')
  if (stdAreaUm2 === 0 && macroAreaUm2 === 0) {
    severity = 'empty'
    statusLabel = i18n.t('면적 미입력')
  } else if (availStdAreaUm2 <= 0 || (stdUtilPct !== null && stdUtilPct > 100)) {
    severity = 'overflow'
    statusLabel = availStdAreaUm2 <= 0 ? i18n.t('Macro 면적 초과') : i18n.t('100% 초과')
  } else if (stdUtilPct !== null && stdUtilPct > Math.max(85, target + 12)) {
    severity = 'critical'
    statusLabel = i18n.t('과밀 위험')
  } else if (stdUtilPct !== null && stdUtilPct > Math.max(75, target + 5)) {
    severity = 'warn'
    statusLabel = i18n.t('주의')
  } else if (stdUtilPct !== null && stdUtilPct < Math.max(40, target - 20)) {
    severity = 'low'
    statusLabel = i18n.t('여유 과다')
  } else {
    severity = 'ok'
    statusLabel = i18n.t('적정')
  }

  return {
    grossAreaUm2,
    coreAreaUm2,
    macroAreaUm2,
    availStdAreaUm2,
    stdAreaUm2,
    stdUtilPct,
    totalUtilPct,
    origStdUtilPct,
    deltaStdUtilPct,
    areaRatioVsOrig,
    severity,
    statusLabel,
  }
}

export function utilSeverityColor(severity: UtilSeverity): string {
  switch (severity) {
    case 'overflow': return '#b91c1c'
    case 'critical': return '#dc2626'
    case 'warn': return '#d97706'
    case 'ok': return '#16a34a'
    case 'low': return '#0284c7'
    default: return '#64748b'
  }
}

export function computeAutoFitSize(
  sb: TopSubblockEntry,
  targetUtilPct: number,
  axis: 'both' | 'width' | 'height' = 'both',
  minSize?: { minWidth?: number; minHeight?: number },
): { width: number; height: number } | null {
  const target = clamp(targetUtilPct, 10, 98)
  const stdArea = Math.max(0, sb.est_std_area_um2 || 0)
  const macroArea = Math.max(0, sb.est_macro_area_um2 || 0)
  if (stdArea <= 0 && macroArea <= 0) return null
  const reqCoreArea = macroArea + (stdArea / (target / 100))
  const areaFactor = subblockAreaFactor(sb)
  const m = Math.max(0, sb.core_margin_um || 0)
  const reqEffRectArea = reqCoreArea / areaFactor
  const curEffW = Math.max(10, sb.width - 2 * m)
  const curEffH = Math.max(10, sb.height - 2 * m)
  const floorW = Math.max(40, Math.ceil(((minSize?.minWidth || 0) + 2 * m) * 10) / 10)
  const floorH = Math.max(40, Math.ceil(((minSize?.minHeight || 0) + 2 * m) * 10) / 10)

  if (axis === 'width') {
    const nextW = Math.max(floorW, Math.ceil((reqEffRectArea / curEffH + 2 * m) * 10) / 10)
    return { width: nextW, height: sb.height }
  }
  if (axis === 'height') {
    const nextH = Math.max(floorH, Math.ceil((reqEffRectArea / curEffW + 2 * m) * 10) / 10)
    return { width: sb.width, height: nextH }
  }
  const aspect = curEffW / curEffH
  const nextEffW = Math.sqrt(reqEffRectArea * aspect)
  const nextEffH = reqEffRectArea / nextEffW
  return {
    width: Math.max(floorW, Math.ceil((nextEffW + 2 * m) * 10) / 10),
    height: Math.max(floorH, Math.ceil((nextEffH + 2 * m) * 10) / 10),
  }
}

// ---------------------------------------------------------------------------
// Manual / CSV bus input helpers (bus connectivity itself comes from the corporate VWP TopBusResolver)
// ---------------------------------------------------------------------------

const AHB_CHAN_RE = /(?:^|_)(?:hreadyout|hmastlock|hready_in|hready_out|haddr|hwdata|hrdata|htrans|hwrite|hsize|hburst|hprot|hready|hresp|hsel|hlock)(?:_i|_o|_n|_b)?$/i
const AXI_CHAN_RE = /(?:^|_)(?:awvalid|awready|awaddr|awburst|awcache|awlock|awprot|awsize|awlen|awid|arvalid|arready|araddr|arburst|arcache|arlock|arprot|arsize|arlen|arid|wvalid|wready|wdata|wstrb|wlast|wid|bvalid|bready|bresp|bid|rvalid|rready|rdata|rresp|rlast|rid)(?:_i|_o|_n|_b)?$/i
const APB_CHAN_RE = /(?:^|_)(?:penable|pslverr|paddr|pwrite|pwdata|prdata|pready|pprot|pstrb|psel\d*)(?:_i|_o|_n|_b)?$/i

export function inferProtocolFromName(name: string): TopBusProtocol {
  const s = name.replace(/\[\d+(?::\d+)?\]$/g, '')
  const low = s.toLowerCase()
  if (low.includes('ahb') || AHB_CHAN_RE.test(s)) return 'AHB'
  if (low.includes('axi') || AXI_CHAN_RE.test(s)) return 'AXI'
  if (low.includes('apb') || APB_CHAN_RE.test(s)) return 'APB'
  if (/(?:^|_)(?:hclk|aclk|pclk|clk|clock|pll)(?:_|\d|$)/i.test(s)) return 'CLK'
  if (/(?:^|_)(?:irq|intr|interrupt|fiq)(?:_|\d|$)/i.test(s)) return 'IRQ'
  if (/(?:^|_)(?:data|dq|tx|rx|pix|dma|ddr|pcie|serdes|noc|pkt)(?:_|\d|$)/i.test(s)) return 'DATA'
  if (/(?:^|_)(?:ctrl|cfg|csr|rst|reset|req|ack|valid|ready|dbg|dft|bist)(?:_|\d|$)/i.test(s)) return 'CTRL'
  return 'OTHER'
}

export function parseTopBusCsv(
  rawText: string,
  subblocks: TopSubblockEntry[],
): { links: TopBusLink[]; errors: string[] } {
  const lines = rawText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
  const links: TopBusLink[] = []
  const errors: string[] = []
  const validInsts = new Map<string, string>()
  for (const sb of subblocks) {
    validInsts.set(sb.inst_name.toLowerCase(), sb.inst_name)
    if (sb.master) validInsts.set(sb.master.toLowerCase(), sb.inst_name)
    if (sb.bound_block_name) validInsts.set(sb.bound_block_name.toLowerCase(), sb.inst_name)
  }
  validInsts.set('top_io', TOP_IO_INST)
  validInsts.set('__top_io__', TOP_IO_INST)
  validInsts.set('io', TOP_IO_INST)

  const parseSide = (v?: string): 'L' | 'R' | 'B' | 'T' | null => {
    const u = (v || '').trim().toUpperCase()
    if (u === 'L' || u === 'LEFT') return 'L'
    if (u === 'R' || u === 'RIGHT') return 'R'
    if (u === 'T' || u === 'TOP') return 'T'
    if (u === 'B' || u === 'BOTTOM') return 'B'
    return null
  }

  lines.forEach((line, idx) => {
    const cols = line.split(/[,\t]+/).map(c => c.trim())
    if (idx === 0 && /bus/i.test(cols[0]) && /src|from/i.test(cols.join(' '))) return
    if (cols.length < 3) {
      errors.push(i18n.t('줄 {{idx}}: 최소 3열(bus_name, src, dst) 필요', { idx: idx + 1 }))
      return
    }
    const busName = cols[0]
    let proto: TopBusProtocol
    let rawSrc: string
    let rawDst: string
    let rawBits: string | undefined
    let rawSrcSide: string | undefined
    let rawDstSide: string | undefined

    const maybeProto = cols[1].toUpperCase() as TopBusProtocol
    if (TOP_BUS_PROTOCOLS.includes(maybeProto) && cols.length >= 4) {
      proto = maybeProto
      rawSrc = cols[2]
      rawDst = cols[3]
      rawBits = cols[4]
      rawSrcSide = cols[5]
      rawDstSide = cols[6]
    } else {
      proto = inferProtocolFromName(busName)
      rawSrc = cols[1]
      rawDst = cols[2]
      rawBits = cols[3]
      rawSrcSide = cols[4]
      rawDstSide = cols[5]
    }
    const src = validInsts.get(rawSrc.toLowerCase())
    const dst = validInsts.get(rawDst.toLowerCase())
    if (!src || !dst) {
      errors.push(i18n.t('줄 {{idx}}: 블록을 찾을 수 없음 ({{rawSrc}}{{dst}}{{rawDst}})', { idx: idx + 1, rawSrc: !src ? rawSrc : '', dst: !src && !dst ? ', ' : '', rawDst: !dst ? rawDst : '' }))
      return
    }
    if (src === dst) {
      errors.push(i18n.t('줄 {{idx}}: 출발/도착 블록이 동일함 ({{src}})', { idx: idx + 1, src }))
      return
    }
    const bits = clamp(Number(rawBits) || 32, 1, 200000)
    links.push({
      id: `csv_bus_${Date.now()}_${idx}`,
      bus_name: busName || `${proto}_${src}_${dst}`,
      protocol: proto,
      src_inst: src,
      dst_inst: dst,
      bit_width: bits,
      src_side: parseSide(rawSrcSide),
      dst_side: parseSide(rawDstSide),
      source: 'csv',
    })
  })
  return { links, errors }
}

// ---------------------------------------------------------------------------
// TOP Summary Metrics & Initial Plan Builders
// ---------------------------------------------------------------------------

export function computeTopPlanSummary(
  plan: TopFloorplanPlan,
  resolvedBuses: ResolvedTopBusGeometry[],
): TopPlanSummaryMetrics {
  const dieAreaUm2 = plan.die_polygon && plan.die_polygon.length >= 3
    ? polygonArea(plan.die_polygon)
    : plan.die_width_um * plan.die_height_um
  let subblockGrossAreaUm2 = 0
  let totalCoreArea = 0
  let totalStdAreaUm2 = 0
  let totalMacroAreaUm2 = 0
  let overUtilBlockCount = 0

  for (const sb of plan.subblocks) {
    const u = computeSubblockUtil(sb, plan.target_util_pct)
    subblockGrossAreaUm2 += u.grossAreaUm2
    if (sb.kind === 'subblock') {
      totalCoreArea += u.coreAreaUm2
      totalStdAreaUm2 += u.stdAreaUm2
      totalMacroAreaUm2 += u.macroAreaUm2
      if (u.severity === 'critical' || u.severity === 'overflow') overUtilBlockCount += 1
    }
  }

  const packingRatioPct = dieAreaUm2 > 0 ? (subblockGrossAreaUm2 / dieAreaUm2) * 100 : 0
  const freeChannelAreaUm2 = Math.max(0, dieAreaUm2 - subblockGrossAreaUm2)
  const freeChannelPct = dieAreaUm2 > 0 ? (freeChannelAreaUm2 / dieAreaUm2) * 100 : 0
  const availStd = totalCoreArea - totalMacroAreaUm2
  const weightedStdUtilPct = availStd > 0 && totalStdAreaUm2 > 0 ? (totalStdAreaUm2 / availStd) * 100 : null
  const weightedTotalUtilPct = totalCoreArea > 0 && (totalStdAreaUm2 + totalMacroAreaUm2) > 0
    ? ((totalStdAreaUm2 + totalMacroAreaUm2) / totalCoreArea) * 100
    : null

  return {
    dieAreaUm2,
    subblockGrossAreaUm2,
    packingRatioPct,
    freeChannelAreaUm2,
    freeChannelPct,
    totalStdAreaUm2,
    totalMacroAreaUm2,
    weightedStdUtilPct,
    weightedTotalUtilPct,
    totalBusCount: resolvedBuses.length,
    totalBusBits: resolvedBuses.reduce((s, b) => s + b.link.bit_width, 0),
    totalBusManhattanUm: round1(resolvedBuses.reduce((s, b) => s + b.manhattanUm, 0)),
    detourBusCount: resolvedBuses.filter(b => b.facing === 'detour').length,
    overUtilBlockCount,
  }
}

export function matchTopCatalogBlock(
  instName: string,
  masterName: string,
  blocks: TopCatalogBlock[],
): TopCatalogBlock | undefined {
  const nonTop = blocks.filter(b => !b.is_top)
  if (nonTop.length === 0) return undefined

  const cleanMaster = (masterName || '').trim().toLowerCase()
  const instLeaf = ((instName || '').trim().split('/').pop() || '').toLowerCase()
  const cleanInst = instLeaf.replace(/^(?:u|i)_+/i, '')
  const cleanInstBase = cleanInst.replace(/_+\d+$/, '')

  const pickBest = (list: TopCatalogBlock[]): TopCatalogBlock | undefined => {
    if (list.length === 0) return undefined
    return [...list].sort(
      (a, b) =>
        (b.fp_versions.length > 0 ? 1 : 0) - (a.fp_versions.length > 0 ? 1 : 0) ||
        b.block_name.length - a.block_name.length,
    )[0]
  }

  if (cleanMaster) {
    const exactMaster = nonTop.filter(
      b =>
        b.block_name.trim().toLowerCase() === cleanMaster ||
        b.fp_versions.some(fv => (fv.design_name || '').trim().toLowerCase() === cleanMaster),
    )
    if (exactMaster.length > 0) return pickBest(exactMaster)
  }

  if (cleanInst) {
    const exactInst = nonTop.filter(b => {
      const bn = b.block_name.trim().toLowerCase()
      return bn === cleanInst || (cleanInstBase.length >= 2 && bn === cleanInstBase)
    })
    if (exactInst.length > 0) return pickBest(exactInst)
  }

  const partial = nonTop.filter(b => {
    const bn = b.block_name.trim().toLowerCase()
    if (bn.length < 2) return false
    const hitMaster = cleanMaster.length >= 2 && (cleanMaster.includes(bn) || bn.includes(cleanMaster))
    const hitInst = cleanInst.length >= 2 && (cleanInst.includes(bn) || bn.includes(cleanInst))
    return hitMaster || hitInst
  })
  return pickBest(partial)
}

export function hydrateAutoBoundSubblockWithBundle(
  sb: TopSubblockEntry,
  bundle: TopSubblockBundle,
  source: 'scene' | 'blank',
  dieWidthUm: number,
  dieHeightUm: number,
): TopSubblockEntry {
  if (sb.kind !== 'subblock' || sb.mode !== 'real_db' || sb.bound_fp_version_id !== bundle.fp_version_id) {
    return sb
  }
  const origW = Math.max(40, round1(bundle.die_bbox[2] - bundle.die_bbox[0]))
  const origH = Math.max(40, round1(bundle.die_bbox[3] - bundle.die_bbox[1]))
  const shiftedPoly: [number, number][] | null = bundle.die_polygon && bundle.die_polygon.length >= 3
    ? bundle.die_polygon.map(([px, py]) => [
        round2(px - bundle.die_bbox[0]),
        round2(py - bundle.die_bbox[1]),
      ])
    : null
  const stdArea = Number(bundle.stats?.std_cell_area_um2 || bundle.area_summary?.logic_area || 0)
  const hasBundleMacroStat = Boolean(
    (bundle.stats && 'macro_area_um2' in bundle.stats) ||
    bundle.area_summary?.sram_area !== undefined,
  )
  const macArea = Number(bundle.stats?.macro_area_um2 ?? bundle.area_summary?.sram_area ?? 0)
  const areaSource: 'fp_db' | 'area_db' | 'manual' = bundle.stats?.std_cell_area_um2
    ? 'fp_db'
    : bundle.area_summary?.logic_area
      ? 'area_db'
      : sb.area_source

  let nextW = sb.width
  let nextH = sb.height
  let nextPoly = sb.polygon ?? null

  if (source === 'blank') {
    const pad = Math.min(80, Math.round(Math.min(dieWidthUm, dieHeightUm) * 0.04))
    const maxW = Math.max(40, dieWidthUm - 2 * pad)
    const maxH = Math.max(40, dieHeightUm - 2 * pad)
    nextW = Math.min(maxW, origW)
    nextH = Math.min(maxH, origH)
    if (Math.abs(nextW - origW) <= 0.5 && Math.abs(nextH - origH) <= 0.5 && shiftedPoly) {
      nextPoly = shiftedPoly
    }
  } else if (!nextPoly && shiftedPoly && Math.abs(sb.width - origW) <= 0.5 && Math.abs(sb.height - origH) <= 0.5) {
    nextPoly = shiftedPoly
  }

  const nextMaster = source === 'blank' ? (bundle.design_name || sb.master) : sb.master
  const nextStd = stdArea > 0 ? stdArea : sb.est_std_area_um2
  const nextMac = hasBundleMacroStat || macArea > 0 ? macArea : sb.est_macro_area_um2
  const nextAreaUploadId = bundle.area_summary?.id ?? sb.bound_area_upload_id ?? null

  const samePoly =
    (nextPoly === null && (sb.polygon ?? null) === null) ||
    (nextPoly !== null &&
      sb.polygon != null &&
      nextPoly.length === sb.polygon.length &&
      nextPoly.every((pt, i) => pt[0] === sb.polygon![i][0] && pt[1] === sb.polygon![i][1]))

  if (
    sb.orig_db_width === origW &&
    sb.orig_db_height === origH &&
    sb.width === nextW &&
    sb.height === nextH &&
    samePoly &&
    sb.master === nextMaster &&
    sb.est_std_area_um2 === nextStd &&
    sb.est_macro_area_um2 === nextMac &&
    sb.area_source === areaSource &&
    (sb.bound_area_upload_id ?? null) === nextAreaUploadId
  ) {
    return sb
  }

  return {
    ...sb,
    master: nextMaster,
    orig_db_width: origW,
    orig_db_height: origH,
    width: nextW,
    height: nextH,
    polygon: nextPoly,
    bound_area_upload_id: nextAreaUploadId,
    est_std_area_um2: nextStd,
    est_macro_area_um2: nextMac,
    area_source: areaSource,
  }
}

export function buildTopPlanFromScene(
  scene: FloorplanScene,
  baseFpVersionId: string | null,
  catalog: TopCatalogData | null,
): TopFloorplanPlan {
  const [x0, y0, x1, y1] = scene.die_bbox
  const dieW = Math.max(100, round1(x1 - x0))
  const dieH = Math.max(100, round1(y1 - y0))
  const blocks = catalog?.blocks || []

  const subblocks: TopSubblockEntry[] = scene.macros.map((m, idx) => {
    const matchedBlk = m.kind === 'subblock' ? matchTopCatalogBlock(m.inst_name, m.master, blocks) : undefined
    const latestFp = matchedBlk?.fp_versions?.[0]
    const hasRealDb = Boolean(m.kind === 'subblock' && latestFp)
    const latestArea = matchedBlk?.area_uploads?.[0]
    const w = round1(m.width)
    const h = round1(m.height)
    const origDbW = hasRealDb
      ? (latestFp!.stats?.die_width_um ? Math.max(40, round1(latestFp!.stats.die_width_um)) : w)
      : null
    const origDbH = hasRealDb
      ? (latestFp!.stats?.die_height_um ? Math.max(40, round1(latestFp!.stats.die_height_um)) : h)
      : null
    const estStd = Number(latestFp?.stats?.std_cell_area_um2 || latestArea?.logic_area || 0)
    const hasKnownMacroStat = Boolean(
      (latestFp?.stats && 'macro_area_um2' in latestFp.stats) ||
      latestArea?.sram_area !== undefined,
    )
    const estMac = Number(latestFp?.stats?.macro_area_um2 ?? latestArea?.sram_area ?? 0)
    const boxArea = m.polygon && m.polygon.length >= 3 ? polygonArea(m.polygon) : m.width * m.height
    const fallbackStd = m.kind === 'subblock' && estStd === 0 ? Math.round(boxArea * 0.56) : estStd
    const fallbackMac = m.kind === 'subblock' && estMac === 0 && !hasKnownMacroStat ? Math.round(boxArea * 0.14) : estMac
    return {
      id: m.inst_name,
      inst_name: m.inst_name,
      master: m.master,
      kind: m.kind === 'subblock' ? 'subblock' : 'macro',
      mode: hasRealDb ? 'real_db' : 'blackbox',
      llx: round1(m.llx - x0),
      lly: round1(m.lly - y0),
      width: w,
      height: h,
      orient: m.orient,
      halo_um: [...m.halo_um] as [number, number, number, number],
      core_margin_um: 0,
      polygon: m.polygon ? m.polygon.map(([u, v]) => [u, v] as [number, number]) : null,
      color: TOP_SUBBLOCK_PALETTE[idx % TOP_SUBBLOCK_PALETTE.length],
      locked: false,
      bound_block_id: matchedBlk?.block_id ?? null,
      bound_block_name: matchedBlk?.block_name ?? null,
      bound_fp_version_id: hasRealDb ? latestFp!.id : null,
      bound_fp_ver: hasRealDb ? latestFp!.fp_ver : null,
      bound_area_upload_id: latestArea?.id ?? null,
      orig_db_width: origDbW,
      orig_db_height: origDbH,
      est_std_area_um2: fallbackStd,
      est_macro_area_um2: fallbackMac,
      area_source: estStd > 0 ? (latestFp?.stats?.std_cell_area_um2 ? 'fp_db' : 'area_db') : 'manual',
      target_util_pct: null,
      custom_pins: [],
    }
  })

  const shiftedDiePoly = scene.die_polygon && scene.die_polygon.length >= 3
    ? scene.die_polygon.map(([px, py]) => [round1(px - x0), round1(py - y0)] as [number, number])
    : null

  const shiftedPins = (scene.pins || []).map(p => ({
    ...p,
    x: round1(p.x - x0),
    y: round1(p.y - y0),
  }))

  const defLinks: TopBusLink[] = (scene.top_bus_links || [])
    .filter(l => l.source === 'corporate')
    .map(l => ({ ...l }))

  return {
    base_fp_version_id: baseFpVersionId,
    title: `${scene.design_name} TOP Plan (${scene.fp_ver})`,
    note: '',
    die_width_um: dieW,
    die_height_um: dieH,
    die_polygon: shiftedDiePoly,
    target_util_pct: 70,
    subblocks,
    bus_links: defLinks,
    top_pins: shiftedPins,
  }
}

export function buildBlankTopPlan(
  projectName: string,
  dieWidthUm: number,
  dieHeightUm: number,
  catalog: TopCatalogData | null,
  autoPopulateFromCatalog = true,
): TopFloorplanPlan {
  const dieW = Math.max(200, Math.round(dieWidthUm))
  const dieH = Math.max(200, Math.round(dieHeightUm))
  const subblocks: TopSubblockEntry[] = []

  if (autoPopulateFromCatalog && catalog) {
    const nonTopBlocks = catalog.blocks.filter(b => !b.is_top)
    const cols = Math.max(1, Math.ceil(Math.sqrt(nonTopBlocks.length || 1)))
    const rows = Math.max(1, Math.ceil((nonTopBlocks.length || 1) / cols))
    const pad = Math.min(80, Math.round(Math.min(dieW, dieH) * 0.04))
    const gap = Math.min(60, Math.round(Math.min(dieW, dieH) * 0.03))
    const cellW = Math.max(120, Math.floor((dieW - 2 * pad - (cols - 1) * gap) / cols))
    const cellH = Math.max(120, Math.floor((dieH - 2 * pad - (rows - 1) * gap) / rows))

    nonTopBlocks.forEach((blk, idx) => {
      const col = idx % cols
      const row = Math.floor(idx / cols)
      const latestFp = blk.fp_versions[0]
      const hasRealDb = Boolean(latestFp)
      const latestArea = blk.area_uploads[0]
      const origDbW = hasRealDb && latestFp.stats?.die_width_um
        ? Math.max(40, round1(latestFp.stats.die_width_um))
        : null
      const origDbH = hasRealDb && latestFp.stats?.die_height_um
        ? Math.max(40, round1(latestFp.stats.die_height_um))
        : null
      const w = origDbW ? Math.min(dieW - 2 * pad, origDbW) : cellW
      const h = origDbH ? Math.min(dieH - 2 * pad, origDbH) : cellH
      const hasKnownMacroStat = Boolean(
        (latestFp?.stats && 'macro_area_um2' in latestFp.stats) ||
        latestArea?.sram_area !== undefined,
      )
      const estStd = Number(latestFp?.stats?.std_cell_area_um2 || latestArea?.logic_area || Math.round(w * h * 0.52))
      const rawMac = Number(latestFp?.stats?.macro_area_um2 ?? latestArea?.sram_area ?? 0)
      const estMac = rawMac === 0 && !hasKnownMacroStat ? Math.round(w * h * 0.14) : rawMac
      subblocks.push({
        id: `u_${blk.block_name.toLowerCase()}`,
        inst_name: `u_${blk.block_name.toLowerCase()}`,
        master: hasRealDb && latestFp.design_name ? latestFp.design_name : blk.block_name,
        kind: 'subblock',
        mode: hasRealDb ? 'real_db' : 'blackbox',
        llx: pad + col * (cellW + gap),
        lly: Math.max(pad, dieH - pad - (row + 1) * cellH - row * gap),
        width: w,
        height: h,
        orient: 'N',
        halo_um: [15, 15, 15, 15],
        core_margin_um: 0,
        polygon: null,
        color: TOP_SUBBLOCK_PALETTE[idx % TOP_SUBBLOCK_PALETTE.length],
        locked: false,
        bound_block_id: blk.block_id,
        bound_block_name: blk.block_name,
        bound_fp_version_id: hasRealDb ? latestFp.id : null,
        bound_fp_ver: hasRealDb ? latestFp.fp_ver : null,
        bound_area_upload_id: latestArea?.id ?? null,
        orig_db_width: hasRealDb ? (origDbW ?? w) : null,
        orig_db_height: hasRealDb ? (origDbH ?? h) : null,
        est_std_area_um2: estStd,
        est_macro_area_um2: estMac,
        area_source: latestFp?.stats?.std_cell_area_um2 ? 'fp_db' : latestArea?.logic_area ? 'area_db' : 'manual',
        target_util_pct: null,
        custom_pins: [],
      })
    })
  }

  return {
    base_fp_version_id: null,
    title: i18n.t('{{count}} 초기 TOP What-if', { count: projectName || 'SOC_TOP' }),
    note: i18n.t('DEF 업로드 전 백지 TOP Floorplan 계획'),
    die_width_um: dieW,
    die_height_um: dieH,
    die_polygon: [[0, 0], [dieW, 0], [dieW, dieH], [0, dieH]],
    target_util_pct: 70,
    subblocks,
    bus_links: [],
    top_pins: [],
  }
}

// ---------------------------------------------------------------------------
// Export Helpers (Summary CSV & Placement/Resize Guide Tcl)
// ---------------------------------------------------------------------------

export function exportTopPlanCsv(plan: TopFloorplanPlan): string {
  const header = [
    'inst_name', 'master', 'kind', 'mode', 'bound_fp_ver',
    'llx_um', 'lly_um', 'width_um', 'height_um', 'orient',
    'orig_db_w_um', 'orig_db_h_um', 'gross_area_um2', 'std_area_um2', 'macro_area_um2',
    'std_util_pct', 'total_util_pct', 'status',
  ]
  const rows = plan.subblocks.map(sb => {
    const u = computeSubblockUtil(sb, plan.target_util_pct)
    return [
      sb.inst_name,
      sb.master,
      sb.kind,
      sb.mode,
      sb.bound_fp_ver || '',
      sb.llx.toFixed(2),
      sb.lly.toFixed(2),
      sb.width.toFixed(2),
      sb.height.toFixed(2),
      sb.orient,
      sb.orig_db_width ? sb.orig_db_width.toFixed(2) : '',
      sb.orig_db_height ? sb.orig_db_height.toFixed(2) : '',
      u.grossAreaUm2.toFixed(1),
      u.stdAreaUm2.toFixed(1),
      u.macroAreaUm2.toFixed(1),
      u.stdUtilPct !== null && u.stdUtilPct < 999 ? u.stdUtilPct.toFixed(1) : 'OVERFLOW',
      u.totalUtilPct !== null ? u.totalUtilPct.toFixed(1) : '',
      u.statusLabel,
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')
  })
  return [header.join(','), ...rows].join('\n') + '\n'
}

export function exportTopPlanTcl(
  plan: TopFloorplanPlan,
  fmt: 'innovus' | 'icc2',
): string {
  const collisions = evaluateTopPlanCollisions(plan)
  const lines: string[] = [
    `# Design Atlas — TOP Floorplan Review & Resize Guide (${fmt === 'innovus' ? 'Cadence Innovus' : 'Synopsys ICC2 / Fusion Compiler'})`,
    `# Plan: ${plan.title}`,
    `# Die: ${plan.die_width_um.toFixed(2)} x ${plan.die_height_um.toFixed(2)} um | Target Util: ${plan.target_util_pct}%`,
    `# Sub-blocks: ${plan.subblocks.length} | OOB: ${collisions.outOfBounds.length} | Overlaps: ${collisions.overlaps.length}`,
    '',
  ]

  for (const sb of plan.subblocks) {
    const u = computeSubblockUtil(sb, plan.target_util_pct)
    const utilStr = u.stdUtilPct !== null && u.stdUtilPct < 999 ? `${u.stdUtilPct.toFixed(1)}%` : 'OVERFLOW'
    const resized = Boolean(
      sb.orig_db_width && sb.orig_db_height &&
      (Math.abs(sb.width - sb.orig_db_width) > 0.2 || Math.abs(sb.height - sb.orig_db_height) > 0.2),
    )
    lines.push(
      `# [${sb.mode.toUpperCase()}] ${sb.inst_name} (${sb.master}) | W=${sb.width.toFixed(2)} H=${sb.height.toFixed(2)} | StdUtil=${utilStr}${resized ? ` (RESIZED from ${sb.orig_db_width?.toFixed(1)}x${sb.orig_db_height?.toFixed(1)})` : ''}`,
    )
    if (fmt === 'innovus') {
      lines.push(`placeInstance {${sb.inst_name}} ${sb.llx.toFixed(3)} ${sb.lly.toFixed(3)} ${sb.orient} -fixed`)
      const [hl, hb, hr, ht] = sb.halo_um
      if (hl > 0 || hb > 0 || hr > 0 || ht > 0) {
        lines.push(`addHaloToBlock ${hl.toFixed(2)} ${hb.toFixed(2)} ${hr.toFixed(2)} ${ht.toFixed(2)} {${sb.inst_name}}`)
      }
      if (sb.kind === 'subblock' && (sb.mode === 'blackbox' || resized)) {
        lines.push(`# Block floorplan target size: floorPlan -s ${sb.width.toFixed(2)} ${sb.height.toFixed(2)} 0 0 0 0  ;# inside ${sb.master}`)
      }
    } else {
      const iccOri = DEF_TO_ICC2[sb.orient] || 'R0'
      lines.push(`set _blk [get_cells -quiet {${sb.inst_name}}]`)
      lines.push('if {[sizeof_collection $_blk] > 0} {')
      lines.push(`  set_attribute $_blk orientation ${iccOri}`)
      lines.push(`  set_attribute $_blk origin {${sb.llx.toFixed(3)} ${sb.lly.toFixed(3)}}`)
      lines.push('  set_attribute $_blk physical_status fixed')
      const [hl, hb, hr, ht] = sb.halo_um
      if (hl > 0 || hb > 0 || hr > 0 || ht > 0) {
        lines.push(`  create_keepout_margin -type hard -outer {${hl.toFixed(2)} ${hb.toFixed(2)} ${hr.toFixed(2)} ${ht.toFixed(2)}} $_blk`)
      }
      lines.push('}')
      if (sb.kind === 'subblock' && (sb.mode === 'blackbox' || resized)) {
        lines.push(`# Block boundary resize target: initialize_floorplan -side_length {${sb.width.toFixed(2)} ${sb.height.toFixed(2)}}  ;# inside ${sb.master}`)
      }
    }
    lines.push('')
  }
  if (fmt === 'icc2') lines.push('unset -nocomplain _blk\n')
  return lines.join('\n')
}
