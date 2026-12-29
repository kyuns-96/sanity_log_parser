use memchr::memmem;

use super::{
    CTS_ROLE_BUF, CTS_ROLE_DIV, CTS_ROLE_ICG, CTS_ROLE_INV, CTS_ROLE_LOGIC, CTS_ROLE_MUX,
    CTS_ROLE_ROOT,
};

#[inline]
pub(super) fn norm_inst_key(name: &str) -> String {
    let cleaned = if name.contains('\\') {
        name.replace('\\', "")
    } else {
        name.to_string()
    };
    cleaned.trim().trim_start_matches('/').to_string()
}

#[inline]
pub(super) fn is_placeholder_pin(s: &str) -> bool {
    let u = s.trim().to_ascii_uppercase();
    matches!(u.as_str(), "" | "-" | "NA" | "N/A" | "NONE" | "NULL")
}

#[inline]
pub(super) fn clean_opt_token(s: &str) -> String {
    let t = s.trim();
    if is_placeholder_pin(t) {
        String::new()
    } else {
        t.to_string()
    }
}

#[inline]
pub(super) fn parse_bool_str(s: &str) -> bool {
    matches!(
        s.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "y"
    )
}

#[inline]
pub(super) fn parse_opt_f64(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() || t == "-" || t == "NA" {
        return None;
    }
    t.parse::<f64>().ok().filter(|v| v.is_finite())
}

#[inline]
pub(super) fn role_name_to_id(role: &str) -> u8 {
    match role.to_ascii_lowercase().as_str() {
        "root" => CTS_ROLE_ROOT,
        "buf" | "buffer" => CTS_ROLE_BUF,
        "inv" | "inverter" => CTS_ROLE_INV,
        "icg" | "clock_gate" | "cg" => CTS_ROLE_ICG,
        "mux" => CTS_ROLE_MUX,
        "div" | "divider" => CTS_ROLE_DIV,
        "logic" => CTS_ROLE_LOGIC,
        _ => CTS_ROLE_BUF,
    }
}

#[inline]
pub(super) fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

pub(super) fn is_scan_clock_leaf(leaf: &str) -> bool {
    // (?:^|[_/-])(?:scan|test|dft|atpg|bist|mbist|jtag|tck|occ|edt|ate)(?:$|[_/-]|\d|clk|clock|mode)
    let low = leaf.to_ascii_lowercase();
    let b = low.as_bytes();
    let kws: &[&[u8]] = &[
        b"mbist", b"scan", b"test", b"atpg", b"bist", b"jtag", b"dft", b"tck", b"occ", b"edt",
        b"ate",
    ];
    for &kw in kws {
        let mut pos = 0usize;
        while let Some(rel) = memmem::find(&b[pos..], kw) {
            let idx = pos + rel;
            let pre_ok = idx == 0 || matches!(b[idx - 1], b'_' | b'/' | b'-');
            let end = idx + kw.len();
            let post_ok = end == b.len()
                || matches!(b[end], b'_' | b'/' | b'-')
                || b[end].is_ascii_digit()
                || b[end..].starts_with(b"clk")
                || b[end..].starts_with(b"clock")
                || b[end..].starts_with(b"mode");
            if pre_ok && post_ok {
                return true;
            }
            pos = idx + 1;
        }
    }
    false
}

pub(super) fn is_macro_clk_pin(pin: &str) -> bool {
    // ^(?:[ABRW]?CLK\w*|CLK\w*|CK[0-9A-Z_]*|CP[0-9A-Z_]*|GCLK\w*|MECLK\w*|MCLK\w*)$
    let up = pin.to_ascii_uppercase();
    let b = up.as_bytes();
    if b.is_empty() || !b.iter().all(|&c| is_word_byte(c)) {
        return false;
    }
    if b.starts_with(b"CLK")
        || b.starts_with(b"GCLK")
        || b.starts_with(b"MECLK")
        || b.starts_with(b"MCLK")
        || b.starts_with(b"CK")
        || b.starts_with(b"CP")
    {
        return true;
    }
    b.len() >= 4
        && matches!(b[0], b'A' | b'B' | b'R' | b'W')
        && &b[1..4] == b"CLK"
}

fn is_clk_icg_master(master: &str) -> bool {
    // (?:icg|clkgate|cglp|cg_|_cg\b|latch_?cg|cklnqd|cklh|ckg|clkg|lcb)
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    if memmem::find(b, b"icg").is_some()
        || memmem::find(b, b"clkgate").is_some()
        || memmem::find(b, b"cglp").is_some()
        || memmem::find(b, b"cg_").is_some()
        || memmem::find(b, b"latchcg").is_some()
        || memmem::find(b, b"latch_cg").is_some()
        || memmem::find(b, b"cklnqd").is_some()
        || memmem::find(b, b"cklh").is_some()
        || memmem::find(b, b"ckg").is_some()
        || memmem::find(b, b"clkg").is_some()
        || memmem::find(b, b"lcb").is_some()
    {
        return true;
    }
    let mut pos = 0usize;
    while let Some(rel) = memmem::find(&b[pos..], b"_cg") {
        let end = pos + rel + 3;
        if end == b.len() || !is_word_byte(b[end]) {
            return true;
        }
        pos = pos + rel + 1;
    }
    false
}

fn is_clk_inv_master(master: &str) -> bool {
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"clkinv").is_some()
        || memmem::find(b, b"ckinv").is_some()
        || memmem::find(b, b"cki_").is_some()
        || memmem::find(b, b"invc").is_some()
        || memmem::find(b, b"clk_inv").is_some()
}

fn is_clk_mux_master(master: &str) -> bool {
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"clkmux").is_some()
        || memmem::find(b, b"ckmux").is_some()
        || memmem::find(b, b"muxc").is_some()
        || memmem::find(b, b"clk_mux").is_some()
}

fn is_clk_div_master(master: &str) -> bool {
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"clkdiv").is_some()
        || memmem::find(b, b"ckdiv").is_some()
        || memmem::find(b, b"divc").is_some()
        || memmem::find(b, b"clk_div").is_some()
}

fn is_clk_buf_master(master: &str) -> bool {
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"clkbuf").is_some()
        || memmem::find(b, b"ckbuf").is_some()
        || memmem::find(b, b"ckb_").is_some()
        || memmem::find(b, b"bufc").is_some()
        || memmem::find(b, b"clk_buf").is_some()
        || memmem::find(b, b"cts_buf").is_some()
        || memmem::find(b, b"cts_inv").is_some()
        || memmem::find(b, b"ckbd").is_some()
        || memmem::find(b, b"cknd").is_some()
}

pub(super) fn is_latch_master(master: &str) -> bool {
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"latch").is_some()
        || memmem::find(b, b"dlh").is_some()
        || memmem::find(b, b"dll").is_some()
}

pub(super) fn is_clk_cell_master(master: &str) -> bool {
    is_clk_icg_master(master)
        || is_clk_buf_master(master)
        || is_clk_inv_master(master)
        || is_clk_mux_master(master)
        || is_clk_div_master(master)
}

pub(super) fn is_divider_ff_master(master: &str) -> bool {
    if is_clk_cell_master(master) {
        return false;
    }
    let low = master.to_ascii_lowercase();
    let b = low.as_bytes();
    memmem::find(b, b"dff").is_some()
        || memmem::find(b, b"sdff").is_some()
        || memmem::find(b, b"ff_").is_some()
        || memmem::find(b, b"flop").is_some()
        || memmem::find(b, b"dfq").is_some()
        || memmem::find(b, b"sdfq").is_some()
        || memmem::find(b, b"msff").is_some()
}

pub(super) fn infer_role_from_master(master: &str) -> &'static str {
    if is_clk_icg_master(master) || is_latch_master(master) {
        return "icg";
    }
    if is_clk_mux_master(master) {
        return "mux";
    }
    if is_clk_div_master(master) {
        return "div";
    }
    if is_clk_inv_master(master) {
        return "inv";
    }
    if is_clk_buf_master(master) {
        return "buf";
    }
    "logic"
}

pub(super) fn is_pll_macro(drv_name: &str, drv_master: &str) -> bool {
    let comb = format!("{drv_name} {drv_master}").to_ascii_lowercase();
    let b = comb.as_bytes();
    memmem::find(b, b"pll").is_some()
        || memmem::find(b, b"dll").is_some()
        || memmem::find(b, b"cmu").is_some()
        || memmem::find(b, b"clkgen").is_some()
        || memmem::find(b, b"osc").is_some()
}
