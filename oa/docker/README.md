# OA Docker 실행

Nginx와 Python 서버를 함께 실행하는 다단계 컨테이너 구성이다. 기본 배치는 `oa/docker/`이며, 독립 배포 저장소에서는 이 폴더를 루트 `docker/`로 옮길 수 있다. 두 배치는 아래의 명시적 경로 설정으로 구분한다. 이 저장소의 별도 루트 Docker 구성과 혼합하지 않는다.

현재 저장소에서는 다음 명령을 사용한다.

```bash
cp oa/docker/.env.example oa/docker/.env
docker compose --env-file oa/docker/.env -f oa/docker/compose.yaml config --quiet
docker compose --env-file oa/docker/.env -f oa/docker/compose.yaml build oa
```

기본 build context는 저장소 루트이며 Dockerfile과 bootstrap 경로는 각각 `oa/docker/Dockerfile-prod`, `oa/docker/`다.

독립 배포 저장소의 배치는 다음과 같다. 이후 예시는 **이 배치가 끝난 저장소 루트** 기준이다. 아래 설정 준비 단계에서 `docker/.env`를 작성할 때 다음 세 키를 추가한다.

```dotenv
OA_BUILD_CONTEXT=..
OA_DOCKERFILE=docker/Dockerfile-prod
OA_DOCKER_DIR=docker
```

```text
docker/
  Dockerfile-prod
  Dockerfile-prod.dockerignore
  start.py
  nginx-main.conf
  nginx.conf
  compose.yaml
  compose.ca.yaml
  .env.example
  README.md
oa/
  sanity_hosts.py
  dashboard_api.py
  sso_app.py
  ...
common/
```

Dockerfile의 COPY 원본은 `OA_DOCKER_DIR`에서 선택하며, **이미지 내부에는 `/opt/work/oa/docker/`로 복사**한다. 실행 명령은 `python -m oa.docker.start`를 유지한다. `oa/`는 `sanity_hosts.py`를 포함해 같은 버전의 전체 소스를 사용한다.

저장소 루트를 build context로 사용한다. `Dockerfile-prod`는 프런트엔드를 **Node 20.18** 단계에서 빌드하고, OA Python 의존성·`common/`·`oa/*.py`·서브패키지(`oa/area_power/`, `oa/circuit/`, `oa/floorplan/`, `oa/integration/`, `oa/timing/`)와 Nginx를 실행 이미지에 준비한다(기본 환경변수 `SANITY_AUTH_MODE=sso`, `OA_AI_WORKER=auto`). 실행 시 Nginx가 **8080**, 단일 프로세스 `oa.sso_app`이 컨테이너 내부 **127.0.0.1:8000**을 수신한다(멀티 워커 `OA_WEB_WORKERS` 구성은 루트 `docker/Dockerfile-prod`와 `oa.serve`가 제공한다). 외부에 매핑하는 포트는 8080 하나다.

## 1. 이미지와 설정 준비

Docker Engine의 BuildKit과 Docker Compose **2.30 이상**을 사용한다.

```bash
# 저장소 루트
cp docker/.env.example docker/.env
```

복사한 파일에 앞에서 제시한 독립 배치의 세 경로 키를 함께 설정한다.

`docker/.env`의 `OA_BASE_IMAGE`와 `OA_NODE_IMAGE`로 베이스 이미지를 선택한다. 기본 예시는 공개 Python 3.10 및 Node 20.18 이미지다. Node와 Python을 모두 갖춘 베이스라면 두 키에 같은 이미지 참조를 사용할 수 있다. 빌드 단계는 설치 도구와 `node_modules`를 실행 결과에서 분리한다. `OA_NPM_REGISTRY`와 `OA_PIP_INDEX`의 기본값은 공개 HTTPS 저장소이며, 비공개 접속 설정은 아래 BuildKit secret으로 주입한다.

프런트엔드는 Node 20.18을 지원하는 **Vite 6.4.4 / `@vitejs/plugin-react` 4.7.0** 조합과 Node 20 계열 타입 정의를 사용한다. React·Tailwind와 화면 소스는 기존 구성을 사용한다. 화면 언어에는 Node 버전 제한이 없는 `i18next` 25.10.10 / `react-i18next` 16.6.6을 고정한다(이후 주 버전은 Node 22 이상이 필요하다). 사내 npm 저장소에 두 패키지와 하위 의존성이 있어야 한다. `package-lock.json`을 함께 관리하고 Docker의 `npm ci --engine-strict`로 호환되지 않는 의존성 설치를 거부한다. [Vite 6 요구사항](https://v6.vite.dev/guide/), [React 플러그인 계약](https://github.com/vitejs/vite-plugin-react/blob/plugin-react%404.7.0/packages/plugin-react/package.json).

실행 베이스에는 Python 3.10 이상, `venv`/`pip`, Nginx가 필요하다. Nginx가 없으면 Dockerfile은 Debian/Ubuntu 계열의 `apt-get`으로 설치한다. 기본적으로 베이스의 패키지 저장소와 인증서 신뢰 설정을 유지한다. `OA_APT_MIRROR`는 기본값이 비어 있으며, 명시하면 Debian 베이스에서 감지한 배포판 코드명으로 저장소를 선택한다. 다른 배포판의 별도 미러는 베이스에서 설정한다. 인증 어댑터 의존성은 `/opt/venv`에 설치하고 `oa/integration/`에 연결한다. 베이스의 전역 Python에만 설치된 SDK는 이 격리된 venv에서 자동으로 보이지 않는다.

`OA_ENV_FILE`은 **OA 전용 비공개 실행 설정 파일의 절대 경로**다. 저장소 루트의 `oa/.env.example`에 있는 기존 키를 사용해 현장에서 작성한다. VWP 로그인이나 모델 토큰을 넣지 않는다. 파일은 Compose가 읽어서 프로세스 환경으로 전달하며 이미지로 복사하지 않는다. 파일 권한은 현장 실행 계정만 읽을 수 있게 관리한다.

`format: raw`는 비밀번호의 `$` 등을 보간하지 않는다. 이 실행 설정 파일은 Docker `--env-file`과 같은 `KEY=value` 형식이며, 값을 감싸는 따옴표도 값에 포함되므로 **따옴표 없이** 작성한다. 이 파일을 Compose 자체의 `--env-file`과 혼용하지 않는다. [Compose env_file](https://docs.docker.com/reference/compose-file/services/#env_file).

`OA_ALLOWED_HOSTS`에는 브라우저 또는 앞단 ingress가 보내는 실제 Host의 **정확한 도메인/IP를 쉼표로 구분**해 현장에서 설정한다. 포트·URL·와일드카드는 넣지 않는다. `127.0.0.1`은 컨테이너 상태 확인용으로 항상 허용한다. 나머지 미등록 Host는 Nginx가 400으로 거부한다. 실제 배포 환경 주소를 공개 설정 예제에 기입하지 않는다.

## 2. 빌드와 실행

```bash
# 저장소 루트. config --quiet는 비밀값을 출력하지 않는다.
docker compose --env-file docker/.env -f docker/compose.yaml config --quiet
docker compose --env-file docker/.env -f docker/compose.yaml build oa
docker compose --env-file docker/.env -f docker/compose.yaml up -d oa
docker compose --env-file docker/.env -f docker/compose.yaml ps
curl --fail http://127.0.0.1:8080/api/health
```

화면은 `http://127.0.0.1:8080/` 또는 허용한 배포 환경 진입 주소로 접속한다. Compose는 `8080:8080`을 매핑한다. 플랫폼이 컨테이너 포트만 지정받는 경우에도 **8080**을 사용한다. 8000은 공개하지 않는다. 실행 계정은 UID/GID `10001:10001`이며, 쓰기 위치는 `/tmp`다.

Nginx는 기존 OA 앱으로 `/`, `/api/*`, `/auth/*`를 전달하며 경로별로 요청 본문 크기(`client_max_body_size`)와 프록시 타임아웃을 차등 적용한다(`nginx-main.conf` 및 `nginx.conf`):
- `/api/floorplan/`: `client_max_body_size 48m`, `proxy_read_timeout`·`proxy_send_timeout` **120s** (Confluence 미리보기/발행, Visio/첨부 업로드 대응)
- `/api/workbench/`: `client_max_body_size 16m`, `proxy_read_timeout`·`proxy_send_timeout` **120s** (대용량 분류 편집·AI/회로 분석 대응)
- 그 외 `/`: 기본 `client_max_body_size 64k`, `proxy_read_timeout`·`proxy_send_timeout` **65s**

`proxy_set_header Host $http_host;`로 공개 Host와 명시된 포트를 보존하고 Origin도 원본 그대로 전달한다. Nginx와 OA의 `TrustedHostMiddleware`는 같은 `OA_ALLOWED_HOSTS`의 정확한 호스트 허용 목록을 각각 적용한다. `$host`로 포트를 생략하거나 Host를 내부 주소로 바꾸지 않는다. Origin을 소거하거나 검사를 비활성화하는 옵션은 추가하지 않는다.

백엔드 접속 주소는 loopback을 유지한다. 전달된 신원/proxy 헤더로 사용자를 인증하지 않으며 `Forwarded`/`X-Forwarded-*` 소거와 OA의 `proxy_headers=False`도 유지한다. Host 보존은 TLS scheme 신뢰를 추가하지 않는다. 실제 SSO의 외부 callback URL·Secure cookie·CSRF·TLS ingress 계약은 인증 어댑터 연동 시 별도로 확인해야 한다. 이 HTTP 8080 예제가 TLS 종료나 SSO 운영 연결을 구현한 것은 아니다.

SSO 변경 API는 JSON·`X-Sanity-Request: 1`을 요구하며, 제공된 Origin의 호스트·포트와 공개 Host를 비교한다. Fetch Metadata와 쿠키 SameSite는 추가 방어로 유지한다. `/auth/logout`의 Origin/Referer 검증도 유지하며 전역 헤더 삭제로 우회하지 않는다. 반영 후 정상 공개 Host·Origin의 POST, 다른 Origin·미허용 Host·잘못된 포트의 거부와 loopback health를 합성 입력으로 확인한다. 원본 설정·테스트·문서 수정은 외부 설계 AI 담당이며 배포 환경 AI는 승인된 Host 설정과 현장 검증만 수행한다.

`start.py`는 Nginx와 단일 프로세스 `oa.sso_app`(멀티 워커 `OA_WEB_WORKERS`는 루트 `docker/Dockerfile-prod`의 `oa.serve` 구성에서 사용) 두 필수 프로세스를 함께 관리하며, 조건이 충족되면 선택형 백그라운드 워커를 각 1개 프로세스씩 함께 감독한다: (1) `AREA_POWER_ENABLED=true`와 Area DB DSN/스키마가 설정된 경우(`OA_MAIL_WORKER` 기본값 `auto`, 또는 `true`) `python -m oa.mail_app` 메일 워커, (2) `SANITY_ADMIN_USER_ID`와 OA DB 설정이 있는 경우(`OA_AI_WORKER` 기본값 `auto`, 또는 `true`) OA 모델용 `python -m oa.ai_worker --site oa` 워커(유휴 폴링 주기는 `OA_AI_WORKER_INTERVAL`로 1..300초 지정 가능, 기본 2초). 필수 프로세스(Nginx/OA 앱) 중 하나가 종료되면 다른 프로세스도 정리하고 컨테이너를 실패로 종료한다. 선택형 워커는 미연결·미설정(종료 코드 2) 시 웹 서버에 영향을 주지 않고 해당 워커만 중단되며, 일시 오류 시 지수 백오프로 재시작한다. 별도 컨테이너(`--profile mail`의 `oa-mail-worker`, `--profile ai`의 `oa-ai-worker`)로 분리 실행할 때는 `oa`에 각각 `OA_MAIL_WORKER=false`, `OA_AI_WORKER=false`를 지정한다. Docker 종료 신호는 실행 중인 모든 프로세스 그룹에 전달되며 제한 시간 후 강제 정리한다. 요청 URL/토큰이 로그로 남지 않도록 Nginx/uvicorn access log를 끈다.

상태 확인은 Nginx→OA의 `/api/health` 경로만 검사한다. **DB·SSO·업무 권한 검증 성공을 의미하지 않는다.** 인증 어댑터 미구현 시 `/api/session`의 `AUTH_SSO_NOT_CONFIGURED`, SSO 업무 범위 미연결 시 `AUTHORIZATION_NOT_IMPLEMENTED`가 유지된다. 데모·로컬 토큰으로 자동 전환하지 않는다.

## 3. 별도 CA와 읽기 전용 DB 점검

별도 CA가 필요하면 비공개 디렉터리를 준비해 `OA_CA_DIR`에 절대 경로를 설정하고, OA 실행 설정의 `SANITY_DB_SSLROOTCERT`를 `/run/sanity-ca/<CA 파일명>`으로 지정한다. 디렉터리와 CA 파일은 컨테이너 UID 10001이 읽을 수 있어야 한다. 아래처럼 CA override 파일을 **이후의 모든 Compose 명령에 함께** 지정한다.

```bash
docker compose --env-file docker/.env \
  -f docker/compose.yaml -f docker/compose.ca.yaml up -d oa

# 사용자가 실행 환경에서 수행하는 읽기 전용 연결·스키마·권한 확인
docker compose --env-file docker/.env \
  -f docker/compose.yaml -f docker/compose.ca.yaml \
  exec oa python -m common.sanity_db check --side oa
```

`SANITY_OA_DSN`이 설정되어 있으면 필드별 DB/TLS 설정보다 우선한다. 상세 계약은 원본 저장소의 `db/CONNECTION_HANDOFF.md`를 따른다. 이미지 빌드/시작 과정에서 DB 접속·DDL·migration·queue 수신을 자동 실행하지 않는다.

## 4. 선택형 백그라운드 워커·수신 서비스

아래 서비스들은 Compose 프로필로 분리되어 기본 `up -d oa`에서는 실행되지 않는다. DB 점검과 사용자 운영 승인 후 필요한 프로필만 명시적으로 시작한다.

| 서비스 | 프로필 | 실행 명령 및 용도 |
|---|---|---|
| `oa-submission-receiver` | `submission`, `receiver` | `python -m oa.submission_receiver --interval 2` — V2 source 제출(`SOURCE_MANIFEST`/`SOURCE_PART`/`SOURCE_COMMIT`) 수신·검증·반영 |
| `oa-receiver` | `receiver` | `python -m oa.main work --interval 2` — 기존 legacy VWP 분류 결과 수신 (번들 전체 수신이나 새 workspace `CORPORATE` 작업 연결 대체 아님) |
| `oa-mail-worker` | `mail` | `python -m oa.mail_app` — 전용 OA 메일 워커 (분리 실행 시 `oa`에 `OA_MAIL_WORKER=false` 지정) |
| `oa-ai-worker` | `ai` | `python -m oa.ai_worker --site oa --interval 2` — 전용 OA 모델 AI 워커 (분리 실행 시 `oa`에 `OA_AI_WORKER=false` 지정) |

```bash
# V2 제출 수신기만 추가 실행
docker compose --env-file docker/.env -f docker/compose.yaml \
  --profile submission up -d oa oa-submission-receiver
# V2 제출 + legacy 분류 수신기 함께 실행
docker compose --env-file docker/.env -f docker/compose.yaml \
  --profile receiver up -d oa oa-submission-receiver oa-receiver
# 전용 메일 / OA AI 워커 컨테이너 분리 실행
docker compose --env-file docker/.env -f docker/compose.yaml \
  --profile mail --profile ai up -d oa oa-mail-worker oa-ai-worker
```

이 서비스들은 DB에 쓰므로 health 확인을 위한 테스트로 실행하지 않는다. 참고로 현재 `oa/docker/compose.ca.yaml`은 `/run/sanity-ca` 바인드 마운트를 **`oa`와 `oa-receiver` 서비스에만** 정의하고 있으므로, 별도 CA가 필요한 환경에서 `oa-submission-receiver`·`oa-mail-worker`·`oa-ai-worker`를 분리 컨테이너로 실행할 때는 해당 서비스에도 CA 마운트가 적용되는지 별도 확인한다.

## 5. Compose 없이 빌드·실행

아래 `OA_BASE_IMAGE`, `OA_NODE_IMAGE`, `OA_ENV_FILE`, `OA_ALLOWED_HOSTS`는 현장의 승인된 값을 환경에 설정한다. 베이스 이미지와 build 이미지의 registry 자격증명은 승인된 Docker credential 방식으로 제공한다.

```bash
docker build -f docker/Dockerfile-prod \
  --build-arg OA_BASE_IMAGE="$OA_BASE_IMAGE" \
  --build-arg OA_NODE_IMAGE="$OA_NODE_IMAGE" \
  --build-arg OA_DOCKER_DIR=docker \
  -t sanity-oa:local .

docker run -d --name sanity-oa --init \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --env-file "$OA_ENV_FILE" -e OA_ALLOWED_HOSTS="$OA_ALLOWED_HOSTS" \
  -p 8080:8080 sanity-oa:local
```

공개 가능한 패키지 저장소 주소는 `--build-arg OA_APT_MIRROR=...`, `--build-arg OA_NPM_REGISTRY=...`, `--build-arg OA_PIP_INDEX=...`로 지정할 수 있다. 독립 배치의 직접 빌드에는 `--build-arg OA_DOCKER_DIR=docker`도 전달한다.

비공개 npm/pip 설정은 `--secret id=npm_config,src=/path/to/npmrc`, `--secret id=pip_config,src=/path/to/pip.conf`로 주입한다. secret이 있으면 해당 설정을 공개 registry 인자보다 우선하며, 설정 파일은 이미지 레이어에 복사하지 않는다. TLS 검증을 해제하지 않는다. 실제 접속 주소·인증정보·로컬 경로는 소스, build 인자, 문서, 커밋 메시지에 기록하지 않는다.

pip secret이 없으면 `PIP_CONFIG_FILE=/dev/null`로 베이스 이미지의 global/user/site pip 설정을 읽지 않고 `OA_PIP_INDEX`를 적용한다. 베이스의 `extra-index-url`이 함께 사용되는 것을 막는다. 필요한 비공개 pip 설정은 명시적인 BuildKit secret으로 전달한다. [pip 설정 계약](https://pip.pypa.io/en/stable/topics/configuration/#pip-config-file).

`Dockerfile-prod.dockerignore`는 `.env`, 인증서, 편집기 복구 파일, 테스트·로컬 빌드 출력, 보고서·스냅샷·fixture와 VWP/devtools/DB 자료를 빌드 context에서 제외한다. 실제 접속값·비공개 SDK 자료·입력 원문을 외부 대화나 공개 Git으로 내보내지 않는다.

## 6. 개발 환경 검증

아래 시험은 **폴더를 옮기기 전 원본 저장소 루트**에서 실행하며 외부 SDK·DB를 호출하지 않는다. Host 설정의 구성 주입/와일드카드 거부와 실제 자식 프로세스의 실패·종료·강제 정리를 검증한다.

```bash
.venv/bin/python -m unittest discover -s oa/docker -p 'test_*.py' -v
.venv/bin/python -m unittest discover -s tests -p test_auth.py -v
.venv/bin/python -m unittest discover -s oa -p test_sso.py -v
npm --prefix oa/dashboard run build
```

`test_proxy_origin.py`는 실제 OA 요청 검사와 합성 호스트를 사용한다. Nginx가 PATH에 있으면 로컬 프록시도 띄워 공개 Host·포트·Origin 보존과 교차 출처 거부를 검증한다. 별도 바이너리를 사용할 때는 다음처럼 테스트 전용 경로를 지정한다. 시스템 Nginx 설정·외부 SSO·DB는 사용하지 않는다.

```bash
SANITY_TEST_NGINX_BINARY=/path/to/nginx \
  .venv/bin/python -m unittest oa.docker.test_proxy_origin -v
```

Nginx가 없으면 해당 프록시 테스트는 명시적으로 skip하며, 이를 프록시 검증 통과로 보고하지 않는다.

외부 개발 환경에서의 검증과 배포 환경 베이스 이미지 빌드·SSO·실제 DB 점검 결과를 구분한다. 실제 이미지 빌드와 배포 환경 접속 확인은 위 실행 절차로 현장에서 수행한다.
