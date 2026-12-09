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

// Penalty turns (scenario 28 trace: a 360° started from dead downwind left
// the penalty pending, so the bot circled for ever). The bot starts a turn
// only from a sailing angle, comes up to a broad reach first when running,
// and the penalty clears.
import { penaltyStartOk, PENALTY_START_MAX_DEG, nextCourseTarget } from '../src/course-bot.js';
import { SimCore } from '../src/host.js';
import { chargePendingPenalty, pendingPenaltyCount } from '../src/rules.js';

test('penaltyStartOk: not from dead downwind or head to wind', () => {
  assert.equal(penaltyStartOk(179), false);
  assert.equal(penaltyStartOk(-175), false);
  assert.equal(penaltyStartOk(10), false);
  assert.equal(penaltyStartOk(90), true);
  assert.equal(penaltyStartOk(-50), true);
});

test('a penalised running bot sets up on a reach, turns once and clears the penalty', () => {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 26 });
  core.tick({ dt: 1 / 30, held: [], present: false });
  const sim = core.sim, b = sim.players[0], bot = sim.raceBots[0];
  let i = 0;
  // Sail until she runs downwind (after the windward mark).
  for (; i < 30 * 200 && !(sim.course.progressFor(b).target >= 1 && Math.abs(b.twa) > 150); i++) core.tick({ dt: 1 / 30, held: [], present: false });
  assert.ok(Math.abs(b.twa) > 150, `running (twa ${b.twa})`);
  chargePendingPenalty(b, { time: sim.rulesTime });
  let turns = 0, startedTwa = null, was = false;
  for (let k = 0; k < 30 * 40 && pendingPenaltyCount(b) > 0; k++) {
    core.tick({ dt: 1 / 30, held: [], present: false });
    if (b.penalty_turn && !was) { turns++; if (startedTwa === null) startedTwa = b.twa; }
    was = !!b.penalty_turn;
  }
  assert.equal(pendingPenaltyCount(b), 0, 'penalty cleared');
  assert.equal(turns, 1, 'one turn');
  assert.ok(Math.abs(startedTwa) <= PENALTY_START_MAX_DEG + 1, `turn started on a reach (twa ${startedTwa})`);
  assert.equal(bot.stopped, false, 'bot still sailing');
});

test('Rule 18.2: a starboard boat outside keeps clear of an inside boat entitled to mark-room', () => {
  // Without the entitlement the port boat keeps clear (Rule 10) ...
  const stbd = snapshot(meeting('s', -50, 3));
  const insidePort = snapshot(meeting('p', 130, 3), { room: true });
  const threat = keepClearThreat(stbd, [insidePort], WIND);
  assert.ok(threat, 'outside boat sees a conflict with the entitled inside boat');
  assert.equal(threat.rule, 'Rule 18');
  const act = avoidAction(stbd, threat, -1, WIND, { upwind: true, canTack: () => false });
  assert.equal(act.kind, 'avoid-18');
  // Not entitled: Section A as before.
  assert.equal(keepClearThreat(stbd, [snapshot(meeting('p', 130, 3))], WIND), null);
});

test('awkward starts near the windward mark: the bot only goes round the right way and the mark counts', () => {
  const starts = [
    ['wrong side, level with the mark', -6, 1, false],
    ['above the mark, just past the midpoint ray the wrong way', -2, 8, false],
    ['inside the zone on the right side, on the wrong tack', 7, -3, true],
    ['wrong side, below the mark', -8, -4, false],
    // Pinned slow against the mark she drifts back before she gets going:
    // only the count within the time limit is required.
    ['close to the mark on the wrong tack (slow, little steerage)', 4, -4, true, 360],
  ];
  for (const [name, dx, dy, flip, maxUnwind = 45] of starts) {
    const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
    core.command({ type: 'devMode', on: true });
    core.command({ type: 'restart', scenario: 26 });
    const tick = () => core.tick({ dt: 1 / 30, held: [], present: false });
    tick();
    const sim = core.sim, b = sim.players[0];
    for (let i = 0; i < 30 * 60 && !(sim.course.progressFor(b).target === 0 && b.y > 0); i++) tick();
    const tgt = nextCourseTarget(sim.course, b);
    assert.equal(tgt.side, 1, 'port rounding');
    const at = tgt.at;
    const ang = b.physics_model.getAngle();
    b.physics_model.setTransform({ x: at.x + dx, y: at.y + dy }, flip ? -ang : ang);
    tick();
    const tr = () => sim.course.progressFor(b).trackers.get(0);
    let worst = Infinity, last = tr() && tr().entered ? tr().swept : null, drop = 0;
    let i = 0;
    for (; i < 30 * 60 && sim.course.progressFor(b).target === 0; i++) {
      tick();
      const t = tr();
      if (t && t.entered) { if (last !== null) drop = Math.max(drop, last - t.swept); last = Math.max(last ?? -Infinity, t.swept); worst = Math.min(worst, t.swept); }
    }
    assert.ok(sim.course.progressFor(b).target >= 1, `${name}: mark counted within 60 s`);
    assert.ok(drop < maxUnwind, `${name}: never went back round the wrong way (unwound ${drop.toFixed(0)}°)`);
  }
});


test('scenario 28: bot decisions do not depend on the order the bots are processed in', () => {
  const run = (reverse) => {
    const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
    core.command({ type: 'devMode', on: true });
    core.command({ type: 'restart', scenario: 28 });
    core.tick({ dt: 1 / 30, held: [], present: false });
    if (reverse) core.sim.raceBots.reverse();
    const trace = [];
    for (let i = 0; i < 30 * 120; i++) {
      core.tick({ dt: 1 / 30, held: [], present: false });
      if (i % 30 === 0) trace.push(core.sim.players.map((b) => `${b.x.toFixed(4)},${b.y.toFixed(4)},${b.hull_angle.toFixed(4)}`).join(' '));
    }
    return trace;
  };
  const a = run(false), b = run(true);
  const d = a.findIndex((t, i) => t !== b[i]);
  assert.equal(d, -1, `first difference at ${d} s: ${a[d]} vs ${b[d]}`);
});

test('Rule 10 crossing: a luffing / bearing-away starboard boat still holds right of way; the port boat keeps clear', () => {
  // Starboard boat heading up in a gust (turn rate toward the wind) and the
  // port boat bearing away: the turning prediction would carry both across
  // the wind; who keeps clear must still be judged on their tacks now.
  for (const w of [-0.8, -0.4, 0.4, 0.8]) {
    const stbd = snapshot(meeting('s', -50, 3), { w });
    const port = snapshot(meeting('p', 50, 3));
    assert.equal(keepClearThreat(stbd, [port], WIND), null, `starboard holds (turn rate ${w})`);
    const t = keepClearThreat(port, [stbd], WIND);
    assert.ok(t && t.rule === 'Rule 10', `port keeps clear under Rule 10 (turn rate ${w})`);
  }
});

test('tack abort: just past head to wind, a starboard boat now in the way -> bear back onto the old tack and hold it', async () => {
  const { CourseBot } = await import('../src/course-bot.js');
  // She has just come through head to wind onto port (TWA +10), tacking
  // from starboard; a starboard boat would cross her port close-hauled
  // course in 4 s.
  const h50 = headingForTwa(50, WIND);
  const at = { x: Math.sin(h50) * 2 * 4, y: -Math.cos(h50) * 2 * 4 };
  const me = snapshot({ ...boat('me', 0, 0, 10, 2), tacking: true, tackingOnto: 'port' });
  const stbd = snapshot(meeting('s', -50, 4, 2, at));
  const self = { turnFrom: -1, steps: 100, tackRefused: 0, driver: { sim: null } };
  const out = CourseBot.prototype.tackAbortStep.call(self, { twa: 10 }, me, [stbd], 1, WIND, 50);
  assert.ok(out < 0, `bears back onto starboard (plan ${out})`);
  assert.equal(self.leg, 'tack-abort');
  assert.ok(self.abortHold && self.abortHold.side === -1, 'holds starboard');
  // Back on starboard, a plan to tack again is held off while abortHold lasts.
  const me2 = snapshot(boat('me', 0, 0, -45, 1.5));
  const held = CourseBot.prototype.rule13Filter.call(self, { twa: -45, tacking: false }, me2, [], -1, WIND, 50);
  assert.ok(held < 0, `no straight tack back (plan ${held})`);
  // No boat in the way: the tack goes on.
  const free = { turnFrom: -1, steps: 100, tackRefused: 0, driver: { sim: null } };
  assert.equal(CourseBot.prototype.tackAbortStep.call(free, { twa: 10 }, me, [], 1, WIND, 50), 50);
});

test('headingTwa inverts headingForTwa', async () => {
  const { headingTwa } = await import('../src/course-bot.js');
  for (const a of [-150, -50, -5, 10, 45, 120, 179]) assert.ok(Math.abs(headingTwa(headingForTwa(a, WIND), WIND) - a) < 1e-6, String(a));
});

test('Rule 13 check: a boat mid-tack is checked straight on along the new heading, with a closing-speed margin', () => {
  // Turning fast (w) mid-tack: the check must not predict her turning on.
  const h50 = headingForTwa(50, WIND);
  const at = { x: Math.sin(h50) * 2 * 4, y: -Math.cos(h50) * 2 * 4 };
  const me = { ...snapshot(boat('me', 0, 0, -5, 2)), w: -1.0 };
  const stbd = snapshot(meeting('s', -50, 4, 3, at));
  assert.equal(wouldTackInto(me, h50, [stbd]), true, 'tack onto port in front of a starboard boat refused');
});

test('Rule 13 check after the start: no gybe onto port with a starboard boat close by (e.g. still rounding the mark)', async () => {
  const { CourseBot } = await import('../src/course-bot.js');
  const self = () => ({ steps: 100, tackRefused: 0, driver: { sim: null } });
  // Running on starboard (TWA −150), planning to gybe onto port (+160).
  const me = snapshot(boat('me', 0, 0, -150, 2));
  // A starboard boat 6 m to the side, turning round the mark (heading away).
  const stbd = { ...snapshot(boat('s', 6, 0, -80, 1.5)), w: 0.8 };
  const out = CourseBot.prototype.rule13Filter.call(self(), { twa: -150, tacking: false }, me, [stbd], -1, WIND, 160);
  assert.ok(out < 0, `stays on starboard (plan ${out})`);
  // Nobody near: the gybe goes ahead.
  assert.equal(CourseBot.prototype.rule13Filter.call(self(), { twa: -150, tacking: false }, me, [], -1, WIND, 160), 160);
});
