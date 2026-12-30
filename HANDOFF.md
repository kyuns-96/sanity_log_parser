# Design Atlas 인계

Canonical 저장소는 현재 프로젝트 루트다(이전 환경 `/home/coder/workspace/design_atlas`에서 이전). 현재 조회·수정 권한 정책은 **2026-12-10 사용자 결정(Read RBAC — 관리자 포함 배정 프로젝트 `MEMBER`만 조회·수정)**을 따르며, 아래 날짜별 기록은 각 시점의 구현·검증 이력이다.

## 최신 현황 요약 · 2026-12-30

- **통합 5대 영역:** 공통 프로젝트·블록·버전·권한(`MEMBER` Read RBAC) 위에서 ① **Sanity 로그 검토 + Circuit/GCA Schematic**(`oa/circuit/`, `common/circuit/`, `vwp/circuit/`), ② **Area · Power 비교·다중 버전·NET_VER 자동 추적·AI Triage**(`common/oa/vwp/vwp_bridge/area_power/`, `DAAP1` 바이너리 팩), ③ **Timing · STA 분석**(`common/oa/vwp/timing/`, `bin/timing`, `DATIM1`/`DATIM2` CAS/역델타, Floorplan STA 공간 오버레이), ④ **Floorplan 리뷰 · TOP Planning**(`common/oa/vwp/floorplan/`, 표준 7팩 + CAS/`DAFPDLT1` 역델타, AI 커맨드 `131/40 + 32/5` + Python 샌드박스, Auto-Placement/Golden-10 VLM B2B/Mini-DRC, Mermaid Data-path, Visio `.vsdx` 입출력·TOP 자동 파티셔닝, Create-Only Confluence 게시), ⑤ **버전 · 자료 현황**(`/?page=versions`)을 제공한다.
- **Rust 네이티브 가속 커널:** `rust/floorplan_rs/` → `common/floorplan/_floorplan_rs.abi3.so`(`manylinux_2_28` `GLIBC <= 2.28`, `abi3-py39`, static `zlib`)로 DEF/LEF/CTS/Scan/Routing/Circuit/STA/Area-Power/Sanity/Auto-Placement/CAS 델타 핫패스를 가속한다([rust/floorplan_rs/README.md](rust/floorplan_rs/README.md)).
- **실행·DB 구조:** AI 작업자는 연결 위치(`worker_site`)에 따라 OA(`oa.ai_worker --site oa`, `oa.serve` 자동 감독 + Floorplan Auto-Placement 큐)와 중앙 VWP(`--site vwp`)로 분리 실행한다. DB는 Sanity 4테이블(`002`~`010` 필수 + 선택형 `011`~`015`), Area/Power 2테이블(`di_area_power_csv`, `di_area_power_tracking_record`), Design Artifact(`di_design_artifact` + 선택형 `di_design_cas_chunk`, `db/design_artifact/00..08`)를 사용한다.
- **검증 원칙:** 2026-12-07 사용자 지시에 따라 데스크톱 **`1920×1080` 단일 해상도**만 검증하며 모바일 검증은 수행하지 않는다. 백엔드 `run_tests.py`는 `.venv` 기준 `quick` 60 / `regression` 65 / `full` 78개다([TESTING.md](TESTING.md)).
- **모듈 경로 안내:** 과거 `area_power/*`와 `oa/dashboard/src/areaPower/*`는 서버 역할별 패키지(`common/area_power/`, `oa/area_power/`, `vwp/area_power/`, `vwp_bridge/area_power/`, `docs/area_power/`, `oa/dashboard/src/features/area-power/`)로 통합 정리되었다.

---

## 과거 단계별 인계 이력 (2026-11)

> [!NOTE]
> 아래 2026-11 절들은 당시 로컬 개발 호스트(`/home/coder/workspace/design_atlas`, `code-server` 8080 프록시, 당시 `1920×1080`·`5120×2160`·`390px` 확인 등)와 마일스톤별 검증 기록을 보존한 역사 로그다. 현재 실행·배포·권한·검증 기준은 [README.md](README.md), [DEPLOYMENT.md](DEPLOYMENT.md), [TESTING.md](TESTING.md), [docs/area_power/README.md](docs/area_power/README.md)를 따른다.

### 2026-11-23 · 프로젝트 비교 2단계 구현 및 역할 명칭 정비

**인계 상태는 2단계 핵심 구현·로컬 검증 완료다.**
- **역할 명칭 범용화:** 추적 문서 전반에서 `Codex` 역할 호칭을 `외부 설계 AI`로, `WAITING_FOR_CODEX`를 `WAITING_FOR_EXTERNAL_AI`로, `[Codex 디버깅 요청]`을 `[외부 설계 AI 디버깅 요청]`으로 통일했다. 기존 코드 심볼(`devtools/sanity_codex_mock.py`, `codex_mock_enabled` 등), 과거 브랜치명 및 `artifacts/internal-handoff/old/` 이력은 보존했다.
- **2단계 NET_VER 자동 추적·결과 메일 구현** ([설계서](docs/superpowers/specs/2026-11-23-area-power-net-ver-tracking-design.md)):
  - **공유 도메인·후보 선별** ([common/area_power/tracking/](common/area_power/tracking/models.py), [common/area_power/triage/](common/area_power/triage/selection.py)): 자동 후보 선별의 면적 기준(증감률·최소 면적)을 `total_area`에서 **`logic_area` + `pwr_all_total_mw`**로 전환했다. 프로젝트명=블록명 Full-chip 인식, Typical 대표 전력 vs 동일 조건 전력 분리, 목표 전력 초과 독립 판정, 승인된 예상 변화 범위(`tracking_expectation`) 코드 대조, 마감 시각/시간대(기본 실제 netlist 도착일 + 7일, `18:00` `Asia/Seoul`, 프로젝트별 변경 가능) 계산을 구현했다.
  - **중앙 VWP 자동 실행·마감** ([vwp_bridge/area_power/tracking/](vwp_bridge/area_power/tracking/dispatch.py), [ingest.py](vwp_bridge/area_power/ingest.py), [triage.py](vwp_bridge/area_power/triage.py), [worker.py](vwp_bridge/area_power/worker.py)): 검증된 필수 corner CSV 업로드 즉시 자동 비교·AI 분석(추적 담당자 권한/인증 적용)을 기동하고, 수정본 검증 실패 시 직전 정상본을 유지하며 `last_failed_upload`만 기록한다. `generation` 검사로 늦게 끝난 이전 실행의 덮어쓰기를 차단하고, 매핑이 모호하면 `mapping_review` 대기 후 승인 시 기존 CSV로 이어간다. 블록 모든 필수 corner 완료 시 블록 담당자 개인 주소로 1통, Full-chip·전체 대상 블록 완료 또는 마감 중 빠른 시점에 `dedupe_key` 원자 잠금으로 TOP 요약 메일 1통을 OA 메일 큐에 요청한다. TOP 발송 후 수정본은 블록 담당자에게 재발송하고 현황에 `발송 후 수정`을 표시한다.
  - **OA API·메일 렌더링** ([oa/area_power/tracking/](oa/area_power/tracking/overview.py), [app.py](oa/area_power/app.py), [mail.py](oa/area_power/mail.py)): `/api/area-power/tracking/*` 라우트(프로젝트·블록 추적 설정, NET_VER 회차 등록/재점검, 활성화 전 미리보기, Design info AI 예상 범위 제안/승인, 발송 스냅샷 조회)를 추가했고 `vwp_bridge.area_power` import 금지 경계를 유지했다. 새 테이블·DDL 없이 기존 두 테이블(`di_area_power_csv`, `di_area_power_tracking_record`)과 `job_kind` 제약을 그대로 사용한다.
  - **대시보드 UI** ([TrackingOverview.tsx](oa/dashboard/src/features/area-power/TrackingOverview.tsx), [TrackingSettings.tsx](oa/dashboard/src/features/area-power/TrackingSettings.tsx), [ComparisonViews.tsx](oa/dashboard/src/features/area-power/ComparisonViews.tsx)): 프로젝트 비교 첫 화면이 상단 프로젝트 선택을 이어받아 **NET_VER 현황** · **추적 설정** · **블록 결과 · 수동 비교** 보기를 제공했다(현재는 5개 탭으로 확장되고 `추적 설정`은 관리자 화면으로 이동). `?tracking_mail=...` 링크는 발송 당시 고정 스냅샷을 열며 최신 현황으로 이동할 수 있다.
- **검증 기록:**
  - `npm --prefix oa/dashboard run build` (`tsc --noEmit && vite build`) 통과.
  - `oa/area_power`의 `vwp_bridge.area_power` 미참조 정적 검사 통과, `AreaAccess` 권한 경계(읽기/쓰기/비인가 기준 차단) 메모리 검증 통과.
  - 독립 폐기 PostgreSQL 18 + 비소유 제한 DML 계정 + 기존 두 테이블 SQL(`01..04`)에서 10개 시나리오(schema readiness, GPU TT 즉시 분석·코드 예상 범위 대조·SS 미도착, 수정본 검증 실패 시 직전 정상본 유지, GPU SS 완료 시 블록 메일 1통 멱등성, Full-chip 88mW vs 목표 85mW 3mW 초과, 마감 도달 시 TOP 메일 원자 단일 발송 및 CPU `TT 미도착`, TOP 발송 후 수정본의 블록 메일 및 `발송 후 수정`·TOP 스냅샷 불변, OA `mail.consume_once` 메일 렌더링/접수, 활성화 전 미리보기) 통과. AI·메일은 메모리 대역이며 실제 외부 호출 0건, 폐기 DB는 종료·삭제했다.
  - 실제 built `?demo=1`을 Chromium 데스크톱 1920×1080과 5120×2160에서 확인(상단 프로젝트 상속, 3개 탭 전환, 활성화 전 메일 미리보기, 블록 결과 이동, JS 오류 0건, 가로 넘침 0건). 모바일 검증 및 신규 테스트 파일 추가 없음.
- **남은 운영 확인:** 마감 기본 시각·시간대(`18:00` `Asia/Seoul`)의 사내 정책 확정, 사내 VWP 모델의 판단 품질, 사내 메일 어댑터([corporate_mail.py](oa/integration/corporate_mail.py)) 연결 및 실제 메일 접수, 회사 SSO 실환경 검증.

### 이전 설계 인계 요약 · 2026-11-23 · 프로젝트 비교 자동 추적

**인계 상태는 설계 합의 완료, 2단계 구현 대기다.** 직전 기능 반영은 `873fed3742a4b91a482ef64d2f885cbabb5da445`(Area ↔ Gate Count), 설계 반영은 `9ea074a0e635284c59edad91c69af95174243b66`이다. 두 커밋 사이의 변경은 문서 네 개다. 다음 작업의 기준은 [NET_VER별 자동 추적과 결과 메일 설계](docs/superpowers/specs/2026-11-23-area-power-net-ver-tracking-design.md)이며, 기존 수동 비교·AI 분석은 [현재 제품 사용법](docs/area_power/README.md)에 있다.

### 구현 시작점

1. **NET_VER 현황과 추적 설정.** 프로젝트 비교 첫 화면에서 상단 프로젝트 선택을 이어받아 회차의 대상 블록, 필수 corner 도착 수, 분석 완료 수, 다음 조치를 보여준다. 프로젝트 기본 corner를 블록별로 한 개 이상 지정한다. 기본 마감은 실제 netlist 도착일 + 7일이며 프로젝트별로 변경할 수 있다. netlist 파일을 evidence로 보관하는 별도 과제는 보류 상태다. 현재 표를 블록 결과 상세와 수동 비교에 재사용한다. [현재 비교 화면](oa/dashboard/src/features/area-power/ComparisonViews.tsx)
2. **검증된 CSV에서 분석까지.** 현재는 CSV 검증·저장과 비교·AI 요청이 분리돼 있다. 승인한 기준 블록·corner별 실행을 고정하고, 현재 쪽은 같은 NET_VER·블록·REVISION·설계 단계·분석 조건의 최신 검증본으로 재분석한다. 수정본 검증 실패 시 직전 정상본을 유지한다. 매핑이 유효하면 재사용하고, 승인이 필요한 블록은 이미 도착한 CSV로 승인을 기다렸다가 이어간다. 중앙 VWP의 프로젝트 비교 AI는 추적 담당자의 권한으로 실행한다. [CSV 수신](vwp_bridge/area_power/ingest.py) · [비교 및 매핑](oa/area_power/service.py) · [AI 요청](oa/area_power/triage.py)
3. **판정과 메일.** 현재 엔진은 Total Area로 증가 후보를 고른다. 2단계는 Logic Area와 Total Power를 사용한다. AI가 Design info에서 제안한 증감 범위를 사람이 승인하면 코드가 적용 범위와 수치를 대조한다. 예상된 변화도 목표 전력 초과는 따로 알린다. 프로젝트 전체 전력은 프로젝트명과 블록명이 같은 Full-chip의 Typical 루트 값을 사용한다. 대표 조건이 바뀌면 Typical 간 차이와 실제 동일 조건의 차이를 구분한다. [후보 선별](common/area_power/triage/selection.py) · [OA 메일 처리](oa/area_power/mail.py)

### 완료를 판단할 흐름

- GPU에 TT·SS가 필수라면 TT 업로드 즉시 TT 분석을 시작한다. 두 corner의 분석이 모두 끝나면 **GPU 담당자 개인 주소**로 GPU 결과 한 통을 보낸다.
- **프로젝트 관리자·TOP 배포 목록**에는 Full-chip과 모든 대상 블록의 분석 완료 시점 또는 마감 중 빠른 시점에 NET_VER당 한 통을 보낸다. 마감에 SS가 없으면 GPU 행에 `SS 미도착`을 표시한다. 마지막 분석 완료와 마감이 겹치거나 작업자가 재시작해도 TOP 메일 요청은 하나다.
- TOP 발송 후 수정본은 해당 블록 담당자에게 보내고 현황에 `발송 후 수정`을 표시한다. 메일의 링크는 당시 입력·판정을 열고, 현황에서는 최신 결과로 이동한다.

**남은 운영 확인**은 마감 시각·시간대, 사내 VWP 모델의 판단 품질과 실제 회사 메일 접수다. 공개 저장소의 회사 메일 어댑터는 미연결 상태다. 이번 인계에서 확인한 범위는 설계·소스 연결과 문서 변경이다. 구현 검증은 관련 기존 검사와 데스크톱 흐름부터 수행하며, 새 테스트·fixture 작성에는 사용자 승인이 필요하다. [메일 연동 지점](oa/integration/corporate_mail.py) · [작업 지침](AGENTS.md)

## 제품과 접속

- 사용자 확정 제품명은 **Design Atlas**다. 공통 프로젝트·인증·사이드바를 사용하며 수치 주 화면은 **프로젝트 비교** 하나다. 업로드 이력과 경로 대응은 화면 안에 두고 AI·작업·알림·target·변경 설명의 독립 주 탐색은 제거한다. 별도 Area 프로젝트 재등록은 없으며 파란색 light/dark 테마를 유지한다.
- 사용자 접속 주소는 **http://127.0.0.1:8080/login?to=%2Fproxy%2F8000%2F** 다. code-server 로그인 후 공통 홈으로 돌아온다. localhost나 다른 SSH 로컬 포트로 안내하지 않는다. code-server 인증은 유지한다.
- 앱 토큰은 Git 제외 **`.env.integrated.local`의 `SANITY_DASHBOARD_TOKEN`** 이다. 파일은 coder 소유·0600이며 토큰·DSN 값을 문서/응답/로그에 복사하지 않는다. 로컬 토큰은 브라우저 탭 메모리에만 보관하므로 문서 새로고침 후 다시 입력한다.
- 현재는 명시적인 `local_token`과 실제 로컬 DB다. 회사 SSO 실패 fallback이나 합성 데이터 대체가 아니다. 회사 SSO 전용 로그 작업 화면과 로컬에서 조회 가능한 실제 수신 로그 대장을 구분한다.

## 하나의 업무 흐름

1. 홈에서 공통 프로젝트를 등록/선택한다. 운영 등록은 기존 관리자 권한을 따른다.
2. 프로젝트만 선택해 **프로젝트 비교**에서 저장된 기준을 조회/설정한다. A→B는 단방향이고 한 프로젝트에 기준은 하나다. CSV나 버전이 없어도 현재 프로젝트와 설정 안내를 표시한다.
3. 업로드할 블록을 등록하고 버전을 선언하거나 실제 수신 버전을 선택한다. 선언은 실제 `source_namespace`, NET_VER, REVISION, PRE/POST와 서버의 원천 identity 규칙을 사용한다. 기준 설정 때문에 임의 버전이나 보고서를 만들지 않는다.
4. 실제 CSV 업로드 전에 블록·버전의 **수치 분석 준비**로 공통 범위를 정확한 Area UUID에 연결한다. 업로드 이력 안의 metadata JSON을 PC CLI에 전달하며 corner는 파일 하나에 하나다.
5. 비교할 양쪽 Block·NET_VER·REVISION·corner·정확한 upload 실행을 선택한다. 같은 화면에서 다른 경로를 명시적으로 대응하고 hierarchy별 Area/Power·Δ·%를 읽는다. 기준·매핑·데이터가 없으면 unavailable이며 이름·최신 시각으로 추측하거나 0으로 채우지 않는다.

등록/선언은 보고서·수신 ECO·AI 결과를 만들어내지 않는다. POST의 선언 ECO는 실제 수신 ECO와 별도다. 원천 PRE→POST의 `source_pre_id`와 수치 계보 `previous_version_id`를 혼용하지 않는다. 기존 수신 버전의 계보가 없으면 준비 시 이전 버전 없음 또는 실제 이전 버전을 명시한다. 이름·정렬·최신 시각으로 추측하지 않는다.

## 저장·권한 계약

- 기존 Sanity 네 테이블과 신청한 **`di_area_power_csv`, `di_area_power_tracking_record` 두 테이블**을 유지한다. 새 테이블·앱 자동 DDL은 없다. Area 후속 SQL은 `db/area_power/`의 `<schema>`를 사내에서 치환하고 실제 생성/권한을 승인 후 적용한다. 사내 schema 실명·비밀은 요구하지 않는다.
- 네이티브 `WS_PROJECT`, `WS_BLOCK`, `WS_VERSION`이 공통 카탈로그다. 선언/계보는 `atlas.version.*`, 요청 재생 기록은 `atlas.command.*`, 정확한 버전 연결은 `design-atlas-v1.binding.*` 전역 `WS_CONFIG` 키에 저장한다. `WS_CONFIG`에 프로젝트/블록 FK를 붙이지 않는다. 네이티브 원천 버전 payload는 기존 수신 계약을 유지한다.
- 기존 Area UUID·원본 gzip·이력은 재작성하지 않는다. 과거 Area 버전은 프로젝트 공통일 수 있으므로 여러 네이티브 블록 버전을 같은 UUID에 연결할 수 있다. 로컬 운영자는 홈의 실제 기존 데이터 연결에서 UUID를 명시한다. 이름 자동 병합·사용자 자동 등록·권한 자동 부여는 없다.
- 운영은 로그인한 활성 SSO 사용자 중 **해당 프로젝트 멤버로 배정된 사용자**(관리자 포함, 별도 배정 필요)에게만 등록 프로젝트·블록의 로그·원문·Area 현재/기준 자료·고정 결과·Floorplan/Timing 아티팩트·다운로드·총계를 공개한다. 미배정 사용자는 공통 홈(`/`)에서 신청용 카탈로그(`/api/access/catalog`)만 보고 권한을 신청한다. 미인증·비활성 계정, 미등록 scope·binding과 비공개 인증값은 계속 차단한다. 관리자/프로젝트 배정·mutation intent·현재 권한 잠금은 유지하며 관리자 변경의 트랜잭션은 응답 전에 끝낸다.
- 프로젝트 기준은 기존 Area project의 `payload.baseline_project_id`와 `row_version` CAS로 저장한다. 추가 테이블·DDL·migration은 없다. 배정 회수는 해당 프로젝트의 조회·수정 권한을 모두 해제한다. 기준 변경으로 이전 결과를 재해석하지 않는다.
- Area commit 후 호스트 연결 기록이 실패하면 `409 PARTIAL`과 실제 Area ID를 반환한다. 분산 rollback이 성공했다고 표시하지 않는다. 명시적으로 다시 준비하면 같은 UUID의 연결 기록을 복구한다. 자동 재시도는 없다.
- OA↔VWP 업무 전달은 DB만 사용한다. CLI HTTPS 업로드·모델 API·사내 메일 어댑터는 별도의 외부 경계다. 로그와 수치 분석 엔진은 독립이며 `SANITY_*`, `AREA_POWER_*`, `bin/sanity`, `bin/area-power`의 수집 계약은 제품명 때문에 바꾸지 않는다.

## 현재 실행

- `DesignAtlas`: 새 루트, coder 사용자, loopback 8000, persistent. 원래 `SanityIntegrated`는 종료했다.
- 기존 Vite 개발 프로세스는 같은 `/absproxy/5173/` base로 새 루트에서 `DesignAtlasDevServer`로 복원했다. 사용자 접속은 위 code-server 8080 → proxy 8000 주소를 안내한다.
- `.venv-integrated`는 새 경로에서 다시 만들고 root requirements를 설치했다. 기존 사용자 `.venv`의 불완전한 링크는 덮어쓰지 않았다.
- 재부팅 자동 시작은 등록하지 않았다. Area Power VWP는 업로드·수치·AI를 단일 서버 프로세스로 처리하며 OA 메일만 별도 프로세스다. 현재 상시 실행하지 않는다. 역할별 실행은 [수치 엔진 README](docs/area_power/README.md)와 [배포 안내](DEPLOYMENT.md)를 따른다.
- 사용자 DB **`iat_dashboard_local`, `sanity_dashboard_local`은 보존 대상**이다. 검증 DB로 오인해 삭제하지 않는다. 실제 로컬 PostgreSQL 18.6에서 사용하며 앱 계정은 USAGE/DML만 가진다.
- 저장소 디렉터리를 이동하고 Git의 연결 worktree 8개를 native `git worktree repair`로 복구했다. 각 worktree의 경로·브랜치·내용은 이동하지 않았고 커밋/리셋하지 않았다. 옛 canonical 디렉터리의 runtime alias는 없다.

## 2026-11-10 제품 통합 검증 기록

- TypeScript 검사와 production frontend build 통과. 기존 대형 chunk·classic color-mode script 경고는 남아 있으며 억제하지 않았다.
- 별도 실제 PostgreSQL DB와 비소유 DML 계정에서 공통 생성/명령 재생·identity·동시 준비·선행 버전 검증·원천 PRE와 수치 계보 분리·선택 버전 조회 경계를 실행했다.
- 기존 프로젝트 공통 Area 버전 하나를 두 네이티브 블록 버전에 연결하고 UUID·payload·row version·블록 소유가 바뀌지 않음을 확인했다.
- 실제 DB 연결을 끊어 수치 commit 후 호스트 기록 실패를 만들고 PARTIAL의 정확한 UUID와 명시적 재준비의 중복 없는 복구를 확인했다.
- 기존 테스트 전용 SSO 어댑터와 실제 권한 DB로 관리자/멤버 경계·미승인 차단·권한 회수 후 404를 확인했다. 기존 SSO 위조 헤더/로컬 토큰 차단 회귀 1개도 통과했다. 회사 SSO 자체의 검증은 아니다.
- Chromium에서 프로젝트→블록→네이티브 버전 선언→수치 준비, 실제 UUID의 VWP metadata 생성, 선택 버전의 수신 로그 API 호출, SSO 모드 로그 작업 화면과 수치 왕복·뒤로/새로고침을 확인했다.
- 실제 code-server 로그인 복귀가 `/proxy/8000/`임을 확인했다. 파란색 light/dark, 390px 화면의 넘침 없음·drawer·JS 오류 없음, 명시적 합성 데모의 유지와 호스트 카탈로그 미조회도 확인했다.
- 이동 후 두 Area CLI 진입점의 help가 성공했다. 검증 DB/계정·임시 서버·브라우저 쿠키/탭을 정리했다. 사용자 DB에 합성 프로젝트를 넣지 않았고 새 테스트·fixture·mock·harness·검증 스크립트 파일을 만들지 않았다.

## 유지할 경계와 미검증

Hierarchy 누적 집계의 부모/자식 중복 합산 금지, logic_cells 분모·LLP 분리·CTS/logic power 포함 관계·mW·단일 corner·재실행별 새 upload·명시 snapshot/selection·과거 고정 입력을 유지한다. 결측/0분모와 split 자식의 과거 수치를 임의 생성하지 않는다. 수치는 코드, 변경 설명 판단은 AI다. AI 미설정/실패는 needs_review로 남기고 사람의 읽음·확인·해소를 초기화하지 않는다.

회사 DBaaS·SSO/실제 SDK·실데이터·AI 품질·사내 메일 서비스·Docker 이미지·대규모 성능은 미검증이다. 기존 PG18 포털 catalog 이슈를 해결한 변경은 아니다. 사내 연결·테이블 생성·권한 적용 완료를 로컬 검증으로 대신하지 않는다.

이전 사용자 수정분을 리셋하지 않는다. 원본 `inst_area_tracking/docs/csv_structure`와 기존 사용자 파일·`.swp`는 보존한다. 사용자 요청 없는 새 테스트/fixture/mock/harness/검증 스크립트와 임시 파일 우회는 금지한다. 기존 `set noswapfile` 설정은 유지한다.

## 2026-11-11 통합 제품 데모

- 사용자 요청으로 일반 `?demo=1`도 `DashboardNavigation`·`AtlasShell`·`AtlasHome`·공통 범위·기존 로그 작업 화면·Area/Power 화면을 함께 사용한다. 주소는 **http://127.0.0.1:8080/login?to=%2Fproxy%2F8000%2F%3Fdemo%3D1** 다. 기존 열린 데모는 새로고침해야 새 bundle을 사용한다.
- `AtlasDemo.tsx`는 명시적 데모에서만 lazy load되는 메모리 조합점이다. 실제 인증 config를 만들거나 SSO 신원을 위조하지 않는다. 기존 `workspaceDemo.ts`와 `workspaceDemoCatalog.ts`가 유일한 합성 카탈로그·계정·로그 상태다. `areaPower/demo.ts`는 그 카탈로그의 정확한 UUID와 배정 범위를 사용한다. 운영 실패/미설정에서 자동 선택하지 않는다.
- 초기 합성 프로젝트의 여러 버전·두 corner·재실행·고정 비교·target/mapping/change·알림·작업을 제공한다. 명시적 선택, 정확한 유리수 계산, 누적 hierarchy의 비중복 합산, revision/CAS, 재검토와 사람 상태 보존, 수치 작업 재실행 및 실제 gzip 다운로드가 메모리에서 동작한다. 원본은 기존 81컬럼 CSV 소비자로 검증했으며 산출 조건도 완전하다.
- 기존 seed ID와 로그/그룹/검토/PoR 기능은 유지한다. 새 버전 선언은 운영과 같은 identity 규칙을 사용하지만 보고서·수신 ECO·측정 파일을 제조하지 않는다. 선언 ECO와 수신 ECO는 별개이며, 수신 ECO가 없는 POST 화면은 무한 loading 대신 미수신 상태를 표시한다.
- 합성 계정 전환은 프로젝트 멤버 범위를 공통 홈·로그·수치에 같이 적용하고 보관 화면을 다시 만든다. 계정·편집·작업 상태는 새로고침 시 초기화한다. 사라진 임시 범위와 snapshot UUID는 초기 진입에서 정리한다. 데이터·권한·인증값을 브라우저 저장소나 실제 DB에 저장하지 않는다. 기존 테마 설정은 기존 UI 정책을 유지한다.
- 원본 CSV/metadata도 합성 자료이며 JSON의 UUID는 실제 VWP에 사용할 수 없다고 표시한다. AI·사내 메일 성공을 흉내 내지 않고 `model_called=false`, `needs_review`, 미발송 상태를 유지한다. 실제 서비스 종료 링크는 문서 이동이며 SSO 로그아웃을 호출하지 않는다. 회사 SSO 로그인·콜백·쿠키·어댑터와 서버/DB 코드는 이 데모 통합 작업에서 변경하지 않았다.
- TypeScript 검사와 production build가 통과했다. Chromium의 실제 code-server proxy에서 모든 공통 메뉴, corner 필터·재실행 선택·원본 gzip, 고정 비교와 합성 재검토, target 새 revision/보존 이력, mapping/change, 수치 재실행, 기존 PASS 로그의 분류·판정 화면을 확인했다. 새 프로젝트/블록/POST 선언과 입력 미생성, 합성 계정 격리, 뒤로 가기·재초기화, light/dark·390px drawer·넘침 없음도 확인했다.
- 실제 모델 코드의 메모리 요청으로 비중복 target 계산·정확한 delta, 다른 corner의 contextual 처리, 재검토 후 읽음/확인/해소 보존, 새 선언의 미수신 상태와 미배정 프로젝트 원본 차단을 확인했다. 브라우저 데모의 실제 업무/인증 API 요청과 JS 오류는 모두 없었다. 별도 비데모 진입은 여전히 정상 인증 화면이며 합성 toolbar가 없다.
- 새 자동 테스트·fixture·mock·harness·검증 스크립트 파일은 추가하지 않았다. 추가 모듈과 합성 자료는 요청받은 제품 데모 기능이며, 확인 코드는 메모리에서 실행했다. 검증 탭·인증 쿠키·다운로드는 정리했고 기존 사용자 DB와 실행 서비스는 그대로 유지했다.


## 사내 메일 Protocol 전환 — 2026-11-11

- 사용자 결정으로 SMTP 구현·`AREA_POWER_SMTP_*` 설정을 제거했다. 공통 `common/area_power/mail.py`(당시 `area_power/common/mail.py`)는 `MailSender.send(MailMessage) -> MailReceipt`와 미연결/명시 거부 예외만 제공하며 실제 프로토콜·SDK·인증·발신 계정은 가정하지 않는다.
- 회사 구현 지점은 `oa/integration/corporate_mail.py:create_mail_sender()`와 `oa/integration/company_mail/`다. `python -m oa.mail_app`이 명시적으로 어댑터를 주입한다. 기본 factory는 미연결 오류로 DB 접속·job 점유 전에 실패하며 성공/다른 전송으로 대체하지 않는다.
- 공통 기본 수신자는 `AREA_POWER_MAIL_RECIPIENTS`다. 요청 수신자가 있으면 우선하며 모든 수신자의 접수/거부를 정확히 대응해야 한다. 회사 서비스 접수는 실제 수신/열람 보장이 아니다.
- 새 이력은 `provider_accepted`, accepted/rejected recipients, 비밀 아닌 provider message ID를 사용한다. 과거 SMTP JSON 이력과 두 테이블은 그대로 보존하며 추가 DDL은 없다. 외부 호출 전 시도를 기록하고 결과 불명·일부 거부·접수 후 DB 기록 실패를 보존한다. 자동 재발송/점유 회수는 없다.
- 상세 계약과 OA 사내 AI 허용 범위는 [메일 연동](oa/MAIL_INTEGRATION.md), AGENTS·내부 AI 가이드·OA 역할 지시문에 반영했다. 회사 AI는 자기 어댑터만 구현하며 공통 worker·Protocol·composition root·SSO·SQL·UI는 변경하지 않는다.
- 검증: 기존 두 테이블 SQL을 설치한 별도 폐기 PostgreSQL 18.6 DB와 제한 DML 로그인으로 전체/일부 접수·전체 거부·명시 거부 예외·timeout·불완전 receipt·기본/누락/중복 수신자·접수 후 DB 완료 실패·미연결 CLI의 pending job 미점유를 확인했다. 발송 경계에서 별도 연결의 `FOR UPDATE NOWAIT`가 성공해 행 잠금이 해제됐음을 확인했고, 사람 읽음/확인/해소 상태와 자동 재호출 없음도 확인했다. 메일 제공자는 메모리 경계 대역이며 실제 외부 메일 호출은 0건이다. 폐기 DB·계정은 제거했고 사용자 DB는 변경하지 않았다.
- TypeScript 검사·production build와 실제 Chromium 데모의 수신자 입력 안내를 확인했다. SMTP 안내가 없고 사내 메일 미발송 안내를 표시하며 runtime JS 오류는 없었다. 회사 서비스 구현·실제 발송·배포는 미검증이다. 새 테스트/fixture/mock/harness/검증 스크립트 파일은 추가하지 않았다.

## 로그 검토 높이·메뉴 복귀 수정 — 2026-11-11

- 사용자 보고: 1920×1080·5120×2160에서 가로만 확장되고 세로가 짧으며, 다른 메뉴에서 로그 검토로 돌아오면 멈춤.
- 높이 원인: 통합 Workspace가 상세 main의 viewport 높이를 inline `auto`/최소 높이 0으로 덮어쓴 상태에서 부모 높이 전달도 없어 작업 열이 두 해상도 모두 최소 350px, 로그 목록이 100px로 축소됐다.
- 수정: `AtlasShell`의 활성 `data-page`와 데스크톱 flex 높이 전달을 사용해 공통 chrome을 제외한 실제 남은 높이를 채운다. 고정 헤더 높이 계산이나 ResizeObserver는 추가하지 않았다. 임베디드 main의 inline 높이 덮어쓰기를 제거했고 작은 폭의 기존 레이아웃은 유지한다.
- 멈춤 원인: React Activity 복귀 시 경로→선택 상태 적용과 이전 render의 선택 상태→URL 출력이 충돌했다. 운영 build에서 React #185, 개발 build에서 `WorkspacePage`의 `resetSelection`/경로 layout effect가 포함된 maximum update depth stack을 확인했다. 최초 URL rewrite 횟수만으로는 원인을 특정할 수 없었으며 개발 stack으로 좁혔다.
- 수정: `appliedRouteSearch`를 선택 상태와 함께 반영하고, 현재 경로 적용이 끝나기 전에는 URL 출력을 건너뛴다. 보관 기능을 끄거나 오류를 숨기거나 강제 새로고침으로 우회하지 않았다. SSO·서버·DB·worker는 변경하지 않았다.
- 검증: TypeScript 검사·production build 성공. 실제 Chromium의 같은 통합 데모 상세에서 1920×1080 작업 열 350→637px/로그 목록 100→351px, 5120×2160 작업 열 350→1717px/로그 목록 100→1431px를 확인했다. 두 크기 모두 document 크기가 viewport와 같아 전체 가로/세로 넘침이 없었다.
- 두 크기 각각 수치·AI 분석, 홈·프로젝트, 업로드·실행에서 로그 검토로 왕복하고 같은 보고서를 다시 열었다. 총 6개 메뉴 복귀 흐름이 응답했고 JS 오류는 0건이었다. 확인은 합성 자료를 사용하는 실제 UI 구성요소로 수행했으며 실제 사내 SSO/실데이터 검증은 아니다.
- 새 테스트/fixture/mock/harness/검증 스크립트 파일은 추가하지 않았다. 현재 실행용 정적 build에 반영했다. 발행 전 검증 기록이며 최종 merge·push SHA와 담당 조치는 `artifacts/internal-handoff/LATEST.md` 및 업데이트 003 인계문을 따른다. 이전 main `f87c1450016d1ec2b5e414f7a7bb5dc5d79c05e1`에는 이 수정이 없다.

## 검토 사이드바 유지·데스크톱 검증 원칙 — 2026-11-11

- 사용자 결정: 검토 상세에서도 사이드바를 유지한다. 사내 데스크톱 전용 시스템이므로 모바일 동작은 절대 확인하지 않으며 모바일 지원/개선을 추가 작업으로 추론하지 않는다. 루트 `AGENTS.md`와 대시보드 README에 검증 제한을 반영하고 장기 기억에도 저장했다.
- `Workspace.tsx`의 검토 중 사이드바 렌더링 제외, 접기 상태 제외, 폭 조절 비활성 조건을 제거했다. `studio-system.css`·`sidebar-layout.css`의 검토 중 폭 0/왼쪽 여백 0 강제와 접기 스타일 예외를 제거했다. 기존 모바일 제어 기능은 별도로 확장하지 않았다.
- 통합 화면은 `AtlasShell` 공통 메뉴만 사용하며 내부 메뉴를 중복 생성하지 않는다. 독립 Workspace는 기존 접기·폭 설정을 검토 중에도 사용하고 본문은 실제 사이드바 폭을 제외한 공간을 차지한다.
- 검증: TypeScript 검사·production build 성공. 실제 Chromium 데스크톱 1920×1080·5120×2160에서 통합 production 화면의 공통 메뉴 244px 유지, 내부 메뉴 0개, 수치·AI 분석 왕복 후 같은 보고서 재개방, JS 오류 0건을 확인했다. 앞서 수정한 작업 열 높이 637px·1717px도 유지됐다.
- 독립 Workspace는 Vite의 명시적 합성 자료 경로에서 두 크기 모두 메뉴 220px와 본문 시작점 일치를 확인했다. 1920×1080에서는 검토 중 접기·펼치기, 키보드 폭 조절 후 원래 폭 복원, 프로젝트 현황 왕복을 확인했고 JS 오류가 없었다. 실제 사내 SSO·실데이터 검증은 아니다.
- 모바일 viewport·기기 에뮬레이션·모바일 동작 검증은 수행하지 않았다. 새 테스트/fixture/mock/harness/검증 스크립트 파일은 추가하지 않았다. 현재 실행용 build에 반영했다. 발행 상태는 위 최신 인계의 확정 SHA로 확인하며 실제 사내 배포 완료와 구분한다.

## 공통 범위 접기·NET_VER/REVISION 분리 — 2026-11-11

- 사용자 요청: 상단 공통 범위를 접을 수 있게 하고 NET_VER·REVISION을 개별 선택하며 접었을 때는 개요만 표시한다.
- `AtlasShell.tsx`에 접기/펼치기 버튼과 프로젝트·블록·NET_VER·REVISION 개요를 추가했다. 기본은 펼침이며 접힘은 같은 탭의 메뉴 왕복 동안 유지한다. 선택 필드는 숨김 처리하고 선택값·URL·현재 보고서는 그대로 둔다. `atlas.css`는 기존 공통 색상과 같은 행 배치를 사용하며 접힌 높이만 줄인다.
- NET_VER는 현재 블록에서 중복을 제거하고 REVISION은 해당 NET_VER로 필터링한다. PRE/POST 표시와 기존 version UUID 선택은 유지한다. NET_VER 변경 시 REVISION·보고서·ECO 범위를 해제하며 REVISION만 해제하면 NET_VER는 유지한다. 프로젝트/블록 변경은 하위 선택을 초기화한다. REVISION 선택 전 NET_VER와 접힘은 임시 UI 상태이며 새로고침 보존 대상이 아니다.
- 공통 범위 context·API·DB·SSO·업무 버전 식별 계약은 변경하지 않았다. 기존 `selectScope`의 URL/보고서 범위 정리와 권한 확인 흐름을 그대로 사용한다.
- 검증: TypeScript 검사·production build 성공. 새 정적 build를 실제 Chromium 통합 데모의 데스크톱 1920×1080·5120×2160에서 확인했다. 두 크기 모두 범위 높이 83→53px, 작업 열은 각각 637→667px·1717→1747px이며 전체 document 넘침이 없었다.
- 두 크기에서 접힌 개요 값·숨긴 입력·선택/URL 유지·수치 AI 분석 메뉴 왕복 후 접힘 유지·다시 펼친 선택값 복원을 확인했다. 1920×1080에서는 NET_VER 변경 후 REVISION 후보 제한과 이전 보고서 범위 해제, POST/PRE UUID 선택, 뒤로/앞으로 복원, REVISION 해제 시 NET_VER 유지, 블록 변경 초기화를 확인했다. JS 오류는 없었다.
- 실제 사내 SSO/실데이터 검증은 아니며 모바일 검증은 수행하지 않았다. 새 테스트/fixture/mock/harness/검증 스크립트 파일은 추가하지 않았다. 현재 실행용 build에 반영했다. 발행 SHA와 담당 조치는 `artifacts/internal-handoff/LATEST.md` 및 인계 004를 따른다. 기존 main `6ab6feb8273aec3bbe0d43c6ccae0acbf70efe82` 및 인계 003에는 이 추가 기능이 없으며 수정 브랜치 발행과 main 병합을 구분한다.

## 사이드바 업무 대분류 — 2026-11-12

- 사용자 요청에 따라 `AtlasShell.tsx`의 메뉴를 로그 검토 / Area/Power 대분류로 묶었다. 로그 검토에는 기존 로그 검토·수신 로그 대장을, Area/Power에는 기존 구성·전력 업무 메뉴를 배치한다. 홈은 상단, 계정·관리는 하단의 공통 영역으로 분리한다.
- `atlas.css`에 그룹 제목·구분선·간격을 추가했다. 그룹 자체의 접기 기능이나 새 메뉴·라우트·권한은 추가하지 않았다. 관리자 메뉴는 로그인 확인 이후의 기존 관리자 표시값을 그대로 사용한다.
- TypeScript 검사·production build 성공. 실제 Chromium 통합 데모의 1920×1080·5120×2160에서 대분류 제목과 메뉴 소속, 선택 메뉴 하나만 강조, 프로필과 메뉴의 비겹침, 가로 넘침 없음을 확인했다. 두 크기 모두 Area/Power 수치·AI 분석 왕복 후 동일 로그 보고서를 다시 열었으며 공통 범위의 접힘이 유지되고 JS 오류는 없었다.
- 확인은 합성 자료를 사용하는 실제 UI 구성요소에서 수행했다. 실제 사내 SSO·실데이터 검증은 아니며 모바일 검증은 수행하지 않았다. SSO·DB·업무 API와 앞선 공통 범위 선택 기능은 변경하지 않았다. 새 테스트/fixture/mock/harness/검증 스크립트 파일은 추가하지 않았다.
- 현재 실행용 정적 build에 반영했다. 발행 상태는 위 최신 인계의 확정 SHA로 확인한다. 기존 main `6ab6feb8273aec3bbe0d43c6ccae0acbf70efe82` 및 인계 003에는 이 대분류와 앞선 공통 범위 추가 기능이 없다. 수정 브랜치 push가 main 병합·사내 배포 완료를 뜻하지 않는다.

## Area/Power 실제 테이블 이름 전환 — 2026-11-12

- 물리 테이블은 정확히 `di_area_power_tracking_record`, `di_area_power_csv`다. 공통 DB/readiness·OA 서비스/공통 catalog·VWP 분석/AI 조회와 수동 SQL 템플릿을 함께 전환했다. 컬럼 참고본은 `db/area_power/02_di_area_power_tracking_record.columns.sql`이며 이전 파일은 제거했다. 업무 컬럼·record_type·UUID/API·PC config/전송 계약은 그대로다.
- 독립 폐기 PostgreSQL 18.6·비소유 DML 로그인에서 새 두 테이블만 설치하고 readiness, canonical config CLI→실제 FastAPI 업로드 2건, gzip/SHA/범위/actor/ready snapshot·상태 GET·자동 선택 0개를 확인했다. 실제 OA catalog·선택 CAS·비교/AI 실행 dedupe·job 점유/종료·명시 비교/ingest 재실행과 VWP dedupe·version 조회/AI 미설정 실패 저장도 확인했다. 실제 AI·메일·SSO 호출은 하지 않았다.
- 승인된 실제 테이블/권한/필수 정의 준비 후 OA·중앙 VWP backend를 함께 전환한다. 앱 자동 DDL·사용자 DB rename/migration·옛 테이블 fallback은 없다. 동등한 기존 제약/인덱스 이름은 유지하며 승인된 누락 정의만 운영자가 적용한다. [DB 전환 안내](docs/area_power/database.md)를 따른다.
- 폐기 DB/로그인/자체 서버/임시 CSV·metadata·config는 제거했다. 사용자 DB·기존 OA 서비스·설정은 보존하고 재시작하지 않았다. 새 테스트/fixture/mock/harness/검증 스크립트 파일·모바일 검사·UI build·광범위 suite는 추가/실행하지 않았다. 회사 DB·SSO·실제 배포는 미검증이다. feature 발행과 main 병합은 별개이며 실제 SHA/담당 조치는 비공개 인계 006을 따른다.

## 프로젝트 비교 단순화 — 2026-11-13

- 기준 API는 `GET`/`POST /api/area-power/projects/{Area UUID}/baseline`이다. POST는 nullable `baseline_project_id`와 필수 `expected_row_version`을 받는다. 기존 인증 클라이언트의 POST mutation 계약과 SSO·프로젝트 권한을 변경하지 않았다.
- 모든 새 `previous_project` 비교와 교차 프로젝트 매핑은 저장한 기준을 검사한다. 당시 기준 ID/row_version·양쪽 upload/snapshot·mapping revision을 고정한다. 매핑 없는 루트/동일 이름 경로도 자동 연결하지 않는다. 정확한 upload의 hierarchy 조회 API로 같은 화면의 경로 선택을 지원한다.
- 폐기 PostgreSQL 18.6·비소유 제한 DML 로그인·기존 두 테이블에서 실제 FastAPI ASGI 경로의 인증·POST 저장/오류·CAS 동시 경쟁 200/409와 기존 multipart plain/gzip·SHA·원본 byte 보존·재업로드 별도 행·자동 선택 없음을 확인했다. DB 큐의 실제 `consume_once`로 비교 3개를 처리해 hierarchy instance area 2→4, Δ2/+100%, power 8→16 mW, Δ8/+100%와 대응/기준 누락의 null/unavailable을 확인했다. AI 미설정에 따른 AIError는 예상된 실패이며 수치 completed는 보존됐다. 실제 AI·메일은 호출하지 않았다.
- 권한 경계는 실제 `AreaAccess`/`AuthorizedDatabase`/서비스에 명시적인 메모리 grant context를 넣어 확인했다. 기준 권한 회수 후 기준 설정과 프로젝트 목록 모두 식별자를 가리고 현재 프로젝트는 유지했으며, 과거 결과·기준 원본·비교는 차단하고 해제/교체는 허용했다. 회사 SSO·실제 권한 저장소/HTTP 경로 전체의 회수 시나리오를 검증했다고 주장하지 않는다.
- 기준 파일 없는 비교의 dedupe도 지정 기준 UUID를 포함한다(row_version은 제외). 별도 폐기 PG18.6에서 현재 CSV 하나로 A→B와 A→C의 서로 다른 비교/고정 기준, C 반복·C 재저장 시 재사용, B 복귀 시 원래 B 재사용, B 권한 회수 후 C 생성/재사용과 기존 B 결과 불변을 좁게 확인했다. 이 추가 확인은 기존 backend 증거를 반복 실행하지 않았으며 자체 DB·제한 로그인은 정리했다.
- UI는 총 build 3회와 1920×1080·5120×2160 전체 viewport로 확인했다. 단일 표·sidebar·계층 펼침, 지정 기준의 방향성·고정 이력, 같은 corner 수치와 다른 corner의 Power contextual, 선택을 보존하는 갱신이 동작했다. %는 BigInt로 두 자리 표시하되 원래 전체 값은 title/접근성 설명에 보존했다. 십진수 corner 동일성·반올림 경계와 IEEE 범위를 넘는 정밀도도 실제 소스의 인라인 계산으로 확인했다. 브라우저 오류는 없었으며 모바일은 실행하지 않았다.
- 자체 폐기 DB·로그인은 정리했고 사용자 DB·설정·기존 서비스는 보존했다. 새 테스트/fixture/mock/harness/검증 스크립트 파일·모바일 검사는 추가/실행하지 않았다. 실제 발행 SHA·feature/main 병합 상태·최신 역할별 조치는 비공개 `artifacts/internal-handoff/LATEST.md`의 현재 기록을 따른다. 검증 기록 자체가 회사 배포 완료를 뜻하지 않는다.

## Area 업로드·상태 조회의 추가 인증 제거 — 2026-11-13

- 사용자 결정은 Area PC→중앙 VWP CSV 입력에만 적용한다. 업로드/상태 GET의 추가 인증과 CLI `--token`/`--actor`, `AREA_POWER_UPLOAD_TOKEN`/`AREA_POWER_ACTOR`를 제거했으며 대체 인증 SDK/Protocol·새 gate는 추가하지 않았다. 기존 launcher에서 제거한 옵션/환경변수를 빼고 URL·CSV/metadata만 제공한다.
- 사내 도달성을 신뢰하며 인증된 사용자별 업로드 추적은 제공하지 않는다. `uploaded_by`와 새 snapshot 작성자는 기술적 수신 서비스 `vwp_server`이고 임의 요청 헤더의 사용자명은 신뢰하지 않는다. 기존 OA 로그인·SSO·프로젝트 권한과 조회/다운로드/비교 보호는 유지한다. DB의 기존 두 테이블/NOT NULL 컬럼·이력은 바꾸지 않는다.
- 별도 폐기 PG18.6·비소유 제한 로그인에서 실제 CLI→loopback uvicorn→DB의 config/plain·명시적 gzip 업로드를 토큰/actor 설정 없이 확인했다. health/상태 GET 200, 기술 출처 고정·명시적 snapshot 재사용·원본 gzip/SHA 보존·자동 선택 없음·잘못된 CSV 422와 제거 옵션의 CLI 거부가 확인됐다. 기존 OA 미로그인 401와 미설정 SSO 차단은 그대로였다. 새 입력/fixture/검증 스크립트 파일 대신 메모리 FD를 사용했고 자체 서버·DB·로그인은 정리했다.
- 앞선 과거 업로드 token 401·수동 actor 검증은 당시 동작의 역사 기록이며 현재 설정 요구가 아니다. 이번 입력 경로 변경 때문에 UI build·기존 비교/DB 전수·모바일 검사는 반복하지 않았다. 실제 발행/역할 인계는 비공개 최신 LATEST 기록이 기준이고 사내 배포는 승인 운영자가 별도로 관리한다.

## 프로젝트 비교 현재 NET_VER·REVISION 동기화 — 2026-11-16

- 프로젝트 비교에서 현재 NET_VER·REVISION을 편집하면 상단 공통 범위와 양방향 동기화한다. 현재 Block은 비교 화면에서 읽기 전용이며 기준 쪽 Block·NET_VER·REVISION 선택은 독립적으로 유지한다.
- NET_VER 변경은 현재 REVISION을 명시적 미선택으로 비우고 해당 NET_VER의 유효한 후보만 제공한다. 현재 corner·upload·mapping/path 선택을 초기화하되 저장된 baseline 및 기준 쪽 선택은 유지한다. pending NET_VER는 접힌 공통 범위 요약에도 보인다.
- TypeScript 검사와 frontend production build가 통과했다. 실제 Chromium 통합 합성 데모 UI에서 1920×1080·5120×2160 두 데스크톱 viewport를 확인했다. local/top NET_VER·REVISION 양방향 선택, 후보 필터·미선택 상태, 현재 종속 선택 reset, baseline 선택 유지, collapsed summary를 확인했고 브라우저 오류는 없었다.
- 합성 카탈로그의 기존 multi-version·실행 파일을 사용했으며 baseline과 mapping 변경은 명시적 demo UI의 탭 메모리 내에서만 수행했다. 실제 사용자 DB·회사 SSO/실데이터 검증이 아니다. 모바일 검증이나 새 테스트/fixture/mock/harness/검증 스크립트 파일은 추가하지 않았다.

## 이름 기반 공통 카탈로그 등록 — 2026-11-16

- 프로젝트 등록은 이름·설명만, 블록 등록은 선택된 프로젝트와 이름만 요청한다. 서버가 결정한 canonical ID를 반환하며 같은 이름을 다시 등록하면 기존 항목을 사용한다. 클라이언트·collector는 이름에서 ID를 직접 만들지 않는다.
- ID는 프로젝트 이름의 `atlas-project-v1` 및 블록 이름과 canonical 프로젝트 ID의 `atlas-block-v1` 입력으로부터 deterministic하게 생성된다. 등록 시 기존 이름·ID를 먼저 보존하고, 정확한 이름 비교는 양끝 공백만 제거하며 대소문자·내부 공백·Unicode 정규화를 하지 않는다. 블록 이름 공간은 프로젝트별이다.
- 기존 catalog ID·이력·참조, native version-ID identity, `run.scope`의 canonical project/block IDs, Area UUID binding과 upload metadata 의미는 유지한다. 이름 재사용은 기존 메타데이터를 덮어쓰지 않으며 생성은 보고서·수집 결과를 만들지 않는다.
- 운영 SSO에서 새 request UUID로 기존 이름을 다시 등록하면 불변 `PROJECT_REUSE`/`BLOCK_REUSE` receipt를 기록한다. 같은 UUID 재전달은 기존 retry 의미를 유지하며 중복 receipt를 만들지 않는다. 중앙 VWP 작업자와 OA는 이 이벤트 형식을 이해하는 같은 릴리스여야 한다.
- 계약은 [SSO 관리 문서](oa/ACCESS_MANAGEMENT.md#5-api세션요청-보호)와 [대시보드 안내](oa/dashboard/README.md)에 반영했다. 이 인계는 SSO·운영 DB 검증을 주장하지 않는다.

- 자체 폐기 PostgreSQL 18.6과 제한 DB 역할로 project/block 생성 각 6개 동시 요청을 확인했다. 각각 1개 생성·5개 재사용·동일 canonical ID였고 revision 23까지 `PROJECT_REUSE`/`BLOCK_REUSE` 연속 이력, 같은 UUID replay 무추가 이벤트, 변경 payload의 `REQUEST_CONFLICT`를 확인했다. 기존 `legacy.project.Korean`/`legacy.block.cpu` ID, 등록/버전/Area 참조 payload 행, 권한 grant는 byte-for-byte/값 그대로 유지됐고, 기존 이름의 설명 변경은 `REQUEST_CONFLICT`였다.
- 격리된 `create_app(auth_mode=local_token)` HTTP와 자체 인증·폐기 DB proof에서는 이름만의 프로젝트/블록 create/reuse를 확인했고 `project_id`를 포함한 구형 입력은 400으로 거부됐다. 재사용 전후 version identity는 같았다. 당시 이 backend proof 동안 기존 services/user DB/private environment는 재시작·수정하지 않았다. 회사 SSO provider/SDK는 없어 SSO HTTP를 검증하지 않았다.
- 실제 built `?demo=1` 컴포넌트·메모리 adapter를 Chromium에서 확인했다. `8080` 연결이 거부되어 승인된 diagnostic `http://127.0.0.1:8000/?demo=1`을 사용했다; 이는 proxy path availability limit일 뿐 SSO provider/session availability와는 별개다. 1920×1080·5120×2160 CSS viewport에서 Atlas project form은 이름+설명, block form은 이름만 입력했고 두 화면 모두 수평 넘침/브라우저 오류가 없었다. 같은 이름 project 재등록은 기존 ID와 3개 카드 수를 유지했고, 서로 다른 프로젝트의 `Shared Engine` block은 다른 canonical ID를 받았으며 재등록은 중복을 만들지 않았다. 기존 `demo-atlas`/`demo-atlas-cpu`와 version identity를 통한 버전 선언·선택도 유지됐다. 상세 DOM/error 및 캡처는 세션 local proof `local://catalog-id-proof-2026-11-16.md`에 기록했다. 이는 명시적 in-memory demo이며 production DB·SSO·collector 검증이 아니다. SSO `AccessAdmin` 화면과 `/api/admin/*` HTTP는 실제 SSO provider/session을 사용할 수 없어 실행·시각 확인하지 않았다.
- `npm run build`는 서로 다른 두 source state에서 각 1회, 총 2회 실행해 tsc/Vite PASS였다: 최초 자동 ID tree `24737a8`과 기존 동시 UI 문구 변경을 보존한 merged tree `61f4178`. 기존 변경 consumer methods 6개(파일: `tests/test_access_store.py`, `tests/test_submission_tokenless.py`, `tests/test_oa_ai_feedback.py`)는 실행하지 않았다. API/unit consumer 회귀 전체 PASS를 주장하지 않는다.
- Chromium proof 종료 뒤 parent가 OA 전용 controlled restart를 승인했다. 기존 Design Atlas Python PID `160443`은 SIGTERM으로 종료하고, 기존과 정확히 같은 wrapper/working directory/settings/port `8000`/launch arguments로 OA를 재기동해 Python PID `773976`이 `coder`로 실행됐다. Dashboard dev server 5173은 원래 PID `160574`로 유지했다. 기존 DesignAtlas source/API server의 startup이 완료됐고 새 `/`는 현재 `main-wI7B1EQG.js`를 참조했으며 JavaScript·CSS asset 응답은 200, unauthenticated `/api/atlas/catalog`은 401이었다. Private config는 정상 runtime input으로만 사용했고 열람·복사·출력·편집하지 않았다. 이 targeted restart는 앞서 끝난 demo proof 이후에만 수행됐다. 다른 services/DB는 재시작하지 않았고 existing DB writes는 없었다. 실제 회사 배포·SSO는 검증하지 않았으며 live OpenAPI schema는 관찰되지 않았다 (direct schema endpoint 404).
- 이후 기존 `013_CONCISE_UI_COPY` 변경을 보존한 main을 같은 shared branch에 fast-forward하고, 별도 승인된 추가 build 1회로 현재 `main-CAfdry-Z.js`를 제공했다. 변경된 것은 UI 문구·markup·unused imports뿐이며 backend/API/identity code는 최초 proof와 동일하다. 재시작 없이 실제 built memory demo를 1920×1080·5120×2160 CSS에서 좁게 관찰해 간결한 홈과 프로젝트 이름+설명/블록 이름 전용 form을 확인했다. 기존 seed Atlas만 선택하고 등록은 재실행하지 않았다. 수평 넘침·console/browser 오류 0, 13 GET·API 요청 0·non-GET 0·실패 응답 0이었다. 상세 proof와 6개 캡처는 `local://automatic-catalog-final-merged-ui-proof.md`; 초기 backend/등록 proof와 최종 presentation 관찰을 구분한다. 이 추가 단계에서 backend/5173 재시작·사용자 DB write·회사 SSO/AI 호출·새 test/fixture/mock/script는 없었다.

## Area/Power AI 이상치 분석 1단계 — 2026-11-17

- 사용자 결정: 사람이 적어 둔 NET_VER 업데이트 메모·프로젝트 변경 메모와 instance mapping을 근거로 AI가 이상치 instance를 골라 메일로 알린다. noise가 많을 초반에는 버튼으로만 실행하고, 결과를 화면에서 확인한 뒤 ‘메일 보내기’를 눌러야 요약 메일 한 통이 나간다. 업로드 시 자동 실행은 다음 단계다. 같은 프로젝트의 이전 NET_VER 비교(RTL 변경)도 대상이며, 등록한 주요 instance는 항상 분석한다. 공정이 같고 corner가 같으면 같은 library다.
- 설계와 계획은 `docs/superpowers/specs/2026-11-17-area-power-ai-triage-design.md`, `docs/superpowers/plans/2026-11-17-area-power-ai-triage.md`에 있다. 새 테이블·DDL·job kind는 없다(`judge`·`mail` job 재사용). 기존 지표별 판정 엔진·`/rejudge`·비교 표의 comparability는 그대로다.
- 구성: 공유 코어 `common/area_power/triage/`(후보·조상 묶기·진단 자료·응답 검증), OA 요청 `oa/area_power/triage.py`와 라우트, 중앙 VWP 실행 `vwp_bridge/area_power/triage.py`, 요약 메일 `oa/area_power/mail.py`, 화면 `TriagePanel.tsx`·`NotesPanel.tsx`와 비교 대상 전환·공정 입력·트리 판정 표시.
- 검증: 실제 코드를 메모리에서 실행해 후보 선별·조상/신규 묶기·기준 0·주요 instance 누락·상한, 응답 검증 가드, 메모 적용 범위(버전 구간·같은 NET_VER·프로젝트 누적·미연결 경고), 실행 흐름(정상·잘못된 응답·권한 변경 중단·입력 한도 분할·AI 미설정·후보 0·상한 초과), 요약 메일 본문을 확인했다. 모델 응답은 직접 넣었고 실제 모델·DB·메일은 호출하지 않았다. 백엔드 quick 60개 PG12 통과(Area 경로 미포함), tsc/production build, 합성 데모 1920×1080·5120×2160에서 버전 비교·메모/주요 instance 저장·미리보기·실행·트리 표시·항목 이동·메일 요청을 확인했고 JS 오류와 가로 넘침은 없었다. 데모는 AI·메일을 호출하지 않는다.
- 미검증: 실제 PostgreSQL에서의 실행 요청·작업 큐·judgement 저장·메일 job, 사내 모델의 판단 품질과 입력 한도, 실제 메일 발송(사내 `MailSender` 어댑터 필요), 회사 SSO에서의 NET_VER 조회, 대형 설계의 후보 수와 응답 시간. 새 테스트/fixture/mock/harness/검증 스크립트 파일은 추가하지 않았다.

## 대시보드 UI 개편 1차 (PR #47) — 2026-11-17

- 사용자 승인으로 PR #47(`codex/ui-refresh`, 별도 worktree 작업)을 main에 병합했다. 1920×1080 기준으로 글자 크기를 토큰 5개(11~15px, 현재 `global-shell.css`)로 통일하고, 홈을 프로젝트 › 블록 › 버전 세 열 선택과 상단 이동 버튼으로 바꿨으며, 버전·검사 대장과 수신 로그 대장, 로그 검토 상세의 밀도와 배치를 손봤다. 프런트엔드만 바뀌었고 Area/Power(당시 `src/areaPower/`, 현재 `oa/dashboard/src/features/area-power/`) 파일은 건드리지 않았다.
- 병합 전 확인: AI 이상치 분석이 들어간 main(`82b85d1`)과 시험 병합해 충돌 없음, tsc/production build 통과. 합성 데모 1920×1080에서 홈의 세 열 선택과 이동 버튼, 프로젝트 비교의 이전 버전 비교·메모 저장·AI 분석 실행·트리 판정 표시가 그대로 동작했고 JS 오류와 가로 넘침은 없었다. 병합 후 main에서 다시 build했다.
- PR 작성 측 검증(로그 검토 화면들의 직접 확인, 브라우저 테스트 5건)은 PR 본문 기록을 따른다. 그 기록대로 일부 기존 browser spec은 이 변경 전부터 실패한다. 실제 서버 데이터·회사 SSO·백엔드 테스트는 이 병합에서 실행하지 않았다. 프로젝트 비교 화면 안쪽의 글자 크기 통일은 다음 단계다.
