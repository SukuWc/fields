# Golden race and A/B sim benchmark

Phase 0 of the native sim core plan: a pinned full race that every sim backend must reproduce bit for bit, and a benchmark that compares two refs or backends on it.

## Golden race fixture

`test/fixtures/golden-race.json` is a replay record (the same format the server writes, see [replay-determinism.md](replay-determinism.md)) of a scripted race:

- 4 boats, 1500 ticks (50 s at 30 Hz), seed 424242, on the determinism harness room (custom course, gusts, wind schedule) from `scripts/determinism/harness.mjs`
- inputs are the harness `commandLog`, all deterministic: boats spawned at tick 1, then helm, tacks, heading targets, autopilot on/off, a penalty turn and depower
- a state hash (field / boats / wind / race) every 30 ticks, plus the final hash
- a `golden` block with the version, seed and coverage: the most AMR domains seen at once and the number of ticks where the domain layout changed (domainTrack), so the test also proves refinement tracking was exercised

`test/golden-race.test.mjs` re-simulates it with `ReplayStepper` and fails on the first hash mismatch, naming the tick and the parts that differ. It runs in `npm test` (about 35 s).

A sim change that is meant to change results (physics, AMR, rules) breaks the test on purpose. Regenerate the fixture deliberately and commit it with the change:

```sh
npm run golden:regen                     # 4 boats, 1500 ticks
npm run golden:regen -- --boats 4 --ticks 1500 --out test/fixtures/golden-race.json
npm run golden:regen -- --amr            # the three short AMR parity cases (test/fixtures/amr-*.json, see sim-core.md)
```

## A/B benchmark

```sh
npm run bench:ab -- --ref main --ref my-branch         # compare two refs
npm run bench:ab -- --ref main --ref main              # A/A check: expect no significant difference
npm run bench:ab -- --ref main --backend js --backend wasm   # later, once a second backend exists
```

How it works:

- Each variant is a ref × backend. A ref is checked out with `git worktree add --detach` in the OS temp dir (removed afterwards unless `--keep-worktrees`). The worktree reuses this checkout's `node_modules` when `package-lock.json` is the same, otherwise it runs `npm ci`.
- The backend is passed to the sim as `SIM_BACKEND`. Only `js` exists now; the harness refuses unknown backends.
- Every run is a fresh Node process that re-simulates the golden fixture from the invoking checkout (the same pinned inputs for every ref) with that ref's sim code. The first `--warmup` ticks (default 300) are not timed.
- Runs are interleaved in a rotated order each rep (A B, B A, ...) so machine drift hits every variant.
- **Hash gate:** all runs of all variants must produce identical state hashes. Otherwise no timings are printed and the exit code is 2. The output also says whether the hashes match the fixture.
- The harness refuses to start when the 1-minute load average is above `--max-load` (default 1.5). `--pin <cpu>` runs children under `taskset`.

Statistics, on the per-run mean ms per tick (one sample per process):

- median, IQR and p95 per variant, plus the per-tick p95 and CPU ms per tick
- speedup = median(A) / median(B), > 1 means B is faster
- 95% bootstrap CI of the speedup (5000 resamples, fixed seed, so reruns on the same data agree)
- two-sided Mann-Whitney U (normal approximation, tie-corrected)
- verdict: significant only if the CI excludes 1, p < `--alpha` (0.05) and the change is at least `--min-change` (3%)

The table goes to stdout, the full JSON (every run, every hash) to `ab-bench-results/` (gitignored) or `--out`.

Options: `--ref` (repeat), `--backend` (repeat, default js), `--reps` (10), `--warmup` (300), `--ticks` (stop early, default the whole fixture), `--fixture`, `--pin`, `--out`, `--max-load`, `--alpha`, `--min-change`, `--keep-worktrees`.

Use a quiet machine; CI runners are too noisy for timing gates, so CI only runs the fixture test, not the benchmark.
