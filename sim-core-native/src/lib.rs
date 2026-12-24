// Node-API (N-API) wrapper around the sim-core crate for SIM_BACKEND=native.
// Raw N-API C ABI, no crates: every sim-core extern "C" export is exposed
// under its own name with the same signature, and pointers cross the boundary
// as JS numbers (x86_64 user addresses are < 2^53). `wrap(ptr, bytes)` returns
// an external ArrayBuffer over sim-core memory, so JS typed-array views read
// and write Rust memory with no copy, like the views over WASM linear memory.
#![allow(non_snake_case, non_camel_case_types, non_upper_case_globals)]
use std::ffi::c_void;
use sim_core::Amr;
use sim_core::Lattice;


// 64-bit pointers in 32-bit tree words (Phase 6 native crash fix).
// sim-core's tree / deposit lists (tree.rs, deposit.rs) carry Amr and Lattice
// pointers as u32 words, and JS writes them through Uint32Array: fine on
// wasm32, where pointers are offsets into linear memory, but on a 64-bit host
// glibc serves large allocations (>= 128 KiB, e.g. a domain lattice) with
// mmap, which ASLR can place above 4 GiB. Such a pointer is truncated to its
// low 32 bits and sim-core dereferences garbage (intermittent segfault in
// sample_domain_velocity / lat_sample_wind_stencil on the AMR fixtures).
// Fix: serve every native allocation from mappings in the low 2 GiB
// (mmap MAP_32BIT), so every pointer sim-core hands out fits in 32 bits.
use std::alloc::GlobalAlloc;
use std::alloc::Layout;

extern "C" {
    fn mmap(addr: *mut c_void, len: usize, prot: i32, flags: i32, fd: i32, off: i64) -> *mut c_void;
    fn munmap(addr: *mut c_void, len: usize) -> i32;
}
const PROT_READ: i32 = 1;
const PROT_WRITE: i32 = 2;
const MAP_PRIVATE: i32 = 0x02;
const MAP_ANONYMOUS: i32 = 0x20;
const MAP_32BIT: i32 = 0x40;
const PAGE: usize = 4096;
const HDR: usize = 16;

struct Low32Alloc;

unsafe impl GlobalAlloc for Low32Alloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let align = layout.align().max(HDR);
        // [mapping base: usize][mapping len: usize] right before the block.
        let need = layout.size() + align + HDR;
        let len = (need + PAGE - 1) & !(PAGE - 1);
        let base = mmap(std::ptr::null_mut(), len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_32BIT, -1, 0);
        if base as isize == -1 || base.is_null() { return std::ptr::null_mut(); }
        let start = base as usize;
        let user = (start + HDR + align - 1) & !(align - 1);
        *((user - 16) as *mut usize) = start;
        *((user - 8) as *mut usize) = len;
        debug_assert!(user + layout.size() <= (1usize << 32));
        user as *mut u8
    }
    unsafe fn dealloc(&self, p: *mut u8, _layout: Layout) {
        let user = p as usize;
        let start = *((user - 16) as *const usize);
        let len = *((user - 8) as *const usize);
        munmap(start as *mut c_void, len);
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        // Anonymous mmap memory is zero-filled.
        self.alloc(layout)
    }
}

#[global_allocator]
static LOW32: Low32Alloc = Low32Alloc;

type napi_env = *mut c_void;
type napi_value = *mut c_void;
type napi_callback_info = *mut c_void;
type napi_status = i32;
type napi_callback = unsafe extern "C" fn(napi_env, napi_callback_info) -> napi_value;

extern "C" {
    fn napi_get_cb_info(env: napi_env, info: napi_callback_info, argc: *mut usize, argv: *mut napi_value, this_arg: *mut napi_value, data: *mut *mut c_void) -> napi_status;
    fn napi_get_value_double(env: napi_env, v: napi_value, out: *mut f64) -> napi_status;
    fn napi_create_double(env: napi_env, v: f64, out: *mut napi_value) -> napi_status;
    fn napi_get_undefined(env: napi_env, out: *mut napi_value) -> napi_status;
    fn napi_create_function(env: napi_env, name: *const u8, len: usize, cb: napi_callback, data: *mut c_void, out: *mut napi_value) -> napi_status;
    fn napi_set_named_property(env: napi_env, obj: napi_value, name: *const u8, v: napi_value) -> napi_status;
    fn napi_create_external_arraybuffer(env: napi_env, data: *mut c_void, len: usize, finalize: Option<unsafe extern "C" fn(napi_env, *mut c_void, *mut c_void)>, hint: *mut c_void, out: *mut napi_value) -> napi_status;
    fn napi_create_arraybuffer(env: napi_env, len: usize, data: *mut *mut c_void, out: *mut napi_value) -> napi_status;
    fn napi_get_typedarray_info(env: napi_env, v: napi_value, ty: *mut i32, len: *mut usize, data: *mut *mut c_void, ab: *mut napi_value, off: *mut usize) -> napi_status;
    fn napi_detach_arraybuffer(env: napi_env, ab: napi_value) -> napi_status;
}

#[inline(always)]
unsafe fn args<const N: usize>(env: napi_env, info: napi_callback_info) -> [f64; N] {
    let mut argv: [napi_value; N] = [std::ptr::null_mut(); N];
    let mut argc = N;
    if N > 0 { napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut()); }
    let mut out = [0.0f64; N];
    for i in 0..N.min(argc) { napi_get_value_double(env, argv[i], &mut out[i]); }
    out
}
#[inline(always)]
unsafe fn num(env: napi_env, v: f64) -> napi_value { let mut r = std::ptr::null_mut(); napi_create_double(env, v, &mut r); r }
#[inline(always)]
unsafe fn undef(env: napi_env) -> napi_value { let mut r = std::ptr::null_mut(); napi_get_undefined(env, &mut r); r }
#[inline(always)]
fn ptr(v: f64) -> usize { v as usize }

// wrap(ptr, bytes) -> ArrayBuffer over [ptr, ptr + bytes) of sim-core memory.
unsafe extern "C" fn js_wrap(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let p = ptr(a[0]);
    let n = a[1] as usize;
    let mut r: napi_value = std::ptr::null_mut();
    if p == 0 || n == 0 {
        // Empty or never-allocated buffer: hand out an empty JS-owned buffer.
        napi_create_arraybuffer(env, 0, std::ptr::null_mut(), &mut r);
    } else {
        napi_create_external_arraybuffer(env, p as *mut c_void, n, None, std::ptr::null_mut(), &mut r);
    }
    r
}
unsafe extern "C" fn js_lat_new(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::lat_new(a[0] as u32, a[1] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_lat_free(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    sim_core::lat_free(ptr(a[0]) as *mut Lattice);
    undef(env)
}
unsafe extern "C" fn js_lat_field_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::lat_field_ptr(ptr(a[0]) as *mut Lattice, a[1] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_lat_barrier_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::lat_barrier_ptr(ptr(a[0]) as *mut Lattice);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_lat_mask_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::lat_mask_ptr(ptr(a[0]) as *mut Lattice);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_lat_step(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<3>(env, info);
    sim_core::lat_step(ptr(a[0]) as *mut Lattice, a[1], a[2] as u32);
    undef(env)
}
unsafe extern "C" fn js_lat_curl(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    sim_core::lat_curl(ptr(a[0]) as *mut Lattice);
    undef(env)
}
unsafe extern "C" fn js_sim_core_abi(env: napi_env, info: napi_callback_info) -> napi_value {
    let _ = (env, info);
    let r = sim_core::sim_core_abi();
    num(env, r as f64)
}
unsafe extern "C" fn js_amr_new(env: napi_env, info: napi_callback_info) -> napi_value {
    let _ = (env, info);
    let r = sim_core::amr_new();
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_free(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    sim_core::amr_free(ptr(a[0]) as *mut Amr);
    undef(env)
}
unsafe extern "C" fn js_amr_plan_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::amr_plan_buf(ptr(a[0]) as *mut Amr, a[1] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_role_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::amr_role_buf(ptr(a[0]) as *mut Amr, a[1] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_rlist_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::amr_rlist_buf(ptr(a[0]) as *mut Amr, a[1] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_inject(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<4>(env, info);
    sim_core::amr_inject(ptr(a[0]) as *mut Amr, ptr(a[1]) as *mut Lattice, ptr(a[2]) as *mut Lattice, a[3]);
    undef(env)
}
unsafe extern "C" fn js_amr_save(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<4>(env, info);
    sim_core::amr_save(ptr(a[0]) as *mut Amr, ptr(a[1]) as *mut Lattice, ptr(a[2]) as *mut Lattice, a[3]);
    undef(env)
}
unsafe extern "C" fn js_amr_restore(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    sim_core::amr_restore(ptr(a[0]) as *mut Amr, ptr(a[1]) as *mut Lattice);
    undef(env)
}
unsafe extern "C" fn js_amr_interp(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<3>(env, info);
    sim_core::amr_interp(ptr(a[0]) as *mut Amr, ptr(a[1]) as *mut Lattice, a[2]);
    undef(env)
}
unsafe extern "C" fn js_amr_restrict(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<5>(env, info);
    sim_core::amr_restrict(ptr(a[0]) as *mut Amr, a[1] as u32, ptr(a[2]) as *mut Lattice, ptr(a[3]) as *mut Lattice, a[4]);
    undef(env)
}
unsafe extern "C" fn js_amr_mask_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::amr_mask_buf(ptr(a[0]) as *mut Amr, a[1] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_classify(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<10>(env, info);
    let r = sim_core::amr_classify(ptr(a[0]) as *mut Amr, a[1] as i32, a[2] as i32, a[3] as i32, a[4] as i32, a[5] as u32, a[6] as u32, a[7] as u32, a[8] as u32, a[9] as u32);
    num(env, r as f64)
}
unsafe extern "C" fn js_amr_nfluid(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::amr_nfluid(ptr(a[0]) as *mut Amr);
    num(env, r as f64)
}
unsafe extern "C" fn js_amr_ghost_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::amr_ghost_ptr(ptr(a[0]) as *mut Amr);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_fluid_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::amr_fluid_ptr(ptr(a[0]) as *mut Amr);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_role_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::amr_role_ptr(ptr(a[0]) as *mut Amr);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_solid_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::amr_solid_ptr(ptr(a[0]) as *mut Amr);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_list_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::amr_list_buf(ptr(a[0]) as *mut Amr, a[1] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_fill_all(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<9>(env, info);
    sim_core::amr_fill_all(ptr(a[0]) as *mut Lattice, ptr(a[1]) as *mut Lattice, a[2], a[3] as i32, a[4] as i32, a[5] as i32, a[6] as i32, a[7] as u32, a[8] as u32);
    undef(env)
}
unsafe extern "C" fn js_amr_fill_list(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<9>(env, info);
    sim_core::amr_fill_list(ptr(a[0]) as *mut Amr, a[1] as u32, ptr(a[2]) as *mut Lattice, ptr(a[3]) as *mut Lattice, a[4], a[5] as i32, a[6] as i32, a[7] as u32, a[8] as u32);
    undef(env)
}
unsafe extern "C" fn js_amr_slide(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<9>(env, info);
    sim_core::amr_slide(ptr(a[0]) as *mut Lattice, ptr(a[1]) as *mut Lattice, a[2], a[3] as i32, a[4] as i32, a[5] as i32, a[6] as i32, a[7] as u32, a[8] as u32);
    undef(env)
}
unsafe extern "C" fn js_tree_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::tree_buf(a[0] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_restrict_tree(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<3>(env, info);
    sim_core::amr_restrict_tree(ptr(a[0]) as *mut Lattice, ptr(a[1]) as *mut Lattice, a[2]);
    undef(env)
}
unsafe extern "C" fn js_amr_restrict_leaving(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<5>(env, info);
    sim_core::amr_restrict_leaving(ptr(a[0]) as *mut Lattice, ptr(a[1]) as *mut Lattice, a[2], a[3] as i32, a[4] as i32);
    undef(env)
}
unsafe extern "C" fn js_amr_next_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::amr_next_buf(ptr(a[0]) as *mut Amr, a[1] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_set_mask(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<4>(env, info);
    sim_core::amr_set_mask(ptr(a[0]) as *mut Lattice, ptr(a[1]) as *mut Lattice, a[2], a[3]);
    undef(env)
}
unsafe extern "C" fn js_amr_domain_stream(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::amr_domain_stream(ptr(a[0]) as *mut Amr, ptr(a[1]) as *mut Lattice);
    num(env, r as f64)
}
unsafe extern "C" fn js_amr_stream_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::amr_stream_ptr(ptr(a[0]) as *mut Amr);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_lat_root_stream(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    sim_core::lat_root_stream(ptr(a[0]) as *mut Lattice);
    undef(env)
}
unsafe extern "C" fn js_lat_stream_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::lat_stream_ptr(ptr(a[0]) as *mut Lattice);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_lat_stream_len(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::lat_stream_len(ptr(a[0]) as *mut Lattice);
    num(env, r as f64)
}
unsafe extern "C" fn js_lat_interior_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::lat_interior_ptr(ptr(a[0]) as *mut Lattice);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_lat_interior_len(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::lat_interior_len(ptr(a[0]) as *mut Lattice);
    num(env, r as f64)
}
unsafe extern "C" fn js_amr_refresh_barriers(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<5>(env, info);
    sim_core::amr_refresh_barriers(ptr(a[0]) as *mut Lattice, ptr(a[1]) as *mut Lattice, a[2] as i32, a[3] as i32, a[4] as u32);
    undef(env)
}
unsafe extern "C" fn js_lat_set_boundaries(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<3>(env, info);
    sim_core::lat_set_boundaries(ptr(a[0]) as *mut Lattice, a[1], a[2]);
    undef(env)
}
unsafe extern "C" fn js_lat_set_boundaries_dir(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<3>(env, info);
    let r = sim_core::lat_set_boundaries_dir(ptr(a[0]) as *mut Lattice, a[1], a[2]);
    num(env, r as f64)
}
unsafe extern "C" fn js_amr_inj_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::amr_inj_buf(ptr(a[0]) as *mut Amr, a[1] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_apply_injections(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<3>(env, info);
    let r = sim_core::amr_apply_injections(ptr(a[0]) as *mut Amr, ptr(a[1]) as *mut Lattice, a[2]);
    num(env, r as f64)
}
unsafe extern "C" fn js_amr_caps(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::amr_caps(ptr(a[0]) as *mut Amr);
    num(env, r as f64)
}
unsafe extern "C" fn js_amr_sync_pair(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<5>(env, info);
    sim_core::amr_sync_pair(ptr(a[0]) as *mut Lattice, ptr(a[1]) as *mut Lattice, a[2] as i32, a[3] as i32, a[4] as u32);
    undef(env)
}
unsafe extern "C" fn js_dm_sin(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::dm_sin(a[0]);
    num(env, r as f64)
}
unsafe extern "C" fn js_dm_cos(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::dm_cos(a[0]);
    num(env, r as f64)
}
unsafe extern "C" fn js_dm_log(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::dm_log(a[0]);
    num(env, r as f64)
}
unsafe extern "C" fn js_dm_log2(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::dm_log2(a[0]);
    num(env, r as f64)
}
unsafe extern "C" fn js_dm_pow(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::dm_pow(a[0], a[1]);
    num(env, r as f64)
}
unsafe extern "C" fn js_dm_hypot(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::dm_hypot(a[0], a[1]);
    num(env, r as f64)
}
unsafe extern "C" fn js_dm_round(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::dm_round(a[0]);
    num(env, r as f64)
}
unsafe extern "C" fn js_mask_params(env: napi_env, info: napi_callback_info) -> napi_value {
    let _ = (env, info);
    let r = sim_core::mask_params();
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_mask_io(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::mask_io(a[0] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_rects_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::rects_buf(a[0] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_amr_sensor_mask(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<4>(env, info);
    let r = sim_core::amr_sensor_mask(ptr(a[0]) as *const Amr, ptr(a[1]) as *const Lattice, ptr(a[2]) as *const Amr, ptr(a[3]) as *const Amr);
    num(env, r as f64)
}
unsafe extern "C" fn js_lat_field_holds(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    sim_core::lat_field_holds(ptr(a[0]) as *const Lattice);
    undef(env)
}
unsafe extern "C" fn js_dep_params(env: napi_env, info: napi_callback_info) -> napi_value {
    let _ = (env, info);
    let r = sim_core::dep_params();
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_dep_out(env: napi_env, info: napi_callback_info) -> napi_value {
    let _ = (env, info);
    let r = sim_core::dep_out();
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_dep_out_len(env: napi_env, info: napi_callback_info) -> napi_value {
    let _ = (env, info);
    let r = sim_core::dep_out_len();
    num(env, r as f64)
}
unsafe extern "C" fn js_lat_deposit(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::lat_deposit(ptr(a[0]) as *mut Lattice, a[1] as u32);
    num(env, r as f64)
}
unsafe extern "C" fn js_dm_exp(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::dm_exp(a[0]);
    num(env, r as f64)
}
unsafe extern "C" fn js_lat_largest_cluster(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<2>(env, info);
    let r = sim_core::lat_largest_cluster(a[0] as u32, a[1] as u32);
    num(env, r as f64)
}
unsafe extern "C" fn js_lat_cluster_ptr(env: napi_env, info: napi_callback_info) -> napi_value {
    let _ = (env, info);
    let r = sim_core::lat_cluster_ptr();
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_dep_batch_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::dep_batch_buf(a[0] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_lat_deposit_segments(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<3>(env, info);
    sim_core::lat_deposit_segments(ptr(a[0]) as *mut Lattice, a[1], a[2] as u32);
    undef(env)
}
unsafe extern "C" fn js_lat_deposit_points(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<4>(env, info);
    sim_core::lat_deposit_points(ptr(a[0]) as *mut Lattice, a[1], a[2] as u32, a[3] as u32);
    undef(env)
}
unsafe extern "C" fn js_sample_in_buf(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<1>(env, info);
    let r = sim_core::sample_in_buf(a[0] as u32);
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_sample_out(env: napi_env, info: napi_callback_info) -> napi_value {
    let _ = (env, info);
    let r = sim_core::sample_out();
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_sample_flags(env: napi_env, info: napi_callback_info) -> napi_value {
    let _ = (env, info);
    let r = sim_core::sample_flags();
    num(env, r as usize as f64)
}
unsafe extern "C" fn js_lat_sample_velocity(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<3>(env, info);
    sim_core::lat_sample_velocity(ptr(a[0]) as *const Lattice, a[1], a[2] as u32);
    undef(env)
}
unsafe extern "C" fn js_lat_sample_wind_stencil(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<5>(env, info);
    sim_core::lat_sample_wind_stencil(ptr(a[0]) as *const Lattice, a[1], a[2] as u32, a[3] as i32, a[4] as i32);
    undef(env)
}
unsafe extern "C" fn js_lat_sample_grid(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = args::<9>(env, info);
    sim_core::lat_sample_grid(ptr(a[0]) as *const Lattice, ptr(a[1]) as *const Lattice, ptr(a[2]) as *const Amr, a[3], a[4], a[5], a[6], a[7] as u32, a[8] as u32);
    undef(env)
}


// GC safety (Phase 6): external ArrayBuffers (napi_create_external_arraybuffer)
// are only used for the persistent RootLattice field views, one per field per
// lattice, and the loader detaches them (detach) before the Lattice is freed.
// Every transient / scratch / AMR-list buffer is JS-owned: the loader passes a
// JS TypedArray and these helpers memcpy between it and sim-core memory while
// the JS object is alive on the stack (zero lifetime hazard).

// Raw argv of a call (up to N values).
#[inline(always)]
unsafe fn argv_of<const N: usize>(env: napi_env, info: napi_callback_info) -> ([napi_value; N], usize) {
    let mut argv: [napi_value; N] = [std::ptr::null_mut(); N];
    let mut argc = N;
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut());
    (argv, argc)
}

// (data pointer, byte length) of a JS TypedArray.
#[inline(always)]
unsafe fn ta_info(env: napi_env, v: napi_value) -> (*mut u8, usize) {
    let mut ty = 0i32;
    let mut len = 0usize;
    let mut data: *mut c_void = std::ptr::null_mut();
    let mut off = 0usize;
    let st = napi_get_typedarray_info(env, v, &mut ty, &mut len, &mut data, std::ptr::null_mut(), &mut off);
    if st != 0 || data.is_null() { return (std::ptr::null_mut(), 0); }
    let size = match ty { 0 | 1 | 2 => 1, 3 | 4 => 2, 5 | 6 | 7 => 4, 8 | 9 | 10 => 8, _ => 0 };
    (data as *mut u8, len * size)
}

// copy_in(jsTypedArray, ptr, bytes): JS -> sim-core memory at ptr.
unsafe extern "C" fn js_copy_in(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argv, argc) = argv_of::<3>(env, info);
    if argc < 3 { return undef(env); }
    let (src, src_len) = ta_info(env, argv[0]);
    let mut p = 0.0;
    let mut n = 0.0;
    napi_get_value_double(env, argv[1], &mut p);
    napi_get_value_double(env, argv[2], &mut n);
    let n = n as usize;
    let dst = ptr(p);
    if !src.is_null() && dst != 0 && n <= src_len {
        std::ptr::copy_nonoverlapping(src, dst as *mut u8, n);
    }
    undef(env)
}

// copy_out(ptr, bytes, jsTypedArray?, byteOffset?) -> the TypedArray, or a new
// ArrayBuffer holding a copy of sim-core memory at ptr.
unsafe extern "C" fn js_copy_out(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argv, argc) = argv_of::<4>(env, info);
    if argc < 2 { return undef(env); }
    let mut p = 0.0;
    let mut n = 0.0;
    napi_get_value_double(env, argv[0], &mut p);
    napi_get_value_double(env, argv[1], &mut n);
    let n = n as usize;
    let src = ptr(p);
    if argc >= 3 {
        let (dst, dst_len) = ta_info(env, argv[2]);
        let mut off = 0.0;
        if argc >= 4 { napi_get_value_double(env, argv[3], &mut off); }
        let off = off as usize;
        if !dst.is_null() && src != 0 && off + n <= dst_len {
            std::ptr::copy_nonoverlapping(src as *const u8, dst.add(off), n);
        }
        return argv[2];
    }
    let mut data: *mut c_void = std::ptr::null_mut();
    let mut ab: napi_value = std::ptr::null_mut();
    napi_create_arraybuffer(env, n, &mut data, &mut ab);
    if n > 0 && src != 0 && !data.is_null() {
        std::ptr::copy_nonoverlapping(src as *const u8, data as *mut u8, n);
    }
    ab
}

// detach(arrayBuffer): detach an external ArrayBuffer created by wrap(), so
// V8 no longer tracks its backing store; call before freeing that memory.
unsafe extern "C" fn js_detach(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argv, argc) = argv_of::<1>(env, info);
    if argc >= 1 { napi_detach_arraybuffer(env, argv[0]); }
    undef(env)
}

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(env: napi_env, exports: napi_value) -> napi_value {
    let list: &[(&[u8], napi_callback)] = &[
        (b"wrap\0", js_wrap),
        (b"copy_in\0", js_copy_in),
        (b"copy_out\0", js_copy_out),
        (b"detach\0", js_detach),
        (b"lat_new\0", js_lat_new),
        (b"lat_free\0", js_lat_free),
        (b"lat_field_ptr\0", js_lat_field_ptr),
        (b"lat_barrier_ptr\0", js_lat_barrier_ptr),
        (b"lat_mask_ptr\0", js_lat_mask_ptr),
        (b"lat_step\0", js_lat_step),
        (b"lat_curl\0", js_lat_curl),
        (b"sim_core_abi\0", js_sim_core_abi),
        (b"amr_new\0", js_amr_new),
        (b"amr_free\0", js_amr_free),
        (b"amr_plan_buf\0", js_amr_plan_buf),
        (b"amr_role_buf\0", js_amr_role_buf),
        (b"amr_rlist_buf\0", js_amr_rlist_buf),
        (b"amr_inject\0", js_amr_inject),
        (b"amr_save\0", js_amr_save),
        (b"amr_restore\0", js_amr_restore),
        (b"amr_interp\0", js_amr_interp),
        (b"amr_restrict\0", js_amr_restrict),
        (b"amr_mask_buf\0", js_amr_mask_buf),
        (b"amr_classify\0", js_amr_classify),
        (b"amr_nfluid\0", js_amr_nfluid),
        (b"amr_ghost_ptr\0", js_amr_ghost_ptr),
        (b"amr_fluid_ptr\0", js_amr_fluid_ptr),
        (b"amr_role_ptr\0", js_amr_role_ptr),
        (b"amr_solid_ptr\0", js_amr_solid_ptr),
        (b"amr_list_buf\0", js_amr_list_buf),
        (b"amr_fill_all\0", js_amr_fill_all),
        (b"amr_fill_list\0", js_amr_fill_list),
        (b"amr_slide\0", js_amr_slide),
        (b"tree_buf\0", js_tree_buf),
        (b"amr_restrict_tree\0", js_amr_restrict_tree),
        (b"amr_restrict_leaving\0", js_amr_restrict_leaving),
        (b"amr_next_buf\0", js_amr_next_buf),
        (b"amr_set_mask\0", js_amr_set_mask),
        (b"amr_domain_stream\0", js_amr_domain_stream),
        (b"amr_stream_ptr\0", js_amr_stream_ptr),
        (b"lat_root_stream\0", js_lat_root_stream),
        (b"lat_stream_ptr\0", js_lat_stream_ptr),
        (b"lat_stream_len\0", js_lat_stream_len),
        (b"lat_interior_ptr\0", js_lat_interior_ptr),
        (b"lat_interior_len\0", js_lat_interior_len),
        (b"amr_refresh_barriers\0", js_amr_refresh_barriers),
        (b"lat_set_boundaries\0", js_lat_set_boundaries),
        (b"lat_set_boundaries_dir\0", js_lat_set_boundaries_dir),
        (b"amr_inj_buf\0", js_amr_inj_buf),
        (b"amr_apply_injections\0", js_amr_apply_injections),
        (b"amr_caps\0", js_amr_caps),
        (b"amr_sync_pair\0", js_amr_sync_pair),
        (b"dm_sin\0", js_dm_sin),
        (b"dm_cos\0", js_dm_cos),
        (b"dm_log\0", js_dm_log),
        (b"dm_log2\0", js_dm_log2),
        (b"dm_pow\0", js_dm_pow),
        (b"dm_hypot\0", js_dm_hypot),
        (b"dm_round\0", js_dm_round),
        (b"mask_params\0", js_mask_params),
        (b"mask_io\0", js_mask_io),
        (b"rects_buf\0", js_rects_buf),
        (b"amr_sensor_mask\0", js_amr_sensor_mask),
        (b"lat_field_holds\0", js_lat_field_holds),
        (b"dep_params\0", js_dep_params),
        (b"dep_out\0", js_dep_out),
        (b"dep_out_len\0", js_dep_out_len),
        (b"lat_deposit\0", js_lat_deposit),
        (b"dm_exp\0", js_dm_exp),
        (b"lat_largest_cluster\0", js_lat_largest_cluster),
        (b"lat_cluster_ptr\0", js_lat_cluster_ptr),
        (b"dep_batch_buf\0", js_dep_batch_buf),
        (b"lat_deposit_segments\0", js_lat_deposit_segments),
        (b"lat_deposit_points\0", js_lat_deposit_points),
        (b"sample_in_buf\0", js_sample_in_buf),
        (b"sample_out\0", js_sample_out),
        (b"sample_flags\0", js_sample_flags),
        (b"lat_sample_velocity\0", js_lat_sample_velocity),
        (b"lat_sample_wind_stencil\0", js_lat_sample_wind_stencil),
        (b"lat_sample_grid\0", js_lat_sample_grid),
    ];
    for (name, cb) in list {
        let mut f: napi_value = std::ptr::null_mut();
        napi_create_function(env, name.as_ptr(), name.len() - 1, *cb, std::ptr::null_mut(), &mut f);
        napi_set_named_property(env, exports, name.as_ptr(), f);
    }
    exports
}
