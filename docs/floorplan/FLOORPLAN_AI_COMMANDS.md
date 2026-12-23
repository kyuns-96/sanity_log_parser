# Floorplan AI 커맨드 규격 및 Command-First 확장 지침

Floorplan 리뷰 페이지(`/?page=floorplan`)와 TOP Floorplan Planning 워크스페이스의 **모든 대화형 UI 기능은 AI 커맨드로 제어·조회 가능**해야 합니다.
이 문서는 현재 지원되는 전체 액션/쿼리 카탈로그, 위험 등급·보안 경계, 그리고 **향후 Floorplan 기능 추가 시 반드시 따라야 하는 Command-First 4단계 확장 규약**을 정의합니다.

---

## 1. 아키텍처 및 보안·위험 등급

AI 코파일럿은 브라우저의 결정적 실행 엔진과 OA 서버의 허용 목록 기반 플래너로 분리됩니다.

- **단일 선언형 커맨드 카탈로그 (위험 등급·허용 목록·한국어 힌트 라벨)**: `oa/dashboard/src/features/floorplan/command/aiCommandCatalog.json` 및 동일 내용의 `oa/floorplan/planner/ai_command_catalog.json`
- **프론트엔드 스키마**: `oa/dashboard/src/features/floorplan/command/schemaTypes.ts`·`schemaConstants.ts`·`validateActionView.ts`·`validateActionEdit.ts`·`validateQueryAndEnvelope.ts` (배럴 진입점 `floorplanCommandSchema.ts`), `topCommandSchema.ts` (TOP)
- **프론트엔드 실행/조회/Undo/컨텍스트**: `oa/dashboard/src/features/floorplan/command/*` (`engineTypesAndMatchers.ts`, `actionExecutorView.ts`, `actionExecutorEdit.ts`, `queryRunnerSync.ts`, `queryRunnerAsync.ts`, `undoSnapshot.ts`, `contextDigest.ts`, `capabilityGuards.ts`, `localInterpreter.ts` — 배럴 진입점 `floorplanCommandEngine.ts`), `topCommandEngine.ts`, `canvas/*`, `page/*`
- **스트리밍 Thinking 힌트 라벨**: `oa/dashboard/src/features/floorplan/aiCommandStream.ts` (`aiCommandCatalog.json`에서 `HINT_LABELS` 자동 구성)
- **OA 서버 플래너·Allowlist·Sanitizer·프롬프트**: `oa/floorplan/planner/*` (`catalog.py`, `prompts.py`, `lenient_json.py`, `weak_normalizer.py`, `sanitize_review.py`, `sanitize_guards.py`, `runtime.py` — 호환 파사드 `oa/floorplan/ai_planner.py`, `FLOORPLAN_AI_PROMPT_VERSION = "oa-floorplan-copilot-v4"`)
- **서버 Python 계산 샌드박스 (`mode: "compute"`)**: [AI_PYTHON_SANDBOX.md](AI_PYTHON_SANDBOX.md)

### 3단계 위험 등급 (Risk Tier)

| 등급 | 성격 | 실행 방식 | Undo | 대상 예시 |
|---|---|---|---|---|
| **Tier 0** | 뷰·필터·탐색·조회·스냅샷·로컬 내보내기 | 즉시 실행 | 지원 | 카메라, 레이어, 히트맵, 핀/배선/셀 필터·색칠, CTS, 탭/분할, 룰러, PT 제어, `confluence.open`, `sandbox.export_tcl`, `query.*` |
| **Tier 1** | 되돌릴 수 있는 브라우저 초안 편집 | 즉시 실행 | 지원 (`FloorplanUndoSnapshot`) | Bound 추가/수정/삭제, Blockage 추가/수정/삭제/복원, Sandbox 매크로 이동/위치교환/정렬/격자배치/방향/잠금/Halo/이력/초기화, 리뷰 핀 편집/해결/삭제, 판정/종합의견 초안, AHB SRAM, Data-path |
| **Tier 2** | DB 영구 저장·삭제 | **자동 실행 금지** — 사용자 명시적 확인 버튼 + `canWrite` 권한 검사 후 실행 | N/A | `review.save`, `proposal.save`, `heatmap.save_target_lvt`, `scope.set_top_block`, `preset.save`, `preset.delete`, `checklist.save_template`, `top.save_plan`, `top.delete_plan` |

### 절대 보안 경계

1. **Confluence PAT 등록 및 실제 페이지 발행 자동화 금지**: AI는 대화상자만 열 수 있으며(`confluence.open`), PAT 입력·검증·실제 발행은 반드시 사용자가 직접 수행합니다.
2. **실제 PnR/STA/IR/DEF 다운로드 실행 불가**: 뷰어 범위 밖의 외부 EDA 실행 요청은 반드시 `mode: "unsupported"`로 응답합니다.
3. **데이터 팩 및 권한 사전 가드**: `has_cts_pack`, `has_routing_pack`(지연 로드 메타 포함), `has_pin_pack`, `has_net_route_pack`, `can_write`를 서버(`_apply_capability_guard`)와 브라우저(`guardPlanCapabilities`) 양쪽에서 검증합니다.
4. **DLP 보호**: 원본 DEF/LEF 텍스트·비밀값·사내 PAT는 AI 프롬프트나 로그로 전송하지 않습니다.

---

## 2. 향후 기능 추가 시 필수 규칙 (Command-First 4단계 체크리스트)

Floorplan 리뷰 또는 TOP Planning 페이지에 **새 버튼·토글·슬라이더·편집기·조회 패널·오버레이·저장 기능**을 추가하거나 기존 동작을 변경할 때는, 구현 완료 전에 **반드시 아래 4곳을 함께 갱신**해야 합니다. 커맨드 미지원 UI 단독 추가는 금지됩니다.

1. **프론트엔드 스키마 (`floorplanCommandSchema.ts` / `topCommandSchema.ts`)**
   - `FloorplanAction` 또는 `FloorplanQuery` 유니온에 신규 타입/필드 추가
   - `TIER_2_TYPES` / `TIER_1_TYPES` 위험 등급 분류 등록
   - `ALL_ACTION_TYPES` / `ALL_QUERY_TYPES`, `validateAction` / `validateQuery`, `describeActionShort` 갱신
2. **프론트엔드 실행기·호스트·컨텍스트 (`canvas/types.ts`, `FloorplanCanvas.tsx`, `FloorplanReviewPage.tsx`, `FloorplanSplitPane.tsx`, `floorplanCommandEngine.ts`)**
   - 필요 시 `CanvasHandle` / `CanvasAuxStateSnapshot` / `PaneCommandAccessor` / `FloorplanCommandHost`에 제어·조회 메서드 연결
   - `executeFloorplanActions` (Tier 2면 `executeConfirmedTier2Action`) 및 `runFloorplanQuery` / `runFloorplanQueryAsync` 구현
   - `captureUndoSnapshot` / `restoreUndoSnapshot`에 변경 상태 포함
   - `buildFloorplanContextDigest`에 AI가 현재 상태를 인지할 수 있는 라이브 상태 키 추가
   - `guardPlanCapabilities`에 필요한 팩/권한 가드 추가
3. **OA 서버 플래너 & 스트림 힌트 (`oa/floorplan/ai_planner.py`, `aiCommandStream.ts`)**
   - `ALLOWED_ACTION_TYPES` / `ALLOWED_QUERY_TYPES` 동기화 (TS 스키마와 100% 동일 집합 유지)
   - `_COMMON_SNAKE_TO_CAMEL`, `_normalize_weak_action_dict` / `_REVIEW_QUERY_ALIASES`에 약한 LLM용 별칭 등록
   - `_sanitize_action` / `_sanitize_query`에 엄격한 타입 검증·클램프 구현
   - `_REVIEW_*_SECTION` 및 `build_floorplan_planner_prompt` 의도 매칭 정규식(`_RE_*_INTENT`) 갱신으로 AI가 신규 기능을 인지하도록 보장
   - `_apply_capability_guard` 동기화
   - `aiCommandStream.ts`의 `HINT_LABELS`에 한국어 스트리밍 칩 라벨 추가 (내부 영문 ID 노출 금지)
4. **문서 & 패리티 검증**
   - 이 문서(`docs/floorplan/FLOORPLAN_AI_COMMANDS.md`)의 카탈로그 표 갱신
   - TS 스키마 ↔ Python `ai_planner.py` ↔ `aiCommandStream.ts` 100% 패리티 검증 및 `tsc --noEmit && npm run build` 통과

---

## 3. Floorplan Review 커맨드 카탈로그 (122 Actions / 36 Queries)

### A1. 카메라 & 뷰포트 (8)
- `camera.fit` — 전체 Die 맞춤 (`pane?`)
- `camera.pan_zoom` — 배율(`zoom: 0.5..1,000,000`)·이동(`panX`, `panY`)
- `camera.focus_point` — 좌표 `(x, y)` 포커스 (`minZoom?`)
- `camera.focus_bbox` — 사각 영역 `[x0, y0, x1, y1]` 맞춤 확대 (`paddingRatio?`)
- `camera.focus_cell` — 특정 셀 이름/좌표 포커스 (`name?`, `x?`, `y?`, `minZoom?`)
- `camera.focus_macro` — 매크로 검색 및 확대 (`query`, `select?`)
- `camera.focus_module` — 모듈 계층 검색 및 확대 (`query`, `highlight?`)
- `viewport.set_fullscreen` — 전체 화면 모드 ON/OFF (`enabled`)

### A2. 레이어·스타일·히트맵·물리 핀·PMK·배선·Flyline·Schematic Trace·표준셀 선택/필터 (18)
- `view.set_layers` — 레이어 토글 (`cellOutline`, `density`, `halo`, `bounds`, `notches`, `labels`, `pins`, `pinLabels`, `datapaths`, `reviewPins`, `diffOverlay`)
- `view.set_color_by` — 매크로 색상 기준 (`colorBy: "kind"|"bist"`, `bistGroup?`)
- `view.set_cell_style` — 모듈/그룹 라벨 모드 (`labelMode: "auto"|"number"|"focus"|"off"`)
- `view.set_ahb_highlight` — AHB Access SRAM 외곽선 강조 토글 (`enabled`)
- `heatmap.set` — 히트맵 모드 및 세부 필터 (`mode: "off"|"cell_fc"|"vt_ratio"|"drive_strength"|"routing_density"|"power_density"|"ppa_area_delta"|"ppa_power_delta"`, `vtMinLvtPct?`, `vtSplitLlp?`, `vtFocusClass?`, `vtFilterMode?:"all"|"over"|"near"`, `vtTargetPct?` [Vth 목표 LVT 실시간 슬라이더 미리보기, HUD·우측 인스펙터 동기화], `driveFocusBucket?:"all"|"d4_plus"|"d8_plus"|"lvt_x_drive"|"delta"|"mean"|"sub1x"|"d1_d3"` [`all`=고구동 전력밀도(셀밀도×D4+·D8+ 가중) 열화상], `driveMinPct?`, `driveRelativeScale?`, `driveExcludeClock?`, `driveShowHotspots?`, `routingLayer?`, `routingMinPct?`)
- `heatmap.set_delta` — 이전 버전 대비 밀도 Δ 비교 히트맵 (`enabled`, `compareStep?`, `compareFpId?`)
- `heatmap.save_target_lvt` **(Tier 2)** — 블록 기준 Target LVT(%) DB 저장 (`targetLvtPct: 0.1..100`)
- `pins.set_state` — 물리 핀(`DAFPPIN1`) 표시/색상 모드 (`enabled?`, `colorMode?: "layer"|"direction"`)
- `pmk.set_state` — Low-Power PMK 셀(`DAFPPMK1`) 오버레이 표시/타입 필터 (`enabled?`, `types?: ("ls"|"els"|"iso"|"aon"|"ret"|"psw"|"other")[]|"all"`, `opacity?: 0.15..1`)
- `routes.set_state` — 배선(`DAFPNET1`) 오버레이 상태 (`enabled?`, `mode?: "viewport"|"search"|"diff"`, `showVias?`, `opacity?`, `showDiffContext?`, `forceViewport?`, `layers?: string[]|"all"|"none"`)
- `routes.search` — 배선 넷 검색 (`query`, `kind?: "prefix"|"exact"`, `enable?`)
- `routes.focus_pin` — 활성 배선과 매칭된 물리 핀 포커스 (`pinId?`, `index?`, `pinName?`)
- `flyline.set_state` — Data Flyline(통합 `DAFPNETL` v2) 오버레이 상태 (`enabled?`, `mode?: "through_combi"|"direct_1hop"|"multi_hop"`, `direction?: "both"|"fanin"|"fanout"`, `maxFanout?: 1..8192` 기본 `512`, `maxDepth?`, `bundleByModule?`, `minDistanceUm?`, `targets?`, `clear?`)
- `schematic.open_split` — 좌우/상하 분할 창에 Verdi 스타일 Structural Schematic Trace 뷰 열기 (`target?`, `direction?: "both"|"fanin"|"fanout"`, `depth?: 0..12` 기본 `0`, `axis?: "row"|"col"`)
- `schematic.trace` — 활성 Schematic Trace 창 제어·확장·도면 양방향 선택 연동 (`target?`, `direction?`, `depth?: 0..12`, `expandNodeId?`, `expandDirection?`, `pinFilter?`, `collapseBuffers?`, `foldModules?` 기본 `true` — 추적 대상 모듈 밖의 셀을 모듈 블록으로 접기, `stopAtSeq?`, `followSelection?`, `autoZoom?`, `autoLoadRoutes?` 기본 `false`, `showPhysicalOverlay?`, `selectNode?`, `selectNet?`, `clear?`)
- `cells.set_filter` — 표준셀 종류 필터 (`kind: "all"|"ff"|"lat"|"seq"|"std"`)
- `cells.select` — 표준셀 및 모듈(Instance 계층) 다중 선택/해제 (`scope?: "cell"|"module"`, `mode?: "replace"|"add"|"clear"`, `names?`, `modules?`, `allTopModules?`, `pattern?`, `cellType?`, `bbox?`, `limit?`, `focus?`, `selectMode?`)
- `cells.clear_highlight` — 셀·모듈 강조 및 선택 해제

### A3. 통합 색칠 및 그룹 관리 (3)
- `color.apply` — 매크로·SRAM·모듈 계층·개별 표준셀(FF/래치/일반셀)·전체 최상위 모듈·현재 선택 대상(모듈·매크로·셀 통합) 색칠 및 그룹 생성 (`target?: "auto"|"all"|"macro"|"sram"|"non_sram"|"module"|"all_modules"|"cell"|"ff"|"lat"|"seq"|"std"|"selected"`, `patterns?`, `side?`, `bbox?`, `master?`, `bistGroup?`, `module?`, `color?`, `fillStyle?: "outline"|"fill"`, `groupName?`, `distinctColors?`, `clearPrevious?`, `focusFirst?`, `limit?`). **기본 스타일:** `fillStyle` 생략 시 매크로/SRAM은 **윤곽선만**, 표준셀(모듈·개별셀)은 **셀 전체 채우기**가 적용되며 사용자가 명시한 경우에만 `fillStyle`로 전환한다. (레거시 `"ip"`/`"hard_ip"` 입력은 `"macro"`로 자동 정규화)
- `color.clear` — 색칠 초기화·해제 (`scope?: "all"|"modules"|"cells"|"selected"|"color"`, `color?`; 기본 `"all"`은 모듈/매크로 레이어와 개별 표준셀 페인트를 한 번에 초기화하며 `"selected"`는 현재 선택된 모듈·매크로·셀을 통합 해제)
- `color.manage` — 기존 색칠 레이어·그룹·색상 그룹 관리 (`operation: "rename"|"recolor"|"set_style"|"remove"|"ungroup"|"reset_offsets"|"select_color"|"focus_selected"`, `target?`, `newName?`, `color?`, `fillStyle?: "outline"|"fill"`, `focus?`; `select_color`/`focus_selected`는 모듈·매크로·개별 셀 통합 지원)

### A4. CTS 클럭 트리 분석 (4)
- `cts.set_state` — CTS 오버레이 전체 제어 (`enabled?`, `clock?`, `includeDerivedClocks?`, `colorBy?: "depth"|"subtree"|"icg"|"latency"|"skew"|"slew"|"clock"|"bound"`, `routeColorBy?`, `subtreeBuckets?: 8|12|20`, `selectedNodeId?`, `longestPathClocks?`, `showLongestPathGenPoints?`, `showLongestPathSinks?`, `fitLongestPaths?`, `showSinks?`, `showMacroSinks?`, `showBounds?`, `showClockCells?`, `showTrunkRoutes?`, `showLeafRoutes?`, `highlightNdrShield?`, `selectedDepth?`, `latencyRangePs?`, `skewRangePs?`, `boundName?`)
- `cts.focus_sink` — 최악 Latency/Skew/OOB/인덱스/인스턴스명 Sink 포커스 (`mode`, `sinkIdx?`, `pattern?`, `clock?`, `minZoom?`)
- `cts.open_tab` — CTS 우측 독 탭 전환 (`tab: "overview"|"sinks"|"tree"`)
- `cts.open_tree_split` — 분할 창에 CTS 클럭 트리 뷰 열기 (`axis?: "row"|"col"`, `graphMode?: "hierarchy"|"latency"|"levels"|"hist"`)

### A4b. Scan / DFT Review (4)
- `scan.set_state` — Scan/DFT(`DAFPSCAN`) 오버레이 제어 (`enabled?`, `showOcc?`, `showOccClusters?`, `showOccCtsLinks?`, `showChains?`, `showLongHops?`, `showCrossMacroOnly?`, `showDftElements?`, `elementKind?`, `partition?`, `selectedChainIds?`, `occClusterThresholdUm?`, `tab?: "occ"|"chains"|"elements"`)
- `scan.focus_occ_cluster` — 특정 OCC 군집(`clusterId`) 또는 OCC 인스턴스(`occName`)·전체 OCC 영역으로 확대 포커스 (`thresholdUm?`, `minZoom?`)
- `scan.focus_chain` — 특정 Scan 체인(`chainId`/`chainName`) 또는 최악 Macro 횡단·장거리 홉(`mode?: "chain"|"worst_hop"|"worst_cross_macro"|"worst_detour"`, `hopIndex?`, `minZoom?`) 포커스
- `scan.open_tab` — 우측 Inspector의 Scan 탭(`tab: "occ"|"chains"|"elements"`) 열기 및 오버레이 활성화

### A5. 탭·분할 창·워크스페이스·UI·프리셋·자·영역 Util·PT·도구·캡처 (34)
- 탭(5): `tabs.create`, `tabs.select`, `tabs.rename`, `tabs.close`, `tabs.reorder`
- 분할(9): `split.split`, `split.compare`, `split.focus`, `split.close`, `split.unsplit_all`, `split.swap`, `split.set_camera_sync`, `split.set_pane_view` (`layout` / `cts_tree` / `schematic` / `top_bus`), `split.set_ratio` (`0.2..0.8`)
- 범위(4): `scope.switch_step`, `scope.set_compare`, `scope.select_workspace` (`project?`, `block?`, `version?`), `scope.set_top_block` **(Tier 2)** (`block?: string|null`, `clear?: bool` — 프로젝트 TOP/Full-chip 블록 별도 지정 또는 해제)
- UI(3): `ui.set_inspector_tab`, `ui.set_floating_panel` (`mod`/`cts`/`pt`/`nav`), `ui.set_layout` (`stepProgression?`, `inspectorWidth?`, `reuseDialog?`, `topReviewMode?`, `metricsUploadId?`)
- 프리셋(3): `preset.apply`, `preset.save` **(Tier 2)**, `preset.delete` **(Tier 2)**
- 자/측정(3): `ruler.measure`, `ruler.clear`, `ruler.set_options` (`subMode`, `autoChop`, `channelsOnly`, `snapOn`, `manhattan`, `explode`, `undo`, `removeIndex`)
- 영역/Instance STD Utilization(4): `util.probe_region` (`bbox?`, `points?`, `label?`, `focus?`, `clearPrevious?`), `util.edit_probe` (`probeId?`, `index?`, `op: "insert_vertex"|"remove_vertex"|"carve_corner"|"reset_rect"|"move_edge"|"move_vertex"`, `edgeIndex?`, `vertexIndex?`, `x?`, `y?`, `coord?`, `corner?: "nw"|"ne"|"se"|"sw"`, `fraction?`), `util.clear_probes` (`probeId?`, `index?`), `util.inspect_instance` (`path?`, `enabled?`, `territoryMode?: "tight"|"bbox"`, `mergeRadiusUm?`, `outlierMaxSharePct?`, `outlierMaxCells?`, `includeOutliers?`, `showTerritory?`, `showOutliers?`, `focusCluster?`)
- PrimeTime 타이밍(1): `pt.control` (`fit_all`, `select`, `toggle_waypoints`, `color_hierarchies`, `open_panel`, `close_panel`, `open_import`, `import_text`, `toggle_path`, `remove_path`, `clear_all`, `focus_stage`)
- 도구/캡처(2): `tool.set` (`tool: "inspect"|"ruler"|"util"|"capture"|"pin"|"sandbox"`), `capture.snapshot` (`caption?`, `bbox?: [x0,y0,x1,y1]`, `copyToClipboard?`, `includeLegend?`)

### B1. CMU Bounds & Placement Blockages (14)
- Bounds(8): `bound.add_from_tcl` (T1), `bound.add_box` (T1), `bound.update` (T1), `bound.set_options` (T0), `bound.focus` (T0), `bound.toggle_violations` (T0), `bound.highlight_targets` (T0), `bound.remove` (T1 — 단건 또는 `all`/`*` 전체 삭제)
- Blockages(6): `blockage.add` (T1), `blockage.update` (T1), `blockage.remove` (T1 — 단건·와일드카드·`target:"all"`/`kind?` 일괄 삭제), `blockage.restore` (T1 — 삭제된 DEF Blockage 단건·`all` 복원), `blockage.focus` (T0), `blockage.set_draw_mode` (T0)

### B2. Sandbox 매크로 배치 & Halo (15)
- `sandbox.select_macros` (T0), `sandbox.move` (T1), `sandbox.swap` (T1 — `sideA/sideB`, `targetsA/targetsB`, `kind?`, `mirror?`, 실행 시 `tool=inspect`에서도 자동 Sandbox 모드 전환), `sandbox.align` (T1), `sandbox.stack` (T1), `sandbox.pack_grid` (T1 — `tiers/maxTiers: 1..12`, `gap: 0..2000`, `userBlockages` 반영·오버플로우 Unplaced 정리), `sandbox.unplace` (T1 — `targets?`, `kind?`, `side?: bottom|right|top|left` 기본 `bottom`, `gapUm?`, `includeLocked?`; 블록 윤곽선 밖 Unplaced 트레이 2D 격자 정리), `sandbox.auto_place` (T1 — `targets?`, `scope?: auto|unplaced|all|selected`, `kind?`, `strategy?: perimeter|affinity|bist_grouped|corners`, `edges?`, `zonePlan?: [{target,edge,priority?}]`, `channelGapUm?`, `pinChannelUm?`, `pairGapUm?`, `edgeMarginUm?`, `respectHalo?`, `avoidCongestion?`, `optimizeFor?: balanced|core_area|wirelength|pin_facing|bist_compact`, `candidates?: 1..12`; Pin-Facing 인지·핀 채널 차등·멀티 후보 QoR 채점·Sliver 제거·기존 방향 유지·Die 노치/Blockage/Halo DRC=0 보장), `sandbox.orient` (T1 — `op: "flip_x"|"flip_y"|"rotate_90"|"rotate_cw"|"rotate_180"|"set"`, `orient?`, `targets?`; 중심 유지 회전 및 `tool=inspect`에서도 자동 Sandbox 모드 전환), `sandbox.toggle_lock` (T1), `sandbox.set_halo` (T1 — 스칼라 또는 `[L,B,R,T]` / `reset`), `sandbox.set_snap` (T0 — 스냅 ON/OFF, 그리드 `0|1|5|10`, `onlyChangedTcl`), `sandbox.history` (T1 — `undo|redo`), `sandbox.export_tcl` (T0 — `innovus|icc2|csv`), `sandbox.reset` (T1)
- 배치 분석 조회: `query.placement_brief` (T0 — Die 노치, 클러스터별 핀 방향 `dominant_pin_side`·추천 벽면 `recommended_wall`·모듈 중심, IO 분포, Blockage, Congestion 핫스팟, 현재 배치 QoR 요약)

### B3. 리뷰·체크리스트·AHB·Data-path·저장·Confluence (20)
- 체크리스트 뷰/템플릿(11): `review.select_step`, `checklist.open_view`, `checklist.add_view`, `checklist.rename_view`, `checklist.remove_view`, `checklist.reset_view`, `checklist.add_custom_view`, `checklist.open_custom_view`, `checklist.rename_custom_view`, `checklist.remove_custom_view`, `checklist.save_template` (`add_item` / `toggle_item` / `reset_defaults`) **(Tier 2)**
  - 2026-12-09: 기본 CTS 체크리스트 5항목(`DEFAULT_CTS_CHECKLIST_ITEMS` 및 `checklist.save_template.operation="add_cts_items"`)을 제거해 기본 5항목으로 단순화했다. 체크리스트 4번(`chk_async_ahb_sram`, Async Bridge / AHB Access SRAM) 진입 시 좌우 2분할 창을 자동으로 열어 좌측에 현재 블록이 선택되고 연결 버스 영역에 딱 맞게 자동 확대된 TOP Bus 뷰(`viewMode="top_bus"`), 우측에 기존 AHB Memory 뷰를 나란히 표시하며 다른 항목으로 이동하면 자동 생성된 TOP Bus 창을 닫는다. `split.set_pane_view.viewMode`에 `"top_bus"`를 추가하고 `context_digest.panes[].view_mode`·TS 스키마·OA 플래너(`sanitize_review.py`/`prompts.py`)를 동기화했다(새 액션 ID 없음).
  - 2026-12-09: 체크리스트 4번의 프론트엔드 정규식 자동 색칠(`async|bridge|ahb|apb|bus|csr|xbar`)을 제거하고, VWP 사내 어댑터 계약(`common/floorplan/block_bus_resolver.py:BlockBusInstanceResolver`, `FloorplanScene.bus_instances`)으로 확정된 Bus Instance만 자동 색칠(및 `bus_name` 일치 시 좌측 TOP Bus 선 색과 자동 동기화, `related_srams`는 AHB Access SRAM 자동 감지에 반영)하도록 전환했다. AI는 `context_digest.available_data.bus_instances`로 해당 목록을 읽는다(새 액션 ID 없음).
- 리뷰 핀·판정·요약(4): `review.add_pin` (T1), `review.manage_pin` (`focus` T0 / `edit|resolve|reopen|remove` T1), `review.set_verdict` (T1 — `includeInExport` 지원), `review.set_summary` (T1)
- AHB & Data-path(2): `ahb.manage` (T1 — `auto_detect|add|remove|clear`), `datapath.manage` (T1 — `add|remove|clear`)
- 저장 & 외부 발행(3): `review.save` **(Tier 2)**, `proposal.save` **(Tier 2)**, `confluence.open` (T0 — 대화상자 열기 전용)

### Review 조회 툴 (36 Queries)
- 통합 EDA 조회(3): `get_cells`, `get_nets`, `get_pins`
- 도면·분석·메타 조회(33): `query.context`, `query.macros`, `query.modules`, `query.pmk` (`types?`, `pattern?`, `bbox?`, `limit?` — Low-Power PMK 셀 타입별 요약·인스턴스 조회), `query.cts_clocks`, `query.cts_sinks` (`clock?`, `pattern?`, `status?`, `sortBy?`, `limit?`), `query.cts_details` (`summary|longest_paths|bounds|skew_groups`), `query.scan_summary` (OCC 군집·Scan Chain·EDT/WBR/Lockup KPI 요약), `query.scan_occ_clusters` (`thresholdUm?`, `onlyClustered?`, `limit?` — 임계 거리별 OCC 군집·쌍별 거리 조회), `query.scan_chains` (`partition?`, `pattern?`, `sortBy?`, `crossMacroOnly?`, `minDetour?`, `includeLongHops?`, `limit?` — Scan 체인 WL/Detour/Macro 횡단·이상 홉 조회), `query.scan_elements` (`kind?`, `pattern?`, `sortBy?`, `inMacroChannelOnly?`, `limit?` — OCC/EDT/WBR/Lockup/SIB/PSE 조회), `query.hotspots` (`cell_fc|vt_ratio|drive_strength|routing_density|density_delta`, `sortBy?:"impact"|"power"|"ratio"` — `drive_strength` 조회 시 고구동 실면적 기여도·Power·LVT 교차 범인 모듈 랭킹, Clock vs Logic 분리, 실밀도 핫스팟 반환), `query.bounds_oob` (Bound별 `std_util_pct`/`gross_util_pct` 포함), `query.region_utilization` (`bbox?`, `points?`, `probeId?`, `boundName?`, `topN?` — 사각형/다각형/ROI/Bound의 Effective·Gross STD Util, Macro/Halo/Hard Blockage 면적 분해, Local Peak, Top-N Instance 기여도 조회), `query.instance_utilization` (`path?`, `pattern?`, `territoryMode?`, `mergeRadiusUm?`, `outlierMaxSharePct?`, `outlierMaxCells?`, `includeOutliers?`, `limit?` — Instance 영역 Total/Self/Other STD Util, 분리 군집별 브레이크다운 및 Outlier 분리 요약 조회), `query.blockages`, `query.net_routes_diff` (비동기 ECO Diff), `query.net_route_info` (`netName?`, `xUm?`, `yUm?`, `radiusUm?`, `layers?` — 특정 넷 또는 좌표 최근접 와이어의 길이·NDR·VIA·레이어별 분포 조회), `query.flylines` (`targets?`, `mode?: "through_combi"|"direct_1hop"|"multi_hop"`, `direction?: "both"|"fanin"|"fanout"`, `maxFanout?: 1..8192` 기본 `512`, `maxDepth?`, `bundleByModule?`, `minDistanceUm?`, `limit?` — Memory/FF/Latch/Combi/Port 기준 Data Flyline 연결 조회), `query.schematic_cone` (`target?`, `direction?: "both"|"fanin"|"fanout"`, `depth?: 0..12` 기본 `0`, `collapseBuffers?`, `stopAtSeq?`, `limit?` — Structural Schematic Trace 연결 콘 및 물리 좌표·최장 홉 조회, 고핀 노드는 `max_pins_per_node=24` 윈도잉 적용), `query.route_matched_pins`, `query.pt_paths`, `query.review_items` (`all|pins|ahb|datapaths|verdicts|blockages`), `query.workspace_catalog` (`all|projects|presets|uploads`), `query.metrics`, `query.ppa_deltas`, `query.ppa_triage`, `query.ppa_tracking`, `query.steps`, `query.versions`, `query.checklist_views`, `query.sandbox_drc`, `query.placement_brief`

---

## 4. TOP Floorplan Planning 커맨드 카탈로그 (27 Actions / 4 Queries)

- **Tier 0 (조회/UI)**: `top.select_block`, `top.select_blocks`, `top.focus_point`, `top.set_view`, `top.measure`, `top.set_protocol_filter`, `top.set_focus_connected`, `top.set_inspector_tab`, `top.select_saved_plan`
- **Tier 1 (Undo 가능 편집)**: `top.set_die`, `top.create_blank_plan`, `top.reset_from_base_def`, `top.add_blackbox`, `top.remove_block`, `top.move_block`, `top.resize_block`, `top.autofit_block`, `top.orient_block`, `top.toggle_lock`, `top.carve_l_notch`, `top.swap_real_db`, `top.switch_to_blackbox`, `top.add_bus_link`, `top.align_blocks`, `top.stack_blocks`
- **Tier 2 (DB 저장/삭제, 확인 필수)**: `top.save_plan`, `top.delete_plan`
- **TOP Queries (4)**: `query.top_diagnose`, `query.top_blocks`, `query.top_buses`, `query.top_catalog`
- 2026-12-23: Schematic Trace·GCA 회로도 가독성 개선(`schematicLayout.ts`, `schematicHierarchy.ts`, `SchematicCanvas.tsx`): 넷별 전용 레인·수직 트랙 배선(셀·라벨 관통 및 서로 다른 넷의 겹침 제거, 분기점 표시), BUF/INV 등 게이트 심볼 비율 축소, 넷 이름은 hover·선택 시에만 표시. 추적 대상 모듈 밖의 셀은 모듈 블록으로 접으며(블록 더블클릭으로 한 단계 펼치기) `schematic.trace`에 `foldModules?`(기본 `true`)를 추가하고 TS 스키마·실행기·상태 요약(`schematic_trace.foldModules`)·Python sanitizer·프롬프트를 동기화했다. 액션 ID·JSON 카탈로그 변경은 없다.
- 2026-12-22: Floorplan 리뷰 **인스턴스 우클릭 경로·이름 복사 컨텍스트 메뉴**(`InstanceCopyContextMenu.tsx`, `FloorplanInspector.tsx`, `canvas/CellSelectionBar.tsx`, `DataChainStepWorkbench.tsx`, `styles/split-context-bounds.css`): 우측 인스펙터 `Instance · Module 선택 및 색칠`(계층 트리·트리 검색 결과·Hard Macro 일치·폴백 모듈 영역·PMK 검색) · `개별 Cell · 깊은 계층 검색`(개별 Cell·깊은 계층 모듈·선택된 Cell 카드) · `전체 Hard Macro 목록`, 도면 상단 `모듈 선택 ▾` 팝오버 및 선택 요약/소속 모듈 브레드크럼, Step 1 Data Chain 색칠 피커에서 개별 인스턴스를 우클릭하면 `Full Hierarchy 복사`와 `마지막 Instance Name 복사` 컨텍스트 메뉴가 표시되며, `navigator.clipboard` 미지원 사내 HTTP 환경에서도 `execCommand('copy')` 폴백으로 복사하고 완료 토스트를 띄운다. AI는 기존 `query.modules`·`get_cells`·`query.macros`로 동일한 전체 계층 경로와 마지막 인스턴스 이름을 조회하며 순수 브라우저 클립보드 편의 메뉴이므로 새 액션/쿼리 ID 및 스키마 변경은 없다.
- 2026-12-22: Floorplan 무제한 계층 깊이 탐색 및 깊은 모듈 개별 셀 색칠(`rust/floorplan_rs/src/cell_pack_rs.rs:encode_cell_name_hier_tree_pub`, `def_components.rs`, `common/floorplan/cell_name_pack.py:HTR1`, `cellNamePack.ts:CellNameHierTree`, `cellPack.ts:findCellBoxNearOrigin`, `cellGl.ts:resolveDeepCellBatch`, `FloorplanInspector.tsx`, `CellSelectionBar.tsx`, `FloorplanCanvas.tsx`, `bistAndLegendHelpers.ts`, `command/*`, `oa/floorplan/planner/sanitize_guards.py`): ① `DAFPCELL` 물리 청크 파편화를 피하기 위해 공간 청크 효율은 그대로 유지하면서, `DAFPNAME` v1 마지막 전용 CAS 파트에 초경량 전 계층 목차 블록(`HTR1` v1, 세그먼트명 `\0`-blob + SoA TypedArray + zlib, 300만 셀 3만 모듈 기준 ~200–350 KB)을 추가했다(기존 DB 구버전 팩 100% 하위 호환). ② 우측 인스펙터 트리·상단 `모듈 선택 ▾` 팝오버·개별 셀 소속 모듈 브레드크럼에서 depth 제한 없이 끝까지 펼치기·검색·0ms 카메라 확대가 가능하며, `depth 3+` 깊은 모듈을 클릭해 색칠하면 `DAFPNAME` 연속 1–3블록만 on-demand 로드해 기존 WebGL2 파이프라인(`resolveDeepCellBatch`)으로 개별 셀을 전부 렌더링하고 줌인 시 `cell_pack` 원점 매칭으로 정확한 개별 셀 가로×세로 폭으로 스냅한다. ③ 기존 `query.modules`(`maxDepth` 상한 `12→64` TS/Python 동기화)·`camera.focus_module`·`color.apply`·`findMatchingModulePaths`와 `context_digest.available_data.{has_full_hier_tree,hier_max_depth}`가 전 계층 트리를 공유하며 새 액션/쿼리 ID 및 카탈로그 스키마 변경은 없다.
- 2026-12-21: Floorplan 리뷰 **통합 선택 → 색칠(Select-to-Paint) 및 모듈 하이라이트 고대비 시각화**(`paintHelpers.ts`, `cellGl.ts`, `moduleContours.ts`, `canvas/CellSelectionBar.tsx`, `FloorplanCanvas.tsx`, `FloorplanInspector.tsx`, `FloorplanSplitPane.tsx`, `FloatingCtsAndPtPanels.tsx`): ① 개별 셀 색칠과 분리되어 있던 모듈(Instance 계층) 하이라이트를 단일 **선택 → 색칠** 방식으로 통합해, 1× 전체 보기에서도 도면 상단 플로팅 바의 **`모듈 선택 ▾`** 팝오버(검색·체크박스 다중 선택·최상위 일괄 선택), 우측 인스펙터 `Instance · Module 선택 및 색칠` 트리(체크박스·동기화 인라인 팔레트), 개별 셀 선택 시 **소속 모듈 확장 브레드크럼**, Hard Macro 선택까지 모두 동일한 8색 고대비 팔레트·직접 색상 선택·`각각`·`윤곽선/채우기`·`지우기` 및 통합 `색칠됨` 색상 칩으로 제어한다. ② WebGL2(`cellGl.ts`)와 `MODULE_PALETTE`를 개별 셀 페인트(`cellPaintOverlay.ts`)와 동일한 고대비 팔레트·최소 `2.5~3.0 CSS px` 솔리드 채우기·L0 커버리지 max-footprint 샘플링 및 1px 외곽 케이싱·선택 대비 테두리로 끌어올려 줌 아웃/줌 인 전 구간에서 모듈 하이라이트가 눈에 확 띄게 개선했다. ③ `cells.select`에 `scope: "cell"|"module"`, `modules?: string[]`, `allTopModules?: boolean`을 추가하고 `color.apply(target="selected")`·`color.clear(scope="selected")`·`color.manage(select_color|focus_selected)`·`context_digest.active_view.{selected_modules,selected_modules_count}`·Undo 스냅샷·JSON 카탈로그(`cells.select.hint`)·Python 플래너(`sanitize_review.py`/`weak_normalizer.py`/`prompts.py`)를 100% 동기화했다(새 액션 ID 없음).
- 2026-12-21: Floorplan 리뷰 뷰어 직접 영역 캡처·클립보드 복사 기능 추가(`canvas/canvasCapture.ts`, `FloorplanCanvas.tsx`, `FloorplanCanvasHeader.tsx`, `FloorplanStageOverlays.tsx`, `useFloorplanPointerDrag.ts`, `useFloorplanSandboxTransforms.ts`, `pinGl.ts`, `styles/base-stage.css`): 툴바에 `캡처` 도구(`tool="capture"`, 단축키 `S` · 현재 화면 전체 복사 `Shift+S`)를 추가해 도면 위에서 사각형을 드래그하면 선택 영역을 고해상도 PNG로 합성(SVG + WebGL2 Cell/Pin/CTS/NetRoute + Flyline + Util/Bounds/Labels)해 시스템 클립보드에 즉시 복사하며, 스테이지 하단 중앙 토스트(`클립보드에 복사되었습니다` + 썸네일 미리보기 + 해상도/용량/물리 크기 + PNG 저장 폴백)와 셔터 플래시로 복사 완료를 피드백한다. 이에 맞춰 `tool.set`에 `"capture"`를 추가하고 `capture.snapshot`에 `bbox`/`copyToClipboard`/`includeLegend`를 확장해 TS 스키마·엔진·로컬 해석기·Python 플래너(`catalog.py`/`weak_normalizer.py`/`sanitize_review.py`/`prompts.py`)를 100% 동기화했다(새 액션 ID 없음).
- 2026-12-21: Floorplan 대형 칩(2.5M+ 인스턴스 · `10,000×7,500 µm`) 셀/깊은 계층 고속 검색 개선(`rust/floorplan_rs/src/cell_pack_rs.rs:search_cell_name_blocks_rs`, `common/floorplan/cell_name_pack.py`, `oa/floorplan/service.py:search_version_cells`, `POST /api/floorplan/versions/{id}/cells/search`, `cellNamePack.ts`, `FloorplanInspector.tsx`, `FloorplanSvgWorld.tsx`, `useFloorplanImperativeHandle.ts`, `FloorplanAiCommandBar.tsx`, `command/actionExecutorView.ts`, `command/queryRunnerAsync.ts`): ① OA 서버 Rust 스트리밍 검색으로 250만 셀 전수 조회를 `< 0.5s`·`< 4 MiB RAM`으로 단축하고 정확·리프 일치 우선 랭킹(부모 하위 쏠림 방지), 공백 AND 다중 키워드, STA `/PIN` 접미사 자동 제거, 깊은 계층(`depth 3+`) 모듈 union BBox 집계를 추가했다. ② 클라이언트 `blockInflight` abort 누락·`(parent,leaf)` 프리픽스 비교 오류·에러 무음 숨김을 수정하고 대형 다이용 캔버스 타깃 레티클(`FloorplanSvgWorld.tsx`)과 적응형 줌(`focusBbox` 최소 스팬 완화·`FloorplanAiCommandBar` `computeCellFocusMinZoom`)을 적용했다. ③ 기존 `get_cells`·`camera.focus_cell`·`camera.focus_module`(깊은 계층 모듈 폴백 확대)이 동일한 서버 고속 검색 경로를 공유하며 새 액션/쿼리 ID 및 카탈로그 스키마 변경은 없다.
- 2026-12-17: Instance STD Utilization 패널 UX 정리(`FloorplanInspector.tsx`, `InstanceUtilPanel.tsx`, `UtilProbeOverlay.tsx`, `FloorplanReviewPage.tsx`): ① 우측 인스펙터에서 `Instance별 물리 위치 확인`을 `전체 Hard Macro 목록` 위로 올리고 `전체 Hard Macro 목록`은 기본 접힘으로 전환. ② Instance 클릭 시 별도 게이지 아이콘 클릭 없이 `Effective STD Util` 카드가 바로 표시되도록 연결. ③ 기본 뷰는 `Effective STD Util` 요약 카드만 노출하고, 도면 점선(`showInstanceTerritory`, 기본 OFF)·떨어진 셀 주황 X 마커(`showInstanceOutliers`, 기본 OFF)·계산 옵션·떨어진 셀 목록·배치 구역 목록을 모두 `고급 설정` 하위로 이동. `util.inspect_instance`에 `showTerritory` 파라미터를 추가하고 `context_digest.active_view.util_instance.{show_territory,show_outliers}`·Undo 스냅샷·Python 플래너를 동기화했다(새 액션 ID 없음).
- 2026-12-17: Floorplan 리뷰 STD Utilization 영역 도구를 순수 한글 툴바 **`영역`**으로 정리하고, 별도 다각형 그리기 모드를 제거해 **TOP Planning과 동일한 90° 직교 폴리곤 편집 방식**(`utilProbePolygon.ts`, `UtilProbeOverlay.tsx`)으로 전환했다. 항상 드래그로 사각형 ROI를 생성한 뒤, **변 우클릭(`여기에 꼭짓점 추가(변 분할)` · `<방향> 코너 L자 깎기` · `사각형으로 초기화` · `이 영역 삭제`)**, **꼭짓점 우클릭(`분할 꼭짓점 제거` / `꼭짓점 제거(계단 합치기)`)**, **분할 변·90° 코너 직접 드래그**로 L자/계단형 영역을 편집한다. 이에 맞춰 Tier 0 액션 `util.edit_probe`를 추가하고 `tool.set`의 불필요한 `shape`/`orthoSnap`을 정리했으며 `context_digest.entities.util_probes[]`에 `vertex_count`/`corner_count`/`has_split_vertices`를 노출해 JSON 카탈로그·TS 스키마/엔진·Python 플래너 100% 패리티를 유지했다.
- 2026-12-17: Floorplan 리뷰 STD Utilization 분석 2종 추가(`stdUtilization.ts`, `canvas/UtilProbeOverlay.tsx`, `InstanceUtilPanel.tsx`, `UserBoundsOverlay.tsx`, `CmuBoundWorkbench.tsx`, `styles/util-probe.css`): ① **영역 Util 측정 도구(`tool="util"`, 단축키 `U`)** — 사각형 드래그 및 다각형 클릭(Shift 90° 직교 스냅)으로 임의 영역의 Placeable Effective STD Util(Die 클리핑·Hard Macro·Halo·Hard Blockage 제외)과 Gross Util, Local Peak, 면적 분해, 영역 내 Top-N Instance 기여도를 실시간 계산·복수 영역 핀 고정하며 기존 User Bound에도 STD Util을 병기한다. ② **특정 Instance 영역 STD Utilization** — L0 coverage 래스터 기반 Morphological Closing + 8-방향 Connected Components로 외딴 셀(Outlier, 기본 `<2%` & 소량)을 자동 분리·마커 표시하고 다중 군집은 개별 유지(가중 합산 + 군집별 `Total / Self / Other STD Util` 및 `[ROI로 고정]`)하며 정밀 윤곽(`tight`) ↔ 군집 BBox(`bbox`) 전환을 제공한다. Tier 0 액션 `util.probe_region`·`util.clear_probes`·`util.inspect_instance`, `tool.set`(`"util"`, `shape`, `orthoSnap`), 조회 `query.region_utilization`·`query.instance_utilization`, `context_digest.active_view.util_instance`/`entities.util_probes`/`user_bounds[].std_util_pct` 및 Undo 스냅샷을 JSON 카탈로그·TS 스키마/엔진·Python 플래너에 100% 동기화했다.
- 2026-12-16: `DAFPCELL` v3 셀 단위 Vth/Drive 속성(`7n` SoA `u8 attr[n]`: 하위 4bit `vt_code`, 상위 4bit `drive_code`) 및 정사각형 물리 픽셀 512px `index.vt_raster` 추가(`common/floorplan/cell_pack.py`, `rust/floorplan_rs/src/cell_pack_rs.rs`, `def_components.rs`, `vwp_bridge/area_power/floorplan_ingest.py`, `cellPack.ts`, `cellGl.ts`, `densityMap.ts`, `FloorplanCanvas.tsx`): 줌아웃에서는 `vt_raster`로 종횡비 왜곡 없는 정밀 Vth 맵을 표시하고, 줌인(`k < index.coverage.pixel_um`)에서는 WebGL2 개별 셀 Vth 컬러링으로 무깜빡임 전환한다(`slvt`/`slvt_llp` 코드 4/8은 UI 6종 호환을 위해 `lvt`/`lvt_llp`로 폴백 합산). 기존 `heatmap.set` (`mode:"vt_ratio"`, `vtFocusClass`/`vtFilterMode`/`vtSplitLlp`)과 `query.hotspots` (`mode:"vt_ratio"`)가 그대로 v3 데이터를 활용하며 새 액션/쿼리 ID는 없고, `context_digest.available_data`에 `has_per_cell_vth`·`has_high_res_vt_raster`를 노출한다.
- 2026-12-16: Floorplan Scan / DFT Review(`DAFPSCAN` v1) 추가(`common/floorplan/scan_resolver.py`, `scan_def_parser.py`, `scan_pack.py`, `scan_extractor.py`, `vwp/integration/corporate_floorplan.py:create_scan_resolver`, `vwp/floorplan/cli.py --scan-def/--scan-map/--use-corporate-scan-resolver`, `POST /api/area-power/floorplans/scan-pack`, `scanPack.ts`, `ScanAnalyzerDock.tsx`, `FloorplanScanOverlaySvg.tsx`): 다중 OCC Controller 간 공간 군집(실시간 임계 거리 슬라이더·경고 링·CTS 도메인 거리), 별도 Scan DEF(`SCANCHAINS`) 기반 체인 Flyline·Detour Ratio(Reorder 품질)·Hard Macro 횡단·장거리 이상 홉·Bit Balance, 사내 `FloorplanScanResolver` 태깅 기반 EDT/WBR/Lockup/SIB/PSE 배치를 지원한다. Tier 0 액션 `scan.set_state`·`scan.focus_occ_cluster`·`scan.focus_chain`·`scan.open_tab`과 조회 `query.scan_summary`·`query.scan_occ_clusters`·`query.scan_chains`·`query.scan_elements`, Inspector `'scan'` 탭, `context_digest.available_data.has_scan_pack`/`scan_summary`, 서버/클라이언트 capability 가드를 JSON 카탈로그·TS 스키마/엔진·Python 플래너에 100% 동기화했다.
- 2026-12-15: Floorplan 리뷰 툴바의 `표시 ▾`와 `분석 보기 ▾`를 단일 `보기 ▾` 팝오버(`레이어 · 분석` / `뷰 프리셋` 탭)로 통합했다. 왼쪽 열은 색상 기준과 단일 선택 Heatmap(기존 중복이던 Routing Density와 `밀도 증감 (비교 대상 대비)` 포함), 오른쪽 열은 표시 레이어와 분석 오버레이(Data Routes · Data Flyline · 물리 핀 · CTS · PT Timing)다. UI 배치만 바뀌었고 상태 키(`densityMap`·`densityDeltaOn`·`layers`·오버레이 토글)와 상호 배타 규칙은 그대로이므로 액션/쿼리 ID·JSON 카탈로그·TS/Python 스키마·`context_digest` 변경은 없다.
- 2026-12-15: Floorplan Data Flyline과 Circuit Netlist 업로드를 단일 **CDC/CAS 통합 Netlist Pack (`DAFPNETL` v2)**으로 통합하고 중복 `DAFPCON1` 팩 제거(`common/circuit/netlist_pack.py`, `def_netlist_extractor.py`, `flyline_query.py`, `vwp/circuit/cli.py --def`, `vwp/floorplan/cli.py --netlist-pack`, `POST /api/area-power/circuit/chunks/batch`, `oa/floorplan/service.py`). Verilog와 DEF 모두 ECO 증분 CAS 중복 제거를 공유하며, OA의 GCA Schematic과 Floorplan Data Flyline이 단일 캐시된 `NetlistGraph`를 공용 사용한다.
- 2026-12-15: Floorplan Low-Power PMK 셀(`DAFPPMK1` v1) 직교 분류·오버레이 추가(`classifier.py:CellClassification.pmk_kind`, `pmk_pack.py`, `pmkPack.ts`, `canvas/pmkOverlay.ts`): PMK 셀은 기존 STD 셀 집계/면적/밀도/`DAFPCELL`/`DAFPNAME`에 그대로 포함되며, 사내 VWP 어댑터(`create_cell_classifier()`)가 공정별 규칙으로 7종(`ls`/`els`/`iso`/`aon`/`ret`/`psw`/`other`)을 태깅하면 Floorplan 리뷰에서 Low-Power 검토 시에만 on-demand로 로드·시각화한다. AI 커맨드 `pmk.set_state` 및 조회 `query.pmk`와 `context_digest.available_data.has_pmk_pack`/`pmk_summary`·`active_view.pmk`를 JSON 카탈로그·TS 스키마/엔진·Python 플래너에 100% 동기화했다.
- 2026-12-15: Floorplan Data Routes(DAFPNET1) 와이어 Hover 검사 및 `POST /api/floorplan/versions/{id}/nets/routes/info` 조회 API 추가(`netRouteHitTest.ts`, `useFloorplanNetRouteHover.ts`, `CanvasHoverPopover.tsx`, `FloorplanSvgWorld.tsx`), DEF `ROUTED` VIA continuation(`NEW` 없는 VIA 뒤 레이어 전환, LEF/DEF VIA 쌍 + 이름 힌트) Python·Rust 파서 패리티 반영, AI 조회 쿼리 `query.net_route_info`를 JSON 카탈로그·TS 스키마/엔진·Python 플래너에 100% 동기화했다.
- 2026-12-07: `top.auto_match_buses`(포트명 자동 버스 매칭) 제거. TOP 버스 연결은 VWP 사내 `TopBusResolver`(`source="corporate"`)만 생성하며([연동 계약](../../vwp/FLOORPLAN_INTEGRATION.md)), AI는 `top_buses[].source`·`plan.bus_source_counts`로 출처를 읽고 블록 연결 확인은 `top.select_block` + `top.set_focus_connected`로 수행한다.
- 2026-12-09: Floorplan ↔ PPA(Area/Power) 3단계 통합 연동: `heatmap.set.mode`에 `"power_density"`·`"ppa_area_delta"`·`"ppa_power_delta"`를 추가하고, Tier 0 액션 `ppa.highlight_findings`·`ppa.open_compare_split`과 조회 쿼리 `query.ppa_deltas`·`query.ppa_triage`·`query.ppa_tracking`을 단일 JSON 카탈로그(`aiCommandCatalog.json` / `ai_command_catalog.json`), TS 스키마·엔진·`contextDigest.ppa`, Python 플래너(`catalog.py`·`sanitize_review.py`·`sanitize_guards.py`·`weak_normalizer.py`·`prompts.py`)에 100% 동기화했다. `query.metrics`에 Power(Total/Leakage mW) 필드를 포함하며, `GET /api/floorplan/versions/{id}/ppa-context` 및 Area/Power → Floorplan `?hier=&comparison=` 딥링크를 제공한다.
- 2026-12-09: TOP Planning 및 체크리스트 4번 TOP Bus 분할 창에서 확대 시 Sub-block 중심이 화면 밖으로 나가도 화면에 걸친 모든 Sub-block의 기본 텍스트 라벨이 별도 박스 전환 없이 가시 영역 내부(L/T자 폴리곤 분해 사각형 반영, 뷰포트 여백 클램프)를 따라 그대로 이동하며 항상 표시되도록 개선했다(커맨드·스키마 변경 없음).
- 2026-12-08: TOP 버스 라우터는 최종 경로에서 꺾임 위치를 다듬는다. 같은 포트에서 함께 나온 버스가 첫 꺾임 뒤 같은 방향으로 거의 붙어 달리면 한 버스의 꺾임을 공유 직선을 따라 옮겨 한 개는 먼저, 다른 하나는 나중에 꺾이도록 트랙 간격 이상 띄운다(다른 버스 사이 빈 틈까지 탐색). 채널이 꽉 차 띄울 자리가 없으면 두 버스를 한 트랙으로 합쳐 한 선처럼 나가다 먼저 꺾이는 버스부터 갈라지게 하며, 양 끝이 모두 같은 두 버스는 합치지 않는다. 포트 직전(또는 직후)에 짧게 한 번 더 꺾이는 Z jog는 구간 중앙 쪽으로 옮긴다. 출발과 도착 포트가 모두 거의 붙어 있는 두 버스가 포트 앞 짧은 구간(트랙 간격 4배)을 넘어 한 선처럼 겹치면, 마지막 단계에서 한 버스를 상대 경로와 평행하게 트랙 간격만큼(꽉 찬 채널에서는 절반만큼) 띄우고 양 끝 포트에서 짧게 꺾어 들어가게 한다. 이 버스는 상대 경로를 그대로 평행 이동하거나 겹친 구간만 옮긴다. 안쪽 버스를 안쪽으로 띄워 되돌아가는 꺾임을 피하고, 포트 순서가 양 끝에서 반대면 두 버스가 한 번 교차할 수 있다. 이동은 블록 wall pad·같은 블록 버스 간격·교차 수를 악화시키지 않을 때만 적용한다(양 끝 쌍 분리는 다른 버스를 가리지 않는 범위에서 간격이 조금 좁아지는 것을 허용한다). 커맨드·스키마 변경은 없다.
- 2026-12-08: Floorplan Review(SRAM·Macro·Sub-block)와 TOP Planning(Macro·Sub-block)에서 셀 우클릭 시 시계/반시계 90° 회전, 180° 회전, 좌우/상하 반전(Flip X/MY · Flip Y/MX), 8방향(DEF/ICC2) 직접 지정, 위치 잠금/해제, 원복(Review) 컨텍스트 메뉴를 제공한다(우클릭 드래그 영역 줌/팬은 기존대로 유지, Review에서 `inspect` 모드 우클릭 변형 시 자동 Sandbox 초안 전환 및 중심 유지 회전). 이에 맞춰 `sandbox.orient`와 `top.orient_block`의 `op`에 `"rotate_cw"`·`"rotate_180"`을 추가하고 TS 스키마·엔진·로컬 해석기·OA 서버 플래너(`sanitize_*`/`weak_normalizer`/`prompts`)를 동기화했다.
- 2026-12-08: TOP Planning 기본 도구를 Floorplan/CTS 체크리스트와 동일하게 선택 전용(`tool="inspect"`)으로 변경했다. `inspect` 모드에서는 블록 클릭 시 선택만 수행하고 드래그 이동·리사이즈·폴리곤 편집·방향키/R 변형을 차단하며(빈 공간 드래그는 화면 이동, Shift+드래그는 마퀴 선택), 배치 툴바는 `배치(place)` 또는 `폴리곤(polygon)` 모드에 진입했을 때만 열린다(`Esc`로 `inspect` 복귀). `top.set_view.tool`과 `context_digest.ui.active_tool`에 `"inspect"`를 동기화했다.
- 2026-12-08: 같은 블록 변에서 거의 같은 위치(트랙 최소 간격 이내)에서 출발·도착하는 버스는 하나의 포트처럼 취급해 포트 방향 첫/마지막 직선을 서로 밀어내지 않고 각자 포트 좌표 그대로 함께 달리다 각자의 첫 꺾임에서 갈라진다. 같은 블록 버스의 채널 사용량은 길이가 같은 경로 사이의 동률 해소에만 쓰여 우회를 유발하지 않으며, 캔버스 선 굵기 제한은 몇 µm 이내로 겹쳐 지나가는 구간을 무시한다. 커맨드·스키마 변경은 없다.
- 2026-12-08: TOP 버스 라우터는 같은 블록을 공유하는(블록 선택 시 함께 보이는) 버스끼리만 간격·혼잡도를 적용하고, 서로 무관한 버스는 같은 채널을 겹쳐 지나갈 수 있다. 라우팅 후 포트 방향 run을 포트 좌표로 곧게 맞추고, 같은 방향으로 진행하는 구간의 불필요한 jog(계단·아래위 왕복)를 블록 변에서 wall pad 이상 떨어진 단일 트랙으로 합친다. 커맨드·스키마 변경은 없다.
- 2026-12-08: TOP 버스 끝점은 pin 중심 평균이 블록 안쪽에 찍혀도 해당 side의 실제 외곽 변 위로 투영되어(포트 범위 표시 포함) 경로가 블록 안으로 파고들지 않는다. 라우터는 채널 벽을 이웃 트랙처럼 취급해 트랙을 고르게 띄우고, 포트 근처 jog는 다음 코너 쪽으로 충분히 나간 뒤 꺾는다. `query.top_buses`의 `manhattan_um`·`facing`은 투영된 끝점 기준이며 커맨드·스키마 변경은 없다.
- 2026-12-08: TOP 버스 캔버스는 프로토콜이 아닌 **버스별 색**(같은 블록에 연결된 버스끼리는 다른 색, 팔레트는 아래 기록 참조)으로 그리고 화살표를 표시하지 않는다. 선 굵기는 bit 수에 비례하되 인접 트랙 간격 이내로 제한하며, 라벨은 `버스명 | 128b` 형태로 서로 겹치지 않게 배치한다. AI는 `query.top_buses` 결과의 `color`로 화면상 선 색을 버스에 대응시킨다. 커맨드·스키마 변경은 없다.
- 2026-12-08: 같은 블록 변에서 트랙 간격(1.25배) 이내로 겹친 블록 포트 끝점은 원래 위치들의 중심을 기준으로 그 간격만큼 벌려(변 안에서, 반대편 끝점 방향 순서로 서로 교차하지 않게) 버스마다 자기 점에서 출발한다. TOP IO 핀은 옮기지 않으며 `query.top_buses`의 `manhattan_um`·`facing`은 벌린 끝점 기준이다. 라우터는 포트에서 포트까지 2번 이내로 꺾어 갈 수 있는 버스(L·직선·Z/U, 블록 wall pad와 die 안)를 3번 이상 꺾어 그리지 않고, 이미 2번 꺾인 Z/U의 가운데 구간이 다른 버스 밑에 숨으면 더 잘 보이는 자리로 옮긴다. 버스 색은 색각 이상·대비 검증을 통과한 8색(파랑·주황·청록·노랑·자홍·초록·보라·빨강)을 고정 순서로 쓰고, 한 블록에 8색이 모두 쓰였을 때만 같은 색상의 진한 톤 8개를 더 써서 블록당 16개 버스까지 서로 다른 색을 보장한다. 다크 테마는 같은 슬롯의 다크 단계로 그리며 `query.top_buses`의 `color`는 라이트 기준 슬롯 값이다(색상 계열은 같다). 라벨은 중립 바탕에 버스 색 테두리를 두르고 bit 수 칩만 버스 색으로 칠한다. 커맨드·스키마 변경은 없다.
- 2026-12-08: TOP 포트 벌리기는 실제 포트에 최대한 붙어 있도록 바꿨다. 간격은 트랙 간격의 1.1배이고, 각 버스는 자기 실제 핀 범위(span) 안에서 먼저 움직인다. 핀 범위가 있는 버스가 범위 없는 점 포트 버스에게 자리를 내주며, 위치는 그 순서에서 최소 이동이 되도록 정한다. 캔버스는 끝점 점을 실제 포트 위치에 찍고, 선 시작점이 벌어졌으면 블록 변을 따라 짧은 눈금으로 잇는다. `query.top_buses`의 `manhattan_um`·`facing`은 이제 벌린 위치가 아니라 실제 포트 기준이다(앞 기록의 '벌린 끝점 기준'을 대체). 모든 버스 선 아래에는 die 바탕색 테두리(casing)를 먼저 깔아 블록 외곽선·halo·그리드와 구분한다. 커맨드·스키마 변경은 없다.
- 2026-12-08: TOP 표시 메뉴의 `이름 표시 › 마지막 셀 이름만 (계층 경로 생략)`(`layers.leafNames`) 기본값을 켜짐(`true`)으로 변경해 Macro·Sub-block 및 버스 라벨에서 계층 경로를 기본적으로 생략한다. 또한 TOP 캔버스에서 Macro·Sub-block·실제 DB 내부 SRAM/IP 매크로에 마우스를 올리면 전체 계층 경로(`inst_name`), Master, 원점·크기·방향, Halo, Utilization·내부 매크로·연결 버스 요약 등을 담은 pop-over를 표시한다(조회 전용 hover UI이며 새 AI 커맨드 ID는 없다).
- 2026-12-08: TOP 표시 메뉴에 `Hard IP · Macro 이름`(기본 켜짐) 레이어와 `이름 표시 › 마지막 셀 이름만 (계층 경로 생략)` 옵션을 추가했다. 앞의 것을 끄면 `labels`가 켜져 있어도 Macro 블록의 이름 카드와 모드 배지를 숨기고, 뒤의 것을 켜면 블록·Macro 이름과 버스 라벨의 인스턴스 이름을 마지막 계층 세그먼트만 표시한다(`u_soc/u_ddr/u_phy0` → `u_phy0`). AI 커맨드는 `top.set_view.layers`의 `macroLabels`·`leafNames`(bool)로 같은 설정을 제어한다. TS `VALID_TOP_LAYERS`·OA `ALLOWED_TOP_LAYERS`·프롬프트·약한 LLM 키 별칭·로컬 해석기("hard ip 이름 꺼줘", "마지막 셀 이름만", "hierarchy 보여줘/숨겨줘")에 반영했으며, `context_digest.ui.layers`에도 두 키가 포함된다. 새 액션 ID는 없어 JSON 카탈로그는 그대로다.
- 2026-12-08: Hard IP(`ip`)와 Macro(`macro`) 구분을 `macro`로 통합(`MacroKind = "sram" | "macro" | "subblock"`). Review(`color.apply`, `sandbox.unplace`, `sandbox.auto_place`, `sandbox.swap`, `get_cells`) 및 TOP(`top.select_blocks` `filter="macro"`, `top.add_blackbox` `kind="subblock"|"macro"`)에서 `macro`로 일원화하며, 레거시 `"ip"`·`"ip_macro"` 입력·저장 데이터는 자동으로 `"macro"`로 정규화된다.
- 2026-12-07: `context_digest.subblocks[].kind`(`subblock`=BLK / `macro`=고정 Macro)를 노출한다. 엔진은 `macro`에 대한 `top.swap_real_db`·`top.switch_to_blackbox`를 사유와 함께 건너뛰며(크기 변경 계열은 기존과 같이 `subblock`만 허용), 캔버스는 고정 Macro를 실선·무해칭으로 그리고 inspector에서 Black-box/실제 DB 전환을 숨긴다.
- 2026-12-07: TOP 계획 초기화(`buildTopPlanFromScene` · `buildBlankTopPlan`) 시 프로젝트 카탈로그에 실제 Floorplan DB(`fp_versions`)가 존재하는 `subblock`은 기본 `mode="real_db"`(최신 버전 자동 연결 및 번들 프리로드)로 우선 설정되며, 실제 DB가 없는 `subblock`만 `mode="blackbox"`로 시작한다. `top.swap_real_db`와 `top.switch_to_blackbox`는 `inst="*"` 일괄 전환도 지원한다.
- 2026-12-07: TOP Planning 인터페이스를 Macro Place 규격과 통일(공통 `AiCommandBarShell`, `fp-canvas-toolbar` + 2단 `fp-sandbox` 배치 바 + `fp-statusbar`, 다중 선택·마퀴·정렬/배열·자석 스냅·자(Ruler)·인스펙터 리사이저·전체화면). 이에 맞춰 Tier 0 액션 `top.select_blocks`, `top.set_view`, `top.measure`와 `context_digest.ui` 확장 필드(`selected_insts`, `active_tool`, `layers`, `snap_enabled`, `snap_grid_um`, `ruler_count`, `is_fullscreen`)를 추가했다.

---

## 5. 스키마 패리티 검증 체크포인트

기능 추가/수정 후 아래 조건이 항상 100% 일치해야 합니다:
1. `floorplanCommandSchema.ts`의 `ALL_ACTION_TYPES` == `oa/floorplan/ai_planner.py`의 `ALLOWED_ACTION_TYPES`
2. `floorplanCommandSchema.ts`의 `ALL_QUERY_TYPES` == `oa/floorplan/ai_planner.py`의 `ALLOWED_QUERY_TYPES`
3. `topCommandSchema.ts`의 `TopAction` / `TopQuery` 타입 집합 == `ai_planner.py`의 `ALLOWED_TOP_ACTION_TYPES` / `ALLOWED_TOP_QUERY_TYPES`
4. 위 모든 액션·쿼리 ID가 `aiCommandStream.ts`의 `HINT_LABELS`에 한국어 라벨로 등록되어 있음
5. `npx tsc --noEmit && npm run build` 및 `run_tests.py --role oa` 통과
