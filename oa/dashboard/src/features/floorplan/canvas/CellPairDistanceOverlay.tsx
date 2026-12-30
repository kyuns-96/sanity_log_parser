import { formatRulerDim } from '../rulerGeometry'
import { formatUm } from './helpers'
import type { CellPairDistance } from './cellPairDistance'
import { useTranslation } from 'react-i18next'

export interface CellPairDistanceOverlayProps {
  pair: CellPairDistance
  px: (n: number) => number
  screen: (x: number, y: number) => string
}

/** Temporary shortest-distance ruler shown while exactly two cells are (Ctrl+click) selected. */
export function CellPairDistanceOverlay({ pair, px, screen }: CellPairDistanceOverlayProps) {
  const { t } = useTranslation()
  const [ax, ay] = pair.a
  const [bx, by] = pair.b
  const mx = (ax + bx) / 2
  const my = (ay + by) / 2
  const both = pair.dxUm > 1e-6 && pair.dyUm > 1e-6
  const label = pair.touching
    ? t('0 µm (맞닿음/겹침)')
    : both
      ? t('최단 {{distUm}} (Δx {{dxUm}} · Δy {{dyUm}})', { distUm: formatRulerDim(pair.distUm), dxUm: formatUm(pair.dxUm), dyUm: formatUm(pair.dyUm) })
      : t('최단 {{distUm}}', { distUm: formatRulerDim(pair.distUm) })
  const pillW = Math.max(64, label.length * 6.8 + 12)
  const pillH = 18
  return (
    <g className="fp-cellpair" pointerEvents="none" data-cell-pair-distance={pair.distUm.toFixed(4)}>
      {!pair.touching && (
        <>
          <line
            x1={ax}
            y1={-ay}
            x2={bx}
            y2={-by}
            className="fp-cellpair-line"
            strokeWidth={px(2)}
            strokeDasharray={`${px(5)} ${px(3)}`}
          />
          <circle cx={ax} cy={-ay} r={px(3.5)} className="fp-cellpair-dot" />
          <circle cx={bx} cy={-by} r={px(3.5)} className="fp-cellpair-dot" />
        </>
      )}
      <g transform={screen(mx, -my)} className="fp-cellpair-pill">
        <rect x={-pillW / 2} y={-pillH - 8} width={pillW} height={pillH} rx={4} />
        <text x={0} y={-pillH - 8 + 12.5} textAnchor="middle">{label}</text>
      </g>
    </g>
  )
}
