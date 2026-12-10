-- AFTER di_design_cas_chunk exists. One complete SQL statement per physical line.
-- Replace every <schema> token locally with the actual schema; never share that value here.
ALTER TABLE <schema>.di_design_cas_chunk ADD CONSTRAINT di_design_cas_chunk_pkey PRIMARY KEY (project_id, block_id, pack_family, sha256);
ALTER TABLE <schema>.di_design_cas_chunk ALTER COLUMN chunk_bytes SET STORAGE EXTERNAL;
ALTER TABLE <schema>.di_design_cas_chunk ADD CONSTRAINT di_design_cas_chunk_text_ck CHECK (btrim(project_id) <> '' AND btrim(block_id) <> '' AND pack_family IN ('net_route', 'cell_pack', 'cell_name_pack', 'pin_pack', 'cts_pack', 'routing_pack') AND btrim(uploaded_by) <> '');
ALTER TABLE <schema>.di_design_cas_chunk ADD CONSTRAINT di_design_cas_chunk_bytes_ck CHECK (octet_length(sha256) = 32 AND byte_length BETWEEN 1 AND 16777216 AND raw_byte_length BETWEEN 1 AND 33554432 AND byte_length = octet_length(chunk_bytes) AND sha256 = sha256(chunk_bytes) AND codec IN (0, 1, 2));
CREATE INDEX di_design_cas_chunk_created_idx ON <schema>.di_design_cas_chunk (created_at);
CREATE INDEX di_design_cas_chunk_area_proj_idx ON <schema>.di_design_cas_chunk (area_project_id) WHERE area_project_id IS NOT NULL;
