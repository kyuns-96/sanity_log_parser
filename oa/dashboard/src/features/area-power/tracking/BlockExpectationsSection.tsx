import { useMemo, useState } from 'react'
import { Check, ChevronRight, Pencil, Plus, Sparkles, Trash2 } from 'lucide-react'
import { array, format, object, request, text, unknownSchema, type Auth } from '../api'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '../components/workspace'
import { useTranslation } from 'react-i18next'

interface BlockExpectationsSectionProps {
  auth: Auth
  areaProjectId: string
  selectedBlockId: string
  canWrite: boolean
  expectations: Array<Record<string, unknown>>
  proposals?: Array<Record<string, unknown>>
  busy: boolean
  runAction: (fn: () => Promise<void>, success?: string) => Promise<void>
  onReload: () => Promise<void>
}

export function BlockExpectationsSection({
  auth,
  areaProjectId,
  selectedBlockId,
  canWrite,
  expectations,
  proposals = [],
  busy,
  runAction,
  onReload,
}: BlockExpectationsSectionProps) {
  const { t } = useTranslation()
  const [editingEntityId, setEditingEntityId] = useState<string | null>(null)
  const [editingRowVersion, setEditingRowVersion] = useState<number | null>(null)
  const [expText, setExpText] = useState('')
  const [expNet, setExpNet] = useState('')
  const [expPath, setExpPath] = useState('')
  const [expMetric, setExpMetric] = useState<'logic_area' | 'pwr_all_total_mw'>('logic_area')
  const [expCond, setExpCond] = useState<'any' | 'typical' | 'same_condition'>('any')
  const [expDir, setExpDir] = useState<'increase' | 'decrease'>('increase')
  const [expMin, setExpMin] = useState('')
  const [expMax, setExpMax] = useState('')
  const [expQuote, setExpQuote] = useState('')
  const [selectedByProposal, setSelectedByProposal] = useState<Record<string, number[]>>({})

  const blockExpectations = useMemo(
    () => expectations.filter(item => text(item.block_id) === selectedBlockId),
    [expectations, selectedBlockId],
  )
  const blockProposals = useMemo(
    () => proposals.filter(item => text(item.block_id) === selectedBlockId),
    [proposals, selectedBlockId],
  )

  function resetForm() {
    setEditingEntityId(null)
    setEditingRowVersion(null)
    setExpNet('')
    setExpPath('')
    setExpMetric('logic_area')
    setExpCond('any')
    setExpDir('increase')
    setExpMin('')
    setExpMax('')
    setExpQuote('')
  }

  function startEdit(exp: Record<string, unknown>) {
    setEditingEntityId(text(exp.entity_id) || text(exp.id))
    setEditingRowVersion(typeof exp.row_version === 'number' ? exp.row_version : Number(exp.row_version) || null)
    setExpNet(text(exp.effective_net_ver))
    setExpPath(array(exp.target_paths).map(text).join(', '))
    setExpMetric(exp.metric === 'pwr_all_total_mw' ? 'pwr_all_total_mw' : 'logic_area')
    const cond = text(exp.comparison_condition)
    setExpCond(cond === 'typical' || cond === 'same_condition' ? cond : 'any')
    setExpDir(exp.direction === 'decrease' ? 'decrease' : 'increase')
    setExpMin(exp.min_pct != null ? String(exp.min_pct) : '')
    setExpMax(exp.max_pct != null ? String(exp.max_pct) : '')
    setExpQuote(text(exp.quote))
  }

  async function saveExpectation() {
    if (!selectedBlockId) throw new Error(t('블록을 먼저 선택하세요.'))
    const targetPaths = expPath.split(',').map(p => p.trim()).filter(Boolean)
    if (!targetPaths.length) throw new Error(t('대상 instance 경로를 입력하세요.'))
    const qs = editingEntityId ? `?entity_id=${encodeURIComponent(editingEntityId)}` : ''
    await request(
      auth,
      `/tracking/projects/${encodeURIComponent(areaProjectId)}/blocks/${encodeURIComponent(selectedBlockId)}/expectations${qs}`,
      unknownSchema,
      {
        effective_net_ver: expNet.trim() || null,
        target_paths: targetPaths,
        scope: 'subtree',
        metric: expMetric,
        comparison_condition: expCond,
        direction: expDir,
        min_pct: expMin.trim() ? expMin.trim() : null,
        max_pct: expMax.trim() ? expMax.trim() : null,
        quote: expQuote.trim(),
        ...(editingEntityId && editingRowVersion != null ? { expected_row_version: editingRowVersion } : {}),
      },
    )
    resetForm()
    await onReload()
  }

  async function archiveExpectation(exp: Record<string, unknown>) {
    const entityId = text(exp.entity_id) || text(exp.id)
    if (!entityId) return
    const targetPaths = array(exp.target_paths).map(text).filter(Boolean)
    await request(
      auth,
      `/tracking/projects/${encodeURIComponent(areaProjectId)}/blocks/${encodeURIComponent(selectedBlockId)}/expectations?entity_id=${encodeURIComponent(entityId)}`,
      unknownSchema,
      {
        effective_net_ver: text(exp.effective_net_ver) || null,
        target_paths: targetPaths.length ? targetPaths : ['/'],
        scope: text(exp.scope) === 'node' ? 'node' : 'subtree',
        metric: exp.metric === 'pwr_all_total_mw' ? 'pwr_all_total_mw' : 'logic_area',
        comparison_condition: ['typical', 'same_condition'].includes(text(exp.comparison_condition)) ? text(exp.comparison_condition) : 'any',
        direction: exp.direction === 'decrease' ? 'decrease' : 'increase',
        min_pct: exp.min_pct != null ? String(exp.min_pct) : null,
        max_pct: exp.max_pct != null ? String(exp.max_pct) : null,
        quote: text(exp.quote),
        archived: true,
        ...(exp.row_version != null ? { expected_row_version: Number(exp.row_version) } : {}),
      },
    )
    if (editingEntityId === entityId) resetForm()
    await onReload()
  }

  async function proposeExpectation() {
    if (!selectedBlockId) throw new Error(t('블록을 먼저 선택하세요.'))
    if (!expText.trim()) throw new Error(t('설계 변경 원문을 입력하세요.'))
    await request(auth, `/tracking/projects/${encodeURIComponent(areaProjectId)}/blocks/${encodeURIComponent(selectedBlockId)}/expectations/propose`, unknownSchema, {
      request_id: crypto.randomUUID(),
      effective_net_ver: expNet.trim() || null,
      source_text: expText.trim(),
    })
    setExpText('')
    await onReload()
  }

  async function approveProposal(proposalId: string, indices: number[]) {
    if (!indices.length) throw new Error(t('승인할 항목을 1개 이상 선택하세요.'))
    await request(
      auth,
      `/tracking/expectations/proposals/${encodeURIComponent(proposalId)}/approve`,
      unknownSchema,
      { selected: indices },
    )
    await onReload()
  }

  function toggleProposalIndex(proposalId: string, idx: number, total: number) {
    setSelectedByProposal(prev => {
      const base = prev[proposalId] ?? Array.from({ length: total }, (_, i) => i)
      const next = base.includes(idx) ? base.filter(v => v !== idx) : [...base, idx].sort((a, b) => a - b)
      return { ...prev, [proposalId]: next }
    })
  }

  return (
    <details className="settings-advanced">
      <summary>
        <ChevronRight size={15} className="chevron" aria-hidden="true" />
        <span>{t('설계 변경 메모 · 예상 증감')}</span>
        <small>
          {t('{{count}}건 등록됨{{blockProposalCount}}', { count: blockExpectations.length, blockProposalCount: blockProposals.length > 0 ? ` ${t('· AI 제안 {{count}}건', { count: blockProposals.length })}` : '' })}
        </small>
      </summary>
      <div className="settings-advanced-body">
        <p className="muted">{t('미리 등록해 둔 예상 증감 범위 안의 변화는 분석 시 자동으로 ‘설명됨’으로 분류합니다.')}</p>
        <ul className="tracking-mini-list">
          {blockExpectations.map(exp => (
            <li key={text(exp.id)} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span>
                <strong>{array(exp.target_paths).map(text).join(', ')}</strong> · {exp.metric === 'logic_area' ? 'Logic Area' : 'Total Power'} · {exp.direction === 'increase' ? t('증가') : t('감소')}{' '}
                {exp.min_pct != null || exp.max_pct != null ? `${format(exp.min_pct ?? 0)}~${format(exp.max_pct ?? '?')}%` : t('(방향만)')}
                {text(exp.effective_net_ver) ? ` ${t('· {{effectiveNetVer}}부터', { effectiveNetVer: text(exp.effective_net_ver) })}` : ''}
                {text(exp.quote) ? ` · "${text(exp.quote)}"` : ''}
              </span>
              {canWrite && (
                <span style={{ display: 'inline-flex', gap: '4px', flexShrink: 0 }}>
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => startEdit(exp)} title={t('편집')}>
                    <Pencil size={13} />
                  </Button>
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => runAction(() => archiveExpectation(exp), t('예상 변화를 삭제했습니다.'))} title={t('삭제')}>
                    <Trash2 size={13} />
                  </Button>
                </span>
              )}
            </li>
          ))}
          {!blockExpectations.length && <li className="muted">{t('등록된 예상 변화가 없습니다.')}</li>}
        </ul>

        {blockProposals.length > 0 && (
          <div style={{ marginTop: '10px', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)' }}>
            <strong style={{ fontSize: '12px' }}>{t('AI 추출 제안 ({{count}}건)', { count: blockProposals.length })}</strong>
            <ul className="tracking-mini-list" style={{ marginTop: '6px' }}>
              {blockProposals.map(prop => {
                const pid = text(prop.id)
                const state = text(prop.state)
                const res = object(prop.result)
                const items = array(res.expectations).map(object)
                const approval = object(prop.approval)
                const alreadyApproved = array(approval.created_ids).length > 0
                const chosen = selectedByProposal[pid] ?? items.map((_, i) => i)
                return (
                  <li key={pid} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                      <span className="muted" style={{ fontSize: '12px' }}>
                        {t('상태:')} <strong>{state}</strong>
                        {text(prop.effective_net_ver) ? ` ${t('· {{effectiveNetVer}}부터', { effectiveNetVer: text(prop.effective_net_ver) })}` : ''}
                        {alreadyApproved ? ` ${t('· 승인 완료')}` : ''}
                      </span>
                      {state === 'completed' && !alreadyApproved && items.length > 0 && canWrite && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy || !chosen.length}
                          onClick={() => runAction(() => approveProposal(pid, chosen), t('AI 제안 {{count}}건을 승인·등록했습니다.', { count: chosen.length }))}
                        >
                          <Check size={13} />{t('선택 {{count}}건 승인', { count: chosen.length })}
                        </Button>
                      )}
                    </div>
                    {state === 'failed' && <span className="muted" style={{ fontSize: '12px' }}>{t('실패: {{code}}', { code: text(object(prop.error_detail).code) || t('추출 오류') })}</span>}
                    {state === 'completed' && items.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', paddingLeft: '6px' }}>
                        {items.map((item, idx) => (
                          <label key={idx} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
                            {!alreadyApproved && canWrite && (
                              <input
                                type="checkbox"
                                checked={chosen.includes(idx)}
                                onChange={() => toggleProposalIndex(pid, idx, items.length)}
                              />
                            )}
                            <span>
                              <strong>{array(item.target_paths).map(text).join(', ')}</strong> ·{' '}
                              {item.metric === 'logic_area' ? 'Logic Area' : 'Total Power'} ·{' '}
                              {item.direction === 'decrease' ? t('감소') : t('증가')}{' '}
                              {item.min_pct != null || item.max_pct != null ? `${format(item.min_pct ?? 0)}~${format(item.max_pct ?? '?')}%` : t('(방향만)')}
                              {text(item.quote) ? ` · "${text(item.quote)}"` : ''}
                            </span>
                          </label>
                        ))}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}

        {canWrite && (
          <div className="tracking-expectation-editor">
            <div className="tracking-inline-add">
              <input placeholder={t('적용 시작 버전 (선택)')} value={expNet} onChange={e => setExpNet(e.target.value)} />
              <input placeholder={t('instance 경로 (쉼표 구분 가능, 예: GPU/u_cache)')} value={expPath} onChange={e => setExpPath(e.target.value)} />
              <select value={expMetric} onChange={e => setExpMetric(e.target.value as 'logic_area' | 'pwr_all_total_mw')}>
                <option value="logic_area">Logic Area</option>
                <option value="pwr_all_total_mw">Total Power</option>
              </select>
              <select value={expCond} onChange={e => setExpCond(e.target.value as 'any' | 'typical' | 'same_condition')}>
                <option value="any">{t('모든 조건')}</option>
                <option value="typical">{t('대표 조건')}</option>
                <option value="same_condition">{t('동일 조건')}</option>
              </select>
              <select value={expDir} onChange={e => setExpDir(e.target.value as 'increase' | 'decrease')}>
                <option value="increase">{t('증가')}</option>
                <option value="decrease">{t('감소')}</option>
              </select>
              <input placeholder={t('최소 %')} value={expMin} onChange={e => setExpMin(e.target.value)} />
              <input placeholder={t('최대 %')} value={expMax} onChange={e => setExpMax(e.target.value)} />
              <input placeholder={t('사유 메모')} value={expQuote} onChange={e => setExpQuote(e.target.value)} />
              <Button variant="outline" size="sm" disabled={busy} onClick={() => runAction(saveExpectation, editingEntityId ? t('예상 변화를 수정했습니다.') : t('예상 변화를 등록했습니다.'))}>
                <Plus size={14} /><StableLabel reserve={t('수정 저장')}>{editingEntityId ? t('수정 저장') : t('등록')}</StableLabel>
              </Button>
              <Button variant="ghost" size="sm" disabled={busy || !editingEntityId} onClick={resetForm}>{t('수정 취소')}</Button>
            </div>
            <div className="tracking-ai-propose">
              <textarea rows={2} value={expText} onChange={e => setExpText(e.target.value)} placeholder={t('Design info 변경 메모를 붙여넣으면 중앙 VWP AI가 예상 증감 범위를 추출해 제안합니다.')} />
              <Button variant="outline" size="sm" disabled={busy || !expText.trim()} onClick={() => runAction(proposeExpectation, t('AI 예상 범위 제안을 요청했습니다.'))}>
                <Sparkles size={14} />{t('AI 추출 요청')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </details>
  )
}
