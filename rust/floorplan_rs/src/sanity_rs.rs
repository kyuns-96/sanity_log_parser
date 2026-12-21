//! High-throughput Rust/Rayon kernels for Sanity log pre-clustering, CDC raw chunking,
//! deterministic record ID derivation, and preserved-snippet anchor window scanning.

use memchr::{memchr, memmem, memrchr};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::PyBytes;
use rayon::prelude::*;
use sha2::{Digest, Sha256};

use crate::util::{blake2b_var, build_pool, sha256_hex, zlib_compress};

// ── Canonical Python JSON string encoding + SHA-256 helpers ──────────────────

#[inline]
fn push_py_json_str(out: &mut Vec<u8>, s: &str) {
    out.push(b'"');
    let bytes = s.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: Option<&[u8]> = match b {
            b'"' => Some(b"\\\""),
            b'\\' => Some(b"\\\\"),
            0x08 => Some(b"\\b"),
            0x0C => Some(b"\\f"),
            b'\n' => Some(b"\\n"),
            b'\r' => Some(b"\\r"),
            b'\t' => Some(b"\\t"),
            0x00..=0x1F => None, // handled below
            _ => continue,
        };
        if i > start {
            out.extend_from_slice(&bytes[start..i]);
        }
        if let Some(e) = esc {
            out.extend_from_slice(e);
        } else {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            out.extend_from_slice(&[
                b'\\',
                b'u',
                b'0',
                b'0',
                HEX[(b >> 4) as usize],
                HEX[(b & 0x0F) as usize],
            ]);
        }
        start = i + 1;
    }
    if start < bytes.len() {
        out.extend_from_slice(&bytes[start..]);
    }
    out.push(b'"');
}

#[inline]
fn sha256_hex_digest(d: [u8; 32], prefix: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(prefix.len() + 64);
    out.push_str(prefix);
    let mut hex_buf = [0u8; 64];
    for (i, &b) in d.iter().enumerate() {
        hex_buf[i * 2] = HEX[(b >> 4) as usize];
        hex_buf[i * 2 + 1] = HEX[(b & 0x0F) as usize];
    }
    // SAFETY: hex_buf contains strictly ASCII hex digits.
    out.push_str(unsafe { std::str::from_utf8_unchecked(&hex_buf) });
    out
}

#[inline]
fn digest_str_list(items: &[&str], buf: &mut Vec<u8>) -> String {
    buf.clear();
    buf.push(b'[');
    for (idx, s) in items.iter().enumerate() {
        if idx > 0 {
            buf.push(b',');
        }
        push_py_json_str(buf, s);
    }
    buf.push(b']');
    let mut h = Sha256::new();
    Digest::update(&mut h, &buf[..]);
    let d: [u8; 32] = h.finalize().into();
    sha256_hex_digest(d, "")
}

// ── Sanity pre-cluster normalizer (100% parity with common/sanity_precluster.py) ─

#[inline]
fn is_py_ws_byte(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0B | 0x0C | 0x1C..=0x1F)
}

#[inline]
fn is_py_ws_char(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\x1C'..='\x1F')
}

#[inline]
fn is_ascii_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn is_ascii_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

#[inline]
fn is_py_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

#[inline]
fn is_trailing_digit_after_byte(b: u8) -> bool {
    matches!(b, b'/' | b'_' | b'.' | b':' | b'\'' | b',' | b')' | b';' | b']' | b'}')
        || is_py_ws_byte(b)
}

#[inline]
fn is_trailing_digit_after_char(c: char) -> bool {
    matches!(c, '/' | '_' | '.' | ':' | '\'' | ',' | ')' | ';' | ']' | '}')
        || is_py_ws_char(c)
}

#[inline]
fn trim_py_ws(s: &str) -> &str {
    s.trim_matches(is_py_ws_char)
}

/// First match of `_QUOTED_OBJ = r"'([^']{1,240})'"` trimmed, for `_extract_object`.
fn find_first_quoted_obj(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let b = raw.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        let Some(rel) = memchr(b'\'', &b[i..]) else {
            break;
        };
        let q0 = i + rel;
        let rest = &raw[q0 + 1..];
        let mut char_cnt = 0usize;
        let mut end_rel: Option<usize> = None;
        for (byte_off, ch) in rest.char_indices() {
            if ch == '\'' {
                end_rel = Some(byte_off);
                break;
            }
            char_cnt += 1;
            if char_cnt > 240 {
                break;
            }
        }
        if let Some(er) = end_rel {
            if char_cnt >= 1 && char_cnt <= 240 {
                return trim_py_ws(&rest[..er]).to_string();
            }
        }
        i = q0 + 1;
    }
    String::new()
}

/// `_INDEX_BRACKET = r"\[\s*\d+(?:\s*:\s*\d+)?\s*\]"` -> `"[<N>]"`
fn sub_index_bracket(s: &str, out: &mut String) {
    out.clear();
    if memchr(b'[', s.as_bytes()).is_none() {
        out.push_str(s);
        return;
    }
    if s.is_ascii() {
        let b = s.as_bytes();
        let n = b.len();
        let mut i = 0usize;
        let mut copy_from = 0usize;
        while i < n {
            if b[i] == b'[' {
                let mut j = i + 1;
                while j < n && is_py_ws_byte(b[j]) {
                    j += 1;
                }
                let d0 = j;
                while j < n && b[j].is_ascii_digit() {
                    j += 1;
                }
                if j > d0 {
                    let mut k = j;
                    while k < n && is_py_ws_byte(b[k]) {
                        k += 1;
                    }
                    let mut ok = true;
                    if k < n && b[k] == b':' {
                        k += 1;
                        while k < n && is_py_ws_byte(b[k]) {
                            k += 1;
                        }
                        let d1 = k;
                        while k < n && b[k].is_ascii_digit() {
                            k += 1;
                        }
                        if k == d1 {
                            ok = false;
                        } else {
                            while k < n && is_py_ws_byte(b[k]) {
                                k += 1;
                            }
                        }
                    }
                    if ok && k < n && b[k] == b']' {
                        out.push_str(&s[copy_from..i]);
                        out.push_str("[<N>]");
                        i = k + 1;
                        copy_from = i;
                        continue;
                    }
                }
            }
            i += 1;
        }
        out.push_str(&s[copy_from..]);
        return;
    }

    // Unicode-safe char path
    let chars: Vec<(usize, char)> = s.char_indices().collect();
    let n = chars.len();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i < n {
        if chars[i].1 == '[' {
            let mut j = i + 1;
            while j < n && is_py_ws_char(chars[j].1) {
                j += 1;
            }
            let d0 = j;
            while j < n && chars[j].1.is_ascii_digit() {
                j += 1;
            }
            if j > d0 {
                let mut k = j;
                while k < n && is_py_ws_char(chars[k].1) {
                    k += 1;
                }
                let mut ok = true;
                if k < n && chars[k].1 == ':' {
                    k += 1;
                    while k < n && is_py_ws_char(chars[k].1) {
                        k += 1;
                    }
                    let d1 = k;
                    while k < n && chars[k].1.is_ascii_digit() {
                        k += 1;
                    }
                    if k == d1 {
                        ok = false;
                    } else {
                        while k < n && is_py_ws_char(chars[k].1) {
                            k += 1;
                        }
                    }
                }
                if ok && k < n && chars[k].1 == ']' {
                    out.push_str(&s[copy_from..chars[i].0]);
                    out.push_str("[<N>]");
                    i = k + 1;
                    copy_from = if i < n { chars[i].0 } else { s.len() };
                    continue;
                }
            }
        }
        i += 1;
    }
    out.push_str(&s[copy_from..]);
}

/// `_TRAILING_DIGITS = r"(?<=[A-Za-z_])\d+(?=[/_.:'\s,);\]}]|$)"` -> `"<N>"`
fn sub_trailing_digits(s: &str, out: &mut String) {
    out.clear();
    if s.is_ascii() {
        let b = s.as_bytes();
        let n = b.len();
        let mut i = 0usize;
        let mut copy_from = 0usize;
        while i < n {
            if b[i].is_ascii_digit() && i > 0 && (b[i - 1].is_ascii_alphabetic() || b[i - 1] == b'_') {
                let mut j = i + 1;
                while j < n && b[j].is_ascii_digit() {
                    j += 1;
                }
                if j == n || is_trailing_digit_after_byte(b[j]) {
                    out.push_str(&s[copy_from..i]);
                    out.push_str("<N>");
                    copy_from = j;
                }
                i = j;
                continue;
            }
            i += 1;
        }
        out.push_str(&s[copy_from..]);
        return;
    }

    let chars: Vec<(usize, char)> = s.char_indices().collect();
    let n = chars.len();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i < n {
        if chars[i].1.is_ascii_digit()
            && i > 0
            && (chars[i - 1].1.is_ascii_alphabetic() || chars[i - 1].1 == '_')
        {
            let mut j = i + 1;
            while j < n && chars[j].1.is_ascii_digit() {
                j += 1;
            }
            if j == n || is_trailing_digit_after_char(chars[j].1) {
                out.push_str(&s[copy_from..chars[i].0]);
                out.push_str("<N>");
                copy_from = if j < n { chars[j].0 } else { s.len() };
            }
            i = j;
            continue;
        }
        i += 1;
    }
    out.push_str(&s[copy_from..]);
}

fn normalize_object_path_inner(value: &str, tmp: &mut String, out: &mut String) {
    let text = trim_py_ws(value);
    if text.is_empty() {
        out.clear();
        return;
    }
    sub_index_bracket(text, tmp);
    sub_trailing_digits(tmp, out);
}

fn hierarchy_prefix_from_norm(norm: &str, depth: usize) -> String {
    if norm.is_empty() {
        return String::new();
    }
    let mut parts: Vec<&str> = Vec::with_capacity(8);
    for p in norm.split('/') {
        if !p.is_empty() {
            parts.push(p);
        }
    }
    if parts.is_empty() {
        return String::new();
    }
    if parts.len() <= 1 {
        return parts[0].to_string();
    }
    let take = depth.min(parts.len() - 1);
    parts[..take].join("/")
}

/// Python-exact `text.splitlines()[:4]`, stripping each and joining non-empty with `'\n'`.
fn extract_first_4_lines(text: &str, out: &mut String) {
    out.clear();
    let mut lines_seen = 0usize;
    let mut emitted = 0usize;
    if text.is_ascii() {
        let b = text.as_bytes();
        let n = b.len();
        let mut i = 0usize;
        while i < n && lines_seen < 4 {
            let line_start = i;
            let mut line_end = n;
            let mut next_i = n;
            while i < n {
                match b[i] {
                    b'\n' | 0x0B | 0x0C | 0x1C | 0x1D | 0x1E => {
                        line_end = i;
                        next_i = i + 1;
                        break;
                    }
                    b'\r' => {
                        line_end = i;
                        next_i = if i + 1 < n && b[i + 1] == b'\n' {
                            i + 2
                        } else {
                            i + 1
                        };
                        break;
                    }
                    _ => i += 1,
                }
            }
            lines_seen += 1;
            let trimmed = trim_py_ws(&text[line_start..line_end]);
            if !trimmed.is_empty() {
                if emitted > 0 {
                    out.push('\n');
                }
                out.push_str(trimmed);
                emitted += 1;
            }
            i = next_i;
        }
        return;
    }

    // Unicode-safe `splitlines()` matching Python line breaks
    let mut chars = text.char_indices().peekable();
    let mut line_start = 0usize;
    let mut has_any = false;
    while let Some((idx, ch)) = chars.next() {
        has_any = true;
        let is_brk = matches!(
            ch,
            '\n' | '\r' | '\x0B' | '\x0C' | '\x1C' | '\x1D' | '\x1E' | '\u{0085}' | '\u{2028}' | '\u{2029}'
        );
        if is_brk {
            let trimmed = trim_py_ws(&text[line_start..idx]);
            lines_seen += 1;
            if !trimmed.is_empty() {
                if emitted > 0 {
                    out.push('\n');
                }
                out.push_str(trimmed);
                emitted += 1;
            }
            if ch == '\r' {
                if let Some(&(_, '\n')) = chars.peek() {
                    let _ = chars.next();
                }
            }
            line_start = chars.peek().map(|&(ni, _)| ni).unwrap_or(text.len());
            has_any = false;
            if lines_seen >= 4 {
                return;
            }
        }
    }
    if has_any && lines_seen < 4 && line_start < text.len() {
        let trimmed = trim_py_ws(&text[line_start..]);
        if !trimmed.is_empty() {
            if emitted > 0 {
                out.push('\n');
            }
            out.push_str(trimmed);
        }
    }
}

/// `_QUOTED_OBJ.sub(_norm_quoted, s)`
fn sub_quoted_obj(s: &str, out: &mut String, tmp1: &mut String, tmp2: &mut String) {
    out.clear();
    if memchr(b'\'', s.as_bytes()).is_none() {
        out.push_str(s);
        return;
    }
    let b = s.as_bytes();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i < b.len() {
        let Some(rel) = memchr(b'\'', &b[i..]) else {
            break;
        };
        let q0 = i + rel;
        let rest = &s[q0 + 1..];
        let mut char_cnt = 0usize;
        let mut end_rel: Option<usize> = None;
        for (byte_off, ch) in rest.char_indices() {
            if ch == '\'' {
                end_rel = Some(byte_off);
                break;
            }
            char_cnt += 1;
            if char_cnt > 240 {
                break;
            }
        }
        if let Some(er) = end_rel {
            if char_cnt >= 1 && char_cnt <= 240 {
                let inner = &rest[..er];
                out.push_str(&s[copy_from..q0]);
                out.push('\'');
                if memchr(b'/', inner.as_bytes()).is_some() {
                    let mut first: Option<&str> = None;
                    let mut last: Option<&str> = None;
                    let mut part_cnt = 0usize;
                    for p in inner.split('/') {
                        if !p.is_empty() {
                            if first.is_none() {
                                first = Some(p);
                            }
                            last = Some(p);
                            part_cnt += 1;
                        }
                    }
                    if part_cnt >= 2 {
                        normalize_object_path_inner(first.unwrap(), tmp1, tmp2);
                        out.push_str(tmp2);
                        out.push_str("/.../");
                        normalize_object_path_inner(last.unwrap(), tmp1, tmp2);
                        out.push_str(tmp2);
                    } else {
                        normalize_object_path_inner(inner, tmp1, tmp2);
                        out.push_str(tmp2);
                    }
                } else {
                    normalize_object_path_inner(inner, tmp1, tmp2);
                    out.push_str(tmp2);
                }
                out.push('\'');
                i = q0 + 1 + er + 1;
                copy_from = i;
                continue;
            }
        }
        i = q0 + 1;
    }
    out.push_str(&s[copy_from..]);
}

/// `_HEX_LITERAL = r"\b0[xX][0-9a-fA-F]+\b"` -> `"<HEX>"`
fn sub_hex_literal(s: &str, out: &mut String) {
    out.clear();
    if memchr(b'0', s.as_bytes()).is_none() {
        out.push_str(s);
        return;
    }
    if s.is_ascii() {
        let b = s.as_bytes();
        let n = b.len();
        let mut i = 0usize;
        let mut copy_from = 0usize;
        while i + 2 < n {
            if b[i] == b'0'
                && (b[i + 1] == b'x' || b[i + 1] == b'X')
                && (i == 0 || !is_ascii_word_byte(b[i - 1]))
            {
                let mut j = i + 2;
                while j < n && b[j].is_ascii_hexdigit() {
                    j += 1;
                }
                if j > i + 2 && (j == n || !is_ascii_word_byte(b[j])) {
                    out.push_str(&s[copy_from..i]);
                    out.push_str("<HEX>");
                    i = j;
                    copy_from = j;
                    continue;
                }
            }
            i += 1;
        }
        out.push_str(&s[copy_from..]);
        return;
    }

    let chars: Vec<(usize, char)> = s.char_indices().collect();
    let n = chars.len();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i + 2 < n {
        if chars[i].1 == '0'
            && (chars[i + 1].1 == 'x' || chars[i + 1].1 == 'X')
            && (i == 0 || !is_py_word_char(chars[i - 1].1))
        {
            let mut j = i + 2;
            while j < n && chars[j].1.is_ascii_hexdigit() {
                j += 1;
            }
            if j > i + 2 && (j == n || !is_py_word_char(chars[j].1)) {
                out.push_str(&s[copy_from..chars[i].0]);
                out.push_str("<HEX>");
                i = j;
                copy_from = if j < n { chars[j].0 } else { s.len() };
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&s[copy_from..]);
}

#[inline]
fn match_float_unit_ascii(rest: &[u8]) -> usize {
    if rest.is_empty() {
        return 0;
    }
    match rest[0] {
        b's' => 1,
        b'V' => 1,
        b'p' | b'n' | b'u' if rest.len() >= 2 && rest[1] == b's' => 2,
        b'm' if rest.len() >= 2 && (rest[1] == b's' || rest[1] == b'V') => 2,
        b'M' | b'G' | b'k' if rest.len() >= 3 && rest[1] == b'H' && rest[2] == b'z' => 3,
        _ => 0,
    }
}

/// `_FLOAT_UNIT = r"(?<![A-Za-z0-9_])-?\d+\.\d+(?:[eE][+-]?\d+)?(?:[pnmu]?s|MHz|GHz|kHz|V|mV)?\b"` -> `"<NUM>"`
fn sub_float_unit(s: &str, out: &mut String) {
    out.clear();
    if memchr(b'.', s.as_bytes()).is_none() {
        out.push_str(s);
        return;
    }
    if s.is_ascii() {
        let b = s.as_bytes();
        let n = b.len();
        let mut i = 0usize;
        let mut copy_from = 0usize;
        while i < n {
            let c = b[i];
            if (c == b'-' || c.is_ascii_digit()) && (i == 0 || !is_ascii_word_byte(b[i - 1])) {
                let mut j = if c == b'-' { i + 1 } else { i };
                let d0 = j;
                while j < n && b[j].is_ascii_digit() {
                    j += 1;
                }
                if j > d0 && j < n && b[j] == b'.' {
                    j += 1;
                    let d1 = j;
                    while j < n && b[j].is_ascii_digit() {
                        j += 1;
                    }
                    if j > d1 {
                        // Optional exponent
                        if j < n && (b[j] == b'e' || b[j] == b'E') {
                            let mut epos = j + 1;
                            if epos < n && (b[epos] == b'+' || b[epos] == b'-') {
                                epos += 1;
                            }
                            let ed0 = epos;
                            while epos < n && b[epos].is_ascii_digit() {
                                epos += 1;
                            }
                            if epos > ed0 {
                                j = epos;
                            }
                        }
                        // Optional unit
                        let ulen = match_float_unit_ascii(&b[j..]);
                        let end = j + ulen;
                        if end == n || !is_ascii_word_byte(b[end]) {
                            out.push_str(&s[copy_from..i]);
                            out.push_str("<NUM>");
                            i = end;
                            copy_from = end;
                            continue;
                        }
                    }
                }
            }
            i += 1;
        }
        out.push_str(&s[copy_from..]);
        return;
    }

    let chars: Vec<(usize, char)> = s.char_indices().collect();
    let n = chars.len();
    let b = s.as_bytes();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i < n {
        let ch = chars[i].1;
        if (ch == '-' || ch.is_ascii_digit()) && (i == 0 || !is_ascii_word_char(chars[i - 1].1)) {
            let mut j = if ch == '-' { i + 1 } else { i };
            let d0 = j;
            while j < n && chars[j].1.is_ascii_digit() {
                j += 1;
            }
            if j > d0 && j < n && chars[j].1 == '.' {
                j += 1;
                let d1 = j;
                while j < n && chars[j].1.is_ascii_digit() {
                    j += 1;
                }
                if j > d1 {
                    if j < n && (chars[j].1 == 'e' || chars[j].1 == 'E') {
                        let mut epos = j + 1;
                        if epos < n && (chars[epos].1 == '+' || chars[epos].1 == '-') {
                            epos += 1;
                        }
                        let ed0 = epos;
                        while epos < n && chars[epos].1.is_ascii_digit() {
                            epos += 1;
                        }
                        if epos > ed0 {
                            j = epos;
                        }
                    }
                    let ulen = if j < n {
                        match_float_unit_ascii(&b[chars[j].0..])
                    } else {
                        0
                    };
                    // Every unit is pure ASCII (1..=3 chars == 1..=3 bytes)
                    let end = j + ulen;
                    if end == n || !is_py_word_char(chars[end].1) {
                        out.push_str(&s[copy_from..chars[i].0]);
                        out.push_str("<NUM>");
                        i = end;
                        copy_from = if end < n { chars[end].0 } else { s.len() };
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    out.push_str(&s[copy_from..]);
}

/// `_STANDALONE_NUM = r"(?<![A-Za-z0-9_])-?\d+(?![A-Za-z0-9_])"` -> `"<N>"`
fn sub_standalone_num(s: &str, out: &mut String) {
    out.clear();
    if s.is_ascii() {
        let b = s.as_bytes();
        let n = b.len();
        let mut i = 0usize;
        let mut copy_from = 0usize;
        while i < n {
            let c = b[i];
            if (c == b'-' || c.is_ascii_digit()) && (i == 0 || !is_ascii_word_byte(b[i - 1])) {
                let mut j = if c == b'-' { i + 1 } else { i };
                let d0 = j;
                while j < n && b[j].is_ascii_digit() {
                    j += 1;
                }
                if j > d0 && (j == n || !is_ascii_word_byte(b[j])) {
                    out.push_str(&s[copy_from..i]);
                    out.push_str("<N>");
                    i = j;
                    copy_from = j;
                    continue;
                }
            }
            i += 1;
        }
        out.push_str(&s[copy_from..]);
        return;
    }

    let chars: Vec<(usize, char)> = s.char_indices().collect();
    let n = chars.len();
    let mut i = 0usize;
    let mut copy_from = 0usize;
    while i < n {
        let ch = chars[i].1;
        if (ch == '-' || ch.is_ascii_digit()) && (i == 0 || !is_ascii_word_char(chars[i - 1].1)) {
            let mut j = if ch == '-' { i + 1 } else { i };
            let d0 = j;
            while j < n && chars[j].1.is_ascii_digit() {
                j += 1;
            }
            if j > d0 && (j == n || !is_ascii_word_char(chars[j].1)) {
                out.push_str(&s[copy_from..chars[i].0]);
                out.push_str("<N>");
                i = j;
                copy_from = if j < n { chars[j].0 } else { s.len() };
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&s[copy_from..]);
}

/// `_WHITESPACE.sub(" ", s).strip()[:max_chars]`
fn collapse_ws_and_truncate(s: &str, max_chars: usize, out: &mut String) {
    out.clear();
    if max_chars == 0 {
        return;
    }
    let mut in_ws = false;
    let mut emitted_chars = 0usize;
    let mut started = false;
    for ch in s.chars() {
        if is_py_ws_char(ch) {
            if started {
                in_ws = true;
            }
        } else {
            if in_ws {
                if emitted_chars >= max_chars {
                    break;
                }
                out.push(' ');
                emitted_chars += 1;
                in_ws = false;
            }
            if emitted_chars >= max_chars {
                break;
            }
            out.push(ch);
            emitted_chars += 1;
            started = true;
        }
    }
}

struct NormScratch {
    a: String,
    b: String,
    tmp1: String,
    tmp2: String,
    json_buf: Vec<u8>,
}

impl NormScratch {
    fn new() -> Self {
        Self {
            a: String::with_capacity(256),
            b: String::with_capacity(256),
            tmp1: String::with_capacity(128),
            tmp2: String::with_capacity(128),
            json_buf: Vec::with_capacity(512),
        }
    }

    fn normalize_message(&mut self, text: &str, max_chars: usize) -> String {
        if text.is_empty() {
            return String::new();
        }
        extract_first_4_lines(text, &mut self.a);
        if self.a.is_empty() {
            return String::new();
        }
        sub_quoted_obj(&self.a, &mut self.b, &mut self.tmp1, &mut self.tmp2);
        sub_index_bracket(&self.b, &mut self.a);
        sub_hex_literal(&self.a, &mut self.b);
        sub_float_unit(&self.b, &mut self.a);
        sub_trailing_digits(&self.a, &mut self.b);
        sub_standalone_num(&self.b, &mut self.a);
        collapse_ws_and_truncate(&self.a, max_chars, &mut self.b);
        self.b.clone()
    }
}

/// Batch-normalize EDA sanity records and compute exact/pattern SHA-256 signatures in Rayon parallel.
///
/// For each record `i`:
/// - If `objs[i]` is empty and `raws_for_obj[i]` is non-empty, extracts the first quoted object from `raws_for_obj[i]`.
/// - Computes `object_normalized`, `hierarchy_prefix` (depth=2), `template` (max_chars),
///   and optionally `exact_sig` and `pattern_sig` matching `common/sanity_precluster.py` bit-for-bit.
#[pyfunction]
#[pyo3(signature = (codes, modes, severities, objs, raws_for_obj, msgs, max_chars = 240, include_exact = true, include_pattern = true, num_threads = 0))]
pub fn normalize_and_sign_records_rs(
    py: Python<'_>,
    codes: Vec<String>,
    modes: Vec<String>,
    severities: Vec<String>,
    objs: Vec<String>,
    raws_for_obj: Vec<String>,
    msgs: Vec<String>,
    max_chars: usize,
    include_exact: bool,
    include_pattern: bool,
    num_threads: usize,
) -> PyResult<(
    Vec<String>,
    Vec<String>,
    Vec<String>,
    Vec<String>,
    Vec<String>,
    Vec<String>,
)> {
    let n = codes.len();
    if modes.len() != n
        || severities.len() != n
        || objs.len() != n
        || raws_for_obj.len() != n
        || msgs.len() != n
    {
        return Err(PyValueError::new_err(
            "Input arrays to normalize_and_sign_records_rs must have identical lengths.",
        ));
    }
    if n == 0 {
        return Ok((
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
        ));
    }

    let threads = if num_threads == 0 {
        std::thread::available_parallelism()
            .map(|p| p.get())
            .unwrap_or(4)
            .min(16)
    } else {
        num_threads.min(64)
    };

    let result = py.allow_threads(|| {
        let process_one = |i: usize, sc: &mut NormScratch| -> (String, String, String, String, String, String) {
            let obj = if !objs[i].is_empty() {
                objs[i].clone()
            } else if !raws_for_obj[i].is_empty() {
                find_first_quoted_obj(&raws_for_obj[i])
            } else {
                String::new()
            };
            normalize_object_path_inner(&obj, &mut sc.tmp1, &mut sc.tmp2);
            let obj_norm = sc.tmp2.clone();
            let prefix = hierarchy_prefix_from_norm(&obj_norm, 2);
            let template = sc.normalize_message(&msgs[i], max_chars);

            let exact_sig = if include_exact {
                let obj_or_tmpl = if obj.is_empty() {
                    template.as_str()
                } else {
                    obj.as_str()
                };
                digest_str_list(
                    &[codes[i].as_str(), modes[i].as_str(), obj_or_tmpl, template.as_str()],
                    &mut sc.json_buf,
                )
            } else {
                String::new()
            };

            let pattern_sig = if include_pattern {
                digest_str_list(
                    &[
                        codes[i].as_str(),
                        modes[i].as_str(),
                        severities[i].as_str(),
                        prefix.as_str(),
                        template.as_str(),
                    ],
                    &mut sc.json_buf,
                )
            } else {
                String::new()
            };

            (obj, obj_norm, prefix, template, exact_sig, pattern_sig)
        };

        let tuples: Vec<(String, String, String, String, String, String)> =
            if n >= 2048 && threads > 1 {
                if let Ok(pool) = build_pool(threads.min(8)) {
                    pool.install(|| {
                        (0..n)
                            .into_par_iter()
                            .map_init(NormScratch::new, |sc, i| process_one(i, sc))
                            .collect()
                    })
                } else {
                    let mut sc = NormScratch::new();
                    (0..n).map(|i| process_one(i, &mut sc)).collect()
                }
            } else {
                let mut sc = NormScratch::new();
                (0..n).map(|i| process_one(i, &mut sc)).collect()
            };

        let mut out_objs = Vec::with_capacity(n);
        let mut out_norms = Vec::with_capacity(n);
        let mut out_prefixes = Vec::with_capacity(n);
        let mut out_templates = Vec::with_capacity(n);
        let mut out_exacts = Vec::with_capacity(if include_exact { n } else { 0 });
        let mut out_patterns = Vec::with_capacity(if include_pattern { n } else { 0 });
        for (o, on, pr, tm, ex, pa) in tuples {
            out_objs.push(o);
            out_norms.push(on);
            out_prefixes.push(pr);
            out_templates.push(tm);
            if include_exact {
                out_exacts.push(ex);
            }
            if include_pattern {
                out_patterns.push(pa);
            }
        }
        (out_objs, out_norms, out_prefixes, out_templates, out_exacts, out_patterns)
    });

    Ok(result)
}

// ── Deterministic Sanity Record ID Derivation (Pre-hashed SHA-256 prefix) ────

fn build_record_id_prefix_hasher(exec_id: &str, unit_key: &str, fid: &str) -> Sha256 {
    let mut prefix = Vec::with_capacity(exec_id.len() + unit_key.len() + fid.len() + 16);
    prefix.push(b'[');
    push_py_json_str(&mut prefix, exec_id);
    prefix.push(b',');
    push_py_json_str(&mut prefix, unit_key);
    prefix.push(b',');
    push_py_json_str(&mut prefix, fid);
    prefix.push(b',');
    let mut h = Sha256::new();
    Digest::update(&mut h, &prefix);
    h
}

#[inline]
fn finish_record_id(base: &Sha256, idx: i64) -> String {
    let mut buf = [0u8; 24];
    let neg = idx < 0;
    let mut pos = buf.len();
    pos -= 1;
    buf[pos] = b']';
    if idx == 0 {
        pos -= 1;
        buf[pos] = b'0';
    } else {
        let mut mag: u64 = if neg {
            idx.unsigned_abs()
        } else {
            idx as u64
        };
        while mag > 0 {
            pos -= 1;
            buf[pos] = b'0' + (mag % 10) as u8;
            mag /= 10;
        }
        if neg {
            pos -= 1;
            buf[pos] = b'-';
        }
    }
    let mut h = base.clone();
    Digest::update(&mut h, &buf[pos..]);
    let d: [u8; 32] = h.finalize().into();
    sha256_hex_digest(d, "r-")
}

/// Derive `["r-" + sha256(canonical_json([exec_id, unit_key, fid, idx])) for idx in indices]`.
#[pyfunction]
#[pyo3(signature = (exec_id, unit_key, fid, indices, num_threads = 0))]
pub fn derive_sanity_record_ids_batch_rs(
    py: Python<'_>,
    exec_id: &str,
    unit_key: &str,
    fid: &str,
    indices: Vec<i64>,
    num_threads: usize,
) -> PyResult<Vec<String>> {
    if indices.is_empty() {
        return Ok(Vec::new());
    }
    let base = build_record_id_prefix_hasher(exec_id, unit_key, fid);
    let threads = if num_threads == 0 {
        std::thread::available_parallelism()
            .map(|p| p.get())
            .unwrap_or(4)
            .min(16)
    } else {
        num_threads.min(64)
    };
    let out = py.allow_threads(|| {
        if indices.len() >= 4096 && threads > 1 {
            if let Ok(pool) = build_pool(threads.min(8)) {
                return pool.install(|| {
                    indices
                        .par_iter()
                        .map(|&idx| finish_record_id(&base, idx))
                        .collect()
                });
            }
        }
        indices.iter().map(|&idx| finish_record_id(&base, idx)).collect()
    });
    Ok(out)
}

/// Derive `["r-" + sha256(canonical_json([exec_id, unit_key, fid, start_idx + i])) for i in 0..count]`.
#[pyfunction]
#[pyo3(signature = (exec_id, unit_key, fid, start_idx, count, num_threads = 0))]
pub fn derive_sanity_record_ids_range_rs(
    py: Python<'_>,
    exec_id: &str,
    unit_key: &str,
    fid: &str,
    start_idx: i64,
    count: usize,
    num_threads: usize,
) -> PyResult<Vec<String>> {
    if count == 0 {
        return Ok(Vec::new());
    }
    i64::try_from(count - 1)
        .ok()
        .and_then(|delta| start_idx.checked_add(delta))
        .ok_or_else(|| PyValueError::new_err("record_id range overflows i64"))?;
    let base = build_record_id_prefix_hasher(exec_id, unit_key, fid);
    let threads = if num_threads == 0 {
        std::thread::available_parallelism()
            .map(|p| p.get())
            .unwrap_or(4)
            .min(16)
    } else {
        num_threads.min(64)
    };
    let out = py.allow_threads(|| {
        if count >= 4096 && threads > 1 {
            if let Ok(pool) = build_pool(threads.min(8)) {
                return pool.install(|| {
                    (0..count)
                        .into_par_iter()
                        .map(|i| finish_record_id(&base, start_idx + i as i64))
                        .collect()
                });
            }
        }
        (0..count)
            .map(|i| finish_record_id(&base, start_idx + i as i64))
            .collect()
    });
    Ok(out)
}

// ── Line-aligned CDC Raw Chunk Splitter + Parallel SHA-256 / Zlib ────────────

/// Find all ready newline-aligned CDC chunks in `buf`, hash with SHA-256, and optionally
/// zlib-compress in Rayon parallel.
///
/// Exact match with `common/sanity_raw_sources.py:RawWriter._cdc_cut_point` & `_emit_prefix`.
/// Returns `(chunks, consumed_bytes, new_scan_pos)` where each chunk tuple is:
/// `(raw_sha256, raw_len, is_compressed, comp_sha256_opt, payload_bytes)`.
#[pyfunction]
#[pyo3(signature = (buf, scan_pos, min_chunk, chunk_bytes, cut_mask, compress_raw = false, flush_tail = false, num_threads = 0))]
pub fn cdc_split_and_pack_raw_rs(
    py: Python<'_>,
    buf: &[u8],
    scan_pos: usize,
    min_chunk: usize,
    chunk_bytes: usize,
    cut_mask: u32,
    compress_raw: bool,
    flush_tail: bool,
    num_threads: usize,
) -> PyResult<(Vec<(String, usize, bool, Option<String>, Py<PyBytes>)>, usize, usize)> {
    if chunk_bytes == 0 {
        return Err(PyValueError::new_err("chunk_bytes must be > 0"));
    }
    if min_chunk > chunk_bytes {
        return Err(PyValueError::new_err("min_chunk must be <= chunk_bytes"));
    }
    let threads = if num_threads == 0 {
        std::thread::available_parallelism()
            .map(|p| p.get())
            .unwrap_or(4)
            .min(16)
    } else {
        num_threads.min(64)
    };

    let (packed_raw, consumed, new_scan_pos) = py.allow_threads(|| -> Result<_, String> {
        let mut slices: Vec<(usize, usize)> = Vec::new();
        let mut cur_start = 0usize;
        let mut cur_scan_pos = scan_pos;
        let total_len = buf.len();

        while total_len - cur_start >= min_chunk {
            let avail = total_len - cur_start;
            let limit = avail.min(chunk_bytes);
            let mut pos = cur_scan_pos.max(min_chunk);
            let mut found_cut: Option<usize> = None;

            while pos < limit {
                match memchr(b'\n', &buf[cur_start + pos..cur_start + limit]) {
                    None => {
                        cur_scan_pos = limit;
                        break;
                    }
                    Some(rel) => {
                        let cut = pos + rel + 1;
                        let win_start = cut.saturating_sub(64);
                        let digest = blake2b_var::<4>(&buf[cur_start + win_start..cur_start + cut]);
                        if (u32::from_le_bytes(digest) & cut_mask) == 0 {
                            found_cut = Some(cut);
                            break;
                        }
                        pos = cut;
                        cur_scan_pos = cut;
                    }
                }
            }

            if let Some(cut) = found_cut {
                slices.push((cur_start, cur_start + cut));
                cur_start += cut;
                cur_scan_pos = 0;
                continue;
            }

            if avail >= chunk_bytes {
                let fb_lo = min_chunk.max(chunk_bytes.saturating_sub(16384));
                let cut = match memrchr(b'\n', &buf[cur_start + fb_lo..cur_start + chunk_bytes]) {
                    Some(rel) => fb_lo + rel + 1,
                    None => chunk_bytes,
                };
                slices.push((cur_start, cur_start + cut));
                cur_start += cut;
                cur_scan_pos = 0;
                continue;
            }
            break;
        }

        if flush_tail {
            while cur_start < total_len {
                let take = (total_len - cur_start).min(chunk_bytes);
                slices.push((cur_start, cur_start + take));
                cur_start += take;
                cur_scan_pos = 0;
            }
        }

        let pack_slice = |(s, e): (usize, usize)| -> Result<(String, usize, bool, Option<String>, Vec<u8>), String> {
            let raw = &buf[s..e];
            let sha = sha256_hex(raw);
            if compress_raw {
                let comp = zlib_compress(raw, 6)?;
                if comp.len() < raw.len() {
                    let comp_sha = sha256_hex(&comp);
                    return Ok((sha, raw.len(), true, Some(comp_sha), comp));
                }
            }
            Ok((sha, raw.len(), false, None, raw.to_vec()))
        };

        let use_par = threads > 1 && ((compress_raw && slices.len() >= 2) || slices.len() >= 4);
        let packed: Vec<(String, usize, bool, Option<String>, Vec<u8>)> = if use_par {
            if let Ok(pool) = build_pool(threads.min(8)) {
                pool.install(|| {
                    slices
                        .par_iter()
                        .copied()
                        .map(pack_slice)
                        .collect::<Result<Vec<_>, _>>()
                })?
            } else {
                slices
                    .iter()
                    .copied()
                    .map(pack_slice)
                    .collect::<Result<Vec<_>, _>>()?
            }
        } else {
            slices
                .iter()
                .copied()
                .map(pack_slice)
                .collect::<Result<Vec<_>, _>>()?
        };

        Ok((packed, cur_start, cur_scan_pos))
    })
    .map_err(PyValueError::new_err)?;

    let mut out = Vec::with_capacity(packed_raw.len());
    for (sha, raw_len, is_comp, comp_sha, bytes_vec) in packed_raw {
        let py_b = PyBytes::new(py, &bytes_vec).unbind();
        out.push((sha, raw_len, is_comp, comp_sha, py_b));
    }
    Ok((out, consumed, new_scan_pos))
}

// ── Preserved Snippet Best Anchor Window Scanner ─────────────────────────────

fn find_best_anchor_window_owned(
    mut text: String,
    finders: &[(&[u8], memmem::Finder<'_>)],
    context_lines: usize,
) -> Option<(usize, usize, usize, usize, usize)> {
    if text.is_empty() || finders.is_empty() {
        return None;
    }

    if text.is_ascii() {
        text.make_ascii_lowercase();
        let low_bytes = text.as_bytes();
        find_best_anchor_window_on_lowered(true, &text, low_bytes, finders, context_lines)
    } else {
        let owned_lower = text.to_lowercase();
        let low_bytes = owned_lower.as_bytes();
        find_best_anchor_window_on_lowered(false, &text, low_bytes, finders, context_lines)
    }
}

fn find_best_anchor_window_compiled(
    text: &str,
    finders: &[(&[u8], memmem::Finder<'_>)],
    context_lines: usize,
) -> Option<(usize, usize, usize, usize, usize)> {
    if text.is_empty() || finders.is_empty() {
        return None;
    }
    let is_ascii = text.is_ascii();
    let owned_lower = if is_ascii {
        text.to_ascii_lowercase()
    } else {
        text.to_lowercase()
    };
    let low_bytes = owned_lower.as_bytes();
    find_best_anchor_window_on_lowered(is_ascii, text, low_bytes, finders, context_lines)
}

fn find_best_anchor_window_on_lowered(
    is_ascii: bool,
    orig_text: &str,
    low_bytes: &[u8],
    finders: &[(&[u8], memmem::Finder<'_>)],
    context_lines: usize,
) -> Option<(usize, usize, usize, usize, usize)> {

    // Filter to matched tokens (preserving ranked_lowers order)
    let mut matched_idx: Vec<usize> = Vec::new();
    for (idx, (_, finder)) in finders.iter().enumerate() {
        if finder.find(low_bytes).is_some() {
            matched_idx.push(idx);
        }
    }
    if matched_idx.is_empty() {
        return None;
    }

    let mut best_score = 0usize;
    let mut best_ls: Option<usize> = None;
    let mut best_le: usize = 0;
    let mut seen_ls: Vec<usize> = Vec::with_capacity(16);

    'outer: for &ti in &matched_idx {
        let (needle, ref finder) = finders[ti];
        let mut search_from = 0usize;
        let mut per_tok = 0usize;
        while seen_ls.len() < 16 && per_tok < 4 && search_from <= low_bytes.len() {
            let Some(rel) = finder.find(&low_bytes[search_from..]) else {
                break;
            };
            let pos = search_from + rel;
            let ls = match memrchr(b'\n', &low_bytes[..pos]) {
                Some(nl) => nl + 1,
                None => 0,
            };
            let after_tok = (pos + needle.len()).min(low_bytes.len());
            let le = match memchr(b'\n', &low_bytes[after_tok..]) {
                Some(nl) => after_tok + nl,
                None => low_bytes.len(),
            };
            if !seen_ls.contains(&ls) {
                seen_ls.push(ls);
                let line_low = &low_bytes[ls..le];
                let mut hits = 0usize;
                for &mj in &matched_idx {
                    if finders[mj].1.find(line_low).is_some() {
                        hits += 1;
                    }
                }
                if hits > best_score {
                    best_score = hits;
                    best_ls = Some(ls);
                    best_le = le;
                }
            }
            per_tok += 1;
            if le + 1 > low_bytes.len() {
                break;
            }
            search_from = le + 1;
        }
        if seen_ls.len() >= 16 {
            break 'outer;
        }
    }

    let best_ls = best_ls?;
    if best_score == 0 {
        return None;
    }

    // Count newlines in low_bytes[..best_ls] (to_lowercase never inserts or removes '\n')
    let center_idx = memchr::memchr_iter(b'\n', &low_bytes[..best_ls]).count();
    let orig_bytes = orig_text.as_bytes();
    let (orig_ls, orig_le) = if is_ascii {
        (best_ls, best_le)
    } else {
        let mut ls = 0usize;
        for _ in 0..center_idx {
            match memchr(b'\n', &orig_bytes[ls..]) {
                Some(rel) => ls += rel + 1,
                None => {
                    ls = orig_bytes.len();
                    break;
                }
            }
        }
        let le = match memchr(b'\n', &orig_bytes[ls..]) {
            Some(rel) => ls + rel,
            None => orig_bytes.len(),
        };
        (ls, le)
    };
    let mut win_lo = orig_ls;
    let mut lo_idx = center_idx;
    for _ in 0..context_lines {
        if win_lo == 0 {
            break;
        }
        win_lo = match memrchr(b'\n', &orig_bytes[..win_lo - 1]) {
            Some(nl) => nl + 1,
            None => 0,
        };
        lo_idx -= 1;
    }
    let mut win_hi = orig_le;
    let mut hi_idx = center_idx;
    let tlen = orig_bytes.len();
    for _ in 0..context_lines {
        if win_hi + 1 >= tlen {
            break;
        }
        win_hi = match memchr(b'\n', &orig_bytes[win_hi + 1..]) {
            Some(rel) => win_hi + 1 + rel,
            None => tlen,
        };
        hi_idx += 1;
    }

    if is_ascii {
        Some((best_score, win_lo, win_hi, lo_idx, hi_idx))
    } else {
        // Convert UTF-8 byte offsets in original `orig_text` to Python Unicode char offsets.
        let win_lo_ch = orig_text[..win_lo].chars().count();
        let win_hi_ch = win_lo_ch + orig_text[win_lo..win_hi].chars().count();
        Some((best_score, win_lo_ch, win_hi_ch, lo_idx, hi_idx))
    }
}

/// Single-segment best anchor window matching `common/sanity_preserved_snippets.py:best_anchor_window`.
#[pyfunction]
#[pyo3(signature = (text, ranked_lowers, context_lines = 3))]
pub fn best_anchor_window_rs(
    py: Python<'_>,
    text: &str,
    ranked_lowers: Vec<String>,
    context_lines: usize,
) -> Option<(usize, usize, usize, usize, usize)> {
    if text.is_empty() || ranked_lowers.is_empty() {
        return None;
    }
    py.allow_threads(|| {
        let finders: Vec<(&[u8], memmem::Finder<'_>)> = ranked_lowers
            .iter()
            .map(|s| (s.as_bytes(), memmem::Finder::new(s.as_bytes())))
            .collect();
        find_best_anchor_window_compiled(text, &finders, context_lines)
    })
}

/// Batch Rayon-parallel anchor window scanner over all preserved-text segments.
#[pyfunction]
#[pyo3(signature = (texts, ranked_lowers, context_lines = 3, num_threads = 0))]
pub fn best_anchor_windows_batch_rs(
    py: Python<'_>,
    texts: Vec<String>,
    ranked_lowers: Vec<String>,
    context_lines: usize,
    num_threads: usize,
) -> Vec<Option<(usize, usize, usize, usize, usize)>> {
    if texts.is_empty() || ranked_lowers.is_empty() {
        return vec![None; texts.len()];
    }
    let threads = if num_threads == 0 {
        std::thread::available_parallelism()
            .map(|p| p.get())
            .unwrap_or(4)
            .min(16)
    } else {
        num_threads.min(64)
    };
    py.allow_threads(|| {
        let finders: Vec<(&[u8], memmem::Finder<'_>)> = ranked_lowers
            .iter()
            .map(|s| (s.as_bytes(), memmem::Finder::new(s.as_bytes())))
            .collect();
        let total_bytes: usize = texts.iter().map(|t| t.len()).sum();
        if texts.len() >= 4 && total_bytes >= 4 * 1024 * 1024 && threads > 1 {
            if let Ok(pool) = build_pool(threads.min(8)) {
                return pool.install(|| {
                    texts
                        .into_par_iter()
                        .map(|t| find_best_anchor_window_owned(t, &finders, context_lines))
                        .collect()
                });
            }
        }
        texts
            .into_iter()
            .map(|t| find_best_anchor_window_owned(t, &finders, context_lines))
            .collect()
    })
}
