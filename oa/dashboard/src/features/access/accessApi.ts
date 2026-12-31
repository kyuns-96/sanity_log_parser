import i18n from '@/lib/i18n'

export type ProcessDefinition = { name: string; unit_area: string }
export type AccessRole = 'MEMBER' | 'TOP' | 'OWNER'
export type AccessProject = { id: string; name: string; description: string; process?: string | null; top_block_id?: string | null; hidden?: boolean; hidden_reason?: string }
export type AccessBlock = { id: string; project_id: string; name: string }
export type AccessCatalog = { processes?: ProcessDefinition[]; projects: AccessProject[]; blocks: AccessBlock[] }
export type AccessGrant = { grant_id: string; user_id: string; role: AccessRole; project_id: string; block_id: string | null }
export type AccessRequest = { request_id: string; user_id: string; role: AccessRole; project_id: string; block_id: string | null; reason: string; status: 'PENDING' | 'APPROVED' | 'REJECTED'; created_at: string; decided_by?: string; decision_reason?: string }
export type MyAccess = { user_id: string; is_admin: boolean; revision: number; grants: AccessGrant[]; requests: AccessRequest[] }
export type AdminAccess = { revision: number; requests: AccessRequest[]; grants: AccessGrant[]; users: { user_id: string; display_name: string }[]; notifications?: AccessNotificationSettingsData }
export type AccessNotificationMailQueue = {
  available: boolean
  worker_online: boolean
  worker_last_seen_at: string | null
  dashboard_url_configured: boolean
  env_user_mail_domain_configured?: boolean
}
export type AccessNotificationDelivery = {
  mail_id: string
  kind: 'access_request' | 'access_approved' | 'access_rejected' | 'test' | string
  request_id: string | null
  project_name: string
  requester_user_id: string
  requester_display_name: string
  recipients: string[]
  state: string
  job_id: string | null
  job_state: string | null
  phase: string | null
  error: { code: string; message: string } | null
  created_at: string | null
  finished_at: string | null
}
export type AccessNotificationSettingsData = {
  revision: number
  enabled: boolean
  recipients: string[]
  notify_requester_on_decision?: boolean
  user_mail_domain?: string | null
  updated_by: string | null
  updated_at: string | null
  mail_queue: AccessNotificationMailQueue
  recent_deliveries: AccessNotificationDelivery[]
}
export type AccessNotificationTestResponse = {
  delivery: AccessNotificationDelivery
  mail_queue: AccessNotificationMailQueue
  recent_deliveries: AccessNotificationDelivery[]
}
export type AccessApi = <T>(path: string, body?: Record<string, unknown>, plain?: boolean) => Promise<T>
export type AccessPage = 'welcome' | 'admin' | 'review'
// TOP/OWNER remain readable in legacy request history; current access is project membership.
export const roleLabel = (_role: AccessRole) => i18n.t('프로젝트 멤버 · 조회·검토·수정')
export const requestStatus = { get PENDING() { return i18n.t('승인 대기') }, get APPROVED() { return i18n.t('승인됨') }, get REJECTED() { return i18n.t('거절됨') } }
export const accessError = (error: unknown) => error instanceof Error ? error.message : i18n.t('연결 상태를 확인하고 다시 시도해 주세요.')
export function scopeName(catalog: AccessCatalog, value: { project_id: string; block_id: string | null }): string {
  return catalog.projects.find(item => item.id === value.project_id)?.name || i18n.t('프로젝트 정보 없음')
}
