import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from 'react-i18next'

type Slice = { raw: string; start: number; total_chars: number; redacted: boolean }
export function RawEvidence({ api, requestId, record }: {
  api: <T>(path: string) => Promise<T>; requestId: string;
  record: { record_id: string; raw: string; raw_truncated: boolean; redacted?: boolean }
}) {
  const { t } = useTranslation()
  const [slice, setSlice] = useState<Slice | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function load(start: number) {
    setBusy(true); setError('')
    try { setSlice(await api<Slice>(`/api/evidence/${encodeURIComponent(requestId)}/records/${encodeURIComponent(record.record_id)}?start=${start}&length=8000`)) }
    catch (e) { setError(e instanceof Error ? e.message : t('원문 조회 실패')) }
    finally { setBusy(false) }
  }
  return <div className="code-example"><div>{record.record_id}</div>
    {(record.redacted || slice?.redacted) && <p>{t('자격증명 마스킹 적용')}</p>}
    <pre>{slice?.raw ?? record.raw}</pre>
    {error && <p role="alert">{error}</p>}
    {record.raw_truncated && !slice && <p>{t('미리보기 잘림')}</p>}
    {!slice && <Button size="sm" variant="outline" disabled={busy} onClick={() => void load(0)}>{t('전체 원문 페이지 열기')}</Button>}
    {slice && <div className="cluster-actions"><span>{t('{{start}}–{{start2}} / {{totalChars}}자', { start: slice.start + 1, start2: Math.min(slice.start + 8000, slice.total_chars), totalChars: slice.total_chars })}</span>
      <Button size="sm" variant="outline" disabled={busy || !slice.start} onClick={() => void load(Math.max(0, slice.start - 8000))}>{t('원문 이전')}</Button>
      <Button size="sm" variant="outline" disabled={busy || slice.start + 8000 >= slice.total_chars} onClick={() => void load(slice.start + 8000)}>{t('원문 다음')}</Button></div>}
  </div>
}
