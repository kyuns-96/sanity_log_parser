//! Macro placement anchor extraction over `RsNetlistGraph` (`DAFPNETL` v2).
//!
//! For every target macro data pin, walks through combinational logic to the first FF/Latch/Macro/Port.
//! A first flop that merely follows the macro (magnet-placed or dedicated to it) is not a usable
//! position reference, so the walk passes through exactly one such flop and anchors on what lies beyond.
use crate::netlist_graph::RsNetlistGraph;
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, HashMap, VecDeque};

pub(crate) const PORT_TAG: u32 = 0x8000_0000;
pub(crate) const ID_MASK: u32 = 0x7FFF_FFFF;
pub(crate) const DIR_INPUT: u8 = 1;
pub(crate) const DIR_OUTPUT: u8 = 2;
pub(crate) const DIR_INOUT: u8 = 3;
pub(crate) const ROLE_CLOCK: u8 = 3;
const LK_FF: u8 = 1;
const LK_LATCH: u8 = 2;
const LK_ICG: u8 = 3;
const LK_TIE_HI: u8 = 13;
const LK_TIE_LO: u8 = 14;
const LK_MACRO: u8 = 15;
const MAX_DEPTH: u32 = 16;
const MAX_VISITED: usize = 4_000;
const MAX_ANCHORS: usize = 128;
/// Fanout share at which a flop counts as following the macro when it already sits beside the pin.
const NEAR_SHARE: f64 = 0.5;
/// Fanout share at which a flop counts as dedicated regardless of its present location.
const DEDICATED_SHARE: f64 = 0.9;
/// Weight kept on the present location of a dedicated flop that is not beside the macro.
const FAR_FLOP_WEIGHT: f64 = 0.25;
const SPATIAL_BINS: f64 = 16.0;

/// Upper-cased pin name without its bus index: `d[3]`, `D<3>`, `D_3` and `D3` all give `D`.
pub(crate) fn pin_base(name: &str) -> String {
    let cut = name.find(['[', '<']).unwrap_or(name.len());
    let up = name[..cut].to_ascii_uppercase();
    let base = up.trim_end_matches(|c: char| c.is_ascii_digit()).trim_end_matches('_');
    if base.is_empty() { up } else { base.to_string() }
}

pub(crate) fn is_scan_in(name: &str) -> bool {
    matches!(pin_base(name).as_str(), "SI" | "SIN" | "TI" | "SCAN_IN" | "SCANIN")
}

pub(crate) fn matches_pattern(name: &str, base: &str, pat: &str) -> bool {
    match pat.strip_suffix('*') {
        Some(prefix) => name.to_ascii_uppercase().starts_with(prefix),
        None => base == pat || name.eq_ignore_ascii_case(pat),
    }
}

pub(crate) struct Ctx<'a> {
    pub(crate) g: &'a RsNetlistGraph,
    pub(crate) scan_in_pin: Vec<bool>,
    pub(crate) targets: FxHashSet<u32>,
    pub(crate) max_fanout: usize,
    pub(crate) inst_xy: FxHashMap<u32, (f64, f64)>,
    pub(crate) port_xy: FxHashMap<u32, (f64, f64)>,
    pub(crate) bin_um: (f64, f64),
}

impl Ctx<'_> {
    fn coord(&self, tag: u32) -> Option<(f64, f64)> {
        let id = tag & ID_MASK;
        let i = id as usize;
        if tag & PORT_TAG != 0 {
            if self.g.has_coords && i < self.g.port_x_um.len() {
                return Some((self.g.port_x_um[i] as f64, self.g.port_y_um[i] as f64));
            }
            return self.port_xy.get(&id).copied();
        }
        let xs = self.g.inst_x_um();
        if self.g.has_coords && i < xs.len() {
            return Some((xs[i] as f64, self.g.inst_y_um()[i] as f64));
        }
        self.inst_xy.get(&id).copied()
    }

    fn pin_offset(&self, inst: u32, pin: u32) -> (f64, f64) {
        self.g.pin_offsets_um.get(&(inst, pin)).map_or((0.0, 0.0), |&(x, y)| (x as f64, y as f64))
    }

    pub(crate) fn is_macro(&self, tag: u32) -> bool {
        tag & PORT_TAG == 0
            && (self.targets.contains(&tag) || self.g.inst_logic_kinds()[tag as usize] == LK_MACRO)
    }

    pub(crate) fn is_flop(&self, tag: u32) -> bool {
        tag & PORT_TAG == 0
            && !self.is_macro(tag)
            && matches!(self.g.inst_logic_kinds()[tag as usize], LK_FF | LK_LATCH)
    }

    fn net_usable(&self, net: u32) -> bool {
        let n = net as usize;
        if n >= self.g.net_count() || self.g.net_is_clock()[n] != 0 || self.g.net_const_vals()[n] >= 0 {
            return false;
        }
        let offs = self.g.net_ld_offsets();
        let (s, e) = (offs[n] as usize, offs[n + 1] as usize);
        e - s <= self.max_fanout
            && !self.g.net_name_str(n).starts_with("__CONST_")
            && !self.g.net_ld_dir_role()[s..e].iter().any(|dr| dr & 0xF == ROLE_CLOCK)
    }

    /// Data nets entering (`rev`) or leaving a cell; clock, scan, select, enable and reset pins are not data.
    pub(crate) fn cell_nets(&self, inst: u32, rev: bool, out: &mut Vec<u32>) {
        out.clear();
        let offs = self.g.inst_pin_offsets();
        let (s, e) = (offs[inst as usize] as usize, offs[inst as usize + 1] as usize);
        for k in s..e {
            let dr = self.g.inst_pin_dir_roles()[k];
            let (dir, role) = (dr >> 4, dr & 0xF);
            let keep = if rev {
                (dir == DIR_INPUT || dir == DIR_INOUT)
                    && matches!(role, 0 | 1 | 9)
                    && !self.scan_in_pin[self.g.inst_pin_name_ids()[k] as usize]
            } else {
                dir == DIR_OUTPUT || dir == DIR_INOUT
            };
            if keep {
                out.push(self.g.inst_pin_net_ids()[k]);
            }
        }
    }

    /// First sequential/macro/port nodes reached from `starts` through combinational logic.
    pub(crate) fn endpoints(&self, starts: &[u32], rev: bool, origin: u32) -> Vec<u32> {
        let (offs, nodes) = if rev {
            (self.g.net_drv_offsets(), self.g.net_drv_node())
        } else {
            (self.g.net_ld_offsets(), self.g.net_ld_node())
        };
        let mut seen: FxHashSet<u32> = FxHashSet::default();
        seen.insert(origin);
        let mut found = Vec::new();
        let mut queue: VecDeque<(u32, u32)> = starts.iter().map(|&n| (n, 1)).collect();
        let mut nets = Vec::new();
        while let Some((net, depth)) = queue.pop_front() {
            if !self.net_usable(net) {
                continue;
            }
            for k in offs[net as usize] as usize..offs[net as usize + 1] as usize {
                let tag = nodes[k];
                let is_port = tag & PORT_TAG != 0;
                let boundary = is_port || self.is_macro(tag) || self.is_flop(tag);
                if !rev && !is_port && boundary && self.scan_in_pin[self.g.net_ld_pin_id()[k] as usize] {
                    continue;
                }
                if seen.len() >= MAX_VISITED || !seen.insert(tag) {
                    continue;
                }
                if boundary {
                    found.push(tag);
                    continue;
                }
                let kind = self.g.inst_logic_kinds()[tag as usize];
                if matches!(kind, LK_ICG | LK_TIE_HI | LK_TIE_LO) || depth >= MAX_DEPTH {
                    continue;
                }
                self.cell_nets(tag, rev, &mut nets);
                queue.extend(nets.iter().map(|&n| (n, depth + 1)));
            }
        }
        found
    }

    pub(crate) fn group_of(&self, tag: u32) -> (&'static str, String) {
        let id = (tag & ID_MASK) as usize;
        if tag & PORT_TAG != 0 {
            return ("port", pin_base(&self.g.port_names[id]));
        }
        let name = self.g.inst_name_str(id);
        if self.is_macro(tag) {
            return ("macro", name.to_string());
        }
        let parent = name.rsplit_once('/').map_or("", |(p, _)| p);
        let group: Vec<&str> = parent.split('/').filter(|s| !s.is_empty()).take(3).collect();
        ("ff", if group.is_empty() { "(top)".to_string() } else { group.join("/") })
    }
}

struct FlopInfo {
    /// Endpoints on the macro side of the flop, excluding itself.
    macro_side: Vec<u32>,
    /// Endpoints one stage beyond the flop, excluding itself.
    beyond: Vec<u32>,
}

#[derive(Default)]
struct Acc {
    w: f64,
    x: f64,
    y: f64,
    dx: f64,
    dy: f64,
    bits: u32,
}

#[derive(Default)]
struct MacroOut {
    name: String,
    data_pins: u32,
    traced_pins: u32,
    attached: usize,
    dedicated_far: usize,
    shared: usize,
    free: usize,
    anchors: Vec<(&'static str, String, Acc)>,
    pin_samples: Vec<String>,
}

fn analyze(c: &Ctx, inst: u32, rev: bool, patterns: Option<&[String]>, near_um: f64) -> MacroOut {
    let g = c.g;
    let mut out = MacroOut { name: g.inst_name_str(inst as usize).to_string(), ..Default::default() };
    let mxy = c.coord(inst);
    let offs = g.inst_pin_offsets();
    let mut flops: FxHashMap<u32, FlopInfo> = FxHashMap::default();
    let mut classes: [FxHashSet<u32>; 4] = Default::default();
    // BTreeMap keeps the payload order deterministic.
    let mut acc: BTreeMap<(&'static str, String, i32, i32), Acc> = BTreeMap::new();

    for k in offs[inst as usize] as usize..offs[inst as usize + 1] as usize {
        let dr = g.inst_pin_dir_roles()[k];
        let (dir, role) = (dr >> 4, dr & 0xF);
        let wanted = if rev { DIR_INPUT } else { DIR_OUTPUT };
        if (dir != wanted && dir != DIR_INOUT) || role == ROLE_CLOCK {
            continue;
        }
        let pin_id = g.inst_pin_name_ids()[k];
        let pin = &g.pin_names[pin_id as usize];
        if let Some(pats) = patterns {
            let base = pin_base(pin);
            if !pats.iter().any(|p| matches_pattern(pin, &base, p)) {
                if out.pin_samples.len() < 12 && !out.pin_samples.contains(&base) {
                    out.pin_samples.push(base);
                }
                continue;
            }
        }
        out.data_pins += 1;
        let (dx, dy) = c.pin_offset(inst, pin_id);

        let first = c.endpoints(&[g.inst_pin_net_ids()[k]], rev, inst);
        // Each bit carries a total weight of 1, shared by everything that can source (or sink) it.
        let mut hits: Vec<(u32, f64)> = Vec::new();
        let share_w = 1.0 / first.len().max(1) as f64;
        for &ep in &first {
            if !c.is_flop(ep) {
                hits.push((ep, share_w));
                continue;
            }
            let info = flops.entry(ep).or_insert_with(|| {
                let mut nets = Vec::new();
                c.cell_nets(ep, !rev, &mut nets);
                let macro_side = c.endpoints(&nets, !rev, ep);
                c.cell_nets(ep, rev, &mut nets);
                FlopInfo { macro_side, beyond: c.endpoints(&nets, rev, ep) }
            });
            let share = info.macro_side.iter().filter(|&&t| t == inst).count() as f64
                / info.macro_side.len().max(1) as f64;
            let near = match (mxy, c.coord(ep)) {
                (Some((mx, my)), Some((fx, fy))) => (mx + dx - fx).abs() + (my + dy - fy).abs() <= near_um,
                _ => false,
            };
            let siblings: Vec<u32> =
                info.macro_side.iter().copied().filter(|&t| t != inst && c.is_macro(t)).collect();
            let only_macros = info.macro_side.iter().all(|&t| c.is_macro(t));
            let beyond: Vec<u32> = info.beyond.iter().copied().filter(|&t| t != inst).collect();
            // (class, weight beyond the flop, weight at the flop, weight towards sibling macros)
            let (class, wb, wf, ws) = if !siblings.is_empty() && only_macros {
                (2, 0.5, 0.0, 0.5)
            } else if near && share >= NEAR_SHARE {
                (0, 1.0, 0.0, 0.0)
            } else if share >= DEDICATED_SHARE {
                (1, 1.0 - FAR_FLOP_WEIGHT, FAR_FLOP_WEIGHT, 0.0)
            } else {
                (3, 0.0, 1.0, 0.0)
            };
            classes[class].insert(ep);
            hits.extend(beyond.iter().map(|&t| (t, share_w * wb / beyond.len() as f64)));
            hits.extend(siblings.iter().map(|&t| (t, share_w * ws / siblings.len() as f64)));
            if wf > 0.0 {
                hits.push((ep, share_w * wf));
            }
        }
        let mut traced = false;
        for (tag, w) in hits {
            if w <= 0.0 {
                continue;
            }
            let Some((x, y)) = c.coord(tag) else { continue };
            traced = true;
            let (kind, group) = c.group_of(tag);
            let bin = if kind == "macro" {
                (0, 0)
            } else {
                ((x / c.bin_um.0).floor() as i32, (y / c.bin_um.1).floor() as i32)
            };
            let a = acc.entry((kind, group, bin.0, bin.1)).or_default();
            a.w += w;
            a.x += w * x;
            a.y += w * y;
            a.dx += w * dx;
            a.dy += w * dy;
            a.bits += 1;
        }
        out.traced_pins += traced as u32;
    }

    [out.attached, out.dedicated_far, out.shared, out.free] = [0, 1, 2, 3].map(|i| classes[i].len());
    out.anchors = acc
        .into_iter()
        .map(|((kind, group, _, _), a)| {
            let w = a.w;
            (kind, group, Acc { w, x: a.x / w, y: a.y / w, dx: a.dx / w, dy: a.dy / w, bits: a.bits })
        })
        .collect();
    out.anchors.sort_by(|a, b| b.2.w.total_cmp(&a.2.w));
    if out.anchors.len() > MAX_ANCHORS {
        let total: f64 = out.anchors.iter().map(|a| a.2.w).sum();
        out.anchors.truncate(MAX_ANCHORS);
        let kept: f64 = out.anchors.iter().map(|a| a.2.w).sum();
        out.anchors.iter_mut().for_each(|a| a.2.w *= total / kept);
    }
    out
}

/// Aggregate per-macro placement anchors. `data_pins=None` uses every non-clock pin of the direction.
#[pyfunction]
#[pyo3(signature = (graph, targets, fanin, data_pins=None, near_um=30.0, max_fanout=512, scene_inst_xy=None, scene_port_xy=None))]
#[allow(clippy::too_many_arguments)]
pub fn macro_placement_anchors_rs<'py>(
    py: Python<'py>,
    graph: &Bound<'py, RsNetlistGraph>,
    targets: Vec<String>,
    fanin: bool,
    data_pins: Option<Vec<String>>,
    near_um: f64,
    max_fanout: usize,
    scene_inst_xy: Option<HashMap<String, (f64, f64)>>,
    scene_port_xy: Option<HashMap<String, (f64, f64)>>,
) -> PyResult<Bound<'py, PyDict>> {
    let guard = graph.borrow();
    let g: &RsNetlistGraph = &guard;
    let (macros, missing) = py.allow_threads(|| {
        let mut ids = Vec::new();
        let mut missing = Vec::new();
        let mut seen = FxHashSet::default();
        for t in &targets {
            match g.find_inst_id_inner(t).or_else(|| g.find_inst_id_inner(t.trim_start_matches('/'))) {
                Some(i) if seen.insert(i as u32) => ids.push(i as u32),
                Some(_) => {}
                None => missing.push(t.clone()),
            }
        }
        let inst_xy: FxHashMap<u32, (f64, f64)> = scene_inst_xy
            .iter()
            .flatten()
            .filter_map(|(n, &xy)| g.find_inst_id_inner(n).map(|i| (i as u32, xy)))
            .collect();
        let port_xy = scene_port_xy
            .iter()
            .flatten()
            .filter_map(|(n, &xy)| g.port_index.get(n.as_str()).map(|&i| (i, xy)))
            .collect();
        let span = |v: &[f32]| {
            let (lo, hi) = v.iter().fold((f32::MAX, f32::MIN), |(l, h), &x| (l.min(x), h.max(x)));
            ((hi - lo) as f64 / SPATIAL_BINS).max(10.0)
        };
        let bin_um = if g.has_coords { (span(g.inst_x_um()), span(g.inst_y_um())) } else { (100.0, 100.0) };
        let ctx = Ctx {
            g,
            scan_in_pin: g.pin_names.iter().map(|p| is_scan_in(p)).collect(),
            // Scene macros count as macros even when the master name was not classified.
            targets: ids.iter().copied().chain(inst_xy.keys().copied()).collect(),
            max_fanout,
            inst_xy,
            port_xy,
            bin_um,
        };
        let patterns: Option<Vec<String>> =
            data_pins.map(|v| v.iter().map(|p| p.trim().to_ascii_uppercase()).collect());
        let macros: Vec<MacroOut> =
            ids.par_iter().map(|&i| analyze(&ctx, i, fanin, patterns.as_deref(), near_um)).collect();
        (macros, missing)
    });

    let r3 = |v: f64| (v * 1000.0).round() / 1000.0;
    let list = PyList::empty(py);
    for m in macros {
        let anchors = PyList::empty(py);
        for (kind, name, a) in &m.anchors {
            let d = PyDict::new(py);
            d.set_item("kind", kind)?;
            d.set_item("name", name)?;
            d.set_item("x_um", r3(a.x))?;
            d.set_item("y_um", r3(a.y))?;
            d.set_item("pin_dx_um", r3(a.dx))?;
            d.set_item("pin_dy_um", r3(a.dy))?;
            d.set_item("weight", (a.w * 1e4).round() / 1e4)?;
            d.set_item("bits", a.bits)?;
            anchors.append(d)?;
        }
        let d = PyDict::new(py);
        d.set_item("name", m.name)?;
        d.set_item("data_pins", m.data_pins)?;
        d.set_item("traced_pins", m.traced_pins)?;
        d.set_item("attached_ffs", m.attached)?;
        d.set_item("dedicated_far_ffs", m.dedicated_far)?;
        d.set_item("shared_ffs", m.shared)?;
        d.set_item("free_ffs", m.free)?;
        d.set_item("unmatched_pin_samples", m.pin_samples)?;
        d.set_item("anchors", anchors)?;
        list.append(d)?;
    }
    let out = PyDict::new(py);
    out.set_item("macros", list)?;
    out.set_item("missing_targets", missing)?;
    Ok(out)
}
