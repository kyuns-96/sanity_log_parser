# 공통 계약과 기반 코드

VWP·VWP-bridge·OA가 함께 사용하는 계약·파서·바이너리 팩 코덱·네이티브 가속 래퍼를 한 곳에서 관리한다. `common`은 각 서버 앱이나 `devtools`를 import하지 않는다.

| 위치 / 파일 | 책임 |
|---|---|
| `binary_codec.py`, `conn_pool.py`, `design_steps.py` | 공통 바이너리 코덱 헬퍼·PostgreSQL 커넥션 풀·PnR/ECO 설계 단계 정규화/정렬 |
| `sanity_common.py`, `sanity_parsers.py`, `sanity_config.py`, `sanity_db.py`, `sanity_postgres.py` | Sanity 원문·ID·봉인·coverage·parser 추상/검증·저장소 루트 `.env` 읽기·제한 DB 연결 |
| `sanity_ai_*.py` (`cache`, `contracts`, `execution`, `http`, `knowledge`, `projection`, `reasoning`, `retrieval`, `retry`), `sanity_vwp_ai*.py` | Sanity AI 호출·입출력 계약·사례 검색(`lexical-shared-confirmed-knowledge-v4`)·`ai_fields` 투영·재시도/재개·VWP 비공개 프로필 |
| `sanity_clustering*.py`, `sanity_precluster.py`, `sanity_rule_groups.py`, `sanity_workspace_rationale.py`, `sanity_review_advice.py` | 순수 분류/판정·패턴 사전 군집·규칙 코드 단일 그룹·그룹 근거 계약과 검증 |
| `sanity_submission*.py`, `sanity_raw_sources.py`, `sanity_payload_storage.py`, `sanity_evidence_pages.py`, `sanity_shared_sources.py`, `sanity_preserved_*.py`, `sanity_binary_pack.py` | V2 HTTPS 제출·CDC 원본 조각 보관·무손실 압축(`011`/`014`)·근거 페이지(`012`)·공유 패킷(`013`)·보존 원천/본문·`DASAN1` 팩 |
| `sanity_integration_contracts.py`, `sanity_integration_examples.py`, `sanity_privacy.py`, `sanity_exchange.py`, `sanity_workers.py`, `sanity_scope.py`, `sanity_removal.py`, `sanity_validation_diagnostics.py`, `sanity_group_anatomy.py` | 사내 구현용 고정 타입/합성 예제·비밀값 마스킹·추가 근거 selector·공통 polling·scope·삭제·진단 |
| `common/area_power/` | 85/81/61/57/26컬럼 Area/Power CSV 파서·계층 분리 저장(`layered_csv.py`)·`DAAP1` 바이너리 팩·비교/다중 버전/추적/Triage 분석·메일 Protocol/HTML 렌더러 |
| `common/floorplan/` | `_floorplan_rs.abi3.so` 네이티브 가속 커널(`_rust_accel.py`), DEF/LEF/CTS/Scan/Routing/NetRoute/MBIST/TopBus/BlockBus/Via 파서·리졸버, 표준 7팩+CAS/역델타(`DAFP*`/`DAFPDLT1`)·Auto-Placement(`DAFPOPT1`)·STD Util·Visio `.vsdx`·SVG/Tcl·Confluence Protocol |
| `common/circuit/` | Verilog/SDC/DEF 넷리스트 파서·`DAFPNETL`/`DAFPSDC1` 바이너리 팩·Cone 슬라이싱/상수 전파 엔진·Flyline 조회·넷리스트 그래프 |
| `common/timing/` | PrimeTime STA/QoR 파서·`DATIM1`/`DATIM2` 바이너리 팩·적재·요약 |

DB에 실제 분석/수신/검토를 저장하거나 메시지를 처리하는 코드는 각각 `vwp_bridge/`, `oa/`에 있다. 회사 구현은 각 서버의 `integration/`에 작성한다. 사내 AI는 이 디렉터리(`_floorplan_rs.abi3.so` 및 모든 하위 패키지 포함)를 수정하지 않는다. [작업 가이드](../INTERNAL_AI_GUIDE.md)와 [서버별 실행](../DEPLOYMENT.md)을 따른다.
