use memchr::memmem;
use memmap2::MmapOptions;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};
use std::fs::File;
use std::path::Path;

use crate::util::{
    eq_ignore_ascii_case, find_first_safe_def_semicolon, line_contains_unquoted_end_kw_ci,
    line_contains_unquoted_kw_ci, open_maybe_gz_reader, parse_i64_ascii,
    strip_def_comments_and_quotes, trim_ascii,
};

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
    let (mut reader_box, child_opt) = open_maybe_gz_reader(Path::new(def_path), 4 * 1024 * 1024)?;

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

    let mut push_sec_body =
        |sec: &[u8], body: &[u8], header_bytes: &mut Vec<u8>, hdr_trunc: &mut bool| {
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
                if let Some(se) =
                    find_first_safe_def_semicolon(&stmt_buf, 0, stmt_buf.len(), 0, false, false)
                {
                    finish_pending(
                        pkw,
                        &stmt_buf[..se.saturating_sub(1)],
                        &mut design_name,
                        &mut dbu,
                        &mut die_pts,
                    );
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
                        if let Some(se) =
                            find_first_safe_def_semicolon(line, 0, line.len(), 0, false, false)
                        {
                            finish_pending(
                                kw,
                                &line[..se.saturating_sub(1)],
                                &mut design_name,
                                &mut dbu,
                                &mut die_pts,
                            );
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
                        if matches!(kw, b"VIAS" | b"NONDEFAULTRULES") && header_bytes.len() < HDR_CAP
                        {
                            header_bytes.push(b'\n');
                            header_bytes.extend_from_slice(line_raw);
                            header_bytes.push(b'\n');
                        }
                        let mut closed_same_line = false;
                        if let Some(se) = find_first_safe_def_semicolon(
                            line_raw,
                            0,
                            line_raw.len(),
                            0,
                            false,
                            false,
                        ) {
                            let tail = trim_ascii(&line_raw[se..]);
                            if !tail.is_empty() {
                                if is_end_section_line(tail, kw) {
                                    closed_same_line = true;
                                } else if let Some(ep) = find_inline_end_kw_pos(tail, kw) {
                                    let body_part = trim_ascii(&tail[..ep]);
                                    if !body_part.is_empty() {
                                        push_sec_body(
                                            kw,
                                            body_part,
                                            &mut header_bytes,
                                            &mut hdr_sec_truncated,
                                        );
                                    }
                                    closed_same_line = true;
                                } else {
                                    push_sec_body(
                                        kw,
                                        tail,
                                        &mut header_bytes,
                                        &mut hdr_sec_truncated,
                                    );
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

/// Zero-copy SIMD DEF section indexer for uncompressed DEF files (replaces Python Pass 1 state machine).
#[pyfunction]
#[pyo3(signature = (def_path))]
pub fn index_def_sections_rs<'py>(py: Python<'py>, def_path: String) -> PyResult<Py<PyDict>> {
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
