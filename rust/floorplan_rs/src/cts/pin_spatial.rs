use rustc_hash::FxHashMap;

use crate::util::{oriented_size, round_even, transform_local_point};

use super::classify::norm_inst_key;

#[inline]
fn transform_pin_xy(
    u: f64,
    v: f64,
    width: f64,
    height: f64,
    orient: &str,
    llx: f64,
    lly: f64,
) -> (f64, f64) {
    let (wx, wy) = transform_local_point(u, v, width, height, orient, llx, lly);
    (round_even(wx, 10_000.0), round_even(wy, 10_000.0))
}

pub(super) struct NetSegEpIdx {
    segs: Vec<(f64, f64, f64, f64)>,
    buckets: FxHashMap<(i32, i32), Vec<(f64, f64)>>,
    built: bool,
}

impl NetSegEpIdx {
    pub(super) fn new(segs: &[(String, f64, f64, f64, f64)]) -> Self {
        Self {
            segs: segs.iter().map(|s| (s.1, s.2, s.3, s.4)).collect(),
            buckets: FxHashMap::default(),
            built: false,
        }
    }

    fn ensure_built(&mut self) {
        if self.built {
            return;
        }
        self.built = true;
        let inv = 0.5f64;
        for &(x0, y0, x1, y1) in &self.segs {
            self.buckets
                .entry(((x0 * inv) as i32, (y0 * inv) as i32))
                .or_default()
                .push((x0, y0));
            self.buckets
                .entry(((x1 * inv) as i32, (y1 * inv) as i32))
                .or_default()
                .push((x1, y1));
        }
    }

    fn nearest_dist(&mut self, x: f64, y: f64, max_dist_um: f64) -> f64 {
        if self.segs.is_empty() {
            return f64::INFINITY;
        }
        self.ensure_built();
        let inv = 0.5f64;
        let r = ((max_dist_um * inv) as i32 + 1).max(1);
        let cx = (x * inv) as i32;
        let cy = (y * inv) as i32;
        let mut best = f64::INFINITY;
        for gx in (cx - r)..=(cx + r) {
            for gy in (cy - r)..=(cy + r) {
                if let Some(pts) = self.buckets.get(&(gx, gy)) {
                    for &(px, py) in pts {
                        let d = (px - x).abs() + (py - y).abs();
                        if d < best {
                            best = d;
                        }
                    }
                }
            }
        }
        best
    }

    fn endpoints_in_bbox(&mut self, bx0: f64, by0: f64, bx1: f64, by1: f64) -> Vec<(f64, f64)> {
        if self.segs.is_empty() {
            return Vec::new();
        }
        self.ensure_built();
        let inv = 0.5f64;
        let gx0 = (bx0 * inv) as i32 - 1;
        let gx1 = (bx1 * inv) as i32 + 1;
        let gy0 = (by0 * inv) as i32 - 1;
        let gy1 = (by1 * inv) as i32 + 1;
        let mut hits = Vec::new();
        if (gx1 - gx0 + 1) as i64 * (gy1 - gy0 + 1) as i64 > 4096 {
            for &(x0, y0, x1, y1) in &self.segs {
                if bx0 <= x0 && x0 <= bx1 && by0 <= y0 && y0 <= by1 {
                    hits.push((x0, y0));
                    if hits.len() >= 32 {
                        return hits;
                    }
                }
                if bx0 <= x1 && x1 <= bx1 && by0 <= y1 && y1 <= by1 {
                    hits.push((x1, y1));
                    if hits.len() >= 32 {
                        return hits;
                    }
                }
            }
            return hits;
        }
        for gx in gx0..=gx1 {
            for gy in gy0..=gy1 {
                if let Some(pts) = self.buckets.get(&(gx, gy)) {
                    for &(px, py) in pts {
                        if bx0 <= px && px <= bx1 && by0 <= py && py <= by1 {
                            hits.push((px, py));
                            if hits.len() >= 32 {
                                return hits;
                            }
                        }
                    }
                }
            }
        }
        hits
    }
}

pub(super) struct LefMasterPinInfo {
    pub(super) width: f64,
    pub(super) height: f64,
    pub(super) pins_by_up: FxHashMap<String, ((f64, f64), Vec<(f64, f64)>)>,
    pub(super) out_pins_up: Vec<String>,
    pub(super) clk_in_pins_up: Vec<String>,
}

pub(super) type LefMasterPinIn = (
    f64,
    f64,
    Vec<(String, (f64, f64), Vec<(f64, f64)>)>,
    Vec<String>,
    Vec<String>,
);

#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_pin_world_xy_rs(
    inst: &str,
    pin: &str,
    inst_info: &FxHashMap<String, (f64, f64, String, String)>,
    macro_size_map: &FxHashMap<String, (f64, f64)>,
    lef_pin_lookup: &FxHashMap<String, LefMasterPinInfo>,
    net_ep_index: Option<&mut NetSegEpIdx>,
    want_dir: u8, // 0=in, 1=out, 2=any
    fallback_xy: (f64, f64),
) -> (f64, f64) {
    let info_opt = inst_info
        .get(inst)
        .or_else(|| inst_info.get(&norm_inst_key(inst)));
    let Some((llx, lly, master, orient)) = info_opt else {
        return fallback_xy;
    };
    let (llx, lly) = (*llx, *lly);
    let m_pins = lef_pin_lookup.get(master.as_str());
    let (w, h) = if let Some(mp) = m_pins {
        if mp.width > 0.0 && mp.height > 0.0 {
            (mp.width, mp.height)
        } else {
            macro_size_map
                .get(inst)
                .or_else(|| macro_size_map.get(&norm_inst_key(inst)))
                .copied()
                .unwrap_or((0.0, 0.0))
        }
    } else {
        macro_size_map
            .get(inst)
            .or_else(|| macro_size_map.get(&norm_inst_key(inst)))
            .copied()
            .unwrap_or((0.0, 0.0))
    };

    let pin_up = pin.trim().to_ascii_uppercase();
    let mut ep_opt = net_ep_index;
    if let Some(mp) = m_pins {
        if !pin_up.is_empty() {
            if let Some(&(overall_uv, ref shape_uvs)) = mp.pins_by_up.get(&pin_up) {
                if shape_uvs.len() > 1 {
                    if let Some(ref mut ep) = ep_opt {
                        if !ep.segs.is_empty() {
                            let mut best_xy: Option<(f64, f64)> = None;
                            let mut best_d = 1.0001f64;
                            for &(su, sv) in shape_uvs {
                                let (wx, wy) = transform_pin_xy(su, sv, w, h, orient, llx, lly);
                                let d = ep.nearest_dist(wx, wy, 1.0);
                                if d < best_d {
                                    best_d = d;
                                    best_xy = Some((wx, wy));
                                }
                            }
                            if let Some(xy) = best_xy {
                                return xy;
                            }
                        }
                    }
                }
                return transform_pin_xy(overall_uv.0, overall_uv.1, w, h, orient, llx, lly);
            }
        }
    }

    if w > 0.0 && h > 0.0 {
        if let Some(ref mut ep) = ep_opt {
            if !ep.segs.is_empty() {
                let (ow, oh) = oriented_size(w, h, orient);
                let hits =
                    ep.endpoints_in_bbox(llx - 0.1, lly - 0.1, llx + ow + 0.1, lly + oh + 0.1);
                if !hits.is_empty() {
                    if let Some(mp) = m_pins {
                        if !mp.pins_by_up.is_empty() {
                            let mut best_pin_xy: Option<(f64, f64)> = None;
                            let mut best_pin_d = 0.5001f64;
                            for &(overall_uv, _) in mp.pins_by_up.values() {
                                let (wx, wy) = transform_pin_xy(
                                    overall_uv.0,
                                    overall_uv.1,
                                    w,
                                    h,
                                    orient,
                                    llx,
                                    lly,
                                );
                                for &(hx, hy) in &hits {
                                    let d = (wx - hx).abs() + (wy - hy).abs();
                                    if d < best_pin_d {
                                        best_pin_d = d;
                                        best_pin_xy = Some((wx, wy));
                                    }
                                }
                            }
                            if let Some(xy) = best_pin_xy {
                                return xy;
                            }
                        }
                    }
                    let cx = llx + ow * 0.5;
                    let cy = lly + oh * 0.5;
                    let (hx, hy) = hits
                        .iter()
                        .copied()
                        .min_by(|a, b| {
                            let da = (a.0 - cx).abs() + (a.1 - cy).abs();
                            let db = (b.0 - cx).abs() + (b.1 - cy).abs();
                            da.total_cmp(&db)
                        })
                        .unwrap();
                    return (round_even(hx, 10_000.0), round_even(hy, 10_000.0));
                }
            }
        }
    }

    if let Some(mp) = m_pins {
        let cand_pin = if want_dir == 1 && !mp.out_pins_up.is_empty() {
            Some(mp.out_pins_up[0].as_str())
        } else if want_dir == 0 && !mp.clk_in_pins_up.is_empty() {
            Some(mp.clk_in_pins_up[0].as_str())
        } else if want_dir == 2 {
            mp.clk_in_pins_up
                .first()
                .or_else(|| mp.out_pins_up.first())
                .map(|s| s.as_str())
        } else {
            None
        };
        if let Some(cp) = cand_pin {
            if let Some(&(overall_uv, _)) = mp.pins_by_up.get(cp) {
                return transform_pin_xy(overall_uv.0, overall_uv.1, w, h, orient, llx, lly);
            }
        }
    }

    if w > 0.0 && h > 0.0 {
        let (ow, oh) = oriented_size(w, h, orient);
        return (
            round_even(llx + ow * 0.5, 10_000.0),
            round_even(lly + oh * 0.5, 10_000.0),
        );
    }
    (llx, lly)
}
