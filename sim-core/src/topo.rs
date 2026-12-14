//! Phase 2b: RefinementDomain topology (src/boltzmann.js) on WASM lattices.
//!
//! - classify: _buildSolid, _squareInside, _onHBoundary / _onVBoundary and
//!   _classifyNodes, plus the ghost plan _amrBuildPlan used to upload. JS
//!   gets the roles and the ghost / fluid cell lists back and only turns them
//!   into cell arrays.
//! - fill: _injectGhostCell(parent, fi, fj) off the interface (every
//!   in-range parent sample counts), for the constructor's initial fill,
//!   the strip a slide uncovers and the cells a new mask brings in.
//! - slide: _slideAndRebuild's new[fi] = old[fi + di] storage shift.
//!
//! All of it is integer topology, except the fill, which reuses amr.rs's
//! bit-exact injection.

use crate::amr::inject_one;
use crate::amr::Amr;
use crate::amr::PLAN;
use crate::amr::ROLE_FLUID;
use crate::kernel::Lattice;
use crate::kernel::RHO;
use crate::kernel::UX;
use crate::kernel::UY;

pub const ROLE_EDGE: u8 = 2;
pub const ROLE_CORNER: u8 = 3;

/// The window in its parent: corners (parent cells, cx1 / cy1 exclusive),
/// fine size and the parent lattice size.
#[derive(Clone, Copy)]
pub struct Geo {
    pub cx0: i64,
    pub cy0: i64,
    pub cx1: i64,
    pub cy1: i64,
    pub w: usize,
    pub h: usize,
    pub pw: i64,
    pub ph: i64,
}

impl Geo {
    /// Math.floor(coarseX(fi)) for fi >= 0.
    #[inline(always)]
    fn ix(&self, fi: usize) -> i64 {
        self.cx0 - 1 + (fi / 2) as i64
    }
    #[inline(always)]
    fn iy(&self, fj: usize) -> i64 {
        self.cy0 - 1 + (fj / 2) as i64
    }
    #[inline(always)]
    fn in_parent(&self, x: i64, y: i64) -> bool {
        x >= 0 && y >= 0 && x < self.pw && y < self.ph
    }
    /// _decompIndex: Math.round of an integer is itself; clamp to the parent.
    #[inline(always)]
    fn dix(&self, x: i64, y: i64) -> f64 {
        let ix = x.clamp(0, self.pw - 1);
        let iy = y.clamp(0, self.ph - 1);
        (ix + iy * self.pw) as f64
    }
}

/// _solid: integer parent nodes within one coarse cell of a masked site,
/// covering [cx0-1, cx1] × [cy0-1, cy1].
struct Solid<'a> {
    x0: i64,
    y0: i64,
    gw: i64,
    gh: i64,
    s: &'a [u8],
}

impl Solid<'_> {
    #[inline(always)]
    fn at(&self, x: i64, y: i64) -> bool {
        let lx = x - self.x0;
        let ly = y - self.y0;
        if lx < 0 || ly < 0 || lx >= self.gw || ly >= self.gh {
            return false;
        }
        self.s[(lx + ly * self.gw) as usize] == 1
    }
    #[inline(always)]
    fn square(&self, x: i64, y: i64) -> bool {
        self.at(x, y) && self.at(x + 1, y) && self.at(x, y + 1) && self.at(x + 1, y + 1)
    }
    #[inline(always)]
    fn on_h(&self, x: i64, y: i64) -> bool {
        if !self.at(x, y) {
            return false;
        }
        let right = self.square(x, y) != self.square(x, y - 1);
        let left = self.square(x - 1, y) != self.square(x - 1, y - 1);
        right || left
    }
    #[inline(always)]
    fn on_v(&self, x: i64, y: i64) -> bool {
        if !self.at(x, y) {
            return false;
        }
        let up = self.square(x, y) != self.square(x - 1, y);
        let down = self.square(x, y - 1) != self.square(x - 1, y - 1);
        up || down
    }
}

/// _buildSolid: dilate the mask (or the whole rectangle) by one parent cell.
fn build_solid(solid: &mut Vec<u8>, mask: Option<&[u8]>, g: &Geo) {
    let cw = (g.cx1 - g.cx0) as usize;
    let ch = (g.cy1 - g.cy0) as usize;
    let gw = cw + 2;
    let gh = ch + 2;
    solid.clear();
    solid.resize(gw * gh, 0);
    for y in 0..ch {
        for x in 0..cw {
            if let Some(m) = mask {
                if m[x + y * cw] != 1 {
                    continue;
                }
            }
            // Mask cell (cx0 + x, cy0 + y) sits at solid (x + 1, y + 1).
            for sy in y..y + 3 {
                let row = sy * gw;
                solid[row + x] = 1;
                solid[row + x + 1] = 1;
                solid[row + x + 2] = 1;
            }
        }
    }
}

/// One _injectGhostCell plan entry for fine node (fi, fj). `along` is the
/// interface (Eq. 38/39 samples must lie on its straight run); None is the
/// off-interface fill where every in-range sample counts.
#[inline(always)]
fn entry(g: &Geo, fi: usize, fj: usize, along: Option<&Solid>) -> [f64; PLAN] {
    let mut e = [0.0f64; PLAN];
    let half_x = fi % 2 == 1;
    let half_y = fj % 2 == 1;
    let ix = g.ix(fi);
    let iy = g.iy(fj);
    e[0] = (fi + fj * g.w) as f64;
    if !half_x && !half_y {
        e[1] = 0.0;
        e[2] = g.dix(ix, iy);
    } else if half_x && half_y {
        e[1] = 1.0;
        e[2] = g.dix(ix, iy);
        e[3] = g.dix(ix + 1, iy);
        e[4] = g.dix(ix, iy + 1);
        e[5] = g.dix(ix + 1, iy + 1);
        // coarseX(fi) - floor(coarseX(fi)) on a half-integer coordinate.
        e[6] = 0.5;
        e[7] = 0.5;
    } else if half_x {
        e[1] = 2.0;
        for o in -1i64..=2 {
            let x = ix + o;
            let on = g.in_parent(x, iy) && along.is_none_or(|s| s.on_h(x, iy));
            e[(3 + o) as usize] = if on { g.dix(x, iy) } else { -2.0 };
        }
    } else {
        e[1] = 2.0;
        for o in -1i64..=2 {
            let y = iy + o;
            let on = g.in_parent(ix, y) && along.is_none_or(|s| s.on_v(ix, y));
            e[(3 + o) as usize] = if on { g.dix(ix, y) } else { -2.0 };
        }
    }
    e
}

/// _classifyNodes (+ _buildSolid) and the ghost plan. Fills a.role (w*h),
/// a.ghost / a.fluid (row-major cell indices), a.plan and sizes a.snap.
/// `has_mask` false is the whole rectangle (JS mask === null).
pub fn classify(a: &mut Amr, g: &Geo, has_mask: bool) {
    let mut solid = std::mem::take(&mut a.solid);
    build_solid(&mut solid, if has_mask { Some(&a.mask) } else { None }, g);
    let s = Solid {
        x0: g.cx0 - 1,
        y0: g.cy0 - 1,
        gw: g.cx1 - g.cx0 + 2,
        gh: g.cy1 - g.cy0 + 2,
        s: &solid,
    };
    let (w, h) = (g.w, g.h);
    a.role.clear();
    a.role.resize(w * h, 0);
    a.ghost.clear();
    a.fluid.clear();
    a.plan.clear();
    for fj in 0..h {
        let half_y = fj % 2 == 1;
        let iy = g.iy(fj);
        for fi in 0..w {
            let half_x = fi % 2 == 1;
            let ix = g.ix(fi);
            let k = fi + fj * w;
            let mut kind = 0u8;
            if !half_x && !half_y {
                let n = s.square(ix, iy) as u8
                    + s.square(ix - 1, iy) as u8
                    + s.square(ix, iy - 1) as u8
                    + s.square(ix - 1, iy - 1) as u8;
                if n == 4 {
                    kind = ROLE_FLUID;
                } else if n > 0 {
                    kind = if s.on_h(ix, iy) && s.on_v(ix, iy) { ROLE_CORNER } else { ROLE_EDGE };
                }
            } else if half_x && !half_y {
                let above = s.square(ix, iy);
                let below = s.square(ix, iy - 1);
                if above && below {
                    kind = ROLE_FLUID;
                } else if above || below {
                    kind = ROLE_EDGE;
                }
            } else if !half_x && half_y {
                let right = s.square(ix, iy);
                let left = s.square(ix - 1, iy);
                if right && left {
                    kind = ROLE_FLUID;
                } else if right || left {
                    kind = ROLE_EDGE;
                }
            } else if s.square(ix, iy) {
                kind = ROLE_FLUID;
            }
            if kind == 0 {
                continue;
            }
            a.role[k] = kind;
            if kind == ROLE_FLUID {
                a.fluid.push(k as u32);
            } else {
                a.ghost.push(k as u32);
                a.plan.extend_from_slice(&entry(g, fi, fj, Some(&s)));
            }
        }
    }
    let n = a.ghost.len();
    a.snap.clear();
    a.snap.resize(n * 12, 0.0);
    a.solid = solid;
    a.cx0 = g.cx0;
    a.cy0 = g.cy0;
    a.cx1 = g.cx1;
    a.cy1 = g.cy1;
    a.has_mask = has_mask;
}

/// _injectGhostCell(parent, fi, fj) with no interface, for cell index k.
/// Not inlined: the fills are off the per-step path, and one copy keeps the
/// module small.
#[inline(never)]
fn fill_one(g: &Geo, k: usize, d: &crate::kernel::P, pp: &crate::kernel::P, scale: f64) {
    let e = entry(g, k % g.w, k / g.w, None);
    unsafe { inject_one(pp, d, &e, scale) };
}

/// The constructor's fill: every node from the parent.
pub fn fill_all(g: &Geo, dom: &mut Lattice, par: &mut Lattice, scale: f64) {
    let d = dom.ptrs();
    let pp = par.ptrs();
    for k in 0..g.w * g.h {
        fill_one(g, k, &d, &pp, scale);
    }
}

/// Fill the first `n` cells of a.list (setMask's enterers).
pub fn fill_list(a: &Amr, n: usize, g: &Geo, dom: &mut Lattice, par: &mut Lattice, scale: f64) {
    let d = dom.ptrs();
    let pp = par.ptrs();
    for &k in &a.list[..n] {
        fill_one(g, k as usize, &d, &pp, scale);
    }
}

/// _slideAndRebuild's storage pass: new[fi, fj] = old[fi + di, fj + dj] for
/// the populations and ρ, u (what _packCell/_unpackCell carry; the barrier
/// bytes are re-read from the parent afterwards), then the uncovered nodes
/// are filled from the parent at the new origin (g).
pub fn slide(g: &Geo, dom: &mut Lattice, par: &mut Lattice, scale: f64, di: i64, dj: i64) {
    let (w, h) = (g.w as i64, g.h as i64);
    // Destination columns whose source column is in range.
    let lo = (-di).clamp(0, w);
    let hi = (w - di).clamp(0, w);
    let rows: Vec<i64> = if dj > 0 { (0..h).collect() } else { (0..h).rev().collect() };
    for f in (0..9).chain([RHO, UX, UY]) {
        let a = &mut dom.fields[f];
        for &fj in &rows {
            let sj = fj + dj;
            if sj < 0 || sj >= h || lo >= hi {
                continue;
            }
            let src = (sj * w + lo + di) as usize;
            let dst = (fj * w + lo) as usize;
            let len = (hi - lo) as usize;
            a.copy_within(src..src + len, dst);
        }
    }
    let d = dom.ptrs();
    let pp = par.ptrs();
    for fj in 0..h {
        let sj = fj + dj;
        for fi in 0..w {
            let si = fi + di;
            if si >= 0 && sj >= 0 && si < w && sj < h {
                continue;
            }
            fill_one(g, (fi + fj * w) as usize, &d, &pp, scale);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn geo(cx0: i64, cy0: i64, cx1: i64, cy1: i64) -> Geo {
        Geo {
            cx0,
            cy0,
            cx1,
            cy1,
            w: ((cx1 - cx0) * 2 + 3) as usize,
            h: ((cy1 - cy0) * 2 + 3) as usize,
            pw: 64,
            ph: 64,
        }
    }

    #[test]
    fn rectangle_ghosts_are_the_outer_line() {
        let g = geo(10, 12, 20, 18);
        let mut a = Amr::new();
        classify(&mut a, &g, false);
        assert_eq!(a.ghost.len(), 2 * g.w + 2 * g.h - 4);
        for &k in &a.ghost {
            let (fi, fj) = (k as usize % g.w, k as usize / g.w);
            assert!(fi == 0 || fj == 0 || fi == g.w - 1 || fj == g.h - 1);
        }
        assert_eq!(a.fluid.len(), (g.w - 2) * (g.h - 2));
        assert_eq!(a.plan.len(), a.ghost.len() * PLAN);
        assert_eq!(a.snap.len(), a.ghost.len() * 12);
    }

    #[test]
    fn empty_mask_has_no_nodes_and_one_cell_is_a_ring() {
        let g = geo(4, 4, 10, 10);
        let mut a = Amr::new();
        a.mask = vec![0; 36];
        classify(&mut a, &g, true);
        assert!(a.ghost.is_empty() && a.fluid.is_empty());
        a.mask[3 + 3 * 6] = 1;
        classify(&mut a, &g, true);
        // A 3×3 parent dilation: 2×2 coarse squares, 5×5 fine nodes, the
        // 3×3 inside them fluid and the 16 on the ring ghosts.
        assert_eq!(a.fluid.len(), 9);
        assert_eq!(a.ghost.len(), 16);
    }
}
