//! SailZone sim core, phase 1: the root (non-refined) D2Q9 lattice of
//! `Boltzmann` in src/boltzmann.js.
//!
//! Every expression keeps the JS operand order and parenthesisation, so the
//! results are bit-identical to the JS reference: Rust never contracts
//! `a * b + c` into an FMA unless `mul_add` is written, and there is no
//! fast-math. JS numbers are IEEE doubles, so f64 arithmetic in the same order
//! gives the same bits.
//!
//! Layout: structure of arrays, one `Vec<f64>` per field, so JS can address
//! each field with a `Float64Array` view (src/sim-core-wasm.js). Population
//! index: 0 f0, 1 fN, 2 fS, 3 fE, 4 fW, 5 fNE, 6 fSE, 7 fNW, 8 fSW. Fields
//! 9..=16 are the incoming buffers fN_in..fSW_in (same order, index - 8),
//! then 17 rho, 18 ux, 19 uy, 20 curl.
//!
//! The grid has no size limit beyond memory: it is allocated from `w` and `h`
//! the caller passes. Neighbours are implicit (k ± 1, k ± w); only the
//! interior (1 ..= w-2, 1 ..= h-2) is ever stepped, so every neighbour index
//! is in range.

pub mod amr;
pub mod deposit;
pub mod dmath;
pub mod force;
#[cfg(target_pointer_width = "64")]
pub mod handles;
pub mod kernel;
pub mod mask;
pub mod sample;
pub mod topo;
pub mod tree;

pub use amr::Amr;
pub use kernel::Lattice;
pub use kernel::NFIELDS;

// ---------- wasm exports (plain extern "C", no wasm-bindgen) ----------
// Every pointer is a byte offset into the module's memory. lat_new allocates
// and may grow memory: JS must re-acquire its typed-array views after it.

#[no_mangle]
pub extern "C" fn lat_new(w: u32, h: u32) -> *mut Lattice {
    let p = Box::into_raw(Box::new(Lattice::new(w as usize, h as usize)));
    #[cfg(target_pointer_width = "64")]
    handles::lat_add(p as usize);
    p
}

/// # Safety
/// `p` must come from `lat_new` and not be freed yet.
#[no_mangle]
pub unsafe extern "C" fn lat_free(p: *mut Lattice) {
    if !p.is_null() {
        #[cfg(target_pointer_width = "64")]
        handles::lat_remove(p as usize);
        drop(Box::from_raw(p));
    }
}

/// # Safety
/// `p` must be a live lattice.
#[no_mangle]
pub unsafe extern "C" fn lat_field_ptr(p: *mut Lattice, field: u32) -> *mut f64 {
    (&mut (*p).fields)[field as usize].as_mut_ptr()
}

/// # Safety
/// `p` must be a live lattice.
#[no_mangle]
pub unsafe extern "C" fn lat_barrier_ptr(p: *mut Lattice) -> *mut u8 {
    (&mut (*p).barrier).as_mut_ptr()
}

/// # Safety
/// `p` must be a live lattice.
#[no_mangle]
pub unsafe extern "C" fn lat_mask_ptr(p: *mut Lattice) -> *mut u8 {
    (&mut (*p).mask).as_mut_ptr()
}

/// One collideAndStream over the cells whose mask byte is set, in row-major
/// order. kernel 0: four full passes like the JS; 1: fused row pipeline.
///
/// # Safety
/// `p` must be a live lattice.
#[no_mangle]
pub unsafe extern "C" fn lat_step(p: *mut Lattice, omega: f64, kernel: u32) {
    let l = &mut *p;
    if kernel == 1 {
        l.step_fused(omega);
    } else {
        l.step_ref(omega);
    }
}

/// Root curl for every interior cell (Boltzmann.computeCurl on the root).
///
/// # Safety
/// `p` must be a live lattice.
#[no_mangle]
pub unsafe extern "C" fn lat_curl(p: *mut Lattice) {
    (*p).curl();
}

/// Bumped when the export set or the memory layout changes.
#[no_mangle]
pub extern "C" fn sim_core_abi() -> u32 {
    9
}

// ---------- phase 2a: refinement-domain hot path (amr.rs) ----------
// An Amr holds one domain's ghost plan, ghost snapshot, node roles and
// restriction list. The *_buf calls resize a buffer (may grow memory: JS
// re-acquires views) and return its pointer for JS to fill.

#[no_mangle]
pub extern "C" fn amr_new() -> *mut Amr {
    let a = Box::into_raw(Box::new(Amr::new()));
    #[cfg(target_pointer_width = "64")]
    handles::amr_add(a as usize);
    a
}

/// # Safety
/// `a` must come from `amr_new` and not be freed yet.
#[no_mangle]
pub unsafe extern "C" fn amr_free(a: *mut Amr) {
    if !a.is_null() {
        #[cfg(target_pointer_width = "64")]
        handles::amr_remove(a as usize);
        drop(Box::from_raw(a));
    }
}

/// Plan for `n` ghosts (8 doubles each); also sizes the snapshot (12 each).
///
/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_plan_buf(a: *mut Amr, n: u32) -> *mut f64 {
    let a = &mut *a;
    a.plan.clear();
    a.plan.resize(n as usize * amr::PLAN, 0.0);
    a.snap.clear();
    a.snap.resize(n as usize * 12, 0.0);
    a.plan.as_mut_ptr()
}

/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_role_buf(a: *mut Amr, n: u32) -> *mut u8 {
    let a = &mut *a;
    a.role.clear();
    a.role.resize(n as usize, 0);
    a.role.as_mut_ptr()
}

/// Restriction list capacity for `n` entries (3 u32 each).
///
/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_rlist_buf(a: *mut Amr, n: u32) -> *mut u32 {
    let a = &mut *a;
    if a.rlist.len() < n as usize * 3 {
        a.rlist.resize(n as usize * 3, 0);
    }
    a.rlist.as_mut_ptr()
}

/// # Safety
/// All pointers live; `dom` and `par` distinct.
#[no_mangle]
pub unsafe extern "C" fn amr_inject(a: *mut Amr, dom: *mut Lattice, par: *mut Lattice, scale: f64) {
    amr::inject(&*a, &mut *dom, &mut *par, scale);
}

/// saveCoarseBoundary: inject, then snapshot the ghosts.
///
/// # Safety
/// All pointers live; `dom` and `par` distinct.
#[no_mangle]
pub unsafe extern "C" fn amr_save(a: *mut Amr, dom: *mut Lattice, par: *mut Lattice, scale: f64) {
    amr::inject(&*a, &mut *dom, &mut *par, scale);
    amr::snapshot(&mut *a, &mut *dom);
}

/// # Safety
/// All pointers live.
#[no_mangle]
pub unsafe extern "C" fn amr_restore(a: *mut Amr, dom: *mut Lattice) {
    amr::restore(&*a, &mut *dom);
}

/// # Safety
/// All pointers live.
#[no_mangle]
pub unsafe extern "C" fn amr_interp(a: *mut Amr, dom: *mut Lattice, alpha: f64) {
    amr::interpolate(&*a, &mut *dom, alpha);
}

/// # Safety
/// All pointers live; `dom` and `par` distinct; rlist holds `n` entries.
#[no_mangle]
pub unsafe extern "C" fn amr_restrict(a: *mut Amr, n: u32, dom: *mut Lattice, par: *mut Lattice, scale: f64) {
    amr::restrict(&*a, n as usize, &mut *dom, &mut *par, scale);
}

// --- Phase 2b: topology (topo.rs) ---

#[allow(clippy::too_many_arguments)]
fn geo(cx0: i32, cy0: i32, cx1: i32, cy1: i32, w: u32, h: u32, pw: u32, ph: u32) -> topo::Geo {
    topo::Geo {
        cx0: cx0 as i64,
        cy0: cy0 as i64,
        cx1: cx1 as i64,
        cy1: cy1 as i64,
        w: w as usize,
        h: h as usize,
        pw: pw as i64,
        ph: ph as i64,
    }
}

/// Mask buffer (parent cells of the window, row-major) for JS to fill
/// before amr_classify.
///
/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_mask_buf(a: *mut Amr, n: u32) -> *mut u8 {
    let a = &mut *a;
    a.mask.clear();
    a.mask.resize(n as usize, 0);
    a.mask.as_mut_ptr()
}

/// _classifyNodes + the ghost plan. Returns the ghost count; roles, ghost
/// and fluid lists and the dilated mask are read back through the
/// pointers below until the next call that may grow memory.
///
/// # Safety
/// `a` must be live; with `has_mask` the mask buffer holds (cx1-cx0)*(cy1-cy0) bytes.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn amr_classify(
    a: *mut Amr,
    cx0: i32,
    cy0: i32,
    cx1: i32,
    cy1: i32,
    has_mask: u32,
    w: u32,
    h: u32,
    pw: u32,
    ph: u32,
) -> u32 {
    let a = &mut *a;
    let g = geo(cx0, cy0, cx1, cy1, w, h, pw, ph);
    topo::classify(a, &g, has_mask != 0);
    a.ghost.len() as u32
}

/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_nfluid(a: *mut Amr) -> u32 {
    (*a).fluid.len() as u32
}

/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_ghost_ptr(a: *mut Amr) -> *const u32 {
    (*a).ghost.as_ptr()
}

/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_fluid_ptr(a: *mut Amr) -> *const u32 {
    (*a).fluid.as_ptr()
}

/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_role_ptr(a: *mut Amr) -> *const u8 {
    (*a).role.as_ptr()
}

/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_solid_ptr(a: *mut Amr) -> *const u8 {
    (*a).solid.as_ptr()
}

/// Fill list capacity for `n` cell indices.
///
/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_list_buf(a: *mut Amr, n: u32) -> *mut u32 {
    let a = &mut *a;
    if a.list.len() < n as usize {
        a.list.resize(n as usize, 0);
    }
    a.list.as_mut_ptr()
}

/// The constructor's fill from the parent (every node).
///
/// # Safety
/// Pointers live; `dom` and `par` distinct; `dom` is w*h.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn amr_fill_all(
    dom: *mut Lattice,
    par: *mut Lattice,
    scale: f64,
    cx0: i32,
    cy0: i32,
    cx1: i32,
    cy1: i32,
    pw: u32,
    ph: u32,
) {
    let d = &mut *dom;
    let g = geo(cx0, cy0, cx1, cy1, d.w as u32, d.h as u32, pw, ph);
    topo::fill_all(&g, d, &mut *par, scale);
}

/// Fill the first `n` cells of the fill list from the parent.
///
/// # Safety
/// Pointers live; `dom` and `par` distinct; list holds `n` indices < w*h.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn amr_fill_list(
    a: *mut Amr,
    n: u32,
    dom: *mut Lattice,
    par: *mut Lattice,
    scale: f64,
    cx0: i32,
    cy0: i32,
    pw: u32,
    ph: u32,
) {
    let d = &mut *dom;
    let g = geo(cx0, cy0, cx0, cy0, d.w as u32, d.h as u32, pw, ph);
    topo::fill_list(&*a, n as usize, &g, d, &mut *par, scale);
}

/// _slideAndRebuild's storage shift by (di, dj) fine nodes, then the
/// uncovered nodes from the parent at the new origin (cx0, cy0).
///
/// # Safety
/// Pointers live; `dom` and `par` distinct.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn amr_slide(
    dom: *mut Lattice,
    par: *mut Lattice,
    scale: f64,
    di: i32,
    dj: i32,
    cx0: i32,
    cy0: i32,
    pw: u32,
    ph: u32,
) {
    let d = &mut *dom;
    let g = geo(cx0, cy0, cx0, cy0, d.w as u32, d.h as u32, pw, ph);
    topo::slide(&g, d, &mut *par, scale, di as i64, dj as i64);
}

// --- Phase 2b-2: the refinement tree (tree.rs) ---

/// Scratch for the tree shape JS passes with each tree call.
static mut TREE: Vec<u32> = Vec::new();

fn tree() -> &'static [u32] {
    unsafe { &*core::ptr::addr_of!(TREE) }
}

/// Tree-shape buffer for `n` words, for JS to fill before a tree call.
#[no_mangle]
pub extern "C" fn tree_buf(n: u32) -> *mut u32 {
    unsafe {
        let t = &mut *core::ptr::addr_of_mut!(TREE);
        if t.len() < n as usize {
            t.resize(n as usize, 0);
        }
        t.as_mut_ptr()
    }
}

/// Tree buffer [idx + 1, me subtree, siblings list] → restriction context.
fn with_ctx<R>(dims: (usize, usize, usize, usize), f: impl FnOnce(&tree::Ctx) -> R) -> R {
    let buf = tree();
    let idx = buf[0] as i64 - 1;
    let mut pos = 1;
    let me = tree::parse(buf, &mut pos);
    let sibs = tree::parse_list(buf, &mut pos);
    let c = tree::Ctx {
        me: &me,
        sibs: &sibs,
        idx,
        w: dims.0 as i64,
        h: dims.1 as i64,
        pw: dims.2 as i64,
        ph: dims.3 as i64,
    };
    f(&c)
}

/// averageToCoarse: list the masked, owned cells and restrict them.
///
/// # Safety
/// Lattices live and distinct; the tree buffer holds live Amr pointers.
#[no_mangle]
pub unsafe extern "C" fn amr_restrict_tree(dom: *mut Lattice, par: *mut Lattice, scale: f64) {
    let dims = ((*dom).w, (*dom).h, (*par).w, (*par).h);
    let (d, p) = (&mut *dom, &mut *par);
    with_ctx(dims, |c| tree::restrict_pick(c, tree::Pick::All, d, p, scale));
}

/// _restrictLeaving for a slide by (di, dj) fine nodes.
///
/// # Safety
/// As amr_restrict_tree.
#[no_mangle]
pub unsafe extern "C" fn amr_restrict_leaving(dom: *mut Lattice, par: *mut Lattice, scale: f64, di: i32, dj: i32) {
    let dims = ((*dom).w, (*dom).h, (*par).w, (*par).h);
    let (d, p) = (&mut *dom, &mut *par);
    with_ctx(dims, |c| {
        tree::restrict_pick(c, tree::Pick::Leaving(di as i64, dj as i64), d, p, scale)
    });
}

/// setMask's next mask buffer.
///
/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_next_buf(a: *mut Amr, n: u32) -> *mut u8 {
    let a = &mut *a;
    a.next.clear();
    a.next.resize(n as usize, 0);
    a.next.as_mut_ptr()
}

/// setMask's cell pass (leavers restricted, enterers filled).
///
/// # Safety
/// As amr_restrict_tree; the next buffer holds the window's cw*ch bytes.
#[no_mangle]
pub unsafe extern "C" fn amr_set_mask(dom: *mut Lattice, par: *mut Lattice, rscale: f64, fscale: f64) {
    let dims = ((*dom).w, (*dom).h, (*par).w, (*par).h);
    let (d, p) = (&mut *dom, &mut *par);
    with_ctx(dims, |c| tree::set_mask(c, d, p, rscale, fscale));
}

/// _syncStreamCells; the tree buffer is [children list]. Returns the count.
///
/// # Safety
/// `a`, `dom` live; the tree buffer holds live Amr pointers.
#[no_mangle]
pub unsafe extern "C" fn amr_domain_stream(a: *mut Amr, dom: *mut Lattice) -> u32 {
    let mut pos = 0;
    let kids = tree::parse_list(tree(), &mut pos);
    tree::domain_stream(&mut *a, &kids, &mut *dom) as u32
}

/// # Safety
/// `a` must be live.
#[no_mangle]
pub unsafe extern "C" fn amr_stream_ptr(a: *mut Amr) -> *const u32 {
    (*a).stream.as_ptr()
}

/// Root _rebuildInteriorCells; the tree buffer is [domains list].
///
/// # Safety
/// `lat` live; the tree buffer holds live Amr pointers.
#[no_mangle]
pub unsafe extern "C" fn lat_root_stream(lat: *mut Lattice) {
    let mut pos = 0;
    let doms = tree::parse_list(tree(), &mut pos);
    tree::root_stream(&mut *lat, &doms);
}

/// # Safety
/// `lat` must be live.
#[no_mangle]
pub unsafe extern "C" fn lat_stream_ptr(lat: *mut Lattice) -> *const u32 {
    (*lat).stream.as_ptr()
}

/// # Safety
/// `lat` must be live.
#[no_mangle]
pub unsafe extern "C" fn lat_stream_len(lat: *mut Lattice) -> u32 {
    (*lat).stream.len() as u32
}

/// # Safety
/// `lat` must be live.
#[no_mangle]
pub unsafe extern "C" fn lat_interior_ptr(lat: *mut Lattice) -> *const u32 {
    (*lat).interior.as_ptr()
}

/// # Safety
/// `lat` must be live.
#[no_mangle]
pub unsafe extern "C" fn lat_interior_len(lat: *mut Lattice) -> u32 {
    (*lat).interior.len() as u32
}

/// _refreshBarriersLattice.
///
/// # Safety
/// Lattices live and distinct.
#[no_mangle]
pub unsafe extern "C" fn amr_refresh_barriers(dom: *mut Lattice, par: *mut Lattice, cx0: i32, cy0: i32, margin: u32) {
    tree::refresh_barriers(&mut *dom, &*par, cx0 as i64, cy0 as i64, margin as usize);
}

/// Boltzmann.setBoundaries with the JS-computed (DMath) edge velocity.
///
/// # Safety
/// `lat` must be live.
#[no_mangle]
pub unsafe extern "C" fn lat_set_boundaries(lat: *mut Lattice, hs: f64, vs: f64) {
    tree::set_boundaries(&mut *lat, hs, vs);
}

// --- Phase 2b-3: DMath, the fine energy kick, syncPair, edge velocity ---

/// Root setBoundaries from the wind direction (degrees) and speed: the edge
/// velocity is DMath.cos / DMath.sin of direction / 180 · π, times speed.
/// Returns 0 (nothing written) where DMath would use the built-in
/// (|angle| > 2^19·π/2); JS then computes the velocity itself.
///
/// # Safety
/// `lat` live.
#[no_mangle]
pub unsafe extern "C" fn lat_set_boundaries_dir(lat: *mut Lattice, direction: f64, speed: f64) -> u32 {
    let a = direction / 180.0 * core::f64::consts::PI;
    match (dmath::cos(a), dmath::sin(a)) {
        (Some(c), Some(s)) => {
            tree::set_boundaries(&mut *lat, c * speed, s * speed);
            1
        }
        _ => 0,
    }
}

/// Pending-injection buffer for `n` entries ([fi, fj, fx, fy] each).
///
/// # Safety
/// `a` live.
#[no_mangle]
pub unsafe extern "C" fn amr_inj_buf(a: *mut Amr, n: u32) -> *mut f64 {
    let v = &mut (*a).inj;
    v.clear();
    v.resize(n as usize * 4, 0.0);
    v.as_mut_ptr()
}

/// _applyForceFineCell for every pending injection; returns the kicks
/// applied (amr_caps: how many the 0.32 speed cap scaled).
///
/// # Safety
/// `a`, `dom` live.
#[no_mangle]
pub unsafe extern "C" fn amr_apply_injections(a: *mut Amr, dom: *mut Lattice, dx: f64) -> u32 {
    force::apply_injections(&mut *a, &mut *dom, dx)
}

/// # Safety
/// `a` live.
#[no_mangle]
pub unsafe extern "C" fn amr_caps(a: *mut Amr) -> u32 {
    (*a).caps
}

/// syncPair; the tree buffer is [A subtree, B subtree].
///
/// # Safety
/// Distinct live lattices; the tree buffer holds live Amr pointers.
#[no_mangle]
pub unsafe extern "C" fn amr_sync_pair(la: *mut Lattice, lb: *mut Lattice, ox: i32, oy: i32, a_later: u32) {
    let buf = tree();
    let mut pos = 0;
    let an = tree::parse(buf, &mut pos);
    let bn = tree::parse(buf, &mut pos);
    tree::sync_pair(&an, &bn, &mut *la, &mut *lb, ox as i64, oy as i64, a_later != 0);
}

/// DMath ports, exported for the JS-vs-Rust vector test
/// (test/wasm-dmath.test.mjs). NaN where DMath would use the built-in.
#[no_mangle]
pub extern "C" fn dm_sin(x: f64) -> f64 {
    dmath::sin(x).unwrap_or(f64::NAN)
}
#[no_mangle]
pub extern "C" fn dm_cos(x: f64) -> f64 {
    dmath::cos(x).unwrap_or(f64::NAN)
}
#[no_mangle]
pub extern "C" fn dm_log(x: f64) -> f64 {
    dmath::log(x)
}
#[no_mangle]
pub extern "C" fn dm_log2(x: f64) -> f64 {
    dmath::log2(x)
}
#[no_mangle]
pub extern "C" fn dm_pow(x: f64, y: f64) -> f64 {
    dmath::pow(x, y)
}
#[no_mangle]
pub extern "C" fn dm_hypot(a: f64, b: f64) -> f64 {
    dmath::hypot2(a, b)
}
#[no_mangle]
pub extern "C" fn dm_round(x: f64) -> f64 {
    dmath::js_round(x)
}

// --- Phase 2b-4: mask building (mask.rs) ---

/// Number options of one mask step (see `amr_sensor_mask`).
static mut MASKP: [f64; 24] = [0.0; 24];
/// Holds in, holds and mask out: [above n][below n][mask n].
static mut MASKIO: Vec<u8> = Vec::new();
/// Rectangles for `lat_field_holds` ([cx0, cy0, cx1, cy1] each).
static mut RECTS: Vec<i32> = Vec::new();

#[no_mangle]
pub extern "C" fn mask_params() -> *mut f64 {
    unsafe { (*core::ptr::addr_of_mut!(MASKP)).as_mut_ptr() }
}

/// The mask I/O buffer for `n` bytes.
#[no_mangle]
pub extern "C" fn mask_io(n: u32) -> *mut u8 {
    unsafe {
        let v = &mut *core::ptr::addr_of_mut!(MASKIO);
        if v.len() < n as usize {
            v.resize(n as usize, 0);
        }
        v.as_mut_ptr()
    }
}

/// Rectangle buffer for `n` rectangles.
#[no_mangle]
pub extern "C" fn rects_buf(n: u32) -> *mut i32 {
    unsafe {
        let v = &mut *core::ptr::addr_of_mut!(RECTS);
        v.clear();
        v.resize(n as usize * 4, 0);
        v.as_mut_ptr()
    }
}

/// One frame of a window's mask: installSensorMask's floor (disk, closed,
/// plus the auto shell from `child`) or a field island's empty floor and
/// curl centroid, the curl sample, then stepCurlMask. Options in
/// `mask_params`:
///   0..4 window cx0, cy0, cx1, cy1; 4, 5 centre; 6 disk radius; 7 cap;
///   8 hold; 9 tauOn; 10 tauOff; 11 seedMin; 12 shell (0 none);
///   13 speed; 14 curl dx; 15 floor (0 field: empty + centroid, 1 disk);
///   16 allow (0 all, 1 parent mask `par`, 2 boat masks: tree buffer list);
///   17 curl (0 root lattice `lat`, 1 parent fluid: `par` on `lat`).
/// `a` is the window (its mask is `prev`). The holds come in the mask I/O
/// buffer and go back there with the mask. Returns the mask's cell count.
///
/// # Safety
/// Live pointers; `par` / `child` may be null when unused; the I/O buffer
/// holds 3·n bytes.
#[no_mangle]
pub unsafe extern "C" fn amr_sensor_mask(a: *const Amr, lat: *const Lattice, par: *const Amr, child: *const Amr) -> u32 {
    let p = &*core::ptr::addr_of!(MASKP);
    let (cx0, cy0, cx1, cy1) = (p[0] as i64, p[1] as i64, p[2] as i64, p[3] as i64);
    let cw = (cx1 - cx0).max(0) as usize;
    let ch = (cy1 - cy0).max(0) as usize;
    let n = cw * ch;
    let a = &*a;
    let lat = &*lat;
    let mut w = mask::Win {
        cw,
        ch,
        cx0,
        cy0,
        center_x: p[4],
        center_y: p[5],
        cap: p[7],
        hold: mask::clamp_hold(p[8]),
        tau_on: p[9],
        tau_off: p[10],
        seed_min: p[11],
    };
    let nodes;
    let allow = match p[16] as u32 {
        1 => mask::Allow::Parent(&*par),
        2 => {
            let mut pos = 0;
            nodes = tree::parse_list(tree(), &mut pos);
            mask::Allow::Boats(nodes.iter().map(|k| k.amr()).collect())
        }
        _ => mask::Allow::All,
    };
    let prev = if a.has_mask && a.mask.len() == n { Some(&a.mask[..]) } else { None };
    let curl = if p[17] as u32 == 1 {
        mask::parent_fluid_curl(&*par, lat, &w, p[13], p[14])
    } else {
        mask::root_curl(lat, &w, p[13], p[14])
    };
    let floor = if p[15] as u32 == 1 {
        let mut f = mask::closed_disk(&w, p[6], &allow);
        let shell = p[12] as i64;
        if shell > 0 && !child.is_null() {
            if let Some(extra) = mask::child_shell_floor(&w, &*child, shell) {
                for ly in 0..ch {
                    for lx in 0..cw {
                        let i = lx + ly * cw;
                        if extra[i] == 1 && f[i] != 1 && allow.ok(cx0 + lx as i64, cy0 + ly as i64) {
                            f[i] = 1;
                        }
                    }
                }
            }
        }
        f
    } else {
        let (x, y) = mask::field_centroid(&w, &curl, prev, cx1, cy1);
        w.center_x = x;
        w.center_y = y;
        vec![0u8; n]
    };
    let io = &mut *core::ptr::addr_of_mut!(MASKIO);
    let (above, rest) = io.split_at_mut(n);
    let (below, out) = rest.split_at_mut(n);
    let m = mask::step_curl_mask(&w, &floor, prev, &curl, above, below, &allow);
    out[..n].copy_from_slice(&m);
    m.iter().filter(|&&v| v == 1).count() as u32
}

/// updateFieldHolds; the holds (root size) are in the mask I/O buffer
/// ([above][below]), the covering windows in the rectangle buffer.
/// Options: mask_params 8 hold, 9 tauOn, 10 tauOff, 13 speed, 14 curl dx.
///
/// # Safety
/// `lat` live; the I/O buffer holds 2·w·h bytes.
#[no_mangle]
pub unsafe extern "C" fn lat_field_holds(lat: *const Lattice) {
    let p = &*core::ptr::addr_of!(MASKP);
    let lat = &*lat;
    let n = lat.w * lat.h;
    let io = &mut *core::ptr::addr_of_mut!(MASKIO);
    let (above, rest) = io.split_at_mut(n);
    let rects = &*core::ptr::addr_of!(RECTS);
    mask::field_holds(lat, rects, above, &mut rest[..n], p[13], p[14], p[9], p[10], p[8]);
}

// ---- Phase 2b-4b: energy deposit and gust kernel (sim-core/src/deposit.rs) ----
static mut DEP: Vec<f64> = Vec::new();
static mut DEPP: [f64; 20] = [0.0; 20];

/// Deposit parameters: 0 resolution, 1..4 sample (wx, wy, fx, fy) or segment
/// (x0, y0, x1, y1) with 5..6 (fx, fy), 7 dropIfBlocked; gust: 1..2 centre,
/// 3..4 force, 5..6 along unit, 7..8 cross unit, 9..10 sigmas, 11 scale.
#[no_mangle]
pub extern "C" fn dep_params() -> *mut f64 {
    core::ptr::addr_of_mut!(DEPP) as *mut f64
}

/// The fine kicks of the last deposit call, 5 f64 each:
/// (preorder window index, fi, fj, fx, fy).
#[no_mangle]
pub extern "C" fn dep_out() -> *const f64 {
    unsafe { (*core::ptr::addr_of!(DEP)).as_ptr() }
}
#[no_mangle]
pub extern "C" fn dep_out_len() -> u32 {
    unsafe { (*core::ptr::addr_of!(DEP)).len() as u32 }
}

/// kind 0: apply_energy; 1: apply_energy_segment; 2: injectEllipticalKernel
/// (returns its sample count). The tree buffer holds the root window list as
/// [n, (amr ptr, lattice ptr, child count, children...)...].
///
/// # Safety
/// `lat` is the live root lattice; every pointer in the tree buffer is live.
#[no_mangle]
pub unsafe extern "C" fn lat_deposit(lat: *mut Lattice, kind: u32) -> f64 {
    let p = *core::ptr::addr_of!(DEPP);
    let mut pos = 0;
    let doms = deposit::parse_list(tree(), &mut pos);
    let out = &mut *core::ptr::addr_of_mut!(DEP);
    out.clear();
    let mut d = deposit::Dep { root: &mut *lat, doms: &doms, out, res: p[0] };
    match kind {
        0 => {
            d.apply_energy(p[1], p[2], p[3], p[4], p[12] != 0.0);
            0.0
        }
        1 => {
            d.apply_energy_segment(p[1], p[2], p[3], p[4], p[5], p[6]);
            0.0
        }
        _ => d.gust_kernel(p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], p[9], p[10], p[11]),
    }
}

#[no_mangle]
pub extern "C" fn dm_exp(x: f64) -> f64 {
    dmath::exp(x)
}

// ---- Phase 2c: largestHeldCluster (sim-core/src/mask.rs) ----
static mut CLUS: Vec<u32> = Vec::new();

/// largestHeldCluster over a w×h root. The field holds (w·h bytes) are in
/// the mask I/O buffer, the covering windows in the rectangle buffer;
/// mask_params 8 hold, 11 seedMin. Returns the cluster size, or u32::MAX
/// when there is none.
///
/// # Safety
/// The I/O buffer holds w·h bytes of holds.
#[no_mangle]
pub unsafe extern "C" fn lat_largest_cluster(w: u32, h: u32) -> u32 {
    let p = &*core::ptr::addr_of!(MASKP);
    let io = &*core::ptr::addr_of!(MASKIO);
    let rects = &*core::ptr::addr_of!(RECTS);
    let n = (w as usize) * (h as usize);
    let out = &mut *core::ptr::addr_of_mut!(CLUS);
    match mask::largest_held_cluster(w as usize, h as usize, &io[..n], rects, p[8], p[11]) {
        Some(c) => {
            *out = c;
            out.len() as u32
        }
        None => {
            out.clear();
            u32::MAX
        }
    }
}
#[no_mangle]
pub extern "C" fn lat_cluster_ptr() -> *const u32 {
    unsafe { (*core::ptr::addr_of!(CLUS)).as_ptr() }
}

// ---- Phase 3: boundary batching (deposit batches + ordered velocity/grid sampling) ----
static mut DEP_IN: Vec<f64> = Vec::new();
static mut SAMPLE_IN: Vec<f64> = Vec::new();
static mut SAMPLE_OUT: Vec<f64> = Vec::new();
static mut SAMPLE_FLAGS: Vec<u8> = Vec::new();

/// Resize the batched deposit input buffer to `n_f64` doubles (no fixed cap)
/// and return its pointer.
#[no_mangle]
pub extern "C" fn dep_batch_buf(n_f64: u32) -> *mut f64 {
    unsafe {
        let b = &mut *core::ptr::addr_of_mut!(DEP_IN);
        b.clear();
        b.resize(n_f64 as usize, 0.0);
        b.as_mut_ptr()
    }
}

/// Apply `n` sail/force segments from DEP_IN ([x0, y0, x1, y1, fx, fy] × n)
/// in exact input order, sharing one parsed AMR tree. Fine kicks for all
/// segments accumulate in DEP (read via dep_out / dep_out_len).
///
/// # Safety
/// `lat` is the live root lattice; every pointer in the tree buffer is live;
/// DEP_IN holds at least 6 * n f64s.
#[no_mangle]
pub unsafe extern "C" fn lat_deposit_segments(lat: *mut Lattice, res: f64, n: u32) {
    let mut pos = 0;
    let doms = deposit::parse_list(tree(), &mut pos);
    let out = &mut *core::ptr::addr_of_mut!(DEP);
    out.clear();
    let inp = &*core::ptr::addr_of!(DEP_IN);
    let mut d = deposit::Dep { root: &mut *lat, doms: &doms, out, res };
    let count = (n as usize).min(inp.len() / 6);
    for i in 0..count {
        let o = i * 6;
        d.apply_energy_segment(inp[o], inp[o + 1], inp[o + 2], inp[o + 3], inp[o + 4], inp[o + 5]);
    }
}

/// Apply `n` point energy deposits from DEP_IN ([wx, wy, fx, fy] × n) in
/// exact input order, sharing one parsed AMR tree.
///
/// # Safety
/// `lat` is the live root lattice; every pointer in the tree buffer is live;
/// DEP_IN holds at least 4 * n f64s.
#[no_mangle]
pub unsafe extern "C" fn lat_deposit_points(lat: *mut Lattice, res: f64, n: u32, drop: u32) {
    let mut pos = 0;
    let doms = deposit::parse_list(tree(), &mut pos);
    let out = &mut *core::ptr::addr_of_mut!(DEP);
    out.clear();
    let inp = &*core::ptr::addr_of!(DEP_IN);
    let mut d = deposit::Dep { root: &mut *lat, doms: &doms, out, res };
    let count = (n as usize).min(inp.len() / 4);
    let drop_b = drop != 0;
    for i in 0..count {
        let o = i * 4;
        d.apply_energy(inp[o], inp[o + 1], inp[o + 2], inp[o + 3], drop_b);
    }
}

/// Resize the velocity/wind sampling input buffer to `n` (wx, wy) pairs
/// (2 * n f64s, no fixed cap) and return its pointer.
#[no_mangle]
pub extern "C" fn sample_in_buf(n: u32) -> *mut f64 {
    unsafe {
        let b = &mut *core::ptr::addr_of_mut!(SAMPLE_IN);
        b.clear();
        b.resize(n as usize * 2, 0.0);
        b.as_mut_ptr()
    }
}

/// Output buffer of the last sampling call: [vx0, vy0, ...].
#[no_mangle]
pub extern "C" fn sample_out() -> *const f64 {
    unsafe { (*core::ptr::addr_of!(SAMPLE_OUT)).as_ptr() }
}

/// Cell flags of the last lat_sample_grid call (0 fluid, 1 barrier, 2 hidden).
#[no_mangle]
pub extern "C" fn sample_flags() -> *const u8 {
    unsafe { (*core::ptr::addr_of!(SAMPLE_FLAGS)).as_ptr() }
}

/// Sample `n` world coordinates from SAMPLE_IN in exact order.
///
/// # Safety
/// `lat` is the live root lattice; every pointer in the tree buffer is live.
#[no_mangle]
pub unsafe extern "C" fn lat_sample_velocity(lat: *const Lattice, res: f64, n: u32) {
    let mut pos = 0;
    let doms = deposit::parse_list(tree(), &mut pos);
    let inp = &*core::ptr::addr_of!(SAMPLE_IN);
    let len = (n as usize * 2).min(inp.len());
    let out = &mut *core::ptr::addr_of_mut!(SAMPLE_OUT);
    sample::sample_velocity_batch(&*lat, &doms, res, &inp[..len], out);
}

/// Sample `n` FluidWind stencil sums centered at SAMPLE_IN in exact order.
///
/// # Safety
/// `lat` is the live root lattice; every pointer in the tree buffer is live.
#[no_mangle]
pub unsafe extern "C" fn lat_sample_wind_stencil(
    lat: *const Lattice,
    res: f64,
    n: u32,
    radius: i32,
    step: i32,
) {
    let mut pos = 0;
    let doms = deposit::parse_list(tree(), &mut pos);
    let inp = &*core::ptr::addr_of!(SAMPLE_IN);
    let len = (n as usize * 2).min(inp.len());
    let out = &mut *core::ptr::addr_of_mut!(SAMPLE_OUT);
    sample::sample_wind_stencil_batch(&*lat, &doms, res, &inp[..len], radius, step, out);
}

/// Sample one encoder grid (root if dom_lat is null, else domain interior).
/// Writes flags to SAMPLE_FLAGS (w * h) and [vx, vy] to SAMPLE_OUT (2 * w * h).
///
/// # Safety
/// `root` is the live root lattice; if `dom_lat` is non-null then `dom_lat`
/// and `dom_amr` are live; every pointer in the tree buffer is live.
#[no_mangle]
pub unsafe extern "C" fn lat_sample_grid(
    root: *const Lattice,
    dom_lat: *const Lattice,
    dom_amr: *const Amr,
    res: f64,
    x0: f64,
    y0: f64,
    dx: f64,
    w: u32,
    h: u32,
) {
    let mut pos = 0;
    let doms = deposit::parse_list(tree(), &mut pos);
    let dom = if dom_lat.is_null() { None } else { Some((&*dom_lat, &*dom_amr)) };
    let out = &mut *core::ptr::addr_of_mut!(SAMPLE_OUT);
    let flags = &mut *core::ptr::addr_of_mut!(SAMPLE_FLAGS);
    sample::sample_grid(&*root, &doms, dom, res, x0, y0, dx, w as usize, h as usize, out, flags);
}
