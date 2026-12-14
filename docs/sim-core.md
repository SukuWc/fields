# sim-core: native sim core (Rust → WASM)

Plan: the native sim core proposal (phases 0–8). Phase 0 (#282) added the golden race and the A/B bench. **Phase 1 (this doc) moves the root lattice of `Boltzmann` to Rust**, compiled to one `sim_core.wasm`, behind `SIM_BACKEND=wasm`. The JS sim stays the reference and the default.

## What runs where

| Part | JS backend (default) | `SIM_BACKEND=wasm` |
|---|---|---|
| Root lattice: collide, stream, bounce, consolidate (`physics_model_step`) | JS `SimulationCell` objects | Rust kernel on WASM memory |
| Root curl (`computeCurl`) | JS | Rust |
| Root boundaries (`setBoundaries`), energy injection, sampling | JS | JS, through view cells |
| Refinement domains (AMR), ghost injection, restriction, domainTrack | JS | JS (phase 2 ports them) |
| Boats, rules, wind, race | JS | JS |

With the wasm backend the root populations live in WASM memory, structure of arrays, one `Float64Array` per field (`f0..fSW`, the eight `*_in` buffers, `rho`, `ux`, `uy`, `curl`, plus `barrier` and the stream mask as bytes). Each root cell is a `ViewCell` (src/boltzmann.js): its fields are accessors that read and write those arrays at its index, and it has `SimulationCell`'s methods. So refinement, boats, snapshots and hashing read and write root cells exactly as before, and the root step runs in WASM with no copying.

### Why the parity test is meaningful with AMR still on JS

The golden race refines (up to 8 domains, 373 layout changes). Refined domains stay on JS and couple to the root in both directions every step: they save the root's t-state boundary, read root cells for ghost injection and write the restricted flow back into the root's overlap ring. With view cells, all of that goes through the WASM-owned root state. A wrong bit in the Rust kernel therefore shows in the root field hash, then in the domains, the boats' wind and the race. I chose this over a root-only fixture because it tests the real coupling the backend must keep, on the same fixture the JS backend is pinned to.

`test/wasm-parity.test.mjs` re-simulates the whole golden race (4 boats, 1500 ticks) on `js`, `wasm` (fused kernel) and `wasm-ref`, hashes the full state (field, boats, wind, race) after **every** tick, and requires all three lists to be identical and to match the fixture's checkpoints. It also checks that typed-array views are re-acquired after `memory.grow` and that a 1600×800 lattice (about 215 MB) allocates: no size caps.

## Kernels and layout

Both kernels walk the masked cells (the JS `streamCells`, always row-major) and keep the JS operand order, so results are bit-identical (no FMA, no fast-math):

- `ref`: four full passes like the JS (`collide` all, `stream` all, `bounce` all, `consolidate` all).
- `fused` (default): a row pipeline. Iteration y runs collide(y), stream(y−1), bounce(y−2), consolidate(y−3), so each cell is touched while its rows are still in cache. The proof that every operation sees the same values as in the JS order is in `sim-core/src/kernel.rs`, and `cargo test` checks fused = ref bit for bit on several grid sizes, with masked-out cells and barriers.

The layout is SoA with implicit neighbour indexing (k ± 1, k ± w), no neighbour table. The A/B results that chose the default are in the PR description and below.

## Build

Rust is pinned in `rust-toolchain.toml` (channel, minimal profile, `wasm32-unknown-unknown`). The crate has no dependencies.

```sh
npm run build:wasm      # = node scripts/build-sim-core.mjs
```

`scripts/build-sim-core.mjs` installs rustup when it is missing (official installer, minimal profile, no default toolchain), installs the pinned toolchain, runs `cargo build --locked --release --target wasm32-unknown-unknown`, and writes:

- `sim-core/pkg/sim_core.wasm` and `.sha256`, which `src/sim-backend-node.js` loads (it checks the sha256)
- `public/sim_core.wasm` and `.sha256`, which vite copies into the static build (the client uses it from phase 4)

These run it:

- `npm run build`: through the npm `prebuild` script, so GitHub Pages and CI builds include it
- `npm run build:server`: copies an existing build next to `dist-server/server.mjs`
- Docker: a `simcore` stage (debian slim, rustup-init pinned by version and sha256, toolchain from `rust-toolchain.toml` in its own cached layer). Its output goes into the build stage's `sim-core/pkg/` and `public/`.

Run the crate's own tests with `npm run test:sim-core` (`cargo test --release` in `sim-core/`).

## Running

```sh
SIM_BACKEND=wasm node dist-server/server.mjs   # server; logs "sim backend: wasm (sim_core.wasm sha256 ...)"
SIM_BACKEND=wasm-ref ...                        # the reference kernel
```

`SIM_BACKEND` is `js` (default), `wasm` (= `wasm-fused`) or `wasm-ref`. If wasm is requested and `sim_core.wasm` is missing, startup fails with a build hint. Without `SIM_BACKEND` nothing changes. Lookup order: `SIM_CORE_WASM`, next to the module (the server bundle), then `sim-core/pkg/`.

## Benchmarks

- Whole race: `npm run bench:ab -- --ref HEAD --backend js --backend wasm --backend wasm-ref` (docs/ab-bench.md). Each WASM variant builds that ref's own `sim-core`.
- Root lattice only: `node scripts/sim-core/lattice-bench.mjs [--backend js --backend wasm --backend wasm-ref] [--res 0.5,1,2,4]`. It times `physics_model_step` on a lattice with no domains (the work phase 1 moves) at several root sizes, with the same hash gate and statistics.
