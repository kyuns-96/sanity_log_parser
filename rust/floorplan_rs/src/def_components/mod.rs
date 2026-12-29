mod comp_scanner;
mod pack_builders;
mod section_index;

pub use comp_scanner::scan_def_components_rs;
pub use section_index::index_def_sections_rs;

pub(super) const CHUNK_GRID_SIZE: i64 = 64;
pub(super) const MODULE_TILE_GRID: usize = 64;
pub(super) const MODULE_TILE_COUNT: usize = MODULE_TILE_GRID * MODULE_TILE_GRID;
pub(super) const MAX_MOD_SAMPLES: usize = 1200;
pub(super) const MAX_HIER_NODES: usize = 4096;
pub(super) const MAX_NODE_DEPTH: usize = 64;
pub(super) const MAX_SIZE_TABLE_V2: usize = 16_383;
pub(super) const CELL_PACK_KIND_SHIFT: u16 = 14;
pub(super) const CELL_PACK_SIZE_MASK: u16 = 0x3FFF;
pub(super) const MAX_CHUNK_CELLS_PER_BLOCK: usize = 32_768;
pub(super) const MAX_PART_BODY_BYTES: usize = 3_670_016 - 16;

// CDC part targets for cell_pack & pin_pack (keep part count reasonable while maximizing ECO reuse)
pub(super) const CELL_PART_MIN_BYTES: usize = 24 * 1024;
pub(super) const CELL_PART_TARGET_BYTES: usize = 96 * 1024;

// CDC block targets for cell_name_pack
pub(super) const NAME_CDC_MIN_RAW: usize = 48 * 1024;
pub(super) const NAME_CDC_TARGET_RAW: usize = 192 * 1024;
pub(super) const NAME_CDC_MAX_RAW: usize = 512 * 1024;
pub(super) const NAME_CDC_MAX_CELLS: usize = 16_384;
pub(super) const NAME_CDC_MAX_PARENTS: usize = 1_024;

// CDC block targets for pmk_pack
pub(super) const PMK_CDC_MIN_RAW: usize = 32 * 1024;
pub(super) const PMK_CDC_TARGET_RAW: usize = 128 * 1024;
pub(super) const PMK_CDC_MAX_RAW: usize = 512 * 1024;
pub(super) const PMK_CDC_MAX_CELLS: usize = 16_384;
pub(super) const PMK_CDC_MAX_PARENTS: usize = 1_024;

pub(super) const PIN_TEMPLATE_NONE: u16 = 0xFFFF;
