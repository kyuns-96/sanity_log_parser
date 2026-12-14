# Design Atlas 사용 가이드 — Confluence 페이지별 게시 안내

- 개정: 2026-12-14 / 데스크톱 `1920×1080` 기준.
- 모든 화면 GIF·PNG 캡처(총 83종)는 [`docs/tutorial/assets/`](assets/)에 수록되어 있으며, HTML 및 Storage XHTML 내부에서 **GitHub Raw 링크(`https://raw.githubusercontent.com/kyuns-96/sanity_log_parser/main/docs/tutorial/assets/...`)로 자동 표시**되도록 연결되어 있습니다(별도 이미지 파일 수동 첨부 불필요).
- 각 페이지는 Confluence 자체 왼쪽 페이지 트리와 겹치지 않도록 **오른쪽 네비게이션 + 양방향 챕터 이동 버튼**을 갖추고 있습니다.

## 1. Confluence 페이지 트리 및 파일 목록 (메인 1 + 기능별 6)

사내 Confluence에서 사용하는 편집 방식에 맞춰 **방식 A(`{html}` 매크로 / 브라우저 단독 열람)** 또는 **방식 B(`<>` 소스 편집기 Storage XHTML)** 중 하나를 골라 페이지별로 `Ctrl+A` → 붙여넣기 하세요.
*(방식 B를 쓸 때 아래 **Confluence 권장 페이지 제목** 그대로 하위 페이지를 만들면 메인 페이지와 각 하위 페이지 사이의 `<ri:page>` 링크가 자동으로 연결됩니다.)*

| 순서 | Confluence 권장 페이지 제목 | 방식 A: `{html}` 매크로 · 단독 HTML | 방식 B: `<>` 소스 편집기 (Storage XHTML) | 포함 내용 |
|---|---|---|---|---|
| **메인(부모)** | `Design Atlas 사용 가이드` | [00_main.html](pages/00_main.html) | [00_main_storage_xhtml.html](pages_storage_xhtml/00_main_storage_xhtml.html) | 기능별 가이드 카드 링크, SSO 로그인, 권한 신청, 공통 사이드바·테마, 기본 범위·업로드 현황 |
| **하위 1** | `1. 버전 · 자료 현황 및 VWP 업로드 가이드` | [01_versions.html](pages/01_versions.html) | [01_versions_storage_xhtml.html](pages_storage_xhtml/01_versions_storage_xhtml.html) | 상태 필터·검색, 버전 행 펼쳐 CSV 다운로드·정리, 업무별 VWP 업로드 CLI |
| **하위 2** | `2. Sanity 검토 · AI 판단 및 회로도 가이드` | [02_sanity.html](pages/02_sanity.html) | [02_sanity_storage_xhtml.html](pages_storage_xhtml/02_sanity_storage_xhtml.html) | 수신 대장, AI 초기 로그 분류 → 사람 확정 → 그룹 판정·규칙 예외 → AI 근거 등록, GCA 회로도·AI 분석 |
| **하위 3** | `3. Area · Power 비교 · 트래킹 가이드` | [03_area_power.html](pages/03_area_power.html) | [03_area_power_storage_xhtml.html](pages_storage_xhtml/03_area_power_storage_xhtml.html) | 기준 프로젝트(`A→B`), Area/Gate Count 전환, 트래킹 현황·리포트, 구조 대응 매핑, Meld 계층 비교, AI Triage·메일 |
| **하위 4** | `4. Timing · STA 분석 가이드` | [04_timing.html](pages/04_timing.html) | [04_timing_storage_xhtml.html](pages_storage_xhtml/04_timing_storage_xhtml.html) | `DATIM1` 5대 KPI·Spec 설정, QoR 시나리오 매트릭스, 위반 엔드포인트 Path Trace·SDC, Stage·ECO 추이 |
| **하위 5** | `5. Floorplan 리뷰 가이드` | [05_floorplan.html](pages/05_floorplan.html) | [05_floorplan_storage_xhtml.html](pages_storage_xhtml/05_floorplan_storage_xhtml.html) | P&R 기초, Sub-block 도면·히트맵·배선/ECO Diff·PT Timing, 단계 비교, CTS, Macro 편집, 체크리스트·Confluence 게시, AI 커맨드·Python 계산 |
| **하위 6** | `6. TOP Planning 가이드` | [06_top_planning.html](pages/06_top_planning.html) | [06_top_planning_storage_xhtml.html](pages_storage_xhtml/06_top_planning_storage_xhtml.html) | TOP 하위 블록 배치·리사이즈, L자 폴리곤 편집, 버스 연결·WL, 채널 측정, 백지 What-if 계획, TOP AI |

## 2. GitHub 이미지 링크 동작 참고

- 모든 이미지는 합성(Synthetic) 검증 데이터로만 녹화(`1920×1080`)되었으며 사내 고유 공정명·실제 설계 데이터·비밀값을 포함하지 않습니다.
- `main` 브랜치 병합 후 사내 PC 브라우저에서 `raw.githubusercontent.com` 외부 이미지 로드가 허용된 환경이면 별도 이미지 업로드 없이 즉시 표시됩니다.
- 만약 사내 방화벽이나 Confluence CSP(`img-src`)가 외부 GitHub 도메인을 차단하는 환경이라면, 저장소를 사내 GitHub Enterprise에 미러링한 뒤 HTML 파일 내 `https://raw.githubusercontent.com/kyuns-96/sanity_log_parser/main/docs/tutorial/assets` 문자열만 사내 Raw URL로 일괄 치환해 동일하게 사용할 수 있습니다.
