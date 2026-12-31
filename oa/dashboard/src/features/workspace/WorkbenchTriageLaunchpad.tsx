import { CheckCheck, Cpu, GitCompareArrows, Layers3, LoaderCircle, Sparkles, Zap } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { formatKoNumber as n } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import type { AIConnectionChoice, CodexCapability, ReportDiff, WorkbenchView } from './workspaceApi'
import { useTranslation } from 'react-i18next'

export function WorkbenchTriageLaunchpad({
  data,
  production,
  historyEvent,
  writable,
  busy,
  triageBusy,
  aiRunning,
  aiSubmitting,
  recoverableUnknown,
  dirtyName,
  dirtyRationale,
  autoConfirmTriage,
  onAutoConfirmChange,
  diff,
  oaDirectConn,
  choice,
  modelId,
  onRunQuickTriage,
  onRunProfileAI,
  onProposeAI,
}: {
  data: WorkbenchView
  production: boolean
  historyEvent: string | null
  writable: boolean
  busy: boolean
  triageBusy: '' | 'quick' | 'profile-ai' | 'carry-over'
  aiRunning: boolean
  aiSubmitting: boolean
  recoverableUnknown: boolean
  dirtyName: boolean
  dirtyRationale: boolean
  autoConfirmTriage: boolean
  onAutoConfirmChange: (checked: boolean) => void
  diff: ReportDiff | null
  oaDirectConn: { id: string; model: string; label: string } | null
  choice: AIConnectionChoice | CodexCapability | undefined
  modelId: string
  onRunQuickTriage: () => void
  onRunProfileAI: () => void
  onProposeAI: () => void
}) {
  const { t } = useTranslation()
  if (production && data.can_edit && !historyEvent) {
    return (
      <section className="ws-triage-launchpad" aria-label={t('Sanity 검토 시작 방식 선택')}>
        <header className="ws-triage-launchpad-head">
          <div>
            <h2>{t('로그 {{count}}건 — 어떻게 검토를 시작할까요?', { count: n(data.record_count) })}</h2>
            <p>{t('AI 대기 없이 0.1초 만에 자동 분류해 바로 판정하거나, 규칙별 프로파일 요약으로 빠르게 AI 분류를 받을 수 있습니다.')}</p>
          </div>
          <label className="ws-triage-autoconfirm">
            <input
              type="checkbox"
              checked={autoConfirmTriage}
              disabled={!!triageBusy || busy}
              onChange={e => onAutoConfirmChange(e.target.checked)}
            />
            <span>{t('분류 완료 후 자동 확정하고 바로 판정(2단계) 시작')}</span>
          </label>
        </header>
        <div className="ws-triage-mode-grid">
          <article className="ws-triage-mode-card is-recommended">
            <div className="ws-triage-mode-top">
              <span className="ws-triage-mode-icon"><Zap size={18} /></span>
              <Badge variant="default">{t('추천 · 즉시 0.1초')}</Badge>
            </div>
            <h3>{t('즉시 자동 정리 & 검토 시작')}</h3>
            <p>{t('이전 ECO 확정 그룹은 그대로 재사용하고, 신규 로그는 규칙·모드·계층·패턴으로 즉시 묶습니다. 대기 시간과 파티션 실패가 없습니다.')}</p>
            {diff?.available && (
              <div className="ws-triage-mode-meta">
                {t('이전 ECO Diff 자동 반영 · 기존 유지 {{carriedOver}}건 / 신규 {{newValue}}건', { carriedOver: n(diff.summary.carried_over), newValue: n(diff.summary.new) })}
              </div>
            )}
            <Button
              disabled={!writable || !data.ready || dirtyName || dirtyRationale}
              onClick={onRunQuickTriage}
            >
              {triageBusy === 'quick' ? <LoaderCircle size={15} className="animate-spin" /> : <Zap size={15} />}
              <StableLabel reserve={t('즉시 분류 · 바로 판정 시작')}>{triageBusy === 'quick' ? t('자동 정리 중…') : autoConfirmTriage ? t('즉시 분류 · 바로 판정 시작') : t('즉시 분류 초안 만들기')}</StableLabel>
            </Button>
          </article>

          <article className="ws-triage-mode-card">
            <div className="ws-triage-mode-top">
              <span className="ws-triage-mode-icon"><Sparkles size={18} /></span>
              <Badge variant="secondary">{t('고속 AI · ~15초')}</Badge>
            </div>
            <h3>{t('프로파일 기반 AI 스마트 분류')}</h3>
            <p>{t('복잡한 규칙만 통계·패턴 프로파일 1회 호출로 AI가 의미 그룹 규칙을 설계하고, 서버가 100% 결정적으로 배정합니다. 파티션 오류 0%.')}</p>
            <div className="ws-triage-mode-meta">
              {oaDirectConn
                ? t('OA 직접 AI 사용 · {{label}} ({{model}})', { label: oaDirectConn.label, model: oaDirectConn.model })
                : t('OA 직접 AI 연결이 필요합니다 (VWP 전용 환경은 즉시 정리 또는 정밀 배치 사용)')}
            </div>
            <Button
              variant="outline"
              disabled={!writable || !data.ready || !oaDirectConn || dirtyName || dirtyRationale}
              onClick={onRunProfileAI}
            >
              {triageBusy === 'profile-ai' ? <LoaderCircle size={15} className="animate-spin" /> : <Sparkles size={15} />}
              <StableLabel reserve={[t('프로파일 AI 분석 중…'), t('프로파일 AI 분류 실행')]}>{triageBusy === 'profile-ai' ? t('프로파일 AI 분석 중…') : t('프로파일 AI 분류 실행')}</StableLabel>
            </Button>
          </article>

          <article className="ws-triage-mode-card">
            <div className="ws-triage-mode-top">
              <span className="ws-triage-mode-icon"><Cpu size={18} /></span>
              <Badge variant="outline">{t('정밀 배치')}</Badge>
            </div>
            <h3>{t('정밀 전체 배치 AI')}</h3>
            <p>{t('원문 로그 전체와 보존 본문(SDC)을 분할 배치로 정밀 검토합니다. 대용량 보고서는 백그라운드에서 실행됩니다.')}</p>
            <div className="ws-triage-mode-meta">
              {choice?.available
                ? `${('label' in choice ? choice.label : choice.connection_label) || 'AI'} · ${modelId}`
                : !data.ai?.enabled ? t('AI 연결 설정 필요') : t('AI 연결/토큰 상태 확인 필요')}
            </div>
            <Button
              variant="outline"
              disabled={!writable || !data.ready || !choice?.available || dirtyName || dirtyRationale || recoverableUnknown}
              onClick={onProposeAI}
            >
              {aiRunning || aiSubmitting ? <LoaderCircle size={15} className="animate-spin" /> : <Layers3 size={15} />}
              <StableLabel reserve={[t('배치 AI 실행 중…'), t('정밀 배치 AI 시작')]}>{aiRunning || aiSubmitting ? t('배치 AI 실행 중…') : t('정밀 배치 AI 시작')}</StableLabel>
            </Button>
          </article>
        </div>
      </section>
    )
  }
  return (
    <section className="ws-workbench-empty">
      <Layers3 size={28} />
      <h2>{t('분류 초안을 생성하세요')}</h2>
      <p>
        {production || (data.ai?.enabled && data.ai.supported)
          ? t('AI가 전체 로그와 확정 사례를 바탕으로 초기 그룹과 분류 근거를 제안합니다. 첫 보고서도 과거 사례 없이 시작할 수 있습니다.')
          : t('참고 엔진이 원본 필드와 확정 사례를 바탕으로 그룹 초안을 생성합니다. 사내 AI는 미연결 상태입니다.')}
      </p>
    </section>
  )
}

export function WorkbenchDiffBar({
  diff,
  confirmed,
  canEdit,
  historyEvent,
  complete,
  busy,
  bulkBusy,
  triageBusy,
  carryOverCounts,
  newOnlyGroups,
  onSelectBaseline,
  onRunCarryOver,
  onToggleNewOnly,
}: {
  diff: ReportDiff
  confirmed: boolean
  canEdit: boolean
  historyEvent: string | null
  complete: boolean
  busy: boolean
  bulkBusy: string
  triageBusy: '' | 'quick' | 'profile-ai' | 'carry-over'
  carryOverCounts: { exactGroups: number; exactRecords: number; patternGroups: number; patternRecords: number }
  newOnlyGroups: boolean
  onSelectBaseline: (reportId: string) => void
  onRunCarryOver: (mode: 'EXACT' | 'EXACT_OR_PATTERN') => void
  onToggleNewOnly: (checked: boolean) => void
}) {
  const { t } = useTranslation()
  if (!diff.available || !diff.baseline) return null
  return (
    <div className="ws-diff-bar" role="region" aria-label={t('버전/ECO 위반 비교')}>
      <div className="ws-diff-bar-left">
        <GitCompareArrows size={15} aria-hidden="true" />
        <strong>{t('버전 Diff')}</strong>
        <select aria-label={t('비교 기준 버전 선택')} value={diff.baseline.report_id} onChange={e => onSelectBaseline(e.target.value)}>
          {diff.baselines.map(b => (
            <option key={b.report_id} value={b.report_id}>
              {t('{{isPor}}{{netVer}} / {{revision}} · {{layout}}{{eco}} ({{count}}건)', { isPor: b.is_por ? '[PoR] ' : '', netVer: b.net_ver || b.version_id, revision: b.revision || '', layout: b.layout || '', eco: b.eco ? ` · ${b.eco}` : '', count: n(b.record_count) })}
            </option>
          ))}
        </select>
        <Badge variant="destructive">{t('신규 {{count}}건', { count: n(diff.summary.new) })}</Badge>
        <Badge variant="secondary">{t('기존 유지 {{count}}건', { count: n(diff.summary.carried_over) })}</Badge>
        <Badge variant="outline">{t('해소 {{count}}건', { count: n(diff.summary.resolved) })}</Badge>
      </div>
      <div className="ws-diff-bar-right">
        {confirmed && canEdit && !historyEvent && !complete && carryOverCounts.exactGroups > 0 && (
          <Button
            variant="default"
            size="sm"
            disabled={busy || !!bulkBusy || !!triageBusy}
            onClick={() => onRunCarryOver('EXACT')}
          >
            {triageBusy === 'carry-over' ? <LoaderCircle size={14} className="animate-spin" /> : <CheckCheck size={14} />}
            {triageBusy === 'carry-over'
              ? t('승계 중…')
              : t('이전 PASS 일괄 승계 (EXACT {{exactGroups}}그룹 · {{count}}건)', { exactGroups: n(carryOverCounts.exactGroups), count: n(carryOverCounts.exactRecords) })}
          </Button>
        )}
        {confirmed && canEdit && !historyEvent && !complete && carryOverCounts.patternGroups > carryOverCounts.exactGroups && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !!bulkBusy || !!triageBusy}
            onClick={() => onRunCarryOver('EXACT_OR_PATTERN')}
          >
            {t('패턴 포함 승계 ({{patternGroups}}그룹)', { patternGroups: n(carryOverCounts.patternGroups) })}
          </Button>
        )}
        <label className="ws-diff-toggle">
          <input type="checkbox" checked={newOnlyGroups} onChange={e => onToggleNewOnly(e.target.checked)} />
          {t('신규 위반 포함 그룹만 보기')}
        </label>
      </div>
    </div>
  )
}
