-- Incremental read-performance indexes for ALREADY-CREATED <schema>.di_design_artifact tables.
-- Accelerates Circuit/Schematic metadata-first index lookups (view_name prefix) and CAS chunk batch loads.
-- Replace every <schema> token locally before execution. One complete SQL statement per physical line.
CREATE INDEX IF NOT EXISTS di_design_artifact_circuit_view_idx ON <schema>.di_design_artifact (project_id, block_id, view_name varchar_pattern_ops, created_at DESC) WHERE artifact_kind = 'other' AND state = 'active';
CREATE INDEX IF NOT EXISTS di_design_artifact_cas_lookup_idx ON <schema>.di_design_artifact (project_id, block_id, view_name) WHERE artifact_kind = 'other' AND state = 'active' AND version_id = '__cas__' AND design_stage = '__cas__';
