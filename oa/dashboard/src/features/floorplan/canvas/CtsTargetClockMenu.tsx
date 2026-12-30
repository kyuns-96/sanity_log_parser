/**
 * Target Clock multi-select Web Menu & reusable picker for CTS Longest Path review.
 *
 * Used in:
 *  - Default viewer toolbar (`CtsTargetClockMenu` Popover right next to CTS · Clock Tree)
 *  - Checklist CTS Review step workbench & CTS Inspector tab (`CtsTargetClockPickerBody`)
 */

import { useMemo, useState } from 'react'
import { Popover } from 'radix-ui'
import {
  ChevronDown,
  Cpu,
  Crosshair,
  Diamond,
  Route,
  Search,
  X,
} from 'lucide-react'
import {
  clockColorHex,
  type CtsPackStore,
  type CtsViewState,
} from '../ctsPack'
import type { CtsClockLongestPath } from './ctsLongestPath'
import { useTranslation } from 'react-i18next'

export interface CtsTargetClockPickerBodyProps {
  store: CtsPackStore
  view: CtsViewState
  onViewChange: (next: CtsViewState) => void
  isDarkTheme: boolean
  longestPaths?: CtsClockLongestPath[]
  focusedClockId?: number | null
  onFocusClockPath?: (clockId: number) => void
  compact?: boolean
}

export function CtsTargetClockPickerBody({
  store,
  view,
  onViewChange,
  isDarkTheme,
  longestPaths,
  focusedClockId = null,
  onFocusClockPath,
  compact = false,
}: CtsTargetClockPickerBodyProps) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')

  const selectedIds = useMemo(() => {
    const raw = view.longestPathClockIds || []
    return raw.filter(id => store.clockById.has(id))
  }, [view.longestPathClockIds, store])

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const showGenPoints = view.showLongestPathGenPoints !== false
  const showPathSinks = view.showLongestPathSinks !== false

  const longestByClockId = useMemo(() => {
    const m = new Map<number, CtsClockLongestPath>()
    for (const lp of longestPaths || []) m.set(lp.clockId, lp)
    return m
  }, [longestPaths])

  const orderedRows = useMemo(() => {
    const rows: { id: number; depth: number }[] = []
    const visited = new Set<number>()
    const walk = (cid: number, dep: number) => {
      if (visited.has(cid)) return
      visited.add(cid)
      rows.push({ id: cid, depth: dep })
      for (const ch of store.primaryChildClockIdsById.get(cid) || []) {
        walk(ch, dep + 1)
      }
    }
    for (const rid of store.rootClockIds) walk(rid, 0)
    for (const cid of store.orderedClockIds) walk(cid, store.clockDepthById.get(cid) ?? 0)

    const q = query.trim().toLowerCase()
    if (!q) return rows
    const matched = new Set<number>()
    for (const r of rows) {
      const ck = store.clockById.get(r.id)
      if (!ck) continue
      if (
        ck.name.toLowerCase().includes(q) ||
        (ck.root_pin && ck.root_pin.toLowerCase().includes(q)) ||
        (ck.gen_rule && ck.gen_rule.toLowerCase().includes(q))
      ) {
        matched.add(r.id)
      }
    }
    return rows.filter(r => matched.has(r.id))
  }, [store, query])

  const generatedClockIds = useMemo(
    () => store.orderedClockIds.filter(id => store.isClockGenerated(id)),
    [store],
  )

  function updateSelectedIds(nextIds: number[]) {
    const names = nextIds
      .map(id => store.clockById.get(id)?.name)
      .filter((n): n is string => Boolean(n))
    onViewChange({
      ...view,
      longestPathClockIds: nextIds,
      longestPathClockNames: names,
      ...(!view.enabled && view.selectedSinkIdx !== null ? { selectedSinkIdx: null } : {}),
    })
  }

  function toggleClock(clockId: number) {
    if (selectedSet.has(clockId)) {
      updateSelectedIds(selectedIds.filter(id => id !== clockId))
    } else {
      updateSelectedIds([...selectedIds, clockId])
    }
  }

  return (
    <div className={`fp-cts-target-picker${compact ? ' is-compact' : ''}`}>
      <div className="fp-cts-target-actions">
        <button
          type="button"
          className="fp-cts-target-qbtn"
          onClick={() => updateSelectedIds([...store.orderedClockIds])}
          disabled={selectedIds.length === store.index.clocks.length}
        >
          {t('전체 선택 ({{clockCount}})', { clockCount: store.index.clocks.length })}
        </button>
        {generatedClockIds.length > 0 && (
          <button
            type="button"
            className="fp-cts-target-qbtn"
            onClick={() => updateSelectedIds([...generatedClockIds])}
          >
            {t('Generated만 ({{generatedClockIdCount}})', { generatedClockIdCount: generatedClockIds.length })}
          </button>
        )}
        <button
          type="button"
          disabled={selectedIds.length === 0}
          className="fp-cts-target-qbtn is-clear"
          onClick={() => updateSelectedIds([])}
        >
          <X size={11} aria-hidden="true" />
          {t('초기화')}
        </button>
      </div>

      <label className="fp-tpl-check fp-cts-target-gen-toggle">
        <input
          type="checkbox"
          checked={showGenPoints}
          onChange={e => onViewChange({ ...view, showLongestPathGenPoints: e.target.checked })}
        />
        <Diamond size={11} aria-hidden="true" className="fp-cts-gen-icon" />
        <span>{t('Generated Point 마커 · 핀 이름 표시')}</span>
      </label>

      <label className="fp-tpl-check fp-cts-target-gen-toggle">
        <input
          type="checkbox"
          checked={showPathSinks}
          onChange={e => {
            const nextShow = e.target.checked
            onViewChange({
              ...view,
              showLongestPathSinks: nextShow,
              ...(!nextShow && !view.enabled && view.selectedSinkIdx !== null ? { selectedSinkIdx: null } : {}),
            })
          }}
        />
        <Cpu size={11} aria-hidden="true" className="fp-cts-sink-icon" />
        <span>{t('선택 Clock Sink Pin · Cell 표시')}</span>
      </label>

      {store.index.clocks.length > 4 && (
        <label className="fp-cts-tree-search fp-cts-target-search">
          <Search size={11} aria-hidden="true" />
          <input
            type="text"
            placeholder={t('Target Clock · Generated Pin 검색…')}
            aria-label={t('Target Clock 검색')}
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="fp-cts-target-search-clr"
              aria-label={t('검색어 지우기')}
              onClick={() => setQuery('')}
            >
              <X size={11} aria-hidden="true" />
            </button>
          )}
        </label>
      )}

      <div className="fp-cts-target-list" role="listbox" aria-multiselectable="true" aria-label={t('Target Clock 목록')}>
        {orderedRows.length === 0 ? (
          <div className="fp-cts-target-empty">{t('검색 조건과 일치하는 클럭이 없습니다.')}</div>
        ) : (
          orderedRows.map(row => {
            const ck = store.clockById.get(row.id)
            if (!ck) return null
            const fam = store.clockFamilyTotalsById.get(ck.id)
            const isGen = store.isClockGenerated(ck.id)
            const isChecked = selectedSet.has(ck.id)
            const isFocused = focusedClockId === ck.id
            const color = clockColorHex(ck.id, isDarkTheme)
            const lp = longestByClockId.get(ck.id)
            const maxLat = lp?.arrivalPs ?? ck.max_latency_ps ?? fam?.maxLat ?? null
            const maxDepth = lp?.depth ?? (ck.sink_count > 0 ? ck.max_depth : (fam?.maxDepth ?? ck.max_depth))
            const padLeft = Math.min(4, row.depth) * 12 + 6
            return (
              <div
                key={ck.id}
                role="option"
                aria-selected={isChecked}
                className={`fp-cts-target-row${isChecked ? ' is-selected' : ''}${isFocused ? ' is-focused' : ''}`}
                style={{ paddingLeft: `${padLeft}px` }}
              >
                <label className="fp-cts-target-row-main">
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={() => toggleClock(ck.id)}
                  />
                  <em className={`fp-cts-mg-badge ${isGen ? 'is-g' : 'is-m'}`}>{isGen ? 'G' : 'M'}</em>
                  <i className="fp-cts-dot" style={{ background: color }} aria-hidden="true" />
                  <span className="fp-cts-target-name-col">
                    <span className="fp-cts-target-name-line">
                      <strong className="fp-cts-tree-name">{ck.name}</strong>
                      {ck.gen_rule && <span className="fp-cts-rule-tag">{ck.gen_rule}</span>}
                    </span>
                    {isGen && ck.root_pin && (
                      <span className="fp-cts-target-pin" title={`Generated Point: ${ck.root_pin}`}>
                        {ck.root_pin}
                      </span>
                    )}
                  </span>
                </label>
                <span className="fp-cts-target-meta">
                  {maxLat !== null ? <b>{maxLat.toFixed(0)}ps</b> : <span>L{maxDepth}</span>}
                  {isChecked && onFocusClockPath && (
                    <button
                      type="button"
                      className="fp-cts-target-focus-btn"
                      title={t('{{name}} Longest Path로 화면 맞춤', { name: ck.name })}
                      aria-label={t('{{name}} Longest Path로 화면 맞춤', { name: ck.name })}
                      onClick={e => {
                        e.stopPropagation()
                        onFocusClockPath(ck.id)
                      }}
                    >
                      <Crosshair size={11} aria-hidden="true" />
                    </button>
                  )}
                </span>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

export interface CtsTargetClockMenuProps {
  store: CtsPackStore
  view: CtsViewState
  onViewChange: (next: CtsViewState) => void
  isDarkTheme: boolean
  longestPaths: CtsClockLongestPath[]
  focusedClockId: number | null
  onFocusClockPath: (clockId: number) => void
  onFitAllPaths: () => void
}

export function CtsTargetClockMenu({
  store,
  view,
  onViewChange,
  isDarkTheme,
  longestPaths,
  focusedClockId,
  onFocusClockPath,
  onFitAllPaths,
}: CtsTargetClockMenuProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const selectedCount = longestPaths.length

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={`fp-menu-trigger fp-cts-target-trigger${selectedCount > 0 ? ' is-on' : ''}`}
          aria-pressed={selectedCount > 0}
          title={t('CTS 리뷰 — Target Clock(다중 선택) Longest Path 배선 형상 및 Generated Point 표시')}
        >
          <Route size={14} aria-hidden="true" />
          <span>Target Clock</span>
          {selectedCount > 0 && <span className="fp-menu-count">{selectedCount}</span>}
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="fp-cts-target-popover"
          align="start"
          sideOffset={6}
          collisionPadding={12}
        >
          <div className="fp-cts-target-pop-head">
            <div>
              <strong className="fp-cts-target-pop-title">CTS Target Clock · Longest Path</strong>
              <span className="fp-cts-target-pop-sub">
                {t('여러 클럭 선택 시 최장 경로 배선 & Generated Point 표시')}
              </span>
            </div>
            <button
              type="button"
              disabled={selectedCount === 0}
              className="fp-cts-target-fit-btn"
              title={t('선택된 Longest Path 전체 보기')}
              onClick={() => {
                onFitAllPaths()
                setOpen(false)
              }}
            >
              <Crosshair size={11} aria-hidden="true" />
              {t('전체 맞춤')}
            </button>
          </div>

          <CtsTargetClockPickerBody
            store={store}
            view={view}
            onViewChange={onViewChange}
            isDarkTheme={isDarkTheme}
            longestPaths={longestPaths}
            focusedClockId={focusedClockId}
            onFocusClockPath={cid => {
              onFocusClockPath(cid)
              setOpen(false)
            }}
          />

          <div className="fp-cts-target-pop-foot">
            <span>
              {t('선택됨')} <strong>{selectedCount}</strong> / {store.index.clocks.length} clocks
            </span>
            <span className="fp-cts-target-foot-legend">
              <i className="fp-cts-legend-sq" aria-hidden="true" />Root
              <i className="fp-cts-legend-dm" aria-hidden="true" />Gen Point
              <i className="fp-cts-legend-end" aria-hidden="true" />Longest Sink
            </span>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
