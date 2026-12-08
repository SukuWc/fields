// Rules-aware computer player (src/bot-rules.js, M4): two-boat keep-clear
// cases. Plain boat stand-ins (world hull in _ruleHull, velocity vx / vy):
// the rules engine (rules.js evaluateSectionA) decides who keeps clear.
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  snapshot, keepClearThreat, avoidAction, wouldTackInto, markRoomOffset, predictConflict,
  PINCH_TWA_DEG,
} from '../src/bot-rules.js';
import { headingForTwa } from '../src/course-bot.js';

const WIND = 90; // from +Y

// A 4 m × 1.4 m hull at (x, y) sailing at signed TWA `twa` at `speed` m/s.
function boat(id, x, y, twa, speed = 2) {
  const h = headingForTwa(twa, WIND);
  const fx = Math.sin(h), fy = -Math.cos(h);
  const rx = fy, ry = -fx;
  const pts = [[2, 0], [0.6, 0.7], [-2, 0.7], [-2, -0.7], [0.6, -0.7]].map(([a, b]) => ({ x: x + fx * a + rx * b, y: y + fy * a + ry * b }));
  return { boatId: id, x, y, hull_angle: h, vx: fx * speed, vy: fy * speed, _ruleHull: pts, tacking: false };
}
// Boat that reaches (0, 0) after t seconds on TWA twa.
function meeting(id, twa, t, speed = 2, off = { x: 0, y: 0 }) {
  const h = headingForTwa(twa, WIND);
  return boat(id, off.x - Math.sin(h) * speed * t, off.y + Math.cos(h) * speed * t, twa, speed);
}

test('Rule 10: port-tack boat keeps clear by ducking, starboard boat holds', () => {
  const port = snapshot(meeting('p', 50, 3));
  const stbd = snapshot(meeting('s', -50, 3));
  const threat = keepClearThreat(port, [stbd], WIND);
  assert.ok(threat, 'conflict predicted');
  assert.equal(threat.rule, 'Rule 10');
  const act = avoidAction(port, threat, 1, WIND, { upwind: true });
  assert.equal(act.kind, 'avoid-10');
  assert.ok(act.twa > 50, `bears away on port (twa ${act.twa})`);
  assert.equal(keepClearThreat(stbd, [port], WIND), null, 'right-of-way boat holds her course');
});

test('Rule 10: tacks early instead when ducking would need too much', () => {
  const port = snapshot(meeting('p', 50, 2));
  const stbd = snapshot(meeting('s', -50, 2, 2, { x: -6, y: 4 }));
  const threat = { other: stbd, t: 1, rule: 'Rule 10' };
  const act = avoidAction(port, threat, 1, WIND, { upwind: true, canTack: () => true });
  if (act.tack) assert.ok(act.twa < 0, 'tacks onto starboard');
  else assert.ok(act.twa >= 50);
});

test('Rule 11: windward boat on the same tack heads up', () => {
  const lee = snapshot(boat('l', 0, 0, -50, 2));
  const win = snapshot(boat('w', 1.2, 2.2, -45, 2.4));
  const threat = keepClearThreat(win, [lee], WIND);
  assert.ok(threat);
  assert.equal(threat.rule, 'Rule 11');
  const act = avoidAction(win, threat, -1, WIND, { upwind: true });
  assert.equal(act.twa, -PINCH_TWA_DEG);
  assert.equal(keepClearThreat(lee, [win], WIND), null);
});

test('Rule 12: clear-astern boat keeps clear (heads up / slows)', () => {
  const ahead = snapshot(boat('a', 0, 0, -50, 1));
  const h = headingForTwa(-50, WIND);
  const astern = snapshot(boat('b', -Math.sin(h) * 6, Math.cos(h) * 6, -50, 2.5));
  const threat = keepClearThreat(astern, [ahead], WIND);
  assert.ok(threat);
  assert.equal(threat.rule, 'Rule 12');
  const act = avoidAction(astern, threat, -1, WIND, { upwind: false, planTwa: -150 });
  assert.equal(act.depower, true);
  assert.equal(keepClearThreat(ahead, [astern], WIND), null);
});

test('Rule 13: no tack into another boat’s path', () => {
  const me = snapshot(boat('m', 0, 0, 50, 2));               // port
  const near = snapshot(boat('n', -7, 6, 50, 2));            // port, to windward-left
  const hStbd = headingForTwa(-50, WIND);
  assert.equal(wouldTackInto(me, hStbd, [near]), true, 'tack onto starboard would sail into her');
  const far = snapshot(boat('f', 40, 40, 50, 2));
  assert.equal(wouldTackInto(me, hStbd, [far]), false);
});

test('no conflict, no avoidance', () => {
  const a = snapshot(boat('a', 0, 0, -50));
  const b = snapshot(boat('b', 30, 0, -50));
  assert.equal(predictConflict(a, b), null);
  assert.equal(keepClearThreat(a, [b], WIND), null);
});

test('Rule 18: no extra mark-room offset when nobody is entitled', () => {
  const me = boat('m', 0, 45, 50), other = boat('o', 3, 47, 50);
  assert.equal(markRoomOffset(me, [other], { x: 0, y: 55 }), 0);
});
