//! Phase 3: batched velocity / wind sampling and encoder grid sampling
//! (src/boltzmann.js `Boltzmann.get_field_velocity`,
//! `RefinementDomain.getVelocityAt`, src/wind.js `FluidWind.getWind`,
//! src/vector-field.js `encodeVectorGrids`, src/flow-tracers.js `sampleFlowGrid`).
//!
//! Every expression keeps the JS operand order and parenthesisation, so every
//! sampled velocity is bit-identical to the JS reference.

use crate::amr::Amr;
use crate::amr::ROLE_FLUID;
use crate::deposit::DNode;
use crate::deposit::fine_index;
use crate::deposit::js_max;
use crate::deposit::js_min;
use crate::deposit::level_at;
use crate::kernel::Lattice;
use crate::kernel::UX;
use crate::kernel::UY;

pub const FLAG_FLUID: u8 = 0;
pub const FLAG_BARRIER: u8 = 1;
pub const FLAG_HIDDEN: u8 = 2;

#[inline(always)]
fn cell_idx(w: usize, h: usize, i: f64, j: f64) -> Option<usize> {
    if !i.is_finite() || !j.is_finite() || i.fract() != 0.0 || j.fract() != 0.0 {
        return None;
    }
    if i < 0.0 || j < 0.0 || i >= w as f64 || j >= h as f64 {
        return None;
    }
    Some(i as usize + j as usize * w)
}

#[inline(always)]
fn finest_domain_ref<'a>(doms: &'a [DNode], cx: f64, cy: f64) -> Option<&'a DNode> {
    let mut best: Option<&'a DNode> = None;
    let mut best_level = 0.0;
    for n in doms {
        let level = level_at(n, cx, cy);
        if level > 0.0 && level >= best_level {
            best = Some(n);
            best_level = level;
        }
    }
    best
}

#[inline(always)]
fn finest_child_ref<'a>(node: &'a DNode, cx: f64, cy: f64) -> Option<&'a DNode> {
    let mut best: Option<&'a DNode> = None;
    let mut best_level = 0.0;
    for n in &node.kids {
        let level = level_at(n, cx, cy);
        if level > 0.0 && level >= best_level {
            best = Some(n);
            best_level = level;
        }
    }
    best
}

/// RefinementDomain.getVelocityAt(cx_cont, cy_cont).
fn sample_domain_velocity(node: &DNode, cx_cont: f64, cy_cont: f64) -> (f64, f64) {
    let a = node.amr();
    if !cx_cont.is_finite() || !cy_cont.is_finite() {
        return (0.0, 0.0);
    }
    let fi_f = fine_index(a.cx0, cx_cont);
    let fj_f = fine_index(a.cy0, cy_cont);
    if !fi_f.is_finite() || !fj_f.is_finite() {
        return (0.0, 0.0);
    }
    if let Some(child) = finest_child_ref(node, fi_f, fj_f) {
        return sample_domain_velocity(child, fi_f, fj_f);
    }
    let lat = node.lat();
    let (w, h) = (lat.w, lat.h);
    let w_max = (w as f64) - 2.0;
    let h_max = (h as f64) - 2.0;
    let fi0_f = js_max(1.0, js_min(w_max, fi_f.floor()));
    let fj0_f = js_max(1.0, js_min(h_max, fj_f.floor()));
    let fi1_f = js_min(w_max, fi0_f + 1.0);
    let fj1_f = js_min(h_max, fj0_f + 1.0);
    let hf = fi_f - fi0_f;
    let vf = fj_f - fj0_f;

    let Some(k00) = cell_idx(w, h, fi0_f, fj0_f) else { return (0.0, 0.0); };
    let Some(k10) = cell_idx(w, h, fi1_f, fj0_f) else { return (0.0, 0.0); };
    let Some(k01) = cell_idx(w, h, fi0_f, fj1_f) else { return (0.0, 0.0); };
    let Some(k11) = cell_idx(w, h, fi1_f, fj1_f) else { return (0.0, 0.0); };

    let ux = &lat.fields[UX];
    let uy = &lat.fields[UY];
    // Exact JS left-associative multiplication and addition order:
    // c00.ux*(1-hf)*(1-vf) + c10.ux*hf*(1-vf) + c01.ux*(1-hf)*vf + c11.ux*hf*vf
    let vx = ((ux[k00] * (1.0 - hf)) * (1.0 - vf))
        + ((ux[k10] * hf) * (1.0 - vf))
        + ((ux[k01] * (1.0 - hf)) * vf)
        + ((ux[k11] * hf) * vf);
    let vy = ((uy[k00] * (1.0 - hf)) * (1.0 - vf))
        + ((uy[k10] * hf) * (1.0 - vf))
        + ((uy[k01] * (1.0 - hf)) * vf)
        + ((uy[k11] * hf) * vf);
    if !vx.is_finite() || !vy.is_finite() {
        return (0.0, 0.0);
    }
    (vx / 4.0, vy / 4.0)
}

/// Boltzmann.get_field_velocity(worldX, worldY).
pub fn sample_field_velocity(
    root: &Lattice,
    doms: &[DNode],
    res: f64,
    world_x: f64,
    world_y: f64,
) -> (f64, f64) {
    if !world_x.is_finite() || !world_y.is_finite() {
        return (0.0, 0.0);
    }
    let cx_cont = (root.w as f64) / 2.0 + world_x * res;
    let cy_cont = (root.h as f64) / 2.0 + world_y * res;
    if let Some(best) = finest_domain_ref(doms, cx_cont, cy_cont) {
        return sample_domain_velocity(best, cx_cont, cy_cont);
    }
    let x = cx_cont;
    let y = cy_cont;
    let mut x0 = x.floor();
    let mut y0 = y.floor();
    let mut hf = x - x0;
    let mut vf = y - y0;
    if x0 < 0.0 {
        x0 = 0.0;
        hf = 0.0;
    }
    if y0 < 0.0 {
        y0 = 0.0;
        vf = 0.0;
    }
    let w_lim = (root.w as f64) - 2.0;
    let h_lim = (root.h as f64) - 2.0;
    if x0 > w_lim {
        x0 = js_max(0.0, w_lim);
        hf = 1.0;
    }
    if y0 > h_lim {
        y0 = js_max(0.0, h_lim);
        vf = 1.0;
    }

    let x1 = x0 + 1.0;
    let y1 = y0;
    let x2 = x0;
    let y2 = y0 + 1.0;
    let x3 = x0 + 1.0;
    let y3 = y0 + 1.0;

    let s0 = (1.0 - hf) * (1.0 - vf);
    let s1 = hf * (1.0 - vf);
    let s2 = (1.0 - hf) * vf;
    let s3 = hf * vf;

    let Some(k0) = cell_idx(root.w, root.h, x0, y0) else { return (0.0, 0.0); };
    let Some(k1) = cell_idx(root.w, root.h, x1, y1) else { return (0.0, 0.0); };
    let Some(k2) = cell_idx(root.w, root.h, x2, y2) else { return (0.0, 0.0); };
    let Some(k3) = cell_idx(root.w, root.h, x3, y3) else { return (0.0, 0.0); };

    let ux = &root.fields[UX];
    let uy = &root.fields[UY];
    let vx = ux[k0] * s0 + ux[k1] * s1 + ux[k2] * s2 + ux[k3] * s3;
    let vy = uy[k0] * s0 + uy[k1] * s1 + uy[k2] * s2 + uy[k3] * s3;
    if !vx.is_finite() || !vy.is_finite() {
        return (0.0, 0.0);
    }
    (vx / 4.0, vy / 4.0)
}

/// Ordered batch of world-space velocity queries: `coords` is [wx0, wy0, ...],
/// `out` receives [vx0, vy0, ...] in exact input order.
pub fn sample_velocity_batch(
    root: &Lattice,
    doms: &[DNode],
    res: f64,
    coords: &[f64],
    out: &mut Vec<f64>,
) {
    let n = coords.len() / 2;
    out.clear();
    out.resize(n * 2, 0.0);
    for i in 0..n {
        let (vx, vy) = sample_field_velocity(root, doms, res, coords[2 * i], coords[2 * i + 1]);
        out[2 * i] = vx;
        out[2 * i + 1] = vy;
    }
}

/// Ordered batch of FluidWind stencil sums: for each (x, y) center in `coords`,
/// sums `sample_field_velocity(x + dx, y + dy)` for `dx` outer, `dy` inner
/// over `-radius..=radius` with stride `step`, writing the raw sum [vx, vy]
/// so JS can apply velScale and divide by count in the exact JS order.
pub fn sample_wind_stencil_batch(
    root: &Lattice,
    doms: &[DNode],
    res: f64,
    coords: &[f64],
    radius: i32,
    step: i32,
    out: &mut Vec<f64>,
) {
    let n = coords.len() / 2;
    out.clear();
    out.resize(n * 2, 0.0);
    if step <= 0 || radius < 0 {
        return;
    }
    for i in 0..n {
        let x = coords[2 * i];
        let y = coords[2 * i + 1];
        let mut vx = 0.0;
        let mut vy = 0.0;
        let mut dx = -radius;
        while dx <= radius {
            let mut dy = -radius;
            while dy <= radius {
                let (svx, svy) =
                    sample_field_velocity(root, doms, res, x + dx as f64, y + dy as f64);
                vx += svx;
                vy += svy;
                dy += step;
            }
            dx += step;
        }
        out[2 * i] = vx;
        out[2 * i + 1] = vy;
    }
}

/// Batched encoder grid sampling for one grid (root when `dom_lat` is None,
/// or a refinement domain's interior (1..w-1, 1..h-1) when Some).
/// Writes FLAG_FLUID / FLAG_BARRIER / FLAG_HIDDEN into `flags` and [vx, vy]
/// into `out` in row-major order.
#[allow(clippy::too_many_arguments)]
pub fn sample_grid(
    root: &Lattice,
    doms: &[DNode],
    dom: Option<(&Lattice, &Amr)>,
    res: f64,
    x0: f64,
    y0: f64,
    dx: f64,
    w: usize,
    h: usize,
    out: &mut Vec<f64>,
    flags: &mut Vec<u8>,
) {
    let n = w * h;
    out.clear();
    out.resize(n * 2, 0.0);
    flags.clear();
    flags.resize(n, FLAG_FLUID);

    let root_hw = (root.w as f64) / 2.0;
    let root_hh = (root.h as f64) / 2.0;
    let res_world = if res != 0.0 && res.is_finite() { res } else { 1.0 };

    match dom {
        None => {
            for j in 0..h {
                let wy = ((j as f64 + 0.5) - root_hh) / res_world;
                for i in 0..w {
                    let k = i + j * w;
                    if root.barrier[k] != 0 {
                        flags[k] = FLAG_BARRIER;
                        continue;
                    }
                    let wx = ((i as f64 + 0.5) - root_hw) / res_world;
                    let (vx, vy) = sample_field_velocity(root, doms, res, wx, wy);
                    out[2 * k] = vx;
                    out[2 * k + 1] = vy;
                }
            }
        }
        Some((d_lat, d_amr)) => {
            let big_w = d_lat.w;
            let has_role = !d_amr.role.is_empty();
            for j in 0..h {
                let cy = y0 + (j as f64 + 0.5) * dx;
                let wy = (cy - root_hh) / res_world;
                for i in 0..w {
                    let k = i + j * w;
                    let nidx = (i + 1) + (j + 1) * big_w;
                    if has_role && d_amr.role[nidx] != ROLE_FLUID {
                        flags[k] = FLAG_HIDDEN;
                        continue;
                    }
                    if d_lat.barrier[nidx] != 0 {
                        flags[k] = FLAG_BARRIER;
                        continue;
                    }
                    let cx = x0 + (i as f64 + 0.5) * dx;
                    let wx = (cx - root_hw) / res_world;
                    let (vx, vy) = sample_field_velocity(root, doms, res, wx, wy);
                    out[2 * k] = vx;
                    out[2 * k + 1] = vy;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_velocity_empty_and_clamped() {
        let mut lat = Lattice::new(6, 5);
        for j in 0..5 {
            for i in 0..6 {
                let k = i + j * 6;
                lat.fields[UX][k] = (i as f64) * 0.1 + (j as f64) * 0.01;
                lat.fields[UY][k] = -(j as f64) * 0.05;
            }
        }
        let mut out = Vec::new();
        sample_velocity_batch(&lat, &[], 1.0, &[], &mut out);
        assert!(out.is_empty());

        // Clamped negative, in-range, clamped past max, non-finite
        let coords = [-100.0, -100.0, 0.0, 0.0, 100.0, 100.0, f64::NAN, 0.0];
        sample_velocity_batch(&lat, &[], 1.0, &coords, &mut out);
        assert_eq!(out.len(), 8);
        // (-100, -100) clamps to (0, 0) -> ux=0, uy=0
        assert_eq!(out[0], 0.0);
        assert_eq!(out[1], 0.0);
        // (100, 100) clamps to (5, 4) -> ux=0.54/4, uy=-0.20/4
        assert!((out[4] - 0.54 / 4.0).abs() < 1e-15);
        assert!((out[5] - (-0.20) / 4.0).abs() < 1e-15);
        // NaN -> (0, 0)
        assert_eq!(out[6], 0.0);
        assert_eq!(out[7], 0.0);
    }

    #[test]
    fn sample_wind_stencil_matches_sum() {
        let mut lat = Lattice::new(10, 10);
        for j in 0..10 {
            for i in 0..10 {
                let k = i + j * 10;
                lat.fields[UX][k] = 0.04 * (i as f64 + 1.0);
                lat.fields[UY][k] = -0.02 * (j as f64 + 1.0);
            }
        }
        let mut out = Vec::new();
        sample_wind_stencil_batch(&lat, &[], 1.0, &[0.3, -0.7], 2, 1, &mut out);
        let mut ex = 0.0;
        let mut ey = 0.0;
        for dx in -2..=2 {
            for dy in -2..=2 {
                let (vx, vy) = sample_field_velocity(&lat, &[], 1.0, 0.3 + dx as f64, -0.7 + dy as f64);
                ex += vx;
                ey += vy;
            }
        }
        assert_eq!(out[0].to_bits(), ex.to_bits());
        assert_eq!(out[1].to_bits(), ey.to_bits());
    }

    #[test]
    fn sample_grid_root_barriers() {
        let mut lat = Lattice::new(4, 3);
        lat.barrier[1 + 1 * 4] = 1;
        lat.fields[UX].fill(0.4);
        lat.fields[UY].fill(-0.2);
        let mut out = Vec::new();
        let mut flags = Vec::new();
        sample_grid(&lat, &[], None, 1.0, 0.0, 0.0, 1.0, 4, 3, &mut out, &mut flags);
        assert_eq!(flags.len(), 12);
        assert_eq!(flags[1 + 1 * 4], FLAG_BARRIER);
        assert_eq!(out[2 * (1 + 1 * 4)], 0.0);
        assert_eq!(flags[0], FLAG_FLUID);
        assert!((out[0] - 0.1).abs() < 1e-15);
        assert!((out[1] - (-0.05)).abs() < 1e-15);
    }
}
