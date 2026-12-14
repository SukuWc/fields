// Golden full race (native sim core plan, phase 0): a deterministic recorded
// race with several boats, stored as a replay record (apps/server/replays.js
// RaceRecorder format) in test/fixtures/golden-race.json. The test
// (test/golden-race.test.mjs) re-simulates it with ReplayStepper and checks
// every stored state hash (field, boats, wind, race); the A/B bench
// (scripts/ab-bench) uses it as its pinned input.
//
// No DOM, no Node APIs here: make-fixture.mjs writes the file.
import { SimCore } from '../../src/host.js';
import { RaceRecorder } from '../../apps/server/replays.js';
import { coreOptions } from '../determinism/harness.mjs';
import { configureCore } from '../determinism/harness.mjs';
import { commandLog } from '../determinism/harness.mjs';
import { DEFAULT_SEED } from '../determinism/harness.mjs';
import { SERVER_VIEW } from '../determinism/harness.mjs';
import { TICK_DT } from '../determinism/harness.mjs';

export const GOLDEN_VERSION = 1;
export const GOLDEN_BOATS = 4;
export const GOLDEN_TICKS = 1500;
export const GOLDEN_SEED = DEFAULT_SEED;

// Refinement domains of the lattice as one string (bounds and depth,
// recursively): changes when domainTrack moves, adds or drops a domain.
export function domainSignature(bm) {
  const walk = (ds) => (ds || []).map((d) => `${d.cx0},${d.cy0},${d.cx1},${d.cy1},${d.depth}[${walk(d.domains)}]`).join(';');
  return walk(bm && bm.domains);
}

// What the race exercised, measured while stepping (also re-measured by the
// test): the most refinement domains alive at once (all levels) and how many
// ticks changed the domain layout.
export class CoverageMeter {
  constructor() { this.maxDomains = 0; this.domainChanges = 0; this.prev = null; }
  sample(core) {
    const bm = core.bm;
    let n = 0;
    const count = (ds) => { for (const d of ds || []) { n++; count(d.domains); } };
    count(bm && bm.domains);
    if (n > this.maxDomains) this.maxDomains = n;
    const sig = domainSignature(bm);
    if (this.prev !== null && sig !== this.prev) this.domainChanges++;
    this.prev = sig;
  }
  result() { return { maxDomains: this.maxDomains, domainChanges: this.domainChanges }; }
}

/**
 * Records the golden race and returns the replay record (plus a `golden`
 * block with the generator settings and coverage). The AMR parity cases
 * (amr-cases.mjs) reuse it with their own [custom] course (`custom`) and
 * tick-stamped command log (`log`, the commandLog format); onTick(t, core)
 * runs after every tick.
 */
export function recordGoldenRace({ nBoats = GOLDEN_BOATS, ticks = GOLDEN_TICKS, seed = GOLDEN_SEED, custom, log: scripted, room = 'golden', onTick } = {}) {
  const opts = coreOptions(seed, custom);
  const core = new SimCore(opts);
  const rec = new RaceRecorder({ room, core, opts, now: () => 0 });
  configureCore(core, seed, custom);
  const log = scripted || commandLog(ticks, nBoats);
  const held = new Map();
  const meter = new CoverageMeter();
  let li = 0;
  for (let t = 0; t < ticks; t++) {
    while (li < log.length && log[li].t === t) {
      const e = log[li++];
      if (e.c) core.command(e.c);
      else if (e.hold) held.set(JSON.stringify(e.hold), e.hold);
      else if (e.release) held.delete(JSON.stringify(e.release));
    }
    core.tick({ dt: TICK_DT, held: [...held.values()], present: true, view: SERVER_VIEW });
    meter.sample(core);
    if (onTick) onTick(t + 1, core);
  }
  const record = rec.finish('golden', { config: null, seed, buildVersion: 'golden' });
  if (!record) throw new Error('golden race: no player boat joined');
  if (rec.inTickCommands) throw new Error('golden race: commands issued inside a tick cannot be replayed');
  record.golden = { version: GOLDEN_VERSION, nBoats, ticks, seed, hashEvery: record.hashEvery, coverage: meter.result() };
  return record;
}
