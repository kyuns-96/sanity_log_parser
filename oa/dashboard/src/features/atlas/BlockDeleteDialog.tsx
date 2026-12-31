import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { AlertTriangle, Trash2 } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ForceDeleteKillSwitchSection } from './ForceDeleteKillSwitchSection'
import { Trans, useTranslation } from 'react-i18next'

type BlockDeletePreview = {
  project_id: string
  block_id: string
  name: string
  counts: {
    versions: number
    reports: number
    submissions: number
    reviews: number
    area_uploads: number
    area_records: number
    external_area_refs: number
  }
  is_empty: boolean
  delete_available: boolean
  kill_switch_allowed: boolean
  can_delete_empty: boolean
  can_force_delete: boolean
  blockers: string[]
}

export interface BlockDeleteDialogProps {
  projectId: string
  projectName: string
  block: { id: string; name: string }
  apiPrefix: '/api/atlas' | '/api/admin'
  api: <T>(path: string, body?: Record<string, unknown>) => Promise<T>
  reload: () => Promise<void>
  onClose: () => void
  onDeleted: (message: string) => void
}

export default function BlockDeleteDialog({
  projectId,
  projectName,
  block,
  apiPrefix,
  api,
  reload,
  onClose,
  onDeleted,
}: BlockDeleteDialogProps) {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<BlockDeletePreview | null>(null)
  const [loading, setLoading] = useState(true)
  const [killSwitchOn, setKillSwitchOn] = useState(false)
  const [confirmName, setConfirmName] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    setKillSwitchOn(false)
    setConfirmName('')
    setReason('')
    api<BlockDeletePreview>(
      `${apiPrefix}/projects/${encodeURIComponent(projectId)}/blocks/${encodeURIComponent(block.id)}/delete-preview`,
    )
      .then(data => { if (active) setPreview(data) })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [api, apiPrefix, projectId, block.id])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!preview) return
    const force = !preview.is_empty && killSwitchOn
    if (confirmName.trim() !== preview.name) {
      setError(t('블록 이름이 정확히 일치해야 삭제할 수 있습니다.'))
      return
    }
    if (force && !reason.trim()) {
      setError(t('강제 삭제 사유를 입력해 주세요.'))
      return
    }
    setBusy(true); setError('')
    try {
      await api(
        `${apiPrefix}/projects/${encodeURIComponent(projectId)}/blocks/${encodeURIComponent(block.id)}/delete`,
        { force, confirm_name: confirmName.trim(), reason: reason.trim() },
      )
      await reload()
      onDeleted(
        force
          ? t('블록 ‘{{name}}’ 및 하위 데이터를 모두 영구 삭제했습니다.', { name: preview.name })
          : t('빈 블록 ‘{{name}}’을 삭제했습니다.', { name: preview.name }),
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const nameMatches = Boolean(preview && confirmName.trim() === preview.name)
  const canDeleteEmpty = Boolean(preview?.can_delete_empty && nameMatches)
  const canForceDelete = Boolean(preview?.can_force_delete && killSwitchOn && nameMatches && reason.trim())

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Trash2 size={16} />{t('블록 삭제 · {{name}}', { name: block.name })}</DialogTitle>
          <DialogDescription>
            {t('프로젝트 ‘{{projectName}}’의 블록을 삭제합니다. 빈 블록은 바로 삭제 가능하며, 하위 데이터가 있으면 Kill Switch를 켜야 합니다.', { projectName })}
          </DialogDescription>
        </DialogHeader>

        {error && <p className="am-error" role="alert">{error}</p>}

        <form className="am-form am-dialog-form" onSubmit={submit}>
          {loading || !preview ? (
            <p role="status" className="text-sm text-muted-foreground">{t('삭제 대상 하위 데이터를 확인하고 있습니다…')}</p>
          ) : (
            <>
              <div className="rounded-md border border-border bg-muted/30 p-3 text-sm">
                <div className="mb-2 font-medium">{t('블록 하위 데이터 현황')}</div>
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                  <span><Trans t={t} i18nKey="버전: <strong>{{versions}}</strong>건" values={{ versions: preview.counts.versions }} components={{ strong: <strong /> }} /></span>
                  <span><Trans t={t} i18nKey="로그/리포트: <strong>{{reports}}</strong>건" values={{ reports: preview.counts.reports }} components={{ strong: <strong /> }} /></span>
                  <span><Trans t={t} i18nKey="제출 이력: <strong>{{submissions}}</strong>건" values={{ submissions: preview.counts.submissions }} components={{ strong: <strong /> }} /></span>
                  <span><Trans t={t} i18nKey="리뷰/클러스터: <strong>{{reviews}}</strong>건" values={{ reviews: preview.counts.reviews }} components={{ strong: <strong /> }} /></span>
                  <span><Trans t={t} i18nKey="Area/Power CSV: <strong>{{areaUploads}}</strong>건" values={{ areaUploads: preview.counts.area_uploads }} components={{ strong: <strong /> }} /></span>
                  <span><Trans t={t} i18nKey="Area/Power 레코드: <strong>{{areaRecords}}</strong>건" values={{ areaRecords: preview.counts.area_records }} components={{ strong: <strong /> }} /></span>
                  <span><Trans t={t} i18nKey="타 블록/프로젝트 참조: <strong>{{externalAreaRefs}}</strong>건" values={{ externalAreaRefs: preview.counts.external_area_refs }} components={{ strong: <strong /> }} /></span>
                </div>
              </div>

              {!preview.delete_available && (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
                  <strong>{t('DB DELETE 권한 없음:')}</strong> {t('현재 DB 계정은 물리 삭제 권한이 없어 블록을 삭제할 수 없습니다.')}
                </div>
              )}

              {preview.delete_available && preview.is_empty && (
                <>
                  <p className="text-sm text-muted-foreground">
                    <Trans t={t} i18nKey="하위 데이터가 없는 빈 블록입니다. 아래에 블록 이름(<strong>{{name}}</strong>)을 입력하면 완전 삭제할 수 있습니다." values={{ name: preview.name }} components={{ strong: <strong /> }} />
                  </p>
                  <label>
                    {t('삭제 확인용 블록 이름 입력')}
                    <Input aria-label={t('삭제 확인용 블록 이름')} value={confirmName} disabled={busy} placeholder={preview.name} onChange={e => setConfirmName(e.target.value)} />
                  </label>
                </>
              )}

              {preview.delete_available && !preview.is_empty && (
                <>
                  <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs space-y-1">
                    <div className="flex items-center gap-2 font-medium">
                      <AlertTriangle size={15} />
                      {t('하위 데이터가 있어 일반 삭제가 차단되었습니다 (B안 기본 보호)')}
                    </div>
                    <p>{t('하위 버전·로그·CSV까지 모두 지우려면 아래 Kill Switch를 활성화하세요.')}</p>
                  </div>

                  <ForceDeleteKillSwitchSection
                    killSwitchAllowed={preview.kill_switch_allowed}
                    killSwitchOn={killSwitchOn}
                    onKillSwitchChange={checked => { setKillSwitchOn(checked); setError('') }}
                    busy={busy}
                    checkboxLabel={t('Kill Switch: 하위 데이터 포함 블록 강제 완전 삭제 활성화')}
                    warningText={t('주의: 이 블록의 모든 버전·로그·리뷰·Area/Power CSV 및 비교 결과가 영구 삭제되며 복구할 수 없습니다.')}
                    entityLabel={t('블록')}
                    targetName={preview.name}
                    confirmName={confirmName}
                    onConfirmNameChange={setConfirmName}
                    reason={reason}
                    onReasonChange={setReason}
                    reasonPlaceholder={t('예: 잘못 등록된 테스트 블록 및 데이터 일괄 정리')}
                  />
                </>
              )}
            </>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t('취소')}</Button>
            {preview?.is_empty ? (
              <Button type="submit" variant="destructive" disabled={busy || !canDeleteEmpty}>
                <StableLabel reserve={t('빈 블록 완전 삭제')}>{busy ? t('삭제 중…') : t('빈 블록 완전 삭제')}</StableLabel>
              </Button>
            ) : (
              <Button type="submit" variant="destructive" disabled={busy || !canForceDelete}>
                <StableLabel reserve={t('하위 데이터 포함 완전 삭제')}>{busy ? t('영구 삭제 중…') : t('하위 데이터 포함 완전 삭제')}</StableLabel>
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
