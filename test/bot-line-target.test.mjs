// Windward-mark line target for the computer player (src/bot-path.js
// lineTarget / windwardLineTarget, src/course-bot.js courseStep / sailTo):
// the zig-zag aims at the middle of a line 2..7 m upwind of the mark, the
// path ends where a leg first crosses it, and crossing it starts the
// rounding. Dev wind (from +Y), headless SimCore.
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SimCore } from '../src/host.js';
import { Boat } from '../src/boat.js';
import { Mark, markMassForBoat } from '../src/mark.js';
import { Course, Gate, PORT, STARBOARD } from '../src/course.js';
import { CourseBot, headingForTwa } from '../src/course-bot.js';
import { pendingPenaltyCount, resetContacts } from '../src/rules.js';
import { DMath } from '../src/det-math.js';
import { planPath, windwardLineTarget, lineTarget, lineCrossing, lineSide, cutAtLine, lineGuardCrossing, closeHauledDir, pathWindFrame, LINE_TARGET_LO_M, LINE_TARGET_HI_M } from '../src/bot-path.js';
import { botAimGuides } from '../src/scene-build.js';
import { View } from '../src/view.js';

const M = { x: 0, y: 55 };
const WIND = 90;                       // from +Y: upwind is +y, +n (port tack's side) is +x
const MAP = { width: 100, height: 200 };
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

test('line target: 2..7 m straight upwind of the mark, crossed from the rounding side', () => {
  const L = windwardLineTarget(M, WIND, PORT);
  assert.equal(L.kind, 'line');
  assert.ok(near(L.a.x, 0, 1e-9) && near(L.a.y, M.y + LINE_TARGET_LO_M, 1e-9), JSON.stringify(L.a));
  assert.ok(near(L.b.x, 0, 1e-9) && near(L.b.y, M.y + LINE_TARGET_HI_M, 1e-9), JSON.stringify(L.b));
  assert.ok(near(L.mid.y, M.y + (LINE_TARGET_LO_M + LINE_TARGET_HI_M) / 2, 1e-9));
  assert.equal(LINE_TARGET_LO_M, 2, 'low end raised from 1 m to 2 m (Rule 31 clearance)');
  // Port rounding: she comes from +x (the right looking upwind).
  assert.ok(lineSide({ x: 10, y: 50 }, L) > 0 && lineSide({ x: -10, y: 50 }, L) < 0);
  assert.notEqual(lineCrossing({ x: 3, y: 58 }, { x: -3, y: 60 }, L), null, 'right to left crosses');
  assert.equal(lineCrossing({ x: -3, y: 58 }, { x: 3, y: 60 }, L), null, 'left to right (wrong side) does not');
  assert.equal(lineCrossing({ x: 3, y: 54 }, { x: -3, y: 56 }, L), null, 'below the low end does not');
  assert.equal(lineCrossing({ x: 3, y: 63 }, { x: -3, y: 64 }, L), null, 'above the high end does not');
  const S = windwardLineTarget(M, WIND, STARBOARD);
  assert.ok(lineSide({ x: -10, y: 50 }, S) > 0, 'starboard rounding: from the left');
});

test('line target rotates with the wind', () => {
  for (const w of [70, 90, 105, 135]) {
    const L = windwardLineTarget(M, w, PORT);
    const f = pathWindFrame(w);
    const ex = L.b.x - L.a.x, ey = L.b.y - L.a.y, el = Math.hypot(ex, ey);
    assert.ok(near(el, LINE_TARGET_HI_M - LINE_TARGET_LO_M, 1e-9));
    assert.ok(near(ex / el, f.ux, 1e-9) && near(ey / el, f.uy, 1e-9), 'along the wind at ' + w);
    assert.ok(near(Math.hypot(L.a.x - M.x, L.a.y - M.y), LINE_TARGET_LO_M, 1e-9));
    assert.ok(near(L.from.x, f.nx, 1e-9) && near(L.from.y, f.ny, 1e-9), 'from the right looking upwind');
  }
  const a = windwardLineTarget(M, 90, PORT), b = windwardLineTarget(M, 110, PORT);
  assert.ok(Math.abs(a.b.x - b.b.x) > 1, 'a 20° shift swings the top end');
});

// p on starboard, D along the leg from where it crosses the axis h above the mark.
function startFor(h, D = 30) {
  const d = closeHauledDir(pathWindFrame(WIND), -1, 50);
  return { x: M.x - d.x * D, y: M.y + h - d.y * D };
}

test('a leg that crosses the line finishes the path with 0 tacks', () => {
  const L = windwardLineTarget(M, WIND, PORT);
  for (const h of [2.3, 3, 4.5, 6, 6.8]) {
    const p = startFor(h);
    const path = planPath(p, L, WIND, -1, [], MAP);
    assert.equal(path.tacks, 0, 'h ' + h);
    assert.equal(path.pts.length, 2, 'one leg, h ' + h);
    assert.ok(path.lineHit && path.line);
    const end = path.pts[1];
    assert.ok(near(end.x, 0, 1e-6) && near(end.y, M.y + h, 1e-6), 'ends on the line where the leg crosses it: ' + JSON.stringify(end));
  }
});

test('slightly low or high on the layline: line target 0 tacks, the old point aims 1-2', () => {
  const L = windwardLineTarget(M, WIND, PORT);
  // Old aims: the rounding waypoint 7 m above the mark (ROUND_BEYOND_M, the
  // aim inside the rounding phase) and a point aim at the line middle.
  const beyond = { x: M.x, y: M.y + 7 };
  const rows = [];
  for (const h of [2.5, 3.5, 6.5]) {
    const p = startFor(h, 25);
    const line = planPath(p, L, WIND, -1, [], MAP).tacks;
    const oldBeyond = planPath(p, beyond, WIND, -1, [], MAP).tacks;
    const oldMid = planPath(p, L.mid, WIND, -1, [], MAP).tacks;
    rows.push({ h, line, oldBeyond, oldMid });
    assert.equal(line, 0, 'line target, h ' + h);
    assert.ok(oldBeyond >= 1, 'point aim 7 m above: needs a tack, h ' + h);
  }
  // Slightly low of the middle (2.5, 3.5 m): the point aim at the middle needs a tack too.
  assert.ok(rows[0].oldMid >= 1 && rows[1].oldMid >= 1, JSON.stringify(rows));
});

test('post-tack path: the same line target, tack-now counted on top', () => {
  const L = windwardLineTarget(M, WIND, PORT);
  // On port (s = +1) where the starboard beat crosses the line 4 m up.
  const p = startFor(4, 30);
  const cur = planPath(p, L, WIND, 1, [], MAP);
  const tk = planPath(p, L, WIND, -1, [], MAP);
  assert.ok(cur.line && tk.line);
  assert.ok(tk.lineHit, 'the starboard path ends on the line');
  const last = tk.pts[tk.pts.length - 1];
  assert.ok(near(last.x, 0, 1e-6) && last.y >= M.y + LINE_TARGET_LO_M - 1e-6 && last.y <= M.y + LINE_TARGET_HI_M + 1e-6, JSON.stringify(last));
});

test('under-laying into the mark: a hitch LINE_HITCH_M before the axis, never through the guard', () => {
  const L = windwardLineTarget(M, WIND, PORT);
  const p = startFor(0.5, 30);            // would cross 0.5 m above the mark centre
  assert.ok(lineGuardCrossing(p, closeHauledDir(pathWindFrame(WIND), -1, 50), L));
  const path = planPath(p, L, WIND, -1, [], MAP);
  assert.equal(path.tacks, 2, 'hitch onto port and back: ' + JSON.stringify(path.pts));
  assert.ok(path.lineHit);
  for (let i = 1; i < path.pts.length; i++) {
    const a = path.pts[i - 1], b = path.pts[i];
    const n = 40;
    for (let k = 0; k <= n; k++) {
      const x = a.x + (b.x - a.x) * k / n, y = a.y + (b.y - a.y) * k / n;
      assert.ok(Math.hypot(x - M.x, y - M.y) > 2, 'clear of the mark at ' + x + ',' + y);
    }
  }
});

test('cutAtLine: generic line (no side) cut either way', () => {
  const L = lineTarget({ x: -5, y: 0 }, { x: 5, y: 0 });
  assert.deepEqual(cutAtLine([{ x: 0, y: -5 }, { x: 0, y: 5 }], L), [{ x: 0, y: -5 }, { x: 0, y: 0 }]);
  assert.deepEqual(cutAtLine([{ x: 0, y: 5 }, { x: 0, y: -5 }], L), [{ x: 0, y: 5 }, { x: 0, y: 0 }]);
  assert.equal(cutAtLine([{ x: 9, y: -5 }, { x: 9, y: 5 }], L), null);
});

test('overlay: the line target is drawn as a line in the aim colour (instead of the point crosshair)', () => {
  const view = new View();
  view.input_bot_aim_point(true);
  const g = botAimGuides([{ aim: [0, 59.5], ak: 'line', aln: [0, 57, 0, 62] }], view);
  const g0 = botAimGuides([{ aim: [0, 59.5], ak: 'point' }], view);
  const color = g0[0].color;
  assert.ok(g.some((s) => s.x1 === 0 && s.y1 === 57 && s.x2 === 0 && s.y2 === 62 && s.color === color), 'line guide');
  // One style at a time (test/bot-line-target-more.test.mjs has the details).
  assert.ok(!g.some((s) => s.type === 'guide' && Math.abs(Math.hypot(s.x1, s.y1 - 59.5) - 1.6) < 1e-6), 'no point ring');
});

// Single boat, windward mark (0, 55) then a leeward gate, dev wind.
const DT = 1 / 30;
function race(start, twa, { side = PORT, maxS = 120, frames = false, wing = null, courseStart = { x: 0, y: -70 } } = {}) {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 5 });
  const sim = core.sim;
  resetContacts();
  const wind = sim.map.wind_direction ?? 90;
  const h = headingForTwa(twa, wind);
  const boat = new Boat(sim.map, start.x, start.y, h);
  boat.physics_model.setLinearVelocity({ x: DMath.sin(h) * 2.5, y: -DMath.cos(h) * 2.5 });
  const mass = markMassForBoat(boat.physics_model);
  const wm = new Mark(sim.map, M.x, M.y, { mass });
  const ga = new Mark(sim.map, -8, -55, { mass }), gb = new Mark(sim.map, 8, -55, { mass });
  sim.marks.push(wm, ga, gb);
  sim.players.push(boat);
  if (wing) {
    const wg = new Mark(sim.map, wing.x, wing.y, { mass });
    sim.marks.push(wg);
    sim.course = new Course([wm, wg], { start: courseStart, laps: 1, sides: [side, side] });
  } else sim.course = new Course([wm, new Gate(ga, gb)], { start: courseStart, laps: 1, sides: [side, PORT] });
  const bot = new CourseBot(boat, { sim });
  sim.raceBots = [bot];
  const out = { tacks: 0, minD: Infinity, pen: 0, rounded: false, unrounded: 0, lineSeen: false, pathLine: false, tackLine: false, aln: false, crossings: 0, swept: null };
  let twa0 = boat.twa, was = false;
  const view = new View();
  view.input_bot_aim_point(true);
  for (let i = 0; i < maxS * 30; i++) {
    core.tick({ dt: DT, held: [], present: false });
    const d = DMath.hypot(boat.x - wm.x, boat.y - wm.y);
    out.minD = Math.min(out.minD, d);
    out.pen = Math.max(out.pen, pendingPenaltyCount(boat));
    // Physical tacks (TWA through head to wind) in the last 60 m.
    if (d < 60 && Math.abs(twa0) < 100 && Math.abs(boat.twa) < 100 && Math.sign(twa0) !== Math.sign(boat.twa)) out.tacks++;
    twa0 = boat.twa;
    if (bot.aimLine) {
      out.lineSeen = true;
      if (bot.path && bot.path.line) out.pathLine = true;
      if (bot.pathTack && bot.pathTack.line) out.tackLine = true;
      if (frames && !out.aln && i % 30 === 0) {
        const st = core.tick({ dt: 0, held: [], present: true, view }).state;
        if (st.boats[0] && Array.isArray(st.boats[0].aln)) out.aln = st.boats[0].aln;
      }
    }
    const prog = sim.course.progressFor(boat);
    const now = prog.target >= 1;
    if (was && !now) out.unrounded++;
    was = now;
    if (now && !out.rounded) {
      out.rounded = true;
      const tr = prog.trackers && prog.trackers.get(0);
      out.swept = tr ? tr.swept : null;
      out.crossings = bot.lineCrossings;
    }
    if (now && d > 15) break;
  }
  return out;
}

test('windward mark: the line target removes the extra tacks at the top, rounding on the required side', () => {
  // On main (point aim, rounding waypoint 7 m above the mark) these starts
  // made 3-4 tacks each in the last 60 m (17 in all, two at the top of the
  // mark each); with the line target 1 each.
  for (const [x, twa, side] of [[-20, -45, PORT], [-10, -45, PORT], [-30, -45, PORT], [20, 45, STARBOARD], [10, 45, STARBOARD]]) {
    const r = race({ x, y: -20 }, twa, { side, frames: x === -20 });
    const tag = JSON.stringify({ x, twa, side, r });
    assert.ok(r.rounded, 'rounded ' + tag);
    assert.equal(r.unrounded, 0, 'never un-rounded ' + tag);
    assert.equal(r.pen, 0, 'no mark touch ' + tag);
    assert.ok(r.minD >= 2, 'clear of the mark ' + tag);
    assert.ok(r.swept > 0, 'swept round on the required side ' + tag);
    assert.ok(r.lineSeen && r.pathLine && r.tackLine, 'path and post-tack path use the line ' + tag);
    assert.ok(r.crossings <= 1, 'line crossed once at most ' + tag);
    assert.ok(r.tacks <= 1, 'at most one tack in the last 60 m ' + tag);
    if (x === -20) {
      assert.ok(Array.isArray(r.aln) && r.aln.length === 4, 'scene state aln ' + tag);
      assert.ok(Math.abs(r.aln[0] - M.x) < 0.2 && Math.abs(r.aln[1] - (M.y + LINE_TARGET_LO_M)) < 0.2 && Math.abs(r.aln[3] - (M.y + LINE_TARGET_HI_M)) < 0.2, 'aln ' + tag);
    }
  }
});

test('skewed beat: crossing the line starts the rounding, which bears away round the mark on the required side', () => {
  // Course start off to the right (incoming leg 18-26° off the wind): the
  // midpoint ray leans past dead upwind, so she crosses the line before the
  // mark counts as rounded and the rounding phase bears her away round it.
  // (main, point aim: a mark touch from x = 0 with either start.)
  for (const cx of [40, 60]) for (const [x, twa] of [[-20, -45], [0, -45]]) {
    const r = race({ x, y: -20 }, twa, { courseStart: { x: cx, y: -70 } });
    const tag = JSON.stringify({ cx, x, twa, r });
    assert.ok(r.rounded && r.unrounded === 0, tag);
    assert.equal(r.pen, 0, 'no mark touch ' + tag);
    assert.ok(r.minD >= 2, tag);
    assert.ok(r.swept > 0, 'required side ' + tag);
    assert.equal(r.crossings, 1, 'rounding started at the line ' + tag);
    assert.ok(r.tacks <= 1, tag);
  }
});

test('windward mark sweep: no touches, never un-rounded, no more tacks than before', () => {
  let tacks = 0, n = 0;
  for (const x of [-30, -15, 0, 15, 30]) for (const y of [-40, 0, 25]) for (const twa of [-45, 45]) {
    const r = race({ x, y }, twa);
    const tag = JSON.stringify({ x, y, twa, r });
    assert.ok(r.rounded && r.unrounded === 0 && r.pen === 0, tag);
    assert.ok(r.minD >= 2, tag);
    tacks += r.tacks; n++;
  }
  // main (point aim): 87 tacks in the last 60 m over these 30 starts (and
  // two mark touches); line target: 67.
  assert.ok(tacks <= 72, 'tacks in the last 60 m: ' + tacks + ' over ' + n);
});
