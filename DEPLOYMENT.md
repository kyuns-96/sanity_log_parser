# Design Atlas 서버별 소스 구조와 실행

2026-10-26 확인된 배치는 **VWP 사용자 환경 → HTTPS → 중앙 VWP-bridge → PostgreSQL → OA**다. 공유 폴더는 요구하지 않는다. [HTTPS 제출 설정](vwp/HTTPS_SUBMISSION.md)과 `vwp_bridge/docker/compose.https.yaml`을 사용한다. 원본은 [VWP private DB에 보관](vwp/DB_ORIGINALS.md)하며 bridge의 영구 archive/upload/receipt 디렉터리를 요구하지 않는다. 토큰 없는 CLI schema 3·서버 schema 4와 기존 010 migration을 사용하고 파싱에만 임시 공간을 쓴다. OA의 SSO/OWNER가 정확한 범위를 확정한 뒤 보고서를 공개한다. 아래 공유 파일시스템 schema 1 배치는 호환 경로다.

[AI 판단 설계](AI_DECISION_DESIGN.md)의 **최초 AI 분류·그룹 판정과 확정 근거 검색·피드백**이 최우선 목표다. 이번 모델 연동은 사내 OA OpenAI 호환 API를 우선 사용한다. OA 모델 실행·사례 검색·직접 근거 판정·운영 workbench·배치 분할/통합의 공통 경로는 [OA 실행 계약](oa/AI_RUNTIME.md)과 [배치 처리 계약](oa/BATCHED_CLUSTERING.md)을 따른다. 2026-12-15 기준 AI 작업자는 연결 위치(`worker_site`)에 따라 분리 실행한다: **OA 모델(OA 연결)** 작업은 OA 서버/컨테이너의 `oa.ai_worker --site oa`(`oa.serve`가 `OA_AI_WORKER=auto`로 자동 동반 실행, Floorplan Auto-Placement 큐도 처리)가, **VWP 모델(VWP 연결)** 작업은 중앙 VWP의 `oa.ai_worker --site vwp`가 처리한다. [VWP 작업자 배포·복구 안내](vwp_bridge/AI_WORKER.md)와 [OA Docker 안내](docker/README.md)를 따른다.

각 서버는 이 Git 저장소를 사용한다. 소스는 서버별 디렉터리로 나누고, 공통 계약은 `common/` 한 곳에서 관리한다. 모든 Python 명령은 **저장소 루트**에서 실행한다. 디렉터리를 다른 서버 폴더 안에 복사하거나 공통 파일을 중복 관리하지 않는다.

2026-10-23 사용자 결정으로 **VWP 접수·원본 보관·파싱·검증·DB 전송은 중앙 수집 서비스로 운영**한다. 사용자 VWP 환경에는 제출/추출 CLI(`bin/{sanity,area-power,timing}`, `vwp.{floorplan,circuit}`)와 회사 원천/신원/Floorplan 어댑터를 배치하고 DB·모델 계정을 주지 않는다. 중앙 서비스의 기존 Python 모듈 이름은 `vwp_bridge`이며, 기존 VWP 서버 안에서 서비스 계정·영속 저장 공간을 분리해 운영할 수 있다. 별도 서버 장비가 필수는 아니다. Sanity AI는 위 듀얼 사이트 워커(`--site oa` / `--site vwp`)가 처리하며 legacy VWP AI worker(`vwp_bridge.main work`)는 별도 호환 경로로 유지한다.

## 1. 서버와 코드 위치

| 서버 / 개발 AI | 실행 코드 | 사내 구현 위치 | DB / 설정 예제 |
|---|---|---|---|
| VWP 원천 수집·추출 | `vwp/`, `bin/{sanity,area-power,timing}`, `vwp/{floorplan,timing,circuit,area_power}/` | `vwp/integration/` — plan·submission·Floorplan 어댑터 | 앱 DB·모델 계정 없음 |
| VWP 중앙 수집 서비스 (VWP-bridge) | `vwp_bridge/`, `vwp_bridge/area_power/`(Area/Power·Floorplan·Timing·Circuit/CAS 통합 적재) | item parser·submission, 기존 VWP SDK는 해당 실행 경로 유지 시 사용 | VWP 제한 로그인 / [예제](vwp_bridge/.env.example) |
| OA | `oa/`, `oa/{area_power,floorplan,timing,circuit}/`, `oa/dashboard/` | SSO·source 허용·메일·Confluence 어댑터, OA AI private 설정·승인 기준 catalog·현장 평가 | OA 제한 로그인 / [예제](oa/.env.example). 모델 설정·worker는 [AI 실행 계약](oa/AI_RUNTIME.md) |
| 공통 + Rust 네이티브 커널 | `common/`(`common/{area_power,floorplan,timing,circuit}/`, `common/floorplan/_floorplan_rs.abi3.so`), `rust/floorplan_rs/` | 사내 AI는 읽기 전용 (Rust 빌드·수정 권한 없음) | 설정·DB·전송 계약·바이너리 팩 코덱·`manylinux_2_28`(`GLIBC <= 2.28`) 네이티브 커널 |
| 개발 시험 | `devtools/`, `tools/`, `tests/` | 외부 설계 AI 관리 | 합성 report·seed·외부 모델 mock·QA |
| DB 관리 | `db/` (`002`~`015`, `db/area_power/`, `db/design_artifact/00..08`) | 사용자/DBA 관리 | 기존 SQL·form·권한·접속 인계 |
| Area/Power · Floorplan · Timing · Circuit | `common/{area_power,floorplan,timing,circuit}/`, `oa/{area_power,floorplan,timing,circuit}/`, `vwp/{area_power,floorplan,timing,circuit}/`, `vwp_bridge/area_power/`, `oa/dashboard/src/features/{area-power,floorplan,timing,workspace/schematic}/` | 기존 host SSO·프로젝트 권한(`MEMBER`)에 연결하는 통합 분석 업무 | `di_area_power_*` 2테이블 + `di_design_artifact`(+ 선택형 `di_design_cas_chunk`) / [Area/Power](docs/area_power/README.md) · [Artifact DB](db/design_artifact/README.md) |

`vwp_bridge`는 Python 모듈로 실행할 수 있도록 밑줄을 사용한다. 이전 `vwp-dev/`, `vwp-bridge/`, `oa-bridge/`, 루트 `sanity_*.py`, `site_integration/` 및 최상위 `area_power/`의 소스는 각 서버 역할 디렉터리(`common/`, `vwp/`, `vwp_bridge/`, `oa/`)로 통합·이동했다. import도 `common.*`, `vwp.*`, `vwp_bridge.*`, `oa.*`, `devtools.*`를 사용한다.

각 서버에 저장소 전체가 있어도 **자기 진입점만 실행**한다. VWP-bridge는 OA 앱을 import하지 않고, OA의 일반 실행은 VWP 모델·외부 mock을 import하지 않는다. Sanity 서버 간 통신은 기존 PostgreSQL 네 테이블만 사용한다. 선택형 Area/Power의 통신도 별도 두 테이블을 통한 DB 작업이며 HTTP 중계가 아니다. 수집 snapshot은 VWP 영역 안에서 원천 수집→VWP-bridge로 전달하는 입력이다.

Area CSV 파서·비교 계산은 `common/area_power/`가 소유하며 OA와 중앙 VWP가 직접 사용한다. OA 배포에 `vwp_bridge/area_power/`를 추가할 필요는 없다. VWP의 로그/Area AI는 기존 논리 OA 작업자 코어를 실행하므로 같은 release의 `oa/*.py`도 필요하다. 이 소스 재사용과 OA 웹 앱 실행을 구분하며, 중앙 Area 설치에는 `vwp_bridge/requirements.txt`의 암호화·tokenizer 의존성까지 적용한다.

## 2. 의존성과 비공개 설정

각 서버의 저장소 루트에서 자기 역할의 의존성만 설치한다. 전체 개발·회귀 테스트에는 루트 `requirements.txt`를 사용한다.

```bash
python3 -m venv .venv
# 기존 Sanity 수집은 표준 라이브러리, 선택형 Area 업로더는 httpx/simplejson
.venv/bin/python -m pip install -r vwp/requirements.txt
# VWP-bridge 서버
.venv/bin/python -m pip install -r vwp_bridge/requirements.txt
# OA 서버
.venv/bin/python -m pip install -r oa/requirements.txt
```

위 세 설치 명령 중 **자기 서버 명령만** 사용한다. 회사 SDK 추가는 기존 가이드에 따라 별도 검토한다.

VWP-bridge는 `vwp_bridge/.env.example`, OA는 `oa/.env.example`의 키를 자기 서버의 **저장소 루트 `.env`**에 설정한다. 예제 파일의 위치와 읽는 위치를 구분한다. `common/sanity_config.py`는 저장소 루트 `.env`와 프로세스 환경을 읽으며 `common/.env`, `vwp_bridge/.env`, `oa/.env`는 읽지 않는다. 기존 `.env`를 덮어쓰지 않고 필요한 키만 현장에서 확인한다. 실제 값·인증서·사내 report는 Git에 넣지 않는다.

VWP-bridge/OA는 같은 논리 DB·스키마를 기본적으로 서로 다른 제한 로그인으로 사용한다. 별도 제한 계정이 없는 환경은 양쪽에서 `SANITY_DB_ALLOW_SINGLE_ACCOUNT=true`를 명시해 공유 로그인 계약을 선택할 수 있다. 이 모드는 DB의 private/큐 컬럼 격리를 제공하지 않으며 원천 VWP의 DB 계정 없음과 내부 AI의 공통 코드 보호는 유지한다. 상세 키·TLS·DSN 우선순위·모드별 권한·비공개 인계 양식은 [DB 연결 인계](db/CONNECTION_HANDOFF.md)를 따른다.

```bash
# VWP-bridge 서버: 읽기 전용 점검
.venv/bin/python -m common.sanity_db check --side vwp
# OA 서버: 읽기 전용 점검
.venv/bin/python -m common.sanity_db check --side oa
```

## 3. 서버별 실행 진입점

### VWP 원천 수집·추출

[담당 AI 지시문](vwp/INTERNAL_AI_TASK.md)과 [plan 계약](vwp/PLAN_INTEGRATION.md), [Floorplan 연동](vwp/FLOORPLAN_INTEGRATION.md), [STA 내보내기 안내](vwp/timing/STA_EXPORT_GUIDE.md)를 읽는다. 회사 어댑터는 `vwp/integration/corporate_plan.py`·`corporate_submission.py`·`corporate_floorplan.py`와 `company_plan/`·`company_floorplan/`에 둔다. 자동 plugin 탐색은 없다.

```bash
# Sanity 수집 / 제출
.venv/bin/python -m vwp.main collect --plan PLAN_JSON --reports REPORT_ROOT --out SNAPSHOT_DIR
bin/sanity submit ...
# Area/Power CSV 업로드, Timing/STA 추출·업로드, Floorplan 추출·업로드, Circuit Netlist/SDC 업로드
bin/area-power ...
bin/timing ...
.venv/bin/python -m vwp.floorplan ...
.venv/bin/python -m vwp.circuit ...
```

이미 완료된 report·CSV·DEF/LEF·STA·Netlist를 수집·추출한다. sanity 실행·원본 설계 파일 수정·DB 직접 연결은 이 단계의 역할이 아니다.

사용자별 REVISION 제출에 PRE/POST의 여러 물리 루트가 포함될 때는 [분산 수집 설계](vwp/SOURCE_COLLECTION_DESIGN.md)를 따른다. 회사 launcher의 원본 불변 export는 VWP 내부 입력 준비이며, OA로 파일을 전달하지 않는다. 예상 범위 선언·원천 버전/실행의 V2 운영 연결은 현재 schema 1과 구분한다.

### VWP 중앙 수집 서비스 (VWP-bridge)

[담당 AI 지시문](vwp_bridge/INTERNAL_AI_TASK.md)을 읽는다. 회사 parser 등록은 `vwp_bridge/integration/corporate_parsers.py`다. 같은 폴더의 `corporate_clustering.py`, `corporate_review.py`는 기존 VWP 모델 경로를 사용할 때의 어댑터이며 OA 모델용 파일이 아니다. 전체 로그·원본 위치·조건을 DB로 전달하는 준비를 우선한다.

OA AI 운영 경로의 중앙 서비스는 V2 제출 API와 별도 source worker를 실행한다. 현재 [토큰 없는 HTTPS 안내](vwp/HTTPS_SUBMISSION.md)에 따라 회사 parser·DB/TLS·허용 출발 IP를 연결하고, `compose.https.yaml`과 `https/submission` profile로 설정/TLS·파싱 임시 공간을 제공한다. 원본은 DB에 보관한다. OA receiver/API/UI를 먼저 갱신해 현재 OWNER의 범위 확정 화면을 제공한다. `compose.submission.yaml`의 spool/archive 마운트는 legacy 폴더 배치다.

```bash
.venv/bin/python -m vwp_bridge.submission_worker --config /etc/sanity/vwp-bridge-submit.json --interval 2
```

아래 명령은 기존 schema 1 snapshot 수동 분석과 legacy 분류/추가 근거 worker의 별도 진입점이다.

```bash
.venv/bin/python -m vwp_bridge.corporate_analyze analyze --input SNAPSHOT_DIR/run.json
.venv/bin/python -m vwp_bridge.main work --interval 2
```

첫 명령은 회사 registry를 명시적으로 주입한다. 빈 registry와 미구현 회사 SDK를 실제 지원으로 취급하지 않는다. 위 worker는 기존 legacy 분류/추가 근거 계약용이다. 운영 Sanity AI 분류·판정은 연결 위치에 따라 OA의 `oa.ai_worker --site oa` 또는 VWP의 `oa.ai_worker --site vwp`가 실행하며 VWP SDK `CORPORATE` 경로가 자동 연결되는 것은 아니다.

### OA

사내 Nginx 뒤에서 실행하는 간단한 CI/CD 구성은 [루트 Docker 안내](docker/README.md)를 따른다. 사내 OA Git에는 `docker/`, `oa/`, `common/`을 같은 루트에 두고 **`docker/Dockerfile-prod`**를 빌드한다. 통합 모듈의 Python 기준은 3.11 이상(`x86_64` Linux `GLIBC >= 2.28` 권장, `_floorplan_rs.abi3.so` 포함)이다. 컨테이너 진입점 `python3 -m oa.serve`는 8080의 uvicorn 웹 워커(`OA_WEB_WORKERS`, 기본 1~최대 8)와 함께 설정에 따라 **`oa.mail_app`(`OA_MAIL_WORKER=auto`) 1개** 및 **`oa.ai_worker --site oa`(`OA_AI_WORKER=auto`) 1개**를 같은 컨테이너 안에서 자동 감독·실행한다. 아래 loopback 명령은 컨테이너 밖의 직접 실행용이다.

[담당 AI 지시문](oa/INTERNAL_AI_TASK.md)을 읽는다. 회사 어댑터는 `oa/integration/corporate_sso.py`·`corporate_submission.py`·`corporate_mail.py`·`corporate_confluence.py`와 `company_{sso,mail,confluence}/`에 구현하고, 기존 `oa/sso_app.py`·`oa/mail_app.py` 주입 지점을 사용한다.

```bash
# OA 프런트엔드 빌드: 승인된 Node 환경에서 수행
npm --prefix oa/dashboard ci
npm --prefix oa/dashboard run build
# 회사 SSO 진입점, loopback 8000
.venv/bin/python -m oa.sso_app
# 기존 분류 결과 수신 worker, 별도 프로세스
.venv/bin/python -m oa.main work --interval 2
```

UI 소스와 빌드 출력은 `oa/dashboard/`, `oa/dashboard/dist/`다. 빌드 출력은 Git 제외 대상이므로 Git 소스 업데이트 후 승인된 빌드 환경에서 생성해야 한다. 회사 SDK가 미구현이면 인증이 실패하고, SSO 인증이 되어도 업무 권한이 연결되기 전에는 `AUTHORIZATION_NOT_IMPLEMENTED`가 유지된다. `/workspace` 합성 시험은 [별도 안내](oa/WORKSPACE.md)를 따른다.

OA AI 실행은 위 기존 `oa.main work`와 별도다. 연결 위치에 따라 같은 release의 AI 작업자를 실행한다: **OA 모델(OA 연결)** 작업은 OA에서 `oa.ai_worker --site oa`(Docker `oa.serve` 기본 자동 실행, Floorplan Auto-Placement 큐 포함)가, **VWP 모델(VWP 연결)** 작업은 VWP에서 `oa.ai_worker --site vwp`([VWP 작업자 안내](vwp_bridge/AI_WORKER.md))가 처리한다.

```bash
# OA 서버 직접 실행 시 (OA 모델 연결 및 Floorplan Auto-Placement 큐)
.venv/bin/python -m oa.ai_worker --site oa --interval 2
# VWP 서버에서 VWP 모델 연결 처리 시
.venv/bin/python -m oa.ai_worker --site vwp --once
.venv/bin/python -m oa.ai_worker --site vwp --interval 2
```

`SANITY_OA_AI_*`는 root private `.env` 또는 프로세스 환경에서 읽는다. 승인된 기준 파일은 `SANITY_OA_AI_CRITERIA_FILE`의 절대 경로로 지정한다. 웹과 worker에 같은 설정·release를 사용하고 모델 비밀을 브라우저에 전달하지 않는다. 기존 `WS_CONFIG` namespace `oa-ai-v1`에 작업 이력을 기록하며 초기 DDL을 반복하지 않는다. API 호출 동안 DB 잠금/트랜잭션을 유지하지 않고 `RUNNING` 결과 불명은 자동 재호출하지 않는다.

운영 검토는 `/?page=workbench`·`/api/workbench/*`에서 같은 SSO와 운영 프로젝트/블록 권한을 사용한다. 기존 합성 `/workspace`를 운영에 마운트하지 않는다. 실제 모델/원천 어댑터·회사 설정·배포 검증과 공통 코드 제공을 구분한다.

## 4. 세 사내 AI에게 전달할 문서

각 AI에게 루트 [AGENTS.md](AGENTS.md), [작업 가이드](INTERNAL_AI_GUIDE.md), [통합 인계](INTERNAL_AI_HANDOFF.md)와 **자기 역할의 `AGENTS.md`·`INTERNAL_AI_TASK.md`**를 전달한다. 세 역할의 회사 어댑터가 물리적으로 분리되어도 수정 허용 범위는 기존 가이드 그대로다. 공통 코드·SQL·UI·기존 테스트 변경과 디버깅은 외부 설계 AI가 맡는다.

소스 정리는 회사 SDK·운영 DB·SSO/RBAC·OA AI의 실제 모델 연결·판단 품질 검증 완료를 뜻하지 않는다. 실제 원문과 접속 사실은 사내에서 검증하며, 예상 밖 오류는 비식별 문의와 `WAITING_FOR_EXTERNAL_AI` 상태로 인계한다.

## 5. 사용자 제출 명령과 데이터 배치 (기본 HTTPS vs 레거시 공유 폴더)

공통 `bin/sanity`·제출 작업자·V2 DB 수신을 제공했다. **실제 회사 SDK/신원·프로필·운영 DB 적용은 사내 준비가 필요**하다. 3절의 legacy collector/analyze/worker가 새 흐름을 대신하지 않는다. 현재 기본 운영 배치는 공유 폴더 없는 **토큰 없는 HTTPS + VWP private DB 원본 보관**([HTTPS 제출 안내](vwp/HTTPS_SUBMISSION.md), `vwp_bridge/docker/compose.https.yaml`, `008`~`010` 필수 + `011`~`015` 선택)이다. 아래 표는 공유 파일시스템 spool(schema 1/2)을 사용하는 **레거시 호환 배치** 기준이며, 설정 예제·실행은 [사용자 제출 안내](vwp/SUBMISSION.md)를 따른다.

| 배포 환경 (레거시 공유 폴더 호환) | 설치/데이터 위치 | 필요한 준비 |
|---|---|---|
| 사용자 VWP 작업 환경 | `/opt/sanity/releases/<release-id>/`, `/opt/sanity/current/bin/sanity` | 검토된 release·회사 입력 어댑터 명시적 주입, PATH에 bin 등록. 사용자는 Git 루트 밖에서 호출 |
| 사용자 VWP 설정 | `/etc/sanity/vwp-submit.json` | 제공된 엄격한 JSON 설정. 프로필·spool/storage ID·service UID. DB 비밀 없음. 실제 SDK는 허용 회사 파일에 연결 |
| VWP 내부 제출 저장소 | `/srv/sanity/vwp-submit/inbox/<principal-key>/`와 `receipts/<principal-key>/` | 사용자/bridge에 동일 파일시스템 제공, 인증 신원·개별 ACL·완료 rename/내구성·용량 검증. OA에는 제공하지 않음 |
| VWP-bridge 설정/원본 | `/etc/sanity/vwp-bridge-submit.json`, `/var/lib/sanity/vwp-bridge/submissions/<submission-id>/` | 제공된 source worker의 설정·영속 volume/백업. bridge가 검증한 사본 보관. 실제 mount/ACL은 현장 준비 |
| VWP-bridge DB | 기존 VWP 제한 로그인·`sanity_vwp_data`, 송신 `sanity_vwp_to_oa` | 제공된 `008_submissions.sql`~`010_raw_sources.sql`(선택형 `011`~`015`)을 DBA 검토·적용. 기존 4개 테이블/최소 권한 유지 |
| OA DB/화면 | 기존 OA 제한 로그인·`sanity_oa_data`, 응답 `sanity_oa_to_vwp` | 새 수신 staging/전체 로그 페이지·권한 재검사·최종 반영/응답. report 파일/제출 저장소는 마운트하지 않음 |

사내 연결·배포 후 사용자 호출 예시:

```bash
sanity submit --project PROJECT_A --block CPU --net-ver NET_01 --revision preA_postB-BE --layout post --eco eco02
sanity status 11111111-1111-4111-8111-111111111111
sanity retry 11111111-1111-4111-8111-111111111111
```

인계는 `.partial` 작성→같은 부모의 `<submission-id>.ready/` 공개→bridge 검증·영속 보관/DB 접수 순이다. `submit` 성공은 `LOCAL_QUEUED`이며, OA 최종 저장 응답을 확인한 `OA_STORED`와 다르다. 승인/누락/파싱 상태가 유효하지 않으면 OA 저장 후에도 검토가 차단된다. 제출 저장소를 제공할 수 없으면 설정 오류로 중단하며 HTTP/SCP·사용자 DB 로그인·OA 공유 파일로 우회하지 않는다.

회사 실제 마운트·주소·계정은 비공개 배포 기록으로 대응한다. 문서의 기본 경로가 존재한다고 추정하거나 이 변경만으로 디렉터리 생성·PATH/service 배포·운영 SQL을 실행하지 않는다. 008 적용 후 VWP-bridge는 `python -m vwp_bridge.submission_worker`, OA는 `python -m oa.submission_receiver`를 별도로 실행한다. 기존 분류 worker와 구분하며 사용자/배포 담당자·DBA가 승인된 인프라와 실행을 관리한다.

## 선택형 Area/Power · Floorplan · Timing · Circuit 업무

Canonical 저장소는 `design_atlas/`다. 공통 홈·프로젝트·블록·버전·사이드바·인증을 사용하고 로그와 수치·물리·타이밍 분석 엔진은 분리한다. 원래 `inst_area_tracking`의 실행 코드는 서버 역할별 패키지(`common/area_power/`, `oa/area_power/`, `vwp/area_power/`, `vwp_bridge/area_power/`)에 통합 배치했고, Floorplan·Timing·Circuit 모듈도 같은 서버 역할별 구조(`common/`, `oa/`, `vwp/`, `vwp_bridge/area_power/`)를 따른다. 기존 `SANITY_*`·`AREA_POWER_*` 설정, `bin/sanity`·`bin/area-power`·`bin/timing` 수집 명령, Sanity 4테이블 + Area/Power 2테이블 + Design Artifact(`di_design_artifact`, 선택형 `di_design_cas_chunk`) 저장 계약은 유지한다. 제품명 변경 때문에 DB 식별자·기존 데이터를 재작성하지 않는다.

OA에서 `AREA_POWER_ENABLED=true`와 Area DB 설정을 export하면 `/api/area-power/*`, `/api/floorplan/*`, `/api/timing/*` 라우트가 활성화된다. 공통 `/api/atlas/*` 카탈로그에서 범위를 등록·준비하며 별도 Area 등록 API는 제거했다. 선언·수치 계보·정확한 UUID binding은 기존 `WS_CONFIG` namespace에 저장하므로 새 테이블·DDL이 없다. 중앙 VWP는 `python -m vwp_bridge.area_power`로 Area/Power CSV 업로드·수치/AI 작업뿐 아니라 **Floorplan 씬/바이너리 팩/CAS/Auto-Placement, Timing(`DATIM1`/`DATIM2`), Circuit(`DAFPNETL`/`DAFPSDC1`) 적재**를 함께 처리한다. 사용자 PC는 `bin/area-power`(`vwp.area_power`), `bin/timing`(`vwp.timing`), `python -m vwp.floorplan`, `python -m vwp.circuit`을, OA 메일 소비는 `python -m oa.mail_app`을 실행한다. 상세 명령·역할별 비밀·snapshot은 [Area/Power 안내](docs/area_power/README.md), [Floorplan 연동](vwp/FLOORPLAN_INTEGRATION.md), [STA 내보내기 안내](vwp/timing/STA_EXPORT_GUIDE.md), [Design Artifact DB](db/design_artifact/README.md)를 따른다. 앱 자동 DDL·자동 SSO 전환·운영 demo fallback은 없다.
