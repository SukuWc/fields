//! Phase 2a: the per-step hot path of RefinementDomain (src/boltzmann.js) on
//! WASM lattices: coarse→fine ghost injection (injectFromCoarse: Eq. 29/34/
//! 38/39 with the f_neq decomposition), the t-state ghost snapshot, its
//! restore and the t+½ interpolation (§3.5), and fine→coarse restriction
//! (averageToCoarse: Eq. 30/33). Since phase 2b the ghost plan comes from
//! topo.rs (classify); which coarse cells a domain owns is still a JS list.
//!
//! Same rule as kernel.rs: every expression keeps the JS operand order,
//! including JS's `x + 0` terms (they turn -0 into +0), so results are
//! bit-identical.

use crate::kernel::set_equil;
use crate::kernel::Lattice;
use crate::kernel::FOUR9THS;
use crate::kernel::ONE36TH;
use crate::kernel::ONE9TH;
use crate::kernel::P;
use crate::kernel::RHO;
use crate::kernel::UX;
use crate::kernel::UY;

/// JS POP_KEYS order (f0, fN, fS, fE, fW, fNE, fNW, fSE, fSW) → field index.
pub const POP: [usize; 9] = [0, 1, 2, 3, 4, 5, 7, 6, 8];
/// Plan entry per ghost: [cell index, kind, a0, a1, a2, a3, hx, hy].
pub const PLAN: usize = 8;
pub const ROLE_FLUID: u8 = 1;

pub struct Amr {
    pub plan: Vec<f64>,
    pub snap: Vec<f64>,
    pub role: Vec<u8>,
    pub rlist: Vec<u32>,
    /// Phase 2b topology (topo.rs): the JS mask (parent cells of the window),
    /// its one-cell dilation, and the ghost / fluid cell lists from classify.
    pub mask: Vec<u8>,
    pub solid: Vec<u8>,
    pub ghost: Vec<u32>,
    pub fluid: Vec<u32>,
    /// Cells to fill from the parent (setMask enterers).
    pub list: Vec<u32>,
    /// Phase 2b-2 (tree.rs): the window as of the last classify (corners in
    /// parent cells, cx1 / cy1 exclusive; has_mask false = whole rectangle)
    /// and its stream list.
    pub cx0: i64,
    pub cy0: i64,
    pub cx1: i64,
    pub cy1: i64,
    pub has_mask: bool,
    pub stream: Vec<u32>,
    /// setMask's next mask, uploaded before amr_set_mask.
    pub next: Vec<u8>,
    /// Phase 2b-3 (force.rs): pending energy injections [fi, fj, fx, fy]
    /// and the capped kicks of the last apply.
    pub inj: Vec<f64>,
    pub caps: u32,
}

impl Amr {
    pub fn new() -> Self {
        Amr {
            plan: Vec::new(),
            snap: Vec::new(),
            role: Vec::new(),
            rlist: Vec::new(),
            mask: Vec::new(),
            solid: Vec::new(),
            ghost: Vec::new(),
            fluid: Vec::new(),
            list: Vec::new(),
            cx0: 0,
            cy0: 0,
            cx1: 0,
            cy1: 0,
            has_mask: false,
            stream: Vec::new(),
            next: Vec::new(),
            inj: Vec::new(),
            caps: 0,
        }
    }
    pub fn ghosts(&self) -> usize {
        self.plan.len() / PLAN
    }
}

impl Default for Amr {
    fn default() -> Self {
        Self::new()
    }
}

/// computeEquil(ux, uy, rho) in POP_KEYS order.
#[inline(always)]
fn equil_pop(ux: f64, uy: f64, rho: f64) -> [f64; 9] {
    let ux3 = 3.0 * ux;
    let uy3 = 3.0 * uy;
    let ux2 = ux * ux;
    let uy2 = uy * uy;
    let uxuy2 = 2.0 * ux * uy;
    let u2 = ux2 + uy2;
    let u215 = 1.5 * u2;
    [
        FOUR9THS * rho * (1.0 - u215),
        ONE9TH * rho * (1.0 + uy3 + 4.5 * uy2 - u215),                 // fN
        ONE9TH * rho * (1.0 - uy3 + 4.5 * uy2 - u215),                 // fS
        ONE9TH * rho * (1.0 + ux3 + 4.5 * ux2 - u215),                 // fE
        ONE9TH * rho * (1.0 - ux3 + 4.5 * ux2 - u215),                 // fW
        ONE36TH * rho * (1.0 + ux3 + uy3 + 4.5 * (u2 + uxuy2) - u215), // fNE
        ONE36TH * rho * (1.0 - ux3 + uy3 + 4.5 * (u2 - uxuy2) - u215), // fNW
        ONE36TH * rho * (1.0 + ux3 - uy3 + 4.5 * (u2 - uxuy2) - u215), // fSE
        ONE36TH * rho * (1.0 - ux3 - uy3 + 4.5 * (u2 + uxuy2) - u215), // fSW
    ]
}

/// _decomposeNode: [rho, ux, uy, f_p - f_p^eq (POP order)]; idx < 0 or a
/// non-finite node gives [1, 0, ...].
#[inline(always)]
unsafe fn decompose(p: &P, idx: f64) -> [f64; 12] {
    let mut out = [0.0f64; 12];
    out[0] = 1.0;
    if idx < 0.0 {
        return out;
    }
    let k = idx as usize;
    let rho = p.g(RHO, k);
    let ux = p.g(UX, k);
    let uy = p.g(UY, k);
    if !rho.is_finite() || !ux.is_finite() || !uy.is_finite() {
        return out;
    }
    let eq = equil_pop(ux, uy, rho);
    out[0] = rho;
    out[1] = ux;
    out[2] = uy;
    for q in 0..9 {
        out[3 + q] = p.g(POP[q], k) - eq[q];
    }
    out
}

/// _writeDecomposed(cell, state) with scale = ω_c / (2ω_f).
#[inline(always)]
unsafe fn write_decomposed(p: &P, k: usize, s: &[f64; 12], scale: f64) {
    let (rho, ux, uy) = (s[0], s[1], s[2]);
    if !rho.is_finite() || !ux.is_finite() || !uy.is_finite() {
        set_equil(p, k, 0.0, 0.0, 1.0);
        return;
    }
    let eq = equil_pop(ux, uy, rho);
    for q in 0..9 {
        let neq = s[3 + q];
        if !neq.is_finite() {
            set_equil(p, k, 0.0, 0.0, 1.0);
            return;
        }
        p.s(POP[q], k, eq[q] + scale * neq);
    }
    p.s(RHO, k, rho);
    p.s(UX, k, ux);
    p.s(UY, k, uy);
}

/// injectFromCoarse along the interface, from the ghost plan (built by
/// topo::classify, or uploaded by RefinementDomain._amrBuildPlan).
pub fn inject(a: &Amr, dom: &mut Lattice, par: &mut Lattice, scale: f64) {
    let d = dom.ptrs();
    let pp = par.ptrs();
    unsafe {
        for e in a.plan.chunks_exact(PLAN) {
            inject_one(&pp, &d, e, scale);
        }
    }
}

/// _injectGhostCell for one plan entry [cell, kind, a0..a3, hx, hy].
#[inline(always)]
pub(crate) unsafe fn inject_one(pp: &P, d: &P, e: &[f64], scale: f64) {
    let k = e[0] as usize;
    let kind = e[1] as u32;
    let mut out = [0.0f64; 12];
    if kind == 0 {
        out = decompose(pp, e[2]);
    } else if kind == 1 {
        let s00 = decompose(pp, e[2]);
        let s10 = decompose(pp, e[3]);
        let s01 = decompose(pp, e[4]);
        let s11 = decompose(pp, e[5]);
        let (hx, hy) = (e[6], e[7]);
        for q in 0..12 {
            out[q] = s00[q] * (1.0 - hx) * (1.0 - hy) + s10[q] * hx * (1.0 - hy)
                + s01[q] * (1.0 - hx) * hy + s11[q] * hx * hy;
        }
    } else {
        // _cubic1d: a0..a3 are the samples at i-1, i, i+1, i+2; < -1.5 = not on the interface.
        let (ha, hb, hc, hd) = (e[2] > -1.5, e[3] > -1.5, e[4] > -1.5, e[5] > -1.5);
        let sm = if ha { decompose(pp, e[2]) } else { [0.0; 12] };
        let s0 = if hb { decompose(pp, e[3]) } else { [0.0; 12] };
        let s1 = if hc { decompose(pp, e[4]) } else { [0.0; 12] };
        let sp = if hd { decompose(pp, e[5]) } else { [0.0; 12] };
        if ha && hb && hc && hd {
            for q in 0..12 {
                out[q] = 9.0 / 16.0 * s0[q] + 9.0 / 16.0 * s1[q] + -1.0 / 16.0 * sm[q] + -1.0 / 16.0 * sp[q];
            }
        } else if hb && hc && hd {
            for q in 0..12 {
                out[q] = 3.0 / 8.0 * s0[q] + 3.0 / 4.0 * s1[q] + -1.0 / 8.0 * sp[q] + 0.0;
            }
        } else if ha && hb && hc {
            for q in 0..12 {
                out[q] = 3.0 / 4.0 * s0[q] + 3.0 / 8.0 * s1[q] + -1.0 / 8.0 * sm[q] + 0.0;
            }
        } else if hb && hc {
            for q in 0..12 {
                out[q] = 0.5 * s0[q] + 0.5 * s1[q] + 0.0 + 0.0;
            }
        } else if hb {
            for q in 0..12 {
                out[q] = 1.0 * s0[q] + 0.0 + 0.0 + 0.0;
            }
        } else if hc {
            for q in 0..12 {
                out[q] = 1.0 * s1[q] + 0.0 + 0.0 + 0.0;
            }
        }
    }
    write_decomposed(d, k, &out, scale);
}

/// saveCoarseBoundary's snapshot: 9 populations (POP order), rho, ux, uy per ghost.
pub fn snapshot(a: &mut Amr, dom: &mut Lattice) {
    let d = dom.ptrs();
    let n = a.ghosts();
    unsafe {
        for g in 0..n {
            let k = a.plan[g * PLAN] as usize;
            let b = g * 12;
            for q in 0..9 {
                a.snap[b + q] = d.g(POP[q], k);
            }
            a.snap[b + 9] = d.g(RHO, k);
            a.snap[b + 10] = d.g(UX, k);
            a.snap[b + 11] = d.g(UY, k);
        }
    }
}

/// _restoreGhostFromSnapshot.
pub fn restore(a: &Amr, dom: &mut Lattice) {
    let d = dom.ptrs();
    unsafe {
        for g in 0..a.ghosts() {
            let k = a.plan[g * PLAN] as usize;
            let b = g * 12;
            for q in 0..9 {
                d.s(POP[q], k, a.snap[b + q]);
            }
            d.s(RHO, k, a.snap[b + 9]);
            d.s(UX, k, a.snap[b + 10]);
            d.s(UY, k, a.snap[b + 11]);
        }
    }
}

/// _interpolateGhostCells(alpha).
pub fn interpolate(a: &Amr, dom: &mut Lattice, alpha: f64) {
    let d = dom.ptrs();
    let beta = 1.0 - alpha;
    unsafe {
        for g in 0..a.ghosts() {
            let k = a.plan[g * PLAN] as usize;
            let b = g * 12;
            let rho_t = a.snap[b + 9];
            let ux_t = a.snap[b + 10];
            let uy_t = a.snap[b + 11];
            let feq_t = equil_pop(ux_t, uy_t, rho_t);
            let (grho, gux, guy) = (d.g(RHO, k), d.g(UX, k), d.g(UY, k));
            let feq1 = equil_pop(gux, guy, grho);
            let rho = beta * rho_t + alpha * grho;
            let ux = beta * ux_t + alpha * gux;
            let uy = beta * uy_t + alpha * guy;
            let feq = equil_pop(ux, uy, rho);
            for q in 0..9 {
                let f = POP[q];
                let fneq = beta * (a.snap[b + q] - feq_t[q]) + alpha * (d.g(f, k) - feq1[q]);
                d.s(f, k, feq[q] + fneq);
            }
            d.s(RHO, k, rho);
            d.s(UX, k, ux);
            d.s(UY, k, uy);
        }
    }
}

// NEQ_DIRS order: f0, fE, fW, fN, fS, fNE, fNW, fSE, fSW.
const NEQ_F: [usize; 9] = [0, 3, 4, 1, 2, 5, 7, 6, 8];
const NEQ_CX: [f64; 9] = [0.0, 1.0, -1.0, 0.0, 0.0, 1.0, -1.0, 1.0, -1.0];
const NEQ_CY: [f64; 9] = [0.0, 0.0, 0.0, 1.0, -1.0, 1.0, 1.0, -1.0, -1.0];
const NEQ_W: [f64; 9] = [FOUR9THS, ONE9TH, ONE9TH, ONE9TH, ONE9TH, ONE36TH, ONE36TH, ONE36TH, ONE36TH];

/// averageToCoarse over the entries of rlist (fi0, fj0, coarse index), which
/// JS fills with the cells this domain masks and owns, in its loop order.
/// scale = 2ω_f / ω_c.
pub fn restrict(a: &Amr, n: usize, dom: &mut Lattice, par: &mut Lattice, scale: f64) {
    let (w, h) = (dom.w as i64, dom.h as i64);
    let d = dom.ptrs();
    let pp = par.ptrs();
    let role = &a.role;
    unsafe {
        'cells: for e in a.rlist[..3 * n].chunks_exact(3) {
            let (fi0, fj0, ck) = (e[0] as i64, e[1] as i64, e[2] as usize);
            let c = (fi0 + fj0 * w) as usize;
            let rho = d.g(RHO, c);
            let ux = d.g(UX, c);
            let uy = d.g(UY, c);
            if !(rho > 1e-6) || !rho.is_finite() {
                continue;
            }
            if !ux.is_finite() || !uy.is_finite() {
                continue;
            }
            let mut acc = [0.0f64; 9];
            for dj in -1..=1i64 {
                let fj = fj0 + dj;
                for di in -1..=1i64 {
                    let fi = fi0 + di;
                    if fi < 0 || fj < 0 || fi >= w || fj >= h {
                        continue 'cells;
                    }
                    let k = (fi + fj * w) as usize;
                    if role.is_empty() || role[k] != ROLE_FLUID {
                        continue 'cells;
                    }
                    let crho = d.g(RHO, k);
                    if !(crho > 1e-6) || !crho.is_finite() {
                        continue 'cells;
                    }
                    let (cux, cuy) = (d.g(UX, k), d.g(UY, k));
                    if !cux.is_finite() || !cuy.is_finite() {
                        continue 'cells;
                    }
                    // addNeq
                    let ux3 = 3.0 * cux;
                    let uy3 = 3.0 * cuy;
                    let ux2 = cux * cux;
                    let uy2 = cuy * cuy;
                    let uxuy2 = 2.0 * cux * cuy;
                    let u2 = ux2 + uy2;
                    let u215 = 1.5 * u2;
                    let r1 = ONE9TH * crho;
                    let r36 = ONE36TH * crho;
                    acc[0] += d.g(0, k) - FOUR9THS * crho * (1.0 - u215);
                    acc[1] += d.g(3, k) - r1 * (1.0 + ux3 + 4.5 * ux2 - u215);
                    acc[2] += d.g(4, k) - r1 * (1.0 - ux3 + 4.5 * ux2 - u215);
                    acc[3] += d.g(1, k) - r1 * (1.0 + uy3 + 4.5 * uy2 - u215);
                    acc[4] += d.g(2, k) - r1 * (1.0 - uy3 + 4.5 * uy2 - u215);
                    acc[5] += d.g(5, k) - r36 * (1.0 + ux3 + uy3 + 4.5 * (u2 + uxuy2) - u215);
                    acc[6] += d.g(7, k) - r36 * (1.0 - ux3 + uy3 + 4.5 * (u2 - uxuy2) - u215);
                    acc[7] += d.g(6, k) - r36 * (1.0 + ux3 - uy3 + 4.5 * (u2 - uxuy2) - u215);
                    acc[8] += d.g(8, k) - r36 * (1.0 - ux3 - uy3 + 4.5 * (u2 + uxuy2) - u215);
                }
            }
            let inv = 1.0 / 9.0;
            for v in acc.iter_mut() {
                *v *= inv;
            }
            // stripNeqAcc
            let (mut dm, mut jx, mut jy) = (0.0f64, 0.0f64, 0.0f64);
            for i in 0..9 {
                dm += acc[i];
                jx += NEQ_CX[i] * acc[i];
                jy += NEQ_CY[i] * acc[i];
            }
            for i in 0..9 {
                acc[i] -= NEQ_W[i] * (dm + 3.0 * (NEQ_CX[i] * jx + NEQ_CY[i] * jy));
            }
            let ux3 = 3.0 * ux;
            let uy3 = 3.0 * uy;
            let ux2 = ux * ux;
            let uy2 = uy * uy;
            let uxuy2 = 2.0 * ux * uy;
            let u2 = ux2 + uy2;
            let u215 = 1.5 * u2;
            let r1 = ONE9TH * rho;
            let r36 = ONE36TH * rho;
            pp.s(0, ck, FOUR9THS * rho * (1.0 - u215) + scale * acc[0]);
            pp.s(3, ck, r1 * (1.0 + ux3 + 4.5 * ux2 - u215) + scale * acc[1]);
            pp.s(4, ck, r1 * (1.0 - ux3 + 4.5 * ux2 - u215) + scale * acc[2]);
            pp.s(1, ck, r1 * (1.0 + uy3 + 4.5 * uy2 - u215) + scale * acc[3]);
            pp.s(2, ck, r1 * (1.0 - uy3 + 4.5 * uy2 - u215) + scale * acc[4]);
            pp.s(5, ck, r36 * (1.0 + ux3 + uy3 + 4.5 * (u2 + uxuy2) - u215) + scale * acc[5]);
            pp.s(7, ck, r36 * (1.0 - ux3 + uy3 + 4.5 * (u2 - uxuy2) - u215) + scale * acc[6]);
            pp.s(6, ck, r36 * (1.0 + ux3 - uy3 + 4.5 * (u2 - uxuy2) - u215) + scale * acc[7]);
            pp.s(8, ck, r36 * (1.0 - ux3 - uy3 + 4.5 * (u2 + uxuy2) - u215) + scale * acc[8]);
            pp.s(RHO, ck, rho);
            pp.s(UX, ck, ux);
            pp.s(UY, ck, uy);
        }
    }
    let _ = NEQ_F;
}
