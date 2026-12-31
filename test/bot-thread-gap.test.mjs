// Port boat between two starboard boats (scenario 38, replay europe-1-myanz422-1):
// - bot-rules.js keepClearThreat: the keep-clear threat is chosen on her own
//   course straight on (ownTurn: false), not on her predicted turn (her own
//   bear-away arced her into the second starboard boat: a second duck);
// - bot-rules.js headUpClear: the head-up search's clear / opening / closing
//   test and its hysteresis margin;
// - course-bot.js keepClearStep: the upwind duck stays within
//   DUCK_MAX_TWA_DEG (110) with a third boat near, she heads up to thread the
//   gap (scripts/bot-thread-gap-check.mjs, deterministic in dev mode).
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  snapshot, keepClearThreat, headUpClear, safeMargin,
  HEAD_UP_TWAS_DEG, HEAD_UP_MIN_OPEN_M, HEAD_UP_ENTER_EXTRA_M,
} from '../src/bot-rules.js';
import { headingForTwa } from '../src/course-bot.js';
import { runThreadGap, threadGapOk, formatThreadGap, THREAD_GAP_PASS } from '../scripts/bot-thread-gap-check.mjs';
import { THREAD_GAP_SITUATION } from '../src/bot-situations.js';

const WIND = 90; // from +Y

// A 4 m x 1.4 m hull at (x, y) sailing at signed TWA `twa` at `speed` m/s.
function boat(id, x, y, twa, speed = 2) {
  const h = headingForTwa(twa, WIND);
  const fx = Math.sin(h), fy = -Math.cos(h);
  const rx = fy, ry = -fx;
  const pts = [[2, 0], [0.6, 0.7], [-2, 0.7], [-2, -0.7], [0.6, -0.7]].map(([a, b]) => ({ x: x + fx * a + rx * b, y: y + fy * a + ry * b }));
  return { boatId: id, x, y, hull_angle: h, vx: fx * speed, vy: fy * speed, _ruleHull: pts, tacking: false };
}

test('keepClearThreat ignores her own turn by default (ownTurn: true restores the arc)', () => {
  // Port boat bearing away (w 0.3 rad/s): her arc runs into a starboard boat
  // her straight course clears.
  const me = snapshot(boat('p', 0, 0, 50), { w: 0.3 });
  const o = snapshot(boat('s', 8, 10, -50), { w: 0 });
  assert.equal(keepClearThreat(me, [o], WIND), null, 'straight on: no threat');
  const arc = keepClearThreat(me, [o], WIND, { ownTurn: true });
  assert.ok(arc, 'own-turn prediction sees the arc conflict');
  assert.equal(arc.rule, 'Rule 10');
  // The other boat's turn is still predicted either way.
  const meStraight = snapshot(boat('p', 0, 0, 50), { w: 0 });
  assert.deepEqual(keepClearThreat(meStraight, [o], WIND), keepClearThreat(meStraight, [o], WIND, { ownTurn: true }));
});

test('keepClearThreat picks the threat on the straight course among several boats', () => {
  const me = snapshot(boat('p', 0, 0, 50), { w: 0.3 });
  const arcOnly = snapshot(boat('s1', 8, 10, -50), { w: 0 });
  const far = snapshot(boat('s2', 40, 40, -50), { w: 0 });
  assert.equal(keepClearThreat(me, [far, arcOnly], WIND), null);
  assert.equal(keepClearThreat(me, [far, arcOnly], WIND, { ownTurn: true }).other.id, 's1');
});

test('headUpClear: clear, closing, opening, and the hysteresis extra', () => {
  assert.deepEqual(HEAD_UP_TWAS_DEG, [50, 60, 75, 90]);
  const me = snapshot(boat('p', 0, 0, 50));
  const h = me.hull_angle;
  // Nobody near: clear.
  assert.equal(headUpClear(me, [snapshot(boat('s', 40, 40, -50))], h).ok, true);
  // Starboard boat on a collision course: closing, not clear.
  const t = 3, hs = headingForTwa(-50, WIND);
  const coll = snapshot(boat('s', -Math.sin(hs) * 2 * t, Math.cos(hs) * 2 * t, -50));
  const rc = headUpClear(me, [coll], h);
  assert.equal(rc.ok, false);
  assert.ok(rc.minClear < safeMargin(me, coll));
  // Just past her stern and separating: inside the safe margin but opening.
  const open = snapshot(boat('s', -6, 0, -50));
  const ro = headUpClear(me, [open], h);
  assert.equal(ro.ok, true, 'opening counts as clear');
  assert.ok(ro.minClear < 3 && ro.minClear >= HEAD_UP_MIN_OPEN_M, `min clearance ${ro.minClear}`);
  // Hysteresis: switching to the head-up wants HEAD_UP_ENTER_EXTRA_M more.
  assert.equal(headUpClear(me, [open], h, { extra: HEAD_UP_ENTER_EXTRA_M }).ok, false);
  // Too close even if opening.
  assert.equal(headUpClear(me, [snapshot(boat('s', -5, 0, -50))], h).ok, false);
  // One closing boat among clear ones fails the heading.
  assert.equal(headUpClear(me, [snapshot(boat('s', 40, 40, -50)), coll], h).ok, false);
});

test('scenario 38: ducks the first starboard boat within 110 deg and threads the gap (deterministic)', () => {
  assert.equal(THREAD_GAP_SITUATION.index, 38);
  const r = runThreadGap();
  assert.ok(threadGapOk(r), formatThreadGap(r));
  assert.ok(r.maxTwa <= THREAD_GAP_PASS.maxTwa, `max TWA ${r.maxTwa}`);
  assert.equal(r.secondDuck, false, 'no second duck');
  assert.ok(r.passedAstern1, 'passed astern of the first starboard boat');
  // Rerun: same numbers (boat ids are a global counter, so drop them).
  const noIds = (x) => formatThreadGap(x).replace(/\(s\d+\)/g, '');
  assert.equal(noIds(runThreadGap()), noIds(r), 'same result on a rerun');
});
