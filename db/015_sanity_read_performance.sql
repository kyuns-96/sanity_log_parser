-- Opt-in read-performance indexes on sanity_oa_data after 009 (no table rewrite, no new tables/roles/grants).
-- Safe for single-statement portal execution: one complete SQL statement per physical line.
-- If installed in a schema other than public, replace every public. prefix with the target schema locally first.
CREATE INDEX IF NOT EXISTS sanity_oa_config_prefix_idx ON public.sanity_oa_data (workspace_key varchar_pattern_ops) WHERE record_type = 'WS_CONFIG' AND workspace_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS sanity_oa_rbac_registry_idx ON public.sanity_oa_data (record_type, workspace_key) WHERE record_type IN ('WS_PROJECT', 'WS_BLOCK') AND payload->>'registry_namespace' = 'oa-rbac-v1';
CREATE INDEX IF NOT EXISTS sanity_oa_report_version_eco_idx ON public.sanity_oa_data (workspace_version_ref, (payload->>'eco'), (payload->>'item_id')) WHERE record_type = 'WS_REPORT';
CREATE INDEX IF NOT EXISTS sanity_oa_report_unit_current_idx ON public.sanity_oa_data (workspace_version_ref, (payload->>'source_unit_key'), (payload->>'submitted_at') DESC NULLS LAST) WHERE record_type = 'WS_REPORT' AND payload->>'source_storage' = 'PARTS_V2';
CREATE INDEX IF NOT EXISTS sanity_oa_submission_reports_gin_idx ON public.sanity_oa_data USING gin ((state->'reports')) WHERE record_type = 'WS_SUBMISSION' AND state->>'delivery_state' = 'OA_STORED';
CREATE INDEX IF NOT EXISTS sanity_oa_group_proposal_latest_idx ON public.sanity_oa_data (workspace_pipeline_report_ref, (payload->>'group_id'), created_at DESC, workspace_key) WHERE record_type = 'WS_GROUP_REVIEW_PROPOSAL';
CREATE INDEX IF NOT EXISTS sanity_oa_cluster_event_rationales_gin_idx ON public.sanity_oa_data USING gin ((payload->'rationales')) WHERE record_type = 'WS_CLUSTER_EVENT';
