import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ArrowRight, Check, RefreshCw } from 'lucide-react'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import type { AtlasBlock } from './atlasContext'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

type InventoryItem = {
  block_id: string
  version_id: string
  net_ver: string
  revision: string
  layout: string
  eco_num?: string | null
  is_por: boolean
  created_at?: string | null
  sanity: { total: number; pass: number; warn: number; fail: number; missing: number; latest_at?: string | null }
  area_power: { has_area: boolean; has_power: boolean; failed_count: number }
  physical?: { step_count: number } | null
  timing?: { scenario_count: number } | null
  latest_activity_at?: string | null
}

type InventoryResponse = { area_enabled: boolean; items: InventoryItem[] }

type Basis = 'por' | 'latest' | 'none'

const formatTime = (value?: string | null) => value ? new Date(value).toLocaleString(i18n.language, { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'
const activityAt = (item: InventoryItem) => item.latest_activity_at || item.created_at || ''

/** Per block: the PoR version when designated, otherwise the version with the latest activity. */
function pickBasis(items: InventoryItem[]): { item: InventoryItem | null; basis: Basis } {
  if (!items.length) return { item: null, basis: 'none' }
  const por = items.find(item => item.is_por)
  if (por) return { item: por, basis: 'por' }
  return { item: [...items].sort((a, b) => activityAt(b).localeCompare(activityAt(a)))[0], basis: 'latest' }
}

function Cell({ ok, label, warn }: { ok: boolean; label: string; warn?: boolean }) {
  const { t } = useTranslation()
  if (ok) return <span className={`atlas-upload-cell${warn ? ' is-warn' : ' is-ok'}`}>{warn ? <AlertTriangle size={12} aria-hidden="true" /> : <Check size={12} aria-hidden="true" />}{label}</span>
  return <span className="atlas-upload-cell is-missing">{t('미업로드')}</span>
}

export default function BlockUploadStatus({ projectId, projectName, blocks, areaEnabled, onOpenInventory, onSelectBlock }: {
  projectId: string
  projectName: string
  blocks: AtlasBlock[]
  areaEnabled: boolean
  onOpenInventory: () => void
  onSelectBlock: (blockId: string) => void
}) {
  const { t } = useTranslation()
  const auth = useDashboardAuth(true)
  const [data, setData] = useState<InventoryResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const request = auth.request

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true); setError(''); setData(null)
    request<InventoryResponse>(`/api/atlas/projects/${encodeURIComponent(projectId)}/version-inventory`)
      .then(result => { if (!controller.signal.aborted) setData(result) })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [request, projectId, reloadKey])

  const rows = useMemo(() => {
    const byBlock = new Map<string, InventoryItem[]>()
    for (const item of data?.items || []) byBlock.set(item.block_id, [...(byBlock.get(item.block_id) || []), item])
    return blocks.map(block => ({ block, versions: byBlock.get(block.id) || [], ...pickBasis(byBlock.get(block.id) || []) }))
  }, [data, blocks])

  const incomplete = rows.filter(row => !row.item || row.basis !== 'por' || row.item.sanity.total === 0 || (areaEnabled && !row.item.area_power.has_area)).length

  return <section className="atlas-block-status" aria-label={t('블록별 업로드 현황')}>
    <header>
      <div>
        <h2>{t('블록별 업로드 현황')}<span>{projectName}</span></h2>
        <p>{t('PoR 버전 기준입니다. PoR이 없는 블록은 최근 활동 버전을 표시합니다.{{incomplete}}', { incomplete: !loading && !error && rows.length > 0 ? incomplete > 0 ? ` ${t('확인이 필요한 블록 {{count}}개.', { count: incomplete })}` : ` ${t('모든 블록이 업로드되었습니다.')}` : '' })}</p>
      </div>
      <div className="atlas-actions">
        <button type="button" className="atlas-button secondary" disabled={loading} onClick={() => setReloadKey(value => value + 1)}><RefreshCw size={14} />{t('새로고침')}</button>
        <button type="button" className="atlas-button secondary" onClick={onOpenInventory}>{t('버전 · 자료 현황')}<ArrowRight size={14} /></button>
      </div>
    </header>
    {error ? <p role="alert" className="atlas-message error">{t('업로드 현황을 불러오지 못했습니다. {{error}}', { error })}</p>
      : loading && !data ? <p className="atlas-picker-empty" role="status">{t('업로드 현황을 불러오는 중입니다…')}</p>
      : !rows.length ? <p className="atlas-picker-empty">{t('등록된 블록이 없습니다.')}</p>
      : <div className="atlas-block-status-scroll"><table>
        <thead><tr><th>{t('블록')}</th><th>{t('기준 버전')}</th><th>Sanity</th>{areaEnabled && <><th>Area</th><th>Power</th></>}<th>Timing</th><th>Physical</th><th>{t('마지막 업로드')}</th></tr></thead>
        <tbody>{rows.map(({ block, item, basis, versions }) => <tr key={block.id} className={!item ? 'is-empty' : undefined}>
          <td><button type="button" className="atlas-link-button" onClick={() => onSelectBlock(block.id)}>{block.name}</button><small>{t('버전 {{count}}개', { count: versions.length })}</small></td>
          {item ? <>
            <td className="atlas-block-status-version" title={[item.net_ver, item.revision, item.layout, item.eco_num && `ECO ${item.eco_num}`].filter(Boolean).join(' · ')}><strong><span>{item.net_ver}</span> <span>{item.revision}</span></strong><small>{item.layout}{item.eco_num ? ` · ECO ${item.eco_num}` : ''}</small>{basis === 'por' ? <em className="is-por">PoR</em> : <em className="is-no-por">{t('PoR 미지정')}</em>}</td>
            <td><Cell ok={item.sanity.total > 0} warn={item.sanity.fail > 0} label={item.sanity.fail > 0 ? t('{{count}}건 · FAIL {{fail}}', { count: item.sanity.total, fail: item.sanity.fail }) : t('{{count}}건', { count: item.sanity.total })} />{item.sanity.missing > 0 && <small>{t('미수신 {{missing}}', { missing: item.sanity.missing })}</small>}</td>
            {areaEnabled && <><td><Cell ok={item.area_power.has_area} warn={item.area_power.failed_count > 0} label={item.area_power.failed_count > 0 ? t('실패 {{failedCount}}', { failedCount: item.area_power.failed_count }) : t('업로드됨')} /></td><td><Cell ok={item.area_power.has_power} label={t('업로드됨')} /></td></>}
            <td><Cell ok={Boolean(item.timing)} label={t('시나리오 {{scenarioCount}}', { scenarioCount: item.timing?.scenario_count ?? 0 })} /></td>
            <td><Cell ok={Boolean(item.physical?.step_count)} label={`${item.physical?.step_count ?? 0} step`} /></td>
            <td>{formatTime(item.latest_activity_at)}</td>
          </> : <td colSpan={areaEnabled ? 7 : 5}><span className="atlas-upload-cell is-missing">{t('업로드된 버전이 없습니다')}</span></td>}
        </tr>)}</tbody>
      </table></div>}
  </section>
}
