#[inline]
pub fn gcd_u64(mut a: u64, mut b: u64) -> u64 {
    while b != 0 {
        let r = a % b;
        a = b;
        b = r;
    }
    a
}

#[inline]
pub fn round_n(v: f64, scale: f64) -> f64 {
    let r = (v * scale).round() / scale;
    if r == 0.0 { 0.0 } else { r }
}

#[inline]
pub fn round_even(v: f64, scale: f64) -> f64 {
    let r = (v * scale).round_ties_even() / scale;
    if r == 0.0 { 0.0 } else { r }
}

#[inline]
pub fn round5(v: f64) -> f64 {
    (v * 100_000.0).round() / 100_000.0
}

#[inline]
pub fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

#[inline]
pub fn round3(v: f64) -> f64 {
    (v * 1_000.0).round() / 1_000.0
}

#[inline]
pub fn f32_round5(v: f64) -> f64 {
    let f = round5(v) as f32;
    round5(f as f64)
}

#[inline]
pub fn quantize_coord_u16(val: f64, lo: f64, hi: f64) -> u16 {
    let span = hi - lo;
    if span <= 1e-9 {
        return 0;
    }
    let t = ((val - lo) / span).clamp(0.0, 1.0);
    (t * 65535.0).round() as u16
}

#[inline]
pub fn quantize_coord_u16_even(val: f64, lo: f64, hi: f64) -> u16 {
    let span = hi - lo;
    if span <= 1e-12 {
        return 0;
    }
    let norm = ((val - lo) / span).clamp(0.0, 1.0);
    (norm * 65535.0).round_ties_even().clamp(0.0, 65535.0) as u16
}

#[inline]
pub fn dequantize_coord_u16(q: u16, lo: f64, hi: f64) -> f64 {
    if hi <= lo {
        lo
    } else {
        lo + (q as f64) * (hi - lo) / 65535.0
    }
}

#[inline]
pub fn hilbert_16(mut x: i32, mut y: i32) -> u16 {
    let mut d = 0i32;
    let mut s = 8i32;
    while s > 0 {
        let rx = if (x & s) != 0 { 1 } else { 0 };
        let ry = if (y & s) != 0 { 1 } else { 0 };
        d += s * s * ((3 * rx) ^ ry);
        if ry == 0 {
            if rx == 1 {
                x = 15 - x;
                y = 15 - y;
            }
            std::mem::swap(&mut x, &mut y);
        }
        s >>= 1;
    }
    d as u16
}

#[inline]
pub fn parse_orient_code_b(ob: &[u8]) -> u8 {
    if ob.is_empty() {
        return 0;
    }
    match ob[0] {
        b'N' | b'n' => 0,
        b'S' | b's' => 1,
        b'E' | b'e' => 2,
        b'W' | b'w' => 3,
        b'F' | b'f' if ob.len() >= 2 => match ob[1] {
            b'N' | b'n' => 4,
            b'S' | b's' => 5,
            b'E' | b'e' => 6,
            b'W' | b'w' => 7,
            _ => 0,
        },
        _ => 0,
    }
}

#[inline]
pub fn normalize_def_orient(orient: &str) -> &'static str {
    match orient {
        "N" | "R0" => return "N",
        "W" | "R90" => return "W",
        "S" | "R180" => return "S",
        "E" | "R270" => return "E",
        "FN" | "MY" => return "FN",
        "FS" | "MX" => return "FS",
        "FW" | "MX90" => return "FW",
        "FE" | "MY90" => return "FE",
        _ => {}
    }
    match orient.trim().to_ascii_uppercase().as_str() {
        "N" | "R0" => "N",
        "W" | "R90" => "W",
        "S" | "R180" => "S",
        "E" | "R270" => "E",
        "FN" | "MY" => "FN",
        "FS" | "MX" => "FS",
        "FW" | "MX90" => "FW",
        "FE" | "MY90" => "FE",
        _ => "N",
    }
}

#[inline]
pub fn oriented_size(width: f64, height: f64, orient: &str) -> (f64, f64) {
    match normalize_def_orient(orient) {
        "E" | "W" | "FE" | "FW" => (height, width),
        _ => (width, height),
    }
}

#[inline]
pub fn transform_local_point(
    u: f64,
    v: f64,
    width: f64,
    height: f64,
    orient: &str,
    llx: f64,
    lly: f64,
) -> (f64, f64) {
    match normalize_def_orient(orient) {
        "N" => (llx + u, lly + v),
        "S" => (llx + width - u, lly + height - v),
        "FN" => (llx + width - u, lly + v),
        "FS" => (llx + u, lly + height - v),
        "W" => (llx + height - v, lly + u),
        "E" => (llx + v, lly + width - u),
        "FW" => (llx + v, lly + u),
        "FE" => (llx + height - v, lly + width - u),
        _ => (llx + u, lly + v),
    }
}

#[inline]
pub fn dist_point_to_seg(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let dx = bx - ax;
    let dy = by - ay;
    let len2 = dx * dx + dy * dy;
    if len2 <= 1e-12 {
        return (px - ax).hypot(py - ay);
    }
    let t = (((px - ax) * dx + (py - ay) * dy) / len2).clamp(0.0, 1.0);
    let cx = ax + t * dx;
    let cy = ay + t * dy;
    (px - cx).hypot(py - cy)
}

pub trait PolyPoint {
    fn xy(&self) -> (f64, f64);
}

impl PolyPoint for (f64, f64) {
    #[inline(always)]
    fn xy(&self) -> (f64, f64) {
        *self
    }
}

impl PolyPoint for [f64; 2] {
    #[inline(always)]
    fn xy(&self) -> (f64, f64) {
        (self[0], self[1])
    }
}

pub fn point_in_polygon_ext<P: PolyPoint>(
    px: f64,
    py: f64,
    poly: &[P],
    include_boundary: bool,
    eps: f64,
) -> bool {
    let n = poly.len();
    if n < 3 {
        return false;
    }
    for i in 0..n {
        let (ax, ay) = poly[i].xy();
        let (bx, by) = poly[(i + 1) % n].xy();
        if dist_point_to_seg(px, py, ax, ay, bx, by) <= eps {
            return include_boundary;
        }
    }
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let (xi, yi) = poly[i].xy();
        let (xj, yj) = poly[j].xy();
        if (yi > py) != (yj > py) {
            let x_int = (xj - xi) * (py - yi) / (yj - yi) + xi;
            if px < x_int {
                inside = !inside;
            }
        }
        j = i;
    }
    inside
}

#[inline]
pub fn point_in_polygon<P: PolyPoint>(px: f64, py: f64, poly: &[P], eps: f64) -> bool {
    point_in_polygon_ext(px, py, poly, true, eps)
}
