# 사내 Confluence Create-Only 연동 계약

사내 프로젝트 보안 권한 정책상 Confluence 토큰에는 **신규 생성(`POST`) 권한만 있고 조회(`GET`) · 수정(`PUT`) · 삭제(`DELETE`) 권한이 없습니다.** 공통 코드는 이 제약에 맞춰 단 한 번의 `GET`/`PUT`/`DELETE` 호출도 요구하지 않도록 설계되어 있습니다.

## 1. 명시적 연결 지점 (OA 담당자)

- 계약 모델: `common/floorplan/confluence.py` (`ConfluencePublisher`, `ConfluenceCreateRequest`, `ConfluenceAttachment`, `ConfluenceReceipt`, `ConfluenceNotConfigured`, `ConfluencePublishError`)
- 구현 메서드: `ConfluencePublisher.create_review_page(request: ConfluenceCreateRequest) -> ConfluenceReceipt`
- 사내 구현 위치: `oa/integration/corporate_confluence.py:create_confluence_publisher()` 및 `oa/integration/company_confluence/`
- 공통 코드(`common/floorplan/`, `oa/floorplan/`, `oa/confluence_pat_store.py`)·SQL·SSO·UI·기존 테스트는 수정하지 않으며 새 테스트/fixture/mock/검증 스크립트 파일을 추가하지 않습니다.

### 계약 데이터 모델

| 모델 | 필드 |
|---|---|
| `ConfluenceCreateRequest` | `space_key: str`, `parent_page_id: str`, `title: str`, `storage_xhtml: str`, `attachments: tuple[ConfluenceAttachment, ...]`, `personal_pat: str`, `actor_user_id: str` |
| `ConfluenceAttachment` | `filename: str`, `mime_type: str` (`image/png`, `image/webp`, `image/svg+xml`, `image/jpeg`), `content_bytes: bytes`, `comment: str = ""` |
| `ConfluenceReceipt` | `page_id: str`, `page_url: str \| None = None`, `uploaded_attachments: tuple[str, ...] = ()` |

## 2. 개인 PAT 등록 API 및 암호화 저장 계약

- API 경로: `GET /api/floorplan/pat`(본인 등록 여부·개정·갱신 시각 조회), `POST /api/floorplan/pat`(본인 PAT 등록/교체), `POST /api/floorplan/pat/remove`(본인 PAT 연결 해제). 브라우저에 평문 PAT를 다시 반환하지 않으며, 공용 계정 PAT 공유·대체는 금지합니다.
- 저장 구조(`oa/confluence_pat_store.py`): 기존 `sanity_oa_data`의 `WS_CONFIG`에 namespace **`oa-confluence-user-pat-v1`**, 키 접두어 **`cfpat1.*`**로 불변 개정 저장합니다(추가 DDL/GRANT 없음).
- 암호화 키: OA 실행 환경의 `CONFLUENCE_PAT_STORE_SECRET` 또는 기존 `SANITY_OA_AI_TOKEN_STORE_SECRET`로 구성한 Fernet 키를 사용하며, 암호문 내부에 `user_id`와 `revision`을 결합해 교차 사용자 복사를 차단합니다.

## 3. Create-Only (`POST`-Only) 호출 순서

1. **개인 PAT 주입**: 각 사용자가 OA 화면에서 등록한 본인 Confluence PAT가 발행 요청 시점에만 복호화되어 `req.personal_pat`로 전달됩니다(`req.actor_user_id`와 함께 전달; 서버 로그나 예외 메시지에 토큰 원문을 절대 남기지 않음).
2. **신규 하위 페이지 생성 (`POST /rest/api/content`)**:
   - 인증 헤더 `Authorization: Bearer <req.personal_pat>`와 함께 아래 JSON 본문을 한 번에 `POST`합니다(`GET` 선조회·재조회 금지):
     - `type`: `"page"`
     - `space`: `{"key": req.space_key}`
     - `ancestors`: `[{"id": req.parent_page_id}]`
     - `title`: `req.title` (충돌 없는 고유 제목 `... (Rev.N · YYYY-MM-DD HH:MM)`)
     - `body`: `{"storage": {"value": req.storage_xhtml, "representation": "storage"}}` (첨부 예정 `<ri:attachment ri:filename="..."/>` 참조 포함)
   - 응답 JSON에서 생성된 신규 `id`(`page_id`)와 링크(`page_url`)를 추출합니다.
3. **첨부 이미지 업로드 (`POST /rest/api/content/{page_id}/child/attachment`)**:
   - `req.attachments`의 각 항목을 `Authorization: Bearer <req.personal_pat>` 및 `X-Atlassian-Token: no-check` 헤더와 함께 multipart `file=(att.filename, att.content_bytes, att.mime_type)`로 `POST` 업로드합니다. `att.mime_type`은 항목별 실제 타입(`image/png`, `image/webp`, `image/svg+xml`, `image/jpeg`)을 그대로 전달합니다. 본문 XHTML이 이미 동일 파일명을 참조하므로 페이지 본문 `PUT`(수정) 호출 없이 이미지가 표시됩니다.
4. **`ConfluenceReceipt(page_id=..., page_url=..., uploaded_attachments=...)` 반환**.

## 4. 오프라인 HTML 내보내기 폴백

사내 Confluence 어댑터가 아직 미연결(`ConfluenceNotConfigured`)이거나 네트워크 발행 없이 공유해야 하는 경우, 미리보기 API(`POST /api/floorplan/versions/{fp_version_id}/confluence-preview`)가 이미지·배지·표가 인라인으로 포함된 **`standalone_html`**을 생성해 오프라인 HTML 파일 다운로드를 제공합니다.
