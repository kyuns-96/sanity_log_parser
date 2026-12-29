//! High-throughput Rust CTS Extraction, DEF Scanning & Pack Assembly Kernels (`cts`):
//!
//! - `classify`: Clock cell, pin, and master role classification helpers.
//! - `tsv_dump`: Streaming `.tsv`/`.tsv.gz` CTS dump parser (`parse_cts_tsv_dump_rs`).
//! - `def_scan`: Parallel mmap/gz DEF `COMPONENTS`/`NETS` scanners and shared `ROUTED` segment
//!   parser (`scan_def_components_for_cts_rs`, `scan_def_clock_nets_rs`,
//!   `parse_cts_clock_stmts_rs`, `scan_def_sram_recovery_nets_rs`).
//! - `pin_spatial`: Routed-segment endpoint grid index and LEF pin coordinate transformer.
//! - `graph_bfs`: GIL-free DEF clock-tree graph builder, SDC `clock_specs` matcher, Kahn
//!   topological scheduler, and diagnostic unmatched-net BFS (`extract_cts_graph_rs`).
//! - `pack_builder`: Full `build_cts_pack_from_raw` compute core (`build_cts_pack_rows_rs`) and
//!   parallel columnar zlib block encoder (`encode_cts_blocks_rs`).

mod classify;
mod def_scan;
mod graph_bfs;
mod pack_builder;
mod pin_spatial;
mod tsv_dump;

pub use def_scan::{
    parse_cts_clock_stmts_rs, scan_def_clock_nets_rs, scan_def_components_for_cts_rs,
    scan_def_sram_recovery_nets_rs,
};
pub use graph_bfs::extract_cts_graph_rs;
pub use pack_builder::{build_cts_pack_rows_rs, encode_cts_blocks_rs};
pub use tsv_dump::parse_cts_tsv_dump_rs;

pub(super) const CTS_NO_TIMING_I32: i32 = -2_147_483_648;
pub(super) const CTS_NO_SKEW_I16: i16 = -32_768;
pub(super) const CTS_NO_BOUND: u16 = 65_535;
pub(super) const CTS_NO_SKEW_GROUP: u16 = 65_535;

pub(super) const CTS_ROLE_ROOT: u8 = 0;
pub(super) const CTS_ROLE_BUF: u8 = 1;
pub(super) const CTS_ROLE_INV: u8 = 2;
pub(super) const CTS_ROLE_ICG: u8 = 3;
pub(super) const CTS_ROLE_MUX: u8 = 4;
pub(super) const CTS_ROLE_DIV: u8 = 5;
pub(super) const CTS_ROLE_LOGIC: u8 = 6;

pub(super) const CTS_NODE_FLAG_RECONVERGENT: u8 = 1 << 0;
pub(super) const CTS_NODE_FLAG_OUT_OF_BOUND: u8 = 1 << 1;
pub(super) const CTS_NODE_FLAG_SLEW_VIOL: u8 = 1 << 2;

pub(super) const CTS_SINK_FLAG_MACRO_CLK: u8 = 1 << 0;
pub(super) const CTS_SINK_FLAG_LATCH: u8 = 1 << 1;
pub(super) const CTS_SINK_FLAG_OUT_OF_BOUND: u8 = 1 << 2;
pub(super) const CTS_SINK_FLAG_SKEW_OUTLIER: u8 = 1 << 3;
pub(super) const CTS_SINK_FLAG_SLEW_VIOL: u8 = 1 << 4;

pub(super) const CTS_ROUTE_FLAG_TRUNK: u8 = 1 << 0;
pub(super) const CTS_ROUTE_FLAG_LEAF: u8 = 1 << 1;
pub(super) const CTS_ROUTE_FLAG_NDR: u8 = 1 << 2;
pub(super) const CTS_ROUTE_FLAG_SHIELD: u8 = 1 << 3;

/// Row tuple for CTS nodes:
/// (node_id, parent_id, arrival_0p1ps, sink_count, clock_id, skew_group_id, x_q, y_q, slew_0p1ps, fanout, bound_id, depth, role, flags)
pub(super) type CtsNodeRow = (u32, i32, i32, u32, u16, u16, u16, u16, u16, u16, u16, u8, u8, u8);
/// Row tuple for CTS sinks:
/// (parent_node_id, arrival_0p1ps, clock_id, skew_group_id, x_q, y_q, skew_0p1ps, slew_0p1ps, bound_id, depth, flags)
pub(super) type CtsSinkRow = (i32, i32, u16, u16, u16, u16, i16, u16, u16, u8, u8);
/// Row tuple for CTS routes:
/// (clock_id, x0_q, y0_q, x1_q, y1_q, depth, layer_idx, width_idx, flags)
pub(super) type CtsRouteRow = (u16, u16, u16, u16, u16, u8, u8, u8, u8);
