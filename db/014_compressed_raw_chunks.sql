-- Optional, owner/DBA-only migration after 013; PostgreSQL 12.1+.
-- Compresses private VWP RAW_CHUNK rows into the existing payload_bytes column
-- (STORAGE EXTERNAL) using zlib-raw-chunk-v1, keeping content-addressed rawc.<sha256>
-- dedup, zero new tables/columns/indexes/grants, and 0% impact on OA server or browser.
-- Existing uncompressed RAW_CHUNK rows remain readable without rewriting history.
-- Deploy the 014-compatible VWP-bridge code before applying this migration.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.sanity_vwp_data IN ACCESS EXCLUSIVE MODE;

DO $prior$
BEGIN
    IF (SELECT count(*) FROM pg_constraint
        WHERE conrelid='public.sanity_vwp_data'::regclass AND contype='c'
          AND convalidated AND NOT connoinherit AND conname IN (
            'sanity_vwp_kind_v5','sanity_vwp_status_v5','sanity_vwp_submission_parent_v4',
            'sanity_vwp_raw_scope_v4','sanity_vwp_raw_payload_v4','sanity_vwp_raw_immutable_v4',
            'sanity_vwp_payload_storage_v1','sanity_vwp_source_page_v1',
            'sanity_vwp_shared_source_v1')) <> 9 THEN
        RAISE EXCEPTION 'Validated migration 013 is required; no compressed raw chunk storage committed';
    END IF;
END
$prior$;

ALTER TABLE public.sanity_vwp_data
    DROP CONSTRAINT sanity_vwp_raw_payload_v4,
    ADD CONSTRAINT sanity_vwp_raw_payload_v5 CHECK (
        CASE WHEN record_type IN ('RAW_SUBMISSION','RAW_FILE','RAW_CHUNK') THEN COALESCE(
            payload->'schema_version'='1'::jsonb AND payload->>'protocol'='raw-source-v1'
            AND CASE record_type
                WHEN 'RAW_SUBMISSION' THEN
                    state='{}'::jsonb
                    AND entity_key ~ '^raws[.][0-9a-f-]{36}$'
                    AND jsonb_typeof(payload->'node_id')='string' AND length(payload->>'node_id') BETWEEN 1 AND 100
                    AND jsonb_typeof(payload->'request')='object'
                    AND jsonb_typeof(payload->'request'->'submission')='object'
                    AND jsonb_typeof(payload->'request'->'manifest')='object'
                    AND entity_key='raws.'||(payload->'request'->'submission'->>'submission_id')
                    AND payload - ARRAY['schema_version','protocol','node_id','request']='{}'::jsonb
                WHEN 'RAW_FILE' THEN
                    jsonb_typeof(payload->'submission_id')='string'
                    AND payload->>'submission_id' ~ '^[0-9a-f-]{36}$'
                    AND jsonb_typeof(payload->'file_index')='number' AND payload->>'file_index' ~ '^[0-9]{1,5}$'
                    AND entity_key='rawf.'||(payload->>'submission_id')||'.'||lpad(payload->>'file_index',5,'0')
                    AND jsonb_typeof(payload->'file')='object'
                    AND jsonb_typeof(payload->'chunks')='array'
                    AND jsonb_array_length(payload->'chunks')<=16384
                    AND payload - ARRAY['schema_version','protocol','submission_id','file_index','file','chunks']='{}'::jsonb
                WHEN 'RAW_CHUNK' THEN
                    (
                        raw_bytes IS NOT NULL AND raw_sha256 IS NOT NULL
                        AND payload_bytes IS NULL AND NOT (payload ? '__vwp_payload__')
                        AND octet_length(raw_bytes) BETWEEN 1 AND 1048576
                        AND entity_key='rawc.'||raw_sha256 AND payload->>'sha256'=raw_sha256
                        AND jsonb_typeof(payload->'size_bytes')='number'
                        AND payload->'size_bytes'=to_jsonb(octet_length(raw_bytes))
                        AND payload - ARRAY['schema_version','protocol','sha256','size_bytes']='{}'::jsonb
                    ) OR (
                        raw_bytes IS NULL AND raw_sha256 IS NULL
                        AND payload_bytes IS NOT NULL AND payload ? '__vwp_payload__'
                        AND octet_length(payload_bytes) BETWEEN 1 AND 1048576
                        AND (payload->>'sha256') ~ '^[0-9a-f]{64}$'
                        AND entity_key='rawc.'||(payload->>'sha256')
                        AND jsonb_typeof(payload->'size_bytes')='number'
                        AND (payload->>'size_bytes') ~ '^[1-9][0-9]{0,6}$'
                        AND (payload->>'size_bytes')::bigint BETWEEN 1 AND 1048576
                        AND payload - ARRAY['schema_version','protocol','sha256','size_bytes','__vwp_payload__']='{}'::jsonb
                    )
                ELSE false END, false)
        ELSE true END),
    DROP CONSTRAINT sanity_vwp_payload_storage_v1,
    ADD CONSTRAINT sanity_vwp_payload_storage_v2 CHECK (
        (payload_bytes IS NULL AND NOT (payload ? '__vwp_payload__'))
        OR COALESCE(
            payload_bytes IS NOT NULL AND record_type IN ('EVIDENCE','SOURCE_OUTBOX','RAW_CHUNK')
            AND octet_length(payload_bytes) BETWEEN 1 AND 67108864
            AND jsonb_typeof(payload->'__vwp_payload__')='object'
            AND payload#>>'{__vwp_payload__,sha256}'=encode(sha256(payload_bytes),'hex')
            AND jsonb_typeof(payload#>'{__vwp_payload__,uncompressed_bytes}')='number'
            AND (payload#>>'{__vwp_payload__,uncompressed_bytes}') ~ '^[1-9][0-9]{0,7}$'
            AND (payload#>>'{__vwp_payload__,uncompressed_bytes}')::bigint BETWEEN 1 AND 67108864
            AND (
                (
                    record_type IN ('EVIDENCE','SOURCE_OUTBOX')
                    AND payload#>>'{__vwp_payload__,codec}' IN ('gzip-json-v1','gzip-evidence-v1')
                    AND (payload#>>'{__vwp_payload__,codec}' <> 'gzip-evidence-v1'
                         OR (record_type='EVIDENCE' AND raw_bytes IS NULL
                             AND payload->>'local_evidence_ref'='db-gzip-v1:'||entity_key))
                ) OR (
                    record_type='RAW_CHUNK'
                    AND payload#>>'{__vwp_payload__,codec}'='zlib-raw-chunk-v1'
                    AND raw_bytes IS NULL AND raw_sha256 IS NULL
                    AND octet_length(payload_bytes) BETWEEN 1 AND 1048576
                    AND (payload#>>'{__vwp_payload__,uncompressed_bytes}')::bigint BETWEEN 1 AND 1048576
                    AND (payload#>>'{__vwp_payload__,uncompressed_bytes}')=(payload->>'size_bytes')
                    AND (payload->'__vwp_payload__') - ARRAY['codec','sha256','uncompressed_bytes']='{}'::jsonb
                )
            ), false));
COMMIT;
