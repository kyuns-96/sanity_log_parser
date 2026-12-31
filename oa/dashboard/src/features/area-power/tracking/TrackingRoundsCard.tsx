import { Fragment, useMemo, useState } from 'react'
import { StableLabel } from '@/components/ui/stable-label'
import { Mail, Pencil, Plus, RefreshCw } from 'lucide-react'
import { date, request, revision, text, unknownSchema, type Auth } from '../api'
import { Badge, Button, Field } from '../components/workspace'
import { isProjectTopBlock, type AtlasBlock, type AtlasProject } from '@/features/atlas/atlasContext'
import {
  MAIL_STATE_LABEL,
  trackingMailSnapshotSchema,
  type TrackingMailSnapshot,
  type TrackingRound,
} from '../trackingApi'
import { useTranslation } from 'react-i18next'

interface TrackingRoundsCardProps {
  auth: Auth
  project: AtlasProject
  areaProjectId: string
  areaBlocks: AtlasBlock[]
  rounds: TrackingRound[]
  deadlineDays: string
  deadlineTime: string
  busy: boolean
  runAction: (fn: () => Promise<void>, success?: string) => Promise<void>
  onReload: () => Promise<void>
}

export function TrackingRoundsCard({
  auth,
  project,
  areaProjectId,
  areaBlocks,
  rounds,
  deadlineDays,
  deadlineTime,
  busy,
  runAction,
  onReload,
}: TrackingRoundsCardProps) {
  const { t } = useTranslation()
  const knownNetVers = useMemo(() => {
    const set = new Set<string>()
    for (const block of project.blocks) {
      for (const version of block.versions) {
        if (version.net_ver) set.add(version.net_ver)
      }
    }
    return [...set]
  }, [project.blocks])

  const blockNameByAreaId = useMemo(
    () => new Map(areaBlocks.map(b => [b.area_id!, b.name])),
    [areaBlocks],
  )

  const [formOpen, setFormOpen] = useState(false)
  const [editingRound, setEditingRound] = useState<TrackingRound | null>(null)
  const [netVerDraft, setNetVerDraft] = useState('')
  const [arrivedDraft, setArrivedDraft] = useState(() => new Date().toISOString().slice(0, 10))
  const [targetBlocks, setTargetBlocks] = useState<string[]>([])
  const [mailSnapshot, setMailSnapshot] = useState<TrackingMailSnapshot | null>(null)

  function openNewRoundForm() {
    if (formOpen && !editingRound) {
      setFormOpen(false)
      return
    }
    setEditingRound(null)
    setNetVerDraft('')
    setArrivedDraft(new Date().toISOString().slice(0, 10))
    setTargetBlocks(areaBlocks.map(b => b.area_id!))
    setFormOpen(true)
  }

  function openEditRoundForm(round: TrackingRound) {
    setEditingRound(round)
    setNetVerDraft(round.net_ver)
    setArrivedDraft(round.netlist_arrived_at || new Date().toISOString().slice(0, 10))
    setTargetBlocks([...round.target_block_ids])
    setFormOpen(true)
  }

  function closeForm() {
    setFormOpen(false)
    setEditingRound(null)
  }

  async function submitRound() {
    const trimmed = netVerDraft.trim()
    if (!trimmed) throw new Error(t('버전(NET_VER)을 입력하거나 선택하세요.'))
    if (!arrivedDraft) throw new Error(t('Netlist 도착일을 입력하세요.'))
    if (!targetBlocks.length) throw new Error(t('대상 블록을 하나 이상 선택하세요.'))
    await request(auth, `/tracking/projects/${encodeURIComponent(areaProjectId)}/rounds`, unknownSchema, {
      net_ver: trimmed,
      netlist_arrived_at: arrivedDraft,
      target_block_ids: targetBlocks,
      ...(editingRound ? { expected_row_version: revision(editingRound.row_version) } : {}),
    })
    closeForm()
    setNetVerDraft('')
    await onReload()
  }

  async function reconcileRound(roundId: string) {
    await request(auth, `/tracking/rounds/${encodeURIComponent(roundId)}/reconcile`, unknownSchema, {})
    await onReload()
  }

  async function openMailSnapshot(mailId: string) {
    const snap = await request(auth, `/tracking/mails/${encodeURIComponent(mailId)}`, trackingMailSnapshotSchema)
    setMailSnapshot(snap)
  }

  const skippedCount = Math.max(0, areaBlocks.length - targetBlocks.length)

  // A new round opens under its button; an edit opens under the row it belongs to, so that row stays put.
  const roundForm = (
    <div className="tracking-round-form-panel admin-round-form">
      <div className="tracking-form-row">
        <Field label={editingRound ? t('수정 대상 버전 (NET_VER)') : t('버전 (NET_VER)')}>
          <input
            type="text"
            list="admin-net-ver-options"
            value={netVerDraft}
            disabled={Boolean(editingRound)}
            onChange={event => setNetVerDraft(event.target.value)}
            placeholder={t('예: NET_023')}
          />
          <datalist id="admin-net-ver-options">
            {knownNetVers.map(nv => <option key={nv} value={nv} />)}
          </datalist>
        </Field>
        <Field label={t('Netlist 도착일')}>
          <input type="date" value={arrivedDraft} onChange={event => setArrivedDraft(event.target.value)} />
          <small>{t('마감: 도착일 + {{count}}일 {{deadlineTime}}', { count: deadlineDays, deadlineTime })}</small>
        </Field>
      </div>
      <div className="tracking-block-checks">
        <div className="tracking-check-head">
          <span>
            {t('추적 대상 블록 ({{targetBlockCount}}/{{count}}개 선택{{skippedCount}})', { targetBlockCount: targetBlocks.length, count: areaBlocks.length, skippedCount: skippedCount > 0 ? ` ${t('· {{count}}개 제외', { count: skippedCount })}` : '' })}
          </span>
          {areaBlocks.length > 0 && (
            <div className="actions">
              <Button
                variant="ghost"
                size="sm"
                disabled={targetBlocks.length === areaBlocks.length}
                onClick={() => setTargetBlocks(areaBlocks.map(b => b.area_id!))}
              >
                {t('전체 선택')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={targetBlocks.length === 0}
                onClick={() => setTargetBlocks([])}
              >
                {t('전체 해제')}
              </Button>
            </div>
          )}
        </div>
        <div className="tracking-check-grid">
          {areaBlocks.map(block => {
            const id = block.area_id!
            const checked = targetBlocks.includes(id)
            const isFc = isProjectTopBlock(project, block)
            return (
              <label key={id} className="checkbox">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={event => setTargetBlocks(prev => event.target.checked ? [...prev, id] : prev.filter(item => item !== id))}
                />
                <span>{block.name}{isFc ? ' (Full-chip)' : ''}</span>
              </label>
            )
          })}
          {!areaBlocks.length && <small className="text-muted">{t('먼저 블록이 연결되어야 합니다.')}</small>}
        </div>
      </div>
      <div className="actions">
        <Button
          size="sm"
          disabled={busy || !project.can_write || !areaBlocks.length}
          onClick={() => runAction(submitRound, editingRound ? t('회차 대상 블록을 수정했습니다.') : t('버전 회차를 등록했습니다.'))}
        >
          {editingRound ? t('회차 변경 저장') : t('회차 등록')}
        </Button>
        <Button variant="ghost" size="sm" onClick={closeForm}>{t('취소')}</Button>
      </div>
    </div>
  )

  return (
    <section className="panel" aria-label={t('버전 회차 관리')}>
      <div className="section-heading">
        <div>
          <h2>{t('버전 회차 (NET_VER) 관리')}</h2>
          <p>{t('도착한 NET_VER별로 실제 업데이트되는 대상 블록만 선택합니다. 제외된 블록은 직전 NET_VER 유지로 참고 표시됩니다.')}</p>
        </div>
        {project.can_write && (
          <Button variant="outline" size="sm" onClick={openNewRoundForm}>
            <Plus size={14} /><StableLabel reserve={t('새 버전 회차 등록')}>{formOpen && !editingRound ? t('입력 닫기') : t('새 버전 회차 등록')}</StableLabel>
          </Button>
        )}
      </div>

      {formOpen && !editingRound && roundForm}

      {rounds.length > 0 ? (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>NET_VER</th>
                <th>{t('도착일 · 마감')}</th>
                <th>{t('대상 · 제외 블록')}</th>
                <th>{t('진행 현황')}</th>
                <th>{t('TOP 메일')}</th>
                <th>{t('관리')}</th>
              </tr>
            </thead>
            <tbody>
              {rounds.map(r => {
                const targetSet = new Set(r.target_block_ids)
                const excludedNames = (r.carried_over_blocks || []).length
                  ? (r.carried_over_blocks || []).map(b => b.block_name)
                  : areaBlocks.filter(b => !targetSet.has(b.area_id!)).map(b => b.name)
                const includedNames = r.target_block_ids.map(id => blockNameByAreaId.get(id) || r.blocks.find(b => b.block_id === id)?.block_name || id)
                return (
                  <Fragment key={r.id}>
                  <tr>
                    <td>
                      <strong>{r.net_ver}</strong>
                      {r.has_post_top_revisions && <Badge value={t('발송 후 수정')} />}
                    </td>
                    <td>{r.netlist_arrived_at || '—'} → {r.deadline_date || '—'} {r.deadline_time || ''}</td>
                    <td>
                      <div className="tracking-round-scope">
                        <span title={includedNames.join(', ')}>{t('대상 {{targetBlockIdCount}}/{{areaBlockCount}}', { targetBlockIdCount: r.target_block_ids.length, areaBlockCount: Math.max(areaBlocks.length, r.target_block_ids.length) })}</span>
                        {excludedNames.length > 0 && (
                          <small className="text-muted" title={excludedNames.join(', ')}>
                            {t('제외: {{excludedNames}}{{excludedNameCount}}', { excludedNames: excludedNames.slice(0, 3).join(', '), excludedNameCount: excludedNames.length > 3 ? ` ${t('외 {{excludedNameCount}}', { excludedNameCount: excludedNames.length - 3 })}` : '' })}
                          </small>
                        )}
                      </div>
                    </td>
                    <td>
                      {t('{{completed}}블록 {{completed2}}/{{total}} 완료', { completed: r.full_chip_counts.total > 0 ? `Full-chip ${r.full_chip_counts.completed}/${r.full_chip_counts.total} · ` : '', completed2: r.sub_block_counts.completed, total: r.sub_block_counts.total })}
                    </td>
                    <td>
                      <Badge value={MAIL_STATE_LABEL[r.top_mail.state] || r.top_mail.state} />
                    </td>
                    <td>
                      <div className="actions">
                        {project.can_write && (
                          <Button variant="outline" size="sm" disabled={busy || (formOpen && !editingRound)} title={formOpen && !editingRound ? t('새 버전 회차 입력을 먼저 닫으세요.') : undefined} onClick={() => openEditRoundForm(r)}>
                            <Pencil size={13} />{t('대상 블록 수정')}
                          </Button>
                        )}
                        {project.can_write && (
                          <Button variant="outline" size="sm" disabled={busy} onClick={() => runAction(() => reconcileRound(r.id), t('회차 상태를 재점검하도록 요청했습니다.'))}>
                            <RefreshCw size={13} />{t('재점검')}
                          </Button>
                        )}
                        {r.top_mail.mail_id && (
                          <Button variant="ghost" size="sm" onClick={() => runAction(() => openMailSnapshot(r.top_mail.mail_id!))}>
                            <Mail size={13} />{t('발송 스냅샷')}
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {formOpen && editingRound?.id === r.id && <tr className="tracking-round-edit"><td colSpan={6}>{roundForm}</td></tr>}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">{t('등록된 버전 회차가 없습니다. ‘새 버전 회차 등록’으로 추적을 시작하세요.')}</p>
      )}

      {mailSnapshot && (
        <div className="tracking-subblock">
          <div className="tracking-snapshot-head">
            <strong>
              <Mail size={14} aria-hidden="true" /> {t('발송 당시 스냅샷 · {{frozenAt}}', { frozenAt: date(text(mailSnapshot.snapshot.frozen_at) || mailSnapshot.created_at) })}
            </strong>
            <Button variant="ghost" size="sm" onClick={() => setMailSnapshot(null)}>{t('닫기')}</Button>
          </div>
          <p className="muted">
            {t('상태: {{mailStateLabel}}{{recipients}}', { mailStateLabel: MAIL_STATE_LABEL[mailSnapshot.delivery.state] || mailSnapshot.delivery.state, recipients: mailSnapshot.delivery.recipients?.length ? ` ${t('· 수신자: {{recipients}}', { recipients: mailSnapshot.delivery.recipients.join(', ') })}` : '' })}
          </p>
        </div>
      )}
    </section>
  )
}
