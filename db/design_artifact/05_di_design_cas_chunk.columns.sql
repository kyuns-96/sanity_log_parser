-- COLUMN DEFINITIONS ONLY; not a standalone SQL statement.
-- Optional dedicated Content-Addressed Storage (CAS) chunk table for cross-version floorplan pack dedup (`DAFPNET1` etc.).
-- Hybrid CasChunkStore works immediately WITHOUT this table (using existing `di_design_artifact` zero-DDL mode),
-- and switches automatically to this dedicated table once provisioned via the internal DB table creation portal.
-- Apply 06_di_design_cas_chunk_constraints_indexes.sql AFTER the table is created.
project_id text NOT NULL,
block_id text NOT NULL,
pack_family text NOT NULL,
sha256 bytea NOT NULL,
area_project_id uuid,
codec smallint NOT NULL DEFAULT 2,
byte_length integer NOT NULL,
raw_byte_length integer NOT NULL,
chunk_bytes bytea NOT NULL,
uploaded_by text NOT NULL,
created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
