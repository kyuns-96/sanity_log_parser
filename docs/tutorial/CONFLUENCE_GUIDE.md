# Design Atlas 사용 가이드 — Confluence 게시 방법

- 개정: 2026-12-15 / 데스크톱 `1920×1080` 기준 / 대상: Confluence Server·Data Center의 **HTML 매크로**.
- 모든 파일은 `<div class="dag" id="dag-top">` 단일 루트 strict XHTML 조각(`<style>` + 본문, 스크립트 0건)이며, 스타일은 `.dag` 안에서만 적용됩니다.
- 화면 캡처 83종(GIF 72 · PNG 11)은 [`assets/`](assets/)에 있고, GitHub Raw 주소(`https://raw.githubusercontent.com/kyuns-96/sanity_log_parser/main/docs/tutorial/assets/...`)로 불러옵니다. 첨부 업로드는 필요하지 않습니다.

## 1. 방식 A (권장): 한 페이지 탭 통합본 — 1개 페이지만 붙여넣기

Confluence 페이지 **1개**만 만들어 위쪽 버튼(`시작하기` · `1. 버전 · 자료 현황` · `2. Sanity 검토` · `3. Area · Power` · `4. Timing · STA` · `5. Floorplan 리뷰` · `6. TOP Planning`)을 누를 때마다 화면이 전환되도록 구성한 통합 파일입니다.

- 파일: [design_atlas_all_in_one.html](confluence/design_atlas_all_in_one.html)
- 특징:
  - **JavaScript 없이 순수 CSS 탭**으로 동작하므로 스크립트 차단 환경에서도 안전하게 작동합니다.
  - 상단 버튼 바가 스크롤 시 위쪽에 고정되며, 시작하기 화면의 기능 카드·본문 안내 링크·하단 이전/다음 버튼도 클릭 시 해당 탭으로 바로 전환됩니다.
  - 페이지 간 링크용 `SPACEKEY` 치환이 필요 없습니다.
- 게시 순서:
  1. Confluence에서 새 페이지 1개(권장 제목: `Design Atlas 사용 가이드`)를 만듭니다.
  2. GitHub에서 [design_atlas_all_in_one.html](confluence/design_atlas_all_in_one.html)을 열고 **Raw** → `Ctrl+A` → `Ctrl+C`로 원문 전체를 복사합니다.
  3. 페이지 편집 → HTML 매크로 삽입 → 원문을 그대로 붙여넣고 저장 → 게시합니다.

## 2. 방식 B: 기능별 7개 페이지 분할본

기능마다 Confluence 하위 페이지를 따로 관리하려면 아래 7개 파일을 각각 붙여넣으세요.

| 순서 | Confluence 페이지 제목 (그대로 입력) | HTML 매크로에 넣을 파일 | 내용 |
|---|---|---|---|
| 부모 | `Design Atlas 사용 가이드` | [00_main.html](confluence/00_main.html) | 처음 쓰는 순서, 로그인·권한 신청, 화면 구성, 범위 선택·PoR 지정, 자주 묻는 질문·용어 |
| 하위 1 | `1. 버전 · 자료 현황 및 VWP 업로드 가이드` | [01_versions.html](confluence/01_versions.html) | 상태 필터·검색, 버전 행 펼침·CSV 다운로드·정리, VWP 업로드 명령(Sanity·회로도·Area/Power·Timing·Floorplan) |
| 하위 2 | `2. Sanity 검토 · AI 판단 및 회로도 가이드` | [02_sanity.html](confluence/02_sanity.html) | 수신·검사 대장, 1단계 그룹 확정 → 2단계 판정·근거 → 근거 AI 등록, GCA 회로도 |
| 하위 3 | `3. Area · Power 비교 · 트래킹 가이드` | [03_area_power.html](confluence/03_area_power.html) | 기준 프로젝트, Area/Gate Count, 트래킹·리포트, 구조 대응, 계층 비교, AI Triage·메일 |
| 하위 4 | `4. Timing · STA 분석 가이드` | [04_timing.html](confluence/04_timing.html) | KPI·Spec, QoR 매트릭스, 위반 엔드포인트 Path Trace·SDC, Stage·ECO 추이 |
| 하위 5 | `5. Floorplan 리뷰 가이드` | [05_floorplan.html](confluence/05_floorplan.html) | P&R 기초, 도면·오버레이, 단계 비교, CTS, Macro 편집, 체크리스트·게시, AI 커맨드 |
| 하위 6 | `6. TOP Planning 가이드` | [06_top_planning.html](confluence/06_top_planning.html) | 블록 배치·리사이즈, 폴리곤, 버스·WL, 채널 측정, 백지 계획, TOP AI |

분할본 게시 순서:
1. 위 표의 제목으로 부모 페이지와 하위 페이지 6개를 **같은 스페이스**에 만듭니다.
2. 각 `.html` 파일의 **Raw** 원문을 복사한 뒤 `SPACEKEY`를 실제 스페이스 키로 일괄 치환합니다.
3. 각 페이지의 HTML 매크로에 붙여넣고 게시합니다.

각 기능 화면은 공통 구조로 되어 있습니다.
- 위쪽: 한 줄 소개 → **이 페이지에서 할 수 있는 일 / 시작하기 전에** → 목차.
- 본문: 작업 단위의 절(*언제 쓰나* → 번호 단계 → **결과** → 참고 → 화면 GIF). 번호 단계는 GIF 아래 자막의 ①②③과 같은 순서입니다.
- GIF는 `1920×1080` 화면을 합성 데이터로 녹화했고, 커서·클릭 위치·강조 테두리와 단계 자막이 함께 들어 있습니다.

## 3. 문제 해결

| 증상 | 원인·조치 |
|---|---|
| 코드 문자가 그대로 보임 | 일반 편집 화면에 붙여넣은 경우입니다. HTML 매크로 안에 붙여넣으세요. |
| (방식 A) 상단 버튼을 눌러도 화면이 바뀌지 않음 | 사내 Confluence HTML 필터가 `<input>` 태그를 제거하는 정책일 수 있습니다. 이 경우 방식 B(7개 분할본)를 사용하세요. |
| (방식 B) 페이지 링크가 "페이지를 찾을 수 없음" | `SPACEKEY`를 바꾸지 않았거나 페이지 제목이 표와 다릅니다. Confluence가 `/confluence` 같은 하위 경로에 있으면 `/display/` 앞에 그 경로를 붙여 바꾸세요(예: `/confluence/display/키/`). |
| 이미지가 깨짐 | 사내망에서 `raw.githubusercontent.com`이 차단된 경우입니다. 저장소를 사내 GitHub에 미러링한 뒤 원문의 `https://raw.githubusercontent.com/kyuns-96/sanity_log_parser/main/docs/tutorial/assets` 를 사내 Raw 주소로 일괄 치환하거나, `assets/`의 파일을 페이지에 첨부하고 그 첨부 URL로 바꿉니다. |
| 저장 시 HTML 매크로 오류 | 원문 일부만 복사된 경우입니다. 파일은 strict XHTML로 검증되어 있으니 Raw 화면에서 `Ctrl+A`로 전체를 다시 복사하세요. |

모든 캡처는 합성(Synthetic) 데이터로 녹화했으며 사내 공정명·실제 설계 데이터·비밀값을 포함하지 않습니다.
