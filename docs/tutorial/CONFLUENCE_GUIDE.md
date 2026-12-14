# Design Atlas 사용 가이드 — Confluence 게시 방법

- 개정: 2026-12-14 / 데스크톱 `1920×1080` 기준 / 대상: Confluence Server·Data Center의 `<>` 소스 편집기.
- 페이지마다 Confluence **Storage Format** 파일 1개를 제공합니다. 별도 색상·박스·CSS 없이 Confluence 기본 서식(제목·표·목차 매크로·이미지)만 사용하므로 사이트 테마 그대로 표시됩니다.
- 화면 캡처 83종(GIF·PNG)은 [`assets/`](assets/)에 있고, 페이지 안에서 GitHub Raw 주소(`https://raw.githubusercontent.com/kyuns-96/sanity_log_parser/main/docs/tutorial/assets/...`)로 불러옵니다. 첨부 업로드는 필요하지 않습니다.

## 1. 페이지 목록

| 순서 | Confluence 페이지 제목 (그대로 입력) | `<>` 소스 편집기에 붙여넣을 파일 | 내용 |
|---|---|---|---|
| 부모 | `Design Atlas 사용 가이드` | [00_main.xml](confluence/00_main.xml) | 하위 페이지 목록, SSO 로그인, 권한 신청, 사이드바·테마, 범위 선택·업로드 현황 |
| 하위 1 | `1. 버전 · 자료 현황 및 VWP 업로드 가이드` | [01_versions.xml](confluence/01_versions.xml) | 상태 필터·검색, 버전 행 펼침·CSV 다운로드·정리, VWP 업로드 CLI |
| 하위 2 | `2. Sanity 검토 · AI 판단 및 회로도 가이드` | [02_sanity.xml](confluence/02_sanity.xml) | 수신 대장, AI 분류 → 사람 확정 → 그룹 판정·규칙 예외 → 근거 등록, GCA 회로도 |
| 하위 3 | `3. Area · Power 비교 · 트래킹 가이드` | [03_area_power.xml](confluence/03_area_power.xml) | 기준 프로젝트, Area/Gate Count, 트래킹·리포트, 구조 대응, 계층 비교, AI Triage·메일 |
| 하위 4 | `4. Timing · STA 분석 가이드` | [04_timing.xml](confluence/04_timing.xml) | KPI·Spec, QoR 매트릭스, 위반 엔드포인트 Path Trace·SDC, Stage·ECO 추이 |
| 하위 5 | `5. Floorplan 리뷰 가이드` | [05_floorplan.xml](confluence/05_floorplan.xml) | P&R 기초, 도면·오버레이, 단계 비교, CTS, Macro 편집, 체크리스트·게시, AI 커맨드 |
| 하위 6 | `6. TOP Planning 가이드` | [06_top_planning.xml](confluence/06_top_planning.xml) | 블록 배치·리사이즈, 폴리곤, 버스·WL, 채널 측정, 백지 계획, TOP AI |

## 2. 게시 순서

1. 위 표의 제목으로 부모 페이지와 하위 페이지 6개를 먼저 만듭니다(내용은 비워 둬도 됩니다). 페이지 간 링크는 **제목이 정확히 같아야** 연결됩니다.
2. GitHub에서 해당 `.xml` 파일을 열고 **Raw** 버튼 → `Ctrl+A` → `Ctrl+C`로 원문 전체를 복사합니다(파일 미리보기 화면에서 드래그 복사하지 마세요).
3. Confluence 페이지 편집 → 오른쪽 위 `<>` 소스 편집 → 기존 내용을 모두 지우고 붙여넣기 → **적용** → **게시**.

각 페이지는 본문(왼쪽)과 오른쪽 사이드바 2단 레이아웃이며, 사이드바에는 Confluence 기본 `목차` 매크로와 가이드 페이지 목록이 들어 있습니다. 본문 위·아래에도 페이지 이동 링크가 있습니다.

## 3. 문제 해결

| 증상 | 원인·조치 |
|---|---|
| 붙여넣은 뒤 코드 문자 그대로 보임 | 일반 편집 화면에 붙여넣은 경우입니다. 반드시 `<>` 소스 편집 창에 붙여넣으세요. |
| 소스 편집기에서 오류·저장 실패 | 원문 일부만 복사됐을 가능성이 큽니다. Raw 화면에서 `Ctrl+A`로 전체를 다시 복사하세요. 파일은 `<ac:layout>` 하나로 시작하고 끝나야 합니다. |
| 페이지 링크가 빨간색(없는 페이지) | 하위 페이지 제목이 표와 다릅니다. 제목을 표와 똑같이 바꾸면 자동으로 연결됩니다. |
| 이미지가 깨짐 | 사내망·Confluence에서 `raw.githubusercontent.com` 외부 이미지가 차단된 경우입니다. 저장소를 사내 GitHub에 미러링한 뒤 파일 안의 `https://raw.githubusercontent.com/kyuns-96/sanity_log_parser/main/docs/tutorial/assets` 를 사내 Raw 주소로 일괄 치환하세요. 또는 `assets/`의 파일을 페이지에 첨부하고 `<ri:url ri:value=".../파일명"/>`을 `<ri:attachment ri:filename="파일명"/>`으로 바꿉니다. |

모든 캡처는 합성(Synthetic) 데이터로 녹화했으며 사내 공정명·실제 설계 데이터·비밀값을 포함하지 않습니다.
