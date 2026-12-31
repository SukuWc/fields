// Rule 10 cross ahead (replay europe-1-myba50b2-1, scenario 39):
// bot-rules.js crossAheadSafe, keepClearThreat with crossAhead, and the
// scenario 39 check (scripts/bot-cross-ahead-check.mjs).
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  snapshot, keepClearThreat, crossAheadSafe,
  CROSS_AHEAD_BOW_M, CROSS_AHEAD_MIN_CLEAR_M, CROSS_AHEAD_HOLD_CLEAR_M,
} from '../src/bot-rules.js';
import { headingForTwa, CourseBot } from '../src/course-bot.js';
import { runCrossAhead, crossAheadOk, unsafeOk, formatCrossAhead, UNSAFE_LEAD } from '../scripts/bot-cross-ahead-check.mjs';
import { CROSS_AHEAD_SITUATION } from '../src/bot-situations.js';

const WIND = 90; // from +Y

function boat(id, x, y, twa, speed = 2.7) {
  const h = headingForTwa(twa, WIND);
  const fx = Math.sin(h), fy = -Math.cos(h);
  const rx = fy, ry = -fx;
  const pts = [[2, 0], [0.6, 0.7], [-2, 0.7], [-2, -0.7], [0.6, -0.7]].map(([a, b]) => ({ x: x + fx * a + rx * b, y: y + fy * a + ry * b }));
  return { boatId: id, x, y, hull_angle: h, vx: fx * speed, vy: fy * speed, _ruleHull: pts, tacking: false, twa };
}

// Port at the origin; the starboard boat is placed so that the two
// close-hauled tracks meet at X, port reaching X `lead` s before starboard.
function pair(lead, dist = 25) {
  const hp = headingForTwa(50, WIND), hs = headingForTwa(-50, WIND);
  const X = { x: Math.sin(hp) * dist, y: -Math.cos(hp) * dist };
  const ts = dist / 2.7;
  const sx = X.x - Math.sin(hs) * 2.7 * (ts + lead), sy = X.y + Math.cos(hs) * 2.7 * (ts + lead);
  return { me: snapshot(boat('p', 0, 0, 50)), o: snapshot(boat('s', sx, sy, -50)) };
}

test('crossAheadSafe: well ahead is safe, close to the bow is not', () => {
  assert.equal(CROSS_AHEAD_BOW_M, 3);
  assert.equal(CROSS_AHEAD_MIN_CLEAR_M, 1.5);
  assert.ok(CROSS_AHEAD_HOLD_CLEAR_M < CROSS_AHEAD_MIN_CLEAR_M);
  const far = pair(4);
  const rf = crossAheadSafe(far.me, far.o, WIND);
  assert.equal(rf.ok, true, JSON.stringify(rf));
  assert.ok(rf.bowAhead >= CROSS_AHEAD_BOW_M);
  assert.ok(rf.minClear >= CROSS_AHEAD_MIN_CLEAR_M);
  const close = pair(0.5);
  const rc = crossAheadSafe(close.me, close.o, WIND);
  assert.equal(rc.ok, false, JSON.stringify(rc));
  // Not port vs starboard: no exemption.
  assert.equal(crossAheadSafe(far.o, far.me, WIND).ok, false);
  // Near the mark she is heading for: no exemption.
  assert.equal(crossAheadSafe(far.me, far.o, WIND, { mark: { x: 0, y: 5 }, markDist: 5 }).why, 'mark');
});

test('crossAheadSafe: a starboard boat\'s small yaw rate is not extrapolated as a turn', () => {
  const far = pair(3);
  const yaw = { ...far.o, w: -0.06 };
  const a = crossAheadSafe(far.me, far.o, WIND);
  const b = crossAheadSafe(far.me, yaw, WIND);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.minClear.toFixed(6), a.minClear.toFixed(6));
  assert.equal(b.tCross.toFixed(6), a.tCross.toFixed(6));
});

test('keepClearThreat: the Rule 10 threat is dropped only with the crossAhead option', () => {
  const far = pair(3);
  const plain = keepClearThreat(far.me, [far.o], WIND);
  const ca = keepClearThreat(far.me, [far.o], WIND, { crossAhead: {} });
  if (plain && plain.rule === 'Rule 10') assert.equal(ca, null);
  const close = pair(0.5);
  const pc = keepClearThreat(close.me, [close.o], WIND);
  const cc = keepClearThreat(close.me, [close.o], WIND, { crossAhead: {} });
  assert.deepEqual(cc, pc);
});

test('scenario 39: port holds and crosses ahead; lead 1 still gives way (deterministic)', () => {
  assert.equal(CROSS_AHEAD_SITUATION.index, 39);
  const r = runCrossAhead();
  assert.ok(crossAheadOk(r), formatCrossAhead(r));
  const u = runCrossAhead({ lead: UNSAFE_LEAD });
  assert.ok(unsafeOk(u), formatCrossAhead(u));
  assert.equal(formatCrossAhead(runCrossAhead()), formatCrossAhead(r));
});

test('crossChoice returns hold for a safe cross ahead, even with a third boat within 30 m', () => {
  const far = pair(3);
  const b = { ...boat('p', 0, 0, 50), twa: 50 };
  const bot = new CourseBot(b, { sim: null });
  bot.driver = { sim: null };
  const threat = { rule: 'Rule 10', other: far.o, giveWay: 'me' };
  assert.equal(bot.crossChoice(b, far.me, threat, 1, WIND, {}, () => true, [far.o]), 'hold');
  const third = snapshot(boat('t', 15, 5, -50));
  assert.equal(bot.crossChoice(b, far.me, threat, 1, WIND, {}, () => true, [far.o, third]), 'hold');
  const close = pair(0.5);
  const b2 = { ...boat('p', 0, 0, 50), twa: 50 };
  const bot2 = new CourseBot(b2, { sim: null });
  bot2.driver = { sim: null };
  const kind = bot2.crossChoice(b2, close.me, { rule: 'Rule 10', other: close.o, giveWay: 'me' }, 1, WIND, {}, () => true, [close.o]);
  assert.notEqual(kind, 'hold');
});
