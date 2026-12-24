import { createRequire as createNativeRequire } from 'node:module';
// Loader for the native sim-core addon (sim-core-native/, the same sim-core
// Rust crate compiled for the host, raw Node-API exports).
// Generated from sim-core-wasm.js: same classes and call order, but views are
// over sim-core's native memory instead of offsets into WASM linear memory.
// GC safety: only the persistent RootLattice field views (v[0..21], barrier,
// mask) are external ArrayBuffers over sim-core memory (addon.wrap); each is
// created once per lattice and detached (addon.detach) before the lattice is
// freed, so V8 never tracks a freed or reused address. Every transient,
// scratch and AMR-list buffer is a JS-owned TypedArray: inputs are copied
// into sim-core memory (addon.copy_in) before the call that reads them, and
// outputs are copied out (addon.copy_out) into JS memory. The plan / role /
// rlist buffers that JS fills after the getter returns are JS copies written
// back before the next sim-core call. Phase 1 covers the root lattice of
// Boltzmann: its populations live in WASM memory and the root cells are views
// over them (boltzmann.js ViewCell), so refinement and boat code keep reading
// and writing root cells as before while the root step runs in WASM.
// Node only (loads a .node addon); the caller passes the addon path.

// Field order of sim-core/src/kernel.rs.
export const FIELDS = ['f0', 'fN', 'fS', 'fE', 'fW', 'fNE', 'fSE', 'fNW', 'fSW',
  'fN_in', 'fS_in', 'fE_in', 'fW_in', 'fNE_in', 'fSE_in', 'fNW_in', 'fSW_in',
  'rho', 'ux', 'uy', 'curl'];
export const SIM_CORE_ABI = 9;
export const KERNELS = { ref: 0, fused: 1 };

/**
 * Loads the addon and returns a root backend for setRootBackend:
 * { name, kernel, createRootLattice(w, h) }.
 * kernel: 'fused' (default, chosen by the A/B bench, docs/sim-core.md) or 'ref'.
 */
export function createNativeRootBackend(addonPath, { kernel = 'fused' } = {}) {
  if (!(kernel in KERNELS)) throw new Error(`sim-core: unknown kernel '${kernel}' (known: ${Object.keys(KERNELS).join(', ')})`);
  const raw = createNativeRequire(import.meta.url)(addonPath);
  const wrap = raw.wrap;
  // Persistent view: an external ArrayBuffer over sim-core memory at `p`.
  const extView = (Ctor, p, len, keep) => {
    if (!(len > 0 && p !== 0)) return new Ctor(0);
    const ab = wrap(p, len * Ctor.BYTES_PER_ELEMENT);
    keep.push(ab);
    return new Ctor(ab, 0, len);
  };
  // Output copy: a fresh JS-owned TypedArray holding `len` elements from `p`.
  const view = (Ctor, p, len) => (len > 0 && p !== 0 ? new Ctor(raw.copy_out(p, len * Ctor.BYTES_PER_ELEMENT), 0, len) : new Ctor(0));
  // Input staging: JS-owned scratch arrays, copied into sim-core before use.
  const stage = (Ctor, len) => new Ctor(Math.max(0, len));
  const copyIn = (arr, p) => { if (p && arr.byteLength) raw.copy_in(arr, p, arr.byteLength); };
  // Deferred inputs (Amr plan / role / rlist): JS fills the returned copy
  // after the getter returns; it is written back before the next sim-core call.
  let pending = [];
  const flush = () => {
    if (pending.length === 0) return;
    const list = pending;
    pending = [];
    for (let i = 0; i < list.length; i++) copyIn(list[i].arr, list[i].p);
  };
  // Every sim-core export flushes pending deferred inputs first.
  const ex = {};
  for (const k of Object.keys(raw)) {
    const f = raw[k];
    ex[k] = typeof f === 'function' ? function (...a) { flush(); return f.apply(raw, a); } : f;
  }
  // External ArrayBuffers of each live lattice, by lattice pointer, so the
  // finalizer can detach them before freeing the lattice.
  const latBufs = new Map();
  const releaseLat = (ptr) => {
    const bufs = latBufs.get(ptr);
    if (bufs) {
      latBufs.delete(ptr);
      for (let i = 0; i < bufs.length; i++) raw.detach(bufs[i]);
    }
    raw.lat_free(ptr);
  };
  if (ex.sim_core_abi() !== SIM_CORE_ABI) throw new Error(`sim-core: ABI ${ex.sim_core_abi()}, loader expects ${SIM_CORE_ABI}; rebuild sim_core.wasm`);
  const kernelId = KERNELS[kernel];
  // Live lattices (kept for parity with the wasm loader's bookkeeping).
  const live = new Set();
  const freeing = typeof FinalizationRegistry !== 'undefined'
    ? new FinalizationRegistry((ptr) => releaseLat(ptr))
    : null;

  // Native allocations never move a live buffer under an existing view and
  // never detach it, so there is nothing to refresh.
  function refresh() {}

  // Phase 2b-2 (sim-core/src/tree.rs): the tree shape for one call, as
  // words (Amr pointers and child counts, see tree.rs).
  function putTree(words) {
    const p = ex.tree_buf(words.length);
    // words may hold 64-bit Amr / Lattice pointers: send them as f64 and let
    // the addon narrow them to u32, swapping pointers for 1-based handles
    // (sim-core/src/handles.rs), so nothing is truncated.
    raw.tree_words(Float64Array.from(words), p);
  }

  class RootLattice {
    constructor(w, h) {
      this.w = w;
      this.h = h;
      this.n = w * h;
      this.ptr = ex.lat_new(w, h);
      this.kernel = kernel;
      this._maskSrc = null;
      this._maskLen = -1;
      this._ordered = true;
      this._ref = new WeakRef(this);
      live.add(this._ref);
      if (freeing) freeing.register(this, this.ptr, this);
      this._bufs = [];
      latBufs.set(this.ptr, this._bufs);
      refresh();
      this._views();
    }

    // (Re-)acquire the typed-array views; called after any memory.grow.
    _views() {
            this.v = FIELDS.map((_, i) => extView(Float64Array, ex.lat_field_ptr(this.ptr, i), this.n, this._bufs));
      this.barrier = extView(Uint8Array, ex.lat_barrier_ptr(this.ptr), this.n, this._bufs);
      this.mask = extView(Uint8Array, ex.lat_mask_ptr(this.ptr), this.n, this._bufs);
    }

    // Mask = the cells of Boltzmann.streamCells. The kernel walks the mask in
    // row-major order, which is the order of every root streamCells list
    // (_build, _rebuildInteriorCells). Returns false when the list is not in
    // that order, so the caller runs the JS loop on the view cells instead.
    syncMask(cells) {
      if (cells === this._maskSrc && cells.length === this._maskLen) return this._ordered;
      this.mask.fill(0);
      let prev = -1;
      let ordered = true;
      for (let i = 0; i < cells.length; i++) {
        const k = cells[i].k;
        if (!(k > prev) || cells[i].L !== this) { ordered = false; break; }
        this.mask[k] = 1;
        prev = k;
      }
      this._maskSrc = cells;
      this._maskLen = cells.length;
      this._ordered = ordered;
      return ordered;
    }

    // One collideAndStream of the masked cells. False: caller falls back.
    step(cells, omega) {
      if (!this.syncMask(cells)) return false;
      ex.lat_step(this.ptr, omega, kernelId);
      return true;
    }

    curl() { ex.lat_curl(this.ptr); }

    // Root _rebuildInteriorCells on sim-core. `words` is [n, n domain
    // subtrees]. Writes the stream mask (the kernel's) and returns the stream
    // and interior index lists, valid until the next sim-core call.
    rootStream(words) {
      putTree(words);
      ex.lat_root_stream(this.ptr);
      refresh();
      return {
        stream: view(Uint32Array, ex.lat_stream_ptr(this.ptr), ex.lat_stream_len(this.ptr)),
        interior: view(Uint32Array, ex.lat_interior_ptr(this.ptr), ex.lat_interior_len(this.ptr)),
      };
    }

    // The mask sim-core wrote is the one syncMask would build from `cells`.
    adoptMask(cells) {
      this._maskSrc = cells;
      this._maskLen = cells.length;
      this._ordered = true;
    }

    setBoundaries(hs, vs) { ex.lat_set_boundaries(this.ptr, hs, vs); }
    // Phase 2b-4: updateFieldHolds over this (root) lattice. `rects` is a
    // flat [cx0, cy0, cx1, cy1, ...] list of the windows; the hold arrays
    // (w·h bytes) are updated in place.
    fieldHolds(rects, above, below, speed, curlDx, tauOn, tauOff, hold) {
      const nr = rects.length / 4;
      const rp = ex.rects_buf(nr);
      const io = ex.mask_io(2 * this.n);
      const rc = Int32Array.from(rects);
      copyIn(rc, rp);
      const b = stage(Uint8Array, 2 * this.n);
      b.set(above, 0);
      b.set(below, this.n);
      copyIn(b, io);
      const pp = ex.mask_params();
      const p = stage(Float64Array, 24);
      raw.copy_out(pp, 24 * 8, p, 0);
      p[8] = hold; p[9] = tauOn; p[10] = tauOff; p[13] = speed; p[14] = curlDx;
      copyIn(p, pp);
      ex.lat_field_holds(this.ptr);
      raw.copy_out(io, 2 * this.n, b, 0);
      above.set(b.subarray(0, this.n));
      below.set(b.subarray(this.n, 2 * this.n));
    }
    // Phase 2c: largestHeldCluster over this (root) lattice. `rects` is the
    // flat window list as for fieldHolds. Returns the cluster's cell indices
    // in JS's order, or null.
    largestCluster(rects, above, hold, seedMin) {
      const nr = rects.length / 4;
      const rp = ex.rects_buf(nr);
      const io = ex.mask_io(this.n);
      copyIn(Int32Array.from(rects), rp);
      copyIn(above, io);
      const pp = ex.mask_params();
      const p = stage(Float64Array, 24);
      raw.copy_out(pp, 24 * 8, p, 0);
      p[8] = hold; p[11] = seedMin;
      copyIn(p, pp);
      const n = ex.lat_largest_cluster(this.w, this.h);
      if (n === 0xffffffff || n === -1) return null;
      return view(Uint32Array, ex.lat_cluster_ptr(), n);
    }
    // Phase 2b-3: the edge velocity from DMath.cos / DMath.sin on sim-core.
    // False (nothing written) where DMath would use the built-in.
    setBoundariesDir(direction, speed) { return ex.lat_set_boundaries_dir(this.ptr, direction, speed) === 1; }

    // Phase 2b-4b (sim-core/src/deposit.rs): one deposit on this root
    // lattice. kind 0 apply_energy (a = [wx, wy, fx, fy], drop), 1
    // apply_energy_segment (a = [x0, y0, x1, y1, fx, fy]), 2
    // injectEllipticalKernel (a = [cx, cy, fx, fy, ax, ay, cxu, cyu,
    // alongSigma, crossSigma, scale]). `words` is the window list
    // [n, (amr ptr, lattice ptr, child count, children...)...]. Returns
    // { n, out }: the fine kicks, 5 per kick (preorder window index, fi, fj,
    // fx, fy), valid until the next deposit call.
    deposit(kind, a, drop, res, words) {
      putTree(words);
      const dp = ex.dep_params();
      const p = stage(Float64Array, 20);
      raw.copy_out(dp, 20 * 8, p, 0);
      p[0] = res;
      for (let i = 0; i < a.length; i++) p[1 + i] = a[i];
      p[12] = drop ? 1 : 0;
      copyIn(p, dp);
      const r = ex.lat_deposit(this.ptr, kind);
      refresh();
      const len = ex.dep_out_len();
      return { r, n: len / 5, out: view(Float64Array, ex.dep_out(), len) };
    }

    // Phase 3: batched sail/force segment deposit (count segments, 6 f64 each:
    // [x0, y0, x1, y1, fx, fy]). Shares one tree parse; fine kicks accumulate
    // in dep_out in exact input order.
    depositSegments(segs, count, res, words) {
      if (!(count > 0)) return { n: 0, out: new Float64Array(0) };
      putTree(words);
      const nf = count * 6;
      const p = ex.dep_batch_buf(nf);
      refresh();
      const dst = stage(Float64Array, nf);
      if (segs instanceof Float64Array && segs.length >= nf) dst.set(segs.subarray(0, nf));
      else for (let i = 0; i < nf; i++) dst[i] = segs[i];
      copyIn(dst, p);
      ex.lat_deposit_segments(this.ptr, res, count);
      refresh();
      const len = ex.dep_out_len();
      return { n: len / 5, out: view(Float64Array, ex.dep_out(), len) };
    }

    // Phase 3: batched point energy deposit (count samples, 4 f64 each:
    // [wx, wy, fx, fy]).
    depositPoints(pts, count, drop, res, words) {
      if (!(count > 0)) return { n: 0, out: new Float64Array(0) };
      putTree(words);
      const nf = count * 4;
      const p = ex.dep_batch_buf(nf);
      refresh();
      const dst = stage(Float64Array, nf);
      if (pts instanceof Float64Array && pts.length >= nf) dst.set(pts.subarray(0, nf));
      else for (let i = 0; i < nf; i++) dst[i] = pts[i];
      copyIn(dst, p);
      ex.lat_deposit_points(this.ptr, res, count, drop ? 1 : 0);
      refresh();
      const len = ex.dep_out_len();
      return { n: len / 5, out: view(Float64Array, ex.dep_out(), len) };
    }

    // Phase 3: ordered batch of world-space velocity queries ([wx, wy] * count).
    // Returned view is valid until the next sim-core call.
    sampleVelocities(coords, count, res, words) {
      if (!(count > 0)) return new Float64Array(0);
      putTree(words);
      const nf = count * 2;
      const p = ex.sample_in_buf(count);
      refresh();
      const dst = stage(Float64Array, nf);
      if (coords instanceof Float64Array && coords.length >= nf) dst.set(coords.subarray(0, nf));
      else for (let i = 0; i < nf; i++) dst[i] = coords[i];
      copyIn(dst, p);
      ex.lat_sample_velocity(this.ptr, res, count);
      refresh();
      return view(Float64Array, ex.sample_out(), nf);
    }

    // Phase 3: ordered batch of FluidWind stencil sums centered at coords
    // ([x, y] * count). Returned view is valid until the next sim-core call.
    sampleWindStencils(coords, count, res, radius, step, words) {
      if (!(count > 0)) return new Float64Array(0);
      putTree(words);
      const nf = count * 2;
      const p = ex.sample_in_buf(count);
      refresh();
      const dst = stage(Float64Array, nf);
      if (coords instanceof Float64Array && coords.length >= nf) dst.set(coords.subarray(0, nf));
      else for (let i = 0; i < nf; i++) dst[i] = coords[i];
      copyIn(dst, p);
      ex.lat_sample_wind_stencil(this.ptr, res, count, radius, step);
      refresh();
      return view(Float64Array, ex.sample_out(), nf);
    }

    // Phase 3: batched encoder grid sampling (root if domLat is null, else
    // domain interior). Returned views are valid until the next sim-core call.
    sampleGrid(domLat, domAmr, res, x0, y0, dx, w, h, words) {
      putTree(words);
      ex.lat_sample_grid(this.ptr, domLat ? domLat.ptr : 0, domAmr ? domAmr.ptr : 0, res, x0, y0, dx, w, h);
      refresh();
      const n = w * h;
      return {
        out: view(Float64Array, ex.sample_out(), n * 2),
        flags: view(Uint8Array, ex.sample_flags(), n),
      };
    }

    free() {
      if (!this.ptr) return;
      live.delete(this._ref);
      if (freeing) freeing.unregister(this);
      // Detach the external views first: the freed memory may be reused by
      // the next lattice while V8 still holds the old ArrayBuffers.
      releaseLat(this.ptr);
      this._bufs = [];
      this.ptr = 0;
      // A freed lattice's memory is reused by the next allocation. Views over
      // it would write into that lattice; empty views read undefined instead.
      this.v = FIELDS.map(() => new Float64Array(0));
      this.barrier = new Uint8Array(0);
      this.mask = new Uint8Array(0);
    }
  }

  // Phase 2a: per-domain refinement state (ghost plan, snapshot, roles,
  // restriction list) for the hot path in sim-core/src/amr.rs. The buffer
  // calls may grow memory, so each returns a fresh view to fill right away.
  const amrFreeing = typeof FinalizationRegistry !== 'undefined'
    ? new FinalizationRegistry((ptr) => ex.amr_free(ptr))
    : null;
  class Amr {
    constructor() {
      this.ptr = ex.amr_new();
      this.ghosts = 0;
      this._pending = [];
      if (amrFreeing) amrFreeing.register(this, this.ptr, this);
      refresh();
    }
    // plan / role / rlist: the caller fills the returned array after this
    // returns, so hand out a JS copy of the current buffer and write it back
    // before the next sim-core call (flush).
    deferred(Ctor, p, len) {
      flush();
      const arr = len > 0 && p !== 0 ? new Ctor(raw.copy_out(p, len * Ctor.BYTES_PER_ELEMENT), 0, len) : new Ctor(0);
      if (arr.length) pending.push({ arr, p });
      this._pending.push(arr);
      return arr;
    }
    plan(n) {
      const p = ex.amr_plan_buf(this.ptr, n);
      this.ghosts = n;
      return this.deferred(Float64Array, p, n * 8);
    }
    role(n) {
      const p = ex.amr_role_buf(this.ptr, n);
      return this.deferred(Uint8Array, p, n);
    }
    rlist(n) {
      const p = ex.amr_rlist_buf(this.ptr, n);
      return this.deferred(Uint32Array, p, n * 3);
    }
    inject(dom, par, scale) { ex.amr_inject(this.ptr, dom.ptr, par.ptr, scale); }
    save(dom, par, scale) { ex.amr_save(this.ptr, dom.ptr, par.ptr, scale); }
    restore(dom) { ex.amr_restore(this.ptr, dom.ptr); }
    interp(dom, alpha) { ex.amr_interp(this.ptr, dom.ptr, alpha); }
    restrict(n, dom, par, scale) { ex.amr_restrict(this.ptr, n, dom.ptr, par.ptr, scale); }
    // Phase 2b (sim-core/src/topo.rs). classify: _classifyNodes plus the
    // ghost plan; the returned views are valid until the next sim-core call.
    classify(cx0, cy0, cx1, cy1, mask, w, h, pw, ph) {
      if (mask) {
        const p = ex.amr_mask_buf(this.ptr, mask.length);
        copyIn(mask instanceof Uint8Array ? mask : Uint8Array.from(mask), p);
      }
      const ng = ex.amr_classify(this.ptr, cx0, cy0, cx1, cy1, mask ? 1 : 0, w, h, pw, ph);
      refresh();
      this.ghosts = ng;
      const nf = ex.amr_nfluid(this.ptr);
      const gw = cx1 - cx0 + 2;
      const gh = cy1 - cy0 + 2;
      return {
        ghost: view(Uint32Array, ex.amr_ghost_ptr(this.ptr), ng),
        fluid: view(Uint32Array, ex.amr_fluid_ptr(this.ptr), nf),
        role: view(Uint8Array, ex.amr_role_ptr(this.ptr), w * h),
        solid: view(Uint8Array, ex.amr_solid_ptr(this.ptr), gw * gh),
      };
    }
    fillAll(dom, par, scale, cx0, cy0, cx1, cy1, pw, ph) {
      ex.amr_fill_all(dom.ptr, par.ptr, scale, cx0, cy0, cx1, cy1, pw, ph);
    }
    // Fill the listed fine cells (row-major indices) from the parent.
    fillList(cells, dom, par, scale, cx0, cy0, pw, ph) {
      const n = cells.length;
      if (!n) return;
      const p = ex.amr_list_buf(this.ptr, n);
      copyIn(cells instanceof Uint32Array ? cells : Uint32Array.from(cells), p);
      ex.amr_fill_list(this.ptr, n, dom.ptr, par.ptr, scale, cx0, cy0, pw, ph);
    }
    slide(dom, par, scale, di, dj, cx0, cy0, pw, ph) {
      ex.amr_slide(dom.ptr, par.ptr, scale, di, dj, cx0, cy0, pw, ph);
    }
    // Phase 2b-2. `words` = [idx + 1, this subtree, siblings list] (tree.rs).
    restrictTree(words, dom, par, scale) {
      putTree(words);
      ex.amr_restrict_tree(dom.ptr, par.ptr, scale);
    }
    restrictLeaving(words, dom, par, scale, di, dj) {
      putTree(words);
      ex.amr_restrict_leaving(dom.ptr, par.ptr, scale, di, dj);
    }
    setMask(words, next, dom, par, rscale, fscale) {
      const p = ex.amr_next_buf(this.ptr, next.length);
      copyIn(next instanceof Uint8Array ? next : Uint8Array.from(next), p);
      putTree(words);
      ex.amr_set_mask(dom.ptr, par.ptr, rscale, fscale);
    }
    // _syncStreamCells: `words` = [children list]. Returns the stream index
    // list (valid until the next sim-core call); also writes dom's mask.
    domainStream(words, dom) {
      putTree(words);
      const n = ex.amr_domain_stream(this.ptr, dom.ptr);
      refresh();
      return view(Uint32Array, ex.amr_stream_ptr(this.ptr), n);
    }
    refreshBarriers(dom, par, cx0, cy0, margin) {
      ex.amr_refresh_barriers(dom.ptr, par.ptr, cx0, cy0, margin);
    }
    // Phase 2b-3 (sim-core/src/force.rs). The pending injections
    // ({ fi, fj, fx, fy } objects), kept on sim-core until the next upload.
    putInjections(list) {
      const n = list.length;
      const p = ex.amr_inj_buf(this.ptr, n);
      refresh();
      const b = stage(Float64Array, n * 4);
      for (let i = 0; i < n; i++) {
        const e = list[i];
        b[4 * i] = e.fi;
        b[4 * i + 1] = e.fj;
        b[4 * i + 2] = e.fx;
        b[4 * i + 3] = e.fy;
      }
      copyIn(b, p);
    }
    // _applyForceFineCell for each uploaded injection. Returns the kicks
    // applied; this.caps is how many of them the speed cap scaled.
    applyInjections(dom, dx) {
      const n = ex.amr_apply_injections(this.ptr, dom.ptr, dx);
      this.caps = ex.amr_caps(this.ptr);
      return n;
    }
    // Phase 2b-4 (sim-core/src/mask.rs): one frame of this window's mask
    // (amr_sensor_mask; `opts` are its mask_params, by name). `above` /
    // `below` are the window's holds (any length; zeros when they do not
    // match the window, as stepCurlMask does). `words` = the boat list for
    // the field allow test, or null. Returns { mask, above, below } as new
    // arrays, or the input hold arrays updated in place when they matched.
    sensorMask(o, lat, par, child, above, below, words) {
      const cw = o.cx1 - o.cx0;
      const ch = o.cy1 - o.cy0;
      const n = cw * ch;
      if (words) putTree(words);
      const mp = ex.mask_params();
      const p = stage(Float64Array, 24);
      raw.copy_out(mp, 24 * 8, p, 0);
      p[0] = o.cx0; p[1] = o.cy0; p[2] = o.cx1; p[3] = o.cy1;
      p[4] = o.centerX; p[5] = o.centerY; p[6] = o.radius; p[7] = o.cap;
      p[8] = o.hold; p[9] = o.tauOn; p[10] = o.tauOff; p[11] = o.seedMin;
      p[12] = o.shell; p[13] = o.speed; p[14] = o.curlDx;
      p[15] = o.floor; p[16] = o.allow; p[17] = o.curl;
      copyIn(p, mp);
      const io = ex.mask_io(3 * n);
      const okA = above && above.length === n;
      const okB = below && below.length === n;
      const b = stage(Uint8Array, 3 * n);
      if (okA) b.set(above, 0); else b.fill(0, 0, n);
      if (okB) b.set(below, n); else b.fill(0, n, 2 * n);
      copyIn(b, io);
      ex.amr_sensor_mask(this.ptr, lat.ptr, par ? par.ptr : 0, child ? child.ptr : 0);
      const r = b;
      raw.copy_out(io, 3 * n, r, 0);
      const outA = okA ? above : new Uint8Array(n);
      const outB = okB ? below : new Uint8Array(n);
      outA.set(r.subarray(0, n));
      outB.set(r.subarray(n, 2 * n));
      return { mask: r.slice(2 * n, 3 * n), above: outA, below: outB };
    }
    // syncPair: `words` = [A subtree, B subtree] (tree.rs); this is A's.
    syncPair(words, la, lb, ox, oy, aLater) {
      putTree(words);
      ex.amr_sync_pair(la.ptr, lb.ptr, ox, oy, aLater ? 1 : 0);
    }
    free() {
      if (!this.ptr) return;
      if (amrFreeing) amrFreeing.unregister(this);
      // Write back, then drop, deferred copies that point into this Amr
      // before freeing it (a later flush must not write freed memory).
      flush();
      this._pending = [];
      ex.amr_free(this.ptr);
      this.ptr = 0;
    }
  }

  return {
    name: kernel === 'fused' ? 'native' : 'native-' + kernel,
    createAmr: () => new Amr(),
    kernel,
    createRootLattice: (w, h) => new RootLattice(w, h),
    // Phase 2b-3: sim-core's DMath ports (sim-core/src/dmath.rs), for the
    // JS-vs-Rust vector test. NaN where DMath falls back to the built-in.
    dmath: {
      sin: ex.dm_sin,
      cos: ex.dm_cos,
      log: ex.dm_log,
      log2: ex.dm_log2,
      pow: ex.dm_pow,
      hypot: ex.dm_hypot,
      exp: ex.dm_exp,
      round: ex.dm_round,
    },
  };
}
