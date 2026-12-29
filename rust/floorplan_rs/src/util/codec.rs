use flate2::read::MultiGzDecoder;
use flate2::write::{GzEncoder, ZlibEncoder};
use flate2::{Compression, GzBuilder};
use std::fs::File;
use std::io::{BufReader, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};

#[inline]
pub fn zlib_compress(data: &[u8], level: u32) -> Result<Vec<u8>, String> {
    if level > 9 {
        return Err(format!("Invalid zlib compression level {level} (expected 0..=9)."));
    }
    let mut enc = ZlibEncoder::new(Vec::with_capacity(data.len() / 2 + 64), Compression::new(level));
    enc.write_all(data).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

#[inline]
pub fn gzip_compress_deterministic(data: &[u8], level: u32) -> Result<Vec<u8>, String> {
    if level > 9 {
        return Err(format!("Invalid gzip compression level {level} (expected 0..=9)."));
    }
    let mut enc: GzEncoder<Vec<u8>> = GzBuilder::new()
        .mtime(0)
        .write(Vec::with_capacity(data.len() / 2 + 64), Compression::new(level));
    enc.write_all(data).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

#[inline]
pub fn zlib_decompress_bounded_strict(comp: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut dec = flate2::Decompress::new(true);
    let mut out = Vec::with_capacity((comp.len().saturating_mul(3)).min(max_bytes));
    let mut tmp = [0u8; 65536];
    let mut in_pos = 0usize;
    loop {
        let before_in = dec.total_in();
        let before_out = dec.total_out();
        let status = dec
            .decompress(&comp[in_pos..], &mut tmp, flate2::FlushDecompress::None)
            .map_err(|e| format!("Corrupt zlib stream: {e}"))?;
        let consumed = (dec.total_in() - before_in) as usize;
        let produced = (dec.total_out() - before_out) as usize;
        in_pos += consumed;
        if produced > 0 {
            if out.len().saturating_add(produced) > max_bytes {
                return Err("Decompressed zlib stream exceeds size limit.".to_string());
            }
            out.extend_from_slice(&tmp[..produced]);
        }
        match status {
            flate2::Status::StreamEnd => {
                if in_pos != comp.len() {
                    return Err("Trailing bytes after zlib stream.".to_string());
                }
                return Ok(out);
            }
            flate2::Status::Ok => {
                if consumed == 0 && produced == 0 {
                    return Err("Truncated zlib stream.".to_string());
                }
            }
            flate2::Status::BufError => {
                if in_pos >= comp.len() && produced == 0 {
                    return Err("Truncated zlib stream.".to_string());
                }
            }
        }
    }
}

#[inline]
pub fn gzip_decompress_bounded_strict(comp: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut cur = std::io::Cursor::new(comp);
    let mut dec = MultiGzDecoder::new(&mut cur);
    let mut out = Vec::with_capacity((comp.len().saturating_mul(3)).min(max_bytes));
    let mut buf = [0u8; 65536];
    loop {
        let n = dec
            .read(&mut buf)
            .map_err(|e| format!("Corrupt gzip stream: {e}"))?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > max_bytes {
            return Err("Decompressed gzip stream exceeds size limit.".to_string());
        }
        out.extend_from_slice(&buf[..n]);
    }
    let pos = cur.position() as usize;
    if pos != comp.len() {
        return Err("Trailing bytes after gzip stream.".to_string());
    }
    Ok(out)
}

#[inline]
pub fn xz_compress(data: &[u8], preset: u32, dict_size: u32) -> Result<Vec<u8>, String> {
    if preset > 9 {
        return Err(format!("Invalid XZ preset {preset} (expected 0..=9)."));
    }
    let mut opts = lzma_rust2::XzOptions::with_preset(preset);
    if dict_size > 0 {
        opts.lzma_options.dict_size = dict_size.clamp(4096, 64 * 1024 * 1024);
    }
    let mut enc = lzma_rust2::XzWriter::new(Vec::with_capacity(data.len() / 3 + 128), opts)
        .map_err(|e| format!("XZ encoder init failed: {e}"))?;
    enc.write_all(data)
        .map_err(|e| format!("XZ write failed: {e}"))?;
    enc.finish().map_err(|e| format!("XZ finish failed: {e}"))
}

#[inline]
pub fn xz_decompress_bounded(comp: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    if comp.is_empty() {
        return Err("Empty XZ stream.".to_string());
    }
    let cur = std::io::Cursor::new(comp);
    // Cap LZMA2 decoder dictionary memory at 256 MiB before allocating
    let mut dec = lzma_rust2::XzReader::new_mem_limit(cur, false, 256 * 1024);
    let mut out = Vec::with_capacity((comp.len().saturating_mul(4)).min(max_bytes));
    let mut buf = [0u8; 65536];
    loop {
        let n = dec
            .read(&mut buf)
            .map_err(|e| format!("Corrupt XZ stream: {e}"))?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > max_bytes {
            return Err("Decompressed XZ stream exceeds size limit.".to_string());
        }
        out.extend_from_slice(&buf[..n]);
    }
    let pos = dec.into_inner().position() as usize;
    if pos != comp.len() {
        return Err("Trailing bytes after XZ stream.".to_string());
    }
    Ok(out)
}

pub fn maybe_gunzip_bytes(data: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    if data.len() >= 2 && data[0] == 0x1F && data[1] == 0x8B {
        let mut dec = MultiGzDecoder::new(data);
        let mut out = Vec::with_capacity((data.len() * 3).min(max_bytes));
        let mut buf = [0u8; 65536];
        loop {
            let n = dec.read(&mut buf).map_err(|e| format!("gzip decode error: {e}"))?;
            if n == 0 {
                break;
            }
            if out.len() + n > max_bytes {
                return Err("Decompressed payload exceeds size limit.".to_string());
            }
            out.extend_from_slice(&buf[..n]);
        }
        Ok(out)
    } else {
        if data.len() > max_bytes {
            return Err("Input payload exceeds size limit.".to_string());
        }
        Ok(data.to_vec())
    }
}

/// Open a buffered byte reader for `path` (plain or `.gz`), preferring external `pigz -dc` / `gzip -dc`
/// for `.gz` throughput and falling back to pure-Rust `MultiGzDecoder`.
/// Caller MUST drop the returned `Box<dyn Read>` before waiting/killing the optional `Child`.
pub fn open_maybe_gz_reader(
    path: &Path,
    buf_cap: usize,
) -> Result<(Box<dyn Read>, Option<std::process::Child>), String> {
    let is_gz = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase().ends_with(".gz"))
        .unwrap_or(false);
    if !is_gz {
        let f = File::open(path).map_err(|e| format!("failed to open {}: {e}", path.display()))?;
        return Ok((Box::new(BufReader::with_capacity(buf_cap, f)), None));
    }
    for bin in &["pigz", "gzip"] {
        if let Ok(mut ch) = Command::new(bin)
            .arg("-dc")
            .arg(path)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            if let Some(stdout) = ch.stdout.take() {
                return Ok((
                    Box::new(BufReader::with_capacity(buf_cap, stdout)),
                    Some(ch),
                ));
            }
            let _ = ch.kill();
            let _ = ch.wait();
        }
    }
    let f = File::open(path).map_err(|e| format!("failed to open {}: {e}", path.display()))?;
    let reader = BufReader::with_capacity(
        1024 * 1024,
        MultiGzDecoder::new(BufReader::with_capacity(1024 * 1024, f)),
    );
    Ok((Box::new(reader), None))
}

pub fn read_file_bytes_maybe_gz(path: &Path) -> Result<Vec<u8>, String> {
    let is_gz = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase().ends_with(".gz"))
        .unwrap_or(false);
    if !is_gz {
        return std::fs::read(path).map_err(|e| format!("failed to read {}: {e}", path.display()));
    }
    for bin in &["pigz", "gzip"] {
        if let Ok(mut child) = Command::new(bin)
            .arg("-dc")
            .arg(path)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            let mut out = Vec::new();
            if let Some(mut stdout) = child.stdout.take() {
                if stdout.read_to_end(&mut out).is_ok() {
                    if let Ok(status) = child.wait() {
                        if status.success() {
                            return Ok(out);
                        }
                    }
                }
            }
            let _ = child.wait();
        }
    }
    let f = File::open(path).map_err(|e| format!("failed to open {}: {e}", path.display()))?;
    let mut dec = MultiGzDecoder::new(BufReader::with_capacity(1024 * 1024, f));
    let mut out = Vec::new();
    dec.read_to_end(&mut out)
        .map_err(|e| format!("gzip read failed for {}: {e}", path.display()))?;
    Ok(out)
}

#[inline]
pub fn pack_dafp_frame(magic: &[u8; 8], fmt_ver: u16, art_type: u16, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(16 + body.len());
    out.extend_from_slice(magic);
    out.extend_from_slice(&fmt_ver.to_le_bytes());
    out.extend_from_slice(&art_type.to_le_bytes());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(body);
    out
}

#[inline]
pub fn zz_enc(v: i64) -> u64 {
    ((v << 1) ^ (v >> 63)) as u64
}

#[inline]
pub fn zz_dec(z: u64) -> i64 {
    ((z >> 1) as i64) ^ (-((z & 1) as i64))
}

#[inline]
pub fn push_uvarint(out: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        out.push(((v & 0x7F) as u8) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

#[inline]
pub fn push_svarint(out: &mut Vec<u8>, v: i64) {
    push_uvarint(out, zz_enc(v));
}

#[inline]
pub fn push_bytes_prefixed(out: &mut Vec<u8>, data: &[u8]) {
    push_uvarint(out, data.len() as u64);
    out.extend_from_slice(data);
}

#[inline]
pub fn read_uvarint(data: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut val = 0u64;
    let mut shift = 0u32;
    let len = data.len();
    loop {
        if *pos >= len {
            return Err("Truncated varint".to_string());
        }
        let b = data[*pos];
        *pos += 1;
        if shift == 63 && b > 1 {
            return Err("Corrupt varint".to_string());
        }
        val |= ((b & 0x7F) as u64) << shift;
        if (b & 0x80) == 0 {
            return Ok(val);
        }
        shift += 7;
        if shift > 63 {
            return Err("Corrupt varint".to_string());
        }
    }
}

#[inline]
pub fn read_svarint(data: &[u8], pos: &mut usize) -> Result<i64, String> {
    Ok(zz_dec(read_uvarint(data, pos)?))
}

#[inline]
pub fn skip_uvarints(data: &[u8], pos: &mut usize, mut count: usize) -> Result<(), String> {
    if count == 0 {
        return Ok(());
    }
    let len = data.len();
    let mut p = *pos;
    while count > 0 {
        if p >= len {
            return Err("Truncated varint skip".to_string());
        }
        let b = data[p];
        p += 1;
        if b < 0x80 {
            count -= 1;
        }
    }
    *pos = p;
    Ok(())
}

#[inline]
pub fn read_bytes_prefixed<'a>(data: &'a [u8], pos: &mut usize) -> Result<&'a [u8], String> {
    let len_u64 = read_uvarint(data, pos)?;
    let len = usize::try_from(len_u64).map_err(|_| "Truncated byte slice".to_string())?;
    if len > data.len().saturating_sub(*pos) {
        return Err("Truncated byte slice".to_string());
    }
    let end = *pos + len;
    let sl = &data[*pos..end];
    *pos = end;
    Ok(sl)
}

#[inline]
pub fn read_str_prefixed<'a>(data: &'a [u8], pos: &mut usize) -> Result<&'a str, String> {
    let b = read_bytes_prefixed(data, pos)?;
    std::str::from_utf8(b).map_err(|_| "Invalid UTF-8 string".to_string())
}

pub fn encode_str_table(out: &mut Vec<u8>, items: &[String]) {
    push_uvarint(out, items.len() as u64);
    if items.is_empty() {
        return;
    }
    for s in items {
        push_uvarint(out, s.len() as u64);
    }
    for s in items {
        out.extend_from_slice(s.as_bytes());
    }
}

pub fn decode_str_table(data: &[u8], pos: &mut usize) -> Result<Vec<String>, String> {
    let cnt = usize::try_from(read_uvarint(data, pos)?)
        .map_err(|_| "Corrupt string table count.".to_string())?;
    if cnt == 0 {
        return Ok(Vec::new());
    }
    if cnt > data.len().saturating_sub(*pos) {
        return Err("Corrupt string table count.".to_string());
    }
    let mut lens = Vec::with_capacity(cnt);
    for _ in 0..cnt {
        lens.push(
            usize::try_from(read_uvarint(data, pos)?)
                .map_err(|_| "Truncated string table.".to_string())?,
        );
    }
    let mut out = Vec::with_capacity(cnt);
    for l in lens {
        if l > data.len().saturating_sub(*pos) {
            return Err("Truncated string table.".to_string());
        }
        let s = String::from_utf8_lossy(&data[*pos..*pos + l]).into_owned();
        *pos += l;
        out.push(s);
    }
    Ok(out)
}

/// String table layout for DAFPNETL v2: uvarint(count), then [uvarint(len), utf8_bytes]...
pub fn encode_str_table_interleaved(out: &mut Vec<u8>, items: &[String]) {
    push_uvarint(out, items.len() as u64);
    for s in items {
        let b = s.as_bytes();
        push_uvarint(out, b.len() as u64);
        out.extend_from_slice(b);
    }
}

pub fn decode_str_table_interleaved(
    data: &[u8],
    pos: &mut usize,
    max_count: usize,
) -> Result<Vec<String>, String> {
    let cnt = usize::try_from(read_uvarint(data, pos)?)
        .map_err(|_| "String table count overflow.".to_string())?;
    if cnt > max_count || cnt > data.len().saturating_sub(*pos) {
        return Err("Corrupt string table count.".to_string());
    }
    let mut out = Vec::with_capacity(cnt);
    for _ in 0..cnt {
        let l = usize::try_from(read_uvarint(data, pos)?)
            .map_err(|_| "Truncated string table.".to_string())?;
        if l > data.len().saturating_sub(*pos) {
            return Err("Truncated string table.".to_string());
        }
        let s = std::str::from_utf8(&data[*pos..*pos + l])
            .map_err(|e| format!("Invalid UTF-8 in string table: {e}"))?
            .to_owned();
        *pos += l;
        out.push(s);
    }
    Ok(out)
}

/// Front-coded string stream (uvarint lcp, uvarint slen, suffix bytes) for DAFPNETL / DATIM1 / DAAP1.
pub fn encode_front_coded_uvar(out: &mut Vec<u8>, items: &[&[u8]]) {
    let mut prev: &[u8] = &[];
    for &cur in items {
        let lim = prev.len().min(cur.len());
        let mut p = 0usize;
        while p < lim && prev[p] == cur[p] {
            p += 1;
        }
        let suf = &cur[p..];
        push_uvarint(out, p as u64);
        push_uvarint(out, suf.len() as u64);
        out.extend_from_slice(suf);
        prev = cur;
    }
}

pub fn decode_front_coded_uvar(data: &[u8], count: usize) -> Result<Vec<String>, String> {
    if count > data.len() / 2 {
        return Err("Corrupt front-coded string column".to_string());
    }
    let mut out = Vec::with_capacity(count);
    let mut pos = 0usize;
    let mut prev: Vec<u8> = Vec::with_capacity(128);
    for _ in 0..count {
        let lcp = usize::try_from(read_uvarint(data, &mut pos)?)
            .map_err(|_| "Corrupt front-coded string column".to_string())?;
        let slen = usize::try_from(read_uvarint(data, &mut pos)?)
            .map_err(|_| "Corrupt front-coded string column".to_string())?;
        if lcp > prev.len() || slen > data.len().saturating_sub(pos) {
            return Err("Corrupt front-coded string column".to_string());
        }
        prev.truncate(lcp);
        prev.extend_from_slice(&data[pos..pos + slen]);
        pos += slen;
        let s = std::str::from_utf8(&prev)
            .map_err(|_| "Invalid UTF-8 in front-coded string column".to_string())?
            .to_owned();
        out.push(s);
    }
    if pos != data.len() {
        return Err("Trailing bytes in front-coded string column".to_string());
    }
    Ok(out)
}
