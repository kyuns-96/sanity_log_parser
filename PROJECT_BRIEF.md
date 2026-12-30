# Design Atlas 개발 현황

설계 점검과 변화 검토의 반복 공수(MM)를 줄이기 위한 통합 엔지니어링 작업 공간입니다. 공통 프로젝트·블록·버전을 기준으로 **Sanity 로그 검토(+ Circuit/GCA Schematic)**, **Area · Power 추적·비교·AI Triage**, **Timing · STA 분석**, **Floorplan 리뷰 · TOP Planning**, **버전 · 자료 현황**을 하나로 연결합니다. AI가 로그를 분류하고 문제 여부와 근거를 제안하면 담당자가 최종 결정하며, 사용자가 선택한 확정 근거를 다음 판단에 활용합니다.

- **개발 과정:** 로그 수집·저장 → 웹 검토·이력·AI 분류/판정·확정 사례 활용 → Area/Power 계층 비교·NET_VER 자동 추적·AI Triage → Timing/STA·Circuit/Schematic·Floorplan 리뷰·TOP Planning·AI 커맨드·Rust 네이티브 가속 커널(`_floorplan_rs`) 통합.
- **현재 상태:** 5개 핵심 영역(Sanity·Circuit, Area/Power, Timing/STA, Floorplan/TOP, Version Inventory)과 공통 SSO/RBAC·메일/Confluence 추상 Protocol을 공통 코드로 구현했으며, 사내 실제 데이터·모델·SSO·회사 어댑터 연결 및 현장 검증은 별도로 진행·구분합니다.
- **기대 효과:** 로그 정리·면적/전력 변화 추적·타이밍/플로어플랜 검토·반복 근거 검색의 MM을 줄이고 개인의 판단 경험을 팀 지식으로 축적합니다.
- **향후 계획:** 수작업 대비 검토 공수와 AI 판단 정확도를 현장에서 검증해 MM 절감 효과를 확인하고, 회사 어댑터(SSO·parser·메일·Confluence·Floorplan 분류기) 실환경 연동을 완료하며, Sanity AI 완료 알림 등 후속 자동화를 확대합니다.

![AI 로그 분류와 근거 검토 화면](docs/images/sanity-lens-ai-review-demo.png)

*기능 화면 예시(합성 데이터): 유사 로그 분류와 근거 검토.*
