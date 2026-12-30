# VWP Floorplan 수집 · Hard Macro 분류 · 사내 Instance 속성 및 BIST 연동 계약

## 1. 핵심 보안·용량 원칙 (원본 DEF / LEF 업로드 절대 금지)

- **원본 `DEF(.def / .def.gz)` · `LEF(.lef / .lef.gz)` · `GDS/OAS` 파일은 VWP 로컬에서만 스트리밍 파싱하며, VWP-bridge나 PostgreSQL DB로 절대 전송·저장하지 않습니다.**
- `vwp_bridge`와 `oa` 서버는 확장자 및 본문 헤더(`DESIGN ... ;`, `UNITS DISTANCE MICRONS`, `MACRO ...` 등) 검사(`reject_raw_def_or_lef`)로 원본 DEF/LEF 유입을 차단합니다.
- DB(`di_design_artifact` 또는 임시 우회 `di_area_power_tracking_record`)에는 정규화된 경량 `image/svg+xml` 도면, 요약 `FloorplanScene` JSON(외곽선, 매크로/SRAM 박스·방향·정제 속성, BIST/Bus 요약, 모듈별 타일 밀도), 그리고 아래 익명/정제 바이너리 팩(각 index·part artifact ≤ 3.5 MiB)만 적재됩니다.
  - **표준 7종 팩:** `DAFPCELL` v3(익명 Std-cell 배치 + 2-bit `cell_kind` + 익명 `u8 attr` + 최대 2048px 적응형 Vth/Drive 래스터), `DAFPNAME`(셀 이름·좌표·FF/LAT/STD 조회), `DAFPPIN1`(익명 물리 핀 기하·방향), `DAFPPMK1`(PMK 로우파워 셀 오버레이), `DAFPCTS1`(익명 CTS 클럭 트리·Bound·배선), `DAFPRTG*` v1/v2(배선 밀도/혼잡도 래스터), `DAFPSCAN`(OCC/DFT·스캔 체인 리뷰)
  - **CAS/CDC 팩:** `DAFPNET1`/`NETC` v4(데이터 배선 팩), `DAFPNETL` v2(통합 넷리스트/연결성 팩)
  - **선택형 Auto-Placement 입력 팩:** `DAFPOPT1`(`--auto-place-input` opt-in, 기본 Clean-Slate `--ignore-existing-cells`)
  - **ECO 간 증분 압축:** `--reverse-delta`(기본 활성, `--reverse-delta-stride`, `--cas-cache-dir`/`--no-cas-cache`)로 VWP 로컬에서 병렬 계산한 `DAFPDLT1` 역델타 및 CAS 청크 중복 제거를 모든 팩과 인덱스에 적용합니다.
- 대용량 DEF/LEF/배선/넷리스트/스캔 파싱과 팩·역델타 인코딩은 번들 Rust 네이티브 커널 **`common/floorplan/_floorplan_rs.abi3.so`**를 사용합니다. `.abi3.so`와 `rust/`는 외부 설계 AI가 빌드·관리하는 **읽기 전용** 산출물이며 사내 내부 AI는 수정하거나 사내 빌드하지 않습니다.
- Std-cell cell pack 계약과 보안 경계는 [Std-cell 실제 배치 뷰 설계](../docs/floorplan/STD_CELL_PLACEMENT_VIEW.md)를 따릅니다. 사내 AI의 수정 허용 범위는 [INTERNAL_AI_GUIDE.md](../INTERNAL_AI_GUIDE.md) 3절·3.18절과 동일합니다.

## 2. 사내 Hard Macro 분류 및 Instance 속성 어댑터 (`FloorplanMacroClassifier`)

내부에서만 알 수 있는 마스터 명명 규칙, 비표준 LEF `CLASS`, 정확한 Hard Macro 인스턴스 목록, 인스턴스별 사내 속성(`power_domain`, `voltage_domain`, `macro_family`, `owner_team`, BIST 정보 등)은 **VWP 담당 내부 AI가 추상 계약(`common/floorplan/classifier.py:FloorplanMacroClassifier`)을 구현**합니다.

- **허용 수정 위치**:
  - 팩토리 등록: `vwp/integration/corporate_floorplan.py:create_macro_classifier()`
  - 사내 구현 패키지: `vwp/integration/company_floorplan/`
- **추상 계약 (`common/floorplan/classifier.py` — 읽기 전용)**:
  1. `prepare(*, work_dir, project, block, fp_ver, scope_kind, lef_macros)`: `fork` 병렬 워커 분기 전에 **1회** 실행됩니다. 사내 로컬 리포트/속성 파일만 읽기 전용으로 로드합니다.
  2. `classify_master(master, lef_info, *, scope_kind) -> MacroClassification | None`: 고유 `master`당 **1회만 호출**(파서가 메모이즈)됩니다.
     - Hard Macro면 `MacroClassification(is_hard_macro=True, kind="sram"|"subblock"|"macro", width_um=..., height_um=..., polygon=...)` 반환 (레거시 `kind="ip"` 반환도 파서가 자동으로 `"macro"`로 정규화합니다. `polygon` 생략 시 파서가 LEF `OBS`의 `LAYER OVERLAP`·경계 레이어·비사각형 `POLYGON`/`RECT` 합집합에서 자동 추출한 `lef_info["polygon"]`을 그대로 사용합니다)
     - 강제 표준셀 제외면 `MacroClassification(is_hard_macro=False)` 반환
     - 기본 LEF/마스터 판정에 위임하려면 `None` 반환
     - **주의**: 표준셀 수백만 개의 `inst_name` 전체 계층 경로에 정규식을 매칭하지 않습니다(예: `u_sram_ctrl/.../U1234` 오탐 방지).
  3. `exact_hard_macro_instances() -> set[str]`: 사내 리포트/DB가 정확한 Hard Macro 인스턴스 경로 집합을 이미 알고 있을 때 반환하면 파서가 `O(1)` 바이트 집합 조회로 해당 인스턴스만 정확히 승격합니다.
  4. `enrich_macro_instance(inst_name, master, base, *, status, llx, lly, orient) -> MacroClassification | None`: 판별된 Hard Macro 인스턴스에만 호출됩니다. 사내 인스턴스 속성(`attributes: dict`, 키 24개·값 200자 이내 스칼라만 자동 정제)과 `kind`/`bist_group`/`width_um`/`height_um`을 보강하거나, 제외할 인스턴스면 `None`을 반환합니다.
- `create_macro_classifier()`가 구현되어 `FloorplanMacroClassifier`를 반환하면 `python -m vwp.floorplan`이 자동 사용하며, `--use-corporate-classifier`를 주면 미연결 시 즉시 실패(`CorporateClassifierNotConfigured`)로 검증할 수 있습니다.
- **TOP scope의 `subblock` / `macro` 구분 (2026-12-07/12-08 사용자 결정)**: TOP planning은 `kind="subblock"`(BLK — Black-box What-if·실제 Floorplan DB 교체 대상)과 `kind="macro"`(LEF 크기 고정 Macro — 위치·방향만 편집, 실선 표시; 기존 `ip` 분류는 `macro`로 통합됨)를 다르게 다룹니다. 내장 규칙은 LEF `CLASS BLOCK` 중 master 이름이 내장 고정 매크로 정규식(`pll|phy|ddr|serdes|...`)에 걸리지 않으면 모두 `subblock`으로 보므로, **고정 Macro wrapper가 BLK로 잘못 분류**될 수 있습니다. 사내 master 목록/LEF 속성/통합 spec으로 `classify_master`에서 `kind="macro"`(필요 시 BLK는 `kind="subblock"`)를 반환해 확정합니다(기존 사내 구현이 `kind="ip"`를 반환해도 자동으로 `"macro"`로 정규화됩니다).
  - 확인: `--scope-kind top` 실행 시 VWP 로컬 stderr에 `[top-classify] classifier=... subblock=N, macro=N, sram=N`과 kind별 master 목록이 출력됩니다(업로드되지 않음). BLK가 아닌 master가 `subblock masters`에 있으면 분류기 구현 대상입니다.

## 2-1. 사내 Std-cell 분류 및 Filler/Physical-only 제외 어댑터 (`FloorplanCellClassifier`)

Filler, Decap, Welltap, Endcap, Boundary, Antenna, Tie, Spare, Dummy 등 **의미 없는 물리 전용 셀**을 `density_grid`, `std_cell_count/area`, `module_regions`, 그리고 `DAFPCELL` cell pack(DB)에서 완전히 제외하는 규칙은 **VWP 담당 내부 AI가 추상 계약(`common/floorplan/classifier.py:FloorplanCellClassifier`)을 구현**합니다.

- **허용 수정 위치**:
  - 팩토리 등록: `vwp/integration/corporate_floorplan.py:create_cell_classifier()`
  - 사내 구현 패키지: `vwp/integration/company_floorplan/`
- **추상 계약 (`common/floorplan/classifier.py` — 읽기 전용)**:
  1. `prepare(*, work_dir, project, block, fp_ver, scope_kind, lef_macros)`: `fork` 병렬 워커 분기 전에 **1회** 실행됩니다. 사내 로컬 셀 라이브러리/속성 파일만 읽기 전용으로 로드합니다.
  2. `classify_cell_master(master, lef_info, *, scope_kind) -> CellClassification | None`: Hard Macro가 아닌 고유 `master`당 **1회만 호출**(파서가 메모이즈)됩니다.
     - Filler/Decap/Tap/Endcap/Spare 등 제외 대상이면 `CellClassification(include=False, category="filler"|"decap"|"tap"|"endcap"|"antenna"|"tie"|"spare"|"physical_only"|"other")` 반환 → 파서 hot loop에서 즉시 건너뛰어 density·DB·cell pack에 포함하지 않고 `scene.stats["ignored_cell_count"]`에만 집계합니다.
     - 기능 표준셀로 강제 포함하려면 `CellClassification(include=True, category="std_cell", width_um=..., height_um=..., vt_class="lvt"|"rvt"|"hvt"|"slvt"|"lvt_llp"|"rvt_llp"|"hvt_llp"|"slvt_llp"|"other"|None, cell_kind="std"|"ff"|"lat"|None, drive_class="sub1x"|"d1_d3"|"d4_plus"|"other"|None, pmk_kind="ls"|"els"|"iso"|"aon"|"ret"|"psw"|"other"|None)` 반환 (기본 내장 필터보다 우선하며 필요 시 회사 라이브러리 폭·높이 및 Vth(LLP 변형 포함)·기능 종류(`std`/`ff`/`lat`)·Drive Strength·PMK(Low-Power) 분류도 주입 가능). `cell_kind`는 `DAFPCELL` v2+의 `u16 size_idx` 상위 2비트(`0=std`, `1=ff`, `2=lat`)에 저장되며, `vt_class`·`drive_class`는 `scene.vt_density_grids`·`scene.drive_density_grids`(64×64 익명 2D 공간 히트맵) 집계와 함께 **`DAFPCELL` v3의 셀별 익명 `u8 attr` 바이트(하위 4비트 Vth 코드 `0..8`, 비트 4..6 Drive 코드 `0..4`, 비트 7 클럭 셀 플래그) 및 최대 2048px 정사각 픽셀 적응형 래스터(`vt_raster`, `drive_raster`)**에 저장됩니다. 단, 파운드리/PDK 표준셀 **마스터명·핑거프린트·넷·배선·비아·PG·핀은 `DAFPCELL`에 절대 저장하지 않습니다.** `pmk_kind`는 기존 STD 셀 집계/면적/밀도/`DAFPCELL`/`DAFPNAME`에 그대로 포함된 채 직교 태깅되어 Floorplan Low-Power 검토 시에만 on-demand로 로드되는 `DAFPPMK1` 팩(`ls`=Level Shifter, `els`=Enable LS, `iso`=Isolation, `aon`=Always-On, `ret`=Retention FF/Lat, `psw`=Power Switch, `other`=기타 PMK)으로 별도 인덱싱됩니다(PDK 마스터명은 저장하지 않음). 각 필드가 `None`이면 파서가 내장 규칙(`infer_vt_class_from_master` / `infer_cell_kind_from_master` / `infer_drive_class_from_master` / `infer_pmk_kind_from_master`)으로 자동 추론합니다.
     - 기본 내장 필터(`DefaultCellClassifier`: LEF `ENDCAP`/`SPACER`/`WELLTAP`/`ANTENNACELL`/`TIEHIGH`/`TIELOW` 및 보수적 `FILL`/`DCAP`/`TAPCELL`/`ENDCAP`/`ANTENNA` 패턴)에 위임하려면 `None` 반환.
  3. `ignored_instance_prefixes() -> tuple[str, ...] | set[str]`: (선택) 마스터 기준만으로 거르기 어려운 특정 인스턴스 접두사(예: `("FILLER_", "ENDCAP_", "u_spare/")`)를 반환하면 파서가 O(1) 바이트 접두사 검사로 제외합니다.
- 참고: 기존 `FloorplanMacroClassifier.classify_master`에서도 `MacroClassification(is_hard_macro=False, exclude_from_std_cells=True)`를 반환해 동일하게 제외할 수 있습니다.
- `create_cell_classifier()`가 구현되어 `FloorplanCellClassifier`를 반환하면 `python -m vwp.floorplan`이 자동 사용하며, `--use-corporate-cell-classifier`를 주면 미연결 시 즉시 실패(`CorporateCellClassifierNotConfigured`)로 검증할 수 있습니다.

## 2-2. 사내 CTS · Clock Tree 추출 어댑터 (`FloorplanCtsExtractor` — ICC2/FC · Innovus)

Synopsys **ICC2 / Fusion Compiler** 및 Cadence **Innovus (CCOpt)** 런 디렉터리에서 **Floorplan Bounds · Clock Tree Cells(Depth/Role/Timing) · Sink-Pins(Latency/Skew/Slew) · FULL Clock Routing(`+ USE CLOCK`)**을 익명화해 `DAFPCTS1` v1 팩으로 적재하는 규칙은 **VWP 담당 내부 AI가 추상 계약(`common/floorplan/cts_extractor.py:FloorplanCtsExtractor`)을 구현**하거나 표준 `--cts-dump` / `--cts-bounds` 파일을 전달해 연동합니다.

- **허용 수정 위치**:
  - 팩토리 등록: `vwp/integration/corporate_floorplan.py:create_cts_extractor()`
  - 사내 구현 패키지: `vwp/integration/company_floorplan/`
- **익명화 보안 경계 (강제)**:
  - 일반 FF/Std-cell 인스턴스명, 라이브러리 셀 마스터명(Vth/Drive), 일반 시그널 넷명, PG(`SPECIALNETS`), 원본 DEF/LEF 텍스트는 `DAFPCTS1` 팩에 **절대 저장하지 않습니다**.
  - 허용 저장 범위: 좌표(양자화)·Depth·역할 코드(`ROOT/BUF/INV/ICG/MUX/DIV`)·Latency/Skew/Slew(ps)·Clock/Skew Group명·Floorplan Bound 이름/폴리곤·Hard Macro CLK 핀·클럭 넷(`USE CLOCK`) 배선 선분 기하.
- **추상 계약 (`common/floorplan/cts_extractor.py` — 읽기 전용)**:
  - `extract(*, work_dir, project, block, fp_ver, def_path, lef_paths, scene, routing_mode="full") -> RawCtsData | None`
  - `None`을 반환하면 내장 추출기(`--cts-dump` JSON/TSV·`.gz` + DEF `+ USE CLOCK` 자동 융합)로 동작합니다. 상세 포맷 및 ICC2/FC · Innovus 참고 TCL 스크립트는 [CTS Clock Tree Analyzer 설계](../docs/floorplan/CTS_CLOCK_TREE_ANALYZER.md)를 참조합니다.
- `--use-corporate-cts-extractor` 지정 시 미연결이면 `CorporateCtsExtractorNotConfigured`로 즉시 실패합니다. `--cts-routing full|trunk|none`(기본 `full`), `--cts-clock-policy auto|sdc_strict|include_inferred`(SDC 클럭 스펙 존재 시 추출 정책, 기본 `auto`), `--no-cts-pack`으로 제어할 수 있습니다.
- **핀 기준 좌표 해석**: DEF `+ USE CLOCK` 추출 및 외부 `--cts-dump`/`FloorplanCtsExtractor` 융합 시(셀 origin 또는 매크로 origin/center로 전달된 경우), LEF 핀 기하와 DEF 8방향 orientation(`N`/`S`/`E`/`W`/`FN`/`FS`/`FE`/`FW`)으로 각 Root·Clock Cell(출력 핀)·Sink(FF/Latch/Hard Macro CLK 핀)의 실제 물리 핀 중심 좌표를 계산합니다(다중 포트 매크로 핀은 실제 배선 끝점으로 구분, LEF 핀 미존재 시 배선 끝점 → 셀 중심 순으로 fallback).

## 2-3. 사내 Via 레이어 해석 어댑터 (`ViaLayerResolver`)

공정/PDK마다 상이한 via 마스터 명명 규칙(방향성·BAR·스택 via 등)을 공통 코어에 하드코딩하지 않고 공정별 사내 모듈로 분리하기 위해 **VWP 담당 내부 AI가 추상 계약(`common/floorplan/via_resolver.py:ViaLayerResolver`)을 구현**합니다.

- **허용 수정 위치**:
  - 팩토리 등록: `vwp/integration/corporate_floorplan.py:create_via_layer_resolver()`
  - 공정별 사내 규칙 모듈: `vwp/integration/company_floorplan/via_rules_<pdk>.py` (공정별 1파일)
- **추상 계약 (`common/floorplan/via_resolver.py` — 읽기 전용)**:
  1. `prepare(*, work_dir, project, block, fp_ver, scope_kind, lef_macros, design_stage, net_ver, revision, layout, eco_num)` (선택): DEF `NETS` 추출 전 1회 호출됩니다. 로컬 읽기 전용으로 PDK/프로젝트 정보를 확인할 수 있습니다.
  2. `resolve(via_name: str)`: 고유 via 마스터명당 1회 호출(파서가 메모이즈)됩니다.
     - 단일 cut: `(from_layer, to_layer)`, `(from_layer, to_layer, orientation)`, `(from_layer, to_layer, orientation, cut)` 또는 `ViaLayerResolution(from_layer, to_layer, orientation=..., cut=...)` 반환 (선택 `cut` 태그 지정 시 `VIA_<fl>_<tl>_<orient>_<cut>`으로 cut 구분이 무손실 보존됨)
     - 스택 via: 위 항목의 리스트(예: `[("M1", "M2", "VH", "1CUT"), ("M2", "M3", "HV", "2CUT")]`) 반환
     - 미인식 via: `None` 반환 → 하위 fallback 경로로 위임
- **해석 우선순위 (`common/floorplan/net_route_extractor.py`)**:
  1. `resolver` (`ViaLayerResolver.resolve`)
  2. DEF `VIAS` 헤더 선언
  3. `next_layer_idx` (동일 좌표 `NEW <layer>` 문맥)
  4. 내장 이름 hint (`_VIA_PAIR_HINT_RE`, `_VIA_SINGLE_LAYER_HINT_RE` — resolver 없는 환경 fallback)
  5. `cur_layer` fallback
- **`default_via_map` 접합부 기하·폭 클래스 보정 및 3-tier via 예외 압축 (`NETC` v4 — `NET_ROUTE_CHUNK_BODY_VERSION = 4`)**:
  - Tech LEF를 `--tech-lef`로 별도 지정하면 레이어 기본 폭·NDR/VIARULE 정의 해석에서 `--lef`보다 우선 적용됩니다.
  - `calibrate_default_via_map`이 실제 정규화 net의 접합부 배선 방향(`HV`/`VH`/`H`/`V`/`None`)과 배선 폭 클래스(`1x`/`1.5x`/`2x`/`3x`/`4x+`, `layer_default_widths_um`·NDR·taper 기준)별 최빈 via 마스터를 기준으로 `default_via_by_layer_pair`를 자동 보정합니다. 동일 폭·방향의 비기본 `cut` 변형은 디코더 기하만으로 추론할 수 없으므로 0-좌표 끝점 참조(Tier 1)로 무손실 보존됩니다.
  - 남는 예외 via는 `NETC` v4(v2~v4 공통 3-tier 압축) 스트림에서 `(1) 0-좌표 세그먼트 끝점 참조(pin-landing·스택·비기본 코너)`, `(2) 1D 세그먼트 내부 오프셋(중간 pin-landing·X-crossing)`, `(3) 2D 델타 좌표(부유/0-세그먼트 net)` 3단계 + 통합 `local_via_specs` 테이블로 무손실 압축됩니다(디코더는 기존 `NETC` v1~v4 모두 호환).
- **비교·필터 진단 로그**:
  - 추출 완료 시 `resolver` / `def_vias` / `context` / `hint` / `cur_layer` 경로별 카운트(`via_resolution_stats`)와 `_filter_via_exceptions` 조건별 분해(`not_adjacent` / `default_mismatch` / `endpoint_miss[one_ep/one_int/float]` / `t_junction_miss`) 및 3-tier 인코딩 분포(`via_filter_stats`)를 `logger.info` 및 CLI `stderr`(+ `--dry-run-*` JSON의 `net_route_pack.via_resolution_stats` / `via_filter_stats`)로 출력합니다.
- `create_via_layer_resolver()`가 `ViaLayerResolver`를 반환하면 `python -m vwp.floorplan`이 자동 사용하며, `--use-corporate-via-resolver`를 주면 미연결 시 즉시 실패(`CorporateViaResolverNotConfigured`)로 검증할 수 있습니다.

## 2-4. 사내 TOP 버스 연결 어댑터 (`TopBusResolver` · 기본 + 프로젝트별 선택 부착)

TOP DEF에서 어떤 net 묶음이 하나의 버스인지, master/slave 방향, 버스 이름은 회사 interconnect spec·명명 규칙에 따라 다릅니다. 2026-12-07 사용자 결정으로 공통 코어의 이름·정규식 추정(DEF NETS 그룹핑, 화면 포트명 자동 매칭)을 **제거**했고, **VWP 담당 내부 AI가 추상 계약(`common/floorplan/top_bus_resolver.py`)을 구현**합니다. 기본 resolver와 프로젝트별 resolver가 모두 미연결이면 TOP scene에 버스가 생성되지 않습니다(화면은 수동 추가·CSV만 가능).

- **기본 + 프로젝트별 선택 부착 구조 (2026-12-21 추가)**:
  - **공통 기본 어댑터 (`DefaultTopBusResolver`, 추상 클래스)**: 사내 공통 규칙을 한 번 구현해 `vwp/integration/company_floorplan/top_bus_default.py`에 두고 `create_default_top_bus_resolver()`에서 반환합니다. 프로젝트별 resolver가 등록되지 않은 모든 TOP 프로젝트에 자동 적용됩니다.
  - **프로젝트별 선택 어댑터 (`ProjectTopBusResolver` 또는 `TopBusResolver`, 추상 클래스)**: 기본 규칙과 다르거나 추가/보정이 필요한 프로젝트만 `vwp/integration/company_floorplan/top_bus_<project>.py`로 작성해 `register_project_top_bus_resolvers(registry)`에서 `registry.register_project(project_or_aliases, resolver, mode="replace" | "extend")`로 명시 등록합니다(프로젝트명 대소문자 무시 일치, 별칭 튜플 지원, 자동 plugin 발견 없음).
    - `mode="replace"` (기본): 해당 프로젝트는 기본 resolver를 호출하지 않고 프로젝트 resolver만 실행합니다.
    - `mode="extend"`: 기본 resolver를 먼저 실행·검증한 뒤 프로젝트 resolver를 덧붙입니다(`ChainedTopBusResolver`). 기본 구현은 `merge_top_bus_specs`로 `(bus_name, src.inst, dst.inst)` 일치 항목을 제자리 덮어쓰기하고 신규 항목을 추가하며, 기본 결과의 필터링/삭제·재작성이 필요하면 `ProjectTopBusResolver.resolve_with_default(ctx, default_specs)`를 오버라이드합니다.
- **허용 수정 위치**:
  - 팩토리/레지스트리 등록: `vwp/integration/corporate_floorplan.py`의 `create_default_top_bus_resolver()`, `register_project_top_bus_resolvers(registry)`, (필요 시 `create_top_bus_resolver(project=...)` — 기존 무인자 구현도 하위 호환 유지)
  - 사내 구현 모듈: `vwp/integration/company_floorplan/` (공통 기본 `top_bus_default.py` + 필요한 프로젝트만 `top_bus_<project>.py`)
- **추상 계약 (`common/floorplan/top_bus_resolver.py` — 읽기 전용)**:
  1. `prepare(*, work_dir, project, block, fp_ver, lef_macros, design_stage, net_ver, revision, layout, eco_num)` (선택): TOP scope 파싱 후 1회 호출. 로컬 interconnect spec 등을 읽습니다(`extend` 모드에서는 기본 → 프로젝트 순으로 모두 호출).
  2. `resolve(ctx: TopBusContext) -> Iterable[TopBusSpec]`: 이 TOP의 **확정 버스 목록**을 반환합니다(`DefaultTopBusResolver`·`ProjectTopBusResolver` 모두 필수 추상 메서드).
     - `ctx.subblocks`(`MacroBox`: inst_name·master·bbox), `ctx.top_pins`(TOP DEF PIN), `ctx.lef_macros`(master별 `pin_centers` 등), `ctx.iter_nets()`(TOP DEF `NETS`를 `(net_name, ((inst, pin), ...))`로 스트리밍; TOP PIN은 `TOP_IO_INST`, std-cell 연결 포함 → repeater 추적 가능)를 읽기 전용으로 사용합니다.
     - `TopBusSpec(bus_name, protocol, src, dst, bit_width=1, note="")`: `protocol`은 `AHB|AXI|APB|DATA|CLK|IRQ|CTRL|OTHER`, `src`가 master/driver입니다.
     - `TopBusEndpoint(inst, pins=(), side=None)`: `inst`는 `ctx.subblocks`의 inst_name 또는 `TOP_IO_INST`. `pins`는 그 인스턴스 LEF/TOP PIN 이름(블록 edge 위치 계산용), `side`(`L|R|B|T`)는 핀을 모를 때 edge 지정용입니다.
  3. `ProjectTopBusResolver.resolve_with_default(ctx, default_specs) -> Iterable[TopBusSpec]` (선택): `mode="extend"` 부착 시 기본 resolver의 검증 완료 `default_specs`를 받아 병합/필터링/보정합니다.
- **공통 처리**: `normalize_top_bus_specs`가 계약 위반(미존재 inst, 잘못된 protocol/side, self-loop, `bit_width<1`, 500건 초과)을 `TopBusSpecError`로 **실패 처리**합니다(조용히 버리지 않음). 통과한 spec은 LEF `pin_centers`/TOP PIN으로 edge 좌표·span·side를 계산해 `TopBusLink(source="corporate")`로 scene에 저장하며, 이름·핀 외 원본 DEF/LEF 텍스트는 내보내지 않습니다.
- **기존 데이터**: 이전 추정 링크(`source="def_net"`/`"auto_match"`)는 scene/저장 계획 로드 시 제거됩니다. 해당 TOP DEF를 resolver 연결 후 다시 업로드하면 `corporate` 버스가 채워집니다.
- `create_top_bus_resolver(project=...)`가 `TopBusResolver`(또는 `TopBusResolverRegistry`)를 반환하면 `--scope-kind top` 실행 시 해당 프로젝트에 유효한 resolver를 자동 사용하며, `--use-corporate-top-bus-resolver`를 주면 해당 프로젝트의 유효 resolver 미연결 시 즉시 실패(`CorporateTopBusResolverNotConfigured`)로 검증할 수 있습니다. 실행 로그: `[top-bus] corporate resolver (<resolver_desc>): N bus links`.
- 화면: 버스는 블록 edge에서 수직으로 나가는 **맨해튼(직교) 경로**로 그려지며, 블록을 선택하면 그 블록의 버스·상대 블록만 강조되고 라벨에 상대 블록명과 방향(→ 출력 / ← 입력)이 표시됩니다.

## 2-5. 사내 Sub-block Bus Instance 어댑터 (`BlockBusInstanceResolver`)

Sub-block 내부에서 체크리스트 4번(Async Bridge · AHB Bus Access)에 표시할 Bus 관련 모듈/인스턴스(Async Bridge, AHB/AXI Bridge, Bus Interface 등)는 회사 명명 규칙·interconnect spec·블록 경계 Bus Pin 연결성에 따라 다릅니다. 2026-12-09 사용자 결정으로 프론트엔드의 이름 정규식 자동 색칠(`async|bridge|ahb|apb|bus|csr|xbar`)을 **제거**했고, **VWP 담당 내부 AI가 추상 계약(`common/floorplan/block_bus_resolver.py:BlockBusInstanceResolver`)을 구현**합니다. resolver가 없으면 `scene.bus_instances`는 비어 있으며 화면에서 임의 인스턴스를 자동 색칠하지 않습니다.

- **허용 수정 위치**:
  - 팩토리 등록: `vwp/integration/corporate_floorplan.py:create_block_bus_resolver()`
  - 사내 구현 모듈: `vwp/integration/company_floorplan/` (예: `block_bus_<project>.py`)
- **추상 계약 (`common/floorplan/block_bus_resolver.py` — 읽기 전용)**:
  1. `prepare(*, work_dir, project, block, fp_ver, lef_macros, design_stage, net_ver, revision, layout, eco_num)` (선택): subblock 파싱 후 1회 호출. 로컬 사내 spec·매핑 파일을 읽습니다.
  2. `resolve(ctx: BlockBusContext) -> Iterable[BlockBusSpec]`: 이 Sub-block의 **확정 Bus Instance 목록**을 반환합니다.
     - `ctx.macros`, `ctx.pins`, `ctx.module_regions`, `ctx.lef_macros`, `ctx.iter_nets()`(블록 DEF `NETS` 스트리밍, 블록 경계 PIN은 `TOP_IO_INST` → Bus Pin에서 Async Bridge·연결 SRAM까지 로컬 추적 가능)를 읽기 전용으로 사용합니다.
     - `BlockBusSpec(hier_path, bus_name="", protocol="OTHER", role="async_bridge", label="", pins=(), related_srams=(), note="")`:
       - `hier_path`: `DAFPCELL`/`module_regions`의 계층 모듈 경로 또는 Hard Macro `inst_name`
       - `bus_name`: TOP `TopBusLink.bus_name`과 일치시키면 체크리스트 4번 분할 뷰에서 **좌측 TOP Bus 선 색과 우측 Block Bus Instance 강조 색이 동일하게 자동 동기화**됩니다.
       - `role`: `async_bridge|ahb_bridge|bus_if|bus_master|bus_slave|xbar|other`
       - `related_srams`: 연관 AHB Access SRAM `inst_name` 목록(체크리스트 4번 AHB Access SRAM 자동 감지에 반영)
- **공통 처리**: `normalize_block_bus_specs`가 계약 위반(빈/공백 포함 `hier_path`, 미존재 루트/매크로, 잘못된 `protocol`/`role`, 미존재 `related_srams`, 200건 초과)을 `BlockBusSpecError`로 **실패 처리**합니다. 통과한 항목만 `BlockBusInstance(source="corporate")`로 `FloorplanScene.bus_instances`에 저장되며 원본 DEF/LEF·일반 넷은 내보내지 않습니다.
- `create_block_bus_resolver()`가 `BlockBusInstanceResolver`를 반환하면 `--scope-kind subblock` 실행 시 자동 사용하며, `--use-corporate-block-bus-resolver`를 주면 미연결 시 즉시 실패(`CorporateBlockBusResolverNotConfigured`)로 검증할 수 있습니다. 실행 로그: `[block-bus] corporate resolver: N bus instances`.

## 2-6. 사내 DFT · Scan / OCC 어댑터 (`FloorplanScanResolver`)

OCC(On-Chip Clock Controller), EDT Decompressor/Compactor, WBR(Wrapper Boundary Register), Lockup Latch, SIB, PSE 등 사내 DFT/Scan 제어기 명명 규칙과 로컬 단독 `.scandef` 위치는 **VWP 담당 내부 AI가 추상 계약(`common/floorplan/scan_resolver.py:FloorplanScanResolver`)을 구현**해 연동합니다. 어댑터가 미연결이어도 DEF 내장 `SCANCHAINS`, `--scan-def`, `--scan-map`만으로 `DAFPSCAN` 팩을 생성할 수 있습니다.

- **허용 수정 위치**:
  - 팩토리 등록: `vwp/integration/corporate_floorplan.py:create_scan_resolver()`
  - 사내 구현 모듈: `vwp/integration/company_floorplan/`
- **추상 계약 (`common/floorplan/scan_resolver.py` — 읽기 전용)**:
  1. `prepare(*, work_dir, project, block, fp_ver, **kwargs)` (선택): 로컬 DFT 스펙·매핑 파일을 1회 읽기 전용으로 로드합니다.
  2. `discover_scan_defs(ctx: ScanContext) -> Iterable[Path]` (선택): CLI에서 `--scan-def`를 넘기지 않았을 때 로컬 작업 디렉터리에서 단독 `.scandef` 파일 경로를 자동 탐색합니다.
  3. `resolve(ctx: ScanContext) -> ScanResolverResult | Iterable[ScanElementSpec]`: 확정 DFT/Scan 요소 목록(및 선택 `scan_def_paths`, `source_tool="def"|"tessent"|"dftmax"|"fc"|"innovus"|"mixed"`)을 반환합니다.
     - `ctx`는 `work_dir`, `project`, `block`, `fp_ver`, `def_path`, `scan_def_paths`, `macros`, `pins`, `module_regions`, `lef_macros`, `iter_components()`(로컬 DEF 컴포넌트 `(inst_name, master, x_um, y_um)` 스트리밍)를 읽기 전용으로 제공합니다.
     - `ScanElementSpec(kind, hier_path, name="", clock_domain="", related_pins=(), note="")`: `kind`는 `occ | edt_decomp | edt_comp | edt | wbr | lockup | sib | pse | other` 중 하나이며, `hier_path`는 계층 모듈 접두사 또는 leaf 인스턴스 경로를 지정합니다.
- **공통 검증**: `normalize_scan_specs`가 잘못된 `kind`/`source_tool`·빈 `hier_path`·최대 4,096건/`related_pins` 32개 초과를 `ScanSpecError`로 거부하며, 원본 DEF/LEF·일반 셀 마스터명은 반출하지 않습니다.
- **CLI 제어**: `--use-corporate-scan-resolver`(미연결 시 즉시 실패), `--scan-def <path ...>`(단독 `SCANCHAINS` DEF), `--scan-map <scan_map.json>`, `--occ-cluster-threshold <um>`(OCC 클러스터 거리 임계값), `--scan-pack`/`--no-scan-pack`(기본 활성), `--dry-run-scan-pack`/`--upload-scan-pack`.

## 3. 사내 BIST 매핑 어댑터 연결 지점 (기존 호환 유지)

- 파일 위치: `vwp/integration/corporate_floorplan.py:extract_bist_groups()` 및 `vwp/integration/company_floorplan/`
- 기본 내장 Tessent MBIST 자동 추출(VWP 로컬 전용, `--auto-bist` 기본 활성 / `--no-auto-bist`로 비활성화): `COMPONENTS`에 `.*_rtl_tessent_mbist_c<N>_controller_inst` controller 셀이 존재할 때 LEF `PIN DIRECTION`과 DEF `NETS`의 조합회로 방향성 fanout(FF/Latch·Hard Macro에서 중단)을 로컬 추적해 도달하는 `kind == "sram"` 매크로에 `MBIST_C<N>` 그룹과 controller 모듈 경로(leaf FF명 제외)를 자동 부여합니다. 동일 `<N>`의 서로 다른 prefix가 공존하면 prefix로 분리하며, `--bist-map` · `enrich_macro_instance` · `--use-corporate-bist`가 지정한 값이 우선합니다.
- `FloorplanMacroClassifier.enrich_macro_instance`에서 `bist_group`/`bist_controller`를 직접 채우거나, 기존처럼 `extract_bist_groups` (`--use-corporate-bist`) 또는 `--bist-map <bist.json|bist.csv>`를 사용할 수 있습니다.
- 반환 형식:
  ```python
  {
      "u_l1/sram_0": {"bist_group": "MBIST_G0", "controller": "u_mbist_0"},
      "u_l1/sram_1": {"bist_group": "MBIST_G0", "controller": "u_mbist_0"},
  }
  ```

## 4. CLI 실행 예시 (통합 `NET_VER + Revision + layout + eco_num` 단일 축)

별도의 `--fp-ver` · `--step` 체계를 사용하지 않고, Area/Power · Sanity와 완전히 동일한 Design Atlas 카탈로그 버전(`--net-ver`, `--revision`, `--layout`, `--eco-num`)으로 수집합니다.
`--eco-num`에 물리 PnR 단계(`syn`, `place`, `cts`, `psyn`, `route`, `route_opt`, `chip_finish`)와 `chip_finish` 이후 ECO(`eco00`~`eco99` 및 기타 사내 `eco_num`)를 그대로 지정하면, Floorplan Review 화면에서 같은 `NET_VER · Revision · layout` 아래에 `SYN → … → CHIP_FINISH → ECO01 → …` 순으로 자동 정렬·연결됩니다.
사내 어댑터(`FloorplanMacroClassifier.prepare`, `FloorplanCellClassifier.prepare`, `FloorplanCtsExtractor.prepare/extract`, `ViaLayerResolver.prepare`, `TopBusResolver.prepare`, `BlockBusInstanceResolver.prepare`, `FloorplanScanResolver.prepare`, `extract_bist_groups`)에는 기존 `fp_ver`(`<net_ver>/<revision>/<layout>/<eco_num>`)과 함께 선택적 키워드 인자 `design_stage`(`eco_num` 정규화 값), `net_ver`, `revision`, `layout`, `eco_num`가 하위 호환 방식으로 전달됩니다.

```bash
# 예 1) PnR 단계 (cts)
python -m vwp.floorplan \
  --project ProjA --block GPU_SHADER \
  --net-ver NET_04 --revision rev2 --layout POST --eco-num cts --register-version \
  --tool fc \
  --scope-kind subblock \
  --def ./pnr/cts/GPU_SHADER.def.gz \
  --tech-lef ./lef/tech.lef \
  --lef ./lef/sram_macros.lef \
  --use-corporate-classifier --use-corporate-cell-classifier --use-corporate-cts-extractor --use-corporate-bist \
  --url https://vwp-bridge.internal:8000

# 예 2) chip_finish 이후 ECO (eco01)
python -m vwp.floorplan \
  --project ProjA --block GPU_SHADER \
  --net-ver NET_04 --revision rev2 --layout POST --eco-num eco01 --previous-eco-num chip_finish --register-version \
  --tool fc \
  --scope-kind subblock \
  --def ./pnr/eco01/GPU_SHADER.def.gz \
  --tech-lef ./lef/tech.lef \
  --lef ./lef/sram_macros.lef \
  --use-corporate-classifier --use-corporate-cell-classifier --use-corporate-cts-extractor --use-corporate-bist \
  --url https://vwp-bridge.internal:8000

# 예 3) LSF 계산 노드(파싱·팩 생성, bridge 차단) -> 로그인 노드(경량 업로드) 분리 실행
# (A) LSF 계산 노드: --url 없이 전체 익명 번들 생성
#     (manifest.json + overview.svg + scene.json + 표준 7종 팩 cell/cell_name/pin/pmk/cts/routing/scan
#      + CAS 팩 net_route/netlist + 선택 auto_place_input)
python -m vwp.floorplan \
  --project ProjA --block GPU_SHADER \
  --net-ver NET_04 --revision rev2 --layout POST --eco-num route --register-version \
  --tool fc --scope-kind subblock \
  --def ./pnr/route/GPU_SHADER.def.gz \
  --tech-lef ./lef/tech.lef \
  --lef ./lef/sram_macros.lef \
  --dry-run-dir ./fp_bundle/GPU_SHADER_route

# (B) 로그인 노드: DEF/LEF 파싱 없이 생성된 번들을 그대로 업로드 (필요 시 --register-version 등 옵션 덮어쓰기 가능)
python -m vwp.floorplan \
  --upload-dir ./fp_bundle/GPU_SHADER_route \
  --url https://vwp-bridge.internal:8000

# (C) 개별 --dry-run-*-pack 산출물(예: routing pack만 재업로드) 단독 업로드도 가능
python -m vwp.floorplan \
  --project ProjA --block GPU_SHADER \
  --net-ver NET_04 --revision rev2 --layout POST --eco-num route \
  --upload-routing-pack ./rtg_out \
  --url https://vwp-bridge.internal:8000
```

### 주요 CLI 옵션 요약 (`python -m vwp.floorplan`)

| 분류 | 주요 옵션 | 설명 |
|---|---|---|
| 입력·LEF/보조 이미지 | `--def`, `--tech-lef`, `--lef`, `--extra-image KIND:VIEW:PATH` | `--tech-lef`는 레이어/Via/NDR 규칙 해석에서 `--lef`보다 우선. `--extra-image`로 혼잡도 등 보조 PNG/WebP/JPEG 첨부 |
| 표준 팩 제어 | `--[no-]cell-pack`, `--[no-]cell-name-pack`, `--[no-]pin-pack`, `--[no-]pmk-pack`, `--[no-]cts-pack`, `--[no-]routing-pack`, `--[no-]scan-pack` | 표준 7종 팩 개별 활성/비활성(기본 모두 활성). `--cts-clock-policy auto\|sdc_strict\|include_inferred`, `--scan-def`, `--scan-map`, `--occ-cluster-threshold` 포함 |
| CAS 배선·넷리스트 팩 | `--[no-]net-route-pack`, `--net-route-include-clock`, `--net-route-codec zlib\|lzma`, `--[no-]net-route-overlay`, `--net-route-max-depth`, `--net-route-base-dir`, `--[no-]netlist-pack` (`--[no-]connectivity-pack`), `--[no-]netlist-overlay`, `--netlist-max-depth`, `--netlist-base-dir` | `DAFPNET1` 데이터 배선 및 통합 `DAFPNETL` v2 넷리스트 CAS 팩 제어(기본 활성) |
| 역델타·CAS 캐시 | `--[no-]reverse-delta`, `--reverse-delta-stride`, `--cas-cache-dir`, `--no-cas-cache` | VWP 병렬 `DAFPDLT1` 역델타(기본 활성) 및 로컬 L0 CAS 디스크 캐시 제어 |
| Auto-Placement 입력 | `--[no-]auto-place-input`, `--[no-]ignore-existing-cells`, `--pdn-spec` | opt-in `DAFPOPT1` 요약 팩 생성(기본 비활성; 활성 시 `--ignore-existing-cells` Clean-Slate 기본 활성, `--pdn-spec` 정적 PDN 파싱) |
| 분리 실행 (dry-run / 단독 업로드) | `--dry-run-dir`, `--upload-dir`, `--dry-run-*-pack`, `--upload-*-pack` | `cell`, `cell-name`, `pin`, `pmk`, `cts`, `routing`, `scan`, `net-route`, `netlist`(`connectivity`), `auto-place-input`별 로컬 출력 및 DEF 재파싱 없는 단독 업로드 지원 |
| 실행·연결 | `--workers`, `--timeout`, `--url` (환경변수 `AREA_POWER_SERVER_URL`) | 병렬 워커 수, HTTP timeout(기본 180초), 중앙 `vwp_bridge.area_power` 주소 지정 |
