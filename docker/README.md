# Design Atlas OA 사내 CI/CD

사내 Nginx가 앞단에서 요청을 전달하는 환경용이다. 컨테이너는 **Design Atlas OA 웹 앱을 8080으로 실행**하며 공통 홈·카탈로그·버전/자료 현황·Sanity 로그 검토(+ Circuit Schematic)·Area/Power 비교·Timing/STA 분석·Floorplan 리뷰/TOP Planning 화면과 API를 함께 제공한다. Area/Power DB가 설정되면 **메일 워커(`python3 -m oa.mail_app`) 1개**, `SANITY_ADMIN_USER_ID`와 OA DB가 설정되면 **OA AI 워커(`python3 -m oa.ai_worker --site oa`) 1개**를 같은 컨테이너 안에서 함께 감독·실행한다. Nginx 설치, Compose는 사용하지 않는다.

사내 OA Git에는 다음 구성을 유지한다. 빌드 context는 이 저장소의 루트다.

```text
docker/
  Dockerfile-prod
  Dockerfile-prod.dockerignore
oa/
common/
```

## 사내에서 지정할 값

- **베이스 이미지**: 통합 Area/Power·Floorplan·Timing·Circuit을 지원하는 Python 3.11 이상, pip, Node 20.18과 npm이 들어 있는 승인된 이미지(네이티브 가속 모듈 `common/floorplan/_floorplan_rs.abi3.so` 로드를 위해 `x86_64` Linux `GLIBC >= 2.28` / RHEL 8 계열 권장; 미지원 환경은 Python 폴백 동작). `OA_BASE_IMAGE` 빌드 인자로 지정한다. CI가 빌드 인자를 지원하지 않으면 Dockerfile의 `FROM ${OA_BASE_IMAGE}` 한 줄을 실제 사내 이미지로 교체한다. 기본 `sanity-oa-base:local`은 현장에서 준비할 이미지 이름이며 제공된 이미지가 아니다.
- **실행 포트**: `8080`. 사내 Nginx의 upstream을 이 컨테이너의 8080으로 연결하고 `/`, `/api/`, `/auth/`를 같은 서비스에 전달한다.
- **`OA_WEB_WORKERS` 실행 환경변수(선택)**: 요청을 처리하는 uvicorn 프로세스 수. 미지정은 1개(기존 동작), `auto`는 `min(4, CPU 수)`, 정수는 1~8이다. 프로세스마다 앱 전체를 따로 import하므로 메모리가 대략 개수에 비례해 늘어난다. 한 프로세스의 실제 RSS를 측정해 컨테이너 메모리 한도 안에서 정한다. 프로세스끼리 메모리를 공유하지 않으므로 **1보다 크게 올리기 전에** 회사 SSO의 로그인 state/세션 저장소가 프로세스 간에 공유되는지 확인한다(요청마다 다른 프로세스가 받아도 로그인·callback·세션 검증이 성공해야 한다). 프로세스마다 DB 연결 풀이 따로 있어 DB 동시 연결은 개수에 비례해 늘 수 있으므로 DB `max_connections`도 확인한다. 서비스 시작 시 Area/Power 범위 동기화는 DB advisory lock으로 직렬화된다.
- **`OA_ALLOWED_HOSTS` 실행 환경변수**: 실제 서비스 도메인/IP를 쉼표로 구분한다. URL, 포트, 와일드카드는 넣지 않는다. 미지정 시 localhost만 허용한다. `127.0.0.1`은 상태 확인용으로 항상 허용된다. 앞단 Nginx와 OA에 같은 정확한 서비스 호스트를 설정하고 공개 Host·포트와 Origin을 그대로 전달한다. Origin 비교를 피하려고 Host를 내부 주소로 바꾸거나 Origin을 삭제하지 않는다.
- **DB·SSO 설정**: [OA 설정 예제](../oa/.env.example)의 기존 키와 회사 SDK 설정을 CI의 비공개 실행 환경으로 주입한다. 비밀번호·토큰·인증서·패키지 저장소 인증 설정을 Dockerfile이나 Git에 넣지 않는다. 사내 npm/pip 저장소와 CA는 승인된 베이스 이미지/CI 구성을 사용한다. TLS 검증은 끄지 않는다.
- **선택형 Area/Power 및 메일 워커 (`OA_MAIL_WORKER`)**: [모듈 환경 예제](../docs/area_power/.env.example)의 OA용 `AREA_POWER_ENABLED`, `AREA_POWER_DB_DSN`, `AREA_POWER_DB_SCHEMA`를 추가 주입한다. 같은 앱의 `/api/area-power/*`를 사용하며 두 테이블은 사용자가 별도 신청한 기존 계약이다. VWP 업로드·수치/VWP AI worker는 이 OA 이미지에 포함하거나 실행하지 않는다. `OA_MAIL_WORKER` 기본값(`auto` 또는 미지정)은 `AREA_POWER_ENABLED=true`와 Area DB DSN/스키마가 설정되면 `oa.serve`가 웹 서버와 별도로 `python3 -m oa.mail_app` 1개 프로세스를 자동 동반 실행한다(`OA_WEB_WORKERS`를 늘려도 메일 워커는 1개만 유지). 사내 메일 어댑터가 아직 미연결(종료 코드 2)이면 메일 워커만 중단하고 웹 서버는 계속 서비스하며, 일시 오류는 지수 백오프로 재시작한다. 별도 컨테이너로 분리 운영할 때는 `OA_MAIL_WORKER=false`, 강제 활성화할 때는 `OA_MAIL_WORKER=true`를 지정한다.
- **OA AI 워커 (`OA_AI_WORKER`, `OA_AI_WORKER_INTERVAL`)**: Sanity 로그 분류·그룹 판정에서 **OA 모델(OA 연결)**을 선택한 작업은 OA 엔드포인트 접근이 가능한 OA AI 워커(`python3 -m oa.ai_worker --site oa`)가 처리하고(Area/Power DB가 설정되면 대기 중인 **Floorplan Auto-Placement** 작업도 같은 tick에서 함께 처리), **VWP 모델(VWP 연결)** 작업은 VWP AI 워커(`--site vwp`)가 처리한다. `OA_AI_WORKER` 기본값(`auto` 또는 미지정)은 `SANITY_ADMIN_USER_ID`와 OA DB 설정(`SANITY_OA_DSN`, `SANITY_DB_HOST`+`SANITY_DB_NAME`, 또는 `SANITY_DB_ACCESS=dbaas_http`)이 있으면 `oa.serve`가 `python3 -m oa.ai_worker --site oa --interval 2` 1개 프로세스를 자동 동반 실행한다(`OA_WEB_WORKERS`를 늘려도 1개만 유지). 권한/설정 미비(종료 코드 2) 시 AI 워커만 중단하고 웹 서버는 유지하며, 일시 오류(종료 코드 1)는 지수 백오프로 재시작한다. 별도 컨테이너로 분리 운영할 때는 `OA_AI_WORKER=false`, 강제 활성화할 때는 `OA_AI_WORKER=true`를 지정한다. 폴링 주기는 `OA_AI_WORKER_INTERVAL`(1~300초, 기본 2)로 조정한다.

공통 분석·바이너리 팩 처리는 이미지에 포함되는 `common/area_power/`, `common/floorplan/`(`_floorplan_rs.abi3.so` 포함), `common/timing/`, `common/circuit/`을 사용한다. 해당 공통 소스와 OA 소스를 같은 release로 적용한 뒤 이미지를 다시 빌드한다. `vwp_bridge/area_power/`를 OA 이미지에 덧붙이는 방식으로 누락을 우회하지 않는다.

Dockerfile은 전역 Python에 패키지를 설치하므로 회사 SDK도 해당 Python에서 import할 수 있어야 한다. 베이스 이미지의 Python은 pip 설치를 지원해야 한다.

## 빌드와 확인

아래 두 환경변수는 현장 값으로 지정한다. 회사 CI가 컨테이너를 직접 실행하면 `docker run` 대신 컨테이너 포트·실행 환경변수만 등록한다.

```bash
docker build -f docker/Dockerfile-prod \
  --build-arg OA_BASE_IMAGE="$OA_BASE_IMAGE" -t sanity-oa:local .

docker run -d --name sanity-oa \
  --env-file /srv/sanity-oa/oa.env -e OA_ALLOWED_HOSTS="$OA_ALLOWED_HOSTS" \
  -p 127.0.0.1:8080:8080 sanity-oa:local

curl --fail http://127.0.0.1:8080/api/health
docker logs sanity-oa
```

빌드 로그에서 `pip install`, `npm ci`, `npm run build`가 별도 단계로 표시된다. 컨테이너 내부 점검이 필요하면 `docker run --rm -it --entrypoint /bin/sh sanity-oa:local`로 확인한다. 실행 사용자는 UID/GID `10001:10001`이다. CI의 상태 확인 경로는 `/api/health`, Host는 `127.0.0.1` 또는 등록한 서비스 도메인을 사용한다. 이미지 안에서 별도 healthcheck를 실행하지 않는다.

TLS 종료는 사내 Nginx가 담당한다. 앱은 proxy 헤더로 신원을 인증하지 않고 access log를 남기지 않는다. 외부 SSO callback URL·쿠키 설정은 회사 어댑터에서 확인한다. SSO SDK와 업무 권한 미연동 차단은 유지하며 health 성공은 DB·SSO 연동 완료를 뜻하지 않는다. 빌드/시작 과정에서 DB 접속이나 migration을 실행하지 않는다.

`oa/docker/`는 Nginx를 함께 실행하던 기존 구성이다. 이 사내 CI/CD 구성의 빌드 경로는 **`docker/Dockerfile-prod`**다.

통합 코드의 네이티브 로컬 실행·UI·권한 경계는 검증했지만 회사 베이스 이미지·실제 Docker build·SSO·Nginx 배포는 이 작업에서 실행하지 않았다.
