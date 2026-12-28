-- Incremental migration for ALREADY-CREATED <schema>.di_design_artifact tables.
-- Extends artifact_kind and mime_type CHECK constraints for Automated Top Partitioning & Macro Placement (4 payload categories) and adds job queue / corpus lookup indexes.
-- Replace every <schema> token locally before execution. One complete SQL statement per physical line.
-- Inspect current constraints/indexes with 00_inspect.sql first.
ALTER TABLE <schema>.di_design_artifact DROP CONSTRAINT IF EXISTS di_design_artifact_kind_ck;
ALTER TABLE <schema>.di_design_artifact ADD CONSTRAINT di_design_artifact_kind_ck CHECK (artifact_kind IN ('floorplan', 'placement', 'congestion', 'clock_tree', 'routing', 'power_map', 'ir_drop', 'timing_map', 'density_map', 'drc_map', 'screenshot', 'other', 'placement_input', 'placement_job', 'placement_result', 'placement_feedback'));
ALTER TABLE <schema>.di_design_artifact DROP CONSTRAINT IF EXISTS di_design_artifact_mime_ck;
ALTER TABLE <schema>.di_design_artifact ADD CONSTRAINT di_design_artifact_mime_ck CHECK (mime_type IN ('image/png', 'image/webp', 'image/jpeg', 'image/svg+xml', 'application/pdf', 'application/octet-stream', 'application/json'));
CREATE INDEX IF NOT EXISTS di_design_artifact_auto_place_job_idx ON <schema>.di_design_artifact (project_id, block_id, created_at DESC, id) WHERE artifact_kind = 'placement_job' AND state = 'active';
CREATE INDEX IF NOT EXISTS di_design_artifact_auto_place_corpus_idx ON <schema>.di_design_artifact (project_id, block_id, created_at DESC, id) WHERE artifact_kind = 'placement_feedback' AND state = 'active' AND (metadata->>'is_corpus_enabled') = 'true';
