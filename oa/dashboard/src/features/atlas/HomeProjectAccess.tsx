import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Clock3,
  FolderKanban,
  KeyRound,
  RefreshCw,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react'
import type { AtlasProject } from './atlasContext'
import type { AccessRequest, MyAccess } from '@/features/access/accessApi'
import { accessError, requestStatus, roleLabel } from '@/features/access/accessApi'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'

export type ProjectPermissionStatus = 'member' | 'pending' | 'rejected' | 'read_only'
export type ProjectFilterKind = 'all' | 'member' | 'requestable' | 'pending'

export type ProjectAccessEntry = {
  project: AtlasProject
  status: ProjectPermissionStatus
  pendingRequest?: AccessRequest
  latestRejected?: AccessRequest
  latestRequest?: AccessRequest
}

const REASON_PRESETS = [
  '담당 프로젝트 검토·수정',
  '블록 담당자 업무 (Sanity 검토 · PoR 지정)',
  'TOP 리뷰 및 Area/Power · Floorplan 관리',
] as const

export function sanitizeAccessReason(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function formatAccessTime(value?: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('ko-KR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function compareRequestsNewest(a: AccessRequest, b: AccessRequest): number {
  const ta = Date.parse(a.created_at || '') || 0
  const tb = Date.parse(b.created_at || '') || 0
  if (ta !== tb) return tb - ta
  return b.request_id.localeCompare(a.request_id)
}

export function buildProjectAccessState(projects: AtlasProject[], myAccess: MyAccess | null) {
  const grantedIds = new Set<string>()
  for (const project of projects) {
    if (project.can_write) grantedIds.add(project.id)
  }
  for (const grant of myAccess?.grants || []) {
    grantedIds.add(grant.project_id)
  }

  const requestsByProject = new Map<string, AccessRequest[]>()
  const sortedRequests = [...(myAccess?.requests || [])].sort(compareRequestsNewest)
  for (const req of sortedRequests) {
    const list = requestsByProject.get(req.project_id)
    if (list) list.push(req)
    else requestsByProject.set(req.project_id, [req])
  }

  const byProjectId = new Map<string, ProjectAccessEntry>()
  const entries: ProjectAccessEntry[] = []
  let memberCount = 0
  let pendingCount = 0
  let rejectedCount = 0
  let readOnlyCount = 0

  for (const project of projects) {
    const reqs = requestsByProject.get(project.id) || []
    const pendingRequest = reqs.find(r => r.status === 'PENDING')
    const latestRequest = reqs[0]
    const latestRejected = reqs.find(r => r.status === 'REJECTED')
    let status: ProjectPermissionStatus
    if (grantedIds.has(project.id)) {
      status = 'member'
      memberCount += 1
    } else if (pendingRequest) {
      status = 'pending'
      pendingCount += 1
    } else if (latestRequest?.status === 'REJECTED') {
      status = 'rejected'
      rejectedCount += 1
    } else {
      status = 'read_only'
      readOnlyCount += 1
    }
    const entry: ProjectAccessEntry = {
      project,
      status,
      pendingRequest,
      latestRejected: status === 'rejected' ? latestRejected : undefined,
      latestRequest,
    }
    byProjectId.set(project.id, entry)
    entries.push(entry)
  }

  const requestableEntries = entries.filter(e => e.status === 'read_only' || e.status === 'rejected')
  const totalPendingRequests = sortedRequests.filter(r => r.status === 'PENDING').length
  const totalRejectedRequests = sortedRequests.filter(r => r.status === 'REJECTED').length

  return {
    byProjectId,
    entries,
    sortedRequests,
    requestableEntries,
    counts: {
      total: projects.length,
      member: memberCount,
      pending: pendingCount,
      rejected: rejectedCount,
      readOnly: readOnlyCount,
      requestable: requestableEntries.length,
      totalPendingRequests,
      totalRejectedRequests,
    },
  }
}

export function HomeAccessSummaryBar({
  loading,
  error,
  counts,
  isAdmin,
  demo,
  activeFilter,
  onFilterChange,
  onOpenHistory,
  onOpenBatchRequest,
  onOpenAdmin,
  onRetry,
}: {
  loading: boolean
  error: string
  counts: ReturnType<typeof buildProjectAccessState>['counts']
  isAdmin: boolean
  demo: boolean
  activeFilter: ProjectFilterKind
  onFilterChange: (next: ProjectFilterKind) => void
  onOpenHistory: (tab?: 'grants' | 'requests') => void
  onOpenBatchRequest: () => void
  onOpenAdmin: () => void
  onRetry: () => void
}) {
  const isFirstTime = !loading && counts.member === 0
  const hasProjects = counts.total > 0

  if (error) {
    return (
      <section className="atlas-access-bar is-error" aria-label="내 프로젝트 권한">
        <div className="atlas-access-bar-main">
          <div className="atlas-access-bar-icon is-danger" aria-hidden="true"><ShieldAlert size={18} /></div>
          <div className="atlas-access-bar-copy">
            <strong>내 권한 정보를 불러오지 못했습니다</strong>
            <p>{error}</p>
          </div>
        </div>
        <div className="atlas-actions">
          <button type="button" className="atlas-button secondary" onClick={onRetry}>
            <RefreshCw size={14} />다시 확인
          </button>
        </div>
      </section>
    )
  }

  if (isFirstTime) {
    const headline = !hasProjects
      ? '등록된 프로젝트가 아직 없습니다'
      : counts.pending > 0
        ? `승인 대기 중인 권한 신청이 ${counts.pending}건 있습니다`
        : '배정된 프로젝트가 아직 없습니다'
    const subtext = !hasProjects
      ? isAdmin
        ? '관리 화면에서 프로젝트와 블록을 먼저 등록해 주세요.'
        : '관리자가 프로젝트를 등록하면 이곳에서 멤버 권한을 신청할 수 있습니다.'
      : counts.pending > 0
        ? '관리자 승인이 완료되면 해당 프로젝트의 설계 자료와 검토 화면을 조회·수정할 수 있습니다.'
        : '설계 자료 보안 정책에 따라 프로젝트 멤버로 승인된 프로젝트만 조회·수정할 수 있습니다. 아래 목록에서 ‘권한 신청’을 눌러 요청하세요.'

    return (
      <section className="atlas-access-bar is-onboarding" aria-label="내 프로젝트 권한 안내">
        <div className="atlas-access-bar-main">
          <div className="atlas-access-bar-icon is-accent" aria-hidden="true">
            {counts.pending > 0 ? <Clock3 size={18} /> : <KeyRound size={18} />}
          </div>
          <div className="atlas-access-bar-copy">
            <div className="atlas-access-bar-title-row">
              <strong>{headline}</strong>
              {demo && <span className="atlas-access-pill is-neutral">합성 데모</span>}
              {hasProjects && (
                <div className="atlas-access-chips" role="group" aria-label="내 권한 요약">
                  <span className="atlas-access-pill is-neutral">배정 프로젝트 0개</span>
                  {counts.pending > 0 && (
                    <button
                      type="button"
                      className="atlas-access-pill is-pending is-interactive"
                      onClick={() => onOpenHistory('requests')}
                    >
                      <Clock3 size={12} aria-hidden="true" />승인 대기 {counts.pending}건
                    </button>
                  )}
                  {counts.rejected > 0 && (
                    <button
                      type="button"
                      className="atlas-access-pill is-rejected is-interactive"
                      onClick={() => onOpenHistory('requests')}
                    >
                      <XCircle size={12} aria-hidden="true" />거절 {counts.rejected}건
                    </button>
                  )}
                </div>
              )}
            </div>
            <p>{subtext}</p>
          </div>
        </div>
        <div className="atlas-actions">
          <button
            type="button"
            className="atlas-button secondary"
            onClick={() => onOpenHistory(counts.pending > 0 || counts.rejected > 0 ? 'requests' : 'grants')}
          >
            <ShieldCheck size={15} />내 권한 · 신청 현황
          </button>
          {counts.requestable > 0 && (
            <button type="button" className="atlas-button" onClick={onOpenBatchRequest}>
              <KeyRound size={15} />권한 신청
            </button>
          )}
          {!hasProjects && isAdmin && (
            <button type="button" className="atlas-button" onClick={onOpenAdmin}>
              <Settings2 size={15} />프로젝트 등록하기
            </button>
          )}
        </div>
      </section>
    )
  }

  return (
    <section className="atlas-access-bar" aria-label="내 프로젝트 권한">
      <div className="atlas-access-bar-main">
        <div className="atlas-access-bar-icon is-success" aria-hidden="true"><ShieldCheck size={18} /></div>
        <div className="atlas-access-bar-copy">
          <div className="atlas-access-bar-title-row">
            <strong>내 권한</strong>
            {loading ? (
              <span className="atlas-access-pill is-neutral">권한 상태 확인 중…</span>
            ) : (
              <div className="atlas-access-chips" role="group" aria-label="권한별 필터">
                <button
                  type="button"
                  className={`atlas-access-pill is-member is-interactive${activeFilter === 'member' ? ' is-active' : ''}`}
                  aria-pressed={activeFilter === 'member'}
                  onClick={() => onFilterChange(activeFilter === 'member' ? 'all' : 'member')}
                >
                  <ShieldCheck size={12} aria-hidden="true" />
                  접근 가능 {counts.member}개{counts.total > 0 && counts.member === counts.total ? ' (전체)' : ''}
                </button>
                {counts.pending > 0 && (
                  <button
                    type="button"
                    className={`atlas-access-pill is-pending is-interactive${activeFilter === 'pending' ? ' is-active' : ''}`}
                    aria-pressed={activeFilter === 'pending'}
                    onClick={() => onFilterChange(activeFilter === 'pending' ? 'all' : 'pending')}
                  >
                    <Clock3 size={12} aria-hidden="true" />승인 대기 {counts.pending}건
                  </button>
                )}
                {counts.rejected > 0 && (
                  <button
                    type="button"
                    className="atlas-access-pill is-rejected is-interactive"
                    onClick={() => onOpenHistory('requests')}
                  >
                    <XCircle size={12} aria-hidden="true" />거절 {counts.rejected}건
                  </button>
                )}
                {counts.requestable > 0 && (
                  <button
                    type="button"
                    className={`atlas-access-pill is-neutral is-interactive${activeFilter === 'requestable' ? ' is-active' : ''}`}
                    aria-pressed={activeFilter === 'requestable'}
                    onClick={() => onFilterChange(activeFilter === 'requestable' ? 'all' : 'requestable')}
                  >
                    신청 가능 {counts.requestable}개
                  </button>
                )}
              </div>
            )}
            <span className="atlas-access-bar-hint">배정된 프로젝트 멤버만 설계 자료 조회·수정 가능</span>
          </div>
        </div>
      </div>
      <div className="atlas-actions">
        <button
          type="button"
          className="atlas-button secondary"
          onClick={() => onOpenHistory(counts.pending > 0 || counts.rejected > 0 ? 'requests' : 'grants')}
        >
          <ShieldCheck size={15} />내 권한 · 신청 현황
          {(counts.totalPendingRequests > 0) && <span className="atlas-btn-count">{counts.totalPendingRequests}</span>}
        </button>
        {counts.requestable > 0 && (
          <button type="button" className="atlas-button" onClick={onOpenBatchRequest}>
            <KeyRound size={15} />권한 신청
          </button>
        )}
      </div>
    </section>
  )
}

export function PermissionRequestDialog({
  initialProjectId,
  requestableEntries,
  excludedCount,
  demo,
  submitRequest,
  onAccessUpdated,
  onClose,
  onSubmitted,
}: {
  initialProjectId: string | null
  requestableEntries: ProjectAccessEntry[]
  excludedCount: number
  demo: boolean
  submitRequest: (projectId: string, requestId: string, reason: string) => Promise<MyAccess>
  onAccessUpdated?: (latestAccess: MyAccess) => void
  onClose: () => void
  onSubmitted: (latestAccess: MyAccess, submittedNames: string[]) => void
}) {
  const isSingleFocus = initialProjectId !== null
  const [expandedBatch, setExpandedBatch] = useState(!isSingleFocus)
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    if (initialProjectId && requestableEntries.some(e => e.project.id === initialProjectId)) {
      return [initialProjectId]
    }
    return requestableEntries.length === 1 ? [requestableEntries[0].project.id] : []
  })
  const [query, setQuery] = useState('')
  const [reason, setReason] = useState('')
  const [requestIds, setRequestIds] = useState<Map<string, string>>(() => new Map())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [partialNotice, setPartialNotice] = useState('')

  const availableIds = useMemo(() => new Set(requestableEntries.map(e => e.project.id)), [requestableEntries])

  useEffect(() => {
    setSelectedIds(prev => prev.filter(id => availableIds.has(id)))
  }, [availableIds])

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return requestableEntries
    return requestableEntries.filter(e =>
      `${e.project.name} ${e.project.description || ''} ${e.project.process || ''}`.toLowerCase().includes(q),
    )
  }, [requestableEntries, query])

  const singleEntry = useMemo(
    () => (initialProjectId ? requestableEntries.find(e => e.project.id === initialProjectId) || null : null),
    [initialProjectId, requestableEntries],
  )

  const cleanedReason = sanitizeAccessReason(reason)

  function resetIds() {
    setRequestIds(new Map())
    setError('')
  }

  function toggleProject(projectId: string) {
    setSelectedIds(prev => (prev.includes(projectId) ? prev.filter(id => id !== projectId) : [...prev, projectId]))
    resetIds()
  }

  function toggleAllFiltered() {
    const visibleIds = filteredEntries.map(e => e.project.id)
    const allSelected = visibleIds.length > 0 && visibleIds.every(id => selectedIds.includes(id))
    if (allSelected) {
      const visibleSet = new Set(visibleIds)
      setSelectedIds(prev => prev.filter(id => !visibleSet.has(id)))
    } else {
      setSelectedIds(prev => Array.from(new Set([...prev, ...visibleIds])))
    }
    resetIds()
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (!selectedIds.length || !cleanedReason) return
    setBusy(true)
    setError('')
    setPartialNotice('')

    const idMap = new Map(requestIds)
    for (const pid of selectedIds) {
      if (!idMap.has(pid)) idMap.set(pid, crypto.randomUUID())
    }
    setRequestIds(idMap)

    const succeededIds: string[] = []
    const succeededNames: string[] = []
    const failed: { id: string; name: string; message: string }[] = []
    let latestAccess: MyAccess | null = null

    for (const pid of selectedIds) {
      const name = requestableEntries.find(e => e.project.id === pid)?.project.name || pid
      try {
        latestAccess = await submitRequest(pid, idMap.get(pid)!, cleanedReason)
        succeededIds.push(pid)
        succeededNames.push(name)
      } catch (cause) {
        failed.push({ id: pid, name, message: accessError(cause) })
      }
    }

    setBusy(false)
    if (!failed.length && latestAccess) {
      onSubmitted(latestAccess, succeededNames)
      return
    }
    if (succeededIds.length > 0 && latestAccess) {
      onAccessUpdated?.(latestAccess)
      setSelectedIds(failed.map(item => item.id))
      setPartialNotice(`${succeededNames.join(', ')} 신청은 완료되었습니다. 아래 미완료 항목만 다시 확인해 주세요.`)
      setError(failed.map(item => `${item.name}: ${item.message}`).join(' / '))
      return
    }
    setError(failed.map(item => `${item.name}: ${item.message}`).join(' / ') || '권한 신청을 처리하지 못했습니다.')
  }

  const allVisibleSelected = filteredEntries.length > 0 && filteredEntries.every(e => selectedIds.includes(e.project.id))
  const otherCount = Math.max(0, requestableEntries.length - (singleEntry ? 1 : 0))

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <DialogContent className="atlas-modal atlas-access-modal" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            {singleEntry && !expandedBatch
              ? `${singleEntry.project.name} 권한 신청`
              : '프로젝트 멤버 권한 신청'}
          </DialogTitle>
          <DialogDescription>
            {demo
              ? '합성 데모(현재 탭 메모리)에서 권한 신청 흐름을 체험합니다. 실제 서버나 권한에는 반영되지 않습니다.'
              : '승인되면 선택한 프로젝트의 모든 블록에서 Floorplan·Area/Power·Timing·Sanity 자료 조회 및 검토·수정을 수행할 수 있습니다.'}
          </DialogDescription>
        </DialogHeader>

        {!requestableEntries.length ? (
          <div className="atlas-access-empty">
            <CheckCircle2 size={26} />
            <h3>신청할 수 있는 프로젝트가 없습니다</h3>
            <p>모든 등록 프로젝트에 이미 멤버 권한이 있거나 승인 대기 중입니다.</p>
            <div className="atlas-actions">
              <button type="button" className="atlas-button" onClick={onClose}>닫기</button>
            </div>
          </div>
        ) : (
          <form className="atlas-access-form" onSubmit={event => void handleSubmit(event)}>
            <div className="atlas-perm-scope-note">
              <ShieldCheck size={16} aria-hidden="true" />
              <div>
                <strong>요청 권한: 프로젝트 멤버 (조회 · 검토 · 수정 · PoR 지정)</strong>
                <small>배정된 프로젝트의 설계 자료만 조회할 수 있습니다.</small>
              </div>
            </div>

            {singleEntry && !expandedBatch ? (
              <div className="atlas-single-project-card">
                <div className="atlas-single-project-head">
                  <div>
                    <strong>{singleEntry.project.name}</strong>
                    <small>
                      {singleEntry.project.process ? `공정 ${singleEntry.project.process} · ` : ''}
                      블록 {singleEntry.project.blocks.length}개
                      {singleEntry.project.description ? ` · ${singleEntry.project.description}` : ''}
                    </small>
                  </div>
                  {singleEntry.status === 'rejected' && (
                    <span className="atlas-access-pill is-rejected">이전 요청 거절됨</span>
                  )}
                </div>
                {singleEntry.latestRejected?.decision_reason && (
                  <p className="atlas-prev-reject-note">
                    이전 관리자 답변: {singleEntry.latestRejected.decision_reason}
                  </p>
                )}
                {otherCount > 0 && (
                  <button
                    type="button"
                    className="atlas-text-link"
                    disabled={busy}
                    onClick={() => setExpandedBatch(true)}
                  >
                    다른 프로젝트도 함께 신청하기 (+{otherCount}개)
                  </button>
                )}
              </div>
            ) : (
              <div className="atlas-batch-section">
                <div className="atlas-batch-header">
                  <span>신청할 프로젝트 선택 <strong>{selectedIds.length} / {requestableEntries.length}</strong></span>
                  <button
                    type="button"
                    className="atlas-text-link"
                    disabled={busy || !filteredEntries.length}
                    onClick={toggleAllFiltered}
                  >
                    {allVisibleSelected ? '선택 해제' : '전체 선택'}
                  </button>
                </div>

                {requestableEntries.length >= 6 && (
                  <div className="atlas-inline-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                      type="search"
                      aria-label="신청할 프로젝트 검색"
                      placeholder="프로젝트 이름·공정으로 검색"
                      value={query}
                      disabled={busy}
                      onChange={event => setQuery(event.target.value)}
                    />
                  </div>
                )}

                <ul className="atlas-req-project-list" role="group" aria-label="권한 신청 대상 프로젝트">
                  {filteredEntries.map(entry => {
                    const checked = selectedIds.includes(entry.project.id)
                    return (
                      <li key={entry.project.id} className={checked ? 'is-checked' : undefined}>
                        <label>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busy}
                            onChange={() => toggleProject(entry.project.id)}
                          />
                          <span className="atlas-req-project-meta">
                            <span className="atlas-req-project-title">
                              <strong>{entry.project.name}</strong>
                              {entry.status === 'rejected' && (
                                <em className="atlas-access-pill is-rejected">이전 거절 · 재신청</em>
                              )}
                            </span>
                            <small>
                              {entry.project.process ? `공정 ${entry.project.process} · ` : ''}
                              블록 {entry.project.blocks.length}개
                              {entry.project.description ? ` · ${entry.project.description}` : ''}
                            </small>
                            {entry.latestRejected?.decision_reason && (
                              <small className="atlas-prev-reject-inline">
                                이전 답변: {entry.latestRejected.decision_reason}
                              </small>
                            )}
                          </span>
                        </label>
                      </li>
                    )
                  })}
                  {!filteredEntries.length && (
                    <li className="atlas-req-project-empty">검색 조건에 맞는 프로젝트가 없습니다.</li>
                  )}
                </ul>

                {excludedCount > 0 && (
                  <small className="atlas-excluded-hint">
                    이미 수정 권한이 있거나 승인 대기 중인 프로젝트 {excludedCount}개는 목록에서 제외되었습니다.
                  </small>
                )}
              </div>
            )}

            <div className="atlas-reason-field">
              <div className="atlas-reason-header">
                <label htmlFor="atlas-access-reason">요청 사유</label>
                <span className="atlas-reason-presets" role="group" aria-label="빠른 입력 문구">
                  {REASON_PRESETS.map(preset => (
                    <button
                      key={preset}
                      type="button"
                      className={`atlas-preset-chip${cleanedReason === preset ? ' is-selected' : ''}`}
                      disabled={busy}
                      onClick={() => { setReason(preset); resetIds() }}
                    >
                      {preset}
                    </button>
                  ))}
                </span>
              </div>
              <textarea
                id="atlas-access-reason"
                aria-label="요청 사유"
                autoFocus={isSingleFocus && !expandedBatch}
                required
                rows={3}
                maxLength={1000}
                disabled={busy}
                value={reason}
                onChange={event => { setReason(event.target.value); resetIds() }}
                placeholder="담당 업무와 필요한 권한 사유를 간단히 적어 주세요."
              />
            </div>

            {partialNotice && <p className="atlas-message" role="status">{partialNotice}</p>}
            {error && <p className="atlas-message error" role="alert">{error}</p>}

            <div className="atlas-actions">
              <button type="button" className="atlas-button secondary" disabled={busy} onClick={onClose}>
                취소
              </button>
              <button
                type="submit"
                className="atlas-button"
                disabled={busy || !selectedIds.length || !cleanedReason}
              >
                {busy
                  ? '신청 중…'
                  : selectedIds.length > 1
                    ? `${selectedIds.length}개 프로젝트 권한 신청`
                    : '권한 신청 보내기'}
                <ArrowRight size={15} />
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function MyAccessDialog({
  initialTab = 'grants',
  reviewer,
  userId,
  isAdmin,
  demo,
  projects,
  myAccess,
  accessState,
  loading,
  onRefresh,
  onSelectProject,
  onRequestProject,
  onRequestBatch,
  onOpenAdmin,
  onClose,
}: {
  initialTab?: 'grants' | 'requests'
  reviewer: string
  userId: string
  isAdmin: boolean
  demo: boolean
  projects: AtlasProject[]
  myAccess: MyAccess | null
  accessState: ReturnType<typeof buildProjectAccessState>
  loading: boolean
  onRefresh: () => Promise<void>
  onSelectProject: (projectId: string) => void
  onRequestProject: (projectId: string) => void
  onRequestBatch: () => void
  onOpenAdmin: () => void
  onClose: () => void
}) {
  const [tab, setTab] = useState<'grants' | 'requests'>(initialTab)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState('')

  const projectMap = useMemo(() => new Map(projects.map(p => [p.id, p])), [projects])

  const grantedProjects = useMemo(() => {
    const rows: { id: string; name: string; description?: string; process?: string | null; blockCount?: number; role: 'MEMBER' | 'TOP' | 'OWNER' }[] = []
    const seen = new Set<string>()
    for (const grant of myAccess?.grants || []) {
      seen.add(grant.project_id)
      const proj = projectMap.get(grant.project_id)
      rows.push({
        id: grant.project_id,
        name: proj?.name || '프로젝트 정보 없음',
        description: proj?.description,
        process: proj?.process,
        blockCount: proj?.blocks.length,
        role: grant.role,
      })
    }
    for (const project of projects) {
      if (project.can_write && !seen.has(project.id)) {
        rows.push({
          id: project.id,
          name: project.name,
          description: project.description,
          process: project.process,
          blockCount: project.blocks.length,
          role: 'MEMBER',
        })
      }
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name, 'ko'))
  }, [myAccess?.grants, projects, projectMap])

  const orderedRequests = useMemo(() => {
    return [...accessState.sortedRequests].sort((a, b) => {
      if (a.status === 'PENDING' && b.status !== 'PENDING') return -1
      if (b.status === 'PENDING' && a.status !== 'PENDING') return 1
      return compareRequestsNewest(a, b)
    })
  }, [accessState.sortedRequests])

  async function handleRefresh() {
    setRefreshing(true)
    setRefreshError('')
    try {
      await onRefresh()
    } catch (cause) {
      setRefreshError(accessError(cause))
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="atlas-modal atlas-access-modal is-wide">
        <DialogHeader>
          <div className="atlas-access-dialog-head">
            <div>
              <DialogTitle>내 권한 · 신청 현황</DialogTitle>
              <DialogDescription>
                <strong>{reviewer}</strong>{userId && <> <code>{userId}</code></>} · {demo ? '합성 데모 계정' : isAdmin ? '서비스 관리자' : 'SSO 계정'}
              </DialogDescription>
            </div>
            <button
              type="button"
              className="atlas-button secondary"
              disabled={refreshing || loading}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw size={14} className={refreshing ? 'spin' : undefined} />새로고침
            </button>
          </div>
        </DialogHeader>

        <div className="atlas-perm-scope-note">
          <ShieldCheck size={16} aria-hidden="true" />
          <div>
            <strong>기본 조회 권한: 전체 등록 프로젝트</strong>
            <small>승인된 프로젝트 멤버 권한이 있으면 로그 판정·분류 수정·PoR 지정 등을 수행할 수 있습니다.</small>
          </div>
        </div>

        {refreshError && <p className="atlas-message error" role="alert">{refreshError}</p>}

        <div className="atlas-access-tabs" role="tablist" aria-label="내 권한 보기">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'grants'}
            className={tab === 'grants' ? 'is-active' : undefined}
            onClick={() => setTab('grants')}
          >
            <ShieldCheck size={14} aria-hidden="true" />
            승인된 권한 <span>{grantedProjects.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'requests'}
            className={tab === 'requests' ? 'is-active' : undefined}
            onClick={() => setTab('requests')}
          >
            <Clock3 size={14} aria-hidden="true" />
            신청 이력 <span>{orderedRequests.length}</span>
            {accessState.counts.totalPendingRequests > 0 && (
              <em className="atlas-tab-pending-dot" aria-label={`승인 대기 ${accessState.counts.totalPendingRequests}건`}>
                대기 {accessState.counts.totalPendingRequests}
              </em>
            )}
          </button>
        </div>

        {tab === 'grants' ? (
          grantedProjects.length > 0 ? (
            <ul className="atlas-access-list" aria-label="승인된 프로젝트 수정 권한">
              {grantedProjects.map(item => {
                const existsInCatalog = projectMap.has(item.id)
                return (
                  <li key={item.id}>
                    <div className="atlas-access-list-copy">
                      <div className="atlas-access-list-title">
                        <strong>{item.name}</strong>
                        <span className="atlas-access-pill is-member"><Check size={11} />수정 가능</span>
                      </div>
                      <small>
                        {roleLabel(item.role)}
                        {item.process ? ` · 공정 ${item.process}` : ''}
                        {item.blockCount !== undefined ? ` · 블록 ${item.blockCount}개` : ''}
                      </small>
                    </div>
                    {existsInCatalog && (
                      <button
                        type="button"
                        className="atlas-button secondary"
                        onClick={() => { onSelectProject(item.id); onClose() }}
                      >
                        선택 <ArrowRight size={14} />
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          ) : (
            <div className="atlas-access-empty">
              <FolderKanban size={26} />
              <h3>아직 승인된 프로젝트 권한이 없습니다</h3>
              <p>담당 프로젝트의 멤버 권한을 신청하고 승인받으면 설계 자료를 조회·검토할 수 있습니다.</p>
              {accessState.counts.requestable > 0 && (
                <button type="button" className="atlas-button" onClick={onRequestBatch}>
                  <KeyRound size={15} />권한 신청하기
                </button>
              )}
            </div>
          )
        ) : orderedRequests.length > 0 ? (
          <ul className="atlas-access-list is-history" aria-label="권한 신청 이력">
            {orderedRequests.map(req => {
              const proj = projectMap.get(req.project_id)
              const entry = accessState.byProjectId.get(req.project_id)
              const canRetry = req.status === 'REJECTED' && entry && entry.status === 'rejected'
              const statusClass = req.status === 'PENDING' ? 'is-pending' : req.status === 'APPROVED' ? 'is-member' : 'is-rejected'
              return (
                <li key={req.request_id}>
                  <div className="atlas-access-list-copy">
                    <div className="atlas-access-list-title">
                      <strong>{proj?.name || '프로젝트 정보 없음'}</strong>
                      <span className={`atlas-access-pill ${statusClass}`}>{requestStatus[req.status]}</span>
                      {req.created_at && <time>{formatAccessTime(req.created_at)}</time>}
                    </div>
                    <p className="atlas-history-reason">{req.reason}</p>
                    {req.decision_reason && (
                      <p className="atlas-decision-callout">
                        <strong>관리자 답변:</strong> {req.decision_reason}
                      </p>
                    )}
                  </div>
                  {canRetry && (
                    <button
                      type="button"
                      className="atlas-button secondary"
                      onClick={() => onRequestProject(req.project_id)}
                    >
                      다시 신청
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        ) : (
          <div className="atlas-access-empty">
            <Clock3 size={25} />
            <h3>보낸 권한 신청이 없습니다</h3>
            <p>수정이 필요한 프로젝트가 있다면 바로 멤버 권한을 신청할 수 있습니다.</p>
            {accessState.counts.requestable > 0 && (
              <button type="button" className="atlas-button" onClick={onRequestBatch}>
                <KeyRound size={15} />권한 신청하기
              </button>
            )}
          </div>
        )}

        <div className="atlas-access-dialog-footer">
          <div className="atlas-actions">
            {isAdmin && !demo && (
              <button type="button" className="atlas-button secondary" onClick={() => { onClose(); onOpenAdmin() }}>
                <Settings2 size={14} />서비스 · 권한 관리
              </button>
            )}
          </div>
          <div className="atlas-actions">
            {accessState.counts.requestable > 0 && (
              <button type="button" className="atlas-button" onClick={onRequestBatch}>
                <KeyRound size={14} />새 권한 신청
              </button>
            )}
            <button type="button" className="atlas-button secondary" onClick={onClose}>
              닫기
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
