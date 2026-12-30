import type { TrackingRound } from '../trackingApi'
import { useTranslation } from 'react-i18next'

export const LATEST_VIEW_ID = '__latest__'

interface TrackingSummaryStripProps {
  baselineName: string
  baselineStatus: 'unset' | 'available' | 'unavailable'
  currentProcess: string
  baselineProcess: string
  rounds: TrackingRound[]
  selectedRoundId: string
  activeRound?: TrackingRound
  onSelectRound: (roundId: string) => void
  latestDetectedNet: string
  progressPct: number
  blockCount: number
  uploadCount: number
}

export function TrackingSummaryStrip({
  baselineName,
  baselineStatus,
  currentProcess,
  baselineProcess,
  rounds,
  selectedRoundId,
  activeRound,
  onSelectRound,
  latestDetectedNet,
  progressPct,
  blockCount,
  uploadCount,
}: TrackingSummaryStripProps) {
  const { t } = useTranslation()
  const skippedCount = activeRound?.carried_over_blocks?.length || 0
  return (
    <section className="project-summary-strip cols-3" aria-label={t('프로젝트 핵심 요약')}>
      <article className="summary-card">
        <div className="summary-card-head">
          <span>{t('비교 기준')}</span>
        </div>
        <strong className={baselineStatus !== 'available' ? 'is-muted' : ''}>{baselineName}</strong>
        <small>
          {t('공정 {{currentProcess}}{{baselineProcess}}', { currentProcess, baselineProcess: baselineStatus === 'available' ? ` ${t('↔ 기준 {{baselineProcess}}', { baselineProcess: baselineProcess || t('미등록') })}` : ` ${t('· 관리자가 기준 프로젝트를 설정합니다')}` })}
        </small>
      </article>

      <article className="summary-card">
        <div className="summary-card-head">
          <span>{t('보기 기준 (NET_VER)')}</span>
        </div>
        {rounds.length > 0 ? (
          <select
            className="summary-round-select"
            aria-label={t('버전 선택')}
            value={selectedRoundId || activeRound?.id || LATEST_VIEW_ID}
            onChange={event => onSelectRound(event.target.value)}
          >
            {rounds.map(r => (
              <option key={r.id} value={r.id}>
                {t('{{netVer}} (마감 {{deadlineDate}})', { netVer: r.net_ver, deadlineDate: r.deadline_date || '—' })}
              </option>
            ))}
            <option value={LATEST_VIEW_ID}>{t('전체 최신 (블록별 최종 NET_VER)')}</option>
          </select>
        ) : (
          <strong>{latestDetectedNet || t('등록된 버전 없음')}</strong>
        )}
        <small>
          {activeRound
            ? t('도착 {{netlistArrivedAt}} · 마감 {{deadlineDate}} {{deadlineTime}}', { netlistArrivedAt: activeRound.netlist_arrived_at || '—', deadlineDate: activeRound.deadline_date || '—', deadlineTime: activeRound.deadline_time || '' })
            : rounds.length > 0
              ? t('블록마다 다른 최종 NET_VER를 한 표에서 확인')
              : latestDetectedNet
                ? t('최근 업로드 버전 기준')
                : t('아직 업로드된 버전이 없습니다')}
        </small>
      </article>

      <article className="summary-card">
        <div className="summary-card-head">
          <span>{t('블록 진행 현황')}</span>
          {activeRound && <span className="summary-pct">{progressPct}%</span>}
        </div>
        {activeRound ? (
          <>
            <strong>
              {activeRound.full_chip_counts.total > 0
                ? t('Full-chip {{completed}}/{{total}} · 블록 {{completed2}}/{{total2}}', { completed: activeRound.full_chip_counts.completed, total: activeRound.full_chip_counts.total, completed2: activeRound.sub_block_counts.completed, total2: activeRound.sub_block_counts.total })
                : t('블록 {{completed}}/{{total}} 완료', { completed: activeRound.sub_block_counts.completed, total: activeRound.sub_block_counts.total })}
            </strong>
            <div className="summary-progress" role="progressbar" aria-valuenow={progressPct} aria-valuemin={0} aria-valuemax={100}>
              <span style={{ width: `${progressPct}%` }} />
            </div>
            {skippedCount > 0 && <small>{t('이번 회차 제외 {{count}}개 (이전 NET_VER 유지)', { count: skippedCount })}</small>}
          </>
        ) : (
          <>
            <strong>{t('블록 {{count}}개', { count: blockCount })}</strong>
            <small>{t('업로드 완료 CSV {{count}}건', { count: uploadCount })}</small>
          </>
        )}
      </article>
    </section>
  )
}
