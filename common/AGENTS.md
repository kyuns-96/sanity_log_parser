# 공통 코드 보호 범위

[루트 작업 지침](../AGENTS.md)과 [사내 AI 가이드](../INTERNAL_AI_GUIDE.md)를 따른다. 이 디렉터리(`common/{area_power,circuit,floorplan,timing}/` 및 네이티브 커널 `common/floorplan/_floorplan_rs.abi3.so` 포함)는 외부 설계 AI가 관리한다. 사내 AI는 읽기만 가능하며 회사 SDK/형식에 맞추기 위해 공통 타입·검증·DB·설정·전송·판정 계약·바이너리 코덱을 변경하지 않는다. 회사 구현은 자기 서버의 `integration/`에 작성한다. 변경이 필요하거나 오류가 발생하면 비식별 문의와 `WAITING_FOR_EXTERNAL_AI`로 인계한다.
