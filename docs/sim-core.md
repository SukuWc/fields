# sim-core: native sim core (Rust → WASM)

Plan: the native sim core proposal (phases 0–8). Phase 0 (#282) added the golden race and the A/B bench. **Phase 1 (#284) moved the root lattice of `Boltzmann` to Rust, phase 2a (#287) the refinement-domain hot path, and phase 2b moves the domain topology** (2b-1 #290: roles, ghost plan, fill, slide, teardown; 2b-2 #291: the refinement tree, restriction lists, stream sets, barriers, root edges; 2b-3 #292: DMath ports, the fine energy kick, overlap sync, the edge velocity; 2b-4a: per-frame mask building; 2b-4b: energy deposit and gust kernel; 2c: cell lists and field clusters), compiled to one `sim_core.wasm`, behind `SIM_BACKEND=wasm`. The JS sim stays the reference and the default.

## What runs where

| Part | JS backend (default) | `SIM_BACKEND=wasm` |
|---|---|---|
| Root lattice: collide, stream, bounce, consolidate (`physics_model_step`) | JS `SimulationCell` objects | Rust kernel on WASM memory |
| Root curl (`computeCurl`) | JS | Rust |
| Root boundaries (`setBoundaries`) | JS | Rust (phase 2b-2), edge velocity from Rust's `DMath` port (phase 2b-3) |
| Fine energy kick (`_applyForceFineCell` per pending injection, each substep; 0.32 speed cap and the root's tallies) | JS | Rust (phase 2b-3) |
| Energy deposit (`apply_energy`, `apply_energy_segment`, `apply_energy_segments`, `apply_energy_batch`, `depositBilinear` with the blocked-corner redistribution and the nearest-ring fallback, root kicks) and the gust kernel (`injectEllipticalKernel`) | JS | Rust (phase 2b-4b; batched in phase 3 via `lat_deposit_segments` / `lat_deposit_points`); fine kicks go back to JS `pendingInjections` and upload once per step |
| Field sampling (`get_field_velocity`, `getVelocityAt`, `FluidWind`, `ringWindSample`, `encodeVectorGrids`, `sampleFlowGrid`) | JS | Rust batched (phase 3: `lat_sample_velocity`, `lat_sample_wind_stencil`, `lat_sample_grid`); single-point `get_field_velocity` stays on JS views |
| Refinement domains: collide/stream of every level, curl | JS | Rust (phase 2a), same kernels as the root |
| Ghost injection along the interface (`injectFromCoarse`: f_neq decomposition, Eq. 34 copy, bilinear centre, Eq. 38/39 cubic, Eq. 29 write) | JS | Rust (phase 2a), from a per-domain plan that Rust builds (phase 2b-1) |
| Ghost t-state snapshot, restore and t+½ interpolation (`saveCoarseBoundary`, §3.5) | JS | Rust (phase 2a) |
| Restriction (`averageToCoarse`: Eq. 33 average, moment strip, Eq. 30 write) | JS | Rust (phase 2a); since 2b-2 Rust also lists the cells a domain masks and owns |
| Barrier refresh after a move (`_refreshBarriersLattice`) | JS | Rust (phase 2b-2) |
| Same-level overlap sync (`syncPair`) | JS | Rust (phase 2b-3) |
| Node roles, dilated mask, ghost locations, fluid list (`_buildSolid`, `_squareInside`, `_onH/VBoundary`, `_classifyNodes`) and the ghost plan | JS | Rust (phase 2b-1); since 2c the JS cell arrays and ghost locations are built lazily, on first read |
| Domain create (initial fill from the parent), slide (storage shift + fill of the uncovered strip), cells a new mask brings in | JS | Rust (phase 2b-1) |
| Teardown: replaced windows, `resetTracking`, dropped field windows, root rebuild | GC | explicit `free()` of the domain's lattice and AMR state (phase 2b-1) |
| Refinement tree: `_maskAt`, `levelAt`, `_ownsWrite`; `setMask`'s leavers (restricted) and enterers (filled); `_restrictLeaving`; stream sets (`_syncStreamCells`, root `_rebuildInteriorCells`) and the kernel stream mask | JS | Rust (phase 2b-2) |
| `DMath` `sin`, `cos`, `log`, `log2`, `pow`, `hypot`, `exp` and JS's half-up `Math.round` | JS | ported to Rust (phase 2b-3), checked against JS on vectors; used by the edge velocity and the kick |
| Per-frame mask building: disk floor (`buildClosedDiskMask`, `closeDiagonalContacts`), auto shell (`childShellFloor`), curl samples (`sampleRootCurl`, `sampleParentFluidCurl`), `stepCurlMask` (holds, growth, island seeding, erosion, `anchorDistance` / `trimOneLayer`, `fillEnclosed`), field island centroid and allow test, root field holds (`updateFieldHolds`) | JS | Rust (phase 2b-4a) |
| Field clusters (`largestHeldCluster`) | JS | Rust (phase 2c) |
| `domainTrack` orchestration (`trackBoats`, `trackOne`, `placeChild`, `shiftToward`, window open / replace / free) | JS | JS: decisions over JS window objects (see Phase 2c) |
| Boats, rules, wind, race | JS | JS |

With the wasm backend the root populations live in WASM memory, structure of arrays, one `Float64Array` per field (`f0..fSW`, the eight `*_in` buffers, `rho`, `ux`, `uy`, `curl`, plus `barrier` and the stream mask as bytes). Each root cell is a `ViewCell` (src/boltzmann.js): its fields are accessors that read and write those arrays at its index, and it has `SimulationCell`'s methods. So refinement, boats, snapshots and hashing read and write root cells exactly as before, and the root step runs in WASM with no copying.

### Phase 2a: refinement domains

With the wasm backend every refinement domain gets a sim-core lattice and its cells are view cells too. In phase 2a JS kept the topology (masks, node roles, ghost locations, domain moves, `domainTrack`) and after each `_classifyNodes` uploaded it as a **ghost plan**, one entry per ghost mirroring `_injectGhostCell(parent, fi, fj, true)`: the ghost index, the case (Eq. 34 copy, bilinear cell centre, or cubic along the interface), the parent sample indices (Math.round and clamping done in JS, so they are the same numbers), the Eq. 38/39 interface flags, and the bilinear weights. It also uploaded the node roles; since phase 2b-1 Rust builds both (below). Each step, `injectFromCoarse`, `saveCoarseBoundary`, `_restoreGhostFromSnapshot`, `_interpolateGhostCells`, the domain collide/stream and `averageToCoarse` call sim-core (`sim-core/src/amr.rs`). They keep the JS operand order, including the JS `x + 0` terms in the cubic, which turn −0 into +0. The JS method names and signatures are unchanged, so callers (domainTrack, AMR following boats, sampling) are not touched.

### Phase 2b-1: topology, fill, slide, teardown

`sim-core/src/topo.rs` takes the per-layout work that the 2a profile showed next to the kernel (about 14% of the wasm run in `_classifyNodes`, `_squareInside`, `_buildSolid`, `_solidAt`, the boundary tests and the plan build, plus the JS fills behind `_decomposeNode` / `_writeDecomposed`):

- `amr_classify`: JS passes the window corners, its mask (or none for the full rectangle) and the parent size. Rust dilates the mask (`_buildSolid`), classifies every fine node exactly like `_classifyNodes` and writes the ghost plan of 2a straight into the domain's AMR state, so nothing is uploaded. JS reads back the roles, the dilated mask and the ghost / fluid index lists and builds the same `_role`, `_solid`, `fluidCells`, `ghostCells` and `_ghostLoc` as before, so code that reads them (stream cells, `syncPair`, painting, tests) is unchanged.
- `amr_fill_all`: the constructor's fill, `_injectGhostCell(parent, fi, fj)` off the interface for every node (every in-range parent sample counts in the cubic). It reuses 2a's bit-exact injection with a plan entry built on the fly.
- `amr_slide`: `_slideAndRebuild`'s `new[fi] = old[fi + di]` for the populations and ρ, u (what `_packCell` carried), as row `copy_within`s ordered so no source is overwritten first, then the same off-interface fill for the uncovered strip at the new origin. Barrier bytes are not moved: `_refreshBarriers` rewrites every node right after, as it did in JS.
- `amr_fill_list`: `setMask`'s enterers (`_injectCoarseCell`), after the leavers are restricted, as in JS.
- `RefinementDomain.free()` releases the domain's lattice and AMR state (and its children's) at teardown: a replaced window (`replaceDomain`), every window on `resetTracking`, a field window that `trackBoats` drops for good (a boat's own window is kept while she is untracked), and the old windows when the root is rebuilt (`setResolution`). A freed lattice's views are emptied, so a stale reference reads `undefined` instead of writing into memory the next allocation reuses. The FinalizationRegistry stays as the backstop.

The ABI is 3. `test/wasm-topology.test.mjs` compares a JS and a WASM root side by side on noisy sheared flow with barriers: the constructor fill, noisy masks with holes and diagonal contacts, a disk, a nested level, slides in eight directions of level 1 (carrying level 2) and of level 2 on its own, and an injection on new parent flow; every cell (populations, ρ, u, barrier) must match with `Object.is`, and so must the roles, ghost locations, fluid / stream lists and the dilated mask. It also checks the frees. `cargo test` covers classify on a rectangle, an empty mask and a single cell.

### Phase 2b-2: the refinement tree

`sim-core/src/tree.rs` answers the tree questions JS used to ask cell by cell through `_maskAt`, `levelAt` and `_ownsWrite`. Each window's geometry (corners, mask) is what its last `amr_classify` saw; JS only changes a mask or origin right before that classify, so the copy is never stale when the tree is asked. JS passes the tree's shape with each call as a short word list (Amr pointer and child count per window, preorder), built from the live `domains` arrays, so there is no second registry to keep in sync. A window that was classified in JS, or freed, makes the call fall back to the JS loop.

- Restriction lists: `averageToCoarse` (`amr_restrict_tree`), `_restrictLeaving` on a slide (`amr_restrict_leaving`) and `setMask`'s owned leavers (`amr_set_mask`, which then fills the enterers, the JS order) build the (fi0, fj0, parent index) list in Rust with `_restrictCell`'s range checks and run 2a's restriction on it. `_amrRestrict` no longer uploads a list.
- Stream sets: `_syncStreamCells` (fluid minus what one child masks with its four neighbours) and the root `_rebuildInteriorCells` (stream and interior from the union of the level-1 masks) come back as index lists that JS turns into the same cell arrays, and Rust writes the kernel's stream mask with them, so `syncMask` does not rebuild it (`adoptMask`).
- `_refreshBarriersLattice` and the root `setBoundaries` edges run in Rust. The edge velocity is still computed in JS with `DMath.cos/sin`, then written as `f_eq(1, u)` exactly like `setEquil`.

ABI 4. `test/wasm-topology.test.mjs` adds restriction after the slides, three overlapping level-1 windows (a later sibling writes, a nested level beats both) with mask changes and slides under the overlap, the root stream / interior sets and `setBoundaries`, all compared with the JS backend bit for bit. Flipping the same-level tie rule or the deep-cover test in `tree.rs` makes it fail.

### Phase 2b-3: DMath, the fine kick, overlap sync, edge velocity

- `sim-core/src/dmath.rs` ports `src/det-math.js`'s `sin`, `cos` (fdlibm `__rem_pio2` small/medium path and the `k_sin` / `k_cos` kernels), `log`, `log2` (exact on powers of two, else `log(x) / Math.LN2`), `pow` (openlibm `e_pow.c` with the y = 2, 3, 4 shortcuts and JS's `(±1) ** ±∞ = NaN`), two-argument `hypot`, and JS's `Math.round` (ties toward +∞, -0 kept). High/low word arithmetic wraps like JS's int32 operators. Past |x| > 2^19·π/2 `DMath.sin/cos` call the engine's built-in; Rust reports that case and JS does the work. `test/wasm-dmath.test.mjs` compares every port with the JS function bit for bit on edge cases (±0, subnormals, ±∞, NaN, multiples of π/2, ties) and about 200k random vectors.
- The root `setBoundaries` edge velocity (`DMath.cos/sin(direction / 180 · π) · speed`) is computed in Rust (`lat_set_boundaries_dir`).
- The fine energy kick: each fine substep `step` applies every pending injection (`_applyForceFineCell`: the `latticeCell` range test, barrier, `1/dx` scale, 0.32 speed cap via `hypot`, `addMomentum`). On sim-core JS uploads the pending list and `sim-core/src/force.rs` runs the same kicks in the same order; the root's `forceApplies` / `capHits` come back as counts. Where the injections come from (`apply_energy`'s routing to the finest window and `depositBilinear`) is still JS.
- `syncPair` (`_syncBoatOverlaps`, same-level overlap sync between boat windows) runs in `tree.rs`: same overlap rectangle, both-fluid test, owner rule (refined further, else the later boat) and barrier test, copying the 9 populations, ρ and u.

ABI 5. `test/wasm-topology.test.mjs` adds three overlapping disk windows with a nested level each: 300 random kicks per round, including fast cells so the cap fires, applied twice, then different flow per window and `_syncBoatOverlaps`, compared with the JS backend bit for bit (populations, macros, `forceApplies`, `capHits`), plus `setBoundaries` at several directions including one past the reduction range. Flipping the owner tie rule in `sync_pair` or miscounting caps makes it fail.

Not ported in phase 2b: `domainTrack.js` (boat placement, window moves, field windows) and its mask builders (`closeDiagonalContacts`, `buildClosedDiskMask`, `stepCurlMask`), the energy deposit (`apply_energy` routing, `depositBilinear`) and the gust kernel. They run once per tick, or per deposit sample calling back into JS objects (window routing, the `accept` / `push` callbacks), so they need their own interface rather than a kernel swap; their share of a tick is not measured here. The DMath / `Math.round` ports they need are in place for that move.

### Phase 2b-4a: per-frame mask building

In the 2b-3 profile (wasm golden race, 1500 ticks), `trackBoats` took 34.4% of the sim step, most of its JS part in the mask builders; after 2b-4a it takes 26.8%. `sim-core/src/mask.rs` now does that work in one call per window and frame (`amr_sensor_mask`):

- Boat windows (`installSensorMask`): the closed disk floor, the auto grading shell from the window's child (`childShellFloor`), the curl sample (root curl for level 1, the parent's fluid, non-rind curl for nested levels), then `stepCurlMask`: the holds, one grown layer, island seeding, one eroded layer, the cap trim (`anchorDistance` with JS's `Int16Array` stores), `closeDiagonalContacts` and `fillEnclosed`. The `allow` test (`_parentAllows`) reads the parent's mask as sim-core last classified it.
- Field windows (`installFieldMask`): the curl centroid (`fieldCentroid`), the root curl, the empty floor and the boat-mask allow test (the boat windows go in the tree buffer).
- `updateFieldHolds` over the whole root (`lat_field_holds`).

Same loops, visiting order and sort comparators as JS. JS keeps the hold arrays (`_curlAbove`, `_curlBelow`, `_trackState`), so snapshots and hashes are unchanged. They are copied in and out with each call. The new mask goes through `setMask` as before. The call is only made when every window it reads is on sim-core and classified at its current origin; otherwise the JS functions run. `childShellFloor` uses integer math (`floor(f / 2) - 1` equals `floor(coarseX(f)) - cx0` for integer `f`).

ABI 6. `test/wasm-tracking.test.mjs` runs `trackBoats` and `advance_frame` on the JS and WASM backends side by side for 70 frames, with three moving boats, vortex blobs (so nested levels, shells and field islands all occur), auto and fixed modes and resolution 0.5. After each frame it compares every window's rectangle, mask, holds, disk and cells, the root cells and the field holds. The test also checks that the sim-core path ran, that a nested level and a field island opened, and that changing the centroid offset or the shell radius test in `mask.rs` makes it fail.

Still JS after 2b-4a: the `domainTrack` orchestration (placing, sliding, replacing and freeing windows, `largestHeldCluster`), the JS half of `_classifyNodesNative` / `_rebuildInteriorCells` / `_syncStreamCells` (turning index lists into cell arrays), and the energy deposit and gust kernels.

### Phase 2b-4b: energy deposit and gust kernel

In the 2b-4a profile (wasm golden race, 1500 ticks), JS under the gust step took 7.8% of the sim step and JS under `apply_energy` 7.3% (the gust samples deposit through `apply_energy`). `sim-core/src/deposit.rs` now does this work (`lat_deposit`):

- `Boltzmann.apply_energy`: the finest window covering the sample (`_finestDomain`, `levelAt` on continuous coordinates), then `applyEnergyAt` down to the finest child, then `depositBilinear` on that level (`_canTakeForce`) or on the root (`_rootCanTake`).
- `depositBilinear`: the four bilinear corners, blocked corners giving their weight to the corners that can take it, and, when none can, the nearest-ring search (`Math.round` centre, `DMath.hypot` weights) unless the caller drops the sample (`dropIfBlocked`, gusts).
- Root kicks (`apply_force_to_cell`, `addMomentum`) are applied on the root lattice in sim-core. Fine kicks are appended, in JS order, to a list of (window, fi, fj, fx, fy) that JS pushes onto each window's `pendingInjections`. That list stays in JS, because slides and mask changes retarget it and the fine kick (2b-3) uploads it.
- `apply_energy_segment`: the level-dependent step, the bisection onto a level boundary and the midpoint samples.
- `injectEllipticalKernel`: the sample grid, the Gaussian weight (`DMath.exp`, now ported to Rust), the map clip and the deposit of each sample.

The tree goes in per call as a preorder list of (Amr pointer, lattice pointer, child count), so the fine barriers can be read. The call is only made when every window is on sim-core and classified at its current origin; otherwise the JS code runs. JS-facing signatures are unchanged.

ABI 7. `test/wasm-deposit.test.mjs` runs the JS and WASM backends side by side for 50 frames of moving boats (auto and fixed modes, resolution 0.5). Each frame it applies sail-like segments near the boats and across the map edge, point samples with and without `dropIfBlocked`, and gust kernels (default and large σ). After each deposit it compares the root populations, every window's populations and the pending fine injections in order; after each step it compares the full state as `wasm-tracking` does. It checks that the sim-core deposit ran, that fine kicks and gust samples occurred and that nested levels existed. Perturbing the redistribution scale in `deposit.rs` makes it fail. `test/wasm-dmath.test.mjs` also checks `exp`.

Still JS after 2b-4b: the `domainTrack` orchestration (placing, sliding, replacing and freeing windows, `largestHeldCluster`), the JS half of `_classifyNodesNative` / `_rebuildInteriorCells` / `_syncStreamCells` (turning index lists into cell arrays), the push of fine kicks onto `pendingInjections`, field sampling, and boats, rules and wind.

### Phase 2c: cell lists and field clusters

After 2b-4b the largest JS items in a wasm tick were the JS halves of `_classifyNodesNative` (1.4%), `_rebuildInteriorCells` (1.1%) and `_syncStreamCells` (0.5%), which turned sim-core's index lists into arrays of cell objects, plus `largestHeldCluster` (0.24%).

- **Cell lists.** On the wasm path `_classifyNodesNative` keeps `fluidCells`, `ghostCells` and `_ghostLoc`, and `_rebuildInteriorCells` keeps the root `streamCells` and `interiorCells`, as arrays that are built on first read from a copy of sim-core's index list (a Proxy over an array, `lazyCells` / `lazyGhostLoc` in src/boltzmann.js). A read builds exactly the arrays the eager loops built: the same cells in the same order, and fresh `{ fi, fj }` objects. The lists are replaced, never changed in place. The wasm kernel steps its own mask, so most of these lists are never read during a tick. `_syncStreamCells` still compares lengths, which needs no build.
- **largestHeldCluster** runs in sim-core (`lat_largest_cluster`): the same row-major scan, DFS order and tie rule, returning the cluster in JS's pop order because `clusterCentroid` sums it in that order.

ABI 8. `test/wasm-lists.test.mjs` runs the JS and WASM backends side by side for 70 frames of moving boats (auto and fixed modes, resolution 0.5). After tracking and after each step it reads every window's `fluidCells`, `ghostCells`, `streamCells` and `_ghostLoc`, and the root `streamCells` and `interiorCells`, and compares them by index, length, iteration, `slice` and spread. It also checks that the lists really are lazy, that the sim-core cluster search ran and found clusters, and that a field island opened.

Still JS: the `domainTrack` orchestration. It decides where windows go and then creates, slides, replaces and frees JS `RefinementDomain` objects, which own JS lattices, cell arrays and the boat-to-window map. Moving the decisions alone would add calls between JS and sim-core without removing JS work; the decisions themselves are a few dozen arithmetic operations per frame and do not show in the profile. Also still JS: `slideLattice` for the mask and holds of a slid window, the push of fine kicks onto `pendingInjections`, field sampling, and boats, rules and wind.

### Why the parity test is meaningful with AMR still on JS

The golden race refines (up to 8 domains, 373 layout changes). Refined domains stay on JS and couple to the root in both directions every step: they save the root's t-state boundary, read root cells for ghost injection and write the restricted flow back into the root's overlap ring. With view cells, all of that goes through the WASM-owned root state. A wrong bit in the Rust kernel therefore shows in the root field hash, then in the domains, the boats' wind and the race. I chose this over a root-only fixture because it tests the real coupling the backend must keep, on the same fixture the JS backend is pinned to.

`test/wasm-parity.test.mjs` re-simulates the whole golden race (4 boats, 1500 ticks) on `js`, `wasm` (fused kernel) and `wasm-ref`, hashes the full state (field, boats, wind, race) after **every** tick, and requires all three lists to be identical and to match the fixture's checkpoints.

### AMR parity cases

Three short cases push the refinement grid (`domainTrack`) harder than the golden race. They are replay records in `test/fixtures/amr-<name>.json` (the golden-race format, so `tick-hashes.mjs` and `ReplayStepper` run them unchanged), generated by `scripts/golden-race/amr-cases.mjs` on a small `[custom]` course with a scripted command log, and run through the same per-tick comparison as the golden race:

| case | boats | ticks | what it exercises |
| --- | --- | --- | --- |
| `start-bunch` | 5 | 190 | bunched below a start line, then tacked into each other: every pair of boat windows overlaps for the whole case, the layout changes 33 times |
| `mark-rounding` | 3 | 255 | a mark right beside the boats' paths (no start line, so the course runs at once): all three round it at different times and turn away, so windows move and turn, and one boat is charged a penalty close to the mark |
| `finish-ghost` | 3 | 210 | a one-mark course with a finish line: the first boat finishes at tick 139 and becomes a finish ghost, her window is torn down while the other two keep racing (ghosts only collide with walls, and `trackBoats` gets only the racing boats) |

The JS run re-measures what the grid did (`AmrMeter`: overlapping window pairs, layout changes, roundings, ghosts, window drops) and the test requires it to equal the fixture's `golden.coverage`, so a case cannot quietly stop exercising its point. A mismatch is reported as case, tick and part (field / boats / wind / race). Regenerate them on purpose with `npm run golden:regen -- --amr`.

The test also checks that typed-array views are re-acquired after `memory.grow` and that a 1600×800 lattice (about 215 MB) allocates: no size caps.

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

## Phase 3: boundary batching (ABI 9)

`sim-core/src/sample.rs` and the batched deposit entry points in `sim-core/src/lib.rs` eliminate per-cell and per-segment JS↔WASM crossings on the hot sampling, sail-injection, and vector-field encoder paths while keeping every result bit-identical to the JS reference:

- **Ordered velocity & wind sampling** (`sample_in_buf`, `sample_out`, `lat_sample_velocity`, `lat_sample_wind_stencil`):
  - `Boltzmann.sampleFieldVelocities(coords, out, count)` evaluates an arbitrary ordered batch of world-space `(wx, wy)` coordinates in one WASM call, walking the live AMR tree once and preserving exact JS parenthesisation and clamping. Used by `sampleFlowGrid` (`src/flow-tracers.js`).
  - `Boltzmann.sampleWindStencils(coords, radius, step, out, count)` sums the `FluidWind` 5×5 stencil in exact `(dx, dy)` order inside WASM and returns raw sums so JS applies `velScale` and `/ 25` in the exact JS order. Used by `FluidWind.getWind`, `FluidWind.getWindBatch`, and `Map.get_wind_ring` (replacing 25 or 500 JS view-cell lookups with 1 WASM call).
- **Batched sail & point injection** (`dep_batch_buf`, `lat_deposit_segments`, `lat_deposit_points`):
  - `Boltzmann.apply_energy_segments(segments)` and `Boltzmann.apply_energy_batch(samples, opts)` upload all segments/points in a dynamically grown scratch buffer and execute them in exact input order under one AMR tree parse. Used by `Sim.step` (`src/sim.js`).
  - `RefinementDomain._applyInjections` uploads `pendingInjections` once per `physics_model_step` instead of re-uploading on every fine substep (2×/4×/8× per tick).
- **Batched encoder grid sampling** (`lat_sample_grid`, `sample_flags`):
  - `Boltzmann.sampleEncoderGrid(dom, x0, y0, dx, w, h)` samples an entire root or refinement-domain interior grid in one WASM call, reading `role` and `barrier` directly in linear memory and returning flat `flags` (0 fluid, 1 barrier, 2 hidden) and `[vx, vy]` buffers. Used by `encodeVectorGrids` (`src/vector-field.js`) for server vector-field streaming and replay encoding.
- All scratch buffers (`DEP_IN`, `SAMPLE_IN`, `SAMPLE_OUT`, `SAMPLE_FLAGS`) grow dynamically with no fixed cap on boats, domains, segments, or grid size. `SIM_CORE_ABI` is bumped from 8 to 9. Covered by `test/wasm-batch.test.mjs` and `cargo test` in `sim-core/`.

## Phase 4: static client build, browser replays, browser parity & ARM

### Client static build and `sim_core.wasm` loading

- `scripts/build-sim-core.mjs` copies the exact same `sim_core.wasm` (+ `.sha256`) from `sim-core/pkg/` into `public/`.
- `npm run build` (GitHub Pages / PR previews, `dist/`) and `npm run build:app` (Coolify, `dist-app/play/`) both ship that identical `sim_core.wasm` at the Vite `BASE_URL` (`/`, `/fields/`, `/fields/pr-preview/pr-N/`, or `/play/`). `scripts/build-app.mjs` ensures `public/sim_core.wasm` is present before running Vite and verifies `dist-app/play/sim_core.wasm` exists afterward.
- `src/sim-backend-browser.js` (DOM-free, Node-API-free) selects the client backend via `?simBackend=js|wasm|wasm-fused|wasm-ref` (or build-time `VITE_SIM_BACKEND`, defaulting to `js` until Phase 5), resolves `sim_core.wasm` from `BASE_URL`, fetches it, and installs it via `setRootBackend`.
- `src/main.js` passes `simBackend` and the resolved `wasmUrl` into `WorkerHost` (`src/sim.worker.js`), `ReplayHost` (`src/replay.worker.js` / `src/replay-worker-core.js`), and main-thread `LocalHost`. `SimCore.info()` reports the active `backend`. When `simBackend=js` (default), worker `init` stays synchronous.

### Browser parity harness (Chromium, Firefox, WebKit)

```bash
npm run build:wasm
npx playwright install chromium firefox webkit   # once
npm run parity:browsers
npm run parity:browsers -- --backends wasm,wasm-ref
```

`scripts/determinism/wasm-browsers.mjs` serves `sim_core.wasm` with `Content-Type: application/wasm` over local HTTP so every browser exercises the real `fetch()` + `WebAssembly.instantiate` path, plus a real browser `Worker` running `src/replay-worker-core.js` with `simBackend: 'wasm'`. It compares every checkpoint hash (boats, wind, rules, amr, all) and `finalHash` against Node `js` and Node `wasm` on `test/fixtures/golden-race.json` (1,500 ticks, 4 boats) and `test/fixtures/replay-europe-1-mww066n9-1.json` (1,968 ticks, live race).

Measured locally (Node v24.22.3, Chromium 159.0.8154.6, Firefox 159.0, WebKit 27.2; all engines ran concurrently on the shared box):

| Engine | Fixture | Backend | Ticks | ms/tick | `finalHash` | Matches Node | Worker |
|---|---|---|---:|---:|---|---|---|
| Node v24.22.3 | golden-race | js | 1500 | 25.27 | `3d54a7548d74c797` | ref | - |
| Node v24.22.3 | golden-race | wasm | 1500 | 6.30 | `3d54a7548d74c797` | yes | - |
| Chromium 159.0.8154.6 | golden-race | wasm / wasm-ref | 1500 | 6.52 / 6.29 | `3d54a7548d74c797` | yes | OK |
| Firefox 159.0 | golden-race | wasm / wasm-ref | 1500 | 7.03 / 6.77 | `3d54a7548d74c797` | yes | OK |
| WebKit 27.2 | golden-race | wasm / wasm-ref | 1500 | 6.81 / 6.62 | `3d54a7548d74c797` | yes | OK |
| Node v24.22.3 | replay-europe-1-mww066n9-1 | js | 1968 | 7.72 | `b8f43d1a0dacaef6` | ref | - |
| Node v24.22.3 | replay-europe-1-mww066n9-1 | wasm | 1968 | 2.43 | `b8f43d1a0dacaef6` | yes | - |
| Chromium 159.0.8154.6 | replay-europe-1-mww066n9-1 | wasm / wasm-ref | 1968 | 2.34 / 2.35 | `b8f43d1a0dacaef6` | yes | OK |
| Firefox 159.0 | replay-europe-1-mww066n9-1 | wasm / wasm-ref | 1968 | 2.60 / 2.58 | `b8f43d1a0dacaef6` | yes | OK |
| WebKit 27.2 | replay-europe-1-mww066n9-1 | wasm / wasm-ref | 1968 | 2.48 / 2.38 | `b8f43d1a0dacaef6` | yes | OK |

### ARM compatibility

- `sim-core/src/*.rs` has zero `target_arch` conditionals, zero SIMD intrinsics, zero `mul_add`/FMA contraction, and no `libm` calls (all transcendentals go through `sim-core/src/dmath.rs`, the bit-exact IEEE-754 `f64` port of `src/det-math.js`). The compiled `wasm32-unknown-unknown` module uses deterministic IEEE-754 `f64` arithmetic across x86_64 and ARM64 hosts.
- The only x86_64-only build assumption found in the repository was `Dockerfile` hardcoding `x86_64-unknown-linux-gnu/rustup-init`. `Dockerfile` now selects `x86_64-unknown-linux-gnu` (`amd64`) or `aarch64-unknown-linux-gnu` (`arm64`) via `TARGETARCH` with pinned SHA-256 checksums for both.
