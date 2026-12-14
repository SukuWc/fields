// Loader for sim_core.wasm (sim-core/, Rust, wasm32-unknown-unknown, raw
// extern "C" exports, no wasm-bindgen). Phase 1 covers the root lattice of
// Boltzmann: its populations live in WASM memory and the root cells are views
// over them (boltzmann.js ViewCell), so refinement and boat code keep reading
// and writing root cells as before while the root step runs in WASM.
// No DOM and no Node APIs: the caller passes the module bytes.

// Field order of sim-core/src/kernel.rs.
export const FIELDS = ['f0', 'fN', 'fS', 'fE', 'fW', 'fNE', 'fSE', 'fNW', 'fSW',
  'fN_in', 'fS_in', 'fE_in', 'fW_in', 'fNE_in', 'fSE_in', 'fNW_in', 'fSW_in',
  'rho', 'ux', 'uy', 'curl'];
export const SIM_CORE_ABI = 1;
export const KERNELS = { ref: 0, fused: 1 };

/**
 * Instantiates the module and returns a root backend for setRootBackend:
 * { name, kernel, createRootLattice(w, h) }.
 * kernel: 'fused' (default, chosen by the A/B bench, docs/sim-core.md) or 'ref'.
 */
export async function createWasmRootBackend(bytes, { kernel = 'fused' } = {}) {
  if (!(kernel in KERNELS)) throw new Error(`sim-core: unknown kernel '${kernel}' (known: ${Object.keys(KERNELS).join(', ')})`);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const ex = instance.exports;
  if (ex.sim_core_abi() !== SIM_CORE_ABI) throw new Error(`sim-core: ABI ${ex.sim_core_abi()}, loader expects ${SIM_CORE_ABI}; rebuild sim_core.wasm`);
  const memory = ex.memory;
  const kernelId = KERNELS[kernel];
  // Live lattices, so their views can be re-acquired when memory grows
  // (a grow detaches every ArrayBuffer view of the old buffer).
  const live = new Set();
  let buffer = memory.buffer;
  const freeing = typeof FinalizationRegistry !== 'undefined'
    ? new FinalizationRegistry((ptr) => ex.lat_free(ptr))
    : null;

  function refresh() {
    if (memory.buffer === buffer) return;
    buffer = memory.buffer;
    for (const ref of live) {
      const lat = ref.deref();
      if (lat) lat._views(); else live.delete(ref);
    }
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
      refresh();
      this._views();
    }

    // (Re-)acquire the typed-array views; called after any memory.grow.
    _views() {
      const b = memory.buffer;
      this.v = FIELDS.map((_, i) => new Float64Array(b, ex.lat_field_ptr(this.ptr, i), this.n));
      this.barrier = new Uint8Array(b, ex.lat_barrier_ptr(this.ptr), this.n);
      this.mask = new Uint8Array(b, ex.lat_mask_ptr(this.ptr), this.n);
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

    free() {
      if (!this.ptr) return;
      live.delete(this._ref);
      if (freeing) freeing.unregister(this);
      ex.lat_free(this.ptr);
      this.ptr = 0;
    }
  }

  return {
    name: kernel === 'fused' ? 'wasm' : 'wasm-' + kernel,
    kernel,
    memory,
    createRootLattice: (w, h) => new RootLattice(w, h),
  };
}
