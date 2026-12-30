import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { AccessApi } from '@/features/access/accessApi'
import { Toast } from '@/components/ui/toast'
import type { ManagedConnection } from './aiConnectionTypes'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

type Choice = { connection_id: string; model_id: string } | null
const TASK_LABELS = { get CLUSTER() { return i18n.t('로그 분류') }, get REVIEW() { return i18n.t('그룹 판정') }, get AREA_TRIAGE() { return i18n.t('Area · Power 비교 AI 분석') } } as const
type Task = keyof typeof TASK_LABELS
type Defaults = Record<Task, Choice>
type Value = { revision: number; defaults: Defaults; area_retry_limit: number }

export default function AITaskDefaults({ api, connections }: { api: AccessApi; connections: ManagedConnection[] }) {
  const { t } = useTranslation()
  const [value, setValue] = useState<Value | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  async function load() {
    setBusy(true); setError(''); setNotice('')
    try { const result = await api<Value>('/api/admin/ai/task-defaults'); setValue(result) }
    catch { setError(t('작업별 기본 모델을 불러오지 못했습니다. 다시 조회해 주세요.')) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    let active = true
    api<Value>('/api/admin/ai/task-defaults').then(result => { if (active) { setValue(result) } })
      .catch(() => { if (active) setError(i18n.t('작업별 기본 모델을 불러오지 못했습니다. 다시 조회해 주세요.')) })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [api])
  function available(choice: Choice) {
    if (!choice) return true
    const entry = connections.find(item => item.id === choice.connection_id)
    return !!entry?.config.enabled && entry.config.models.includes(choice.model_id)
  }
  async function save() {
    if (!value || busy || !Object.values(value.defaults).every(available)) return
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await api<Value>('/api/admin/ai/task-defaults', { expected_revision: value.revision, defaults: value.defaults, area_retry_limit: value.area_retry_limit })
      setValue(result); setNotice(t('작업별 기본값을 저장했습니다.'))
    } catch { setError(t('기본 모델을 저장하지 못했습니다. 연결 상태와 최신 설정을 확인해 주세요.')) }
    finally { setBusy(false) }
  }
  return <section className="ai-task-defaults" aria-label={t('작업별 기본 AI 모델')}>
    <header><div><h3>{t('작업별 기본 AI 모델')}</h3><p>{t('로그 분류·그룹 판정의 초기 선택과 Area · Power 비교 AI 분석에 사용할 연결·모델을 정합니다. Area · Power 비교는 아래에 지정한 모델과 요청자 본인의 인증값을 사용하며 중앙 VWP에서 실행합니다.')}</p></div><Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>{t('다시 조회')}</Button></header>
    {error && !value && <p className="am-error" role="alert">{error}</p>}<Toast tone="error" message={value ? error : ''} onDismiss={() => setError('')} /><Toast message={notice} onDismiss={() => setNotice('')} />
    {!value && !error && <p role="status">{t('작업별 기본 모델을 불러오는 중…')}</p>}
    {value && <><div className="ai-task-default-grid">{(Object.keys(TASK_LABELS) as Task[]).map(kind => {
      const choice = value.defaults[kind], entry = connections.find(item => item.id === choice?.connection_id)
      const title = TASK_LABELS[kind]
      return <fieldset key={kind}><legend>{title}</legend><div>
        <label>{t('기본 연결')}<select aria-label={t('{{title}} 기본 연결', { title })} value={choice?.connection_id || ''} disabled={busy} onChange={event => {
          const next = connections.find(item => item.id === event.target.value)
          setValue({ ...value, defaults: { ...value.defaults, [kind]: next ? { connection_id: next.id, model_id: next.config.model } : null } })
        }}><option value="">{kind === 'AREA_TRIAGE' ? t('미설정 · 분석 연결을 선택하세요') : t('기존 기본 연결 사용')}</option>{choice && !entry && <option value={choice.connection_id} disabled>{t('현재 연결을 사용할 수 없음')}</option>}{connections.map(item => <option key={item.id} value={item.id} disabled={!item.config.enabled}>{item.config.label}{!item.config.enabled ? ` ${t('· 사용 중지')}` : ''}</option>)}</select></label>
        {choice && <label>{t('기본 모델')}<select aria-label={t('{{title}} 기본 모델', { title })} value={choice.model_id} disabled={busy || !entry} onChange={event => setValue({ ...value, defaults: { ...value.defaults, [kind]: { ...choice, model_id: event.target.value } } })}>{!entry?.config.models.includes(choice.model_id) && <option value={choice.model_id} disabled>{t('현재 모델을 사용할 수 없음')}</option>}{entry?.config.models.map(model => <option key={model} value={model}>{model}</option>)}</select></label>}
        {kind === 'AREA_TRIAGE' && <label>{t('묶음당 자동 재시도')}<select value={value.area_retry_limit} disabled={busy} onChange={event => setValue({ ...value, area_retry_limit: Number(event.target.value) })}>{[0, 1, 2, 3, 4, 5].map(count => <option key={count} value={count}>{t('{{count}}회', { count })}</option>)}</select></label>}
        {choice && !available(choice) && <p role="status">{t('설정된 연결이나 모델을 사용할 수 없습니다. 다시 선택하거나 기본 연결 사용을 선택해 주세요.')}</p>}
      </div></fieldset>
    })}</div><div className="ai-task-default-actions"><Button size="sm" disabled={busy || !Object.values(value.defaults).every(available)} onClick={() => void save()}>{busy ? t('저장 중…') : t('작업별 기본값 저장')}</Button></div></>}
  </section>
}
