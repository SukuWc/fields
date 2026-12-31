// Computer player two-tack start approach (src/course-bot.js, M3): deep
// below a short line neither close-hauled tack fetches the line inside its
// ends, so the bot stays on its tack and tacks once when the other tack
// fetches the planned crossing (approachPlan / twoTackDue). Headless runs use
// scenario 27 in dev mode (uniform wind) with a deep, narrow holding box.
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SimCore } from '../src/host.js';
import { getMarkTouches } from '../src/mark-touch.js';
import { boatStartGeometry } from '../src/start.js';
import {
  approachPlan, approachTack, approachCrossing, twoTackDue, twoTackOffset,
  START_LINE_INSET_M, START_LATERAL_PER_M, START_TWO_TACK_MARGIN_M,
} from '../src/course-bot.js';

const DT = 1 / 30;

test('approachPlan: same as approachTack whenever either tack fetches the line', () => {
  for (const len of [32, 52]) {
    const limit = len / 2 - START_LINE_INSET_M;
    for (let a = -len / 2; a <= len / 2; a += 1.5) {
      for (let d = 0; d <= 30; d += 0.75) {
        for (const cur of [1, -1]) {
          const reach = [1, -1].some((s) => Math.abs(approachCrossing(a, d, s)) <= limit);
          const p = approachPlan(a, d, len, cur);
          if (reach) {
            assert.equal(p.twoTack, false, `len ${len} a ${a} d ${d}`);
            assert.equal(p.tack, approachTack(a, d, len, cur));
          }
        }
      }
    }
  }
});

test('approachPlan: too deep for one tack -> stay on the current tack, tack once, cross inside', () => {
  // The replay case: 32 m line, 15 m deep in the middle. Port would cross at
  // +18, starboard at -18; the usable span is +-12.
  const len = 32, limit = len / 2 - START_LINE_INSET_M;
  for (const cur of [1, -1]) {
    const p = approachPlan(0, 15, len, cur);
    assert.equal(p.twoTack, true);
    assert.equal(p.tack, cur, 'no tack now: stays on her tack');
    assert.ok(Math.abs(p.crossing) <= limit - START_TWO_TACK_MARGIN_M + 1e-9, `crossing ${p.crossing}`);
    assert.ok(Math.sign(p.crossing) === -cur, 'crosses on the side she heads for after the tack');
    // Tack point: on her current track, from there the other tack crosses at the planned spot.
    const back = approachCrossing(p.tackAlong, p.tackBelow, -cur);
    assert.ok(Math.abs(back - p.crossing) < 1e-9, `tack point ${p.tackAlong},${p.tackBelow} -> ${back}`);
    assert.ok(p.tackBelow > 0 && p.tackBelow < 15);
    // Sailing her tack: not due before the tack point, due at / after it.
    const k = START_LATERAL_PER_M;
    const at = (m) => [cur * k * m, 15 - m];
    const dTack = 15 - p.tackBelow;
    assert.equal(twoTackDue(...at(dTack - 0.5), len, cur), false);
    assert.equal(twoTackDue(...at(dTack + 1e-6), len, cur), true);
  }
  // Outside a line end (both tracks miss past the same end): one-tack fallback.
  const out = approachPlan(30, 5, 32, 1);
  assert.equal(out.twoTack, false);
  assert.equal(out.tack, -1);
  // Planned crossing: half the usable half-span, at least the margin in from its end.
  assert.equal(twoTackOffset(32), 6);
  assert.equal(twoTackOffset(52), 11);
  assert.equal(twoTackOffset(20), 0);
});

// Scenario 27 (52 m line) in dev mode, the bot's holding box made deep and
// narrow around the middle so neither tack fetches the line from it.
function deepStart({ holdMinM = 22, holdMaxM = 25, startDelayS = 0, onTick = null, maxClock = 40 } = {}) {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 27 });
  core.tick({ dt: DT, held: [], present: false });
  const sim = core.sim;
  const bot = sim.raceBots[0];
  Object.assign(bot, { holdMinM, holdMaxM, boxHalfM: 4, holdCenterM: 0, startDelayS });
  const seq = sim.startSequence, line = seq.line;
  const b = sim.players.find((p) => p.boatId === bot.boatId);
  const r = { twoTackSeen: false, approachFlips: 0, ocs: 0, startAt: null, crossAlong: null, preGunBowOver: false, reasons: new Set() };
  let lastTack = null;
  const touches0 = getMarkTouches().length;
  for (let i = 0; i < 30 * 200; i++) {
    core.tick({ dt: DT, held: [], present: false });
    if (onTick && onTick({ sim, bot, b, seq, r })) break;
    if (bot.twoTack) r.twoTackSeen = true;
    if (bot.reason) r.reasons.add(bot.reason);
    if (seq.statusOf(b) === 'ocs') r.ocs++;
    if (seq.clock < 0 && -line.side(boatStartGeometry(b).bow) < 0) r.preGunBowOver = true;
    if (!seq.hasStarted(b) && bot.startPhase === 'approach') {
      const s = b.twa >= 0 ? 1 : -1;
      if (lastTack !== null && s !== lastTack && Math.abs(b.twa) < 90) r.approachFlips++;
      if (Math.abs(b.twa) < 90) lastTack = s;
    }
    if (r.startAt === null && seq.hasStarted(b)) {
      r.startAt = seq.stateFor(b).startTime;
      r.crossAlong = line.along(boatStartGeometry(b).bow) - line.len / 2;
    }
    if (seq.clock > maxClock || (r.startAt !== null && seq.clock > r.startAt + 2)) break;
  }
  r.touches = getMarkTouches().length - touches0;
  r.lineLen = line.len;
  return r;
}

test('deep start: holds, plans two tacks, tacks once and crosses inside the line', () => {
  const r = deepStart();
  assert.equal(r.twoTackSeen, true, 'two-tack plan used');
  assert.ok(r.reasons.has('start two-tack'), [...r.reasons].join(','));
  assert.equal(r.approachFlips, 1, `tacks on the approach: ${r.approachFlips}`);
  assert.equal(r.preGunBowOver, false, 'bow stayed below the line before the gun');
  assert.equal(r.ocs, 0);
  assert.ok(r.startAt !== null && r.startAt >= 0 && r.startAt < 8, `start at ${r.startAt}`);
  assert.ok(Math.abs(r.crossAlong) <= r.lineLen / 2 - 1, `crossed at ${r.crossAlong} of +-${r.lineLen / 2}`);
  assert.equal(r.touches, 0);
});

test('after the gun: a missing track no longer flips to the other missing track', () => {
  // Late approach (after the gun) from the deep box: she is too deep for
  // either tack. Simulate a one-tack plan that misses (as after being pushed
  // off it keeping clear) and check the post-gun check keeps her tack.
  let checked = null;
  deepStart({
    startDelayS: 25,
    onTick: ({ sim, bot, b, seq }) => {
      if (!(seq.clock > 0 && bot.approaching && bot.twoTack)) return false;
      const line = seq.line;
      const bow = boatStartGeometry(b).bow;
      const a = line.along(bow) - line.len / 2, d = -line.side(bow);
      const s = bot.approachTack;
      const limit = line.len / 2 - START_LINE_INSET_M;
      if (!(Math.abs(approachCrossing(a, d, s)) > limit && Math.abs(approachCrossing(a, d, -s)) > limit)) return false;
      const oldChoice = approachTack(a, d, line.len, s);
      bot.twoTack = false;   // a one-tack plan on s that misses the line
      bot.startStep(sim, b, seq);
      checked = { s, after: bot.approachTack, twoTack: bot.twoTack, oldChoice };
      return true;
    },
  });
  assert.ok(checked, 'reached a deep post-gun approach');
  assert.equal(checked.after, checked.s, 'kept her tack');
  assert.equal(checked.twoTack, true, 'planned a two-tack approach');
  // (main's approachTack fallback would have flipped whenever the other track missed by less.)
});

test('a bot that fetches the line on one tack never uses the two-tack plan (scenario 27 default box)', () => {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 27 });
  core.tick({ dt: DT, held: [], present: false });
  const sim = core.sim, bot = sim.raceBots[0], seq = sim.startSequence;
  const b = sim.players.find((p) => p.boatId === bot.boatId);
  let two = false, start = null;
  for (let i = 0; i < 30 * 120 && start === null; i++) {
    core.tick({ dt: DT, held: [], present: false });
    if (bot.twoTack || (bot.startPlan && bot.startPlan.twoTack)) two = true;
    if (seq.hasStarted(b)) start = seq.stateFor(b).startTime;
  }
  assert.equal(two, false);
  assert.ok(start !== null && start >= 0 && start <= 5, `start at ${start}`);
});
