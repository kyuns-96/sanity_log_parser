# Design Atlas 수치 엔진 인계

> [!NOTE]
> **역사적 마일스톤 기록 (`2026-11-13`~`2026-11-16`):** 이 문서는 Area/Power 통합 초기(`2026-11-13`~`2026-11-16`)의 검증·인계 로그를 보존한 역사 기록입니다. 최신 운영 안내·API·권한(2026-12-10 Read RBAC)·CSV/스토리지(`DAAP1`, 레이어드 26컬럼) 계약은 [README.md](README.md)와 [루트 인계](../../HANDOFF.md)를 참고하세요.
> - **리팩터링된 모듈 경로 매핑:** `area_power.common` → `common.area_power`, `area_power.oa` → `oa.area_power`, `area_power.vwp` → `vwp.area_power`, `area_power.vwp_server` → `vwp_bridge.area_power` (`area_power/vwp/upload.example.json` → `vwp/area_power/upload.example.json`)

기준일: 2026-11-13. Canonical 저장소: `/home/coder/workspace/design_atlas`. 제품 전체 최신 상태는 [루트 인계](../../HANDOFF.md)를 따른다.

## 확정된 구성

- 제품은 Design Atlas다. 공통 프로젝트·인증·파란색 light/dark 사이드바를 사용하며 수치 주 화면은 **프로젝트 비교** 하나다. 경로 대응과 업로드 이력을 같은 화면에 두고 AI·작업·알림·target·변경 설명은 내부 엔진으로 보존한다. 별도 Area 카탈로그 재등록은 없다.
- 기존 `inst_area_tracking`의 실행 코드·독립 UI·중복 SQL·배포 설정은 제거했다. 옛 Python import·entry point의 alias/shim은 없다. 원래 사용자 제공 `inst_area_tracking/docs/csv_structure`는 보존했다.
- Area의 `di_area_power_csv`, `di_area_power_tracking_record` 두 테이블과 Sanity 네 테이블은 별도 계약이다. 이미 신청한 두 테이블을 다시 신청하지 않는다. 사내 실제 생성·제약·권한 적용은 미확인이다.
- 실제 사내 스키마·DSN은 요구하거나 저장하지 않는다. SQL은 `db/area_power/`의 `<schema>.테이블` 템플릿이며 사내에서 치환한다. 앱 자동 DDL은 없다.
- OA↔VWP 업무 전달은 DB만 사용한다. CLI 업로드·모델 API·사내 메일은 각 외부 입력/제공자 경계다. 메일은 [Protocol 계약](../../oa/MAIL_INTEGRATION.md)과 명시적 회사 어댑터 주입만 제공하며 SMTP 구현은 제거했다.

## 실행·인증

- 사용자 접속용 persistent 서비스는 새 루트의 `DesignAtlas`, `127.0.0.1:8000`이다. 이전 `SanityIntegrated`와 독립 `DashboardProxy:8001`은 종료했다.
- 사용자 주소는 **http://127.0.0.1:8080/login?to=%2Fproxy%2F8000%2F** 이다. code-server 인증을 유지하며 로그인 후 공통 홈으로 돌아온다. 임의로 localhost·다른 포트로 안내하지 않는다.
- 비공개 Git 제외 `.env.integrated.local`(0600), `.venv-integrated`를 사용한다. 기존 Sanity `.venv`는 실행 불가능한 링크 상태여서 덮어쓰지 않았다. 토큰·DSN은 문서·응답·로그에 복사하지 않는다.
- 현재 호스트는 명시적 `SANITY_AUTH_MODE=local_token`, 고정 서버 reviewer, 실제 로컬 DB다. 같은 인증으로 업무를 탐색한다. 사내 SSO 실패의 fallback이 아니며 회사 SDK/계정 연결은 별도로 필요하다.
- 기존 Area DB `iat_dashboard_local`과 사용자 입력은 보존했다. 별도 Sanity 로컬 DB `sanity_dashboard_local`에는 원본 네 테이블·002/004~013을 적용했다. 앱 계정은 USAGE/DML이며 owner/DBA가 아니다. 이 두 사용자 접속용 DB를 검증용으로 오인해 삭제하지 않는다.
- 현재 persistent 실행은 OA 한 개다. Area Power VWP의 업로드·수치·AI는 한 서버 프로세스에서 처리하고 OA 메일은 별도 프로세스다. 재부팅 자동 시작 등록은 하지 않았다.

## 운영 권한과 호환

- API는 `/api/area-power/*`, 설정은 export된 `AREA_POWER_*`다. 기존 unprefixed Area 환경변수·브라우저 `OA_API_TOKEN`·신뢰하는 X-Actor는 제거했다.
- 운영 SSO는 현재 사용자·잠긴 프로젝트 권한 snapshot을 사용한다. 공통 API가 Area 프로젝트/블록의 정확한 binding과 기존 `WS_CONFIG`의 버전 binding을 준비한다. 과거 프로젝트 공통 버전 UUID는 재작성하지 않고 여러 네이티브 버전에 연결할 수 있다. 이름 기반 병합·사용자 자동 등록·권한 자동 부여는 없다.
- 모든 목록·상세·원본·mutation·counts에서 기준/현재/고정/추가 참조를 검사한다. 기준 프로젝트 권한이 없으면 현재 프로젝트 권한만으로 결과를 볼 수 없다. 기존 미연결 Area catalog는 SSO에서 차단한다.
- 프로젝트의 저장 기준은 기존 project payload의 `baseline_project_id` 하나다. 권한이 회수된 기준은 설정/프로젝트 목록에서 ID·이름을 가리되 현재 프로젝트와 기준 해제/교체는 유지한다. 포인터를 따라 다른 프로젝트의 기준까지 연쇄 검사하지 않는다. 비교/매핑 새 요청은 저장한 기준만 허용하며 과거 고정 결과를 후속 기준 변경으로 재해석하지 않는다.
- 명시적 local_token만 `local_mode:true`인 미연결 실제 로컬 catalog를 허용한다. 임의 tool/constraint 관측값의 `version_id`·`project_id`는 실제 업무 FK로 오해하지 않는다.
- 새로운 dependency는 역할 requirements에 반영했고, production Docker context/COPY에 Area OA/common을 추가했다. Docker build·사내 베이스 이미지·Nginx 배포는 미실행이다. Sanity의 기존 PG18 포털 catalog 문제를 수정한 작업은 아니다.

## 이전 엔진 통합 검증 기록

- 새 namespace의 실제 VWP 업로드 → DB → 수치 worker → 호스트 결과 API를 폐기 DB에서 실행했다. 79개 지표 전체 처리, logic area 1→2와 +100%, AI 미설정 needs_review·숫자 completed를 확인했다.
- 기존 SSO 회귀 1개가 통과했다. 기존 합성 SSO 어댑터와 실제 권한 DB로 현재·기준 양쪽 허용 200, 기준 권한 회수 후 비교/다운로드 404·지표 0행·공개 counts 제외, mutation intent 없는 쓰기 403을 확인했다. 회사 SSO 자체의 검증은 아니다.
- 실제 code-server proxy에서 공통 로그인·업무 왕복·blue light/dark·390px 모바일·비교/검색·gzip 원본 다운로드를 확인했다. 기존 명시적 Sanity demo는 유지했고 runtime JS 오류는 없었다.
- Frontend build, `python -m area_power.vwp --help`, venv interpreter로 `bin/area-power --help`가 성공했다. 추가 자동 테스트·fixture·mock·harness·검증 스크립트 파일은 만들지 않았다.
- 위 검증의 폐기 DB/계정·서버·브라우저·다운로드는 정리했다. 최신 Design Atlas 검증·서비스 상태는 루트 인계를 따른다. 회사 DB·실데이터·AI 품질·사내 메일 서비스·규모/성능은 미검증이다. Area 권한 목록은 완전 참조 검증을 위해 후보를 스캔하므로 큰 데이터의 비용은 실측이 필요하다.

## 보존할 사용자 작업과 규칙

- 시작 전 수정되어 있던 `oa/dashboard/README.md`, `src/WorkspaceDemoBanner.tsx`, `src/WorkspaceReview.tsx`, `src/workspaceDemo.ts`를 덮어쓰거나 되돌리지 않았다.
- 사용자 요청 없는 새 테스트·case·fixture·mock·harness·검증 스크립트 추가 금지. 임시 파일·기존 검사 파일 추가로 우회하지 않는다.
- 기존 사용자 파일·`.swp`를 임의 삭제하지 않는다. 기존 `set noswapfile` 설정은 유지한다.
- 실데이터·사내 비밀은 제공받지 않는다. Hierarchy 누적 집계·부모/자식 중복 합산 금지·LLP 분리·분모·power 포함 관계·파일별 단일 corner는 다시 질문하지 않는다.

실행·수치·보존 계약은 [README](README.md), [제품 설계](design.md), [DB 계약](database.md)을 따른다.

## PC별 Area/Power 업로드 prototype — 2026-11-12

- 기존 `bin/area-power` / `python -m area_power.vwp`에 `--config /approved/pc/upload.json`을 추가했다. 공통 multipart 전송/API는 하나다. 예제는 `area_power/vwp/upload.example.json`; 필수 csv/metadata, 선택 report_export argv만 받으며 상대 입력/exporter cwd는 config 디렉터리 기준이다. 현재는 URL/timeout만 지정하며 과거의 업로드 토큰·수동 actor 옵션/환경변수는 제거했다.
- 사내 AI는 PC 경로·실제 Area UUID/실행 문맥·확인된 exporter argv 또는 승인된 기존 wrapper·사내 도달 endpoint만 준비한다. 추가 업로드 인증 SDK/계정 입력은 필요 없다. 공통 CLI/API/DB/SSO 수정 권한은 늘리지 않는다. 아래 2026-11-12의 token 401 검증은 **추가 인증 제거 전의 역사 기록**이며 현재 요구/동작이 아니다.
- 실제 검증: PostgreSQL 18.6의 별도 폐기 DB·비소유 제한 로그인에 기존 두 테이블/제약/인덱스와 합성 범위를 준비하고, 자체 loopback 서버로 canonical CLI를 실행했다. 다른 cwd에서 config plain/gzip/실제 `/bin/cp` exporter argv와 기존 명시적 CLI의 4건이 실제 적재됐다. DB의 gzip 내용·기존 gzip byte 보존·SHA·scope UUID·actor·새 upload/snapshot 4개·자동 selection 0개와 상태 GET 200을 확인했다. proprietary exporter 자체를 검증한 것은 아니다.
- 잘못된 config/argv/경로·혼용·누락 metadata/CSV·export 실패 18건은 exit 2 및 exporter 부작용/HTTP 없음, 잘못된 token은 실제 HTTP 401/exit 1이었다. 두 canonical help에 `--config`가 표시됐다. 검증 데이터/DB/계정/자체 서버는 제거했고 기존 사용자 DB·서비스·broken `.venv`는 보존했다. 새 테스트/fixture/mock/harness/검증 스크립트 파일·모바일 검사는 추가/실행하지 않았다.
- 후속 실제 Python exporter는 빈 문자열·공백 인자 `["", " ", "tail"]`의 원형 전달과 의도한 exit 7 → CLI exit 2/HTTP 없음, 잘못된 argv 경계 5건의 실행 전 거부를 확인했다.
- 매 POST는 새 행이며 결과 불명은 commit됐을 수 있다. 접수 확인 전 무작정 재전송하지 않는다. 자동 retry/발견/스케줄러·PC DB/모델 접속은 없다.
- 실제 발행 SHA·push/병합 상태와 배포 기준별 delta는 비공개 `artifacts/internal-handoff/LATEST.md`의 최신 독립 역할 인계를 따른다. 대상 feature 브랜치는 `codex/area-power-pc-upload`다. [자동 발행 정책](../../AGENTS.md#외부-설계-ai의-git-발행-및-worktree-운영)에 따라 전용 검증 후 문제가 없는 통상 규모 변경은 추가 확인 없이 feature push와 main 병합·push까지 수행한다. 이전 main 기준 `ad5337c930c771ac2e68ef263a5200bc91f0f508`에는 이 prototype이 없으므로 feature 대비 delta와 기존 main 배포 대비 delta를 구분한다. Git 병합은 회사 배포 승인이 아니다.

## 실제 테이블 이름 cutover — 2026-11-12

- 실제 물리 테이블 `di_area_power_tracking_record`, `di_area_power_csv`를 모든 active DB 호출/readiness·OA 공통 catalog·SQL/문서에 반영했다. 두 번째 컬럼 참고본은 `02_di_area_power_tracking_record.columns.sql`이며 이전 파일은 제거했다. 컬럼·record_type·모델·ID/API·기존 PC transport/config는 바꾸지 않았다.
- 폐기 PostgreSQL 18.6·비소유 제한 로그인에서 canonical config CLI→FastAPI 업로드 2건, 원본 gzip/SHA/실제 범위 UUID/actor·ready snapshot·상태 GET·자동 selection 0개를 확인했다. OA catalog/선택 CAS/비교·AI 실행 dedupe/job 점유·종료/명시 비교·ingest 재실행과 VWP dedupe·실제 version 조회/AI 미설정 실패 저장을 실행했다. 옛 relation 입력은 거부됐다. 실제 AI·메일·SSO 호출은 없었다.
- [DB 전환 안내](database.md)에 따라 두 테이블/권한/필수 정의 준비 후 승인된 OA·중앙 VWP backend를 함께 반영한다. 기존 동등 제약/인덱스 이름은 유지하고 승인된 누락 정의만 운영자가 적용한다. 자동 DDL·사용자 DB rename/migration·alias/fallback은 없다.
- 자체 폐기 DB/로그인/서버/CSV·metadata·config는 제거했다. 사용자 DB·기존 OA 서비스·설정은 보존하고 재시작하지 않았다. 새 테스트/fixture/mock/harness/검증 스크립트 파일·모바일 검사·UI build·광범위 suite는 추가/실행하지 않았다. 회사 DB·SSO·실제 배포는 미검증이다. 실제 feature/main SHA·병합 상태·담당별 delta는 비공개 `artifacts/internal-handoff/LATEST.md`를 따른다. 인계 006의 당시 미병합 기록은 역사로 보존한다.

## 프로젝트 비교 단순화 — 2026-11-13

- `GET`/`POST /api/area-power/projects/{Area UUID}/baseline`과 nullable `baseline_project_id`·필수 `expected_row_version`으로 단방향 기준을 조회/저장/해제한다. 저장은 기존 project payload/row_version만 갱신하며 추가 DDL·테이블·migration은 없다. 프로젝트만 준비해도 사용할 수 있다.
- 양쪽 정확한 upload/snapshot·mapping revision과 당시 기준을 고정한다. `/uploads/{id}/hierarchy`는 실제 검증 원본의 경로/부모/깊이·area/power를 제공한다. 서로 다른 프로젝트는 명시 규칙이 없을 때 루트끼리와 루트 기준 상대 경로가 같은 instance를 자동 대응하며(2026-11-17, 새 비교의 `correspondence` 고정값이 있을 때만) 대응/데이터 누락의 Δ/%는 null/unavailable이다.
- 자체 폐기 PostgreSQL 18.6·제한 DML 로그인에서 실제 POST/CAS 경쟁·인증/오류·기존 plain/gzip 업로드 보존과 실제 큐 worker의 per-instance Area/Power·누락·과거 결과 불변을 확인했다. 권한 회수·기준 ID 가림·현재 프로젝트 유지·교체는 실제 권한 서비스에 명시적 메모리 grant context를 넣어 확인했으며 회사 SSO/권한 저장소 전체 검증은 아니다. 자세한 실행 증거/한계는 [루트 인계](../../HANDOFF.md#프로젝트-비교-단순화--2026-11-13)를 따른다.
- 자체 DB·로그인은 정리했다. 사용자 DB·설정·실행 서비스·기존 SSO는 유지했고 새 테스트/fixture/mock/harness/검증 스크립트 파일·모바일 검사는 추가/실행하지 않았다. 실제 회사 AI·메일·배포는 미검증이며 commit/push는 별도다.

## Area 업로드 추가 인증 제거 — 2026-11-13

- 사용자 결정으로 중앙 VWP의 CSV POST·상태 GET과 CLI의 추가 인증을 제거했다. PC launcher에서 `--token`, `--actor`, `AREA_POWER_UPLOAD_TOKEN`, `AREA_POWER_ACTOR`를 뺀다. 현재 설정은 URL·CSV/metadata·선택 exporter/timeout뿐이며 새 회사 인증 어댑터/Protocol은 없다.
- 사내 도달성을 신뢰한다. 새 업로드와 snapshot은 기술적 수신 서비스 `vwp_server`를 출처로 기록하고 인증된 사람으로 표시하지 않는다. 클라이언트 신원 헤더를 신뢰하지 않으며 기존 두 테이블/NOT NULL 컬럼·과거 자료를 재작성하지 않는다. OA 로그인·SSO·프로젝트 권한·다운로드/비교 보호는 그대로다.
- 별도 폐기 PG18.6·제한 로그인과 실제 loopback uvicorn에서 canonical CLI config/plain·명시적 gzip 업로드, 인증 설정 없는 health/상태 GET 200, gzip/SHA·명시적 snapshot 재사용, 잘못된 CSV 422와 임의 신원 헤더가 출처를 바꾸지 않음을 확인했다. 실제 OS 메모리 FD만 입력으로 사용해 새 fixture/스크립트 파일 없이 실행했고 자체 서버·DB·로그인은 정리했다. 기존 OA 미로그인 401·미설정 SSO 차단도 유지됐다.
- UI 검증 build는 총 3회였고 최종 산출물은 별도 desktop proof의 1920×1080·5120×2160 전체 viewport에서 확인했다. 업로드 인증 제거는 frontend 변경이 아니므로 추가 UI build는 하지 않았다. 실제 발행 SHA·병합 상태·최신 역할별 조치는 비공개 `artifacts/internal-handoff/LATEST.md`를 따른다. 검증이 회사 배포 승인을 뜻하지 않는다.

## VWP 통합 런타임 기능·수명주기 증거 — 2026-11-13

- 중앙 `python -m area_power.vwp_server` 한 프로세스가 upload API와 shared Settings/DB factory를 쓰는 consumer 하나를 소유한다. schema 확인과 첫 작업 조회/claim 성공 후 ready이며, 대기 작업이 없어도 준비되고 queued AI 응답을 기다리지 않는다.
- 자체 PostgreSQL 18.6·제한 비소유 계정·기존 두 테이블로 관찰했다. 첫 queued AI 요청이 막힌 동안 기동은 0.644초, key 없는 실제 CLI 업로드+상태 확인은 0.222초였고 upload는 인증 없이 동작했다. 실제 AI 요청 Authorization은 없었고, 명시적 key 설정 시 Bearer header가 관찰됐다. 의도적 HTTP 503은 숫자 작업 `completed`와 AI job `failed`로 저장됐으며 consumer는 계속 실행한다. 회사 endpoint/model 품질은 검증하지 않았고 AI 응답을 위조하지 않았다.
- 치명적 claim/finish 오류는 health와 upload 503으로 관찰했고 초기 claim/schema 오류는 startup을 막았다. 정상 SIGTERM은 현재 claim을 drain하고 다음 작업을 claim하지 않아 `running` 0건·다음 job pending·worker thread 없음으로 끝났다. 강제 종료 및 fatal finish는 불확실한 `running` job을 남길 수 있고 자동 reclaim은 없다. Uvicorn의 clean shutdown 뒤 subprocess `-15`는 정상 SIGTERM 결과다.
- 초기 proof runner의 일부 단언은 AI 오류 처리 및 신호 종료 코드를 잘못 기대해 실패했다. 이를 전체 통과로 보고하지 않는다. 뒤이은 lifecycle 경계 proof는 종료 코드 0으로 끝났고, 폐기 cluster·소유 프로세스는 정리했다. 실제 회사 AI/model 품질은 미검증이다.

## 기존 로그 AI 연결을 사용하는 Area AI — 2026-11-16

- 별도 `AREA_POWER_AI_BASE_URL`, `AREA_POWER_AI_MODEL`, `AREA_POWER_AI_API_KEY` 설정을 제거했다. Area는 기존 로그 AI와 같은 `CLUSTER`/`REVIEW` task selection/default를 쓴다. managed connection이 없고 task default도 미설정일 때만 기존 no-connection default advisor(`SANITY_OA_AI_*`)를 사용하며, 선택된 managed connection/default의 오류로 그 경로에 fallback하지 않는다.
- Area 작업 레코드에는 공개 연결/설정 pin과 actor만 저장하고 token은 저장하지 않는다. VWP worker는 추론 전후 Area 권한과 현재 연결/credential을 재검사한 뒤 기존 로그 AI advisor를 호출한다. OA↔VWP 전달은 DB만 사용한다. VWP 관리 프로필은 VWP 전용 `SANITY_VWP_AI_PROFILES_FILE`에 두며 OA/Area 설정으로 복사하지 않는다. 기존 VWP 로그 작업자 DB 설정을 재사용한다.
- 기존 로그 AI가 선택한 auth mode를 따른다: managed connection/기존 user mode는 해당 OA actor의 기존 개인 token store, server mode는 기존 Log AI server 설정을 사용한다. 토큰은 Area queue에 저장하지 않는다.
- 같은 숫자 비교 재요청은 기존 수치·frozen 입력·이력을 유지하며, actor/선택 연결·모델/config/credential pin이 달라지면 해당 문맥의 새 AI run을 만든다. 명시적 failed-job 재실행은 원래 actor와 저장 pins만 사용하며 credential 변경 후에는 새 비교 AI run 또는 rejudge가 필요하다.
- 위 2026-11-13 lifecycle 관찰은 당시의 선택형 Area Bearer endpoint에 대한 역사 기록이며 현재 설정·인증 안내가 아니다. 별도 2026-11-16 통제 proof와 그 한계는 아래에 기록한다.

## Area shared Log AI 경로 통제 proof — 2026-11-16

- 별도 폐기 PostgreSQL 18.6에 기존 Sanity 4개와 Area 정확히 2개 테이블을 설치하고 제한 비소유 계정을 사용했다. 실제 VWP 실행 문맥에서 managed Log AI/Area가 동일한 모델 profile·API·auth·한도를 사용함을 loopback HTTP 49건으로 확인했다. Bearer, Bearer+x-client, x-client-only와 Chat Completions/Responses 경로를 포함한다.
- 선택된 managed 연결 비활성화, credential revision 회전, Area grant 회수, profile/config 변경은 전송 전 또는 응답 후 결과 적용 전에 차단됐다. managed connection/default 오류는 유효한 legacy 설정이 있어도 전송하지 않고 legacy로 fallback하지 않았다. 무선택·task-default 미설정의 기존 legacy 경로에서는 server credential 및 기존 global UserTokenStore 경로가 각각 동작했고 token은 Area payload에 없었다.
- 실제 `Service.compare` → 일반 DB queue → `consume_once`에서 수치 comparison과 AI run이 완료되고 79 metric rows를 저장했다(25 domain requests). 임의정밀도 수치 `10.123456789012345678901234567890123456789 → 12.123456789012345678901234567890123456789`, Δ `2.000000000000000000000000000000000000000`를 보존했다. AI를 사용할 수 없는 별도 비교도 numeric 완료, 정확한 AI 실패와 outbound 0건을 보였다. 같은 수치 비교는 ID/frozen inputs를 보존하며 actor/credential 변경은 새 AI run, A→B→A도 이전 run을 참조하는 새 context run을 만들었다.
- 기존 strict-JSON rejection test 1개 통과, 신규 test/fixture/script 파일은 없다. 이 proof는 통제된 protocol 응답이며 실회사 모델 품질/SDK 검증이 아니다. profile는 in-memory `ProfileStore` injection으로 검증했고 실제 profile 파일의 권한/소유자 검사와 fresh canonical HTTP server/lifespan 경로는 실행하지 않았다.
