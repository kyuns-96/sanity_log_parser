# Design Atlas MCMM STA Extraction & Upload Guide

다중 Mode × 다중 Corner(예: 5 Mode × 10 Corner = ~50개 PrimeTime 세션, 세션당 수백 MB~수 GB, 전체 위반 수천~수만 건) 환경에서
**QoR/DRV 100% + Setup/Hold 전체 Launch Clock · Data · Capture Clock 경로**를 손실 없이 추출해
`DATIM2` CAS 팩으로 업로드하고, `Timing · STA 분석`과 `Floorplan 리뷰` 양쪽에서 활용하는 절차입니다.

---

## 1. PrimeTime 세션에서 추출 (`vwp/timing/export_atlas_sta.tcl`)

### 방법 A — STA 배치 러너 Hook (권장: 추가 restore 비용 0)
기존 STA 스크립트에서 `save_session` 직전에 호출합니다:

```tcl
source /path/to/design_atlas/vwp/timing/export_atlas_sta.tcl

atlas_export_sta \
    -out_dir        ./atlas_sta_out \
    -mode           func \
    -corner         ss_lowv_m40c_rcworst \
    -pvt            ss_lowv_m40c \
    -rc             rcworst \
    -setup_margin   0.03 \
    -hold_margin    0.01 \
    -max_paths      5000 \
    -nworst         1 \
    -pba_mode       none \
    -include_rec    0 \
    -include_derate 0 \
    -include_xtalk  0 \
    -compress       1
```

- 주요 프로시저 옵션: `-nworst`(엔드포인트당 최대 경로, 기본 `1`), `-pba_mode`(`none`·`path`·`exhaustive` 등, 기본 `"none"`), `-include_rec`(`1` 지정 시 recovery/removal 리포트 추가 추출, 기본 `0`), `-include_derate`(`-derate` 포함, 기본 `0`), `-include_xtalk`(`-crosstalk_delta` 포함, 기본 `0`), `-compress`(`1`이면 `redirect -compress`로 `.rpt.gz` 출력, 기본 `1`).

### 방법 B — 기존 `save_session` 병렬 추출 (단일 세션 / LSF · Slurm Job Array)
1. 단일 세션 추출 (`ATLAS_SESSION`):
   ```bash
   ATLAS_SESSION=/work/sta/func_ss_m40c_rcw.session \
   ATLAS_OUT_DIR=./atlas_sta_out \
   ATLAS_MODE=func \
   ATLAS_CORNER=ss_lowv_m40c_rcworst \
   pt_shell -f /path/to/design_atlas/vwp/timing/export_atlas_sta.tcl
   ```
   지원 환경변수: `ATLAS_SESSION` 또는 `ATLAS_SESSION_LIST`, `ATLAS_OUT_DIR`, `ATLAS_MODE`, `ATLAS_CORNER`, `ATLAS_SCENARIO`, `ATLAS_PVT`, `ATLAS_RC`, `ATLAS_SETUP_MARGIN`, `ATLAS_HOLD_MARGIN`, `ATLAS_MAX_PATHS`, `ATLAS_PBA_MODE`.
2. 다중 세션 배치(`sessions.tsv`, 탭 구분):
   ```tsv
   # mode	corner	session_dir	pvt	rc
   func	ss_lowv_m40c_rcworst	/work/sta/func_ss_m40c_rcw.session	ss_lowv_m40c	rcworst
   func	ff_highv_125c_cbest	/work/sta/func_ff_125c_cb.session	ff_highv_125c	cbest
   scan_shift	ss_lowv_125c_cworst	/work/sta/scan_ss_125c_cw.session	ss_lowv_125c	cworst
   ```
3. 잡 어레이로 동시 실행 (예: LSF `bsub -J "atlas_sta[1-50]%10"` — `LSB_JOBINDEX` 또는 Slurm `SLURM_ARRAY_TASK_ID` 자동 인식):
   ```bash
   ATLAS_SESSION_LIST=./sessions.tsv \
   ATLAS_OUT_DIR=./atlas_sta_out \
   pt_shell -f /path/to/design_atlas/vwp/timing/export_atlas_sta.tcl
   ```

### 생성되는 디렉터리 구조 (`ATLAS_STA_V1`)
```text
atlas_sta_out/
  <mode>/
    <corner>/
      meta.json      # scenario/mode/corner/pvt/rc/time_unit/파일 포인터
      qor.tsv        # 전 Path Group setup/hold + clk_mttv/data_mttv/max_cap/cpc/gnoise/min_pulse (WNS/TNS/NVP)
      violators.tsv  # clk_mttv/data_mttv/max_cap/cpc/gnoise/min_pulse 핀별 위반 목록 (교차 시나리오 Total(uniq) 산출용)
      qor.rpt        # 원본 report_qor (참고용)
      setup.rpt.gz   # full_clock_expanded Setup 전체 (Launch + Data + Capture)
      hold.rpt.gz    # full_clock_expanded Hold 전체 (Launch + Data + Capture)
```

---

## 2. Rust 병렬 스트리밍 파싱 + `DATIM2` 업로드 (`bin/timing`)

`bin/timing` 래퍼는 `${SANITY_PYTHON:-python3} -m vwp.timing "$@"`를 실행합니다(전용 가상환경이 있으면 `SANITY_PYTHON=/path/to/.venv/bin/python` 지정).
업로드 대상은 Sanity `submission_api`(`:8443`)가 아니라 **`vwp_bridge.area_power` 서버**(`--url` 또는 환경변수 `AREA_POWER_SERVER_URL`, 기본 포트 `8000`)입니다.

```bash
# 사전 검증 (업로드 없이 KPI·팩 크기·시나리오 수 확인)
bin/timing \
  --project MY_PROJ --block MY_BLK \
  --net-ver N1 --revision r1 --layout POST --eco-num eco01 \
  --sta-dir ./atlas_sta_out \
  --dry-run

# VWP-bridge(vwp_bridge.area_power)로 DATIM2 CAS + DAFPDLT1 증분 업로드
bin/timing \
  --project MY_PROJ --block MY_BLK \
  --net-ver N1 --revision r1 --layout POST --eco-num eco01 \
  --register-version \
  --sta-dir ./atlas_sta_out \
  --url http://vwp-bridge.internal:8000
```

- **대용량 스트리밍 병렬 파싱 (PR #406):** Rust Rayon 커널(`_floorplan_rs.parse_atlas_sta_batch_rs`)이 다수의 `.rpt`/`.rpt.gz`(예: 5 Mode × 10 Corner = 50개 세션 등; 50개는 예시이며 하드 상한이 아님, `DATIM2`는 최대 **`2,048`개 CAS 파트**까지 지원)를 멀티코어로 스트리밍 병렬 파싱합니다.
  - 기존 256 MiB 일괄 gzip 메모리 상한을 제거하고, 리포트당 최대 **8 GiB** 스트리밍 상한(`DEFAULT_MAX_STA_REPORT_BYTES`)까지 저메모리로 처리합니다. 구버전 `_floorplan_rs.abi3.so` 환경에서도 자동으로 스트리밍 Python 폴백을 사용합니다.
  - **Launch Clock · Data · Capture Clock** 3구간을 stage flags에 보존
  - `ps` 기반 리포트(`report_units` `1.000000e-12 Second(ps)`/`1ps` 또는 `--time-unit ps`)와 `ns` 리포트를 자동 판별·정규화해 내부 `0.1 ps (= 0.0001 ns)` 고정소수점 팩으로 무손실 저장하고, 대시보드(Timing · 버전 현황 · Floorplan STA/PT)에서는 **모든 타이밍 단위를 `ns`로 통일 표시**
  - clock skew, `common_clock_pin`, cell/net delay, `logic_depth` 자동 계산
  - 전체 시나리오를 가로지르는 **`__ALL_WORST__` 요약 파트**를 자동 생성해 브라우저 초기 로딩을 `<100ms`로 유지
  - ECO 버전 간 바뀐 시나리오/Path Group CAS 청크만 증분 업로드하며, VWP 로컬 병렬 `DAFPDLT1` 역델타를 지원

### 주요 CLI 옵션 (`bin/timing` / `python -m vwp.timing`)

| 분류 | 옵션 | 기본값 / 설명 |
|---|---|---|
| 입력 소스 | `--sta-dir`, `--summary-csv`, `--qor-csv`, `--endpoints-csv`, `--paths-jsonl`, `--qor-report`, `--timing-report` | 모두 반복 지정 가능(`--summary-csv`는 10개 대분류×WNS/TNS/NVP 및 `Total`/`Total(uniq)` 포함 광폭 CSV/TSV 직접 업로드, `--qor-report`/`--timing-report`는 `SCENARIO=path` 지원) |
| 도구·단위 | `--tool`, `--tool-version`, `--time-unit ps\|ns` | `--tool primetime`, `--time-unit ps` (입력 리포트 기본 단위, UI·Spec·히스토그램 기본 표시 `ns` · Signoff 표 `ps/ns` 전환 지원) |
| 파싱·팩 형식 | `--workers`, `--max-traces`, `--pack-version 2\|1`, `--out-pack`, `--dry-run` | `--max-traces 50000`, `--pack-version 2`(`DATIM2` CAS 기본, `1`=`DATIM1` 레거시) |
| 역델타·CAS 캐시 | `--[no-]reverse-delta`, `--reverse-delta-stride`, `--cas-cache-dir`, `--no-cas-cache` | `--reverse-delta` 기본 활성, 로컬 L0 CAS 디스크 캐시 제어 |
| 전송 | `--url` (`AREA_POWER_SERVER_URL`), `--timeout` | `vwp_bridge.area_power` 기본 포트 `8000`, timeout `300`초 |
