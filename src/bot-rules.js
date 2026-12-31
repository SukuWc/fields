// Rules-aware computer player (M4): the keep-clear brain CourseBot
// (course-bot.js) asks every step before it steers for the course.
//
// DOM-free and deterministic (DMath, no randomness). It does not decide
// right of way itself: it predicts both boats a few seconds ahead on their
// current velocities (straight lines, headings unchanged), and asks the
// rules engine (rules.js evaluateSectionA: Rules 10, 11, 12, 13 with the
// same hull geometry the sim judges with) who must keep clear at the
// predicted moment they get close. Only the keep-clear boat acts; a
// right-of-way boat holds her course (Rule 16 limits her changes).
//
// Prediction: sample t = 0 .. AVOID_HORIZON_S every AVOID_STEP_S; each boat
// is a proxy { x, y, hull_angle, tacking, _ruleHull } moved along its
// velocity, on an arc if it is turning (observed turn rate, up to
// TURN_PREDICT_MAX_DEG). A conflict is the first sample whose hull
// clearance is under AVOID_SAFE_M + CLOSING_MARGIN_S × closing speed. Right of way is read at that sample (rules.js decides).
//
// Avoiding (avoidAction):
//   Rule 10 / 13 / both keep clear, upwind: duck, i.e. steer for a point
//     DUCK_BEHIND_M behind her stern on the current tack (never above
//     close-hauled); if that needs more than DUCK_MAX_TWA_DEG, tack instead
//     when the tack is safe (wouldTackInto), else bear away to DUCK_MAX.
//   Rule 10 / 13 downwind: steer behind her stern too, clamped to the gybe.
//   Rule 11 (windward) / 12 (clear astern): upwind head up (PINCH_TWA_DEG)
//     toward a point to windward of her and depower (ease the sails) if the
//     conflict is under SLOW_WITHIN_S; reaching / running keep the course
//     and depower (slow down).
// Rule 13: wouldTackInto() predicts the boat on the other tack and refuses
// a tack that puts her within AVOID_SAFE_M of another boat.
// Rule 18: markRoomOffset() widens the rounding offset while a nearby boat
// is entitled to mark-room (rules.js isMarkRoomEntitled) and she is not.

import { DMath } from './det-math.js';
import {
  evaluateSectionA, hullVerticesWorld, polygonClearance, isMarkRoomEntitled,
  BOAT_LENGTH_M, RULE18_ZONE_M,
} from './rules.js';

export const AVOID_HORIZON_S = 6;
export const AVOID_STEP_S = 0.25;
export const AVOID_SAFE_M = 3;          // wanted hull clearance
export const DUCK_BEHIND_M = 7;         // aim this far behind her stern
export const DUCK_MAX_TWA_DEG = 110;    // bear away no further than this to duck
export const PINCH_TWA_DEG = 36;        // windward / astern, upwind: head up
export const HEAD_UP_DOWNWIND_TWA_DEG = 120;
export const DOWNWIND_CROSS_DEG = 35;  // same tack off the wind: she crosses ahead
export const SLOW_WITHIN_S = 2.5;       // depower when the conflict is this close
export const TACK_CHECK_S = 7;          // Rule 13 look-ahead for a planned tack / gybe
export const TACK_SLOW_FACTOR = 0.5;
export const TACK_EXTRA_SAFE_M = 1;     // ... with this much more clearance than keeping clear wants    // ... also checked at this fraction of her speed (a tack slows her)
export const MARK_ROOM_EXTRA_M = 7;
export const LUFF_TWA_DEG = 20;          // luff (slow) when she cannot duck
export const CLOSING_MARGIN_S = 0.2;    // extra margin per m/s of closing speed
export const TURN_PREDICT_MIN_RAD_S = 0.05;
export const TURN_PREDICT_MAX_DEG = 60; // a turning boat is predicted to turn at most this far     // Rule 18: extra rounding offset when giving room

const DEG = 180 / Math.PI;

function wrap180(d) {
  return ((((d + 180) % 360) + 360) % 360) - 180;
}

// Velocity { vx, vy } of a boat (physics body), or of a plain object.
export function boatVelocity(b) {
  if (b && b.physics_model && typeof b.physics_model.getLinearVelocity === 'function') {
    const v = b.physics_model.getLinearVelocity();
    return { vx: v.x, vy: v.y };
  }
  return { vx: (b && b.vx) || 0, vy: (b && b.vy) || 0 };
}

// Observed turn rate (rad/s) of a boat's hull, 0 if unknown.
export function boatTurnRate(b) {
  if (b && b.physics_model && typeof b.physics_model.getAngularVelocity === 'function') {
    const w = b.physics_model.getAngularVelocity();
    return Number.isFinite(w) ? w : 0;
  }
  return (b && Number.isFinite(b.w)) ? b.w : 0;
}

// Snapshot of a boat for prediction: position, heading, velocity, world hull.
export function snapshot(b, override = {}) {
  const v = boatVelocity(b);
  const hull = Array.isArray(b._ruleHull) ? b._ruleHull : hullVerticesWorld(b);
  return {
    id: b.boatId != null ? b.boatId : b.id,
    x: b.x, y: b.y, hull_angle: b.hull_angle,
    tacking: !!b.tacking, tackingOnto: b.tackingOnto || null,
    vx: v.vx, vy: v.vy, hull, twa: b.twa,
    w: boatTurnRate(b),
    room: !!isMarkRoomEntitled(b),
    ...override,
  };
}

// The snapshot rotated about its centre to heading h with speed |v| along it
// (a boat that has just tacked / gybed onto h).
export function turnedSnapshot(s, h) {
  const da = h - s.hull_angle;
  const c = DMath.cos(da), sn = DMath.sin(da);
  const hull = s.hull.map((p) => {
    const dx = p.x - s.x, dy = p.y - s.y;
    return { x: s.x + dx * c - dy * sn, y: s.y + dx * sn + dy * c };
  });
  const speed = DMath.hypot(s.vx, s.vy);
  return { ...s, hull_angle: h, hull, vx: DMath.sin(h) * speed, vy: -DMath.cos(h) * speed, tacking: false };
}

// Proxy the rules engine can judge: the snapshot t s ahead. A boat that is
// turning (observed turn rate w) keeps turning at that rate for up to
// TURN_PREDICT_MAX_DEG at constant speed (an arc), then goes straight on;
// a boat that is not turning goes straight.
export function proxyAt(s, t) {
  const w = s.w || 0;
  let dx = s.vx * t, dy = s.vy * t, da = 0;
  if (Math.abs(w) > TURN_PREDICT_MIN_RAD_S) {
    const tTurn = Math.min(t, (TURN_PREDICT_MAX_DEG / DEG) / Math.abs(w));
    da = w * tTurn;
    const ax = DMath.sin(da) / w, ay = (1 - DMath.cos(da)) / w;
    const c = DMath.cos(da), sn = DMath.sin(da);
    const rest = t - tTurn;
    dx = s.vx * ax - s.vy * ay + (s.vx * c - s.vy * sn) * rest;
    dy = s.vy * ax + s.vx * ay + (s.vx * sn + s.vy * c) * rest;
  }
  const c = DMath.cos(da), sn = DMath.sin(da);
  return {
    boatId: s.id, x: s.x + dx, y: s.y + dy, hull_angle: s.hull_angle + da,
    tacking: s.tacking, tackingOnto: s.tackingOnto,
    _ruleHull: s.hull.map((p) => {
      const rx = p.x - s.x, ry = p.y - s.y;
      return { x: s.x + dx + rx * c - ry * sn, y: s.y + dy + rx * sn + ry * c };
    }),
  };
}

// Safety margin for a pair: AVOID_SAFE_M plus CLOSING_MARGIN_S of their
// closing speed (m/s) now.
export function safeMargin(me, other, base = AVOID_SAFE_M) {
  const rx = other.x - me.x, ry = other.y - me.y;
  const d = DMath.hypot(rx, ry);
  if (!(d > 1e-6)) return base;
  const closing = -((other.vx - me.vx) * rx + (other.vy - me.vy) * ry) / d;
  return base + CLOSING_MARGIN_S * Math.max(0, closing);
}

// First predicted conflict between snapshots me and other: { t, clearance,
// me, other } (proxies at that time), or null.
export function predictConflict(me, other, { horizon = AVOID_HORIZON_S, step = AVOID_STEP_S, safe = safeMargin(me, other) } = {}) {
  const n = Math.round(horizon / step);
  for (let i = 0; i <= n; i++) {
    const t = i * step;
    const a = proxyAt(me, t), b = proxyAt(other, t);
    const c = polygonClearance(a._ruleHull, b._ruleHull);
    if (c < safe) return { t, clearance: c, me: a, other: b };
  }
  return null;
}

// Who keeps clear between two proxies under Rules 10–13 (rules.js):
// { rule, giveWay: 'me' | 'other' | 'both' } or null (no rule applies).
export function keepClearAt(meP, otherP, windFromDeg) {
  const wind = () => ({ direction: windFromDeg });
  const r = evaluateSectionA(meP, otherP, wind);
  if (!r) return null;
  if (r.bothGiveWay) return { rule: r.rule, giveWay: 'both' };
  return { rule: r.rule, giveWay: r.giveWay === meP ? 'me' : 'other' };
}

// The most urgent conflict in which `me` must keep clear: { other, t,
// clearance, rule, at } or null. others: snapshots of the other racing boats.
// Her own turn is not predicted (she goes straight on her heading now): her
// turn is her own keep-clear manoeuvre, and predicting it on (up to
// TURN_PREDICT_MAX_DEG more) made a boat bearing away to duck one starboard
// boat see her imagined turn run into the next one and duck that one too
// (replay europe-1-myanz422-1, scenario 38). The other boats' observed turns
// are still predicted. opts.ownTurn = true predicts her own turn too (the
// pre-start holding and approach, tuned with it, keep it).
export function keepClearThreat(me, others, windFromDeg, opts = {}) {
  let best = null;
  const { ownTurn = false, crossAhead = null, ...copts } = opts || {};
  const meS = ownTurn ? me : { ...me, w: 0 };
  for (const o of others) {
    const c = predictConflict(meS, o, copts);
    if (!c) continue;
    // Who keeps clear is judged on each boat's tack as it is now (straight
    // on, her current heading), not on the turning prediction: a boat
    // luffing or bearing away (gusts, autopilot) was predicted across the
    // wind onto the other tack, so a starboard boat judged herself the
    // port (keep-clear) boat and turned, and a port boat judged herself the
    // starboard (right-of-way) boat and held on. A boat actually tacking
    // carries rules.js's tacking flag either way.
    let k = keepClearAt(proxyAt({ ...me, w: 0 }, c.t), proxyAt({ ...o, w: 0 }, c.t), windFromDeg);
    // Rule 18.2: an inside boat entitled to mark-room (and I am not): keep
    // clear of her rounding path whatever Section A says.
    if (o.room && !me.room) k = { rule: 'Rule 18', giveWay: 'me' };
    if (!k || k.giveWay === 'other') continue;
    // Rule 10: port holding her course crosses well ahead of the starboard
    // bow (crossAheadSafe): no threat, she holds on (opts.crossAhead, racing).
    if (crossAhead && k.rule === 'Rule 10' && k.giveWay === 'me' && crossAheadSafe(meS, o, windFromDeg, crossAhead === true ? {} : crossAhead).ok) continue;
    if (!best || c.t < best.t) best = { other: o, t: c.t, clearance: c.clearance, rule: k.rule, both: k.giveWay === 'both' };
  }
  return best;
}

// Rule 10 cross ahead (replay europe-1-myba50b2-1, scenario 39): a port boat
// that would pass well ahead of a starboard boat's bow by holding her course
// keeps clear under Rule 10 without changing course. The keep-clear threat
// (predictConflict) is raised on the hull clearance, which is often smallest
// only after the port boat has already crossed ahead, as the starboard boat
// passes astern of her: the port boat then ducked (or tacked) for nothing.
//   CROSS_AHEAD_BOW_M        port's bow must cross the starboard boat's track
//                            at least this far ahead of her bow (along her
//                            heading), measured when port's bow reaches it
//   CROSS_AHEAD_MIN_CLEAR_M  predicted hull clearance must stay at least this
//                            over CROSS_AHEAD_HORIZON_S
//   CROSS_AHEAD_HORIZON_S    look-ahead of that clearance check
//   CROSS_AHEAD_TURN_MARGIN_M extra bow margin when the starboard boat is
//                            turning (her predicted arc is less certain)
//   CROSS_AHEAD_MARK_M       no cross-ahead exemption while port is this close
//                            to the mark she is heading for (rounding, Rule 18)
export const CROSS_AHEAD_BOW_M = 3;
export const CROSS_AHEAD_MIN_CLEAR_M = 1.5;
export const CROSS_AHEAD_HORIZON_S = 15;
export const CROSS_AHEAD_PAST_S = 6;     // a bow crossing up to this long ago still counts
export const CROSS_AHEAD_TURN_MARGIN_M = 1;
export const CROSS_AHEAD_MARK_M = 3 * BOAT_LENGTH_M;
// Hysteresis: a pair that was cross-ahead safe keeps it while the bow margin
// stays at least CROSS_AHEAD_BOW_M and the predicted clearance at least this,
// so a clearance wobbling around CROSS_AHEAD_MIN_CLEAR_M does not start a
// duck or tack in the middle of the crossing.
export const CROSS_AHEAD_HOLD_CLEAR_M = 1.0;

// Bow point of a proxy (BOAT_LENGTH_M / 2 ahead of her centre).
function bowOf(p) {
  const d = BOAT_LENGTH_M / 2;
  return { x: p.x + DMath.sin(p.hull_angle) * d, y: p.y - DMath.cos(p.hull_angle) * d };
}

// Would port boat me, holding her course (straight on her heading), cross
// ahead of starboard boat o with a safe margin? Both on their tacks as they
// are now (twa: me > 0 port, o < 0 starboard), neither tacking, both sailing
// upwind (|twa| < 90). opts.mark / opts.markDist: the mark port is heading
// for and her distance to it (no exemption near it).
// Returns { ok, why, bowAhead, minClear, tCross }; bowAhead is how far ahead
// of the starboard bow port's bow crosses her track (m).
export function crossAheadSafe(me, o, windFromDeg, { mark = null, markDist = Infinity, horizon = CROSS_AHEAD_HORIZON_S, step = AVOID_STEP_S, held = null } = {}) {
  const no = (why) => ({ ok: false, why, bowAhead: null, minClear: null, tCross: null });
  if (!me || !o) return no('none');
  if (!(me.twa > 0 && me.twa < 90) || !(o.twa < 0 && o.twa > -90)) return no('tack');
  if (me.tacking || o.tacking) return no('tacking');
  if (o.room && !me.room) return no('room');
  if (mark && markDist < CROSS_AHEAD_MARK_M) return no('mark');
  const ms = { ...me, w: 0 };
  const speed = DMath.hypot(me.vx, me.vy);
  if (!(speed > 0.3)) return no('slow');
  const ux = DMath.sin(me.hull_angle), uy = -DMath.cos(me.hull_angle);
  const b0 = bowOf(proxyAt(ms, 0));
  const n = Math.round(horizon / step);
  // Signed lateral distance of port's bow (straight along her heading) from
  // the starboard boat's centre line (through her predicted centre along her
  // predicted heading, her observed turn included).
  // Past positions (t < 0) are straight back along her velocity: the arc
  // prediction is only defined forward.
  const os = { ...o, w: 0 };
  const side = (t) => {
    const bp = { x: b0.x + ux * speed * t, y: b0.y + uy * speed * t };
    const op = proxyAt(os, t);
    const fx = DMath.sin(op.hull_angle), fy = -DMath.cos(op.hull_angle);
    return { lat: (bp.x - op.x) * fy - (bp.y - op.y) * fx, bp, op, fx, fy };
  };
  // Also look back CROSS_AHEAD_PAST_S: once port's bow has crossed the
  // starboard boat's track ahead of her bow, she keeps holding while the
  // starboard boat passes astern of her (the clearance is often smallest
  // then), instead of bearing away just after crossing.
  let tCross = null, prev = null;
  const nBack = Math.round(CROSS_AHEAD_PAST_S / step);
  for (let i = -nBack; i <= n; i++) {
    const t = i * step;
    const q = side(t);
    if (q.lat === 0) { tCross = t; break; }
    if (prev && Math.sign(q.lat) !== Math.sign(prev.lat)) {
      const f = Math.abs(prev.lat) / (Math.abs(prev.lat) + Math.abs(q.lat));
      tCross = (i - 1) * step + f * step;
      break;
    }
    prev = q;
  }
  if (tCross === null) return no('nocross');
  const q = side(tCross);
  const bowAhead = (q.bp.x - q.op.x) * q.fx + (q.bp.y - q.op.y) * q.fy - BOAT_LENGTH_M / 2;
  const turning = Math.abs(o.w || 0) > TURN_PREDICT_MIN_RAD_S;
  const need = CROSS_AHEAD_BOW_M + (turning ? CROSS_AHEAD_TURN_MARGIN_M : 0);
  let minClear = Infinity;
  const hull0 = proxyAt(ms, 0)._ruleHull;
  for (let i = 0; i <= n; i++) {
    const t = i * step;
    const hull = hull0.map((p) => ({ x: p.x + ux * speed * t, y: p.y + uy * speed * t }));
    const c = polygonClearance(hull, proxyAt(os, t)._ruleHull);
    if (c < minClear) minClear = c;
  }
  const holding = !!(held && o.id != null && held.has(String(o.id)));
  const ok = bowAhead >= need && minClear >= (holding ? CROSS_AHEAD_HOLD_CLEAR_M : CROSS_AHEAD_MIN_CLEAR_M);
  return { ok, why: ok ? 'ok' : (bowAhead < need ? 'bow' : 'clear'), bowAhead, minClear, tCross };
}


// Head-up search while keeping clear upwind (course-bot.js keepClearStep):
// before and while ducking she tries heading up to these TWAs (highest
// first) on her tack and takes the highest one that is clear of every boat.
export const HEAD_UP_TWAS_DEG = [50, 60, 75, 90];
export const HEAD_UP_OPEN_TOL_M = 0.05;  // "opening": no later sample closer than now (less this)
export const HEAD_UP_MIN_OPEN_M = 2;     // ... and at least this clear now
export const HEAD_UP_ENTER_EXTRA_M = 0.5; // hysteresis: switching from a duck to a head-up wants this much more clearance

// Is heading h clear for me against every other boat? Me is turned onto h
// (straight on, her own turn not predicted); the others are predicted as
// usual (observed turns included). Clear against a boat when the predicted
// hull clearance over AVOID_HORIZON_S stays at least safeMargin (+ extra),
// or when it is opening: at least HEAD_UP_MIN_OPEN_M now and never smaller
// later (the boats are already separating, e.g. just past her stern).
// Returns { ok, minClear }.
export function headUpClear(me, others, h, { extra = 0, horizon = AVOID_HORIZON_S, step = AVOID_STEP_S, crossAhead = null, windFromDeg = 0 } = {}) {
  const ch = turnedSnapshot(me, h);
  ch.w = 0;
  const n = Math.round(horizon / step);
  let minAll = Infinity;
  for (const o of others) {
    const safe = safeMargin(ch, o) + extra;
    let c0 = null, mn = Infinity, opening = true;
    for (let i = 0; i <= n; i++) {
      const t = i * step;
      const c = polygonClearance(proxyAt(ch, t)._ruleHull, proxyAt(o, t)._ruleHull);
      if (c0 === null) c0 = c;
      if (c < mn) mn = c;
      if (c < c0 - HEAD_UP_OPEN_TOL_M) opening = false;
    }
    if (mn < minAll) minAll = mn;
    if (mn >= safe) continue;
    if (opening && c0 >= HEAD_UP_MIN_OPEN_M + extra) continue;
    // Rule 10 cross ahead: holding this heading port crosses well ahead of
    // the starboard bow (crossAheadSafe), so the boat does not block it.
    if (crossAhead && crossAheadSafe(ch, o, windFromDeg, crossAhead === true ? {} : crossAhead).ok) continue;
    return { ok: false, minClear: mn };
  }
  return { ok: true, minClear: minAll };
}

// Dynamic no-go zones (course-bot.js zoneStep, debug draw):
//   row:  each boat she must keep clear of now (Rules 10–13 on the current
//         headings; further apart, a starboard boat when she is on port), a circle of radius BOAT_LENGTH_M + safeMargin (closing
//         speed included) moving with her velocity;
//   room: the mark she is rounding while a boat entitled to mark-room
//         (Rule 18.2) is near it and she is not: a circle around the mark,
//         BOAT_LENGTH_M + MARK_ROOM_EXTRA_M; that boat is a row zone too;
//   wall: the map edge, WALL_ZONE_M inside it.
// zoneHit() tells whether a straight course on heading h at speed v enters
// one within ZONE_LOOK_S (a zone she is already inside counts only while
// she gets deeper into it).
// Tiered danger levels for no-go zones (higher = worse risk; bot prefers
// taking a lower-danger risk over a higher-danger one).
export const DANGER_SOFT = 1;       // level 1: the 8 s oval in front of a right-of-way boat (ignored by default)
export const DANGER_ROW = 2;        // level 2: the proposed collision point region (time-matched meeting circle) of a Rules 10-13 boat
export const DANGER_MARK = 3;       // Rule 18.2 mark-room / mark contact
export const DANGER_BOUNDARY = 4;   // virtual room boundary (unavoidable penalty) & map walls
// Zones below this level are ignored unless a caller asks for them
// (minDanger: DANGER_SOFT): the level-1 right-of-way ovals by default.
export const DEFAULT_MIN_DANGER = DANGER_ROW;

export const ZONE_LOOK_S = 8;
export const ZONE_STEP_S = 0.5;
export const WALL_ZONE_M = 4;
export const BOUNDARY_ZONE_CLEAR_M = 4;
// Right-of-way ('row') zones: a capsule of constant radius ZONE_R_NOW_M =
// ZONE_R_AHEAD_M (3 m, 6 m diameter) from the boat's position now to her
// position ZONE_LOOK_S ahead. Fixed (not speed dependent). The mark-room
// zone keeps BOAT_LENGTH_M + MARK_ROOM_EXTRA_M at both ends.
export const ZONE_R_NOW_M = 3;
export const ZONE_R_AHEAD_M = 3;

export function zoneDanger(z) {
  if (!z) return 0;
  if (Number.isFinite(z.danger)) return z.danger;
  if (z.kind === 'boundary' || z.kind === 'wall') return DANGER_BOUNDARY;
  if (z.kind === 'room') return DANGER_MARK;
  if (z.kind === 'row') return DANGER_SOFT;
  return DANGER_SOFT;
}

// Danger of the time-matched meeting circle of a zone (where our path meets
// her boat at the same time, the proposed collision point region): level 2
// for a right-of-way boat (its static 8 s oval is level 1), the zone's own
// level otherwise (mark-room 3).
export function meetingDanger(z) {
  if (!z) return 0;
  if (z.kind === 'row') return Number.isFinite(z.meetDanger) ? z.meetDanger : DANGER_ROW;
  return zoneDanger(z);
}

export function threatDanger(rule) {
  if (rule === 'Boundary') return DANGER_BOUNDARY;
  if (rule === 'Rule 18' || rule === 'Rule 31') return DANGER_MARK;
  return DANGER_ROW;
}

export function noGoZones(me, others, windFromDeg, { mark = null, map = null, boundary = null, crossAhead = null } = {}) {
  const zones = [];
  let room = false;
  const meP = proxyAt({ ...me, w: 0 }, 0);
  for (const o of others) {
    const roomFor = !!(o.room && !me.room);
    let k = roomFor ? { rule: 'Rule 18', giveWay: 'me' } : keepClearAt(meP, proxyAt({ ...o, w: 0 }, 0), windFromDeg);
    // Not near enough for rules.js to judge yet: port keeps clear of starboard.
    if (!k && me.twa > 0 && o.twa < 0) k = { rule: 'Rule 10', giveWay: 'me' };
    if (!k || k.giveWay === 'other') continue;
    if (roomFor) room = true;
    // Rule 10 cross ahead (opts.crossAhead): port holding her course crosses
    // well ahead of this starboard boat's bow, so she is no zone to sail round.
    if (crossAhead && !roomFor && k.rule === 'Rule 10' && crossAheadSafe(me, o, windFromDeg, crossAhead === true ? {} : crossAhead).ok) continue;
    // Rules 11 (windward) / 12 (clear astern), not mark-room: a simple
    // stationary level-2 circle around her position now (no 8 s D1 oval, no
    // time-matched collision-prediction circle).
    if (!roomFor && (k.rule === 'Rule 11' || k.rule === 'Rule 12')) {
      zones.push({ kind: 'row', stationary: true, danger: DANGER_ROW, meetDanger: DANGER_ROW, rule: k.rule, other: o.id, x: o.x, y: o.y, vx: 0, vy: 0, r: ZONE_R_NOW_M, r2: ZONE_R_NOW_M });
      continue;
    }
    zones.push({ kind: 'row', danger: DANGER_SOFT, meetDanger: DANGER_ROW, rule: k.rule || null, other: o.id, x: o.x, y: o.y, vx: o.vx, vy: o.vy, r: ZONE_R_NOW_M, r2: ZONE_R_AHEAD_M });
  }
  if (room && mark) zones.push({ kind: 'room', danger: DANGER_MARK, other: null, x: mark.x, y: mark.y, vx: 0, vy: 0, r: BOAT_LENGTH_M + MARK_ROOM_EXTRA_M, r2: BOAT_LENGTH_M + MARK_ROOM_EXTRA_M });
  if (boundary && Number.isFinite(boundary.x)) {
    zones.push({
      kind: 'boundary',
      danger: DANGER_BOUNDARY,
      x: boundary.x,
      halfW: Math.max(0, boundary.x - BOUNDARY_ZONE_CLEAR_M),
      yMin: Number.isFinite(boundary.yMin) ? boundary.yMin : -Infinity,
      yMax: Number.isFinite(boundary.yMax) ? boundary.yMax : Infinity,
    });
  }
  if (map) zones.push({ kind: 'wall', danger: DANGER_BOUNDARY, halfW: map.width / 2 - WALL_ZONE_M, halfH: map.height / 2 - WALL_ZONE_M });
  return zones;
}

// Distance from p to the segment a-b (the capsule's core).
export function segmentProjection(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 1e-12 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return { t, d: DMath.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t) };
}

export function segmentDistance(p, a, b) {
  return segmentProjection(p, a, b).d;
}

// How far p is outside the tapered capsule (a, radius rA) to (b, radius
// rB): distance to the segment minus the radius interpolated at the
// projection (rA + t (rB - rA)); negative inside. The exact tangent-hull
// sides are slightly inside this for a taper, so this is conservative.
export function capsuleOutside(p, cap) {
  const q = segmentProjection(p, cap.a, cap.b);
  return q.d - (cap.rA + q.t * (cap.rB - cap.rA));
}

// The capsule of a boat zone (row / room): from where the boat is now to
// where she is ZONE_LOOK_S ahead (along her velocity), radius r. { a, b, r }.
export function zoneCapsule(z, look = ZONE_LOOK_S) {
  const r2 = Number.isFinite(z.r2) ? z.r2 : z.r;
  return { a: { x: z.x, y: z.y }, b: { x: z.x + z.vx * look, y: z.y + z.vy * look }, rA: z.r, rB: r2 };
}

// Capsule zone check: her straight course (heading h, speed v) is a zone
// entry when it comes within r of the capsule's core (distance to the
// segment from the boat's position now to her position 8 s ahead), sampling
// t = step..look (a zone she is already inside counts only while she gets
// deeper into it). Conservative against the two circles: it covers both
// and the space between them, whatever time the other boat is there.
export function zoneHit(me, h, v, zones, { look = ZONE_LOOK_S, step = ZONE_STEP_S, kinds = null, minDanger = DEFAULT_MIN_DANGER } = {}) {
  const ux = DMath.sin(h) * v, uy = -DMath.cos(h) * v;
  const n = Math.round(look / step);
  let best = null;
  const consider = (t, z) => {
    const danger = zoneDanger(z);
    if (!best || danger > best.danger || (danger === best.danger && t < best.t)) {
      best = { t, zone: z, danger };
    }
  };
  for (const z of zones || []) {
    if (!z) continue;
    if (kinds && !kinds.includes(z.kind)) continue;
    if (zoneDanger(z) < minDanger) continue;
    if (z.kind === 'boundary') {
      const yMin = Number.isFinite(z.yMin) ? z.yMin : -Infinity;
      const yMax = Number.isFinite(z.yMax) ? z.yMax : Infinity;
      const inY = (y) => y >= yMin && y <= yMax;
      const out0 = inY(me.y) ? Math.abs(me.x) - z.halfW : -Infinity;
      for (let i = 1; i <= n; i++) {
        const t = i * step, x = me.x + ux * t, y = me.y + uy * t;
        if (!inY(y)) continue;
        const out = Math.abs(x) - z.halfW;
        if (out > 0 && out > out0) { consider(t, z); break; }
      }
      continue;
    }
    if (z.kind === 'wall') {
      const out0 = Math.max(Math.abs(me.x) - z.halfW, Math.abs(me.y) - z.halfH);
      for (let i = 1; i <= n; i++) {
        const t = i * step, x = me.x + ux * t, y = me.y + uy * t;
        const out = Math.max(Math.abs(x) - z.halfW, Math.abs(y) - z.halfH);
        if (out > 0 && out > out0) { consider(t, z); break; }
      }
      continue;
    }
    const cap = zoneCapsule(z, look);
    const d0 = capsuleOutside(me, cap);
    for (let i = 1; i <= n; i++) {
      const t = i * step;
      const d = capsuleOutside({ x: me.x + ux * t, y: me.y + uy * t }, cap);
      if (d < 0 && d < d0 - 1e-6) { consider(t, z); break; }
    }
  }
  return best;
}

// Highest danger level hit along straight course (heading h, speed v) within
// look seconds, or 0 when clear.
export function maxZoneDanger(me, h, v, zones, opts = {}) {
  const hit = zoneHit(me, h, v, zones, opts);
  return hit ? hit.danger : 0;
}

// Rule 13: would a tack / gybe onto heading h bring her within the safe
// clearance of another boat in the next TACK_CHECK_S?
export function wouldTackInto(me, h, others, opts = {}) {
  // Straight on along h once round (w 0): a boat checked mid-tack carries
  // her turn rate, which would be predicted on past the new heading.
  const turned = { ...turnedSnapshot(me, h), w: 0 };
  // A tack / gybe costs speed: also with her slowed down on the new heading,
  // so a boat coming from astern / to leeward on the other tack is seen.
  const slow = { ...turned, vx: turned.vx * TACK_SLOW_FACTOR, vy: turned.vy * TACK_SLOW_FACTOR };
  for (const o of others) {
    // The margin grows with the closing speed (safeMargin), as for keeping
    // clear: a fixed margin let a tack through that keep-clear then judged
    // a conflict a moment later (fast boat in a gust).
    const safe = opts.safe !== undefined ? opts.safe : safeMargin(turned, o, AVOID_SAFE_M + TACK_EXTRA_SAFE_M);
    if (predictConflict(turned, o, { horizon: TACK_CHECK_S, ...opts, safe })) return true;
    if (predictConflict(slow, o, { horizon: TACK_CHECK_S, ...opts, safe })) return true;
  }
  return false;
}

// Signed TWA of the direction from p to t (+ = port tack toward it).
export function twaToward(p, t, windFromDeg) {
  const h = DMath.atan2(t.x - p.x, -(t.y - p.y));
  return wrap180(windFromDeg - h * DEG + 90);
}

// Point `behind` metres astern of a snapshot's stern (along her heading).
export function sternPoint(o, behind = DUCK_BEHIND_M) {
  const fx = DMath.sin(o.hull_angle), fy = -DMath.cos(o.hull_angle);
  const d = BOAT_LENGTH_M / 2 + behind;
  return { x: o.x - fx * d, y: o.y - fy * d };
}

// What to do about a threat: { twa, aim, depower, tack, kind }.
// s: current tack (+1 port, −1 starboard); upwind: on a beat (|TWA| < 90).
// canTack(): Rule 13 check for a tack onto the other side.
// Upwind port / starboard: seconds by which `me` reaches the point where
// the two straight tracks cross before `o` does (negative: after her), or
// null when the tracks do not cross ahead of both.
export function crossingLead(me, o) {
  const det = me.vx * (-o.vy) - me.vy * (-o.vx);
  if (Math.abs(det) < 1e-6) return null;
  const rx = o.x - me.x, ry = o.y - me.y;
  const tMe = (rx * (-o.vy) - ry * (-o.vx)) / det;
  const tO = (me.vx * ry - me.vy * rx) / det;
  if (!(tMe >= 0) || !(tO >= 0)) return null;
  return tO - tMe;
}

// choice ('tack' | 'duck' | null): the give-way choice the caller made for
// an upwind Rule 10 crossing (course-bot.js crossChoice). 'tack' tacks when
// canTack(); 'duck' bears away at most DUCK_MAX_TWA_DEG, and tacks (if safe)
// or slows down when that is not enough.
export function avoidAction(me, threat, s, windFromDeg, { upwind, canTack = () => false, planTwa = null, choice = null, pathAim = null } = {}) {
  const o = threat.other;
  const rule = threat.rule;
  // Rule 18.2 (outside, in the zone): head up / slow down / round wide (her
  // rounding offset is widened by markRoomOffset), never tack: a tack here
  // would break Rule 13 against her.
  if (rule === 'Rule 18') {
    const mag = planTwa === null ? (upwind ? 50 : 150) : Math.max(Math.abs(planTwa), 32);
    const keepTack = planTwa === null || (planTwa >= 0 ? 1 : -1) !== s ? s * (upwind ? 50 : mag) : s * mag;
    return { kind: 'avoid-18', twa: keepTack, aim: null, depower: true, tack: false };
  }
  const p = { x: me.x, y: me.y };
  if (rule === 'Rule 11' || rule === 'Rule 12') {
    // Same tack: head up to windward of her, slow down if close.
    const wx = DMath.cos(windFromDeg / DEG), wy = DMath.sin(windFromDeg / DEG);
    const aim = { x: o.x + wx * 8, y: o.y + wy * 8 };
    // Reaching / running (or holding before the start): keep her course and
    // slow down instead of heading up across the course into a wall.
    // ... unless she crosses ahead (headings DOWNWIND_CROSS_DEG apart, e.g.
    // a boat reaching across below a mark): pass behind her as for Rule 10.
    const crossing = Math.abs(wrap180((o.hull_angle - me.hull_angle) * DEG)) > DOWNWIND_CROSS_DEG;
    if (!upwind && crossing) {
      const sa = sternPoint(o);
      const bt = twaToward(p, sa, windFromDeg);
      let mag = s * bt > 0 ? Math.abs(bt) : 175;
      mag = Math.min(Math.max(mag, 60), 175);
      return { kind: rule === 'Rule 11' ? 'avoid-11' : 'avoid-12', twa: s * mag, aim: sa, depower: threat.t <= SLOW_WITHIN_S, tack: false };
    }
    if (!upwind && planTwa !== null) {
      return { kind: rule === 'Rule 11' ? 'avoid-11' : 'avoid-12', twa: planTwa, aim, depower: true, tack: false };
    }
    const mag = upwind ? PINCH_TWA_DEG : HEAD_UP_DOWNWIND_TWA_DEG;
    return { kind: rule === 'Rule 11' ? 'avoid-11' : 'avoid-12', twa: s * mag, aim, depower: threat.t <= SLOW_WITHIN_S, tack: false };
  }
  // Rule 10 / 13 / both keep clear: pass behind her. pathAim (course-bot.js):
  // a point on the first leg of her planned path when that path wraps this
  // boat's meeting circle (bot-path.js: her swept circle along her track at
  // our arrival time), so the duck and the drawn path are one meeting model;
  // otherwise (or when it ducks less deep) her stern point as it is now.
  // Never a shallower duck than her stern point gives: the deeper of the two.
  let aim = sternPoint(o);
  if (pathAim && Number.isFinite(pathAim.x) && Number.isFinite(pathAim.y)) {
    const depth = (q) => { const b = twaToward(p, q, windFromDeg); return s * b > 0 ? Math.abs(b) : 180; };
    if (depth(pathAim) > depth(aim)) aim = pathAim;
  }
  let beta = twaToward(p, aim, windFromDeg);
  if (upwind && choice === 'tack' && canTack()) return { kind: 'avoid-10-tack', twa: -s * 50, aim, depower: false, tack: true };
  // (A duck still tacks when ducking would need more than DUCK_MAX_TWA_DEG.)
  const tackOk = canTack;
  if (upwind) {
    // Her stern is to windward of close-hauled (e.g. a boat running down
    // past her): she cannot duck it. Tack if that is safe, else luff head to
    // wind and slow down so the other boat passes ahead.
    const sb = s * beta;
    if ((sb >= 0 && sb < 50) || (sb < 0 && Math.abs(beta) < 90)) {
      if (tackOk()) return { kind: 'avoid-10-tack', twa: -s * 50, aim, depower: false, tack: true };
      return { kind: rule === 'Rule 13' ? 'avoid-13' : rule === 'Rule 18' ? 'avoid-18' : 'avoid-10', twa: s * LUFF_TWA_DEG, aim, depower: true, tack: false };
    }
    // Stay on this tack, never above close-hauled.
    let mag = s * beta > 0 ? Math.abs(beta) : 180;
    if (mag > DUCK_MAX_TWA_DEG) {
      if (tackOk()) return { kind: 'avoid-10-tack', twa: -s * 50, aim, depower: false, tack: true };
      mag = DUCK_MAX_TWA_DEG;
    }
    mag = Math.max(mag, 50);
    return { kind: rule === 'Rule 13' ? 'avoid-13' : rule === 'Rule 18' ? 'avoid-18' : 'avoid-10', twa: s * mag, aim, depower: threat.t <= SLOW_WITHIN_S && mag >= DUCK_MAX_TWA_DEG, tack: false };
  }
  let mag = s * beta > 0 ? Math.abs(beta) : 175;
  mag = Math.min(Math.max(mag, 60), 175);
  return { kind: rule === 'Rule 13' ? 'avoid-13' : rule === 'Rule 18' ? 'avoid-18' : 'avoid-10', twa: s * mag, aim, depower: false, tack: false };
}

// Rule 18: extra rounding offset (m) while a boat near me is entitled to
// mark-room and I am not; 0 otherwise. mark: { x, y } the mark she rounds.
export function markRoomOffset(meBoat, otherBoats, mark) {
  if (!mark || isMarkRoomEntitled(meBoat)) return 0;
  const dMe = DMath.hypot(meBoat.x - mark.x, meBoat.y - mark.y);
  if (dMe > RULE18_ZONE_M + 2 * BOAT_LENGTH_M) return 0;
  for (const o of otherBoats) {
    if (!isMarkRoomEntitled(o)) continue;
    // Only room for a boat inside her (nearer the mark).
    if (DMath.hypot(o.x - mark.x, o.y - mark.y) >= dMe) continue;
    if (DMath.hypot(o.x - meBoat.x, o.y - meBoat.y) <= RULE18_ZONE_M) return MARK_ROOM_EXTRA_M;
  }
  return 0;
}
