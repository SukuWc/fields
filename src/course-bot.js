// Course-following computer player (M1): sails the course by itself, from
// the next mark / gate to the finish, through the BotDriver (bot-driver.js),
// i.e. with the same headingSet command a human's autopilot drag handle sends.
//
// DOM-free and deterministic: reads the Sim (course progress, results, wind)
// and decides once per Sim.step; DMath only, no randomness, no clock of its
// own. Its decisions are a pure function of the sim state plus the bot's own
// tack (read back from the autopilot target), so a replay re-creates them.
//
// Decision each step, for the boat's next course target T (the first
// unrounded mark / gate from Course.progressFor(boat).target, or the finish
// line middle once the course is complete):
//   beta = signed TWA of the direction boat → aim point (+ = the aim is on
//          the port side of the wind axis, so a port-tack boat heads toward it)
//   |beta| < UPWIND_VMG + margin     upwind leg: beat
//   |beta| > DOWNWIND_VMG − margin   downwind leg: run
//   otherwise                        reaching leg: steer straight at the aim,
//                                    unless that is on the other tack / gybe:
//                                    then tack / gybe onto it first
// Beat: close-hauled at UPWIND_VMG on the current tack. Tack when the boat
// reaches the layline on her side (s·beta ≤ −(50° + margin)), when she is
// about to run into a side wall, or, near the top wall, when the target is
// abeam or behind on the wind axis.
// Run: best-VMG downwind angle DOWNWIND_VMG on the current gybe. Gybe when
// she reaches the downwind layline on her side (the aim is 20° − margin or
// more off dead downwind on the other side, shouldGybeDownwind) or near a
// side wall.
// Rounding a mark to port / starboard: the aim point is offset ROUND_OFFSET_M
// to the side of the mark that leaves it on the required side, so the boat
// passes it on that side inside the 12 m rounding zone. A gate is aimed at
// its middle.
// Line targets (bot-path.js lineTarget): a windward mark is approached as a
// line 2..7 m upwind of it, a gate as its line (a turning-back gate: the
// 3..7 m stretch in from the mark she rounds) and the finish as its line,
// inset 3 m from each end. She aims at the line's middle, but a beat or run
// already crossing the line (from the right side) holds her tack / gybe; the
// course logic (progress, results) still decides what counts as rounded,
// passed or finished.
// Finished (RaceResults): park head to wind (autopilot target 0), drifting
// slowly past the finish.
// The user taking the helm (autopilot off, a penalty circle, or the target
// changed by hand) stops the bot for that boat, as in race-bot.js.

import { DMath } from './det-math.js';
import { trueWindAngleDeg } from './rules.js';
import { Course, Gate, PORT } from './course.js';
import { Boat } from './boat.js';
import { Mark, markMassForBoat } from './mark.js';
import { FinishLine, RaceResults } from './finish.js';
import { boatTrueWind } from './wind.js';
import { BEST_VMG_UPWIND_DEG, BEST_VMG_DOWNWIND_DEG } from './boat-draw.js';
import { BotDriver } from './bot-driver.js';
import { boatStartGeometry, StartLine, StartSequence, COMPRESSED_START_TIMINGS } from './start.js';
import { pendingPenaltyCount, boatClearance, isMarkRoomEntitled, RULE18_ZONE_M } from './rules.js';
import { racingBoats } from './finish-ghost.js';
import { boatVelocity, snapshot, keepClearThreat, avoidAction, wouldTackInto, crossingLead, markRoomOffset, sternPoint, twaToward as twaTowardPt, noGoZones, zoneHit, maxZoneDanger, threatDanger, DANGER_BOUNDARY, LUFF_TWA_DEG, ZONE_LOOK_S, SLOW_WITHIN_S, AVOID_SAFE_M, AVOID_HORIZON_S, DUCK_MAX_TWA_DEG, headUpClear, crossAheadSafe, HEAD_UP_TWAS_DEG, HEAD_UP_ENTER_EXTRA_M } from './bot-rules.js';
import { Boundary } from './boundary.js';
import { BOAT_LENGTH_M } from './rules.js';
import { planPath, PATH_TACK_HYST_M, PATH_TACK_HYST0_M, PATH_TACK_COST_M, windwardLineTarget, lineCrossing, lineSide, legCrossesLine, lineGuardCrossing, LINE_HITCH_M, closeHauledDir, pathWindFrame, offWindDeg, segmentLineTarget, gateMarkLineTarget } from './bot-path.js';

export const UPWIND_VMG_DEG = BEST_VMG_UPWIND_DEG;       // 50
export const DOWNWIND_VMG_DEG = BEST_VMG_DOWNWIND_DEG;   // 160
// Layline margin: tack / gybe this many degrees past the layline, so the
// boat fetches the mark even after the ground lost in the tack.
export const LAYLINE_MARGIN_DEG = 3;
// Aim offset beside a mark, on the side that leaves it on the required side.
export const ROUND_OFFSET_M = 5;
// Rounding waypoint past the mark, along the outgoing leg.
export const ROUND_BEYOND_M = 7;
// Rounding phase starts this close to the mark's side waypoint and ends
// ROUND_EXIT_M past the waypoint beyond the mark (along the outgoing leg).
export const ROUND_ENTER_M = 14;
export const ROUND_EXIT_M = 2;
// Windward mark line target (bot-path.js windwardLineTarget): a mark whose
// incoming leg (and midpoint ray) is within this of dead upwind is approached as a line from
// LINE_TARGET_LO_M to LINE_TARGET_HI_M above it instead of the side waypoint.
export const WINDWARD_LEG_MAX_DEG = 60;
// Leeward / turning-back gate rounding: lock the chosen gate mark within
// GATE_COMMIT_M, approach GATE_APPROACH_M on the near side of the slot, and
// aim GATE_THROUGH_M past the gate line when crossing through.
export const GATE_COMMIT_M = 25;
export const GATE_THROUGH_M = 5;
export const GATE_APPROACH_M = 3;
// Side walls: tack / gybe when the hull is this close to a side wall and the
// current course heads into it.
export const WALL_MARGIN_M = 9;
// Top / bottom walls (along the wind axis).
export const END_WALL_MARGIN_M = 10;
// M4: no keep-clear manoeuvre this close to a wall (the wall logic decides).
export const AVOID_WALL_M = 5;
// M4 pre-start gap: turn back early when another boat is this close ahead
// along the line (m) and within this depth difference (m).
export const HOLD_GAP_M = 12;
export const HOLD_GAP_DEPTH_M = 6;
// Rule 13: after postponing a tack this long (s), bear away to pass behind
// the boat in the way instead of waiting.
export const TACK_WAIT_MAX_S = 3;
export const CROSS_LEE_BOW_LEAD_S = 1;     // port reaches the crossing this much before starboard: tack onto her lee bow
export const CROSS_LAYLINE_NEAR_DEG = 8;   // ... or within this of the starboard layline to the mark: tack
export const CROSS_CHOICE_HOLD_S = 3;
// Keeping clear upwind of more than one boat (scenario 38, replay
// europe-1-myanz422-1): a duck that started upwind stays an upwind duck
// (DUCK_MAX_TWA_DEG applies) for UPWIND_DUCK_HOLD_S after the last Rule
// 10 / 13 threat from that boat, even with a third boat near (no held crossChoice) and once
// she is past 90°; and she heads up to the highest HEAD_UP_TWAS_DEG that is
// clear of every boat (bot-rules.js headUpClear) instead of ducking on. A
// head-up she chose is kept with the plain safety margin for THREAD_HOLD_S
// (switching to one needs HEAD_UP_ENTER_EXTRA_M more), so she does not flip
// between heading up and ducking.
export const UPWIND_DUCK_HOLD_S = 3;
export const THREAD_HOLD_S = 1;
// ... unless that 110° duck still brings her within DUCK_DEEPER_BELOW_M of
// the boat she keeps clear of: then she bears away further as before (the
// limit must not make her hit the boat: replay europe-1-myanz422-1 re-run).
export const DUCK_DEEPER_BELOW_M = 1.5;
export const KEEP_CLEAR_RESCUE_TWAS_DEG = [40, 50, 60, 75, 90, 110, 130, 150, 170];
export const CROSS_SOLO_RADIUS_M = 30;     // the choice only when no third boat is this close to either boat      // ... and tacks when the predicted conflict is this close      // the choice holds this long after the threat was last seen
// Path planner (bot-path.js): this.path / this.pathTack are planned and drawn
// every step, and she steers along the one she picks: the current tack's
// path, wrapped tightly round the exclusion zones it meets, or after a
// course-level upwind tack when the post-tack path (plus the tack's cost) is
// PATH_TACK_HYST_M shorter and Rule 13 allows the tack. The safety layers
// (contact escape, keep clear, Rule 13, walls, recovery, start) stay above.
export const MARK_GUARD_M = 3.5;         // keep-clear courses stay this far from a mark
export const MARK_GUARD_LEN_M = 9;       // ... over this much of the course ahead
export const MARK_GUARD_MAX_DEG = 40;    // ... bending the course by at most this
export const PATH_FOLLOW = true;
export const PATH_LOOKAHEAD_M = 8;
export const PATH_SPEED_MIN_MPS = 1.5;   // floor for the arrival-time speed (slow after a tack)
export const PATH_SPEED_LP = 0.1;        // per-step low-pass of that speed
// Zone steering (zoneStep): on only in a crowd (at least ZONE_CROWD_N other
// boats within CROSS_SOLO_RADIUS_M; one-on-one the crossing choice decides).
export const ZONE_STEER = false;  // off: Rule 10 only, bear away only, racing only still gave 5 infringements on fluid seeds 1-8 and a penalty in the boxes sweep
export const ZONE_CROWD_N = 2;
export const ZONE_TWA_STEP_DEG = 5;
export const ZONE_MIN_TWA_DEG = 42;        // never pinch above this for a zone
export const ZONE_MAX_TWA_DEG = 170;
export const TACK_ABORT_PAST_DEG = 25;   // bear back out of a tack until this far past head to wind
export const TACK_ABORT_DONE_DEG = 40;   // a tack is done this far onto the new side (close-hauled)
export const TACK_ABORT_TWA_DEG = 45;    // back onto the old tack at this TWA
export const TACK_ABORT_HOLD_S = 4;      // then hold that tack this long
// Layer 2 (walls): look this far ahead (s) along the planned course and turn
// away when it comes within WALL_GUARD_M of a side wall; a blocked wall tack
// bears away along the wall (WALL_ALONG_TWA_DEG).
export const WALL_LOOK_S = 3;
export const WALL_GUARD_M = 5;
export const WALL_ALONG_TWA_DEG = 175;
// Layer 1 (stuck): no STUCK_PROGRESS_M of progress toward the aim in
// STUCK_WINDOW_S, or slower than STUCK_MPS within STUCK_WALL_M of a wall for
// STUCK_SLOW_S; recovery is a beam reach for RECOVERY_S.
export const STUCK_WINDOW_S = 12;
export const STUCK_SLOW_MEAN_MPS = 1.2;
export const STUCK_PROGRESS_M = 2;
export const STUCK_MPS = 0.6;
export const STUCK_WALL_M = 8;
export const STUCK_SLOW_S = 2;
export const RECOVERY_S = 3.5;
// Keep-clear during a recovery only for a conflict this close (s).
export const URGENT_CONFLICT_S = 1.5;
// Rounding a mark for longer than this (s), or losing it to a penalty turn:
// rebuild the rounding waypoints from where she is.
export const ROUND_MAX_S = 20;
export const ROUND_REENTER_M = 4;
export const ROUND_BACK_M = 14;
// Pre-start: a boat observed ahead in her lane: hold this much deeper and ease.
export const HOLD_DEEPER_M = 5;
// Penalty turn only once no other boat is this close (hull to hull, m) and
// no mark is within PENALTY_MARK_CLEAR_M (the circle needs room).
export const PENALTY_CLEAR_M = 8;
export const PENALTY_MARK_CLEAR_M = 10;
export const ESCAPE_NEAR_M = 1.0;
export const ESCAPE_AFTER_S = 1.0;
export const ESCAPE_CLEAR_M = 3.0;
export const ESCAPE_MAX_S = 5;
export const PENALTY_WALL_CLEAR_M = 12;   // no turn this close to a wall
export const PENALTY_TURN_STUCK_S = 15;    // penalty cleared but the turn stuck this long: end it
// No luffing into irons: keeping clear, rules-aware bots never steer closer
// than this to the wind (a stalled boat has no steerage and stays head to
// wind; two overlapped bots stalled side by side after the start).
export const IRONS_MIN_TWA_DEG = 32;
export const ROUND_EXIT_CLEAR_M = 12;
// Orbit round a mark (see courseStep): within ORBIT_REGION_M of it, aim
// ORBIT_LEAD_DEG ahead in the rounding direction.
export const ORBIT_REGION_M = 16;
export const ORBIT_LEAD_DEG = 60;
export const ORBIT_UNWIND_DEG = 15;
// Nearly stopped close to the mark: reach away first (until moving or ORBIT_KICK_MAX_S).
export const ORBIT_SLOW_NEAR_M = 6;
export const ORBIT_SLOW_MPS = 1.0;
export const ORBIT_KICK_GO_MPS = 1.8;
export const ORBIT_KICK_MAX_S = 6;
// Running down from a mark: boats beating up to / rounding it within
// RUN_BERTH_ZONE_M of it get RUN_BERTH_M more clearance, seen 2 s earlier.
export const RUN_BERTH_ZONE_M = 25;
export const RUN_BERTH_M = 0;  // off: 3 m broke the boxes-6-m-closer sweep variant, 2 m gave a dev DNF

const DEG = 180 / Math.PI;

function anchorOf(m) {
  return m && m.anchor ? m.anchor : m ? { x: m.x, y: m.y } : null;
}

function wrap180(d) {
  return ((((d + 180) % 360) + 360) % 360) - 180;
}

// Signed TWA of the direction from p to t (positive = t lies to port of the
// wind axis through p, i.e. a boat on port tack heads toward it).
export function twaToward(p, t, windFromDeg) {
  const h = DMath.atan2(t.x - p.x, -(t.y - p.y));
  return trueWindAngleDeg(h, windFromDeg);
}

// Wind frame: u = unit vector toward the wind (upwind), n = unit vector to
// the right when looking upwind.
export function windFrame(windFromDeg) {
  const th = windFromDeg / DEG;
  const ux = DMath.cos(th), uy = DMath.sin(th);
  return { ux, uy, nx: uy, ny: -ux };
}

// 'upwind' | 'downwind' | 'reach' for a signed TWA beta to the aim point.
export function legKind(beta, up = UPWIND_VMG_DEG + LAYLINE_MARGIN_DEG, down = DOWNWIND_VMG_DEG - LAYLINE_MARGIN_DEG) {
  const a = Math.abs(wrap180(beta));
  if (a < up) return 'upwind';
  if (a > down) return 'downwind';
  return 'reach';
}

// Upwind beat: should a boat on tack s (+1 port, −1 starboard) tack now?
// beta: signed TWA to the aim. Layline on her side once s·beta ≤ −(50 + margin).
export function shouldTackUpwind(s, beta, margin = LAYLINE_MARGIN_DEG) {
  return s * beta <= -(UPWIND_VMG_DEG + margin);
}

// Signed angle of the direction boat → aim from dead downwind (0 = the aim
// is dead downwind, + = on the port side of the downwind axis).
export function downwindAngle(beta) {
  return wrap180(beta - 180);
}

// Downwind run: should a boat on gybe s (+1 port, −1 starboard) gybe now?
// beta: signed TWA to the aim (≈ ±180 when the aim is dead downwind).
// The downwind laylines are 180 − 160 = 20° off dead downwind. A boat on
// starboard (s −1) runs 20° west of dead downwind; the starboard layline is
// the one on the west side. She gybes once the aim is 20° − margin or more
// to the east of dead downwind from her (she has crossed to the west of the
// starboard layline), and symmetrically for port.
export function shouldGybeDownwind(s, beta, margin = LAYLINE_MARGIN_DEG) {
  const gamma = downwindAngle(beta);
  const lay = 180 - DOWNWIND_VMG_DEG - margin;
  return s * gamma >= lay;
}

// Next course target for a boat: { kind: 'mark'|'gate'|'finish', at, side,
// rounding } from Course.progressFor(boat). side: rounding side (PORT +1 /
// STARBOARD −1) for a mark, 0 for a gate or the finish. prev: previous point
// of the leg (for the rounding-side offset direction).
export function nextCourseTarget(course, boat) {
  if (!course) return null;
  const p = course.progressFor(boat);
  const total = course.totalRoundings;
  if (p.target >= total) {
    if (!course.finish) return null;
    const n = course.length;
    const last = course.rounding(total - 1);
    return { kind: 'finish', at: course.finish.mid, side: 0, prev: last.gate ? last.at : anchorOf(last.mark), k: total };
  }
  const k = p.target;
  const r = course.rounding(k);
  if (r.gate) return { kind: 'gate', at: r.at, side: 0, prev: r.prev, next: r.next, a: r.a, b: r.b, len: r.len, tx: r.tx, ty: r.ty, nx: r.nx, ny: r.ny, k };
  return { kind: 'mark', at: r.at, side: r.side, prev: r.prev, next: r.next, midDeg: r.midDeg, roundedDeg: r.roundedDeg, k };
}

// Rounding waypoint beside a mark: ROUND_OFFSET_M perpendicular to the
// incoming leg, on the side the boat must pass to leave the mark on the
// required side. Port rounding (boat goes anticlockwise round the mark):
// the boat passes on the right of its incoming direction; starboard: left.
// Gates and the finish line: their middle.
export function sideWaypoint(target, offset = ROUND_OFFSET_M) {
  if (!target) return null;
  if (target.kind !== 'mark' || !target.side) return target.at;
  const at = target.at;
  const prev = target.prev || at;
  let dx = at.x - prev.x, dy = at.y - prev.y;
  const len = DMath.hypot(dx, dy);
  if (!(len > 1e-6)) return at;
  dx /= len; dy /= len;
  // Right of the incoming direction (dx, dy): (dy, −dx).
  const sgn = target.side === PORT ? 1 : -1;
  return { x: at.x + sgn * dy * offset, y: at.y - sgn * dx * offset };
}

// Rounding waypoint beyond a mark: ROUND_BEYOND_M from the mark along the
// midpoint ray (the bisector where course progress counts the mark as
// rounded), with no side offset.
// For a windward mark with the next leg straight back downwind, the midpoint
// ray points upwind: the boat sails past the mark on the correct side and
// on above it, which sweeps her round to the midpoint ray.
export function beyondWaypoint(target, beyond = ROUND_BEYOND_M) {
  const at = target.at;
  if (target.kind !== 'mark' || !Number.isFinite(target.midDeg)) return at;
  const a = target.midDeg / DEG;
  return { x: at.x + DMath.cos(a) * beyond, y: at.y + DMath.sin(a) * beyond };
}
// Set up to sail at a gate / finish line target: sNear (signed distance to
// the line, < 0 on the near / course side) GATE_APPROACH_M or more on the
// near side, or u (along it from one end) between the ends with
// min(2 m, len / 4) to spare. Beside the line outside an end she would
// reach along it into the mark.
export function lineApproachOk(sNear, u, len) {
  if (!Number.isFinite(sNear) || !Number.isFinite(u) || !Number.isFinite(len)) return false;
  const margin = Math.min(2, len / 4);
  return sNear <= -GATE_APPROACH_M || (u >= margin && u <= len - margin);
}

// True when the leg after a gate turns back toward the near side of the gate
// (e.g. a leeward gate at the end of a downwind leg).
export function gateTurnsBack(r) {
  if (!r || !r.next || !r.at) return false;
  return (r.next.x - r.at.x) * r.nx + (r.next.y - r.at.y) * r.ny < 0;
}

// Pick which gate mark (0 = a, 1 = b) to round on a turning-back gate.
// Prefers a mark with wall room outside it, else the nearer mark, else the
// mark the current downwind gybe already heads toward (no extra gybe).
export function chooseGateMark(r, p, s, wind, map = null) {
  const marks = [r.a, r.b];
  if (map && Number.isFinite(map.width) && Number.isFinite(map.height)) {
    const halfW = map.width / 2 - 2, halfH = map.height / 2 - 2;
    const ok = marks.map((m, idx) => {
      const o = marks[1 - idx];
      const ox = (m.x - o.x) / r.len, oy = (m.y - o.y) / r.len;
      const ex = m.x + ox * (ROUND_OFFSET_M + 2), ey = m.y + oy * (ROUND_OFFSET_M + 2);
      return Math.abs(ex) < halfW - 2 && Math.abs(ey) < halfH - 2;
    });
    if (ok[0] && !ok[1]) return 0;
    if (ok[1] && !ok[0]) return 1;
  }
  const da = DMath.hypot(p.x - r.a.x, p.y - r.a.y);
  const db = DMath.hypot(p.x - r.b.x, p.y - r.b.y);
  if (Math.abs(da - db) > 2) return da < db ? 0 : 1;
  const h = headingForTwa((s || 1) * DOWNWIND_VMG_DEG, wind);
  const dot = DMath.sin(h) * r.tx - DMath.cos(h) * r.ty;
  return dot >= 0 ? 1 : 0;
}


// ---------------------------------------------------------------------------
// Start sequence (M3). Before the gun the bot holds in the pre-start box
// below the start line, reaching back and forth roughly parallel to the line
// (START_HOLD_TWA) inside a box START_HOLD_MIN_M .. START_HOLD_MAX_M below
// the line and START_BOX_HALF_M either side of its middle, turning back at
// the box sides or before a side wall.
//
// Timing. While holding it estimates the time its bow needs to reach the
// line if it turned up to close-hauled now: the bow's distance to the line
// (square to the line) / START_APPROACH_MPS, plus START_TURN_UP_S for the
// turn up from the holding reach. It starts the timed approach when that
// time plus the wanted delay after the gun (START_TARGET_AFTER_GUN_S) is no
// longer shorter than the time to the gun. The approach is close-hauled on
// the tack whose straight track crosses the line inside its ends, nearest
// the middle (approachTack). The approach is not latched: if the boat turns
// out to be early (e.g. after a holding turn that dropped her back, or after
// the delay) and the time to the line grows, she goes back to holding and
// waits for the next moment. Once the gun has fired she always goes.
//
// After the gun, if the start sequence calls her OCS she bears away back
// below the line (START_RETURN_TWA), and once her whole hull is back she
// approaches again. Once she has started (valid bow crossing) she sails the
// course (M1).
export const START_HOLD_TWA_DEG = 85;
export const START_HOLD_CLIMB_TWA_DEG = 70;   // below the box: reach up toward it
export const START_HOLD_DROP_TWA_DEG = 110;   // above the box: bear away below it
export const START_HOLD_MIN_M = 10;
export const START_HOLD_MAX_M = 18;
export const START_BOX_HALF_M = 20;
export const START_BOX_WALL_M = 12;
export const START_TARGET_AFTER_GUN_S = 1.5;   // wanted bow crossing time after the gun
export const START_APPROACH_MPS = 1.6;        // bow's speed toward the line, close-hauled from the holding reach, at the reference wind
export const START_REF_WIND_MPS = 4.5;        // reference wind for START_APPROACH_MPS (dev wind)
export const START_TURN_UP_S = 0.0;           // allowance for the turn up from the holding reach
export const START_LINE_INSET_M = 4;          // crossing kept this far inside the line ends
export const START_LATERAL_PER_M = 1.19;      // close-hauled 50°: metres along the line per metre toward it
export const START_MISSED_DEPTH_M = 6;         // missed the line after the gun: back to this far below its middle
export const START_RETURN_TWA_DEG = 150;      // OCS: bear away back below the line
export const START_GYBE_TWA_DEG = 120;        // holding turn-back: bear away / gybe at this TWA on the new side
export const START_APPROACH_MAX_TWA_DEG = 100;  // start the timed approach only from a settled reach (not mid holding gybe)
export const START_TWO_TACK_MARGIN_M = 6;     // two-tack approach: planned crossing at least this far in from the usable span's end
export const START_TACK_COST_S = 0.5;         // two-tack approach: time the extra tack costs (added to the time to the line; measured: a tack close-hauled loses little VMG)

// Seconds until the starting signal (0 after it).
export function timeToGun(seq) {
  return seq && seq.clock < 0 ? -seq.clock : 0;
}

// Distance (m, ≥ 0) of the boat's foremost hull point to the start line,
// measured square to the line, on the pre-start side. 0 if already over.
export function prestartDistance(line, boat) {
  const { hull } = boatStartGeometry(boat);
  let best = -Infinity;
  for (const p of hull) best = Math.max(best, line.side(p));   // > 0 course side
  return Math.max(0, -best);
}

// Distance (m, ≥ 0) of the bow to the start line, square to the line, on the
// pre-start side (a valid start is the bow crossing the line).
export function bowPrestartDistance(line, boat) {
  const { bow } = boatStartGeometry(boat);
  return Math.max(0, -line.side(bow));
}

// Estimated seconds until the bow reaches the line if the boat turns up to
// close-hauled now.
export function timeToLine(bowDistM, { vmg = START_APPROACH_MPS, turnUpS = START_TURN_UP_S } = {}) {
  return bowDistM / vmg + turnUpS;
}

// Start the timed approach when the estimated time to the line reaches the
// time to the gun plus the wanted delay after it (leave when the time needed
// to reach the line equals time until the gun + wanted delay). After the gun
// (timeToGun 0) always true.
export function shouldStartApproach(timeToGunS, timeToLineS, targetAfterGunS = START_TARGET_AFTER_GUN_S) {
  if (!(timeToGunS > 0)) return true;
  return timeToLineS >= timeToGunS + targetAfterGunS;
}

// Holding reach: which way to sail across the pre-start box (+1 toward
// +along = committee end, −1 toward the pin end) and at what TWA, from the
// boat's position in the line frame. prev: previous direction.
export function holdDecision(prevDir, alongFromMid, belowM, { halfM = START_BOX_HALF_M, minM = START_HOLD_MIN_M, maxM = START_HOLD_MAX_M } = {}) {
  let dir = prevDir || 1;
  if (dir > 0 && alongFromMid >= halfM) dir = -1;
  else if (dir < 0 && alongFromMid <= -halfM) dir = 1;
  let twa = START_HOLD_TWA_DEG;
  if (belowM < minM) twa = START_HOLD_DROP_TWA_DEG;
  else if (belowM > maxM) twa = START_HOLD_CLIMB_TWA_DEG;
  return { dir, twa };
}

// Where a close-hauled track from alongFromMid (m from the line middle,
// +along), bowDistM below the line, crosses the line, on tack s (+1 port:
// toward +along, −1 starboard: toward −along).
export function approachCrossing(alongFromMid, bowDistM, s, lateralPerM = START_LATERAL_PER_M) {
  return alongFromMid + s * lateralPerM * bowDistM;
}

// Tack for the timed approach: the close-hauled tack whose straight track
// crosses the start line inside its ends (inset START_LINE_INSET_M), closest
// to the middle. If neither does, the one closest to the middle.
// alongFromMid: bow position along the line from its middle (+ = committee).
export function approachTack(alongFromMid, bowDistM, lineLen, currentTack = 1, { insetM = START_LINE_INSET_M } = {}) {
  const limit = Math.max(0, lineLen / 2 - insetM);
  const cands = [1, -1].map((s) => {
    const c = approachCrossing(alongFromMid, bowDistM, s);
    return { s, c, inside: Math.abs(c) <= limit };
  });
  const inside = cands.filter((c) => c.inside);
  if (inside.length === 1) return inside[0].s;
  if (inside.length === 2) {
    if (Math.abs(Math.abs(inside[0].c) - Math.abs(inside[1].c)) < 1e-9) return currentTack || 1;
    return Math.abs(inside[0].c) < Math.abs(inside[1].c) ? inside[0].s : inside[1].s;
  }
  return Math.abs(cands[0].c) < Math.abs(cands[1].c) ? cands[0].s : cands[1].s;
}

// Two-tack approach. Deep below a short line neither close-hauled tack
// fetches the line inside its ends (inset START_LINE_INSET_M): the starboard
// track passes the pin, the port track the committee boat. Then she stays on
// her current tack and tacks once, when the other tack's track crosses the
// line at the planned spot: twoTackOffset(lineLen) from the line middle, on
// the side she heads for after the tack (half the usable half-span, and at
// least START_TWO_TACK_MARGIN_M in from its end). Tacking there leaves room
// both ways: a late tack (e.g. postponed under Rule 13) moves the crossing
// toward the middle and on to the other end of the usable span.
export function twoTackOffset(lineLen, { insetM = START_LINE_INSET_M, marginM = START_TWO_TACK_MARGIN_M } = {}) {
  const limit = Math.max(0, lineLen / 2 - insetM);
  return Math.max(0, Math.min(limit - marginM, limit / 2));
}

// Plan for the timed approach from the bow position (alongFromMid m from the
// line middle, + = committee end; bowDistM below the line) on currentTack.
// Either tack fetches the line inside the usable span: { tack, twoTack:
// false } with approachTack's choice (unchanged one-tack approach). Neither
// does and the two tracks miss on opposite ends (she is too deep): { tack:
// currentTack, twoTack: true, crossing, tackAlong, tackBelow }: stay on the
// current tack and tack once at (tackAlong, tackBelow) to cross the line at
// crossing. Both miss past the same end (she is outside it): the one-tack
// fallback (the tack that misses least).
export function approachPlan(alongFromMid, bowDistM, lineLen, currentTack = 1, { insetM = START_LINE_INSET_M, marginM = START_TWO_TACK_MARGIN_M, lateralPerM = START_LATERAL_PER_M } = {}) {
  const limit = Math.max(0, lineLen / 2 - insetM);
  const s0 = currentTack || 1;
  const c0 = approachCrossing(alongFromMid, bowDistM, s0, lateralPerM);
  const c1 = approachCrossing(alongFromMid, bowDistM, -s0, lateralPerM);
  if (Math.abs(c0) <= limit || Math.abs(c1) <= limit || !(s0 * c0 > limit && s0 * c1 < -limit)) {
    const tack = approachTack(alongFromMid, bowDistM, lineLen, s0, { insetM });
    return { tack, twoTack: false, crossing: approachCrossing(alongFromMid, bowDistM, tack, lateralPerM) };
  }
  const w = twoTackOffset(lineLen, { insetM, marginM });
  const crossing = -s0 * w;
  // Metres d sailed toward the line on s0 before the tack: crossing =
  // along + s0·k·(2d − depth).
  const d = Math.min(bowDistM, Math.max(0, (bowDistM - (s0 * alongFromMid + w) / lateralPerM) / 2));
  return { tack: s0, twoTack: true, crossing, tackAlong: alongFromMid + s0 * lateralPerM * d, tackBelow: bowDistM - d };
}

// Two-tack approach on tack s: time to tack (the other tack's track now
// crosses the line at or past the planned spot, -s · twoTackOffset).
export function twoTackDue(alongFromMid, bowDistM, lineLen, s, opts = {}) {
  const c = approachCrossing(alongFromMid, bowDistM, -s, opts.lateralPerM);
  return s * c >= -twoTackOffset(lineLen, opts);
}

export class CourseBot {
  // opts: { sim }
  // M3 start options (scenario 28 staggers several bots): holdCenterM (box
  // middle along the line from its middle, + = committee end), boxHalfM,
  // holdMinM / holdMaxM (box depth below the line), startDelayS (extra
  // wanted delay after the gun). rules: M4 keep-clear brain (default on).
  constructor(boat, opts = {}) {
    this.boatId = boat.boatId;
    this.holdCenterM = opts.holdCenterM || 0;
    this.boxHalfM = opts.boxHalfM || START_BOX_HALF_M;
    this.holdMinM = opts.holdMinM || START_HOLD_MIN_M;
    this.holdMaxM = opts.holdMaxM || START_HOLD_MAX_M;
    this.startDelayS = opts.startDelayS || 0;
    this.rules = opts.rules !== false;
    this.avoiding = null;    // M4: current avoidance { kind, rule, other } or null
    this.avoidCount = 0;     // steps spent avoiding
    this.penalties = 0;      // penalty turns started
    this.penaltyActive = false;
    this.depoweredByBot = false;
    this.tackRefused = 0;    // Rule 13: planned tacks postponed
    this.driver = new BotDriver(opts.sim, boat.boatId);
    this.stopped = false;
    this.target = null;      // last aht sent
    this.leg = null;         // last leg kind
    this.tacks = 0;
    this.gybes = 0;
    this.reason = null;      // why the last tack / gybe happened (tests, tutorial later)
    // Strategic aim: where the course logic wants to go (mark, layline,
    // start target); written through this.aim. She steers along her planned
    // path to it (bot-path.js; planPaths, pathLookahead), not at a waypoint.
    this.strategicAim = null;  // scene state: boats[i].aim
    this.aimLine = null;       // line target round strategicAim (its mid), or null; scene state: boats[i].aln
    this.lineFrom = null;      // { k, x, y }: her position at the last windward line check
    this.lineCrossings = 0;    // windward line targets crossed (rounding started there)
    this.zones = [];           // no-go zones (bot-rules.js noGoZones), scene state: boats[i].zn
    this.path = null;          // planned path (bot-path.js planPath), scene state: boats[i].pth / pl
    this.pathTack = null;      // ... after tacking now (upwind), scene state: boats[i].ptk / ptl
  }

  // Debug overlay while she is not planning (penalty turn, contact escape,
  // stopped by the user, finished, no course plan): drop the no-go zones, so
  // the overlay does not keep drawing the last planned zones frozen in place.
  // The planned paths (path / pathTack, drawn as pth / ptk / mt) are hidden
  // the same way, but kept aside: courseStep reads the previous step's paths
  // for its upwind tack choice, so the first planning step after she resumes
  // gets them back (restorePlanPaths) and decides exactly as before.
  clearPlanOverlay({ hidePaths = false } = {}) {
    this.zones = [];
    if (hidePaths && !this.heldPaths) {
      this.heldPaths = { path: this.path, pathTack: this.pathTack };
      this.path = null;
      this.pathTack = null;
    }
  }

  restorePlanPaths() {
    if (!this.heldPaths) return;
    this.path = this.heldPaths.path;
    this.pathTack = this.heldPaths.pathTack;
    this.heldPaths = null;
  }

  // The point the bot is steering for now, or null (parked after the
  // finish, stopped by the user, no course target).
  aimPoint() {
    if (this.stopped) return null;
    return this.strategicAim;
  }

  get aim() { return this.strategicAim; }
  set aim(v) { this.strategicAim = v; this.aimLine = null; }

  steerAim() { return this.strategicAim; }

  boat() {
    return this.driver.boat();
  }

  set(twa) {
    if (this._planning) { this._plan = twa; return; }
    this.target = wrap180(-twa);
    this.driver.setHeadingTarget(this.target);
  }

  checkUser() {
    const b = this.boat();
    if (!b) return true;
    if (this.target === null) return false;
    if (!b.autopilot_enabled || b.penalty_turn || Math.abs(wrap180(b.autopilot_heading_target - this.target)) > 1e-6) {
      this.stopped = true;
    }
    return this.stopped;
  }

  // Current tack from the autopilot target: +1 port, −1 starboard.
  tackSign(b) {
    const t = this.target !== null ? this.target : b.autopilot_heading_target;
    if (Math.abs(t) > 1e-9) return t < 0 ? 1 : -1;
    return b.twa >= 0 ? 1 : -1;
  }

  windFrom(sim, b) {
    const w = boatTrueWind(b);
    if (w && Number.isFinite(w.direction)) return w.direction;
    return sim.map.wind_direction;
  }

  // Near a side wall or virtual room boundary on the side the current tack heads for.
  sideWallAhead(sim, b, s, f) {
    const half = sim.map.width / 2 - 2;
    const c = b.x * f.nx + b.y * f.ny;         // cross-wind coordinate
    // Port tack (s +1) heads to +n.
    const wall = s > 0 ? half : -half;
    if (Math.abs(wall - c) <= WALL_MARGIN_M) return true;
    if (sim.boundary && Number.isFinite(sim.boundary.x)) {
      const yMin = Number.isFinite(sim.boundary.yMin) ? sim.boundary.yMin : -Infinity;
      const yMax = Number.isFinite(sim.boundary.yMax) ? sim.boundary.yMax : Infinity;
      if (b.y >= yMin && b.y <= yMax) {
        const h = headingForTwa(s * UPWIND_VMG_DEG, this.windFrom(sim, b));
        const dx = DMath.sin(h);
        if (dx > 0.05 && sim.boundary.x - b.x <= WALL_MARGIN_M) return true;
        if (dx < -0.05 && b.x + sim.boundary.x <= WALL_MARGIN_M) return true;
      }
    }
    return false;
  }

  endWallAhead(sim, b, f, upwind) {
    const half = sim.map.height / 2 - 2;
    const a = b.x * f.ux + b.y * f.uy;
    const wall = upwind ? half : -half;
    return Math.abs(wall - a) <= END_WALL_MARGIN_M;
  }

  // Steer toward an aim point with the leg logic (beat / reach / run).
  // rounding: inside the rounding phase, steer straight at the waypoint
  // (clamped to the sailable TWA range) and never tack / gybe on a layline.
  // line: a line target (bot-path.js) whose mid is aim: the path ends where
  // it crosses the line, and the beat / run she is on crossing it holds her
  // tack / gybe (no layline tack or gybe).
  sailTo(sim, b, aim, { rounding = false, sidePt = null, sideSign = 0, line = null } = {}) {
    this.aim = { x: aim.x, y: aim.y };
    this.aimLine = line && !rounding ? line : null;
    const p = { x: b.x, y: b.y };
    const wind = this.windFrom(sim, b);
    const f = windFrame(wind);
    const beta = twaToward(p, aim, wind);
    let s = this.tackSign(b);
    // Line target laid on this tack: a beat on it whatever the bearing to
    // its middle (no bearing away at the middle from above it either).
    const lays = !!(this.aimLine && this.laysLine(b, p, s, wind, this.aimLine));
    // ... or laid on this gybe (a run crossing a gate / finish line): a run
    // on it, unless the middle is upwind or a reach on her own side (no gybe
    // when the bearing to the middle swings round close to the line).
    const k0 = legKind(beta);
    const laysRun = !lays && !rounding && !!this.aimLine && (k0 === 'downwind' || (k0 === 'reach' && s * beta < 0)) && this.laysLine(b, p, s, wind, this.aimLine, true);
    const kind = rounding ? 'round' : lays ? 'upwind' : laysRun ? 'downwind' : k0;
    this.leg = kind;

    if (kind === 'round') {
      // Straight at the waypoint if sailable, else close-hauled / deep on
      // the side toward it.
      let t = beta;
      if (Math.abs(t) < UPWIND_VMG_DEG) {
        // Dead upwind of the waypoint: stay on the current tack instead of
        // flipping with the sign of beta (which jitters around 0 and made
        // the boat tack back and forth on top of the mark, scenario 27).
        t = s * UPWIND_VMG_DEG;
        // ... unless she is on the wrong side of the side waypoint (e.g.
        // pushed there keeping clear): then the tack that heads back to the
        // required side (port tack heads to +n, the right looking upwind).
        if (sidePt && sideSign) {
          const c = (p.x - sidePt.x) * f.nx + (p.y - sidePt.y) * f.ny;
          if (sideSign * c < 0 && s !== sideSign && !b.tacking) t = sideSign * UPWIND_VMG_DEG;
        }
      }
      this.set(t);
      return;
    }
    if (kind === 'reach') {
      // Straight at the aim, but only on the current tack: if the aim is on
      // the other side of the wind (a layline was just crossed and the leg
      // band flipped to reach), tack / gybe first and stay close-hauled /
      // deep on the new tack instead of steering through the wind.
      if (s * beta < 0 && Math.abs(beta) < 90) {
        if (!b.tacking) { s = -s; this.tacks++; this.reason = 'layline'; }
        this.set(s * UPWIND_VMG_DEG);
        return;
      }
      if (s * beta < 0 && Math.abs(beta) > 90) {
        s = -s;
        this.gybes++;
        this.reason = 'layline';
        this.set(s * DOWNWIND_VMG_DEG);
        return;
      }
      this.set(beta);
      return;
    }
    if (kind === 'upwind') {
      let why = null;
      const curDanger = this.path && Number.isFinite(this.path.maxDanger) ? this.path.maxDanger : 0;
      const tackDanger = this.pathTack && Number.isFinite(this.pathTack.maxDanger) ? this.pathTack.maxDanger : 0;
      if (!lays && shouldTackUpwind(s, beta)) why = 'layline';
      else if (this.aimLine && !lays && this.lineHitch(b, p, s, wind, this.aimLine)) why = 'line hitch';
      else if (PATH_FOLLOW && this.path && this.pathTack && this.path.s === s && tackDanger < curDanger && (this.pathTackSafe || curDanger >= DANGER_BOUNDARY)) why = 'lower danger';
      else if (PATH_FOLLOW && this.path && this.pathTack && this.pathTackSafe && this.path.s === s && tackDanger <= curDanger && this.pathTack.eff < this.path.eff - this.pathHyst) why = 'shorter path';
      else if (this.sideWallAhead(sim, b, s, f)) why = 'side wall';
      else if (this.endWallAhead(sim, b, f, true)) {
        const ahead = (aim.x - p.x) * f.ux + (aim.y - p.y) * f.uy;
        if (ahead <= 0) why = 'top wall';
      }
      if (why && !b.tacking) {
        s = -s;
        this.tacks++;
        this.reason = why;
      }
      // Along the planned path where it leaves the zig-zag (a wrap round a
      // zone), on this tack, never above close-hauled.
      if (PATH_FOLLOW && !why && this.path && this.path.detours > 0 && this.path.s === s) {
        const la = this.pathLookahead(p);
        const t = la ? twaToward(p, la, wind) : null;
        if (t !== null && s * t > 0) { this.set(s * Math.min(150, Math.max(UPWIND_VMG_DEG, Math.abs(t)))); return; }
      }
      this.set(s * UPWIND_VMG_DEG);
      return;
    }
    // Downwind run. A line target her run already crosses (heading and
    // track): no layline gybe toward its middle.
    let why = null;
    if (!laysRun && shouldGybeDownwind(s, beta)) why = 'layline';
    else if (this.sideWallAhead(sim, b, s, f)) why = 'side wall';
    if (why) {
      s = -s;
      this.gybes++;
      this.reason = why;
    }
    this.set(s * DOWNWIND_VMG_DEG);
  }

  // Does the beat (down: the run) she is on (tack / gybe s) cross the line
  // target? Her close-hauled (deep VMG) heading, and her track over the
  // ground too once she moves on it (leeway sets her lower than she points),
  // must both cross it.
  laysLine(b, p, s, wind, line, down = false) {
    for (const d of this.beatDirs(b, s, wind, down)) if (!legCrossesLine(p, d, line)) return false;
    return true;
  }

  // Her beat on tack s (down: her run on gybe s): the close-hauled (deep
  // VMG) heading, plus her track over the ground once she moves on it.
  beatDirs(b, s, wind, down = false) {
    const f = pathWindFrame(wind);
    const out = [closeHauledDir(f, s, down ? DOWNWIND_VMG_DEG : UPWIND_VMG_DEG)];
    const { vx, vy } = boatVelocity(b);
    const v = Number.isFinite(vx) && Number.isFinite(vy) ? DMath.hypot(vx, vy) : 0;
    if (v > 0.5) {
      const a = offWindDeg(f, vx, vy);
      if ((down ? Math.abs(a) > 90 : Math.abs(a) < 90) && (a >= 0 ? 1 : -1) === s) out.push({ x: vx / v, y: vy / v });
    }
    return out;
  }

  // Gate line target (bot-path.js): crossed forward (along +n, the way the
  // course tracker counts a pass). Turning-back gate: the GATE_LINE_LO_M..
  // HI_M stretch in from the gate mark M she rounds (toward O); otherwise
  // the whole line inset LINE_END_INSET_M from both marks, aimed at its middle.
  gateLine(tgt, M = null, O = null) {
    if (!tgt || !tgt.a || !tgt.b || !Number.isFinite(tgt.nx) || !Number.isFinite(tgt.ny)) return null;
    const from = { x: -tgt.nx, y: -tgt.ny };
    return M && O ? gateMarkLineTarget(M, O, from) : segmentLineTarget(tgt.a, tgt.b, from);
  }

  // Finish line target: the finish line inset LINE_END_INSET_M from both
  // ends, crossed from the course side (RaceResults counts the bow there).
  finishLine(fl) {
    if (!fl || !fl.a || !fl.b || !Number.isFinite(fl.nx) || !Number.isFinite(fl.ny)) return null;
    return segmentLineTarget(fl.a, fl.b, { x: -fl.nx, y: -fl.ny });
  }

  // Not laying the line target: her beat would cross its axis just below
  // it (into the mark) within LINE_HITCH_M: tack now (a hitch; she tacks
  // back on the layline to its middle).
  lineHitch(b, p, s, wind, line) {
    for (const d of this.beatDirs(b, s, wind)) {
      const g = lineGuardCrossing(p, d, line);
      if (g && g.D <= LINE_HITCH_M) return true;
    }
    return false;
  }

  // Windward mark line target for course target tgt, or null: a mark with a
  // rounding side whose incoming leg and midpoint ray both point within
  // WINDWARD_LEG_MAX_DEG of dead upwind.
  windwardLine(sim, b, tgt) {
    if (!tgt || tgt.kind !== 'mark' || !tgt.side || !tgt.at) return null;
    const wind = this.windFrom(sim, b);
    const f = pathWindFrame(wind);
    const prev = tgt.prev || null;
    if (!prev) return null;
    const lx = tgt.at.x - prev.x, ly = tgt.at.y - prev.y;
    if (!(DMath.hypot(lx, ly) > 1) || Math.abs(offWindDeg(f, lx, ly)) > WINDWARD_LEG_MAX_DEG) return null;
    // ... and whose midpoint ray (where course progress counts it rounded)
    // points upwind too, so crossing the line is going round the top of it.
    if (Number.isFinite(tgt.midDeg)) {
      const a = tgt.midDeg / DEG;
      if (Math.abs(offWindDeg(f, DMath.cos(a), DMath.sin(a))) > WINDWARD_LEG_MAX_DEG) return null;
    }
    return windwardLineTarget(tgt.at, wind, tgt.side === PORT ? 1 : -1);
  }

  // Signed TWA magnitude `mag` on the tack that sails toward +along of the
  // start line (dir +1) or −along (dir −1).
  twaAlongLine(line, dir, mag, windFrom) {
    const plus = twaToward({ x: 0, y: 0 }, { x: line.tx, y: line.ty }, windFrom);
    const sgn = plus >= 0 ? 1 : -1;
    return dir * sgn * mag;
  }

  // Timed-approach plan (approachPlan): the tack to sail now and whether a
  // single later tack is planned (two-tack approach).
  setApproachPlan(plan) {
    this.approachTack = plan.tack;
    this.twoTack = !!plan.twoTack;
    this.startPlan = plan;
  }

  startStep(sim, b, seq) {
    const line = seq.line;
    const wind = this.windFrom(sim, b);
    const p = { x: b.x, y: b.y };
    const status = seq.statusOf(b);
    const below = -line.side(p);                  // > 0 pre-start side
    const alongMid = line.along(p) - line.len / 2 - this.holdCenterM;

    if (status === 'ocs') {
      // OCS: bear away back below the line (whole hull on the pre-start side).
      this.startPhase = 'return';
      this.leg = 'start-return';
      const s = this.tackSign(b);
      this.aim = { x: p.x - line.nx * 10, y: p.y - line.ny * 10 };
      this.set(s * START_RETURN_TWA_DEG);
      return;
    }

    // After the gun, not started and on the course side of the line (she
    // went up past a line end, e.g. pushed out keeping clear): sail back to
    // a point START_MISSED_DEPTH_M below the middle of the line, then start.
    if (status === 'notStarted' && seq.clock > 0 && (below < -1 || this.missedLine)) {
      this.missedLine = below < START_MISSED_DEPTH_M - 1;
      if (this.missedLine) {
        this.startPhase = 'return';
        this.missedLines = (this.missedLines || 0) + 1;
        // Outside a line end: straight back down outside it (not across the
        // end mark); between the ends: to below the middle.
        const rel = line.along(p) - line.len / 2;
        const u = Math.abs(rel) > line.len / 2 - 2 ? Math.sign(rel) * (line.len / 2 + 4) : 0;
        this.sailTo(sim, b, this.linePoint(line, u, START_MISSED_DEPTH_M));
        this.leg = 'start-missed';
        return;
      }
    }

    const { bow } = boatStartGeometry(b);
    const bowDist = Math.max(0, -line.side(bow));
    const bowAlong = line.along(bow) - line.len / 2;
    const ttg = timeToGun(seq);
    const windMps = (boatTrueWind(b) || {}).speed;
    const scale = Number.isFinite(windMps) && windMps > 0 ? windMps / START_REF_WIND_MPS : 1;
    // Too deep to fetch the line on one tack from here: the approach needs
    // one extra tack (two-tack approach), which costs START_TACK_COST_S.
    const holdPlan = this.approaching ? null : approachPlan(bowAlong, bowDist, line.len, this.tackSign(b));
    const ttl = timeToLine(bowDist, { vmg: START_APPROACH_MPS * scale }) + (holdPlan && holdPlan.twoTack ? START_TACK_COST_S : 0);
    // Timed approach: once started before the gun it stays on (the boat is
    // turning up to close-hauled, so its bow distance grows for a moment).
    // Not while she is in a holding gybe (head pointing away from the line).
    const settledReach = !this.holdGybe && Math.abs(b.twa) <= START_APPROACH_MAX_TWA_DEG;
    if (!this.approaching && (settledReach || ttg <= 0) && shouldStartApproach(ttg, ttl, START_TARGET_AFTER_GUN_S + this.startDelayS)) {
      this.approaching = true;
      this.setApproachPlan(approachPlan(bowAlong, bowDist, line.len, this.tackSign(b)));
    }
    if (this.approaching && this.approachTack == null) this.setApproachPlan(approachPlan(bowAlong, bowDist, line.len, this.tackSign(b)));
    // Two-tack approach: tack once the other tack fetches the planned spot.
    if (this.approaching && this.twoTack && twoTackDue(bowAlong, bowDist, line.len, this.approachTack)) {
      this.approachTack = -this.approachTack;
      this.twoTack = false;
      this.reason = 'start two-tack';
    }
    // After the gun: if her approach track now misses the line (she was
    // pushed off it keeping clear), switch to the tack that fetches it. If
    // that one misses too (she is too deep for either), stay and plan a
    // two-tack approach instead of flipping to another missing track.
    if (this.approaching && ttg <= 0 && this.approachTack && !this.twoTack
      && Math.abs(approachCrossing(bowAlong, bowDist, this.approachTack)) > line.len / 2 - START_LINE_INSET_M) {
      this.setApproachPlan(approachPlan(bowAlong, bowDist, line.len, this.approachTack));
    }
    const s = this.approachTack || approachTack(bowAlong, bowDist, line.len, this.tackSign(b));

    if (this.approaching) {
      this.startPhase = 'approach';
      this.leg = 'start-approach';
      // Aim (debug overlay, planned path): where the track crosses the line;
      // on a two-tack approach the planned crossing after the tack, so the
      // planned path shows the leg to the tack and the leg to the line.
      const cross = this.twoTack ? twoTackOffset(line.len) * -s : approachCrossing(bowAlong, bowDist, s);
      this.aim = this.linePoint(line, cross, 0);
      this.set(s * UPWIND_VMG_DEG);
      return;
    }

    // Holding in the pre-start box.
    this.startPhase = 'hold';
    this.leg = 'start-hold';
    const h = holdDecision(this.holdDir, alongMid, below, { halfM: this.boxHalfM, minM: this.holdMinM, maxM: this.holdMaxM });
    // Keeping a gap (M4, several boats): from what she observes only. If
    // another boat is ahead of her in the direction she is reaching (within
    // HOLD_GAP_M along the line and HOLD_GAP_DEPTH_M of her depth), she eases
    // her sails and bears away to hold up to HOLD_DEEPER_M deeper.
    // (No turn-back toward the others: she holds deeper and eases instead.)
    const gapAhead = this.rules && this.holdGapAhead(sim, b, line, h.dir);
    if (gapAhead) { this._depower = true; if (below < this.holdMaxM + HOLD_DEEPER_M) h.twa = START_HOLD_DROP_TWA_DEG; }
    // Too deep below the line: turn back by tacking (toward the line), not
    // by gybing (which drops her further toward the bottom wall).
    if (h.dir !== (this.holdDir || 1) && !this.holdGybe && below <= this.holdMaxM) {
      // Turn back by bearing away and gybing (through dead downwind), which
      // drops her a little further below the line; a tack would carry her
      // toward it.
      this.holdGybe = true;
    }
    this.holdDir = h.dir;
    // Side walls: turn back before them.
    const halfW = sim.map.width / 2 - 2;
    if (Math.abs(p.x) > halfW - START_BOX_WALL_M && Math.sign(p.x) === Math.sign(line.tx) * h.dir) this.holdDir = -h.dir;
    const holdU = this.holdCenterM + this.holdDir * this.boxHalfM;
    const holdBelow = Math.min(Math.max(below, this.holdMinM), this.holdMaxM);
    this.aim = this.linePoint(line, holdU, holdBelow);
    if (this.holdGybe) {
      // Done once she sails on the new side within the holding angles.
      const onNew = this.twaAlongLine(line, this.holdDir, 1, wind) * b.twa > 0;
      if (onNew && Math.abs(b.twa) < START_GYBE_TWA_DEG + 5 && Math.abs(b.twa) > 60) this.holdGybe = false;
    }
    const mag = this.holdGybe ? START_GYBE_TWA_DEG : h.twa;
    this.set(this.twaAlongLine(line, this.holdDir, mag, wind));
  }

  // Another observed racing boat ahead along the line in direction dir
  // (+1 toward the committee end), close enough to need a turn-back.
  holdGapAhead(sim, b, line, dir) {
    const myU = line.along(b), myD = -line.side(b);
    for (const o of this.otherBoats(sim, b)) {
      const du = (line.along(o) - myU) * dir;
      const dd = Math.abs(-line.side(o) - myD);
      if (du > 0 && du < HOLD_GAP_M && dd < HOLD_GAP_DEPTH_M) return true;
    }
    return false;
  }

  // Point u metres from the line middle along the line (+ = committee end),
  // below metres on the pre-start side.
  linePoint(line, u, below) {
    const m = line.mid;
    return {
      x: m.x + line.tx * u - line.nx * below,
      y: m.y + line.ty * u - line.ny * below,
    };
  }

  // One decision per step, in a fixed priority order (M4). Each layer may
  // replace the TWA the lower layers chose; the highest that acts wins:
  //   1. recover if stuck (recoveryStep)
  //   2. avoid walls (wallStep; a wall tack is never postponed under Rule 13)
  //   3. keep clear: only when this bot is the keep-clear boat and a
  //      conflict is predicted (keepClearStep, bot-rules.js); during a
  //      recovery only for an urgent conflict
  //   4. follow the course or the start (courseStep)
  // A Rule 13 check sits between 3 and 2: a planned tack into another
  // boat's path waits (capped, then she bears away to pass behind).
  // Each bot decides alone, from its own state, the course, the start timer
  // and the other boats' observable position / velocity / turn rate. There
  // is no shared clock or plan between bots.
  step() {
    if (this.stopped) { this.clearPlanOverlay(); return; }
    const sim = this.driver.sim;
    const b = this.boat();
    if (!b) return;
    const results = sim.raceResults;
    const finished = !!(results && results.isFinished(b));
    // 0. Contact escape (above everything, M4): in contact with / within
    // ESCAPE_NEAR_M of another racing boat for ESCAPE_AFTER_S, steer away
    // from her position until ESCAPE_CLEAR_M clear (or ESCAPE_MAX_S). Each
    // bot steers away from the other's position, so the two go apart.
    if (this.rules && !finished && this.escapeStep(sim, b)) { this.clearPlanOverlay(); return; }
    // Penalty: the sim charged her (rules.js pending penalty): take the 360°
    // penalty turn with the same Q / E command a human uses, then sail on
    // from the heading the boat's autopilot resumes.
    if (this.penaltyActive) {
      if (b.penalty_turn) {
        // Stuck in the turn (pinned head to wind, e.g. against a wall) with
        // the penalty already cleared: stop turning and sail on (a heading
        // set ends the turn, as for a human).
        this.penaltyTurnSteps = (this.penaltyTurnSteps || 0) + 1;
        if (pendingPenaltyCount(b) === 0 && this.penaltyTurnSteps > PENALTY_TURN_STUCK_S * 30 && this.speedOf(b) < STUCK_MPS * 2) {
          this.penaltyTurnSteps = 0;
          this.penaltyActive = false;
          this.penaltyAborts = (this.penaltyAborts || 0) + 1;
          this.target = null;
        } else { this.leg = 'penalty'; this.clearPlanOverlay({ hidePaths: true }); return; }
      } else {
        this.penaltyTurnSteps = 0;
        this.penaltyActive = false;
        this.target = b.autopilot_heading_target;
      }
    }
    if (this.penaltyActive) {
      this.penaltyActive = false;
      this.target = b.autopilot_heading_target;
    } else if (!finished && this.target !== null && pendingPenaltyCount(b) > 0 && !b.penalty_turn && !this.checkUser()
      && !this.boatAlongside(sim, b) && penaltyStartOk(b.twa)) {
      // (Not while another boat is alongside: she sails clear first, so the
      // turn does not hit her again.)
      this.releaseDepower(b);
      this.driver.penaltyTurn(this.tackSign(b) > 0 ? 'cw' : 'ccw');
      this.penaltyActive = true;
      this.penalties++;
      this.leg = 'penalty';
      this.clearPlanOverlay({ hidePaths: true });
      return;
    }
    if (this.checkUser()) { this.clearPlanOverlay(); return; }
    if (finished) { this.clearPlanOverlay(); this.aim = null; this.releaseDepower(b); return this.parkStep(sim, b); }
    this.steps = (this.steps || 0) + 1;
    this._depower = false;
    this.restorePlanPaths();

    // 4. Course / start (planned, not sent).
    this._planning = true;
    this._plan = null;
    try {
      this.courseStep(sim, b);
    } finally {
      this._planning = false;
    }
    let plan = this._plan;
    this.layer = 'course';
    this.avoiding = null;
    if (plan === null) { this.clearPlanOverlay(); return; }
    const wind = this.windFrom(sim, b);
    const others = this.rules ? this.otherBoats(sim, b) : [];
    const me = snapshot(b);
    const ctx = this.markContext(sim, b);
    const snaps = others.map((o) => snapshot(o, { room: this.roomFor(sim, o, ctx) }));
    const s = this.tackSign(b);
    const recovering = !!(this.recovery && this.steps < this.recovery.until);

    // No-go zones (debug draw: boats[i].zn / bz; zoneStep; danger trade-offs).
    const seqZ = sim.startSequence;
    const racingZ = !(seqZ && seqZ.hasStarted && !seqZ.hasStarted(b));
    // Pairs (other boat ids) that were cross-ahead safe and still are under
    // the hold thresholds (bot-rules.js CROSS_AHEAD_HOLD_CLEAR_M).
    if (!this.crossAheadHeld) this.crossAheadHeld = new Set();
    const caOpts = racingZ ? { mark: ctx.mark, markDist: ctx.dMe, held: this.crossAheadHeld } : null;
    if (caOpts) {
      const next = new Set();
      for (const o of snaps) if (crossAheadSafe(me, o, wind, caOpts).ok) next.add(String(o.id));
      this.crossAheadHeld = next;
      caOpts.held = next;
    } else this.crossAheadHeld.clear();
    this.crossAheadOpts = caOpts;
    this.zones = this.rules ? noGoZones(me, snaps, wind, { mark: ctx.mark, map: sim.map, boundary: sim.boundary, crossAhead: caOpts }) : [];
    // Planned path to the strategic aim on her tack, and the one after tacking now.
    this.planPaths(sim, b, me, s, wind, snaps);
    // 3. Keep clear.
    if (snaps.length) {
      const kc = this.keepClearStep(sim, b, me, snaps, s, wind, plan, { urgentOnly: recovering, ctx });
      if (kc === null && ZONE_STEER && !this.orbiting) {
        const z = this.zoneStep(b, me, snaps, s, wind, plan);
        if (z !== null) { plan = z; this.layer = 'zone'; this.leg = 'zone'; }
      }
      // Orbiting a mark: keep clear on her tack (bear away / head up), or by
      // slowing on the orbit if keeping clear would mean tacking back.
      if (kc !== null && this.orbiting && kc * s < 0) { this._depower = true; this.layer = 'keep-clear'; this.leg = 'orbit-slow'; }
      else if (kc !== null) { plan = kc; this.layer = 'keep-clear'; }
      plan = this.rule13Filter(b, me, snaps, s, wind, plan);
      plan = this.tackAbortStep(b, me, snaps, s, wind, plan);
    }
    // 2. Walls.
    const w = this.wallStep(sim, b, me, snaps, s, wind, plan);
    if (w !== null) { plan = w; this.layer = 'wall'; }
    // Penalty pending but not on a sailing angle to start the turn (e.g.
    // running dead downwind): come up to a broad reach first.
    if (pendingPenaltyCount(b) > 0 && !penaltyStartOk(b.twa) && Math.abs(plan) > PENALTY_START_MAX_DEG && !this.nearMark(sim, b)) {
      plan = (plan >= 0 ? 1 : -1) * (PENALTY_START_MAX_DEG - 15);
      this.leg = 'penalty-setup';
    }
    // 1. Stuck recovery.
    const r = this.recoveryStep(sim, b, s, wind);
    if (r !== null) { plan = r; this.layer = 'recover'; this.leg = 'recover'; }

    if (this.rules && this.layer === 'keep-clear' && Math.abs(plan) < IRONS_MIN_TWA_DEG) plan = (plan >= 0 ? 1 : -1) * IRONS_MIN_TWA_DEG;
    if (this._depower && !b.depowered) { this.driver.apply({ type: 'depower', boatId: this.boatId }); this.depoweredByBot = true; }
    else if (!this._depower) this.releaseDepower(b);
    this.set(plan);
  }

  // Other racing boats (not finish / penalty ghosts).
  otherBoats(sim, b) {
    const out = [];
    for (const o of racingBoats(sim.players || [])) if (o !== b && Number.isFinite(o.x)) out.push(o);
    return out;
  }

  releaseDepower(b) {
    if (this.depoweredByBot && b.depowered) this.driver.apply({ type: 'depower', boatId: this.boatId });
    this.depoweredByBot = false;
  }

  // Another racing boat within PENALTY_CLEAR_M (hull to hull).
  // Also near a mark: the circle would touch it.
  escapeStep(sim, b) {
    let near = null, nearC = Infinity;
    for (const o of this.otherBoats(sim, b)) {
      const c = boatClearance(b, o);
      if (c < nearC) { nearC = c; near = o; }
    }
    if (this.escape) {
      const o = near;
      if (!o || nearC > ESCAPE_CLEAR_M || this.escape.steps++ > ESCAPE_MAX_S * 30) { this.escape = null; this.contactSteps = 0; this.target = b.autopilot_heading_target; return false; }
    } else {
      this.contactSteps = nearC < ESCAPE_NEAR_M ? (this.contactSteps || 0) + 1 : 0;
      if (this.contactSteps <= ESCAPE_AFTER_S * 30) return false;
      this.escape = { steps: 0 };
      this.escapes = (this.escapes || 0) + 1;
    }
    // Away from her position: the sailable TWA whose heading points most
    // directly away from her.
    const dx = b.x - near.x, dy = b.y - near.y;
    const wind = this.windFrom(sim, b);
    let best = 90, bestDot = -Infinity;
    for (const t of [60, 90, 120, 150, -60, -90, -120, -150]) {
      const h = headingForTwa(t, wind);
      const dot = DMath.sin(h) * dx - DMath.cos(h) * dy;
      if (dot > bestDot) { bestDot = dot; best = t; }
    }
    if (b.penalty_turn) this.penaltyActive = false;
    this.releaseDepower(b);
    this.layer = 'escape'; this.leg = 'escape'; this.aim = null;
    this.set(best);
    return true;
  }

  boatAlongside(sim, b) {
    for (const o of this.otherBoats(sim, b)) if (boatClearance(b, o) < PENALTY_CLEAR_M) return true;
    // ... or a wall (the turn would pin her against it).
    if (sim.map) {
      const halfW = sim.map.width / 2, halfH = sim.map.height / 2;
      if (halfW - Math.abs(b.x) < PENALTY_WALL_CLEAR_M || halfH - Math.abs(b.y) < PENALTY_WALL_CLEAR_M) return true;
    }
    if (sim.boundary && sim.boundary.distanceOf(b).dist < PENALTY_WALL_CLEAR_M) return true;
    return this.nearMark(sim, b);
  }

  runBerthThreat(sim, b, me, snaps, wind) {
    if (!RUN_BERTH_M || Math.abs(b.twa) <= 100 || !sim.course) return null;
    const myT = sim.course.progressFor(b).target;
    if (myT < 1) return null;
    const r = sim.course.rounding(myT - 1);
    if (!r || r.gate || !r.at) return null;
    const m = r.at;
    if (DMath.hypot(b.x - m.x, b.y - m.y) > RUN_BERTH_ZONE_M) return null;
    const others = this.otherBoats(sim, b);
    const near = snaps.filter((o, i) => sim.course.progressFor(others[i]).target === myT - 1
      && Math.abs(others[i].twa) < 100 && DMath.hypot(o.x - m.x, o.y - m.y) < RUN_BERTH_ZONE_M);
    if (!near.length) return null;
    return keepClearThreat(me, near, wind, { safe: AVOID_SAFE_M + RUN_BERTH_M, horizon: AVOID_HORIZON_S + 2 });
  }

  // The mark she is rounding next (if a mark), its index and her distance.
  markContext(sim, b) {
    const course = sim.course;
    const ctx = { mark: null, dMe: Infinity, k: -1 };
    if (!course || !course.progressFor) return ctx;
    const tgt = nextCourseTarget(course, b);
    if (tgt && tgt.kind === 'mark') { ctx.mark = tgt.at; ctx.k = tgt.k; ctx.dMe = DMath.hypot(b.x - tgt.at.x, b.y - tgt.at.y); }
    return ctx;
  }

  // Rule 18.2 for avoidance: she keeps clear of o's rounding only if she is
  // in the zone of the mark she is rounding, o is entitled to mark-room, has
  // not rounded it yet (same next mark) and is nearer to it (inside).
  roomFor(sim, o, ctx) {
    if (!ctx || !ctx.mark || ctx.dMe > RULE18_ZONE_M || !isMarkRoomEntitled(o)) return false;
    if (sim.course.progressFor(o).target !== ctx.k) return false;
    return DMath.hypot(o.x - ctx.mark.x, o.y - ctx.mark.y) < ctx.dMe;
  }

  nearMark(sim, b) {
    for (const m of sim.marks || []) {
      const a = anchorOf(m);
      if (a && DMath.hypot(a.x - b.x, a.y - b.y) < PENALTY_MARK_CLEAR_M) return true;
    }
    return false;
  }

  speedOf(b) {
    const v = b.physics_model && b.physics_model.getLinearVelocity ? b.physics_model.getLinearVelocity() : { x: 0, y: 0 };
    return DMath.hypot(v.x, v.y);
  }

  // Layer 3: keep clear of a boat she must keep clear of (Rules 10–13 by
  // rules.js on the predicted positions). Returns a TWA or null.
  keepClearStep(sim, b, me, snaps, s, wind, plan, { urgentOnly = false, ctx = null } = {}) {
    // Racing: her own turn is not predicted when finding the threat
    // (bot-rules.js keepClearThreat); before her start it still is.
    const seqKc = sim.startSequence;
    const racing = !(seqKc && seqKc.hasStarted && !seqKc.hasStarted(b));
    let threat = keepClearThreat(me, snaps, wind, { ownTurn: !racing, crossAhead: racing ? (this.crossAheadOpts || true) : null });
    // Running down from the mark she has just rounded: a wider, earlier
    // berth for boats she sees beating up to it / rounding it (within
    // RUN_BERTH_ZONE_M of it, not yet past it).
    const rb = this.runBerthThreat(sim, b, me, snaps, wind);
    if (rb && (!threat || rb.t < threat.t)) { threat = rb; this.runBerths = (this.runBerths || 0) + 1; }
    if (!threat) return null;
    if (urgentOnly && threat.t > URGENT_CONFLICT_S) return null;
    // Holding before the start: keep clear by turning back (bear away and
    // gybe) inside her own box, not by ducking on across into the next one.
    if (this.startPhase === 'hold' && sim.startSequence) {
      const line = sim.startSequence.line;
      if (!this.holdGybe) { this.holdDir = -(this.holdDir || 1); this.holdGybe = true; }
      this.avoiding = { kind: 'avoid-hold', rule: threat.rule, other: threat.other.id, t: threat.t };
      this.avoidCount++;
      this.leg = 'avoid-hold';
      if (threat.t <= SLOW_WITHIN_S) this._depower = true;
      return this.twaAlongLine(line, this.holdDir, START_GYBE_TWA_DEG, wind);
    }
    const canTack = () => !wouldTackInto(me, headingForTwa(-s * UPWIND_VMG_DEG, wind), snaps);
    const choice = this.crossChoice(b, me, threat, s, wind, ctx, canTack, snaps);
    if (choice === 'hold') { this.crossAheadHolds = (this.crossAheadHolds || 0) + 1; return null; }
    const r1013 = threat.rule === 'Rule 10' || threat.rule === 'Rule 13';
    const naturalUp = Math.abs(b.twa) < 90;
    // (Per boat: a duck that started upwind of this boat. A new threat met
    // once she is already past 90° gets no limit: she may need to bear away
    // further to get behind it.)
    const oidKc = threat.other && threat.other.id != null ? String(threat.other.id) : null;
    const duckHeld = !!(this.upwindDuck && this.upwindDuck.other === oidKc && this.steps <= this.upwindDuck.until);
    if (r1013 && racing && (naturalUp || duckHeld)) this.upwindDuck = { other: oidKc, until: this.steps + UPWIND_DUCK_HOLD_S * 30 };
    // Past 90° in a duck that started upwind: still an upwind duck (at most
    // DUCK_MAX_TWA_DEG), but no keep-clear tack from there.
    const forcedUp = !naturalUp && choice !== 'duck' && r1013 && racing && duckHeld;
    // A duck she chose upwind stays an upwind duck while she bears away
    // past 90° (else the off-wind branch bore her away to 175° and gybed).
    // (A lee-bow tack that waited until the conflict was 3 s away, holding
    // her course, fell back to a duck too late whenever the tack had become
    // unsafe by then: scenario 28 fluid seeds 2 and 3. She tacks as soon as
    // she chooses to.)
    const upwind = naturalUp || choice === 'duck' || forcedUp;
    // The duck follows the planned path's wrap round this boat's meeting
    // circle (active, on this tack, not blocked) instead of her stern point.
    const pa = this.path, oid = threat.other && threat.other.id != null ? String(threat.other.id) : null;
    const pathAim = pa && !pa.blocked && pa.s === s && pa.detours > 0 && oid !== null && pa.active && pa.active[oid] && pa.sides && pa.sides[oid]
      ? this.pathLookahead({ x: me.x, y: me.y }) : null;
    if (pathAim) this.pathDucks = (this.pathDucks || 0) + 1;
    let act = avoidAction(me, threat, s, wind, { upwind, planTwa: plan, canTack: forcedUp ? () => false : canTack, choice, pathAim });
    if (forcedUp && !act.tack && s * act.twa >= DUCK_MAX_TWA_DEG - 1e-6) {
      const hc = headUpClear(me, [threat.other], headingForTwa(act.twa, wind), { crossAhead: racing ? (this.crossAheadOpts || true) : null, windFromDeg: wind });
      if (!hc.ok && hc.minClear < DUCK_DEEPER_BELOW_M) {
        act = avoidAction(me, threat, s, wind, { upwind: false, planTwa: plan, canTack, choice, pathAim });
        this.deepDucks = (this.deepDucks || 0) + 1;
      }
    }
    // Risk trade-off: never execute a lower-danger maneuver (e.g. Rule 10/11
    // duck or luff, danger 2) that drives the boat into a higher-danger zone
    // (e.g. room boundary or wall, danger 4). Pick a lower-danger alternative.
    const tDanger = threatDanger(threat.rule);
    const v = Math.max(this.speedOf(b), 1.5);
    const higherDanger = (tw) => maxZoneDanger(me, headingForTwa(tw, wind), v, this.zones, { look: AVOID_HORIZON_S, minDanger: tDanger + 1 });
    // Head up instead of ducking (on): the highest HEAD_UP_TWAS_DEG below
    // the duck's TWA that is clear of every boat (or where every conflict is
    // opening) and leads into no higher-danger zone.
    if (upwind && racing && r1013 && !act.tack && s * act.twa > HEAD_UP_TWAS_DEG[0]) {
      const held = !!(this.threadUp && this.steps <= this.threadUp.until);
      for (const tw of HEAD_UP_TWAS_DEG) {
        if (tw >= s * act.twa) break;
        if (higherDanger(s * tw) > tDanger) continue;
        if (!headUpClear(me, snaps, headingForTwa(s * tw, wind), { extra: held ? 0 : HEAD_UP_ENTER_EXTRA_M, crossAhead: racing ? (this.crossAheadOpts || true) : null, windFromDeg: wind }).ok) continue;
        act = { kind: threat.rule === 'Rule 13' ? 'avoid-13-up' : 'avoid-10-up', twa: s * tw, aim: act.aim, depower: false, tack: false };
        this.threadUp = { until: this.steps + THREAD_HOLD_S * 30, twa: tw };
        this.threadUps = (this.threadUps || 0) + 1;
        break;
      }
    }
    // Last check on a keep-clear course on this tack (racing, Rules 10 / 13):
    // if it still runs her within DUCK_DEEPER_BELOW_M of the boat she keeps
    // clear of (e.g. steering for the stern of a boat still far off on a
    // converging course), take the heading on this tack (KEEP_CLEAR_RESCUE_TWAS_DEG)
    // that keeps the most clearance from it; heading up there means letting
    // her pass ahead, so she eases the sails.
    if (racing && r1013 && !act.tack && s * act.twa > 0) {
      const clr = (tw) => headUpClear(me, [threat.other], headingForTwa(tw, wind), { crossAhead: racing ? (this.crossAheadOpts || true) : null, windFromDeg: wind }).minClear;
      const now = clr(act.twa);
      if (now < DUCK_DEEPER_BELOW_M) {
        let best = act.twa, bestC = now;
        for (const tw of KEEP_CLEAR_RESCUE_TWAS_DEG) {
          if (higherDanger(s * tw) > tDanger) continue;
          const cc = clr(s * tw);
          if (cc > bestC + 0.5) { best = s * tw; bestC = cc; }
        }
        if (best !== act.twa) {
          act = { kind: act.kind, twa: best, aim: act.aim, depower: Math.abs(best) <= 60, tack: false };
          this.keepClearRescues = (this.keepClearRescues || 0) + 1;
        }
      }
    }
    if (higherDanger(act.twa) > tDanger) {
      const tackTwa = -s * (upwind ? UPWIND_VMG_DEG : DOWNWIND_VMG_DEG);
      const luffTwa = s * LUFF_TWA_DEG;
      if (upwind && canTack() && higherDanger(tackTwa) <= tDanger) {
        act = { kind: 'avoid-boundary-tack', twa: tackTwa, aim: act.aim, depower: false, tack: true };
      } else if (upwind && higherDanger(luffTwa) <= tDanger) {
        act = { kind: 'avoid-boundary-luff', twa: luffTwa, aim: act.aim, depower: true, tack: false };
      } else if (higherDanger(tackTwa) <= tDanger) {
        act = { kind: 'avoid-boundary-tack', twa: tackTwa, aim: act.aim, depower: false, tack: true };
      } else {
        // Fallback: choose the heading with the lowest maxZoneDanger.
        let bestTwa = act.twa, bestD = higherDanger(act.twa);
        for (const cand of [tackTwa, luffTwa, s * UPWIND_VMG_DEG, s * DOWNWIND_VMG_DEG, -s * DOWNWIND_VMG_DEG]) {
          const d = maxZoneDanger(me, headingForTwa(cand, wind), v, this.zones, { look: AVOID_HORIZON_S });
          if (d < bestD) { bestD = d; bestTwa = cand; }
        }
        const isTack = (bestTwa >= 0 ? 1 : -1) !== s;
        act = { kind: isTack ? 'avoid-boundary-tack' : 'avoid-boundary-luff', twa: bestTwa, aim: act.aim, depower: !isTack, tack: isTack };
      }
    }
    this.avoiding = { kind: act.kind, rule: threat.rule, other: threat.other.id, t: threat.t };
    this.avoidCount++;
    this.leg = act.kind;
    if (act.tack) { this.tacks++; this.reason = 'keep clear'; }
    if (act.depower) this._depower = true;
    return act.tack ? act.twa : this.markGuard(sim, me, act.twa, wind);
  }

  // A keep-clear course (e.g. running down to pass astern of a boat) must not
  // run her into a mark: if the next MARK_GUARD_LEN_M along it pass within
  // MARK_GUARD_M of a mark, the nearest course on the same tack (a few degrees
  // off, up to MARK_GUARD_MAX_DEG) that clears every mark is used instead
  // (sweep 'boxes 6 m closer': a Rule 11 run-down touched the windward mark).
  markGuard(sim, me, twa, wind) {
    const marks = [];
    for (const m of sim.marks || []) {
      const a = anchorOf(m);
      if (a && DMath.hypot(a.x - me.x, a.y - me.y) < MARK_GUARD_LEN_M + MARK_GUARD_M) marks.push(a);
    }
    if (!marks.length || !Number.isFinite(twa)) return twa;
    const side = twa >= 0 ? 1 : -1;
    const clear = (tw) => {
      const h = headingForTwa(tw, wind);
      const ux = DMath.sin(h), uy = -DMath.cos(h);
      for (const a of marks) {
        const dx = a.x - me.x, dy = a.y - me.y;
        const along = Math.min(Math.max(dx * ux + dy * uy, 0), MARK_GUARD_LEN_M);
        if (DMath.hypot(dx - ux * along, dy - uy * along) < MARK_GUARD_M) return false;
      }
      return true;
    };
    if (clear(twa)) return twa;
    for (let d = 5; d <= MARK_GUARD_MAX_DEG; d += 5) {
      for (const sg of [1, -1]) {
        const m = Math.abs(twa) + sg * d;
        if (m < 50 || m > 175) continue;
        if (clear(side * m)) { this.markGuards = (this.markGuards || 0) + 1; return side * m; }
      }
    }
    return twa;
  }

  // Upwind port / starboard give-way choice for the port boat (Rule 10,
  // she is on port, the other boat on starboard), from what she sees:
  //   tack: the Rule 13 check says a tack is safe and either she reaches the
  //         crossing more than CROSS_LEE_BOW_LEAD_S before the starboard
  //         boat (just short of crossing: she tacks onto her lee bow, clear
  //         ahead and to leeward), or she is near or past the starboard
  //         layline to the windward mark (the tack fetches it);
  //   duck: otherwise (level or behind): bear away astern, at most
  //         DUCK_MAX_TWA_DEG, slowing if that is not enough.
  // (Crossing ahead with a safe margin raises no threat at all.) The choice
  // is kept for the encounter (CROSS_CHOICE_HOLD_S after she last saw the
  // threat) so it does not flip. Returns 'tack' | 'duck' | null.
  crossChoice(b, me, threat, s, wind, ctx, canTack, snaps = []) {
    const o = threat.other;
    if (threat.rule !== 'Rule 10' || s <= 0 || headingTwa(o.hull_angle, wind) >= 0) return null;
    // Racing only: before her start the holding / approach logic keeps clear.
    const seq = this.driver.sim && this.driver.sim.startSequence;
    if (seq && !seq.hasStarted(b)) return null;
    // Hold and cross ahead (replay europe-1-myba50b2-1, scenario 39): if
    // holding her course she crosses well ahead of the starboard bow
    // (bot-rules.js crossAheadSafe), hold, whatever a third boat nearby
    // does. Normally keepClearThreat raises no threat at all then; this
    // covers a threat raised some other way.
    if (Math.abs(b.twa) < 90 && crossAheadSafe(me, o, wind, this.crossAheadOpts || {}).ok) {
      this.kcChoice = null;
      this.crossChoices = this.crossChoices || {};
      this.crossChoices.hold = (this.crossChoices.hold || 0) + 1;
      return 'hold';
    }
    // One-on-one only: with a third boat within CROSS_SOLO_RADIUS_M of her
    // (or of the starboard boat) she keeps clear with the plain M4 logic,
    // re-judged every step against every boat, and drops any held choice.
    // (Holding a lee-bow tack or a duck for one boat made her react late
    // to the others in the three-bot race.)
    for (const q of snaps) {
      if (q.id === o.id) continue;
      if (DMath.hypot(q.x - me.x, q.y - me.y) < CROSS_SOLO_RADIUS_M || DMath.hypot(q.x - o.x, q.y - o.y) < CROSS_SOLO_RADIUS_M) { this.kcChoice = null; return null; }
    }
    const c = this.kcChoice;
    if (c && c.other === o.id && this.steps <= c.until) {
      c.until = this.steps + CROSS_CHOICE_HOLD_S * 30;
      return c.kind;
    }
    if (Math.abs(b.twa) >= 90) return null;
    let kind = 'duck';
    let fetch = false;
    if (canTack()) {
      const lead = crossingLead(me, o);
      if (ctx && ctx.mark) {
        const tm = twaToward({ x: me.x, y: me.y }, ctx.mark, wind);
        fetch = tm < 0 && -tm >= UPWIND_VMG_DEG - CROSS_LAYLINE_NEAR_DEG && -tm < 90;
      }
      const v = Math.max(this.speedOf(b), 1.5);
      const duckHitsBoundary = maxZoneDanger(me, headingForTwa(s * 80, wind), v, this.zones, { look: AVOID_HORIZON_S, minDanger: DANGER_BOUNDARY }) >= DANGER_BOUNDARY;
      const tackHitsBoundary = maxZoneDanger(me, headingForTwa(-s * UPWIND_VMG_DEG, wind), v, this.zones, { look: AVOID_HORIZON_S, minDanger: DANGER_BOUNDARY }) >= DANGER_BOUNDARY;
      if (fetch || (lead !== null && lead > CROSS_LEE_BOW_LEAD_S) || (duckHitsBoundary && !tackHitsBoundary)) kind = 'tack';
    }
    this.kcChoice = { other: o.id, kind, fetch: kind === 'tack' && fetch, until: this.steps + CROSS_CHOICE_HOLD_S * 30 };
    this.crossChoices = this.crossChoices || {};
    this.crossChoices[kind] = (this.crossChoices[kind] || 0) + 1;
    return kind;
  }

  planPaths(sim, b, me, s, wind, snaps) {
    const aim = this.strategicAim;
    // A line target (windward mark) round the aim: both paths end where they cross it.
    const tgt = this.aimLine || aim;
    this.pathTackSafe = false;
    this.pathHyst = PATH_TACK_HYST_M;
    if (!aim || this.stopped || !Number.isFinite(aim.x)) { this.path = null; this.pathTack = null; return; }
    // Her own speed, low-passed (arrival time along the path = distance /
    // this, so the meeting circle does not jump with every speed wobble),
    // and the side she wrapped each boat on last step (kept unless it is no
    // longer sailable: commit, no flip-flopping between ducking sides).
    const v = DMath.hypot(me.vx || 0, me.vy || 0);
    const vNow = Number.isFinite(v) && v > PATH_SPEED_MIN_MPS ? v : PATH_SPEED_MIN_MPS;
    this.pathSpeed = Number.isFinite(this.pathSpeed) ? this.pathSpeed + (vNow - this.pathSpeed) * PATH_SPEED_LP : vNow;
    const sides = this.path && this.path.sides && this.path.s === s ? this.path.sides : null;
    const active = this.path && this.path.active && this.path.s === s ? this.path.active : null;
    const opts = { vmgDeg: UPWIND_VMG_DEG, wallMarginM: WALL_MARGIN_M, boundary: sim.boundary, speed: this.pathSpeed, sides, active };
    const p = { x: me.x, y: me.y };
    const beating = Math.abs(b.twa) < 90;
    // Committed to a wrap (a duck on this tack): tack only for a clear gain.
    this.path = planPath(p, tgt, wind, s, this.zones, sim.map, opts);
    this.pathHyst = this.path.detours > 0 ? PATH_TACK_HYST_M : PATH_TACK_HYST0_M;
    // After tacking from port she is on starboard: the Rule 10 zones of the
    // boats she keeps clear of now (starboard tackers) no longer apply to her.
    const tz = s > 0 ? this.zones.filter((z) => !(z.kind === 'row' && z.rule === 'Rule 10')) : this.zones;
    this.pathTack = this.path.upwind && beating ? planPath(p, tgt, wind, -s, tz, sim.map, { ...opts, sides: null, active: this.path && this.path.active ? this.path.active : null }) : null;
    if (this.pathTack) {
      // The tack now is on top of the post-tack path's own tacks, and only
      // counts when Rule 13 lets her tack here.
      this.pathTack.tacks++;
      this.pathTack.eff += PATH_TACK_COST_M;
      this.pathTackSafe = !(snaps && snaps.length && wouldTackInto(me, headingForTwa(-s * UPWIND_VMG_DEG, wind), snaps));
    }
  }

  // PATH_FOLLOW: point PATH_LOOKAHEAD_M along the planned path, or null.
  pathLookahead(p) {
    const pts = this.path && this.path.pts;
    if (!pts || pts.length < 2) return null;
    let left = PATH_LOOKAHEAD_M;
    for (let i = 1; i < pts.length; i++) {
      const a = i === 1 ? p : pts[i - 1], q = pts[i];
      const L = DMath.hypot(q.x - a.x, q.y - a.y);
      if (L >= left) return { x: a.x + (q.x - a.x) * left / L, y: a.y + (q.y - a.y) * left / L };
      left -= L;
    }
    return pts[pts.length - 1];
  }

  // Heading selection against the no-go zones, in a crowd only: when the
  // planned heading (toward the waypoint or the strategic aim) runs into a
  // right-of-way boat's or the mark-room zone within ZONE_LOOK_S, the
  // nearest TWA on the same tack (ZONE_MIN_TWA_DEG..ZONE_MAX_TWA_DEG) that
  // stays out of them all and off the walls. Never a tack (those stay with
  // rule13Filter); null to keep the plan.
  zoneStep(b, me, snaps, s, wind, plan) {
    if (b.tacking || pendingPenaltyCount(b) > 0) return null;
    // Racing only: before her start the holding / approach logic keeps clear.
    const seq = this.driver.sim && this.driver.sim.startSequence;
    if (seq && !seq.hasStarted(b)) return null;
    if ((plan >= 0 ? 1 : -1) !== s) return null;
    let near = 0;
    for (const q of snaps) if (DMath.hypot(q.x - me.x, q.y - me.y) < CROSS_SOLO_RADIUS_M) near++;
    if (near < ZONE_CROWD_N) return null;
    // Rule 10 only: port keeps clear of a starboard boat (on port herself).
    const zs = this.zones.filter((z) => z.kind === 'row' && z.rule === 'Rule 10' && s > 0);
    if (!zs.length) return null;
    const v = Math.max(this.speedOf(b), 1.5);
    if (!zoneHit(me, headingForTwa(plan, wind), v, zs)) return null;
    const m0 = Math.abs(plan);
    for (let dm = ZONE_TWA_STEP_DEG; dm <= ZONE_MAX_TWA_DEG - ZONE_MIN_TWA_DEG; dm += ZONE_TWA_STEP_DEG) {
      for (const m of [m0 + dm]) {   // bear away only (heading up into a crowd made it worse)
        if (m < ZONE_MIN_TWA_DEG || m > ZONE_MAX_TWA_DEG) continue;
        if (!zoneHit(me, headingForTwa(s * m, wind), v, zs) && !zoneHit(me, headingForTwa(s * m, wind), v, this.zones, { kinds: ['wall'] })) {
          this.zoneSteers = (this.zoneSteers || 0) + 1;
          return s * m;
        }
      }
    }
    return null;
  }

  // Rule 13: a planned tack (upwind, onto the other side) that would put
  // her in another boat's path waits; after TACK_WAIT_MAX_S she bears away
  // to pass behind the boat in the way. Returns the TWA.
  rule13Filter(b, me, snaps, s, wind, plan) {
    // After her start: any tack or gybe she plans (course, rounding, orbit);
    // before it (holding turn-backs in her box): upwind tacks only.
    const seq = this.driver.sim && this.driver.sim.startSequence;
    const racing = !seq || seq.hasStarted(b);
    // (Before it, also tacks up from a broad reach, or every turn, made the
    // 'boxes' / mirrored sweep variants much worse: corners, mark touches.)
    const turnBack = plan * s < 0 && !b.tacking && (racing || (Math.abs(plan) < 90 && Math.abs(b.twa) < 90));
    // A tack/gybe that avoids a higher-danger zone (level 4 boundary/wall)
    // is never postponed for a lower-danger boat (level 2 Rule 10/11/13).
    if (plan * s < 0 && this.zones && this.zones.length) {
      const v = Math.max(this.speedOf(b), 1.5);
      const stayTwa = s * Math.abs(plan);
      const stayDanger = Math.max(
        maxZoneDanger(me, headingForTwa(stayTwa, wind), v, this.zones, { look: WALL_LOOK_S + 2, minDanger: DANGER_BOUNDARY }),
        maxZoneDanger(me, b.hull_angle, v, this.zones, { look: WALL_LOOK_S + 2, minDanger: DANGER_BOUNDARY })
      );
      const planDanger = maxZoneDanger(me, headingForTwa(plan, wind), v, this.zones, { look: WALL_LOOK_S + 2, minDanger: DANGER_BOUNDARY });
      if (stayDanger >= DANGER_BOUNDARY && planDanger < stayDanger) {
        this.tackWait = 0;
        return plan;
      }
    }
    // Just backed out of a tack (tackAbortStep): stay on this tack a while.
    if (this.abortHold && this.steps < this.abortHold.until && this.abortHold.side === s && plan * s < 0
      && !(this.driver.sim && this.nearMark(this.driver.sim, b))) {
      this.tackRefused++;
      return s * Math.max(Math.abs(plan), TACK_ABORT_TWA_DEG);
    }
    if (!turnBack) { this.tackWait = 0; return plan; }
    if (!wouldTackInto(me, headingForTwa(plan, wind), snaps)) { this.tackWait = 0; return plan; }
    this.tackRefused++;
    this.tackWait = (this.tackWait || 0) + 1;
    let out = s * Math.abs(plan);
    if (this.tackWait > TACK_WAIT_MAX_S * 30) out = s * Math.max(Math.abs(plan), UPWIND_VMG_DEG + 25);
    return out;
  }

  // Tack abort. A tack she started when the way looked clear can find a
  // boat in the way a moment later (a gust, a boat speeding up). Until she
  // is TACK_ABORT_PAST_DEG past head to wind she bears back onto the tack
  // she came from (keeping or regaining her rights there) instead of
  // completing the tack in front of her; then holds that tack for
  // TACK_ABORT_HOLD_S (abortHold) so she does not turn straight back.
  // Her own state only: her turn, her tack, what she sees of the others.
  tackAbortStep(b, me, snaps, s, wind, plan) {
    const twa = Math.abs(b.twa);
    // Track her own tack: from the step she turns up for the other side.
    if (this.turnFrom === undefined) this.turnFrom = null;
    if (this.turnFrom === null) {
      if (plan * s < 0 && twa < 90 && Math.abs(plan) < 90) this.turnFrom = s;
    } else if (s !== this.turnFrom ? twa >= TACK_ABORT_DONE_DEG : plan * s >= 0) {
      this.turnFrom = null;
    }
    if (this.turnFrom === null || s === this.turnFrom || twa > TACK_ABORT_PAST_DEG) return plan;
    // Not by a mark: backing out of a rounding tack sails her into it.
    if (this.driver.sim && this.nearMark(this.driver.sim, b)) return plan;
    // Past head to wind on the new tack: would finishing it put her in a
    // boat's way?
    const onto = headingForTwa(s * UPWIND_VMG_DEG, wind);
    // A boat on the other tack in her way on the new one (she would be
    // the keep-clear boat), and going back runs into nobody she would not
    // meet anyway (e.g. not a keep-clear tack away from the boat she was
    // avoiding).
    const back = headingForTwa(-s * TACK_ABORT_TWA_DEG, wind);
    let inWay = false;
    for (const o of snaps) {
      const newC = wouldTackInto(me, onto, [o]);
      const backC = wouldTackInto(me, back, [o]);
      if (backC && !newC) return plan;
      if (newC && headingTwa(o.hull_angle, wind) * s < 0) inWay = true;
    }
    if (!inWay) return plan;
    this.tackAborts = (this.tackAborts || 0) + 1;
    this.abortHold = { side: this.turnFrom, until: this.steps + TACK_ABORT_HOLD_S * 30 };
    this.turnFrom = null;
    this.layer = 'keep-clear'; this.leg = 'tack-abort';
    this._depower = true;
    return -s * TACK_ABORT_TWA_DEG;
  }

  // Layer 2: walls. If the planned course would bring her within
  // WALL_GUARD_M of a side wall within WALL_LOOK_S, turn away: upwind tack
  // (never postponed; if the tack is blocked by a boat, bear away along the
  // wall instead), downwind gybe. Bottom wall: reach along it, climbing.
  // Returns a TWA or null.
  wallStep(sim, b, me, snaps, s, wind, plan) {
    const f = windFrame(wind);
    const halfW = sim.map.width / 2 - 2, halfH = sim.map.height / 2 - 2;
    const h = headingForTwa(plan, wind);
    const dx = DMath.sin(h), dy = -DMath.cos(h);
    const v = Math.max(this.speedOf(b), 1.5);
    // Virtual room boundary (danger 4): always turn away before crossing it.
    if (sim.boundary && Number.isFinite(sim.boundary.x)) {
      const bx = sim.boundary.x;
      const yMin = Number.isFinite(sim.boundary.yMin) ? sim.boundary.yMin : -Infinity;
      const yMax = Number.isFinite(sim.boundary.yMax) ? sim.boundary.yMax : Infinity;
      const x3 = b.x + dx * v * WALL_LOOK_S;
      const y3 = b.y + dy * v * WALL_LOOK_S;
      const inBand = (b.y >= yMin && b.y <= yMax) || (y3 >= yMin && y3 <= yMax);
      const alreadyNear = inBand && Math.abs(b.x) > bx - WALL_GUARD_M && Math.sign(b.x) * dx > -0.05;
      const headingOut = inBand && Math.abs(x3) > bx - WALL_GUARD_M && Math.abs(x3) > Math.abs(b.x) - 1e-9;
      if (alreadyNear || headingOut) {
        const sideOut = Math.abs(x3) >= Math.abs(b.x) ? Math.sign(x3 || b.x || 1) : Math.sign(b.x || 1);
        const away = (mag) => {
          const d1 = DMath.sin(headingForTwa(mag, wind)) * (-sideOut);
          const d2 = DMath.sin(headingForTwa(-mag, wind)) * (-sideOut);
          return d1 >= d2 ? mag : -mag;
        };
        if (Math.abs(plan) < 90) {
          const onto = away(UPWIND_VMG_DEG);
          if ((onto >= 0 ? 1 : -1) !== s) { this.tacks++; this.reason = 'boundary'; }
          return onto;
        }
        const onto = away(DOWNWIND_VMG_DEG);
        if ((onto >= 0 ? 1 : -1) !== s) { this.gybes++; this.reason = 'boundary'; }
        return onto;
      }
    }
    const c = b.x * f.nx + b.y * f.ny, a = b.x * f.ux + b.y * f.uy;
    const c3 = c + (dx * f.nx + dy * f.ny) * v * WALL_LOOK_S;
    const a3 = a + (dx * f.ux + dy * f.uy) * v * WALL_LOOK_S;
    const ps = plan >= 0 ? 1 : -1;          // planned side (+1 port heads +n)
    if (Math.abs(c3) > halfW - WALL_GUARD_M && Math.sign(c3) === ps && Math.abs(c3) > Math.abs(c) - 1e-9) {
      if (Math.abs(plan) < 90) {
        const onto = -ps * UPWIND_VMG_DEG;
        if (!b.tacking && snaps.length && wouldTackInto(me, headingForTwa(onto, wind), snaps)) return ps * WALL_ALONG_TWA_DEG;
        if (ps === s) { this.tacks++; this.reason = 'side wall'; }
        return onto;
      }
      if (ps === s) { this.gybes++; this.reason = 'side wall'; }
      return -ps * DOWNWIND_VMG_DEG;
    }
    if (a3 < -(halfH - WALL_GUARD_M) && a3 < a && Math.abs(plan) > 90) return ps * START_HOLD_CLIMB_TWA_DEG;
    return null;
  }

  // Layer 1: stuck detector and recovery. Stuck: no progress (≥
  // STUCK_PROGRESS_M) toward her aim point in STUCK_WINDOW_S, or slower
  // than STUCK_MPS within STUCK_WALL_M of a wall for STUCK_SLOW_S. Recovery:
  // a beam reach away from the nearest wall (or on her tack) for
  // RECOVERY_S. Returns a TWA or null.
  recoveryStep(sim, b, s, wind) {
    if (this.recovery && this.steps < this.recovery.until) return this.recovery.twa;
    if (this.recovery) { this.recovery = null; this.progress = []; this.slowSteps = 0; }
    const f = windFrame(wind);
    const halfW = sim.map.width / 2 - 2, halfH = sim.map.height / 2 - 2;
    const c = b.x * f.nx + b.y * f.ny, a = b.x * f.ux + b.y * f.uy;
    const wallDist = Math.min(halfW - Math.abs(c), halfH - Math.abs(a));
    this.slowSteps = (wallDist < STUCK_WALL_M && this.speedOf(b) < STUCK_MPS) ? (this.slowSteps || 0) + 1 : 0;
    let stuck = this.slowSteps > STUCK_SLOW_S * 30;
    // Progress toward the aim point, sampled once a second (not while
    // holding before the start: the holding aim moves on purpose).
    if (!this.progress) this.progress = [];
    const aim = this.steerAim();
    if (aim && this.startPhase !== 'hold' && this.steps % 30 === 0) {
      const d = DMath.hypot(aim.x - b.x, aim.y - b.y);
      this.progress.push({ d, x: aim.x, y: aim.y, v: this.speedOf(b) });
      const n = STUCK_WINDOW_S;
      if (this.progress.length > n) this.progress.shift();
      if (this.progress.length === n) {
        const p0 = this.progress[0];
        const sameAim = DMath.hypot(p0.x - aim.x, p0.y - aim.y) < 5;
        // Slow as well: a boat sailing fast but not closing (e.g. beating
        // past a layline) is the course logic's business, not stuck.
        let vSum = 0;
        for (const q of this.progress) vSum += q.v;
        if (sameAim && p0.d - d < STUCK_PROGRESS_M && d > 6 && vSum / n < STUCK_SLOW_MEAN_MPS) stuck = true;
      }
    } else if (!aim || this.startPhase === 'hold') this.progress = [];
    if (!stuck) return null;
    // Beam reach toward the middle (positive TWA heads +n).
    let twa = (c > 0 ? -1 : 1) * 90;
    if (halfW - Math.abs(c) < STUCK_WALL_M) twa = (c > 0 ? -1 : 1) * 90;
    else if (halfH + a < STUCK_WALL_M) twa = s * START_HOLD_CLIMB_TWA_DEG;     // bottom wall: climb off
    else if (halfH - a < STUCK_WALL_M) twa = s * START_HOLD_DROP_TWA_DEG;      // top wall: drop off
    this.recovery = { until: this.steps + RECOVERY_S * 30, twa };
    this.recoveries = (this.recoveries || 0) + 1;
    this.rounding = false;
    this.roundLost = this.roundLost || false;
    return twa;
  }

  // Course (M1) / start (M3) decision for this step (set() is planned).
  courseStep(sim, b) {
    const course = sim.course;
    const seq = sim.startSequence;
    if (seq && !seq.hasStarted(b)) return this.startStep(sim, b, seq);
    const tgt = nextCourseTarget(course, b);
    if (!tgt) { this.aim = null; return; }
    const p = { x: b.x, y: b.y };

    // Just rounded a mark (course progress counts it): while within
    // ROUND_EXIT_CLEAR_M of it, leave it on the rounding side toward the next
    // target (exit point ROUND_EXIT_CLEAR_M along the new leg, ROUND_OFFSET_M
    // out), so she does not swing back across its midpoint ray and un-round
    // it (she then went round again for ever).
    {
      const k0 = course.progressFor(b).target - 1;
      const pr = k0 >= 0 ? course.rounding(k0) : null;
      if (pr && !pr.gate && pr.side && pr.at && DMath.hypot(p.x - pr.at.x, p.y - pr.at.y) < ROUND_EXIT_CLEAR_M) {
        let nx = tgt.at.x - pr.at.x, ny = tgt.at.y - pr.at.y; const nl = DMath.hypot(nx, ny) || 1; nx /= nl; ny /= nl;
        const sg = pr.side === PORT ? 1 : -1;
        const exit = { x: pr.at.x + nx * ROUND_EXIT_CLEAR_M + sg * ny * ROUND_OFFSET_M, y: pr.at.y + ny * ROUND_EXIT_CLEAR_M - sg * nx * ROUND_OFFSET_M };
        this.rounding = false;
        return this.sailTo(sim, b, exit);
      }
      if (pr && pr.gate && gateTurnsBack(pr)) {
        const sFar = (p.x - pr.at.x) * pr.nx + (p.y - pr.at.y) * pr.ny;
        if (this.gateExitK !== k0) {
          this.gateExitK = k0;
          const da = DMath.hypot(p.x - pr.a.x, p.y - pr.a.y);
          const db = DMath.hypot(p.x - pr.b.x, p.y - pr.b.y);
          const committed = this.gateK === k0 && (this.gateMark === 0 || this.gateMark === 1) ? this.gateMark : null;
          this.gateExitMark = committed !== null && Math.abs(da - db) < 4 ? committed : (da <= db ? 0 : 1);
        }
        const idx = this.gateExitMark;
        const M = idx === 0 ? pr.a : pr.b;
        const O = idx === 0 ? pr.b : pr.a;
        const ox = (M.x - O.x) / pr.len, oy = (M.y - O.y) / pr.len;
        const out = (p.x - M.x) * ox + (p.y - M.y) * oy;
        const dM = DMath.hypot(p.x - M.x, p.y - M.y);
        if (dM < ROUND_EXIT_CLEAR_M + pr.len && sFar > -1.5 && (out < ROUND_OFFSET_M * 0.6 || sFar > 0)) {
          this.rounding = false;
          if (out < ROUND_OFFSET_M * 0.5) {
            const corner = {
              x: M.x + ox * ROUND_OFFSET_M + pr.nx * (ROUND_OFFSET_M * 0.8),
              y: M.y + oy * ROUND_OFFSET_M + pr.ny * (ROUND_OFFSET_M * 0.8),
            };
            return this.sailTo(sim, b, corner, { rounding: true });
          }
          const exit = {
            x: M.x + ox * (ROUND_OFFSET_M + 2) - pr.nx * ROUND_OFFSET_M,
            y: M.y + oy * (ROUND_OFFSET_M + 2) - pr.ny * ROUND_OFFSET_M,
          };
          return this.sailTo(sim, b, exit, { rounding: true });
        }
      }
    }
    // Mark rounding: approach the side waypoint; close to it, carry on to
    // the waypoint beyond the mark (past the midpoint ray) so the mark is
    // left on the required side and counted as rounded.
    if (tgt.kind === 'mark') {
      if (this.roundK !== tgt.k) { this.roundK = tgt.k; this.rounding = false; this.roundFrom = null; this.roundLost = false; this.lineFrom = null; this.roundLine = false; }
      // Rounding progress per mark: circling (rounding too long) or lost to
      // a penalty turn: rebuild the side waypoint from where she is now and
      // approach it close before rounding again.
      if (this.rounding && !this.roundLost && (this.steps - this.roundStart) > ROUND_MAX_S * 30
        && DMath.hypot(p.x - tgt.at.x, p.y - tgt.at.y) < ORBIT_REGION_M) {
        this.orbitWanted = true;
      } else if (this.rounding && (this.roundLost || (this.steps - this.roundStart) > ROUND_MAX_S * 30)) {
        this.rounding = false;
        this.roundFrom = { x: p.x, y: p.y };
        this.roundRebuilds = (this.roundRebuilds || 0) + 1;
      }
      if (!this.rounding && this.roundLost && !this.penaltyActive) { this.roundFrom = { x: p.x, y: p.y }; }
      this.roundLost = false;
      // Rule 18: wider while a nearby boat is entitled to mark-room.
      const extra = this.rules ? markRoomOffset(b, this.otherBoats(sim, b), tgt.at) : 0;
      // Orbit (course.js rounding rule): the mark counts once the bearing
      // from the mark to her, integrated inside the zone in the rounding
      // direction from the incoming ray, reaches roundedDeg. Inside the
      // zone with the count not reached and either behind (swept < 0: wrong
      // side) or a rounding that went on too long: go round the mark in the
      // rounding direction only (pure pursuit of a point ORBIT_LEAD_DEG ahead
      // on a circle round it), so the count only grows: from the wrong side
      // that takes her back below the mark on the approach side first.
      {
        const prog = course.progressFor(b);
        const tr = prog.trackers && prog.trackers.get(tgt.k);
        const dM = DMath.hypot(p.x - tgt.at.x, p.y - tgt.at.y);
        if (this.sweptK !== tgt.k) { this.sweptK = tgt.k; this.sweptMax = -Infinity; }
        if (tr && tr.entered) this.sweptMax = Math.max(this.sweptMax, tr.swept);
        // Going back round the wrong way (count unwinding) also starts it.
        const unwinding = tr && tr.entered && tr.swept < this.sweptMax - ORBIT_UNWIND_DEG;
        if (!tr || tr.rounded || dM > ORBIT_REGION_M) this.orbiting = false;
        else if (tr.entered && (tr.swept < 0 || unwinding || this.orbitWanted)) this.orbiting = true;
        this.orbitWanted = false;
        // Close to the mark and nearly stopped (no steerage to go round it):
        // first get moving on a beam reach away from it, then orbit.
        if (tr && tr.entered && !tr.rounded) {
          const v = this.speedOf(b);
          if (!this.orbitKick && dM < ORBIT_SLOW_NEAR_M && v < ORBIT_SLOW_MPS) this.orbitKick = { until: this.steps + ORBIT_KICK_MAX_S * 30 };
          if (this.orbitKick && (v > ORBIT_KICK_GO_MPS || this.steps > this.orbitKick.until || dM > ORBIT_REGION_M)) { this.orbitKick = null; this.orbiting = true; }
          if (this.orbitKick) {
            const wind = this.windFrom(sim, b);
            let best = 90, bestDot = -Infinity;
            for (const sn of [1, -1]) {
              const h = headingForTwa(sn * 90, wind);
              const dot = DMath.sin(h) * (p.x - tgt.at.x) - DMath.cos(h) * (p.y - tgt.at.y);
              if (dot > bestDot) { bestDot = dot; best = sn * 90; }
            }
            this.rounding = false; this.roundFrom = null; this.leg = 'round-kick';
            this.kicks = (this.kicks || 0) + 1;
            this.set(best);
            return;
          }
        } else this.orbitKick = null;
        if (this.orbiting) {
          const sg = tgt.side === PORT ? 1 : -1;
          const brg = DMath.atan2(p.y - tgt.at.y, p.x - tgt.at.x) + sg * ORBIT_LEAD_DEG / DEG;
          const R = ROUND_OFFSET_M + extra;
          this.rounding = false; this.roundFrom = null;
          this.orbits = (this.orbits || 0) + 1;
          const aim = { x: tgt.at.x + DMath.cos(brg) * R, y: tgt.at.y + DMath.sin(brg) * R };
          const wind = this.windFrom(sim, b);
          const beta = twaToward(p, aim, wind);
          // Not sailable straight (head to wind / dead downwind): the tack whose
          // heading goes round the mark in the rounding direction (never the
          // other way round it).
          if (Math.abs(beta) < UPWIND_VMG_DEG || Math.abs(beta) > DOWNWIND_VMG_DEG) {
            const b0 = DMath.atan2(p.y - tgt.at.y, p.x - tgt.at.x);
            const tx = -sg * DMath.sin(b0), ty = sg * DMath.cos(b0);
            const mag = Math.abs(beta) < UPWIND_VMG_DEG ? UPWIND_VMG_DEG : DOWNWIND_VMG_DEG;
            let best = null, bestDot = -Infinity;
            for (const sn of [1, -1]) {
              const h = headingForTwa(sn * mag, wind);
              const dot = DMath.sin(h) * tx - DMath.cos(h) * ty;
              if (dot > bestDot) { bestDot = dot; best = sn * mag; }
            }
            this.aim = aim; this.leg = 'round';
            this.set(best);
            return;
          }
          return this.sailTo(sim, b, aim, { rounding: true });
        }
      }
      this.markRoomExtra = extra;
      const side = sideWaypoint(tgt, ROUND_OFFSET_M + extra);
      const beyond = beyondWaypoint(tgt);
      // Rebuilt rounding: first back to an approach point ROUND_BACK_M before
      // the side waypoint on the incoming leg, then a normal rounding.
      if (this.roundFrom && !this.rounding) {
        const prev = tgt.prev || tgt.at;
        const lx = prev.x - tgt.at.x, ly = prev.y - tgt.at.y, ll = DMath.hypot(lx, ly) || 1;
        // ... and ROUND_OFFSET_M further out from the mark, so the trip back
        // does not run through it.
        const ox = side.x - tgt.at.x, oy = side.y - tgt.at.y, ol = DMath.hypot(ox, oy) || 1;
        const back = { x: side.x + lx / ll * ROUND_BACK_M + ox / ol * ROUND_OFFSET_M, y: side.y + ly / ll * ROUND_BACK_M + oy / ol * ROUND_OFFSET_M };
        if (DMath.hypot(back.x - p.x, back.y - p.y) <= ROUND_REENTER_M) this.roundFrom = null;
        else return this.sailTo(sim, b, back);
      }
      const enter = ROUND_ENTER_M;
      // Wrong side of the mark and not well below it (e.g. pushed across
      // keeping clear): rebuild the approach (back point below the side
      // waypoint), so she goes round below the mark instead of crossing the
      // midpoint ray the wrong way (which un-rounds it; she then circled
      // the beyond waypoint for ever).
      if (!this.rounding && tgt.side) {
        const prev = tgt.prev || tgt.at;
        let ux = tgt.at.x - prev.x, uy = tgt.at.y - prev.y; const ul = DMath.hypot(ux, uy) || 1; ux /= ul; uy /= ul;
        const sg = tgt.side === PORT ? 1 : -1;
        const c = ((p.x - tgt.at.x) * uy - (p.y - tgt.at.y) * ux) * sg;
        const along = (p.x - tgt.at.x) * ux + (p.y - tgt.at.y) * uy;
        if (c < 0 && along > -ROUND_OFFSET_M && DMath.hypot(p.x - tgt.at.x, p.y - tgt.at.y) < 2 * enter && !this.roundFrom) {
          this.roundBelow = (this.roundBelow || 0) + 1;
          this.roundFrom = { x: p.x, y: p.y };
          return this.courseStep(sim, b);
        }
      }
      // Windward mark (no mark-room widening): from the rounding side, the
      // line target LINE_TARGET_LO_M..HI_M above the mark instead of the side
      // waypoint; crossing it (from that side, so the mark is left on the
      // required side) starts the rounding, which goes on as below.
      if (!this.rounding && !extra) {
        const line = this.windwardLine(sim, b, tgt);
        const prevAt = this.lineFrom && this.lineFrom.k === tgt.k ? this.lineFrom : null;
        this.lineFrom = { k: tgt.k, x: p.x, y: p.y };
        if (line && prevAt && lineCrossing(prevAt, p, line) !== null) {
          this.rounding = true; this.roundStart = this.steps;
          this.roundLine = true;
          this.lineCrossings++;
        } else if (line && lineSide(p, line) > 0) {
          return this.sailTo(sim, b, line.mid, { line });
        }
      }
      if (!this.rounding && DMath.hypot(side.x - p.x, side.y - p.y) <= enter) { this.rounding = true; this.roundStart = this.steps; }
      if (!this.rounding) this.roundLine = false;
      if (this.rounding && this.roundLine) {
        // Rounding from the line target (already above the mark on the
        // required side): bear away round the mark, ORBIT_LEAD_DEG ahead on
        // a ROUND_OFFSET_M circle in the rounding direction (no beat on to
        // the beyond waypoint, which from the line meant two more tacks).
        const sg = tgt.side === PORT ? 1 : -1;
        const brg = DMath.atan2(p.y - tgt.at.y, p.x - tgt.at.x) + sg * ORBIT_LEAD_DEG / DEG;
        const R = Math.max(ROUND_OFFSET_M, DMath.hypot(p.x - tgt.at.x, p.y - tgt.at.y));
        return this.sailTo(sim, b, { x: tgt.at.x + DMath.cos(brg) * R, y: tgt.at.y + DMath.sin(brg) * R }, { rounding: true });
      }
      if (this.rounding) {
        return this.sailTo(sim, b, beyond, { rounding: true, sidePt: side, sideSign: tgt.side === PORT ? 1 : -1 });
      }
      return this.sailTo(sim, b, side);
    }
    if (tgt.kind === 'gate') {
      this.rounding = false;
      const sFar = (p.x - tgt.at.x) * tgt.nx + (p.y - tgt.at.y) * tgt.ny;
      const u = (p.x - tgt.a.x) * tgt.tx + (p.y - tgt.a.y) * tgt.ty;
      const prog = course.progressFor(b);
      const tr = prog.trackers && prog.trackers.get(tgt.k);
      if (sFar > -1 && (!tr || tr.crossings <= 0) && (u < 0 || u > tgt.len)) {
        const back = { x: tgt.at.x - tgt.nx * ROUND_BACK_M, y: tgt.at.y - tgt.ny * ROUND_BACK_M };
        return this.sailTo(sim, b, back);
      }
      let slot = tgt.at, M = null, O = null;
      if (gateTurnsBack(tgt)) {
        const dGate = DMath.hypot(p.x - tgt.at.x, p.y - tgt.at.y);
        if (this.gateK !== tgt.k || dGate > GATE_COMMIT_M) {
          this.gateK = tgt.k;
          this.gateMark = chooseGateMark(tgt, p, this.tackSign(b), this.windFrom(sim, b), sim.map);
        }
        M = this.gateMark === 0 ? tgt.a : tgt.b;
        O = this.gateMark === 0 ? tgt.b : tgt.a;
        const ix = (O.x - M.x) / tgt.len, iy = (O.y - M.y) / tgt.len;
        const inset = Math.min(ROUND_OFFSET_M, tgt.len / 2);
        slot = { x: M.x + ix * inset, y: M.y + iy * inset };
      }
      // Line target (on the near side, not yet through): the gate line, or
      // its stretch at the mark she rounds; a run / beat already crossing it
      // holds her gybe / tack. The tracker still counts the pass, and the
      // gate exit (top of courseStep) still rounds the mark.
      // Only set up for it: GATE_APPROACH_M or more on the near side, or
      // between the marks; right beside the line outside a mark (back round
      // from the wrong side), the approach point first, so she does not
      // reach along the line into the mark.
      const margin = Math.min(2, tgt.len / 4);
      const line = (!tr || tr.crossings <= 0) && lineApproachOk(sFar, u, tgt.len) ? this.gateLine(tgt, M, O) : null;
      if (line && lineSide(p, line) > 0) return this.sailTo(sim, b, line.mid, { line });
      const aligned = u >= margin && u <= tgt.len - margin && sFar >= -5;
      const aim = aligned
        ? { x: slot.x + tgt.nx * GATE_THROUGH_M, y: slot.y + tgt.ny * GATE_THROUGH_M }
        : { x: slot.x - tgt.nx * GATE_APPROACH_M, y: slot.y - tgt.ny * GATE_APPROACH_M };
      return this.sailTo(sim, b, aim);
    }
    this.rounding = false;
    // Finish: the line target while on the course side (RaceResults decides
    // the finish); past it unfinished, the line middle as before.
    if (tgt.kind === 'finish' && course.finish && lineApproachOk(course.finish.side(p), course.finish.along(p), course.finish.len)) {
      const line = this.finishLine(course.finish);
      if (line && lineSide(p, line) > 0) return this.sailTo(sim, b, line.mid, { line });
    }
    return this.sailTo(sim, b, tgt.at);
  }

  // Finished: park head to wind (TWA 0) on the autopilot, so she slows and
  // drifts slowly past the finish.
  parkStep(sim, b) {
    if (b.autopilot_enabled && Math.abs(b.autopilot_heading_target) > 0.5) this.set(0);
    this.leg = 'finished';
  }
}

// A penalty turn starts only from a sailing angle between PENALTY_START_MIN
// and PENALTY_START_MAX TWA: from dead downwind (or head to wind) the
// circle's gybe (tack) falls on its start and end, the sim's tack + gybe
// count misses it and the penalty is not cleared, so she would circle for
// ever (scenario 28 trace: 360° turns from TWA ≈ 179 left the penalty
// pending). Otherwise she sails on and the course logic brings her onto a
// beat or a broad reach first (penaltySetupTwa).
export const PENALTY_START_MIN_DEG = 35;
export const PENALTY_START_MAX_DEG = 140;
export function penaltyStartOk(twa) {
  const a = Math.abs(twa);
  return Number.isFinite(a) && a >= PENALTY_START_MIN_DEG && a <= PENALTY_START_MAX_DEG;
}

// Scenario 26 layout (100 × 200 m, wind from +Y): windward mark (0, 55) to
// port, finish line y = −55 between (−16, −55) and (16, −55). The boat
// starts on starboard close-hauled at (0, −42), on the course side of the
// finish line. After finishing she parks head to wind.
export const BOT_COURSE_LAYOUT = {
  windward: { x: 0, y: 55 },
  finishPin: { x: -16, y: -55 },
  finishBoat: { x: 16, y: -55 },
  start: { x: 0, y: -70 },
  boat: { x: 0, y: -42, twa: -UPWIND_VMG_DEG },
};

// Boat heading (rad, boat.js convention: direction (sin h, −cos h)) for a
// signed TWA with the wind from windFromDeg.
export function headingForTwa(twa, windFromDeg) {
  const c = (windFromDeg - twa) / DEG; // math angle of the velocity
  return DMath.atan2(DMath.cos(c), -DMath.sin(c));
}

// Build scenario 26 on a Sim: one boat, windward mark, finish line, course
// (1 lap, no start sequence) and one CourseBot.
export function setupBotCourse(sim, L = BOT_COURSE_LAYOUT) {
  const map = sim.map;
  const wind = map.wind_direction ?? 90;
  const h = headingForTwa(L.boat.twa, wind);
  const boat = new Boat(map, L.boat.x, L.boat.y, h);
  const mass = markMassForBoat(boat.physics_model);
  const windward = new Mark(map, L.windward.x, L.windward.y, { mass });
  const fp = new Mark(map, L.finishPin.x, L.finishPin.y, { mass });
  const fb = new Mark(map, L.finishBoat.x, L.finishBoat.y, { mass });
  const finish = new FinishLine(fb, fp, L.windward);
  const course = new Course([windward], { start: L.start, laps: 1, finish });
  const results = new RaceResults(course);
  const bot = new CourseBot(boat, { sim });
  return { boat, marks: [windward, fp, fb], course, results, bot };
}

// Scenario 27 layout: scenario 26's course (windward mark (0, 55) to port,
// finish line y = −55) with a start line y = −70 between the pin (−16, −70)
// and the committee boat (16, −70), and a compressed start sequence
// (warning −60 s, preparatory −48 s, one minute −12 s, gun 0). The bot
// starts below the line at (0, −84), head to wind.
export const BOT_START_LAYOUT = {
  ...BOT_COURSE_LAYOUT,
  startPin: { x: -26, y: -70 },
  startCommittee: { x: 26, y: -70 },
  boat: { x: 0, y: -84, twa: 60 },
  timings: COMPRESSED_START_TIMINGS,
  lead: 2,
};

// Build scenario 27: as setupBotCourse, plus a start line and sequence that
// the course (and the bot) waits for.
export function setupBotStart(sim, L = BOT_START_LAYOUT) {
  const map = sim.map;
  const r = setupBotCourse(sim, L);
  const mass = markMassForBoat(r.boat.physics_model);
  const sp = new Mark(map, L.startPin.x, L.startPin.y, { mass });
  const rc = new Mark(map, L.startCommittee.x, L.startCommittee.y, { mass });
  const line = new StartLine(rc, sp, L.windward);
  const seq = new StartSequence(line, { timings: L.timings, lead: L.lead });
  const finish = r.course.finish;
  const course = new Course([r.marks[0]], { start: line.mid, startSequence: seq, laps: 1, finish });
  const results = new RaceResults(course);
  return { ...r, marks: [...r.marks, sp, rc], course, results, line, seq, startMarks: [sp, rc] };
}

// Scenario 28 layout (M4, rules-aware bots): scenario 27's course and start,
// with three bots in staggered pre-start boxes so they meet. Bot A holds near
// the committee end and starts on starboard, bot B near the pin end and
// starts on port: they cross on the first beat (Rule 10). Bot C holds deeper
// in the middle and starts later: she sails up behind them (Rule 12) and they
// meet again at the windward mark (Rule 18) and on the run.
export const BOT_RULES_LAYOUT = {
  ...BOT_START_LAYOUT,
  // Starting preferences only (box middle along the line, hold depth); each
  // bot turns back at its own box ends or early when it sees a boat ahead,
  // and keeps clear with its own avoidance (bot-rules.js).
  bots: [
    { x: 14, y: -80, twa: 85, holdCenterM: 14, boxHalfM: 8, holdMinM: 8, holdMaxM: 12 },
    { x: -14, y: -80, twa: -85, holdCenterM: -14, boxHalfM: 8, holdMinM: 8, holdMaxM: 12 },
    { x: 0, y: -90, twa: 85, holdCenterM: 0, boxHalfM: 10, holdMinM: 17, holdMaxM: 22, startDelayS: 2 },
  ],
};

// Build scenario 28: the scenario 27 course and start sequence with several
// CourseBots (one per layout.bots entry).
export function setupBotRules(sim, L = BOT_RULES_LAYOUT) {
  const map = sim.map;
  const wind = map.wind_direction ?? 90;
  const boats = L.bots.map((p) => new Boat(map, p.x, p.y, headingForTwa(p.twa, wind)));
  const mass = markMassForBoat(boats[0].physics_model);
  const windward = new Mark(map, L.windward.x, L.windward.y, { mass });
  const fp = new Mark(map, L.finishPin.x, L.finishPin.y, { mass });
  const fb = new Mark(map, L.finishBoat.x, L.finishBoat.y, { mass });
  const sp = new Mark(map, L.startPin.x, L.startPin.y, { mass });
  const rc = new Mark(map, L.startCommittee.x, L.startCommittee.y, { mass });
  const finish = new FinishLine(fb, fp, L.windward);
  const line = new StartLine(rc, sp, L.windward);
  const seq = new StartSequence(line, { timings: L.timings, lead: L.lead });
  const course = new Course([windward], { start: line.mid, startSequence: seq, laps: 1, finish });
  const results = new RaceResults(course);
  const bots = boats.map((boat, i) => new CourseBot(boat, { sim, ...L.bots[i] }));
  return { boats, marks: [windward, fp, fb, sp, rc], course, results, line, seq, bots };
}


// Scenario 36 layout (100 × 200 m, wind from +Y): windward mark (0, 55) to
// port and leeward gate (−8, −55) / (8, −55) (16 m = 4 boat lengths wide).
// The boat starts already on the downwind leg (target = gate 2), running on
// starboard toward the gate before beating back to mark 1.
export const BOT_GATE_LAYOUT = {
  windward: { x: 0, y: 55 },
  gate: [{ x: -8, y: -55 }, { x: 8, y: -55 }],
  start: { x: 0, y: -70 },
  boat: { x: 0, y: -10, twa: -DOWNWIND_VMG_DEG, speed: 2.5 },
};

// Build scenario 36 on a Sim: one boat on the downwind leg approaching a
// leeward gate, then beating back upwind to mark 1 (2 laps, no start).
export function setupBotLeewardGate(sim, L = BOT_GATE_LAYOUT) {
  const map = sim.map;
  const wind = map.wind_direction ?? 90;
  const h = headingForTwa(L.boat.twa, wind);
  const boat = new Boat(map, L.boat.x, L.boat.y, h);
  if (L.boat.speed) {
    boat.physics_model.setLinearVelocity({ x: DMath.sin(h) * L.boat.speed, y: -DMath.cos(h) * L.boat.speed });
  }
  const mass = markMassForBoat(boat.physics_model);
  const windward = new Mark(map, L.windward.x, L.windward.y, { mass });
  const gateA = new Mark(map, L.gate[0].x, L.gate[0].y, { mass });
  const gateB = new Mark(map, L.gate[1].x, L.gate[1].y, { mass });
  const course = new Course([windward, new Gate(gateA, gateB)], { start: L.start, laps: 2 });
  course.progressFor(boat).seed(1);
  const results = new RaceResults(course);
  const bot = new CourseBot(boat, { sim });
  return { boat, marks: [windward, gateA, gateB], course, results, bot };
}

// Signed TWA (+ = port) of heading h (rad), wind from windFromDeg: the
// inverse of headingForTwa.
export function headingTwa(h, windFromDeg) {
  const c = DMath.atan2(-DMath.cos(h), DMath.sin(h)) * DEG;
  let d = (windFromDeg - c) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

// Scenario 37 layout (100 × 200 m, wind from +Y, virtual room boundary at
// x = ±40 m): port-tack bot meets a starboard-tack bot near the east room
// boundary. Ducking behind the starboard boat (Rule 10, danger 2) would carry
// her across the east boundary (danger 4, unavoidable penalty), so she must
// refuse the boundary-crossing duck and tack / stay inside the boundary.
export const BOT_BOUNDARY_DANGER_LAYOUT = {
  mapWidth: 100,
  windward: { x: 0, y: 55 },
  leeward: { x: 0, y: -55 },
  start: { x: 0, y: -70 },
  boats: [
    { x: 26, y: -24, twa: UPWIND_VMG_DEG, speed: 2.6 },   // boat 0: port tack, heading toward east boundary
    { x: 36, y: -16, twa: -UPWIND_VMG_DEG, speed: 2.6 },  // boat 1: starboard tack, crossing ahead near east boundary
  ],
};

// Build scenario 37 on a Sim: two CourseBots beating toward mark 1 inside a
// virtual room boundary, meeting near the east boundary line.
export function setupBotBoundaryDanger(sim, L = BOT_BOUNDARY_DANGER_LAYOUT) {
  const map = sim.map;
  const wind = map.wind_direction ?? 90;
  const boundary = new Boundary(L.mapWidth, { yMin: -(map.height ?? 200) / 2 + 2, yMax: (map.height ?? 200) / 2 - 2 });
  const boats = L.boats.map((p) => {
    const h = headingForTwa(p.twa, wind);
    const b = new Boat(map, p.x, p.y, h);
    if (p.speed) b.physics_model.setLinearVelocity({ x: DMath.sin(h) * p.speed, y: -DMath.cos(h) * p.speed });
    return b;
  });
  const mass = markMassForBoat(boats[0].physics_model);
  const windward = new Mark(map, L.windward.x, L.windward.y, { mass });
  const leeward = new Mark(map, L.leeward.x, L.leeward.y, { mass });
  const course = new Course([windward, leeward], { start: L.start, laps: 1 });
  const results = new RaceResults(course);
  const bots = boats.map((boat) => new CourseBot(boat, { sim }));
  return { boats, marks: [windward, leeward], course, results, boundary, bots };
}

