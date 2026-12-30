import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

const SHARED_ERROR_MESSAGES: Record<string, string> = {
  get PROCESS_AREA_CONFLICT() { return i18n.t('같은 이름의 공정에 다른 Unit area가 이미 등록되어 있습니다.') },
  get AI_CREDENTIAL_SCOPE_CHANGED() { return i18n.t('AI 연결 주소나 인증 방식이 바뀌었습니다. 이 연결의 개인 인증값을 다시 등록해 주세요.') },
  get AI_TOKEN_STORE_NOT_CONFIGURED() { return i18n.t('개인 AI 토큰 저장 설정이 준비되지 않았습니다. 운영 담당자에게 문의해 주세요.') },
  get AI_TOKEN_UNAVAILABLE() { return i18n.t('등록된 개인 AI 토큰을 사용할 수 없습니다. 운영 담당자에게 문의해 주세요.') },
  get AI_VWP_PROFILE_UNAVAILABLE() { return i18n.t('VWP 실행 프로필을 현재 확인할 수 없습니다. 잠시 후 상태를 다시 확인해 주세요.') },
  get AI_CONFIG_CHANGED() { return i18n.t('AI 연결이나 모델 설정이 변경되었습니다. 최신 설정을 확인해 주세요.') },
  get AI_MODEL_NOT_ALLOWED() { return i18n.t('선택한 AI 모델을 사용할 수 없습니다. 최신 모델 목록에서 다시 선택해 주세요.') },
  get AI_BATCH_LIMIT() { return i18n.t('AI 작업의 호출 한도에 도달해 이 배치를 재시도할 수 없습니다.') },
  get DATABASE_UNAVAILABLE() { return i18n.t('저장 서버에 연결하지 못했습니다. 잠시 후 다시 확인해 주세요.') },
  get DATABASE_ERROR() { return i18n.t('저장 결과를 확인하지 못했습니다. 같은 요청을 다시 확인할 수 있습니다.') },
}

/** Copies the getters themselves; an object spread would freeze the language in use at start-up. */
const withShared = (messages: Record<string, string>): Record<string, string> => Object.defineProperties({}, {
  ...Object.getOwnPropertyDescriptors(SHARED_ERROR_MESSAGES),
  ...Object.getOwnPropertyDescriptors(messages),
})

export const DASHBOARD_ERROR_MESSAGES: Record<string, string> = withShared({
  get UNAUTHORIZED() { return i18n.t('인증이 만료되었거나 올바르지 않습니다. 다시 로그인해 주세요.') },
  get ACCOUNT_NOT_LINKED() { return i18n.t('SSO 인증은 확인됐지만 내부 계정이 연결되지 않았습니다. 운영 담당자에게 문의해 주세요.') },
  get ACCOUNT_DISABLED() { return i18n.t('사용이 중지된 계정입니다. 운영 담당자에게 문의해 주세요.') },
  get AUTH_SSO_NOT_CONFIGURED() { return i18n.t('SSO 연결 설정이 아직 준비되지 않았습니다.') },
  get AUTH_DIRECTORY_NOT_CONFIGURED() { return i18n.t('내부 계정 연결 설정이 아직 준비되지 않았습니다.') },
  get AUTH_PROVIDER_UNAVAILABLE() { return i18n.t('SSO 인증 서비스에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.') },
  get AUTH_DIRECTORY_UNAVAILABLE() { return i18n.t('내부 계정 조회 서비스에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.') },
  get AUTH_CONFIG() { return i18n.t('인증 설정을 확인할 수 없습니다. 운영 담당자에게 문의해 주세요.') },
  get AUTH_INVALID_RESULT() { return i18n.t('서버의 인증 응답을 확인할 수 없습니다. 운영 담당자에게 문의해 주세요.') },
  get REVISION_CONFLICT() { return i18n.t('다른 검토자가 내용을 변경했습니다. 새로고침 후 검토 창을 다시 열어 주세요.') },
  get FORBIDDEN() { return i18n.t('이 작업에 필요한 권한이 없습니다. 현재 담당 범위를 확인해 주세요.') },
  get ACCESS_DENIED() { return i18n.t('이 작업에 필요한 권한이 없습니다. 현재 담당 범위를 확인해 주세요.') },
  get AUTHORIZATION_FORBIDDEN() { return i18n.t('이 작업에 필요한 권한이 없습니다. 현재 담당 범위를 확인해 주세요.') },
  get RESOURCE_NOT_FOUND() { return i18n.t('현재 권한으로 이 검사 결과를 열 수 없습니다. 담당 범위를 확인해 주세요.') },
  get PROCESS_NOT_FOUND() { return i18n.t('목록에서 등록된 공정을 선택해 주세요.') },
  get REQUEST_CONFLICT() { return i18n.t('이미 처리되었거나 같은 요청 번호의 내용이 다릅니다. 최신 상태를 확인해 주세요.') },
  get AREA_POWER_UNAVAILABLE() { return i18n.t('구성·전력 분석 서비스가 설정되지 않았거나 현재 사용할 수 없습니다. 운영 담당자에게 문의해 주세요.') },
  get INTERNAL_ERROR() { return i18n.t('서버 내부 오류가 발생했습니다. 운영 담당자에게 오류가 발생한 작업과 시각을 전달해 주세요.') },
  get ANALYSIS_DELETE_NOT_CONFIGURED() { return i18n.t('분석 DB 계정에 실행 기록을 삭제할 권한이 없습니다. 운영 담당자에게 확인해 주세요.') },
  get AI_VWP_CONNECTION_REQUIRED() { return i18n.t('AI 매핑 제안에는 VWP 연결이 필요합니다. 관리자 설정에서 Area · Power 비교 AI 분석의 연결을 확인하세요.') },
  get AI_OA_CONNECTION_REQUIRED() { return i18n.t('Floorplan 대화형 AI에는 OA 직접 AI 연결이 필요합니다. 관리자 설정에서 OA 연결을 추가해 주세요.') },
  get AI_TASK_MODEL_REQUIRED() { return i18n.t('관리자 설정 → AI 연결·모델 관리에서 Area · Power 비교 AI 분석의 연결과 모델을 지정해 주세요.') },
  get AI_CONNECTION_UNAVAILABLE() { return i18n.t('선택한 AI 연결을 사용할 수 없습니다. 관리자 설정의 연결과 모델을 확인해 주세요.') },
  get AI_USER_TOKEN_REQUIRED() { return i18n.t('선택한 AI 연결에 본인의 인증값을 등록해 주세요.') },
  get AI_USER_TOKEN_EXPIRED() { return i18n.t('선택한 AI 연결의 본인 인증값이 만료됐습니다. 갱신해 주세요.') },
  get AI_AUTH_FAILED() { return i18n.t('AI 인증에 실패했습니다. 개인 토큰을 확인해 주세요.') },
  get AI_NOT_CONFIGURED() { return i18n.t('사내 OA AI 연결이 아직 설정되지 않았습니다.') },
  get AI_CALL_FAILED() { return i18n.t('사내 AI 서버가 일시적으로 오류를 반환했습니다. 잠시 후 다시 시도하거나 로컬 엔진을 사용해 주세요.') },
  get AI_CONNECT_FAILED() { return i18n.t('사내 AI 서버에 연결하지 못했습니다. 잠시 후 다시 시도하거나 로컬 엔진을 사용해 주세요.') },
  get AI_OUTCOME_UNKNOWN() { return i18n.t('사내 AI 서버 응답 시간이 초과되었거나 연결이 끊어졌습니다. 다시 시도하거나 로컬 엔진을 사용해 주세요.') },
  get INVALID_AI_RESPONSE() { return i18n.t('사내 AI 서버 응답 형식이 비정상이거나 중간에 끊어졌습니다. 다시 시도하거나 로컬 엔진을 사용해 주세요.') },
  get AI_INPUT_LIMIT() { return i18n.t('AI 요청 입력 크기가 허용 한도를 초과했습니다.') },
  get AI_OUTPUT_LIMIT() { return i18n.t('AI 응답 크기가 허용 한도를 초과했습니다.') },
  get STORED_UPLOAD_MISMATCH() { return i18n.t('저장된 원본과 검증 정보가 일치하지 않습니다. 서비스 버전과 업로드 상태를 확인해 주세요.') },
  get AREA_BINDING_NOT_RECORDED() { return i18n.t('부분 저장: 수치 DB에는 저장되었지만 공통 카탈로그 연결 기록은 완료되지 않았습니다. 범위를 새로고침해 상태를 확인한 후 필요한 경우 직접 다시 연결하세요.') },
  get AREA_BINDING_CONFLICT() { return i18n.t('명시적 연결이 충돌하거나 여러 기존 ID가 모호하게 연결되어 있습니다. 로컬 운영자 또는 관리자에게 실제 연결 ID를 확인하세요.') },
  get AREA_PREVIOUS_NOT_PREPARED() { return i18n.t('명시적으로 선택한 이전 수치 버전을 먼저 준비하세요. 이전 범위 선택 → 수치 분석 준비 후 이 범위로 돌아오세요.') },
  get AREA_LINEAGE_REQUIRED() { return i18n.t('이 버전의 수치 계보를 명시적으로 선언하세요. 계보 시작 또는 실제 이전 버전을 선택해야 합니다.') },
  get INVALID_REQUEST() { return i18n.t('입력한 값이나 설정 형식을 확인해 주세요.') },
  get REQUEST_TOO_LARGE() { return i18n.t('요청 크기가 서버 허용 한도를 초과했습니다. 파일 크기나 범위를 줄여 다시 시도해 주세요.') },
  get CONFLICT() { return i18n.t('다른 작업이 항목을 먼저 변경했습니다. 새로고침 후 다시 시도해 주세요.') },
  get SCOPE_MISMATCH() { return i18n.t('선택한 프로젝트·블록·버전 범위가 일치하지 않습니다.') },
  get INVALID_BASELINE() { return i18n.t('기준 선택이 올바르지 않습니다. 같은 프로젝트는 서로 다른 버전끼리, 다른 프로젝트는 지정된 기준 프로젝트의 실행과 비교해 주세요. 자기 자신은 기준 프로젝트로 지정할 수 없습니다.') },
  get BASELINE_NOT_CONFIGURED() { return i18n.t('현재 프로젝트의 기준 프로젝트가 지정되지 않았습니다.') },
  get BASELINE_REQUIRED() { return i18n.t('비교 분석을 실행하려면 기준 실행(Baseline)이 필요합니다.') },
  get INVALID_RECIPIENT() { return i18n.t('메일 수신자 이메일 형식이 올바르지 않습니다.') },
  get INVALID_DOMAIN() { return i18n.t('사내 이메일 도메인 형식이 올바르지 않습니다. (예: company.com)') },
  get REQUIRED_CORNER_MISSING() { return i18n.t('자동 추적을 켜려면 필수 코너를 1개 이상 지정해야 합니다.') },
  get TRIAGE_CANDIDATE_LIMIT() { return i18n.t('분석 후보가 상한(400개)을 초과했습니다. 임계값(증가율/최소 면적)을 높이거나 매핑을 먼저 확인해 주세요.') },
  get UPLOAD_IN_USE() { return i18n.t('이 CSV는 하위 Power 레이어, 비교 결과 또는 추적 기준 실행에서 사용 중입니다. 함께 삭제하려면 연쇄 삭제를 선택해 주세요.') },
  get UPLOAD_PINNED_AS_TRACKING_BASELINE() { return i18n.t('이 CSV는 자동 추적 블록 기준 실행으로 고정되어 있습니다.') },
  get FROZEN_INPUT_MISMATCH() { return i18n.t('비교 생성 당시 고정된 입력과 현재 데이터가 일치하지 않습니다. 새 비교를 생성해 주세요.') },
  get PROPOSAL_NOT_READY() { return i18n.t('AI 제안 작업이 아직 완료되지 않았습니다. 완료 후 승인해 주세요.') },
  get ANALYSIS_NOT_FINISHED() { return i18n.t('분석 실행이 아직 진행 중입니다. 완료 후 다시 시도해 주세요.') },
  get COMPARISON_NOT_READY() { return i18n.t('비교 준비가 완료된 뒤 AI 분석을 실행할 수 있습니다.') },
  get VISIO_LEGACY_VSD() { return i18n.t('구형 바이너리 Visio(.vsd) 파일은 직접 읽을 수 없습니다. Visio에서 [다른 이름으로 저장 → Visio 드로잉(*.vsdx)]으로 변환 후 다시 업로드해 주세요.') },
  get VISIO_FILE_TOO_LARGE() { return i18n.t('Visio(.vsdx) 파일 크기가 허용 한도(25 MB)를 초과했습니다.') },
  get INVALID_VISIO_FILE() { return i18n.t('유효한 Visio(.vsdx) 파일이 아니거나 손상된 패키지입니다. Visio에서 다시 저장한 뒤 시도해 주세요.') },
  get INVALID_VISIO_EXPORT() { return i18n.t('현재 TOP Floorplan 계획을 Visio(.vsdx)로 내보내지 못했습니다. 입력 값을 확인해 주세요.') },
})

export const WORKSPACE_ERROR_MESSAGES: Record<string, string> = withShared({
  get UNAUTHORIZED() { return i18n.t('로그인 정보가 올바르지 않거나 세션이 만료되었습니다.') },
  get FORBIDDEN() { return i18n.t('이 블록의 담당자에게만 허용되는 작업입니다.') },
  get REVISION_CONFLICT() { return i18n.t('다른 사용자가 PoR을 변경했습니다. 최신 내용을 불러왔으니 다시 확인해 주세요.') },
  get REQUEST_CONFLICT() { return i18n.t('저장 요청 내용이 달라졌습니다. 화면을 새로고침한 뒤 확인해 주세요.') },
  get POR_UNCHANGED() { return i18n.t('이미 현재 PoR로 지정된 버전입니다.') },
  get NOT_FOUND() { return i18n.t('이 계정의 담당 범위에서 요청한 항목을 찾을 수 없습니다.') },
  get INVALID_RATIONALE() { return i18n.t('이 그룹의 분류 근거와 대표 로그(1–20건), 참고 사례를 확인해 주세요.') },
  get RATIONALE_REQUIRED() { return i18n.t('근거가 없는 그룹을 먼저 작성한 뒤 전체 분류를 확정해 주세요.') },
  get RATIONALE_STALE() { return i18n.t('변경된 그룹의 근거를 재검토한 뒤 전체 분류를 확정해 주세요.') },
  get INVALID_REQUEST() { return i18n.t('입력한 값과 변경 사유를 확인해 주세요.') },
  get INVALID_CSRF() { return i18n.t('로그인 상태를 새로고침한 뒤 다시 확인해 주세요.') },
  get TOO_MANY_ATTEMPTS() { return i18n.t('로그인 시도가 많습니다. 잠시 후 다시 시도해 주세요.') },
  get INVALID_CRITERIA() { return i18n.t('재사용할 기준과 원본에서 확인한 적용 조건을 함께 지정해 주세요.') },
  get INVALID_EXCEPTION() { return i18n.t('규칙 예외는 PASS 또는 FAIL 판정에서 대상 규칙, 예외 사유와 성립 조건을 모두 작성해 주세요.') },
  get REVIEW_BLOCKED() { return i18n.t('검사 근거가 미수신 또는 미완료입니다. 먼저 근거를 확인하거나 보류로 기록해 주세요.') },
  get SOURCE_CONTEXT_LIMIT() { return i18n.t('보고서가 현재 검토 입력 한도를 초과했습니다. 전체 로그를 유지한 상태로 처리 범위 확장이 필요합니다.') },
  get SOURCE_FILE_ON_VWP() { return i18n.t('원본 report 파일은 VWP에 보관됩니다. 로그는 검토 화면에서 확인할 수 있습니다.') },
  get PROPOSAL_STALE() { return i18n.t('판정 또는 참조 기준이 변경되었습니다. 최신 기준으로 제안을 다시 받아 주세요.') },
  get AI_NOT_CONFIGURED() { return i18n.t('사내 AI 검토가 아직 연결되지 않았습니다.') },
  get AI_OA_CONNECTION_REQUIRED() { return i18n.t('이 빠른 AI 기능에는 OA 직접 AI 연결이 필요합니다. VWP 전용 환경에서는 즉시 자동 정리 또는 정밀 배치 AI를 사용해 주세요.') },
  get AI_USER_TOKEN_REQUIRED() { return i18n.t('화면 상단의 개인 AI 토큰에서 본인의 토큰을 등록해 주세요.') },
  get AI_USER_TOKEN_EXPIRED() { return i18n.t('개인 AI 토큰이 만료됐습니다. 새 토큰으로 교체해 주세요.') },
  get AI_AUTH_FAILED() { return i18n.t('AI 인증에 실패했습니다. 개인 토큰을 확인하고 계속 실패하면 운영 담당자에게 문의해 주세요.') },
  get AI_CREDENTIAL_CHANGED() { return i18n.t('AI 호출 중 개인 토큰이 변경되어 결과를 적용하지 않았습니다.') },
  get AI_CONTEXT_LIMIT() { return i18n.t('전체 로그 또는 참고 사례가 AI 입력 한도를 넘었습니다. 일부만 처리하지 않았습니다. 운영 담당자가 처리 한도를 확인해야 합니다.') },
  get AI_INPUT_LIMIT() { return i18n.t('전체 AI 입력이 처리 한도를 넘었습니다. 로그를 생략하지 않았습니다. 운영 담당자에게 확인해 주세요.') },
  get AI_INPUT_POLICY() { return i18n.t('이 항목의 AI 입력 필드 설정을 확인해 주세요. 선택한 필드와 원문이 모두 없는 로그는 전송하지 않았습니다.') },
  get AI_OUTPUT_LIMIT() { return i18n.t('AI 응답이 출력 한도를 넘었습니다. 전체 결과가 검증되지 않아 적용하지 않았습니다.') },
  get AI_BATCH_COVERAGE() { return i18n.t('분할 검토에서 전체 근거의 처리를 확인하지 못해 결과를 적용하지 않았습니다.') },
  get AI_BATCH_CONFLICT() { return i18n.t('AI 통합 판정이 하위 반례나 보류와 충돌하여 적용하지 않았습니다.') },
  get AI_BATCH_UNRESOLVED() { return i18n.t('보존 본문의 미확인 조건이 남아 있어 AI의 PASS 제안을 적용하지 않았습니다.') },
  get AI_CALL_FAILED() { return i18n.t('사내 AI 호출에 실패했습니다. 기존 검토 내용은 유지됩니다.') },
  get AI_CONNECT_FAILED() { return i18n.t('AI 주소에 연결하지 못해 이번 호출을 전송하지 못했습니다. 연결 상태를 확인해 주세요. 앞서 처리한 일부 결과는 확정되지 않았습니다.') },
  get AI_CONNECTION_UNAVAILABLE() { return i18n.t('선택한 AI 연결을 사용할 수 없습니다. 최신 연결 목록을 확인해 주세요.') },
  get AI_RESULT_UNKNOWN() { return i18n.t('AI 호출 결과가 불명확합니다. 자동 재호출하지 않습니다. 작업 상태를 확인해 주세요.') },
  get AI_OUTCOME_UNKNOWN() { return i18n.t('AI 호출 결과가 불명확합니다. 자동 재호출하지 않습니다. 작업 상태를 확인해 주세요.') },
  get AI_INVALID_RESPONSE() { return i18n.t('AI 응답의 형식 또는 근거를 검증하지 못해 적용하지 않았습니다.') },
  get INVALID_AI_RESPONSE() { return i18n.t('AI 응답의 형식 또는 근거를 검증하지 못해 적용하지 않았습니다.') },
  get INVALID_AI_INPUT() { return i18n.t('AI 판단에 필요한 전체 로그와 근거를 확인하지 못했습니다.') },
  get INVALID_AI_CRITERIA() { return i18n.t('확인된 점검 기준의 형식과 적용 범위를 확인해 주세요.') },
  get INVALID_ADVICE() { return i18n.t('AI 제안의 직접 근거 또는 참고 사례를 검증하지 못해 적용하지 않았습니다.') },
  get AI_JOB_ACTIVE() { return i18n.t('AI 작업이 진행 중입니다. 현재 상태를 확인해 주세요.') },
  get AI_JOB_DELETED() { return i18n.t('삭제된 AI 작업입니다. 새 작업으로 요청해 주세요.') },
  get AI_EVIDENCE_CHANGED() { return i18n.t('저장된 근거가 변경됐습니다. 최신 근거를 확인하고 다시 등록해 주세요.') },
  get AI_EVIDENCE_NOT_READY() { return i18n.t('먼저 현재 분류 근거를 확인하거나 PASS/FAIL 판정을 저장해 주세요.') },
  get AI_EVIDENCE_CORRUPT() { return i18n.t('AI 근거 등록 이력을 확인하지 못했습니다. 운영 담당자에게 문의해 주세요.') },
  get REMOVAL_CHANGED() { return i18n.t('삭제 대상이 변경됐습니다. 삭제 범위를 다시 확인해 주세요.') },
  get DATA_DELETE_NOT_CONFIGURED() { return i18n.t('원본과 이력 삭제를 위한 운영 DB 설정이 필요합니다.') },
  get SOURCE_REMOVED() { return i18n.t('삭제한 제출입니다. 새 제출로 등록해 주세요.') },
  get SUBMISSION_BUSY() { return i18n.t('원본을 전송하거나 처리 중입니다. 완료 후 다시 시도해 주세요.') },
  get POR_VERSION_IN_USE() { return i18n.t('현재 PoR을 다른 버전으로 바꾼 뒤 삭제해 주세요.') },
  get VERSION_REFERENCED() { return i18n.t('다른 버전의 기준으로 사용 중입니다. 연결된 버전을 먼저 정리해 주세요.') },
  get AI_JOB_DELETE_NOT_CONFIGURED() { return i18n.t('작업 기록 삭제를 사용할 수 없습니다. 운영 담당자에게 설정을 확인해 주세요.') },
  get AI_BUSY() { return i18n.t('다른 AI 분류 요청이 진행 중입니다. 완료 후 다시 요청해 주세요.') },
  get AI_MOCK_LIMIT() { return i18n.t('이 합성 report의 AI 테스트 호출 한도에 도달했습니다.') },
  get SYNTHETIC_ONLY() { return i18n.t('Codex 연결은 지정된 합성 mock report에서만 사용할 수 있습니다.') },
  get CASE_LIMIT() { return i18n.t('참고 사례가 조회 한도를 넘었습니다. 적용 범위를 좁혀 주세요.') },
  get CLUSTER_NOT_CONFIRMED() { return i18n.t('Clustering 구성이 변경되었거나 아직 확정되지 않았습니다. 1단계를 확인해 주세요.') },
  get CLUSTER_NOT_READY() { return i18n.t('먼저 clustering 초안을 만들고 그룹 구성을 확인해 주세요.') },
  get CLUSTER_BLOCKED() { return i18n.t('확정할 검사 근거가 미수신 또는 미완료입니다.') },
  get INVALID_PARTITION() { return i18n.t('모든 원본 로그를 빠짐없이 한 그룹에만 배정해 주세요.') },
  get RULE_CODE_CONFLICT() { return i18n.t('서로 다른 rule code의 로그는 한 그룹으로 묶거나 이동할 수 없습니다.') },
  get MODE_CONFLICT() { return i18n.t('서로 다른 모드의 로그는 한 그룹으로 묶거나 이동할 수 없습니다.') },
  get RULE_CODE_REQUIRED() { return i18n.t('로그의 rule code가 없어 그룹을 저장할 수 없습니다. 파서의 code 매핑을 확인해 주세요.') },
  get RULE_CODE_INVALID() { return i18n.t('원본 rule code의 형식과 길이를 확인해 주세요.') },
  get CLUSTER_LIMIT() { return i18n.t('보고서 전체가 처리 한도를 넘었습니다. 일부만 처리해 완료로 표시하지 않습니다.') },
  get CLUSTER_TASK_ACTIVE() { return i18n.t('분류 작업이 진행 중이거나 확인이 필요합니다. 1단계에서 이어서 처리하거나 취소해 주세요.') },
  get REPORT_LIMIT() { return i18n.t('보고서 전체가 서버의 바이트 예산을 넘었습니다. 일부만 처리하지 않았습니다. 처리 예산을 확인해 주세요.') },
})

export const CREDENTIAL_ERROR_MESSAGES: Record<string, string> = {
  get AI_USER_TOKEN_REQUIRED() { return i18n.t('개인 인증값이 필요합니다. 발급받은 토큰 또는 API 키를 등록해 주세요.') },
  get AI_USER_TOKEN_EXPIRED() { return i18n.t('만료된 인증값입니다. 새로 발급받아 입력해 주세요.') },
  get AI_CREDENTIAL_SCOPE_CHANGED() { return i18n.t('연결 주소나 인증 방식이 바뀌었습니다. 현재 연결에 맞는 인증값을 다시 등록해 주세요.') },
  get AI_CONNECTION_UNAVAILABLE() { return i18n.t('사용 중지되었거나 더 이상 사용할 수 없는 연결입니다.') },
  get AI_TOKEN_STORE_NOT_CONFIGURED() { return i18n.t('인증값 암호화 설정을 운영 담당자에게 확인해 주세요.') },
  get AI_TOKEN_UNAVAILABLE() { return i18n.t('저장된 인증값을 사용할 수 없습니다. 운영 담당자에게 문의해 주세요.') },
  get AI_VWP_PROFILE_UNAVAILABLE() { return i18n.t('VWP AI 실행 프로필을 사용할 수 없습니다. 운영 담당자에게 확인해 주세요.') },
  get AI_CONFIG_CHANGED() { return i18n.t('AI 연결 설정이 변경되었습니다. 운영 담당자에게 연결 상태를 확인해 주세요.') },
  get INVALID_AI_TOKEN() { return i18n.t('공백이나 Bearer 접두어 없이 토큰·API 키만 입력해 주세요.') },
  get REVISION_CONFLICT() { return i18n.t('다른 창에서 설정이 바뀌었습니다. 창을 다시 열어 현재 상태를 확인해 주세요.') },
  get FORBIDDEN() { return i18n.t('로그인한 본인의 인증값만 변경할 수 있습니다.') },
  get UNAUTHORIZED() { return i18n.t('로그인 세션을 확인해 주세요.') },
}

export const UNKNOWN_RECOVERY_ERROR_MESSAGES: Record<string, string> = withShared({
  get AI_CREDENTIAL_CHANGED() { return i18n.t('개인 인증값이 변경되어 이 배치를 현재 설정으로 재시도할 수 없습니다.') },
  get AI_CREDENTIAL_SCOPE_CHANGED() { return i18n.t('개인 인증값의 연결 범위가 변경되었습니다. 인증값을 확인해 주세요.') },
  get AI_USER_TOKEN_REQUIRED() { return i18n.t('개인 인증값이 필요합니다. 등록 상태를 확인해 주세요.') },
  get AI_USER_TOKEN_EXPIRED() { return i18n.t('개인 인증값이 만료되었습니다. 등록 상태를 확인해 주세요.') },
  get AI_CONFIG_CHANGED() { return i18n.t('AI 연결이나 모델 설정이 변경되어 이 배치를 현재 설정으로 재시도할 수 없습니다.') },
  get AI_CONNECTION_UNAVAILABLE() { return i18n.t('AI 연결을 현재 사용할 수 없습니다. 연결 상태를 확인해 주세요.') },
  get AI_MODEL_NOT_ALLOWED() { return i18n.t('이 작업의 AI 모델을 현재 사용할 수 없습니다. 연결 설정을 확인해 주세요.') },
  get AI_INPUT_STALE() { return i18n.t('작업의 로그나 검토 입력이 변경되어 이 배치를 현재 입력으로 재시도할 수 없습니다.') },
  get AI_CASES_STALE() { return i18n.t('작업의 참고 사례가 변경되어 이 배치를 현재 입력으로 재시도할 수 없습니다.') },
  get AI_CRITERIA_STALE() { return i18n.t('작업의 판정 기준이 변경되어 이 배치를 현재 입력으로 재시도할 수 없습니다.') },
  get AI_BATCH_LIMIT() { return i18n.t('이 작업의 호출 한도에 도달해 배치를 재시도할 수 없습니다.') },
  get AI_BATCH_DEADLINE() { return i18n.t('이 작업의 처리 기한이 지나 배치를 재시도할 수 없습니다.') },
  get AI_TOKEN_STORE_NOT_CONFIGURED() { return i18n.t('개인 인증값 저장 설정을 현재 확인할 수 없습니다. 운영 담당자에게 확인해 주세요.') },
  get AI_TOKEN_UNAVAILABLE() { return i18n.t('저장된 개인 인증값을 현재 사용할 수 없습니다. 운영 담당자에게 확인해 주세요.') },
  get DATABASE_UNAVAILABLE() { return i18n.t('저장소에 연결할 수 없습니다. 잠시 후 상태를 다시 확인해 주세요.') },
  get DATABASE_ERROR() { return i18n.t('저장소 상태를 확인하지 못했습니다. 잠시 후 다시 확인해 주세요.') },
  get FORBIDDEN() { return i18n.t('현재 사용자에게 이 작업의 재시도 권한이 없습니다.') },
  get UNAUTHORIZED() { return i18n.t('로그인 상태를 확인해 주세요.') },
})

export function formatDashboardErrorMessage(code: string): string {
  return `${DASHBOARD_ERROR_MESSAGES[code] || i18n.t('요청을 처리하지 못했습니다.')} (${code})`
}

export function formatWorkspaceErrorMessage(code: string, fallback = i18n.t('요청을 완료하지 못했습니다. 연결 상태를 확인한 뒤 다시 시도해 주세요.')): string {
  return WORKSPACE_ERROR_MESSAGES[code] || fallback
}

export function formatCredentialErrorMessage(code: string, fallback: string): string {
  return CREDENTIAL_ERROR_MESSAGES[code] || fallback
}

export function formatUnknownRecoveryError(code: string): string | undefined {
  return UNKNOWN_RECOVERY_ERROR_MESSAGES[code]
}

export function extractErrorMessage(err: unknown, fallback = i18n.t('요청을 처리하지 못했습니다.')): string {
  if (err instanceof Error && err.message) return dataText(err.message)
  if (typeof err === 'string' && err.trim()) return dataText(err)
  return fallback
}
