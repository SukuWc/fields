//! Phase 2b-4b: the energy deposit (src/boltzmann.js `depositBilinear`,
//! `Boltzmann.apply_energy`, `apply_energy_segment`,
//! `RefinementDomain.applyEnergyAt` and the level lookups they use) and the
//! gust kernel (src/gusts.js `injectEllipticalKernel`).
//!
//! One call deposits one sample (apply_energy), one sail segment or one gust
//! kernel. Root kicks go straight onto the root lattice (the same
//! add_momentum as JS `apply_force_to_cell`); fine kicks are appended, in JS
//! order, to an output list of (window index, fi, fj, fx, fy) that JS pushes
//! onto each window's `pendingInjections`, which stays the JS array (slides
//! and mask changes retarget it).
//!
//! The tree is passed per call as a preorder list of (Amr pointer, lattice
//! pointer, child count) for every window, so the fine barriers can be read.
//! Same operand order, loops and JS rounding as JS, so the deposits are
//! bit-identical.

use crate::amr::Amr;
use crate::dmath;
use crate::force::add_momentum;
use crate::kernel::Lattice;

/// JS Math.min: NaN wins, -0 is below +0.
#[inline(always)]
pub fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        return f64::NAN;
    }
    if a == b {
        return if a.is_sign_negative() { a } else { b };
    }
    if a < b { a } else { b }
}

/// JS Math.max: NaN wins, +0 is above -0.
#[inline(always)]
pub fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        return f64::NAN;
    }
    if a == b {
        return if a.is_sign_negative() { b } else { a };
    }
    if a > b { a } else { b }
}

/// One window and its children, with its lattice.
pub struct DNode {
    a: *const Amr,
    l: *mut Lattice,
    pub(crate) kids: Vec<DNode>,
}

impl DNode {
    #[inline(always)]
    pub(crate) fn amr(&self) -> &Amr {
        unsafe { &*self.a }
    }
    #[inline(always)]
    pub(crate) fn lat(&self) -> &Lattice {
        unsafe { &*self.l }
    }
}

/// Lattice pointer for a tree word: the pointer itself on wasm32, its
/// 1-based handle's pointer on 64-bit hosts (see handles.rs).
#[inline(always)]
fn lat_from_word(w: u32) -> *mut Lattice {
    #[cfg(target_pointer_width = "64")]
    {
        crate::handles::lat_ptr(w) as *mut Lattice
    }
    #[cfg(not(target_pointer_width = "64"))]
    {
        w as usize as *mut Lattice
    }
}

/// Parse one subtree [amr ptr, lat ptr, nkids, kid subtrees...] at `pos`.
pub fn parse(buf: &[u32], pos: &mut usize) -> DNode {
    let a = crate::tree::amr_from_word(buf[*pos]);
    let l = lat_from_word(buf[*pos + 1]);
    let n = buf[*pos + 2] as usize;
    *pos += 3;
    let mut kids = Vec::with_capacity(n);
    for _ in 0..n {
        kids.push(parse(buf, pos));
    }
    DNode { a, l, kids }
}

/// Parse [n, n subtrees...] at `pos`.
pub fn parse_list(buf: &[u32], pos: &mut usize) -> Vec<DNode> {
    let n = buf[*pos] as usize;
    *pos += 1;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        out.push(parse(buf, pos));
    }
    out
}

/// The root lattice and the windows, plus the fine kicks collected so far.
pub struct Dep<'a> {
    pub root: &'a mut Lattice,
    pub doms: &'a [DNode],
    pub out: &'a mut Vec<f64>,
    /// bm.resolution
    pub res: f64,
}

/// _maskAt(cx, cy) with continuous coordinates. A typed-array index that is
/// not an integer reads `undefined`, so such a lookup is false.
fn mask_at_c(a: &Amr, cx: f64, cy: f64) -> bool {
    let (x0, y0, x1, y1) = (a.cx0 as f64, a.cy0 as f64, a.cx1 as f64, a.cy1 as f64);
    if cx < x0 || cy < y0 || cx >= x1 || cy >= y1 {
        return false;
    }
    if !a.has_mask {
        return true;
    }
    let ix = cx - x0;
    let iy = cy - y0;
    if ix.floor() != ix || iy.floor() != iy {
        return false;
    }
    let cw = a.cx1 - a.cx0;
    a.mask[(ix as i64 + iy as i64 * cw) as usize] == 1
}

/// containsCoarse(cx, cy).
fn contains_coarse(a: &Amr, cx: f64, cy: f64) -> bool {
    if !cx.is_finite() || !cy.is_finite() {
        return false;
    }
    let (x0, y0, x1, y1) = (a.cx0 as f64, a.cy0 as f64, a.cx1 as f64, a.cy1 as f64);
    if cx < x0 || cy < y0 || cx >= x1 || cy >= y1 {
        return false;
    }
    mask_at_c(a, cx.floor(), cy.floor())
}

/// fineIndex(origin, c).
#[inline(always)]
pub(crate) fn fine_index(origin: i64, c: f64) -> f64 {
    (c - (origin - 1) as f64) * 2.0
}

/// levelAt(cx, cy), continuous coordinates.
pub(crate) fn level_at(n: &DNode, cx: f64, cy: f64) -> f64 {
    let a = n.amr();
    if !contains_coarse(a, cx, cy) {
        return 0.0;
    }
    let fi = fine_index(a.cx0, cx);
    let fj = fine_index(a.cy0, cy);
    let mut level = 1.0;
    for k in &n.kids {
        let cl = level_at(k, fi, fj);
        if cl > 0.0 && cl + 1.0 > level {
            level = cl + 1.0;
        }
    }
    level
}

/// Root _finestDomain: index path of the finest window covering (cx, cy).
fn finest_domain(doms: &[DNode], cx: f64, cy: f64) -> Option<Vec<usize>> {
    let mut best = None;
    let mut best_level = 0.0;
    for (d, n) in doms.iter().enumerate() {
        let level = level_at(n, cx, cy);
        if level > 0.0 && level >= best_level {
            best = Some(d);
            best_level = level;
        }
    }
    best.map(|d| vec![d])
}

/// _finestChild of the window at `path`.
fn finest_child(doms: &[DNode], path: &[usize], cx: f64, cy: f64) -> Option<Vec<usize>> {
    let kids = &node_at(doms, path).kids;
    let mut best = None;
    let mut best_level = 0.0;
    for (d, n) in kids.iter().enumerate() {
        let level = level_at(n, cx, cy);
        if level > 0.0 && level >= best_level {
            best = Some(d);
            best_level = level;
        }
    }
    best.map(|d| {
        let mut p = path.to_vec();
        p.push(d);
        p
    })
}

fn node_at<'a>(doms: &'a [DNode], path: &[usize]) -> &'a DNode {
    let mut n = &doms[path[0]];
    for &k in &path[1..] {
        n = &n.kids[k];
    }
    n
}

/// Preorder index of the window at `path`, counting every window.
fn preorder_index(doms: &[DNode], path: &[usize]) -> usize {
    fn count(n: &DNode) -> usize {
        1 + n.kids.iter().map(count).sum::<usize>()
    }
    let mut idx = 0;
    let mut list = doms;
    for (depth, &k) in path.iter().enumerate() {
        for s in &list[..k] {
            idx += count(s);
        }
        if depth + 1 < path.len() {
            idx += 1;
            list = &list[k].kids;
        }
    }
    idx
}

/// latticeCell(cells, w, h, i, j) exists (integer indices in range).
#[inline(always)]
fn in_grid(w: usize, h: usize, i: f64, j: f64) -> bool {
    if i.floor() != i || j.floor() != j || i.is_nan() || j.is_nan() {
        return false;
    }
    i >= 0.0 && j >= 0.0 && i < w as f64 && j < h as f64
}

/// Root _rootCanTake(i, j).
fn root_can_take(root: &Lattice, doms: &[DNode], i: f64, j: f64) -> bool {
    let (w, h) = (root.w, root.h);
    if i < 1.0 || j < 1.0 || i > w as f64 - 2.0 || j > h as f64 - 2.0 {
        return false;
    }
    if !in_grid(w, h, i, j) {
        return false;
    }
    let k = (i + j * w as f64) as usize;
    if root.barrier[k] != 0 {
        return false;
    }
    for d in doms {
        if mask_at_c(d.amr(), i, j) {
            return false;
        }
    }
    true
}

/// RefinementDomain._isFluid(fi, fj).
fn is_fluid(n: &DNode, fi: f64, fj: f64) -> bool {
    let lat = n.lat();
    let (w, h) = (lat.w, lat.h);
    if fi < 0.0 || fj < 0.0 || fi >= w as f64 || fj >= h as f64 {
        return false;
    }
    let a = n.amr();
    if a.role.is_empty() {
        return false;
    }
    if fi.floor() != fi || fj.floor() != fj {
        return false;
    }
    a.role[(fi + fj * w as f64) as usize] == crate::amr::ROLE_FLUID
}

fn lat_barrier(lat: &Lattice, i: f64, j: f64) -> Option<bool> {
    if !in_grid(lat.w, lat.h, i, j) {
        return None;
    }
    Some(lat.barrier[(i + j * lat.w as f64) as usize] != 0)
}

/// RefinementDomain._canTakeForce(fi, fj).
fn can_take_force(n: &DNode, fi: f64, fj: f64) -> bool {
    if !is_fluid(n, fi, fj) {
        return false;
    }
    match lat_barrier(n.lat(), fi, fj) {
        None => return false,
        Some(true) => return false,
        _ => {}
    }
    for c in &n.kids {
        if mask_at_c(c.amr(), fi, fj) {
            return false;
        }
    }
    for dj in -1..=1 {
        for di in -1..=1 {
            if di == 0 && dj == 0 {
                continue;
            }
            let (i, j) = (fi + di as f64, fj + dj as f64);
            if !is_fluid(n, i, j) {
                return false;
            }
            match lat_barrier(n.lat(), i, j) {
                None => return false,
                Some(true) => return false,
                _ => {}
            }
        }
    }
    true
}

/// Where a deposit lands: the root, or a window.
enum Target<'a> {
    Root,
    Win(&'a [usize]),
}

impl Dep<'_> {
    fn accept(&self, t: &Target, i: f64, j: f64) -> bool {
        match t {
            Target::Root => root_can_take(self.root, self.doms, i, j),
            Target::Win(p) => can_take_force(node_at(self.doms, p), i, j),
        }
    }

    fn push(&mut self, t: &Target, i: f64, j: f64, fx: f64, fy: f64) {
        match t {
            Target::Root => {
                // apply_force_to_cell(i, j, fx, fy)
                let (w, h) = (self.root.w, self.root.h);
                if !in_grid(w, h, i, j) {
                    return;
                }
                let k = (i + j * w as f64) as usize;
                if self.root.barrier[k] != 0 {
                    return;
                }
                add_momentum(self.root, k, fx, fy);
            }
            Target::Win(p) => {
                let idx = preorder_index(self.doms, p);
                self.out.extend_from_slice(&[idx as f64, i, j, fx, fy]);
            }
        }
    }

    /// depositBilinear(iCont, jCont, fx, fy, accept, push, noFallback).
    fn deposit_bilinear(&mut self, t: &Target, i_cont: f64, j_cont: f64, fx: f64, fy: f64, no_fallback: bool) {
        let i0 = i_cont.floor();
        let j0 = j_cont.floor();
        let hf = i_cont - i0;
        let vf = j_cont - j0;
        let corners = [
            [i0, j0, (1.0 - hf) * (1.0 - vf)],
            [i0 + 1.0, j0, hf * (1.0 - vf)],
            [i0, j0 + 1.0, (1.0 - hf) * vf],
            [i0 + 1.0, j0 + 1.0, hf * vf],
        ];
        let mut fluid_w = 0.0;
        let mut dropped = 0.0;
        let mut fluid: Vec<[f64; 3]> = Vec::with_capacity(4);
        for c in &corners {
            let w = c[2];
            if !(w > 0.0) {
                continue;
            }
            if self.accept(t, c[0], c[1]) {
                fluid.push(*c);
                fluid_w += w;
            } else {
                dropped += w;
            }
        }
        if fluid_w > 0.0 {
            let scale = (fluid_w + dropped) / fluid_w;
            for c in &fluid {
                self.push(t, c[0], c[1], fx * c[2] * scale, fy * c[2] * scale);
            }
            return;
        }
        if no_fallback {
            return;
        }
        let ic = dmath::js_round(i_cont);
        let jc = dmath::js_round(j_cont);
        for r in 1..=64 {
            let rf = r as f64;
            let mut band: Vec<[f64; 3]> = Vec::new();
            let mut j = jc - rf;
            while j <= jc + rf {
                let mut i = ic - rf;
                while i <= ic + rf {
                    if js_max((i - ic).abs(), (j - jc).abs()) != rf {
                        i += 1.0;
                        continue;
                    }
                    if !self.accept(t, i, j) {
                        i += 1.0;
                        continue;
                    }
                    band.push([i, j, 1.0 / js_max(dmath::hypot2(i - i_cont, j - j_cont), 1e-3)]);
                    i += 1.0;
                }
                j += 1.0;
            }
            if band.is_empty() {
                continue;
            }
            let mut sum = 0.0;
            for b in &band {
                sum += b[2];
            }
            for b in &band {
                self.push(t, b[0], b[1], fx * b[2] / sum, fy * b[2] / sum);
            }
            return;
        }
    }

    /// RefinementDomain.applyEnergyAt(cx_cont, cy_cont, fx, fy).
    fn apply_energy_at(&mut self, path: &[usize], cx: f64, cy: f64, fx: f64, fy: f64) {
        if !cx.is_finite() || !cy.is_finite() {
            return;
        }
        if !fx.is_finite() || !fy.is_finite() {
            return;
        }
        let a = node_at(self.doms, path).amr();
        let fi = fine_index(a.cx0, cx);
        let fj = fine_index(a.cy0, cy);
        if let Some(child) = finest_child(self.doms, path, fi, fj) {
            self.apply_energy_at(&child, fi, fj, fx, fy);
            return;
        }
        self.deposit_bilinear(&Target::Win(path), fi, fj, fx, fy, false);
    }

    /// Boltzmann.apply_energy(wx, wy, fx, fy, { dropIfBlocked }).
    pub fn apply_energy(&mut self, wx: f64, wy: f64, fx: f64, fy: f64, drop: bool) {
        if !wx.is_finite() || !wy.is_finite() || !fx.is_finite() || !fy.is_finite() {
            return;
        }
        let (w, h) = (self.root.w as f64, self.root.h as f64);
        let res = self.res;
        let cx = w / 2.0 + wx * res;
        let cy = h / 2.0 + wy * res;
        if let Some(best) = finest_domain(self.doms, cx, cy) {
            self.apply_energy_at(&best, cx, cy, fx, fy);
            return;
        }
        self.deposit_bilinear(&Target::Root, cx, cy, fx, fy, drop);
    }

    /// Root _finestLevel(cx, cy).
    fn finest_level(&self, cx: f64, cy: f64) -> f64 {
        let mut level = 0.0;
        for d in self.doms.iter() {
            let lv = level_at(d, cx, cy);
            if lv > level {
                level = lv;
            }
        }
        level
    }

    /// _worldStepAt(wx, wy).
    fn world_step_at(&self, wx: f64, wy: f64) -> f64 {
        let (w, h) = (self.root.w as f64, self.root.h as f64);
        let cx = w / 2.0 + wx * self.res;
        let cy = h / 2.0 + wy * self.res;
        let level = self.finest_level(cx, cy);
        let dx = if level == 0.0 { 1.0 } else { dmath::pow(2.0, -level) };
        dx / self.res
    }

    /// Boltzmann.apply_energy_segment(x0, y0, x1, y1, fx, fy).
    pub fn apply_energy_segment(&mut self, x0: f64, y0: f64, x1: f64, y1: f64, fx: f64, fy: f64) {
        if !x0.is_finite() || !y0.is_finite() || !x1.is_finite() || !y1.is_finite() {
            return;
        }
        if !fx.is_finite() || !fy.is_finite() {
            return;
        }
        let dx = x1 - x0;
        let dy = y1 - y0;
        let length = (dx * dx + dy * dy).sqrt();
        if !(length > 1e-9) {
            return;
        }
        let ux = dx / length;
        let uy = dy / length;
        let mut t = 0.0;
        let limit = (length * self.res * 16.0).ceil() + 8.0;
        let mut n = 0.0;
        while t < length - 1e-12 && n < limit {
            let remain = length - t;
            let eps = js_min(remain * 0.5, 1e-5);
            let px = x0 + ux * (t + eps);
            let py = y0 + uy * (t + eps);
            let mut step = self.world_step_at(px, py);
            if !(step > 1e-12) {
                step = 1.0 / self.res;
            }
            if step < remain {
                let end_step = self.world_step_at(x0 + ux * (t + step), y0 + uy * (t + step));
                if (end_step - step).abs() > step * 1e-6 {
                    let mut lo = 0.0;
                    let mut hi = step;
                    for _ in 0..16 {
                        let mid = (lo + hi) * 0.5;
                        let s = self.world_step_at(x0 + ux * (t + mid), y0 + uy * (t + mid));
                        if (s - step).abs() > step * 1e-6 {
                            hi = mid;
                        } else {
                            lo = mid;
                        }
                    }
                    step = if hi > 1e-8 { hi } else { end_step };
                }
            }
            let actual = js_min(step, remain);
            if !(actual > 1e-12) {
                break;
            }
            let wx = x0 + ux * (t + actual * 0.5);
            let wy = y0 + uy * (t + actual * 0.5);
            self.apply_energy(wx, wy, fx * actual / length, fy * actual / length, false);
            t += actual;
            n += 1.0;
        }
    }

    /// gusts.js injectEllipticalKernel(...). Returns the samples injected.
    #[allow(clippy::too_many_arguments)]
    pub fn gust_kernel(&mut self, cx: f64, cy: f64, fx: f64, fy: f64, ax: f64, ay: f64, cxu: f64, cyu: f64, along_sigma: f64, cross_sigma: f64, scale: f64) -> f64 {
        if !cx.is_finite() || !cy.is_finite() {
            return 0.0;
        }
        if !fx.is_finite() || !fy.is_finite() {
            return 0.0;
        }
        if !(along_sigma > 0.0) || !(cross_sigma > 0.0) {
            return 0.0;
        }
        let (w, h) = (self.root.w as f64, self.root.h as f64);
        let res = self.res;
        let cell = 1.0 / res;
        let step = cell;
        let half_a = 3.0 * along_sigma;
        let half_c = 3.0 * cross_sigma;
        let ext_x = ax.abs() * half_a + cxu.abs() * half_c;
        let ext_y = ay.abs() * half_a + cyu.abs() * half_c;
        let refr = 1.0;
        let area = (step / refr) * (step / refr);
        let min_x = (1.0 - w / 2.0) / res;
        let max_x = (w - 2.0 - w / 2.0) / res;
        let min_y = (1.0 - h / 2.0) / res;
        let max_y = (h - 2.0 - h / 2.0) / res;
        let mut n = 0.0;
        let mut dy = -ext_y;
        while dy <= ext_y + 1e-9 {
            let mut dx = -ext_x;
            while dx <= ext_x + 1e-9 {
                let da = dx * ax + dy * ay;
                let dc = dx * cxu + dy * cyu;
                if da.abs() > half_a || dc.abs() > half_c {
                    dx += step;
                    continue;
                }
                let wgt = exp(-0.5 * (pow2(da / along_sigma) + pow2(dc / cross_sigma)));
                if wgt < 1e-3 {
                    dx += step;
                    continue;
                }
                let wx = cx + dx;
                let wy = cy + dy;
                if wx < min_x || wx > max_x || wy < min_y || wy > max_y {
                    dx += step;
                    continue;
                }
                let s = wgt * area * scale;
                self.apply_energy(wx, wy, fx * s, fy * s, true);
                n += 1.0;
                dx += step;
            }
            dy += step;
        }
        n
    }
}

/// JS `x ** 2`.
#[inline(always)]
fn pow2(x: f64) -> f64 {
    x * x
}

use crate::dmath::exp;
