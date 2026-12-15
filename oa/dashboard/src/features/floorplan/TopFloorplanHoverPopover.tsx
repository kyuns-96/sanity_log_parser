import type { RefObject } from 'react'
import { Lock } from 'lucide-react'
import { DEF_TO_ICC2, orientedSize, polygonArea } from './floorplanApi'
import { formatArea, formatUm } from './canvas/helpers'
import { KIND_LABEL } from './canvas/types'
import {
  utilSeverityColor,
  type PlacedInternalMacro,
  type SubblockMacroLayoutResult,
  type SubblockUtilMetrics,
  type TopSubblockEntry,
} from './topFloorplan'

export interface TopHoverBusStats {
  count: number
  totalBits: number
  detourCount: number
}

export type TopHoverPopoverData =
  | {
      kind: 'block'
      sb: TopSubblockEntry
      util: SubblockUtilMetrics | undefined
      macroLayout: SubblockMacroLayoutResult | undefined
      busStats: TopHoverBusStats | undefined
      isOverlap: boolean
      isOob: boolean
    }
  | {
      kind: 'internal_macro'
      parentSb: TopSubblockEntry
      pm: PlacedInternalMacro
    }

export interface TopFloorplanHoverPopoverProps {
  popoverRef: RefObject<HTMLDivElement | null>
  data: TopHoverPopoverData | null
}

function formatHalo(halo: [number, number, number, number]): string {
  const [l, b, r, t] = halo
  if (l === b && b === r && r === t) return `${formatUm(l)} µm`
  return `L ${formatUm(l)} / B ${formatUm(b)} / R ${formatUm(r)} / T ${formatUm(t)} µm`
}

export function TopFloorplanHoverPopover({
  popoverRef,
  data,
}: TopFloorplanHoverPopoverProps) {
  if (!data) return null

  if (data.kind === 'internal_macro') {
    const { parentSb, pm } = data
    const m = pm.macro
    const isPoly = pm.localPolygon.length > 4
    const areaUm2 = isPoly ? polygonArea(pm.localPolygon) : pm.width * pm.height
    return (
      <div
        ref={popoverRef}
        className="fp-macro-popover fp-top-popover"
        role="tooltip"
        data-testid="top-hover-popover"
        data-hover-kind="internal_macro"
        data-hover-inst={m.inst_name}
      >
        <div className="fp-pop-head">
          <span className={`fp-kind-tag kind-${m.kind}`}>{KIND_LABEL[m.kind] || m.kind}</span>
          <span className="fp-pop-flag is-internal">내부 매크로</span>
          {pm.overflow && <span className="fp-pop-flag is-danger">배치 불가</span>}
          {!pm.overflow && pm.relocated && <span className="fp-pop-flag is-changed">자동 재배치</span>}
        </div>
        <div className="fp-pop-name">{m.inst_name}</div>
        <dl className="fp-pop-grid">
          <dt>소속 블록</dt>
          <dd>{parentSb.inst_name}</dd>
          {m.master && (
            <>
              <dt>Master</dt>
              <dd>{m.master}</dd>
            </>
          )}
          <dt>로컬 원점</dt>
          <dd>{formatUm(pm.lx)}, {formatUm(pm.ly)} µm</dd>
          <dt>크기</dt>
          <dd>
            {formatUm(pm.width)} × {formatUm(pm.height)} µm
            <span className="fp-pop-dim"> ({formatArea(areaUm2)})</span>
          </dd>
          {isPoly && (
            <>
              <dt>형태</dt>
              <dd>다각형 ({pm.localPolygon.length}꼭짓점)</dd>
            </>
          )}
          <dt>방향</dt>
          <dd>{m.orient} <span className="fp-pop-dim">/ {DEF_TO_ICC2[m.orient]}</span></dd>
          <dt>상태</dt>
          <dd>{m.status}</dd>
        </dl>
      </div>
    )
  }

  const { sb, util, macroLayout, busStats, isOverlap, isOob } = data
  const [ow, oh] = orientedSize(sb.width, sb.height, sb.orient)
  const isPoly = Boolean(sb.polygon && sb.polygon.length > 4)
  const actualArea = sb.polygon && sb.polygon.length >= 3 ? polygonArea(sb.polygon) : ow * oh
  const hasHalo = sb.halo_um.some(v => v > 0)
  const hasMacroOverflow = Boolean(macroLayout && macroLayout.overflowCount > 0)
  const kindLabel = sb.kind === 'macro'
    ? 'Hard IP · Macro'
    : sb.mode === 'real_db'
      ? '실제 DB'
      : 'Black-box'

  return (
    <div
      ref={popoverRef}
      className="fp-macro-popover fp-top-popover"
      role="tooltip"
      data-testid="top-hover-popover"
      data-hover-kind={sb.kind}
      data-hover-inst={sb.inst_name}
    >
      <div className="fp-pop-head">
        <span className={`fp-kind-tag kind-${sb.kind}`}>{kindLabel}</span>
        {sb.mode === 'real_db' && sb.bound_fp_ver && (
          <span className="fp-pop-flag is-changed is-version" title={sb.bound_fp_ver}>{sb.bound_fp_ver}</span>
        )}
        {sb.locked && (
          <span className="fp-pop-flag is-locked">
            <Lock size={11} aria-hidden="true" />잠금
          </span>
        )}
        {isOverlap && <span className="fp-pop-flag is-danger">겹침</span>}
        {isOob && <span className="fp-pop-flag is-danger">Die 이탈</span>}
        {hasMacroOverflow && macroLayout && (
          <span className="fp-pop-flag is-danger">
            매크로 초과 {macroLayout.overflowCount}/{macroLayout.totalCount}
          </span>
        )}
      </div>
      <div className="fp-pop-name">{sb.inst_name}</div>
      <dl className="fp-pop-grid">
        {sb.master && (
          <>
            <dt>Master</dt>
            <dd>
              {sb.master}
              {sb.mode === 'real_db' && sb.bound_block_name && sb.bound_block_name !== sb.master && (
                <span className="fp-pop-dim"> · {sb.bound_block_name}</span>
              )}
            </dd>
          </>
        )}
        <dt>원점</dt>
        <dd>{formatUm(sb.llx)}, {formatUm(sb.lly)} µm</dd>
        <dt>크기</dt>
        <dd>
          {formatUm(ow)} × {formatUm(oh)} µm
          <span className="fp-pop-dim"> ({formatArea(actualArea)})</span>
        </dd>
        {isPoly && sb.polygon && (
          <>
            <dt>형태</dt>
            <dd>다각형 ({sb.polygon.length}꼭짓점)</dd>
          </>
        )}
        <dt>방향</dt>
        <dd>{sb.orient} <span className="fp-pop-dim">/ {DEF_TO_ICC2[sb.orient]}</span></dd>
        {sb.kind === 'subblock' && util && util.severity !== 'empty' && (
          <>
            <dt>Util</dt>
            <dd style={{ color: utilSeverityColor(util.severity) }}>
              {util.stdUtilPct !== null && util.stdUtilPct < 999
                ? `Std ${util.stdUtilPct.toFixed(1)}%`
                : 'Macro 초과'}
              {util.totalUtilPct !== null && (
                <span className="fp-pop-dim"> · Tot {util.totalUtilPct.toFixed(1)}%</span>
              )}
            </dd>
          </>
        )}
        {sb.mode === 'real_db' && macroLayout && macroLayout.totalCount > 0 && (
          <>
            <dt>내부 매크로</dt>
            <dd>
              {macroLayout.totalCount}개
              {macroLayout.overflowCount > 0
                ? <span className="fp-pop-dim"> · 초과 {macroLayout.overflowCount}</span>
                : macroLayout.relocatedCount > 0
                  ? <span className="fp-pop-dim"> · 재배치 {macroLayout.relocatedCount}</span>
                  : null}
            </dd>
          </>
        )}
        {hasHalo && (
          <>
            <dt>Halo</dt>
            <dd>{formatHalo(sb.halo_um)}</dd>
          </>
        )}
        {busStats && busStats.count > 0 && (
          <>
            <dt>연결 버스</dt>
            <dd>
              {busStats.count}개 · {busStats.totalBits.toLocaleString()}b
              {busStats.detourCount > 0 && (
                <span className="fp-pop-dim"> · 우회 {busStats.detourCount}</span>
              )}
            </dd>
          </>
        )}
        {sb.note?.trim() && (
          <>
            <dt>메모</dt>
            <dd>{sb.note.trim()}</dd>
          </>
        )}
      </dl>
    </div>
  )
}
