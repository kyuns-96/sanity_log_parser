mod area_power_rs;
mod auto_place_metrics;
mod auto_place_types;
mod b2b_bay_place_rs;
mod cas_delta;
mod cell_pack_rs;
mod cone_rs;
mod cts;
mod dasan_rs;
mod def_components;
mod fp_png_render_rs;
mod lef_parse;
mod mbist_scan;
mod net_encode;
mod net_overlay;
mod net_query;
mod netlist_extract;
mod netlist_graph;
mod macro_dataflow;
mod macro_place_rs;
mod placement_anchors;
mod netlist_overlay;
mod nets_parse;
mod pack_encoders;
mod routing_rs;
mod sanity_rs;
mod scan_rs;
mod sdc_rs;
mod std_util_rs;
mod timing_rs;
mod top_partition_rs;
mod util;
mod verilog_rs;

use pyo3::prelude::*;

#[pymodule]
fn _floorplan_rs(m: &Bound<'_, PyModule>) -> PyResult<()> {
    // Existing NetRoute / CellPack / CTS scanners
    m.add_class::<nets_parse::RsNetRouteStore>()?;
    m.add_class::<net_overlay::RsOverlayDiffPlan>()?;
    m.add_function(wrap_pyfunction!(net_overlay::decode_net_route_chunk_into_arrays_rs, m)?)?;
    m.add_function(wrap_pyfunction!(net_query::decode_net_route_chunks_batch_rs, m)?)?;
    m.add_function(wrap_pyfunction!(net_query::pack_net_route_render_binary_rs, m)?)?;
    m.add_function(wrap_pyfunction!(net_query::hit_test_net_route_chunks_rs, m)?)?;
    m.add_function(wrap_pyfunction!(net_query::summarize_net_route_chunks_rs, m)?)?;
    m.add_function(wrap_pyfunction!(net_query::diff_net_route_chunks_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cell_pack_rs::encode_cell_pack_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cell_pack_rs::aggregate_cell_pack_composition_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cell_pack_rs::encode_cell_name_blocks_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cell_pack_rs::search_cell_name_blocks_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cts::scan_def_components_for_cts_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cts::scan_def_clock_nets_rs, m)?)?;
    m.add_function(wrap_pyfunction!(scan_rs::scan_def_components_for_scan_rs, m)?)?;

    // LEF macro, tech routing rules & Liberty cell metadata extractors
    m.add_function(wrap_pyfunction!(lef_parse::parse_lef_macros_rs, m)?)?;
    m.add_function(wrap_pyfunction!(lef_parse::parse_lef_tech_routing_rules_rs, m)?)?;
    m.add_function(wrap_pyfunction!(lef_parse::parse_lef_cell_meta_rs, m)?)?;
    m.add_function(wrap_pyfunction!(lef_parse::parse_liberty_cells_rs, m)?)?;

    // DEF Pass 1 section indexing + parallel COMPONENTS + direct CDC Cell/Name/Pin/PMK pack builders
    m.add_function(wrap_pyfunction!(def_components::index_def_sections_rs, m)?)?;
    m.add_function(wrap_pyfunction!(def_components::scan_def_components_rs, m)?)?;

    // MBIST NETS scanner & Top-DEF bus net scanner
    m.add_function(wrap_pyfunction!(mbist_scan::scan_def_mbist_nets_rs, m)?)?;
    m.add_function(wrap_pyfunction!(mbist_scan::solve_def_mbist_nets_rs, m)?)?;
    m.add_function(wrap_pyfunction!(mbist_scan::scan_top_def_nets_rs, m)?)?;

    // Unified Netlist (DEF + Verilog) -> DAFPNETL v2 CDC/CAS extractor & Bounded-Depth ECO Overlay
    m.add_function(wrap_pyfunction!(netlist_extract::build_def_netlist_pack_rs, m)?)?;
    m.add_function(wrap_pyfunction!(netlist_extract::encode_netlist_cdc_chunks_rs, m)?)?;
    m.add_class::<netlist_overlay::RsNetlistStore>()?;
    m.add_class::<netlist_overlay::RsNetlistOverlayPlan>()?;
    m.add_class::<netlist_graph::RsNetlistGraph>()?;
    m.add_function(wrap_pyfunction!(placement_anchors::macro_placement_anchors_rs, m)?)?;
    m.add_function(wrap_pyfunction!(macro_dataflow::macro_dataflow_rs, m)?)?;
    m.add_function(wrap_pyfunction!(netlist_graph::malloc_trim_rs, m)?)?;
    m.add_function(wrap_pyfunction!(netlist_overlay::parse_def_netlist_store_rs, m)?)?;
    m.add_function(wrap_pyfunction!(netlist_overlay::create_netlist_store_from_python_rs, m)?)?;

    // Universal DAFPDLT1 block-aware CAS binary delta + deterministic static-libz zlib/gzip & pure-Rust XZ/LZMA
    m.add_function(wrap_pyfunction!(cas_delta::zlib_compress_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::gzip_compress_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::zlib_decompress_bounded_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::gzip_decompress_bounded_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::xz_compress_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::xz_decompress_bounded_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::compute_cas_part_sketch_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::compute_cas_part_sketches_batch_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::encode_cas_delta_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::encode_cas_delta_batch_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::reconstruct_cas_delta_chain_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::reconstruct_cas_delta_chains_batch_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cas_delta::inspect_cas_delta_header_rs, m)?)?;

    // CTS clock net parser & parallel CTS block encoder
    m.add_function(wrap_pyfunction!(cts::parse_cts_clock_stmts_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cts::encode_cts_blocks_rs, m)?)?;

    // Routing / PMK / Pin / DAAP1 encoders
    m.add_function(wrap_pyfunction!(pack_encoders::encode_routing_layers_rs, m)?)?;
    m.add_function(wrap_pyfunction!(pack_encoders::encode_routing_tiles_rs, m)?)?;
    m.add_function(wrap_pyfunction!(pack_encoders::normalize_and_aggregate_routing_grids_rs, m)?)?;
    m.add_function(wrap_pyfunction!(pack_encoders::encode_pmk_blocks_rs, m)?)?;
    m.add_function(wrap_pyfunction!(pack_encoders::encode_pin_templates_rs, m)?)?;
    m.add_function(wrap_pyfunction!(pack_encoders::encode_front_coded_uvar_rs, m)?)?;
    m.add_function(wrap_pyfunction!(pack_encoders::decode_front_coded_uvar_rs, m)?)?;

    // Timing CSV / report_timing parsers + DATIM1 v1 & DATIM2 CDC/CAS encoders
    m.add_function(wrap_pyfunction!(timing_rs::parse_timing_endpoints_csv_rs, m)?)?;
    m.add_function(wrap_pyfunction!(timing_rs::parse_native_report_timing_rs, m)?)?;
    m.add_function(wrap_pyfunction!(timing_rs::parse_atlas_sta_batch_rs, m)?)?;
    m.add_function(wrap_pyfunction!(timing_rs::encode_timing_pack_v1_rs, m)?)?;
    m.add_function(wrap_pyfunction!(timing_rs::build_timing_pack_v2_cdc_rs, m)?)?;
    m.add_function(wrap_pyfunction!(timing_rs::validate_timing_pack_headers_batch_rs, m)?)?;

    // Area/Power DAAP1 lossless columnar encoder/decoder
    m.add_function(wrap_pyfunction!(area_power_rs::encode_daap_standalone_rs, m)?)?;
    m.add_function(wrap_pyfunction!(area_power_rs::encode_daap_power_layer_rs, m)?)?;
    m.add_function(wrap_pyfunction!(area_power_rs::decode_daap_rs, m)?)?;

    // Sanity log pre-clustering, CDC raw chunking, deterministic record IDs & snippet anchor scanning
    m.add_function(wrap_pyfunction!(sanity_rs::normalize_and_sign_records_rs, m)?)?;
    m.add_function(wrap_pyfunction!(sanity_rs::derive_sanity_record_ids_batch_rs, m)?)?;
    m.add_function(wrap_pyfunction!(sanity_rs::derive_sanity_record_ids_range_rs, m)?)?;
    m.add_function(wrap_pyfunction!(sanity_rs::cdc_split_and_pack_raw_rs, m)?)?;
    m.add_function(wrap_pyfunction!(sanity_rs::best_anchor_window_rs, m)?)?;
    m.add_function(wrap_pyfunction!(sanity_rs::best_anchor_windows_batch_rs, m)?)?;

    // P0 Circuit & CTS acceleration kernels: Verilog elaborator, SDC parser/index, Cone slicer, CTS extractor/builder
    m.add_function(wrap_pyfunction!(verilog_rs::elaborate_verilog_files_rs, m)?)?;
    m.add_function(wrap_pyfunction!(verilog_rs::elaborate_verilog_text_rs, m)?)?;
    m.add_function(wrap_pyfunction!(sdc_rs::parse_sdc_text_rs, m)?)?;
    m.add_function(wrap_pyfunction!(sdc_rs::parse_sdc_files_rs, m)?)?;
    m.add_class::<sdc_rs::RsSdcIndex>()?;
    m.add_function(wrap_pyfunction!(cone_rs::find_common_root_cause_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cone_rs::extract_cone_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cone_rs::list_net_endpoints_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cts::parse_cts_tsv_dump_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cts::scan_def_sram_recovery_nets_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cts::extract_cts_graph_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cts::build_cts_pack_rows_rs, m)?)?;

    // P1 Scan / Routing / Sanity DASAN1 + SecretGuard acceleration kernels
    m.add_function(wrap_pyfunction!(scan_rs::parse_scanchains_from_bytes_rs, m)?)?;
    m.add_function(wrap_pyfunction!(scan_rs::parse_scanchains_from_def_rs, m)?)?;
    m.add_function(wrap_pyfunction!(scan_rs::encode_scan_chain_polyline_rs, m)?)?;
    m.add_function(wrap_pyfunction!(scan_rs::compute_scan_chains_metrics_rs, m)?)?;
    m.add_function(wrap_pyfunction!(scan_rs::compute_occ_clustering_rs, m)?)?;
    m.add_function(wrap_pyfunction!(routing_rs::accumulate_def_routing_nets_rs, m)?)?;
    m.add_function(wrap_pyfunction!(routing_rs::parse_routing_dump_rs, m)?)?;
    m.add_function(wrap_pyfunction!(dasan_rs::encode_dasan_from_json_rs, m)?)?;
    m.add_function(wrap_pyfunction!(dasan_rs::decode_dasan_to_json_rs, m)?)?;
    m.add_function(wrap_pyfunction!(dasan_rs::check_public_json_bytes_rs, m)?)?;
    m.add_function(wrap_pyfunction!(dasan_rs::unpack_source_part_bytes_rs, m)?)?;

    // Spatial STD-cell Utilization engine for Area/Power <-> Floorplan module evaluation
    m.add_class::<std_util_rs::RsStdUtilContext>()?;

    // Top Partitioning & Clean-Slate Macro Placement Automation kernels (Phases 1-2)
    m.add_function(wrap_pyfunction!(auto_place_types::parse_pdn_spec_rs, m)?)?;
    m.add_function(wrap_pyfunction!(auto_place_types::build_auto_placement_input_rs, m)?)?;
    m.add_function(wrap_pyfunction!(auto_place_metrics::evaluate_placement_metrics_rs, m)?)?;
    m.add_function(wrap_pyfunction!(macro_place_rs::run_macro_placement_rs, m)?)?;
    m.add_function(wrap_pyfunction!(macro_place_rs::legalize_macro_placement_rs, m)?)?;
    m.add_function(wrap_pyfunction!(top_partition_rs::run_top_partition_shaping_rs, m)?)?;
    // Golden-10 VLM + B2B Bay/Bank kernels & Pure-Rust Diagnostic PNG Renderer + PINT v1 Decoder
    m.add_function(wrap_pyfunction!(fp_png_render_rs::decode_pin_templates_summary_rs, m)?)?;
    m.add_function(wrap_pyfunction!(fp_png_render_rs::render_floorplan_diagnostic_png_rs, m)?)?;
    m.add_function(wrap_pyfunction!(fp_png_render_rs::render_floorplan_composite_png_rs, m)?)?;
    m.add_function(wrap_pyfunction!(b2b_bay_place_rs::extract_golden_fp_profile_rs, m)?)?;
    m.add_function(wrap_pyfunction!(b2b_bay_place_rs::analyze_block_bays_and_banks_rs, m)?)?;
    m.add_function(wrap_pyfunction!(b2b_bay_place_rs::run_b2b_bay_placement_rs, m)?)?;
    m.add_function(wrap_pyfunction!(b2b_bay_place_rs::rank_golden_profiles_rs, m)?)?;
    m.add_function(wrap_pyfunction!(b2b_bay_place_rs::build_deterministic_b2b_plans_rs, m)?)?;
    Ok(())
}
