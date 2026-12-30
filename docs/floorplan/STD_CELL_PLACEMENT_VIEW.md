# Floorplan Std-cell 실제 배치 뷰 (EDA 방식) 설계

- 상태: **구현 완료** (`DAFPCELL` v1 → v2 → **v3** 운영 중, Rust 네이티브 커널 필수 · CAS/`DAFPDLT1` Reverse Delta · HTTP Range 206 & 배치 슬라이스 지원)
- 개정: 2026-12-30 (최초 작성: 2026-11-30, 외부 설계 AI)
- 대체 대상: `102`에서 만든 Std-cell instance 영역의 **윤곽선 + 64×64 타일 + 샘플 점군** 렌더링 (`cell_pack` 없는 구버전 scene은 기존 `102` 경로로 하위 호환)
- 초기 구현 기준 실측 요약 (65만 셀 / 45.4 MiB 합성 DEF, 4코어, v1): `no_cp=0.86s` → `with_cp=2.77s (+1.91s)`, `pack=1.62 MiB (2.62 B/cell, index 112.3 KiB)`, `peak RSS=175.1 MiB`, `workers=1` vs `4` 완전 일치. WebGL2 8단계 줌: `1920×1080` `744ms` (SwiftShader 기준). 현재는 Rust 네이티브 파서/인코더(`_floorplan_rs`)로 대규모 DEF 처리 성능을 대폭 가속했습니다.

> [!IMPORTANT]
> 구현·변경 전에 [AGENTS.md](../../AGENTS.md)를 먼저 읽는다. 새 테스트·fixture·mock·검증 스크립트 파일을 추가하려면 **사용자 승인이 먼저** 필요하다. 사내 데스크톱 전용 시스템이므로 UI 검증은 **데스크톱 `1920×1080` 단일 해상도**로만 수행한다(모바일 및 추가 해상도 검증 금지). 구현을 마치고 push하면 `artifacts/internal-handoff/` 인계문을 작성한다(§11).

---

## 1. 배경과 목표

### 1.1 사용자 요구
- 선택한 instance(계층)에 속한 Std-cell들이 **EDA(Innovus/ICC2 highlight)처럼** 보여야 한다.
  - 줌아웃: 셀 사각형이 픽셀 단위로 겹쳐 덩어리처럼 **뭉개져** 보인다.
  - 줌인: 같은 셀들이 **사각형 하나하나** 보인다.
- 셀 수가 적은 instance가 실제보다 크게 그려지면 안 된다.

### 1.2 이전(`102`) 방식이 안 맞던 이유
- 셀 데이터를 버리고 `64×64` 점유율 요약과 instance당 1,200개 샘플 점만 저장했다.
- 그래서 어느 줌에서도 실제 셀 배치가 아니라 **추정한 윤곽선·타일·점**만 보였다.

### 1.3 목표 동작
EDA처럼 **실제 셀 사각형 데이터 하나를 해상도만 바꿔 그린다.** 줌 단계별로 다른 그림을 꾸미지 않는다.

| 줌 상태 | 그리는 방식 |
|---|---|
| 줌아웃 (셀이 1px보다 작음) | 셀 면적을 픽셀에 **면적 보존 방식으로 누적**해 색 농도로 표시 → 자연스럽게 뭉개짐 |
| 중간 | 같은 누적 방식. 셀이 커질수록 형태가 드러남 |
| 줌인 (셀이 4px 이상) | 셀 사각형 채움 + 1px 테두리 → 셀 하나하나 구분 |

---

## 2. 사용자 확정 사항 (v1 → v2 → v3)

| 항목 | 결정 |
|---|---|
| 방식 | **A. 셀 사각형 전체 업로드** (VWP 사전 렌더링 래스터 B안은 채택 안 함) |
| 저장 허용 범위 | (2026-11-30 v1) 익명 셀 좌표·크기 → (2026-12-03 v2 개정 승인) 전체 Std-cell 인스턴스 이름 + 좌표 + 3종 기능 구분(`STD` / `FF` / `LAT`)까지 `DAFPCELL` v2(`size_idx` 상위 2비트) 및 `DAFPNAME` v1(`HTR1` 전 계층 목차 포함) 팩으로 허용 → **(2026-12-16 v3 개정 승인)** 관계자 전용 시스템 전제로 `DAFPCELL` v3 청크 후미 SoA `u8 attr[n]`(**bits 0..3 익명 Vth 코드 `0..8`, bits 4..6 익명 `drive_code` `0..4`, bit 7 `0x80` `is_clock` 플래그**) 및 줌아웃용 **적응형 정사각형 물리 픽셀 `vt_raster` / `drive_raster`**(`512px` ≤2.56 mm · `1024px` ≤5.12 mm · `2048px` >5.12 mm) 저장 허용. **파운드리 마스터명·PDK 지문은 계속 절대 미저장.** 조회는 저사양 서버 보호를 위해 **브라우저 온디맨드 HTTP Range(206) / 멀티 슬라이스(`POST /api/floorplan/artifacts/slices`)**로 처리. |
| 셀 폭 | **정확한 값 저장** (같은 크기 셀이 매우 많아 셀 종류 추정 위험이 낮음) |
| Hard Macro | 지금처럼 이름·Master·좌표·방향을 그대로 표시 (변경 없음) |

---

## 3. 데이터 경계 (보안 계약)

### 3.1 Std-cell 1개당 저장하는 것

| 필드 | 설명 |
|---|---|
| 위치 | 배치 bbox 좌하단 좌표. die 기준, chunk 내부 상대값으로 양자화 (§5.4) |
| 크기 | 방향(orient) 반영한 **정확한** 폭 × 높이. 크기 표(`size_table_dbu`)의 번호로 저장 |
| 소속 노드 | 계층 노드 번호 (색칠용). 노드 이름은 상위 계층 instance 이름까지만 (§5.3) |
| 기능 구분 (v2+) | `u16 size_idx` 상위 2비트(`size_idx >> 14`): `0=STD`, `1=FF`, `2=LAT` (하위 14비트 `size_idx & 0x3FFF`) |
| 익명 Vth·Drive·Clock 코드 (v3) | 청크 후미 `u8 attr[n]`: **bits 0..3** `vt_code` (`0=other, 1=lvt, 2=rvt, 3=hvt, 4=slvt, 5=lvt_llp, 6=rvt_llp, 7=hvt_llp, 8=slvt_llp`), **bits 4..6** `drive_code` (`0=unknown, 1=sub1x, 2=d1_d3, 3=d4_d7, 4=d8_plus`), **bit 7 (`0x80`)** `is_clock` 플래그 |

### 3.2 절대 저장하지 않는 것
- **파운드리 Std-cell 마스터 이름** (고유 라이브러리 셀명) 및 PDK 지문
- 방향(orient) 값 자체 (`DAFPCELL`에서는 크기 계산에만 쓰고 버림; 핀 형상·방향은 별도 `DAFPPIN1` 팩에서 관리)
- 원본 DEF/LEF/GDS/OAS 텍스트나 그 일부 (기존 `reject_raw_def_or_lef` 경계 유지)

### 3.3 강제 방법
- 인덱스 JSON은 Pydantic `extra="forbid"`로 검증한다. 마스터명·인스턴스명 필드가 **`DAFPCELL` 스키마에 아예 없어야** 한다.
- 문자열 필드는 `pack_id`, `fp_ver`, `design_stage`, `design_name`, `hier_separator`, 노드 `name`/`path` 및 고정 채널명 enum(`vt_raster.channels`, `drive_raster.channels`)만 허용한다.
- 노드 이름은 instance 계층 이름이며, 기본 깊이(`2`)에서는 `module_regions.hier_path`와 같은 범위다. 깊은 계층(`depth 3+`) 탐색·색칠은 동반 팩 `DAFPNAME` v1의 `HTR1` 전 계층 목차를 통해 처리한다.

---

## 4. 전체 구조

```mermaid
flowchart LR
  subgraph VWP["VWP (로컬 · Rust 네이티브 필수)"]
    D["DEF/LEF (로컬 전용)"] --> P["def_lef_parser + _floorplan_rs\n(def_components/* + cell_pack_rs.rs)"]
    P --> S["scene JSON + SVG"]
    P --> CP["DAFPCELL v3 + 동반 팩\n(DAFPNAME/HTR1 · DAFPPIN1 · DAFPPMK1)\n+ DAFPDLT1 --reverse-delta"]
  end
  subgraph Bridge["VWP-bridge"]
    S --> I1["POST /api/area-power/floorplans"]
    CP --> I2["POST /api/area-power/floorplans/cell-pack\n(+ cell-name-pack / pin-pack / pmk-pack)"]
    I2 --> V["형식·크기·해시 검증\nindex 수신 시 활성화 · GC 지원"]
  end
  subgraph DB["PostgreSQL"]
    V --> A["di_design_artifact\n(또는 임시 fp_artifact_tmp)"]
    I1 --> A
    V --> R["fp_version payload.{cell_pack, ...}"]
  end
  subgraph OA["OA (workspace_service.py / app.py)"]
    A --> G["GET /versions/{id} (cell_pack + compare_fp_version)\nGET /artifacts/{id}/content (Range 206)\nPOST /artifacts/slices"]
  end
  subgraph Browser["브라우저"]
    G --> L["cellPack.ts (384 MiB LRU) + sliceCacheIdb.ts (48 MiB RAM)\n+ cellNamePack.ts / pinPack.ts / pmkPack.ts"]
    L --> W["cellGl.ts + gl/cellGlPasses.ts (WebGL2, 256 MiB VBO)"]
  end
```

핵심 원칙:
- **OA는 서버 렌더링을 하지 않는다.** 권한 확인 후 바이트(전체·HTTP Range 206·멀티 슬라이스)만 그대로 전달한다 (Area/Power 연계 공간 STD Util 집계는 별도 `common/floorplan/std_utilization.py` + `rust/floorplan_rs/src/std_util_rs.rs` 사용).
- **브라우저는 새 렌더링 라이브러리를 쓰지 않는다.** WebGL2와 브라우저 내장 `DecompressionStream('deflate')`(+ Worker 풀)만 쓴다.

---

## 5. Cell pack 형식 (`format_version = 1 | 2 | 3`, 현재 기본 `3`)

### 5.1 artifact 구성과 크기 제한
- 한 FP 버전의 cell pack = **index artifact 1개 + data part artifact N개**.
- **artifact 1개당 최대 3.5 MiB (`3,670,016` bytes).**
  - 근거: 임시 우회 저장(`MAX_TEMP_ARTIFACT_BYTES = 4 MiB`)과 bridge 업로드 제한(16 MiB)을 모두 만족해야 한다.
- 청크 블록당 셀 상한: **`MAX_CHUNK_CELLS_PER_BLOCK = 32_768`** (Rust `cell_pack_rs.rs` / `def_components`와 일치해 ECO CAS 중복 제거 효율을 보존).

### 5.2 공통 헤더 (16 bytes, little-endian)

| offset | 타입 | 값 |
|---|---|---|
| 0 | `char[8]` | magic `DAFPCELL` |
| 8 | `u16` | `format_version`: `1` \| `2` \| `3` (현재 기본 `3`) |
| 10 | `u16` | `artifact_type`: 1 = index, 2 = data part |
| 12 | `u32` | `body_length` (헤더 뒤 바이트 수, 실제 길이와 일치해야 함) |

- index body = zlib(deflate) 압축한 UTF-8 JSON (§5.5).
- data part body = block들을 이어 붙인 것. index의 `offset`은 **body 시작 기준**이다.
- block 하나가 part 경계를 넘으면 안 된다.

### 5.3 계층 노드 (instance 그룹)
- 셀의 소속 = 인스턴스 경로의 **앞쪽 `min(D, 세그먼트 수 − 1)`개 세그먼트** (`D` = `hier_depth`).
  - 기본 `D = 2` → 파서의 `module_regions` 2단계 prefix와 **같은 규칙**이다.
  - 예: `a/U1` → `a`, `a/b/U1` → `a/b`, `a/b/c/U1` → `a/b`.
  - 구분자가 없는 최상위 셀 → 노드 `(top)`.
  - 경로의 `\` 이스케이프는 파서에서 제거한다.
- 노드 표는 깊이 1..D의 **모든 조상 노드**를 포함하고(`parent`로 연결), 셀은 **가장 깊은 노드**에 소속된다.
  - 브라우저에서 상위 노드를 선택하면 자손 노드를 모두 포함해 그린다.
- 노드 수 상한 `65,534` (`MAX_HIER_NODES`). 넘으면 새 노드를 만들지 않고 가장 가까운 기존 조상에 소속시킨다.
- CLI `--cell-hier-depth` (기본 `2`, 최대 `8`). 단일 소속(셀당 1레코드)을 유지하며 `depth > hier_depth` 셀은 삭제되지 않고 `hier_depth` 조상 노드로 폴딩된다. **`depth 3+` 깊은 계층 탐색·개별 셀 색칠은 `DAFPCELL` 청크를 파편화하지 않고 동반 팩 `DAFPNAME` v1의 `HTR1` 전 계층 목차 블록으로 온디맨드 해결**한다.

### 5.4 공간 chunk와 좌표 양자화
- die를 `chunk_grid` (허용 범위 **`1..128`**, 기본 `[64, 64]`)으로 나눈다. `chunk_span_dbu = ceil(die 폭/높이 DBU ÷ grid)`.
- 위치 양자화 단위 `pos_quantum_dbu = q = max(1, ceil(max(chunk_span_dbu) / 65535))`.
  - 예: 5 mm die, `UNITS DISTANCE MICRONS 2000` → span 156,250 DBU → `q = 3` DBU = 1.5 nm. 표시 오차는 `q/2` 이하이며 화면상 의미가 없다.
- 셀 좌표 복원:
  - `x_um = (die_x0_dbu + cx·span_x + x_q·q) / dbu`, y도 같은 방식
  - `(w, h) = size_table_dbu[size_idx & 0x3FFF] / dbu` (v2/v3; v1은 `size_table_dbu[size_idx]`) → 사각형 `[x, y, x+w, y+h]`
- 크기는 **정확**하다: `size_table_dbu`는 LEF `SIZE`를 DBU 정수로 바꾼 값이고, orient가 `E/W/FE/FW`이면 폭·높이를 바꿔 넣는다.
- 고유 크기 표 상한: v1은 `65,535` (`MAX_SIZE_TABLE`), **v2/v3는 `16,383` (`MAX_SIZE_TABLE_V2 = 0x3FFF`, 상위 2비트를 `cell_kind`에 사용)**.

### 5.5 index JSON 스키마 (`format_version = 3` 기본)

```json
{
  "format": "design-atlas.fp-cells",
  "format_version": 3,
  "pack_id": "uuid4",
  "fp_ver": "NET_04__rev2__POST__cts",
  "design_stage": "cts",
  "design_name": "GPU_SHADER",
  "dbu": 2000,
  "die_bbox_dbu": [0, 0, 10000000, 8000000],
  "chunk_grid": [64, 64],
  "chunk_span_dbu": [156250, 125000],
  "pos_quantum_dbu": 3,
  "hier_separator": "/",
  "hier_depth": 2,
  "size_table_dbu": [[96, 480], [144, 480]],
  "nodes": [
    {"id": 0, "parent": -1, "name": "(top)", "path": "(top)", "depth": 0, "cell_count": 120, "cell_area_um2": 31.2, "ff_count": 12, "lat_count": 0},
    {"id": 1, "parent": -1, "name": "u_alu_cluster", "path": "u_alu_cluster", "depth": 1, "cell_count": 0, "cell_area_um2": 0.0, "ff_count": 0, "lat_count": 0},
    {"id": 2, "parent": 1, "name": "u_alu0", "path": "u_alu_cluster/u_alu0", "depth": 2, "cell_count": 61000, "cell_area_um2": 84300.5, "ff_count": 9800, "lat_count": 120}
  ],
  "coverage": {
    "raster": [1024, 819],
    "pixel_um": 4.8828,
    "blocks": [[2, 0, 0, 5120, 410, 300, 96, 80]]
  },
  "vt_raster": {
    "raster": [1024, 819],
    "pixel_um": 4.8828,
    "channels": ["lvt", "rvt", "hvt"],
    "blocks": [[0, 0, 5120, 14200, 0, 0, 1024, 819]]
  },
  "drive_raster": {
    "raster": [1024, 819],
    "pixel_um": 4.8828,
    "channels": ["sub1x", "d1_d3", "d4_d7", "d8_plus", "clk_d4_d7", "clk_other"],
    "blocks": [[2, 0, 19320, 11800, 0, 0, 1024, 819]]
  },
  "chunks": [[2, 13, 40, 0, 31120, 18233, 2210]],
  "parts": [{"part_no": 0, "sha256": "hex64", "byte_length": 3601234}],
  "totals": {"cell_count": 6500000, "cell_area_um2": 4123456.7, "uncompressed_bytes": 45500000, "ff_count": 820000, "lat_count": 14500}
}
```

- `nodes[].cell_count`, `cell_area_um2`, `ff_count`, `lat_count`: 그 노드에 **직접** 소속된 셀만 센다. 자손 합계는 브라우저가 계산한다.
- `coverage.blocks[]` = `[node_id, part_no, offset, length, bx, by, bw, bh]` (단위: raster 픽셀)
- `vt_raster.blocks[]` / `drive_raster.blocks[]` = `[channel_idx, part_no, offset, length, bx, by, bw, bh]`
- `chunks[]` = `[node_id, cx, cy, part_no, offset, length, cell_count]`
- 정렬: data part 안의 block은 `(node_id, 종류: coverage→chunk, cy, cx)` 순서. 한 노드의 데이터가 이어져 있어야 노드 단위로 슬라이스·part를 적게 받는다.

### 5.6 block 형식 (`format_version = 1 | 2 | 3`)
- **chunk block** = zlib 압축한 SoA 배열:
  - v1/v2 (`6n` bytes): `u16 x_q[n]`, `u16 y_q[n]`, `u16 size_idx[n]` (`n = cell_count`). v2부터 `size_idx` 상위 2비트에 `cell_kind` 저장.
  - v3 (`7n` bytes): 기존 `[x_q[n], y_q[n], size_idx[n]]` 뒤에 `u8 attr[n]` 추가(**bits 0..3 `vt_code`**, **bits 4..6 `drive_code`**, **bit 7 `is_clock`**). `(y_q, x_q, size_idx)` 정렬 키와 `DAFPPIN1` 1:1 정렬이 불변이며, Vth-swap ECO 시 앞쪽 `6n` 바이트가 보존되어 `DAFPDLT1` 바이너리 델타 효율을 극대화한다.
- **coverage block** (줌아웃 즉시 표시용 L0) = zlib 압축한 `u8[bw·bh]`, row-major, **0행이 아래쪽(CAD y 증가 방향)**.
  - raster = die 긴 변 기준 최대 `1024px` 정사각형 물리 픽셀, 종횡비 유지(Rust·Python 완전 일치).
  - 값 = `round(255 × (그 노드 셀이 픽셀과 겹치는 면적 합) / 픽셀 면적)`, 255에서 자른다.
- **vt_raster / drive_raster block (v3 optional)** (대형 칩 줌아웃 고해상도 Vth·Drive·Cell 밀도 맵용) = `index.vt_raster`, `index.drive_raster` (`{raster:[vw,vh], pixel_um, channels[], blocks[]}`).
  - die 크기에 따른 **적응형 정사각형 물리 픽셀 격자(`≤2.56 mm → 512px`, `≤5.12 mm → 1024px`, `>5.12 mm → 2048px`)**로 비정방형 다이 왜곡과 대형 칩 매크로 채널 뭉개짐을 제거한다.
  - `drive_raster` 채널은 `sub1x, d1_d3, d4_d7, d8_plus, clk_d4_d7, clk_d8_plus, clk_other, other` 최대 8채널로 Clock/Logic 분리까지 정밀 픽셀 단위로 보존한다.
  - 값이 0인 채널은 생략하며, 존재하는 채널만 `[channel_idx, part_no, offset, length, bx, by, bw, bh]` 형태로 패킹한다.
  - 픽셀 값은 `coverage`와 동일하게 절대 점유율 `round(255 × area / pixel_area)` (`u8 0..255`). 프론트엔드는 줌아웃에서 고해상도 래스터(`cell_fc`·`vt_ratio`·`drive_strength`)를 표시하고, 확대 시 WebGL2 GPU 뷰포트 해상도 실시간 히트맵(중간 줌) → 개별 셀 Vth/Drive 컬러링(심층 줌)으로 무끊김 전환한다.
- **Routing Density 2레벨 타일 피라미드 (`DAFPRTG1` v2)**: `--routing-grid auto`(기본값)로 `≤2.5 µm/bin` 정사각형 격자(장변 최대 `4096px`)를 생성하며, `>1024px`인 경우 피크 보존 Max-pool L0 개요(`≤1024px`)와 비어 있지 않은 L1 `512×512` 공간 타일을 패킹한다.

---

## 6. VWP 파서·Rust 커널·CLI 구성

### 6.1 필수 Rust 네이티브 커널 및 Python 파서
- **필수 Rust 네이티브 엔진 (`require_rust_accel()`)**:
  - `rust/floorplan_rs/src/def_components/` (`mod.rs`, `section_index.rs`, `comp_scanner.rs`, `pack_builders.rs`): 대형 DEF(`.def`/`.def.gz`) 섹션 인덱싱, 병렬 `COMPONENTS` 스캔, 마스터 치수·방향·Vth/Drive/Clock 분류, `DAFPCELL` v3 청크·`coverage`·`vt_raster`·`drive_raster` 및 동반 팩 원시 데이터 일괄 생성.
  - `rust/floorplan_rs/src/cell_pack_rs.rs`: `DAFPCELL` 블록 인코딩, `DAFPNAME` 전 계층 목차(`HTR1`) 인코딩 및 OA 서버 스트리밍 셀 검색(`search_cell_name_blocks_rs`).
  - `rust/floorplan_rs/src/std_util_rs.rs` & `common/floorplan/std_utilization.py`: Area/Power 연계 모듈별 공간 Effective STD Utilization 계산(Rust/Rayon 가속 + 동일 의미 Python 폴백).
- **Python 오케스트레이션 (`common/floorplan/def_lef_parser.py` · `cell_pack.py`)**: LEF 마스터/핀 파싱, 사내 분류기 연동, 바이너리 프레임 검증 및 CAS/Reverse Delta 패키징을 담당한다(numpy 미사용).

### 6.2 동반 팩 (Companion Packs) 및 `102` 산출물 정리
- `DAFPCELL` v3와 함께 아래 동반 팩을 단일 DEF 패스에서 추출한다:
  - **`DAFPNAME` v1 (`cell_name_pack.py`)**: 전체 Std-cell 인스턴스명·좌표·`STD/FF/LAT` 검색 팩 + 전 계층 목차 블록 **`HTR1`**(무제한 깊이 트리 탐색 및 `depth 3+` 깊은 모듈 개별 셀 색칠).
  - **`DAFPPIN1` v1 (`pin_pack.py`)**: 익명 물리 핀 형상 및 셀/매크로 방향(`orient`) 팩 (`DAFPCELL` 청크와 1:1 정렬).
  - **`DAFPPMK1` v1 (`pmk_pack.py`)**: 사내 셀 분류기(`create_cell_classifier`) 기반 Low-Power PMK 셀(`ls`/`els`/`iso`/`aon`/`ret`/`psw`/`other`) 온디맨드 오버레이 팩.
- `ModuleRegionSummary`(통계·Inspector 목록용)와 `bins`(`64×64 occ_permille`)는 유지하며, cell pack이 생성되면 레거시 `sample_points_b64`는 생성하지 않는다(구버전 호환용 optional 필드 유지).

### 6.3 CLI (`vwp/floorplan/cli.py`)
- 주요 옵션:
  - `--cell-pack` / `--no-cell-pack` (기본 켜짐), `--cell-hier-depth N` (기본 `2`, 최대 `8`)
  - `--cell-name-pack` / `--no-cell-name-pack` (기본 켜짐)
  - `--pin-pack` / `--no-pin-pack` (기본 켜짐)
  - `--pmk-pack` / `--no-pmk-pack` (기본 켜짐)
  - `--dry-run-cell-pack DIR` (및 `--dry-run-cell-name-pack` / `--dry-run-pin-pack` / `--dry-run-pmk-pack` / 전체 `--dry-run-dir`)
  - `--upload-cell-pack DIR` (및 `--upload-cell-name-pack` / `--upload-pin-pack` / `--upload-pmk-pack` / 전체 `--upload-dir`): LSF 등 계산 노드에서 생성한 팩을 로그인 노드에서 DEF 재파싱 없이 업로드
  - `--reverse-delta` / `--no-reverse-delta` (기본 켜짐): 모든 팩과 인덱스에 대해 CAS 중복 제거 및 `DAFPDLT1` 역방향 델타 병렬 계산·업로드
- 업로드 순서:
  1. `POST /api/area-power/floorplans` (scene + SVG) → `fp_version_id` 수신
  2. CAS 미보유 data part를 업로드 (기존 sha256 재사용 / `DAFPDLT1` 역방향 델타 적용)
  3. **index를 마지막에** 업로드 → bridge가 검증 후 활성화
- `vwp/integration/corporate_floorplan.py` 등 회사 어댑터 계약은 변경되지 않는다.

---

## 7. VWP-bridge 변경

### 7.1 엔드포인트 `POST /api/area-power/floorplans/cell-pack`
- multipart: `metadata`(JSON) + `file` 1개. 기존 `_read_multipart_upload` 재사용.
- metadata (`FloorplanCellPackInput`, Pydantic `extra="forbid"` — **`fp_ver` 키는 스키마에 없으며 거부됨**; 카탈로그 식별자 `net_ver`/`revision`/`layout`/`eco_num` 또는 `version` 사용):

```json
{
  "project": "ProjA",
  "block": "GPU_SHADER",
  "version": null,
  "net_ver": "NET_04",
  "revision": "rev2",
  "layout": "POST",
  "eco_num": "cts",
  "source_namespace": null,
  "tool_name": "fc",
  "pack_id": "uuid4",
  "artifact_type": "part",
  "part_no": 0,
  "part_count": 6,
  "sha256": "hex64",
  "rev_chain_len": 0,
  "format_version": 3
}
```

### 7.2 검증 (하나라도 실패하면 4xx, 저장하지 않음)
1. 크기 ≤ 3.5 MiB, magic `DAFPCELL`, `format_version in (1, 2, 3)`, `artifact_type`이 metadata와 일치, `body_length` 일치 (`DAFPDLT1` 역방향 델타 페이로드는 복원 후 동일 검증 수행)
2. 업로드 바이트의 sha256 == metadata `sha256`
3. 대상 버전의 `fp_version` 레코드가 이미 있어야 함 (없으면 409: scene 먼저 업로드)
4. `reject_raw_def_or_lef` 실행
5. index: zlib 해제 크기 상한 16 MiB, JSON을 §5.5 `CellPackIndex` 스키마로 검증
   - 상한: `nodes` ≤ `65,535`, `size_table_dbu` ≤ **`16,383` (`MAX_SIZE_TABLE_V2`) for v2/v3** (`65,535` for v1), `chunk_grid` **`1..128`**, `coverage.raster` `1..2048`, `vt_raster`/`drive_raster` `1..2048`, `chunks`·`coverage`/`vt_raster`/`drive_raster` 블록의 `part_no < len(parts)`, `offset + length ≤ part byte_length`, `0 ≤ cx < gx`, `0 ≤ cy < gy`, `design_stage`·노드 `name`/`path` 출력 가능 문자 검증

### 7.3 저장
- `insert_design_artifact_row` 재사용 → `di_design_artifact` 또는 임시 `fp_artifact_tmp` 자동 선택
  - `artifact_kind = "placement"`
  - `view_name = "cell_pack:{pack_id}:part:{part_no:04d}"` 또는 `"cell_pack:{pack_id}:index"` (단계 프리픽스 포함 가능)
  - `mime_type = "application/octet-stream"`, `thumbnail_bytes = None`
  - `metadata = {fp_ver, pack_id, artifact_type, part_no, part_count, format_version, sha256, rev_chain_len, ...}`
- 첨부 이미지 경로의 `ALLOWED_MIMES`는 넓히지 않는다 (pack 경로 전용 검증만 사용).

### 7.4 활성화 (index 수신 시, 같은 트랜잭션 + `advisory_lock(fp_key)`)
1. index의 `parts[]` 전부가 같은 `pack_id`(또는 CAS/동일 sha256)로 active 저장돼 있고 sha256이 일치하는지 확인. 빠진 part가 있으면 409 (index는 저장하지 않음).
2. 같은 버전/단계의 **이전 pack** artifact들을 `state='archived'`로 전환(임시 우회 모드 포함, `FLOORPLAN_PACK_KEEP_ARCHIVED` 정책 준수).
3. `fp_version` 레코드 payload에 기록:

```json
"cell_pack": {
  "pack_id": "uuid4", "format_version": 3,
  "index_artifact_id": "uuid",
  "parts": [{"part_no": 0, "artifact_id": "uuid", "byte_length": 3601234}],
  "cell_count": 6500000, "total_bytes": 21000000, "hier_depth": 2
}
```

---

## 8. OA 서비스 및 전송 API

### 8.1 `get_version_detail` (`oa/floorplan/workspace_service.py`)
- **`attachments` 내부 팩 전체 제외**: SQL 정규식(`_INTERNAL_PACK_VIEW_REGEX`)과 `is_internal_pack_view_name()`으로 `cell_pack`, `cell_name_pack`, `pin_pack`, `pmk_pack`, `cts_pack`, `routing_pack`, `scan_pack`, `net_route_pack` 등 **모든 내부 팩 패밀리**를 `attachments` 응답에서 제외한다(첨부 목록·Confluence 첨부 선택 미노출).
- 응답에 `cell_pack`(및 동반 팩 요약 메타)을 내려준다. 없으면 `null`.
- **비교 버전 (`compare_fp_version`) 팩 포함**: `compare_fp_version_id`가 전달되면 `compare_fp_version` 객체에도 `cell_pack`, `cell_name_pack`, `pin_pack`, `pmk_pack`, `cts_pack`, `routing_pack`, `scan_pack`, `net_route_pack`, `connectivity_pack` 메타를 모두 포함해 내려주어 비교 도면·밀도 Δ 히트맵·ECO Diff에서 직접 활용한다.

### 8.2 바이트 전달 (`oa/floorplan/app.py`) — **구현 완료**
- **`GET /api/floorplan/artifacts/{id}/content`**: 권한 확인, `ETag`, `Cache-Control: private, max-age=31536000, immutable`, `Accept-Ranges: bytes`를 지원한다.
  - **HTTP Range (`Range: bytes=a-b`) 지원 구현 완료**: 정상 범위 요청에 **`206 Partial Content`**와 `Content-Range: bytes start-end/total`을 반환하며, 잘못된/범위 초과 Range 요청에는 **`416`** + `Accept-Ranges: bytes`를 반환한다. 쿼리 파라미터 `offset`/`length` 단일 슬라이스 조회도 함께 지원한다.
- **`POST /api/floorplan/artifacts/slices` — 구현 완료**: 여러 artifact의 바이트 슬라이스 묶음을 1회 HTTP 왕복으로 패킹 반환(`application/octet-stream`)해 대형 칩 줌/팬 시 요청 수를 대폭 줄인다.
- OA는 셀 렌더링을 하지 않고 바이트 전달에만 집중한다(Area/Power 공간 STD Util 집계는 별도 `common/floorplan/std_utilization.py` + `rust/floorplan_rs/src/std_util_rs.rs` 사용).

---

## 9. 브라우저 렌더링 및 캐시 구조

### 9.1 핵심 모듈 (`oa/dashboard/src/features/floorplan/`)
- `cellPack.ts`: index 로드·검증, 멀티 슬라이스/Range 요청(중복 요청 병합), Worker 풀(`cellPackWorkerPool.ts` · `cellPackInflate.worker.ts`) 기반 `DecompressionStream('deflate')` 해제, 클라이언트 LRU 캐시 상한 **`384 MiB`** (`MAX_CACHE_BYTES`).
- `cellGl.ts` + `gl/cellGlPasses.ts` + `gl/cellGlShaders.ts`: WebGL2 렌더러 (§9.3). 보존 GPU VBO 풀 상한 **`256 MiB`** (`MAX_GPU_BATCH_BYTES`, 최대 256 배치).
- `sliceCacheIdb.ts`: 사용자 스코프 기반 **`48 MiB` 인메모리 LRU 바이트 슬라이스 캐시** (`MAX_BYTES = 48 * 1024 * 1024`, 최대 6,000건; 레거시 IndexedDB `da_fp_slices_v1`는 Edge 강제 종료 시 Chromium LevelDB 락 문제를 막기 위해 은퇴·1회 자동 삭제 처리).
- 동반 팩 로더 및 공간 Util: `cellNamePack.ts`(`DAFPNAME`/`HTR1` 전 계층 트리·깊은 모듈 셀 스트리밍), `pinPack.ts`(`DAFPPIN1`), `pmkPack.ts`(`DAFPPMK1`), `stdUtilization.ts`(브라우저 영역/Instance STD Util 계산 — 백엔드 `common/floorplan/std_utilization.py` · `rust/floorplan_rs/src/std_util_rs.rs`와 동일 알고리즘).
- `FloorplanCanvas.tsx`: `detail.cell_pack`이 있으면 WebGL2 렌더러를 쓰고, 구버전 scene은 기존 `102` 경로로 하위 호환한다.

### 9.2 언제 무엇을 받나
1. 버전을 열면 index만 받는다 (작음).
2. 사용자가 노드를 선택하면 그 노드와 자손의 **coverage block**을 받아 즉시 L0로 표시한다.
3. 화면 µm/px가 L0 픽셀 크기(`coverage.pixel_um`)보다 작아지면 화면 안 chunk의 **셀 block**만 `POST /api/floorplan/artifacts/slices` 또는 Range 요청으로 받아 셀 렌더링으로 전환한다. 받는 동안은 L0를 유지한다.
4. "모든 instance 색칠" 및 통합 선택→색칠(Select-to-Paint)로 최상위 모듈 및 `HTR1` 기반 깊은 계층 모듈을 팔레트 색으로 그린다.

### 9.3 WebGL2 그리기 (`cellGl.ts` + `gl/cellGlPasses.ts`)
1. **면적 누적 패스**: 화면 크기(devicePixelRatio 최대 2)의 `R16F`/`RGBA16F` framebuffer(`EXT_color_buffer_float`). vertex shader에서 폭/높이 < 1px 셀을 1px로 보정하고 가중치를 `실제 면적 / 그린 면적`으로 줄여 가산(`ONE, ONE`) → 픽셀보다 작은 셀도 사라지지 않고 면적이 보존된다.
2. **합성 패스**: 노드 색 × `불투명도 × min(1, 누적값)`으로 합성.
3. **테두리 패스**: 화면상 셀 평균 높이가 4px 이상이면 셀마다 1px 테두리를 그려 줌인 시 개별 셀을 구분한다.
4. **v3 GPU 라이브 히트맵 / 개별 셀 Vth·Drive 패스**: 중간 줌에서 뷰포트 해상도 실시간 GPU 히트맵(`cell_fc`/`vt_ratio`/`drive_strength`), 심층 줌에서 개별 셀 Vth/Drive 컬러링으로 무끊김 전환한다.
5. 매 프레임 viewport 밖 chunk는 공간 타일 컬링으로 제외하며, WebGL2 / `EXT_color_buffer_float` 미지원 환경은 L0 + 제한 Canvas2D로 폴백한다.

### 9.4 UI
- Inspector의 `Instance · Module 선택 및 색칠` 목록은 `cell_pack` + `DAFPNAME`(`HTR1`)로 구성한 **무제한 깊이 계층 트리**(검색, 펼침, 자손 셀 수·면적, Effective STD Util 연동)를 제공한다.
- 상태바 LOD 배지는 `L0 개요` / `셀` 단계를 표시한다.

---

## 10. 저장 용량·운영 및 GC

- FP 버전 1개당 `DAFPCELL` v3는 `7n` SoA + `vt_raster`/`drive_raster` 구성이며, ECO 간 동일 파트는 CAS 중복 제거 및 `DAFPDLT1` Reverse Delta(`--reverse-delta`)로 증분 용량을 크게 절감한다.
- 임시 우회 모드(`fp_artifact_tmp`)에서는 압축 데이터를 base64로 저장해 약 1.33배가 되며, `di_design_artifact` 생성 후에는 원시 바이트로 저장된다.
- **Archived Pack GC — 구현 완료**: `vwp_bridge/area_power/floorplan_artifact_gc.py`에서 Mark-and-Sweep GC CLI를 제공한다.
  - 실행 예: `python -m vwp_bridge.area_power.floorplan_artifact_gc --prune-archived --keep-archived 0` (기본 dry-run; 실제 물리 삭제 시 `--apply` 추가).
  - 활성 `fp_version` 참조 및 `DAFPDLT1` 역방향 델타의 트랜지티브(transitive) 참조 체인을 자동 보호하며, 미참조 archived 팩(`di_design_artifact` + `fp_artifact_tmp`)과 유예 기간 경과 미참조 CAS 청크를 함께 정리한다.
- 끄는 방법: VWP `--no-cell-pack` / 서버 VWP-bridge 환경변수 `FLOORPLAN_CELL_PACK=0`(503 반환). 보존 세대 수는 `FLOORPLAN_PACK_KEEP_ARCHIVED`로 제어한다.

---

## 11. 검증·인계 기준

### 11.1 검증
- 기존 관련 테스트를 먼저 사용한다. **새 테스트 케이스·fixture·스크립트 파일은 사용자 승인 후에만** 추가한다.
- 핵심 검증 항목:
  - 인코딩→디코딩 왕복: 셀 수, 크기(정확히 일치), 좌표 오차 ≤ `q/2`, 노드 소속, v3 `u8 attr`(Vth/Drive/Clock) 및 `vt_raster`/`drive_raster` 패리티
  - 금지 필드 부재: 인덱스·part 바이트에 Std-cell 마스터명 문자열 없음, `fp_ver` 등 미허용 metadata 키 거부
  - 업로드 순서 오류(part 누락, scene 없음), 크기 초과, 해시 불일치 → 거부
  - 재업로드 시 이전 pack archive, `attachments` 목록에 모든 내부 팩 미노출, `compare_fp_version` 팩 메타 포함
  - HTTP Range `206`/`416` 및 `POST /api/floorplan/artifacts/slices`, `floorplan_artifact_gc.py` dry-run/apply 보호 검증
  - **데스크톱 UI `1920×1080` 단일 해상도**: 줌아웃 뭉개짐 → 줌인 셀 사각형·테두리, 셀 적은 instance가 커 보이지 않음, macro hover 정상, 가로 overflow 없음(모바일 및 추가 해상도 검증 금지)
- `quick` 성공을 전체 통과로 보고하지 않으며 실행한 프로필과 건수를 보고한다.

### 11.2 반영 순서 (인계 기준)
- 반영 순서: **bridge·OA 먼저 → VWP 나중** (구 bridge는 신규 스키마/엔드포인트가 없어 VWP 업로드가 실패함).
  - OA: 대시보드 리빌드 + 재시작
  - VWP-bridge: 코드 동기화 + 재시작 (`di_design_artifact` 사용, 스키마 호환 유지)
  - VWP: 동기화 후 재파싱하면 `DAFPCELL` v3 및 동반 팩 자동 생성. 회사 어댑터 계약 유지.

---

## 12. 과거 열린 결정의 확정·구현 현황

| 항목 | 현재 확정·구현 상태 | 비고 |
|---|---|---|
| 계층 깊이 `--cell-hier-depth` | **확정 (기본 `2` 유지 + `DAFPNAME` `HTR1` 도입)** | `DAFPCELL` 청크 파편화를 피하기 위해 기본 `2`를 유지하고, `depth 3+` 전체 계층 트리·깊은 모듈 개별 셀 색칠은 `DAFPNAME` `HTR1` 블록으로 해결 |
| archived pack 정리 | **구현 완료** | `vwp_bridge/area_power/floorplan_artifact_gc.py` (`--prune-archived`, `--keep-archived`, `--apply`, `FLOORPLAN_PACK_KEEP_ARCHIVED`) + CAS/Reverse Delta 참조 보호 |
| HTTP Range / 슬라이스 지원 | **구현 완료** | `GET /api/floorplan/artifacts/{id}/content` HTTP Range `206`/`416` (`Accept-Ranges: bytes`) + `POST /api/floorplan/artifacts/slices` 멀티 슬라이스 배치 API |
| 임시 우회 모드에서 cell pack 허용 | **확정 (허용 + 환경 토글 제어)** | `di_design_artifact` 미생성 환경에서도 동작하며, 필요 시 `FLOORPLAN_CELL_PACK=0` 및 GC `--prune-archived`로 용량 제어 |

## AI 커맨드 연동

표준셀 배치·필터·다중 선택(`cells.set_filter`, `cells.select`, `cells.clear_highlight`), 통합 색칠(`color.apply`, `color.clear`, `color.manage`), 히트맵(`heatmap.set`, `heatmap.save_target_lvt`), 물리 핀(`pins.set_state`), PMK(`pmk.set_state`), 배선(`routes.set_state`, `routes.search`, `routes.focus_pin`), 영역/Instance STD Util(`util.probe_region`, `util.edit_probe`, `util.inspect_instance`) 및 조회(`get_cells`, `get_nets`, `get_pins`, `query.hotspots`, `query.region_utilization`, `query.instance_utilization` 등) 전체 규격과 신규 기능 확장 규칙은 [FLOORPLAN_AI_COMMANDS.md](FLOORPLAN_AI_COMMANDS.md)를 따릅니다.
