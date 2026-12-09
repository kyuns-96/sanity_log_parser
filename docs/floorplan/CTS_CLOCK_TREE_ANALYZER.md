# Floorplan 통합 CTS · Web Clock Tree Analyzer (`DAFPCTS1` v1) 설계 및 연동 안내

- 작성일: 2026-11-30 / 상태: **구현 완료** (`115`)
- 지원 EDA 툴: **Synopsys ICC2 / Fusion Compiler** 및 **Cadence Innovus (CCOpt)** + **DEF `+ USE CLOCK` 단독 모드**
- 기본 Routing 저장 모드: **FULL** (Trunk/Branch + Leaf 전체 클럭 배선, `<= 3.5 MiB/part` `zlib` 컬럼형 압축)

---

## 1. 아키텍처 및 데이터 흐름

```mermaid
flowchart LR
  subgraph VWP["VWP 로컬 전용"]
    DEF["DEF/LEF (REGIONS+GROUPS + USE CLOCK)"] --> EX["cts_extractor.py\n(+ corporate create_cts_extractor)"]
    EDA["ICC2/FC · Innovus CTS 덤프\n(--cts-dump / --cts-bounds)"] --> EX
    EX --> PK["DAFPCTS1 v1\n(index + part N개, <=3.5 MiB)"]
  end
  subgraph Bridge["VWP-bridge"]
    PK --> EP["POST /api/area-power/floorplans/cts-pack"]
    EP --> DB["di_design_artifact (artifact_kind='clock_tree')\n또는 임시 fp_artifact_tmp"]
  end
  subgraph OA["OA & 브라우저"]
    DB --> API["GET /versions/{id} (cts_pack)\nGET /artifacts/{id}/content"]
    API --> WEB["ctsPack.ts → ctsGl.ts (WebGL2)\nFloorplanCanvas + CtsAnalyzerDock + 체크리스트/Confluence"]
  end
```

---

## 2. 데이터 및 보안 경계 (강제)

- **저장 허용**: 양자화 좌표(`u16`), Depth(`u8`), 셀 역할 코드(`ROOT/BUF/INV/ICG/MUX/DIV`), Arrival/Skew/Slew(`0.1 ps` 정수), Fanout, Clock명·Skew Group명, Floorplan Bound명/타입/폴리곤, Hard Macro CLK 핀명·좌표, **Sink FF/Latch 인스턴스명**(`sink_names` front-coded 블록, 2026-12-09 승인 — `DAFPNAME` v1과 동일 경계; `sink_names`가 없는 기존 레거시 CTS 팩은 브라우저에서 `cell_name_pack` + `cell_pack` 박스 힌트로 온디맨드 자동 폴백), 클럭 넷(`+ USE CLOCK`) 배선 선분 좌표·메탈 레이어·Trunk/Leaf·NDR/Shield 플래그.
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

`vwp/integration/corporate_floorplan.py:create_cts_extractor()`를 직접 구현하거나, PnR/CTS 런 종료 시 아래 표준 TSV(`.tsv` 또는 `.tsv.gz`)를 1개 출력해 `--cts-dump`로 전달하면 **DEF의 FULL 클럭 배선(`+ USE CLOCK`) 및 `REGIONS`/`GROUPS`와 자동 융합**됩니다.

```text
# TOOL=fc          (icc2 | fc | innovus)
# CORNER=ss_0p75v_125c
CLOCK   <name>  <root_pin>  <root_x_um> <root_y_um> [parent_clock] [is_generated:0|1] [gen_rule:/2|mux|icg] [period_ns]
BOUND   <name>  <fence|guide|exclusive|soft|movebound>  <x0,y0,x1,y1>   [pat1,pat2]
NODE    <id>    <parent_id> <clock> <depth> <root|buf|inv|icg|mux|div>  <x> <y> <arrival_ps> <slew_ps> <fanout> [skew_group] [bound] [inst_hint]
SINK    <parent_id> <clock> <depth> <x> <y> <arrival_ps> <slew_ps> <is_macro:0|1> [macro_inst] [pin] [skew_group] [bound] [inst_hint]
ROUTE   <clock> <metal_layer> <depth> <x0> <y0> <x1> <y1> <width_um> <trunk:0|1> <leaf:0|1> [ndr:0|1] [shield:0|1]
```

> `CLOCK` 행의 선택 컬럼 `[parent_clock] [is_generated] [gen_rule] [period_ns]`로 **Root Master (`M`) → Generated (`G`) → Generated (`G`)** 다단 클럭 계층을 표현합니다(ICC2/FC `get_attribute $clk master_clock` / `is_generated` / `divide_by` · Innovus `get_db clocks .master_clock`). 생략 시에도 생성 클럭 루트 노드의 `parent_id`가 상위 클럭 노드를 가리키면 자동으로 `parent_clock` 관계를 복원합니다.
> `NODE` 행의 `inst_hint`는 VWP 로컬에서 Bound 소속 패턴 대조에만 사용되고 `DAFPCTS1` 바이너리 생성 시 제거됩니다. `SINK` 행의 `inst_hint`는 Bound 소속 대조와 함께 `sink_names` 블록에 압축 저장되어 CTS 리뷰 UI에서 FF/Latch 인스턴스명으로 그대로 표시됩니다.

### 4.1 VWP CLI 실행 예시

```bash
python -m vwp.floorplan \
  --project ProjA --block GPU_SHADER --fp-ver FP_v1.2 \
  --def ./pnr/GPU_SHADER.post_cts.def.gz \
  --lef ./lef/tech.lef ./lef/macros.lef \
  --cts-dump ./cts/cts_export.tsv.gz \
  --cts-routing full \
  --url https://vwp-bridge.internal:8081
```

### 4.2 참고: Synopsys ICC2 / Fusion Compiler 경량 Export 요점
- Bounds: `get_bounds` (`name`, `type`, `boundary`, `cells`) → `BOUND` 행 출력
- Clock Tree & Timing: `report_clock_qor` / `get_clock_tree_pins -clocks $clk` (`arrival`, `transition`, `clock_tree_level`, `is_clock_gate`, `bbox`) → `NODE` / `SINK` 행 출력
- Clock Routing: Post-CTS DEF의 `NETS` (`+ USE CLOCK`)를 VWP 파서가 자동 추출하므로 생략 가능(또는 `get_shapes -of_objects [get_nets -of_objects ...]`로 `ROUTE` 행 보강)

### 4.3 참고: Cadence Innovus (CCOpt) 경량 Export 요점
- Bounds: `DEF REGIONS` (`+ TYPE FENCE|GUIDE`) + `DEF GROUPS` 자동 파싱 또는 `get_db regions` → `BOUND` 행 출력
- Clock Tree & Timing: `get_ccopt_clock_tree_cells` / `get_ccopt_clock_tree_sinks` / `get_ccopt_skew_group_delay` (`get_db clock_trees`) → `NODE` / `SINK` 행 출력
- Clock Routing: Post-CTS DEF의 `+ USE CLOCK` 자동 파싱으로 FULL 배선 확보
- AI 커맨드 연동: `cts.set_state` (`subtree`/`icg` 색상·최장 경로·서브트리 버킷 포함), `cts.focus_sink`, `cts.open_tab`, `cts.open_tree_split`, `query.cts_clocks`, `query.cts_sinks`, `query.cts_details` — 전체 규격 및 확장 규칙은 [FLOORPLAN_AI_COMMANDS.md](FLOORPLAN_AI_COMMANDS.md) 참조
