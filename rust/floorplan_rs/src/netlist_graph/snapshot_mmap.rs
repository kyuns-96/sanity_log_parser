use memmap2::Mmap;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use rustc_hash::FxHashMap;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;

use super::storage::{
    pool_str_at, GraphBacking, MmapGraphData, MmapSpan, MmapStrPool, RsNetlistGraph,
};

const NGSC_MAGIC: &[u8; 8] = b"NGSC0002";
const NGSC_FOOTER: &[u8; 8] = b"NGSCEND2";

#[cfg(not(target_endian = "little"))]
compile_error!("NGSC0002 zero-copy mmap requires a little-endian target.");

struct CountingWriter<W: Write> {
    inner: W,
    written: usize,
}

impl<W: Write> CountingWriter<W> {
    fn new(inner: W) -> Self {
        Self { inner, written: 0 }
    }

    fn write_all_checked(&mut self, buf: &[u8]) -> Result<(), String> {
        self.inner
            .write_all(buf)
            .map_err(|e| format!("NGSC write error: {e}"))?;
        self.written += buf.len();
        Ok(())
    }

    fn pad_to_8(&mut self) -> Result<(), String> {
        let rem = self.written & 7;
        if rem != 0 {
            let pad = [0u8; 8];
            self.write_all_checked(&pad[..8 - rem])?;
        }
        Ok(())
    }

    fn write_u64_le(&mut self, v: u64) -> Result<(), String> {
        self.write_all_checked(&v.to_le_bytes())
    }

    fn flush_checked(&mut self) -> Result<(), String> {
        self.inner
            .flush()
            .map_err(|e| format!("NGSC flush error: {e}"))
    }
}

fn write_str_vec_c<W: Write>(w: &mut CountingWriter<W>, items: &[String]) -> Result<(), String> {
    let total_bytes: u64 = items.iter().map(|s| s.len() as u64).sum();
    w.write_u64_le(items.len() as u64)?;
    w.write_u64_le(total_bytes)?;
    let mut off = 0u64;
    w.write_u64_le(0)?;
    for s in items {
        off += s.len() as u64;
        w.write_u64_le(off)?;
    }
    for s in items {
        w.write_all_checked(s.as_bytes())?;
    }
    Ok(())
}

fn write_u8_slice_c<W: Write>(w: &mut CountingWriter<W>, items: &[u8]) -> Result<(), String> {
    w.write_u64_le(items.len() as u64)?;
    w.write_all_checked(items)
}

fn write_u32_slice_c<W: Write>(w: &mut CountingWriter<W>, items: &[u32]) -> Result<(), String> {
    w.write_u64_le(items.len() as u64)?;
    if !items.is_empty() {
        let bytes = unsafe {
            std::slice::from_raw_parts(
                items.as_ptr() as *const u8,
                items.len() * std::mem::size_of::<u32>(),
            )
        };
        w.write_all_checked(bytes)?;
    }
    Ok(())
}

fn write_f32_slice_c<W: Write>(w: &mut CountingWriter<W>, items: &[f32]) -> Result<(), String> {
    w.write_u64_le(items.len() as u64)?;
    if !items.is_empty() {
        let bytes = unsafe {
            std::slice::from_raw_parts(
                items.as_ptr() as *const u8,
                items.len() * std::mem::size_of::<f32>(),
            )
        };
        w.write_all_checked(bytes)?;
    }
    Ok(())
}

fn write_aligned_u8_section<W: Write>(
    w: &mut CountingWriter<W>,
    items: &[u8],
) -> Result<(), String> {
    w.pad_to_8()?;
    w.write_u64_le(items.len() as u64)?;
    w.write_all_checked(items)
}

fn write_aligned_i8_section<W: Write>(
    w: &mut CountingWriter<W>,
    items: &[i8],
) -> Result<(), String> {
    w.pad_to_8()?;
    w.write_u64_le(items.len() as u64)?;
    if !items.is_empty() {
        let bytes =
            unsafe { std::slice::from_raw_parts(items.as_ptr() as *const u8, items.len()) };
        w.write_all_checked(bytes)?;
    }
    Ok(())
}

fn write_aligned_u32_section<W: Write>(
    w: &mut CountingWriter<W>,
    items: &[u32],
) -> Result<(), String> {
    w.pad_to_8()?;
    w.write_u64_le(items.len() as u64)?;
    if !items.is_empty() {
        let bytes = unsafe {
            std::slice::from_raw_parts(
                items.as_ptr() as *const u8,
                items.len() * std::mem::size_of::<u32>(),
            )
        };
        w.write_all_checked(bytes)?;
    }
    Ok(())
}

fn write_aligned_f32_section<W: Write>(
    w: &mut CountingWriter<W>,
    items: &[f32],
) -> Result<(), String> {
    w.pad_to_8()?;
    w.write_u64_le(items.len() as u64)?;
    if !items.is_empty() {
        let bytes = unsafe {
            std::slice::from_raw_parts(
                items.as_ptr() as *const u8,
                items.len() * std::mem::size_of::<f32>(),
            )
        };
        w.write_all_checked(bytes)?;
    }
    Ok(())
}

fn write_aligned_str_pool_section<W: Write>(
    w: &mut CountingWriter<W>,
    offsets: &[u64],
    data: &[u8],
) -> Result<(), String> {
    let cnt = offsets.len().saturating_sub(1);
    w.pad_to_8()?;
    w.write_u64_le(cnt as u64)?;
    w.write_u64_le(data.len() as u64)?;
    let off_bytes = unsafe {
        std::slice::from_raw_parts(
            offsets.as_ptr() as *const u8,
            offsets.len() * std::mem::size_of::<u64>(),
        )
    };
    w.write_all_checked(off_bytes)?;
    w.write_all_checked(data)
}

#[inline]
fn read_u64_le(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    if 8 > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC snapshot header/count.".to_string());
    }
    let v = u64::from_le_bytes(data[*pos..*pos + 8].try_into().unwrap());
    *pos += 8;
    Ok(v)
}

#[inline]
fn skip_pad_to_8(data: &[u8], pos: &mut usize) -> Result<(), String> {
    let rem = *pos & 7;
    if rem != 0 {
        let pad = 8 - rem;
        if pad > data.len().saturating_sub(*pos) {
            return Err("Truncated NGSC alignment padding.".to_string());
        }
        *pos += pad;
    }
    Ok(())
}

fn read_str_vec(data: &[u8], pos: &mut usize) -> Result<Vec<String>, String> {
    let cnt = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC string count overflow.".to_string())?;
    let total_bytes = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC string blob overflow.".to_string())?;
    let off_bytes = (cnt + 1)
        .checked_mul(8)
        .ok_or_else(|| "NGSC string offset table overflow.".to_string())?;
    if off_bytes > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC string offsets.".to_string());
    }
    let off_slice = &data[*pos..*pos + off_bytes];
    *pos += off_bytes;
    if total_bytes > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC string blob.".to_string());
    }
    let blob = std::str::from_utf8(&data[*pos..*pos + total_bytes])
        .map_err(|e| format!("Invalid UTF-8 in NGSC string blob: {e}"))?;
    *pos += total_bytes;

    let mut offsets = Vec::with_capacity(cnt + 1);
    for ch in off_slice.chunks_exact(8) {
        let o = usize::try_from(u64::from_le_bytes(ch.try_into().unwrap()))
            .map_err(|_| "NGSC string offset overflow.".to_string())?;
        if o > total_bytes {
            return Err("NGSC string offset out of bounds.".to_string());
        }
        offsets.push(o);
    }
    for i in 0..cnt {
        if offsets[i] > offsets[i + 1] || !blob.is_char_boundary(offsets[i]) {
            return Err("Corrupt NGSC string boundary.".to_string());
        }
    }
    let mut out = Vec::with_capacity(cnt);
    for i in 0..cnt {
        out.push(blob[offsets[i]..offsets[i + 1]].to_owned());
    }
    Ok(out)
}

fn read_u8_vec(data: &[u8], pos: &mut usize) -> Result<Vec<u8>, String> {
    let cnt = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC u8 count overflow.".to_string())?;
    if cnt > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC u8 vector.".to_string());
    }
    let out = data[*pos..*pos + cnt].to_vec();
    *pos += cnt;
    Ok(out)
}

fn read_u32_vec(data: &[u8], pos: &mut usize) -> Result<Vec<u32>, String> {
    let cnt = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC u32 count overflow.".to_string())?;
    let nbytes = cnt
        .checked_mul(4)
        .ok_or_else(|| "NGSC u32 byte overflow.".to_string())?;
    if nbytes > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC u32 vector.".to_string());
    }
    let out: Vec<u32> = data[*pos..*pos + nbytes]
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes(c.try_into().unwrap()))
        .collect();
    *pos += nbytes;
    Ok(out)
}

fn read_f32_vec(data: &[u8], pos: &mut usize) -> Result<Vec<f32>, String> {
    let cnt = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC f32 count overflow.".to_string())?;
    let nbytes = cnt
        .checked_mul(4)
        .ok_or_else(|| "NGSC f32 byte overflow.".to_string())?;
    if nbytes > data.len().saturating_sub(*pos) {
        return Err("Truncated NGSC f32 vector.".to_string());
    }
    let out: Vec<f32> = data[*pos..*pos + nbytes]
        .chunks_exact(4)
        .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
        .collect();
    *pos += nbytes;
    Ok(out)
}

fn read_aligned_span<T>(data: &[u8], pos: &mut usize) -> Result<MmapSpan, String> {
    skip_pad_to_8(data, pos)?;
    let count = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC aligned section count overflow.".to_string())?;
    let byte_off = *pos;
    let nbytes = count
        .checked_mul(std::mem::size_of::<T>())
        .ok_or_else(|| "NGSC aligned section byte overflow.".to_string())?;
    if nbytes > data.len().saturating_sub(byte_off) {
        return Err("Truncated NGSC aligned section.".to_string());
    }
    let align = std::mem::align_of::<T>();
    if count > 0 && ((data.as_ptr() as usize).wrapping_add(byte_off)) % align != 0 {
        return Err("Misaligned NGSC mmap section.".to_string());
    }
    *pos += nbytes;
    Ok(MmapSpan { byte_off, count })
}

fn read_aligned_str_pool(data: &[u8], pos: &mut usize) -> Result<MmapStrPool, String> {
    skip_pad_to_8(data, pos)?;
    let count = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC string pool count overflow.".to_string())?;
    let data_len = usize::try_from(read_u64_le(data, pos)?)
        .map_err(|_| "NGSC string pool byte overflow.".to_string())?;
    let offsets_byte_off = *pos;
    let off_count = count
        .checked_add(1)
        .ok_or_else(|| "NGSC string pool offset count overflow.".to_string())?;
    let off_bytes = off_count
        .checked_mul(8)
        .ok_or_else(|| "NGSC string pool offset bytes overflow.".to_string())?;
    if off_bytes > data.len().saturating_sub(offsets_byte_off) {
        return Err("Truncated NGSC string pool offsets.".to_string());
    }
    if ((data.as_ptr() as usize).wrapping_add(offsets_byte_off)) % std::mem::align_of::<u64>() != 0
    {
        return Err("Misaligned NGSC string pool offsets.".to_string());
    }
    *pos += off_bytes;
    let data_byte_off = *pos;
    if data_len > data.len().saturating_sub(data_byte_off) {
        return Err("Truncated NGSC string pool bytes.".to_string());
    }
    *pos += data_len;
    let first_off =
        u64::from_le_bytes(data[offsets_byte_off..offsets_byte_off + 8].try_into().unwrap());
    let last_pos = offsets_byte_off + count * 8;
    let last_off = u64::from_le_bytes(data[last_pos..last_pos + 8].try_into().unwrap());
    if first_off != 0 || last_off != data_len as u64 {
        return Err("Corrupt NGSC string pool offset bounds.".to_string());
    }
    Ok(MmapStrPool {
        offsets_byte_off,
        count,
        data_byte_off,
        data_len,
    })
}

pub(super) fn save_snapshot_impl(
    graph: &RsNetlistGraph,
    py: Python<'_>,
    path: &str,
) -> PyResult<u64> {
    let path_owned = path.to_string();
    py.allow_threads(|| -> Result<u64, String> {
        let dst = Path::new(&path_owned);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("NGSC mkdir error: {e}"))?;
        }
        let pid = std::process::id();
        let tid = format!("{:?}", std::thread::current().id())
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .collect::<String>();
        let tmp_path = format!("{path_owned}.tmp.{pid}.{tid}");
        let write_res = (|| -> Result<u64, String> {
            let file =
                File::create(&tmp_path).map_err(|e| format!("NGSC create error: {e}"))?;
            let mut w = CountingWriter::new(BufWriter::with_capacity(1024 * 1024, file));
            w.write_all_checked(NGSC_MAGIC)?;
            let hdr_flags = [
                1u8,
                if graph.has_coords { 1u8 } else { 0u8 },
                0,
                0,
                0,
                0,
                0,
                0,
            ];
            w.write_all_checked(&hdr_flags)?;
            w.write_u64_le(graph.sorted_net_prefix_len as u64)?;
            write_str_vec_c(&mut w, &graph.masters)?;
            write_str_vec_c(&mut w, &graph.pin_names)?;
            write_str_vec_c(&mut w, &graph.hierarchies)?;
            write_str_vec_c(&mut w, &graph.port_names)?;
            write_u8_slice_c(&mut w, &graph.port_dirs)?;
            write_u32_slice_c(&mut w, &graph.port_nets)?;
            write_f32_slice_c(&mut w, &graph.port_x_um)?;
            write_f32_slice_c(&mut w, &graph.port_y_um)?;
            w.write_u64_le(graph.pin_offsets_um.len() as u64)?;
            let mut po_buf = [0u8; 16];
            for (&(iid, pid_k), &(dx, dy)) in &graph.pin_offsets_um {
                po_buf[0..4].copy_from_slice(&iid.to_le_bytes());
                po_buf[4..8].copy_from_slice(&pid_k.to_le_bytes());
                po_buf[8..12].copy_from_slice(&dx.to_le_bytes());
                po_buf[12..16].copy_from_slice(&dy.to_le_bytes());
                w.write_all_checked(&po_buf)?;
            }
            let (inst_offs, inst_data) = graph.inst_names_raw_pool();
            let (net_offs, net_data) = graph.net_names_raw_pool();
            write_aligned_str_pool_section(&mut w, inst_offs, inst_data)?;
            write_aligned_str_pool_section(&mut w, net_offs, net_data)?;
            write_aligned_u32_section(&mut w, graph.inst_master_ids())?;
            write_aligned_u8_section(&mut w, graph.inst_logic_kinds())?;
            write_aligned_u32_section(&mut w, graph.inst_hier_ids())?;
            write_aligned_f32_section(&mut w, graph.inst_x_um())?;
            write_aligned_f32_section(&mut w, graph.inst_y_um())?;
            write_aligned_u32_section(&mut w, graph.inst_pin_offsets())?;
            write_aligned_u32_section(&mut w, graph.inst_pin_name_ids())?;
            write_aligned_u8_section(&mut w, graph.inst_pin_dir_roles())?;
            write_aligned_u32_section(&mut w, graph.inst_pin_net_ids())?;
            write_aligned_i8_section(&mut w, graph.net_const_vals())?;
            write_aligned_u8_section(&mut w, graph.net_is_clock())?;
            write_aligned_u32_section(&mut w, graph.net_drv_offsets())?;
            write_aligned_u32_section(&mut w, graph.net_drv_node())?;
            write_aligned_u32_section(&mut w, graph.net_drv_pin_id())?;
            write_aligned_u8_section(&mut w, graph.net_drv_dir_role())?;
            write_aligned_u32_section(&mut w, graph.net_ld_offsets())?;
            write_aligned_u32_section(&mut w, graph.net_ld_node())?;
            write_aligned_u32_section(&mut w, graph.net_ld_pin_id())?;
            write_aligned_u8_section(&mut w, graph.net_ld_dir_role())?;
            w.write_all_checked(NGSC_FOOTER)?;
            w.flush_checked()?;
            Ok(w.written as u64)
        })();
        match write_res {
            Ok(sz) => {
                fs::rename(&tmp_path, dst).map_err(|e| {
                    let _ = fs::remove_file(&tmp_path);
                    format!("NGSC rename error: {e}")
                })?;
                Ok(sz)
            }
            Err(err) => {
                let _ = fs::remove_file(&tmp_path);
                Err(err)
            }
        }
    })
    .map_err(PyValueError::new_err)
}

pub(super) fn load_snapshot_impl(py: Python<'_>, path: &str) -> PyResult<RsNetlistGraph> {
    let path_owned = path.to_string();
    py.allow_threads(|| -> Result<RsNetlistGraph, String> {
        let file = File::open(&path_owned).map_err(|e| format!("NGSC open error: {e}"))?;
        let mmap = unsafe { Mmap::map(&file).map_err(|e| format!("NGSC mmap error: {e}"))? };
        let (
            has_coords,
            sorted_net_prefix_len,
            masters,
            pin_names,
            hierarchies,
            port_names,
            port_dirs,
            port_nets,
            port_x_um,
            port_y_um,
            pin_offsets_um,
            inst_names_sp,
            net_names_sp,
            inst_master_ids_sp,
            inst_logic_kinds_sp,
            inst_hier_ids_sp,
            inst_x_um_sp,
            inst_y_um_sp,
            inst_pin_offsets_sp,
            inst_pin_name_ids_sp,
            inst_pin_dir_roles_sp,
            inst_pin_net_ids_sp,
            net_const_vals_sp,
            net_is_clock_sp,
            net_drv_offsets_sp,
            net_drv_node_sp,
            net_drv_pin_id_sp,
            net_drv_dir_role_sp,
            net_ld_offsets_sp,
            net_ld_node_sp,
            net_ld_pin_id_sp,
            net_ld_dir_role_sp,
            extra_net_index,
            port_index,
            pin_name_to_id,
        ) = {
            let data: &[u8] = &mmap;
            if data.len() < 32 || &data[0..8] != NGSC_MAGIC {
                return Err("Invalid or outdated NGSC snapshot magic.".to_string());
            }
            if &data[data.len() - 8..] != NGSC_FOOTER {
                return Err("Truncated or corrupt NGSC snapshot footer.".to_string());
            }
            let payload = &data[..data.len() - 8];
            if payload[8] != 1 {
                return Err("Unsupported NGSC endianness.".to_string());
            }
            let has_coords = payload[9] != 0;
            let mut pos = 16usize;
            let sorted_net_prefix_len = usize::try_from(read_u64_le(payload, &mut pos)?)
                .map_err(|_| "NGSC sorted_net_prefix_len overflow.".to_string())?;
            let masters = read_str_vec(payload, &mut pos)?;
            let pin_names = read_str_vec(payload, &mut pos)?;
            let hierarchies = read_str_vec(payload, &mut pos)?;
            let port_names = read_str_vec(payload, &mut pos)?;
            let port_dirs = read_u8_vec(payload, &mut pos)?;
            let port_nets = read_u32_vec(payload, &mut pos)?;
            let port_x_um = read_f32_vec(payload, &mut pos)?;
            let port_y_um = read_f32_vec(payload, &mut pos)?;

            let po_cnt = usize::try_from(read_u64_le(payload, &mut pos)?)
                .map_err(|_| "NGSC pin_offsets count overflow.".to_string())?;
            let po_bytes = po_cnt
                .checked_mul(16)
                .ok_or_else(|| "NGSC pin_offsets byte overflow.".to_string())?;
            if po_bytes > payload.len().saturating_sub(pos) {
                return Err("Truncated NGSC pin_offsets.".to_string());
            }
            let mut pin_offsets_um: FxHashMap<(u32, u32), (f32, f32)> = FxHashMap::default();
            pin_offsets_um.reserve(po_cnt);
            for ch in payload[pos..pos + po_bytes].chunks_exact(16) {
                let iid = u32::from_le_bytes(ch[0..4].try_into().unwrap());
                let pid_k = u32::from_le_bytes(ch[4..8].try_into().unwrap());
                let dx = f32::from_le_bytes(ch[8..12].try_into().unwrap());
                let dy = f32::from_le_bytes(ch[12..16].try_into().unwrap());
                pin_offsets_um.insert((iid, pid_k), (dx, dy));
            }
            pos += po_bytes;

            let inst_names_sp = read_aligned_str_pool(payload, &mut pos)?;
            let net_names_sp = read_aligned_str_pool(payload, &mut pos)?;
            let inst_master_ids_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let inst_logic_kinds_sp = read_aligned_span::<u8>(payload, &mut pos)?;
            let inst_hier_ids_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let inst_x_um_sp = read_aligned_span::<f32>(payload, &mut pos)?;
            let inst_y_um_sp = read_aligned_span::<f32>(payload, &mut pos)?;
            let inst_pin_offsets_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let inst_pin_name_ids_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let inst_pin_dir_roles_sp = read_aligned_span::<u8>(payload, &mut pos)?;
            let inst_pin_net_ids_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let net_const_vals_sp = read_aligned_span::<i8>(payload, &mut pos)?;
            let net_is_clock_sp = read_aligned_span::<u8>(payload, &mut pos)?;
            let net_drv_offsets_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let net_drv_node_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let net_drv_pin_id_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let net_drv_dir_role_sp = read_aligned_span::<u8>(payload, &mut pos)?;
            let net_ld_offsets_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let net_ld_node_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let net_ld_pin_id_sp = read_aligned_span::<u32>(payload, &mut pos)?;
            let net_ld_dir_role_sp = read_aligned_span::<u8>(payload, &mut pos)?;

            let n_insts = inst_names_sp.count;
            let n_nets = net_names_sp.count;
            if pos != payload.len()
                || sorted_net_prefix_len > n_nets
                || inst_master_ids_sp.count != n_insts
                || inst_logic_kinds_sp.count != n_insts
                || inst_hier_ids_sp.count != n_insts
                || inst_pin_offsets_sp.count != n_insts + 1
                || inst_pin_name_ids_sp.count != inst_pin_dir_roles_sp.count
                || inst_pin_name_ids_sp.count != inst_pin_net_ids_sp.count
                || net_const_vals_sp.count != n_nets
                || net_is_clock_sp.count != n_nets
                || net_drv_offsets_sp.count != n_nets + 1
                || net_drv_node_sp.count != net_drv_pin_id_sp.count
                || net_drv_node_sp.count != net_drv_dir_role_sp.count
                || net_ld_offsets_sp.count != n_nets + 1
                || net_ld_node_sp.count != net_ld_pin_id_sp.count
                || net_ld_node_sp.count != net_ld_dir_role_sp.count
            {
                return Err(
                    "Corrupt NGSC snapshot section lengths or trailing bytes.".to_string()
                );
            }

            let mut extra_net_index: FxHashMap<String, usize> = FxHashMap::default();
            if sorted_net_prefix_len < n_nets {
                let net_offs = unsafe {
                    std::slice::from_raw_parts(
                        payload.as_ptr().add(net_names_sp.offsets_byte_off) as *const u64,
                        net_names_sp.count + 1,
                    )
                };
                let net_blob = &payload[net_names_sp.data_byte_off
                    ..net_names_sp.data_byte_off + net_names_sp.data_len];
                for i in sorted_net_prefix_len..n_nets {
                    extra_net_index.insert(pool_str_at(net_offs, net_blob, i).to_owned(), i);
                }
            }
            let mut port_index: FxHashMap<String, u32> = FxHashMap::default();
            port_index.reserve(port_names.len());
            for (i, nm) in port_names.iter().enumerate() {
                port_index.insert(nm.clone(), i as u32);
            }
            let mut pin_name_to_id: FxHashMap<String, u32> = FxHashMap::default();
            pin_name_to_id.reserve(pin_names.len());
            for (i, nm) in pin_names.iter().enumerate() {
                pin_name_to_id.insert(nm.clone(), i as u32);
            }

            (
                has_coords,
                sorted_net_prefix_len,
                masters,
                pin_names,
                hierarchies,
                port_names,
                port_dirs,
                port_nets,
                port_x_um,
                port_y_um,
                pin_offsets_um,
                inst_names_sp,
                net_names_sp,
                inst_master_ids_sp,
                inst_logic_kinds_sp,
                inst_hier_ids_sp,
                inst_x_um_sp,
                inst_y_um_sp,
                inst_pin_offsets_sp,
                inst_pin_name_ids_sp,
                inst_pin_dir_roles_sp,
                inst_pin_net_ids_sp,
                net_const_vals_sp,
                net_is_clock_sp,
                net_drv_offsets_sp,
                net_drv_node_sp,
                net_drv_pin_id_sp,
                net_drv_dir_role_sp,
                net_ld_offsets_sp,
                net_ld_node_sp,
                net_ld_pin_id_sp,
                net_ld_dir_role_sp,
                extra_net_index,
                port_index,
                pin_name_to_id,
            )
        };

        Ok(RsNetlistGraph {
            masters,
            pin_names,
            hierarchies,
            sorted_net_prefix_len,
            extra_net_index,
            port_names,
            port_dirs,
            port_nets,
            port_x_um,
            port_y_um,
            has_coords,
            backing: GraphBacking::Mmap(MmapGraphData {
                mmap,
                inst_names: inst_names_sp,
                net_names: net_names_sp,
                inst_master_ids: inst_master_ids_sp,
                inst_logic_kinds: inst_logic_kinds_sp,
                inst_hier_ids: inst_hier_ids_sp,
                inst_x_um: inst_x_um_sp,
                inst_y_um: inst_y_um_sp,
                inst_pin_offsets: inst_pin_offsets_sp,
                inst_pin_name_ids: inst_pin_name_ids_sp,
                inst_pin_dir_roles: inst_pin_dir_roles_sp,
                inst_pin_net_ids: inst_pin_net_ids_sp,
                net_const_vals: net_const_vals_sp,
                net_is_clock: net_is_clock_sp,
                net_drv_offsets: net_drv_offsets_sp,
                net_drv_node: net_drv_node_sp,
                net_drv_pin_id: net_drv_pin_id_sp,
                net_drv_dir_role: net_drv_dir_role_sp,
                net_ld_offsets: net_ld_offsets_sp,
                net_ld_node: net_ld_node_sp,
                net_ld_pin_id: net_ld_pin_id_sp,
                net_ld_dir_role: net_ld_dir_role_sp,
            }),
            pin_offsets_um,
            port_index,
            pin_name_to_id,
        })
    })
    .map_err(PyValueError::new_err)
}
