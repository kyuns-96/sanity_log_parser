import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LoaderCircle, RefreshCw } from 'lucide-react'
import { accessSchema, allRecords, allUploads, request, type AreaAccess, type Auth, type TrackingRecord, type Upload } from './api'
import { Button, Empty } from './components/workspace'
import { Comparisons } from './ComparisonViews'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { useAtlas } from '@/features/atlas/atlasContext'
import { formatKoDateTime } from '@/lib/utils'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

interface WorkspaceData { access: AreaAccess; records: TrackingRecord[]; uploads: Upload[] }
export default function AreaPower() {
  const { t } = useTranslation()
  const host = useDashboardAuth(true)
  const atlas = useAtlas()!
  const available = atlas.catalog?.area_enabled === true && atlas.catalog.area_status !== 'unavailable'
  const auth = useMemo<Auth>(() => ({ actor: host.session?.reviewer || '', request: host.request}), [host.session?.reviewer, host.request])
  const [data, setData] = useState<WorkspaceData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [updated, setUpdated] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)
  const controller = useRef<AbortController | null>(null)
  const refresh = useCallback(async () => {
    controller.current?.abort()
    if (!available) { setData(null); setLoading(false); return }
    const current = new AbortController(); controller.current = current
    setLoading(true)
    try {
      const [access, uploads, projects, blocks, versions, snapshots, mappings, comparisons, notes, targets] = await Promise.all([
        request(auth, '/access', accessSchema, undefined, current.signal), allUploads(auth, current.signal),
        allRecords(auth, 'project', { latest: 'true' }, current.signal), allRecords(auth, 'block', { latest: 'true' }, current.signal),
        allRecords(auth, 'version', { latest: 'true' }, current.signal), allRecords(auth, 'snapshot', { latest: 'true' }, current.signal),
        allRecords(auth, 'mapping', { latest: 'true' }, current.signal),
        allRecords(auth, 'comparison', { latest: 'false' }, current.signal),
        // Latest revision of each AI-analysis note and key-instance list.
        allRecords(auth, 'change', {}, current.signal), allRecords(auth, 'target', {}, current.signal),
      ])
      if (!current.signal.aborted) { setData({ access, uploads, records: [...projects, ...blocks, ...versions, ...snapshots, ...mappings, ...comparisons, ...notes, ...targets] }); setError(''); setUpdated(new Date().toISOString()); setGeneration(value => value + 1) }
    } catch (cause) {
      if (!current.signal.aborted) { setData(null); setError(cause instanceof Error ? cause.message : i18n.t('Area/Power 서비스 연결을 확인하세요.')); setLoading(false); current.abort(); throw cause }
    } finally { if (!current.signal.aborted) setLoading(false) }
  }, [auth, available])
  useEffect(() => { void refresh().catch(() => undefined); return () => controller.current?.abort() }, [refresh])
  return <div className="area-power"><main id="area-power-main" tabIndex={-1}>
    <div className="page-heading"><div><h1>{t('Area · Power 비교')}</h1></div><div className="page-controls"><small>{updated ? t('마지막 조회 {{updated}}', { updated: formatKoDateTime(updated) }) : t('데이터 조회 전')}</small><Button variant="outline" disabled={loading || atlas.loading} onClick={() => void (available ? refresh() : atlas.reload()).catch(cause => setError(cause instanceof Error ? cause.message : t('서비스 상태를 다시 조회하지 못했습니다.')))}><RefreshCw size={15} className={loading || atlas.loading ? 'spin' : ''} />{t('새로고침')}</Button></div></div>
    {!available ? <Empty title={t('수치 분석 서비스가 준비되지 않았습니다')}>{t('운영 담당자가 설치·연결 상태를 확인한 후 새로고침하세요.{{areaError}}', { areaError: atlas.catalog?.area_error ? ` (${atlas.catalog.area_error})` : '' })}</Empty> : loading && !data ? <div className="loading-state" role="status"><LoaderCircle className="spin" size={23} />{t('불러오는 중…')}</div> : error && !data ? <div className="notice error" role="alert">{error}</div> : !data ? <Empty title={t('Area/Power 자료를 불러오지 못했습니다')}>{t('연결을 확인하고 새로고침하세요.')}</Empty> : <>
      <Comparisons auth={auth} access={data.access} records={data.records} uploads={data.uploads} comparisons={data.records.filter(row => row.record_type === 'comparison')} refresh={refresh} refreshVersion={generation} loading={loading} />
      {error && <div className="notice error" role="alert"><strong>{t('요청을 완료하지 못했습니다')}</strong><p>{error}</p></div>}
    </>}
  </main></div>
}
