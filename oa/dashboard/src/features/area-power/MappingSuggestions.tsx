import { useEffect, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import { AnalysisDelete } from './AnalysisDelete'
import { date, request, type Auth } from './api'
import { Button, useAction } from './components/workspace'
import type { MappingDraft } from './mappingCsv'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

const count = z.union([z.string(), z.number()]).transform(Number).refine(v => Number.isSafeInteger(v) && v >= 0)
const optionalCount = z.union([z.string(), z.number()]).transform(Number).refine(v => Number.isSafeInteger(v) && v >= 0).nullish()
const report = z.object({
  suggestions: z.array(z.object({ baseline: z.string(), current: z.string(), scope: z.enum(['node', 'subtree']),
    gain: count, reason: z.string(), pattern: z.string() })),
  held: z.array(z.object({ baseline: z.string(), alternatives: z.array(z.string()), reason: z.string() })),
  baseline_unmatched: count, current_unmatched: count,
  max_depth: optionalCount, scope_baseline_unmatched: optionalCount, scope_current_unmatched: optionalCount, max_tree_depth: optionalCount,
})
const statusSchema = z.object({
  state: z.string(),
  error: z.string().nullable(),
  error_class: z.string().nullish(),
  max_depth: optionalCount,
  result: report.nullable(),
})
type Report = z.infer<typeof report>

const historySchema = z.object({
  runs: z.array(z.object({ id: z.string(), state: z.string(), created_at: z.string(), max_depth: optionalCount })),
})

export function MappingSuggestions({ auth, current, baseline, mapping, draft, maxAvailableDepth, disabled, onSaved, onInspect }: {
  auth: Auth; current: string; baseline: string; mapping: string; draft: MappingDraft[]; maxAvailableDepth?: number; disabled: boolean
  onSaved: (id: string) => Promise<void>
  onInspect: (baseline: string, current: string) => void
}) {
  const { t } = useTranslation()
  const action = useAction()
  const [run, setRun] = useState('')
  const [maxDepth, setMaxDepth] = useState('')
  const [history, setHistory] = useState<z.infer<typeof historySchema>['runs']>([])
  const [historyVersion, setHistoryVersion] = useState(0)
  const [historyId, setHistoryId] = useState('')
  const [historyError, setHistoryError] = useState('')
  useEffect(() => {
    if (disabled) return
    const controller = new AbortController()
    const query = new URLSearchParams({ current_upload_id: current, baseline_upload_id: baseline })
    request(auth, '/mapping-proposals?' + query, historySchema, undefined, controller.signal).then(value => {
      if (controller.signal.aborted) return
      setHistory(value.runs); setHistoryError('')
      setHistoryId(id => value.runs.some(row => row.id === id) ? id : value.runs[0]?.id || '')
    }).catch(err => { if (!controller.signal.aborted) setHistoryError(err instanceof Error ? err.message : i18n.t('제안 이력 조회 실패')) })
    return () => controller.abort()
  }, [auth, baseline, current, disabled, historyVersion])
  const [result, setResult] = useState<Report | null>(null)
  const [message, setMessage] = useState('')
  const [checking, setChecking] = useState(false)
  const [poll, setPoll] = useState(0)
  const [selected, setSelected] = useState(new Set<number>())
  const [filter, setFilter] = useState('')
  const [page, setPage] = useState(0)
  const [heldPage, setHeldPage] = useState(0)
  const requestId = useRef('')
  const live = useRef(true)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])

  const depthChoices = useMemo(() => {
    const limit = Math.min(50, Math.max(1, maxAvailableDepth && maxAvailableDepth > 0 ? maxAvailableDepth : 6))
    return Array.from({ length: limit }, (_, idx) => idx + 1)
  }, [maxAvailableDepth])

  function changeDepth(next: string) {
    setMaxDepth(next)
    setRun(''); setResult(null); setChecking(false); setSelected(new Set()); setMessage(''); setFilter(''); setPage(0); setHeldPage(0)
    requestId.current = ''
  }

  async function start() {
    if (!requestId.current) requestId.current = crypto.randomUUID()
    const parsedDepth = maxDepth ? Number(maxDepth) : null
    const row = await request(auth, '/mapping-proposals', z.object({ id: z.string() }), {
      current_upload_id: current, baseline_upload_id: baseline, mapping_id: mapping || null, request_id: requestId.current,
      max_depth: parsedDepth,
      draft: draft.map(r => ({ kind: 'one_to_one', scope: r.scope, baseline_paths: [r.baselinePath], current_paths: [r.currentPath] })),
    })
    if (live.current) { setRun(row.id); setHistoryId(row.id); setHistoryVersion(v => v + 1); setMessage(''); setChecking(true); setResult(null); setSelected(new Set()); setPage(0); setHeldPage(0) }
  }
  useEffect(() => {
    if (!run) return
    const controller = new AbortController()
    let timer: number | undefined
    async function load() {
      try {
        const data = await request(auth, '/mapping-proposals/' + run, statusSchema, undefined, controller.signal)
        if (controller.signal.aborted) return
        setHistory(rows => rows.map(row => row.id === run ? { ...row, state: data.state } : row))
        if (data.state === 'failed') {
          const detail = data.error === 'analysis_failure' && data.error_class ? `${data.error} (${data.error_class})` : (data.error || 'unknown')
          setMessage(i18n.t('분석 실패 · {{detail}}', { detail })); setChecking(false); setRun(''); requestId.current = ''
        } else if (data.result) {
          setResult(data.result); setMessage(''); setChecking(false)
        } else {
          setMessage(data.state === 'running' ? i18n.t('경로 후보 분석 중…') : i18n.t('중앙 VWP 작업 대기 중…'))
          timer = window.setTimeout(load, 2000)
        }
      } catch (err) {
        if (!controller.signal.aborted) { setMessage(err instanceof Error ? err.message : i18n.t('조회 실패')); setChecking(false) }
      }
    }
    void load()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [auth, run, poll])

  const patterns = useMemo(() => {
    const grouped = new Map<string, number[]>()
    result?.suggestions.forEach((row, index) => {
      const list = grouped.get(row.pattern)
      if (list) list.push(index); else grouped.set(row.pattern, [index])
    })
    return [...grouped.entries()].sort((a, b) => b[1].length - a[1].length)
  }, [result])
  const matching = patterns.flatMap(([pattern, indices]): [string, number[]][] => {
    if (pattern.includes(filter)) return [[pattern, indices]]
    const matches = indices.filter(i => result!.suggestions[i].baseline.includes(filter) || result!.suggestions[i].current.includes(filter))
    return matches.length ? [[pattern, matches]] : []
  })
  const gain = result ? [...selected].reduce((n, i) => n + result.suggestions[i].gain, 0) : 0
  function toggle(indices: number[], checked: boolean) {
    setSelected(previous => { const next = new Set(previous); for (const i of indices) { if (checked) next.add(i); else next.delete(i) } return next })
  }
  async function approve() {
    const mapping = await request(auth, '/mapping-proposals/' + run + '/approve', z.object({ id: z.string() }), { selected: [...selected] })
    if (live.current) await onSaved(mapping.id)
  }
  return <section className="mapping-suggestions" aria-label={t('AI 매핑 제안')}>
    <div className="mapping-actions">
      <label>{t('분석 depth')} <select aria-label={t('AI 매핑 제안 최대 depth')} value={maxDepth} disabled={disabled || action.busy || checking} onChange={e => changeDepth(e.target.value)}>
        <option value="">{t('전체 깊이{{maxAvailableDepth}}', { maxAvailableDepth: maxAvailableDepth ? ` ${t('(최대 {{maxAvailableDepth}})', { maxAvailableDepth })}` : '' })}</option>
        {depthChoices.map(depth => <option key={depth} value={String(depth)}>{t('depth {{depth}} 이하{{depth2}}', { depth, depth2: depth === 1 ? ` ${t('(최상위 블록)')}` : '' })}</option>)}
      </select></label>
      <Button variant="outline" disabled={disabled || action.busy || checking || !!result || !!run} onClick={() => action.run(start, '')}>{t('AI 매핑 제안 분석')}</Button>
      {!run && !checking && <small>{t('VWP에서 지정한 depth까지의 미대응 경로를 분석합니다. 하위가 동일하면 subtree 규칙으로 자동 묶고, 선택한 제안과 작성 중인 규칙을 함께 저장합니다.')}</small>}
      {message && <span role="status">{message}</span>}
      {run && !checking && !result && <Button variant="outline" onClick={() => { setChecking(true); setPoll(n => n + 1) }}>{t('결과 다시 조회')}</Button>}
    </div>{action.feedback}
    {historyError && <p role="alert">{historyError}</p>}
    {history.length > 0 && !disabled && <div className="mapping-actions"><label>{t('내 매핑 제안 이력')} <select value={historyId} onChange={e => setHistoryId(e.target.value)}>
      {history.map(row => <option key={row.id} value={row.id}>{date(row.created_at)}{row.max_depth != null ? ` · depth ≤ ${row.max_depth}` : ''} · {row.state}</option>)}</select></label>
      <Button variant="outline" size="sm" disabled={checking || !historyId || historyId === run} onClick={() => {
        setRun(historyId); setResult(null); setSelected(new Set()); setChecking(true); setMessage(''); setFilter(''); setPage(0); setHeldPage(0)
      }}>{t('이력 열기')}</Button>
      {historyId && <AnalysisDelete key={historyId} auth={auth} id={historyId} mapping active={history.some(row => row.id === historyId && ['queued','running'].includes(row.state))}
        onDeleted={ids => {
          if (ids.includes(run)) { setRun(''); setResult(null); setChecking(false); setSelected(new Set()); setMessage(''); requestId.current = '' }
          setHistory(rows => rows.filter(row => !ids.includes(row.id))); setHistoryId(''); setHistoryVersion(v => v + 1)
        }} />}</div>}
    {result && <>
      <p>{t('{{maxDepth}}제안 {{suggestionCount}}개 · 선택 적용 시 새로 연결 {{gain}}쌍 · 전체 남는 미대응 기준 {{baselineUnmatched}}개 / 현재 {{currentUnmatched}}개{{scopeBaselineUnmatched}}', { maxDepth: result.max_depth != null ? `${t('분석 범위 depth ≤ {{maxDepth}} ·', { maxDepth: result.max_depth })} ` : '', suggestionCount: result.suggestions.length, gain, baselineUnmatched: result.baseline_unmatched - gain, currentUnmatched: result.current_unmatched - gain, scopeBaselineUnmatched: result.max_depth != null && result.scope_baseline_unmatched != null && result.scope_current_unmatched != null ? ` ${t('(범위 내 최초 미대응 기준 {{scopeBaselineUnmatched}}개 / 현재 {{scopeCurrentUnmatched}}개)', { scopeBaselineUnmatched: result.scope_baseline_unmatched, scopeCurrentUnmatched: result.scope_current_unmatched })}` : '' })}</p>
      {patterns.length > 0 && <><input aria-label={t('매핑 제안 검색')} placeholder={t('변경 패턴 또는 경로 검색')} value={filter} onChange={e => { setFilter(e.target.value); setPage(0) }} />
        {matching.slice(page * 12, page * 12 + 12).map(([pattern, indices]) => <Pattern key={pattern} pattern={pattern} indices={indices} rows={result.suggestions} selected={selected} toggle={toggle} />)}
        {matching.length > 12 && <Pages page={page} size={12} total={matching.length} set={setPage} />}
        <Button disabled={!selected.size || disabled || action.busy} onClick={() => action.run(approve, t('대응을 저장했습니다.'))}>{t('선택한 제안 {{count}}개 승인·대응 저장', { count: selected.size })}</Button>
      </>}
      {result.held.length > 0 && <details><summary>{t('판단 보류 · 기준 {{count}}개', { count: result.held.length })}</summary>
        <ul>{result.held.slice(heldPage * 20, heldPage * 20 + 20).map(h => <li key={h.baseline}>
          <strong>{h.baseline}</strong> · {({ ambiguous: t('후보를 구별할 근거 부족'), unresolved: t('대응 근거 부족'), possible_merge: t('같은 현재 경로를 가리킴 · 병합 여부 확인'), possible_split: t('자식이 여러 후보로 나뉨 · 분할 여부 확인') } as Record<string,string>)[h.reason] || h.reason}
          <div className="mapping-actions">{(h.alternatives.length ? h.alternatives : ['']).map(path => <Button key={path} variant="ghost" disabled={disabled} onClick={() => onInspect(h.baseline, path)}>{t('{{path}} · 수동 대응에 입력', { path: path || t('현재 경로 검색') })}</Button>)}</div>
        </li>)}</ul>
        {result.held.length > 20 && <Pages page={heldPage} size={20} total={result.held.length} set={setHeldPage} />}</details>}
    </>}
  </section>
}

function Pages({ page, size, total, set }: { page: number; size: number; total: number; set: (value: number) => void }) {
  const { t } = useTranslation()
  return <div className="mapping-actions"><Button variant="ghost" disabled={!page} onClick={() => set(page - 1)}>{t('이전')}</Button>{page + 1} / {Math.ceil(total / size)}<Button variant="ghost" disabled={(page + 1) * size >= total} onClick={() => set(page + 1)}>{t('다음')}</Button></div>
}

function Pattern({ pattern, indices, rows, selected, toggle }: { pattern: string; indices: number[]; rows: Report['suggestions']; selected: Set<number>; toggle: (indices: number[], checked: boolean) => void }) {
  const { t } = useTranslation()
  const [page, setPage] = useState(0)
  return <details><summary>{t('{{pattern}} · {{count}}개', { pattern, count: indices.length })}</summary>
    <label><input type="checkbox" checked={indices.every(i => selected.has(i))} onChange={e => toggle(indices, e.target.checked)} />{t('표시된 패턴 {{count}}개 선택', { count: indices.length })}</label>
    <ul>{indices.slice(page * 20, page * 20 + 20).map(i => <li key={i}><label><input type="checkbox" checked={selected.has(i)} onChange={e => toggle([i], e.target.checked)} />
      {t('{{baseline}} → {{current}} · {{scope}} · {{gain}}쌍', { baseline: rows[i].baseline, current: rows[i].current, scope: rows[i].scope === 'subtree' ? t('하위 트리') : t('단일 경로'), gain: rows[i].gain })}</label><small>{rows[i].reason}</small></li>)}</ul>
    {indices.length > 20 && <Pages page={page} size={20} total={indices.length} set={setPage} />}
  </details>
}
