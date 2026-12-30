# Floorplan 통합 CTS · Web Clock Tree Analyzer (`DAFPCTS1` v1) 설계 및 연동 안내

- 개정: 2026-12-30 (최초 작성: 2026-11-30) / 상태: **구현 완료** (Rust 네이티브 엔진 필수 · `DAFPDLT1` CAS/Reverse Delta 지원)
- 지원 EDA 툴: **Synopsys ICC2 / Fusion Compiler** 및 **Cadence Innovus (CCOpt)** + **DEF `+ USE CLOCK` 단독 모드**
- 기본 Routing 저장 모드: **FULL** (Trunk/Branch + Leaf 전체 클럭 배선, `<= 3.5 MiB/part` `zlib` 컬럼형 압축)

---

## 1. 아키텍처 및 데이터 흐름

```mermaid
flowchart LR
  subgraph VWP["VWP 로컬 전용 (Rust 네이티브 필수)"]
    DEF["DEF/LEF (REGIONS+GROUPS + USE CLOCK)"] --> EX["cts_extractor.py · cts_merge.py\n+ _floorplan_rs (src/cts/*.rs)\n(+ corporate create_cts_extractor)"]
    EDA["ICC2/FC · Innovus CTS 덤프\n(--cts-dump / --cts-bounds)"] --> DP["cts_dump_parser.py\n(JSON + Rust TSV)"]
    DP --> EX
    EX --> PK["cts_pack.py → DAFPCTS1 v1\n(index + CAS parts <=3.5 MiB\n+ DAFPDLT1 --reverse-delta)"]
  end
  subgraph Bridge["VWP-bridge"]
    PK --> EP["POST /api/area-power/floorplans/cts-pack\n(FLOORPLAN_CTS_PACK=0 토글)"]
    EP --> DB["di_design_artifact (artifact_kind='clock_tree')\n또는 임시 fp_artifact_tmp"]
  end
  subgraph OA["OA & 브라우저"]
    DB --> API["GET /versions/{id} (cts_pack)\nGET /artifacts/{id}/content (Range 206)\nPOST /artifacts/slices"]
    API --> WEB["ctsPack.ts → ctsGl.ts (WebGL2)\nFloorplanCanvas + CtsAnalyzerDock + 체크리스트/Confluence"]
  end
```

- **필수 Rust 네이티브 엔진 (`require_rust_accel()`)**: `rust/floorplan_rs/src/cts/` (`classify.rs`, `def_scan.rs`, `graph_bfs.rs`, `pack_builder.rs`, `pin_spatial.rs`, `tsv_dump.rs` → `common/floorplan/_floorplan_rs.abi3.so`)가 DEF `+ USE CLOCK` 스캔·LEF 핀 공간 매칭·클럭 트리 BFS·TSV 덤프 파싱·`DAFPCTS1` SoA 블록 인코딩을 수행합니다.
- **모듈화된 Python 코어 (`common/floorplan/`)**:
  - `cts_models.py`: `RawCts*` 데이터 모델, `CtsClockPolicy` / `CtsRoutingMode` 상수, `FloorplanCtsExtractor` 사내 어댑터 ABC
  - `cts_dump_parser.py`: JSON 및 Rust TSV 덤프 파서(`parse_cts_dump_file`), Bounds 파서(`parse_cts_bounds_file`)
  - `cts_extractor.py`: DEF/SDC 클럭 추출 파사드 및 클럭 정책(`auto` / `sdc_strict` / `include_inferred`) 처리
  - `cts_merge.py`: EDA 덤프·사내 추출기·DEF 결과 융합 및 셀 원점→LEF 핀 좌표 보정
  - `cts_pack.py`: `DAFPCTS1` v1 바이너리 코덱 및 Pydantic `extra="forbid"` 엄격 검증기
- **CAS 및 Reverse Delta (`DAFPDLT1`)**: `vwp.floorplan`의 `--reverse-delta`(기본 활성)를 통해 이전 버전/ECO와 동일한 CAS 파트는 중복 전송을 생략하고, 변경된 파트·인덱스는 `DAFPDLT1` 역방향 델타로 압축 저장합니다.
- **서버 비활성화 토글**: VWP-bridge 환경변수 `FLOORPLAN_CTS_PACK=0`(또는 `false`/`off`/`no`/`disabled`)으로 CTS 팩 수신 엔드포인트를 비활성화(HTTP 503)할 수 있습니다.

---

## 2. 데이터 및 보안 경계 (강제)

- **저장 허용**:
  - 양자화 좌표(`u16`), Depth(`u8`), **7종 셀 역할 코드(`u8`)**: `ROOT=0 / BUF=1 / INV=2 / ICG=3 / MUX=4 / DIV=5 / LOGIC=6`(`CTS_ROLE_LOGIC = 6`).
  - 노드 플래그(`u8`): `reconvergent`(재수렴 분기, bit 0), `out_of_bound`(bit 1), `slew_violation`(Slew 위반, bit 2).
  - Arrival/Skew/Slew(`0.1 ps` 정수), Fanout, Clock명·Skew Group명, Floorplan Bound명/타입/폴리곤, Hard Macro CLK 핀명·좌표.
  - **Sink FF/Latch 인스턴스명**(`sink_names` front-coded 블록, 2026-12-09 승인 — `DAFPNAME` v1과 동일 경계; `sink_names`가 없는 기존 레거시 CTS 팩은 브라우저에서 `cell_name_pack` + `cell_pack` 박스 힌트로 온디맨드 자동 폴백).
  - 클럭 넷(`+ USE CLOCK`) 배선 선분 좌표·메탈 레이어·Trunk/Leaf·NDR/Shield 플래그.
  - **인덱스 메타 확장 (`CtsPackIndex`)**:
    - `design_stage`: 단계 메타데이터(`syn`/`place`/`cts`/`route`/`eco*` 등).
    - `clocks[]` 확장: `parent_clock_ids`(다중 부모 클럭 ID 목록), `clock_origin`(`"sdc"` | `"def"` | `"inferred_port"` | `"inferred_macro"` | `"inferred_pll"` | `"inferred_divider"` | `"inferred_source"`).
    - `clock_sets` (`CtsClockSet`): 공유 MUX/reconvergent 서브트리의 다중 클럭 소유 그룹(`id`, `clock_ids`, `primary_clock_id`, `depth_offsets`). SoA 행을 중복 저장하지 않고 멤버 클럭별 정확한 깊이 오프셋(`depth(v, c) = base_depth(v) + offset`)을 0바이트 오버헤드로 보존합니다.
    - `clock_policy` (`"sdc_strict"` | `"include_inferred"` | `"def_infer"`): SDC 클럭 정의가 있을 때 미선언 `+ USE CLOCK` 넷 처리 정책 기록.
    - `unmatched_clock_nets` (`CtsUnmatchedClockSummary`): SDC에 미선언된 물리 `+ USE CLOCK` 넷의 진단 요약(TOP 포트명·Hard Macro `inst/pin`·익명 라벨 `inferred_div_#N` / `inferred_src_#N`만 허용; std-cell 리프명이나 임의 시그널 넷명은 저장 금지).
- **절대 미저장**: 라이브러리 셀 마스터명(Vth/Drive), 일반 시그널 넷명, PG(`SPECIALNETS`), 원본 DEF/LEF/리포트 원문.

---

## 3. 예상 DB 용량 (`DAFPCTS1` v1, FULL vs Trunk-only)

| 블록 규모 | Clock Cells | Sink Pins | Clock 배선 선분 (FULL / Trunk) | FULL Pack (`di_design_artifact`) | Trunk-only (`--cts-routing trunk`) |
|---|---:|---:|---:|---:|---:|
| 소형 Sub-block (5만 셀) | 400 | 5,000 | 12K / 3K | ~0.16 MiB (1 part) | ~0.12 MiB |
| 중형 Sub-block (30만 셀) | 2,500 | 35,000 | 75K / 18K | ~0.62 MiB (1 part) | ~0.38 MiB |
| 대형 Sub-block (150만 셀) | 12,000 | 180,000 | 380K / 85K | ~2.85 MiB (1 part) | ~1.59 MiB |
| 초대형 Mega/TOP (500만 셀) | 40,000 | 600,000 | 1.2M / 250K | ~9.04 MiB (3 parts) | ~4.97 MiB |

---

## 4. 표준 경량 TSV/JSON 덤프 형식 (`--cts-dump`) 및 참고 EDA TCL

`vwp/integration/corporate_floorplan.py:create_cts_extractor()`를 직접 구현하거나, PnR/CTS 런 종료 시 아래 표준 TSV(`.tsv` 또는 `.tsv.gz`, Rust `parse_cts_tsv_dump_rs` 파싱) / JSON(`.json` 또는 `.json.gz`) 1개를 출력해 `--cts-dump`로 전달하면 **시나리오/모드(`set_case_analysis`·Clock MUX) 기준의 활성 트리·타이밍과 DEF의 FULL 클럭 배선(`+ USE CLOCK`) 및 `REGIONS`/`GROUPS`를 자동 융합·가지치기**합니다.

```text
# TOOL=fc          (icc2 | fc | innovus)
# CORNER=ss_0p75v_125c   (또는 # SCENARIO=func_ss_0p75v_125c)
CLOCK   <name>  <root_pin>  <root_x_um> <root_y_um> [parent_clock] [is_generated:0|1] [gen_rule:/2|mux|icg] [period_ns] [extra_sources]
BOUND   <name>  <fence|guide|exclusive|soft|movebound|region>  <x0,y0,x1,y1>   [pat1,pat2]
NODE    <id>    <parent_id> <clock> <depth> <root|buf|inv|icg|mux|div|logic>  <x> <y> <arrival_ps> <slew_ps> <fanout> [skew_group] [bound] [inst_hint] [slew_viol:0|1]
SINK    <parent_id> <clock> <depth> <x> <y> <arrival_ps> <slew_ps> <is_macro:0|1> [macro_inst] [pin] [skew_group] [bound] [inst_hint] [skew_ps] [is_latch:0|1] [slew_viol:0|1]
ROUTE   <clock> <metal_layer> <depth> <x0> <y0> <x1> <y1> <width_um> <trunk:0|1> <leaf:0|1> [ndr:0|1] [shield:0|1]
```

> - 빈 선택 컬럼은 `-` 또는 `NA`로 자리맞춤하면 자동 무시됩니다. `SINK`의 `[skew_ps]`를 생략(`-`)하면 `arrival_ps - clock_median`으로 자동 계산됩니다.
> - `CLOCK` 행의 선택 컬럼 `[parent_clock] [is_generated] [gen_rule] [period_ns] [extra_sources]`(JSON에서는 다중 부모 `parent_clocks` / `master_clocks`도 지원)로 **Root Master (`M`) → Generated (`G`) → Generated (`G`)** 다단·다중 부모 클럭 계층을 표현합니다(ICC2/FC `get_attribute $clk master_clock` / `is_generated` / `divide_by` · Innovus `get_db clocks .master_clock`).
> - `NODE` 역할은 `root`/`buf`/`inv`/`icg`/`mux`/`div` 외에 클럭 경로 상의 조합/비표준 로직 셀을 위한 **`logic`**(`CTS_ROLE_LOGIC = 6`)을 지원하며, 재수렴(`reconvergent`) 플래그는 그래프 BFS/융합 단계에서 자동 산출되고 `[slew_viol:0|1]`은 `slew_violation` 플래그로 기록됩니다.
> - `NODE`·`SINK`의 좌표를 `0 0`으로 두어도 `inst_hint` + `pin`(또는 `inst/pin`)이 있으면 VWP가 DEF/LEF에서 정확한 물리 핀 좌표를 자동 보정합니다.
> - **자동 융합 & Scan/DFT 브랜치 가지치기 (2가지 모드 모두 지원)**:
>   1. **풀 덤프 모드 (`CLOCK` + `NODE` + `SINK`, `ROUTE` 생략)**: FC의 `NODE`/`SINK`(노드·싱크 `arrival_ps`·`skew_ps`·`slew_ps` 포함)를 그대로 사용하고, DEF `+ USE CLOCK` 배선 중 FC 활성 노드/싱크에 도달하는 넷만 남겨 Scan/DFT·차단된 MUX 브랜치 배선을 자동 제거합니다.
>   2. **경량 싱크 타이밍 모드 (`CLOCK` + `SINK`만 출력, `NODE`/`ROUTE` 생략)**: DEF BFS로 클럭 트리 `NODE`(`BUF`/`INV`/`ICG`/`MUX`/`DIV`/`LOGIC`)·`parent_node_id`·`ROUTE`를 복원한 뒤, FC `SINK` 목록에 있는 핀만 남기고 FC의 `arrival_ps`·`skew_ps`·`slew_ps`·`skew_group`·`is_latch`를 주입하며, Scan/DFT 전용 브랜치의 `NODE`와 `ROUTE`를 루트 방향 역추적으로 자동 제거합니다.
> - `NODE` 행의 `inst_hint`는 VWP 로컬에서 Bound 소속 대조·DEF 배선 가지치기에만 사용되고 `DAFPCTS1` 바이너리 생성 시 제거됩니다. `SINK` 행의 `inst_hint`는 `sink_names` 블록에 압축 저장되어 CTS 리뷰 UI에서 FF/Latch 인스턴스명으로 표시됩니다.

### 4.1 VWP CLI 실행 예시 및 주요 옵션

`vwp.floorplan`은 Area/Power · Sanity와 동일한 카탈로그 버전 식별자(`--net-ver`, `--revision`, `--layout`, `--eco-num` + `--register-version`, 또는 기등록 버전 조회용 `--version`)를 사용합니다.

```bash
python -m vwp.floorplan \
  --project ProjA --block GPU_SHADER \
  --net-ver NET_04 --revision rev2 --layout POST --eco-num cts --register-version \
  --tool fc \
  --def ./pnr/GPU_SHADER.post_cts.def.gz \
  --lef ./lef/tech.lef ./lef/macros.lef \
  --cts-dump ./cts/cts_export.tsv.gz \
  --cts-routing full \
  --cts-clock-policy auto \
  --url https://vwp-bridge.internal:8081
```

| 옵션 | 기본값 | 설명 |
|---|---|---|
| `--cts-pack` / `--no-cts-pack` | 활성 | `DAFPCTS1` CTS 클럭 트리 팩 추출·업로드 켜기/끄기 |
| `--cts-dump PATH` | 없음 | 로컬 EDA CTS 덤프(`JSON`/`TSV`/`.gz`) 경로 |
| `--cts-bounds PATH` | 없음 | 추가 Floorplan Bounds(`JSON`/`TSV`/`.gz`) 경로 |
| `--cts-routing full\|trunk\|none` | `full` | 클럭 배선 저장 범위 |
| `--cts-clock-policy auto\|sdc_strict\|include_inferred` | `auto` | SDC 클럭 정의 존재 시 미선언 `+ USE CLOCK` 넷 처리 정책(`sdc_strict`: 미선언 넷을 `unmatched_clock_nets` 진단으로만 분리, `include_inferred`: 추론 클럭으로 승격 포함, `auto`: 정책 자동 결정) |
| `--use-corporate-cts-extractor` | 비활성 | 사내 `vwp.integration.corporate_floorplan.create_cts_extractor()` 사용 필수화 |
| `--dry-run-cts-pack DIR` | 없음 | 추출한 `DAFPCTS1` 인덱스/파트를 로컬 `DIR`에만 기록하고 업로드 생략 |
| `--upload-cts-pack DIR` | 없음 | LSF 등에서 사전 생성한 `DIR`의 `DAFPCTS1` 팩을 DEF 재파싱 없이 업로드 |
| `--reverse-delta` / `--no-reverse-delta` | 활성 | 이전 버전 대비 CAS + `DAFPDLT1` 역방향 델타 병렬 계산·업로드 |

### 4.2 참고: Synopsys ICC2 / Fusion Compiler 시나리오 기반 Export 요점 및 참고 TCL

- **핵심**: 반드시 대상 Mission Mode의 단일 시나리오(`current_scenario <mission_scenario>`)를 고정한 뒤 추출해야 Scan lockup latch·DFT/MBIST 레지스터·`set_case_analysis`로 차단된 MUX 브랜치가 제외됩니다.
- **시간 단위 주의**: FC 기본 시간 단위가 `ns`이면 `arrival_ps` / `slew_ps` 출력 시 `× 1000.0` 변환(`ps` 단위)이 필요합니다.
- **경량 `CLOCK` + `SINK` (arrival/skew/slew 포함) 빠른 추출 참고 TCL** (DEF가 트리 `NODE`·`ROUTE`를 복원하고 Scan 브랜치를 자동 가지치기):

```tcl
# Usage inside Fusion Compiler / ICC2 (adjust scenario name & time scale ns->ps)
set target_scenario "func_ss_0p75v_125c"
current_scenario $target_scenario
set time_to_ps 1000.0 ;# 1000.0 if library time unit is ns, 1.0 if ps

set fh [open "| gzip -c > ./cts_export.tsv.gz" w]
puts $fh "# TOOL=fc"
puts $fh "# SCENARIO=$target_scenario"

# 1. CLOCK rows (physical clocks in active scenario; skip source-less virtual clocks)
foreach_in_collection clk [get_clocks -quiet] {
    set cname [get_object_name $clk]
    set srcs  [get_attribute -quiet $clk sources]
    if {[sizeof_collection $srcs] == 0} { continue }
    set rpin  [get_object_name [index_collection $srcs 0]]
    set is_gen [expr {[get_attribute -quiet $clk is_generated] eq "true" ? 1 : 0}]
    set mclk  [get_attribute -quiet $clk master_clock]
    set pname [expr {$mclk ne "" ? [get_object_name $mclk] : "-"}]
    set div   [get_attribute -quiet $clk divide_by]
    set grule [expr {$div ne "" ? "/$div" : ($is_gen ? "gen" : "-")}]
    set per   [get_attribute -quiet $clk period]
    if {$per eq ""} { set per "-" }
    puts $fh [join [list CLOCK $cname $rpin 0 0 $pname $is_gen $grule $per] "\t"]
}

# 2. SINK rows (scenario-active sink pins with arrival/slew; DEF supplies exact LEF coords, tree NODEs & pruned ROUTEs)
foreach_in_collection clk [get_clocks -quiet] {
    set cname [get_object_name $clk]
    if {[sizeof_collection [get_attribute -quiet $clk sources]] == 0} { continue }
    set sinks [get_clock_tree_pins -quiet -clocks $clk -filter "is_sink==true"]
    foreach_in_collection sp $sinks {
        set full_pin [get_object_name $sp]
        set cell_obj [get_cells -quiet -of_objects $sp]
        set inst_nm  [expr {[sizeof_collection $cell_obj] > 0 ? [get_object_name $cell_obj] : $full_pin}]
        set pin_nm   [get_attribute -quiet $sp name]
        if {$pin_nm eq ""} { set pin_nm "CLK" }
        set is_mac   [expr {[get_attribute -quiet $cell_obj is_hard_macro] eq "true" ? 1 : 0}]
        set is_lat   [expr {[get_attribute -quiet $cell_obj is_positive_level_sensitive] eq "true" || [get_attribute -quiet $cell_obj is_negative_level_sensitive] eq "true" ? 1 : 0}]
        set arr_raw  [get_attribute -quiet $sp max_rise_arrival]
        if {$arr_raw eq ""} { set arr_raw [get_attribute -quiet $sp arrival] }
        set slew_raw [get_attribute -quiet $sp max_rise_transition]
        if {$slew_raw eq ""} { set slew_raw [get_attribute -quiet $sp transition] }
        set arr_ps   [expr {$arr_raw ne "" ? [format "%.2f" [expr {$arr_raw * $time_to_ps}]] : "NA"}]
        set slew_ps  [expr {$slew_raw ne "" ? [format "%.2f" [expr {$slew_raw * $time_to_ps}]] : "NA"}]
        set lvl      [get_attribute -quiet $sp clock_tree_level]
        if {$lvl eq ""} { set lvl 0 }
        set mac_col  [expr {$is_mac ? $inst_nm : "-"}]
        puts $fh [join [list SINK -1 $cname $lvl 0 0 $arr_ps $slew_ps $is_mac $mac_col $pin_nm - - $inst_nm - $is_lat 0] "\t"]
    }
}
close $fh
```

- **풀 `NODE` + `SINK` 덤프 확장 시**: 위 스크립트에 `get_clock_tree_pins -clocks $clk -filter "is_sink==false"`(또는 `get_clock_tree_cells`)로 전역 고유 `id` / `parent_id`의 `NODE` 행을 함께 출력하면 노드 단위 `arrival_ps`·`slew_ps`까지 FC 실측치로 표시되며, DEF `+ USE CLOCK` 배선은 동일하게 FC 활성 노드/싱크 브랜치만 남겨 자동 가지치기됩니다.
- Bounds: `get_bounds` (`name`, `type`, `boundary`, `cells`) → `BOUND` 행 출력 (생략 시 DEF `REGIONS`/`GROUPS` 사용).
- Clock Routing: Post-CTS DEF의 `NETS` (`+ USE CLOCK`)를 VWP 파서가 자동 추출·가지치기하므로 `ROUTE` 행은 생략 가능.

### 4.3 참고: Cadence Innovus (CCOpt) 경량 Export 요점
- Bounds: `DEF REGIONS` (`+ TYPE FENCE|GUIDE`) + `DEF GROUPS` 자동 파싱 또는 `get_db regions` → `BOUND` 행 출력
- Clock Tree & Timing: `get_ccopt_clock_tree_cells` / `get_ccopt_clock_tree_sinks` / `get_ccopt_skew_group_delay` (`get_db clock_trees`) → `NODE` / `SINK` 행 출력
- Clock Routing: Post-CTS DEF의 `+ USE CLOCK` 자동 파싱으로 FULL 배선 확보
- AI 커맨드 연동: `cts.set_state` (`subtree`/`icg` 색상·최장 경로·서브트리 버킷 포함), `cts.focus_sink`, `cts.open_tab`, `cts.open_tree_split`, `query.cts_clocks`, `query.cts_sinks`, `query.cts_details` — 전체 규격 및 확장 규칙은 [FLOORPLAN_AI_COMMANDS.md](FLOORPLAN_AI_COMMANDS.md) 참조
