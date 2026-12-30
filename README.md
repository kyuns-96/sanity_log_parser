# Design Atlas

**설계 검사·변화·근거를 하나의 작업 공간에서**

Design Atlas는 공통 프로젝트·블록·버전을 기준으로 로그 검토와 구성·면적·전력 분석을 연결합니다. AI가 로그를 분류하고 문제 여부와 근거를 제안하면 사람이 최종 결정하며, 사용자가 선택한 확정 근거를 다음 판단에 활용합니다. 수치 변화는 코드로 계산하고 변경 설명의 적용 범위·설명 가능성은 별도로 검토합니다.

기존 Sanity 검사와 Area/Power 추적은 독립 분석 엔진으로 유지하되 제품·홈·범위 선택·탐색은 하나로 통합합니다. 사용자에게 별도의 Area 프로젝트를 재등록하게 하지 않으며 기존 데이터·권한·네 테이블과 두 테이블의 저장 계약을 보존합니다. 파란색 공통 light/dark 테마를 사용합니다.

[AI 판단 설계](AI_DECISION_DESIGN.md) · [모델 연결·실행](oa/AI_RUNTIME.md) · [VWP AI 작업자](vwp_bridge/AI_WORKER.md) · [설치·배포](DEPLOYMENT.md)

현재 실행 상태·공통 카탈로그·기존 데이터 연결은 [Design Atlas 인계](HANDOFF.md)를 따른다.

## 무엇을 할 수 있나요?

| 기능 | 현재 제공하는 동작 |
|---|---|
| AI 로그 분류 | 전체 로그로 초기 그룹·이름·짧은 요약·상세 분류 근거를 제안합니다. 요약을 먼저 읽고 전문을 펼쳐 검토하며, 사람이 이동·분리·병합·수정한 뒤 분류를 확정합니다. |
| 그룹별 AI 판정 | 확정 그룹의 전체 근거와 승인된 점검 기준·관련 사례를 비교해 PASS / FAIL / 보류와 이유를 제안합니다. 도구 원본 결과·AI 제안·사람 최종 판정을 각각 보존합니다. |
| 확정 사례 활용 | 사용자가 그룹별 등록 스위치로 선택한 분류·판정 근거만 다른 보고서의 AI에 제공합니다. 기본은 미등록입니다. 프로젝트·블록·버전이 다른 사례도 조건 차이를 비교하며, 과거 원문 열람 권한은 유지합니다. |
| OA·VWP 모델 관리 | 관리자가 연결을 추가·수정·삭제하고 허용 모델·기본 모델을 정합니다. 사용자는 연결·모델과 개인 인증값을 설정합니다. 삭제 후에도 과거 작업·판정 이력은 보존합니다. VWP 모델 주소와 게이트웨이 공통 설정은 VWP 프로필에 둡니다. |
| 대량 입력 처리 | 선택형 배치로 전체 로그·확정 그룹·보존 본문을 모델 예산에 맞춰 나누고 통합합니다. 전체 범위와 근거 검증을 통과한 뒤 최종 제안을 공개합니다. |
| 병렬 호출 | 관리자가 전체 호출 상한과 동시 작업 수를 지정합니다. 분류·판정 작업이 슬롯을 나눠 사용하고 완료 배치를 보존합니다. 기본은 8호출/4작업이며 기존 8 제한을 해제했습니다. [설정 안내](oa/PARALLEL_BATCHES.md) |
| AI 입력 최적화 | item별 `ai_fields`·원문/부가정보 전송 설정으로 판단할 필드를 선택합니다. 전체 원본은 DB에 보존하며 짧은 요청 ID를 서버에서 원본에 연결합니다. [설정 안내](oa/AI_INPUT_FIELDS.md) |
| 작업 현황·복구 | 카드에서 단계·완료량·배치당 평균 시간·병합 iteration·현재 그룹 수를 확인합니다. 진행 애니메이션, 안전한 재시도/재개와 작업 실행 기록 삭제를 제공합니다. 실제 삭제는 단일 계정의 기존 OA DELETE 권한이 필요합니다. |
| 검토 워크스페이스 | 공통 프로젝트·블록·NET_VER / REVISION을 유지하면서 로그와 수치를 탐색합니다. ECO·PoR·검토 이력, 파란색 light/dark 테마와 반응형 공통 사이드바를 제공합니다. |
| 프로젝트 조회·수정·정리 | 로그인한 활성 사용자는 프로젝트 멤버로 배정된 등록 프로젝트·블록만 조회·수정합니다(관리자 포함, 미배정 사용자는 홈에서 프로젝트 이름 확인·권한 신청만 가능). 관리자는 프로젝트 정보 수정·숨김/복구와 빈 프로젝트/블록 삭제, 필요 시 Kill Switch(하위 데이터 포함 강제 삭제)를 수행할 수 있습니다. |
| 버전 · 자료 현황 | 좌측 `버전 · 자료 현황`(`/?page=versions`)에서 프로젝트·블록별 모든 버전의 Sanity 보고서(PASS/WARN/FAIL)·Area 기준·Power 레이어 코너 적재 현황을 한 테이블로 조회하고, 행을 펼쳐 보고서/CSV 개별 삭제·다운로드·PoR 지정·버전 삭제를 바로 수행합니다. |
| 원본·근거 보존 | HTTPS 제출, 원본의 VWP private DB 보관, item별 파싱, 원문 위치·해시 검증을 연결합니다. 선택형 무손실 압축·근거 페이지·공유 본문 저장을 지원합니다. |
| 프로젝트 비교 · Area/Power | 프로젝트 A에 저장한 단일 기준 B 비교와 2~12개 다중 버전 비교/추이 차트를 지원합니다. Area 전용 CSV(61/57컬럼, `um2` 고정), 85/81컬럼 통합 CSV, 26컬럼 Power 전용 CSV·85→26 자동 계층 분리 저장, 무손실 바이너리 팩(`DAAP1`, Rust 가속), NET_VER 자동 추적·AI 이상치 Triage·메일 알림(Protocol)을 제공합니다. |
| Timing · STA 분석 | 좌측 `Timing · STA 분석`(`/?page=timing`)에서 `DATIM1`/`DATIM2`(CAS/역델타) 압축 바이너리 팩을 브라우저에서 해제해 MCMM QoR·시나리오 매트릭스, 위반 엔드포인트 Stage Delay Breakdown·SDC 스니펫 연계, Stage·ECO 추이 및 Floorplan STA 공간 오버레이 연동을 분석합니다. |
| Circuit · GCA Schematic | `common/circuit`·`oa/circuit`·`vwp/circuit`(`DAFPNETL`/`DAFPSDC1`) 기반으로 Sanity 검토(`GcaSchematicDrawer`)와 Floorplan Split View에서 RTL/DEF 구조적 회로도(Cone 슬라이싱·Flyline·상수 전파·AI 분석)를 탐색합니다. |
| Floorplan 리뷰 · TOP Planning | 좌측 `Floorplan 리뷰`(`/?page=floorplan`)에서 PnR·ECO 단계별 매크로·표준 셀(`DAFPCELL` v3 Vth/Drive)·히트맵(밀도/Vth/Drive/Power/STD Util/PPA Δ%)·배선(`DAFPNET1`)·물리 핀(`DAFPPIN1`)·PMK(`DAFPPMK1`)·CTS 클럭 트리(`DAFPCTS1`)·Scan/DFT(`DAFPSCAN`)·DB MCMM STA·Mermaid Data-path를 검토하고, Macro 배치 샌드박스(Auto-Placement·Golden-10 VLM B2B·Mini-DRC)·TOP Planning(Sub-block 폴리곤·버스 WL·Visio `.vsdx` 입출력·자동 파티셔닝)·체크리스트 Confluence 게시·AI 커맨드(Python 계산 샌드박스 포함)를 제공합니다. |

AI 제안은 사람이 확정한 결과와 구분합니다. 과거 사례가 없는 첫 report도 현재 로그와 확인된 기준으로 판단할 수 있어야 하며, 모델 호출 성공만으로 판단 품질 검증을 대신하지 않습니다.

## AI와 사람이 함께 만드는 판단 순환

1. **AI 초기 분류:** 현재 report의 전체 로그와 관련된 유효 확정 사례로 그룹과 분류 근거를 제안합니다.
2. **사람의 분류 확정:** 구성·이름·이동/분리/병합 이유를 수정하고 확정합니다.
3. **AI 그룹 판정 → 사람 확정:** 확정 그룹의 근거로 판정을 제안하고, 사람이 채택·정정한 이유와 적용 조건을 기록합니다.
4. **다음 판단에 활용:** 현재 유효한 사람 확정 사례를 검색해 다음 report에 제공합니다. 미확정 AI 초안을 정답 사례로 사용하지 않습니다.

현재 사례 검색은 단어·한글 n-gram 관련도와 유효성 검사에 기반합니다. 임베딩 기반 의미 검색이나 모델의 재학습을 완료한 것으로 표시하지 않습니다. 설계와 수용 기준은 [AI 판단 설계](AI_DECISION_DESIGN.md)에 있습니다.

## 실행 구조

**AI 작업자는 연결 위치(`worker_site`)에 따라 분리 실행합니다.** OA 모델(OA 연결) 작업은 OA 컨테이너/서버의 **`oa.ai_worker --site oa`**(`oa.serve`가 `OA_AI_WORKER=auto`로 자동 감독, Floorplan Auto-Placement 큐도 처리)가, VWP 모델(VWP 연결) 작업은 중앙 VWP의 **`oa.ai_worker --site vwp`**가 처리합니다. OA 웹은 인증·작업 등록·현황·사람의 검토를 담당합니다.

```mermaid
flowchart LR
    C["VWP 사용자 · CLI (sanity/area-power/timing/floorplan/circuit)"] -->|HTTPS 제출·업로드| B["중앙 VWP-bridge · 원본 보관·파싱·팩 적재"]
    B --> D[("PostgreSQL · Sanity 4 + Area/Power 2 + Design Artifact")]
    O["OA 웹 · SSO·검토·분석 화면"] -->|작업 요청·사람 확정| D
    D --> WO["OA AI 작업자 (--site oa)"]
    D --> WV["VWP AI 작업자 (--site vwp)"]
    WO --> MO["OA 모델 API"]
    WV --> MV["VWP 모델 API"]
    WO -->|검증된 제안·진행 상태| D
    WV -->|검증된 제안·진행 상태| D
    D -->|현황·결과 조회| O
```

Sanity의 VWP-bridge와 OA 업무 데이터 전달은 기존 PostgreSQL 네 테이블을 사용합니다. 선택형 Area/Power는 `di_area_power_csv`, `di_area_power_tracking_record` 두 테이블과 별도 namespace를 사용하며 Sanity 네 테이블을 바꾸지 않습니다. 블록·버전별 Floorplan·Timing·Circuit 바이너리 팩과 스크린샷 보관은 `di_design_artifact`(및 선택형 CAS 청크 테이블 `di_design_cas_chunk`)를 사용하며 상세 설치·마이그레이션은 [db/design_artifact/README.md](db/design_artifact/README.md)에 있습니다. 양쪽 업무 모두 OA↔VWP 전달은 DB뿐입니다. 모델 API 호출과 사용자 CLI의 HTTPS 제출/업로드는 이 DB 경계와 별도입니다.

| 실행 위치 / 역할 | 코드 | 책임 |
|---|---|---|
| VWP 사용자 환경 | [`vwp/`](vwp/README.md), `bin/{sanity,area-power,timing}`, `vwp.{floorplan,circuit}` | 완료된 report·CSV·STA·DEF/LEF·Netlist 수집·추출과 제출/업로드. DB·모델 계정을 사용자에게 배포하지 않습니다. |
| 중앙 VWP-bridge | [`vwp_bridge/`](vwp_bridge/README.md), `vwp_bridge/area_power/` | HTTPS 접수, 원본 DB 보관, parser 실행, Area/Power·Floorplan·Timing·Circuit/CAS 적재 및 AI/비교 worker |
| OA / VWP AI 작업자 | [`oa/ai_worker.py`](oa/ai_worker.py) (`--site oa\|vwp`) | 전체 입력 복원, 사례 검색, 배치 계획, OA/VWP 모델 호출, 결과 검증·저장, Floorplan Auto-Placement 큐 처리 |
| OA 웹·수신기 | [`oa/`](oa/README.md), [`oa/dashboard/`](oa/dashboard/README.md) | SSO·현재 권한, 제출 범위 확정, 작업 등록·조회, 사람 검토·이력, Area/Power·Timing·Floorplan·Circuit 분석 API/UI |
| 공통 계약·Rust 커널·DB | [`common/`](common/README.md), [`rust/floorplan_rs/`](rust/floorplan_rs/README.md), [`db/`](db/README.md) | 설정·검증·DB 계약, `_floorplan_rs` 네이티브 가속 커널(`GLIBC <= 2.28`), 승인된 증분 SQL |
| 개발·합성 검증 | [`devtools/`](devtools/README.md), `tests/`, `tools/` | 독립 mock DB, 합성 report·모델 응답, 회귀·화면 검증 |

### 모델 연결과 실패 처리

- **관리자:** OA 연결에는 전체 모델 URL·같은 모델의 보조 URL·인증 방식·모델 목록·기본 모델·토큰 발급 링크·한도를 설정합니다. Bearer, `x-client-api-key`, 둘을 함께 쓰는 게이트웨이를 지원하며 Bearer 단독 연결에 클라이언트 키는 필요하지 않습니다.
- **VWP 연결:** 실제 URL·게이트웨이 공통 클라이언트 키·CA는 VWP의 비공개 프로필에 보관합니다. 관리자는 프로필·허용 모델·기본 모델과 선택형 HTTPS 발급 링크를 정하고, 승인된 각 사용자는 OA에서 본인의 개인 인증값을 등록합니다. 공용 모델 토큰이나 다른 사용자 키로 대체하지 않습니다.
- **전송:** 모델 API는 HTTP/HTTPS와 지원되는 Chat Completions / Responses 형식을 사용합니다. 추가 클라이언트 식별이 필요한 게이트웨이는 Chat Completions만 지원합니다. HTTPS 인증서·호스트명 검증은 유지하며, 보조 URL은 요청 전 연결 수립 실패에만 사용합니다. 제출 전송과 토큰 발급 URL은 계속 HTTPS입니다.
- **재시도:** 최초 시도 이후 실패한 호출당 최대 5회 추가 시도합니다. 전송 전 연결 실패, 명확한 HTTP 429/500/502/503/504, 완전히 수신한 응답의 지원되는 형식·검증 오류가 대상입니다. 성공한 배치는 재사용하고 실패한 시도도 전체 호출 한도에 포함합니다.
- **재개:** 조건을 충족한 실패나 호출 중이 아닌 취소는 원래 요청자가 최대 20회(`MAX_RESUMES = 20`) 재개할 수 있습니다. 배치는 완료한 저장 지점부터, 단일 호출은 전체 입력으로 다시 실행합니다. `UNKNOWN` 배치도 미완료 호출의 중복 가능성을 원래 요청자가 확인하고 명시적으로 승인하면 저장 지점에서 복구할 수 있습니다. 이미 끝난 배치는 재호출하지 않습니다. `UNKNOWN` 단일 호출과 `AI_BATCH_LIMIT`은 복구하지 않습니다. 자동 재전송은 없으며 현재 권한·입력·설정·사례·개인 인증을 재검증하고 전체 호출 예산을 유지합니다.
- **진행률:** 배치의 현재 단계/라운드를 기준으로 표시합니다. 완료 호출이 2회 이상 쌓였을 때만 해당 단계의 예상 종료 시간을 계산하며, 작업자 응답 없음·조회 실패·재시도 대기에는 ETA를 숨깁니다. 전체 작업의 종료 시간을 보장하지 않습니다.

정확한 설정·제한은 [AI 실행 계약](oa/AI_RUNTIME.md), [배치 처리 계약](oa/BATCHED_CLUSTERING.md), [VWP 작업자·프로필·복구 안내](vwp_bridge/AI_WORKER.md)를 따릅니다.

## 빠르게 화면 보기

회사 SSO·모델 없이 합성 검증 앱으로 화면을 확인할 수 있습니다. Node.js는 [`oa/dashboard/.nvmrc`](oa/dashboard/.nvmrc)의 **20.18.0**을 기준으로 하며, 의존성은 lockfile로 고정합니다.

```bash
npm --prefix oa/dashboard ci
npm --prefix oa/dashboard run dev
```

개발 서버는 `/api`를 로컬 `127.0.0.1:8000`으로 전달합니다. 화면을 확인하려면 [합성 검증 앱](oa/WORKSPACE.md)을 먼저 실행한 뒤 브라우저에서 **http://127.0.0.1:5173/** 에 접속합니다. 별도의 모델 인증값은 필요하지 않습니다. 테마·사이드바 폭 같은 화면 설정은 브라우저에 별도로 저장합니다.

운영 SSO 화면은 `/?page=workbench`, 업무 API는 `/api/workbench/*`입니다. `/workspace`는 [별도로 실행하는 합성 검증 앱](oa/WORKSPACE.md)이며 운영에 자동 마운트하지 않습니다. 기존 번들 검토·CLI와 합성 자료 예시는 [화면 안내](oa/dashboard/README.md)와 [개발 도구](devtools/README.md)를 참고하세요.

## 설치와 사내 배포

Python **3.10 이상**, PostgreSQL **12.1 이상·UTF-8**을 전제로 합니다. Node.js는 화면 빌드·개발에 사용합니다. PostgreSQL 18의 알려진 호환 문제는 아래 검증 상태를 확인하세요.

선택형 Area/Power를 함께 실행하면 Python **3.11 이상·PostgreSQL 18.6**과 `AREA_POWER_*` 설정을 사용합니다. 이 모듈의 준비가 Sanity 포털 도구의 PostgreSQL 18 호환 문제 해결을 뜻하지는 않습니다.

### 1. 의존성과 비공개 설정 준비

아래는 전체 개발·검증 환경의 설치 예입니다. 서버 배포에서는 [역할별 의존성](DEPLOYMENT.md)을 사용합니다.

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

설정 예제는 [OA](oa/.env.example), [VWP-bridge](vwp_bridge/.env.example), [VWP AI 작업자](vwp_bridge/ai-worker.env.example)에 있습니다. 실제 설정은 **각 서버의 저장소 루트 `.env` 또는 프로세스 환경**에 두며, 예제 디렉터리 안의 `.env`는 자동으로 읽지 않습니다. 실제 접속 정보·토큰·인증서·회사 report는 Git이나 `VITE_*`에 넣지 않습니다.

기본 DB 모드는 `SANITY_DB_ACCESS=postgresql`이며 psycopg2로 직접 접속합니다. 제한 계정을 분리하는 기본 계약과 별도로, 사용자가 확인한 공유 계정을 활용하는 VWP AI 작업자 배포 구성에는 `SANITY_DB_ALLOW_SINGLE_ACCOUNT=true`를 명시합니다. 공유 계정 모드는 OA/VWP 간 DB 권한 격리를 제공하지 않습니다. TLS·DSN 우선순위·권한은 [DB 연결 인계](db/CONNECTION_HANDOFF.md)를 따릅니다.

### 2. 기존 DB의 적용 상태 확인

| 테이블 | 역할 |
|---|---|
| `sanity_vwp_data` | VWP 원본·파싱 근거·분석 |
| `sanity_oa_data` | 수신·작업·검토·확정 사례·변경 이력 |
| `sanity_vwp_to_oa` | 분석·전체 근거·응답 전달 |
| `sanity_oa_to_vwp` | 요청·수신 응답 전달 |

최초 신청 form과 증분 SQL을 구분하고, **이미 적용한 SQL이나 테이블 생성을 반복하지 않습니다.** HTTPS 제출·DB 원본 보관은 010까지의 관련 계약을 사용하며, 011~014는 무손실 압축·근거 페이지·공유 본문·압축 `RAW_CHUNK` 저장의 선택형 변경, `015_sanity_read_performance.sql`은 선택형 OA 조회 인덱스입니다. 호환 코드 선배포와 DBA의 적용 검토가 필요하며 앱이 DDL·기존 데이터 변환을 자동 실행하지 않습니다.

실제 순서와 설치 상태 확인은 [DB 안내](db/README.md)와 [읽기 전용 설치 점검](db/INSTALLATION_CHECKS.md)을 따릅니다. 모델·작업자 업데이트 자체에는 새 migration이 필요하지 않습니다.

### 3. 화면과 작업자 실행

```bash
# OA: 화면 빌드 후, 회사 SSO 어댑터·권한 설정이 준비된 환경에서 실행
npm --prefix oa/dashboard ci
npm --prefix oa/dashboard run build
.venv/bin/python -m oa.sso_app
```

직접 실행은 loopback의 `http://127.0.0.1:8000`을 사용합니다. 사내 Nginx 뒤의 OA 배포는 [CI/CD Docker 안내](docker/README.md), 제출·파싱·OA 수신기는 [HTTPS 제출 실행 안내](vwp/HTTPS_SUBMISSION.md)를 따릅니다. SSO·OWNER·회사 parser의 미구현 보호 상태는 유지합니다.

```bash
# OA: OA 연결(모델) 작업용 — Docker(`oa.serve`)에서는 OA_AI_WORKER=auto로 자동 동반 실행
.venv/bin/python -m oa.ai_worker --site oa --interval 2

# 중앙 VWP: VWP 연결(모델) 작업용 — 같은 릴리스·DB·승인 기준과 필요한 인증 설정을 준비한 뒤 별도 실행
.venv/bin/python -m oa.ai_worker --site vwp --interval 2
```

OA 또는 VWP 개인 인증값을 처리하려면 웹과 작업자에 같은 암호화 키를 안전하게 주입합니다. VWP 모델은 `SANITY_VWP_AI_PROFILES_FILE`의 비공개 프로필과 허용 사용자 설정을 사용하며, 프로필에 공용 모델 토큰은 넣지 않습니다. 직접 실행에서 OA 모델만 사용하면 VWP 프로필은 선택 사항이지만, 제공된 Compose 구성은 빈 목록이라도 올바른 프로필 파일이 필요합니다.

기존 OA AI 작업자를 전환할 때는 진행 중 호출과 저장 상태를 확인하고 같은 버전으로 교체합니다. `oa.main work`, 제출·파싱·수신기는 별도 프로세스입니다. 전용 컨테이너·프로필 권한·전환·복구 절차는 [VWP AI 작업자 배포 안내](vwp_bridge/AI_WORKER.md)에 있습니다.

## 검증과 현재 확인 범위

사내 담당자는 [역할별 테스트 안내](TESTING.md)에 따라 아래 자기 명령만 실행합니다. 기본은 DB 없는 공개 계약과 자기 `company_*` 테스트이며, 다른 역할의 DB·포털·대용량 검사를 반복하지 않습니다.

```bash
.venv/bin/python run_tests.py --role oa
.venv/bin/python run_tests.py --role vwp-bridge
.venv/bin/python run_tests.py --role vwp
```

DB 검사가 필요한 OA·VWP-bridge는 별도 개발 머신에서 `db/tests/run_mock.py --role oa` 또는 `--role vwp-bridge`를 사용합니다. 역할 mock은 공개 대표 검사만 실행하며 회사 구현/비공개 fixture·통합 demo·scale probe는 포함하지 않습니다. 실제 파일 보안의 Termux 한계는 아래 미해결 기록과 같습니다.

외부 설계 AI는 관련 전용 검사와 기본 `quick`을 `--include`로 합쳐 같은 ID를 한 번만 실행합니다. 백엔드 `quick` 60개, `regression` 65개, `full` 78개(`test_area_power_ppa` 7개·`test_circuit_schematic` 5개·포털 66단계 1개 포함)이며, 브라우저 19개·컨테이너 11개·독립 DB 2개를 포함한 전체는 110개입니다. 프로필별 범위와 실행 준비는 [TESTING.md](TESTING.md)를 따릅니다. 기본 `quick`은 독립 DB 준비·종료를 포함해 3분 이내를 목표로 합니다.
```bash
# 선택 대상 확인 / 기본 회귀
.venv/bin/python run_tests.py --profile quick --list
.venv/bin/python run_tests.py --profile quick

# 별도의 새 로컬 PostgreSQL + 합성 입력·모의 AI 응답으로 통합 검증
.venv/bin/python db/tests/run_mock.py --profile quick --pg-bin /path/to/postgresql12/bin

# quick + 변경 기능의 전용 검사를 중복 없이 한 번에 실행
.venv/bin/python db/tests/run_mock.py --include tests.test_ai_rolling_batches --pg-bin /path/to/postgresql12/bin

# TLS 제출·페이지 복구·보존 본문까지 확인할 경우
.venv/bin/python db/tests/run_mock.py --profile regression --pg-bin /path/to/postgresql12/bin

# 필요할 때 전체 검증 (기존 DB나 회사 자료를 사용하지 않음)
.venv/bin/python db/tests/run_mock.py --profile full --pg-bin /path/to/postgresql12/bin

# 디스크 동기화를 유지하는 직렬 검증
.venv/bin/python db/tests/run_mock.py --profile quick --jobs 1 --durability durable --pg-bin /path/to/postgresql12/bin
```

mock 실행에는 로컬 PostgreSQL 서버 바이너리(`initdb`, `pg_ctl`, `postgres`, `psql`)가 필요합니다. 운영 기준인 PG12.1 이상 12.x를 `--pg-bin /path/to/postgresql12/bin`으로 명시합니다. 독립 DB를 만들며 사내 `.env`·접속 정보·실제 report는 읽지 않습니다. 일반 회귀는 외부 모델을 호출하지 않습니다. 별도로 명시하는 [실제 모델 합성 시험](oa/WORKSPACE.md)은 일반 회귀와 구분합니다. DB 테스트의 skip이나 `quick` 통과를 전수·운영 검증 성공으로 표시하지 않습니다.

mock 실행기는 CPU 가용량에 맞춰 최대 4개의 작업자 DB를 만들고 테스트를 분산합니다. `--jobs`로 병렬 수를 지정하며, 선택한 테스트와 실제 실행한 ID를 대조해 누락·중복·중도 종료를 검출합니다. 폐기용 mock 클러스터는 기본적으로 디스크 동기화를 끄며 `--durability durable`로 원래 동기화 동작을 선택할 수 있습니다. 이 설정은 운영 DB에 적용하지 않습니다. 자세한 격리·결과 파일·내구성 범위는 [DB 검증 안내](db/README.md)를 따릅니다.

- **PostgreSQL 18:** 포털 카탈로그 호환 문제가 미해결입니다.
- **Termux:** 실제 하드링크 생성과 root 소유 설정 파일이 필요한 기존 보안 테스트 2건은 사내 독립 Linux 실환경 검증 대기입니다. [`tests/test_submission_files.py`](tests/test_submission_files.py)의 로컬 합성 stat/소유권 검증 통과는 실제 하드링크·소유권 검증 완료를 뜻하지 않습니다. 보안 검사·기대값은 유지합니다.
- **사내 확인 대상:** 실제 report parser·SSO/OWNER·운영 DB/TLS·VWP 작업자 배포·컨테이너 실행·모델 API 호환성 및 판단 품질·속도·대량 처리 한도는 현장 검증이 필요합니다. 합성 데이터의 저장 규모나 모델 응답 mock만으로 운영 성능을 보장하지 않습니다.

세부 검증 원칙은 [AGENTS.md](AGENTS.md), 테스트 방법은 [역할별 검사](TESTING.md)·[DB 검증 안내](db/README.md)를 참고하세요.

## 더 알아보기

| 문서 | 내용 |
|---|---|
| [Design Atlas 사용 가이드 (단일 페이지 탭 통합본)](docs/tutorial/CONFLUENCE_GUIDE.md) ([HTML 원문](docs/tutorial/confluence/design_atlas_all_in_one.html)) | Confluence 1페이지 상단 버튼으로 7개 가이드를 전환하는 순수 CSS 탭 통합본 및 83종 합성 GIF·PNG |
| [Floorplan · TOP Planning 원고](docs/floorplan/tutorial/CONFLUENCE_DRAFT.md) ([통합 가이드 HTML](docs/tutorial/confluence/design_atlas_all_in_one.html)) | Floorplan 리뷰·오버레이·CTS·Macro 배치·체크리스트 Confluence 게시·TOP Planning·AI 커맨드 상세 튜토리얼 |
| [AI 판단 설계](AI_DECISION_DESIGN.md) | 초기 판단·확정 사례 검색·피드백·품질 수용 기준 |
| [AI 참고 근거 등록](oa/AI_EVIDENCE.md) | 기본 미등록·그룹별 분류/판정 스위치·선택한 근거만 공유·등록 해제 |
| [AI 실행 계약](oa/AI_RUNTIME.md) / [VWP 작업자](vwp_bridge/AI_WORKER.md) | 모델·인증·개인 토큰·작업·프로필·현황·재시도·복구 |
| [배치 처리](oa/BATCHED_CLUSTERING.md) | 전체 로그·그룹 판정·보존 본문의 분할·통합·예산·coverage |
| [제출 실행·삭제·그룹 규칙](oa/WORKSPACE_RUNS.md) / [전역 병렬 슬롯](oa/PARALLEL_BATCHES.md) | 동일 revision 이력·DB 물리 삭제·rule code 계층·여러 AI 작업의 동시 진행 |
| [HTTPS 제출](vwp/HTTPS_SUBMISSION.md) / [원본 DB 보관](vwp/DB_ORIGINALS.md) | 토큰 없는 접수·OWNER 범위 확정·파싱용 임시 복원 |
| [보존 원천](vwp/PRESERVED_SOURCES.md) / [본문 전달](vwp/PRESERVED_TEXT.md) | full.rpt·SDC 등의 불변 참조와 선택형 본문 분석 |
| [설치·배포](DEPLOYMENT.md) / [DB 연결](db/CONNECTION_HANDOFF.md) | 서버별 실행·설정·계정·권한·TLS |
| [DB 설치](db/README.md) / [저장 용량](db/TOTAL_STORAGE.md) | 기존 네 테이블·증분 SQL·선택형 무손실 저장·합성 측정 |
| [워크스페이스](oa/WORKSPACE.md) / [데이터 계약](PROTOCOL.md) / [요구사항](requirement.md) | 합성 앱·업무 모델·전송/검토 계약 |
| [사내 AI 작업 가이드](INTERNAL_AI_GUIDE.md) / [통합 인계](INTERNAL_AI_HANDOFF.md) | 역할별 허용 파일·회사 어댑터·오류 문의·수용 기준 |

사내 연동 AI는 작업 전에 [AGENTS.md](AGENTS.md)와 [INTERNAL_AI_GUIDE.md](INTERNAL_AI_GUIDE.md)를 읽고 자기 역할의 허용 어댑터만 구현합니다. 실제 회사 자료·비밀값은 외부 대화나 공개 Git에 올리지 않습니다. 예상 밖 오류나 보호 코드 변경이 필요하면 기존 문의 절차를 따릅니다.

수집·접수·파싱 성공은 검토 완료나 sanity PASS를 뜻하지 않습니다. 전체 근거·권한·개정·해시 검증이 실패하면 중단하며, 일부 결과·로컬 DB·다른 모델·데모로 자동 우회하지 않습니다. 원문 조회 권한과 자격증명 보호를 유지하고, SDC는 분석 자료로만 취급해 실행하지 않습니다. legacy 번들·CLI·VWP 규칙 제안 경로는 호환 기능이며 현재 전체 로그 AI 작업자와 구분합니다.

## Design Atlas 실행과 공통 카탈로그

기본 홈은 `/`다. 프로젝트를 한 번 선택하고 같은 사이드바에서 Sanity 로그 검토·수신 대장, **Area · Power 비교**, **Timing · STA 분석**, **Floorplan 리뷰 · TOP Planning**, **버전 · 자료 현황**을 연다. 공통 API는 `/api/atlas/*`, 업무 API는 `/api/workbench/*`(Circuit 포함), `/api/area-power/*`, `/api/floorplan/*`, `/api/timing/*`다. 회사 배포는 기존 SSO entry point·관리자/프로젝트 권한 계약과 `AREA_POWER_ENABLED=true`를 사용한다. 별도 Area 로그인·프로젝트 재등록·OA↔VWP HTTP 중계는 없다. 기준 저장은 기존 project payload를 사용하며 추가 DDL은 없다.

로컬 개발 호스트에서 실제 로컬 DB와 `local_token` 모드로 통합 실행할 때는 비공개 설정 파일(예: `.env.integrated.local`)을 로드한 뒤 `uvicorn`으로 기동한다. 접속·토큰은 비공개 설정 파일에서만 확인하며, 사내 SSO 실패를 이 모드로 대체하지 않는다.

```bash
set -a && source .env.integrated.local && set +a
.venv/bin/python -m uvicorn oa.dashboard_api:app --host 127.0.0.1 --port 8000 --no-proxy-headers --no-access-log
```

기준 설정에는 프로젝트만 필요하고, CSV 업로드에는 공통 블록·네이티브 버전의 **수치 범위 준비**로 연결한 실제 Area UUID가 필요하다. 기존 데이터는 이름으로 합치지 않고 로컬 운영자가 정확한 UUID를 지정해 연결한다. 상세 API·worker·환경변수·두 테이블 계약은 [프로젝트 비교 안내](docs/area_power/README.md)를 따른다.

사용자 PC→중앙 VWP의 Area CSV 업로드/상태 조회는 추가 인증 없이 사내 도달성을 신뢰한다. 업로드 토큰·수동 actor 옵션/환경변수는 제거했으며 출처는 기술적 수신 서비스 `vwp_server`로 기록한다(인증된 사용자 귀속 아님). OA 비교·다운로드 조회는 활성 로그인과 유효한 프로젝트 멤버십·scope/binding을 검사하고 쓰기는 프로젝트 수정 권한을 요구한다. 기존 PC launcher의 제거 대상과 실행법은 [업로드 안내](docs/area_power/README.md#csv-업로드)를 따른다.
