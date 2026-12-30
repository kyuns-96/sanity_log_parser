# Design Atlas MCMM STA Extraction & Upload Guide

5 Mode × 10 Corner(~50개 PrimeTime 세션, 세션당 100~200 MB, 전체 위반 수천~수만 건) 환경에서
**QoR/DRV 100% + Setup/Hold 전체 Launch Clock · Data · Capture Clock 경로**를 손실 없이 추출해
`DATIM2` CAS 팩으로 업로드하고, `Timing · STA 분석`과 `Floorplan 리뷰` 양쪽에서 활용하는 절차입니다.

---

## 1. PrimeTime 세션에서 추출 (`vwp/timing/export_atlas_sta.tcl`)

### 방법 A — STA 배치 러너 Hook (권장: 추가 restore 비용 0)
기존 STA 스크립트에서 `save_session` 직전에 호출합니다:

```tcl
source /path/to/design_atlas/vwp/timing/export_atlas_sta.tcl

atlas_export_sta \
    -out_dir      ./atlas_sta_out \
    -mode         func \
    -corner       ss_lowv_m40c_rcworst \
    -pvt          ss_lowv_m40c \
    -rc           rcworst \
    -setup_margin 0.03 \
    -hold_margin  0.01 \
    -max_paths    5000
```

### 방법 B — 기존 `save_session` 50개 병렬 추출 (LSF / Slurm Job Array)
1. 탭 구분 세션 목록 파일(`sessions.tsv`) 작성:
   ```tsv
   # mode	corner	session_dir	pvt	rc
   func	ss_lowv_m40c_rcworst	/work/sta/func_ss_m40c_rcw.session	ss_lowv_m40c	rcworst
   func	ff_highv_125c_cbest	/work/sta/func_ff_125c_cb.session	ff_highv_125c	cbest
   scan_shift	ss_lowv_125c_cworst	/work/sta/scan_ss_125c_cw.session	ss_lowv_125c	cworst
   ```
2. 잡 어레이로 5~10개 동시 실행 (예: LSF `bsub -J "atlas_sta[1-50]%10"`):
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
      qor.tsv        # 전 Path Group WNS/TNS/NVP + DRV 요약
      qor.rpt        # 원본 report_qor (참고용)
      setup.rpt.gz   # full_clock_expanded Setup 전체 (Launch + Data + Capture)
      hold.rpt.gz    # full_clock_expanded Hold 전체 (Launch + Data + Capture)
```

---

## 2. Rust 병렬 파싱 + `DATIM2` 업로드 (`bin/timing --sta-dir`)

```bash
# 사전 검증 (업로드 없이 KPI·팩 크기·시나리오 수 확인)
bin/timing \
  --project MY_PROJ --block MY_BLK \
  --net-ver N1 --revision r1 --layout POST --eco-num eco01 \
  --sta-dir ./atlas_sta_out \
  --dry-run

# VWP-bridge로 DATIM2 CAS 증분 업로드
bin/timing \
  --project MY_PROJ --block MY_BLK \
  --net-ver N1 --revision r1 --layout POST --eco-num eco01 \
  --register-version \
  --sta-dir ./atlas_sta_out \
  --url https://vwp-bridge.internal:8443
```

- Rust(`_floorplan_rs`)가 최대 50개 `.rpt.gz`를 멀티코어 병렬 파싱하여:
  - **Launch Clock · Data · Capture Clock** 3구간을 stage flags에 보존
  - `skew_ps`, `common_clock_pin`, `cell_delay_ps`, `net_delay_ps`, `logic_depth` 자동 계산
  - 50개 시나리오를 가로지르는 **`__ALL_WORST__` 요약 파트**를 자동 생성해 브라우저 초기 로딩을 `<100ms`로 유지
  - ECO 버전 간 바뀐 시나리오/Path Group CAS 청크만 증분 업로드
