import { useEffect, useId, useRef, useState } from 'react'
import { Check, LoaderCircle } from 'lucide-react'
import type { Auth } from '../api'
import { Button } from '../components/workspace'
import { searchUploadHierarchy, type Hierarchy, type useHierarchy } from './hierarchyUtils'

interface PathPickerProps {
  auth: Auth
  label: string
  hierarchy: ReturnType<typeof useHierarchy>
  value: string
  onChange: (value: string) => void
  onValidChange?: (valid: boolean) => void
  onReload: () => void
  disabled: boolean
}

export function PathPicker({ auth, label, hierarchy, value, onChange, onValidChange, onReload, disabled }: PathPickerProps) {
  const id = useId()
  const root = useRef<HTMLElement>(null)
  const focusResults = useRef(false)
  const [page, setPage] = useState(0)
  const [open, setOpen] = useState(false)
  const [searchBusy, setSearchBusy] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [searchResult, setSearchResult] = useState<Hierarchy | null>(null)
  const authRef = useRef(auth)
  authRef.current = auth
  const onValidChangeRef = useRef(onValidChange)
  onValidChangeRef.current = onValidChange

  const pageSize = 50
  const searching = !!value.trim()
  const totalCount = hierarchy.data?.total_count ?? hierarchy.data?.items.length ?? 0

  useEffect(() => {
    const uploadId = hierarchy.id
    if (!uploadId || !hierarchy.data || !searching) {
      setSearchResult(null)
      setSearchBusy(false)
      setSearchError('')
      onValidChangeRef.current?.(false)
      return
    }
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      setSearchBusy(true)
      searchUploadHierarchy(
        authRef.current,
        uploadId,
        { search: value.trim(), exactPath: value, offset: page * pageSize, limit: pageSize, includeMetrics: false },
        controller.signal,
      )
        .then(res => {
          if (controller.signal.aborted) return
          setSearchResult(res)
          setSearchError('')
          setSearchBusy(false)
          onValidChangeRef.current?.(Boolean(res.exact_match || res.items.some(row => row.path === value)))
        })
        .catch(cause => {
          if (controller.signal.aborted) return
          setSearchBusy(false)
          setSearchError(cause instanceof Error ? cause.message : '경로 검색에 실패했습니다.')
          onValidChangeRef.current?.(false)
        })
    }, 260)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [auth.request, hierarchy.id, hierarchy.data, searching, value, page])

  const visible = searchResult?.items || []
  const matchedCount = searchResult?.matched_count ?? visible.length
  const selected = Boolean(searching && (searchResult?.exact_match || visible.some(row => row.path === value)))
  const lastPage = Math.max(0, Math.ceil(matchedCount / pageSize) - 1)
  const currentPage = Math.min(page, lastPage)
  const start = currentPage * pageSize

  useEffect(() => {
    if (open && focusResults.current) { focusResults.current = false; root.current?.querySelector<HTMLButtonElement>('.path-results button')?.focus() }
  }, [open, visible.length])

  function choose(path: string) {
    setPage(0)
    onChange(path)
    onValidChange?.(true)
    root.current?.querySelector<HTMLInputElement>('input')?.focus()
    setOpen(false)
  }

  return <section ref={root} className="path-picker" aria-labelledby={`${id}-label`} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}>
    <label className="field" htmlFor={`${id}-search`}><span id={`${id}-label`}>{label}</span><input id={`${id}-search`} type="search" role="combobox" aria-autocomplete="list" aria-expanded={open && searching} aria-controls={`${id}-results`} value={value} placeholder="경로 일부 검색 또는 전체 경로 붙여넣기" autoComplete="off" spellCheck={false} disabled={disabled || hierarchy.loading || !!hierarchy.error || !totalCount} aria-describedby={`${id}-status`} onFocus={() => setOpen(true)} onChange={event => { setPage(0); setOpen(true); onChange(event.target.value) }} onKeyDown={event => { if (event.key === 'Escape') setOpen(false); if (event.key === 'ArrowDown' && searching) { event.preventDefault(); if (open) root.current?.querySelector<HTMLButtonElement>('.path-results button')?.focus(); else { focusResults.current = true; setOpen(true) } } if (event.key === 'Enter' && visible.length === 1 && matchedCount === 1) { event.preventDefault(); choose(visible[0].path) } }} /></label>
    {hierarchy.loading ? <p id={`${id}-status`} role="status"><LoaderCircle size={15} className="spin" />{label} 조회 중…</p> : hierarchy.error ? <div className="notice error" id={`${id}-status`}><p>{label}를 불러오지 못했습니다. 위 오류 안내를 확인하세요.</p><Button variant="outline" onClick={onReload}>경로 다시 조회</Button></div> : !totalCount ? <p id={`${id}-status`} role="status">선택한 업로드에서 조회된 경로가 없습니다.</p> : <>
      <p id={`${id}-status`} role="status">{searchBusy ? '경로 검색 중…' : searchError ? searchError : searching ? `검색 ${matchedCount.toLocaleString()}개 / 전체 ${totalCount.toLocaleString()}개` : `경로를 입력하면 전체 ${totalCount.toLocaleString()}개에서 서버 검색합니다.`}{!searchBusy && !selected && searching && ' · 목록에서 경로를 선택하세요.'}</p>
      {selected && <p className="selected-path"><Check size={15} aria-hidden="true" /><span>선택됨 · {value}</span></p>}
      {open && searching && !searchBusy && (!visible.length ? <p className="path-no-match">검색 결과가 없습니다. 경로 일부 또는 공백으로 구분한 단어를 입력하세요.</p> : <>
        <ul className="path-results" id={`${id}-results`} role="listbox" aria-label={`${label} 검색 결과`} onKeyDown={event => { const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button')); const index = buttons.indexOf(document.activeElement as HTMLButtonElement); if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus() } if (event.key === 'Escape') { root.current?.querySelector<HTMLInputElement>('input')?.focus(); setOpen(false) } }}>{visible.map(row => <li role="presentation" key={row.path}><button role="option" type="button" disabled={disabled} aria-selected={row.path === value} onClick={() => choose(row.path)}>{row.path}</button></li>)}</ul>
        {matchedCount > pageSize && <div className="path-pages"><Button variant="outline" disabled={disabled || !currentPage} aria-label={`${label} 이전 검색 결과`} onClick={() => setPage(currentPage - 1)}>이전</Button><small>{start + 1}–{Math.min(start + pageSize, matchedCount)} / {matchedCount.toLocaleString()}</small><Button variant="outline" disabled={disabled || currentPage === lastPage} aria-label={`${label} 다음 검색 결과`} onClick={() => setPage(currentPage + 1)}>다음</Button></div>}
      </>)}
    </>}
  </section>
}
