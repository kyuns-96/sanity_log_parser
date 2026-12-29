use flate2::read::ZlibDecoder;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyAnyMethods, PyBytes, PyList};
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use std::io::Read;

use crate::net_overlay::check_tombstoned;
use crate::util::{
    build_pool, decode_str_table_interleaved, dequantize_coord_u16, read_svarint, read_uvarint,
    sha256_hex,
};

use super::maybe_malloc_trim;
use super::storage::{
    binary_search_str_pool, FlatStrPool, GraphBacking, OwnedGraphData, RsNetlistGraph,
    PIN_DIR_INOUT, PIN_DIR_INPUT, PIN_DIR_OUTPUT, PIN_ROLE_DATA_IN, PIN_ROLE_DATA_OUT,
    PIN_ROLE_INOUT,
};

const NETLIST_MAGIC: &[u8; 8] = b"DAFPNETL";
const NETLIST_VERSION: u16 = 2;
const NETLIST_ARTIFACT_TYPE_PART: u16 = 2;
const NLC2_MAGIC: &[u8; 4] = b"NLC2";
const NLC2_VERSION: u16 = 2;
const CDC_FLAG_HAS_COORDS: u16 = 1;
const CDC_FLAG_HAS_PIN_OFFSETS: u16 = 2;
const NET_FLAG_CLOCK: u8 = 1;
const NET_FLAG_CONST_SHIFT: u8 = 1;
const MAX_NETLIST_PART_RAW: usize = 128 * 1024 * 1024;
const MAX_NETLIST_TABLE_LEN: usize = 4_000_000;

fn zlib_inflate_netlist(comp: &[u8]) -> Result<Vec<u8>, String> {
    let mut dec = ZlibDecoder::new(comp);
    let mut out = Vec::with_capacity((comp.len().saturating_mul(3)).min(MAX_NETLIST_PART_RAW));
    let mut buf = [0u8; 65536];
    loop {
        let n = dec
            .read(&mut buf)
            .map_err(|e| format!("DAFPNETL zlib error: {e}"))?;
        if n == 0 {
            break;
        }
        if out.len() + n > MAX_NETLIST_PART_RAW {
            return Err("DAFPNETL part exceeds raw size limit.".to_string());
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

struct FlatStrPool32 {
    offsets: Vec<u32>,
    data: Vec<u8>,
}

impl FlatStrPool32 {
    fn with_capacity(count: usize, bytes: usize) -> Self {
        let mut offsets = Vec::with_capacity(count + 1);
        offsets.push(0);
        Self {
            offsets,
            data: Vec::with_capacity(bytes),
        }
    }

    #[inline]
    fn len(&self) -> usize {
        self.offsets.len().saturating_sub(1)
    }

    #[inline]
    fn push_bytes(&mut self, b: &[u8]) -> Result<(), String> {
        let end = self
            .data
            .len()
            .checked_add(b.len())
            .ok_or_else(|| "DAFPNETL chunk string pool overflow.".to_string())?;
        if end > u32::MAX as usize {
            return Err("DAFPNETL chunk string pool exceeds 4 GiB.".to_string());
        }
        self.data.extend_from_slice(b);
        self.offsets.push(end as u32);
        Ok(())
    }

    #[inline]
    fn get_bytes(&self, i: usize) -> &[u8] {
        let s = self.offsets[i] as usize;
        let e = self.offsets[i + 1] as usize;
        &self.data[s..e]
    }

    #[inline]
    fn get_str(&self, i: usize) -> &str {
        let b = self.get_bytes(i);
        std::str::from_utf8(b).unwrap_or("")
    }

    fn clear_and_free(&mut self) {
        self.offsets = Vec::new();
        self.data = Vec::new();
    }
}

fn read_front_coded_str_pool32(
    data: &[u8],
    pos: &mut usize,
    count: usize,
) -> Result<FlatStrPool32, String> {
    if count > MAX_NETLIST_TABLE_LEN || count > data.len().saturating_sub(*pos) / 2 {
        return Err("Corrupt front-coded strings in DAFPNETL chunk.".to_string());
    }
    let mut pool = FlatStrPool32::with_capacity(
        count,
        count.saturating_mul(48).min(MAX_NETLIST_PART_RAW),
    );
    let mut prev: Vec<u8> = Vec::with_capacity(128);
    for _ in 0..count {
        let lcp = usize::try_from(read_uvarint(data, pos)?)
            .map_err(|_| "Corrupt front-coded strings in DAFPNETL chunk.".to_string())?;
        let slen = usize::try_from(read_uvarint(data, pos)?)
            .map_err(|_| "Corrupt front-coded strings in DAFPNETL chunk.".to_string())?;
        if lcp > prev.len() || slen > data.len().saturating_sub(*pos) {
            return Err("Corrupt front-coded strings in DAFPNETL chunk.".to_string());
        }
        prev.truncate(lcp);
        prev.extend_from_slice(&data[*pos..*pos + slen]);
        *pos += slen;
        std::str::from_utf8(&prev)
            .map_err(|e| format!("Invalid UTF-8 in DAFPNETL front-coded string: {e}"))?;
        pool.push_bytes(&prev)?;
    }
    Ok(pool)
}

struct DecodedCdcPart {
    has_coords: bool,
    has_pin_offsets: bool,
    local_masters: Vec<String>,
    local_pins: Vec<String>,
    local_insts: FlatStrPool32,
    inst_master_ids: Vec<u32>,
    inst_logic_kinds: Vec<u8>,
    inst_x_q: Vec<u16>,
    inst_y_q: Vec<u16>,
    net_names: FlatStrPool32,
    net_flags: Vec<u8>,
    net_conn_offsets: Vec<u32>,
    conn_local_inst: Vec<u32>,
    conn_local_pin: Vec<u32>,
    conn_dir_role: Vec<u8>,
    conn_dx_q: Vec<i32>,
    conn_dy_q: Vec<i32>,
    live_inst_mask: Option<Vec<u8>>,
}

struct CdcPartSpec {
    frame: Vec<u8>,
    expected_sha: String,
    tomb_bitset: Option<Vec<u8>>,
    tomb_offset: usize,
}

fn decode_one_cdc_part(spec: CdcPartSpec) -> Result<DecodedCdcPart, String> {
    let actual_sha = sha256_hex(&spec.frame);
    if actual_sha != spec.expected_sha {
        let short_sha: String = spec.expected_sha.chars().take(12).collect();
        return Err(format!("Checksum mismatch for netlist part {short_sha}."));
    }
    if spec.frame.len() < 16 {
        return Err("Netlist pack frame is truncated.".to_string());
    }
    if &spec.frame[0..8] != NETLIST_MAGIC {
        return Err("Invalid netlist pack magic header.".to_string());
    }
    let fver = u16::from_le_bytes([spec.frame[8], spec.frame[9]]);
    let atype = u16::from_le_bytes([spec.frame[10], spec.frame[11]]);
    let blen = u32::from_le_bytes([
        spec.frame[12],
        spec.frame[13],
        spec.frame[14],
        spec.frame[15],
    ]) as usize;
    if fver != NETLIST_VERSION
        || atype != NETLIST_ARTIFACT_TYPE_PART
        || 16 + blen != spec.frame.len()
    {
        return Err("Invalid DAFPNETL part frame header.".to_string());
    }
    let raw = zlib_inflate_netlist(&spec.frame[16..])?;
    drop(spec.frame);

    if raw.len() < 20 || &raw[0..4] != NLC2_MAGIC {
        return Err("Invalid DAFPNETL CDC chunk body header.".to_string());
    }
    let cver = u16::from_le_bytes([raw[4], raw[5]]);
    if cver != NLC2_VERSION {
        return Err(format!("Unsupported NLC2 chunk version {cver}."));
    }
    let cflags = u16::from_le_bytes([raw[6], raw[7]]);
    let net_count = u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]) as usize;
    let inst_count = u32::from_le_bytes([raw[12], raw[13], raw[14], raw[15]]) as usize;
    let conn_count = u32::from_le_bytes([raw[16], raw[17], raw[18], raw[19]]) as usize;
    if net_count > raw.len() || inst_count > raw.len() || conn_count > raw.len() {
        return Err("Corrupt DAFPNETL chunk header counts.".to_string());
    }
    let has_coords = (cflags & CDC_FLAG_HAS_COORDS) != 0;
    let has_pin_offsets = (cflags & CDC_FLAG_HAS_PIN_OFFSETS) != 0;
    let mut pos = 20usize;

    let local_masters = decode_str_table_interleaved(&raw, &mut pos, MAX_NETLIST_TABLE_LEN)?;
    let local_pins = decode_str_table_interleaved(&raw, &mut pos, MAX_NETLIST_TABLE_LEN)?;
    let local_insts = read_front_coded_str_pool32(&raw, &mut pos, inst_count)?;
    let mut inst_master_ids = Vec::with_capacity(inst_count);
    for _ in 0..inst_count {
        inst_master_ids.push(read_uvarint(&raw, &mut pos)? as u32);
    }
    if inst_count > raw.len().saturating_sub(pos) {
        return Err("Truncated DAFPNETL instance logic kinds.".to_string());
    }
    let inst_logic_kinds = raw[pos..pos + inst_count].to_vec();
    pos += inst_count;

    let mut inst_x_q = Vec::new();
    let mut inst_y_q = Vec::new();
    if has_coords {
        let coord_bytes = inst_count
            .checked_mul(4)
            .ok_or_else(|| "Truncated DAFPNETL instance coordinates.".to_string())?;
        if coord_bytes > raw.len().saturating_sub(pos) {
            return Err("Truncated DAFPNETL instance coordinates.".to_string());
        }
        inst_x_q.reserve(inst_count);
        for i in 0..inst_count {
            let o = pos + i * 2;
            inst_x_q.push(u16::from_le_bytes([raw[o], raw[o + 1]]));
        }
        pos += inst_count * 2;
        inst_y_q.reserve(inst_count);
        for i in 0..inst_count {
            let o = pos + i * 2;
            inst_y_q.push(u16::from_le_bytes([raw[o], raw[o + 1]]));
        }
        pos += inst_count * 2;
    }

    let raw_net_names = read_front_coded_str_pool32(&raw, &mut pos, net_count)?;
    if net_count > raw.len().saturating_sub(pos) {
        return Err("Truncated DAFPNETL net flags.".to_string());
    }
    let raw_net_flags = &raw[pos..pos + net_count];
    pos += net_count;

    let mut net_conn_counts = Vec::with_capacity(net_count);
    for _ in 0..net_count {
        let c = usize::try_from(read_uvarint(&raw, &mut pos)?)
            .map_err(|_| "DAFPNETL connection count overflow.".to_string())?;
        net_conn_counts.push(c);
    }
    let mut conn_inst_deltas = Vec::with_capacity(conn_count);
    for _ in 0..conn_count {
        let d = usize::try_from(read_uvarint(&raw, &mut pos)?)
            .map_err(|_| "DAFPNETL connection instance delta overflow.".to_string())?;
        conn_inst_deltas.push(d);
    }
    let mut conn_pin_ids = Vec::with_capacity(conn_count);
    for _ in 0..conn_count {
        let pid = u32::try_from(read_uvarint(&raw, &mut pos)?)
            .map_err(|_| "DAFPNETL connection pin index out of range.".to_string())?;
        if (pid as usize) >= local_pins.len() {
            return Err("DAFPNETL connection pin index out of range.".to_string());
        }
        conn_pin_ids.push(pid);
    }
    if conn_count > raw.len().saturating_sub(pos) {
        return Err("Truncated DAFPNETL connection dir/roles.".to_string());
    }
    let raw_dir_roles = &raw[pos..pos + conn_count];
    pos += conn_count;

    let mut raw_dx_q: Vec<i32> = Vec::new();
    let mut raw_dy_q: Vec<i32> = Vec::new();
    if has_pin_offsets {
        raw_dx_q.reserve(conn_count);
        for _ in 0..conn_count {
            raw_dx_q.push(read_svarint(&raw, &mut pos)? as i32);
        }
        raw_dy_q.reserve(conn_count);
        for _ in 0..conn_count {
            raw_dy_q.push(read_svarint(&raw, &mut pos)? as i32);
        }
    }

    let tomb = spec.tomb_bitset.as_deref();
    let has_tomb = tomb.is_some();
    let mut live_inst_mask = if has_tomb {
        Some(vec![0u8; inst_count])
    } else {
        None
    };
    let mut net_conn_offsets = Vec::with_capacity(net_count + 1);
    net_conn_offsets.push(0u32);
    let mut conn_local_inst = Vec::with_capacity(conn_count);

    let (net_names, net_flags, conn_local_pin, conn_dir_role, conn_dx_q, conn_dy_q) = if !has_tomb {
        let mut cursor = 0usize;
        for &ccnt in &net_conn_counts {
            if ccnt > conn_count.saturating_sub(cursor) {
                return Err("DAFPNETL connection count overflow.".to_string());
            }
            let mut acc = 0usize;
            for k in 0..ccnt {
                acc = acc
                    .checked_add(conn_inst_deltas[cursor + k])
                    .ok_or_else(|| "DAFPNETL connection instance index out of range.".to_string())?;
                if acc >= inst_count {
                    return Err("DAFPNETL connection instance index out of range.".to_string());
                }
                conn_local_inst.push(acc as u32);
            }
            net_conn_offsets.push(conn_local_inst.len() as u32);
            cursor += ccnt;
        }
        if cursor != conn_count {
            return Err("DAFPNETL connection count sum mismatch.".to_string());
        }
        (
            raw_net_names,
            raw_net_flags.to_vec(),
            conn_pin_ids,
            raw_dir_roles.to_vec(),
            raw_dx_q,
            raw_dy_q,
        )
    } else {
        let mut net_names_f = FlatStrPool32::with_capacity(net_count, raw_net_names.data.len());
        let mut net_flags_f = Vec::with_capacity(net_count);
        let mut conn_local_pin_f = Vec::with_capacity(conn_count);
        let mut conn_dir_role_f = Vec::with_capacity(conn_count);
        let mut conn_dx_q_f = if has_pin_offsets {
            Vec::with_capacity(conn_count)
        } else {
            Vec::new()
        };
        let mut conn_dy_q_f = if has_pin_offsets {
            Vec::with_capacity(conn_count)
        } else {
            Vec::new()
        };
        let mut cursor = 0usize;
        for ni in 0..net_count {
            let ccnt = net_conn_counts[ni];
            if ccnt > conn_count.saturating_sub(cursor) {
                return Err("DAFPNETL connection count overflow.".to_string());
            }
            if check_tombstoned(tomb, spec.tomb_offset + ni) {
                cursor += ccnt;
                continue;
            }
            net_names_f.push_bytes(raw_net_names.get_bytes(ni))?;
            net_flags_f.push(raw_net_flags[ni]);
            let mut acc = 0usize;
            for k in 0..ccnt {
                let ci = cursor + k;
                acc = acc
                    .checked_add(conn_inst_deltas[ci])
                    .ok_or_else(|| "DAFPNETL connection instance index out of range.".to_string())?;
                if acc >= inst_count {
                    return Err("DAFPNETL connection instance index out of range.".to_string());
                }
                if let Some(ref mut lim) = live_inst_mask {
                    lim[acc] = 1;
                }
                conn_local_inst.push(acc as u32);
                conn_local_pin_f.push(conn_pin_ids[ci]);
                conn_dir_role_f.push(raw_dir_roles[ci]);
                if has_pin_offsets {
                    conn_dx_q_f.push(raw_dx_q[ci]);
                    conn_dy_q_f.push(raw_dy_q[ci]);
                }
            }
            net_conn_offsets.push(conn_local_inst.len() as u32);
            cursor += ccnt;
        }
        if cursor != conn_count {
            return Err("DAFPNETL connection count sum mismatch.".to_string());
        }
        (
            net_names_f,
            net_flags_f,
            conn_local_pin_f,
            conn_dir_role_f,
            conn_dx_q_f,
            conn_dy_q_f,
        )
    };

    Ok(DecodedCdcPart {
        has_coords,
        has_pin_offsets,
        local_masters,
        local_pins,
        local_insts,
        inst_master_ids,
        inst_logic_kinds,
        inst_x_q,
        inst_y_q,
        net_names,
        net_flags,
        net_conn_offsets,
        conn_local_inst,
        conn_local_pin,
        conn_dir_role,
        conn_dx_q,
        conn_dy_q,
        live_inst_mask,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn decode_from_parts_impl(
    py: Python<'_>,
    cdc_part_specs: &Bound<'_, PyList>,
    orphan_rows: Vec<(String, String, u8, f32, f32)>,
    ports: Vec<(String, u8, String, f32, f32)>,
    die_bbox_um: Option<(f64, f64, f64, f64)>,
    has_coords: bool,
    is_overlay: bool,
    num_threads: usize,
) -> PyResult<RsNetlistGraph> {
    let mut specs: Vec<CdcPartSpec> = Vec::with_capacity(cdc_part_specs.len());
    for item in cdc_part_specs.iter() {
        let fb: Py<PyBytes> = item.get_item(0)?.extract()?;
        let expected_sha: String = item.get_item(1)?.extract()?;
        let tomb_bitset: Option<Vec<u8>> = item
            .get_item(2)?
            .extract::<Option<Py<PyBytes>>>()?
            .map(|b| b.as_bytes(py).to_vec());
        let tomb_offset: usize = item.get_item(3)?.extract()?;
        let _is_top: bool = item.get_item(4)?.extract()?;
        specs.push(CdcPartSpec {
            frame: fb.as_bytes(py).to_vec(),
            expected_sha,
            tomb_bitset,
            tomb_offset,
        });
    }

    py.allow_threads(|| -> Result<RsNetlistGraph, String> {
        let (x0, y0, x1, y1) = die_bbox_um.unwrap_or((0.0, 0.0, 1.0, 1.0));
        let scale_x = (x1 - x0).max(1e-6) / 65535.0;
        let scale_y = (y1 - y0).max(1e-6) / 65535.0;

        let eff = if num_threads == 0 {
            std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4)
                .min(16)
        } else {
            num_threads.clamp(1, 32)
        };
        let pool = if eff > 1 { Some(build_pool(eff)?) } else { None };
        let mut decoded_parts: Vec<DecodedCdcPart> = if specs.len() <= 1 || pool.is_none() {
            specs
                .into_iter()
                .map(decode_one_cdc_part)
                .collect::<Result<Vec<_>, _>>()?
        } else {
            pool.as_ref().unwrap().install(|| {
                specs
                    .into_par_iter()
                    .map(decode_one_cdc_part)
                    .collect::<Result<Vec<_>, _>>()
            })?
        };

        let mut master_set: FxHashMap<String, u32> = FxHashMap::default();
        master_set.insert(String::new(), 0);
        for ch in &decoded_parts {
            for m in &ch.local_masters {
                if !master_set.contains_key(m) {
                    master_set.insert(m.clone(), 0);
                }
            }
        }
        for (_, mname, _, _, _) in &orphan_rows {
            if !master_set.contains_key(mname) {
                master_set.insert(mname.clone(), 0);
            }
        }
        let mut masters: Vec<String> = master_set.into_keys().collect();
        masters.sort_unstable();
        let mut master_to_id: FxHashMap<&str, u32> = FxHashMap::default();
        master_to_id.reserve(masters.len());
        for (i, m) in masters.iter().enumerate() {
            master_to_id.insert(m.as_str(), i as u32);
        }
        let empty_master_id = master_to_id[""];
        let part_master_maps: Vec<Vec<u32>> = decoded_parts
            .iter()
            .map(|ch| {
                ch.local_masters
                    .iter()
                    .map(|m| master_to_id.get(m.as_str()).copied().unwrap_or(empty_master_id))
                    .collect()
            })
            .collect();

        let (inst_names, inst_master_ids, inst_logic_kinds, inst_x_um, inst_y_um, hier_set) = {
            let sum_local_insts: usize = decoded_parts.iter().map(|c| c.local_insts.len()).sum();
            let max_chunk_insts: usize = decoded_parts
                .iter()
                .map(|c| c.local_insts.len())
                .max()
                .unwrap_or(0);
            let est_insts = (sum_local_insts / 3).max(max_chunk_insts) + orphan_rows.len();
            let mut inst_info: FxHashMap<&str, (u32, u8, f32, f32)> = FxHashMap::default();
            inst_info.reserve(est_insts);
            for (pi, ch) in decoded_parts.iter().enumerate() {
                let mmap = &part_master_maps[pi];
                let n_li = ch.local_insts.len();
                for li in 0..n_li {
                    if let Some(ref lim) = ch.live_inst_mask {
                        if lim[li] == 0 {
                            continue;
                        }
                    }
                    let iname = ch.local_insts.get_str(li);
                    if is_overlay || !inst_info.contains_key(iname) {
                        let lmid = ch.inst_master_ids[li] as usize;
                        let gmid = mmap.get(lmid).copied().unwrap_or(empty_master_id);
                        let lk = ch.inst_logic_kinds[li];
                        let (ix, iy) = if ch.has_coords {
                            (
                                dequantize_coord_u16(ch.inst_x_q[li], x0, x1) as f32,
                                dequantize_coord_u16(ch.inst_y_q[li], y0, y1) as f32,
                            )
                        } else {
                            (x0 as f32, y0 as f32)
                        };
                        inst_info.insert(iname, (gmid, lk, ix, iy));
                    }
                }
            }
            for (iname, mname, lk, ix, iy) in &orphan_rows {
                let gmid = master_to_id
                    .get(mname.as_str())
                    .copied()
                    .unwrap_or(empty_master_id);
                inst_info
                    .entry(iname.as_str())
                    .or_insert((gmid, *lk, *ix, *iy));
            }

            let mut inst_entries: Vec<(&str, (u32, u8, f32, f32))> =
                inst_info.into_iter().collect();
            if let Some(ref p) = pool {
                p.install(|| inst_entries.par_sort_unstable_by(|a, b| a.0.cmp(b.0)));
            } else {
                inst_entries.sort_unstable_by(|a, b| a.0.cmp(b.0));
            }
            let n_insts = inst_entries.len();
            let total_inst_bytes: usize = inst_entries.iter().map(|(nm, _)| nm.len()).sum();

            let mut inst_names = FlatStrPool::with_capacity(n_insts, total_inst_bytes);
            let mut inst_master_ids: Vec<u32> = Vec::with_capacity(n_insts);
            let mut inst_logic_kinds: Vec<u8> = Vec::with_capacity(n_insts);
            let mut inst_x_um: Vec<f32> = Vec::with_capacity(if has_coords { n_insts } else { 0 });
            let mut inst_y_um: Vec<f32> = Vec::with_capacity(if has_coords { n_insts } else { 0 });
            let mut hier_set: FxHashMap<String, u32> = FxHashMap::default();
            for (nm, (gmid, lk, ix, iy)) in inst_entries {
                let h = match nm.rfind('/') {
                    Some(p) => &nm[..p],
                    None => "",
                };
                if !hier_set.contains_key(h) {
                    hier_set.insert(h.to_owned(), 0);
                }
                inst_names.push_str(nm);
                inst_master_ids.push(gmid);
                inst_logic_kinds.push(lk);
                if has_coords {
                    inst_x_um.push(ix);
                    inst_y_um.push(iy);
                }
            }
            (
                inst_names,
                inst_master_ids,
                inst_logic_kinds,
                inst_x_um,
                inst_y_um,
                hier_set,
            )
        };
        drop(orphan_rows);
        drop(master_to_id);
        drop(part_master_maps);

        let n_insts = inst_names.len();
        let mut hierarchies: Vec<String> = hier_set.into_keys().collect();
        hierarchies.sort_unstable();
        let mut hier_to_id: FxHashMap<&str, u32> = FxHashMap::default();
        hier_to_id.reserve(hierarchies.len());
        for (i, h) in hierarchies.iter().enumerate() {
            hier_to_id.insert(h.as_str(), i as u32);
        }
        let inst_hier_ids: Vec<u32> = if let Some(ref p) = pool {
            p.install(|| {
                (0..n_insts)
                    .into_par_iter()
                    .map(|i| {
                        let nm = inst_names.get_str(i);
                        let h = match nm.rfind('/') {
                            Some(pos) => &nm[..pos],
                            None => "",
                        };
                        hier_to_id[h]
                    })
                    .collect()
            })
        } else {
            (0..n_insts)
                .map(|i| {
                    let nm = inst_names.get_str(i);
                    let h = match nm.rfind('/') {
                        Some(pos) => &nm[..pos],
                        None => "",
                    };
                    hier_to_id[h]
                })
                .collect()
        };
        drop(hier_to_id);

        let mut pin_names: Vec<String> = vec![String::new()];
        let mut pin_name_to_id: FxHashMap<String, u32> = FxHashMap::default();
        pin_name_to_id.insert(String::new(), 0);

        let mut part_pin_maps: Vec<Vec<u32>> = Vec::with_capacity(decoded_parts.len());
        let mut total_nets = 0usize;
        for ch in &decoded_parts {
            total_nets += ch.net_names.len();
            let mut pmap = Vec::with_capacity(ch.local_pins.len());
            for pnm in &ch.local_pins {
                let gpid = if let Some(&id) = pin_name_to_id.get(pnm) {
                    id
                } else {
                    let id = pin_names.len() as u32;
                    pin_names.push(pnm.clone());
                    pin_name_to_id.insert(pnm.clone(), id);
                    id
                };
                pmap.push(gpid);
            }
            part_pin_maps.push(pmap);
        }

        let part_inst_maps: Vec<Vec<u32>> = {
            let mut inst_to_id_ref: FxHashMap<&str, u32> = FxHashMap::default();
            inst_to_id_ref.reserve(n_insts);
            for i in 0..n_insts {
                inst_to_id_ref.insert(inst_names.get_str(i), i as u32);
            }
            if let Some(ref p) = pool {
                p.install(|| {
                    decoded_parts
                        .par_iter()
                        .map(|ch| {
                            let n_li = ch.local_insts.len();
                            let mut imap = Vec::with_capacity(n_li);
                            for li in 0..n_li {
                                let iname = ch.local_insts.get_str(li);
                                imap.push(inst_to_id_ref.get(iname).copied().unwrap_or(u32::MAX));
                            }
                            imap
                        })
                        .collect()
                })
            } else {
                decoded_parts
                    .iter()
                    .map(|ch| {
                        let n_li = ch.local_insts.len();
                        let mut imap = Vec::with_capacity(n_li);
                        for li in 0..n_li {
                            let iname = ch.local_insts.get_str(li);
                            imap.push(inst_to_id_ref.get(iname).copied().unwrap_or(u32::MAX));
                        }
                        imap
                    })
                    .collect()
            }
        };

        for ch in &mut decoded_parts {
            ch.local_insts.clear_and_free();
            ch.local_masters = Vec::new();
            ch.local_pins = Vec::new();
            ch.inst_master_ids = Vec::new();
            ch.inst_logic_kinds = Vec::new();
            ch.inst_x_q = Vec::new();
            ch.inst_y_q = Vec::new();
            ch.live_inst_mask = None;
        }

        let mut net_order: Vec<(usize, usize)> = Vec::with_capacity(total_nets);
        for (pi, ch) in decoded_parts.iter().enumerate() {
            for ni in 0..ch.net_names.len() {
                net_order.push((pi, ni));
            }
        }
        if is_overlay {
            if let Some(ref p) = pool {
                p.install(|| {
                    net_order.par_sort_unstable_by(|&(pa, na), &(pb, nb)| {
                        decoded_parts[pa]
                            .net_names
                            .get_bytes(na)
                            .cmp(decoded_parts[pb].net_names.get_bytes(nb))
                    });
                });
            } else {
                net_order.sort_unstable_by(|&(pa, na), &(pb, nb)| {
                    decoded_parts[pa]
                        .net_names
                        .get_bytes(na)
                        .cmp(decoded_parts[pb].net_names.get_bytes(nb))
                });
            }
        }

        let mut inst_pin_counts: Vec<u32> = vec![0u32; n_insts];
        let mut total_conns = 0usize;
        let mut total_net_bytes = 0usize;
        for &(pi, ni) in &net_order {
            let ch = &decoded_parts[pi];
            total_net_bytes += ch.net_names.get_bytes(ni).len();
            let cs = ch.net_conn_offsets[ni] as usize;
            let ce = ch.net_conn_offsets[ni + 1] as usize;
            total_conns += ce - cs;
            let imap = &part_inst_maps[pi];
            for ci in cs..ce {
                let giid = imap[ch.conn_local_inst[ci] as usize] as usize;
                if giid < n_insts {
                    inst_pin_counts[giid] += 1;
                }
            }
        }

        let mut net_names = FlatStrPool::with_capacity(total_nets + ports.len(), total_net_bytes);
        let mut net_const_vals: Vec<i8> = Vec::with_capacity(total_nets + ports.len());
        let mut net_is_clock: Vec<u8> = Vec::with_capacity(total_nets + ports.len());

        let mut inst_pin_offsets: Vec<u32> = Vec::with_capacity(n_insts + 1);
        let mut acc = 0u32;
        inst_pin_offsets.push(0);
        for &c in &inst_pin_counts {
            acc += c;
            inst_pin_offsets.push(acc);
        }
        drop(inst_pin_counts);
        let mut inst_pin_cursor = inst_pin_offsets[..n_insts].to_vec();
        let mut inst_pin_name_ids = vec![0u32; total_conns];
        let mut inst_pin_dir_roles = vec![0u8; total_conns];
        let mut inst_pin_net_ids = vec![0u32; total_conns];
        let mut pin_offsets_um: FxHashMap<(u32, u32), (f32, f32)> = FxHashMap::default();

        for &(pi, ni) in &net_order {
            let ch = &decoded_parts[pi];
            let gnid = net_names.len() as u32;
            net_names.push_bytes(ch.net_names.get_bytes(ni));
            let nf = ch.net_flags[ni];
            net_is_clock.push(if (nf & NET_FLAG_CLOCK) != 0 { 1 } else { 0 });
            let cbits = (nf >> NET_FLAG_CONST_SHIFT) & 0x3;
            net_const_vals.push(if cbits == 1 {
                0
            } else if cbits == 2 {
                1
            } else {
                -1
            });

            let cs = ch.net_conn_offsets[ni] as usize;
            let ce = ch.net_conn_offsets[ni + 1] as usize;
            let imap = &part_inst_maps[pi];
            let pmap = &part_pin_maps[pi];
            for ci in cs..ce {
                let giid = imap[ch.conn_local_inst[ci] as usize];
                let gpid = pmap[ch.conn_local_pin[ci] as usize];
                let dr = ch.conn_dir_role[ci];
                if (giid as usize) < n_insts {
                    let dst = inst_pin_cursor[giid as usize] as usize;
                    inst_pin_cursor[giid as usize] += 1;
                    inst_pin_name_ids[dst] = gpid;
                    inst_pin_dir_roles[dst] = dr;
                    inst_pin_net_ids[dst] = gnid;
                    if ch.has_pin_offsets {
                        let dxq = ch.conn_dx_q[ci];
                        let dyq = ch.conn_dy_q[ci];
                        if dxq != 0 || dyq != 0 {
                            pin_offsets_um.insert(
                                (giid, gpid),
                                (
                                    (dxq as f64 * scale_x) as f32,
                                    (dyq as f64 * scale_y) as f32,
                                ),
                            );
                        }
                    }
                }
            }
        }
        drop(decoded_parts);
        drop(part_pin_maps);
        drop(part_inst_maps);
        drop(net_order);
        drop(inst_pin_cursor);
        drop(pool);

        let sorted_net_prefix_len = net_names.len();
        let mut extra_net_index: FxHashMap<String, usize> = FxHashMap::default();
        let mut port_names: Vec<String> = Vec::with_capacity(ports.len());
        let mut port_dirs: Vec<u8> = Vec::with_capacity(ports.len());
        let mut port_nets: Vec<u32> = Vec::with_capacity(ports.len());
        let mut port_x_um: Vec<f32> = Vec::with_capacity(if has_coords { ports.len() } else { 0 });
        let mut port_y_um: Vec<f32> = Vec::with_capacity(if has_coords { ports.len() } else { 0 });
        let mut port_index: FxHashMap<String, u32> = FxHashMap::default();

        for (pname, pdir_code, pnet, px, py_u) in ports {
            let pnid = if let Some(idx) = binary_search_str_pool(
                &net_names.offsets,
                &net_names.data,
                sorted_net_prefix_len,
                pnet.as_str(),
            ) {
                idx as u32
            } else if let Some(&idx) = extra_net_index.get(&pnet) {
                idx as u32
            } else {
                let id = net_names.len() as u32;
                net_names.push_str(&pnet);
                extra_net_index.insert(pnet, id as usize);
                net_const_vals.push(-1);
                net_is_clock.push(0);
                id
            };
            let pid = port_names.len() as u32;
            port_index.insert(pname.clone(), pid);
            port_names.push(pname);
            port_dirs.push(pdir_code);
            port_nets.push(pnid);
            if has_coords {
                port_x_um.push(px);
                port_y_um.push(py_u);
            }
        }

        let n_nets = net_names.len();
        let mut drv_counts = vec![0u32; n_nets];
        let mut ld_counts = vec![0u32; n_nets];

        for (pid, &pdir) in port_dirs.iter().enumerate() {
            let nid = port_nets[pid] as usize;
            if nid < n_nets {
                if pdir == PIN_DIR_INPUT {
                    drv_counts[nid] += 1;
                } else if pdir == PIN_DIR_OUTPUT {
                    ld_counts[nid] += 1;
                } else {
                    drv_counts[nid] += 1;
                    ld_counts[nid] += 1;
                }
            }
        }
        for iid in 0..n_insts {
            let s = inst_pin_offsets[iid] as usize;
            let e = inst_pin_offsets[iid + 1] as usize;
            for k in s..e {
                let nid = inst_pin_net_ids[k] as usize;
                if nid >= n_nets {
                    continue;
                }
                let pdir = (inst_pin_dir_roles[k] >> 4) & 0xF;
                if pdir == PIN_DIR_OUTPUT {
                    drv_counts[nid] += 1;
                } else if pdir == PIN_DIR_INOUT {
                    drv_counts[nid] += 1;
                    ld_counts[nid] += 1;
                } else {
                    ld_counts[nid] += 1;
                }
            }
        }

        let mut net_drv_offsets = Vec::with_capacity(n_nets + 1);
        let mut d_acc = 0u32;
        net_drv_offsets.push(0);
        for &c in &drv_counts {
            d_acc += c;
            net_drv_offsets.push(d_acc);
        }
        drop(drv_counts);
        let mut net_ld_offsets = Vec::with_capacity(n_nets + 1);
        let mut l_acc = 0u32;
        net_ld_offsets.push(0);
        for &c in &ld_counts {
            l_acc += c;
            net_ld_offsets.push(l_acc);
        }
        drop(ld_counts);

        let mut drv_cur = net_drv_offsets[..n_nets].to_vec();
        let mut ld_cur = net_ld_offsets[..n_nets].to_vec();
        let mut net_drv_node = vec![0u32; d_acc as usize];
        let mut net_drv_pin_id = vec![0u32; d_acc as usize];
        let mut net_drv_dir_role = vec![0u8; d_acc as usize];
        let mut net_ld_node = vec![0u32; l_acc as usize];
        let mut net_ld_pin_id = vec![0u32; l_acc as usize];
        let mut net_ld_dir_role = vec![0u8; l_acc as usize];

        for (pid, &pdir) in port_dirs.iter().enumerate() {
            let nid = port_nets[pid] as usize;
            if nid >= n_nets {
                continue;
            }
            let tagged = (pid as u32) | 0x8000_0000;
            if pdir == PIN_DIR_INPUT {
                let o = drv_cur[nid] as usize;
                drv_cur[nid] += 1;
                net_drv_node[o] = tagged;
                net_drv_pin_id[o] = pid as u32;
                net_drv_dir_role[o] = (PIN_DIR_OUTPUT << 4) | PIN_ROLE_DATA_OUT;
            } else if pdir == PIN_DIR_OUTPUT {
                let o = ld_cur[nid] as usize;
                ld_cur[nid] += 1;
                net_ld_node[o] = tagged;
                net_ld_pin_id[o] = pid as u32;
                net_ld_dir_role[o] = (PIN_DIR_INPUT << 4) | PIN_ROLE_DATA_IN;
            } else {
                let od = drv_cur[nid] as usize;
                drv_cur[nid] += 1;
                net_drv_node[od] = tagged;
                net_drv_pin_id[od] = pid as u32;
                net_drv_dir_role[od] = (PIN_DIR_INOUT << 4) | PIN_ROLE_INOUT;
                let ol = ld_cur[nid] as usize;
                ld_cur[nid] += 1;
                net_ld_node[ol] = tagged;
                net_ld_pin_id[ol] = pid as u32;
                net_ld_dir_role[ol] = (PIN_DIR_INOUT << 4) | PIN_ROLE_INOUT;
            }
        }

        for iid in 0..n_insts {
            let s = inst_pin_offsets[iid] as usize;
            let e = inst_pin_offsets[iid + 1] as usize;
            for k in s..e {
                let nid = inst_pin_net_ids[k] as usize;
                if nid >= n_nets {
                    continue;
                }
                let pid = inst_pin_name_ids[k];
                let dr = inst_pin_dir_roles[k];
                let pdir = (dr >> 4) & 0xF;
                if pdir == PIN_DIR_OUTPUT {
                    let o = drv_cur[nid] as usize;
                    drv_cur[nid] += 1;
                    net_drv_node[o] = iid as u32;
                    net_drv_pin_id[o] = pid;
                    net_drv_dir_role[o] = dr;
                } else if pdir == PIN_DIR_INOUT {
                    let od = drv_cur[nid] as usize;
                    drv_cur[nid] += 1;
                    net_drv_node[od] = iid as u32;
                    net_drv_pin_id[od] = pid;
                    net_drv_dir_role[od] = dr;
                    let ol = ld_cur[nid] as usize;
                    ld_cur[nid] += 1;
                    net_ld_node[ol] = iid as u32;
                    net_ld_pin_id[ol] = pid;
                    net_ld_dir_role[ol] = dr;
                } else {
                    let o = ld_cur[nid] as usize;
                    ld_cur[nid] += 1;
                    net_ld_node[o] = iid as u32;
                    net_ld_pin_id[o] = pid;
                    net_ld_dir_role[o] = dr;
                }
            }
        }
        drop(drv_cur);
        drop(ld_cur);
        maybe_malloc_trim();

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
            backing: GraphBacking::Owned(OwnedGraphData {
                inst_names,
                net_names,
                inst_master_ids,
                inst_logic_kinds,
                inst_hier_ids,
                inst_x_um,
                inst_y_um,
                inst_pin_offsets,
                inst_pin_name_ids,
                inst_pin_dir_roles,
                inst_pin_net_ids,
                net_const_vals,
                net_is_clock,
                net_drv_offsets,
                net_drv_node,
                net_drv_pin_id,
                net_drv_dir_role,
                net_ld_offsets,
                net_ld_node,
                net_ld_pin_id,
                net_ld_dir_role,
            }),
            pin_offsets_um,
            port_index,
            pin_name_to_id,
        })
    })
    .map_err(PyValueError::new_err)
}
