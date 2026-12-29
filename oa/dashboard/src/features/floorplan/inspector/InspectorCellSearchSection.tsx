import { useCallback, useEffect, useRef, useState } from 'react'
import { Crosshair, LoaderCircle, Search, X } from 'lucide-react'
import { extractErrorMessage } from '@/lib/apiErrors'
import type {
  CellKindFilter,
  CellNamePackStore,
  CellNameSearchProgress,
  CellNameSearchResult,
} from '../cellNamePack'
import type { ModuleLayer } from '../moduleContours'
import { HierPathText } from './InspectorPrimitives'
import type { FloorplanInspectorProps, OpenCopyMenuFn } from './inspectorTypes'

export function useCellNameSearch({
  cellNamePackStore,
  cellKindFilter,
  selectedModule,
}: {
  cellNamePackStore: CellNamePackStore | null
  cellKindFilter: CellKindFilter
  selectedModule: string
}) {
  const [cellNameQuery, setCellNameQuery] = useState('')
  const [cellSearchScopeOnly, setCellSearchScopeOnly] = useState(false)
  const [cellSearchBusy, setCellSearchBusy] = useState(false)
  const [cellSearchProgress, setCellSearchProgress] = useState<{
    scannedBlocks: number
    eligibleBlocks: number
    totalBlocks: number
  } | null>(null)
  const [cellSearchResult, setCellSearchResult] = useState<CellNameSearchResult | null>(null)
  const [cellSearchError, setCellSearchError] = useState<string | null>(null)
  const [cellSearchNonce, setCellSearchNonce] = useState(0)
  const cellSearchInputRef = useRef<HTMLInputElement>(null)

  const triggerRetry = useCallback(() => {
    setCellSearchNonce(n => n + 1)
  }, [])

  const handoffQueryToCellSearch = useCallback((rawQuery: string) => {
    const clean = rawQuery.trim()
    if (!clean) return
    setCellSearchScopeOnly(false)
    setCellNameQuery(clean)
    setCellSearchNonce(n => n + 1)
    window.setTimeout(() => {
      cellSearchInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      cellSearchInputRef.current?.focus()
    }, 30)
  }, [])

  useEffect(() => {
    if (!selectedModule && cellSearchScopeOnly) {
      setCellSearchScopeOnly(false)
    }
  }, [selectedModule, cellSearchScopeOnly])

  useEffect(() => {
    if (!cellNamePackStore) {
      setCellSearchResult(null)
      setCellSearchProgress(null)
      setCellSearchError(null)
      setCellSearchBusy(false)
      return
    }
    const q = cellNameQuery.trim()
    if (!q && cellKindFilter === 'all') {
      setCellSearchResult(null)
      setCellSearchProgress(null)
      setCellSearchError(null)
      setCellSearchBusy(false)
      return
    }
    if (!q && cellKindFilter !== 'all' && !selectedModule) {
      setCellSearchResult(null)
      setCellSearchProgress(null)
      setCellSearchError(null)
      setCellSearchBusy(false)
      return
    }
    const ctrl = new AbortController()
    const totalBlocks = cellNamePackStore.index.blocks.length
    const effectiveScope = selectedModule && (!q || cellSearchScopeOnly) ? selectedModule : undefined
    const debounceMs = cellNamePackStore.hasRemoteSearch ? 280 : 240
    const timer = window.setTimeout(() => {
      setCellSearchBusy(true)
      setCellSearchError(null)
      setCellSearchProgress(
        cellNamePackStore.hasRemoteSearch
          ? null
          : { scannedBlocks: 0, eligibleBlocks: totalBlocks, totalBlocks },
      )
      void cellNamePackStore
        .searchCells(
          q,
          {
            kindFilter: cellKindFilter,
            scopePrefix: effectiveScope,
            limit: 80,
            includeModules: true,
            onProgress: (prog: CellNameSearchProgress) => {
              if (ctrl.signal.aborted) return
              setCellSearchProgress({
                scannedBlocks: prog.scannedBlocks,
                eligibleBlocks: prog.eligibleBlocks,
                totalBlocks: prog.totalBlocks,
              })
              setCellSearchResult({
                items: prog.items,
                modules: prog.modules,
                totalMatches: prog.totalMatches,
                scannedBlocks: prog.scannedBlocks,
                eligibleBlocks: prog.eligibleBlocks,
                totalBlocks: prog.totalBlocks,
                failedBlocks: prog.failedBlocks,
                truncated: prog.truncated,
                engine: prog.engine,
              })
            },
          },
          ctrl.signal,
        )
        .then(res => {
          if (!ctrl.signal.aborted) {
            setCellSearchResult(res)
            if ((res.failedBlocks ?? 0) > 0 && res.items.length === 0 && !(res.modules?.length)) {
              setCellSearchError(`${res.failedBlocks}개 셀 이름 블록을 불러오지 못했습니다. 다시 시도해 주세요.`)
            }
          }
        })
        .catch(err => {
          if (ctrl.signal.aborted) return
          setCellSearchError(extractErrorMessage(err, '셀 검색 요청 중 오류가 발생했습니다.'))
        })
        .finally(() => {
          if (!ctrl.signal.aborted) {
            setCellSearchBusy(false)
            setCellSearchProgress(null)
          }
        })
    }, debounceMs)
    return () => {
      window.clearTimeout(timer)
      ctrl.abort()
    }
  }, [cellNamePackStore, cellNameQuery, cellKindFilter, selectedModule, cellSearchScopeOnly, cellSearchNonce])

  return {
    cellNameQuery,
    setCellNameQuery,
    cellSearchScopeOnly,
    setCellSearchScopeOnly,
    cellSearchBusy,
    cellSearchProgress,
    cellSearchResult,
    cellSearchError,
    cellSearchInputRef,
    triggerRetry,
    handoffQueryToCellSearch,
  }
}

export type CellNameSearchController = ReturnType<typeof useCellNameSearch>

export function InspectorCellSearchSection({
  inspectorProps,
  cellNameSep,
  moduleLayerByPath,
  focusBboxOnCanvas,
  openCopyMenu,
  search,
}: {
  inspectorProps: FloorplanInspectorProps
  cellNameSep: string
  moduleLayerByPath: Map<string, ModuleLayer>
  focusBboxOnCanvas: (bbox: [number, number, number, number], pad?: number) => void
  openCopyMenu: OpenCopyMenuFn
  search: CellNameSearchController
}) {
  const {
    isTop,
    cellNamePackStore = null,
    cellKindFilter = 'all',
    onCellKindFilterChange,
    selectedModule,
    highlightedCell = null,
    onFocusCell,
    onToggleModuleLayer,
  } = inspectorProps

  if (isTop || !cellNamePackStore) return null

  const {
    cellNameQuery,
    setCellNameQuery,
    cellSearchScopeOnly,
    setCellSearchScopeOnly,
    cellSearchBusy,
    cellSearchProgress,
    cellSearchResult,
    cellSearchError,
    cellSearchInputRef,
    triggerRetry,
  } = search

  return (
    <section className="fp-card" aria-label="개별 Cell 및 깊은 계층 검색">
      <div className="fp-card-head">
        <h4>
          <Search size={13} aria-hidden="true" /> 개별 Cell · 깊은 계층 검색
          <span className="fp-mod-count">{cellNamePackStore.index.totals.cell_count.toLocaleString()}</span>
        </h4>
        {highlightedCell && onFocusCell && (
          <button type="button" className="fp-link-btn" onClick={() => onFocusCell(null)}>선택 해제</button>
        )}
      </div>

      {highlightedCell && (
        <div
          className="fp-selected-cell-card"
          onContextMenu={e =>
            openCopyMenu(e, {
              fullPath: highlightedCell.fullPath,
              leafName: highlightedCell.leafName,
              separator: cellNameSep,
              badge: highlightedCell.kind === 'ff' ? 'FF' : highlightedCell.kind === 'lat' ? 'LAT' : '일반',
            })
          }
        >
          <div className="fp-selected-cell-head">
            <span className={`fp-cell-kind-tag is-${highlightedCell.kind}`}>
              {highlightedCell.kind === 'ff' ? 'FF' : highlightedCell.kind === 'lat' ? 'LAT' : '일반'}
            </span>
            <code className="fp-coord-val">({highlightedCell.x}, {highlightedCell.y}) µm</code>
            {onFocusCell && (
              <button
                type="button"
                className="fp-link-btn"
                style={{ marginLeft: 4 }}
                title="선택된 Cell 위치로 다시 확대"
                onClick={() => onFocusCell(highlightedCell)}
              >
                <Crosshair size={11} aria-hidden="true" /> 위치 이동
              </button>
            )}
            {onFocusCell && (
              <button
                type="button"
                className="fp-selected-cell-close"
                aria-label="선택된 Cell 닫기"
                onClick={() => onFocusCell(null)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="fp-selected-cell-name" title={highlightedCell.fullPath}>
            {highlightedCell.fullPath}
          </div>
        </div>
      )}

      <div className="fp-cell-search-row">
        <input
          ref={cellSearchInputRef}
          type="search"
          className="fp-macro-search"
          placeholder="셀 이름, 깊은 계층, 공백 AND, * 와일드카드, 핀 경로…"
          value={cellNameQuery}
          onChange={e => setCellNameQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') triggerRetry()
          }}
        />
        {cellNameQuery && (
          <button
            type="button"
            className="fp-cell-search-clear"
            aria-label="검색어 지우기"
            title="검색어 지우기"
            onClick={() => setCellNameQuery('')}
          >
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </div>

      {(cellKindFilter !== 'all' || selectedModule) && (
        <div className="fp-cell-search-meta-bar">
          {cellKindFilter !== 'all' && (
            <button
              type="button"
              className="fp-cell-search-filter-pill"
              title="현재 종류 필터가 검색 결과에 적용 중입니다. 클릭하면 전체 종류로 해제합니다."
              onClick={() => onCellKindFilterChange?.('all')}
            >
              종류 필터: {cellKindFilter === 'ff' ? 'FF만' : cellKindFilter === 'lat' ? 'LAT만' : cellKindFilter === 'seq' ? 'FF+LAT만' : '일반만'}
              <X size={10} aria-hidden="true" />
            </button>
          )}
          {selectedModule && (
            <button
              type="button"
              className={`fp-cell-search-filter-pill${cellSearchScopeOnly ? '' : ' is-muted'}`}
              aria-pressed={cellSearchScopeOnly}
              title={cellSearchScopeOnly ? `검색 범위를 '${selectedModule}' 내부로 제한 중 (클릭하면 전체 칩 검색)` : `클릭하면 '${selectedModule}' 내부로만 검색 범위 한정`}
              onClick={() => setCellSearchScopeOnly(prev => !prev)}
            >
              {cellSearchScopeOnly ? '모듈 한정 ON' : '선택 모듈 내 검색'}: {selectedModule.split('/').pop() || selectedModule}
            </button>
          )}
        </div>
      )}

      {cellSearchBusy && (
        <div className="fp-inline-loading" role="status">
          <LoaderCircle size={13} className="spin" aria-hidden="true" />
          <span>
            {cellSearchProgress && cellSearchProgress.eligibleBlocks > 0
              ? `전체 셀 검색 중… ${cellSearchProgress.scannedBlocks}/${cellSearchProgress.eligibleBlocks} 블록${cellSearchResult?.items.length ? ` · ${cellSearchResult.items.length}건 발견` : ''}`
              : `전체 ${cellNamePackStore.index.totals.cell_count.toLocaleString()}개 셀 고속 검색 중…`}
          </span>
        </div>
      )}

      {cellSearchError && !cellSearchBusy && (
        <div className="fp-cell-search-error" role="alert">
          <span>{cellSearchError}</span>
          <button
            type="button"
            className="fp-link-btn"
            onClick={triggerRetry}
          >
            다시 시도
          </button>
        </div>
      )}

      {cellSearchResult ? (
        <>
          {cellSearchResult.strippedPinSuffix && (
            <small className="fp-muted-note">
              핀 접미사(<code>/{cellSearchResult.strippedPinSuffix}</code>)를 제외하고 일치하는 Cell을 찾았습니다.
            </small>
          )}
          {(cellSearchResult.failedBlocks ?? 0) > 0 && !cellSearchBusy && (cellSearchResult.items.length > 0 || (cellSearchResult.modules?.length ?? 0) > 0) && (
            <div className="fp-cell-search-error" role="status">
              <span>일부 블록({cellSearchResult.failedBlocks}개) 조회에 실패했습니다.</span>
              <button type="button" className="fp-link-btn" onClick={triggerRetry}>재시도</button>
            </div>
          )}
          {!cellSearchBusy && (cellSearchResult.modules?.length ?? 0) > 0 && (
            <>
              <div className="fp-cell-search-subhead">
                <span>깊은 계층 모듈 ({cellSearchResult.modules!.length}개)</span>
                <span>클릭 시 영역 확대</span>
              </div>
              <div className="fp-compact-list" style={{ maxHeight: 148 }}>
                {cellSearchResult.modules!.map(mod => (
                  <button
                    key={`deep-mod-${mod.path}`}
                    type="button"
                    className="fp-list-row fp-macro-list-row"
                    onClick={() => {
                      focusBboxOnCanvas(mod.bbox, 0.25)
                      if (!moduleLayerByPath.has(mod.path)) {
                        onToggleModuleLayer(mod.path)
                      }
                    }}
                    onContextMenu={e =>
                      openCopyMenu(e, {
                        fullPath: mod.path,
                        separator: cellNameSep,
                        badge: 'MOD',
                      })
                    }
                    title={`${mod.path}\n${mod.cellCount.toLocaleString()} cells · bbox [${mod.bbox.map(v => Math.round(v)).join(', ')}] µm\n우클릭: 경로·이름 복사`}
                  >
                    <span className="fp-macro-row-top">
                      <span className="fp-cell-kind-tag is-std">MOD</span>
                      <HierPathText path={mod.path} />
                    </span>
                    <span className="fp-macro-row-sub">
                      <small className="fp-macro-row-master">{mod.cellCount.toLocaleString()} cells</small>
                      <code className="fp-coord-val">
                        {Math.round(mod.bbox[2] - mod.bbox[0])}×{Math.round(mod.bbox[3] - mod.bbox[1])} µm
                      </code>
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}
          {(cellSearchResult.items.length > 0 || (!cellSearchBusy && !cellSearchError)) && (
            <>
              {cellSearchResult.items.length > 0 && (
                <div className="fp-cell-search-subhead">
                  <span>
                    개별 Cell
                    {typeof cellSearchResult.totalMatches === 'number' && cellSearchResult.totalMatches > cellSearchResult.items.length
                      ? ` · 총 ${cellSearchResult.totalMatches.toLocaleString()}건 중 상위 ${cellSearchResult.items.length}건`
                      : ` (${cellSearchResult.items.length}건)`}
                  </span>
                  {typeof cellSearchResult.elapsedMs === 'number' && (
                    <span>{cellSearchResult.elapsedMs}ms</span>
                  )}
                </div>
              )}
              <div className="fp-compact-list">
                {cellSearchResult.items.map(cell => {
                  const active = highlightedCell?.fullPath === cell.fullPath
                  const kindBadge = cell.kind === 'ff' ? 'FF' : cell.kind === 'lat' ? 'LAT' : '일반'
                  return (
                    <button
                      key={cell.fullPath}
                      type="button"
                      className={`fp-list-row fp-macro-list-row${active ? ' is-selected' : ''}`}
                      onClick={() => onFocusCell?.(cell)}
                      onContextMenu={e =>
                        openCopyMenu(e, {
                          fullPath: cell.fullPath,
                          leafName: cell.leafName,
                          separator: cellNameSep,
                          badge: kindBadge,
                        })
                      }
                      title={`${cell.fullPath}\n${cell.kind.toUpperCase()} · (${cell.x}, ${cell.y}) µm\n우클릭: 경로·이름 복사`}
                    >
                      <span className="fp-macro-row-top">
                        <span className={`fp-cell-kind-tag is-${cell.kind}`}>
                          {cell.kind === 'ff' ? 'FF' : cell.kind === 'lat' ? 'LAT' : '일반'}
                        </span>
                        <HierPathText path={cell.fullPath} />
                      </span>
                      <span className="fp-macro-row-sub">
                        <small className="fp-macro-row-master">{cell.parentPath || '(top)'}</small>
                        <code className="fp-coord-val">({cell.x}, {cell.y})</code>
                      </span>
                    </button>
                  )
                })}
                {!cellSearchBusy && !cellSearchResult.items.length && !(cellSearchResult.modules?.length) && !cellSearchError && (
                  <small className="text-muted">
                    전체 {cellSearchResult.scannedBlocks.toLocaleString()}개 블록 조회 완료 — 일치하는 Cell이 없습니다.
                    {cellKindFilter !== 'all' ? ' (상단 종류 필터가 적용 중인지 확인하세요.)' : ''}
                  </small>
                )}
              </div>
            </>
          )}
          {!cellSearchBusy && (cellSearchResult.truncated || cellSearchResult.partial) && (
            <small className="fp-muted-note">
              {cellSearchResult.partial
                ? `시간 제한으로 ${cellSearchResult.scannedBlocks}/${cellSearchResult.eligibleBlocks ?? cellSearchResult.totalBlocks} 블록까지 우선 조회됨 — 경로·키워드를 더 구체화해 주세요.`
                : `정확·리프 일치 우선 상위 ${cellSearchResult.items.length}건 표시${typeof cellSearchResult.totalMatches === 'number' ? ` (전체 ${cellSearchResult.totalMatches.toLocaleString()}건)` : ''} — 공백으로 키워드를 추가하면 바로 좁힐 수 있습니다.`}
            </small>
          )}
        </>
      ) : !cellSearchBusy && !cellSearchError ? (
        <small className="fp-muted-note">
          셀 이름·깊은 계층·공백 구분 다중 키워드(예: <code>u_alu data_reg</code>)·<code>*</code> 와일드카드·STA 핀 경로(<code>.../Q</code>)를 전수 고속 검색합니다.
        </small>
      ) : null}
    </section>
  )
}
