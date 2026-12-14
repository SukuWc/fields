// AMR parity cases: short fixed-seed races that exercise the refinement grid
// (domainTrack) harder than the golden race does, for the WASM parity test
// (test/wasm-parity.test.mjs). Each case is a replay record in
// test/fixtures/amr-<name>.json (the golden-race format, so tick-hashes.mjs
// and ReplayStepper run it unchanged); `npm run golden:regen -- --amr`
// rewrites them (make-fixture.mjs).
//
// A case is a [custom] course, a boat count and a tick-stamped command log
// (the harness commandLog format). With no [custom.start] a course starts at
// once and boats spawn in rings around the map centre, 9 m apart, so a few
// hundred ticks are enough for a start, a mark rounding or a finish.
//
// No DOM, no Node APIs.
import { recordGoldenRace } from './golden.mjs';
import { CoverageMeter } from './golden.mjs';
import { GOLDEN_SEED } from './golden.mjs';
import { isGhost } from '../../src/finish-ghost.js';

/** Case list: filled in below. */
export const AMR_CASES = [];

const boxesOverlap = (a, b) => a.cx0 < b.cx1 && b.cx0 < a.cx1 && a.cy0 < b.cy1 && b.cy0 < a.cy1;

/**
 * What a case exercised, measured while stepping (also re-measured by the
 * parity test): CoverageMeter's counts plus
 *   overlapTicks   ticks where two boat windows share root cells
 *   maxOverlaps    most overlapping window pairs at once
 *   boatWindowDrops ticks where a boat window disappeared while others stayed
 *   roundings      mark / gate roundings done by all boats (course progress)
 *   ghosts         most ghosts (finish or penalty) at once; firstGhost the tick
 *   finished       boats with a finish
 */
export class AmrMeter extends CoverageMeter {
  constructor() {
    super();
    this.t = 0;
    this.overlapTicks = 0;
    this.maxOverlaps = 0;
    this.boatWindowDrops = 0;
    this.roundings = 0;
    this.ghosts = 0;
    this.firstGhost = 0;
    this.finished = 0;
    this.prevWindows = null;
  }
  sample(core) {
    super.sample(core);
    this.t++;
    const sim = core.sim;
    const wins = [];
    for (const b of sim.players) if (!isGhost(b) && b._amrDomain && core.bm.domains.includes(b._amrDomain)) wins.push(b._amrDomain);
    let pairs = 0;
    for (let i = 0; i < wins.length; i++) for (let j = i + 1; j < wins.length; j++) if (boxesOverlap(wins[i], wins[j])) pairs++;
    if (pairs) this.overlapTicks++;
    if (pairs > this.maxOverlaps) this.maxOverlaps = pairs;
    if (this.prevWindows !== null && wins.length < this.prevWindows && wins.length > 0) this.boatWindowDrops++;
    this.prevWindows = wins.length;
    const course = sim.course;
    let rounds = 0;
    if (course) for (const b of sim.players) rounds += Math.max(0, course.progressFor(b).target);
    this.roundings = rounds;
    const g = sim.players.filter(isGhost).length;
    if (g > this.ghosts) this.ghosts = g;
    if (g && !this.firstGhost) this.firstGhost = this.t;
    this.finished = sim.raceResults ? sim.raceResults.entries.length : 0;
  }
  result() {
    const { maxDomains, domainChanges } = super.result();
    const { overlapTicks, maxOverlaps, boatWindowDrops, roundings, ghosts, firstGhost, finished } = this;
    return { maxDomains, domainChanges, overlapTicks, maxOverlaps, boatWindowDrops, roundings, ghosts, firstGhost, finished };
  }
}

/** Records one case: its replay record (golden block: settings + coverage). */
export function recordAmrCase(c, { onTick } = {}) {
  const meter = new AmrMeter();
  const record = recordGoldenRace({
    nBoats: c.nBoats, ticks: c.ticks, seed: c.seed ?? GOLDEN_SEED, custom: c.custom, log: c.log, room: 'amr-' + c.name,
    onTick: (t, core) => { meter.sample(core); if (onTick) onTick(t, core); },
  });
  record.golden.case = c.name;
  record.golden.coverage = meter.result();
  return record;
}

// Tick-stamped command log (harness commandLog format): boats b1..bN spawn
// at tick 1; `steps` is [{ t, c } | { t, hold } | { t, release }].
function caseLog(nBoats, steps) {
  const log = [];
  for (let i = 0; i < nBoats; i++) log.push({ t: 1, c: { type: 'spawnBoat', name: 'R' + (i + 1) } });
  return [...log, ...steps]
    .map((e, i) => ({ ...e, i }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map(({ i, ...e }) => e);
}
const helm = (boatId, dir, t0, t1) => [{ t: t0, hold: { type: 'helm', boatId, dir } }, { t: t1, release: { type: 'helm', boatId, dir } }];

AMR_CASES.push({
  name: 'start-bunch', nBoats: 5, ticks: 190,
  custom: {
    title: 'Start bunch',
    marks: { rc: [14, -20], pin: [-14, -20], w: [0, 40], l: [0, -10] },
    start: { committee: 'rc', pin: 'pin', timings: { warning: 3, prep: 2, one_minute: 1 }, lead_s: 0 },
    course: { laps: 1, legs: [{ mark: 'w', round: 'port' }, { mark: 'l', round: 'port' }] },
    boundary: { inset_m: 8, zone_m: 6, y_min_m: -90, y_max_m: 90 },
  },
  log: caseLog(5, [
    { t: 40, c: { type: 'tack', boatId: 'b5' } },
    { t: 55, c: { type: 'tack', boatId: 'b4' } },
  ]),
});

const aht = (boatId, t, deg) => ({ t, c: { type: 'headingSet', boatId, aht: deg } });

AMR_CASES.push({
  name: 'mark-rounding', nBoats: 3, ticks: 255,
  custom: {
    title: 'Close mark rounding',
    marks: { a: [-1, -10.5], b: [-1, -42] },
    course: { laps: 1, legs: [{ mark: 'a', round: 'port' }, { mark: 'b', round: 'port' }] },
    boundary: { inset_m: 8, zone_m: 6, y_min_m: -90, y_max_m: 90 },
  },
  log: caseLog(3, [
    aht('b1', 2, 90), aht('b2', 2, 90), aht('b3', 2, 60),
    aht('b1', 70, 170), aht('b2', 220, 150), aht('b3', 205, 150),
  ]),
});

AMR_CASES.push({
  name: 'finish-ghost', nBoats: 3, ticks: 210,
  custom: {
    title: 'Finish ghost',
    marks: { a: [-5, -8], fc: [-11, 8], fp: [-11, -14] },
    course: { laps: 1, legs: [{ mark: 'a', round: 'port' }] },
    finish: { committee: 'fc', pin: 'fp' },
    boundary: { inset_m: 8, zone_m: 6, y_min_m: -90, y_max_m: 90 },
  },
  log: caseLog(3, [
    aht('b1', 2, 90), aht('b2', 2, 90), aht('b3', 2, 60),
  ]),
});
