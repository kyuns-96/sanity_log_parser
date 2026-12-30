# Design Atlas 사용 가이드 — Confluence 게시 방법

- 개정: 2026-12-30 (기존 83종 GIF/PNG 자산은 2026-12-15 기준선 캡처 · 2026-12 하반기 신규 기능 요약 반영) / 데스크톱 `1920×1080` 기준 / 대상: Confluence Server·Data Center의 **HTML 매크로**.
- 단일 파일 [design_atlas_all_in_one.html](confluence/design_atlas_all_in_one.html) 하나로 전체 가이드를 관리합니다.
  - `<div class="dag" id="dag-top">` 단일 루트 strict XHTML 조각(`<style>` + 본문, 스크립트 0건)이며, 스타일은 `.dag` 안에서만 적용됩니다.
  - **순수 CSS 탭**으로 동작해 Confluence 페이지 **1개**에 붙여넣고 상단 버튼을 누를 때마다 아래 7개 화면이 바로 전환됩니다(`SPACEKEY` 치환 불필요).
- 화면 캡처 83종(GIF 72 · PNG 11)은 [`assets/`](assets/)에 있고, GitHub Raw 주소(`https://raw.githubusercontent.com/kyuns-96/sanity_log_parser/main/docs/tutorial/assets/...`)로 불러옵니다. 첨부 업로드는 필요하지 않습니다.

## 1. 포함된 7개 탭 화면

| 탭 버튼 | 내용 |
|---|---|
| `시작하기` | 처음 쓰는 순서, 로그인·권한 신청, 화면 구성, 범위 선택·PoR 지정, 자주 묻는 질문 |
| `1. 버전 · 자료 현황` | 상태 필터·검색, 버전 행 펼침·CSV 다운로드·정리, VWP 업로드 명령(Sanity·회로도·Area/Power·Timing `vwp.timing`/`DATIM2`·Floorplan `--reverse-delta` 및 동반 팩) |
| `2. Sanity 검토` | 수신·검사 대장, 1단계 그룹 확정 → 2단계 판정·근거 → 근거 AI 등록, GCA 회로도 |
| `3. Area · Power` | 기준 프로젝트, Area/Gate Count, 트래킹·리포트, 구조 대응, 계층 비교, AI Triage·메일 |
| `4. Timing · STA` | KPI·Spec, QoR 매트릭스, 위반 엔드포인트 Path Trace·SDC, Stage·ECO 추이, MCMM `DATIM2`(Launch/Capture/CRPR) 및 Floorplan 양방향 딥링크 |
| `5. Floorplan 리뷰` | 홈(블록 선택 첫 화면), P&R 기초, 도면·오버레이(Data Flyline·PMK·Scan·DB STA), 영역 Util·캡처·Schematic 분할, 단계 비교, CTS, Macro 자동 배치(Golden-10 VLM B2B·간이 DRC·Clean-Slate Tcl), 체크리스트(Mermaid Data-path)·게시, AI 커맨드 |
| `6. TOP Planning` | 블록 배치·리사이즈, 폴리곤, 버스·WL, 채널 측정, 백지 계획, Visio(`.vsdx`) 내보내기/가져오기·비정형 도면 정리, TOP 자동 파티셔닝, TOP AI |

각 화면은 공통 구조로 되어 있습니다.
- 위쪽: 한 줄 소개 → **이 페이지에서 할 수 있는 일 / 시작하기 전에** → 목차.
- 본문: 작업 단위의 절(*언제 쓰나* → 번호 단계 → **결과** → 참고 → 화면 GIF). 번호 단계는 GIF 아래 자막의 ①②③과 같은 순서입니다.
- GIF는 `1920×1080` 화면을 합성 데이터로 녹화했고, 커서·클릭 위치·강조 테두리와 단계 자막이 함께 들어 있습니다.

## 2. 게시 순서

1. Confluence에서 새 페이지 1개(권장 제목: `Design Atlas 사용 가이드`)를 만듭니다.
2. GitHub에서 [design_atlas_all_in_one.html](confluence/design_atlas_all_in_one.html)을 열고 **Raw** → `Ctrl+A` → `Ctrl+C`로 원문 전체를 복사합니다.
3. 페이지 편집 → HTML 매크로 삽입 → 원문을 그대로 붙여넣고 저장 → 게시합니다.

## 3. 문제 해결

| 증상 | 원인·조치 |
|---|---|
| 코드 문자가 그대로 보임 | 일반 편집 화면에 붙여넣은 경우입니다. HTML 매크로 안에 붙여넣으세요. |
| 이미지가 깨짐 | 사내망에서 `raw.githubusercontent.com`이 차단된 경우입니다. 저장소를 사내 GitHub에 미러링한 뒤 원문의 `https://raw.githubusercontent.com/kyuns-96/sanity_log_parser/main/docs/tutorial/assets` 를 사내 Raw 주소로 일괄 치환하거나, `assets/`의 파일을 페이지에 첨부하고 그 첨부 URL로 바꿉니다. |
| 저장 시 HTML 매크로 오류 | 원문 일부만 복사된 경우입니다. 파일은 strict XHTML로 검증되어 있으니 Raw 화면에서 `Ctrl+A`로 전체를 다시 복사하세요. |

모든 캡처는 합성(Synthetic) 데이터로 녹화했으며 사내 공정명·실제 설계 데이터·비밀값을 포함하지 않습니다.
