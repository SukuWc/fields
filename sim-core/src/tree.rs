//! Phase 2b-2: questions about the refinement tree (src/boltzmann.js) that
//! used to walk JS masks cell by cell: `_maskAt`, `levelAt`, `_ownsWrite`,
//! and the lists built from them — the restriction list (`_amrRestrict`,
//! `_restrictLeaving`, `setMask`'s leavers and enterers), the stream sets
//! (`_syncStreamCells`, root `_rebuildInteriorCells`) — plus the barrier
//! refresh and the root's Dirichlet edges (`setBoundaries`).
//!
//! Every window's geometry is what its last `amr_classify` saw. JS hands
//! the tree shape per call as a preorder list of (Amr pointer, child
//! count); it is a handful of nodes.

use crate::amr::restrict;
use crate::amr::Amr;
use crate::amr::ROLE_FLUID;
use crate::kernel::set_equil;
use crate::kernel::Lattice;
use crate::kernel::RHO;
use crate::kernel::UX;
use crate::kernel::UY;
use crate::topo::fill_list;
use crate::topo::Geo;

/// One window and its children, as JS passed them.
pub struct Node {
    a: *const Amr,
    kids: Vec<Node>,
}

impl Node {
    #[inline(always)]
    pub fn amr(&self) -> &Amr {
        unsafe { &*self.a }
    }
}

/// Amr pointer for a tree word: the pointer itself on wasm32, its 1-based
/// handle's pointer on 64-bit hosts (see handles.rs).
#[inline(always)]
pub fn amr_from_word(w: u32) -> *const Amr {
    #[cfg(target_pointer_width = "64")]
    {
        crate::handles::amr_ptr(w) as *const Amr
    }
    #[cfg(not(target_pointer_width = "64"))]
    {
        w as usize as *const Amr
    }
}

/// Parse one subtree [ptr, nkids, kid subtrees...] at `pos`.
pub fn parse(buf: &[u32], pos: &mut usize) -> Node {
    let a = amr_from_word(buf[*pos]);
    let n = buf[*pos + 1] as usize;
    *pos += 2;
    let mut kids = Vec::with_capacity(n);
    for _ in 0..n {
        kids.push(parse(buf, pos));
    }
    Node { a, kids }
}

/// Parse [n, n subtrees...] at `pos`.
pub fn parse_list(buf: &[u32], pos: &mut usize) -> Vec<Node> {
    let n = buf[*pos] as usize;
    *pos += 1;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        out.push(parse(buf, pos));
    }
    out
}

/// _maskAt(cx, cy) for integer coordinates.
#[inline(always)]
pub fn mask_at(a: &Amr, x: i64, y: i64) -> bool {
    if x < a.cx0 || y < a.cy0 || x >= a.cx1 || y >= a.cy1 {
        return false;
    }
    if !a.has_mask {
        return true;
    }
    let cw = a.cx1 - a.cx0;
    a.mask[((x - a.cx0) + (y - a.cy0) * cw) as usize] == 1
}

/// levelAt(cx, cy) for integer coordinates (containsCoarse is then _maskAt).
pub fn level_at(n: &Node, x: i64, y: i64) -> i32 {
    let a = n.amr();
    if !mask_at(a, x, y) {
        return 0;
    }
    let fi = (x - (a.cx0 - 1)) * 2;
    let fj = (y - (a.cy0 - 1)) * 2;
    let mut level = 1;
    for k in &n.kids {
        let cl = level_at(k, fi, fj);
        if cl > 0 && cl + 1 > level {
            level = cl + 1;
        }
    }
    level
}

/// _ownsWrite(cx, cy): `me` is this window, `sibs` its parent's domains and
/// `idx` its index there (-1 when it is not in that list).
pub fn owns_write(me: &Node, sibs: &[Node], idx: i64, x: i64, y: i64) -> bool {
    let mine = level_at(me, x, y);
    if mine <= 0 {
        return false;
    }
    for (i, s) in sibs.iter().enumerate() {
        let i = i as i64;
        if i == idx {
            continue;
        }
        let other = level_at(s, x, y);
        if other > mine || (other == mine && i > idx) {
            return false;
        }
    }
    true
}

/// The window and fine / parent sizes a restriction list needs.
pub struct Ctx<'a> {
    pub me: &'a Node,
    pub sibs: &'a [Node],
    pub idx: i64,
    pub w: i64,
    pub h: i64,
    pub pw: i64,
    pub ph: i64,
}

/// What `which` the list is for.
pub enum Pick<'a> {
    /// averageToCoarse: every masked, owned cell.
    All,
    /// _restrictLeaving: masked, owned cells whose storage leaves on a
    /// slide by (di, dj) fine nodes.
    Leaving(i64, i64),
    /// setMask: cells on now, off in `next`, owned.
    Leavers(&'a [u8]),
}

/// Fill this window's rlist with (fi0, fj0, parent index) in the JS loop
/// order, applying _restrictCell's lattice-range checks; returns the count.
pub fn restrict_list(c: &Ctx, pick: Pick) -> usize {
    let a = c.me.a as *mut Amr;
    // Take the list out first: no &mut is live while the tree is read.
    let mut out = unsafe { std::mem::take(&mut (*a).rlist) };
    let me = c.me.amr();
    let (cx0, cy0, cx1, cy1) = (me.cx0, me.cy0, me.cx1, me.cy1);
    let cw = cx1 - cx0;
    out.clear();
    for cy in cy0..cy1 {
        for cx in cx0..cx1 {
            if !mask_at(me, cx, cy) {
                continue;
            }
            let fi0 = (cx - (cx0 - 1)) * 2;
            let fj0 = (cy - (cy0 - 1)) * 2;
            match pick {
                Pick::All => {}
                Pick::Leaving(di, dj) => {
                    let ni = fi0 - di;
                    let nj = fj0 - dj;
                    if ni >= 0 && ni < c.w && nj >= 0 && nj < c.h {
                        continue;
                    }
                }
                Pick::Leavers(next) => {
                    if next[((cx - cx0) + (cy - cy0) * cw) as usize] == 1 {
                        continue;
                    }
                }
            }
            if !owns_write(c.me, c.sibs, c.idx, cx, cy) {
                continue;
            }
            if fi0 < 0 || fj0 < 0 || fi0 >= c.w || fj0 >= c.h {
                continue;
            }
            if cx < 0 || cy < 0 || cx >= c.pw || cy >= c.ph {
                continue;
            }
            out.push(fi0 as u32);
            out.push(fj0 as u32);
            out.push((cx + cy * c.pw) as u32);
        }
    }
    let n = out.len() / 3;
    unsafe { (*a).rlist = out };
    n
}

/// Build a list and restrict it onto the parent (Eq. 30/33, amr::restrict).
pub fn restrict_pick(c: &Ctx, pick: Pick, dom: &mut Lattice, par: &mut Lattice, scale: f64) {
    let n = restrict_list(c, pick);
    restrict(c.me.amr(), n, dom, par, scale);
}

/// setMask's cell pass: restrict the owned leavers, then fill the enterers
/// from the parent (the JS order). This window's `next` holds the new mask.
pub fn set_mask(c: &Ctx, dom: &mut Lattice, par: &mut Lattice, rscale: f64, fscale: f64) {
    let a = c.me.a as *mut Amr;
    let next = unsafe { std::mem::take(&mut (*a).next) };
    restrict_pick(c, Pick::Leavers(&next), dom, par, rscale);
    let mut list = unsafe { std::mem::take(&mut (*a).list) };
    let me = c.me.amr();
    let (cx0, cy0, cx1, cy1) = (me.cx0, me.cy0, me.cx1, me.cy1);
    let cw = cx1 - cx0;
    list.clear();
    for cy in cy0..cy1 {
        for cx in cx0..cx1 {
            let on = next[((cx - cx0) + (cy - cy0) * cw) as usize] == 1;
            if on && !mask_at(me, cx, cy) {
                // _injectCoarseCell: the 2×2 fine nodes from the coincident one.
                let fi0 = (cx - (cx0 - 1)) * 2;
                let fj0 = (cy - (cy0 - 1)) * 2;
                for dj in 0..=1 {
                    for di in 0..=1 {
                        let fi = fi0 + di;
                        let fj = fj0 + dj;
                        if fi >= 0 && fj >= 0 && fi < c.w && fj < c.h {
                            list.push((fi + fj * c.w) as u32);
                        }
                    }
                }
            }
        }
    }
    let n = list.len();
    unsafe {
        (*a).list = list;
        (*a).next = next;
    }
    let g = Geo { cx0, cy0, cx1, cy1, w: c.w as usize, h: c.h as usize, pw: c.pw, ph: c.ph };
    fill_list(c.me.amr(), n, &g, dom, par, fscale);
}

/// _syncStreamCells: the fluid list minus nodes a child masks together with
/// its four neighbours (per child). Writes a.stream and the lattice mask
/// the kernel walks; returns the count.
pub fn domain_stream(a: &mut Amr, kids: &[Node], dom: &mut Lattice) -> usize {
    let (w, h) = (dom.w as i64, dom.h as i64);
    let m = &mut dom.mask;
    m.fill(0);
    for &k in &a.fluid {
        m[k as usize] = 1;
    }
    for c in kids {
        let ca = c.amr();
        for y in ca.cy0..ca.cy1 {
            for x in ca.cx0..ca.cx1 {
                if !mask_at(ca, x, y) {
                    continue;
                }
                if !mask_at(ca, x - 1, y) || !mask_at(ca, x + 1, y) {
                    continue;
                }
                if !mask_at(ca, x, y - 1) || !mask_at(ca, x, y + 1) {
                    continue;
                }
                if x < 0 || y < 0 || x >= w || y >= h {
                    continue;
                }
                m[(x + y * w) as usize] = 0;
            }
        }
    }
    a.stream.clear();
    for &k in &a.fluid {
        if m[k as usize] == 1 {
            a.stream.push(k);
        }
    }
    a.stream.len()
}

/// Root _rebuildInteriorCells: covered = union of the level-1 masks. Stream
/// is every inner cell but the deep covered ones, interior every inner cell
/// not covered. Writes lat.stream / lat.interior and the stream mask.
pub fn root_stream(lat: &mut Lattice, doms: &[Node]) {
    let (w, h) = (lat.w as i64, lat.h as i64);
    let mut cov = vec![0u8; (w * h) as usize];
    for d in doms {
        let a = d.amr();
        for y in a.cy0.max(0)..a.cy1.min(h) {
            for x in a.cx0.max(0)..a.cx1.min(w) {
                if mask_at(a, x, y) {
                    cov[(x + y * w) as usize] = 1;
                }
            }
        }
    }
    lat.stream.clear();
    lat.interior.clear();
    lat.mask.fill(0);
    for y in 1..h - 1 {
        for x in 1..w - 1 {
            let k = (x + y * w) as usize;
            let on = cov[k] == 1;
            let deep = on && cov[k - 1] == 1 && cov[k + 1] == 1 && cov[k - w as usize] == 1 && cov[k + w as usize] == 1;
            if !deep {
                lat.stream.push(k as u32);
                lat.mask[k] = 1;
            }
            if !on {
                lat.interior.push(k as u32);
            }
        }
    }
}

/// _refreshBarriersLattice: a fine node is a barrier when any parent node it
/// overlaps is. `margin` 1 leaves the outer ring alone.
pub fn refresh_barriers(dom: &mut Lattice, par: &Lattice, cx0: i64, cy0: i64, margin: usize) {
    let (w, h) = (dom.w, dom.h);
    let (pw, ph) = (par.w as i64, par.h as i64);
    if w < 2 * margin || h < 2 * margin {
        return;
    }
    for fj in margin..h - margin {
        let iy = cy0 - 1 + (fj / 2) as i64;
        let (by0, by1) = if fj % 2 == 1 { (iy, iy + 1) } else { (iy, iy) };
        let by0 = by0.max(0);
        let by1 = by1.min(ph - 1);
        for fi in margin..w - margin {
            let ix = cx0 - 1 + (fi / 2) as i64;
            let (bx0, bx1) = if fi % 2 == 1 { (ix, ix + 1) } else { (ix, ix) };
            let bx0 = bx0.max(0);
            let bx1 = bx1.min(pw - 1);
            let mut b = 0u8;
            let mut by = by0;
            while by <= by1 && b == 0 {
                for bx in bx0..=bx1 {
                    if par.barrier[(bx + by * pw) as usize] != 0 {
                        b = 1;
                    }
                }
                by += 1;
            }
            dom.barrier[fi + fj * w] = b;
        }
    }
}

/// Boltzmann.setBoundaries: every edge node to f_eq(1, (h, v)).
pub fn set_boundaries(lat: &mut Lattice, hs: f64, vs: f64) {
    if !hs.is_finite() || !vs.is_finite() {
        return;
    }
    let (w, h) = (lat.w, lat.h);
    let p = lat.ptrs();
    unsafe {
        for x in 0..w {
            set_equil(&p, x, hs, vs, 1.0);
            set_equil(&p, x + (h - 1) * w, hs, vs, 1.0);
        }
        for y in 1..h.saturating_sub(1) {
            set_equil(&p, y * w, hs, vs, 1.0);
            set_equil(&p, (w - 1) + y * w, hs, vs, 1.0);
        }
    }
}

/// coveredByChild(d, fi, fj).
fn covered(n: &Node, fi: i64, fj: i64) -> bool {
    n.kids.iter().any(|k| mask_at(k.amr(), fi, fj))
}

/// syncPair for two same-level windows A and B (A's node offset (ox, oy)
/// in B's nodes): on every node fluid in both, the owner's populations and
/// macros go to the other. `a_later`: A is the later domain (wins ties).
/// The lattices must be distinct.
pub fn sync_pair(an: &Node, bn: &Node, la: &mut Lattice, lb: &mut Lattice, ox: i64, oy: i64, a_later: bool) {
    const SYNC: [usize; 12] = [0, 1, 2, 3, 4, 5, 6, 7, 8, RHO, UX, UY];
    let (aw, ah, bw, bh) = (la.w as i64, la.h as i64, lb.w as i64, lb.h as i64);
    let i0 = 0.max(-ox);
    let i1 = aw.min(bw - ox);
    let j0 = 0.max(-oy);
    let j1 = ah.min(bh - oy);
    if !(i1 > i0 && j1 > j0) {
        return;
    }
    let (ra, rb) = (&an.amr().role, &bn.amr().role);
    let fluid = |r: &Vec<u8>, w: i64, h: i64, i: i64, j: i64| {
        i >= 0 && j >= 0 && i < w && j < h && !r.is_empty() && r[(i + j * w) as usize] == ROLE_FLUID
    };
    let pa = la.ptrs();
    let pb = lb.ptrs();
    for fj in j0..j1 {
        for fi in i0..i1 {
            if !fluid(ra, aw, ah, fi, fj) {
                continue;
            }
            let (gi, gj) = (fi + ox, fj + oy);
            if !fluid(rb, bw, bh, gi, gj) {
                continue;
            }
            let ca = covered(an, fi, fj);
            let cb = covered(bn, gi, gj);
            let a_owns = if ca != cb { ca } else { a_later };
            let ka = (fi + fj * aw) as usize;
            let kb = (gi + gj * bw) as usize;
            let (sp, dp, ks, kd, sbar, dbar) = if a_owns {
                (&pa, &pb, ka, kb, la.barrier[ka], lb.barrier[kb])
            } else {
                (&pb, &pa, kb, ka, lb.barrier[kb], la.barrier[ka])
            };
            if sbar != 0 || dbar != 0 {
                continue;
            }
            unsafe {
                for &f in SYNC.iter() {
                    dp.s(f, kd, sp.g(f, ks));
                }
            }
        }
    }
}
