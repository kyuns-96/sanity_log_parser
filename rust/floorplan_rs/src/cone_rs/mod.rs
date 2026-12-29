//! High-throughput GIL-free Rust Schematic Cone Slicer, Common Root-Cause Finder,
//! Constant/Clock Propagation, Buffer Chain Collapsing, and Net Endpoint Lister.

mod const_eval;
mod endpoints;
mod extract;
mod resolve;
mod root_cause;

pub use endpoints::list_net_endpoints_rs;
pub use extract::extract_cone_rs;
pub use root_cause::find_common_root_cause_rs;

pub(super) const PORT_TAG_BIT: u32 = 0x8000_0000;
pub(super) const NODE_ID_MASK: u32 = 0x7FFF_FFFF;

pub(super) const LK_FF: u8 = 1;
pub(super) const LK_LATCH: u8 = 2;
pub(super) const LK_BUF: u8 = 5;
pub(super) const LK_INV: u8 = 6;
pub(super) const LK_TIE_HI: u8 = 13;
pub(super) const LK_TIE_LO: u8 = 14;
pub(super) const LK_MACRO: u8 = 15;

pub(super) const PDIR_INPUT: u8 = 1;
pub(super) const PDIR_OUTPUT: u8 = 2;
pub(super) const PDIR_INOUT: u8 = 3;

pub(super) const PROLE_CLOCK: u8 = 3;
pub(super) const PROLE_SELECT: u8 = 4;
pub(super) const PROLE_ENABLE: u8 = 5;
pub(super) const PROLE_RESET: u8 = 6;
pub(super) const PROLE_SET: u8 = 7;

#[inline]
pub(super) fn node_key_inst(iid: usize) -> String {
    format!("I:{iid}")
}

#[inline]
pub(super) fn node_key_port(pid: usize) -> String {
    format!("P:{pid}")
}

pub(super) fn parse_node_key(key: &str) -> Option<(bool, usize)> {
    if let Some(rest) = key.strip_prefix("I:") {
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
            return rest.parse::<usize>().ok().map(|id| (false, id));
        }
    } else if let Some(rest) = key.strip_prefix("P:") {
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
            return rest.parse::<usize>().ok().map(|id| (true, id));
        }
    }
    None
}

pub(super) fn is_clock_rule(gca_rule: Option<&str>) -> bool {
    let Some(r) = gca_rule else {
        return false;
    };
    if r.is_empty() {
        return false;
    }
    let u = r.to_ascii_uppercase();
    [
        "CLK",
        "GENC",
        "NO_CLOCK",
        "UNCONSTRAINED",
        "CLOCK",
        "SKEW",
        "PULSE",
    ]
    .iter()
    .any(|tok| u.contains(tok))
}

pub(super) fn is_case_rule(gca_rule: Option<&str>) -> bool {
    let Some(r) = gca_rule else {
        return false;
    };
    if r.is_empty() {
        return false;
    }
    let u = r.to_ascii_uppercase();
    ["CASE", "DISABLE", "CONST", "BLOCKED"]
        .iter()
        .any(|tok| u.contains(tok))
}

pub(super) fn is_exception_rule(gca_rule: Option<&str>) -> bool {
    let Some(r) = gca_rule else {
        return false;
    };
    if r.is_empty() {
        return false;
    }
    let u = r.to_ascii_uppercase();
    ["EXCP", "FALSE", "MULTI", "CDC", "ASYNC", "MCP", "MAX_DELAY"]
        .iter()
        .any(|tok| u.contains(tok))
}
