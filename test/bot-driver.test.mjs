// Bot driver (src/bot-driver.js, M0) and course brain (src/course-bot.js, M1):
// the driver sends the same boat input commands a human sends, by boat id;
// the brain's layline / tack / gybe decisions and leg classification.
import './dom-stub.mjs';
import { BOAT_ACTIONS, BotDriver, boatById } from '../src/bot-driver.js';
import { BOAT_ACTIONS as SIM_BOAT_ACTIONS } from '../src/sim.js';
import {
  CourseBot, twaToward, legKind, shouldTackUpwind, shouldGybeDownwind, downwindAngle,
  sideWaypoint, beyondWaypoint, UPWIND_VMG_DEG, DOWNWIND_VMG_DEG, LAYLINE_MARGIN_DEG,
} from '../src/course-bot.js';
import { BEST_VMG_UPWIND_DEG, BEST_VMG_DOWNWIND_DEG } from '../src/boat-draw.js';
import { PORT, STARBOARD } from '../src/course.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failed++;
};
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// Fake boat recording the input calls.
function fakeBoat(id) {
  const calls = [];
  return {
    boatId: id, calls, autopilot_heading_target: 0, autopilot_enabled: true, twa: -50,
    input_autopilot_heading_set(a) { calls.push(['headingSet', a]); this.autopilot_heading_target = a; },
    input_autopilot_tack_toggle() { calls.push(['tack']); },
    input_penalty_turn_cw() { calls.push(['penalty', 'cw']); },
    input_penalty_turn_ccw() { calls.push(['penalty', 'ccw']); },
    input_autopilot_enabled_toggle() { calls.push(['autopilot']); },
  };
}

// --- driver ---
check('sim.js re-exports the same BOAT_ACTIONS', SIM_BOAT_ACTIONS === BOAT_ACTIONS);
{
  const a = fakeBoat('s1'), b = fakeBoat('b2');
  const sim = { players: [a, b] };
  check('boatById finds by id', boatById(sim.players, 'b2') === b);
  check('boatById unknown → null', boatById(sim.players, 'x') === null && boatById(sim.players, null) === null);
  const d = new BotDriver(sim, 'b2');
  check('driver.boat() by id', d.boat() === b);
  check('setTwa(50) → headingSet aht −50 on its boat', d.setTwa(50) && b.calls.at(-1)[0] === 'headingSet' && near(b.calls.at(-1)[1], -50) && a.calls.length === 0);
  check('refuses a command for another boat id', d.apply({ type: 'headingSet', boatId: 's1', aht: 10 }) === false && a.calls.length === 0);
  check('ignores an index ({ boat: 0 }): still drives its own boat', d.apply({ type: 'tack', boat: 0 }) === true && b.calls.at(-1)[0] === 'tack' && a.calls.length === 0);
  check('unknown command type refused', d.apply({ type: 'fly' }) === false);
  sim.players = [a];
  check('removed boat: command not applied', d.setTwa(40) === false);
  sim.players = [a, b];
  const nb = fakeBoat('b2');
  sim.players = [a, nb];
  check('respawned under same id: looked up again', d.boat() === nb);
}

// --- angles ---
{
  // Wind from +Y (90°). Upwind = +Y.
  check('twaToward: dead upwind → 0', near(twaToward({ x: 0, y: 0 }, { x: 0, y: 10 }, 90), 0, 1e-9));
  check('twaToward: dead downwind → ±180', near(Math.abs(twaToward({ x: 0, y: 0 }, { x: 0, y: -10 }, 90)), 180, 1e-9));
  const east = twaToward({ x: 0, y: 0 }, { x: 10, y: 10 }, 90);
  check('twaToward: upwind-east → +45 (port side)', near(east, 45, 1e-9), east.toFixed(2));
  const west = twaToward({ x: 0, y: 0 }, { x: -10, y: 10 }, 90);
  check('twaToward: upwind-west → −45 (starboard side)', near(west, -45, 1e-9), west.toFixed(2));
  check('downwindAngle: dead downwind → 0', near(downwindAngle(180), 0) && near(downwindAngle(-180), 0));
}

// --- leg classification, consistent with the ladder-line BEST_VMG constants ---
check('UPWIND_VMG = BEST_VMG_UPWIND_DEG (50)', UPWIND_VMG_DEG === BEST_VMG_UPWIND_DEG && UPWIND_VMG_DEG === 50);
check('DOWNWIND_VMG = BEST_VMG_DOWNWIND_DEG (160)', DOWNWIND_VMG_DEG === BEST_VMG_DOWNWIND_DEG && DOWNWIND_VMG_DEG === 160);
check('legKind 0 → upwind', legKind(0) === 'upwind');
check('legKind ±(50 + margin − ε) → upwind', legKind(52.9) === 'upwind' && legKind(-52.9) === 'upwind');
check('legKind 90 → reach', legKind(90) === 'reach' && legKind(-90) === 'reach');
check('legKind 170 → downwind', legKind(170) === 'downwind' && legKind(-170) === 'downwind');

// --- upwind layline tack ---
{
  const m = LAYLINE_MARGIN_DEG;
  // Port tack (s +1): starboard layline is where the mark bears 50° on the
  // starboard side of the wind (beta −50).
  check('port tack, mark dead upwind: no tack', !shouldTackUpwind(1, 0));
  check('port tack, mark 50° to starboard (on the layline): no tack yet (margin)', !shouldTackUpwind(1, -50));
  check(`port tack, mark ${50 + m}° to starboard (past layline): tack`, shouldTackUpwind(1, -(50 + m)));
  check('port tack, mark to port: no tack', !shouldTackUpwind(1, 70));
  // Starboard tack mirror.
  check('starboard tack, mark 50° to port (on the layline): no tack yet', !shouldTackUpwind(-1, 50));
  check('starboard tack, past port layline: tack', shouldTackUpwind(-1, 50 + m));
  check('starboard tack, mark to starboard: no tack', !shouldTackUpwind(-1, -70));
}

// --- downwind layline gybe ---
{
  const m = LAYLINE_MARGIN_DEG;
  const betaFromGamma = (g) => { let b = g + 180; if (b > 180) b -= 360; return b; };
  check('starboard gybe (s −1), aim dead downwind: no gybe', !shouldGybeDownwind(-1, 180));
  // gamma: + = aim west of the downwind axis, − = east.
  check('starboard gybe, aim 10° east of downwind (inside the laylines): no gybe', !shouldGybeDownwind(-1, betaFromGamma(-10)));
  check(`starboard gybe, aim ${20 - m}° east of downwind (past her layline): gybe`, shouldGybeDownwind(-1, betaFromGamma(-(20 - m))));
  check('port gybe (s +1), aim 10° west of downwind (inside the laylines): no gybe', !shouldGybeDownwind(1, betaFromGamma(10)));
  check('port gybe, aim past her (west) layline: gybe', shouldGybeDownwind(1, betaFromGamma(20 - m)));
}

// --- rounding waypoints: port rounding passes the mark on the right of the incoming leg ---
{
  const tgt = { kind: 'mark', at: { x: 0, y: 55 }, prev: { x: 0, y: -55 }, side: PORT, midDeg: 90 };
  const w = sideWaypoint(tgt);
  check('port rounding, incoming from south: side waypoint east of the mark', w.x > 0 && near(w.y, 55), JSON.stringify(w));
  const s = sideWaypoint({ ...tgt, side: STARBOARD });
  check('starboard rounding: side waypoint west of the mark', s.x < 0, JSON.stringify(s));
  const b = beyondWaypoint(tgt);
  check('beyond waypoint on the midpoint ray (north of the windward mark)', near(b.x, 0) && b.y > 55, JSON.stringify(b));
}

// --- CourseBot user takeover ---
{
  const b = fakeBoat('s1');
  const sim = { players: [b] };
  const bot = new CourseBot(b, { sim });
  bot.set(50);
  check('set(50) sends headingSet −50 and remembers it', near(b.autopilot_heading_target, -50) && !bot.checkUser());
  b.autopilot_heading_target = -30;
  check('target changed by hand → bot stops', bot.checkUser() === true && bot.stopped);
}

process.exitCode = failed ? 1 : 0;
