// Headless check for the computer player on a course (scenario 26,
// src/bot-driver.js + src/course-bot.js): one bot boat sails to the windward
// mark, rounds it to port, runs downwind and finishes, with no mark touches,
// wall contacts or penalties; afterwards it parks (head to wind) without
// reaching a wall. Runs in dev mode (uniform wind), which the scenario is
// tuned for, and, unless BOT_COURSE_DEV_ONLY=1, also with the fluid wind.
// Run: node --import ./test/register.mjs scripts/bot-course-check.mjs

import './../test/dom-stub.mjs';
import { SimCore } from '../src/host.js';
import { getMarkTouches } from '../src/mark-touch.js';
import { getIncidents, pendingPenaltyCount } from '../src/rules.js';

const SCENARIO = 26;
const DT = 1 / 30;
const TICK_BUDGET = 30 * 180;       // finish within 180 s of sim time
const AFTER_FINISH_S = 40;          // keep watching the parked boat this long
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
  const b = sim.players[0];
  const W = sim.map.width / 2 - 2, H = sim.map.height / 2 - 2;
  let minWall = Infinity, wallTicks = 0, finishedAt = null, rounded = false;
  for (let i = 0; i < TICK_BUDGET + AFTER_FINISH_S / DT; i++) {
    core.tick({ dt: DT, held: [], present: false });
    const t = i * DT;
    let touching = false;
    for (let e = b.physics_model.getContactList(); e; e = e.next) {
      const isMark = sim.marks.some((m) => m.physics_model === e.other);
      if (e.contact.isTouching() && !isMark) touching = true;
    }
    if (touching) wallTicks++;
    minWall = Math.min(minWall, W - Math.abs(b.x), H - Math.abs(b.y));
    if (sim.course.progressFor(b).target >= 1) rounded = true;
    if (sim.raceResults.isFinished(b) && finishedAt === null) finishedAt = t;
    if (finishedAt !== null && t > finishedAt + AFTER_FINISH_S) break;
    if (finishedAt === null && i >= TICK_BUDGET) break;
  }
  const bot = sim.raceBots[0];
  check(rounded, `${label}: windward mark rounded`);
  check(finishedAt !== null, `${label}: finished${finishedAt !== null ? ` at ${finishedAt.toFixed(1)} s` : ` within ${TICK_BUDGET} ticks`}`);
  check(getMarkTouches().length === 0, `${label}: no mark touches (${getMarkTouches().length})`);
  check(wallTicks === 0, `${label}: no wall contacts (${wallTicks} ticks)`);
  check(minWall >= MIN_WALL_CLEARANCE_M, `${label}: boat centre stays ≥ ${MIN_WALL_CLEARANCE_M} m from the walls (min ${minWall.toFixed(1)} m)`);
  check(getIncidents().length === 0, `${label}: no incidents (${getIncidents().length})`);
  check(pendingPenaltyCount(b) === 0, `${label}: no pending penalties (${pendingPenaltyCount(b)})`);
  check(bot.leg === 'finished', `${label}: parked after finishing (leg ${bot.leg})`);
  check(Math.abs(b.autopilot_heading_target) < 0.5, `${label}: parked head to wind (aht ${b.autopilot_heading_target.toFixed(1)})`);
  console.log(`${label}: tacks ${bot.tacks}, gybes ${bot.gybes}`);
}

run(true);
if (process.env.BOT_COURSE_DEV_ONLY !== '1') run(false);
process.exit(failed ? 1 : 0);
