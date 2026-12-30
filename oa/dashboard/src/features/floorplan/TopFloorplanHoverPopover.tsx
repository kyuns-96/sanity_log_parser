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
import { useTranslation } from 'react-i18next'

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
  const { t } = useTranslation()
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
          <span className="fp-pop-flag is-internal">{t('내부 매크로')}</span>
          {pm.overflow && <span className="fp-pop-flag is-danger">{t('배치 불가')}</span>}
          {!pm.overflow && pm.relocated && <span className="fp-pop-flag is-changed">{t('자동 재배치')}</span>}
        </div>
        <div className="fp-pop-name">{m.inst_name}</div>
        <dl className="fp-pop-grid">
          <dt>{t('소속 블록')}</dt>
          <dd>{parentSb.inst_name}</dd>
          {m.master && (
            <>
              <dt>Master</dt>
              <dd>{m.master}</dd>
            </>
          )}
          <dt>{t('로컬 원점')}</dt>
          <dd>{formatUm(pm.lx)}, {formatUm(pm.ly)} µm</dd>
          <dt>{t('크기')}</dt>
          <dd>
            {formatUm(pm.width)} × {formatUm(pm.height)} µm
            <span className="fp-pop-dim"> ({formatArea(areaUm2)})</span>
          </dd>
          {isPoly && (
            <>
              <dt>{t('형태')}</dt>
              <dd>{t('다각형 ({{localPolygonCount}}꼭짓점)', { localPolygonCount: pm.localPolygon.length })}</dd>
            </>
          )}
          <dt>{t('방향')}</dt>
          <dd>{m.orient} <span className="fp-pop-dim">/ {DEF_TO_ICC2[m.orient]}</span></dd>
          <dt>{t('상태')}</dt>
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
      ? t('실제 DB')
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
            <Lock size={11} aria-hidden="true" />{t('잠금')}
          </span>
        )}
        {isOverlap && <span className="fp-pop-flag is-danger">{t('겹침')}</span>}
        {isOob && <span className="fp-pop-flag is-danger">{t('Die 이탈')}</span>}
        {hasMacroOverflow && macroLayout && (
          <span className="fp-pop-flag is-danger">
            {t('매크로 초과 {{overflowCount}}/{{totalCount}}', { overflowCount: macroLayout.overflowCount, totalCount: macroLayout.totalCount })}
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
        <dt>{t('원점')}</dt>
        <dd>{formatUm(sb.llx)}, {formatUm(sb.lly)} µm</dd>
        <dt>{t('크기')}</dt>
        <dd>
          {formatUm(ow)} × {formatUm(oh)} µm
          <span className="fp-pop-dim"> ({formatArea(actualArea)})</span>
        </dd>
        {isPoly && sb.polygon && (
          <>
            <dt>{t('형태')}</dt>
            <dd>{t('다각형 ({{localPolygonCount}}꼭짓점)', { localPolygonCount: sb.polygon.length })}</dd>
          </>
        )}
        <dt>{t('방향')}</dt>
        <dd>{sb.orient} <span className="fp-pop-dim">/ {DEF_TO_ICC2[sb.orient]}</span></dd>
        {sb.kind === 'subblock' && util && util.severity !== 'empty' && (
          <>
            <dt>Util</dt>
            <dd style={{ color: utilSeverityColor(util.severity) }}>
              {util.stdUtilPct !== null && util.stdUtilPct < 999
                ? `Std ${util.stdUtilPct.toFixed(1)}%`
                : t('Macro 초과')}
              {util.totalUtilPct !== null && (
                <span className="fp-pop-dim"> · Tot {util.totalUtilPct.toFixed(1)}%</span>
              )}
            </dd>
          </>
        )}
        {sb.mode === 'real_db' && macroLayout && macroLayout.totalCount > 0 && (
          <>
            <dt>{t('내부 매크로')}</dt>
            <dd>
              {t('{{count}}개', { count: macroLayout.totalCount })}
              {macroLayout.overflowCount > 0
                ? <span className="fp-pop-dim"> {t('· 초과 {{overflowCount}}', { overflowCount: macroLayout.overflowCount })}</span>
                : macroLayout.relocatedCount > 0
                  ? <span className="fp-pop-dim"> {t('· 재배치 {{relocatedCount}}', { relocatedCount: macroLayout.relocatedCount })}</span>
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
            <dt>{t('연결 버스')}</dt>
            <dd>
              {t('{{count}}개 · {{totalBits}}b', { count: busStats.count, totalBits: busStats.totalBits.toLocaleString() })}
              {busStats.detourCount > 0 && (
                <span className="fp-pop-dim"> {t('· 우회 {{detourBusCount}}', { detourBusCount: busStats.detourCount })}</span>
              )}
            </dd>
          </>
        )}
        {sb.note?.trim() && (
          <>
            <dt>{t('메모')}</dt>
            <dd>{sb.note.trim()}</dd>
          </>
        )}
      </dl>
    </div>
  )
}
