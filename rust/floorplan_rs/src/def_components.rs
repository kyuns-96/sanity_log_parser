use flate2::read::MultiGzDecoder;
use memchr::memmem;
use memmap2::MmapOptions;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};

use crate::cell_pack_rs::{
    compute_attr_raster_dims, compute_drive_raster_blocks_pub, compute_node_coverage_pub,
    compute_vt_raster_blocks_pub, encode_cell_name_hier_tree_pub, encode_chunk_cell_and_pins_pub,
    encode_chunk_cell_only_pub, COVERAGE_LONG_SIDE,
};
use crate::util::{
    build_pool, eq_ignore_ascii_case, find_first_safe_def_semicolon, inst_hash64,
    line_contains_unquoted_end_kw_ci, line_contains_unquoted_kw_ci, pack_dafp_frame,
    parse_i64_ascii, parse_orient_code_b, quantize_coord_u16, round3, round4, sha256_hex,
    should_cut_cdc_item, should_cut_cdc_masked, split_mmap_semicolon_ranges,
    stream_def_gz_section_chunks, strip_def_comments_and_quotes, trim_ascii, trim_sep,
    unescape_def_bytes, zlib_compress,
};

const CHUNK_GRID_SIZE: i64 = 64;
const MODULE_TILE_GRID: usize = 64;
const MODULE_TILE_COUNT: usize = MODULE_TILE_GRID * MODULE_TILE_GRID;
const MAX_MOD_SAMPLES: usize = 1200;
const MAX_HIER_NODES: usize = 4096;
const MAX_NODE_DEPTH: usize = 64;
const MAX_SIZE_TABLE_V2: usize = 16_383;
const CELL_PACK_KIND_SHIFT: u16 = 14;
const CELL_PACK_SIZE_MASK: u16 = 0x3FFF;
const MAX_CHUNK_CELLS_PER_BLOCK: usize = 32_768;
const MAX_PART_BODY_BYTES: usize = 3_670_016 - 16;

// CDC part targets for cell_pack & pin_pack (keep part count reasonable while maximizing ECO reuse)
const CELL_PART_MIN_BYTES: usize = 24 * 1024;
const CELL_PART_TARGET_BYTES: usize = 96 * 1024;

// CDC block targets for cell_name_pack
const NAME_CDC_MIN_RAW: usize = 48 * 1024;
const NAME_CDC_TARGET_RAW: usize = 192 * 1024;
const NAME_CDC_MAX_RAW: usize = 512 * 1024;
const NAME_CDC_MAX_CELLS: usize = 16_384;
const NAME_CDC_MAX_PARENTS: usize = 1_024;

// CDC block targets for pmk_pack
const PMK_CDC_MIN_RAW: usize = 32 * 1024;
const PMK_CDC_TARGET_RAW: usize = 128 * 1024;
const PMK_CDC_MAX_RAW: usize = 512 * 1024;
const PMK_CDC_MAX_CELLS: usize = 16_384;
const PMK_CDC_MAX_PARENTS: usize = 1_024;

const PIN_TEMPLATE_NONE: u16 = 0xFFFF;

/// Find end of a top-level DEF section (`END <KW>` or `ENDEXT`).
fn is_end_section_line(line: &[u8], kw: &[u8]) -> bool {
    if kw == b"BEGINEXT" {
        return line.len() >= 6
            && eq_ignore_ascii_case(&line[..6], b"ENDEXT")
            && (line.len() == 6 || line[6].is_ascii_whitespace() || line[6] == b';');
    }
    if line.len() < 4 + kw.len() || !eq_ignore_ascii_case(&line[..3], b"END") {
        return false;
    }
    if !line[3].is_ascii_whitespace() {
        return false;
    }
    let rest = trim_ascii(&line[3..]);
    if rest.len() < kw.len() || !eq_ignore_ascii_case(&rest[..kw.len()], kw) {
        return false;
    }
    rest.len() == kw.len() || rest[kw.len()].is_ascii_whitespace() || rest[kw.len()] == b';'
}

/// Track double-quoted string state across lines inside `PROPERTYDEFINITIONS`/`BEGINEXT`.
fn advance_def_quote_state(line: &[u8], mut in_quote: bool) -> bool {
    let mut i = 0usize;
    let n = line.len();
    while i < n {
        let b = line[i];
        if !in_quote && b == b'#' && (i == 0 || line[i - 1].is_ascii_whitespace()) {
            break;
        }
        if b == b'\\' && i + 1 < n {
            i += 2;
            continue;
        }
        if b == b'"' {
            in_quote = !in_quote;
        }
        i += 1;
    }
    in_quote
}

fn match_top_keyword(line: &[u8]) -> Option<&'static [u8]> {
    if line.is_empty() || !line[0].is_ascii_alphabetic() {
        return None;
    }
    let mut end = 0usize;
    while end < line.len() && line[end].is_ascii_alphabetic() {
        end += 1;
    }
    let kw = &line[..end];
    if end < line.len() && !line[end].is_ascii_whitespace() && line[end] != b';' {
        return None;
    }
    static KWS: &[&[u8]] = &[
        b"DESIGN",
        b"UNITS",
        b"DIEAREA",
        b"COMPONENTS",
        b"PINS",
        b"BLOCKAGES",
        b"REGIONS",
        b"GROUPS",
        b"NETS",
        b"SPECIALNETS",
        b"VIAS",
        b"NONDEFAULTRULES",
        b"PROPERTYDEFINITIONS",
        b"PINPROPERTIES",
        b"SLOTS",
        b"FILLS",
        b"SCANCHAINS",
        b"STYLES",
        b"BEGINEXT",
    ];
    for &cand in KWS {
        if eq_ignore_ascii_case(kw, cand) {
            return Some(cand);
        }
    }
    None
}

/// Fast SIMD case-insensitive substring check for `tessent_mbist`.
#[inline]
fn contains_tessent_mbist_ci(hay: &[u8]) -> bool {
    const NEEDLE: &[u8] = b"TESSENT_MBIST";
    if hay.len() < NEEDLE.len() {
        return false;
    }
    let mut pos = 9usize; // index of 'B' inside "TESSENT_MBIST" (rare byte -> fast SIMD skip)
    while let Some(rel) = memchr::memchr2(b'b', b'B', &hay[pos..]) {
        let idx = pos + rel;
        if idx + 4 <= hay.len() && eq_ignore_ascii_case(&hay[idx - 9..idx + 4], NEEDLE) {
            return true;
        }
        pos = idx + 1;
    }
    false
}

/// Find the byte offset of unquoted `END <kw>` inside a single DEF line (used for single-line sections).
fn find_inline_end_kw_pos(line: &[u8], kw: &[u8]) -> Option<usize> {
    if !line_contains_unquoted_end_kw_ci(line, kw) {
        return None;
    }
    let n = line.len();
    let mut in_quote = false;
    let mut i = 0usize;
    while i < n {
        let b = line[i];
        if !in_quote && b == b'#' && (i == 0 || line[i - 1].is_ascii_whitespace()) {
            break;
        }
        if in_quote {
            if b == b'\\' && i + 1 < n {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_quote = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' && (i == 0 || line[i - 1] != b'\\') {
            in_quote = true;
            i += 1;
            continue;
        }
        if (b == b'E' || b == b'e')
            && i + 3 < n
            && (i == 0 || line[i - 1].is_ascii_whitespace() || line[i - 1] == b';')
            && eq_ignore_ascii_case(&line[i..i + 3], b"END")
            && line[i + 3].is_ascii_whitespace()
        {
            let mut q = i + 3;
            while q < n && line[q].is_ascii_whitespace() {
                q += 1;
            }
            if q + kw.len() <= n
                && eq_ignore_ascii_case(&line[q..q + kw.len()], kw)
                && (q + kw.len() == n
                    || line[q + kw.len()].is_ascii_whitespace()
                    || line[q + kw.len()] == b';'
                    || line[q + kw.len()] == b'#')
            {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn parse_die_pts_from_stmt(stmt: &[u8]) -> Vec<(Vec<u8>, Vec<u8>)> {
    let cleaned = strip_def_comments_and_quotes(stmt);
    let stmt: &[u8] = &cleaned;
    let mut pts = Vec::new();
    let mut pos = 0usize;
    while let Some(lp_rel) = memchr::memchr(b'(', &stmt[pos..]) {
        let lp = pos + lp_rel;
        let Some(rp_rel) = memchr::memchr(b')', &stmt[lp + 1..]) else {
            break;
        };
        let inner = trim_ascii(&stmt[lp + 1..lp + 1 + rp_rel]);
        pos = lp + 2 + rp_rel;
        let mut toks = inner
            .split(|&b| b.is_ascii_whitespace())
            .filter(|t| !t.is_empty());
        if let (Some(x), Some(y), None) = (toks.next(), toks.next(), toks.next()) {
            let x_ok = x == b"*" || parse_i64_ascii(x).is_some();
            let y_ok = y == b"*" || parse_i64_ascii(y).is_some();
            if x_ok && y_ok {
                pts.push((x.to_vec(), y.to_vec()));
            }
        }
    }
    pts
}

/// Zero-copy SIMD DEF section indexer for uncompressed DEF files (replaces Python Pass 1 state machine).
#[pyfunction]
#[pyo3(signature = (def_path))]
pub fn index_def_sections_rs<'py>(py: Python<'py>, def_path: String) -> PyResult<Py<PyDict>> {
    struct DefIndexOut {
        design_name: Option<String>,
        dbu: Option<f64>,
        die_pts: Vec<(Vec<u8>, Vec<u8>)>,
        comp_ranges: Vec<(usize, usize)>,
        net_ranges: Vec<(usize, usize)>,
        pin_ranges: Vec<(usize, usize)>,
        region_ranges: Vec<(usize, usize)>,
        blockage_ranges: Vec<(usize, usize)>,
        group_ranges: Vec<(usize, usize)>,
        scanchains_ranges: Vec<(usize, usize)>,
        pins_bytes: Vec<u8>,
        regions_bytes: Vec<u8>,
        blockages_bytes: Vec<u8>,
        groups_bytes: Vec<u8>,
        scanchains_bytes: Vec<u8>,
        header_bytes: Vec<u8>,
    }

    fn scan_def_buffer(data: &[u8]) -> DefIndexOut {
        let n = data.len();
        let mut design_name: Option<String> = None;
        let mut dbu: Option<f64> = None;
        let mut die_pts: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
        let mut comp_ranges: Vec<(usize, usize)> = Vec::new();
        let mut net_ranges: Vec<(usize, usize)> = Vec::new();
        let mut pin_ranges: Vec<(usize, usize)> = Vec::new();
        let mut region_ranges: Vec<(usize, usize)> = Vec::new();
        let mut blockage_ranges: Vec<(usize, usize)> = Vec::new();
        let mut group_ranges: Vec<(usize, usize)> = Vec::new();
        let mut scanchains_ranges: Vec<(usize, usize)> = Vec::new();
        let mut pins_bytes: Vec<u8> = Vec::new();
        let mut regions_bytes: Vec<u8> = Vec::new();
        let mut blockages_bytes: Vec<u8> = Vec::new();
        let mut groups_bytes: Vec<u8> = Vec::new();
        let mut scanchains_bytes: Vec<u8> = Vec::new();
        let mut header_limit: usize = n;
        let mut skip_hdr_ranges: Vec<(usize, usize)> = Vec::new();
        let mut extra_hdr_bytes: Vec<u8> = Vec::new();
        let mut saw_first_big = false;

        let mut active_sec: Option<&'static [u8]> = None;
        let mut active_sec_upper = false;
        let mut sec_in_quote = false;
        let mut sec_kw_start: usize = 0;
        let mut sec_body_start: usize = 0;
        let mut pos = 0usize;

        while pos < n {
            if let Some(sec) = active_sec {
                // Fast SIMD jump over multi-GB sections (COMPONENTS / NETS / SPECIALNETS / FILLS / SLOTS / SCANCHAINS)
                if active_sec_upper
                    && matches!(
                        sec,
                        b"COMPONENTS" | b"NETS" | b"SPECIALNETS" | b"FILLS" | b"SLOTS" | b"SCANCHAINS"
                    )
                {
                    let mut pat = Vec::with_capacity(4 + sec.len());
                    pat.extend_from_slice(b"END ");
                    pat.extend_from_slice(sec);
                    let finder = memmem::Finder::new(&pat);
                    let mut search_p = pos;
                    let mut jumped = false;
                    while let Some(rel) = finder.find(&data[search_p..n]) {
                        let mpos = search_p + rel;
                        let line_start = memchr::memrchr(b'\n', &data[pos..mpos])
                            .map(|r| pos + r + 1)
                            .unwrap_or(pos);
                        let line_end = memchr::memchr(b'\n', &data[mpos..n])
                            .map(|r| mpos + r)
                            .unwrap_or(n);
                        let trimmed = trim_ascii(&data[line_start..line_end]);
                        if is_end_section_line(trimmed, sec) {
                            pos = line_start;
                            jumped = true;
                            break;
                        }
                        search_p = mpos + pat.len();
                    }
                    if !jumped {
                        // Avoid O(Lines * Bytes) rescans on non-standard `END  SEC`, lowercase, or EOF
                        active_sec_upper = false;
                    }
                }
            }

            let nl = memchr::memchr(b'\n', &data[pos..n])
                .map(|r| pos + r)
                .unwrap_or(n);
            let line_raw = &data[pos..nl];
            let next_pos = if nl < n { nl + 1 } else { n };
            let line = trim_ascii(line_raw);

            if let Some(sec) = active_sec {
                if matches!(sec, b"PROPERTYDEFINITIONS" | b"BEGINEXT") {
                    if !sec_in_quote && is_end_section_line(line, sec) {
                        skip_hdr_ranges.push((sec_kw_start, next_pos));
                        active_sec = None;
                        active_sec_upper = false;
                        sec_in_quote = false;
                    } else {
                        sec_in_quote = advance_def_quote_state(line, sec_in_quote);
                    }
                    pos = next_pos;
                    continue;
                }
                let end_pos_opt = if is_end_section_line(line, sec) {
                    Some(pos)
                } else if !line.is_empty() && line[0] != b'#' {
                    find_inline_end_kw_pos(line_raw, sec).map(|rel| pos + rel)
                } else {
                    None
                };
                if let Some(body_end) = end_pos_opt {
                    match sec {
                        b"COMPONENTS" => {
                            if body_end > sec_body_start {
                                comp_ranges.push((sec_body_start, body_end));
                            }
                        }
                        b"NETS" => {
                            if body_end > sec_body_start {
                                net_ranges.push((sec_body_start, body_end));
                            }
                        }
                        b"PINS" => {
                            skip_hdr_ranges.push((sec_kw_start, next_pos));
                            if body_end > sec_body_start {
                                pin_ranges.push((sec_body_start, body_end));
                                pins_bytes.extend_from_slice(&data[sec_body_start..body_end]);
                                pins_bytes.push(b'\n');
                            }
                        }
                        b"REGIONS" => {
                            skip_hdr_ranges.push((sec_kw_start, next_pos));
                            if body_end > sec_body_start {
                                region_ranges.push((sec_body_start, body_end));
                                regions_bytes.extend_from_slice(&data[sec_body_start..body_end]);
                                regions_bytes.push(b'\n');
                            }
                        }
                        b"BLOCKAGES" => {
                            skip_hdr_ranges.push((sec_kw_start, next_pos));
                            if body_end > sec_body_start {
                                blockage_ranges.push((sec_body_start, body_end));
                                blockages_bytes.extend_from_slice(&data[sec_body_start..body_end]);
                                blockages_bytes.push(b'\n');
                            }
                        }
                        b"GROUPS" => {
                            skip_hdr_ranges.push((sec_kw_start, next_pos));
                            if body_end > sec_body_start {
                                group_ranges.push((sec_body_start, body_end));
                                groups_bytes.extend_from_slice(&data[sec_body_start..body_end]);
                                groups_bytes.push(b'\n');
                            }
                        }
                        b"SCANCHAINS" => {
                            skip_hdr_ranges.push((sec_kw_start, next_pos));
                            if body_end > sec_body_start {
                                scanchains_ranges.push((sec_body_start, body_end));
                                if scanchains_bytes.len() < 64 * 1024 * 1024 {
                                    let sl = &data[sec_body_start..body_end];
                                    let take = sl.len().min(64 * 1024 * 1024 - scanchains_bytes.len());
                                    scanchains_bytes.extend_from_slice(&sl[..take]);
                                    scanchains_bytes.push(b'\n');
                                }
                            }
                        }
                        b"SPECIALNETS" | b"SLOTS" | b"FILLS" | b"PINPROPERTIES" => {
                            skip_hdr_ranges.push((sec_kw_start, next_pos));
                        }
                        b"VIAS" | b"NONDEFAULTRULES" => {
                            const EXTRA_CAP: usize = 64 * 1024 * 1024;
                            if saw_first_big && extra_hdr_bytes.len() < EXTRA_CAP {
                                let sl = &data[sec_kw_start..next_pos];
                                let avail = EXTRA_CAP - extra_hdr_bytes.len();
                                let take = sl.len().min(avail);
                                extra_hdr_bytes.push(b'\n');
                                extra_hdr_bytes.extend_from_slice(&sl[..take]);
                                if take < sl.len() {
                                    extra_hdr_bytes.extend_from_slice(b"\nEND ");
                                    extra_hdr_bytes.extend_from_slice(sec);
                                }
                                extra_hdr_bytes.push(b'\n');
                            }
                        }
                        _ => {}
                    }
                    active_sec = None;
                    active_sec_upper = false;
                }
                pos = next_pos;
                continue;
            }

            if line.is_empty() || line[0] == b'#' {
                pos = next_pos;
                continue;
            }

            if let Some(kw) = match_top_keyword(line) {
                match kw {
                    b"DESIGN" => {
                        let semi_end = find_first_safe_def_semicolon(data, pos, n, pos, false, false)
                            .unwrap_or(next_pos);
                        let raw_stmt = if semi_end > pos && data[semi_end - 1] == b';' {
                            &data[pos..semi_end - 1]
                        } else {
                            &data[pos..semi_end]
                        };
                        let cleaned = strip_def_comments_and_quotes(raw_stmt);
                        let stmt = trim_ascii(&cleaned);
                        let toks: Vec<&[u8]> = stmt
                            .split(|&b| b.is_ascii_whitespace())
                            .filter(|t| !t.is_empty())
                            .collect();
                        if toks.len() >= 2 && design_name.is_none() {
                            design_name = Some(String::from_utf8_lossy(toks[1]).into_owned());
                        }
                        pos = semi_end;
                        continue;
                    }
                    b"UNITS" => {
                        let semi_end = find_first_safe_def_semicolon(data, pos, n, pos, false, false)
                            .unwrap_or(next_pos);
                        let raw_stmt = if semi_end > pos && data[semi_end - 1] == b';' {
                            &data[pos..semi_end - 1]
                        } else {
                            &data[pos..semi_end]
                        };
                        let cleaned = strip_def_comments_and_quotes(raw_stmt);
                        let stmt = trim_ascii(&cleaned);
                        let toks: Vec<&[u8]> = stmt
                            .split(|&b| b.is_ascii_whitespace())
                            .filter(|t| !t.is_empty())
                            .collect();
                        if toks.len() >= 4
                            && eq_ignore_ascii_case(toks[1], b"DISTANCE")
                            && eq_ignore_ascii_case(toks[2], b"MICRONS")
                        {
                            if let Some(v) = parse_i64_ascii(toks[3]) {
                                if v > 0 {
                                    dbu = Some(v as f64);
                                }
                            }
                        }
                        pos = semi_end;
                        continue;
                    }
                    b"DIEAREA" => {
                        let semi_end = find_first_safe_def_semicolon(data, pos, n, pos, false, false)
                            .unwrap_or(next_pos);
                        let raw_stmt = if semi_end > pos && data[semi_end - 1] == b';' {
                            &data[pos..semi_end - 1]
                        } else {
                            &data[pos..semi_end]
                        };
                        let pts = parse_die_pts_from_stmt(raw_stmt);
                        if pts.len() >= 2 {
                            die_pts = pts;
                        }
                        pos = semi_end;
                        continue;
                    }
                    b"PROPERTYDEFINITIONS" | b"BEGINEXT" => {
                        let single_line_closed = (kw == b"PROPERTYDEFINITIONS"
                            && line_contains_unquoted_end_kw_ci(line, b"PROPERTYDEFINITIONS"))
                            || (kw == b"BEGINEXT" && line_contains_unquoted_kw_ci(line, b"ENDEXT"));
                        if single_line_closed {
                            skip_hdr_ranges.push((pos, next_pos));
                        } else {
                            active_sec = Some(kw);
                            active_sec_upper = false;
                            sec_kw_start = pos;
                            sec_body_start = next_pos;
                            sec_in_quote = advance_def_quote_state(line, false);
                        }
                        pos = next_pos;
                        continue;
                    }
                    _ => {
                        if !saw_first_big && matches!(kw, b"COMPONENTS" | b"NETS") {
                            saw_first_big = true;
                            header_limit = pos;
                        }
                        let semi_end = find_first_safe_def_semicolon(data, pos, n, pos, false, false)
                            .unwrap_or(next_pos);
                        active_sec = Some(kw);
                        active_sec_upper = line.len() >= kw.len() && &line[..kw.len()] == kw;
                        sec_kw_start = pos;
                        sec_body_start = semi_end;
                        pos = sec_body_start;
                        continue;
                    }
                }
            }
            pos = next_pos;
        }

        if matches!(
            active_sec,
            Some(
                b"PROPERTYDEFINITIONS"
                    | b"BEGINEXT"
                    | b"PINS"
                    | b"REGIONS"
                    | b"BLOCKAGES"
                    | b"GROUPS"
                    | b"SCANCHAINS"
                    | b"SPECIALNETS"
                    | b"SLOTS"
                    | b"FILLS"
                    | b"PINPROPERTIES"
            )
        ) {
            skip_hdr_ranges.push((sec_kw_start, n));
        }

        let hdr_cap: usize = 64 * 1024 * 1024;
        let mut header_bytes: Vec<u8> = Vec::with_capacity(header_limit.min(hdr_cap));
        let mut cur_h = 0usize;
        for &(sk_s, sk_e) in &skip_hdr_ranges {
            if sk_s >= header_limit || header_bytes.len() >= hdr_cap {
                break;
            }
            if sk_s > cur_h {
                let take = (sk_s - cur_h).min(hdr_cap - header_bytes.len());
                header_bytes.extend_from_slice(&data[cur_h..cur_h + take]);
            }
            if sk_e > cur_h {
                cur_h = sk_e.min(header_limit);
            }
        }
        if cur_h < header_limit && header_bytes.len() < hdr_cap {
            let take = (header_limit - cur_h).min(hdr_cap - header_bytes.len());
            header_bytes.extend_from_slice(&data[cur_h..cur_h + take]);
        }
        if !extra_hdr_bytes.is_empty() {
            header_bytes.extend_from_slice(&extra_hdr_bytes);
        }
        DefIndexOut {
            design_name,
            dbu,
            die_pts,
            comp_ranges,
            net_ranges,
            pin_ranges,
            region_ranges,
            blockage_ranges,
            group_ranges,
            scanchains_ranges,
            pins_bytes,
            regions_bytes,
            blockages_bytes,
            groups_bytes,
            scanchains_bytes,
            header_bytes,
        }
    }

    fn scan_def_gz_stream(def_path: &str) -> Result<DefIndexOut, String> {
        let mut child_opt = None;
        for bin in &["pigz", "gzip"] {
            if let Ok(ch) = Command::new(bin)
                .arg("-dc")
                .arg(def_path)
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
            {
                child_opt = Some(ch);
                break;
            }
        }
        let mut reader_box: Box<dyn Read> = if let Some(ref mut ch) = child_opt {
            Box::new(BufReader::with_capacity(4 * 1024 * 1024, ch.stdout.take().unwrap()))
        } else {
            let f = File::open(Path::new(def_path)).map_err(|e| e.to_string())?;
            Box::new(MultiGzDecoder::new(BufReader::with_capacity(4 * 1024 * 1024, f)))
        };

        const HDR_CAP: usize = 64 * 1024 * 1024;
        let mut design_name: Option<String> = None;
        let mut dbu: Option<f64> = None;
        let mut die_pts: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
        let mut pins_bytes: Vec<u8> = Vec::new();
        let mut regions_bytes: Vec<u8> = Vec::new();
        let mut blockages_bytes: Vec<u8> = Vec::new();
        let mut groups_bytes: Vec<u8> = Vec::new();
        let mut scanchains_bytes: Vec<u8> = Vec::new();
        let mut header_bytes: Vec<u8> = Vec::new();
        let mut saw_first_big = false;
        let mut active_sec: Option<&'static [u8]> = None;
        let mut sec_in_quote = false;
        let mut hdr_sec_truncated = false;

        let mut buf: Vec<u8> = Vec::with_capacity(4 * 1024 * 1024);
        let mut tmp = vec![0u8; 2 * 1024 * 1024];
        let mut stmt_buf: Vec<u8> = Vec::new();
        let mut pending_stmt: Option<&'static [u8]> = None;
        let mut eof = false;

        let finish_pending = |kw: &[u8],
                              raw_stmt: &[u8],
                              design_name: &mut Option<String>,
                              dbu: &mut Option<f64>,
                              die_pts: &mut Vec<(Vec<u8>, Vec<u8>)>| {
            let cleaned = strip_def_comments_and_quotes(raw_stmt);
            let s = trim_ascii(&cleaned);
            match kw {
                b"DESIGN" => {
                    let toks: Vec<&[u8]> = s
                        .split(|&b| b.is_ascii_whitespace() || b == b';')
                        .filter(|t| !t.is_empty())
                        .collect();
                    if toks.len() >= 2 && design_name.is_none() {
                        *design_name = Some(String::from_utf8_lossy(toks[1]).into_owned());
                    }
                }
                b"UNITS" => {
                    let toks: Vec<&[u8]> = s
                        .split(|&b| b.is_ascii_whitespace() || b == b';')
                        .filter(|t| !t.is_empty())
                        .collect();
                    if toks.len() >= 4
                        && eq_ignore_ascii_case(toks[1], b"DISTANCE")
                        && eq_ignore_ascii_case(toks[2], b"MICRONS")
                    {
                        if let Some(v) = parse_i64_ascii(toks[3]) {
                            if v > 0 {
                                *dbu = Some(v as f64);
                            }
                        }
                    }
                }
                b"DIEAREA" => {
                    let pts = parse_die_pts_from_stmt(s);
                    if pts.len() >= 2 {
                        *die_pts = pts;
                    }
                }
                _ => {}
            }
        };

        let mut push_sec_body = |sec: &[u8], body: &[u8], header_bytes: &mut Vec<u8>, hdr_trunc: &mut bool| {
            match sec {
                b"PINS" => {
                    pins_bytes.extend_from_slice(body);
                    pins_bytes.push(b'\n');
                }
                b"REGIONS" => {
                    regions_bytes.extend_from_slice(body);
                    regions_bytes.push(b'\n');
                }
                b"BLOCKAGES" => {
                    blockages_bytes.extend_from_slice(body);
                    blockages_bytes.push(b'\n');
                }
                b"GROUPS" => {
                    groups_bytes.extend_from_slice(body);
                    groups_bytes.push(b'\n');
                }
                b"SCANCHAINS" => {
                    if scanchains_bytes.len() < 64 * 1024 * 1024 {
                        let take = body.len().min(64 * 1024 * 1024 - scanchains_bytes.len());
                        scanchains_bytes.extend_from_slice(&body[..take]);
                        scanchains_bytes.push(b'\n');
                    }
                }
                b"VIAS" | b"NONDEFAULTRULES" => {
                    if header_bytes.len() < HDR_CAP {
                        let avail = HDR_CAP - header_bytes.len();
                        let take = body.len().min(avail);
                        header_bytes.extend_from_slice(&body[..take]);
                        header_bytes.push(b'\n');
                        if take < body.len() {
                            *hdr_trunc = true;
                        }
                    } else {
                        *hdr_trunc = true;
                    }
                }
                _ => {}
            }
        };

        let mut read_err: Option<String> = None;
        while !eof {
            let nr = match reader_box.read(&mut tmp) {
                Ok(n) => n,
                Err(e) => {
                    read_err = Some(e.to_string());
                    break;
                }
            };
            if nr == 0 {
                eof = true;
            } else {
                buf.extend_from_slice(&tmp[..nr]);
            }
            let mut cursor = 0usize;
            while cursor < buf.len() {
                let nl_opt = memchr::memchr(b'\n', &buf[cursor..]).map(|r| cursor + r);
                let (nl, next_c) = match nl_opt {
                    Some(nl) => (nl, nl + 1),
                    None if eof => (buf.len(), buf.len()),
                    None => break,
                };
                let line_raw = &buf[cursor..nl];
                let line = trim_ascii(line_raw);
                cursor = next_c;

                if let Some(pkw) = pending_stmt {
                    stmt_buf.extend_from_slice(line_raw);
                    stmt_buf.push(b'\n');
                    if !saw_first_big && header_bytes.len() < HDR_CAP {
                        header_bytes.extend_from_slice(line_raw);
                        header_bytes.push(b'\n');
                    }
                    if let Some(se) = find_first_safe_def_semicolon(&stmt_buf, 0, stmt_buf.len(), 0, false, false) {
                        finish_pending(pkw, &stmt_buf[..se.saturating_sub(1)], &mut design_name, &mut dbu, &mut die_pts);
                        stmt_buf.clear();
                        pending_stmt = None;
                    }
                    continue;
                }

                if let Some(sec) = active_sec {
                    if matches!(sec, b"PROPERTYDEFINITIONS" | b"BEGINEXT") {
                        if !sec_in_quote && is_end_section_line(line, sec) {
                            active_sec = None;
                            sec_in_quote = false;
                        } else {
                            sec_in_quote = advance_def_quote_state(line, sec_in_quote);
                        }
                        continue;
                    }
                    if is_end_section_line(line, sec) {
                        if matches!(sec, b"VIAS" | b"NONDEFAULTRULES") {
                            if hdr_sec_truncated || header_bytes.len() < HDR_CAP {
                                header_bytes.extend_from_slice(b"\nEND ");
                                header_bytes.extend_from_slice(sec);
                                header_bytes.push(b'\n');
                            }
                        }
                        active_sec = None;
                        hdr_sec_truncated = false;
                        continue;
                    }
                    if !line.is_empty() && line[0] != b'#' {
                        if let Some(ep) = find_inline_end_kw_pos(line_raw, sec) {
                            let body_part = trim_ascii(&line_raw[..ep]);
                            if !body_part.is_empty() {
                                push_sec_body(sec, body_part, &mut header_bytes, &mut hdr_sec_truncated);
                            }
                            if matches!(sec, b"VIAS" | b"NONDEFAULTRULES") {
                                if hdr_sec_truncated || header_bytes.len() < HDR_CAP {
                                    header_bytes.extend_from_slice(b"\nEND ");
                                    header_bytes.extend_from_slice(sec);
                                    header_bytes.push(b'\n');
                                }
                            }
                            active_sec = None;
                            hdr_sec_truncated = false;
                            continue;
                        }
                    }
                    push_sec_body(sec, line_raw, &mut header_bytes, &mut hdr_sec_truncated);
                    continue;
                }

                if line.is_empty() || line[0] == b'#' {
                    continue;
                }
                if let Some(kw) = match_top_keyword(line) {
                    match kw {
                        b"DESIGN" | b"UNITS" | b"DIEAREA" => {
                            if !saw_first_big && header_bytes.len() < HDR_CAP {
                                header_bytes.extend_from_slice(line_raw);
                                header_bytes.push(b'\n');
                            }
                            if let Some(se) = find_first_safe_def_semicolon(line, 0, line.len(), 0, false, false) {
                                finish_pending(kw, &line[..se.saturating_sub(1)], &mut design_name, &mut dbu, &mut die_pts);
                            } else {
                                stmt_buf.clear();
                                stmt_buf.extend_from_slice(line_raw);
                                stmt_buf.push(b'\n');
                                pending_stmt = Some(kw);
                            }
                        }
                        b"PROPERTYDEFINITIONS" | b"BEGINEXT" => {
                            let single_line_closed = (kw == b"PROPERTYDEFINITIONS"
                                && line_contains_unquoted_end_kw_ci(line, b"PROPERTYDEFINITIONS"))
                                || (kw == b"BEGINEXT" && line_contains_unquoted_kw_ci(line, b"ENDEXT"));
                            if !single_line_closed {
                                sec_in_quote = advance_def_quote_state(line, false);
                                active_sec = Some(kw);
                            }
                        }
                        _ => {
                            if !saw_first_big && matches!(kw, b"COMPONENTS" | b"NETS") {
                                saw_first_big = true;
                            }
                            hdr_sec_truncated = false;
                            if matches!(kw, b"VIAS" | b"NONDEFAULTRULES") && header_bytes.len() < HDR_CAP {
                                header_bytes.push(b'\n');
                                header_bytes.extend_from_slice(line_raw);
                                header_bytes.push(b'\n');
                            }
                            // Handle same-line `<SECTION> <count> ; [body] END <SECTION>`
                            let mut closed_same_line = false;
                            if let Some(se) = find_first_safe_def_semicolon(line_raw, 0, line_raw.len(), 0, false, false) {
                                let tail = trim_ascii(&line_raw[se..]);
                                if !tail.is_empty() {
                                    if is_end_section_line(tail, kw) {
                                        closed_same_line = true;
                                    } else if let Some(ep) = find_inline_end_kw_pos(tail, kw) {
                                        let body_part = trim_ascii(&tail[..ep]);
                                        if !body_part.is_empty() {
                                            push_sec_body(kw, body_part, &mut header_bytes, &mut hdr_sec_truncated);
                                        }
                                        closed_same_line = true;
                                    } else {
                                        push_sec_body(kw, tail, &mut header_bytes, &mut hdr_sec_truncated);
                                    }
                                }
                            }
                            if closed_same_line {
                                if matches!(kw, b"VIAS" | b"NONDEFAULTRULES") && hdr_sec_truncated {
                                    header_bytes.extend_from_slice(b"\nEND ");
                                    header_bytes.extend_from_slice(kw);
                                    header_bytes.push(b'\n');
                                }
                            } else {
                                active_sec = Some(kw);
                            }
                        }
                    }
                } else if !saw_first_big && header_bytes.len() < HDR_CAP {
                    header_bytes.extend_from_slice(line_raw);
                    header_bytes.push(b'\n');
                }
            }
            if cursor > 0 {
                buf.drain(..cursor);
            }
        }
        if let Some(pkw) = pending_stmt.take() {
            finish_pending(pkw, &stmt_buf, &mut design_name, &mut dbu, &mut die_pts);
        }
        drop(reader_box);
        if let Some(mut ch) = child_opt {
            if read_err.is_some() {
                let _ = ch.kill();
                let _ = ch.wait();
            } else {
                match ch.wait() {
                    Ok(status) if status.success() => {}
                    Ok(status) => {
                        return Err(format!(
                            "gzip decompression failed for {def_path} (exit status: {status})"
                        ));
                    }
                    Err(e) => return Err(format!("failed waiting on gzip process: {e}")),
                }
            }
        }
        if let Some(e) = read_err {
            return Err(e);
        }
        Ok(DefIndexOut {
            design_name,
            dbu,
            die_pts,
            comp_ranges: Vec::new(),
            net_ranges: Vec::new(),
            pin_ranges: Vec::new(),
            region_ranges: Vec::new(),
            blockage_ranges: Vec::new(),
            group_ranges: Vec::new(),
            scanchains_ranges: Vec::new(),
            pins_bytes,
            regions_bytes,
            blockages_bytes,
            groups_bytes,
            scanchains_bytes,
            header_bytes,
        })
    }

    let idx_out = py
        .allow_threads(|| -> Result<DefIndexOut, String> {
            let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");
            if is_gz {
                return scan_def_gz_stream(&def_path);
            }
            let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
            let meta = file.metadata().map_err(|e| e.to_string())?;
            if meta.len() == 0 {
                return Ok(DefIndexOut {
                    design_name: None,
                    dbu: None,
                    die_pts: Vec::new(),
                    comp_ranges: Vec::new(),
                    net_ranges: Vec::new(),
                    pin_ranges: Vec::new(),
                    region_ranges: Vec::new(),
                    blockage_ranges: Vec::new(),
                    group_ranges: Vec::new(),
                    scanchains_ranges: Vec::new(),
                    pins_bytes: Vec::new(),
                    regions_bytes: Vec::new(),
                    blockages_bytes: Vec::new(),
                    groups_bytes: Vec::new(),
                    scanchains_bytes: Vec::new(),
                    header_bytes: Vec::new(),
                });
            }
            let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
            Ok(scan_def_buffer(&mmap))
        })
        .map_err(PyValueError::new_err)?;

    let out = PyDict::new(py);
    out.set_item("design_name", idx_out.design_name)?;
    out.set_item("dbu", idx_out.dbu)?;
    let py_die = PyList::empty(py);
    for (x, y) in idx_out.die_pts {
        py_die.append((PyBytes::new(py, &x).unbind(), PyBytes::new(py, &y).unbind()))?;
    }
    out.set_item("die_pts", py_die)?;
    out.set_item("comp_ranges", idx_out.comp_ranges)?;
    out.set_item("net_ranges", idx_out.net_ranges)?;
    out.set_item("pin_ranges", idx_out.pin_ranges)?;
    out.set_item("region_ranges", idx_out.region_ranges)?;
    out.set_item("blockage_ranges", idx_out.blockage_ranges)?;
    out.set_item("group_ranges", idx_out.group_ranges)?;
    out.set_item("scanchains_ranges", idx_out.scanchains_ranges)?;
    out.set_item("pins_bytes", PyBytes::new(py, &idx_out.pins_bytes))?;
    out.set_item("regions_bytes", PyBytes::new(py, &idx_out.regions_bytes))?;
    out.set_item("blockages_bytes", PyBytes::new(py, &idx_out.blockages_bytes))?;
    out.set_item("groups_bytes", PyBytes::new(py, &idx_out.groups_bytes))?;
    out.set_item("scanchains_bytes", PyBytes::new(py, &idx_out.scanchains_bytes))?;
    out.set_item("header_bytes", PyBytes::new(py, &idx_out.header_bytes))?;
    Ok(out.unbind())
}

// ── Per-thread COMPONENTS accumulator & direct pack builder ──────────────────

#[derive(Clone, Copy)]
struct StdMasterInfo {
    w_um: f64,
    h_um: f64,
    area: f64,
    mcode: u32,
    vt: u8,
    kind: u8,
    drv: u32,
    pmk: u8,
    w_dbu: i64,
    h_dbu: i64,
    pin_tid: u16,
}

struct ModAccRs {
    count: usize,
    area: f64,
    sum_ix: i64,
    sum_iy: i64,
    ixs: Vec<i64>,
    iys: Vec<i64>,
    tiles: Vec<f64>,
}

impl ModAccRs {
    fn new() -> Self {
        Self {
            count: 0,
            area: 0.0,
            sum_ix: 0,
            sum_iy: 0,
            ixs: Vec::new(),
            iys: Vec::new(),
            tiles: vec![0.0; MODULE_TILE_COUNT],
        }
    }

    fn merge_from(&mut self, other: &ModAccRs) {
        let n1 = self.count;
        let n2 = other.count;
        let total = n1 + n2;
        self.count = total;
        self.area += other.area;
        self.sum_ix += other.sum_ix;
        self.sum_iy += other.sum_iy;
        if total <= MAX_MOD_SAMPLES {
            self.ixs.extend_from_slice(&other.ixs);
            self.iys.extend_from_slice(&other.iys);
        } else if !other.ixs.is_empty() {
            let mut target1 = if n1 > 0 {
                ((MAX_MOD_SAMPLES as f64) * (n1 as f64 / total as f64))
                    .round()
                    .max(1.0) as usize
            } else {
                0
            }
            .min(self.ixs.len());
            let target2 = other.ixs.len().min(MAX_MOD_SAMPLES.saturating_sub(target1));
            if target1 + target2 < MAX_MOD_SAMPLES && self.ixs.len() > target1 {
                target1 = self.ixs.len().min(MAX_MOD_SAMPLES.saturating_sub(target2));
            }
            if target1 < self.ixs.len() {
                let step1 = if target1 > 0 {
                    self.ixs.len() as f64 / target1 as f64
                } else {
                    1.0
                };
                let mut new_x = Vec::with_capacity(target1 + target2);
                let mut new_y = Vec::with_capacity(target1 + target2);
                for i in 0..target1 {
                    let idx = ((i as f64) * step1) as usize;
                    new_x.push(self.ixs[idx]);
                    new_y.push(self.iys[idx]);
                }
                self.ixs = new_x;
                self.iys = new_y;
            }
            if target2 < other.ixs.len() {
                let step2 = if target2 > 0 {
                    other.ixs.len() as f64 / target2 as f64
                } else {
                    1.0
                };
                for i in 0..target2 {
                    let idx = ((i as f64) * step2) as usize;
                    self.ixs.push(other.ixs[idx]);
                    self.iys.push(other.iys[idx]);
                }
            } else {
                self.ixs.extend_from_slice(&other.ixs);
                self.iys.extend_from_slice(&other.iys);
            }
        }
        for i in 0..MODULE_TILE_COUNT {
            let v = other.tiles[i];
            if v != 0.0 {
                self.tiles[i] += v;
            }
        }
    }
}

struct CellChunkBuf {
    xs: Vec<u16>,
    ys: Vec<u16>,
    sids: Vec<u16>,
    attrs: Vec<u8>,
    pin_tids: Vec<u16>,
    pin_orients: Vec<u8>,
}

struct NameParentBuf {
    leaves: Vec<Vec<u8>>,
    xs: Vec<u16>,
    ys: Vec<u16>,
    kinds: Vec<u8>,
}

struct PmkRecRs {
    pmk_code: u8,
    inst_b: Vec<u8>,
    x_um: f64,
    y_um: f64,
    w_um: f64,
    h_um: f64,
}

struct CompShard {
    std_count: usize,
    std_area: f64,
    ignored_count: usize,
    ff_count: usize,
    lat_count: usize,
    density: Vec<f64>,
    vt: [Vec<f64>; 8],
    drv: [Vec<f64>; 8],
    mod_accs: FxHashMap<Vec<u8>, ModAccRs>,
    macro_stmts: Vec<Vec<u8>>,
    unknown_masters: FxHashSet<Vec<u8>>,
    controller_cells: Vec<(Vec<u8>, String, String)>,
    seq_hashes: Vec<i64>,
    exc_hashes: Vec<i64>,
    exc_pids: Vec<u32>,
    // Cell pack & Pin pack
    size_map: FxHashMap<(i64, i64), u16>,
    size_list: Vec<(i64, i64)>,
    node_map: FxHashMap<Vec<u8>, u32>,
    node_keys: Vec<Vec<u8>>,
    node_counts: Vec<usize>,
    node_areas: Vec<f64>,
    node_ff_counts: Vec<usize>,
    node_lat_counts: Vec<usize>,
    chunks: FxHashMap<(u32, u16, u16), CellChunkBuf>,
    // Cell name pack
    name_parents: FxHashMap<Vec<u8>, NameParentBuf>,
    // PMK pack
    pmk_records: Vec<PmkRecRs>,
}

impl CompShard {
    fn new(grid_len: usize, seed_sizes: &[(i64, i64)]) -> Self {
        let mut size_map = FxHashMap::default();
        let mut size_list = Vec::with_capacity(seed_sizes.len() + 64);
        for &(w, h) in seed_sizes {
            if size_list.len() < MAX_SIZE_TABLE_V2 && !size_map.contains_key(&(w, h)) {
                let id = size_list.len() as u16;
                size_map.insert((w, h), id);
                size_list.push((w, h));
            }
        }
        Self {
            std_count: 0,
            std_area: 0.0,
            ignored_count: 0,
            ff_count: 0,
            lat_count: 0,
            density: vec![0.0; grid_len],
            vt: std::array::from_fn(|_| vec![0.0; grid_len]),
            drv: std::array::from_fn(|_| vec![0.0; grid_len]),
            mod_accs: FxHashMap::default(),
            macro_stmts: Vec::new(),
            unknown_masters: FxHashSet::default(),
            controller_cells: Vec::new(),
            seq_hashes: Vec::new(),
            exc_hashes: Vec::new(),
            exc_pids: Vec::new(),
            size_map,
            size_list,
            node_map: FxHashMap::default(),
            node_keys: Vec::new(),
            node_counts: Vec::new(),
            node_areas: Vec::new(),
            node_ff_counts: Vec::new(),
            node_lat_counts: Vec::new(),
            chunks: FxHashMap::default(),
            name_parents: FxHashMap::default(),
            pmk_records: Vec::new(),
        }
    }

    #[inline]
    fn get_or_add_size(&mut self, w_dbu: i64, h_dbu: i64) -> u16 {
        if let Some(&id) = self.size_map.get(&(w_dbu, h_dbu)) {
            return id;
        }
        if self.size_list.len() < MAX_SIZE_TABLE_V2 {
            let id = self.size_list.len() as u16;
            self.size_map.insert((w_dbu, h_dbu), id);
            self.size_list.push((w_dbu, h_dbu));
            id
        } else {
            0
        }
    }
}

/// Match `^(.*_rtl_tessent_mbist_c(\d+)_controller_inst)(?:<sep>|$)` case-insensitively on clean instance bytes.
fn match_tessent_mbist_ctrl(clean_inst: &[u8], sep_b: &[u8]) -> Option<(Vec<u8>, String)> {
    let lower = clean_inst.to_ascii_lowercase();
    let marker = b"_rtl_tessent_mbist_c";
    let mpos = memmem::find(&lower, marker)?;
    let digit_start = mpos + marker.len();
    let mut d = digit_start;
    while d < lower.len() && lower[d].is_ascii_digit() {
        d += 1;
    }
    if d == digit_start {
        return None;
    }
    let suffix = b"_controller_inst";
    if d + suffix.len() > lower.len() || &lower[d..d + suffix.len()] != suffix {
        return None;
    }
    let ctrl_end = d + suffix.len();
    if ctrl_end < clean_inst.len() && !clean_inst[ctrl_end..].starts_with(sep_b) {
        return None;
    }
    let cnum = String::from_utf8_lossy(&clean_inst[digit_start..d]).into_owned();
    Some((clean_inst[..ctrl_end].to_vec(), cnum))
}

#[inline]
fn parse_std_placement_fast(rest: &[u8]) -> Option<(i64, i64, u8)> {
    let mut pos = 0usize;
    while let Some(rel) = memchr::memchr(b'+', &rest[pos..]) {
        let mut p = pos + rel + 1;
        while p < rest.len() && rest[p].is_ascii_whitespace() {
            p += 1;
        }
        let ks = p;
        while p < rest.len() && rest[p].is_ascii_alphabetic() {
            p += 1;
        }
        let kw = &rest[ks..p];
        if eq_ignore_ascii_case(kw, b"PLACED")
            || eq_ignore_ascii_case(kw, b"FIXED")
            || eq_ignore_ascii_case(kw, b"COVER")
        {
            while p < rest.len() && rest[p].is_ascii_whitespace() {
                p += 1;
            }
            if p < rest.len() && rest[p] == b'(' {
                p += 1;
                while p < rest.len() && rest[p].is_ascii_whitespace() {
                    p += 1;
                }
                let xs = p;
                while p < rest.len() && !rest[p].is_ascii_whitespace() && rest[p] != b')' {
                    p += 1;
                }
                let ix = parse_i64_ascii(&rest[xs..p])?;
                while p < rest.len() && rest[p].is_ascii_whitespace() {
                    p += 1;
                }
                let ys = p;
                while p < rest.len() && !rest[p].is_ascii_whitespace() && rest[p] != b')' {
                    p += 1;
                }
                let iy = parse_i64_ascii(&rest[ys..p])?;
                while p < rest.len() && rest[p] != b')' {
                    p += 1;
                }
                if p < rest.len() {
                    p += 1;
                }
                while p < rest.len() && rest[p].is_ascii_whitespace() {
                    p += 1;
                }
                let os = p;
                while p < rest.len() && rest[p].is_ascii_alphabetic() {
                    p += 1;
                }
                let ocode = parse_orient_code_b(&rest[os..p]);
                return Some((ix, iy, ocode));
            }
        }
        pos = pos + rel + 1;
    }
    None
}

struct CompScanCtx<'a> {
    master_std: &'a FxHashMap<Vec<u8>, StdMasterInfo>,
    master_macro: &'a FxHashSet<Vec<u8>>,
    master_ignore: &'a FxHashSet<Vec<u8>>,
    exact_macros: &'a FxHashSet<Vec<u8>>,
    bist_insts: &'a FxHashSet<Vec<u8>>,
    ignored_prefixes: &'a [Vec<u8>],
    bist_ctrl_prefixes: &'a [(Vec<u8>, Vec<u8>)],
    dbu: f64,
    die_x0_i: i64,
    die_y0_i: i64,
    inv_span_x_grid: f64,
    inv_span_y_grid: f64,
    inv_span_x_tile: f64,
    inv_span_y_tile: f64,
    inv_span_x_name: f64,
    inv_span_y_name: f64,
    chunk_span_x: i64,
    chunk_span_y: i64,
    pos_quantum: i64,
    grid_size: usize,
    sep_b: &'a [u8],
    cell_hier_depth: usize,
    include_cell_pack: bool,
    include_cell_name_pack: bool,
    include_pin_pack: bool,
    include_pmk_pack: bool,
    auto_detect_bist: bool,
}

#[inline]
fn ensure_clean<'a>(raw: &[u8], buf: &'a mut Vec<u8>, ready: &mut bool) -> &'a [u8] {
    if !*ready {
        buf.clear();
        if memchr::memchr(b'\\', raw).is_none() {
            buf.extend_from_slice(raw);
        } else {
            for &b in raw {
                if b != b'\\' {
                    buf.push(b);
                }
            }
        }
        *ready = true;
    }
    buf.as_slice()
}

fn process_comp_slice(slice_raw: &[u8], ctx: &CompScanCtx<'_>, shard: &mut CompShard) {
    let cleaned = strip_def_comments_and_quotes(slice_raw);
    let block: &[u8] = &cleaned;
    let check_mbist = ctx.auto_detect_bist && contains_tessent_mbist_ci(block);
    let has_bist = !ctx.bist_insts.is_empty();
    let has_exact = !ctx.exact_macros.is_empty();
    let has_ignored_pfx = !ctx.ignored_prefixes.is_empty();
    let has_bist_ctrl_pfx = !ctx.bist_ctrl_prefixes.is_empty();
    let grid_m1 = (ctx.grid_size as i64) - 1;
    let sep_len = ctx.sep_b.len().max(1);
    let sep_single = if sep_len == 1 { Some(ctx.sep_b[0]) } else { None };

    let mut pos = 0usize;
    let blen = block.len();
    let mut clean_buf: Vec<u8> = Vec::with_capacity(256);

    while pos < blen {
        let semi = memchr::memchr(b';', &block[pos..blen])
            .map(|r| pos + r)
            .unwrap_or(blen);
        let st_s = trim_ascii(&block[pos..semi]);
        pos = if semi < blen { semi + 1 } else { blen };
        if st_s.len() < 5 || st_s[0] != b'-' || st_s[1] > 32 {
            continue;
        }
        let mut p = 2usize;
        while p < st_s.len() && st_s[p].is_ascii_whitespace() {
            p += 1;
        }
        let inst_s = p;
        while p < st_s.len() && !st_s[p].is_ascii_whitespace() {
            p += 1;
        }
        let raw_inst_b = &st_s[inst_s..p];
        if raw_inst_b.is_empty() {
            continue;
        }
        while p < st_s.len() && st_s[p].is_ascii_whitespace() {
            p += 1;
        }
        let mast_s = p;
        while p < st_s.len() && !st_s[p].is_ascii_whitespace() {
            p += 1;
        }
        let master_b = &st_s[mast_s..p];
        if master_b.is_empty() {
            continue;
        }
        let rest_b = &st_s[p..];

        let std_info = ctx.master_std.get(master_b);
        let is_known_macro = std_info.is_none() && ctx.master_macro.contains(master_b);
        let is_known_ignore =
            std_info.is_none() && !is_known_macro && ctx.master_ignore.contains(master_b);

        if std_info.is_none() && !is_known_macro && !is_known_ignore {
            shard.unknown_masters.insert(master_b.to_vec());
            continue;
        }

        if is_known_ignore && !has_bist && !has_exact {
            shard.ignored_count += 1;
            continue;
        }

        let mut clean_ready = false;

        let mut bist_ctrl_node_b: Option<Vec<u8>> = None;
        if check_mbist && !is_known_ignore && contains_tessent_mbist_ci(raw_inst_b) {
            let ci = ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready);
            if let Some((ctrl_path, cnum)) = match_tessent_mbist_ctrl(ci, ctx.sep_b) {
                let ctrl_str = String::from_utf8_lossy(&ctrl_path).into_owned();
                shard
                    .controller_cells
                    .push((ci.to_vec(), ctrl_str, cnum));
                let sep_cnt = if let Some(sb) = sep_single {
                    ctrl_path.iter().filter(|&&b| b == sb).count()
                } else {
                    memmem::find_iter(&ctrl_path, ctx.sep_b).count()
                };
                if sep_cnt + 1 <= MAX_NODE_DEPTH {
                    bist_ctrl_node_b = Some(ctrl_path);
                }
            }
        }
        if bist_ctrl_node_b.is_none() && has_bist_ctrl_pfx && !is_known_ignore {
            let ci = ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready);
            for (cp, cp_sep) in ctx.bist_ctrl_prefixes {
                if ci == cp.as_slice() || ci.starts_with(cp_sep.as_slice()) {
                    bist_ctrl_node_b = Some(cp.clone());
                    break;
                }
            }
        }

        let bist_hit = if has_bist {
            ctx.bist_insts.contains(raw_inst_b)
                || (memchr::memchr(b'\\', raw_inst_b).is_some()
                    && ctx.bist_insts.contains(ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready)))
        } else {
            false
        };
        let exact_hit = if has_exact {
            ctx.exact_macros.contains(raw_inst_b)
                || (memchr::memchr(b'\\', raw_inst_b).is_some()
                    && ctx.exact_macros.contains(ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready)))
        } else {
            false
        };

        if is_known_macro || bist_hit || exact_hit {
            if shard.macro_stmts.len() < 4000 {
                shard.macro_stmts.push(st_s.to_vec());
            }
            continue;
        }

        if is_known_ignore {
            shard.ignored_count += 1;
            continue;
        }

        let info = *std_info.unwrap();
        if ctx.auto_detect_bist && info.mcode != 0 {
            let ci = ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready);
            let ih = inst_hash64(ci);
            if (info.mcode & 1) != 0 {
                shard.seq_hashes.push(ih);
            }
            if info.mcode >= 2 {
                shard.exc_hashes.push(ih);
                shard.exc_pids.push((info.mcode >> 1) - 1);
            }
        }

        if has_ignored_pfx {
            let matched = ctx
                .ignored_prefixes
                .iter()
                .any(|pfx| raw_inst_b.starts_with(pfx.as_slice()))
                || (memchr::memchr(b'\\', raw_inst_b).is_some() && {
                    let ci = ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready);
                    ctx.ignored_prefixes
                        .iter()
                        .any(|pfx| ci.starts_with(pfx.as_slice()))
                });
            if matched {
                shard.ignored_count += 1;
                continue;
            }
        }

        let Some((ix, iy, orient_code)) = parse_std_placement_fast(rest_b) else {
            continue;
        };
        let orient_rot = matches!(orient_code, 2 | 3 | 6 | 7);

        shard.std_count += 1;
        shard.std_area += info.area;
        if info.kind == 1 {
            shard.ff_count += 1;
        } else if info.kind == 2 {
            shard.lat_count += 1;
        }

        if ctx.include_pmk_pack && info.pmk > 0 && info.pmk < 8 {
            let ci = ensure_clean(raw_inst_b, &mut clean_buf, &mut clean_ready);
            let (pw, ph) = if orient_rot {
                (info.h_um, info.w_um)
            } else {
                (info.w_um, info.h_um)
            };
            shard.pmk_records.push(PmkRecRs {
                pmk_code: info.pmk,
                inst_b: ci.to_vec(),
                x_um: (ix as f64) / ctx.dbu,
                y_um: (iy as f64) / ctx.dbu,
                w_um: pw,
                h_um: ph,
            });
        }

        let gx = ((((ix - ctx.die_x0_i) as f64) * ctx.inv_span_x_grid) as i64).clamp(0, grid_m1)
            as usize;
        let gy = ((((iy - ctx.die_y0_i) as f64) * ctx.inv_span_y_grid) as i64).clamp(0, grid_m1)
            as usize;
        let t_idx = gy * ctx.grid_size + gx;
        shard.density[t_idx] += info.area;
        if info.vt >= 1 && info.vt <= 8 {
            shard.vt[(info.vt - 1) as usize][t_idx] += info.area;
        }
        if info.drv != 0 {
            let drv_cls = info.drv & 3;
            if drv_cls == 1 {
                shard.drv[0][t_idx] += info.area;
            } else if drv_cls == 2 {
                shard.drv[1][t_idx] += info.area;
            } else if drv_cls == 3 {
                shard.drv[2][t_idx] += info.area;
            }
            if (info.drv & 4) != 0 {
                shard.drv[3][t_idx] += info.area;
            }
            let x10 = info.drv >> 4;
            if x10 > 0 {
                shard.drv[4][t_idx] += info.area * (x10 as f64);
            }
            if (info.drv & 8) == 0 {
                shard.drv[5][t_idx] += info.area;
                if drv_cls == 3 {
                    shard.drv[6][t_idx] += info.area;
                }
                if (info.drv & 4) != 0 {
                    shard.drv[7][t_idx] += info.area;
                }
            }
        }

        let s1 = if let Some(sb) = sep_single {
            memchr::memchr(sb, raw_inst_b)
        } else {
            memmem::find(raw_inst_b, ctx.sep_b)
        };

        if ctx.include_cell_pack {
            let cp_node_slice: &[u8] = if let Some(ref bcn) = bist_ctrl_node_b {
                bcn.as_slice()
            } else if let Some(first_sep) = s1 {
                if first_sep == 0 {
                    b"(top)"
                } else {
                    let mut d_found = 1usize;
                    let mut p_sep = first_sep;
                    while d_found < ctx.cell_hier_depth {
                        let next_sep = if let Some(sb) = sep_single {
                            memchr::memchr(sb, &raw_inst_b[p_sep + 1..]).map(|r| p_sep + 1 + r)
                        } else {
                            memmem::find(&raw_inst_b[p_sep + sep_len..], ctx.sep_b)
                                .map(|r| p_sep + sep_len + r)
                        };
                        match next_sep {
                            Some(ns) => {
                                p_sep = ns;
                                d_found += 1;
                            }
                            None => break,
                        }
                    }
                    &raw_inst_b[..p_sep]
                }
            } else {
                b"(top)"
            };

            let dx_rel = ix - ctx.die_x0_i;
            let dy_rel = iy - ctx.die_y0_i;
            let (cx, x_q) = if dx_rel <= 0 {
                (0u16, 0u16)
            } else {
                let c = dx_rel / ctx.chunk_span_x;
                if c >= CHUNK_GRID_SIZE {
                    ((CHUNK_GRID_SIZE - 1) as u16, 65535u16)
                } else {
                    let q = ((dx_rel - c * ctx.chunk_span_x) + (ctx.pos_quantum >> 1))
                        / ctx.pos_quantum;
                    (c as u16, q.min(65535) as u16)
                }
            };
            let (cy, y_q) = if dy_rel <= 0 {
                (0u16, 0u16)
            } else {
                let c = dy_rel / ctx.chunk_span_y;
                if c >= CHUNK_GRID_SIZE {
                    ((CHUNK_GRID_SIZE - 1) as u16, 65535u16)
                } else {
                    let q = ((dy_rel - c * ctx.chunk_span_y) + (ctx.pos_quantum >> 1))
                        / ctx.pos_quantum;
                    (c as u16, q.min(65535) as u16)
                }
            };

            let (sw_dbu, sh_dbu) = if orient_rot {
                (info.h_dbu, info.w_dbu)
            } else {
                (info.w_dbu, info.h_dbu)
            };
            let sid = shard.get_or_add_size(sw_dbu, sh_dbu);
            let packed_sid =
                (((info.kind as u16) & 3) << CELL_PACK_KIND_SHIFT) | (sid & CELL_PACK_SIZE_MASK);

            let nid = if let Some(&id) = shard.node_map.get(cp_node_slice) {
                shard.node_counts[id as usize] += 1;
                shard.node_areas[id as usize] += info.area;
                if info.kind == 1 {
                    shard.node_ff_counts[id as usize] += 1;
                } else if info.kind == 2 {
                    shard.node_lat_counts[id as usize] += 1;
                }
                id
            } else {
                let id = shard.node_keys.len() as u32;
                shard.node_map.insert(cp_node_slice.to_vec(), id);
                shard.node_keys.push(cp_node_slice.to_vec());
                shard.node_counts.push(1);
                shard.node_areas.push(info.area);
                shard.node_ff_counts.push(if info.kind == 1 { 1 } else { 0 });
                shard.node_lat_counts.push(if info.kind == 2 { 1 } else { 0 });
                id
            };

            let drv_cls = info.drv & 3;
            let drive_code: u8 = if drv_cls == 3 && (info.drv & 4) != 0 {
                4u8
            } else {
                drv_cls as u8
            };
            let clk_bit: u8 = if (info.drv & 8) != 0 { 0x80u8 } else { 0u8 };
            let cell_attr: u8 = clk_bit | ((drive_code & 0x07) << 4) | (info.vt & 0x0F);

            let cbuf = shard.chunks.entry((nid, cx, cy)).or_insert_with(|| CellChunkBuf {
                xs: Vec::new(),
                ys: Vec::new(),
                sids: Vec::new(),
                attrs: Vec::new(),
                pin_tids: Vec::new(),
                pin_orients: Vec::new(),
            });
            cbuf.xs.push(x_q);
            cbuf.ys.push(y_q);
            cbuf.sids.push(packed_sid);
            cbuf.attrs.push(cell_attr);
            if ctx.include_pin_pack {
                cbuf.pin_tids.push(info.pin_tid);
                cbuf.pin_orients.push(orient_code & 7);
            }
        }

        if ctx.include_cell_name_pack {
            let nx_q = (((ix - ctx.die_x0_i) as f64) * ctx.inv_span_x_name + 0.5)
                .clamp(0.0, 65535.0) as u16;
            let ny_q = (((iy - ctx.die_y0_i) as f64) * ctx.inv_span_y_name + 0.5)
                .clamp(0.0, 65535.0) as u16;
            let last_sep = if let Some(sb) = sep_single {
                memchr::memrchr(sb, raw_inst_b)
            } else {
                memmem::rfind(raw_inst_b, ctx.sep_b)
            };
            let (p_b, l_b) = match last_sep {
                Some(ls) if ls > 0 && ls + sep_len < raw_inst_b.len() => {
                    (&raw_inst_b[..ls], &raw_inst_b[ls + sep_len..])
                }
                _ => (&b""[..], raw_inst_b),
            };
            let pb = shard.name_parents.entry(p_b.to_vec()).or_insert_with(|| NameParentBuf {
                leaves: Vec::new(),
                xs: Vec::new(),
                ys: Vec::new(),
                kinds: Vec::new(),
            });
            pb.leaves.push(l_b.to_vec());
            pb.xs.push(nx_q);
            pb.ys.push(ny_q);
            pb.kinds.push(info.kind);
        }

        if bist_ctrl_node_b.is_some() || s1.map(|v| v > 0).unwrap_or(false) {
            let prefix_slice: &[u8] = if let Some(ref bcn) = bist_ctrl_node_b {
                bcn.as_slice()
            } else {
                let first_sep = s1.unwrap();
                let s2 = if let Some(sb) = sep_single {
                    memchr::memchr(sb, &raw_inst_b[first_sep + 1..]).map(|r| first_sep + 1 + r)
                } else {
                    memmem::find(&raw_inst_b[first_sep + sep_len..], ctx.sep_b)
                        .map(|r| first_sep + sep_len + r)
                };
                match s2 {
                    Some(pos2) if pos2 > 0 => &raw_inst_b[..pos2],
                    _ => &raw_inst_b[..first_sep],
                }
            };
            let acc_opt = if let Some(acc) = shard.mod_accs.get_mut(prefix_slice) {
                Some(acc)
            } else if shard.mod_accs.len() < 600
                || (bist_ctrl_node_b.is_some() && shard.mod_accs.len() < 1000)
            {
                shard
                    .mod_accs
                    .insert(prefix_slice.to_vec(), ModAccRs::new());
                shard.mod_accs.get_mut(prefix_slice)
            } else {
                None
            };
            if let Some(acc) = acc_opt {
                acc.count += 1;
                acc.area += info.area;
                acc.sum_ix += ix;
                acc.sum_iy += iy;
                if acc.count <= MAX_MOD_SAMPLES {
                    acc.ixs.push(ix);
                    acc.iys.push(iy);
                } else {
                    let h = ((acc.count as u64).wrapping_mul(2654435761)) & 0xFFFF_FFFF;
                    let r = (((h ^ (h >> 16)) * (acc.count as u64)) >> 32) as usize;
                    if r < MAX_MOD_SAMPLES {
                        acc.ixs[r] = ix;
                        acc.iys[r] = iy;
                    }
                }
                let tx = ((((ix - ctx.die_x0_i) as f64) * ctx.inv_span_x_tile) as i64)
                    .clamp(0, 63) as usize;
                let ty = ((((iy - ctx.die_y0_i) as f64) * ctx.inv_span_y_tile) as i64)
                    .clamp(0, 63) as usize;
                acc.tiles[(ty << 6) | tx] += info.area;
            }
        }
    }
}

/// Pack encoded blocks into ECO-stable CDC-boundary CAS parts (`<8sHHI` framed).
/// Never mixes across `group_key` if `cur_part >= CELL_PART_MIN_BYTES`, and cuts inside
/// large groups at deterministic `blake2b(block_key)` boundaries.
fn pack_blocks_into_cdc_parts(
    blocks: &[(String, String, Vec<u8>)], // (group_key, block_key, comp_bytes)
    magic: &[u8; 8],
    fmt_ver: u16,
    art_type: u16,
    max_parts: usize,
) -> (Vec<(usize, usize, usize)>, Vec<(usize, Vec<u8>, String)>) {
    // Pass 1: group into CDC part buffers
    let mut part_bufs: Vec<Vec<u8>> = Vec::new();
    let mut locs: Vec<(usize, usize, usize)> = Vec::with_capacity(blocks.len());

    // Scale CDC target up if total compressed bytes would exceed `max_parts`
    let total_bytes: usize = blocks.iter().map(|b| b.2.len()).sum();
    let min_b = if total_bytes / CELL_PART_TARGET_BYTES.max(1) + 64 > max_parts {
        (total_bytes / (max_parts / 2).max(1)).max(CELL_PART_MIN_BYTES)
    } else {
        CELL_PART_MIN_BYTES
    };
    let target_b = (min_b * 4).min(MAX_PART_BODY_BYTES / 2);
    let max_b = (target_b * 4).min(MAX_PART_BODY_BYTES);

    let mut cur: Vec<u8> = Vec::new();
    let mut cur_group: &str = "";

    for (gkey, bkey, bytes) in blocks {
        let blen = bytes.len();
        if !cur.is_empty() {
            let hit_hard = cur.len() + blen > MAX_PART_BODY_BYTES;
            let hit_group = gkey.as_str() != cur_group
                && (cur.len() >= min_b
                    || should_cut_cdc_masked(gkey.as_bytes(), cur.len(), min_b / 4, min_b, max_b, 0x07, 0x01));
            let hit_cdc = should_cut_cdc_masked(bkey.as_bytes(), cur.len(), min_b, target_b, max_b, 0x0F, 0x03);
            if hit_hard || hit_group || hit_cdc {
                part_bufs.push(std::mem::take(&mut cur));
            }
        }
        cur_group = gkey.as_str();
        let pno = part_bufs.len();
        let off = cur.len();
        cur.extend_from_slice(bytes);
        locs.push((pno, off, blen));
    }
    if !cur.is_empty() {
        part_bufs.push(cur);
    }

    let parts_framed: Vec<(usize, Vec<u8>, String)> = part_bufs
        .into_par_iter()
        .enumerate()
        .map(|(pno, body)| {
            let framed = pack_dafp_frame(magic, fmt_ver, art_type, &body);
            let sha = sha256_hex(&framed);
            (pno, framed, sha)
        })
        .collect();
    (locs, parts_framed)
}

#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (
    def_path,
    comp_ranges,
    master_std_in,
    master_macro_in,
    master_ignore_in,
    exact_macros_in,
    bist_insts_in,
    ignored_prefixes_in,
    bist_ctrl_prefixes_in,
    dbu,
    die_bbox_dbu,
    grid_size,
    sep_b,
    cell_hier_depth,
    include_cell_pack,
    include_cell_name_pack,
    include_pin_pack,
    include_pmk_pack,
    auto_detect_bist,
    seed_size_table_dbu,
    preserved_paths_in,
    seed_pmk_sizes_um,
    num_threads
))]
pub fn scan_def_components_rs<'py>(
    py: Python<'py>,
    def_path: String,
    comp_ranges: Vec<(usize, usize)>,
    master_std_in: HashMap<Vec<u8>, (f64, f64, f64, u32, u8, u8, u32, u8, u16)>,
    master_macro_in: Vec<Vec<u8>>,
    master_ignore_in: Vec<Vec<u8>>,
    exact_macros_in: Vec<Vec<u8>>,
    bist_insts_in: Vec<Vec<u8>>,
    ignored_prefixes_in: Vec<Vec<u8>>,
    bist_ctrl_prefixes_in: Vec<(Vec<u8>, Vec<u8>)>,
    dbu: f64,
    die_bbox_dbu: (i64, i64, i64, i64),
    grid_size: usize,
    sep_b: Vec<u8>,
    cell_hier_depth: usize,
    include_cell_pack: bool,
    include_cell_name_pack: bool,
    include_pin_pack: bool,
    include_pmk_pack: bool,
    auto_detect_bist: bool,
    seed_size_table_dbu: Vec<(i64, i64)>,
    preserved_paths_in: Vec<String>,
    seed_pmk_sizes_um: Vec<(f64, f64)>,
    num_threads: usize,
) -> PyResult<Py<PyDict>> {
    let (die_x0_i, die_y0_i, die_x1_i, die_y1_i) = die_bbox_dbu;
    let dx_i = (die_x1_i - die_x0_i).max(1);
    let dy_i = (die_y1_i - die_y0_i).max(1);
    let chunk_span_x = ((dx_i + CHUNK_GRID_SIZE - 1) / CHUNK_GRID_SIZE).max(1);
    let chunk_span_y = ((dy_i + CHUNK_GRID_SIZE - 1) / CHUNK_GRID_SIZE).max(1);
    let max_span = chunk_span_x.max(chunk_span_y);
    let pos_quantum = ((max_span + 65534) / 65535).max(1);
    let grid_len = grid_size * grid_size;
    let sep_str = String::from_utf8_lossy(&sep_b).into_owned();

    // Build lookup maps
    let mut master_std: FxHashMap<Vec<u8>, StdMasterInfo> = FxHashMap::default();
    master_std.reserve(master_std_in.len());
    for (k, (w_um, h_um, area, mcode, vt, kind, drv, pmk, pin_tid)) in master_std_in {
        master_std.insert(
            k,
            StdMasterInfo {
                w_um,
                h_um,
                area,
                mcode,
                vt,
                kind,
                drv,
                pmk,
                w_dbu: (w_um * dbu).round().max(1.0) as i64,
                h_dbu: (h_um * dbu).round().max(1.0) as i64,
                pin_tid,
            },
        );
    }
    let master_macro: FxHashSet<Vec<u8>> = master_macro_in.into_iter().collect();
    let master_ignore: FxHashSet<Vec<u8>> = master_ignore_in.into_iter().collect();
    let exact_macros: FxHashSet<Vec<u8>> = exact_macros_in.into_iter().collect();
    let bist_insts: FxHashSet<Vec<u8>> = bist_insts_in.into_iter().collect();

    let ctx = CompScanCtx {
        master_std: &master_std,
        master_macro: &master_macro,
        master_ignore: &master_ignore,
        exact_macros: &exact_macros,
        bist_insts: &bist_insts,
        ignored_prefixes: &ignored_prefixes_in,
        bist_ctrl_prefixes: &bist_ctrl_prefixes_in,
        dbu,
        die_x0_i,
        die_y0_i,
        inv_span_x_grid: (grid_size as f64) / (dx_i as f64),
        inv_span_y_grid: (grid_size as f64) / (dy_i as f64),
        inv_span_x_tile: (MODULE_TILE_GRID as f64) / (dx_i as f64),
        inv_span_y_tile: (MODULE_TILE_GRID as f64) / (dy_i as f64),
        inv_span_x_name: 65535.0 / (dx_i as f64),
        inv_span_y_name: 65535.0 / (dy_i as f64),
        chunk_span_x,
        chunk_span_y,
        pos_quantum,
        grid_size,
        sep_b: &sep_b,
        cell_hier_depth,
        include_cell_pack,
        include_cell_name_pack,
        include_pin_pack,
        include_pmk_pack,
        auto_detect_bist,
    };

    let n_threads = num_threads.max(1).min(32);

    // Output structs
    struct CellPackBuiltRs {
        format_version: u16,
        size_table_dbu: Vec<(i64, i64)>,
        nodes: Vec<(usize, i32, String, String, usize, usize, f64, usize, usize)>,
        raster: (usize, usize),
        pixel_um: f64,
        cov_blocks: Vec<(usize, usize, usize, usize, usize, usize, usize, usize)>,
        vt_raster: Option<(
            (usize, usize),
            f64,
            Vec<String>,
            Vec<(usize, usize, usize, usize, usize, usize, usize, usize)>,
        )>,
        drive_raster: Option<(
            (usize, usize),
            f64,
            Vec<String>,
            Vec<(usize, usize, usize, usize, usize, usize, usize, usize)>,
        )>,
        chunk_entries: Vec<(usize, u16, u16, usize, usize, usize, usize)>,
        parts: Vec<(usize, Vec<u8>, String)>,
        total_cells: usize,
        total_area: f64,
        total_ff: usize,
        total_lat: usize,
        pin_chunk_entries: Vec<(usize, u16, u16, usize, usize, usize, usize)>,
        pin_parts: Vec<(usize, Vec<u8>, String)>,
        pin_mapped_cells: usize,
        pin_uncompressed_bytes: usize,
    }
    struct NamePackBuiltRs {
        blocks: Vec<(usize, usize, usize, usize, usize, usize, String, String, String, String, (u16, u16, u16, u16))>,
        parts: Vec<(usize, Vec<u8>, String)>,
        hier_tree: Option<(usize, usize, usize, usize, usize, usize)>,
        total_cells: usize,
        total_ff: usize,
        total_lat: usize,
        total_parents: usize,
        uncompressed_bytes: usize,
    }
    struct PmkPackBuiltRs {
        size_table_um: Vec<(f64, f64)>,
        type_counts: [usize; 8],
        type_areas: [f64; 8],
        type_bboxes: [Option<(f64, f64, f64, f64)>; 8],
        blocks: Vec<(usize, usize, usize, usize, [usize; 8], (u16, u16, u16, u16))>,
        parts: Vec<(usize, Vec<u8>, String)>,
        total_cells: usize,
        uncompressed_bytes: usize,
    }

    struct FullScanOut {
        unknown_masters: Vec<Vec<u8>>,
        std_count: usize,
        std_area: f64,
        ignored_count: usize,
        ff_count: usize,
        lat_count: usize,
        density: Vec<f64>,
        vt: [Vec<f64>; 8],
        drv: [Vec<f64>; 8],
        mod_accs: Vec<(Vec<u8>, usize, f64, i64, i64, Vec<i64>, Vec<i64>, Vec<f64>)>,
        macro_stmts: Vec<Vec<u8>>,
        controller_cells: Vec<(Vec<u8>, String, String)>,
        seq_hashes: Vec<i64>,
        exc_hashes: Vec<i64>,
        exc_pids: Vec<u32>,
        cell_pack: Option<CellPackBuiltRs>,
        name_pack: Option<NamePackBuiltRs>,
        pmk_pack: Option<PmkPackBuiltRs>,
    }

    let result = py
        .allow_threads(|| -> Result<FullScanOut, String> {
            let pool = build_pool(n_threads)?;
            let is_gz = def_path.to_ascii_lowercase().ends_with(".gz");

            let shards: Vec<CompShard> = if !is_gz && !comp_ranges.is_empty() {
                let file = File::open(Path::new(&def_path)).map_err(|e| e.to_string())?;
                let meta = file.metadata().map_err(|e| e.to_string())?;
                if meta.len() == 0 {
                    Vec::new()
                } else {
                    let mmap = unsafe { MmapOptions::new().map(&file) }.map_err(|e| e.to_string())?;
                    let data: &[u8] = &mmap;
                    let total: usize = comp_ranges.iter().map(|&(s, e)| e.saturating_sub(s)).sum();
                    let target_slices = if n_threads >= 2 && total >= 512 * 1024 {
                        n_threads * 2
                    } else {
                        1
                    };
                    let sub_ranges = split_mmap_semicolon_ranges(
                        data,
                        &comp_ranges,
                        target_slices,
                        (total / target_slices.max(1)).max(256 * 1024),
                    );
                    pool.install(|| {
                        sub_ranges
                            .par_iter()
                            .map(|&(s, e)| {
                                let mut sh = CompShard::new(grid_len, &seed_size_table_dbu);
                                process_comp_slice(&data[s..e], &ctx, &mut sh);
                                sh
                            })
                            .collect()
                    })
                }
            } else {
                // Streaming `.def.gz` (or no ranges): quote/comment/PROPERTYDEFINITIONS-aware section streamer
                let mut blocks: Vec<Vec<u8>> = Vec::new();
                stream_def_gz_section_chunks(
                    Path::new(&def_path),
                    b"COMPONENTS",
                    4 * 1024 * 1024,
                    |blk| {
                        blocks.push(blk.to_vec());
                        Ok(())
                    },
                )?;
                pool.install(|| {
                    blocks
                        .par_iter()
                        .map(|blk| {
                            let mut sh = CompShard::new(grid_len, &seed_size_table_dbu);
                            process_comp_slice(blk, &ctx, &mut sh);
                            sh
                        })
                        .collect()
                })
            };

            // Check unknown masters first — if any exist, return immediately so Python can classify unique masters in <1ms!
            let mut unknown_set: FxHashSet<Vec<u8>> = FxHashSet::default();
            for sh in &shards {
                for um in &sh.unknown_masters {
                    unknown_set.insert(um.clone());
                }
            }
            if !unknown_set.is_empty() {
                let mut unknown_vec: Vec<Vec<u8>> = unknown_set.into_iter().collect();
                unknown_vec.sort();
                return Ok(FullScanOut {
                    unknown_masters: unknown_vec,
                    std_count: 0,
                    std_area: 0.0,
                    ignored_count: 0,
                    ff_count: 0,
                    lat_count: 0,
                    density: vec![],
                    vt: std::array::from_fn(|_| vec![]),
                    drv: std::array::from_fn(|_| vec![]),
                    mod_accs: vec![],
                    macro_stmts: vec![],
                    controller_cells: vec![],
                    seq_hashes: vec![],
                    exc_hashes: vec![],
                    exc_pids: vec![],
                    cell_pack: None,
                    name_pack: None,
                    pmk_pack: None,
                });
            }

            // Merge scalar/grid/MBIST/macro/mod_accs across shards
            let mut std_count = 0usize;
            let mut std_area = 0.0f64;
            let mut ignored_count = 0usize;
            let mut ff_count = 0usize;
            let mut lat_count = 0usize;
            let mut density = vec![0.0f64; grid_len];
            let mut vt: [Vec<f64>; 8] = std::array::from_fn(|_| vec![0.0f64; grid_len]);
            let mut drv: [Vec<f64>; 8] = std::array::from_fn(|_| vec![0.0f64; grid_len]);
            let mut merged_mods: FxHashMap<Vec<u8>, ModAccRs> = FxHashMap::default();
            let mut macro_stmts: Vec<Vec<u8>> = Vec::new();
            let mut controller_cells: Vec<(Vec<u8>, String, String)> = Vec::new();
            let mut seq_hashes: Vec<i64> = Vec::new();
            let mut exc_hashes: Vec<i64> = Vec::new();
            let mut exc_pids: Vec<u32> = Vec::new();

            for sh in &shards {
                std_count += sh.std_count;
                std_area += sh.std_area;
                ignored_count += sh.ignored_count;
                ff_count += sh.ff_count;
                lat_count += sh.lat_count;
                for i in 0..grid_len {
                    density[i] += sh.density[i];
                }
                for k in 0..8 {
                    for i in 0..grid_len {
                        vt[k][i] += sh.vt[k][i];
                        drv[k][i] += sh.drv[k][i];
                    }
                }
                for (mk, ma) in &sh.mod_accs {
                    if let Some(dst) = merged_mods.get_mut(mk) {
                        dst.merge_from(ma);
                    } else {
                        let mut cp = ModAccRs::new();
                        cp.merge_from(ma);
                        merged_mods.insert(mk.clone(), cp);
                    }
                }
                for ms in &sh.macro_stmts {
                    if macro_stmts.len() < 4000 {
                        macro_stmts.push(ms.clone());
                    }
                }
                controller_cells.extend(sh.controller_cells.iter().cloned());
                seq_hashes.extend_from_slice(&sh.seq_hashes);
                exc_hashes.extend_from_slice(&sh.exc_hashes);
                exc_pids.extend_from_slice(&sh.exc_pids);
            }

            // ── Build CellPack + PinPack directly in Rust with ECO-stable CDC CAS parts! ──
            let cell_pack = if include_cell_pack && std_count > 0 {
                // 1. Deterministic LEF-seeded size_table_dbu:
                // Seed dims keep fixed indices 0..K_seed-1; any extra non-LEF dims are sorted and appended after!
                let mut size_table_dbu: Vec<(i64, i64)> = Vec::new();
                let mut global_size_idx: FxHashMap<(i64, i64), u16> = FxHashMap::default();
                for &(w, h) in &seed_size_table_dbu {
                    if size_table_dbu.len() < MAX_SIZE_TABLE_V2 && !global_size_idx.contains_key(&(w, h)) {
                        let id = size_table_dbu.len() as u16;
                        global_size_idx.insert((w, h), id);
                        size_table_dbu.push((w, h));
                    }
                }
                let mut extra_dims: Vec<(i64, i64)> = Vec::new();
                let mut seen_extra: FxHashSet<(i64, i64)> = FxHashSet::default();
                for sh in &shards {
                    for &dim in &sh.size_list {
                        if !global_size_idx.contains_key(&dim) && seen_extra.insert(dim) {
                            extra_dims.push(dim);
                        }
                    }
                }
                extra_dims.sort_unstable();
                for dim in extra_dims {
                    if size_table_dbu.len() < MAX_SIZE_TABLE_V2 {
                        let id = size_table_dbu.len() as u16;
                        global_size_idx.insert(dim, id);
                        size_table_dbu.push(dim);
                    }
                }

                // 2. Clean node paths & hierarchy folding (exact match with _finalize_cell_and_pin_pack)
                let mut direct_counts: FxHashMap<String, usize> = FxHashMap::default();
                let mut direct_areas: FxHashMap<String, f64> = FxHashMap::default();
                let mut direct_ff: FxHashMap<String, usize> = FxHashMap::default();
                let mut direct_lat: FxHashMap<String, usize> = FxHashMap::default();
                let mut shard_clean_paths: Vec<Vec<String>> = Vec::with_capacity(shards.len());
                for sh in &shards {
                    let mut clist = Vec::with_capacity(sh.node_keys.len());
                    for (idx, raw_b) in sh.node_keys.iter().enumerate() {
                        let path = if raw_b.as_slice() == b"(top)" {
                            "(top)".to_string()
                        } else {
                            let clean_b = unescape_def_bytes(raw_b);
                            let s = String::from_utf8_lossy(&clean_b);
                            let t = trim_sep(&s, sep_str.as_str());
                            if t.is_empty() {
                                "(top)".to_string()
                            } else {
                                t.to_string()
                            }
                        };
                        *direct_counts.entry(path.clone()).or_insert(0) += sh.node_counts[idx];
                        *direct_areas.entry(path.clone()).or_insert(0.0) += sh.node_areas[idx];
                        *direct_ff.entry(path.clone()).or_insert(0) += sh.node_ff_counts[idx];
                        *direct_lat.entry(path.clone()).or_insert(0) += sh.node_lat_counts[idx];
                        clist.push(path);
                    }
                    shard_clean_paths.push(clist);
                }

                let mut preserved_norm: FxHashSet<String> = FxHashSet::default();
                for pp in &preserved_paths_in {
                    let cp = trim_sep(pp, sep_str.as_str());
                    if cp.is_empty() {
                        continue;
                    }
                    let segs: Vec<&str> = cp.split(sep_str.as_str()).filter(|s| !s.is_empty()).collect();
                    if !segs.is_empty() && segs.len() <= MAX_NODE_DEPTH {
                        for d in 1..=segs.len() {
                            preserved_norm.insert(segs[..d].join(&sep_str));
                        }
                    }
                }
                // Also preserve newly detected Tessent controller paths
                for (_, ctrl_p, _) in &controller_cells {
                    let cp = trim_sep(ctrl_p, sep_str.as_str());
                    if !cp.is_empty() {
                        let segs: Vec<&str> = cp.split(sep_str.as_str()).filter(|s| !s.is_empty()).collect();
                        if !segs.is_empty() && segs.len() <= MAX_NODE_DEPTH {
                            for d in 1..=segs.len() {
                                preserved_norm.insert(segs[..d].join(&sep_str));
                            }
                        }
                    }
                }

                let mut all_paths: FxHashSet<String> = FxHashSet::default();
                for p in direct_counts.keys() {
                    if p == "(top)" {
                        all_paths.insert("(top)".to_string());
                        continue;
                    }
                    let segs: Vec<&str> = p.split(sep_str.as_str()).filter(|s| !s.is_empty()).collect();
                    if segs.is_empty() {
                        all_paths.insert("(top)".to_string());
                        continue;
                    }
                    let max_d = if preserved_norm.contains(p) {
                        segs.len().min(MAX_NODE_DEPTH)
                    } else {
                        segs.len().min(cell_hier_depth)
                    };
                    for d in 1..=max_d {
                        all_paths.insert(segs[..d].join(&sep_str));
                    }
                }

                let path_depth = |p: &str| -> usize {
                    if p == "(top)" {
                        0
                    } else {
                        p.matches(&sep_str).count() + 1
                    }
                };

                let kept_set: FxHashSet<String> = if all_paths.len() > MAX_HIER_NODES {
                    let mut sub_area: FxHashMap<String, f64> = FxHashMap::default();
                    for (p, &a) in &direct_areas {
                        if p == "(top)" {
                            *sub_area.entry("(top)".to_string()).or_insert(0.0) += a;
                            continue;
                        }
                        let segs: Vec<&str> = p.split(sep_str.as_str()).filter(|s| !s.is_empty()).collect();
                        let max_d = if preserved_norm.contains(p) {
                            segs.len().min(MAX_NODE_DEPTH)
                        } else {
                            segs.len().min(cell_hier_depth)
                        };
                        for d in 1..=max_d {
                            *sub_area.entry(segs[..d].join(&sep_str)).or_insert(0.0) += a;
                        }
                    }
                    let mut ranked: Vec<String> = all_paths.into_iter().collect();
                    ranked.sort_by(|a, b| {
                        let pa = if preserved_norm.contains(a) { 0u8 } else { 1u8 };
                        let pb = if preserved_norm.contains(b) { 0u8 } else { 1u8 };
                        pa.cmp(&pb)
                            .then_with(|| path_depth(a).cmp(&path_depth(b)))
                            .then_with(|| {
                                let aa = sub_area.get(a).copied().unwrap_or(0.0);
                                let ab = sub_area.get(b).copied().unwrap_or(0.0);
                                ab.partial_cmp(&aa).unwrap_or(std::cmp::Ordering::Equal)
                            })
                            .then_with(|| a.cmp(b))
                    });
                    let mut ks: FxHashSet<String> =
                        ranked.into_iter().take(MAX_HIER_NODES).collect();
                    ks.insert("(top)".to_string());
                    ks
                } else {
                    all_paths
                };

                let resolve_kept = |p: &str| -> String {
                    if kept_set.contains(p) {
                        return p.to_string();
                    }
                    if p != "(top)" {
                        let segs: Vec<&str> = p.split(sep_str.as_str()).filter(|s| !s.is_empty()).collect();
                        for d in (1..segs.len()).rev() {
                            let anc = segs[..d].join(&sep_str);
                            if kept_set.contains(&anc) {
                                return anc;
                            }
                        }
                    }
                    "(top)".to_string()
                };

                let mut folded_counts: FxHashMap<String, usize> = FxHashMap::default();
                let mut folded_areas: FxHashMap<String, f64> = FxHashMap::default();
                let mut folded_ff: FxHashMap<String, usize> = FxHashMap::default();
                let mut folded_lat: FxHashMap<String, usize> = FxHashMap::default();
                for (p, &cnt) in &direct_counts {
                    let tgt = resolve_kept(p);
                    *folded_counts.entry(tgt.clone()).or_insert(0) += cnt;
                    *folded_areas.entry(tgt.clone()).or_insert(0.0) +=
                        direct_areas.get(p).copied().unwrap_or(0.0);
                    *folded_ff.entry(tgt.clone()).or_insert(0) +=
                        direct_ff.get(p).copied().unwrap_or(0);
                    *folded_lat.entry(tgt).or_insert(0) +=
                        direct_lat.get(p).copied().unwrap_or(0);
                }

                let mut ordered_paths: Vec<String> = kept_set.iter().cloned().collect();
                ordered_paths.sort_by(|a, b| path_depth(a).cmp(&path_depth(b)).then_with(|| a.cmp(b)));
                let path_to_gid: FxHashMap<&str, usize> = ordered_paths
                    .iter()
                    .enumerate()
                    .map(|(i, s)| (s.as_str(), i))
                    .collect();

                let mut nodes_out = Vec::with_capacity(ordered_paths.len());
                let mut total_cells = 0usize;
                let mut total_area = 0.0f64;
                let mut total_ff = 0usize;
                let mut total_lat = 0usize;
                for (gid, p) in ordered_paths.iter().enumerate() {
                    let (parent_gid, name, depth) = if p == "(top)" {
                        (-1i32, "(top)".to_string(), 0usize)
                    } else if let Some(lsep) = p.rfind(&sep_str) {
                        if lsep > 0 {
                            let pp = &p[..lsep];
                            let pg = path_to_gid.get(pp).map(|&v| v as i32).unwrap_or(-1);
                            (pg, p[lsep + sep_str.len()..].to_string(), path_depth(p))
                        } else {
                            (-1i32, p.clone(), path_depth(p))
                        }
                    } else {
                        (-1i32, p.clone(), path_depth(p))
                    };
                    let cc = folded_counts.get(p).copied().unwrap_or(0);
                    let ca = folded_areas.get(p).copied().unwrap_or(0.0);
                    let ff = folded_ff.get(p).copied().unwrap_or(0);
                    let lt = folded_lat.get(p).copied().unwrap_or(0);
                    total_cells += cc;
                    total_area += ca;
                    total_ff += ff;
                    total_lat += lt;
                    let nm_trunc: String = name.chars().take(256).collect();
                    let p_trunc: String = p.chars().take(512).collect();
                    nodes_out.push((
                        gid,
                        parent_gid,
                        if nm_trunc.is_empty() { "(top)".to_string() } else { nm_trunc },
                        p_trunc,
                        depth,
                        cc,
                        (ca * 100.0).round() / 100.0,
                        ff,
                        lt,
                    ));
                }

                // 3. Merge chunks per global node
                let mut by_node: Vec<FxHashMap<(u16, u16), CellChunkBuf>> =
                    (0..ordered_paths.len()).map(|_| FxHashMap::default()).collect();
                let mut pin_mapped_cells = 0usize;
                for (sh, clean_paths) in shards.iter().zip(shard_clean_paths.iter()) {
                    let size_remap: Vec<u16> = sh
                        .size_list
                        .iter()
                        .map(|dim| global_size_idx.get(dim).copied().unwrap_or(0))
                        .collect();
                    let identity_sz = size_remap.iter().enumerate().all(|(i, &g)| g as usize == i);
                    let node_remap: Vec<usize> = clean_paths
                        .iter()
                        .map(|p| path_to_gid[resolve_kept(p).as_str()])
                        .collect();
                    for (&(lnid, cx, cy), cb) in &sh.chunks {
                        let gnid = node_remap[lnid as usize];
                        let dst = by_node[gnid].entry((cx, cy)).or_insert_with(|| CellChunkBuf {
                            xs: Vec::with_capacity(cb.xs.len()),
                            ys: Vec::with_capacity(cb.ys.len()),
                            sids: Vec::with_capacity(cb.sids.len()),
                            attrs: Vec::with_capacity(cb.attrs.len()),
                            pin_tids: Vec::new(),
                            pin_orients: Vec::new(),
                        });
                        dst.xs.extend_from_slice(&cb.xs);
                        dst.ys.extend_from_slice(&cb.ys);
                        dst.attrs.extend_from_slice(&cb.attrs);
                        if identity_sz {
                            dst.sids.extend_from_slice(&cb.sids);
                        } else {
                            for &ps in &cb.sids {
                                let kbits = ps & !CELL_PACK_SIZE_MASK;
                                let lid = (ps & CELL_PACK_SIZE_MASK) as usize;
                                dst.sids.push(kbits | size_remap[lid]);
                            }
                        }
                        if include_pin_pack {
                            for &tid in &cb.pin_tids {
                                if tid != PIN_TEMPLATE_NONE {
                                    pin_mapped_cells += 1;
                                }
                            }
                            dst.pin_tids.extend_from_slice(&cb.pin_tids);
                            dst.pin_orients.extend_from_slice(&cb.pin_orients);
                        }
                    }
                }

                // 4a. Compute adaptive square-physical-pixel Vth + Drive rasters (512..2048px, <= ~5um/px) in parallel
                let (vw, vh) = compute_attr_raster_dims(dx_i, dy_i, dbu);
                let vt_pix_w = (dx_i as f64) / (vw as f64);
                let vt_pix_h = (dy_i as f64) / (vh as f64);
                let vt_pixel_um = round4(vt_pix_w.max(vt_pix_h) / dbu);
                let (vt_raw_blocks, drive_raw_blocks) = {
                    let mut all_ch_refs: Vec<(i32, i32, &[u16], &[u16], &[u16], &[u8])> = Vec::new();
                    for cmap in &by_node {
                        for (&(cx, cy), b) in cmap {
                            if !b.xs.is_empty() && b.attrs.len() == b.xs.len() {
                                all_ch_refs.push((
                                    cx as i32,
                                    cy as i32,
                                    b.xs.as_slice(),
                                    b.ys.as_slice(),
                                    b.sids.as_slice(),
                                    b.attrs.as_slice(),
                                ));
                            }
                        }
                    }
                    if all_ch_refs.is_empty() {
                        (Vec::new(), Vec::new())
                    } else {
                        pool.install(|| -> Result<_, String> {
                            let vt_b = compute_vt_raster_blocks_pub(
                                &all_ch_refs,
                                die_bbox_dbu,
                                (chunk_span_x, chunk_span_y),
                                pos_quantum,
                                &size_table_dbu,
                                (vw, vh),
                                6,
                                true,
                            )?;
                            let drv_b = compute_drive_raster_blocks_pub(
                                &all_ch_refs,
                                die_bbox_dbu,
                                (chunk_span_x, chunk_span_y),
                                pos_quantum,
                                &size_table_dbu,
                                (vw, vh),
                                6,
                                true,
                            )?;
                            Ok((vt_b, drv_b))
                        })?
                    }
                };

                // 4b. Compute L0 per-node coverage (1024px long side matching Python COVERAGE_LONG_SIDE) & encode v3 chunks
                let (rw, rh) = if dx_i >= dy_i {
                    (
                        COVERAGE_LONG_SIDE,
                        ((COVERAGE_LONG_SIDE as f64 * (dy_i as f64 / dx_i as f64)).round_ties_even() as usize).max(1),
                    )
                } else {
                    (
                        ((COVERAGE_LONG_SIDE as f64 * (dx_i as f64 / dy_i as f64)).round_ties_even() as usize).max(1),
                        COVERAGE_LONG_SIDE,
                    )
                };
                let pix_w = (dx_i as f64) / (rw as f64);
                let pix_h = (dy_i as f64) / (rh as f64);
                let pix_area = (pix_w * pix_h).max(1.0);
                let pixel_um = round4(pix_w.max(pix_h) / dbu);
                let size_area_ratio: Vec<f64> = size_table_dbu
                    .iter()
                    .map(|&(w, h)| ((w as f64) * (h as f64)) / pix_area)
                    .collect();

                type EncNodeOut = (
                    usize,
                    Option<(usize, usize, usize, usize, Vec<u8>)>,
                    Vec<(u16, u16, Vec<u8>, usize, Option<(Vec<u8>, usize)>)>,
                );
                let enc_nodes: Vec<EncNodeOut> = pool.install(|| -> Result<Vec<EncNodeOut>, String> {
                    by_node
                        .into_par_iter()
                        .enumerate()
                        .filter(|(_, m)| !m.is_empty())
                        .map(|(gnid, cmap)| {
                            let mut sorted_chunks: Vec<(u16, u16, CellChunkBuf)> = cmap
                                .into_iter()
                                .map(|((cx, cy), b)| (cx, cy, b))
                                .collect();
                            sorted_chunks.sort_unstable_by_key(|&(cx, cy, _)| (cy, cx));

                            let cov_in: Vec<(i32, i32, &[u16], &[u16], &[u16])> = sorted_chunks
                                .iter()
                                .map(|(cx, cy, b)| (*cx as i32, *cy as i32, b.xs.as_slice(), b.ys.as_slice(), b.sids.as_slice()))
                                .collect();
                            let cov = compute_node_coverage_pub(
                                &cov_in,
                                die_bbox_dbu,
                                (chunk_span_x, chunk_span_y),
                                pos_quantum,
                                &size_table_dbu,
                                &size_area_ratio,
                                (rw, rh),
                                6,
                                true,
                            )?;

                            let sub_enc: Result<Vec<Vec<_>>, String> = sorted_chunks
                                .par_iter()
                                .map(|(cx, cy, b)| {
                                    let n = b.xs.len();
                                    let mut out = Vec::new();
                                    let mut start = 0usize;
                                    while start < n {
                                        let end = (start + MAX_CHUNK_CELLS_PER_BLOCK).min(n);
                                        let a_opt = if b.attrs.len() == n {
                                            Some(&b.attrs[start..end])
                                        } else {
                                            None
                                        };
                                        if include_pin_pack && b.pin_tids.len() == n {
                                            let (cb, pb, plen) = encode_chunk_cell_and_pins_pub(
                                                &b.xs[start..end],
                                                &b.ys[start..end],
                                                &b.sids[start..end],
                                                a_opt,
                                                &b.pin_tids[start..end],
                                                &b.pin_orients[start..end],
                                                6,
                                            )?;
                                            out.push((*cx, *cy, cb, end - start, Some((pb, plen))));
                                        } else {
                                            let cb = encode_chunk_cell_only_pub(
                                                &b.xs[start..end],
                                                &b.ys[start..end],
                                                &b.sids[start..end],
                                                a_opt,
                                                6,
                                            )?;
                                            out.push((*cx, *cy, cb, end - start, None));
                                        }
                                        start = end;
                                    }
                                    Ok(out)
                                })
                                .collect();
                            Ok((gnid, cov, sub_enc?.into_iter().flatten().collect()))
                        })
                        .collect()
                })?;

                // 5. Pack vt_raster, drive_raster, coverage, cell chunks & pin blocks into ECO-stable CDC CAS parts!
                let mut cell_blk_items: Vec<(String, String, Vec<u8>)> = Vec::new();
                // kind_tag: 0 = chunk, 1 = coverage, 2 = vt_raster, 3 = drive_raster
                let mut cell_blk_meta: Vec<(u8, usize, u16, u16, usize, (usize, usize, usize, usize))> = Vec::new();
                let mut pin_blk_items: Vec<(String, String, Vec<u8>)> = Vec::new();
                let mut pin_blk_meta: Vec<(usize, u16, u16, usize)> = Vec::new();
                let mut pin_uncomp_total = 0usize;

                let mut vt_channels: Vec<String> = Vec::with_capacity(vt_raw_blocks.len());
                for (ch_idx, (ch_name, bx, by, bw, bh, cbytes)) in vt_raw_blocks.into_iter().enumerate() {
                    cell_blk_items.push(("__vt_raster__".to_string(), format!("vt:{ch_name}"), cbytes));
                    cell_blk_meta.push((2u8, ch_idx, 0, 0, 0, (bx, by, bw, bh)));
                    vt_channels.push(ch_name);
                }
                let mut drive_channels: Vec<String> = Vec::with_capacity(drive_raw_blocks.len());
                for (ch_idx, (ch_name, bx, by, bw, bh, cbytes)) in drive_raw_blocks.into_iter().enumerate() {
                    cell_blk_items.push(("__drive_raster__".to_string(), format!("drv:{ch_name}"), cbytes));
                    cell_blk_meta.push((3u8, ch_idx, 0, 0, 0, (bx, by, bw, bh)));
                    drive_channels.push(ch_name);
                }

                for (gnid, cov_opt, chunks) in enc_nodes {
                    let npath = &ordered_paths[gnid];
                    if let Some((bx, by, bw, bh, cbytes)) = cov_opt {
                        cell_blk_items.push((npath.clone(), format!("cov:{npath}"), cbytes));
                        cell_blk_meta.push((1u8, gnid, 0, 0, 0, (bx, by, bw, bh)));
                    }
                    for (sub_i, (cx, cy, cbytes, cnt, pin_opt)) in chunks.into_iter().enumerate() {
                        let bkey = if sub_i == 0 {
                            format!("{npath}:{cx}:{cy}")
                        } else {
                            format!("{npath}:{cx}:{cy}:{sub_i}")
                        };
                        cell_blk_items.push((npath.clone(), bkey.clone(), cbytes));
                        cell_blk_meta.push((0u8, gnid, cx, cy, cnt, (0, 0, 0, 0)));
                        if let Some((pbytes, praw_len)) = pin_opt {
                            pin_uncomp_total += praw_len;
                            pin_blk_items.push((npath.clone(), bkey, pbytes));
                            pin_blk_meta.push((gnid, cx, cy, cnt));
                        }
                    }
                }

                let (cell_locs, cell_parts) = pool.install(|| {
                    pack_blocks_into_cdc_parts(&cell_blk_items, b"DAFPCELL", 3, 2, 4096)
                });
                let mut cov_blocks = Vec::new();
                let mut vt_blocks_out = Vec::new();
                let mut drive_blocks_out = Vec::new();
                let mut chunk_entries = Vec::new();
                for ((kind_tag, idx_id, cx, cy, cnt, (bx, by, bw, bh)), (pno, off, blen)) in
                    cell_blk_meta.into_iter().zip(cell_locs.into_iter())
                {
                    if kind_tag == 3 {
                        drive_blocks_out.push((idx_id, pno, off, blen, bx, by, bw, bh));
                    } else if kind_tag == 2 {
                        vt_blocks_out.push((idx_id, pno, off, blen, bx, by, bw, bh));
                    } else if kind_tag == 1 {
                        cov_blocks.push((idx_id, pno, off, blen, bx, by, bw, bh));
                    } else {
                        chunk_entries.push((idx_id, cx, cy, pno, off, blen, cnt));
                    }
                }
                let vt_raster_out = if !vt_channels.is_empty() {
                    Some(((vw, vh), vt_pixel_um, vt_channels, vt_blocks_out))
                } else {
                    None
                };
                let drive_raster_out = if !drive_channels.is_empty() {
                    Some(((vw, vh), vt_pixel_um, drive_channels, drive_blocks_out))
                } else {
                    None
                };

                // Pin parts start at part_no offset +1 (part_no 0 is reserved for templates_block!)
                let (pin_locs, pin_parts_raw) = if !pin_blk_items.is_empty() {
                    pool.install(|| {
                        pack_blocks_into_cdc_parts(&pin_blk_items, b"DAFPPIN1", 1, 2, 4095)
                    })
                } else {
                    (Vec::new(), Vec::new())
                };
                let pin_chunk_entries: Vec<(usize, u16, u16, usize, usize, usize, usize)> =
                    pin_blk_meta
                        .into_iter()
                        .zip(pin_locs.into_iter())
                        .map(|((gnid, cx, cy, cnt), (pno, off, blen))| {
                            (gnid, cx, cy, pno + 1, off, blen, cnt)
                        })
                        .collect();
                let pin_parts: Vec<(usize, Vec<u8>, String)> = pin_parts_raw
                    .into_iter()
                    .map(|(pno, f, s)| (pno + 1, f, s))
                    .collect();

                Some(CellPackBuiltRs {
                    format_version: 3,
                    size_table_dbu,
                    nodes: nodes_out,
                    raster: (rw, rh),
                    pixel_um,
                    cov_blocks,
                    vt_raster: vt_raster_out,
                    drive_raster: drive_raster_out,
                    chunk_entries,
                    parts: cell_parts,
                    total_cells,
                    total_area: (total_area * 100.0).round() / 100.0,
                    total_ff,
                    total_lat,
                    pin_chunk_entries,
                    pin_parts,
                    pin_mapped_cells,
                    pin_uncompressed_bytes: pin_uncomp_total,
                })
            } else {
                None
            };

            // ── Build CellNamePack directly in Rust with ECO-stable CDC blocks & CAS parts! ──
            let name_pack = if include_cell_name_pack && std_count > 0 {
                // Merge parent keys across shards
                let mut parent_map: FxHashMap<String, Vec<(usize, Vec<u8>)>> = FxHashMap::default();
                for (w_idx, sh) in shards.iter().enumerate() {
                    for raw_pb in sh.name_parents.keys() {
                        let clean_p = if raw_pb.is_empty() {
                            String::new()
                        } else {
                            let cb = unescape_def_bytes(raw_pb);
                            let s = String::from_utf8_lossy(&cb);
                            trim_sep(&s, sep_str.as_str()).to_string()
                        };
                        parent_map
                            .entry(clean_p)
                            .or_default()
                            .push((w_idx, raw_pb.clone()));
                    }
                }
                let mut sorted_parents: Vec<String> = parent_map.keys().cloned().collect();
                sorted_parents.sort();
                let total_parents = sorted_parents.len();

                // Parallel sort per parent!
                type SortedParentRun = (String, Vec<Vec<u8>>, Vec<u16>, Vec<u16>, Vec<u8>);
                let sorted_runs: Vec<SortedParentRun> = pool.install(|| {
                    sorted_parents
                        .par_iter()
                        .filter_map(|p_str| {
                            let srcs = &parent_map[p_str];
                            let total_n: usize = srcs
                                .iter()
                                .map(|(wi, raw_k)| shards[*wi].name_parents[raw_k].leaves.len())
                                .sum();
                            if total_n == 0 {
                                return None;
                            }
                            let mut items: Vec<(Vec<u8>, u16, u16, u8)> =
                                Vec::with_capacity(total_n);
                            for (wi, raw_k) in srcs {
                                let pb = &shards[*wi].name_parents[raw_k];
                                for i in 0..pb.leaves.len() {
                                    items.push((
                                        unescape_def_bytes(&pb.leaves[i]),
                                        pb.xs[i],
                                        pb.ys[i],
                                        pb.kinds[i],
                                    ));
                                }
                            }
                            if items.len() > 1 {
                                items.sort_unstable();
                            }
                            let mut leaves = Vec::with_capacity(items.len());
                            let mut xs = Vec::with_capacity(items.len());
                            let mut ys = Vec::with_capacity(items.len());
                            let mut kinds = Vec::with_capacity(items.len());
                            for (l, x, y, k) in items {
                                leaves.push(l);
                                xs.push(x);
                                ys.push(y);
                                kinds.push(k);
                            }
                            Some((p_str.clone(), leaves, xs, ys, kinds))
                        })
                        .collect()
                });

                // Cut deterministic ECO-stable CDC blocks on parent_path (+ leaf CDC inside huge parents)
                struct NameBlockSpec {
                    runs: Vec<(usize, usize, usize)>, // (run_idx, start_leaf, end_leaf)
                    first_p: String,
                    first_l: String,
                    last_p: String,
                    last_l: String,
                }
                let mut block_specs: Vec<NameBlockSpec> = Vec::new();
                let mut cur_runs: Vec<(usize, usize, usize)> = Vec::new();
                let mut cur_cells = 0usize;
                let mut cur_raw = 0usize;

                let flush_name_blk = |cur_runs: &mut Vec<(usize, usize, usize)>,
                                      cur_cells: &mut usize,
                                      cur_raw: &mut usize,
                                      specs: &mut Vec<NameBlockSpec>| {
                    if cur_runs.is_empty() {
                        return;
                    }
                    let (r0, s0, _) = cur_runs[0];
                    let (rl, _, el) = cur_runs[cur_runs.len() - 1];
                    let fp = sorted_runs[r0].0.chars().take(1024).collect();
                    let fl = String::from_utf8_lossy(&sorted_runs[r0].1[s0])
                        .chars()
                        .take(1024)
                        .collect();
                    let lp = sorted_runs[rl].0.chars().take(1024).collect();
                    let ll = String::from_utf8_lossy(&sorted_runs[rl].1[el - 1])
                        .chars()
                        .take(1024)
                        .collect();
                    specs.push(NameBlockSpec {
                        runs: std::mem::take(cur_runs),
                        first_p: fp,
                        first_l: fl,
                        last_p: lp,
                        last_l: ll,
                    });
                    *cur_cells = 0;
                    *cur_raw = 0;
                };

                for (ridx, (p_str, leaves, _, _, _)) in sorted_runs.iter().enumerate() {
                    let n = leaves.len();
                    let run_raw: usize =
                        p_str.len() + 8 + leaves.iter().map(|l| l.len() + 10).sum::<usize>();
                    if !cur_runs.is_empty() {
                        let hit_hard = cur_cells + n > NAME_CDC_MAX_CELLS
                            || cur_runs.len() >= NAME_CDC_MAX_PARENTS
                            || cur_raw + run_raw > NAME_CDC_MAX_RAW;
                        let hit_cdc = should_cut_cdc_masked(
                            p_str.as_bytes(),
                            cur_raw,
                            NAME_CDC_MIN_RAW,
                            NAME_CDC_TARGET_RAW,
                            NAME_CDC_MAX_RAW,
                            0x3F,
                            0x0F,
                        );
                        if hit_hard || hit_cdc {
                            flush_name_blk(&mut cur_runs, &mut cur_cells, &mut cur_raw, &mut block_specs);
                        }
                    }

                    if n <= NAME_CDC_MAX_CELLS && run_raw <= NAME_CDC_MAX_RAW {
                        cur_runs.push((ridx, 0, n));
                        cur_cells += n;
                        cur_raw += run_raw;
                    } else {
                        // Huge single parent: split leaves with deterministic leaf-name CDC!
                        let mut l_start = 0usize;
                        let mut acc_cells = 0usize;
                        let mut acc_raw = p_str.len() + 8;
                        for li in 0..n {
                            let lsz = leaves[li].len() + 10;
                            if acc_cells > 0
                                && (acc_cells >= NAME_CDC_MAX_CELLS
                                    || acc_raw + lsz > NAME_CDC_MAX_RAW
                                    || should_cut_cdc_item(
                                        &leaves[li],
                                        acc_cells,
                                        2048,
                                        8192,
                                        NAME_CDC_MAX_CELLS,
                                    ))
                            {
                                cur_runs.push((ridx, l_start, li));
                                flush_name_blk(
                                    &mut cur_runs,
                                    &mut cur_cells,
                                    &mut cur_raw,
                                    &mut block_specs,
                                );
                                l_start = li;
                                acc_cells = 0;
                                acc_raw = p_str.len() + 8;
                            }
                            acc_cells += 1;
                            acc_raw += lsz;
                        }
                        if l_start < n {
                            cur_runs.push((ridx, l_start, n));
                            cur_cells += n - l_start;
                            cur_raw += acc_raw;
                        }
                    }
                }
                flush_name_blk(&mut cur_runs, &mut cur_cells, &mut cur_raw, &mut block_specs);

                // Parallel encode all CDC name blocks!
                type EncNameBlk = (Vec<u8>, usize, usize, usize, usize, (u16, u16, u16, u16));
                let enc_blks: Vec<EncNameBlk> = pool.install(|| -> Result<Vec<EncNameBlk>, String> {
                    block_specs
                        .par_iter()
                        .map(|spec| {
                            let n_parents = spec.runs.len();
                            let n_cells: usize = spec.runs.iter().map(|&(_, s, e)| e - s).sum();
                            let mut p_buf = Vec::with_capacity(n_parents * 24);
                            let mut prev_p: &[u8] = &[];
                            let mut counts = Vec::with_capacity(n_parents);
                            let mut leaf_buf = Vec::with_capacity(n_cells * 12);
                            let mut all_xs = Vec::with_capacity(n_cells * 2);
                            let mut all_ys = Vec::with_capacity(n_cells * 2);
                            let mut kind_packed = vec![0u8; (n_cells + 3) / 4];
                            let mut min_x = u16::MAX;
                            let mut min_y = u16::MAX;
                            let mut max_x = 0u16;
                            let mut max_y = 0u16;
                            let mut ff_c = 0usize;
                            let mut lat_c = 0usize;
                            let mut cidx = 0usize;

                            for &(ridx, s, e) in &spec.runs {
                                let (ref p_str, ref leaves, ref xs, ref ys, ref kinds) =
                                    sorted_runs[ridx];
                                let pb_full = p_str.as_bytes();
                                let p_b = &pb_full[..pb_full.len().min(65535)];
                                let lim_p = prev_p.len().min(p_b.len()).min(65535);
                                let mut lcp_p = 0usize;
                                while lcp_p < lim_p && prev_p[lcp_p] == p_b[lcp_p] {
                                    lcp_p += 1;
                                }
                                let suf_p = &p_b[lcp_p..];
                                p_buf.extend_from_slice(&(lcp_p as u16).to_le_bytes());
                                p_buf.extend_from_slice(&(suf_p.len() as u16).to_le_bytes());
                                p_buf.extend_from_slice(suf_p);
                                prev_p = p_b;

                                counts.push((e - s) as u32);
                                let mut prev_l: &[u8] = &[];
                                for i in s..e {
                                    let lb_full = &leaves[i];
                                    let lb = &lb_full[..lb_full.len().min(65535)];
                                    let lim_l = prev_l.len().min(lb.len()).min(255);
                                    let mut lcp_l = 0usize;
                                    while lcp_l < lim_l && prev_l[lcp_l] == lb[lcp_l] {
                                        lcp_l += 1;
                                    }
                                    let suf_l = &lb[lcp_l..];
                                    leaf_buf.push(lcp_l as u8);
                                    leaf_buf.extend_from_slice(&(suf_l.len() as u16).to_le_bytes());
                                    leaf_buf.extend_from_slice(suf_l);
                                    prev_l = lb;

                                    let xv = xs[i];
                                    let yv = ys[i];
                                    all_xs.extend_from_slice(&xv.to_le_bytes());
                                    all_ys.extend_from_slice(&yv.to_le_bytes());
                                    if xv < min_x { min_x = xv; }
                                    if xv > max_x { max_x = xv; }
                                    if yv < min_y { min_y = yv; }
                                    if yv > max_y { max_y = yv; }
                                    let kv = kinds[i] & 3;
                                    if kv == 1 {
                                        ff_c += 1;
                                    } else if kv == 2 {
                                        lat_c += 1;
                                    }
                                    if kv != 0 {
                                        kind_packed[cidx >> 2] |= kv << ((cidx & 3) * 2);
                                    }
                                    cidx += 1;
                                }
                            }
                            let mut raw = Vec::with_capacity(
                                12 + p_buf.len()
                                    + counts.len() * 4
                                    + leaf_buf.len()
                                    + all_xs.len()
                                    + all_ys.len()
                                    + kind_packed.len(),
                            );
                            raw.extend_from_slice(&(n_cells as u32).to_le_bytes());
                            raw.extend_from_slice(&(n_parents as u32).to_le_bytes());
                            raw.extend_from_slice(&0u32.to_le_bytes());
                            raw.extend_from_slice(&p_buf);
                            for c in counts {
                                raw.extend_from_slice(&c.to_le_bytes());
                            }
                            raw.extend_from_slice(&leaf_buf);
                            raw.extend_from_slice(&all_xs);
                            raw.extend_from_slice(&all_ys);
                            raw.extend_from_slice(&kind_packed);
                            let comp = zlib_compress(&raw, 6)?;
                            Ok((comp, raw.len(), n_cells, ff_c, lat_c, (min_x, min_y, max_x, max_y)))
                        })
                        .collect()
                })?;

                // 1 CDC block = 1 CAS part when <= 2048 blocks, else CDC-pack within 4095 parts (reserve last slot for HTR1)!
                let (name_locs, mut name_parts): (Vec<(usize, usize, usize)>, Vec<(usize, Vec<u8>, String)>) =
                    if enc_blks.len() <= 2048 {
                        let parts: Vec<(usize, Vec<u8>, String)> = pool.install(|| {
                            enc_blks
                                .par_iter()
                                .enumerate()
                                .map(|(pno, (comp, _, _, _, _, _))| {
                                    let framed = pack_dafp_frame(b"DAFPNAME", 1, 2, comp);
                                    let sha = sha256_hex(&framed);
                                    (pno, framed, sha)
                                })
                                .collect()
                        });
                        let locs = enc_blks
                            .iter()
                            .enumerate()
                            .map(|(pno, (comp, _, _, _, _, _))| (pno, 0usize, comp.len()))
                            .collect();
                        (locs, parts)
                    } else {
                        let items: Vec<(String, String, Vec<u8>)> = block_specs
                            .iter()
                            .zip(enc_blks.iter())
                            .map(|(sp, eb)| {
                                (
                                    sp.first_p.clone(),
                                    format!("{}:{}", sp.first_p, sp.first_l),
                                    eb.0.clone(),
                                )
                            })
                            .collect();
                        pool.install(|| {
                            pack_blocks_into_cdc_parts(&items, b"DAFPNAME", 1, 2, 4095)
                        })
                    };

                // Build compact full-depth hierarchy tree block (`HTR1` v1) in a dedicated last CAS part
                let parent_stats: Vec<(String, u32, u32, u32, u16, u16, u16, u16)> = pool.install(|| {
                    sorted_runs
                        .par_iter()
                        .filter_map(|(p_str, leaves, xs, ys, kinds)| {
                            let n = leaves.len();
                            if n == 0 {
                                return None;
                            }
                            let mut ff_c = 0u32;
                            let mut lat_c = 0u32;
                            let mut x0 = u16::MAX;
                            let mut y0 = u16::MAX;
                            let mut x1 = 0u16;
                            let mut y1 = 0u16;
                            for i in 0..n {
                                let kv = kinds[i] & 3;
                                if kv == 1 {
                                    ff_c += 1;
                                } else if kv == 2 {
                                    lat_c += 1;
                                }
                                let xv = xs[i];
                                let yv = ys[i];
                                if xv < x0 { x0 = xv; }
                                if xv > x1 { x1 = xv; }
                                if yv < y0 { y0 = yv; }
                                if yv > y1 { y1 = yv; }
                            }
                            Some((p_str.clone(), n as u32, ff_c, lat_c, x0, y0, x1, y1))
                        })
                        .collect()
                });
                let hier_tree_ref = if name_parts.len() < 4096 {
                    if let Some((ht_comp, ht_raw_len, ht_nodes, ht_max_depth)) =
                        encode_cell_name_hier_tree_pub(&parent_stats, sep_str.as_str(), 6)?
                    {
                        let pno = name_parts.len();
                        let blen = ht_comp.len();
                        let framed = pack_dafp_frame(b"DAFPNAME", 1, 2, &ht_comp);
                        let sha = sha256_hex(&framed);
                        name_parts.push((pno, framed, sha));
                        Some((pno, 0usize, blen, ht_nodes, ht_max_depth, ht_raw_len))
                    } else {
                        None
                    }
                } else {
                    None
                };

                let mut tot_cells = 0usize;
                let mut tot_ff = 0usize;
                let mut tot_lat = 0usize;
                let mut tot_uncomp = 0usize;
                let mut blk_refs = Vec::with_capacity(block_specs.len());
                for ((sp, (_, rlen, nc, ffc, latc, bbq)), (pno, off, blen)) in
                    block_specs.into_iter().zip(enc_blks.into_iter()).zip(name_locs.into_iter())
                {
                    tot_cells += nc;
                    tot_ff += ffc;
                    tot_lat += latc;
                    tot_uncomp += rlen;
                    blk_refs.push((pno, off, blen, nc, ffc, latc, sp.first_p, sp.first_l, sp.last_p, sp.last_l, bbq));
                }

                if tot_cells > 0 {
                    Some(NamePackBuiltRs {
                        blocks: blk_refs,
                        parts: name_parts,
                        hier_tree: hier_tree_ref,
                        total_cells: tot_cells,
                        total_ff: tot_ff,
                        total_lat: tot_lat,
                        total_parents,
                        uncompressed_bytes: tot_uncomp,
                    })
                } else {
                    None
                }
            } else {
                None
            };

            // ── Build PmkPack directly in Rust with ECO-stable CDC CAS parts! ──
            let pmk_pack = if include_pmk_pack {
                let mut all_pmk: Vec<&PmkRecRs> = Vec::new();
                for sh in &shards {
                    for r in &sh.pmk_records {
                        all_pmk.push(r);
                    }
                }
                if all_pmk.is_empty() {
                    None
                } else {
                    let x0_um = (die_x0_i as f64) / dbu;
                    let y0_um = (die_y0_i as f64) / dbu;
                    let x1_um = (die_x1_i as f64) / dbu;
                    let y1_um = (die_y1_i as f64) / dbu;

                    // LEF-seeded stable size_table_um
                    let mut size_table_um: Vec<(f64, f64)> = Vec::new();
                    let mut size_map_um: FxHashMap<(u64, u64), u16> = FxHashMap::default();
                    for &(w, h) in &seed_pmk_sizes_um {
                        let rw = round4(w.max(1e-4));
                        let rh = round4(h.max(1e-4));
                        let key = (rw.to_bits(), rh.to_bits());
                        if size_table_um.len() < 65_535 && !size_map_um.contains_key(&key) {
                            let id = size_table_um.len() as u16;
                            size_map_um.insert(key, id);
                            size_table_um.push((rw, rh));
                        }
                    }

                    let mut type_counts = [0usize; 8];
                    let mut type_areas = [0.0f64; 8];
                    let mut type_bboxes: [Option<(f64, f64, f64, f64)>; 8] = [None; 8];
                    let mut extra_pmk_sizes: Vec<(f64, f64)> = Vec::new();
                    let mut seen_extra_pmk: FxHashSet<(u64, u64)> = FxHashSet::default();
                    for r in &all_pmk {
                        let rw = round4(r.w_um.max(1e-4));
                        let rh = round4(r.h_um.max(1e-4));
                        let key = (rw.to_bits(), rh.to_bits());
                        if !size_map_um.contains_key(&key) && seen_extra_pmk.insert(key) {
                            extra_pmk_sizes.push((rw, rh));
                        }
                    }
                    extra_pmk_sizes.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                    for (rw, rh) in extra_pmk_sizes {
                        if size_table_um.len() < 65_535 {
                            let id = size_table_um.len() as u16;
                            size_map_um.insert((rw.to_bits(), rh.to_bits()), id);
                            size_table_um.push((rw, rh));
                        }
                    }

                    let sep_single = if sep_b.len() == 1 { Some(sep_b[0]) } else { None };
                    let mut norm: Vec<(Vec<u8>, Vec<u8>, u16, u16, u16, u8)> =
                        Vec::with_capacity(all_pmk.len());
                    for r in all_pmk {
                        let c = r.pmk_code as usize;
                        if c == 0 || c >= 8 {
                            continue;
                        }
                        let rw = round4(r.w_um.max(1e-4));
                        let rh = round4(r.h_um.max(1e-4));
                        let sid = size_map_um
                            .get(&(rw.to_bits(), rh.to_bits()))
                            .copied()
                            .unwrap_or(0);
                        let xq = quantize_coord_u16(r.x_um, x0_um, x1_um);
                        let yq = quantize_coord_u16(r.y_um, y0_um, y1_um);
                        type_counts[c] += 1;
                        type_areas[c] += r.w_um * r.h_um;
                        let bx1 = r.x_um + r.w_um;
                        let by1 = r.y_um + r.h_um;
                        type_bboxes[c] = Some(match type_bboxes[c] {
                            None => (r.x_um, r.y_um, bx1, by1),
                            Some((a0, b0, a1, b1)) => {
                                (a0.min(r.x_um), b0.min(r.y_um), a1.max(bx1), b1.max(by1))
                            }
                        });
                        let last_sep = if let Some(sb) = sep_single {
                            memchr::memrchr(sb, &r.inst_b)
                        } else {
                            memmem::rfind(&r.inst_b, &sep_b)
                        };
                        let (pb, lb) = match last_sep {
                            Some(ls) if ls > 0 && ls + sep_b.len() < r.inst_b.len() => {
                                (r.inst_b[..ls].to_vec(), r.inst_b[ls + sep_b.len()..].to_vec())
                            }
                            _ => (Vec::new(), r.inst_b.clone()),
                        };
                        norm.push((pb, lb, xq, yq, sid, r.pmk_code));
                    }
                    norm.sort_unstable();
                    let total_pmk_cells = norm.len();

                    // Group into CDC blocks on parent_path
                    let mut pmk_blk_ranges: Vec<(usize, usize)> = Vec::new();
                    let mut cur_start = 0usize;
                    let mut cur_parents = 0usize;
                    let mut cur_raw = 12usize;
                    let mut prev_parent: Option<&[u8]> = None;
                    for i in 0..norm.len() {
                        let pb = norm[i].0.as_slice();
                        let new_parent = prev_parent != Some(pb);
                        let est = norm[i].1.len() + 13 + if new_parent { pb.len() + 2 } else { 0 };
                        let cur_len = i - cur_start;
                        if cur_len > 0 {
                            let hit_hard = cur_len >= PMK_CDC_MAX_CELLS
                                || (new_parent && cur_parents >= PMK_CDC_MAX_PARENTS)
                                || cur_raw + est > PMK_CDC_MAX_RAW;
                            let hit_cdc = new_parent
                                && should_cut_cdc_masked(
                                    pb,
                                    cur_raw,
                                    PMK_CDC_MIN_RAW,
                                    PMK_CDC_TARGET_RAW,
                                    PMK_CDC_MAX_RAW,
                                    0x1F,
                                    0x07,
                                );
                            if hit_hard || hit_cdc {
                                pmk_blk_ranges.push((cur_start, i));
                                cur_start = i;
                                cur_parents = 0;
                                cur_raw = 12;
                                prev_parent = None;
                            }
                        }
                        if prev_parent != Some(pb) {
                            cur_parents += 1;
                            prev_parent = Some(pb);
                        }
                        cur_raw += est;
                    }
                    if cur_start < norm.len() {
                        pmk_blk_ranges.push((cur_start, norm.len()));
                    }

                    // Parallel encode PMK blocks
                    type EncPmk = (Vec<u8>, usize, usize, [usize; 8], (u16, u16, u16, u16), Vec<u8>);
                    let enc_pmk: Vec<EncPmk> = pool.install(|| -> Result<Vec<EncPmk>, String> {
                        pmk_blk_ranges
                            .par_iter()
                            .map(|&(s, e)| {
                                let n_cells = e - s;
                                let mut parents: Vec<&[u8]> = Vec::new();
                                let mut pmap: FxHashMap<&[u8], u16> = FxHashMap::default();
                                let mut pids: Vec<u16> = Vec::with_capacity(n_cells);
                                let mut kcounts = [0usize; 8];
                                let mut min_x = u16::MAX;
                                let mut min_y = u16::MAX;
                                let mut max_x = 0u16;
                                let mut max_y = 0u16;
                                for row in &norm[s..e] {
                                    let pb = row.0.as_slice();
                                    let pid = if let Some(&id) = pmap.get(pb) {
                                        id
                                    } else {
                                        let id = parents.len() as u16;
                                        parents.push(pb);
                                        pmap.insert(pb, id);
                                        id
                                    };
                                    pids.push(pid);
                                    kcounts[row.5 as usize] += 1;
                                    if row.2 < min_x { min_x = row.2; }
                                    if row.2 > max_x { max_x = row.2; }
                                    if row.3 < min_y { min_y = row.3; }
                                    if row.3 > max_y { max_y = row.3; }
                                }
                                let mut raw = Vec::with_capacity(12 + n_cells * 20);
                                raw.extend_from_slice(&(n_cells as u32).to_le_bytes());
                                raw.extend_from_slice(&(parents.len() as u32).to_le_bytes());
                                raw.extend_from_slice(&0u32.to_le_bytes());
                                for &pb in &parents {
                                    let pb_t = &pb[..pb.len().min(65535)];
                                    raw.extend_from_slice(&(pb_t.len() as u16).to_le_bytes());
                                    raw.extend_from_slice(pb_t);
                                }
                                for pid in pids {
                                    raw.extend_from_slice(&pid.to_le_bytes());
                                }
                                let mut prev_l: &[u8] = &[];
                                for row in &norm[s..e] {
                                    let lb = row.1.as_slice();
                                    let lim = prev_l.len().min(lb.len()).min(65535);
                                    let mut plen = 0usize;
                                    while plen < lim && prev_l[plen] == lb[plen] {
                                        plen += 1;
                                    }
                                    let suf = &lb[plen..];
                                    raw.extend_from_slice(&(plen as u16).to_le_bytes());
                                    raw.extend_from_slice(&(suf.len() as u16).to_le_bytes());
                                    raw.extend_from_slice(suf);
                                    prev_l = lb;
                                }
                                for row in &norm[s..e] { raw.extend_from_slice(&row.2.to_le_bytes()); }
                                for row in &norm[s..e] { raw.extend_from_slice(&row.3.to_le_bytes()); }
                                for row in &norm[s..e] { raw.extend_from_slice(&row.4.to_le_bytes()); }
                                for row in &norm[s..e] { raw.push(row.5); }
                                let comp = zlib_compress(&raw, 6)?;
                                Ok((comp, raw.len(), n_cells, kcounts, (min_x, min_y, max_x, max_y), norm[s].0.clone()))
                            })
                            .collect()
                    })?;

                    let (pmk_locs, pmk_parts): (Vec<(usize, usize, usize)>, Vec<(usize, Vec<u8>, String)>) =
                        if enc_pmk.len() <= 512 {
                            let parts = pool.install(|| {
                                enc_pmk
                                    .par_iter()
                                    .enumerate()
                                    .map(|(pno, ep)| {
                                        let framed = pack_dafp_frame(b"DAFPPMK1", 1, 2, &ep.0);
                                        let sha = sha256_hex(&framed);
                                        (pno, framed, sha)
                                    })
                                    .collect()
                            });
                            let locs = enc_pmk
                                .iter()
                                .enumerate()
                                .map(|(pno, ep)| (pno, 0usize, ep.0.len()))
                                .collect();
                            (locs, parts)
                        } else {
                            let items: Vec<(String, String, Vec<u8>)> = enc_pmk
                                .iter()
                                .enumerate()
                                .map(|(i, ep)| {
                                    let k = String::from_utf8_lossy(&ep.5).into_owned();
                                    (k.clone(), format!("{k}:{i}"), ep.0.clone())
                                })
                                .collect();
                            pool.install(|| pack_blocks_into_cdc_parts(&items, b"DAFPPMK1", 1, 2, 1024))
                        };

                    let mut pmk_uncomp = 0usize;
                    let mut pmk_blocks = Vec::with_capacity(enc_pmk.len());
                    for (ep, (pno, off, blen)) in enc_pmk.into_iter().zip(pmk_locs.into_iter()) {
                        pmk_uncomp += ep.1;
                        pmk_blocks.push((pno, off, blen, ep.2, ep.3, ep.4));
                    }
                    Some(PmkPackBuiltRs {
                        size_table_um,
                        type_counts,
                        type_areas,
                        type_bboxes,
                        blocks: pmk_blocks,
                        parts: pmk_parts,
                        total_cells: total_pmk_cells,
                        uncompressed_bytes: pmk_uncomp,
                    })
                }
            } else {
                None
            };

            let mod_accs_vec: Vec<_> = merged_mods
                .into_iter()
                .map(|(k, a)| (k, a.count, a.area, a.sum_ix, a.sum_iy, a.ixs, a.iys, a.tiles))
                .collect();

            Ok(FullScanOut {
                unknown_masters: Vec::new(),
                std_count,
                std_area,
                ignored_count,
                ff_count,
                lat_count,
                density,
                vt,
                drv,
                mod_accs: mod_accs_vec,
                macro_stmts,
                controller_cells,
                seq_hashes,
                exc_hashes,
                exc_pids,
                cell_pack,
                name_pack,
                pmk_pack,
            })
        })
        .map_err(PyValueError::new_err)?;

    let out = PyDict::new(py);
    let py_unk = PyList::empty(py);
    for um in result.unknown_masters {
        py_unk.append(PyBytes::new(py, &um))?;
    }
    let has_unknown = !py_unk.is_empty();
    out.set_item("unknown_masters", py_unk)?;
    if has_unknown {
        return Ok(out.unbind());
    }

    out.set_item("std_count", result.std_count)?;
    out.set_item("std_area", result.std_area)?;
    out.set_item("ignored_count", result.ignored_count)?;
    out.set_item("ff_count", result.ff_count)?;
    out.set_item("lat_count", result.lat_count)?;
    out.set_item("density", result.density)?;
    out.set_item("vt", result.vt.to_vec())?;
    out.set_item("drv", result.drv.to_vec())?;

    let py_mods = PyList::empty(py);
    for (k, c, a, sx, sy, ixs, iys, tiles) in result.mod_accs {
        py_mods.append((PyBytes::new(py, &k).unbind(), c, a, sx, sy, ixs, iys, tiles))?;
    }
    out.set_item("mod_accs", py_mods)?;

    let py_macros = PyList::empty(py);
    for ms in result.macro_stmts {
        py_macros.append(PyBytes::new(py, &ms))?;
    }
    out.set_item("macro_stmts", py_macros)?;

    let py_ctrls = PyList::empty(py);
    for (ib, cp, cn) in result.controller_cells {
        py_ctrls.append((PyBytes::new(py, &ib).unbind(), cp, cn))?;
    }
    out.set_item("controller_cells", py_ctrls)?;

    let mut seq_b = Vec::with_capacity(result.seq_hashes.len() * 8);
    for v in &result.seq_hashes { seq_b.extend_from_slice(&v.to_le_bytes()); }
    let mut exc_b = Vec::with_capacity(result.exc_hashes.len() * 8);
    for v in &result.exc_hashes { exc_b.extend_from_slice(&v.to_le_bytes()); }
    let mut pid_b = Vec::with_capacity(result.exc_pids.len() * 4);
    for v in &result.exc_pids { pid_b.extend_from_slice(&v.to_le_bytes()); }
    out.set_item("seq_hashes_bytes", PyBytes::new(py, &seq_b))?;
    out.set_item("exc_hashes_bytes", PyBytes::new(py, &exc_b))?;
    out.set_item("exc_pids_bytes", PyBytes::new(py, &pid_b))?;

    if let Some(cp) = result.cell_pack {
        let d = PyDict::new(py);
        d.set_item("format_version", cp.format_version)?;
        d.set_item("size_table_dbu", cp.size_table_dbu)?;
        d.set_item("nodes", cp.nodes)?;
        d.set_item("raster", cp.raster)?;
        d.set_item("pixel_um", cp.pixel_um)?;
        d.set_item("cov_blocks", cp.cov_blocks)?;
        if let Some((vr_dims, vr_px_um, vr_chs, vr_blks)) = cp.vt_raster {
            let vd = PyDict::new(py);
            vd.set_item("raster", vr_dims)?;
            vd.set_item("pixel_um", vr_px_um)?;
            vd.set_item("channels", vr_chs)?;
            vd.set_item("blocks", vr_blks)?;
            d.set_item("vt_raster", vd)?;
        }
        if let Some((dr_dims, dr_px_um, dr_chs, dr_blks)) = cp.drive_raster {
            let dd = PyDict::new(py);
            dd.set_item("raster", dr_dims)?;
            dd.set_item("pixel_um", dr_px_um)?;
            dd.set_item("channels", dr_chs)?;
            dd.set_item("blocks", dr_blks)?;
            d.set_item("drive_raster", dd)?;
        }
        d.set_item("chunks", cp.chunk_entries)?;
        let pl = PyList::empty(py);
        for (pno, f, s) in cp.parts {
            pl.append((pno, PyBytes::new(py, &f).unbind(), s))?;
        }
        d.set_item("parts", pl)?;
        d.set_item("total_cells", cp.total_cells)?;
        d.set_item("total_area", cp.total_area)?;
        d.set_item("total_ff", cp.total_ff)?;
        d.set_item("total_lat", cp.total_lat)?;
        d.set_item("pin_chunks", cp.pin_chunk_entries)?;
        let ppl = PyList::empty(py);
        for (pno, f, s) in cp.pin_parts {
            ppl.append((pno, PyBytes::new(py, &f).unbind(), s))?;
        }
        d.set_item("pin_parts", ppl)?;
        d.set_item("pin_mapped_cells", cp.pin_mapped_cells)?;
        d.set_item("pin_uncompressed_bytes", cp.pin_uncompressed_bytes)?;
        out.set_item("cell_pack", d)?;
    }

    if let Some(np) = result.name_pack {
        let d = PyDict::new(py);
        d.set_item("blocks", np.blocks)?;
        let pl = PyList::empty(py);
        for (pno, f, s) in np.parts {
            pl.append((pno, PyBytes::new(py, &f).unbind(), s))?;
        }
        d.set_item("parts", pl)?;
        if let Some(ht) = np.hier_tree {
            d.set_item("hier_tree", ht)?;
        }
        d.set_item("total_cells", np.total_cells)?;
        d.set_item("total_ff", np.total_ff)?;
        d.set_item("total_lat", np.total_lat)?;
        d.set_item("total_parents", np.total_parents)?;
        d.set_item("uncompressed_bytes", np.uncompressed_bytes)?;
        out.set_item("name_pack", d)?;
    }

    if let Some(pmk) = result.pmk_pack {
        let d = PyDict::new(py);
        d.set_item("size_table_um", pmk.size_table_um)?;
        d.set_item("type_counts", pmk.type_counts.to_vec())?;
        d.set_item("type_areas", pmk.type_areas.to_vec())?;
        let bb_list = PyList::empty(py);
        for bbo in pmk.type_bboxes {
            match bbo {
                Some((a0, b0, a1, b1)) => bb_list.append((round3(a0), round3(b0), round3(a1), round3(b1)))?,
                None => bb_list.append(py.None())?,
            }
        }
        d.set_item("type_bboxes", bb_list)?;
        let bl = PyList::empty(py);
        for (pno, off, blen, cnt, kc, bbq) in pmk.blocks {
            bl.append((pno, off, blen, cnt, kc.to_vec(), bbq))?;
        }
        d.set_item("blocks", bl)?;
        let pl = PyList::empty(py);
        for (pno, f, s) in pmk.parts {
            pl.append((pno, PyBytes::new(py, &f).unbind(), s))?;
        }
        d.set_item("parts", pl)?;
        d.set_item("total_cells", pmk.total_cells)?;
        d.set_item("uncompressed_bytes", pmk.uncompressed_bytes)?;
        out.set_item("pmk_pack", d)?;
    }

    Ok(out.unbind())
}
