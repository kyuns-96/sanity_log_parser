//! High-throughput Rust `DAFPNETL` v2 + Bounded-Depth Overlay decoder and compact CSR `RsNetlistGraph`.

mod cdc_decode;
mod flylines;
mod search;
mod snapshot_mmap;
mod storage;

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use std::collections::HashMap;

pub use storage::{code_to_logic_kind, code_to_pin_dir, code_to_pin_role, RsNetlistGraph};

#[cfg(all(target_os = "linux", target_env = "gnu"))]
extern "C" {
    fn malloc_trim(pad: usize) -> i32;
}

#[inline]
pub(super) fn maybe_malloc_trim() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        let _ = malloc_trim(0);
    }
}

/// Explicitly return unused glibc heap arena memory back to the OS (Linux GNU only; no-op elsewhere).
#[pyfunction]
pub fn malloc_trim_rs() -> bool {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        malloc_trim(0) != 0
    }
    #[cfg(not(all(target_os = "linux", target_env = "gnu")))]
    {
        false
    }
}

#[pymethods]
impl RsNetlistGraph {
    /// Decode single-layer or bounded-depth overlay `DAFPNETL` v2 CDC parts in Rayon parallel into compact CSR.
    #[staticmethod]
    #[pyo3(signature = (cdc_part_specs, orphan_rows, ports, die_bbox_um, has_coords, is_overlay, num_threads))]
    fn decode_from_parts_rs(
        py: Python<'_>,
        cdc_part_specs: &Bound<'_, PyList>,
        orphan_rows: Vec<(String, String, u8, f32, f32)>,
        ports: Vec<(String, u8, String, f32, f32)>,
        die_bbox_um: Option<(f64, f64, f64, f64)>,
        has_coords: bool,
        is_overlay: bool,
        num_threads: usize,
    ) -> PyResult<Self> {
        cdc_decode::decode_from_parts_impl(
            py,
            cdc_part_specs,
            orphan_rows,
            ports,
            die_bbox_um,
            has_coords,
            is_overlay,
            num_threads,
        )
    }

    fn n_insts(&self) -> usize {
        self.inst_count()
    }
    fn n_nets(&self) -> usize {
        self.net_count()
    }
    fn n_ports(&self) -> usize {
        self.port_names.len()
    }
    fn has_coords_flag(&self) -> bool {
        self.has_coords
    }
    fn is_mmap_backed(&self) -> bool {
        self.is_mmap()
    }
    fn memory_bytes(&self) -> usize {
        self.private_heap_bytes()
    }

    fn masters_list(&self) -> Vec<String> {
        self.masters.clone()
    }
    fn pin_names_list(&self) -> Vec<String> {
        self.pin_names.clone()
    }
    fn hierarchies_list(&self) -> Vec<String> {
        self.hierarchies.clone()
    }
    fn port_names_list(&self) -> Vec<String> {
        self.port_names.clone()
    }
    fn port_dirs_bytes<'py>(&self, py: Python<'py>) -> Py<PyBytes> {
        PyBytes::new(py, &self.port_dirs).unbind()
    }
    fn port_nets_u32_bytes<'py>(&self, py: Python<'py>) -> Py<PyBytes> {
        let mut out = Vec::with_capacity(self.port_nets.len() * 4);
        for &v in &self.port_nets {
            out.extend_from_slice(&v.to_le_bytes());
        }
        PyBytes::new(py, &out).unbind()
    }
    fn port_x_f32_bytes<'py>(&self, py: Python<'py>) -> Py<PyBytes> {
        let mut out = Vec::with_capacity(self.port_x_um.len() * 4);
        for &v in &self.port_x_um {
            out.extend_from_slice(&v.to_le_bytes());
        }
        PyBytes::new(py, &out).unbind()
    }
    fn port_y_f32_bytes<'py>(&self, py: Python<'py>) -> Py<PyBytes> {
        let mut out = Vec::with_capacity(self.port_y_um.len() * 4);
        for &v in &self.port_y_um {
            out.extend_from_slice(&v.to_le_bytes());
        }
        PyBytes::new(py, &out).unbind()
    }

    fn inst_name(&self, idx: usize) -> PyResult<String> {
        if idx >= self.inst_count() {
            return Err(PyValueError::new_err("inst_id out of range"));
        }
        Ok(self.inst_name_str(idx).to_owned())
    }
    fn net_name(&self, idx: usize) -> PyResult<String> {
        if idx >= self.net_count() {
            return Err(PyValueError::new_err("net_id out of range"));
        }
        Ok(self.net_name_str(idx).to_owned())
    }
    fn inst_master(&self, idx: usize) -> PyResult<String> {
        let mid = *self
            .inst_master_ids()
            .get(idx)
            .ok_or_else(|| PyValueError::new_err("inst_id out of range"))?
            as usize;
        Ok(self.masters[mid].clone())
    }
    fn inst_logic_kind(&self, idx: usize) -> PyResult<&'static str> {
        let lk = *self
            .inst_logic_kinds()
            .get(idx)
            .ok_or_else(|| PyValueError::new_err("inst_id out of range"))?;
        Ok(code_to_logic_kind(lk))
    }
    fn inst_logic_kind_code(&self, idx: usize) -> PyResult<u8> {
        self.inst_logic_kinds()
            .get(idx)
            .copied()
            .ok_or_else(|| PyValueError::new_err("inst_id out of range"))
    }
    fn inst_hier(&self, idx: usize) -> PyResult<String> {
        let hid = *self
            .inst_hier_ids()
            .get(idx)
            .ok_or_else(|| PyValueError::new_err("inst_id out of range"))?
            as usize;
        Ok(self.hierarchies[hid].clone())
    }
    fn inst_x(&self, idx: usize) -> PyResult<f32> {
        self.inst_x_um()
            .get(idx)
            .copied()
            .ok_or_else(|| PyValueError::new_err("inst_id out of range"))
    }
    fn inst_y(&self, idx: usize) -> PyResult<f32> {
        self.inst_y_um()
            .get(idx)
            .copied()
            .ok_or_else(|| PyValueError::new_err("inst_id out of range"))
    }
    fn net_const(&self, idx: usize) -> PyResult<i8> {
        self.net_const_vals()
            .get(idx)
            .copied()
            .ok_or_else(|| PyValueError::new_err("net_id out of range"))
    }
    fn net_is_clock_val(&self, idx: usize) -> PyResult<u8> {
        self.net_is_clock()
            .get(idx)
            .copied()
            .ok_or_else(|| PyValueError::new_err("net_id out of range"))
    }
    fn inst_pin_offset_um(&self, inst_id: u32, pin_name: &str) -> (f64, f64) {
        if self.pin_offsets_um.is_empty() || pin_name.is_empty() {
            return (0.0, 0.0);
        }
        let Some(&pid) = self.pin_name_to_id.get(pin_name) else {
            return (0.0, 0.0);
        };
        match self.pin_offsets_um.get(&(inst_id, pid)) {
            Some(&(dx, dy)) => (dx as f64, dy as f64),
            None => (0.0, 0.0),
        }
    }

    fn find_inst_id(&self, name: &str) -> Option<usize> {
        self.find_inst_id_inner(name)
    }
    fn find_net_id(&self, name: &str) -> Option<usize> {
        self.find_net_id_inner(name)
    }
    fn find_port_id(&self, name: &str) -> Option<usize> {
        self.port_index.get(name).map(|&id| id as usize)
    }

    /// Returns `[(pin_name, direction_str, role_str, net_id), ...]`.
    fn inst_pins_raw(&self, inst_id: usize) -> PyResult<Vec<(String, &'static str, &'static str, u32)>> {
        if inst_id >= self.inst_count() {
            return Err(PyValueError::new_err("inst_id out of range"));
        }
        let ipo = self.inst_pin_offsets();
        let ipn = self.inst_pin_name_ids();
        let ipdr = self.inst_pin_dir_roles();
        let ipnet = self.inst_pin_net_ids();
        let s = ipo[inst_id] as usize;
        let e = ipo[inst_id + 1] as usize;
        let mut out = Vec::with_capacity(e - s);
        for k in s..e {
            let dr = ipdr[k];
            out.push((
                self.pin_names[ipn[k] as usize].clone(),
                code_to_pin_dir((dr >> 4) & 0xF),
                code_to_pin_role(dr & 0xF),
                ipnet[k],
            ));
        }
        Ok(out)
    }

    /// Returns `[(is_port, node_id, pin_name, direction_str, role_str), ...]`.
    fn net_drivers_raw(
        &self,
        net_id: usize,
    ) -> PyResult<Vec<(bool, u32, String, &'static str, &'static str)>> {
        if net_id >= self.net_count() {
            return Err(PyValueError::new_err("net_id out of range"));
        }
        let ndo = self.net_drv_offsets();
        let ndn = self.net_drv_node();
        let ndp = self.net_drv_pin_id();
        let nddr = self.net_drv_dir_role();
        let s = ndo[net_id] as usize;
        let e = ndo[net_id + 1] as usize;
        let mut out = Vec::with_capacity(e - s);
        for k in s..e {
            let tagged = ndn[k];
            let is_port = (tagged & 0x8000_0000) != 0;
            let nid = tagged & 0x7FFF_FFFF;
            let pid = ndp[k] as usize;
            let pname = if is_port {
                self.port_names[pid].clone()
            } else {
                self.pin_names[pid].clone()
            };
            let dr = nddr[k];
            out.push((
                is_port,
                nid,
                pname,
                code_to_pin_dir((dr >> 4) & 0xF),
                code_to_pin_role(dr & 0xF),
            ));
        }
        Ok(out)
    }

    fn net_loads_raw(
        &self,
        net_id: usize,
    ) -> PyResult<Vec<(bool, u32, String, &'static str, &'static str)>> {
        if net_id >= self.net_count() {
            return Err(PyValueError::new_err("net_id out of range"));
        }
        let nlo = self.net_ld_offsets();
        let nln = self.net_ld_node();
        let nlp = self.net_ld_pin_id();
        let nldr = self.net_ld_dir_role();
        let s = nlo[net_id] as usize;
        let e = nlo[net_id + 1] as usize;
        let mut out = Vec::with_capacity(e - s);
        for k in s..e {
            let tagged = nln[k];
            let is_port = (tagged & 0x8000_0000) != 0;
            let nid = tagged & 0x7FFF_FFFF;
            let pid = nlp[k] as usize;
            let pname = if is_port {
                self.port_names[pid].clone()
            } else {
                self.pin_names[pid].clone()
            };
            let dr = nldr[k];
            out.push((
                is_port,
                nid,
                pname,
                code_to_pin_dir((dr >> 4) & 0xF),
                code_to_pin_role(dr & 0xF),
            ));
        }
        Ok(out)
    }

    fn net_driver_count(&self, net_id: usize) -> usize {
        if net_id >= self.net_count() {
            0
        } else {
            let ndo = self.net_drv_offsets();
            (ndo[net_id + 1] - ndo[net_id]) as usize
        }
    }

    fn net_load_count(&self, net_id: usize) -> usize {
        if net_id >= self.net_count() {
            0
        } else {
            let nlo = self.net_ld_offsets();
            (nlo[net_id + 1] - nlo[net_id]) as usize
        }
    }

    fn net_has_clock_load(&self, net_id: usize) -> bool {
        if net_id >= self.net_count() {
            return false;
        }
        if self.net_is_clock()[net_id] != 0 {
            return true;
        }
        let nlo = self.net_ld_offsets();
        let nldr = self.net_ld_dir_role();
        let s = nlo[net_id] as usize;
        let e = nlo[net_id + 1] as usize;
        for &dr in &nldr[s..e] {
            if (dr & 0xF) == 3 {
                return true;
            }
        }
        false
    }

    /// Native GIL-free Rust search matching `NetlistGraph.search()` semantics 100%.
    fn search<'py>(
        &self,
        py: Python<'py>,
        query: &str,
        kind: &str,
        limit: usize,
    ) -> PyResult<Py<PyList>> {
        search::search_impl(self, py, query, kind, limit)
    }

    /// Native GIL-free fallback suffix/case-insensitive search for `NetlistGraph.resolve_object()`.
    fn resolve_object_fallback(
        &self,
        py: Python<'_>,
        q: &str,
    ) -> Option<(String, usize, String, String)> {
        search::resolve_object_fallback_impl(self, py, q)
    }

    /// Native GIL-free paginated pin search for high-pin Macros/SRAMs (10,000+ pins in < 1ms).
    fn list_instance_pins_rs(
        &self,
        py: Python<'_>,
        inst_id: usize,
        query: &str,
        direction: &str,
        offset: usize,
        limit: usize,
    ) -> PyResult<(
        usize,
        usize,
        Vec<(String, &'static str, &'static str, String, usize, usize)>,
    )> {
        search::list_instance_pins_impl(self, py, inst_id, query, direction, offset, limit)
    }

    /// Atomically serialize this pre-built CSR graph to local disk (`NGSC0002`, 8-byte aligned for zero-copy `mmap`).
    fn save_snapshot_rs(&self, py: Python<'_>, path: &str) -> PyResult<u64> {
        snapshot_mmap::save_snapshot_impl(self, py, path)
    }

    /// Open a pre-built `NGSC0002` snapshot directly as a zero-copy OS-shared `mmap` (zero heap copy of CSR/strings).
    #[staticmethod]
    fn load_snapshot_rs(py: Python<'_>, path: &str) -> PyResult<Self> {
        snapshot_mmap::load_snapshot_impl(py, path)
    }

    /// Native GIL-free Fusion-Compiler-style Data Flyline BFS over compact Rust CSR arrays.
    #[pyo3(signature = (
        targets,
        mode = "through_combi",
        direction = "both",
        max_depth = 16,
        max_fanout = 512,
        max_lines = 600,
        include_clock = false,
        include_port = true,
        endpoint_kinds = None,
        min_distance_um = 0.0,
        bundle_by_module = false,
        scene_inst_xy = None,
        scene_port_xy = None,
        extra_coords_um = None,
        max_visited_per_target = 25_000
    ))]
    #[allow(clippy::too_many_arguments)]
    fn query_flylines_rs<'py>(
        &self,
        py: Python<'py>,
        targets: Vec<String>,
        mode: &str,
        direction: &str,
        max_depth: i32,
        max_fanout: i32,
        max_lines: i32,
        include_clock: bool,
        include_port: bool,
        endpoint_kinds: Option<Vec<String>>,
        min_distance_um: f64,
        bundle_by_module: bool,
        scene_inst_xy: Option<HashMap<String, (f64, f64)>>,
        scene_port_xy: Option<HashMap<String, (f64, f64)>>,
        extra_coords_um: Option<HashMap<String, (f64, f64)>>,
        max_visited_per_target: usize,
    ) -> PyResult<Py<PyDict>> {
        flylines::query_flylines_impl(
            self,
            py,
            targets,
            mode,
            direction,
            max_depth,
            max_fanout,
            max_lines,
            include_clock,
            include_port,
            endpoint_kinds,
            min_distance_um,
            bundle_by_module,
            scene_inst_xy,
            scene_port_xy,
            extra_coords_um,
            max_visited_per_target,
        )
    }
}
