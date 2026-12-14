//! Root lattice kernels. See lib.rs for the field layout and the bit-identity
//! rules. `step_ref` is the JS order (all collides, all streams, all bounces,
//! all consolidates over the masked cells); `step_fused` runs the same four
//! operations as a row pipeline (collide row y, stream y-1, bounce y-2,
//! consolidate y-3), so a cell's data is touched while it is still in cache.
//! Both give the same bits: each operation still sees exactly the values it
//! sees in the JS order (proof in the comments of `step_fused`).

pub const FOUR9THS: f64 = 4.0 / 9.0;
pub const ONE9TH: f64 = 1.0 / 9.0;
pub const ONE36TH: f64 = 1.0 / 36.0;

pub const F0: usize = 0;
pub const FN: usize = 1;
pub const FS: usize = 2;
pub const FE: usize = 3;
pub const FW: usize = 4;
pub const FNE: usize = 5;
pub const FSE: usize = 6;
pub const FNW: usize = 7;
pub const FSW: usize = 8;
/// Incoming buffer of population d (1..=8).
pub const IN: usize = 8;
pub const RHO: usize = 17;
pub const UX: usize = 18;
pub const UY: usize = 19;
pub const CURL: usize = 20;
pub const NFIELDS: usize = 21;

pub struct Lattice {
    pub w: usize,
    pub h: usize,
    pub fields: Vec<Vec<f64>>,
    pub barrier: Vec<u8>,
    /// 1 = in the JS `streamCells` list (collided and streamed this step).
    pub mask: Vec<u8>,
    /// Root stream / interior lists from tree::root_stream (phase 2b-2).
    pub stream: Vec<u32>,
    pub interior: Vec<u32>,
}

/// Raw field pointers for the duration of one step (21 disjoint arrays).
pub(crate) struct P(pub(crate) [*mut f64; NFIELDS]);

impl P {
    #[inline(always)]
    pub(crate) unsafe fn g(&self, f: usize, k: usize) -> f64 {
        *self.0[f].add(k)
    }
    #[inline(always)]
    pub(crate) unsafe fn s(&self, f: usize, k: usize, v: f64) {
        *self.0[f].add(k) = v;
    }
}

impl Lattice {
    pub fn new(w: usize, h: usize) -> Self {
        let n = w * h;
        Lattice {
            w,
            h,
            fields: (0..NFIELDS).map(|_| vec![0.0; n]).collect(),
            barrier: vec![0; n],
            mask: vec![0; n],
            stream: Vec::new(),
            interior: Vec::new(),
        }
    }

    pub(crate) fn ptrs(&mut self) -> P {
        let mut a = [core::ptr::null_mut(); NFIELDS];
        for (i, v) in self.fields.iter_mut().enumerate() {
            a[i] = v.as_mut_ptr();
        }
        P(a)
    }

    pub fn step_ref(&mut self, omega: f64) {
        let (w, h) = (self.w, self.h);
        if w < 3 || h < 3 {
            return;
        }
        let p = self.ptrs();
        let m = &self.mask;
        let b = &self.barrier;
        unsafe {
            for y in 1..h - 1 {
                collide_row(&p, m, w, y, omega);
            }
            for y in 1..h - 1 {
                stream_row(&p, m, w, y);
            }
            for y in 1..h - 1 {
                bounce_row(&p, m, b, w, y);
            }
            for y in 1..h - 1 {
                consolidate_row(&p, m, w, y);
            }
        }
    }

    /// Same result as `step_ref`. Pipeline at iteration y: collide(y),
    /// stream(y-1), bounce(y-2), consolidate(y-3), rows clipped to the interior.
    /// - stream(r) reads f of rows r-1..r+1: all collided (r+1 at this
    ///   iteration), none consolidated yet (consolidate(r-1) runs 2 later).
    /// - bounce(r) reads fin of row r and writes fin of rows r-1..r+1: their
    ///   streams are done (stream(r+1) ran last iteration), bounces run in
    ///   row-major order as in the JS, and consolidate(r-1) runs after it.
    /// - consolidate(r) needs every bounce that writes row r (rows r-1..r+1):
    ///   bounce(r+1) runs one iteration earlier.
    pub fn step_fused(&mut self, omega: f64) {
        let (w, h) = (self.w, self.h);
        if w < 3 || h < 3 {
            return;
        }
        let p = self.ptrs();
        let m = &self.mask;
        let b = &self.barrier;
        let last = h - 2;
        unsafe {
            for y in 1..=last + 3 {
                if y <= last {
                    collide_row(&p, m, w, y, omega);
                }
                if y >= 2 && y - 1 <= last {
                    stream_row(&p, m, w, y - 1);
                }
                if y >= 3 && y - 2 <= last {
                    bounce_row(&p, m, b, w, y - 2);
                }
                if y >= 4 && y - 3 <= last {
                    consolidate_row(&p, m, w, y - 3);
                }
            }
        }
    }

    /// SimulationCell.calculate_curl for every interior cell:
    /// curl = nbE.uy - nbW.uy - nbN.ux + nbS.ux.
    pub fn curl(&mut self) {
        let (w, h) = (self.w, self.h);
        if w < 3 || h < 3 {
            return;
        }
        let p = self.ptrs();
        unsafe {
            for y in 1..h - 1 {
                for x in 1..w - 1 {
                    let k = x + y * w;
                    let c = p.g(UY, k + 1) - p.g(UY, k - 1) - p.g(UX, k + w) + p.g(UX, k - w);
                    p.s(CURL, k, c);
                }
            }
        }
    }
}

/// SimulationCell.setEquil(ux, uy, rho) with finite arguments.
#[inline(always)]
pub(crate) unsafe fn set_equil(p: &P, k: usize, ux: f64, uy: f64, rho: f64) {
    let ux3 = 3.0 * ux;
    let uy3 = 3.0 * uy;
    let ux2 = ux * ux;
    let uy2 = uy * uy;
    let uxuy2 = 2.0 * ux * uy;
    let u2 = ux2 + uy2;
    let u215 = 1.5 * u2;
    p.s(F0, k, FOUR9THS * rho * (1.0 - u215));
    p.s(FE, k, ONE9TH * rho * (1.0 + ux3 + 4.5 * ux2 - u215));
    p.s(FW, k, ONE9TH * rho * (1.0 - ux3 + 4.5 * ux2 - u215));
    p.s(FN, k, ONE9TH * rho * (1.0 + uy3 + 4.5 * uy2 - u215));
    p.s(FS, k, ONE9TH * rho * (1.0 - uy3 + 4.5 * uy2 - u215));
    p.s(FNE, k, ONE36TH * rho * (1.0 + ux3 + uy3 + 4.5 * (u2 + uxuy2) - u215));
    p.s(FSE, k, ONE36TH * rho * (1.0 + ux3 - uy3 + 4.5 * (u2 - uxuy2) - u215));
    p.s(FNW, k, ONE36TH * rho * (1.0 - ux3 + uy3 + 4.5 * (u2 - uxuy2) - u215));
    p.s(FSW, k, ONE36TH * rho * (1.0 - ux3 - uy3 + 4.5 * (u2 + uxuy2) - u215));
    p.s(RHO, k, rho);
    p.s(UX, k, ux);
    p.s(UY, k, uy);
}

/// SimulationCell.collide(omega).
#[inline(always)]
unsafe fn collide_row(p: &P, m: &[u8], w: usize, y: usize, omega: f64) {
    let row = y * w;
    for x in 1..w - 1 {
        let k = row + x;
        if *m.get_unchecked(k) == 0 {
            continue;
        }
        let f0 = p.g(F0, k);
        let fn_ = p.g(FN, k);
        let fs = p.g(FS, k);
        let fe = p.g(FE, k);
        let fw = p.g(FW, k);
        let fne = p.g(FNE, k);
        let fse = p.g(FSE, k);
        let fnw = p.g(FNW, k);
        let fsw = p.g(FSW, k);
        // JS: f0 + fN + fS + fE + fW + fNW + fNE + fSW + fSE
        let rho = f0 + fn_ + fs + fe + fw + fnw + fne + fsw + fse;
        if !(rho > 1e-6) || !rho.is_finite() {
            set_equil(p, k, 0.0, 0.0, 1.0);
            continue;
        }
        p.s(RHO, k, rho);
        let ux = (fe + fne + fse - fw - fnw - fsw) / rho;
        let uy = (fn_ + fne + fnw - fs - fse - fsw) / rho;
        if !ux.is_finite() || !uy.is_finite() {
            set_equil(p, k, 0.0, 0.0, 1.0);
            continue;
        }
        p.s(UX, k, ux);
        p.s(UY, k, uy);
        let one9thrho = ONE9TH * rho;
        let one36thrho = ONE36TH * rho;
        let ux3 = 3.0 * ux;
        let uy3 = 3.0 * uy;
        let ux2 = ux * ux;
        let uy2 = uy * uy;
        let uxuy2 = 2.0 * ux * uy;
        let u2 = ux2 + uy2;
        let u215 = 1.5 * u2;
        p.s(F0, k, f0 + omega * (FOUR9THS * rho * (1.0 - u215) - f0));
        p.s(FE, k, fe + omega * (one9thrho * (1.0 + ux3 + 4.5 * ux2 - u215) - fe));
        p.s(FW, k, fw + omega * (one9thrho * (1.0 - ux3 + 4.5 * ux2 - u215) - fw));
        p.s(FN, k, fn_ + omega * (one9thrho * (1.0 + uy3 + 4.5 * uy2 - u215) - fn_));
        p.s(FS, k, fs + omega * (one9thrho * (1.0 - uy3 + 4.5 * uy2 - u215) - fs));
        p.s(FNE, k, fne + omega * (one36thrho * (1.0 + ux3 + uy3 + 4.5 * (u2 + uxuy2) - u215) - fne));
        p.s(FSE, k, fse + omega * (one36thrho * (1.0 + ux3 - uy3 + 4.5 * (u2 - uxuy2) - u215) - fse));
        p.s(FNW, k, fnw + omega * (one36thrho * (1.0 - ux3 + uy3 + 4.5 * (u2 - uxuy2) - u215) - fnw));
        p.s(FSW, k, fsw + omega * (one36thrho * (1.0 - ux3 - uy3 + 4.5 * (u2 + uxuy2) - u215) - fsw));
    }
}

/// SimulationCell.stream(): pull each population from its upstream neighbour.
/// y grows north, so north is k + w.
#[inline(always)]
unsafe fn stream_row(p: &P, m: &[u8], w: usize, y: usize) {
    let row = y * w;
    for x in 1..w - 1 {
        let k = row + x;
        if *m.get_unchecked(k) == 0 {
            continue;
        }
        p.s(IN + FN, k, p.g(FN, k - w)); // nbS.fN
        p.s(IN + FS, k, p.g(FS, k + w)); // nbN.fS
        p.s(IN + FE, k, p.g(FE, k - 1)); // nbW.fE
        p.s(IN + FW, k, p.g(FW, k + 1)); // nbE.fW
        p.s(IN + FNE, k, p.g(FNE, k - w - 1)); // nbSW.fNE
        p.s(IN + FNW, k, p.g(FNW, k - w + 1)); // nbSE.fNW
        p.s(IN + FSE, k, p.g(FSE, k + w - 1)); // nbNW.fSE
        p.s(IN + FSW, k, p.g(FSW, k + w + 1)); // nbNE.fSW
    }
}

/// SimulationCell.bounce(): half-way bounce-back into the neighbours, same
/// statement order as the JS (a barrier's later write can read an earlier one).
#[inline(always)]
unsafe fn bounce_row(p: &P, m: &[u8], b: &[u8], w: usize, y: usize) {
    let row = y * w;
    for x in 1..w - 1 {
        let k = row + x;
        if *m.get_unchecked(k) == 0 || *b.get_unchecked(k) == 0 {
            continue;
        }
        p.s(IN + FE, k + 1, p.g(IN + FW, k)); // nbE.fE_in = fW_in
        p.s(IN + FW, k - 1, p.g(IN + FE, k)); // nbW.fW_in = fE_in
        p.s(IN + FN, k + w, p.g(IN + FS, k)); // nbN.fN_in = fS_in
        p.s(IN + FS, k - w, p.g(IN + FN, k)); // nbS.fS_in = fN_in
        p.s(IN + FNE, k + w + 1, p.g(IN + FSW, k)); // nbNE.fNE_in = fSW_in
        p.s(IN + FNW, k + w - 1, p.g(IN + FSE, k)); // nbNW.fNW_in = fSE_in
        p.s(IN + FSE, k - w + 1, p.g(IN + FNW, k)); // nbSE.fSE_in = fNW_in
        p.s(IN + FSW, k - w - 1, p.g(IN + FNE, k)); // nbSW.fSW_in = fNE_in
    }
}

/// SimulationCell.consolidate() + recomputeMacros().
#[inline(always)]
unsafe fn consolidate_row(p: &P, m: &[u8], w: usize, y: usize) {
    let row = y * w;
    for x in 1..w - 1 {
        let k = row + x;
        if *m.get_unchecked(k) == 0 {
            continue;
        }
        for d in 1..9 {
            p.s(d, k, p.g(IN + d, k));
            p.s(IN + d, k, 0.0);
        }
        // JS: f0 + fN + fS + fE + fW + fNE + fNW + fSE + fSW
        let rho = p.g(F0, k) + p.g(FN, k) + p.g(FS, k) + p.g(FE, k) + p.g(FW, k)
            + p.g(FNE, k) + p.g(FNW, k) + p.g(FSE, k) + p.g(FSW, k);
        p.s(RHO, k, rho);
        if rho > 1e-30 {
            p.s(UX, k, (p.g(FE, k) + p.g(FNE, k) + p.g(FSE, k) - p.g(FW, k) - p.g(FNW, k) - p.g(FSW, k)) / rho);
            p.s(UY, k, (p.g(FN, k) + p.g(FNE, k) + p.g(FNW, k) - p.g(FS, k) - p.g(FSE, k) - p.g(FSW, k)) / rho);
        } else {
            p.s(UX, k, 0.0);
            p.s(UY, k, 0.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seeded(w: usize, h: usize) -> Lattice {
        let mut l = Lattice::new(w, h);
        let p = l.ptrs();
        for y in 0..h {
            for x in 0..w {
                let k = x + y * w;
                let ux = 0.08 + 0.01 * (((x * 7 + y * 13) % 17) as f64) / 17.0;
                let uy = 0.005 * ((((x * 3 + y * 5) % 11) as f64) - 5.0) / 5.0;
                unsafe { set_equil(&p, k, ux, uy, 1.0) };
            }
        }
        for y in 1..h - 1 {
            for x in 1..w - 1 {
                let k = x + y * w;
                l.mask[k] = if (x * 5 + y * 3) % 23 == 0 { 0 } else { 1 };
                if x >= w / 4 && x < w / 4 + 3 && y >= h / 2 - 2 && y < h / 2 + 2 {
                    l.barrier[k] = 1;
                }
            }
        }
        l
    }

    #[test]
    fn fused_matches_reference_bit_for_bit() {
        for &(w, h) in &[(3, 3), (5, 4), (17, 11), (64, 40)] {
            let mut a = seeded(w, h);
            let mut b = seeded(w, h);
            for _ in 0..25 {
                a.step_ref(1.6);
                b.step_fused(1.6);
            }
            a.curl();
            b.curl();
            for f in 0..NFIELDS {
                for k in 0..w * h {
                    assert_eq!(a.fields[f][k].to_bits(), b.fields[f][k].to_bits(), "field {f} cell {k} ({w}x{h})");
                }
            }
        }
    }
}
