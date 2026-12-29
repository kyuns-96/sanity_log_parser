use memmap2::Mmap;
use pyo3::prelude::*;
use rustc_hash::FxHashMap;

pub(super) const PIN_DIR_INPUT: u8 = 1;
pub(super) const PIN_DIR_OUTPUT: u8 = 2;
pub(super) const PIN_DIR_INOUT: u8 = 3;

pub(super) const PIN_ROLE_DATA_IN: u8 = 1;
pub(super) const PIN_ROLE_DATA_OUT: u8 = 2;
pub(super) const PIN_ROLE_INOUT: u8 = 9;

#[inline]
pub fn code_to_pin_dir(code: u8) -> &'static str {
    match code {
        1 => "INPUT",
        2 => "OUTPUT",
        3 => "INOUT",
        _ => "UNKNOWN",
    }
}

#[inline]
pub fn code_to_pin_role(code: u8) -> &'static str {
    match code {
        1 => "DATA_IN",
        2 => "DATA_OUT",
        3 => "CLOCK",
        4 => "SELECT",
        5 => "ENABLE",
        6 => "RESET",
        7 => "SET",
        8 => "TIE",
        9 => "INOUT",
        _ => "UNKNOWN",
    }
}

#[inline]
pub fn code_to_logic_kind(code: u8) -> &'static str {
    match code {
        1 => "FF",
        2 => "LATCH",
        3 => "ICG",
        4 => "MUX",
        5 => "BUF",
        6 => "INV",
        7 => "AND",
        8 => "NAND",
        9 => "OR",
        10 => "NOR",
        11 => "XOR",
        12 => "XNOR",
        13 => "TIE_HI",
        14 => "TIE_LO",
        15 => "MACRO",
        16 => "COMBO",
        17 => "PORT_IN",
        18 => "PORT_OUT",
        19 => "PORT_INOUT",
        20 => "BUF_CHAIN",
        _ => "UNKNOWN",
    }
}

#[derive(Clone, Copy)]
pub(super) struct MmapSpan {
    pub(super) byte_off: usize,
    pub(super) count: usize,
}

#[derive(Clone, Copy)]
pub(super) struct MmapStrPool {
    pub(super) offsets_byte_off: usize,
    pub(super) count: usize,
    pub(super) data_byte_off: usize,
    pub(super) data_len: usize,
}

pub(super) struct FlatStrPool {
    pub(super) offsets: Vec<u64>,
    pub(super) data: Vec<u8>,
}

impl FlatStrPool {
    pub(super) fn with_capacity(count: usize, bytes: usize) -> Self {
        let mut offsets = Vec::with_capacity(count + 1);
        offsets.push(0);
        Self {
            offsets,
            data: Vec::with_capacity(bytes),
        }
    }

    #[inline]
    pub(super) fn len(&self) -> usize {
        self.offsets.len().saturating_sub(1)
    }

    #[inline]
    pub(super) fn push_bytes(&mut self, b: &[u8]) {
        self.data.extend_from_slice(b);
        self.offsets.push(self.data.len() as u64);
    }

    #[inline]
    pub(super) fn push_str(&mut self, s: &str) {
        self.push_bytes(s.as_bytes());
    }

    #[inline]
    pub(super) fn get_str(&self, i: usize) -> &str {
        let s = self.offsets[i] as usize;
        let e = self.offsets[i + 1] as usize;
        if s <= e && e <= self.data.len() {
            std::str::from_utf8(&self.data[s..e]).unwrap_or("")
        } else {
            ""
        }
    }

    fn heap_bytes(&self) -> usize {
        self.offsets.capacity() * std::mem::size_of::<u64>() + self.data.capacity()
    }
}

#[inline]
pub(super) fn pool_str_at<'a>(offsets: &[u64], data: &'a [u8], idx: usize) -> &'a str {
    let s = offsets[idx] as usize;
    let e = offsets[idx + 1] as usize;
    if s <= e && e <= data.len() {
        std::str::from_utf8(&data[s..e]).unwrap_or("")
    } else {
        ""
    }
}

#[inline]
pub(super) fn binary_search_str_pool(
    offsets: &[u64],
    data: &[u8],
    prefix_len: usize,
    target: &str,
) -> Option<usize> {
    let tb = target.as_bytes();
    let mut lo = 0usize;
    let mut hi = prefix_len;
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let s = offsets[mid] as usize;
        let e = offsets[mid + 1] as usize;
        let cur = if s <= e && e <= data.len() {
            &data[s..e]
        } else {
            &[]
        };
        match cur.cmp(tb) {
            std::cmp::Ordering::Less => lo = mid + 1,
            std::cmp::Ordering::Greater => hi = mid,
            std::cmp::Ordering::Equal => return Some(mid),
        }
    }
    None
}

pub(super) struct OwnedGraphData {
    pub(super) inst_names: FlatStrPool,
    pub(super) net_names: FlatStrPool,
    pub(super) inst_master_ids: Vec<u32>,
    pub(super) inst_logic_kinds: Vec<u8>,
    pub(super) inst_hier_ids: Vec<u32>,
    pub(super) inst_x_um: Vec<f32>,
    pub(super) inst_y_um: Vec<f32>,
    pub(super) inst_pin_offsets: Vec<u32>,
    pub(super) inst_pin_name_ids: Vec<u32>,
    pub(super) inst_pin_dir_roles: Vec<u8>,
    pub(super) inst_pin_net_ids: Vec<u32>,
    pub(super) net_const_vals: Vec<i8>,
    pub(super) net_is_clock: Vec<u8>,
    pub(super) net_drv_offsets: Vec<u32>,
    pub(super) net_drv_node: Vec<u32>,
    pub(super) net_drv_pin_id: Vec<u32>,
    pub(super) net_drv_dir_role: Vec<u8>,
    pub(super) net_ld_offsets: Vec<u32>,
    pub(super) net_ld_node: Vec<u32>,
    pub(super) net_ld_pin_id: Vec<u32>,
    pub(super) net_ld_dir_role: Vec<u8>,
}

impl OwnedGraphData {
    fn heap_bytes(&self) -> usize {
        self.inst_names.heap_bytes()
            + self.net_names.heap_bytes()
            + self.inst_master_ids.capacity() * 4
            + self.inst_logic_kinds.capacity()
            + self.inst_hier_ids.capacity() * 4
            + self.inst_x_um.capacity() * 4
            + self.inst_y_um.capacity() * 4
            + self.inst_pin_offsets.capacity() * 4
            + self.inst_pin_name_ids.capacity() * 4
            + self.inst_pin_dir_roles.capacity()
            + self.inst_pin_net_ids.capacity() * 4
            + self.net_const_vals.capacity()
            + self.net_is_clock.capacity()
            + self.net_drv_offsets.capacity() * 4
            + self.net_drv_node.capacity() * 4
            + self.net_drv_pin_id.capacity() * 4
            + self.net_drv_dir_role.capacity()
            + self.net_ld_offsets.capacity() * 4
            + self.net_ld_node.capacity() * 4
            + self.net_ld_pin_id.capacity() * 4
            + self.net_ld_dir_role.capacity()
    }
}

pub(super) struct MmapGraphData {
    pub(super) mmap: Mmap,
    pub(super) inst_names: MmapStrPool,
    pub(super) net_names: MmapStrPool,
    pub(super) inst_master_ids: MmapSpan,
    pub(super) inst_logic_kinds: MmapSpan,
    pub(super) inst_hier_ids: MmapSpan,
    pub(super) inst_x_um: MmapSpan,
    pub(super) inst_y_um: MmapSpan,
    pub(super) inst_pin_offsets: MmapSpan,
    pub(super) inst_pin_name_ids: MmapSpan,
    pub(super) inst_pin_dir_roles: MmapSpan,
    pub(super) inst_pin_net_ids: MmapSpan,
    pub(super) net_const_vals: MmapSpan,
    pub(super) net_is_clock: MmapSpan,
    pub(super) net_drv_offsets: MmapSpan,
    pub(super) net_drv_node: MmapSpan,
    pub(super) net_drv_pin_id: MmapSpan,
    pub(super) net_drv_dir_role: MmapSpan,
    pub(super) net_ld_offsets: MmapSpan,
    pub(super) net_ld_node: MmapSpan,
    pub(super) net_ld_pin_id: MmapSpan,
    pub(super) net_ld_dir_role: MmapSpan,
}

impl MmapGraphData {
    #[inline]
    fn slice_u8(&self, sp: MmapSpan) -> &[u8] {
        &self.mmap[sp.byte_off..sp.byte_off + sp.count]
    }
    #[inline]
    fn slice_i8(&self, sp: MmapSpan) -> &[i8] {
        if sp.count == 0 {
            return &[];
        }
        unsafe {
            std::slice::from_raw_parts(
                self.mmap.as_ptr().add(sp.byte_off) as *const i8,
                sp.count,
            )
        }
    }
    #[inline]
    fn slice_u32(&self, sp: MmapSpan) -> &[u32] {
        if sp.count == 0 {
            return &[];
        }
        unsafe {
            std::slice::from_raw_parts(
                self.mmap.as_ptr().add(sp.byte_off) as *const u32,
                sp.count,
            )
        }
    }
    #[inline]
    fn slice_f32(&self, sp: MmapSpan) -> &[f32] {
        if sp.count == 0 {
            return &[];
        }
        unsafe {
            std::slice::from_raw_parts(
                self.mmap.as_ptr().add(sp.byte_off) as *const f32,
                sp.count,
            )
        }
    }
    #[inline]
    fn pool_offsets(&self, p: MmapStrPool) -> &[u64] {
        unsafe {
            std::slice::from_raw_parts(
                self.mmap.as_ptr().add(p.offsets_byte_off) as *const u64,
                p.count + 1,
            )
        }
    }
    #[inline]
    fn pool_data(&self, p: MmapStrPool) -> &[u8] {
        &self.mmap[p.data_byte_off..p.data_byte_off + p.data_len]
    }
}

pub(super) enum GraphBacking {
    Owned(OwnedGraphData),
    Mmap(MmapGraphData),
}

/// Compact Rust CSR graph decoded directly from `DAFPNETL` v2 single-layer or overlay parts.
/// Backed either by contiguous `FlatStrPool` heap arrays (`Owned`) or zero-copy OS-shared `Mmap` (`NGSC0002`).
#[pyclass]
pub struct RsNetlistGraph {
    pub(crate) masters: Vec<String>,
    pub(crate) pin_names: Vec<String>,
    pub(crate) hierarchies: Vec<String>,
    pub(crate) sorted_net_prefix_len: usize,
    pub(crate) extra_net_index: FxHashMap<String, usize>,
    pub(crate) port_names: Vec<String>,
    pub(crate) port_dirs: Vec<u8>,
    pub(crate) port_nets: Vec<u32>,
    pub(crate) port_x_um: Vec<f32>,
    pub(crate) port_y_um: Vec<f32>,
    pub(crate) has_coords: bool,
    pub(super) backing: GraphBacking,
    // Pin offsets (sparse, macro pins)
    pub(crate) pin_offsets_um: FxHashMap<(u32, u32), (f32, f32)>,
    pub(crate) port_index: FxHashMap<String, u32>,
    pub(crate) pin_name_to_id: FxHashMap<String, u32>,
}

impl RsNetlistGraph {
    #[inline]
    pub(super) fn is_mmap(&self) -> bool {
        matches!(self.backing, GraphBacking::Mmap(_))
    }

    #[inline]
    pub(crate) fn inst_count(&self) -> usize {
        match &self.backing {
            GraphBacking::Owned(o) => o.inst_names.len(),
            GraphBacking::Mmap(m) => m.inst_names.count,
        }
    }

    #[inline]
    pub(crate) fn net_count(&self) -> usize {
        match &self.backing {
            GraphBacking::Owned(o) => o.net_names.len(),
            GraphBacking::Mmap(m) => m.net_names.count,
        }
    }

    #[inline]
    pub(super) fn inst_names_raw_pool(&self) -> (&[u64], &[u8]) {
        match &self.backing {
            GraphBacking::Owned(o) => (&o.inst_names.offsets, &o.inst_names.data),
            GraphBacking::Mmap(m) => (m.pool_offsets(m.inst_names), m.pool_data(m.inst_names)),
        }
    }

    #[inline]
    pub(super) fn net_names_raw_pool(&self) -> (&[u64], &[u8]) {
        match &self.backing {
            GraphBacking::Owned(o) => (&o.net_names.offsets, &o.net_names.data),
            GraphBacking::Mmap(m) => (m.pool_offsets(m.net_names), m.pool_data(m.net_names)),
        }
    }

    #[inline]
    pub(crate) fn inst_name_str(&self, idx: usize) -> &str {
        let (offs, data) = self.inst_names_raw_pool();
        pool_str_at(offs, data, idx)
    }

    #[inline]
    pub(crate) fn net_name_str(&self, idx: usize) -> &str {
        let (offs, data) = self.net_names_raw_pool();
        pool_str_at(offs, data, idx)
    }

    #[inline]
    pub(crate) fn find_inst_id_inner(&self, name: &str) -> Option<usize> {
        let (offs, data) = self.inst_names_raw_pool();
        binary_search_str_pool(offs, data, self.inst_count(), name)
    }

    #[inline]
    pub(crate) fn find_net_id_inner(&self, name: &str) -> Option<usize> {
        let (offs, data) = self.net_names_raw_pool();
        if let Some(idx) = binary_search_str_pool(offs, data, self.sorted_net_prefix_len, name) {
            return Some(idx);
        }
        self.extra_net_index.get(name).copied()
    }

    #[inline]
    pub(crate) fn inst_master_ids(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_master_ids,
            GraphBacking::Mmap(m) => m.slice_u32(m.inst_master_ids),
        }
    }
    #[inline]
    pub(crate) fn inst_logic_kinds(&self) -> &[u8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_logic_kinds,
            GraphBacking::Mmap(m) => m.slice_u8(m.inst_logic_kinds),
        }
    }
    #[inline]
    pub(crate) fn inst_hier_ids(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_hier_ids,
            GraphBacking::Mmap(m) => m.slice_u32(m.inst_hier_ids),
        }
    }
    #[inline]
    pub(crate) fn inst_x_um(&self) -> &[f32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_x_um,
            GraphBacking::Mmap(m) => m.slice_f32(m.inst_x_um),
        }
    }
    #[inline]
    pub(crate) fn inst_y_um(&self) -> &[f32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_y_um,
            GraphBacking::Mmap(m) => m.slice_f32(m.inst_y_um),
        }
    }
    #[inline]
    pub(crate) fn inst_pin_offsets(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_pin_offsets,
            GraphBacking::Mmap(m) => m.slice_u32(m.inst_pin_offsets),
        }
    }
    #[inline]
    pub(crate) fn inst_pin_name_ids(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_pin_name_ids,
            GraphBacking::Mmap(m) => m.slice_u32(m.inst_pin_name_ids),
        }
    }
    #[inline]
    pub(crate) fn inst_pin_dir_roles(&self) -> &[u8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_pin_dir_roles,
            GraphBacking::Mmap(m) => m.slice_u8(m.inst_pin_dir_roles),
        }
    }
    #[inline]
    pub(crate) fn inst_pin_net_ids(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.inst_pin_net_ids,
            GraphBacking::Mmap(m) => m.slice_u32(m.inst_pin_net_ids),
        }
    }
    #[inline]
    pub(crate) fn net_const_vals(&self) -> &[i8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_const_vals,
            GraphBacking::Mmap(m) => m.slice_i8(m.net_const_vals),
        }
    }
    #[inline]
    pub(crate) fn net_is_clock(&self) -> &[u8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_is_clock,
            GraphBacking::Mmap(m) => m.slice_u8(m.net_is_clock),
        }
    }
    #[inline]
    pub(crate) fn net_drv_offsets(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_drv_offsets,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_drv_offsets),
        }
    }
    #[inline]
    pub(crate) fn net_drv_node(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_drv_node,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_drv_node),
        }
    }
    #[inline]
    pub(crate) fn net_drv_pin_id(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_drv_pin_id,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_drv_pin_id),
        }
    }
    #[inline]
    pub(crate) fn net_drv_dir_role(&self) -> &[u8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_drv_dir_role,
            GraphBacking::Mmap(m) => m.slice_u8(m.net_drv_dir_role),
        }
    }
    #[inline]
    pub(crate) fn net_ld_offsets(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_ld_offsets,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_ld_offsets),
        }
    }
    #[inline]
    pub(crate) fn net_ld_node(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_ld_node,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_ld_node),
        }
    }
    #[inline]
    pub(crate) fn net_ld_pin_id(&self) -> &[u32] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_ld_pin_id,
            GraphBacking::Mmap(m) => m.slice_u32(m.net_ld_pin_id),
        }
    }
    #[inline]
    pub(crate) fn net_ld_dir_role(&self) -> &[u8] {
        match &self.backing {
            GraphBacking::Owned(o) => &o.net_ld_dir_role,
            GraphBacking::Mmap(m) => m.slice_u8(m.net_ld_dir_role),
        }
    }

    fn small_tables_heap_bytes(&self) -> usize {
        let str_vec_bytes = |v: &[String]| -> usize {
            v.len() * std::mem::size_of::<String>() + v.iter().map(|s| s.capacity()).sum::<usize>()
        };
        str_vec_bytes(&self.masters)
            + str_vec_bytes(&self.pin_names)
            + str_vec_bytes(&self.hierarchies)
            + str_vec_bytes(&self.port_names)
            + self.port_dirs.capacity()
            + self.port_nets.capacity() * 4
            + self.port_x_um.capacity() * 4
            + self.port_y_um.capacity() * 4
            + self.pin_offsets_um.capacity() * 24
            + self.port_index.capacity() * 40
            + self.pin_name_to_id.capacity() * 40
            + self.extra_net_index.capacity() * 48
    }

    pub(crate) fn private_heap_bytes(&self) -> usize {
        let small = self.small_tables_heap_bytes();
        match &self.backing {
            GraphBacking::Owned(o) => small + o.heap_bytes(),
            GraphBacking::Mmap(_) => small,
        }
    }
}
