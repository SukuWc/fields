//! Phase 2b-4: the per-frame mask building of src/domainTrack.js on
//! sim-core: `stepCurlMask` (holds, one grown layer, island seeding,
//! erosion, the cap trim, `closeDiagonalContacts`, `fillEnclosed`), the
//! disk floor (`buildClosedDiskMask`), the auto grading shell
//! (`childShellFloor`), the curl samples (`sampleRootCurl`,
//! `sampleParentFluidCurl`), a field island's growth anchor
//! (`fieldCentroid`) and the root field holds (`updateFieldHolds`).
//!
//! Same loops, same visiting order and the same comparators as JS, so the
//! masks and holds are identical. Distances are f64 with the JS operand
//! order; `anchorDistance` keeps JS's Int16Array arithmetic.

use crate::amr::Amr;
use crate::amr::ROLE_FLUID;
use crate::kernel::Lattice;
use crate::kernel::CURL;
use crate::tree::mask_at;
use std::cmp::Ordering;

/// Math.min / Math.max: NaN in, NaN out.
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

/// normalizedCurl(curl, speed, dx).
#[inline(always)]
pub fn normalized_curl(curl: f64, speed: f64, dx: f64) -> f64 {
    if !(speed > 0.0) || !(dx > 0.0) || !curl.is_finite() {
        return 0.0;
    }
    curl.abs() / (2.0 * dx * speed)
}

/// Who may hold a mask cell (`allow` in JS).
pub enum Allow<'a> {
    /// No test (`allow` absent, or `_parentAllows` with no parent mask).
    All,
    /// `_parentAllows`: the parent's mask at the parent cell under this node.
    Parent(&'a Amr),
    /// installFieldMask: no boat window's mask covers the cell.
    Boats(Vec<&'a Amr>),
}

impl Allow<'_> {
    #[inline(always)]
    pub fn ok(&self, cx: i64, cy: i64) -> bool {
        match self {
            Allow::All => true,
            Allow::Parent(p) => {
                // parent.coarseX(cx) = (parent.cx0 - 1) + cx * 0.5
                let px = ((p.cx0 - 1) as f64 + cx as f64 * 0.5).floor() as i64;
                let py = ((p.cy0 - 1) as f64 + cy as f64 * 0.5).floor() as i64;
                mask_at(p, px, py)
            }
            Allow::Boats(b) => !b.iter().any(|a| mask_at(a, cx, cy)),
        }
    }
    fn is_all(&self) -> bool {
        matches!(self, Allow::All)
    }
}

/// The window and the stepCurlMask options that are numbers.
pub struct Win {
    pub cw: usize,
    pub ch: usize,
    pub cx0: i64,
    pub cy0: i64,
    pub center_x: f64,
    pub center_y: f64,
    pub cap: f64,
    pub hold: f64,
    pub tau_on: f64,
    pub tau_off: f64,
    pub seed_min: f64,
}

fn count_ones(mask: &[u8]) -> f64 {
    mask.iter().filter(|&&v| v == 1).count() as f64
}

#[inline(always)]
fn dist2(lx: usize, ly: usize, cx0: i64, cy0: i64, center_x: f64, center_y: f64) -> f64 {
    let dx = (cx0 + lx as i64) as f64 + 0.5 - center_x;
    let dy = (cy0 + ly as i64) as f64 + 0.5 - center_y;
    dx * dx + dy * dy
}

#[inline(always)]
fn is_boundary(mask: &[u8], i: usize, lx: usize, ly: usize, cw: usize, ch: usize) -> bool {
    if lx == 0 || ly == 0 || lx + 1 == cw || ly + 1 == ch {
        return true;
    }
    mask[i - 1] != 1 || mask[i + 1] != 1 || mask[i - cw] != 1 || mask[i + cw] != 1
}

#[inline(always)]
fn has_on_edge(mask: &[u8], lx: usize, ly: usize, cw: usize, ch: usize) -> bool {
    let i = lx + ly * cw;
    (lx > 0 && mask[i - 1] == 1)
        || (lx + 1 < cw && mask[i + 1] == 1)
        || (ly > 0 && mask[i - cw] == 1)
        || (ly + 1 < ch && mask[i + cw] == 1)
}

/// JS comparator `x - y` used in a `||` chain: NaN and 0 fall through.
#[inline(always)]
fn fcmp(x: f64, y: f64) -> Ordering {
    let d = x - y;
    if d < 0.0 {
        Ordering::Less
    } else if d > 0.0 {
        Ordering::Greater
    } else {
        Ordering::Equal
    }
}

fn update_holds(curl: &[f64], above: &mut [u8], below: &mut [u8], tau_on: f64, tau_off: f64, hold: f64) {
    for i in 0..curl.len() {
        let norm = curl[i];
        if norm > tau_on {
            if (above[i] as f64) < hold {
                above[i] = above[i].wrapping_add(1);
            }
            below[i] = 0;
        } else if norm < tau_off {
            if (below[i] as f64) < hold {
                below[i] = below[i].wrapping_add(1);
            }
            above[i] = 0;
        } else {
            above[i] = 0;
            below[i] = 0;
        }
    }
}

fn grow_one_layer(mask: &mut [u8], above: &[u8], w: &Win, allow: &Allow) {
    let (cw, ch) = (w.cw, w.ch);
    let mut count = count_ones(mask);
    if count >= w.cap {
        return;
    }
    let mut cand: Vec<(f64, usize)> = Vec::new();
    for ly in 0..ch {
        let row = ly * cw;
        for lx in 0..cw {
            let i = lx + row;
            if mask[i] == 1 || (above[i] as f64) < w.hold {
                continue;
            }
            if !allow.ok(w.cx0 + lx as i64, w.cy0 + ly as i64) {
                continue;
            }
            if !has_on_edge(mask, lx, ly, cw, ch) {
                continue;
            }
            cand.push((dist2(lx, ly, w.cx0, w.cy0, w.center_x, w.center_y), i));
        }
    }
    cand.sort_by(|a, b| fcmp(a.0, b.0).then(a.1.cmp(&b.1)));
    for c in cand {
        if !(count < w.cap) {
            break;
        }
        mask[c.1] = 1;
        count += 1.0;
    }
}

fn erode_one_layer(mask: &mut [u8], floor: &[u8], below: &[u8], hold: f64, cw: usize, ch: usize) {
    let mut drop = Vec::new();
    for ly in 0..ch {
        for lx in 0..cw {
            let i = lx + ly * cw;
            if mask[i] != 1 || floor[i] == 1 || (below[i] as f64) < hold {
                continue;
            }
            if !is_boundary(mask, i, lx, ly, cw, ch) {
                continue;
            }
            drop.push(i);
        }
    }
    for i in drop {
        mask[i] = 0;
    }
}

/// anchorDistance, with JS's Int16Array stores.
fn anchor_distance(floor: &[u8], curl: &[f64], tau_on: f64, cw: usize, ch: usize) -> Vec<i16> {
    let n = cw * ch;
    let mut dist = vec![0i16; n];
    let mut q: Vec<usize> = Vec::new();
    for i in 0..n {
        if floor[i] == 1 || curl[i] > tau_on {
            dist[i] = 0;
            q.push(i);
        } else {
            dist[i] = -1;
        }
    }
    let mut qi = 0;
    while qi < q.len() {
        let i = q[qi];
        qi += 1;
        let lx = i % cw;
        let ly = i / cw;
        let step = (dist[i] as i32 + 1) as i16;
        let mut visit = |nb: usize, q: &mut Vec<usize>| {
            if dist[nb] >= 0 {
                return;
            }
            dist[nb] = step;
            q.push(nb);
        };
        if lx > 0 {
            visit(i - 1, &mut q);
        }
        if lx + 1 < cw {
            visit(i + 1, &mut q);
        }
        if ly > 0 {
            visit(i - cw, &mut q);
        }
        if ly + 1 < ch {
            visit(i + cw, &mut q);
        }
    }
    dist
}

fn trim_one_layer(mask: &mut [u8], floor: &[u8], w: &Win, curl: &[f64]) {
    let (cw, ch) = (w.cw, w.ch);
    let mut count = count_ones(mask);
    if count <= w.cap {
        return;
    }
    let dist = anchor_distance(floor, curl, w.tau_on, cw, ch);
    let mut cand: Vec<(i32, f64, usize)> = Vec::new();
    for ly in 0..ch {
        for lx in 0..cw {
            let i = lx + ly * cw;
            if mask[i] != 1 || floor[i] == 1 {
                continue;
            }
            if !is_boundary(mask, i, lx, ly, cw, ch) {
                continue;
            }
            let a = if dist[i] < 0 { 32767 } else { dist[i] as i32 };
            cand.push((a, dist2(lx, ly, w.cx0, w.cy0, w.center_x, w.center_y), i));
        }
    }
    cand.sort_by(|x, y| y.0.cmp(&x.0).then(fcmp(y.1, x.1)).then(y.2.cmp(&x.2)));
    for c in cand {
        if !(count > w.cap) {
            break;
        }
        mask[c.2] = 0;
        count -= 1.0;
    }
}

fn seed_islands(mask: &mut [u8], above: &[u8], w: &Win, allow: &Allow) {
    let (cw, ch) = (w.cw, w.ch);
    let n = cw * ch;
    let min_count = w.seed_min;
    if count_ones(mask) + min_count > w.cap {
        return;
    }
    let mut cand = vec![0u8; n];
    for ly in 0..ch {
        for lx in 0..cw {
            let i = lx + ly * cw;
            if mask[i] == 1 || (above[i] as f64) < w.hold {
                continue;
            }
            if !allow.ok(w.cx0 + lx as i64, w.cy0 + ly as i64) {
                continue;
            }
            if has_on_edge(mask, lx, ly, cw, ch) {
                continue;
            }
            cand[i] = 1;
        }
    }
    let mut seen = vec![0u8; n];
    let mut stack: Vec<usize> = Vec::new();
    let mut best: Option<Vec<usize>> = None;
    for i in 0..n {
        if cand[i] == 0 || seen[i] != 0 {
            continue;
        }
        let mut comp = Vec::new();
        stack.push(i);
        seen[i] = 1;
        while let Some(k) = stack.pop() {
            comp.push(k);
            let lx = k % cw;
            let ly = k / cw;
            if lx > 0 && cand[k - 1] != 0 && seen[k - 1] == 0 {
                seen[k - 1] = 1;
                stack.push(k - 1);
            }
            if lx + 1 < cw && cand[k + 1] != 0 && seen[k + 1] == 0 {
                seen[k + 1] = 1;
                stack.push(k + 1);
            }
            if ly > 0 && cand[k - cw] != 0 && seen[k - cw] == 0 {
                seen[k - cw] = 1;
                stack.push(k - cw);
            }
            if ly + 1 < ch && cand[k + cw] != 0 && seen[k + cw] == 0 {
                seen[k + cw] = 1;
                stack.push(k + cw);
            }
        }
        if comp.len() as f64 >= min_count && best.as_ref().map_or(true, |b| comp.len() > b.len()) {
            best = Some(comp);
        }
    }
    let Some(best) = best else { return };
    let (mut sx, mut sy) = (0.0f64, 0.0f64);
    for &k in &best {
        sx += (k % cw) as f64;
        sy += (k / cw) as f64;
    }
    let mx = sx / best.len() as f64;
    let my = sy / best.len() as f64;
    let mut in_comp = vec![0u8; n];
    for &k in &best {
        in_comp[k] = 1;
    }
    let mut start = best[0];
    let mut start_d = f64::INFINITY;
    for &i in &best {
        let dx = (i % cw) as f64 - mx;
        let dy = (i / cw) as f64 - my;
        let d = dx * dx + dy * dy;
        if d < start_d || (d == start_d && i < start) {
            start_d = d;
            start = i;
        }
    }
    let mut q = vec![start];
    let mut used = vec![0u8; n];
    used[start] = 1;
    let mut seed = Vec::new();
    let mut qi = 0;
    while qi < q.len() && (seed.len() as f64) < min_count {
        let k = q[qi];
        qi += 1;
        seed.push(k);
        let lx = k % cw;
        let ly = k / cw;
        let mut nbrs = [0usize; 4];
        let mut nn = 0;
        if lx > 0 {
            nbrs[nn] = k - 1;
            nn += 1;
        }
        if lx + 1 < cw {
            nbrs[nn] = k + 1;
            nn += 1;
        }
        if ly > 0 {
            nbrs[nn] = k - cw;
            nn += 1;
        }
        if ly + 1 < ch {
            nbrs[nn] = k + cw;
            nn += 1;
        }
        for &nb in &nbrs[..nn] {
            if in_comp[nb] == 0 || used[nb] != 0 {
                continue;
            }
            used[nb] = 1;
            q.push(nb);
        }
    }
    for k in seed {
        mask[k] = 1;
    }
}

fn fill_enclosed(mask: &mut [u8], w: &Win, allow: &Allow) {
    let (cw, ch) = (w.cw, w.ch);
    let n = cw * ch;
    let mut seen = vec![0u8; n];
    let mut stack: Vec<usize> = Vec::new();
    let push = |i: usize, seen: &mut Vec<u8>, stack: &mut Vec<usize>, mask: &[u8]| {
        if i >= n || seen[i] != 0 || mask[i] == 1 {
            return;
        }
        seen[i] = 1;
        stack.push(i);
    };
    for x in 0..cw {
        push(x, &mut seen, &mut stack, mask);
        push(x + (ch - 1) * cw, &mut seen, &mut stack, mask);
    }
    for y in 0..ch {
        push(y * cw, &mut seen, &mut stack, mask);
        push(cw - 1 + y * cw, &mut seen, &mut stack, mask);
    }
    while let Some(i) = stack.pop() {
        let lx = i % cw;
        let ly = i / cw;
        if lx > 0 {
            push(i - 1, &mut seen, &mut stack, mask);
        }
        if lx + 1 < cw {
            push(i + 1, &mut seen, &mut stack, mask);
        }
        if ly > 0 {
            push(i - cw, &mut seen, &mut stack, mask);
        }
        if ly + 1 < ch {
            push(i + cw, &mut seen, &mut stack, mask);
        }
    }
    for ly in 0..ch {
        for lx in 0..cw {
            let i = lx + ly * cw;
            if mask[i] == 1 || seen[i] != 0 {
                continue;
            }
            if !allow.ok(w.cx0 + lx as i64, w.cy0 + ly as i64) {
                continue;
            }
            mask[i] = 1;
        }
    }
}

/// closeDiagonalContacts (src/boltzmann.js): in place, while anything changes.
pub fn close_diagonal_contacts(mask: &mut [u8], cx0: i64, cy0: i64, cw: usize, ch: usize, center_x: f64, center_y: f64, allow: &Allow) {
    if cw < 2 || ch < 2 {
        return;
    }
    let mut guard = (cw * ch + 1) as i64;
    while guard > 0 {
        guard -= 1;
        let mut changed = false;
        for y in 0..ch - 1 {
            for x in 0..cw - 1 {
                let a = mask[x + y * cw] != 0;
                let b = mask[x + 1 + y * cw] != 0;
                let c = mask[x + (y + 1) * cw] != 0;
                let d = mask[x + 1 + (y + 1) * cw] != 0;
                let holes = if a && d && !b && !c {
                    [(x + 1, y), (x, y + 1)]
                } else if b && c && !a && !d {
                    [(x, y), (x + 1, y + 1)]
                } else {
                    continue;
                };
                let mut best: Option<(usize, usize)> = None;
                let mut best_d = f64::INFINITY;
                for &(hx, hy) in &holes {
                    let cx = cx0 + hx as i64;
                    let cy = cy0 + hy as i64;
                    if !allow.ok(cx, cy) {
                        continue;
                    }
                    let ddx = cx as f64 + 0.5 - center_x;
                    let ddy = cy as f64 + 0.5 - center_y;
                    let dist = ddx * ddx + ddy * ddy;
                    if dist < best_d {
                        best_d = dist;
                        best = Some((hx, hy));
                    }
                }
                let Some((bx, by)) = best else { continue };
                mask[bx + by * cw] = 1;
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
}

/// buildClosedDiskMask over the window.
pub fn closed_disk(w: &Win, radius: f64, allow: &Allow) -> Vec<u8> {
    let (cw, ch) = (w.cw, w.ch);
    let mut mask = vec![0u8; cw * ch];
    let r2 = radius * radius;
    for ly in 0..ch {
        for lx in 0..cw {
            let cx = w.cx0 + lx as i64;
            let cy = w.cy0 + ly as i64;
            if !allow.ok(cx, cy) {
                continue;
            }
            let dx = cx as f64 + 0.5 - w.center_x;
            let dy = cy as f64 + 0.5 - w.center_y;
            if dx * dx + dy * dy <= r2 {
                mask[lx + ly * cw] = 1;
            }
        }
    }
    close_diagonal_contacts(&mut mask, w.cx0, w.cy0, cw, ch, w.center_x, w.center_y, allow);
    mask
}

/// childShellFloor(domain, n): the child's mask cells dilated by n of this
/// window's fine cells (round), in this window's mask cells. None = null.
pub fn child_shell_floor(w: &Win, child: &Amr, n: i64) -> Option<Vec<u8>> {
    if !child.has_mask {
        return None;
    }
    let (cw, ch) = (w.cw as i64, w.ch as i64);
    let mut out = vec![0u8; (cw * ch) as usize];
    let ccw = child.cx1 - child.cx0;
    let cch = child.cy1 - child.cy0;
    // The round dilation's offsets, in JS's (oy, ox) order (the order does
    // not change the result: every hit only sets a bit).
    let mut offs: Vec<(i64, i64)> = Vec::new();
    let mut oy = -n;
    while oy <= n {
        let mut ox = -n;
        while ox <= n {
            if ox * ox + oy * oy <= n * n {
                offs.push((ox, oy));
            }
            ox += 1;
        }
        oy += 1;
    }
    let mut any = false;
    for ly in 0..cch {
        for lx in 0..ccw {
            if child.mask[(lx + ly * ccw) as usize] != 1 {
                continue;
            }
            let fi = child.cx0 + lx;
            let fj = child.cy0 + ly;
            for &(ox, oy) in &offs {
                // floor(domain.coarseX(f)) - domain.cx0 with
                // coarseX(f) = (cx0 - 1) + f * 0.5: integers, so
                // floor(f / 2) - 1 (an arithmetic shift is floor division).
                let x = ((fi + ox) >> 1) - 1;
                let y = ((fj + oy) >> 1) - 1;
                if x < 0 || y < 0 || x >= cw || y >= ch {
                    continue;
                }
                out[(x + y * cw) as usize] = 1;
                any = true;
            }
        }
    }
    if any {
        Some(out)
    } else {
        None
    }
}

/// sampleRootCurl: normalized root curl over the window (root cells).
pub fn root_curl(lat: &Lattice, w: &Win, speed: f64, dx: f64) -> Vec<f64> {
    let (cw, ch) = (w.cw, w.ch);
    let mut norm = vec![0.0f64; cw * ch];
    let curl = &lat.fields[CURL];
    for ly in 0..ch {
        let cy = w.cy0 + ly as i64;
        for lx in 0..cw {
            let cx = w.cx0 + lx as i64;
            let inside = cx >= 0 && cy >= 0 && (cx as usize) < lat.w && (cy as usize) < lat.h;
            let c = if inside { curl[cx as usize + cy as usize * lat.w] } else { 0.0 };
            norm[lx + ly * cw] = normalized_curl(c, speed, dx);
        }
    }
    norm
}

/// sampleParentFluidCurl: the parent's fluid, non-rind curl under each
/// node of the child window (the child cell index is the parent's node).
pub fn parent_fluid_curl(par: &Amr, plat: &Lattice, w: &Win, speed: f64, dx: f64) -> Vec<f64> {
    let (cw, ch) = (w.cw, w.ch);
    let mut norm = vec![0.0f64; cw * ch];
    let (pw, ph) = (plat.w as i64, plat.h as i64);
    let curl = &plat.fields[CURL];
    for ly in 0..ch {
        let cy = w.cy0 + ly as i64;
        for lx in 0..cw {
            let cx = w.cx0 + lx as i64;
            if cx < 0 || cy < 0 || cx >= pw || cy >= ph || par.role.is_empty() {
                continue;
            }
            let k = (cx + cy * pw) as usize;
            if par.role[k] != ROLE_FLUID {
                continue;
            }
            let pcx = ((par.cx0 - 1) as f64 + cx as f64 * 0.5).floor() as i64;
            let pcy = ((par.cy0 - 1) as f64 + cy as f64 * 0.5).floor() as i64;
            if !mask_at(par, pcx, pcy) {
                continue;
            }
            if !mask_at(par, pcx - 1, pcy) || !mask_at(par, pcx + 1, pcy) {
                continue;
            }
            if !mask_at(par, pcx, pcy - 1) || !mask_at(par, pcx, pcy + 1) {
                continue;
            }
            norm[lx + ly * cw] = normalized_curl(curl[k], speed, dx);
        }
    }
    norm
}

/// fieldCentroid: hot or masked cells' centre, else the window centre.
pub fn field_centroid(w: &Win, curl: &[f64], prev: Option<&[u8]>, cx1: i64, cy1: i64) -> (f64, f64) {
    let (mut sx, mut sy, mut n) = (0.0f64, 0.0f64, 0u32);
    for ly in 0..w.ch {
        let cy = w.cy0 + ly as i64;
        for lx in 0..w.cw {
            let cx = w.cx0 + lx as i64;
            let i = lx + ly * w.cw;
            let on = prev.is_some_and(|m| m[i] == 1);
            if curl[i] <= w.tau_on && !on {
                continue;
            }
            sx += cx as f64 + 0.5;
            sy += cy as f64 + 0.5;
            n += 1;
        }
    }
    if n == 0 {
        return ((w.cx0 + cx1) as f64 / 2.0, (w.cy0 + cy1) as f64 / 2.0);
    }
    (sx / n as f64, sy / n as f64)
}

/// stepCurlMask. `above` / `below` are the holds (already the window's
/// size; JS passes zeros for a fresh window).
pub fn step_curl_mask(w: &Win, floor: &[u8], prev: Option<&[u8]>, curl: &[f64], above: &mut [u8], below: &mut [u8], allow: &Allow) -> Vec<u8> {
    let (cw, ch) = (w.cw, w.ch);
    let n = cw * ch;
    let mut mask = vec![0u8; n];
    if let Some(p) = prev {
        mask.copy_from_slice(p);
    }
    for i in 0..n {
        if floor[i] == 1 {
            mask[i] = 1;
        }
    }
    if !allow.is_all() {
        for ly in 0..ch {
            for lx in 0..cw {
                if !allow.ok(w.cx0 + lx as i64, w.cy0 + ly as i64) {
                    mask[lx + ly * cw] = 0;
                }
            }
        }
    }
    update_holds(curl, above, below, w.tau_on, w.tau_off, w.hold);
    grow_one_layer(&mut mask, above, w, allow);
    seed_islands(&mut mask, above, w, allow);
    erode_one_layer(&mut mask, floor, below, w.hold, cw, ch);
    trim_one_layer(&mut mask, floor, w, curl);
    close_diagonal_contacts(&mut mask, w.cx0, w.cy0, cw, ch, w.center_x, w.center_y, allow);
    trim_one_layer(&mut mask, floor, w, curl);
    close_diagonal_contacts(&mut mask, w.cx0, w.cy0, cw, ch, w.center_x, w.center_y, allow);
    if floor.iter().any(|&v| v == 1) {
        fill_enclosed(&mut mask, w, allow);
        trim_one_layer(&mut mask, floor, w, curl);
    }
    mask
}

/// stepCurlMask's hold clamp: Math.max(1, Math.min(255, hold)).
pub fn clamp_hold(hold: f64) -> f64 {
    js_max(1.0, js_min(255.0, hold))
}

/// updateFieldHolds over the root: `rects` [cx0, cy0, cx1, cy1] × n are the
/// boat and field windows (cells inside one reset both holds).
#[allow(clippy::too_many_arguments)]
pub fn field_holds(lat: &Lattice, rects: &[i32], above: &mut [u8], below: &mut [u8], speed: f64, dx: f64, tau_on: f64, tau_off: f64, hold: f64) {
    let (w, h) = (lat.w, lat.h);
    let curl = &lat.fields[CURL];
    for y in 0..h {
        for x in 0..w {
            let i = x + y * w;
            let (xi, yi) = (x as i32, y as i32);
            let covered = rects.chunks_exact(4).any(|r| xi >= r[0] && xi < r[2] && yi >= r[1] && yi < r[3]);
            if covered {
                above[i] = 0;
                below[i] = 0;
                continue;
            }
            let norm = normalized_curl(curl[i], speed, dx);
            if norm > tau_on {
                if (above[i] as f64) < hold {
                    above[i] = above[i].wrapping_add(1);
                }
                below[i] = 0;
            } else if norm < tau_off {
                if (below[i] as f64) < hold {
                    below[i] = below[i].wrapping_add(1);
                }
                above[i] = 0;
            } else {
                above[i] = 0;
                below[i] = 0;
            }
        }
    }
}

/// domainTrack.js largestHeldCluster: the largest 4-connected component of
/// root cells with above >= hold that no window rectangle covers, scanned
/// row-major over the interior; the first component of maximal size wins
/// (strict `>`). `above` is the root field hold array, `rects` the boat and
/// field windows. Returns the component in DFS pop order, as JS builds it
/// (clusterCentroid sums it in that order).
pub fn largest_held_cluster(w: usize, h: usize, above: &[u8], rects: &[i32], hold: f64, seed_min: f64) -> Option<Vec<u32>> {
    let covered = |x: usize, y: usize| {
        let (xi, yi) = (x as i32, y as i32);
        rects.chunks_exact(4).any(|r| xi >= r[0] && xi < r[2] && yi >= r[1] && yi < r[3])
    };
    let mut seen = vec![0u8; w * h];
    let mut stack: Vec<u32> = Vec::new();
    let mut best: Option<Vec<u32>> = None;
    for y in 1..h.saturating_sub(1) {
        for x in 1..w.saturating_sub(1) {
            let i = x + y * w;
            if seen[i] != 0 || (above[i] as f64) < hold {
                continue;
            }
            if covered(x, y) {
                continue;
            }
            let mut comp: Vec<u32> = Vec::new();
            stack.push(i as u32);
            seen[i] = 1;
            while let Some(k) = stack.pop() {
                comp.push(k);
                let k = k as usize;
                let cx = k % w;
                let cy = k / w;
                // nbrs in JS order: west, east, north, south.
                let mut nbrs = [usize::MAX; 4];
                let mut nn = 0;
                if cx > 1 {
                    nbrs[nn] = k - 1;
                    nn += 1;
                }
                if cx + 2 < w {
                    nbrs[nn] = k + 1;
                    nn += 1;
                }
                if cy > 1 {
                    nbrs[nn] = k - w;
                    nn += 1;
                }
                if cy + 2 < h {
                    nbrs[nn] = k + w;
                    nn += 1;
                }
                for &nb in &nbrs[..nn] {
                    if seen[nb] != 0 || (above[nb] as f64) < hold {
                        continue;
                    }
                    let nx = nb % w;
                    let ny = nb / w;
                    if covered(nx, ny) {
                        continue;
                    }
                    seen[nb] = 1;
                    stack.push(nb as u32);
                }
            }
            let len = comp.len() as f64;
            let better = match &best {
                None => true,
                Some(b) => len > b.len() as f64,
            };
            if len >= seed_min && better {
                best = Some(comp);
            }
        }
    }
    best
}
