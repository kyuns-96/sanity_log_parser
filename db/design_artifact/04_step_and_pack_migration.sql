-- Incremental migration for ALREADY-CREATED <schema>.di_design_artifact tables.
-- Enables binary cell_pack/cts_pack MIME type ('application/octet-stream') and per-step (design_stage) indexing/dedupe.
-- Replace every <schema> token locally before execution. One complete SQL statement per physical line.
-- Inspect current constraints/indexes with 00_inspect.sql first.
ALTER TABLE <schema>.di_design_artifact DROP CONSTRAINT IF EXISTS di_design_artifact_mime_ck;
ALTER TABLE <schema>.di_design_artifact ADD CONSTRAINT di_design_artifact_mime_ck CHECK (mime_type IN ('image/png', 'image/webp', 'image/jpeg', 'image/svg+xml', 'application/pdf', 'application/octet-stream'));
CREATE INDEX IF NOT EXISTS di_design_artifact_version_stage_idx ON <schema>.di_design_artifact (project_id, block_id, version_id, design_stage, artifact_kind, created_at DESC, id) WHERE state = 'active';
DROP INDEX IF EXISTS <schema>.di_design_artifact_dedupe_uq;
CREATE UNIQUE INDEX di_design_artifact_dedupe_uq ON <schema>.di_design_artifact (project_id, block_id, COALESCE(version_id, ''), COALESCE(design_stage, ''), artifact_kind, COALESCE(view_name, ''), sha256) WHERE state = 'active';
