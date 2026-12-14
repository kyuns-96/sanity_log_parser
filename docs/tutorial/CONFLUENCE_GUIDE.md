# Design Atlas 사용 가이드 — Confluence 게시 방법

- 개정: 2026-12-14 / 데스크톱 `1920×1080` 기준 / 대상: Confluence Server·Data Center의 **HTML 매크로**.
- 페이지마다 HTML 조각 파일 1개(`<style>` + 본문)를 제공합니다. `<html>`·`<head>`·스크립트는 없으며, 스타일은 `.dag` 안에서만 적용되어 Confluence 화면의 다른 부분에 영향을 주지 않습니다.
- 화면 캡처 83종(GIF·PNG)은 [`assets/`](assets/)에 있고, GitHub Raw 주소(`https://raw.githubusercontent.com/kyuns-96/sanity_log_parser/main/docs/tutorial/assets/...`)로 불러옵니다. 첨부 업로드는 필요하지 않습니다.

## 1. 페이지 목록

| 순서 | Confluence 페이지 제목 (그대로 입력) | HTML 매크로에 넣을 파일 | 내용 |
|---|---|---|---|
| 부모 | `Design Atlas 사용 가이드` | [00_main.html](confluence/00_main.html) | 하위 페이지 목록, SSO 로그인, 권한 신청, 사이드바·테마, 범위 선택·업로드 현황 |
| 하위 1 | `1. 버전 · 자료 현황 및 VWP 업로드 가이드` | [01_versions.html](confluence/01_versions.html) | 상태 필터·검색, 버전 행 펼침·CSV 다운로드·정리, VWP 업로드 CLI |
| 하위 2 | `2. Sanity 검토 · AI 판단 및 회로도 가이드` | [02_sanity.html](confluence/02_sanity.html) | 수신 대장, AI 분류 → 사람 확정 → 그룹 판정·규칙 예외 → 근거 등록, GCA 회로도 |
| 하위 3 | `3. Area · Power 비교 · 트래킹 가이드` | [03_area_power.html](confluence/03_area_power.html) | 기준 프로젝트, Area/Gate Count, 트래킹·리포트, 구조 대응, 계층 비교, AI Triage·메일 |
| 하위 4 | `4. Timing · STA 분석 가이드` | [04_timing.html](confluence/04_timing.html) | KPI·Spec, QoR 매트릭스, 위반 엔드포인트 Path Trace·SDC, Stage·ECO 추이 |
| 하위 5 | `5. Floorplan 리뷰 가이드` | [05_floorplan.html](confluence/05_floorplan.html) | P&R 기초, 도면·오버레이, 단계 비교, CTS, Macro 편집, 체크리스트·게시, AI 커맨드 |
| 하위 6 | `6. TOP Planning 가이드` | [06_top_planning.html](confluence/06_top_planning.html) | 블록 배치·리사이즈, 폴리곤, 버스·WL, 채널 측정, 백지 계획, TOP AI |

## 2. 게시 순서

1. 위 표의 제목으로 부모 페이지와 하위 페이지 6개를 만듭니다. 7개 페이지는 **같은 스페이스**에 둡니다.
2. GitHub에서 해당 `.html` 파일을 열고 **Raw** → `Ctrl+A` → `Ctrl+C`로 원문 전체를 복사합니다.
3. 페이지 링크용으로 원문의 `SPACEKEY`(모든 링크에 공통)를 실제 스페이스 키로 바꿉니다. 메모장 등에서 `찾아 바꾸기` 한 번이면 됩니다.
4. 페이지 편집 → HTML 매크로 삽입 → 원문을 붙여넣고 저장 → 게시합니다.

각 페이지는 상단 페이지 탭, 본문, 오른쪽 목차(스크롤 시 고정), 하단 이전/다음 링크로 구성됩니다. 화면 폭이 1100px보다 좁으면 오른쪽 목차는 숨겨집니다.

## 3. 문제 해결

| 증상 | 원인·조치 |
|---|---|
| 코드 문자가 그대로 보임 | 일반 편집 화면에 붙여넣은 경우입니다. HTML 매크로 안에 붙여넣으세요. |
| 페이지 링크가 "페이지를 찾을 수 없음" | `SPACEKEY`를 바꾸지 않았거나 페이지 제목이 표와 다릅니다. Confluence가 `/confluence` 같은 하위 경로에 있으면 `/display/` 앞에 그 경로를 붙여 바꾸세요(예: `/confluence/display/키/`). |
| 이미지가 깨짐 | 사내망에서 `raw.githubusercontent.com`이 차단된 경우입니다. 저장소를 사내 GitHub에 미러링한 뒤 원문의 `https://raw.githubusercontent.com/kyuns-96/sanity_log_parser/main/docs/tutorial/assets` 를 사내 Raw 주소로 일괄 치환하거나, `assets/`의 파일을 페이지에 첨부하고 그 첨부 URL로 바꿉니다. |
| 목차가 스크롤을 따라오지 않음 | 사이트 테마가 본문을 별도 스크롤 영역으로 감싼 경우입니다. 목차 링크는 그대로 동작합니다. |

모든 캡처는 합성(Synthetic) 데이터로 녹화했으며 사내 공정명·실제 설계 데이터·비밀값을 포함하지 않습니다.
