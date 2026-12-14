//! Phase 2b-3: src/det-math.js (fdlibm ports built from + - * / and sqrt)
//! and JS's half-up Math.round, bit for bit. JS bit operations work on
//! int32, so every shift / or / add on the high and low words below wraps
//! the way JS's ToInt32 does. test/wasm-dmath.test.mjs compares these with
//! DMath on edge cases and random vectors.

#[inline(always)]
fn hi(x: f64) -> i32 {
    (x.to_bits() >> 32) as u32 as i32
}
#[inline(always)]
fn lo(x: f64) -> i32 {
    x.to_bits() as u32 as i32
}
#[inline(always)]
fn with_hi(x: f64, h: i32) -> f64 {
    f64::from_bits(((h as u32 as u64) << 32) | (x.to_bits() & 0xffff_ffff))
}
#[inline(always)]
fn with_lo(x: f64, l: i32) -> f64 {
    f64::from_bits((x.to_bits() & 0xffff_ffff_0000_0000) | (l as u32 as u64))
}

// ---- argument reduction (e_rem_pio2.c, small and medium |x|) ----
const INVPIO2: f64 = 6.36619772367581382433e-01;
const PIO2_1: f64 = 1.57079632673412561417e+00;
const PIO2_1T: f64 = 6.07710050650619224932e-11;
const PIO2_2: f64 = 6.07710050630396597660e-11;
const PIO2_2T: f64 = 2.02226624879595063154e-21;
const PIO2_3: f64 = 2.02226624871116645580e-21;
const PIO2_3T: f64 = 8.47842766036889956997e-32;

/// (n, y0, y1) with x = n·π/2 + y0 + y1; None when |x| > 2^19·π/2 (JS falls
/// back to the built-in there, which sim-core cannot match).
fn rem_pio2(x: f64) -> Option<(i32, f64, f64)> {
    let hx = hi(x);
    let ix = hx & 0x7fffffff;
    if ix <= 0x3fe921fb {
        return Some((0, x, 0.0));
    }
    if ix < 0x4002d97c {
        if hx > 0 {
            let mut z = x - PIO2_1;
            let (y0, y1);
            if ix != 0x3ff921fb {
                y0 = z - PIO2_1T;
                y1 = (z - y0) - PIO2_1T;
            } else {
                z -= PIO2_2;
                y0 = z - PIO2_2T;
                y1 = (z - y0) - PIO2_2T;
            }
            return Some((1, y0, y1));
        }
        let mut z = x + PIO2_1;
        let (y0, y1);
        if ix != 0x3ff921fb {
            y0 = z + PIO2_1T;
            y1 = (z - y0) + PIO2_1T;
        } else {
            z += PIO2_2;
            y0 = z + PIO2_2T;
            y1 = (z - y0) + PIO2_2T;
        }
        return Some((-1, y0, y1));
    }
    if ix > 0x413921fb {
        return None;
    }
    let mut t = x.abs();
    let n = (t * INVPIO2 + 0.5) as i32;
    let fnn = n as f64;
    let mut r = t - fnn * PIO2_1;
    let mut w = fnn * PIO2_1T;
    let j = ix >> 20;
    let mut y0 = r - w;
    let mut i = j - ((hi(y0) >> 20) & 0x7ff);
    if i > 16 {
        t = r;
        w = fnn * PIO2_2;
        r = t - w;
        w = fnn * PIO2_2T - ((t - r) - w);
        y0 = r - w;
        i = j - ((hi(y0) >> 20) & 0x7ff);
        if i > 49 {
            t = r;
            w = fnn * PIO2_3;
            r = t - w;
            w = fnn * PIO2_3T - ((t - r) - w);
            y0 = r - w;
        }
    }
    let y1 = (r - y0) - w;
    if hx < 0 {
        return Some((-n, -y0, -y1));
    }
    Some((n, y0, y1))
}

const S1: f64 = -1.66666666666666324348e-01;
const S2: f64 = 8.33333333332248946124e-03;
const S3: f64 = -1.98412698298579493134e-04;
const S4: f64 = 2.75573137070700676789e-06;
const S5: f64 = -2.50507602534068634195e-08;
const S6: f64 = 1.58969099521155010221e-10;
fn k_sin(x: f64, y: f64, iy: i32) -> f64 {
    let ix = hi(x) & 0x7fffffff;
    // JS also tests (x | 0) === 0, always true for |x| < 2^-27.
    if ix < 0x3e400000 {
        return x;
    }
    let z = x * x;
    let v = z * x;
    let r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
    if iy == 0 {
        return x + v * (S1 + z * r);
    }
    x - ((z * (0.5 * y - v * r) - y) - v * S1)
}
const C1: f64 = 4.16666666666666019037e-02;
const C2: f64 = -1.38888888888741095749e-03;
const C3: f64 = 2.48015872894767294178e-05;
const C4: f64 = -2.75573143513906633035e-07;
const C5: f64 = 2.08757232129817482790e-09;
const C6: f64 = -1.13596475577881948265e-11;
fn k_cos(x: f64, y: f64) -> f64 {
    let ix = hi(x) & 0x7fffffff;
    if ix < 0x3e400000 {
        return 1.0;
    }
    let z = x * x;
    let r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
    if ix < 0x3fd33333 {
        return 1.0 - (0.5 * z - (z * r - x * y));
    }
    let qx = if ix > 0x3fe90000 { 0.28125 } else { with_lo(with_hi(0.0, ix.wrapping_sub(0x00200000)), 0) };
    let hz = 0.5 * z - qx;
    let a = 1.0 - qx;
    a - (hz - (z * r - x * y))
}

/// DMath.sin; None where JS uses the built-in (|x| > 2^19·π/2).
pub fn sin(x: f64) -> Option<f64> {
    let ix = hi(x) & 0x7fffffff;
    if ix <= 0x3fe921fb {
        return Some(k_sin(x, 0.0, 0));
    }
    if ix >= 0x7ff00000 {
        return Some(f64::NAN);
    }
    let (n, y0, y1) = rem_pio2(x)?;
    Some(match n & 3 {
        0 => k_sin(y0, y1, 1),
        1 => k_cos(y0, y1),
        2 => -k_sin(y0, y1, 1),
        _ => -k_cos(y0, y1),
    })
}

/// DMath.cos; None where JS uses the built-in.
pub fn cos(x: f64) -> Option<f64> {
    let ix = hi(x) & 0x7fffffff;
    if ix <= 0x3fe921fb {
        return Some(k_cos(x, 0.0));
    }
    if ix >= 0x7ff00000 {
        return Some(f64::NAN);
    }
    let (n, y0, y1) = rem_pio2(x)?;
    Some(match n & 3 {
        0 => k_cos(y0, y1),
        1 => -k_sin(y0, y1, 1),
        2 => -k_cos(y0, y1),
        _ => k_sin(y0, y1, 1),
    })
}

// ---- log / log2 (e_log.c) ----
const LN2_HI: f64 = 6.93147180369123816490e-01;
const LN2_LO: f64 = 1.90821492927058770002e-10;
const TWO54: f64 = 1.80143985094819840000e+16;
const LG1: f64 = 6.666666666666735130e-01;
const LG2: f64 = 3.999999999940941908e-01;
const LG3: f64 = 2.857142874366239149e-01;
const LG4: f64 = 2.222219843214978396e-01;
const LG5: f64 = 1.818357216161805012e-01;
const LG6: f64 = 1.531383769920937332e-01;
const LG7: f64 = 1.479819860511658591e-01;

/// DMath.log.
pub fn log(mut x: f64) -> f64 {
    let mut hx = hi(x);
    let lx = lo(x);
    let mut k: i32 = 0;
    if x.is_nan() {
        return f64::NAN;
    }
    if hx < 0x00100000 {
        if ((hx & 0x7fffffff) | lx) == 0 {
            return f64::NEG_INFINITY;
        }
        if hx < 0 {
            return f64::NAN;
        }
        k -= 54;
        x *= TWO54;
        hx = hi(x);
    }
    if hx >= 0x7ff00000 {
        return x + x;
    }
    k += (hx >> 20) - 1023;
    hx &= 0x000fffff;
    let mut i = (hx + 0x95f64) & 0x100000;
    x = with_hi(x, hx | (i ^ 0x3ff00000));
    k += i >> 20;
    let f = x - 1.0;
    let kf = k as f64;
    if (0x000fffff & (2 + hx)) < 3 {
        if f == 0.0 {
            return if k == 0 { 0.0 } else { kf * LN2_HI + kf * LN2_LO };
        }
        let r = f * f * (0.5 - 0.33333333333333333 * f);
        return if k == 0 { f - r } else { kf * LN2_HI - ((r - kf * LN2_LO) - f) };
    }
    let s = f / (2.0 + f);
    let dk = kf;
    let z = s * s;
    i = hx - 0x6147a;
    let w = z * z;
    let j = 0x6b851 - hx;
    let t1 = w * (LG2 + w * (LG4 + w * LG6));
    let t2 = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7)));
    i |= j;
    let r = t2 + t1;
    if i > 0 {
        let hfsq = 0.5 * f * f;
        return if k == 0 {
            f - (hfsq - s * (hfsq + r))
        } else {
            dk * LN2_HI - ((hfsq - (s * (hfsq + r) + dk * LN2_LO)) - f)
        };
    }
    if k == 0 {
        f - s * (f - r)
    } else {
        dk * LN2_HI - ((s * (f - r) - dk * LN2_LO) - f)
    }
}

/// JS Math.LN2.
const JS_LN2: f64 = 0.6931471805599453;

/// DMath.log2: exact on powers of two, else log(x) / ln 2.
pub fn log2(x: f64) -> f64 {
    if x > 0.0 && x < f64::INFINITY {
        let h = hi(x);
        if (h & 0x000fffff) == 0 && lo(x) == 0 && h >= 0x00100000 {
            return ((h >> 20) - 1023) as f64;
        }
    }
    log(x) / JS_LN2
}

// ---- pow (e_pow.c, openlibm variant) ----
const BP: [f64; 2] = [1.0, 1.5];
const DP_H: [f64; 2] = [0.0, 5.84962487220764160156e-01];
const DP_L: [f64; 2] = [0.0, 1.35003920212974897128e-08];
const TWO53: f64 = 9007199254740992.0;
const L1: f64 = 5.99999999999994648725e-01;
const L2: f64 = 4.28571428578550184252e-01;
const L3: f64 = 3.33333329818377432918e-01;
const L4: f64 = 2.72728123808534006489e-01;
const L5: f64 = 2.30660745775561754067e-01;
const L6: f64 = 2.06975017800338417784e-01;
const LG2_: f64 = 6.93147180559945286227e-01;
const LG2_H: f64 = 6.93147182464599609375e-01;
const LG2_L: f64 = -1.90465429995776804525e-09;
const OVT: f64 = 8.0085662595372944372e-17;
const CP: f64 = 9.61796693925975554329e-01;
const CP_H: f64 = 9.61796700954437255859e-01;
const CP_L: f64 = -7.02846165095275826516e-09;
const IVLN2: f64 = 1.44269504088896338700e+00;
const IVLN2_H: f64 = 1.44269502162933349609e+00;
const IVLN2_L: f64 = 1.92596299112661746887e-08;
const P1: f64 = 1.66666666666666019037e-01;
const P2: f64 = -2.77777777770155933842e-03;
const P3: f64 = 6.61375632143793436117e-05;
const P4: f64 = -1.65339022054652515390e-06;
const P5: f64 = 4.13813679705723846039e-08;
const TWOM1000: f64 = 9.33263618503218878990e-302;

fn scalbn(mut x: f64, mut n: i32) -> f64 {
    while n < -1000 {
        x *= TWOM1000;
        n += 1000;
    }
    while n > 1000 {
        x *= 1.0715086071862673e+301;
        n -= 1000;
    }
    x * with_lo(with_hi(0.0, (n + 1023).wrapping_shl(20)), 0)
}

/// DMath.pow.
#[allow(clippy::many_single_char_names)]
pub fn pow(x: f64, y: f64) -> f64 {
    if y.is_nan() {
        return f64::NAN;
    }
    let hx = hi(x);
    let lx = lo(x) as u32;
    let hy = hi(y);
    let ly = lo(y) as u32;
    let mut ix = hx & 0x7fffffff;
    let iy = hy & 0x7fffffff;
    if (iy | ly as i32) == 0 {
        return 1.0;
    }
    if iy == 0x7ff00000 && ly == 0 && ((ix - 0x3ff00000) | lx as i32) == 0 {
        return f64::NAN;
    }
    if hx == 0x3ff00000 && lx == 0 {
        return 1.0;
    }
    if x.is_nan() {
        return f64::NAN;
    }
    let mut yisint = 0;
    if hx < 0 {
        if iy >= 0x43400000 {
            yisint = 2;
        } else if iy >= 0x3ff00000 {
            let k = (iy >> 20) - 0x3ff;
            if k > 20 {
                let s = (52 - k) as u32;
                let j = ly.wrapping_shr(s);
                if j.wrapping_shl(s) == ly {
                    yisint = 2 - (j & 1) as i32;
                }
            } else if ly == 0 {
                let s = (20 - k) as u32;
                let j = iy.wrapping_shr(s);
                if j.wrapping_shl(s) == iy {
                    yisint = 2 - (j & 1);
                }
            }
        }
    }
    if ly == 0 {
        if iy == 0x7ff00000 {
            if ix >= 0x3ff00000 {
                return if hy >= 0 { y } else { 0.0 };
            }
            return if hy < 0 { -y } else { 0.0 };
        }
        if iy == 0x3ff00000 {
            return if hy < 0 { 1.0 / x } else { x };
        }
        if hy == 0x40000000 {
            return x * x;
        }
        if hy == 0x40080000 {
            return x * x * x;
        }
        if hy == 0x40100000 {
            let u = x * x;
            return u * u;
        }
        if hy == 0x3fe00000 && hx >= 0 {
            return x.sqrt();
        }
    }
    let mut ax = x.abs();
    if lx == 0 && (ix == 0x7ff00000 || ix == 0 || ix == 0x3ff00000) {
        let mut z = ax;
        if hy < 0 {
            z = 1.0 / z;
        }
        if hx < 0 {
            if ((ix - 0x3ff00000) | yisint) == 0 {
                z = f64::NAN;
            } else if yisint == 1 {
                z = -z;
            }
        }
        return z;
    }
    let mut n: i32 = ((hx as u32) >> 31) as i32 - 1;
    if (n | yisint) == 0 {
        return f64::NAN;
    }
    let mut sgn = 1.0;
    if (n | (yisint - 1)) == 0 {
        sgn = -1.0;
    }
    let t1;
    let t2;
    if iy > 0x41e00000 {
        if iy > 0x43f00000 {
            if ix <= 0x3fefffff {
                return if hy < 0 { f64::INFINITY } else { 0.0 };
            }
            if ix >= 0x3ff00000 {
                return if hy > 0 { f64::INFINITY } else { 0.0 };
            }
        }
        if ix < 0x3fefffff {
            return if hy < 0 { sgn * f64::INFINITY } else { sgn * 0.0 };
        }
        if ix > 0x3ff00000 {
            return if hy > 0 { sgn * f64::INFINITY } else { sgn * 0.0 };
        }
        let t = ax - 1.0;
        let w = (t * t) * (0.5 - t * (0.3333333333333333333333 - t * 0.25));
        let u = IVLN2_H * t;
        let v = t * IVLN2_L - w * IVLN2;
        t1 = with_lo(u + v, 0);
        t2 = v - (t1 - u);
    } else {
        n = 0;
        if ix < 0x00100000 {
            ax *= TWO53;
            n -= 53;
            ix = hi(ax);
        }
        n += (ix >> 20) - 0x3ff;
        let j = ix & 0x000fffff;
        let k: usize;
        ix = j | 0x3ff00000;
        if j <= 0x3988e {
            k = 0;
        } else if j < 0xbb67a {
            k = 1;
        } else {
            k = 0;
            n += 1;
            ix -= 0x00100000;
        }
        ax = with_hi(ax, ix);
        let mut u = ax - BP[k];
        let mut v = 1.0 / (ax + BP[k]);
        let ss = u * v;
        let s_h = with_lo(ss, 0);
        let mut t_h = with_lo(with_hi(0.0, ((ix >> 1) | 0x20000000) + 0x00080000 + ((k as i32) << 18)), 0);
        let mut t_l = ax - (t_h - BP[k]);
        let s_l = v * ((u - s_h * t_h) - s_h * t_l);
        let mut s2 = ss * ss;
        let mut r = s2 * s2 * (L1 + s2 * (L2 + s2 * (L3 + s2 * (L4 + s2 * (L5 + s2 * L6)))));
        r += s_l * (s_h + ss);
        s2 = s_h * s_h;
        t_h = with_lo(3.0 + s2 + r, 0);
        t_l = r - ((t_h - 3.0) - s2);
        u = s_h * t_h;
        v = s_l * t_h + t_l * ss;
        let p_h = with_lo(u + v, 0);
        let p_l = v - (p_h - u);
        let z_h = CP_H * p_h;
        let z_l = CP_L * p_h + p_l * CP + DP_L[k];
        let t = n as f64;
        t1 = with_lo(((z_h + z_l) + DP_H[k]) + t, 0);
        t2 = z_l - (((t1 - t) - DP_H[k]) - z_h);
    }
    let y1 = with_lo(y, 0);
    let p_l = (y - y1) * t1 + y * t2;
    let mut p_h = y1 * t1;
    let mut z = p_l + p_h;
    let mut j = hi(z);
    let i0 = lo(z);
    if j >= 0x40900000 {
        if ((j - 0x40900000) | i0) != 0 {
            return sgn * f64::INFINITY;
        }
        if p_l + OVT > z - p_h {
            return sgn * f64::INFINITY;
        }
    } else if (j & 0x7fffffff) >= 0x4090cc00 {
        if (((j as i64 - 0xc090cc00i64) as i32) | i0) != 0 {
            return sgn * 0.0;
        }
        if p_l <= z - p_h {
            return sgn * 0.0;
        }
    }
    let i = j & 0x7fffffff;
    let mut k = (i >> 20) - 0x3ff;
    n = 0;
    if i > 0x3fe00000 {
        n = j.wrapping_add(0x00100000i32.wrapping_shr((k + 1) as u32));
        k = ((n & 0x7fffffff) >> 20) - 0x3ff;
        let t = with_lo(with_hi(0.0, n & !(0x000fffffi32.wrapping_shr(k as u32))), 0);
        n = ((n & 0x000fffff) | 0x00100000).wrapping_shr((20 - k) as u32);
        if j < 0 {
            n = -n;
        }
        p_h -= t;
    }
    let mut t = with_lo(p_l + p_h, 0);
    let u = t * LG2_H;
    let v = (p_l - (t - p_h)) * LG2_ + t * LG2_L;
    z = u + v;
    let w = v - (z - u);
    t = z * z;
    let t1b = z - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
    let r = (z * t1b) / (t1b - 2.0) - (w + z * w);
    z = 1.0 - (r - z);
    j = hi(z).wrapping_add(n.wrapping_shl(20));
    if (j >> 20) <= 0 {
        z = scalbn(z, n);
    } else {
        z = with_hi(z, j);
    }
    sgn * z
}

/// JS Math.round: the nearest integer, ties toward +∞, -0 kept for
/// (-0.5, -0].
pub fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let r = x.floor();
    let res = if x - r >= 0.5 { r + 1.0 } else { r };
    if res == 0.0 && (x < 0.0 || (x == 0.0 && x.is_sign_negative())) {
        return -0.0;
    }
    res
}

/// DMath.hypot(a, b): scaled sum of squares, then one sqrt.
pub fn hypot2(a: f64, b: f64) -> f64 {
    let (x, y) = (a.abs(), b.abs());
    if x == f64::INFINITY || y == f64::INFINITY {
        return f64::INFINITY;
    }
    if x.is_nan() || y.is_nan() {
        return f64::NAN;
    }
    let m = if y > x { y } else { x };
    if m == 0.0 {
        return 0.0;
    }
    let r0 = a / m;
    let r1 = b / m;
    let mut s = 0.0;
    s += r0 * r0;
    s += r1 * r1;
    m * s.sqrt()
}

// ---- exp (e_exp.c), as src/det-math.js ----
const EXP_LN2HI: f64 = 6.93147180369123816490e-01;
const EXP_LN2LO: f64 = 1.90821492927058770002e-10;
const EXP_INVLN2: f64 = 1.44269504088896338700e+00;

/// DMath.exp.
#[allow(clippy::many_single_char_names)]
pub fn exp(mut x: f64) -> f64 {
    let h = hi(x);
    let xsb = (h >> 31) & 1;
    let hx = h & 0x7fffffff;
    if x.is_nan() {
        return f64::NAN;
    }
    if hx >= 0x40862e42 {
        if hx >= 0x7ff00000 {
            return if xsb == 0 { x } else { 0.0 };
        }
        if x > 7.09782712893383973096e+02 {
            return f64::INFINITY;
        }
        if x < -7.45133219101941108420e+02 {
            return 0.0;
        }
    }
    let mut hi_ = 0.0;
    let mut lo_ = 0.0;
    let mut k: i32 = 0;
    if hx > 0x3fd62e42 {
        if hx < 0x3ff0a2b2 {
            hi_ = x - if xsb == 1 { -EXP_LN2HI } else { EXP_LN2HI };
            lo_ = if xsb == 1 { -EXP_LN2LO } else { EXP_LN2LO };
            k = 1 - xsb - xsb;
        } else {
            let t = EXP_INVLN2 * x + if xsb == 1 { -0.5 } else { 0.5 };
            // JS `| 0` (ToInt32)
            k = t as i64 as i32;
            let kf = k as f64;
            hi_ = x - kf * EXP_LN2HI;
            lo_ = kf * EXP_LN2LO;
        }
        x = hi_ - lo_;
    } else if hx < 0x3e300000 {
        return 1.0 + x;
    }
    let t = x * x;
    let c = x - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
    if k == 0 {
        return 1.0 - ((x * c) / (c - 2.0) - x);
    }
    let y = 1.0 - ((lo_ - (x * c) / (2.0 - c)) - hi_);
    if k >= -1021 {
        return with_hi(y, hi(y).wrapping_add(k.wrapping_shl(20)));
    }
    with_hi(y, hi(y).wrapping_add((k + 1000).wrapping_shl(20))) * TWOM1000
}
