// Headless check for the computer player with a start sequence (scenario 27,
// src/bot-driver.js + src/course-bot.js): one bot holds below the start line
// before the gun, times its approach, is never OCS, crosses the line shortly
// after the gun, then sails the course (rounds the windward mark, finishes),
// with no mark touches, wall contacts or penalties.
// Runs in dev mode (uniform wind), which the start timing is tuned for, and,
// unless BOT_START_DEV_ONLY=1, also with the fluid wind.
// Run: node --import ./test/register.mjs scripts/bot-start-check.mjs

import './../test/dom-stub.mjs';
import { SimCore } from '../src/host.js';
import { getMarkTouches } from '../src/mark-touch.js';
import { getIncidents, pendingPenaltyCount } from '../src/rules.js';
import { boatStartGeometry } from '../src/start.js';

const SCENARIO = 27;
const DT = 1 / 30;
const TICK_BUDGET = 30 * 300;       // finish within 300 s of race clock
const MAX_START_AFTER_GUN_S = 5;     // valid start no later than this after the gun
const MIN_WALL_CLEARANCE_M = 3;     // boat centre to the wall line

let failed = 0;
function check(cond, message) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${message}`);
  if (!cond) failed++;
}

function run(dev) {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: dev });
  core.command({ type: 'restart', scenario: SCENARIO });
  core.tick({ dt: DT, held: [], present: false });   // scenario frames build the scene
  const sim = core.sim;
  const label = dev ? 'dev (uniform wind)' : 'fluid wind';
  check(sim.players.length === 1, `${label}: scenario ${SCENARIO} has one boat`);
  check(sim.raceBots.length === 1 && sim.raceBots[0].constructor.name === 'CourseBot', `${label}: one CourseBot drives it`);
  const seq = sim.startSequence;
  check(!!seq, `${label}: start sequence enabled`);
  if (!seq) return;
  const line = seq.line;
  const b = sim.players[0];
  const W = sim.map.width / 2 - 2, H = sim.map.height / 2 - 2;
  let minWall = Infinity, wallTicks = 0, ocsTicks = 0, startedAt = null, finishedAt = null, rounded = false;
  let minPreGunBow = Infinity, heldBelow = true, sawHold = false, sawApproach = false;
  for (let i = 0; i < TICK_BUDGET; i++) {
    core.tick({ dt: DT, held: [], present: false });
    const bot = sim.raceBots[0];
    const clock = seq.clock;
    let touching = false;
    for (let e = b.physics_model.getContactList(); e; e = e.next) {
      const isMark = sim.marks.some((m) => m.physics_model === e.other);
      if (e.contact.isTouching() && !isMark) touching = true;
    }
    if (touching) wallTicks++;
    minWall = Math.min(minWall, W - Math.abs(b.x), H - Math.abs(b.y));
    if (seq.statusOf(b) === 'ocs') ocsTicks++;
    if (clock < 0) {
      const { bow } = boatStartGeometry(b);
      minPreGunBow = Math.min(minPreGunBow, -line.side(bow));
      if (bot.startPhase === 'hold') sawHold = true;
    }
    if (bot.startPhase === 'approach') sawApproach = true;
    if (seq.hasStarted(b) && startedAt === null) startedAt = seq.stateFor(b).startTime;
    if (sim.course.progressFor(b).target >= 1) rounded = true;
    if (sim.raceResults.isFinished(b) && finishedAt === null) finishedAt = clock;
    if (finishedAt !== null && clock > finishedAt + 3) break;
  }
  heldBelow = minPreGunBow > 0;
  check(sawHold, `${label}: bot held below the line before the gun`);
  check(sawApproach, `${label}: bot made a timed approach`);
  check(heldBelow, `${label}: bow stayed on the pre-start side before the gun (min ${minPreGunBow.toFixed(2)} m)`);
  check(ocsTicks === 0, `${label}: never OCS (${ocsTicks} ticks)`);
  check(startedAt !== null && startedAt >= 0 && startedAt <= MAX_START_AFTER_GUN_S,
    `${label}: valid start within ${MAX_START_AFTER_GUN_S} s after the gun${startedAt !== null ? ` (at +${startedAt.toFixed(2)} s)` : ''}`);
  check(rounded, `${label}: windward mark rounded`);
  check(finishedAt !== null, `${label}: finished${finishedAt !== null ? ` at ${finishedAt.toFixed(1)} s` : ` within ${TICK_BUDGET} ticks`}`);
  check(getMarkTouches().length === 0, `${label}: no mark touches (${getMarkTouches().length})`);
  check(wallTicks === 0, `${label}: no wall contacts (${wallTicks} ticks)`);
  check(minWall >= MIN_WALL_CLEARANCE_M, `${label}: boat centre stays ≥ ${MIN_WALL_CLEARANCE_M} m from the walls (min ${minWall.toFixed(1)} m)`);
  check(getIncidents().length === 0, `${label}: no incidents (${getIncidents().length})`);
  check(pendingPenaltyCount(b) === 0, `${label}: no pending penalties (${pendingPenaltyCount(b)})`);
}

run(true);
if (process.env.BOT_START_DEV_ONLY !== '1') run(false);
process.exit(failed ? 1 : 0);
