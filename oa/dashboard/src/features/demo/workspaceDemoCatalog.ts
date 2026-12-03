// Product demo catalog over the native workspace's exact objects; page memory only.
import { WorkspaceError } from '@/features/workspace/workspaceApi'
import { compareNumber, isNumber, splitNumber } from 'lossless-json'
import type { AccessRequest, ProcessDefinition } from '@/features/access/accessApi'
import type { WorkspaceEvent, WorkspacePor, WorkspaceReport, WorkspaceUser, WorkspaceVersion } from '@/features/workspace/workspaceApi'

export type DemoVersion = WorkspaceVersion & { source_namespace: string; previous_version_id: string | null; area_id: string | null; declared_ecos?: (string | null)[] }
export type DemoProject = { id: string; name: string; description: string; process?: string; status?: 'active' | 'completed'; tops: WorkspaceUser[]; area_id: string | null }
export type DemoBlock = { id: string; project_id: string; name: string; owner: WorkspaceUser; versions: DemoVersion[]; por: WorkspacePor; events: WorkspaceEvent[]; area_id: string | null }
type Input = Record<string, unknown>
type VersionIdentity = { project_id: string; block_id: string; source_namespace: string; net_ver: string; revision: string; layout: 'PRE' | 'POST'; eco_num: string }
const fail = (code = 'INVALID_REQUEST'): never => { throw new WorkspaceError(code) }
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const controls = /[\x00-\x1f\x7f]/
function text(value: unknown, maximum = 100, trim = true, empty = false): string {
  if (typeof value !== 'string') return fail()
  const result = trim ? value.trim() : value
  if ((!empty && !result.trim()) || [...result].length > maximum || controls.test(result)) return fail()
  return result
}
function id(value: unknown): string { return typeof value === 'string' && idPattern.test(value) ? value : fail() }
function optionalId(value: unknown): string | null { return value == null ? null : id(value) }
function input(body: unknown, fields: string[]): Input {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) return fail()
  return body as Input
}
const scopeFields = ['project_id', 'block_id', 'version_id', 'previous_version_id']
const identityFields = ['project_id', 'block_id', 'source_namespace', 'net_ver', 'revision', 'layout', 'eco_num']
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
  const serialized = JSON.stringify(value)
  if (serialized === undefined) return fail()
  return serialized
}

export function makeWorkspaceDemoCatalog(state: {
  projects: DemoProject[]; blocks: DemoBlock[]; user: () => WorkspaceUser;
  reports: (block: DemoBlock, version: DemoVersion) => WorkspaceReport[];
}) {
  const { projects, blocks } = state
  const processes = new Map<string, ProcessDefinition>()
  const receipts = new Map<string, { actor: string; operation: string; data: string; result: Input }>()
  const accessRequests: AccessRequest[] = []
  let accessRevision = 0
  // Owner/TOP associations grant the whole project, not individual blocks.
  const canAccess = (projectId: string) => projects.some(project => project.id === projectId &&
    (project.tops.some(top => top.id === state.user().id) || blocks.some(block => block.project_id === projectId && block.owner.id === state.user().id)))
  function accessSnapshot() {
    const userId = state.user().id
    const grants = projects.filter(project => canAccess(project.id)).map(project => ({
      grant_id: `demo-grant-${userId}-${project.id}`,
      user_id: userId,
      role: 'MEMBER' as const,
      project_id: project.id,
      block_id: null,
    }))
    return {
      user_id: userId,
      is_admin: false,
      revision: accessRevision,
      grants,
      requests: accessRequests.filter(item => item.user_id === userId).map(item => ({ ...item })),
    }
  }
  function scope(projectId: string, blockId: string | null = null, versionId: string | null = null, write = false) {
    if (versionId && !blockId) return fail()
    const project = projects.find(project => project.id === projectId)
    if (!project) return fail('RESOURCE_NOT_FOUND')
    if (write && !canAccess(projectId)) return fail('FORBIDDEN')
    const block = blockId ? blocks.find(block => block.id === blockId && block.project_id === projectId) : null
    if (blockId && !block) return fail('RESOURCE_NOT_FOUND')
    const version = versionId ? block!.versions.find(version => version.id === versionId) : null
    if (versionId && !version) return fail('RESOURCE_NOT_FOUND')
    return { project, block: block || null, version: version || null }
  }
  function command(body: Input, operation: string, data: Input, action: () => Input) {
    if (typeof body.request_id !== 'string' || !uuidPattern.test(body.request_id)) return fail()
    const key = body.request_id.toLowerCase(), serialized = canonical(data), actor = state.user().id, previous = receipts.get(key)
    if (previous) {
      if (previous.actor !== actor || previous.operation !== operation || previous.data !== serialized) return fail('REQUEST_CONFLICT')
      return { ...previous.result, status: 'ALREADY_CREATED' }
    }
    const result = action()
    receipts.set(key, { actor, operation, data: serialized, result })
    return result
  }
  function identity(body: Input): VersionIdentity {
    const fields = { project_id: id(body.project_id), block_id: id(body.block_id), source_namespace: text(body.source_namespace, 1000, false),
      net_ver: text(body.net_ver, 1000, false), revision: text(body.revision, 1000, false), layout: body.layout, eco_num: text(body.eco_num, 100, true) }
    if (fields.layout !== 'PRE' && fields.layout !== 'POST') return fail()
    scope(fields.project_id, fields.block_id)
    return { ...fields, layout: fields.layout as 'PRE' | 'POST' }
  }
  async function versionIdentity(fields: VersionIdentity) {
    // common.sanity_submission.source_version: UTF-8 canonical JSON array, SHA-256.
    const bytes = new TextEncoder().encode(JSON.stringify([fields.source_namespace, fields.project_id, fields.block_id, fields.net_ver, fields.revision, fields.layout, fields.eco_num]))
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    return 'sv-' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  }
  async function nameId(prefix: string, parts: string[]) {
    const bytes = new TextEncoder().encode(JSON.stringify(parts))
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    return prefix + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  }
  async function request(url: URL, body?: unknown): Promise<unknown> {
    const path = url.pathname
    if (path === '/atlas/session' && body === undefined) return { user_id: state.user().id, reviewer: state.user().name,
      authorization_ready: true, access_mode: 'memory_demo', writable: true,
      notice: '합성 데이터 · 브라우저 메모리 데모입니다. 변경은 새로고침하면 초기화됩니다.', can_read_business: true, can_receive: false, is_admin: false }
    if (path === '/atlas/access/me' && body === undefined) return accessSnapshot()
    if (path === '/atlas/access/requests') {
      const fields = input(body, ['request_id', 'role', 'project_id', 'block_id', 'reason'])
      if (typeof fields.request_id !== 'string' || !uuidPattern.test(fields.request_id)) return fail()
      const projectId = id(fields.project_id)
      const reason = text(fields.reason, 2000)
      if (!projects.some(project => project.id === projectId)) return fail('RESOURCE_NOT_FOUND')
      const reqId = fields.request_id.toLowerCase()
      const userId = state.user().id
      const existing = accessRequests.find(item => item.request_id === reqId)
      if (existing) {
        if (existing.user_id !== userId || existing.project_id !== projectId || existing.reason !== reason) return fail('REQUEST_CONFLICT')
        return accessSnapshot()
      }
      if (canAccess(projectId) || accessRequests.some(item => item.user_id === userId && item.project_id === projectId && item.status === 'PENDING')) {
        return fail('REQUEST_CONFLICT')
      }
      accessRequests.push({
        request_id: reqId,
        user_id: userId,
        role: 'MEMBER',
        project_id: projectId,
        block_id: null,
        reason,
        status: 'PENDING',
        created_at: new Date().toISOString(),
      })
      accessRevision += 1
      return accessSnapshot()
    }
    if (path === '/atlas/catalog' && body === undefined) return { product: 'Design Atlas', local_mode: false, can_manage_catalog: true,
      area_enabled: true, area_status: 'ready', data_origin: 'SYNTHETIC_MEMORY_DEMO', processes: [...processes.values()].sort((a, b) => a.name.localeCompare(b.name)), projects: projects.map(project => ({
        id: project.id, name: project.name, description: project.description, process: project.process, status: project.status || 'active', can_write: canAccess(project.id), area_id: project.area_id,
        blocks: blocks.filter(block => block.project_id === project.id).map(block => ({
          id: block.id, name: block.name, area_id: block.area_id,
          por: { revision: block.por.revision, version_id: block.por.version?.id || null, assigned_by: block.por.assigned_by, assigned_at: block.por.assigned_at },
          versions: block.versions,
        })),
      })) }
    if (path === '/atlas/reports' && body === undefined) {
      const params = url.searchParams
      const { block, version } = scope(id(params.get('project_id')), id(params.get('block_id')), id(params.get('version_id')))
      const integer = (key: string, fallback: number, minimum: number, maximum: number) => {
        if (!params.has(key)) return fallback
        const value = Number(params.get(key))
        if (!params.get(key) || !Number.isSafeInteger(value) || value < minimum || value > maximum) return fail()
        return value
      }
      const offset = integer('offset', 0, 0, Number.MAX_SAFE_INTEGER), limit = integer('limit', 100, 1, 100)
      const rows = state.reports(block!, version!).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      return { items: rows.slice(offset, offset + limit), total: rows.length, offset, limit }
    }
    if (path === '/atlas/processes') {
      const fields = input(body, ['name', 'unit_area'])
      const name = text(fields.name)
      // HTML number inputs also accept .5 and leading zeroes.
      const area = String(fields.unit_area).replace(/^\+/, '').replace(/^0+(?=\d)/, '').replace(/^\./, '0.').replace(/\.(?=e|$)/i, '')
      if (!isNumber(area) || !(Number(area) > 0)) return fail()
      const { digits, exponent } = splitNumber(area)
      if (exponent >= 14 || digits.length - 1 - exponent > 24) return fail()
      const existing = processes.get(name)
      if (existing && compareNumber(existing.unit_area, area) !== 0) return fail('PROCESS_AREA_CONFLICT')
      const definition = existing || { name, unit_area: area }
      processes.set(name, definition)
      return definition
    }
    if (path === '/atlas/projects') {
      const bodyFields = input(body, ['request_id', 'name', 'description', 'process'])
      const process = bodyFields.process == null ? undefined : text(bodyFields.process)
      if (process && !processes.has(process)) return fail('NOT_FOUND')
      const data = { name: text(bodyFields.name), description: text(bodyFields.description ?? '', 1000, true, true), ...(process && { process }) }
      const projectId = await nameId('project-', ['atlas-project-v1', data.name])
      return command(bodyFields, 'PROJECT', data, () => {
        const existing = projects.filter(project => project.name === data.name)
        if (existing.length > 1) return fail('REQUEST_CONFLICT')
        if (existing.length) {
          const project = existing[0]
          scope(project.id)
          if ((data.description && data.description !== project.description) || (process && process !== project.process)) return fail('REQUEST_CONFLICT')
          project.area_id ||= crypto.randomUUID()
          return { status: 'ALREADY_CREATED', project_id: project.id, area_prepared: true, area_project_id: project.area_id }
        }
        if (projects.some(project => project.id === projectId)) return fail('REQUEST_CONFLICT')
        const areaProjectId = crypto.randomUUID()
        projects.push({ id: projectId, ...data, tops: [state.user()], area_id: areaProjectId })
        return { status: 'CREATED', project_id: projectId, area_prepared: true, area_project_id: areaProjectId }
      })
    }
    if (path === '/atlas/blocks') {
      const bodyFields = input(body, ['request_id', 'project_id', 'name'])
      const data = { project_id: id(bodyFields.project_id), name: text(bodyFields.name) }
      const { project } = scope(data.project_id)
      const blockId = await nameId('block-', ['atlas-block-v1', data.project_id, data.name])
      return command(bodyFields, 'BLOCK', data, () => {
        project.area_id ||= crypto.randomUUID()
        const existing = blocks.filter(block => block.project_id === data.project_id && block.name === data.name)
        if (existing.length > 1) return fail('REQUEST_CONFLICT')
        if (existing.length) {
          existing[0].area_id ||= crypto.randomUUID()
          return { status: 'ALREADY_CREATED', project_id: data.project_id, block_id: existing[0].id, area_prepared: true, area_project_id: project.area_id, area_block_id: existing[0].area_id }
        }
        if (blocks.some(block => block.id === blockId)) return fail('REQUEST_CONFLICT')
        const areaBlockId = crypto.randomUUID()
        blocks.push({ id: blockId, project_id: data.project_id, name: data.name, owner: state.user(), versions: [],
          por: { revision: 0, version: null, assigned_by: null, assigned_at: null }, events: [], area_id: areaBlockId })
        return { status: 'CREATED', project_id: data.project_id, block_id: blockId, area_prepared: true, area_project_id: project.area_id, area_block_id: areaBlockId }
      })
    }
    if (path === '/atlas/version-identity') {
      const fields = identity(input(body, identityFields))
      return { version_id: await versionIdentity(fields) }
    }
    if (path === '/atlas/versions') {
      const bodyFields = input(body, [...identityFields, 'request_id', 'version_id', 'ecos', 'source_pre_id', 'previous_version_id'])
      const fields = identity(bodyFields), versionId = id(bodyFields.version_id)
      if (versionId !== await versionIdentity(fields)) return fail('INVALID_VERSION_IDENTITY')
      const { block } = scope(fields.project_id, fields.block_id)
      if (bodyFields.ecos !== undefined && !Array.isArray(bodyFields.ecos)) return fail()
      const ecos = ((bodyFields.ecos || []) as unknown[]).map(eco => eco === null ? null : text(eco))
      const sourcePreId = optionalId(bodyFields.source_pre_id), previousVersionId = optionalId(bodyFields.previous_version_id)
      if (new Set(ecos).size !== ecos.length || ecos.includes(null) || fields.layout === 'PRE' && sourcePreId !== null || ecos.length && (ecos.length !== 1 || ecos[0] !== fields.eco_num)) return fail()
      if (sourcePreId) {
        const pre = scope(fields.project_id, fields.block_id, sourcePreId).version!
        if (pre.layout !== 'PRE' || pre.net_ver !== fields.net_ver || pre.source_namespace !== fields.source_namespace) return fail()
      }
      if (previousVersionId === versionId) return fail()
      if (previousVersionId) scope(fields.project_id, fields.block_id, previousVersionId)
      const data = { ...fields, version_id: versionId, ecos, source_pre_id: sourcePreId, previous_version_id: previousVersionId }
      return command(bodyFields, 'VERSION', data, () => {
        const { project } = scope(fields.project_id, fields.block_id)
        const canPrepare = !previousVersionId || Boolean(scope(fields.project_id, fields.block_id, previousVersionId).version?.area_id)
        const existing = blocks.flatMap(block => block.versions).find(version => version.id === versionId)
        const version: DemoVersion = { ...fields, id: versionId, ecos: [],
          declared_ecos: [fields.eco_num],
          source_pre_id: sourcePreId, previous_version_id: previousVersionId, area_id: null }
        if (existing) {
          const { area_id: _area, ...native } = existing
          const { area_id: _newArea, ...expected } = version
          if (canonical(native) !== canonical(expected)) return fail('REQUEST_CONFLICT')
          if (canPrepare) {
            project.area_id ||= crypto.randomUUID()
            block!.area_id ||= crypto.randomUUID()
            existing.area_id ||= crypto.randomUUID()
          }
          return { status: 'ALREADY_CREATED', version_id: versionId, ...(existing.area_id ? { area_prepared: true, area_project_id: project.area_id, area_block_id: block!.area_id, area_version_id: existing.area_id } : {}) }
        }
        if (canPrepare) {
          project.area_id ||= crypto.randomUUID()
          block!.area_id ||= crypto.randomUUID()
          version.area_id = crypto.randomUUID()
        }
        block!.versions.unshift(version)
        return { status: 'CREATED', project_id: fields.project_id, block_id: fields.block_id, version_id: versionId, ...(version.area_id ? { area_prepared: true, area_project_id: project.area_id, area_block_id: block!.area_id, area_version_id: version.area_id } : {}) }
      })
    }
    const statusMatch = /^\/atlas\/projects\/([^/]+)\/status$/.exec(path)
    if (statusMatch) {
      const pid = decodeURIComponent(statusMatch[1])
      const bodyFields = input(body, ['status'])
      const next = bodyFields.status === 'completed' ? 'completed' : bodyFields.status === 'active' ? 'active' : fail()
      const { project } = scope(pid)
      project.status = next
      return { status: 'UPDATED', project_id: pid, project_status: next }
    }
    const porMatch = /^\/atlas\/blocks\/([^/]+)\/por$/.exec(path)
    if (porMatch) {
      const bid = decodeURIComponent(porMatch[1])
      const bodyFields = input(body, ['project_id', 'version_id', 'expected_revision', 'request_id', 'reason'])
      const pid = id(bodyFields.project_id), vid = id(bodyFields.version_id), reason = text(bodyFields.reason, 500)
      const { block, version } = scope(pid, bid, vid)
      if (bodyFields.expected_revision !== block!.por.revision) return fail('REVISION_CONFLICT')
      if (block!.por.version?.id === vid) return fail('POR_UNCHANGED')
      const at = new Date().toISOString()
      block!.por = { revision: block!.por.revision + 1, version: version!, assigned_by: state.user(), assigned_at: at }
      return { status: 'POR_ASSIGNED', revision: block!.por.revision, version: version!, assigned_by: state.user(), assigned_at: at }
    }
    if (path === '/atlas/area-scope/sync') {
      let projectsCreated = 0, blocksCreated = 0
      for (const project of projects) { if (!project.area_id) { project.area_id = crypto.randomUUID(); projectsCreated += 1 } }
      for (const block of blocks) { if (!block.area_id) { block.area_id = crypto.randomUUID(); blocksCreated += 1 } }
      return { status: 'SYNCED', projects_created: projectsCreated, blocks_created: blocksCreated, projects_total: projects.length, blocks_total: blocks.length }
    }
    if (path === '/atlas/area-scope') {
      const bodyFields = input(body, scopeFields), projectId = id(bodyFields.project_id), blockId = optionalId(bodyFields.block_id), versionId = optionalId(bodyFields.version_id)
      const { project, block, version } = scope(projectId, blockId, versionId)
      if (Object.hasOwn(bodyFields, 'previous_version_id')) {
        if (!version) return fail()
        if (optionalId(bodyFields.previous_version_id) !== version.previous_version_id) return fail('AREA_BINDING_CONFLICT')
      }
      // Check ancestry before allocating any UUID, so failed preparation has no partial mutation.
      if (version?.previous_version_id && !scope(projectId, blockId, version.previous_version_id).version!.area_id) return fail('AREA_PREVIOUS_NOT_PREPARED')
      project.area_id ||= crypto.randomUUID()
      if (block) block.area_id ||= crypto.randomUUID()
      if (version) version.area_id ||= crypto.randomUUID()
      return { status: 'PREPARED', project_id: projectId, block_id: blockId, version_id: versionId,
        area_project_id: project.area_id, area_block_id: block?.area_id || null, area_version_id: version?.area_id || null }
    }
    return fail('NOT_FOUND')
  }
  return { canAccess, request }
}
