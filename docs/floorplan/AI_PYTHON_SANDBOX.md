# Floorplan AI Python 계산 샌드박스

Floorplan Review · TOP Planning AI 커맨드는 면적·거리·합계·평균·비율·Util·좌표 산출 같은 숫자 계산을 모델이 암산하지 않도록 서버 샌드박스의 제한 Python으로 실행합니다.

## 동작

1. 모델이 `{"mode":"compute","reply":"...","code":"..."}`를 반환하면 OA 서버(`oa/floorplan/planner/runtime.py` · `oa/floorplan/planner/catalog.py`, 호환 파사드 `oa/floorplan/ai_planner.py`)가 코드를 `oa/floorplan/ai_python_sandbox.py`에서 실행합니다. 약한 모델이 ```` ```python ```` 펜스 블록이나 `queries`/`actions`/`tool_calls`의 `{"type":"python.run","code":...}` 형태로 보내도 같은 계산 요청으로 처리합니다.
2. 코드에서는 `context`(`context_digest`)와 `results`(`query_results` 및 이전 계산 결과)를 읽을 수 있습니다. 최종 값은 `result` 변수, `print()` 출력, 또는 **마지막 표현식(last-expression) 평가 값 자동 반환**으로 전달됩니다(단독 `print()` 호출은 마지막 표현식 반환 대상에서 제외).
3. 결과는 `query_results`에 `queryType="python.run"`으로 추가되고 같은 요청 안에서 모델을 다시 호출합니다. 한 계획 요청당 최대 **3회(`MAX_COMPUTE_STEPS = 3`)**이며, 요청 시작 후 **22.0초(`COMPUTE_START_BUDGET_S = 22.0`)**가 지나면 새 계산을 시작하지 않습니다. 각 계산 항목의 `result`/`stdout` 직렬화 전달 길이는 **`MAX_COMPUTE_RESULT_CHARS = 16_000`**자로 제한됩니다.
4. 실행한 계산은 응답의 `computations`로 브라우저에 전달됩니다. AI 커맨드 로그에 코드·결과·오류 카드로 표시되고, 다음 hop의 `query_results`로 이어집니다.

## 보안 경계

- `exec`/`eval`/`compile`을 사용하지 않습니다. `ast`로 파싱한 뒤 허용 문법만 트리 워킹 인터프리터로 직접 해석합니다.
- `_`로 시작하는 이름·속성·함수명·매개변수·키워드 인자·import 별칭은 금지합니다(단독 `_` 제외). 속성 대입·삭제도 금지합니다.
- 속성 접근은 정확히 일치하는 builtin 타입의 허용 메서드/데이터 속성과 허용 모듈 프록시(`math`·`statistics`·`itertools`·`collections`[`Counter`/`defaultdict`]·`functools`[`reduce`])의 허용 멤버로 제한합니다(`math.factorial` 인자 상한 `5000`).
- 문법 허용·차단 세부:
  - `ast.GeneratorExp`(제너레이터 표현식, 내부 컴프리헨션으로 평가)은 허용하되 `yield`/제너레이터 함수·`class`·`global`/`nonlocal`·`with`·`async`/`await`·그 외 `import`는 차단합니다.
  - `str.format` 메서드는 허용 메서드에서 제외되나, f-string(`ast.JoinedStr`/`ast.FormattedValue`)과 내장 `format()`은 허용합니다.
  - `bytes` 리터럴, 함수 데코레이터, 예외 타입을 지정하지 않은 bare `except:`는 정적 검증에서 차단합니다.
- 실행은 매번 격리된 자식 인터프리터(`python -I -S -B -X utf8`, 빈 `env={}`, POSIX `cwd="/"`, `close_fds=True`)에서 수행합니다.
  - 자원 제한: `RLIMIT_CPU` 4초(soft 4 / hard 5), `RLIMIT_AS` 512 MiB, `RLIMIT_FSIZE=(0, 0)`, `RLIMIT_NOFILE=(16, 16)`, `RLIMIT_NPROC=(0, 0)`, `RLIMIT_CORE=(0, 0)`, wall timeout 6.0초(`CHILD_WALL_TIMEOUT_S`), 동시 실행 최대 4개(`MAX_CONCURRENT_SANDBOXES`, 세마포어 대기 상한 `8.0`초).
- 입출력·실행·결과 직렬화 한도:
  - 코드 `6,000`자(`MAX_CODE_CHARS`), 입력 JSON `512 KiB`(`MAX_INPUT_BYTES = 512 * 1024`), 실행 단계 `400,000`(`MAX_STEPS`), 호출 깊이 `48`(`MAX_CALL_DEPTH`), 정수 `16,384`bit(`MAX_INT_BITS`), 시퀀스 `2,000,000`개(`MAX_SEQ_LEN`), stdout `4,000`자(`MAX_STDOUT_CHARS`).
  - 결과 JSON 직렬화(`_to_jsonable`): 컬렉션당 `MAX_RESULT_ITEMS = 200`, 문자열 `MAX_RESULT_STR = 2000`자, 전체 노드 예산 `MAX_RESULT_NODES = 3000`, 중첩 깊이 상한 `6`(`depth >= 6`이면 `repr()[:200]`).
  - 한도 초과(`_Abort`)는 `BaseException` 계열이므로 사용자 `try/except Exception`으로 잡을 수 없습니다.

## 운영 설정

- 비활성화: OA 서버 환경변수 `OA_FLOORPLAN_AI_PYTHON_DISABLED`에 `1`, `true`, `yes`, `on` 중 하나(대소문자 무시)를 설정합니다. 비활성화하면 프롬프트에서 계산 툴이 빠지고 계산 요청은 실행되지 않습니다.
- 추가 패키지나 DB 변경은 필요 없습니다. Docker 이미지는 기존 `COPY oa/floorplan/`로 모듈을 포함합니다.
- 브라우저의 전체 AI 요청 대기 시간은 계산 turn을 고려해 100초입니다. nginx `/api/floorplan/` 읽기 timeout은 120초입니다.

## 관련 문서

- 전체 Floorplan AI 액션·쿼리 카탈로그 및 신규 기능 Command-First 확장 규칙: [FLOORPLAN_AI_COMMANDS.md](FLOORPLAN_AI_COMMANDS.md)
