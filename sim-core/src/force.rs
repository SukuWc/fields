//! Phase 2b-3: the fine-level energy kick (src/boltzmann.js
//! RefinementDomain._applyForceFineCell and addMomentum), applied for every
//! pending injection before each fine substep. JS uploads the pending list
//! (amr_inj_buf) once per step; the root's force tallies come back as counts.
//!
//! Same operand order as JS, so the populations are bit-identical.

use crate::amr::Amr;
use crate::amr::POP;
use crate::dmath;
use crate::kernel::Lattice;
use crate::kernel::FOUR9THS;
use crate::kernel::ONE36TH;
use crate::kernel::ONE9TH;
use crate::kernel::RHO;
use crate::kernel::UX;
use crate::kernel::UY;

/// computeEquil in JS POP_KEYS order (f0, fN, fS, fE, fW, fNE, fNW, fSE, fSW).
#[inline(always)]
fn equil(ux: f64, uy: f64, rho: f64) -> [f64; 9] {
    let ux3 = 3.0 * ux;
    let uy3 = 3.0 * uy;
    let ux2 = ux * ux;
    let uy2 = uy * uy;
    let uxuy2 = 2.0 * ux * uy;
    let u2 = ux2 + uy2;
    let u215 = 1.5 * u2;
    [
        FOUR9THS * rho * (1.0 - u215),
        ONE9TH * rho * (1.0 + uy3 + 4.5 * uy2 - u215),
        ONE9TH * rho * (1.0 - uy3 + 4.5 * uy2 - u215),
        ONE9TH * rho * (1.0 + ux3 + 4.5 * ux2 - u215),
        ONE9TH * rho * (1.0 - ux3 + 4.5 * ux2 - u215),
        ONE36TH * rho * (1.0 + ux3 + uy3 + 4.5 * (u2 + uxuy2) - u215),
        ONE36TH * rho * (1.0 - ux3 + uy3 + 4.5 * (u2 - uxuy2) - u215),
        ONE36TH * rho * (1.0 + ux3 - uy3 + 4.5 * (u2 - uxuy2) - u215),
        ONE36TH * rho * (1.0 - ux3 - uy3 + 4.5 * (u2 + uxuy2) - u215),
    ]
}

/// addMomentum(cell k, fx, fy).
pub fn add_momentum(lat: &mut Lattice, k: usize, fx: f64, fy: f64) {
    if !fx.is_finite() || !fy.is_finite() {
        return;
    }
    let rho = lat.fields[RHO][k];
    if !(rho > 1e-6) || !rho.is_finite() {
        return;
    }
    let ux = lat.fields[UX][k];
    let uy = lat.fields[UY][k];
    if !ux.is_finite() || !uy.is_finite() {
        return;
    }
    if fx == 0.0 && fy == 0.0 {
        return;
    }
    let nux = ux + fx / rho;
    let nuy = uy + fy / rho;
    if !nux.is_finite() || !nuy.is_finite() {
        return;
    }
    let a = equil(ux, uy, rho);
    let b = equil(nux, nuy, rho);
    for q in 0..9 {
        let f = &mut lat.fields[POP[q]][k];
        *f += b[q] - a[q];
    }
    lat.fields[UX][k] = nux;
    lat.fields[UY][k] = nuy;
}

/// The pending list [fi, fj, fx, fy] × n, once per substep:
/// _applyForceFineCell for each, in order. Returns the kicks that reached a
/// fluid cell (forceApplies); the capped ones are in `a.caps`.
pub fn apply_injections(a: &mut Amr, lat: &mut Lattice, dx: f64) -> u32 {
    let (w, h) = (lat.w as f64, lat.h as f64);
    let mut applies = 0u32;
    let mut caps = 0u32;
    let inj = std::mem::take(&mut a.inj);
    for e in inj.chunks_exact(4) {
        let (fi, fj) = (e[0], e[1]);
        // latticeCell: integers inside the grid.
        if fi.fract() != 0.0 || fj.fract() != 0.0 || !(fi >= 0.0 && fj >= 0.0 && fi < w && fj < h) {
            continue;
        }
        let k = fi as usize + fj as usize * lat.w;
        if lat.barrier[k] != 0 {
            continue;
        }
        let mut s = 1.0 / dx;
        let speed = dmath::hypot2(lat.fields[UX][k], lat.fields[UY][k]);
        if speed > 0.32 {
            s *= 0.32 / speed;
            caps += 1;
        }
        applies += 1;
        add_momentum(lat, k, e[2] * s, e[3] * s);
    }
    a.inj = inj;
    a.caps = caps;
    applies
}
