# Floorplan AI Python 계산 샌드박스

Floorplan Review · TOP Planning AI 커맨드는 면적·거리·합계·평균·비율·Util·좌표 산출 같은 숫자 계산을 모델이 암산하지 않도록 서버 샌드박스의 제한 Python으로 실행합니다.

## 동작

1. 모델이 `{"mode":"compute","reply":"...","code":"..."}`를 반환하면 OA 서버(`oa/floorplan/ai_planner.py`)가 코드를 `oa/floorplan/ai_python_sandbox.py`에서 실행합니다. 약한 모델이 ```` ```python ```` 블록이나 `queries:[{"type":"python.run","code":...}]` 형태로 보내도 같은 계산 요청으로 처리합니다.
2. 코드에서는 `context`(context_digest)와 `results`(query_results)를 읽을 수 있고, 최종 값은 `result` 변수 또는 `print()`로 반환합니다.
3. 결과는 `query_results`에 `queryType="python.run"`으로 추가되고 같은 요청 안에서 모델을 다시 호출합니다. 한 계획 요청당 최대 2회(`MAX_COMPUTE_STEPS`)이며, 요청 시작 후 35초가 지나면 새 계산을 시작하지 않습니다.
4. 실행한 계산은 응답의 `computations`로 브라우저에 전달됩니다. AI 커맨드 로그에 코드·결과·오류 카드로 표시되고, 다음 hop의 `query_results`로 이어집니다.

## 보안 경계

- `exec`/`eval`/`compile`을 사용하지 않습니다. `ast`로 파싱한 뒤 허용 문법만 직접 해석합니다.
- `_`로 시작하는 이름·속성·인자는 금지합니다. 속성 접근은 builtin 타입의 허용 메서드와 `math`·`statistics`·`itertools`·`collections`(Counter/defaultdict)·`functools`(reduce) 허용 멤버로 제한합니다. 파일·네트워크·`os`/`sys`·class·generator·`global`·`with`·기타 import는 차단합니다.
- 실행은 매번 격리된 자식 인터프리터(`python -I -S`, 빈 환경변수)에서 합니다. CPU 4초, 메모리 512MB, 파일 쓰기 0, FD 16, 프로세스 생성 금지, 6초 wall timeout, 동시 실행 4개로 제한합니다.
- 코드 6000자, 40만 실행 단계, 호출 깊이 48, 정수 16384bit, 시퀀스 200만 개, 출력 4000자로 제한합니다. 한도 초과는 사용자 `try/except`로 잡을 수 없습니다.

## 운영 설정

- 비활성화: OA 서버 환경변수 `OA_FLOORPLAN_AI_PYTHON_DISABLED=1`. 비활성화하면 프롬프트에서 계산 툴이 빠지고 계산 요청은 실행되지 않습니다.
- 추가 패키지나 DB 변경은 필요 없습니다. Docker 이미지는 기존 `COPY oa/floorplan/`로 모듈을 포함합니다.
- 브라우저의 전체 AI 요청 대기 시간은 계산 turn을 고려해 100초입니다. nginx `/api/floorplan/` 읽기 timeout은 120초입니다.

## 관련 문서

- 전체 Floorplan AI 액션·쿼리 카탈로그 및 신규 기능 Command-First 확장 규칙: [FLOORPLAN_AI_COMMANDS.md](FLOORPLAN_AI_COMMANDS.md)
