// Synthetic, per-page memory adapter for the same UI used by /workspace.
// No fetch, browser storage, server credentials, or model calls belong here.
import { WorkspaceError } from '@/features/workspace/workspaceApi'
import { workspaceDemoUsers as users } from './workspaceDemoAccounts'
import { makeWorkspaceDemoCatalog } from './workspaceDemoCatalog'
import { handleDemoCircuitRequest } from './workspaceDemoCircuit'
import type { DemoBlock, DemoProject, DemoVersion } from './workspaceDemoCatalog'
import type {
  ClusterBrief, ClusterEvent, GroupBrief, GroupOutcome, GroupRationale, Judgment, PipelineGroup, PipelineTask, ReviewState,
  RationaleContent, ReviewCase, ReviewException, ReviewProposal, WorkspaceEvent, WorkspacePor, WorkspaceRecord,
  WorkspaceReport, WorkspaceSession, WorkspaceUser, WorkspaceVersion, WorkbenchView,
} from '@/features/workspace/workspaceApi'

type Snapshot = { event: ClusterEvent; rationales: Record<string, GroupRationale> }
type DemoReport = {
  report: WorkspaceReport; version: WorkspaceVersion; records: WorkspaceRecord[]; sha: string;
  snapshots: Snapshot[]; reviews: Record<string, ReviewCase[]>; proposals: Record<string, ReviewProposal>; task: PipelineTask | null;
}
type Command = {
  username?: string; version_id?: string; expected_revision?: number; expected_cluster_revision?: number;
  request_id?: string; action?: string; reason?: string; identity_fields?: string[]; reusable?: boolean;
  compatible_versions?: boolean; criteria?: string; content?: RationaleContent; reviewed?: boolean;
  conclusion?: Judgment; conditions?: Record<string, string>; proposal_id?: string;
  exception?: ReviewException | null;
  task_id?: string; expected_chunk?: number;
  group_ids?: string[]; overwrite_existing?: boolean; register_evidence?: boolean;
  source_group_id?: string; search?: string; code?: string; mode?: string; severity?: string;
  hierarchy_prefix?: string; pattern_key?: string; new_group_id?: string; label?: string; destination_id?: string;
  operation?: { kind: string; destination_id?: string; new_group_id?: string; label?: string; record_ids?: string[]; group_ids?: string[] };
}
const copy = <T,>(value: T): T => structuredClone(value)
const now = () => new Date().toISOString()
function reject(code: string): never { throw new WorkspaceError(code) }
const emptyPor = (): WorkspacePor => ({ revision: 0, version: null, assigned_by: null, assigned_at: null })
const count = (items: string[]) => items.reduce<Record<string, number>>((result, value) => { result[value] = (result[value] || 0) + 1; return result }, {})
const rationaleCounts = (rows: Record<string, GroupRationale>) => ({ MISSING: 0, DRAFT: 0, CONFIRMED: 0, STALE: 0, ...count(Object.values(rows).map(row => row.status)) })
async function hash(value: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function makeWorkspaceDemo() {
  let user = users[3]
  const passExampleId = 'demo-atlas-cpu-net2-post-gca-004'
  const projects: DemoProject[] = ['Atlas', 'Boreal', 'Cygnus'].map((name, index) => ({
    id: `demo-${name.toLowerCase()}`, name, description: `${name} 합성 검사 프로젝트`,
    status: name === 'Cygnus' ? 'completed' : 'active', tops: [users[index]], area_id: crypto.randomUUID(),
  }))
  const owners = [[3, 4, 5], [6, 7, 8], [9, 3, 4]]
  const blocks: DemoBlock[] = projects.flatMap((project, projectIndex) => ['CPU', 'GPU', 'DDR'].map((name, index) => {
    const id = `${project.id}-${name.toLowerCase()}`
    const versions: DemoVersion[] = [2, 1].flatMap(sequence => (['POST', 'PRE'] as const).map(layout => ({
      id: `${id}-net${sequence}-${layout.toLowerCase()}`, project_id: project.id, block_id: id,
      net_ver: `NET_00${sequence}`, revision: `REV00${sequence}-${name.toLowerCase()}${layout === 'POST' ? '-BE' : ''}`,
      layout, eco_num: layout === 'POST' ? 'chip_finish' : 'eco00', source_pre_id: layout === 'POST' ? `${id}-net${sequence}-pre` : null,
      ecos: layout === 'POST' ? ['chip_finish', 'eco01'] : ['eco00'],
      source_namespace: 'synthetic_workspace_demo_v1',
      // Layout-specific numerical ancestry is independent of the POST → PRE source link.
      previous_version_id: sequence === 2 ? `${id}-net1-${layout.toLowerCase()}` : null,
      area_id: crypto.randomUUID(),
    })))
    const por: WorkspacePor = project.status === 'completed'
      ? { revision: 1, version: versions[0], assigned_by: users[owners[projectIndex][index]], assigned_at: '2026-11-20T09:00:00Z' }
      : emptyPor()
    return { id, project_id: project.id, name, owner: users[owners[projectIndex][index]], versions, por, events: [], area_id: crypto.randomUUID() }
  }))
  const seededVersionIds = new Set(blocks.flatMap(block => block.versions.map(version => version.id)))
  const reports = new Map<string, DemoReport>()
  const receipts = new Map<string, { command: string; value: unknown }>()
  const catalog = makeWorkspaceDemoCatalog({ projects, blocks, user: () => user,
    reports: (block, version) => version.ecos.flatMap(eco => versionReports(block, version, eco)).map(state => reportView(state)) })
  const canWrite = (block: DemoBlock) => catalog.canAccess(block.project_id)
  const canRead = (_block: DemoBlock) => true
  const session = (): WorkspaceSession => ({ user, csrf: 'memory-demo', expires_at: '2099-01-01T00:00:00Z', environment: 'MEMORY_DEMO' })

  function scopedBlock(id: string) {
    const block = blocks.find(block => block.id === id)
    return block && canRead(block) ? block : reject('NOT_FOUND')
  }
  function checkRevision(expected: number | undefined, actual: number) { if (expected !== actual) reject('REVISION_CONFLICT') }
  function page<T>(items: T[], params: URLSearchParams, defaultLimit = 25) {
    const offset = Math.max(0, Number(params.get('offset')) || 0)
    const limit = Math.min(50, Math.max(1, Number(params.get('limit')) || defaultLimit))
    return { items: items.slice(offset, offset + limit), total: items.length, offset, limit }
  }
  function current(state: DemoReport) { return state.snapshots.at(-1) }
  function selectedSnapshot(state: DemoReport, params: URLSearchParams) {
    if (!params.has('event_id')) return current(state)
    return state.snapshots.find(snapshot => snapshot.event.id === params.get('event_id')) || reject('NOT_FOUND')
  }
  function groupStatus(state: DemoReport, groupId: string, revision: number) {
    const review = state.reviews[groupId]?.[0]
    return !review ? 'PENDING' : review.cluster_revision !== revision ? 'STALE' : review.conclusion
  }
  function removedGroups(state: DemoReport) {
    const active = new Set(current(state)?.event.groups.map(group => group.id))
    return Object.entries(state.reviews).filter(([id, history]) => id !== 'report' && history.length && !active.has(id))
      .map(([id, history]) => ({ id, label: history[0].group_snapshot?.label || id, conclusion: history[0].conclusion }))
  }
  function summary(state: DemoReport) {
    const snapshot = current(state)
    const groups = snapshot?.event.groups || []
    const counts = { PASS: 0, FAIL: 0, DEFER: 0, STALE: 0, PENDING: 0, ...count(groups.map(group => groupStatus(state, group.id, snapshot!.event.revision))) }
    const reviewed = snapshot?.event.confirmed ? counts.PASS + counts.FAIL : 0
    return { confirmed: !!snapshot?.event.confirmed, total: groups.length, reviewed, pending: groups.length - reviewed,
      complete: !!snapshot?.event.confirmed && !!groups.length && reviewed === groups.length,
      rationale_counts: snapshot ? rationaleCounts(snapshot.rationales) : rationaleCounts({}), counts }
  }
  // Mirrors oa/sanity_workspace.py:review_state and the pipeline summary outcome.
  function outcome(state: DemoReport): GroupOutcome {
    const progress = summary(state)
    return progress.confirmed ? { PASS: progress.counts.PASS, FAIL: progress.counts.FAIL, DEFER: progress.counts.DEFER } : { PASS: 0, FAIL: 0, DEFER: 0 }
  }
  function reviewState(state: DemoReport): ReviewState {
    const progress = summary(state), report = state.report
    if (current(state)) return !progress.confirmed ? 'GROUPING' : progress.counts.STALE ? 'STALE' : progress.complete ? 'COMPLETE' : 'JUDGING'
    if (report.parse_status === 'MISSING') return 'NOT_RECEIVED'
    if (!report.record_count) return 'NO_LOGS'
    return report.analysis_ready && report.parse_status === 'COMPLETE' ? 'NOT_STARTED' : 'BLOCKED'
  }
  function brief(snapshot: Snapshot): ClusterBrief {
    const { groups, ...event } = snapshot.event
    return { ...event, group_count: groups.length, record_count: groups.reduce((total, group) => total + group.record_ids.length, 0), rationale_counts: rationaleCounts(snapshot.rationales) }
  }
  function reportView(state: DemoReport, detail = false): WorkspaceReport {
    const snapshot = current(state), progress = summary(state), review = state.reviews.report?.[0]
    return { ...state.report, ...(detail ? { raw_report: state.records.length ? state.records.map(record => record.raw).join('\n') : null, records: state.records } : {}),
      human_review: review ? { conclusion: review.conclusion, actor: review.actor, at: review.at, revision: review.revision, reusable: review.reusable } : null,
      group_review_summary: snapshot ? { cluster_revision: snapshot.event.revision, confirmed: progress.confirmed, total: progress.total, reviewed: progress.reviewed, stale: progress.counts.STALE,
        groups: Object.fromEntries(snapshot.event.groups.map(group => [group.id, { conclusion: state.reviews[group.id]?.[0]?.conclusion || null, stale: groupStatus(state, group.id, snapshot.event.revision) === 'STALE', revision: state.reviews[group.id]?.length || 0 }])), removed: removedGroups(state), outcome: outcome(state) } : null,
      review_state: reviewState(state) }
  }
  function workbench(state: DemoReport, block: DemoBlock): WorkbenchView {
    const snapshot = current(state)
    return { report: reportView(state), version: state.version, current: snapshot ? brief(snapshot) : null,
      revision: snapshot?.event.revision || 0, ready: state.report.analysis_ready, can_edit: canWrite(block), stale: false,
      task: state.task, record_count: state.records.length, raw_line_count: state.records.length, source_sha256: state.sha,
      case_count: 0, reusable_count: 0, removed_count: removedGroups(state).length, corporate_ai_connected: false, summary: summary(state) }
  }
  async function commit(state: DemoReport, action: ClusterEvent['action'], groups: PipelineGroup[], rationales: Record<string, GroupRationale>, command: Command = {}) {
    const previous = current(state)
    const event: ClusterEvent = { id: `demo-cluster-${crypto.randomUUID()}`, report_id: state.report.id, revision: (previous?.event.revision || 0) + 1,
      action, confirmed: action === 'CONFIRM', reusable: command.reusable ?? previous?.event.reusable ?? false,
      compatible_versions: command.compatible_versions ?? previous?.event.compatible_versions ?? false,
      criteria: command.criteria ?? previous?.event.criteria ?? '', reason: command.reason || '합성 로그를 사용하는 메모리 데모입니다.',
      identity_fields: command.identity_fields || previous?.event.identity_fields || ['object', 'check_point', 'mode'], groups: copy(groups), at: now(), actor: copy(user),
      references: [], advisor: 'MEMORY_DEMO', model_called: false }
    const bound = copy(rationales)
    for (const group of groups) {
      const row = bound[group.id]
      if (!row) continue
      if (action === 'CONFIRM') { row.status = 'CONFIRMED'; row.reviewed_by = copy(user); row.reviewed_at = event.at }
      row.binding = { source_sha256: state.sha, cluster_event_id: event.id, cluster_revision: event.revision, group_id: group.id, label: group.label, membership_sha256: await hash([...group.record_ids].sort().join('\n')) }
    }
    state.snapshots.push({ event, rationales: bound })
    for (const proposal of Object.values(state.proposals)) proposal.stale = true
    return brief(current(state)!)
  }
  async function draft(state: DemoReport, fields = ['object', 'check_point', 'mode']) {
    const buckets = new Map<string, WorkspaceRecord[]>()
    for (const record of state.records) {
      const key = JSON.stringify(fields.map(field => record.fields[field] ?? null))
      buckets.set(key, [...(buckets.get(key) || []), record])
    }
    const groups: PipelineGroup[] = [], rationales: Record<string, GroupRationale> = {}
    for (const records of buckets.values()) {
      const group = { id: `demo-group-${groups.length + 1}`, label: `${records[0].fields.object} · ${records[0].fields.mode}`, record_ids: records.map(record => record.id) }
      groups.push(group)
      rationales[group.id] = { content: { reason: `${fields.join(', ')} 값이 같은 합성 로그를 묶었습니다. 원문과 그룹 구성을 확인한 뒤 분류를 확정하세요.`, evidence_ids: group.record_ids.slice(0, 2), reference_groups: [] },
        source: 'MEMORY_DEMO', status: 'DRAFT', binding: { source_sha256: state.sha, cluster_event_id: '', cluster_revision: 0, group_id: group.id, label: group.label, membership_sha256: '' },
        reviewed_by: null, reviewed_at: null, change_reason: '데모 분류 초안', previous_event_id: null }
    }
    await commit(state, 'PROPOSE', groups, rationales, { identity_fields: fields })
  }
  function versionReports(block: DemoBlock, version: WorkspaceVersion, eco: string | null) {
    if (!seededVersionIds.has(version.id) || version.layout === 'PRE' || eco !== 'chip_finish') return []
    const families = [
      { family: 'GCA', item: 'gca_constraints', count: version.net_ver === 'NET_002' ? 28 : 4, rules: ['CLK_0003', 'CAS_0003', 'CLK_0026'], points: ['clock_in', 'async_path', 'test_enable'] },
      { family: 'VCLP', item: 'vclp_low_power', count: 5, rules: ['ISO_CONTROL', 'LS_MISSING', 'RET_CONTROL'], points: ['isolation_en', 'level_shift', 'retention_en'] },
      { family: 'SPYGLASS', item: 'spyglass_lint', count: 5, rules: ['W164', 'W287a', 'W415'], points: ['reset_n', 'bus_width', 'driver'] },
    ]
    return families.flatMap(config => Array.from({ length: config.count }, (_, index) => {
      const id = `${version.id}-${config.family.toLowerCase()}-${String(index + 1).padStart(3, '0')}`
      if (!reports.has(id)) {
        const passExample = id === passExampleId
        const missing = index === config.count - 1, partial = index === 2
        let status = 'FAIL'
        if (missing || partial) status = 'UNKNOWN'
        else if (index % 4 === 3) status = 'PASS'
        const rule = config.rules[index % config.rules.length]
        const records: WorkspaceRecord[] = missing ? [] : Array.from({ length: 18 + index % 5 * 3 }, (_, number) => {
          const group = number % 3, object = `top/${block.name.toLowerCase()}/${['core', 'io', 'test'][group]}`, mode = group === 2 ? 'TEST' : 'FUNCTIONAL'
          const raw = `[SYNTHETIC DEMO] ${rule} object=${object} check_point=${config.points[group]} mode=${mode} instance=u_${String(number + 1).padStart(3, '0')} result=${status}${passExample ? ' clock=core_div2 master_clock=core_clk master_reaches_source=yes check_complete=yes' : ''}`
          return { id: `${id}-log-${number + 1}`, check_status: status, fields: { rule, code: rule, object, check_point: config.points[group], mode, message: `${rule} · ${object}의 ${config.points[group]} 조건을 확인하세요.`, severity: status === 'PASS' ? 'INFO' : 'WARNING',
            ...(passExample ? { clock: 'core_div2', master_clock: 'core_clk', master_reaches_source: 'yes', check_complete: 'yes' } : {}) },
            raw, line_start: number + 1, line_end: number + 1, reasons: partial ? ['SYNTHETIC_PARTIAL_INPUT'] : [] }
        })
        reports.set(id, { report: { id, project_id: block.project_id, block_id: block.id, version_id: version.id, eco, item_id: config.item, family: config.family,
          rule, check_status: status, parse_status: missing ? 'MISSING' : partial ? 'PARTIAL' : 'COMPLETE', parser: 'synthetic_workspace_demo_v1', record_count: records.length,
          blockers: missing ? ['REPORT_NOT_RECEIVED'] : partial ? ['SYNTHETIC_PARTIAL_INPUT'] : [], analysis_ready: !missing && !partial },
          records, version, sha: '', snapshots: [], reviews: {}, proposals: {}, task: null })
      }
      return reports.get(id)!
    }))
  }

  async function dispatch(path: string, body?: unknown): Promise<unknown> {
    const url = new URL(path, 'http://memory.demo'), params = url.searchParams, command = (body || {}) as Command
    if (url.pathname.startsWith('/atlas/')) return catalog.request(url, body)
    if (url.pathname === '/session') return session()
    if (url.pathname === '/demo/account' && body) { user = users.find(user => user.username === command.username) || reject('NOT_FOUND'); return session() }
    if (url.pathname === '/overview') return { user, data_origin: 'SYNTHETIC_MEMORY_DEMO', projects: projects.map(project => ({ ...project, blocks: blocks.filter(block => block.project_id === project.id && canRead(block)).map(block => {
      const version = block.por.version || block.versions[0] || null, rows = version ? versionReports(block, version, version.ecos[0]) : []
      return { id: block.id, project_id: block.project_id, name: block.name, owners: [block.owner], can_assign_por: canWrite(block), por: block.por, report_version: version, total: rows.length, counts: count(rows.map(row => row.report.check_status)) }
    }) })).filter(project => project.blocks.length) }
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] !== 'blocks') reject('NOT_FOUND')
    const block = scopedBlock(parts[1])
    if (body && !canWrite(block)) reject('FORBIDDEN')
    if (parts[2] === 'history') return { items: block.events }
    if (parts[2] === 'por' && body) {
      checkRevision(command.expected_revision, block.por.revision)
      const version = block.versions.find(version => version.id === command.version_id) || reject('NOT_FOUND')
      if (!command.reason?.trim()) reject('INVALID_REQUEST')
      if (block.por.version?.id === version.id) reject('POR_UNCHANGED')
      const event = { id: `demo-por-${crypto.randomUUID()}`, previous_version_id: block.por.version?.id || null, version, actor: copy(user), reason: command.reason, at: now(), revision: block.por.revision + 1 }
      block.events.unshift(event); block.por = { revision: event.revision, version, assigned_by: copy(user), assigned_at: event.at }
      return block.por
    }
    if (parts[2] !== 'versions') reject('NOT_FOUND')
    if (parts.length === 3) return { items: block.versions, por: block.por, can_assign_por: canWrite(block) }
    const version = block.versions.find(version => version.id === parts[3]) || reject('NOT_FOUND')
    if (parts[4] !== 'reports') reject('NOT_FOUND')
    const rows = versionReports(block, version, params.get('eco') || version.ecos[0])
    if (parts.length === 5) {
      const groups = [...new Set(rows.map(row => row.report.item_id!))].map(item_id => {
        const items = rows.filter(row => row.report.item_id === item_id)
        const totals: GroupOutcome = { PASS: 0, FAIL: 0, DEFER: 0 }
        let record_count = 0
        for (const row of items) {
          record_count += row.report.record_count || 0
          const value = outcome(row)
          for (const key of ['PASS', 'FAIL', 'DEFER'] as const) totals[key] += value[key]
        }
        return { item_id, total: items.length, record_count, counts: count(items.map(row => row.report.check_status)), parse_counts: count(items.map(row => row.report.parse_status)), families: [...new Set(items.map(row => row.report.family))],
          state_counts: count(items.map(reviewState)), outcome: totals }
      })
      const items = rows.filter(({ report }) => (!params.has('item_id') || report.item_id === params.get('item_id')) && (!params.get('family') || report.family === params.get('family'))
        && (!params.get('status') || (params.get('status') === 'MISSING' ? report.parse_status === 'MISSING' : report.check_status === params.get('status')))
        && `${report.id} ${report.rule} ${report.item_id || ''} ${report.family || ''}`.toLowerCase().includes((params.get('search') || '').toLowerCase())).map(row => reportView(row))
      return { ...page(items, params), counts: count(rows.map(row => row.report.check_status)), groups, version }
    }
    const state = rows.find(row => row.report.id === parts[5]) || reject('NOT_FOUND')
    if (!state.sha) state.sha = await hash(state.records.map(record => record.raw).join('\n'))
    if (parts.length === 6) return reportView(state, true)
    const snapshot = current(state), revision = snapshot?.event.revision || 0
    if (parts[6] === 'circuit' && parts[7]) {
      const result = handleDemoCircuitRequest(parts[7], params, body)
      if (result !== null) return result
      reject('NOT_FOUND')
    }
    if (parts[6] === 'workbench') return workbench(state, block)
    if (parts[6] === 'review' || parts[6] === 'review-proposals' || parts[6] === 'groups' && ['review', 'review-proposals'].includes(parts[8])) {
      const activeGroup = parts[6] === 'groups' ? snapshot?.event.groups.find(group => group.id === parts[7]) : null
      const group = parts[6] === 'groups' ? activeGroup || state.reviews[parts[7]]?.[0]?.group_snapshot || reject('NOT_FOUND') : null
      const key = group?.id || 'report', history = state.reviews[key] || [], latest = history[0] || null
      const stale = !!group && !!latest && latest.cluster_revision !== revision
      const canReview = canWrite(block) && (!group || !!snapshot?.event.confirmed && !!activeGroup)
      const facts = Object.fromEntries(Object.entries((group ? state.records.find(record => record.id === group.record_ids?.[0]) : state.records[0])?.fields || {}).filter(([key]) => ['rule', 'mode', 'object', 'check_point', 'severity', 'code'].includes(key)).map(([key, value]) => [key, String(value)]))
      if (!body) return { current: latest, current_stale: stale, revision: history.length, history, facts, ready: state.report.analysis_ready, can_review: canReview,
        cases: [], case_count: 0, reusable_count: 0, cases_displayed: 0, proposal: state.proposals[key] || null, corporate_ai_connected: false,
        blocked_reason: group && !snapshot?.event.confirmed ? 'CLUSTER_NOT_CONFIRMED' : null }
      if (!canReview) reject(group ? 'CLUSTER_NOT_CONFIRMED' : 'FORBIDDEN')
      checkRevision(command.expected_revision, history.length)
      if (group) checkRevision(command.expected_cluster_revision, revision)
      if (parts.at(-1) === 'review-proposals') {
        state.proposals[key] = { id: `demo-proposal-${crypto.randomUUID()}`, conclusion: 'DEFER', reason: '데모에서는 AI를 호출하지 않습니다. 원문을 확인하고 직접 판정해 주세요.', references: [], advisor: 'MEMORY_DEMO', model_called: false, at: now() }
        return state.proposals[key]
      }
      if (!command.reason?.trim() || !['PASS', 'FAIL', 'DEFER'].includes(command.conclusion || '')) reject('INVALID_REQUEST')
      if (command.proposal_id && (!state.proposals[key] || state.proposals[key].id !== command.proposal_id || state.proposals[key].stale)) reject('PROPOSAL_STALE')
      if (!state.report.analysis_ready && command.conclusion !== 'DEFER') reject('REVIEW_BLOCKED')
      if (command.reusable && (!command.criteria?.trim() || command.conclusion === 'DEFER')) reject('INVALID_CRITERIA')
      let exception: ReviewException | null = null
      if (command.exception != null) {
        const value = command.exception
        if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3 || command.conclusion === 'DEFER' || command.reusable
          || typeof value.rule !== 'string' || !value.rule.trim() || value.rule.length > 500
          || typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 2000
          || typeof value.conditions !== 'string' || !value.conditions.trim() || value.conditions.length > 2000) reject('INVALID_EXCEPTION')
        exception = { rule: value.rule.trim(), reason: value.reason.trim(), conditions: value.conditions.trim() }
      }
      const event: ReviewCase = { id: `demo-review-${crypto.randomUUID()}`, report_id: state.report.id, version_id: version.id, conclusion: command.conclusion!, reason: command.reason,
        criteria: command.criteria || '', conditions: command.conditions || {}, reusable: !!command.reusable, compatible_versions: !!command.compatible_versions,
        exception,
        revision: history.length + 1, actor: copy(user), at: now(), source_sha256: state.sha, source_version: version,
        proposal_id: command.proposal_id || null, proposal_conclusion: command.proposal_id ? state.proposals[key]?.conclusion || null : null, proposal_agreed: command.proposal_id ? state.proposals[key]?.conclusion === command.conclusion : null,
        ...(group ? { group_id: group.id, cluster_revision: revision, group_snapshot: copy(group) } : {}) }
      state.reviews[key] = [event, ...history]
      return { event }
    }
    if (parts[6] === 'groups' && parts[7] === 'review' && parts[8] === 'bulk-save' && body) {
      if (!snapshot?.event.confirmed) reject('CLUSTER_NOT_CONFIRMED')
      checkRevision(command.expected_cluster_revision, revision)
      if (!command.reason?.trim() || !['PASS', 'FAIL', 'DEFER'].includes(command.conclusion || '')) reject('INVALID_REQUEST')
      const saved: { group_id: string; conclusion: Judgment }[] = []
      const skipped: { group_id: string; reason: string }[] = []
      for (const gid of [...new Set(command.group_ids || [])]) {
        const grp = snapshot.event.groups.find(g => g.id === gid)
        if (!grp) { skipped.push({ group_id: gid, reason: 'NOT_FOUND' }); continue }
        const history = state.reviews[gid] || []
        const latest = history[0] || null
        const isDone = !!latest && latest.cluster_revision === revision && (latest.conclusion === 'PASS' || latest.conclusion === 'FAIL')
        if (!command.overwrite_existing && isDone) { skipped.push({ group_id: gid, reason: 'ALREADY_JUDGED' }); continue }
        const event: ReviewCase = {
          id: `demo-review-${crypto.randomUUID()}`, report_id: state.report.id, version_id: version.id,
          conclusion: command.conclusion!, reason: command.reason.trim(), criteria: command.criteria || '',
          conditions: {}, reusable: false, compatible_versions: false, exception: null,
          revision: history.length + 1, actor: copy(user), at: now(), source_sha256: state.sha, source_version: version,
          proposal_id: null, proposal_conclusion: null, proposal_agreed: null,
          group_id: grp.id, cluster_revision: revision, group_snapshot: copy(grp),
        }
        state.reviews[gid] = [event, ...history]
        saved.push({ group_id: gid, conclusion: command.conclusion! })
      }
      return { saved, skipped, saved_count: saved.length, skipped_count: skipped.length }
    }
    if (parts[6] === 'groups' && parts[8] === 'anatomy') {
      const selected = selectedSnapshot(state, params), group = selected?.event.groups.find(group => group.id === parts[7]) || reject('NOT_FOUND')
      const memberSet = new Set(group.record_ids)
      const recs = state.records.filter(r => memberSet.has(r.id))
      const total = recs.length
      const hierPref = (obj: string) => {
        const segs = obj.split('/').filter(Boolean)
        return segs.length > 2 ? segs.slice(0, 2).join('/') : segs[0] || '(root)'
      }
      const normObj = (obj: string) => obj.replace(/\[\d+\]/g, '[<N>]').replace(/\d+/g, '<N>')
      const patMap = new Map<string, { label: string; hier: string; sample: string; count: number; first: WorkspaceRecord }>()
      const hierMap = new Map<string, number>(), codeMap = new Map<string, number>(), modeMap = new Map<string, number>(), sevMap = new Map<string, number>()
      const fieldVals = new Map<string, Map<string, number>>()
      for (const r of recs) {
        const f = r.fields || {}
        const obj = String(f.object ?? f.check_point ?? r.id)
        const code = String(f.code ?? f.check_point ?? state.report.rule ?? '')
        const mode = String(f.mode ?? '')
        const sev = String(f.severity ?? '').toUpperCase()
        const h = hierPref(obj)
        const tpl = normObj(obj)
        const pkey = `${code}|${h}|${tpl}`
        const cur = patMap.get(pkey) || { label: `${code ? `${code} · ` : ''}${tpl}`, hier: h, sample: obj, count: 0, first: r }
        cur.count++; patMap.set(pkey, cur)
        hierMap.set(h, (hierMap.get(h) || 0) + 1)
        if (code) codeMap.set(code, (codeMap.get(code) || 0) + 1)
        if (mode) modeMap.set(mode, (modeMap.get(mode) || 0) + 1)
        if (sev) sevMap.set(sev, (sevMap.get(sev) || 0) + 1)
        for (const [k, v] of Object.entries(f)) {
          if (k === 'message' || v == null) continue
          const m = fieldVals.get(k) || new Map<string, number>()
          const sv = String(v); m.set(sv, (m.get(sv) || 0) + 1); fieldVals.set(k, m)
        }
      }
      const rankedPats = [...patMap.entries()].sort((a, b) => b[1].count - a[1].count)
      const dom = rankedPats[0]
      const homogeneity_pct = total && dom ? Math.round((dom[1].count / total) * 100) : 100
      const fixed_fields: { key: string; value: string }[] = []
      const varying_fields: { key: string; distinct_count: number; samples: string[] }[] = []
      for (const [k, m] of fieldVals.entries()) {
        if (m.size === 1) {
          const [val, cnt] = [...m.entries()][0]
          if (cnt === total) { fixed_fields.push({ key: k, value: val }); continue }
        }
        varying_fields.push({ key: k, distinct_count: m.size, samples: [...m.keys()].slice(0, 4) })
      }
      const toFacets = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([value, cnt]) => ({ value, count: cnt, pct: total ? Math.round((cnt / total) * 100) : 0 }))
      const makeSample = (role: string, r: WorkspaceRecord) => ({
        role, id: r.id, target: String(r.fields.object ?? r.fields.check_point ?? r.id),
        code: String(r.fields.code ?? state.report.rule ?? ''), mode: String(r.fields.mode ?? ''),
        line_start: r.line_start, line_end: r.line_end, preview: String(r.fields.message || r.raw.split('\n')[0] || r.id), raw: r.raw,
      })
      const outlier_samples = []
      if (dom) outlier_samples.push(makeSample('대표 (최빈 패턴)', dom[1].first))
      if (rankedPats.length > 1) outlier_samples.push(makeSample('이상치 (비주류 패턴)', rankedPats[rankedPats.length - 1][1].first))
      const longest = [...recs].sort((a, b) => b.raw.length - a.raw.length)[0]
      if (longest && !outlier_samples.some(s => s.id === longest.id)) outlier_samples.push(makeSample('경계 (최장 원문)', longest))
      return {
        group_id: group.id, label: group.label, cluster_revision: selected!.event.revision, record_count: total,
        homogeneity_pct, pattern_count: rankedPats.length,
        dominant_template: dom ? { key: dom[0], rule_code: String(dom[1].first.fields.code ?? state.report.rule ?? ''), hierarchy_prefix: dom[1].hier, object_template: normObj(dom[1].sample), message_template: '', sample_object: dom[1].sample, count: dom[1].count, pct: homogeneity_pct } : null,
        fixed_fields, varying_fields,
        facets: {
          hierarchy: toFacets(hierMap), code: toFacets(codeMap), mode: toFacets(modeMap), severity: toFacets(sevMap),
          pattern: rankedPats.slice(0, 8).map(([key, info]) => ({ value: key, label: info.label, hierarchy_prefix: info.hier, sample_object: info.sample, count: info.count, pct: total ? Math.round((info.count / total) * 100) : 0 })),
        },
        outlier_samples,
        preserved_snippets: [],
      }
    }
    if (parts[6] === 'groups' && parts[8] === 'rationale') {
      const selected = selectedSnapshot(state, params), group = selected?.event.groups.find(group => group.id === parts[7]) || reject('NOT_FOUND')
      const row = selected!.rationales[group.id]
      if (!body) return { group_id: group.id, cluster_revision: selected!.event.revision, event_id: selected!.event.id, status: row?.status || 'MISSING', rationale: row?.status === 'MISSING' ? null : row || null,
        samples: state.records.filter(record => row?.content.evidence_ids.includes(record.id)), references: [],
        history: page([...state.snapshots].reverse().filter(entry => entry.rationales[group.id]).map(entry => ({ id: entry.event.id, revision: entry.event.revision, at: entry.event.at, actor: entry.event.actor, rationale: entry.rationales[group.id] })), params, 5) }
      checkRevision(command.expected_revision, revision)
      const next = copy(snapshot!.rationales), content = command.action === 'ACCEPT' ? next[group.id]?.content : command.content
      if (!content?.reason.trim() || !content.evidence_ids.length || content.evidence_ids.length > 20 || content.evidence_ids.some(id => !group.record_ids.includes(id)) || !command.reason?.trim()) reject('INVALID_RATIONALE')
      next[group.id] = { ...next[group.id], content, source: command.action === 'ACCEPT' ? next[group.id].source : 'HUMAN', status: command.action === 'ACCEPT' || command.reviewed ? 'CONFIRMED' : 'DRAFT',
        reviewed_by: command.action === 'ACCEPT' || command.reviewed ? copy(user) : null, reviewed_at: command.action === 'ACCEPT' || command.reviewed ? now() : null,
        change_reason: command.reason, previous_event_id: snapshot!.event.id }
      return commit(state, 'EDIT', snapshot!.event.groups, next, command)
    }
    if (parts[6] !== 'clustering') reject('NOT_FOUND')
    if (parts[7] === 'tasks') {
      if (!body || !state.report.analysis_ready) reject('CLUSTER_BLOCKED')
      if (parts[8] === 'step') {
        const task = state.task || reject('NOT_FOUND')
        if (command.task_id !== task.id || command.expected_chunk !== task.next_chunk) reject('REVISION_CONFLICT')
        if (command.action === 'CANCEL') { task.status = 'CANCELLED'; return task }
        await draft(state, taskFields.get(task.id)); task.status = 'COMPLETED'; task.processed = state.records.length; task.next_chunk = 1; task.chunks[0].status = 'COMPLETED'
        return task
      }
      checkRevision(command.expected_revision, revision)
      const task: PipelineTask = { id: `demo-task-${crypto.randomUUID()}`, status: 'PENDING', record_count: state.records.length, processed: 0, next_chunk: 0, error: null,
        chunks: [{ index: 0, start: 0, stop: state.records.length, record_count: state.records.length, input_sha256: state.sha, status: 'PENDING' }] }
      state.task = task; taskFields.set(task.id, command.identity_fields || ['object', 'check_point', 'mode'])
      return task
    }
    if (parts[7] === 'history') return params.get('removed') === 'true' ? page(removedGroups(state), params) : page([...state.snapshots].reverse().map(brief), params)
    const selected = selectedSnapshot(state, params)
    if (parts[7] === 'groups') {
      const items: GroupBrief[] = (selected?.event.groups || []).map((group, index) => {
        const row = selected!.rationales[group.id]
        const first = state.records.find(record => record.id === group.record_ids[0])
        const fields = first?.fields || {}
        const obj = String(fields.object ?? fields.check_point ?? '')
        const segs = obj.split('/').filter(Boolean)
        const hpref = segs.length > 2 ? segs.slice(0, 2).join('/') : segs[0] || ''
        const prop = state.proposals[group.id]
        return {
          id: group.id, ordinal: index + 1, label: group.label, record_count: group.record_ids.length,
          status: groupStatus(state, group.id, selected!.event.revision), revision: state.reviews[group.id]?.length || 0,
          rule_code: String(fields.code ?? fields.check_point ?? state.report.rule ?? ''),
          hierarchy_prefix: hpref,
          proposal: prop ? { conclusion: prop.conclusion, reason: prop.reason, advisor: prop.advisor, stale: !!prop.stale } : null,
          example: fields,
          rationale: { status: row?.status || 'MISSING', reason: row?.content.reason || '', reason_truncated: false, reason_omitted_chars: 0, source: row?.source || null, evidence_count: row?.content.evidence_ids.length || 0 },
        }
      }).filter(group => `${group.label} ${group.rule_code || ''} ${group.hierarchy_prefix || ''}`.toLowerCase().includes((params.get('search') || '').toLowerCase())
        && (!params.get('status') || (params.get('status') === 'UNREVIEWED' ? !['PASS', 'FAIL'].includes(group.status) : group.status === params.get('status')))
        && (!params.get('rationale_status') || (params.get('rationale_status') === 'UNRESOLVED' ? group.rationale.status !== 'CONFIRMED' : group.rationale.status === params.get('rationale_status'))))
      return page(items, params)
    }
    if (parts[7] === 'records') {
      const group = params.get('group_id') ? selected?.event.groups.find(group => group.id === params.get('group_id')) || reject('NOT_FOUND') : null
      const records = state.records.filter(record => (!group || group.record_ids.includes(record.id)) && record.raw.toLowerCase().includes((params.get('search') || '').toLowerCase()))
      const statuses = group ? state.records.filter(record => group.record_ids.includes(record.id)).map(record => record.check_status) : []
      return { ...page(records.map(record => ({ ...record, raw_display_truncated: false })), params, 50), cluster_revision: selected?.event.revision || 0,
        group: group ? { id: group.id, label: group.label, record_count: group.record_ids.length, check_status: statuses.includes('FAIL') ? 'FAIL' : statuses.includes('UNKNOWN') ? 'UNKNOWN' : 'PASS' } : null }
    }
    if (!body || !snapshot) reject('CLUSTER_NOT_READY')
    checkRevision(command.expected_revision, revision)
    if (parts[7] === 'move-matching') {
      const groups = copy(snapshot.event.groups), rationales = copy(snapshot.rationales)
      const src = command.source_group_id ? groups.find(g => g.id === command.source_group_id) : null
      const allowed = src ? new Set(src.record_ids) : null
      const normObj = (obj: string) => obj.replace(/\[\d+\]/g, '[<N>]').replace(/\d+/g, '<N>')
      const hierPref = (obj: string) => {
        const segs = obj.split('/').filter(Boolean)
        return segs.length > 2 ? segs.slice(0, 2).join('/') : segs[0] || '(root)'
      }
      const matchedIds = state.records.filter(r => {
        if (allowed && !allowed.has(r.id)) return false
        const f = r.fields || {}
        const obj = String(f.object ?? f.check_point ?? r.id)
        const code = String(f.code ?? f.check_point ?? state.report.rule ?? '')
        const mode = String(f.mode ?? '')
        const sev = String(f.severity ?? '').toUpperCase()
        if (command.code && code.toLowerCase() !== command.code.toLowerCase()) return false
        if (command.mode && mode.toLowerCase() !== command.mode.toLowerCase()) return false
        if (command.severity && sev !== command.severity.toUpperCase()) return false
        if (command.hierarchy_prefix && hierPref(obj) !== command.hierarchy_prefix) return false
        if (command.pattern_key && `${code}|${hierPref(obj)}|${normObj(obj)}` !== command.pattern_key) return false
        if (command.search && !`${r.id} ${r.raw} ${JSON.stringify(f)}`.toLowerCase().includes(command.search.toLowerCase())) return false
        return true
      }).map(r => r.id)
      if (!matchedIds.length) reject('INVALID_REQUEST')
      groups.forEach(group => { group.record_ids = group.record_ids.filter(id => !matchedIds.includes(id)) })
      const newId = command.new_group_id || `manual-${crypto.randomUUID()}`
      groups.push({ id: newId, label: (command.label || '필터 분리').trim(), record_ids: matchedIds })
      const remaining = groups.filter(g => g.record_ids.length)
      for (const group of remaining) {
        const before = snapshot.event.groups.find(previous => previous.id === group.id)
        if (rationales[group.id] && JSON.stringify(before) !== JSON.stringify(group)) rationales[group.id].status = 'STALE'
        if (!rationales[group.id]) rationales[group.id] = { content: { reason: '', evidence_ids: [], reference_groups: [] }, source: 'HUMAN', status: 'MISSING', binding: { source_sha256: state.sha, cluster_event_id: '', cluster_revision: revision, group_id: group.id, label: group.label, membership_sha256: '' }, reviewed_by: null, reviewed_at: null, change_reason: command.reason || '', previous_event_id: snapshot.event.id }
      }
      const kept = Object.fromEntries(remaining.map(group => [group.id, rationales[group.id]]))
      const res = await commit(state, 'EDIT', remaining, kept, command)
      return { ...res, moved_count: matchedIds.length }
    }
    if (parts[7] === 'operations') {
      const operation = command.operation || reject('INVALID_REQUEST'), groups = copy(snapshot.event.groups), rationales = copy(snapshot.rationales)
      const destination = groups.find(group => group.id === operation.destination_id)
      if (operation.kind === 'RENAME') {
        if (!destination || !operation.label?.trim()) reject('INVALID_REQUEST')
        destination.label = operation.label.trim()
      } else if (operation.kind === 'MOVE') {
        const ids = operation.record_ids || []
        if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !state.records.some(record => record.id === id))) reject('INVALID_PARTITION')
        if (!destination && (!operation.new_group_id || groups.some(group => group.id === operation.new_group_id) || !operation.label?.trim())) reject('INVALID_REQUEST')
        groups.forEach(group => { group.record_ids = group.record_ids.filter(id => !ids.includes(id)) })
        if (destination) destination.record_ids.push(...ids)
        else groups.push({ id: operation.new_group_id!, label: operation.label!.trim(), record_ids: ids })
      } else if (operation.kind === 'MERGE') {
        const ids = operation.group_ids || []
        if (!destination || ids.length < 2 || !ids.includes(destination.id) || ids.some(id => !groups.some(group => group.id === id))) reject('INVALID_REQUEST')
        destination.record_ids = groups.filter(group => ids.includes(group.id)).flatMap(group => group.record_ids)
        groups.forEach(group => { if (group.id !== destination.id && ids.includes(group.id)) group.record_ids = [] })
      } else reject('INVALID_REQUEST')
      const remaining = groups.filter(group => group.record_ids.length)
      for (const group of remaining) {
        const before = snapshot.event.groups.find(previous => previous.id === group.id)
        if (rationales[group.id] && JSON.stringify(before) !== JSON.stringify(group)) rationales[group.id].status = 'STALE'
        if (!rationales[group.id]) rationales[group.id] = { content: { reason: '', evidence_ids: [], reference_groups: [] }, source: 'HUMAN', status: 'MISSING', binding: { source_sha256: state.sha, cluster_event_id: '', cluster_revision: revision, group_id: group.id, label: group.label, membership_sha256: '' }, reviewed_by: null, reviewed_at: null, change_reason: command.reason || '', previous_event_id: snapshot.event.id }
      }
      const kept = Object.fromEntries(remaining.map(group => [group.id, rationales[group.id]]))
      return commit(state, 'EDIT', remaining, kept, command)
    }
    if (command.action === 'CONFIRM') {
      if (!state.report.analysis_ready) reject('CLUSTER_BLOCKED')
      if (Object.values(snapshot.rationales).some(row => row.status === 'MISSING' || row.status === 'STALE')) reject('RATIONALE_REQUIRED')
      return commit(state, 'CONFIRM', snapshot.event.groups, snapshot.rationales, command)
    }
    if (command.action === 'WITHDRAW') return commit(state, 'WITHDRAW', snapshot.event.groups, snapshot.rationales, command)
    return reject('INVALID_REQUEST')
  }
  const taskFields = new Map<string, string[]>()
  const passExample = versionReports(blocks[0], blocks[0].versions[0], 'chip_finish').find(state => state.report.id === passExampleId)!
  const ready = (async () => {
    passExample.sha = await hash(passExample.records.map(record => record.raw).join('\n'))
    await draft(passExample)
    const snapshot = current(passExample)!
    await commit(passExample, 'CONFIRM', snapshot.event.groups, snapshot.rationales, { reason: 'AI PASS 판정 화면을 위한 합성 예시의 분류를 미리 확정했습니다.' })
    for (const group of [{ id: 'report', record_ids: passExample.records.map(record => record.id) }, ...current(passExample)!.event.groups]) {
      passExample.proposals[group.id] = { id: `demo-pass-${group.id}`, conclusion: 'PASS',
        reason: `생성 클록 core_div2의 source에 master clock core_clk가 도달하고 검사가 완료되어 PASS를 제안합니다. 합성 점검 기준은 master_reaches_source=yes와 check_complete=yes를 모두 충족하는 것입니다. 이번 ${group.record_ids.length}개 로그 전체가 두 조건을 충족하며 미확인 항목이 없습니다. 이 결과는 화면 시연용 합성 AI 판정 예시이며 실제 모델을 호출하지 않았습니다.`,
        evidence_ids: [...group.record_ids], references: [], advisor: 'MEMORY_DEMO', model_called: false, at: now() }
    }
  })()
  return async <T,>(path: string, options: { body?: unknown; signal?: AbortSignal } = {}): Promise<T> => {
    await ready
    options.signal?.throwIfAborted()
    const command = options.body as Command | undefined
    const key = !path.startsWith('/atlas/') && command?.request_id ? `${user.id}:${path}:${command.request_id}` : null
    const previous = key ? receipts.get(key) : null, serialized = JSON.stringify(options.body)
    if (previous) {
      if (previous.command !== serialized) reject('REQUEST_CONFLICT')
      return copy(previous.value) as T
    }
    const result = copy(await dispatch(path, options.body))
    if (key) receipts.set(key, { command: serialized, value: result })
    return result as T
  }
}

export const workspaceDemoRequest = makeWorkspaceDemo()
