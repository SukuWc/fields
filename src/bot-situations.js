// Isolated rules situations for the computer players (M4 follow-up).
// Scenarios 29+ pre-position two rules-aware CourseBots on the beat to the
// windward mark (no start sequence, boats already racing, spectator only) so
// that exactly one situation comes up. Each bot still decides on its own, from
// its own state and what it sees of the other boat; the layouts only choose
// where the boats start. DOM-free, deterministic (DMath only).
//
// Upwind port / starboard crossings (Rule 10). The crossing point X is where
// the two close-hauled tracks meet; `lead` is how many seconds the port boat
// reaches X before the starboard boat does (negative: after it). Which give-way
// action is best depends on it:
//   cross: port is so far ahead she clears the starboard boat's bow anyway
//   tack:  port is just ahead of the crossing: she tacks onto starboard on
//          the starboard boat's lee bow (safe: not into her path, Rule 13)
//   duck:  level, or behind: bear away and pass astern of the starboard boat
import { DMath } from './det-math.js';
import { Boat } from './boat.js';
import { Mark, markMassForBoat } from './mark.js';
import { FinishLine, RaceResults } from './finish.js';
import { Course } from './course.js';
import { headingForTwa, CourseBot, BOT_COURSE_LAYOUT, UPWIND_VMG_DEG } from './course-bot.js';

// Close-hauled speed the boats are started with (m/s, dev wind): they are
// already racing, not accelerating from rest.
export const SITUATION_SPEED_MPS = 2.7;

// Situation layouts. cross: { x, y } crossing point, lead: see above,
// stbdSec: seconds the starboard boat sails before reaching X, expect:
// the best give-way choice, ids: [port id slot, starboard id slot] (the
// boat order, so the check can show the result does not depend on it).
export const SITUATIONS = [
  { index: 29, key: 'ahead', title: 'Port well ahead of the crossing', expect: 'cross', lead: 8, cross: { x: -4, y: -4 }, stbdSec: 16,
    note: 'The port-tack boat reaches the crossing point 8 s before the starboard boat: she crosses clear ahead, nobody has to change course.' },
  { index: 30, key: 'lee-bow', title: 'Port just short of the crossing', expect: 'tack', lead: 3, cross: { x: -4, y: -4 }, stbdSec: 14,
    note: 'The port-tack boat is 3 s from the starboard boat\'s track: ducking would cost distance, crossing is too close. Best: tack onto starboard on the starboard boat\'s lee bow, early enough not to tack into her path (Rule 13).' },
  { index: 31, key: 'level', title: 'Port level with starboard at the crossing', expect: 'tack', lead: 0, cross: { x: -4, y: -4 }, stbdSec: 14,
    note: 'Both boats reach the crossing point together: the port-tack boat must keep clear. Her path astern round the starboard boat\'s zone is about 50 m longer than the path after tacking now, so she tacks (was: duck astern before the path-based choice); the starboard boat holds her course.' },
  { index: 32, key: 'behind', title: 'Port clearly behind the crossing', expect: 'tack', lead: -6, cross: { x: -4, y: -4 }, stbdSec: 12,
    note: 'The starboard boat passes the crossing 6 s before the port boat arrives. Path-based choice: the path astern round her zone is longer than the path after tacking now (Rule 13 safe), so the port boat tacks (was: duck astern).' },
  { index: 33, key: 'layline', title: 'Port near the starboard layline to the windward mark', expect: 'tack', lead: 2, layline: 22, stbdSec: 9,
    note: 'The crossing is on the starboard boat\'s layline to the windward mark. Tacking onto starboard just ahead of her fetches the mark; ducking astern would put the port boat below the layline and cost her an extra tack.' },
  { index: 34, key: 'level-swapped', title: 'Level crossing, boats in the other order', expect: 'tack', lead: 0, cross: { x: 14, y: -10 }, stbdSec: 14, swap: true,
    note: 'As scenario 31, further to the right and with the two boats in the other slots (boat order and position must not change who keeps clear or how).' },
  { index: 35, key: 'lee-bow-swapped', title: 'Just short of the crossing, boats in the other order', expect: 'tack', lead: 3, cross: { x: 14, y: -10 }, stbdSec: 14, swap: true,
    note: 'As scenario 30, further to the right and with the two boats in the other slots.' },
];

export function situationByIndex(i) {
  return SITUATIONS.find((s) => s.index === i) || null;
}

const PORT_TWA = UPWIND_VMG_DEG;
const STBD_TWA = -UPWIND_VMG_DEG;

// Where the two boats start: X (the crossing) back along each close-hauled
// track by the time each needs to reach it (starboard: stbdSec; port:
// stbdSec − lead).
export function situationBoats(map, S, speed = SITUATION_SPEED_MPS, windFromDeg = map.wind_direction ?? 90) {
  const hp = headingForTwa(PORT_TWA, windFromDeg);
  const hs = headingForTwa(STBD_TWA, windFromDeg);
  const W = BOT_COURSE_LAYOUT.windward;
  let X = S.cross;
  if (!X) {
    // On the starboard layline: the starboard track reaches the mark's
    // layline point S.layline m (along the track) below the mark.
    X = { x: W.x - DMath.sin(hs) * S.layline, y: W.y + DMath.cos(hs) * S.layline };
  }
  const back = (h, t) => ({ x: X.x - DMath.sin(h) * speed * t, y: X.y + DMath.cos(h) * speed * t });
  const sp = back(hs, S.stbdSec);
  const pp = back(hp, S.stbdSec - S.lead);
  return {
    X,
    port: { ...pp, twa: PORT_TWA, h: hp },
    stbd: { ...sp, twa: STBD_TWA, h: hs },
  };
}

// Build one situation on a Sim: boats, windward mark, finish line, course
// (no start sequence) and one CourseBot per boat. Returns
// { boats, marks, course, results, bots, port, stbd } (port / stbd: the boats
// by role).
export function setupBotSituation(sim, S) {
  const map = sim.map;
  const L = BOT_COURSE_LAYOUT;
  const g = situationBoats(map, S);
  const mk = (p) => {
    const b = new Boat(map, p.x, p.y, p.h);
    b.physics_model.setLinearVelocity({ x: DMath.sin(p.h) * SITUATION_SPEED_MPS, y: -DMath.cos(p.h) * SITUATION_SPEED_MPS });
    return b;
  };
  const port = mk(g.port), stbd = mk(g.stbd);
  const boats = S.swap ? [stbd, port] : [port, stbd];
  const mass = markMassForBoat(boats[0].physics_model);
  const windward = new Mark(map, L.windward.x, L.windward.y, { mass });
  const fp = new Mark(map, L.finishPin.x, L.finishPin.y, { mass });
  const fb = new Mark(map, L.finishBoat.x, L.finishBoat.y, { mass });
  const finish = new FinishLine(fb, fp, L.windward);
  const course = new Course([windward], { start: L.start, laps: 1, finish });
  const results = new RaceResults(course);
  const bots = boats.map((b) => new CourseBot(b, { sim }));
  return { boats, marks: [windward, fp, fb], course, results, bots, port, stbd, X: g.X };
}
