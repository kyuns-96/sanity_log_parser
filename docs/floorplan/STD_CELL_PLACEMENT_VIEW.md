# Floorplan Std-cell 실제 배치 뷰 (EDA 방식) 설계

- 상태: **구현 완료** (`103` 반영)
- 작성: 2026-11-30, 외부 설계 AI
- 기준 코드: `origin/main` `ae687e1a5c68335820c1dfe1ab20be97bf28b07c` (`102`) → `103` 구현 완료
- 대체 대상: `102`에서 만든 Std-cell instance 영역의 **윤곽선 + 64×64 타일 + 샘플 점군** 렌더링 (`cell_pack` 없는 구버전 scene은 기존 `102` 경로로 하위 호환)
- 실측 요약 (65만 셀 / 45.4 MiB 합성 DEF, 4코어): `no_cp=0.86s` → `with_cp=2.77s (+1.91s)`, `pack=1.62 MiB (2.62 B/cell, index 112.3 KiB)`, `peak RSS=175.1 MiB`, `workers=1` vs `4` 완전 일치. WebGL2 8단계 줌: `1920×1080` `744ms`, `5120×2160` `735ms` (SwiftShader 기준).

> [!IMPORTANT]
> 구현 전에 [AGENTS.md](../../AGENTS.md)를 먼저 읽는다. 새 테스트·fixture·mock·검증 스크립트 파일을 추가하려면 **사용자 승인이 먼저** 필요하다. UI 검증은 데스크톱 `1920×1080`, `5120×2160`만 한다(모바일 금지). 구현을 마치고 push하면 `artifacts/internal-handoff/` 인계문을 작성한다(§11).

---

## 1. 배경과 목표

### 1.1 사용자 요구
- 선택한 instance(계층)에 속한 Std-cell들이 **EDA(Innovus/ICC2 highlight)처럼** 보여야 한다.
  - 줌아웃: 셀 사각형이 픽셀 단위로 겹쳐 덩어리처럼 **뭉개져** 보인다.
  - 줌인: 같은 셀들이 **사각형 하나하나** 보인다.
- 셀 수가 적은 instance가 실제보다 크게 그려지면 안 된다.

### 1.2 현재(`102`) 방식이 안 맞는 이유
- 셀 데이터를 버리고 `64×64` 점유율 요약과 instance당 1,200개 샘플 점만 저장한다.
- 그래서 어느 줌에서도 실제 셀 배치가 아니라 **추정한 윤곽선·타일·점**만 보인다. 사용자가 이 방식을 거부했다.

### 1.3 목표 동작
EDA처럼 **실제 셀 사각형 데이터 하나를 해상도만 바꿔 그린다.** 줌 단계별로 다른 그림을 꾸미지 않는다.

| 줌 상태 | 그리는 방식 |
|---|---|
| 줌아웃 (셀이 1px보다 작음) | 셀 면적을 픽셀에 **면적 보존 방식으로 누적**해 색 농도로 표시 → 자연스럽게 뭉개짐 |
| 중간 | 같은 누적 방식. 셀이 커질수록 형태가 드러남 |
| 줌인 (셀이 4px 이상) | 셀 사각형 채움 + 1px 테두리 → 셀 하나하나 구분 |

---

## 2. 사용자 확정 사항 (2026-11-30)

| 항목 | 결정 |
|---|---|
| 방식 | **A. 셀 사각형 전체 업로드** (VWP 사전 렌더링 래스터 B안은 채택 안 함) |
| 저장 허용 범위 | (2026-11-30) 익명 셀 좌표·크기 → (2026-12-03 개정 승인) 전체 Std-cell 인스턴스 이름 + 좌표 + 3종 기능 구분(`STD` / `FF` / `LAT`)까지 `DAFPCELL` v2(`size_idx` 상위 2비트) 및 `DAFPNAME` v1 팩으로 허용 → **(2026-12-16 v3 개정 승인)** 관계자 전용 시스템 전제로 `DAFPCELL` v3 청크 후미 SoA `u8 attr[n]`(하위 4비트 익명 Vth 코드 `0..8`, 상위 4비트 익명 Drive strength 버킷 `0..4`) 및 줌아웃용 정사각형 물리 픽셀 Vth 래스터(`vt_raster`, 장변 512px) 저장 허용. **파운드리 마스터명·PDK 지문은 계속 절대 미저장.** 조회는 저사양 서버 보호를 위해 **브라우저 온디맨드 슬라이스/Range 방식(A안)**으로 처리. |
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
| 익명 Vth·Drive·Clock 코드 (v3) | 청크 후미 `u8 attr[n]`: 하위 4비트 `vt_code` (`0=other, 1=lvt, 2=rvt, 3=hvt, 4=slvt, 5=lvt_llp, 6=rvt_llp, 7=hvt_llp, 8=slvt_llp`), 비트 4..6 `drive_code` (`0=unknown, 1=sub1x, 2=d1_d3, 3=d4_d7, 4=d8_plus`), 최상위 비트 7 (`0x80`) `is_clock` 플래그 |

### 3.2 절대 저장하지 않는 것
- **파운드리 Std-cell 마스터 이름** (`NAND2X1`, `DFF...` 등 고유 셀명) 및 PDK 지문
- 방향(orient) 값 자체 (`DAFPCELL`에서는 크기 계산에만 쓰고 버림; 핀 형상은 별도 `DAFPPIN1` 팩에서 관리)
- 원본 DEF/LEF/GDS/OAS 텍스트나 그 일부 (기존 `reject_raw_def_or_lef` 경계 유지)

### 3.3 강제 방법
- 인덱스 JSON은 Pydantic `extra="forbid"`로 검증한다. 마스터명·인스턴스명 필드가 **스키마에 아예 없어야** 한다.
- 문자열 필드는 `pack_id`, `fp_ver`, `design_name`, 노드 `name`/`path`만 허용한다.
- 노드 이름은 instance 계층 이름이며, 기본 깊이(`2`)에서는 현재 `module_regions.hier_path`로 이미 노출되는 범위와 같다.

---

## 4. 전체 구조

```mermaid
flowchart LR
  subgraph VWP["VWP (로컬)"]
    D["DEF/LEF (로컬 전용)"] --> P["def_lef_parser\n+ cell pack 생성"]
    P --> S["scene JSON + SVG (기존)"]
    P --> CP["cell pack\n(index 1개 + data part N개)"]
  end
  subgraph Bridge["VWP-bridge"]
    S --> I1["POST /api/area-power/floorplans (기존)"]
    CP --> I2["POST /api/area-power/floorplans/cell-pack (신규)"]
    I2 --> V["형식·크기·해시 검증\nindex 수신 시 활성화"]
  end
  subgraph DB["PostgreSQL"]
    V --> A["di_design_artifact\n(또는 임시 fp_artifact_tmp)"]
    I1 --> A
    V --> R["fp_version payload.cell_pack"]
  end
  subgraph OA["OA"]
    A --> G["GET /versions/{id} → cell_pack 요약\nGET /artifacts/{id}/content (기존)"]
  end
  subgraph Browser["브라우저"]
    G --> L["cellPack.ts\n(로드·inflate·캐시)"]
    L --> W["cellGl.ts (WebGL2)\n면적 누적 → 합성 → 테두리"]
  end
```

핵심 원칙:
- **OA는 서버 렌더링을 하지 않는다.** 권한 확인 후 바이트만 그대로 전달한다 (서버에 numpy 없음, 의존성 추가 불필요).
- **브라우저는 새 라이브러리를 쓰지 않는다.** WebGL2와 브라우저 내장 `DecompressionStream('deflate')`만 쓴다.

---

## 5. Cell pack 형식 (`format_version = 1`)

### 5.1 artifact 구성과 크기 제한
- 한 FP 버전의 cell pack = **index artifact 1개 + data part artifact N개**.
- **artifact 1개당 최대 3.5 MiB (3,670,016 bytes).**
  - 근거: 임시 우회 저장(`MAX_TEMP_ARTIFACT_BYTES = 4 MiB`)과 bridge 업로드 제한(16 MiB)을 모두 만족해야 한다.
- 예상 크기(650만 셀): 셀당 6 bytes × 650만 ≈ 39 MB(압축 전) → zlib 후 약 15~25 MB → part 약 5~8개. **구현 후 실측해서 인계문에 보고한다.**

### 5.2 공통 헤더 (16 bytes, little-endian)

| offset | 타입 | 값 |
|---|---|---|
| 0 | `char[8]` | magic `DAFPCELL` |
| 8 | `u16` | `format_version` = 1 |
| 10 | `u16` | `artifact_type`: 1 = index, 2 = data part |
| 12 | `u32` | `body_length` (헤더 뒤 바이트 수, 실제 길이와 일치해야 함) |

- index body = zlib(deflate) 압축한 UTF-8 JSON (§5.5).
- data part body = block들을 이어 붙인 것. index의 `offset`은 **body 시작 기준**이다.
- block 하나가 part 경계를 넘으면 안 된다.

### 5.3 계층 노드 (instance 그룹)
- 셀의 소속 = 인스턴스 경로의 **앞쪽 `min(D, 세그먼트 수 − 1)`개 세그먼트** (`D` = `hier_depth`).
  - 기본 `D = 2` → 현재 파서의 `module_regions` 2단계 prefix와 **같은 규칙**이다.
  - 예: `a/U1` → `a`, `a/b/U1` → `a/b`, `a/b/c/U1` → `a/b`.
  - 구분자가 없는 최상위 셀 → 노드 `(top)`.
  - 경로의 `\` 이스케이프는 현재 파서처럼 제거한다.
- 노드 표는 깊이 1..D의 **모든 조상 노드**를 포함하고(`parent`로 연결), 셀은 **가장 깊은 노드**에 소속된다.
  - 브라우저에서 상위 노드를 선택하면 자손 노드를 모두 포함해 그린다.
- 노드 수 상한 `65,534`. 넘으면 새 노드를 만들지 않고 가장 가까운 기존 조상에 소속시킨다.
- CLI `--cell-hier-depth` (기본 2, 최대 8). **3 이상은 노출되는 계층 이름이 늘어나므로 사용자 확인 후 기본값을 바꾼다** (§12). 단일 소속(셀당 1레코드)을 유지하며 `depth > hier_depth` 셀은 삭제되지 않고 `hier_depth` 조상 노드로 폴딩되고, 프론트엔드 `CellPackStore`가 모든 조상 레벨의 자손을 자동 합산 표시한다.

### 5.4 공간 chunk와 좌표 양자화
- die를 `chunk_grid = [64, 64]`으로 나눈다. `chunk_span_dbu = ceil(die 폭/높이 DBU ÷ 64)`.
- 위치 양자화 단위 `pos_quantum_dbu = q = max(1, ceil(max(chunk_span_dbu) / 65535))`.
  - 예: 5 mm die, `UNITS DISTANCE MICRONS 2000` → span 156,250 DBU → `q = 3` DBU = 1.5 nm. 표시 오차는 `q/2` 이하이며 화면상 의미가 없다.
- 셀 좌표 복원:
  - `x_um = (die_x0_dbu + cx·span_x + x_q·q) / dbu`, y도 같은 방식
  - `(w, h) = size_table_dbu[size_idx] / dbu` → 사각형 `[x, y, x+w, y+h]`
- 크기는 **정확**하다: `size_table_dbu`는 LEF `SIZE`를 DBU 정수로 바꾼 값이고, orient가 `E/W/FE/FW`이면 폭·높이를 바꿔 넣는다. 고유 크기 상한 `65,535`.

### 5.5 index JSON 스키마

```json
{
  "format": "design-atlas.fp-cells",
  "format_version": 1,
  "pack_id": "uuid4",
  "fp_ver": "FP_v1.2",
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
    {"id": 0, "parent": -1, "name": "(top)", "path": "(top)", "depth": 0, "cell_count": 120, "cell_area_um2": 31.2},
    {"id": 1, "parent": -1, "name": "u_alu_cluster", "path": "u_alu_cluster", "depth": 1, "cell_count": 0, "cell_area_um2": 0.0},
    {"id": 2, "parent": 1, "name": "u_alu0", "path": "u_alu_cluster/u_alu0", "depth": 2, "cell_count": 61000, "cell_area_um2": 84300.5}
  ],
  "coverage": {
    "raster": [1024, 819],
    "pixel_um": 4.8828,
    "blocks": [[2, 0, 0, 5120, 410, 300, 96, 80]]
  },
  "chunks": [[2, 13, 40, 0, 5120, 18233, 2210]],
  "parts": [{"part_no": 0, "sha256": "hex64", "byte_length": 3601234}],
  "totals": {"cell_count": 6500000, "cell_area_um2": 4123456.7, "uncompressed_bytes": 39000000}
}
```

- `nodes[].cell_count`, `cell_area_um2`: 그 노드에 **직접** 소속된 셀만 센다. 자손 합계는 브라우저가 계산한다.
- `coverage.blocks[]` = `[node_id, part_no, offset, length, bx, by, bw, bh]` (단위: raster 픽셀)
- `chunks[]` = `[node_id, cx, cy, part_no, offset, length, cell_count]`
- 정렬: data part 안의 block은 `(node_id, 종류: coverage→chunk, cy, cx)` 순서. 한 노드의 데이터가 이어져 있어야 노드 단위로 part를 적게 받는다.

### 5.6 block 형식 (`format_version = 1 | 2 | 3`)
- **chunk block** = zlib 압축한 SoA 배열:
  - v1/v2 (`6n` bytes): `u16 x_q[n]`, `u16 y_q[n]`, `u16 size_idx[n]` (`n = cell_count`). v2부터 `size_idx` 상위 2비트에 `cell_kind` 저장.
  - v3 (`7n` bytes): 기존 `[x_q[n], y_q[n], size_idx[n]]` 뒤에 `u8 attr[n]` 추가(하위 4비트 `vt_code`, 비트 4..6 `drive_code`, 비트 7 `is_clock`). `(y_q, x_q, size_idx)` 정렬 키와 `DAFPPIN1` 1:1 정렬이 불변이며, Vth-swap ECO 시 앞쪽 6n 바이트가 보존되어 `DAFPDLT1` 바이너리 델타 효율을 극대화한다.
- **coverage block** (줌아웃 즉시 표시용 L0) = zlib 압축한 `u8[bw·bh]`, row-major, **0행이 아래쪽(CAD y 증가 방향)**.
  - raster = die 긴 변 기준 최대 `1024px` 정사각형 물리 픽셀, 종횡비 유지(Rust·Python 완전 일치).
  - 값 = `round(255 × (그 노드 셀이 픽셀과 겹치는 면적 합) / 픽셀 면적)`, 255에서 자른다.
  - 픽셀보다 큰 셀은 겹치는 픽셀들에 정확히 나눠 더한다. 대부분의 셀은 픽셀보다 작으므로 셀 중심 픽셀에 면적 전체를 더해도 된다.
- **vt_raster / drive_raster block (v3 optional)** (대형 칩 줌아웃 고해상도 Vth·Drive·Cell 밀도 맵용) = `index.vt_raster`, `index.drive_raster` (`{raster:[vw,vh], pixel_um, channels[], blocks[]}`).
  - die 크기에 따른 적응형 정사각형 물리 픽셀 격자(`≤2.56mm → 512px`, `≤5.12mm → 1024px`, `>5.12mm → 2048px`; 예: `7500×10000 µm` 기준 `1536×2048` = `4.88 µm/px`)로 비정방형 다이 왜곡과 대형 칩 매크로 채널 뭉개짐을 제거한다.
  - `drive_raster` 채널은 `sub1x, d1_d3, d4_d7, d8_plus, clk_d4_d7, clk_d8_plus, clk_other, other` 최대 8채널로 Clock/Logic 분리까지 정밀 픽셀 단위로 보존한다.
  - 값이 0인 채널은 생략하며, 존재하는 채널만 `[channel_idx, part_no, offset, length, bx, by, bw, bh]` 형태로 패킹한다.
  - 픽셀 값은 `coverage`와 동일하게 절대 점유율 `round(255 × area / pixel_area)` (`u8 0..255`). 프론트엔드는 줌아웃에서 `2048px` 고해상도 래스터(`cell_fc`·`vt_ratio`·`drive_strength`)를 표시하고, 확대 시 WebGL2 GPU 뷰포트 해상도 실시간 히트맵(중간 줌) → 개별 셀 Vth/Drive 컬러링(심층 줌)으로 무끊김 전환한다. 레거시 저해상도 팩(`<1024px`, ≤300만 셀)은 1× 초기 화면에서도 WebGL2 실시간 합성으로 모자이크를 제거한다.
- **Routing Density 2레벨 타일 피라미드 (`DAFPRTG1` v2)**: `--routing-grid auto`(기본값)로 `≤2.5 µm/bin` 정사각형 격자(장변 최대 `4096px`, 예: `7500×10000 µm` 기준 `3072×4096` = `2.44 µm/bin`)를 생성하며, `>1024px`인 경우 피크 보존 Max-pool L0 개요(`≤1024px`)와 비어 있지 않은 L1 `512×512` 공간 타일을 패킹한다. 브라우저는 뷰포트 해상도 `<canvas>`에 L0 개요를 즉시 표시하고 확대 시 가시 영역 L1 타일만 온디맨드 스트리밍한다.

---

## 6. VWP 파서·CLI 변경

### 6.1 파서 (`common/floorplan/def_lef_parser.py`)
- `_process_components_block`의 Std-cell 경로(현재 `density_out`·`mod_accs`를 갱신하는 곳)에서 셀마다 다음을 모은다.
  - 마스터별 캐시(`master_cache`)를 **면적 float에서 `(w_dbu, h_dbu, area_um2)`로** 확장한다. orient 토큰(`)` 뒤)을 읽어 `E/W/FE/FW`면 폭·높이를 바꾼다. 없으면 `N`.
  - `(노드 id, chunk)`별로 `array('H')` 3개(`x_q`, `y_q`, `size_idx`)에 추가한다.
- fork 워커(`_fork_parse_range`)는 자기 범위의 배열들을 돌려주고, 부모는 노드·chunk 키로 이어 붙인다. 노드 id와 size_idx는 워커마다 다를 수 있으므로 **부모에서 경로·크기 기준으로 다시 매긴다.**
- coverage L0는 파싱이 끝난 뒤 노드별로 한 번 계산한다. `array('f')` 버퍼 하나를 재사용하고, 노드의 bbox 영역만 잘라 압축한다. 필요하면 노드 단위로 fork 병렬 처리한다.
- **numpy를 쓰지 않는다** (VWP·서버 요구사항에 없음).
- 성능 목표: 기존 측정(1.66 GB / 650만 셀 합성 DEF, 4코어 10.18 s) 대비 증가분을 **실측해서 인계문에 보고**한다. 메모리 상한 목표 1 GB.

### 6.2 `102` 산출물 정리
- `ModuleRegionSummary`(통계·Inspector 목록용)와 `bins`(`64×64 occ_permille`)는 **유지**한다.
- cell pack이 생성되면 `sample_points_b64`는 **더 이상 만들지 않는다.** 모델 필드는 예전 데이터 호환을 위해 optional로 남긴다.

### 6.3 CLI (`vwp/floorplan/cli.py`)
- 새 옵션
  - `--cell-pack` / `--no-cell-pack` (기본 켜짐)
  - `--cell-hier-depth N` (기본 2, 최대 8)
  - `--dry-run-cell-pack DIR`: index와 part를 로컬 파일로만 쓰고 업로드하지 않음 (내용 점검용)
- 업로드 순서
  1. 기존 `POST /api/area-power/floorplans` (scene + SVG) → `fp_version_id` 수신
  2. data part를 `part_no` 순서로 업로드
  3. **index를 마지막에** 업로드 → bridge가 검증 후 활성화
- 다시 실행해도 안전해야 한다. 같은 바이트는 sha256 중복 제거로 다시 저장되지 않는다.
- `vwp/integration/corporate_floorplan.py` 등 회사 어댑터 계약은 바뀌지 않는다.

---

## 7. VWP-bridge 변경

### 7.1 신규 엔드포인트 `POST /api/area-power/floorplans/cell-pack`
- multipart: `metadata`(JSON) + `file` 1개. 기존 `_read_multipart_upload` 재사용.
- metadata (Pydantic, `extra="forbid"`)

```json
{
  "project": "ProjA", "block": "GPU_SHADER", "fp_ver": "FP_v1.2",
  "net_ver": null, "revision": null, "layout": null, "eco_num": null,
  "pack_id": "uuid4", "artifact_type": "part", "part_no": 0, "part_count": 6,
  "sha256": "hex64", "format_version": 1
}
```

### 7.2 검증 (하나라도 실패하면 4xx, 저장하지 않음)
1. 크기 ≤ 3.5 MiB, magic `DAFPCELL`, `format_version == 1`, `artifact_type`이 metadata와 일치, `body_length` 일치
2. 업로드 바이트의 sha256 == metadata `sha256`
3. 해당 `fp_ver`의 `fp_version` 레코드가 이미 있어야 함 (없으면 409: scene 먼저 업로드)
4. `reject_raw_def_or_lef`를 기존처럼 실행
5. index: zlib 해제 크기 상한 16 MiB, JSON을 §5.5 스키마로 검증
   - 상한: `nodes` ≤ 65,535, `size_table_dbu` ≤ 65,535, `chunks`·`coverage.blocks`의 `part_no < len(parts)`, `offset + length ≤ part byte_length`, `cx, cy < 64`
   - 노드 `name`/`path`: 출력 가능 문자, 각 256/512자 이하

### 7.3 저장
- `insert_design_artifact_row` 재사용 → `di_design_artifact` 또는 임시 `fp_artifact_tmp` 자동 선택
  - `artifact_kind = "placement"` (기존 허용 목록에 있음)
  - `view_name = "cell_pack:{pack_id}:part:{part_no:04d}"` 또는 `"cell_pack:{pack_id}:index"`
  - `mime_type = "application/octet-stream"`, `thumbnail_bytes = None`
  - `metadata = {fp_ver, pack_id, artifact_type, part_no, part_count, format_version, sha256}`
- 첨부 이미지 경로의 `ALLOWED_MIMES`는 **넓히지 않는다** (cell pack 경로 전용 검증만 사용).

### 7.4 활성화 (index 수신 시, 같은 트랜잭션 + 기존 `advisory_lock(fp_key)`)
1. index의 `parts[]` 전부가 같은 `pack_id`로 active 저장돼 있고 sha256이 일치하는지 확인. 빠진 part가 있으면 409 (index는 저장하지 않음).
2. 같은 `fp_ver`의 **이전 pack** artifact들을 `state='archived'`로 바꾼다. (임시 우회 모드도 같은 규칙. 현재는 `vector_master`만 archive하므로 cell pack용 처리를 추가해야 함)
3. `fp_version` 레코드 payload에 기록:

```json
"cell_pack": {
  "pack_id": "uuid4", "format_version": 1,
  "index_artifact_id": "uuid",
  "parts": [{"part_no": 0, "artifact_id": "uuid", "byte_length": 3601234}],
  "cell_count": 6500000, "total_bytes": 21000000, "hier_depth": 2
}
```

---

## 8. OA 변경

### 8.1 `get_version_detail` (`oa/floorplan/service.py`)
- 현재는 `vector_master`가 아닌 artifact를 **모두 `attachments`로 보낸다.** `view_name`이 `cell_pack:`으로 시작하는 행은 **반드시 제외**한다 (첨부 목록·Confluence 첨부 선택에 나오면 안 됨).
- 응답에 `cell_pack` 추가: `fp_version` payload의 `cell_pack`을 그대로 내려준다. 없으면 `null`.
- 비교 버전(`compare_scene`)의 cell pack은 v1 범위가 아니다.

### 8.2 바이트 전달
- 기존 `GET /api/floorplan/artifacts/{id}/content`를 그대로 쓴다. 이미 권한 확인, `ETag`, `immutable` 캐시가 있다.
- 선택: `Range: bytes=a-b` 지원(206)을 추가하면 part 일부만 받을 수 있다. v1은 part 전체 수신 + 브라우저 캐시로 충분하다.
- OA에서 렌더링·디코딩하지 않는다.

---

## 9. 브라우저 렌더링

### 9.1 새 파일 (`oa/dashboard/src/features/floorplan/`)
- `cellPack.ts`: index 로드·검증, part 요청(노드 단위·중복 요청 합치기), `DecompressionStream('deflate')`로 block 해제, LRU 캐시(목표 상한 512 MB)
- `cellGl.ts`: WebGL2 렌더러 (§9.3)
- `FloorplanCanvas.tsx`: `detail.cell_pack`이 있으면 `102`의 `drawModuleDetailCanvas`·윤곽선 대신 이 렌더러를 쓴다. 없으면(예전 버전) 기존 `102` 경로를 유지한다.

### 9.2 언제 무엇을 받나
1. 버전을 열면 index만 받는다 (작음).
2. 사용자가 노드를 선택하면 그 노드와 자손의 **coverage block**을 받아 즉시 L0로 표시한다.
3. 화면 µm/px가 L0 픽셀 크기(`coverage.pixel_um`)보다 작아지면(= L0가 확대돼 흐려지기 시작하면) 화면 안 chunk의 **셀 block**을 받아 셀 렌더링으로 바꾼다. 받는 동안은 L0를 계속 보여준다.
4. 선택: "모든 instance 색칠"(Innovus color-by-hierarchy) 토글 — 모든 깊이-1 노드를 팔레트 색으로 그린다.

### 9.3 WebGL2 그리기 (EDA와 같은 결과를 내는 핵심)
1. **면적 누적 패스** (선택 노드마다 또는 RGBA 채널에 4개씩 묶어서)
   - 화면 크기(devicePixelRatio 최대 2)의 `R16F`/`RGBA16F` framebuffer. `EXT_color_buffer_float` 필요.
   - chunk별 instanced quad 1회 draw. chunk 원점·`q`·`dbu`·크기 표(texture 또는 UBO)는 uniform으로 준다.
   - vertex shader: 사각형을 화면 좌표로 바꾸고, 폭이나 높이가 1px보다 작으면 **1px로 키우되 가중치를 `실제 면적 / 그린 면적`으로 줄인다** → 픽셀보다 작은 셀이 사라지지 않고 면적이 보존된다.
   - fragment: 가중치 출력, blend `ONE, ONE` (가산).
2. **합성 패스**: 노드 색 × `불투명도 × min(1, 누적값)`으로 화면에 덮는다. 줌아웃에서는 이 값이 픽셀 점유율이므로 EDA처럼 뭉개진다.
3. **테두리 패스**: 화면상 셀 평균 높이가 4px 이상이면 셀마다 1px 진한 테두리를 그린다 → 줌인 시 셀 하나하나 보인다.
4. 레이어 순서: WebGL canvas는 SVG die·grid 위, Hard Macro 위에 겹쳐도 된다(합법 배치에서는 셀이 macro와 겹치지 않음). `pointer-events: none`이라 macro hover·선택은 그대로 동작한다.
5. 매 프레임 viewport 밖 chunk는 그리지 않는다. 팬·줌은 uniform만 바꿔 다시 그린다.
6. WebGL2나 `EXT_color_buffer_float`가 없으면 L0만 표시하고, 아주 확대해 화면 안 셀이 5만 개 이하일 때만 Canvas2D로 사각형을 그린다.

### 9.4 UI
- Inspector의 "Instance별 물리 위치 확인" 목록을 index `nodes`로 만든 **트리**로 바꾼다 (검색, 펼침, 자손 셀 수·셀 면적 합계 표시).
- 범례: 노드 이름, 셀 수, 셀 면적. `102`의 "윤곽 면적·최대 점유율·샘플 점" 항목은 cell pack 버전에서는 뺀다.
- 상태바 LOD 배지는 `L0 개요` / `셀` 두 단계로 바꾸거나 없앤다.

---

## 10. 저장 용량·운영

- FP 버전 1개당 약 15~25 MB 증가(650만 셀 기준 예상, 실측 필요).
- 임시 우회 모드(`fp_artifact_tmp`)에서는 압축된 데이터를 다시 base64로 저장하므로 약 1.33배가 된다. `di_design_artifact` 생성 후에는 원래 크기로 저장된다.
- 같은 `fp_ver`를 다시 올리면 이전 pack은 `archived`가 된다. archived 정리 정책은 별도 결정(§12).
- 끄는 방법: VWP `--no-cell-pack`. 서버에서 막으려면 bridge 환경변수 `FLOORPLAN_CELL_PACK=0`(신규, 엔드포인트가 503 반환)을 추가한다.

---

## 11. 구현 순서·검증·인계

### 11.1 구현 순서 (한 배치로 완성 후 발행)
1. `common/floorplan`: cell pack 모델(Pydantic)·인코더/디코더
2. 파서·CLI (§6)
3. bridge 엔드포인트·활성화 (§7)
4. OA detail 응답·attachments 제외 (§8)
5. 브라우저 `cellPack.ts`·`cellGl.ts`·Canvas/Inspector 연결·데모 (§9)

### 11.2 검증
- 기존 관련 테스트를 먼저 사용한다. **새 테스트 케이스·fixture·스크립트 파일은 사용자 승인 후에만** 추가한다. 승인 전에는 scratch 폴더의 일회성 확인만 하고 저장소에 커밋하지 않는다.
- 확인할 것
  - 인코딩→디코딩 왕복: 셀 수, 크기(정확히 일치), 좌표 오차 ≤ `q/2`, 노드 소속
  - fork 워커 수 1과 2 이상의 결과 동일
  - 금지 필드 부재: 인덱스·part 바이트에 마스터명·인스턴스명 문자열이 없음
  - 업로드 순서 오류(part 누락, scene 없음), 크기 초과, 해시 불일치 → 거부
  - 재업로드 시 이전 pack archive, attachments 목록에 cell pack 미노출
  - 파싱 시간·메모리·pack 크기 실측
  - 데스크톱 UI `1920×1080`, `5120×2160`: 줌아웃 뭉개짐 → 줌인 셀 사각형·테두리, 셀 적은 instance가 커 보이지 않음, macro hover 정상, 가로 overflow 없음, 프레임 상태 측정 보고
- `quick` 성공을 전체 통과로 보고하지 않는다. 실행한 프로필과 건수를 보고한다.

### 11.3 인계 (구현 push 후)
- `artifacts/internal-handoff/`에 다음 번호(현재 최신 `102`)로 세 역할 파일과 `LATEST.md`를 작성한다. 이전·현재 push 전체 SHA 포함, 파일당 3,000자 미만.
- 반영 순서: **bridge·OA 먼저 → VWP 나중** (구 bridge는 새 엔드포인트가 없어 VWP 업로드가 실패함).
  - OA: 대시보드 리빌드 + 재시작
  - VWP-bridge: 코드 동기화 + 재시작 (신규 엔드포인트), DB 스키마 변경 없음
  - VWP: 동기화 후 재파싱하면 cell pack 자동 생성. 회사 어댑터 변경 없음
- 사내 AI의 수정 허용 범위는 넓어지지 않는다.

---

## 12. 열린 결정 (구현 전 사용자 확인 권장)

| 항목 | 기본안 | 확인할 점 |
|---|---|---|
| 계층 깊이 `--cell-hier-depth` | 2 (현재 노출 범위와 같음) | 3~4로 깊게 고를 수 있게 할지 (노출 계층 이름 증가) |
| archived pack 정리 | 보존 | 일정 기간 후 삭제할지 |
| HTTP Range 지원 | v1 미지원 | 대형 instance가 많아 part 전체 수신이 느리면 추가 |
| 임시 우회 모드에서 cell pack 허용 | 허용 | `di_design_artifact` 생성 전 DB 용량 부담이 크면 막을지 |

## AI 커맨드 연동

표준셀 배치·필터·다중 선택(`cells.set_filter`, `cells.select`, `cells.clear_highlight`), 통합 색칠(`color.apply`, `color.clear`, `color.manage`), 히트맵(`heatmap.set`, `heatmap.save_target_lvt`), 물리 핀(`pins.set_state`), 배선(`routes.set_state`, `routes.search`, `routes.focus_pin`) 및 조회(`get_cells`, `get_nets`, `get_pins`, `query.hotspots` 등) 전체 규격과 신규 기능 확장 규칙은 [FLOORPLAN_AI_COMMANDS.md](FLOORPLAN_AI_COMMANDS.md)를 따릅니다.
