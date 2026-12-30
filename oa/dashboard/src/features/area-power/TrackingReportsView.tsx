import { useEffect, useMemo, useState } from 'react'
import { Copy, FileText, LoaderCircle, Mail } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { date, request, type Auth } from './api'
import { copyTextToClipboard } from '@/lib/clipboard'
import { Badge, Button, Empty } from './components/workspace'
import { MAIL_STATE_LABEL, trackingReportsSchema, type TrackingReportsData } from './trackingApi'
import { MailPreviewFrame } from './tracking/MailPreviewFrame'
import { MailSnapshotBody } from './tracking/MailSnapshotBody'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

type UnifiedReportItem = {
  key: string
  origin: 'sent' | 'live'
  kind: 'tracking_top_mail' | 'tracking_block_mail'
  netVer: string
  title: string
  subtitle: string
  timestamp: string
  badge: string
  hasNewer: boolean
  subject: string
  body: string
  htmlBody?: string | null
  snapshot: Record<string, unknown>
}

interface ReportsViewProps {
  auth: Auth
  areaProjectId: string
  refreshVersion: number
  onOpenComparison: (comparisonId: string) => void
}

export function ReportsView({ auth, areaProjectId, refreshVersion, onOpenComparison }: ReportsViewProps) {
  const { t } = useTranslation()
  const [data, setData] = useState<TrackingReportsData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | 'tracking_top_mail' | 'tracking_block_mail'>('all')
  const [originFilter, setOriginFilter] = useState<'all' | 'sent' | 'live'>('all')
  const [netFilter, setNetFilter] = useState('')
  const [selectedKey, setSelectedKey] = useState('')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!areaProjectId) { setData(null); return }
    const controller = new AbortController()
    setLoading(true); setError('')
    request(auth, `/tracking/projects/${encodeURIComponent(areaProjectId)}/reports`, trackingReportsSchema, undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setData(value) })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : i18n.t('리포트를 불러오지 못했습니다.')) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [auth, areaProjectId, refreshVersion])

  const allItems = useMemo<UnifiedReportItem[]>(() => {
    if (!data) return []
    const items: UnifiedReportItem[] = []
    for (const r of data.sent_reports) {
      const isTop = r.kind === 'tracking_top_mail'
      items.push({
        key: `sent:${r.id}`,
        origin: 'sent',
        kind: isTop ? 'tracking_top_mail' : 'tracking_block_mail',
        netVer: r.net_ver,
        title: isTop ? t('TOP 요약 리포트') : r.block_name,
        subtitle: [r.net_ver, r.revision_label].filter(Boolean).join(' · '),
        timestamp: r.frozen_at || r.created_at || '',
        badge: MAIL_STATE_LABEL[r.delivery.state] || t('발송됨'),
        hasNewer: r.has_newer_results,
        subject: r.subject,
        body: r.body,
        htmlBody: r.html_body,
        snapshot: r.snapshot,
      })
    }
    for (const round of data.live_reports) {
      items.push({
        key: `live:top:${round.round_id}`,
        origin: 'live',
        kind: 'tracking_top_mail',
        netVer: round.net_ver,
        title: t('TOP 요약 리포트 (현재 기준)'),
        subtitle: `${round.net_ver}${round.deadline_date ? ` ${t('· 마감 {{deadlineDate}} {{deadlineTime}}', { deadlineDate: round.deadline_date, deadlineTime: round.deadline_time || '' })}` : ''}`,
        timestamp: '',
        badge: round.top_mail_sent ? t('최신 현황') : t('발송 전 요약'),
        hasNewer: false,
        subject: round.top_report.subject,
        body: round.top_report.body,
        htmlBody: round.top_report.html_body,
        snapshot: round.top_report.snapshot,
      })
      for (const blk of round.block_reports) {
        items.push({
          key: `live:block:${round.round_id}:${blk.block_id}`,
          origin: 'live',
          kind: 'tracking_block_mail',
          netVer: round.net_ver,
          title: `${blk.block_name}${blk.is_full_chip ? ' (Full-chip)' : ''}`,
          subtitle: [round.net_ver, blk.revision_label].filter(Boolean).join(' · '),
          timestamp: '',
          badge: blk.mail_sent ? t('최신 현황') : t('발송 전 요약'),
          hasNewer: false,
          subject: blk.subject,
          body: blk.body,
          htmlBody: blk.html_body,
          snapshot: blk.snapshot,
        })
      }
    }
    return items
  }, [data, t])

  const netVersions = useMemo(() => [...new Set(allItems.map(item => item.netVer).filter(Boolean))], [allItems])
  const filtered = useMemo(
    () => allItems.filter(item =>
      (kindFilter === 'all' || item.kind === kindFilter)
      && (originFilter === 'all' || item.origin === originFilter)
      && (!netFilter || item.netVer === netFilter),
    ),
    [allItems, kindFilter, originFilter, netFilter],
  )
  const selected = filtered.find(item => item.key === selectedKey) || filtered[0]

  useEffect(() => {
    if (selected && selected.key !== selectedKey) setSelectedKey(selected.key)
  }, [selected?.key])

  function copyBody() {
    if (!selected) return
    void copyTextToClipboard(`${selected.subject}\n\n${selected.body}`).then(ok => {
      if (!ok) return
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    })
  }

  if (loading && !data) {
    return <p className="muted" role="status"><LoaderCircle size={15} className="spin" /> {t('발송 리포트를 불러오는 중…')}</p>
  }
  if (error) return <div className="notice error" role="alert">{error}</div>
  if (!allItems.length) {
    return <Empty title={t('조회할 발송 리포트가 없습니다')}>{t('버전 회차가 등록되거나 결과 메일이 발송되면 여기에서 TOP 요약과 블록별 리포트를 메일과 같은 내용으로 바로 확인할 수 있습니다.')}</Empty>
  }

  return (
    <div className="reports-view">
      <section className="panel history-filter-bar" aria-label={t('리포트 필터')}>
        <div className="view-switch" role="group" aria-label={t('리포트 구분')}>
          {([['all', t('전체')], ['tracking_top_mail', t('TOP 요약')], ['tracking_block_mail', t('블록 결과')]] as const).map(([val, label]) => (
            <button key={val} type="button" aria-pressed={kindFilter === val} onClick={() => setKindFilter(val)}>{label}</button>
          ))}
        </div>
        <div className="view-switch" role="group" aria-label={t('발송 상태')}>
          {([['all', t('전체')], ['sent', t('발송 고정 ({{sentReportCount}})', { sentReportCount: data?.sent_reports.length ?? 0 })], ['live', t('현재 기준 요약')]] as const).map(([val, label]) => (
            <button key={val} type="button" aria-pressed={originFilter === val} onClick={() => setOriginFilter(val)}>{label}</button>
          ))}
        </div>
        {netVersions.length > 1 && (
          <select aria-label={t('버전 필터')} value={netFilter} onChange={e => setNetFilter(e.target.value)}>
            <option value="">{t('전체 NET_VER')}</option>
            {netVersions.map(nv => <option key={nv} value={nv}>{nv}</option>)}
          </select>
        )}
        <small className="history-count">{t('총 {{count}}건', { count: filtered.length })}</small>
      </section>

      {!filtered.length ? (
        <Empty title={t('조건에 맞는 리포트가 없습니다')}>{t('필터를 변경해 다른 리포트를 확인하세요.')}</Empty>
      ) : (
        <div className="reports-layout">
          <aside className="panel report-list" aria-label={t('리포트 목록')}>
            {filtered.map(item => (
              <button
                key={item.key}
                type="button"
                className={`report-list-item${selected?.key === item.key ? ' is-selected' : ''}`}
                onClick={() => setSelectedKey(item.key)}
              >
                <div className="report-item-top">
                  <strong>
                    {item.kind === 'tracking_top_mail' ? <Mail size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />}
                    <span title={dataText(item.title)}>{dataText(item.title)}</span>
                  </strong>
                  <Badge value={item.badge} />
                </div>
                <div className="report-item-meta">
                  <span title={dataText(item.subtitle) || undefined}>{dataText(item.subtitle) || '—'}</span>
                  {item.timestamp && <small>{date(item.timestamp)}</small>}
                </div>
                {item.hasNewer && <small className="report-revised-hint">{t('발송 이후 수정본 도착')}</small>}
              </button>
            ))}
          </aside>

          {selected && (
            <section className="panel report-detail" aria-label={t('리포트 상세')}>
              <div className="report-detail-head">
                <div>
                  <div className="tracking-tags">
                    <Badge value={selected.origin === 'sent' ? t('발송 당시 고정본') : t('현재 기준 요약')} />
                    <Badge value={selected.badge} />
                    {selected.hasNewer && <Badge value={t('발송 후 수정')} />}
                  </div>
                  <h2>{selected.subject}</h2>
                  <small>
                    {selected.timestamp ? t('기준 시각 {{timestamp}}', { timestamp: date(selected.timestamp) }) : t('아직 발송되지 않았거나 최신 기준 실시간 집계입니다.')}
                  </small>
                </div>
                <Button variant="outline" size="sm" onClick={copyBody}>
                  <Copy size={14} /><StableLabel reserve={t('본문 복사')}>{copied ? t('복사됨') : t('본문 복사')}</StableLabel>
                </Button>
              </div>

              <MailSnapshotBody
                kind={selected.kind}
                snapshot={selected.snapshot}
                onOpenComparison={onOpenComparison}
                className="report-structured"
              />

              <div className="report-body-wrap">
                <h3>{t('메일 본문')}</h3>
                <MailPreviewFrame
                  key={selected.key}
                  title={selected.subject}
                  subject={selected.subject}
                  textBody={selected.body}
                  htmlBody={selected.htmlBody}
                  defaultHeight={620}
                />
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  )
}
