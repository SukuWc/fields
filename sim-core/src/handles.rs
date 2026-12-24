//! 64-bit hosts (the Phase 6 native Node-API addon): 1-based u32 handles for
//! the Amr / Lattice pointers that JS writes into the tree buffer.
//!
//! tree.rs and deposit.rs read those pointers from u32 words, and JS writes
//! them through a Uint32Array. That is exact on wasm32, where a pointer is a
//! 32-bit offset into linear memory. On a 64-bit host the system allocator
//! can place a large allocation (a domain lattice, >= 128 KiB, served by
//! mmap) above 4 GiB; the word then keeps only the low 32 bits and sim-core
//! dereferences garbage.
//!
//! Fix: every Lattice and Amr gets a small 1-based handle when it is created
//! (lat_new / amr_new). The native loader swaps each pointer word of the
//! tree buffer for its handle before the words are narrowed to u32
//! (handles::word), and the parsers turn the handle back into the full
//! pointer (amr_ptr / lat_ptr). Handle 0 is the null pointer. wasm32 keeps
//! the identity mapping, so its code and behaviour are unchanged.
//!
//! Amr and Lattice have separate tables; the parsers know which kind each
//! word holds.

use std::vec::Vec;

pub struct Table {
    /// slots[h - 1] = pointer, 0 when the handle is free.
    slots: Vec<usize>,
    free: Vec<u32>,
}

impl Table {
    const fn new() -> Self {
        Table { slots: Vec::new(), free: Vec::new() }
    }

    fn add(&mut self, p: usize) -> u32 {
        if let Some(h) = self.free.pop() {
            self.slots[(h - 1) as usize] = p;
            return h;
        }
        self.slots.push(p);
        self.slots.len() as u32
    }

    fn remove(&mut self, p: usize) {
        if p == 0 {
            return;
        }
        if let Some(i) = self.slots.iter().position(|&s| s == p) {
            self.slots[i] = 0;
            self.free.push(i as u32 + 1);
        }
    }

    fn handle_of(&self, p: usize) -> u32 {
        if p == 0 {
            return 0;
        }
        match self.slots.iter().position(|&s| s == p) {
            Some(i) => i as u32 + 1,
            None => 0,
        }
    }

    fn get(&self, h: u32) -> usize {
        if h == 0 {
            return 0;
        }
        self.slots[(h - 1) as usize]
    }
}

static mut LATS: Table = Table::new();
static mut AMRS: Table = Table::new();

#[inline(always)]
fn lats() -> &'static mut Table {
    unsafe { &mut *core::ptr::addr_of_mut!(LATS) }
}
#[inline(always)]
fn amrs() -> &'static mut Table {
    unsafe { &mut *core::ptr::addr_of_mut!(AMRS) }
}

pub fn lat_add(p: usize) {
    lats().add(p);
}
pub fn lat_remove(p: usize) {
    lats().remove(p);
}
pub fn amr_add(p: usize) {
    amrs().add(p);
}
pub fn amr_remove(p: usize) {
    amrs().remove(p);
}

/// Tree word for the Amr or Lattice pointer `p` (a JS number, exact below
/// 2^53): its 1-based handle, or `p` itself when it is neither (a child
/// count, a sibling index, ...). Pointers are box addresses, never small
/// integers, so counts never match a live pointer.
pub fn word(p: f64) -> u32 {
    let p = p as usize;
    let h = amrs().handle_of(p);
    if h != 0 {
        return h;
    }
    let h = lats().handle_of(p);
    if h != 0 {
        return h;
    }
    p as u32
}

/// Amr pointer for a tree word.
#[inline(always)]
pub fn amr_ptr(w: u32) -> usize {
    amrs().get(w)
}

/// Lattice pointer for a tree word.
#[inline(always)]
pub fn lat_ptr(w: u32) -> usize {
    lats().get(w)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_round_trip_and_reuse() {
        let mut t = Table::new();
        let a = t.add(0x7f00_1234_5678);
        let b = t.add(0x1000);
        assert_eq!((a, b), (1, 2));
        assert_eq!(t.get(a), 0x7f00_1234_5678);
        assert_eq!(t.handle_of(0x1000), b);
        assert_eq!(t.handle_of(3), 0);
        assert_eq!(t.get(0), 0);
        t.remove(0x7f00_1234_5678);
        assert_eq!(t.handle_of(0x7f00_1234_5678), 0);
        assert_eq!(t.add(0x2222), a);
        assert_eq!(t.get(a), 0x2222);
    }
}
