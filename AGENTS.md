# 사내 연동 AI 작업 지침

프로젝트의 최우선 목표는 **AI의 최초 로그 분류·그룹 판정과 사람의 확정 근거를 DB에 축적해 다음 판단에 활용하는 것**이다. [AI 판단 설계](AI_DECISION_DESIGN.md)를 먼저 읽는다. 이번 연동의 우선 대상은 사내 OA의 OpenAI 호환 AI API이며, 수집·DB·인증·화면의 완료만으로 AI 기능 완료를 보고하지 않는다. 문서의 목표 변경은 미구현 공통 코드의 차단 해제나 내부 AI의 수정 권한 확대를 뜻하지 않는다.

이 저장소를 사내 환경에 이식·연동하는 AI는 작업 전에 [INTERNAL_AI_GUIDE.md](INTERNAL_AI_GUIDE.md)를 전체 읽고 따른다.
사용자가 정한 역할 분리는 **내부 AI = 제한된 회사 연동 구현**, **현재 대화의 외부 설계 AI = 핵심 변경·디버깅·검토**다.
내부 AI가 스스로 설계 담당이라고 선언하거나 문서를 수정해 권한을 넓히지 않는다.

- 수정은 가이드의 파일/메서드 허용 목록에 한정한다. 그 밖의 코드·SQL·UI·기존 테스트·설정 계약은 읽기 전용이다.
- 실제 SSO SDK/계정 조회는 회사 어댑터에 연결하고, `AUTHORIZATION_NOT_IMPLEMENTED` 등 보호 장치를 해제하지 않는다.
- 2026-11-11 사용자 결정의 사내 메일 연동은 [메일 Protocol 계약](oa/MAIL_INTEGRATION.md)을 따른다. OA 담당자는 `oa/integration/corporate_mail.py:create_mail_sender`의 본문·필요 import와 `company_mail/`의 승인 SDK wrapper만 구현한다. 공통 Protocol·worker·SQL·SSO·UI는 수정하지 않으며 새 테스트/fixture/mock/검증 스크립트 파일을 추가하지 않는다.
- item별 report 파서는 [PARSER_INTEGRATION.md](vwp_bridge/PARSER_INTEGRATION.md)의 추상 계약과 허용된 회사 구현/등록 지점만 사용한다. 실제 report는 사내에서 검증하고 외부 설계 AI 문의에는 합성 입력만 전달한다.
- 예상하지 못한 오류·테스트 실패·보호 파일 변경 필요 시 **수정/재시도를 중단하고 외부 설계 AI에게 문의**한다. 자기 어댑터의 오류도 같다.
- 문의는 가이드의 비식별 템플릿을 사용한다. 직접 연결 수단이 없으면 사용자가 현재 외부 설계 AI 대화로 전달하도록 요청한다. 답변 전 상태는 `WAITING_FOR_EXTERNAL_AI`다.
- 비밀값·실제 사내 자료를 공개 저장소/대화에 내보내지 않는다. 다른 작업자의 변경을 덮어쓰거나 되돌리지 않는다.
- 기존 SSO 문서의 운영 구현 순서는 기술적 후속 계획이지 내부 AI에게 공통 코드를 수정할 권한을 주는 지시가 아니다.
- 작업 범위 변경은 사용자의 명시적 결정과 설계 담당의 검토로 관리한다. 이 지침 자체를 내부 AI가 수정하지 않는다.

## 사내 문의 답변 기록

- 사용자가 `question_from_internal/` 등의 사내 문의 Markdown 파일 검토를 요청하면, 외부 설계 AI는 채팅 답변과 함께 **문의한 원본 Markdown 파일에도 답변을 기록**한다.
- 질문 원문과 기존 답변은 보존하고, 날짜·답변 주체·대상 문의를 구분한 답변 절을 추가한다. 결론, 현재 허용 범위, 필요한 후속 확인, 실제 구현·검증 상태를 적으며 제안과 반영 완료를 구분한다.
- 비공개 문의 파일은 기존 Git 제외 정책을 유지하고 강제 추적하거나 사내 원문을 공개 저장소에 올리지 않는다. 답변 기록은 내부 AI의 수정 권한을 넓히거나 미승인 작업을 승인하는 근거가 아니다.

## 검증 규모

- 2026-12-07 사용자 지시: 사내 데스크톱 전용 시스템이므로 **모바일 동작은 검증하지 않는다**. 모바일 viewport·기기 에뮬레이션·모바일 브라우저 케이스를 실행하지 않고, 모바일 지원/개선을 작업 범위에 추가하지 않는다. UI·레이아웃 확인이 필요한 변경은 데스크톱 **`1920×1080` 단일 해상도**로만 검증하며 그 밖의 추가 해상도 검사는 실행하지 않는다.

- 사내 OA·VWP-bridge·VWP 담당자는 [역할별 테스트](TESTING.md)의 `run_tests.py --role oa|vwp-bridge|vwp`로 자기 공개 계약과 자기 company 테스트만 확인한다. DB 확인이 필요한 OA·VWP-bridge는 독립 mock의 같은 `--role`을 별도로 사용한다. 사내 담당자가 매번 통합 quick/regression/full을 반복할 필요는 없다. 역할 성공을 통합/운영 완료로 보고하지 않으며 기존 파일 보안 검사·회사 수정 허용 범위·오류 시 중단 규칙은 유지한다.
- 외부 설계 AI는 먼저 변경과 직접 관련된 가장 좁은 전용 검사를 실행한다. 관련 없는 경로의 기본 `quick`이나 넓은 회귀·전수 검사를 자동으로 덧붙이지 않는다. 변경이 quick 범위에도 영향을 주면 전용 검사와 quick을 `--include`로 합쳐 같은 테스트 ID를 한 번만 실행하고 DB 준비·병렬 실행·종료도 한 검증 배치에서 처리한다. 실제 DB가 필요한 경우 독립 mock의 준비·종료도 포함해 검증한다.

- 개발 실행은 요청된 최소 범위에 집중한다. 불필요한 신규 검증·재시도·환경 설정·추상화를 추가하지 않되 정확성·보안·데이터·불변식에 필수인 검사는 유지한다. 최종 통합 작업 트리가 준비된 뒤 검사·발행하고, 기존에 통과한 변경 없는 경로는 반복하지 않는다. 실패를 고친 경우 실패한 경로를 재실행하고, 코드 변경은 영향받는 범위만 다시 확인한다.
- 기존 관련 테스트를 먼저 사용한다. 테스트 메서드·케이스·파라미터 행·하위 테스트·fixture·mock·harness·검증 스크립트의 신규 추가는 사용자의 명시적 요청/승인 없이는 금지한다. 빠진 경계가 보인다는 이유만으로 추가하지 않으며, 승인된 경우에도 관련 소비자 동작에 필요한 최소 경계만 보완한다. 일회성 검증 스크립트는 저장소에 커밋하지 않고 세션 `scratch/`에만 둔다. DB 준비·종료가 필요한 검사는 한 검증 배치로 묶는다. 브라우저 검증이 필요한 데스크톱 UI·레이아웃 변경은 `1920×1080` 단일 해상도에서 한 번만 확인하며, 스타일·레이아웃·상호작용 변경이 없는 순수 로직/데이터 수정에는 불필요한 브라우저 실행을 덧붙이지 않는다. 모바일은 검증하지 않는다.
- 프론트엔드(`oa/dashboard`) 중간 타입 확인은 `npx tsc --noEmit`을 우선 사용하고, 프로덕션 번들 확인은 `npx vite build --logLevel warn`으로 불필요한 번들 진행 로그 유입을 억제한다. 제출 파일 보안 검사(`python3 -m unittest tests.test_submission_files`) 통과를 위해 `pass<Word> = ...` 형태의 변수/식별자나 실제 사내 파운드리·PDK 고유 명칭을 코드·주석·문서에 사용하지 않는다.
- 문구/소스 텍스트, 우연한 구현 세부·기본값, 단순 전달·mock echo·동어반복, 단순히 예외가 안 남·비어 있지 않음·길이가 늘어남만 확인하는 테스트, 같은 경로의 중복 행·복사 검사는 추가하지 않는다. 변경 경로에 있는 낡은 문구/echo 검사도 새 테스트로 고정하지 말고 제거한다. wrapper·매개변수화·별칭으로 테스트 증가를 숨기지 말고, 통과를 위해 유효한 기대값을 약화/삭제하거나 skip을 추가하지 않는다. 이 지침은 기존 테스트 전체 정리를 지시하지 않는다.
- 작업자는 구현·필요한 증거·문서를 한 배치로 완성하고, 설계 담당은 반복 보고/승인 왕복 대신 한 번의 집중 검토를 한다. 검토와 증거·문서를 마친 뒤 한 배치로 발행하고, 요청된 배치 끝에서 최종 서버 반영과 인계를 한 번만 수행한다. 중간 검증 기록 편집만으로 다시 발행하지 않는다. 시간 약속이나 측정하지 않은 경과 시간을 제시하지 않는다.

- 2026-11-03 사용자 결정에 따라 브라우저·컨테이너·독립 DB 검사를 포함한 저장소 전체 검사 100개 이내는 **상한이지 목표가 아니다**. 개수를 채우거나 늘리려 테스트를 추가하지 않는다. 같은 경계의 기존 중복은 필요한 변경 범위에서만 통합하고, 실패를 숨기는 선택 제외·skip이나 옛 검사를 대량 호출하는 wrapper로 개수만 줄이지 않는다.
- `run_tests.py`와 `db/tests/run_mock.py`의 기본은 `quick`이다. 백엔드 quick 60개, regression 65개, full 78개(`test_area_power_ppa` 7개·`test_circuit_schematic` 5개 포함)를 구분한다. `full`에는 포털 전체 66단계가 포함되며 브라우저·컨테이너 실행은 별도다. 특정 migration/포털 변경은 `tests.test_shared_source_migration`의 전체 단계 검증을 우선한다.
- 사용자가 케이스 추가를 명시 승인한 경우에만 그 테스트를 quick에 넣을지 결정하고, 전체 연동 모듈의 반복 DB 준비·전체 흐름 비용을 확인해 필요한 대표 테스트만 명시적으로 선택한다. 무거운 전체 흐름은 regression/full에 보존하고 해당 계약 변경 시 `--include`로 선택한다. 변경 부분 전용 테스트를 quick과 합쳐 실행했다면 같은 검사를 별도 명령으로 반복하지 않는다. quick 시간을 줄이려고 테스트의 입력·기대값·실패 조건을 바꾸지 않는다. `--include`는 외부 설계 AI 통합 검사용이며 사내 담당자의 `--role` 범위를 확장하지 않는다.
- 선택 프로필과 실제 실행 건수를 보고한다. `quick` 성공을 전수 통과로 표시하거나 기존 실패·입력·기대값·권한 검사를 없애서 통과시키지 않는다. 내부 AI의 기존 수정 허용 범위와 오류 시 중단 규칙은 그대로다.

## 외부 설계 AI의 Git 발행 및 Worktree 운영

- **격리 Worktree 기본 원칙 (병렬 작업 충돌 방지):** 루트 체크아웃(`/home/akaahtm221/workspace/design_atlas`)은 깨끗한 `main` 기준점으로 유지한다. 작업 시작 시 `git fetch origin main` 후 최신 `origin/main`에서 전용 feature 브랜치와 외부 격리 worktree(`/home/akaahtm221/workspace/design_atlas_wt_<작업명>`)를 생성해 작업한다. 저장소 내부 하위 경로(`.claude/worktrees/` 등)에는 중첩 worktree를 만들지 않는다.
- **프론트엔드 의존성 재사용:** worktree에서 `oa/dashboard` 타입 검사·빌드가 필요할 때는 `npm install`을 새로 실행하지 않고 루트 `oa/dashboard/node_modules/*`(`.vite*` 캐시 제외)를 심볼릭 링크해 즉시 사용한다. 루트에 없는 패키지가 `package-lock.json`에 추가된 경우에는 그 패키지만 worktree에 따로 두고, 병합 후 루트에서 `npm ci`를 실행한다.
- **별도 worktree 발행 및 PR 정책 (기본):** 검증을 마친 변경은 해당 전용 feature 브랜치에 commit·push한 뒤 `gh pr create --base main`으로 PR을 생성하고 사용자 확인을 기다린다. **사용자의 명시적 승인 전에는 `main`에 직접 병합하거나 push하지 않는다.** 이 구분은 코드와 지침 변경 모두에 적용하며, 이미 발행한 커밋은 별도 지시 없이 되돌리지 않는다.
- **기본 프로젝트 루트 checkout (사용자가 명시한 경우):** 사용자가 루트 직접 작업 또는 즉시 `main` 반영을 지정한 경우에만 완료·검증된 통상 규모 변경을 별도 확인 없이 commit·push하고 `main`에 병합·push할 수 있다.
- **PR 병합 직후 브랜치 즉시 삭제 (브랜치 누적 방지):** 로컬 `git merge --no-ff` 후 `git push origin main`으로 PR을 병합하면 GitHub의 `delete_branch_on_merge`가 리모트 feature 브랜치를 자동 삭제하지 않으므로, `main` push 직후 **반드시 `git push origin --delete <head_branch>`**를 실행하고 대응하는 클린 worktree·로컬 브랜치를 함께 정리한다(`gh pr merge --delete-branch` 사용 시에도 로컬 브랜치·worktree 정리 포함). `main`과 GitHub Pages 배포 브랜치(`gh-pages`)는 절대 삭제하지 않는다.
- **새 작업 시작 시 병합 완료 Worktree 자동 청소 (GC):** 새 대화로 전환해도 이전 완료 worktree·브랜치가 고아로 쌓이지 않도록, 새 worktree를 생성할 때마다(`git fetch --prune origin` 직후) 기존 `design_atlas_wt_*` 중 **① `HEAD`가 `origin/main`에 이미 병합됨(`git merge-base --is-ancestor <HEAD> origin/main`) 또는 해당 브랜치 PR이 Squash/Rebase 포함 `MERGED` 상태(`gh pr list --state merged --head <branch>`) ② `HEAD != origin/main`이거나 생성 후 1시간 이상 경과(다른 병렬 에이전트가 막 생성해 아직 커밋 전인 새 worktree 보호) ③ `git status --porcelain`이 완전히 비어 있음(단, 루트 재사용용 심볼릭 링크 `oa/dashboard/node_modules` 단독 미추적은 링크만 해제 후 클린 취급)** 조건을 모두 만족하는 과거 완료 worktree와 해당 로컬·리모트 병합 브랜치를 `git worktree remove` · `git branch -D` · `git push origin --delete <branch>`(리모트 잔존 시) · `git worktree prune`으로 함께 자동 정리한다. 미병합 커밋이나 수정 중인 파일이 있는 worktree는 절대 삭제하지 않는다.
- 대규모 구조 변경·저장소 전반 재작성·파괴적 DB/데이터 migration·병합 충돌은 무작정 병합하지 않고 별도 검토한다. 이를 작은 업데이트마다 확인을 묻는 규칙으로 확대하지 않는다. 검증을 꾸미거나 미검증 변경을 발행하지 않으며 `force push`하지 않는다. 사용자 WIP·비공개 파일·다른 작업자의 변경은 보존한다.
- 이는 외부 설계 AI의 Git 발행 정책이며 사내 AI의 코드 수정·발행·배포·DB 실행 권한을 넓히거나 회사 배포를 승인하지 않는다. 기존 비밀 보호·허용 경로·오류 시 중단 규칙은 그대로다.

## 사내 AI 담당자별 인계문 작성

- 사용자 요청으로 사내 AI 인계문에는 **직전 실제 push의 전체 Git SHA와 현재 실제 push의 전체 Git SHA**를 반드시 함께 포함한다. 브랜치명이나 현재 SHA만 적지 않는다. 실제 두 SHA의 diff를 확인하고 미커밋·미발행 변경을 해당 범위에 포함된 변경처럼 표시하지 않는다. 사내 실제 배포 SHA가 다르면 별도로 구분한다.
- 각 담당자에게 **공통 지시까지 포함된 독립 파일**을 제공한다. 공통 문서를 따로 복사해야 이해할 수 있는 형태로 전달하지 않는다. 단, 최신 사용자가 한 개의 통합 인계문 등 다른 전달 형식을 명시하면 그 요청을 따른다. 기본 역할별 인계 지침은 사용자가 달리 요청하지 않은 경우에 유지한다.
- **모든 전달사항은 각 파일 전체 3,000자 미만**으로 작성한다. 제목·공백·줄바꿈·이전/현재 전체 SHA·공통 주의까지 포함해 길이를 확인하고, 필수 SHA·담당 조치·중단 조건은 유지한 채 중복 설명을 줄인다.
- 저장 위치는 저장소 루트의 `artifacts/internal-handoff/`다. 역할별 `vwp/`, `vwp_bridge/`, `oa/` 하위에 **동일한 업데이트 번호**의 `NNN_작업명.md` 파일을 작성한다. 첫 번호는 `001`, 다음은 `002`처럼 증가시킨다. `vwp_bridge`는 중앙 VWP 서버, `oa`는 OA 서버 담당이다.
- **2026-12-17 사용자 결정 (조치 없는 담당자 미작성 · 30개 단위 `old/` 아카이브):**
  - **조치 없는(`반영 불필요`) 담당자의 신규 `.md` 파일은 작성하지 않는다.** 이전 push 대비 실제 반영이 필요한 담당자 폴더에만 `NNN_작업명.md`를 생성하고, 조치 없는 담당자는 `LATEST.md`와 채팅 보고에서 `조치 없음 (신규 인계문 미작성)`과 해당 담당자의 **마지막 반영 필요 파일** 링크를 함께 표기한다.
  - 과거 인계 기록은 삭제하지 않고 **30개 번호 단위(`old/{oa,vwp_bridge,vwp}/001-030` … `361-390`)로 아카이브**한다. 각 담당자 활성 폴더(`oa/`, `vwp_bridge/`, `vwp/`)에는 혼란 방지를 위해 해당 담당자의 **마지막 반영 필요 파일**을 남기고, 이전 파일은 30개 구간 폴더로 정리한다(아카이브된 과거 인계문을 참조하는 상대 링크도 함께 갱신).
- 루트의 **`LATEST.md`를 최신 인계의 단일 진입점**으로 유지한다. 최신 업데이트 번호·작성일·이전/현재 push SHA·push/미발행 상태·세 담당자 상태(반영 필요 담당자는 신규 `NNN` 링크, 조치 없음 담당자는 마지막 반영 필요 파일 링크)를 기록한다. 다음 코드 업데이트 때 번호를 증가시키고 반영이 필요한 역할 파일과 `LATEST.md`를 함께 갱신한다. 같은 push의 인계문 보정만으로 번호를 늘리거나 새 push처럼 표시하지 않는다.
- 2026-11-11 사용자 요청에 따라 기존 혼재된 인계 Markdown은 삭제하고 번호 `001`부터 다시 시작한다. 이 삭제 범위는 `artifacts/internal-handoff/` 내부에 한정하며 프로젝트 문서는 삭제하지 않는다. 이후 번호가 있는 인계 기록은 보존하고 해당 경로의 Git 제외 정책을 유지한다.
- 각 역할 파일은 **이전 push 대비 변경 때문에 필요한 조치**를 중심으로 작성한다. 변경 파일/영향 → 필수·조건부 조치 → 설정·명령 전환 → 필요한 검증과 미검증을 구분한다. 이미 전달한 전체 구축·SSO·DB·수집·AI 연동 과제를 신규 작업처럼 반복하거나 불필요한 검사를 지시하지 않는다. 공통 주의·허용 범위·중단 조건은 각 파일에 포함하며 회사 AI의 코드 수정·배포·DB 실행 권한을 넓히지 않는다.
- 2026-12-14 사용자 지시(2026-12-17 갱신): 인계문 작성 결과를 채팅으로 보고할 때는 `LATEST.md`와 세 서버 담당(`OA 서버 담당` · `VWP-bridge 담당` · `VWP 추출기 담당`)을 **개별 줄에 실제 파일명(`basename`) 기준의 클릭 가능한 `file://` 링크**로 제시하고, 반영이 필요한 담당자는 신규 파일 글자 수와 반영 내용을(예: `(2,467자 · 반영 필요: 백엔드 재기동 + FE 재빌드)`), 조치 없는 담당자는 `반영 불필요: 조치 없음 · 신규 인계문 미작성`과 마지막 반영 필요 파일 링크를 함께 표기한다.

## 화면 언어 (KR / EN) 의무 규칙

- **2026-12-30 사용자 결정:** 대시보드(`oa/dashboard`)의 화면 문구는 일반적인 `i18next` + `react-i18next` 방식으로 관리한다. 화면에 보이는 문구를 추가·변경할 때는 `t()`로 감싸고 **영어를 `src/locales/en/`의 기능별 JSON에 같은 변경으로 추가**한다. 한국어 원문이 키다.
- 컴포넌트 렌더링은 `useTranslation()`의 `t`, 그 밖의 함수·effect·callback은 `i18n.t`, 모듈 최상위 라벨은 getter, 서버·AI가 보낸 문구는 `dataText`를 쓴다. 문구를 만드는 `useMemo`에는 `t`를 의존성으로 넣는다. 세부 규칙은 [화면 언어 안내](oa/dashboard/README.md#화면-언어-kr--en)를 따른다.
- 번역된 문구를 비교·검색·저장·전송 값으로 쓰지 않는다. DB·API·AI 명령 원문은 한국어 그대로 유지한다.
- 서버가 새 화면 문구를 보내거나 AI 카탈로그에 새 `hint`를 넣으면 `src/locales/en/data.json`에 영어를 추가한다.
- `npx vite build --logLevel warn`의 `missing-english` 경고가 없어야 발행한다. 빌드 시 소스 자동 변환이나 DOM 감시 방식은 다시 도입하지 않는다.
- 이 지침은 사내 AI의 UI·공통 코드 수정 권한을 넓히지 않는다.

## Floorplan AI 커맨드 의무 규칙 (Command-First)

- 2026-12-07 사용자 결정: Floorplan 리뷰 페이지(`/?page=floorplan`)와 TOP Planning 워크스페이스에 **신규 UI 기능(버튼·토글·필터·오버레이·편집기·조회·저장 등)을 추가하거나 기존 기능을 변경할 때는 반드시 AI 커맨드 지원과 AI 인지 경로를 함께 구현**한다. 커맨드 없는 UI 단독 추가는 금지한다.
- 모든 신규/변경 Floorplan 기능은 [Floorplan AI 커맨드 규격](docs/floorplan/FLOORPLAN_AI_COMMANDS.md)의 4단계 체크리스트를 빠짐없이 완료한 뒤 발행한다:
  1. 단일 메타데이터 카탈로그(`oa/dashboard/src/features/floorplan/command/aiCommandCatalog.json` 및 동일 내용의 `oa/floorplan/planner/ai_command_catalog.json`)에 액션/쿼리 ID·위험 등급(Tier 0/1/2)·한국어 스트리밍 `hint` 라벨을 등록하고, `command/schemaTypes.ts`·`validateAction*.ts`·`validateQueryAndEnvelope.ts`(또는 `topCommandSchema.ts`)에 타입·검증기·`describeActionShort`를 추가.
  2. `command/*`(`engineTypesAndMatchers.ts`, `actionExecutor*.ts`, `queryRunner*.ts`, `undoSnapshot.ts`, `capabilityGuards.ts`, `contextDigest.ts` — 배럴 진입점 `floorplanCommandEngine.ts`, TOP은 `topCommandEngine.ts`) 및 `CanvasHandle`/`FloorplanCommandHost`: 결정적 실행기, Undo 스냅샷, 팩/권한 가드(`guardPlanCapabilities`), `buildFloorplanContextDigest` 연결.
  3. `oa/floorplan/planner/*`(`catalog.py`, `weak_normalizer.py`, `sanitize_review.py`, `sanitize_action_view.py`, `sanitize_action_edit.py`, `sanitize_guards.py`, `prompts.py` — 파사드 `oa/floorplan/ai_planner.py`): 타입별 sanitizer·약한 LLM 별칭·컴팩트 프롬프트 섹션·의도 매칭 정규식·서버 capability 가드를 TS 스키마와 100% 동기화(`ALLOWED_*` 집합과 `aiCommandStream.ts`의 `HINT_LABELS`는 JSON 카탈로그에서 자동 로드됨).
  4. `docs/floorplan/FLOORPLAN_AI_COMMANDS.md` 카탈로그 갱신 및 JSON 카탈로그/TS/Python 패리티 검증 통과.
- 보안 경계는 예외 없이 유지한다: DB 영구 저장·삭제는 반드시 Tier 2(사용자 확인 + `canWrite`)로 제한하고, Confluence PAT 등록·실제 페이지 발행은 자동화하지 않으며(`confluence.open` 대화상자 열기만 허용), 원본 DEF/LEF·비밀값을 AI 컨텍스트에 노출하지 않는다. 이 지침은 사내 AI의 공통 코드 수정 권한을 넓히지 않는다.

## Rust 네이티브 커널 우선 작성 규칙 (Compute/Codec Rust-First)

- **2026-12-22 사용자 결정:** 대용량 연산·파싱·바이너리 코덱·그래프/공간 탐색 경로를 신규 작성하거나 기존 핫패스를 대폭 개편할 때는 순수 Python 루프 대신 **`rust/floorplan_rs/`(`_floorplan_rs` PyO3 + Rayon 네이티브 확장)에 Rust 커널로 우선 구현**한다.
- **Rust 우선 구현 대상:**
  1. **대용량 EDA·리포트·로그 파서/스캐너:** DEF/LEF/Liberty/Verilog/SDC/SCANCHAINS, STA `report_timing`/QoR, EDA CTS·Congestion dump, 대형 Area/Power CSV, Sanity 대량 로그 스캔·정규화.
  2. **바이너리 팩 코덱·압축·델타·해시:** `DAFP*`·`DATIM*`·`DAAP*`·`DASAN*`·`DAFPDLT1` 인코더/디코더, CDC 청킹, `static-libz`/LZMA 압축, 일괄 해시·레코드 ID 파생.
  3. **그래프·공간·래스터·검색/디프 커널:** 회로 Cone 슬라이싱/상수 전파/Flyline BFS, CTS 클록 트리 BFS·집계, Scan MST/OCC 클러스터링, 공간 히트테스트·래스터화·소프트웨어 PNG 렌더링, 대용량 셀/넷 검색 및 ECO Overlay/Diff.
- **현행 Python / TypeScript 유지 대상 (전면 재작성 비대상):**
  - OA FastAPI 라우터·인증/권한·DB 트랜잭션·LLM 오케스트레이션·AI Python AST 샌드박스(`oa/floorplan/ai_python_sandbox.py`), 사내 Python SDK/어댑터(`oa/integration/`, `vwp/integration/`, `vwp_bridge/integration/`), 프론트엔드 React/TypeScript UI(`oa/dashboard/`)는 현행 생태계를 유지한다. Python 층은 계약 검증·오케스트레이션·권한/DB 경계 및 폴백 래퍼 역할에 집중한다.
  - 브라우저 측 고부하 바이너리 디코딩·공간/라우팅 계산이 실측 병목일 때는 React UI를 유지한 채 순수 Rust 코어 분리 후 선택적 WASM 도입을 별도 검토한다.
- **빌드·호환성·패리티·권한 경계:**
  - `rust/floorplan_rs/` 변경 시 [rust/floorplan_rs/README.md](rust/floorplan_rs/README.md) 절차에 따라 **`manylinux_2_28` (`GLIBC <= 2.28`) · `abi3-py39` · static `zlib`** 조건으로 `common/floorplan/_floorplan_rs.abi3.so`를 재빌드하고 `objdump -T`로 `GLIBC` 상한을 검증한다.
  - Python 폴백과 공존하는 커널은 바이너리/출력 계약과 **bit-exact 또는 동등 의미 패리티**를 유지하며, 보안 경계(원본 DEF/LEF·비밀값 비반출 및 `tests.test_submission_files` 통과)를 지킨다.
  - 이 지침은 외부 설계 AI의 공통 커널 작성 규칙이며, **사내 내부 AI에게 `rust/`·`common/`·`.abi3.so` 수정이나 사내 Rust 빌드 권한을 부여하지 않는다.**

## 주요 코드 구조 및 토큰 절약 탐색 규칙

- **역할별 핵심 경로 (새 대화 빠른 진입용):**
  - `rust/`: `rust/floorplan_rs/src/`(`lib.rs` PyO3 모듈 진입점, `def_components/`·`lef_parse.rs`·`nets_parse.rs`·`net_encode.rs`·`net_overlay.rs`·`net_query/`·`netlist_extract.rs`·`netlist_graph/`·`netlist_overlay.rs`·`cone_rs/`·`verilog_rs.rs`·`sdc_rs.rs`·`cell_pack_rs.rs`·`std_util_rs.rs`·`cts/`·`scan_rs.rs`·`mbist_scan.rs`·`routing_rs.rs`·`pack_encoders.rs`·`cas_delta.rs`·`auto_place_*.rs`·`macro_place_rs.rs`·`macro_dataflow.rs`·`placement_anchors.rs`·`b2b_bay_place_rs.rs`·`top_partition_rs.rs`·`fp_png_render_rs.rs`·`timing_rs.rs`·`area_power_rs.rs`·`dasan_rs/`·`sanity_rs.rs`·`util/` → `common/floorplan/_floorplan_rs.abi3.so`)
  - `common/`: `common/design_steps.py`(PnR·ECO 단계 정규화·정렬), `common/floorplan/`(`lef_parser.py`, `def_lef_parser.py`, `cts_*.py`, `pin_pack.py`, `net_route_pack.py`, `pack_registry.py`, `cas_delta*.py`, `auto_placement_pack.py`, `visio_*.py` 등 파서·바이너리 팩), `common/area_power/`, `common/circuit/`, `common/timing/`
  - `vwp/` · `vwp_bridge/`: `bin/{sanity,area-power,timing}`, `vwp/{floorplan,timing,circuit,area_power}/cli.py`, `vwp_bridge/area_power/`(`app.py`, `floorplan_*.py`, `circuit_ingest.py`, `cas_pack_ingest.py`, `auto_placement_ingest.py`, `ingest.py`, `worker.py`)
  - `oa/` (백엔드): `oa/area_power/`, `oa/timing/`, `oa/circuit/`, `oa/floorplan/`(`service.py`, `workspace_service.py`, `artifact_service.py`, `auto_placement_*.py`, `golden_vlm_engine.py`, `planner/`[`ai_command_catalog.json`, `catalog.py`, `prompts.py`, `lenient_json.py`, `weak_normalizer.py`, `sanitize_review.py`, `sanitize_action_view.py`, `sanitize_action_edit.py`, `sanitize_guards.py`, `runtime.py` — 파사드 `ai_planner.py`], `ai_python_sandbox.py`)
  - `oa/dashboard/src/lib/i18n.ts`·`dataText.ts`, `oa/dashboard/src/locales/en/*.json`, `oa/dashboard/missingEnglish.ts` (화면 언어 설정·데이터 문구·영어 사전·빌드 검사)
  - `oa/dashboard/src/features/` (프론트엔드): `atlas/`(`AtlasShell.tsx`, `atlasContext.tsx`, `VersionInventoryPage.tsx`), `area-power/`(면적·전력 비교·다중 버전·트래킹), `timing/`(MCMM STA 분석), `workspace/`(로그 검토·AI 근거·`schematic/`), `access/`·`ai/`·`auth/`·`review/`, `floorplan/`(`FloorplanReviewPage.tsx`, `page/*`[`FloorplanTopbar.tsx`, `FloorplanWorkspaceGridView.tsx`, `FloorplanReviewDialogs.tsx`, `useFloorplanPackLoaders.ts`, `useChecklistViewsController.ts`, `useViewerPresetsAndReuse.ts`, `useSplitWorkspaceController.ts`, `useFloorplanCommandHost.ts`], `FloorplanCanvas.tsx`, `canvas/*`[`FloorplanCanvasHeader.tsx`, `FloorplanSvgWorld.tsx`, `FloorplanStageOverlays.tsx`, `FloorplanCanvasFooter.tsx`, `useFloorplanImperativeHandle.ts`, `useFloorplanNetRoutesGl.ts`, `useFloorplanPackGlRenderers.ts`, `useFloorplanPointerDrag.ts`, `useFloorplanSandboxTransforms.ts`, `useFloorplanCellHover.ts`], `command/*`[`aiCommandCatalog.json`, `schema*.ts`, `validate*.ts`, `actionExecutor*.ts`, `queryRunner*.ts`, `contextDigest.ts`, `localInterpreter.ts`], `top/*`, `FloorplanInspector.tsx`, `FloorplanSplitPane.tsx`, `TopFloorplan*.tsx`, `designSteps.ts`)
- **모듈 우선·좁은 구간 탐색 원칙:** 먼저 해당 하위 모듈(`planner/*`, `command/*`, `canvas/*`, `page/*`)을 직접 열고, `FloorplanCanvas.tsx`·`FloorplanReviewPage.tsx`·`cts_extractor.py`·`net_route_pack.py` 등 대형 파일은 `rg -n`으로 정확한 심볼·줄 번호를 먼저 찾은 뒤 필요한 구간(`StartLine`~`EndLine`)만 좁게 읽는다.
