//! Position-free macro/port dataflow graph over `RsNetlistGraph` (`DAFPNETL` v2).
//!
//! Every data-input bit starts with a mass of 1 that is split evenly over the sources of its cone and
//! carried backwards through up to `max_hops` flop stages. What arrives at a macro or port is the
//! effective bit count of that link; the caller decays it by flop count. No std-cell location is read,
//! so two placements of the same netlist give the same result.
use crate::netlist_graph::RsNetlistGraph;
use crate::placement_anchors::{
    is_scan_in, matches_pattern, pin_base, Ctx, DIR_INOUT, DIR_INPUT, DIR_OUTPUT, ID_MASK, PORT_TAG, ROLE_CLOCK,
};
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet, HashMap};

const MIN_MASS: f64 = 1e-3;
const MAX_CACHED_FLOPS: usize = 400_000;
/// Share of common address sources above which two macros sit on the same address bus.
const BUS_JACCARD: f64 = 0.6;
const BUS_MIN_SOURCES: usize = 3;

type Mass = Vec<(u32, f64)>;

struct Sink {
    /// Macro instance id, or a port tag standing for its whole output bus.
    tag: u32,
    start: Mass,
}

#[derive(Default, Clone, Copy)]
struct Flow {
    bits: f64,
    hop_bits: f64,
    weight: f64,
}

#[derive(Default)]
struct MacroInfo {
    in_pins: u32,
    out_pins: u32,
    pattern_missed: bool,
    addr: Vec<u32>,
    into: Mass,
    from: BTreeMap<String, f64>,
}

fn sorted(m: FxHashMap<u32, f64>) -> Mass {
    let mut v: Mass = m.into_iter().filter(|e| e.1 >= MIN_MASS).collect();
    v.sort_unstable_by_key(|e| e.0);
    v
}

/// Nets on the macro pins of one direction whose name matches `pats`; all data-like pins when none does.
fn pin_nets(c: &Ctx, inst: u32, want: u8, pats: &[String], fallback: bool) -> (Vec<u32>, bool) {
    let g = c.g;
    let offs = g.inst_pin_offsets();
    let (mut hit, mut all) = (Vec::new(), Vec::new());
    for k in offs[inst as usize] as usize..offs[inst as usize + 1] as usize {
        let dr = g.inst_pin_dir_roles()[k];
        let pin = &g.pin_names[g.inst_pin_name_ids()[k] as usize];
        if (dr >> 4 != want && dr >> 4 != DIR_INOUT) || dr & 0xF == ROLE_CLOCK || is_scan_in(pin) {
            continue;
        }
        let base = pin_base(pin);
        if pats.iter().any(|p| matches_pattern(pin, &base, p)) {
            hit.push(g.inst_pin_net_ids()[k]);
        }
        all.push(g.inst_pin_net_ids()[k]);
    }
    if hit.is_empty() && fallback { (all, true) } else { (hit, false) }
}

fn spread(c: &Ctx, nets: &[u32], origin: u32) -> Mass {
    let mut m: FxHashMap<u32, f64> = FxHashMap::default();
    for &net in nets {
        let eps = c.endpoints(&[net], true, origin);
        for &e in &eps {
            *m.entry(e).or_default() += 1.0 / eps.len() as f64;
        }
    }
    sorted(m)
}

struct SeqCache(FxHashMap<u32, Box<[u32]>>);

impl SeqCache {
    /// Computes the backward endpoints of every flop in `want` once.
    fn fill(&mut self, c: &Ctx, want: impl Iterator<Item = u32>) {
        let todo: BTreeSet<u32> = want.filter(|t| c.is_flop(*t) && !self.0.contains_key(t)).collect();
        let room = MAX_CACHED_FLOPS.saturating_sub(self.0.len());
        let todo: Vec<u32> = todo.into_iter().take(room).collect();
        let got: Vec<(u32, Box<[u32]>)> = todo
            .par_iter()
            .map(|&f| {
                let mut nets = Vec::new();
                c.cell_nets(f, true, &mut nets);
                (f, c.endpoints(&nets, true, f).into_boxed_slice())
            })
            .collect();
        self.0.extend(got);
    }
    fn get(&self, f: u32) -> &[u32] {
        self.0.get(&f).map_or(&[], |b| b)
    }
}

fn jaccard(a: &[u32], b: &[u32]) -> f64 {
    if a.len().min(b.len()) < BUS_MIN_SOURCES {
        return 0.0;
    }
    let (mut i, mut j, mut both) = (0, 0, 0usize);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => {
                both += 1;
                i += 1;
                j += 1;
            }
        }
    }
    both as f64 / (a.len() + b.len() - both) as f64
}

/// Macros reading the same address sources, directly or one flop stage earlier (per-macro address flops).
fn bus_groups(c: &Ctx, cache: &SeqCache, infos: &[MacroInfo]) -> Vec<usize> {
    let beyond: Vec<Vec<u32>> = infos
        .iter()
        .map(|m| {
            let set: BTreeSet<u32> = m
                .addr
                .iter()
                .flat_map(|&t| if c.is_flop(t) { cache.get(t).to_vec() } else { vec![t] })
                .collect();
            set.into_iter().collect()
        })
        .collect();
    let pairs: Vec<(usize, usize)> = (0..infos.len())
        .into_par_iter()
        .flat_map_iter(|i| {
            let beyond = &beyond;
            (i + 1..infos.len())
                .filter(move |&j| {
                    jaccard(&infos[i].addr, &infos[j].addr) >= BUS_JACCARD
                        || jaccard(&beyond[i], &beyond[j]) >= BUS_JACCARD
                })
                .map(move |j| (i, j))
        })
        .collect();
    let mut root: Vec<usize> = (0..infos.len()).collect();
    fn find(root: &mut [usize], mut i: usize) -> usize {
        while root[i] != i {
            root[i] = root[root[i]];
            i = root[i];
        }
        i
    }
    for (i, j) in pairs {
        let (a, b) = (find(&mut root, i), find(&mut root, j));
        root[a.max(b)] = a.min(b);
    }
    (0..infos.len()).map(|i| find(&mut root, i)).collect()
}

/// Dataflow links between macros and ports, address-bus groups and the logic modules around each macro.
#[pyfunction]
#[pyo3(signature = (graph, targets, data_in_pins, data_out_pins, addr_pins, max_hops=4, max_fanout=512, scene_macros=None, scene_port_xy=None))]
#[allow(clippy::too_many_arguments)]
pub fn macro_dataflow_rs<'py>(
    py: Python<'py>,
    graph: &Bound<'py, RsNetlistGraph>,
    targets: Vec<String>,
    data_in_pins: Vec<String>,
    data_out_pins: Vec<String>,
    addr_pins: Vec<String>,
    max_hops: u32,
    max_fanout: usize,
    scene_macros: Option<Vec<String>>,
    scene_port_xy: Option<HashMap<String, (f64, f64)>>,
) -> PyResult<Bound<'py, PyDict>> {
    let guard = graph.borrow();
    let g: &RsNetlistGraph = &guard;
    let upper = |v: Vec<String>| -> Vec<String> { v.iter().map(|p| p.trim().to_ascii_uppercase()).collect() };
    let (pats_in, pats_out, pats_addr) = (upper(data_in_pins), upper(data_out_pins), upper(addr_pins));

    let (ids, missing, infos, groups, edges, port_groups) = py.allow_threads(|| {
        let mut missing = Vec::new();
        let mut ids: Vec<u32> = Vec::new();
        let mut seen = FxHashSet::default();
        for t in &targets {
            match g.find_inst_id_inner(t).or_else(|| g.find_inst_id_inner(t.trim_start_matches('/'))) {
                Some(i) if seen.insert(i as u32) => ids.push(i as u32),
                Some(_) => {}
                None => missing.push(t.clone()),
            }
        }
        let known = scene_macros.iter().flatten().filter_map(|n| g.find_inst_id_inner(n).map(|i| i as u32));
        let c = Ctx {
            g,
            scan_in_pin: g.pin_names.iter().map(|p| is_scan_in(p)).collect(),
            targets: ids.iter().copied().chain(known).collect(),
            max_fanout,
            inst_xy: FxHashMap::default(),
            port_xy: FxHashMap::default(),
            bin_um: (1.0, 1.0),
        };

        let mut infos: Vec<MacroInfo> = ids
            .par_iter()
            .map(|&inst| {
                let (nets, pattern_missed) = pin_nets(&c, inst, DIR_INPUT, &pats_in, true);
                let (outs, _) = pin_nets(&c, inst, DIR_OUTPUT, &pats_out, true);
                let (addr_nets, _) = pin_nets(&c, inst, DIR_INPUT, &pats_addr, false);
                let mut from: BTreeMap<String, f64> = BTreeMap::new();
                for &net in &outs {
                    let eps = c.endpoints(&[net], false, inst);
                    for &e in eps.iter().filter(|&&e| c.is_flop(e)) {
                        *from.entry(c.group_of(e).1).or_default() += 1.0 / eps.len() as f64;
                    }
                }
                let addr: BTreeSet<u32> =
                    addr_nets.iter().flat_map(|&n| c.endpoints(&[n], true, inst)).collect();
                MacroInfo {
                    in_pins: nets.len() as u32,
                    out_pins: outs.len() as u32,
                    pattern_missed,
                    addr: addr.into_iter().collect(),
                    into: spread(&c, &nets, inst),
                    from,
                }
            })
            .collect();

        // One entry per port bus; buses are the unit people recognise and that is placed as a whole.
        let mut port_groups: BTreeMap<String, Vec<u32>> = BTreeMap::new();
        for (i, n) in g.port_names.iter().enumerate() {
            port_groups.entry(pin_base(n)).or_default().push(i as u32);
        }
        let head: FxHashMap<u32, u32> =
            port_groups.values().flat_map(|v| v.iter().map(|&p| (p, v[0]))).collect();

        let mut sinks: Vec<Sink> = ids
            .iter()
            .zip(&mut infos)
            .map(|(&tag, m)| Sink { tag, start: std::mem::take(&mut m.into) })
            .collect();
        for (s, m) in sinks.iter().zip(&mut infos) {
            m.into = s.start.iter().copied().filter(|e| c.is_flop(e.0)).collect();
        }
        sinks.par_extend(port_groups.values().collect::<Vec<_>>().par_iter().filter_map(|v| {
            let nets: Vec<u32> = v
                .iter()
                .filter(|&&p| g.port_dirs[p as usize] == DIR_OUTPUT)
                .map(|&p| g.port_nets[p as usize])
                .collect();
            let tag = v[0] | PORT_TAG;
            (!nets.is_empty()).then(|| Sink { tag, start: spread(&c, &nets, tag) })
        }));

        let mut cache = SeqCache(FxHashMap::default());
        cache.fill(&c, infos.iter().flat_map(|m| m.addr.iter().copied()));
        let mut edges: BTreeMap<(u32, u32), Flow> = BTreeMap::new();
        let mut level: Vec<Mass> = sinks.iter_mut().map(|s| std::mem::take(&mut s.start)).collect();
        for hop in 0..=max_hops {
            for (s, mass) in sinks.iter().zip(&level) {
                for &(t, m) in mass.iter().filter(|e| !c.is_flop(e.0)) {
                    let src = if t & PORT_TAG != 0 { head[&(t & ID_MASK)] | PORT_TAG } else { t };
                    // Port-to-port feedthrough says nothing about macro positions.
                    if src == s.tag || src & s.tag & PORT_TAG != 0 {
                        continue;
                    }
                    let f = edges.entry((src, s.tag)).or_default();
                    f.bits += m;
                    f.hop_bits += m * hop as f64;
                    f.weight += m / (1u64 << hop) as f64;
                }
            }
            if hop == max_hops {
                break;
            }
            cache.fill(&c, level.iter().flatten().map(|e| e.0));
            level = level
                .par_iter()
                .map(|mass| {
                    let mut next: FxHashMap<u32, f64> = FxHashMap::default();
                    for &(f, m) in mass.iter().filter(|e| c.is_flop(e.0)) {
                        let eps = cache.get(f);
                        for &e in eps {
                            *next.entry(e).or_default() += m / eps.len() as f64;
                        }
                    }
                    sorted(next)
                })
                .collect();
        }
        let groups = bus_groups(&c, &cache, &infos);
        let infos: Vec<(MacroInfo, BTreeMap<String, f64>)> = infos
            .into_iter()
            .map(|m| {
                let mut into: BTreeMap<String, f64> = BTreeMap::new();
                for &(f, w) in &m.into {
                    *into.entry(c.group_of(f).1).or_default() += w;
                }
                (m, into)
            })
            .collect();
        (ids, missing, infos, groups, edges, port_groups)
    });

    let r3 = |v: f64| (v * 1000.0).round() / 1000.0;
    let macros = PyList::empty(py);
    for (i, (m, into)) in infos.iter().enumerate() {
        let modules = |src: &BTreeMap<String, f64>| -> PyResult<Bound<'py, PyList>> {
            let mut v: Vec<(&String, f64)> =
                src.iter().filter(|(n, w)| n.as_str() != "(top)" && **w >= 1.0).map(|(n, w)| (n, r3(*w))).collect();
            v.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(b.0)));
            v.truncate(8);
            PyList::new(py, v)
        };
        let d = PyDict::new(py);
        d.set_item("name", g.inst_name_str(ids[i] as usize))?;
        d.set_item("data_in_pins", m.in_pins)?;
        d.set_item("data_out_pins", m.out_pins)?;
        d.set_item("pattern_missed", m.pattern_missed)?;
        d.set_item("bus_group", groups[i])?;
        d.set_item("modules_in", modules(into)?)?;
        d.set_item("modules_out", modules(&m.from)?)?;
        macros.append(d)?;
    }
    let mut used: BTreeSet<u32> = BTreeSet::new();
    let list = PyList::empty(py);
    let name_of = |t: u32| -> String {
        if t & PORT_TAG != 0 {
            pin_base(&g.port_names[(t & ID_MASK) as usize])
        } else {
            g.inst_name_str(t as usize).to_string()
        }
    };
    for (&(src, dst), f) in edges.iter().filter(|(_, f)| f.bits >= 0.5) {
        for t in [src, dst] {
            if t & PORT_TAG != 0 {
                used.insert(t & ID_MASK);
            }
        }
        let d = PyDict::new(py);
        d.set_item("src", name_of(src))?;
        d.set_item("dst", name_of(dst))?;
        d.set_item("src_port", src & PORT_TAG != 0)?;
        d.set_item("dst_port", dst & PORT_TAG != 0)?;
        d.set_item("bits", r3(f.bits))?;
        d.set_item("ff_stages", r3(f.hop_bits / f.bits))?;
        d.set_item("weight", r3(f.weight))?;
        list.append(d)?;
    }
    let ports = PyList::empty(py);
    for (name, members) in port_groups.iter().filter(|(_, v)| used.contains(&v[0])) {
        // An unplaced DEF pin is stored as (0, 0).
        let xy: Vec<(f64, f64)> = members
            .iter()
            .filter_map(|&p| {
                let i = p as usize;
                if g.has_coords && i < g.port_x_um.len() {
                    Some((g.port_x_um[i] as f64, g.port_y_um[i] as f64))
                } else {
                    scene_port_xy.as_ref()?.get(&g.port_names[i]).copied()
                }
            })
            .filter(|&(x, y)| x != 0.0 || y != 0.0)
            .collect();
        let d = PyDict::new(py);
        d.set_item("name", name)?;
        d.set_item("pins", members.len())?;
        d.set_item("sample", &g.port_names[members[0] as usize])?;
        let n = xy.len().max(1) as f64;
        d.set_item("x_um", (!xy.is_empty()).then(|| r3(xy.iter().map(|p| p.0).sum::<f64>() / n)))?;
        d.set_item("y_um", (!xy.is_empty()).then(|| r3(xy.iter().map(|p| p.1).sum::<f64>() / n)))?;
        ports.append(d)?;
    }
    let out = PyDict::new(py);
    out.set_item("macros", macros)?;
    out.set_item("edges", list)?;
    out.set_item("ports", ports)?;
    out.set_item("missing_targets", missing)?;
    Ok(out)
}
