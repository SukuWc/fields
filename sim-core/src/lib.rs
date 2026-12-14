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

pub mod kernel;

pub use kernel::Lattice;
pub use kernel::NFIELDS;

// ---------- wasm exports (plain extern "C", no wasm-bindgen) ----------
// Every pointer is a byte offset into the module's memory. lat_new allocates
// and may grow memory: JS must re-acquire its typed-array views after it.

#[no_mangle]
pub extern "C" fn lat_new(w: u32, h: u32) -> *mut Lattice {
    Box::into_raw(Box::new(Lattice::new(w as usize, h as usize)))
}

/// # Safety
/// `p` must come from `lat_new` and not be freed yet.
#[no_mangle]
pub unsafe extern "C" fn lat_free(p: *mut Lattice) {
    if !p.is_null() {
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
    1
}
