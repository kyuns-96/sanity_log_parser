import { ArrowLeftRight, X } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Badge } from '@/components/ui/badge'
import { getStageSpec, type DesignStep } from './designSteps'
import type { SiblingStepSummary } from './floorplanApi'
import { useTranslation } from 'react-i18next'

interface Props {
  versionLabel: string
  steps: SiblingStepSummary[]
  activeFpId: string
  compareFpId: string
  onSelectStep: (fpId: string, step: DesignStep, nativeVersionId?: string | null) => void
  onToggleCompare: (fpId: string) => void
  onClose: () => void
}

function fmtDeltaInt(cur?: number, prev?: number): string | null {
  if (cur == null || prev == null) return null
  const diff = cur - prev
  if (diff === 0) return '0'
  const sign = diff > 0 ? '+' : ''
  const pct = prev > 0 ? ` (${sign}${((diff / prev) * 100).toFixed(1)}%)` : ''
  return `${sign}${diff.toLocaleString()}${pct}`
}

function fmtDeltaPctPt(cur?: number, prev?: number): string | null {
  if (cur == null || prev == null) return null
  const diff = Math.round((cur - prev) * 10) / 10
  if (diff === 0) return null
  return `${diff > 0 ? '+' : ''}${diff}%p`
}

export function StepProgressionPanel({
  versionLabel,
  steps,
  activeFpId,
  compareFpId,
  onSelectStep,
  onToggleCompare,
  onClose,
}: Props) {
  const { t } = useTranslation()
  if (!steps.length) return null
  const firstSpec = getStageSpec(steps[0].eco_num || steps[0].step)
  const lastSpec = getStageSpec(steps[steps.length - 1].eco_num || steps[steps.length - 1].step)
  const rangeText = firstSpec.label !== lastSpec.label ? `${firstSpec.label} → ${lastSpec.label}` : firstSpec.label

  return (
    <section className="fp-prog-panel" aria-label={t('물리 단계 · ECO 추이 요약')}>
      <div className="fp-prog-head">
        <div className="fp-prog-title">
          <strong>{t('물리 단계 · ECO 추이 요약 ({{rangeText}})', { rangeText })}</strong>
          <span title={versionLabel}>{t('{{versionLabel}} · {{count}}개 단계 수집됨', { versionLabel, count: steps.length })}</span>
        </div>
        <button type="button" className="fp-prog-close" aria-label={t('단계 추이 패널 닫기')} onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="fp-prog-table-wrap">
        <table className="fp-prog-table">
          <thead>
            <tr>
              <th>{t('ECO / 단계')}</th>
              <th>{t('판정')}</th>
              <th>{t('Std-cell 수 (이전 대비)')}</th>
              <th>Density Peak / Mean</th>
              <th>Hotspot (≥85%)</th>
              <th>CTS Buffers</th>
              <th>Worst Skew (ps)</th>
              <th>{t('Bound 이탈')}</th>
              <th className="is-right">{t('비교')}</th>
            </tr>
          </thead>
          <tbody>
            {steps.map((row, idx) => {
              const prev = idx > 0 ? steps[idx - 1] : null
              const kpi = row.step_kpi || {}
              const pkpi = prev?.step_kpi || null
              const spec = getStageSpec(row.eco_num || row.step)
              const isActive = row.id === activeFpId
              const isCompare = row.id === compareFpId
              const cellDelta = fmtDeltaInt(kpi.std_cell_count, pkpi?.std_cell_count)
              const peakDelta = fmtDeltaPctPt(kpi.density_peak_pct, pkpi?.density_peak_pct)
              const skewDelta = kpi.cts_worst_skew_ps != null && pkpi?.cts_worst_skew_ps != null
                ? Math.round((kpi.cts_worst_skew_ps - pkpi.cts_worst_skew_ps) * 10) / 10
                : null
              const verdictVariant = row.overall_verdict === 'ACTION'
                ? 'destructive'
                : row.overall_verdict === 'WARN'
                  ? 'secondary'
                  : 'outline'
              return (
                <tr key={row.id} className={isActive ? 'is-active' : isCompare ? 'is-compare' : undefined}>
                  <td>
                    <button
                      type="button"
                      className="fp-prog-step-link"
                      onClick={() => onSelectStep(row.id, spec.key, row.native_version_id)}
                      title={t('{{titleKo}} 단계로 이동', { titleKo: spec.titleKo })}
                    >
                      <span>{spec.label}</span>
                      <em className="fp-prog-cur" style={isActive ? undefined : { visibility: 'hidden' }} aria-hidden={!isActive}>{t('현재')}</em>
                    </button>
                  </td>
                  <td><Badge variant={verdictVariant}>{row.overall_verdict}</Badge></td>
                  <td className="is-num">
                    {kpi.std_cell_count != null ? kpi.std_cell_count.toLocaleString() : '—'}
                    {cellDelta && (
                      <span className={`fp-prog-delta ${cellDelta.startsWith('+') ? 'is-up' : cellDelta.startsWith('-') ? 'is-down' : ''}`}>
                        {cellDelta}
                      </span>
                    )}
                  </td>
                  <td className="is-num">
                    {kpi.density_peak_pct != null ? `${kpi.density_peak_pct}%` : '—'}
                    {' / '}
                    {kpi.density_mean_pct != null ? `${kpi.density_mean_pct}%` : '—'}
                    {peakDelta && (
                      <span className={`fp-prog-delta ${peakDelta.startsWith('+') ? 'is-up' : 'is-down'}`}>
                        {peakDelta}
                      </span>
                    )}
                  </td>
                  <td className="is-num">
                    <span className={(kpi.density_hotspot_bins || 0) > 0 ? 'fp-prog-hot' : undefined}>
                      {kpi.density_hotspot_bins != null ? kpi.density_hotspot_bins : '—'}
                    </span>
                  </td>
                  <td className="is-num">{kpi.cts_node_count != null ? kpi.cts_node_count.toLocaleString() : '—'}</td>
                  <td className="is-num">
                    {kpi.cts_worst_skew_ps != null ? `${kpi.cts_worst_skew_ps} ps` : '—'}
                    {skewDelta != null && skewDelta !== 0 && (
                      <span className={`fp-prog-delta ${skewDelta > 0 ? 'is-up' : 'is-down'}`}>
                        {skewDelta > 0 ? `+${skewDelta}` : skewDelta}ps
                      </span>
                    )}
                  </td>
                  <td className="is-num">
                    <span className={(kpi.cts_out_of_bound_sinks || 0) > 0 ? 'fp-prog-hot' : undefined}>
                      {kpi.cts_out_of_bound_sinks != null ? kpi.cts_out_of_bound_sinks : '—'}
                    </span>
                  </td>
                  <td className="is-right">
                    {!isActive ? (
                      <button
                        type="button"
                        className={`fp-prog-cmp-btn ${isCompare ? 'is-on' : ''}`}
                        onClick={() => onToggleCompare(isCompare ? '' : row.id)}
                        title={isCompare ? t('비교 해제') : t('{{label}} 단계와 현재 단계 비교', { label: spec?.label || row.step })}
                      >
                        <ArrowLeftRight size={12} aria-hidden="true" />
                        <StableLabel reserve={t('비교 중')}>{isCompare ? t('비교 중') : t('비교')}</StableLabel>
                      </button>
                    ) : (
                      <span className="fp-prog-muted">{t('기준')}</span>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
