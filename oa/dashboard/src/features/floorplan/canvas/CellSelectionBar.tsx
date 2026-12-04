import { useEffect, useMemo, useRef } from 'react'
import { BoxSelect, Check, Crosshair, Eraser, Paintbrush, Palette, Trash2, X } from 'lucide-react'
import {
  CELL_PAINT_PALETTE,
  type PaintedCellItem,
  type SelectedCellItem,
} from './cellPaintOverlay'
import { formatCellArea, formatCellUm } from './helpers'

export interface CellSelectionBarProps {
  cellHoverZoomReady: boolean
  cellSelectMode: boolean
  onToggleCellSelectMode: () => void
  selectedCells: ReadonlyMap<string, SelectedCellItem>
  selectionTruncated: boolean
  paintedCells: ReadonlyMap<string, PaintedCellItem>
  onPaintSelected: (color: string) => void
  /** Fast 60fps Canvas2D-only preview while dragging the native color picker (zero React state updates). */
  onPreviewPaintSelected?: (color: string | null) => void
  onUnpaintSelected: () => void
  onFocusSelected: () => void
  onClearSelection: () => void
  onSelectPaintedColor: (color: string, focus?: boolean) => void
  onClearPaintedColor: (color: string) => void
  onClearAllPainted: () => void
  onMouseEnterBar: () => void
  topOffset?: number
}

const KIND_SHORT: Record<'std' | 'ff' | 'lat', string> = {
  ff: 'FF',
  lat: 'LAT',
  std: 'STD',
}

const PRESET_HEX_SET = new Set(CELL_PAINT_PALETTE.map(p => p.hex.toLowerCase()))
const COLOR_PICKER_COMMIT_IDLE_MS = 240

export function CellSelectionBar({
  cellHoverZoomReady,
  cellSelectMode,
  onToggleCellSelectMode,
  selectedCells,
  selectionTruncated,
  paintedCells,
  onPaintSelected,
  onPreviewPaintSelected,
  onUnpaintSelected,
  onFocusSelected,
  onClearSelection,
  onSelectPaintedColor,
  onClearPaintedColor,
  onClearAllPainted,
  onMouseEnterBar,
  topOffset = 0,
}: CellSelectionBarProps) {
  const selCount = selectedCells.size
  const paintedCount = paintedCells.size

  const colorInputRef = useRef<HTMLInputElement | null>(null)
  const customLabelRef = useRef<HTMLLabelElement | null>(null)
  const pendingColorRef = useRef<string | null>(null)
  const commitTimerRef = useRef<number | null>(null)
  const isPickerActiveRef = useRef(false)
  const onPaintSelectedRef = useRef(onPaintSelected)
  onPaintSelectedRef.current = onPaintSelected
  const onPreviewPaintSelectedRef = useRef(onPreviewPaintSelected)
  onPreviewPaintSelectedRef.current = onPreviewPaintSelected

  const cancelPendingCommit = () => {
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current)
      commitTimerRef.current = null
    }
  }

  const flushColorCommit = (explicitColor?: string) => {
    cancelPendingCommit()
    const color = explicitColor ?? pendingColorRef.current
    pendingColorRef.current = null
    isPickerActiveRef.current = false
    if (color) {
      if (customLabelRef.current && PRESET_HEX_SET.has(color.toLowerCase())) {
        customLabelRef.current.style.backgroundColor = ''
      }
      onPreviewPaintSelectedRef.current?.(null)
      onPaintSelectedRef.current(color)
    }
  }

  // Cancel any pending custom-color debounce if selection changes or component unmounts
  useEffect(() => {
    cancelPendingCommit()
    pendingColorRef.current = null
    isPickerActiveRef.current = false
    if (customLabelRef.current) customLabelRef.current.style.backgroundColor = ''
    onPreviewPaintSelectedRef.current?.(null)
  }, [selectedCells])

  useEffect(() => {
    return () => {
      cancelPendingCommit()
      onPreviewPaintSelectedRef.current?.(null)
    }
  }, [])

  const selStats = useMemo(() => {
    let ff = 0
    let lat = 0
    let std = 0
    let areaUm2 = 0
    let anyPainted = false
    let uniformColor: string | null = null
    let uniformInit = false
    let sole: SelectedCellItem | null = null
    for (const c of selectedCells.values()) {
      if (selectedCells.size === 1) sole = c
      if (c.kind === 'ff') ff++
      else if (c.kind === 'lat') lat++
      else std++
      areaUm2 += c.areaUm2
      const p = paintedCells.get(c.key)
      if (p) {
        anyPainted = true
        if (!uniformInit) {
          uniformColor = p.color.toLowerCase()
          uniformInit = true
        } else if (uniformColor !== p.color.toLowerCase()) {
          uniformColor = null
        }
      } else {
        uniformColor = null
        uniformInit = true
      }
    }
    return { ff, lat, std, areaUm2, anyPainted, uniformColor, sole }
  }, [selectedCells, paintedCells])

  const paintedGroups = useMemo(() => {
    if (paintedCells.size === 0) return [] as { color: string; count: number }[]
    const map = new Map<string, number>()
    for (const c of paintedCells.values()) {
      const key = c.color.toLowerCase()
      map.set(key, (map.get(key) || 0) + 1)
    }
    return Array.from(map.entries()).map(([color, count]) => ({ color, count }))
  }, [paintedCells])

  const customActiveColor = selStats.uniformColor && !PRESET_HEX_SET.has(selStats.uniformColor)
    ? selStats.uniformColor
    : '#ef4444'

  // Sync uncontrolled color input value only when user is NOT actively dragging the native picker
  useEffect(() => {
    if (isPickerActiveRef.current) return
    if (colorInputRef.current && colorInputRef.current.value.toLowerCase() !== customActiveColor.toLowerCase()) {
      colorInputRef.current.value = customActiveColor
    }
  }, [customActiveColor, selCount])

  // Attach native DOM `change` listener (fires on picker commit/close, unlike React `onChange` which maps to `input`)
  useEffect(() => {
    const el = colorInputRef.current
    if (!el) return
    const handleNativeChange = () => {
      flushColorCommit(el.value)
    }
    el.addEventListener('change', handleNativeChange)
    return () => {
      el.removeEventListener('change', handleNativeChange)
    }
  }, [selCount > 0])

  if (!cellHoverZoomReady && selCount === 0 && paintedCount === 0) {
    return null
  }

  const expanded = selCount > 0 || cellSelectMode

  return (
    <div
      className={`fp-cell-select-bar${expanded ? ' is-expanded' : ''}`}
      style={topOffset > 0 ? { top: 10 + topOffset } : undefined}
      role="region"
      aria-label="셀 선택 및 색칠 도구"
      onMouseEnter={onMouseEnterBar}
      onMouseDown={e => e.stopPropagation()}
    >
      <div className="fp-cell-select-row">
        {cellHoverZoomReady && (
          <button
            type="button"
            className={`fp-cell-mode-btn${cellSelectMode ? ' is-on' : ''}`}
            aria-pressed={cellSelectMode}
            title={
              cellSelectMode
                ? '셀 다중선택 모드 켜짐 — 드래그로 영역 선택 · 클릭으로 개별 추가/제거 · Space+드래그 이동 (Esc 종료)'
                : '셀 다중선택 모드 켜기 (드래그 영역 선택 · 클릭 토글 · 기본 모드에서도 Shift+드래그 / Shift·Ctrl+클릭 가능)'
            }
            onClick={onToggleCellSelectMode}
          >
            <BoxSelect size={13} aria-hidden="true" />
            <span>셀 다중선택</span>
          </button>
        )}

        {expanded && (
          <>
            {selCount === 0 ? (
              <span className="fp-cell-sel-hint">
                드래그로 영역 선택 · 클릭으로 셀 추가/해제
              </span>
            ) : selCount === 1 && selStats.sole ? (
              <div className="fp-cell-sel-summary">
                <span className={`fp-cell-kind-tag is-${selStats.sole.kind}`}>
                  {KIND_SHORT[selStats.sole.kind]}
                </span>
                <span
                  className="fp-cell-sel-name"
                  title={selStats.sole.resolvedName?.fullPath || `${selStats.sole.nodePath} (${formatCellUm(selStats.sole.llx)}, ${formatCellUm(selStats.sole.lly)} µm)`}
                >
                  {selStats.sole.resolvedName?.leafName || selStats.sole.nodePath}
                </span>
                <span className="fp-cell-sel-meta">
                  {formatCellUm(selStats.sole.width)}×{formatCellUm(selStats.sole.height)}µm
                </span>
              </div>
            ) : (
              <div className="fp-cell-sel-summary">
                <span className="fp-cell-sel-count">
                  <b>{selCount.toLocaleString()}{selectionTruncated ? '+' : ''}</b>개 셀 선택
                </span>
                <span className="fp-cell-sel-meta">
                  {selStats.ff > 0 ? `FF ${selStats.ff.toLocaleString()}` : ''}
                  {selStats.ff > 0 && (selStats.lat > 0 || selStats.std > 0) ? ' · ' : ''}
                  {selStats.lat > 0 ? `LAT ${selStats.lat.toLocaleString()}` : ''}
                  {selStats.lat > 0 && selStats.std > 0 ? ' · ' : ''}
                  {selStats.std > 0 ? `STD ${selStats.std.toLocaleString()}` : ''}
                  {' · '}{formatCellArea(selStats.areaUm2)}
                </span>
              </div>
            )}

            {selCount > 0 && (
              <>
                <i className="fp-cell-sel-sep" aria-hidden="true" />
                <div className="fp-cell-paint-palette" role="group" aria-label="선택한 셀 색칠">
                  <span className="fp-cell-paint-label" title="선택한 셀에 색상을 칠합니다">
                    <Paintbrush size={12} aria-hidden="true" />
                  </span>
                  {CELL_PAINT_PALETTE.map(sw => {
                    const active = selStats.uniformColor === sw.hex.toLowerCase()
                    return (
                      <button
                        key={sw.hex}
                        type="button"
                        className={`fp-cell-swatch${active ? ' is-active' : ''}`}
                        style={{ backgroundColor: sw.hex }}
                        aria-label={`${sw.label}으로 색칠`}
                        title={`${sw.label} 색칠 (${selCount.toLocaleString()}개 셀)`}
                        onClick={() => {
                          cancelPendingCommit()
                          pendingColorRef.current = null
                          isPickerActiveRef.current = false
                          if (customLabelRef.current) customLabelRef.current.style.backgroundColor = ''
                          onPreviewPaintSelected?.(null)
                          onPaintSelected(sw.hex)
                        }}
                      >
                        {active && <Check size={10} strokeWidth={3} aria-hidden="true" />}
                      </button>
                    )
                  })}
                  <label
                    ref={customLabelRef}
                    className={`fp-cell-swatch is-custom${selStats.uniformColor && !PRESET_HEX_SET.has(selStats.uniformColor) ? ' is-active' : ''}`}
                    title="직접 색상 선택"
                    style={selStats.uniformColor && !PRESET_HEX_SET.has(selStats.uniformColor) ? { backgroundColor: selStats.uniformColor } : undefined}
                  >
                    <Palette size={11} aria-hidden="true" />
                    <input
                      ref={colorInputRef}
                      type="color"
                      aria-label="직접 색상 선택하여 색칠"
                      defaultValue={customActiveColor}
                      onChange={e => {
                        const val = e.target.value
                        isPickerActiveRef.current = true
                        pendingColorRef.current = val
                        if (customLabelRef.current) {
                          customLabelRef.current.style.backgroundColor = val
                        }
                        if (onPreviewPaintSelected) {
                          onPreviewPaintSelected(val)
                          cancelPendingCommit()
                          commitTimerRef.current = window.setTimeout(() => {
                            commitTimerRef.current = null
                            flushColorCommit()
                          }, COLOR_PICKER_COMMIT_IDLE_MS)
                        } else {
                          onPaintSelected(val)
                        }
                      }}
                      onBlur={() => {
                        if (pendingColorRef.current) flushColorCommit()
                        else isPickerActiveRef.current = false
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className="fp-cell-bar-btn"
                    disabled={!selStats.anyPainted}
                    title="선택한 셀의 색칠 지우기"
                    aria-label="선택한 셀 색칠 지우기"
                    onClick={() => {
                      cancelPendingCommit()
                      pendingColorRef.current = null
                      isPickerActiveRef.current = false
                      if (customLabelRef.current) customLabelRef.current.style.backgroundColor = ''
                      onPreviewPaintSelected?.(null)
                      onUnpaintSelected()
                    }}
                  >
                    <Eraser size={12} aria-hidden="true" />
                    <span>지우기</span>
                  </button>
                </div>

                <i className="fp-cell-sel-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="fp-cell-bar-icon-btn"
                  title="선택한 셀 위치로 확대 이동"
                  aria-label="선택한 셀 위치로 이동"
                  onClick={onFocusSelected}
                >
                  <Crosshair size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="fp-cell-bar-icon-btn"
                  title="선택 해제 (Esc)"
                  aria-label="셀 선택 해제"
                  onClick={onClearSelection}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </>
            )}
          </>
        )}

        {!expanded && paintedCount > 0 && (
          <>
            {cellHoverZoomReady && <i className="fp-cell-sel-sep" aria-hidden="true" />}
            <div className="fp-cell-painted-inline">
              <span className="fp-cell-painted-title">
                <Paintbrush size={11} aria-hidden="true" />
                색칠 <b>{paintedCount.toLocaleString()}</b>
              </span>
              {paintedGroups.map(grp => (
                <span key={grp.color} className="fp-cell-painted-chip">
                  <button
                    type="button"
                    className="fp-cell-painted-chip-main"
                    title={`이 색으로 칠해진 ${grp.count.toLocaleString()}개 셀 선택 (더블클릭: 위치로 이동)`}
                    onClick={() => onSelectPaintedColor(grp.color, false)}
                    onDoubleClick={() => onSelectPaintedColor(grp.color, true)}
                  >
                    <i style={{ backgroundColor: grp.color }} aria-hidden="true" />
                    <span>{grp.count.toLocaleString()}</span>
                  </button>
                  <button
                    type="button"
                    className="fp-cell-painted-chip-x"
                    aria-label="이 색상 색칠 지우기"
                    title="이 색상 색칠 해제"
                    onClick={() => onClearPaintedColor(grp.color)}
                  >
                    <X size={9} aria-hidden="true" />
                  </button>
                </span>
              ))}
              <button
                type="button"
                className="fp-cell-bar-btn is-danger"
                title="모든 셀 색칠 초기화"
                aria-label="전체 색칠 초기화"
                onClick={onClearAllPainted}
              >
                <Trash2 size={11} aria-hidden="true" />
              </button>
            </div>
          </>
        )}
      </div>

      {expanded && paintedCount > 0 && (
        <div className="fp-cell-painted-strip">
          <span className="fp-cell-painted-title">
            색칠됨 <b>{paintedCount.toLocaleString()}</b>개
          </span>
          <div className="fp-cell-painted-chips">
            {paintedGroups.map(grp => (
              <span key={grp.color} className="fp-cell-painted-chip">
                <button
                  type="button"
                  className="fp-cell-painted-chip-main"
                  title={`이 색으로 칠해진 ${grp.count.toLocaleString()}개 셀 선택 (더블클릭: 위치로 이동)`}
                  onClick={() => onSelectPaintedColor(grp.color, false)}
                  onDoubleClick={() => onSelectPaintedColor(grp.color, true)}
                >
                  <i style={{ backgroundColor: grp.color }} aria-hidden="true" />
                  <span>{grp.count.toLocaleString()}</span>
                </button>
                <button
                  type="button"
                  className="fp-cell-painted-chip-x"
                  aria-label="이 색상 색칠 지우기"
                  title="이 색상 색칠 해제"
                  onClick={() => onClearPaintedColor(grp.color)}
                >
                  <X size={9} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
          <button
            type="button"
            className="fp-cell-bar-btn is-danger fp-cell-painted-clear-all"
            title="모든 셀 색칠 해제"
            onClick={onClearAllPainted}
          >
            <Trash2 size={11} aria-hidden="true" />
            <span>전체 색칠 해제</span>
          </button>
        </div>
      )}
    </div>
  )
}
