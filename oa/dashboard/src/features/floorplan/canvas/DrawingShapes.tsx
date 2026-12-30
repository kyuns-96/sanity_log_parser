import { memo } from 'react'
import type { DrawingShape } from '../topDrawing'
import { useTranslation } from 'react-i18next'

/** Path data of a page shape, flipped to SVG's downward y. */
export function shapePath(shape: DrawingShape, pageHeight: number): string {
  let d = ''
  for (const p of shape.paths) {
    for (let i = 0; i < p.length; i += 2) d += `${i ? 'L' : 'M'}${p[i]} ${(pageHeight - p[i + 1]).toFixed(3)}`
    if (shape.kind !== 'line') d += 'Z'
  }
  return d
}

/** Break text where it would leave its box; Hangul and other wide letters count double. */
function wrapText(text: string, width: number, font: number): string[] {
  const room = Math.max(4, width / (font * 0.52))
  return text.split('\n').flatMap(line => {
    const rows: string[] = []
    let row = ''
    let used = 0
    for (const word of line.split(/(?<= )/)) {
      const size = [...word].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x1100 ? 1.9 : 1), 0)
      if (row && used + size > room) {
        rows.push(row)
        row = ''
        used = 0
      }
      row += word
      used += size
    }
    return [...rows, row]
  })
}

function ShapeText({ shape, pageHeight }: { shape: DrawingShape; pageHeight: number }) {
  const xs = shape.paths[0].filter((_, i) => i % 2 === 0)
  const ys = shape.paths[0].filter((_, i) => i % 2 === 1)
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const font = shape.font ?? 2.8
  const upright = (shape.turn ?? 0) % 180 > 45 && (shape.turn ?? 0) % 180 < 135
  const rows = wrapText(shape.text!, upright ? y1 - y0 : x1 - x0, font)
  return (
    <text
      transform={`translate(${(x0 + x1) / 2} ${pageHeight - (y0 + y1) / 2}) rotate(${-(shape.turn ?? 0)})`}
      fontSize={font}
      textAnchor="middle"
    >
      {rows.map((row, i) => (
        <tspan key={i} x={0} y={(i - (rows.length - 1) / 2) * font * 1.2 + font * 0.35}>{row}</tspan>
      ))}
    </text>
  )
}

/**
 * Page shapes as drawn in Visio, or as thin lines in the current colour (`outline`) when they
 * only serve as a background.
 */
export const DrawingShapes = memo(function DrawingShapes({ shapes, pageHeight, outline = false }: {
  shapes: DrawingShape[]
  pageHeight: number
  outline?: boolean
}) {
  const { t } = useTranslation()
  return (
    <g className={outline ? 'fp-drw-outline' : 'fp-drw-shapes'} pointerEvents="none">
      {shapes.map(s => (
        <g key={s.id}>
          {s.kind !== 'text' && (
            <path
              d={shapePath(s, pageHeight)}
              className={s.kind === 'picture' ? 'is-picture' : undefined}
              fill={outline || s.kind === 'line' ? 'none' : (s.fill ?? 'none')}
              stroke={outline ? 'currentColor' : (s.line ?? 'none')}
              fillRule="evenodd"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {s.text && <ShapeText shape={s} pageHeight={pageHeight} />}
        </g>
      ))}
    </g>
  )
})
