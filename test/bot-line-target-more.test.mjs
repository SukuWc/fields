// Gate and finish line targets for the computer player (src/bot-path.js
// segmentLineTarget / gateMarkLineTarget, src/course-bot.js courseStep /
// sailTo / gateLine / finishLine), and the point / line overlay styles
// (src/scene-state.js ak / aln, src/scene-build.js botAimGuides). Dev wind
// (from +Y), headless SimCore.
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SimCore } from '../src/host.js';
import { Boat } from '../src/boat.js';
import { Mark, markMassForBoat, MARK_RADIUS } from '../src/mark.js';
import { Course, Gate } from '../src/course.js';
import { FinishLine, RaceResults } from '../src/finish.js';
import { boatStartGeometry } from '../src/start.js';
import { CourseBot, headingForTwa } from '../src/course-bot.js';
import { pendingPenaltyCount, resetContacts } from '../src/rules.js';
import { DMath } from '../src/det-math.js';
import { planPath, segmentLineTarget, gateMarkLineTarget, lineCrossing, lineSide, closeHauledDir, pathWindFrame, LINE_END_INSET_M, GATE_LINE_LO_M, GATE_LINE_HI_M } from '../src/bot-path.js';
import { botAimGuides, BOT_LINE_TARGET_PX, BOT_AIM_RING_M } from '../src/scene-build.js';
import { View } from '../src/view.js';

const WIND = 90;                         // from +Y: upwind is +y
const MAP = { width: 100, height: 200 };
const HALF_BEAM = 0.75;
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const FIN_UP = { pin: { x: -12, y: 50 }, boat: { x: 12, y: 50 } };   // beat to the finish (from below)

test('finish line target: the finish line inset 3 m from each end, crossed from the course side', () => {
  const fl = new FinishLine(FIN_UP.boat, FIN_UP.pin, { x: 0, y: -55 });
  const L = segmentLineTarget(fl.a, fl.b, { x: -fl.nx, y: -fl.ny });
  assert.equal(LINE_END_INSET_M, 3);
  assert.ok(near(L.a.x, -9) && near(L.a.y, 50) && near(L.b.x, 9) && near(L.b.y, 50), JSON.stringify(L));
  assert.ok(near(L.mid.x, 0) && near(L.mid.y, 50));
  assert.ok(lineSide({ x: 0, y: 40 }, L) > 0, 'course side is the from side');
  assert.notEqual(lineCrossing({ x: 2, y: 48 }, { x: 3, y: 52 }, L), null, 'forward crossing counts');
  assert.equal(lineCrossing({ x: 3, y: 52 }, { x: 2, y: 48 }, L), null, 'backward crossing does not');
  assert.equal(lineCrossing({ x: 10, y: 48 }, { x: 11, y: 52 }, L), null, 'inside the 3 m inset does not');
  // A short line keeps at least 1 m between the insets.
  const S = segmentLineTarget({ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 0, y: -1 });
  assert.ok(near(S.b.x - S.a.x, 1, 1e-9) && near(S.mid.x, 2.5, 1e-9), JSON.stringify(S));
});

test('gate line target: a turning-back gate uses 3..7 m in from the mark she rounds, else the whole inset gate', () => {
  const A = { x: -8, y: -55 }, B = { x: 8, y: -55 };
  const from = { x: 0, y: 1 };           // crossed downwind (from +y)
  const LB = gateMarkLineTarget(B, A, from);
  assert.ok(near(LB.a.x, 8 - GATE_LINE_LO_M) && near(LB.b.x, 8 - GATE_LINE_HI_M) && near(LB.mid.x, 3), JSON.stringify(LB));
  assert.ok(near(LB.mid.x, 8 - 5), 'middle on the old 5 m gate slot (ROUND_OFFSET_M)');
  const LA = gateMarkLineTarget(A, B, from);
  assert.ok(near(LA.mid.x, -3));
  // Narrow gate (8 m): capped at half the gate.
  const LN = gateMarkLineTarget({ x: 4, y: 0 }, { x: -4, y: 0 }, from);
  assert.ok(near(LN.b.x, 0) && near(LN.a.x, 1), JSON.stringify(LN));
  const P = segmentLineTarget(A, B, from);
  assert.ok(near(P.a.x, -5) && near(P.b.x, 5) && near(P.mid.x, 0));
  assert.notEqual(lineCrossing({ x: 0, y: -53 }, { x: 1, y: -57 }, P), null, 'downwind through the gate');
  assert.equal(lineCrossing({ x: 1, y: -57 }, { x: 0, y: -53 }, P), null, 'back up through it does not count');
});

test('line ends clear the marks (Rule 31): half beam + mark radius, close-hauled and on a run', () => {
  assert.equal(MARK_RADIUS, 0.5);
  // Square line, crossing angle to the line: beat 40°, run 70°.
  for (const [inset, th] of [[LINE_END_INSET_M, 40], [LINE_END_INSET_M, 70], [GATE_LINE_LO_M, 40], [GATE_LINE_LO_M, 70]]) {
    const gap = inset * Math.sin(th / 180 * Math.PI) - HALF_BEAM - MARK_RADIUS;
    assert.ok(gap > 0.5, 'inset ' + inset + ' at ' + th + '°: ' + gap.toFixed(2) + ' m');
  }
  // ... and 1.5 m would touch on a beat.
  assert.ok(1.5 * Math.sin(40 / 180 * Math.PI) - HALF_BEAM - MARK_RADIUS < 0);
});

test('beat to the finish: a leg crossing the line ends the path with 0 tacks; a point aim at the middle needs one', () => {
  const fl = new FinishLine(FIN_UP.boat, FIN_UP.pin, { x: 0, y: -55 });
  const L = segmentLineTarget(fl.a, fl.b, { x: -fl.nx, y: -fl.ny });
  const d = closeHauledDir(pathWindFrame(WIND), -1, 50);     // starboard
  for (const xc of [-7, -4, 4, 7]) {
    const p = { x: xc - d.x * 25, y: 50 - d.y * 25 };
    const path = planPath(p, L, WIND, -1, [], MAP);
    assert.equal(path.tacks, 0, 'crosses at x ' + xc);
    assert.ok(path.lineHit);
    const end = path.pts[path.pts.length - 1];
    assert.ok(near(end.y, 50, 1e-6) && near(end.x, xc, 1e-6), JSON.stringify(end));
    if (xc < -1) assert.ok(planPath(p, L.mid, WIND, -1, [], MAP).tacks >= 1, 'point aim at the middle tacks, x ' + xc);
  }
});

// ---- headless races ----
const DT = 1 / 30;
function segD(p, a, b) {
  const ex = b.x - a.x, ey = b.y - a.y, e2 = ex * ex + ey * ey;
  const w = e2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * ex + (p.y - a.y) * ey) / e2)) : 0;
  return Math.hypot(p.x - a.x - ex * w, p.y - a.y - ey * w);
}
// kind: 'gate' (turning-back leeward gate), 'pass' (pass-through gate, then
// a finish), 'finishUp' (beat to the finish), 'finishDown' (run to it).
function race(kind, start, twa, { maxS = 90 } = {}) {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 5 });
  const sim = core.sim;
  resetContacts();
  const h = headingForTwa(twa, sim.map.wind_direction ?? 90);
  const boat = new Boat(sim.map, start.x, start.y, h);
  boat.physics_model.setLinearVelocity({ x: DMath.sin(h) * 2.5, y: -DMath.cos(h) * 2.5 });
  const mass = markMassForBoat(boat.physics_model);
  const wm = new Mark(sim.map, 0, 55, { mass });
  sim.marks.push(wm);
  sim.players.push(boat);
  const gateMarks = () => { const a = new Mark(sim.map, -8, -55, { mass }), b = new Mark(sim.map, 8, -55, { mass }); sim.marks.push(a, b); return new Gate(a, b); };
  let finish = null, focus = { x: 0, y: -55 };
  if (kind === 'gate') sim.course = new Course([wm, gateMarks()], { start: { x: 0, y: -70 }, laps: 2 });
  else if (kind === 'pass') {
    const g = gateMarks();
    const fp = new Mark(sim.map, -12, -85, { mass }), fb = new Mark(sim.map, 12, -85, { mass });
    sim.marks.push(fp, fb);
    finish = new FinishLine(fb, fp, g.anchor);
    sim.course = new Course([wm, g], { start: { x: 0, y: -70 }, laps: 1, finish });
  } else if (kind === 'finishUp') {
    const g = gateMarks();
    const fp = new Mark(sim.map, FIN_UP.pin.x, FIN_UP.pin.y, { mass }), fb = new Mark(sim.map, FIN_UP.boat.x, FIN_UP.boat.y, { mass });
    sim.marks.push(fp, fb);
    finish = new FinishLine(fb, fp, g.anchor);
    sim.course = new Course([g], { start: { x: 0, y: -70 }, laps: 1, finish });
    focus = { x: 0, y: 50 };
  } else {
    const fp = new Mark(sim.map, -12, -55, { mass }), fb = new Mark(sim.map, 12, -55, { mass });
    sim.marks.push(fp, fb);
    finish = new FinishLine(fb, fp, wm);
    sim.course = new Course([wm], { start: { x: 0, y: -70 }, laps: 1, finish });
  }
  sim.course.progressFor(boat).seed(1);
  if (finish) sim.raceResults = new RaceResults(sim.course);
  const bot = new CourseBot(boat, { sim });
  sim.raceBots = [bot];
  const view = new View();
  view.input_bot_aim_point(true);
  const others = sim.marks.filter((m) => m !== wm);
  const up = kind === 'finishUp';
  const out = { tacks: 0, gybes: 0, pen: 0, done: false, gap: Infinity, kinds: [], aln: null, guidesLine: null, guidesPoint: null };
  let twa0 = boat.twa;
  for (let i = 0; i < maxS * 30; i++) {
    core.tick({ dt: DT, held: [], present: false });
    out.pen = Math.max(out.pen, pendingPenaltyCount(boat));
    const nearSide = up ? boat.y < focus.y : boat.y > focus.y;
    const d = DMath.hypot(boat.x - focus.x, boat.y - focus.y);
    if (!out.done) {
      const bow = boatStartGeometry(boat).bow, st = { x: 2 * boat.x - bow.x, y: 2 * boat.y - bow.y };
      for (const m of others) out.gap = Math.min(out.gap, segD(m, st, bow) - HALF_BEAM - MARK_RADIUS);
      if (i > 0 && d < 60 && nearSide) {
        if (Math.abs(twa0) < 90 && Math.abs(boat.twa) < 90 && Math.sign(twa0) !== Math.sign(boat.twa)) out.tacks++;
        if (Math.abs(twa0) > 90 && Math.abs(boat.twa) > 90 && Math.sign(twa0) !== Math.sign(boat.twa)) out.gybes++;
      }
    }
    twa0 = boat.twa;
    if (i % 10 === 0) {
      const s = core.tick({ dt: 0, held: [], present: true, view }).state.boats[0];
      if (s && s.ak && out.kinds[out.kinds.length - 1] !== s.ak) out.kinds.push(s.ak);
      if (s && s.ak === 'line' && !out.aln) { out.aln = s.aln; out.guidesLine = botAimGuides([s], view); }
      if (s && s.ak === 'point' && out.aln && !out.guidesPoint) out.guidesPoint = botAimGuides([s], view);
    }
    const prog = sim.course.progressFor(boat);
    const fin = kind === 'gate' || kind === 'pass' ? prog.target >= 2 : sim.raceResults.isFinished(boat);
    if (fin && !out.done) { out.done = true; out.doneAt = i; }
    if (out.done && i > out.doneAt + 8 * 30) break;
  }
  return out;
}

test('beat to the finish: finishes through the line, no extra tacks, ends clear of the marks', () => {
  for (const [x, y, twa] of [[-20, 15, -45], [10, 25, 45], [-30, -20, 45], [0, -40, -45]]) {
    const r = race('finishUp', { x, y }, twa);
    const tag = JSON.stringify({ x, y, twa, tacks: r.tacks, pen: r.pen, gap: r.gap, kinds: r.kinds });
    assert.ok(r.done, 'finished ' + tag);
    assert.equal(r.pen, 0, tag);
    assert.ok(r.gap > 0.25, 'hull clear of the finish marks ' + tag);
    assert.ok(r.tacks <= 2, tag);
    assert.ok(r.kinds.includes('line'), 'line target used ' + tag);
    assert.deepEqual(r.aln, [-9, 50, 9, 50], tag);
  }
});

test('run to the finish / through a gate: the run that crosses the line holds her gybe', () => {
  // main (point aim at the middle): 2, 2, 1, 2 gybes on the near side.
  const cases = [['finishDown', -10, 0, -160, 1], ['finishDown', 10, 20, 160, 1], ['pass', -20, 20, -160, 0], ['pass', 0, 20, 160, 1]];
  for (const [kind, x, y, twa, maxG] of cases) {
    const r = race(kind, { x, y }, twa);
    const tag = JSON.stringify({ kind, x, y, twa, gybes: r.gybes, pen: r.pen, gap: r.gap, kinds: r.kinds });
    assert.ok(r.done, 'finished / passed ' + tag);
    assert.equal(r.pen, 0, tag);
    assert.ok(r.gap > 0.25, tag);
    assert.ok(r.gybes <= maxG, tag);
  }
});

test('leeward gate: line at the chosen mark, gate passed and rounded, line then point', () => {
  for (const [x, y, twa] of [[0, 20, -160], [-10, 40, 160], [30, 20, -160]]) {
    const r = race('gate', { x, y }, twa);
    const tag = JSON.stringify({ x, y, twa, gybes: r.gybes, pen: r.pen, gap: r.gap, kinds: r.kinds, aln: r.aln });
    assert.ok(r.done, 'passed the gate ' + tag);
    assert.equal(r.pen, 0, tag);
    assert.ok(r.gap > 0.25, tag);
    assert.ok(r.gybes <= 1, tag);
    assert.ok(Array.isArray(r.aln) && Math.abs(r.aln[1] + 55) < 0.2 && Math.abs(r.aln[3] + 55) < 0.2, 'on the gate line ' + tag);
    const ends = [Math.abs(r.aln[0]), Math.abs(r.aln[2])].sort((a, b) => a - b);
    assert.ok(Math.abs(ends[0] - 1) < 0.2 && Math.abs(ends[1] - 5) < 0.2, '3..7 m in from a gate mark ' + tag);
    // The overlay switches from the line to the point style for the rounding.
    const li = r.kinds.indexOf('line');
    assert.ok(li >= 0 && r.kinds.indexOf('point', li) > li, 'line, then point ' + tag);
    assert.ok(r.guidesLine && r.guidesPoint);
    assert.ok(r.guidesLine.some((g) => g.type === 'label' && g.lines[0].text === 'line'));
    assert.ok(r.guidesPoint.some((g) => g.type === 'label' && g.lines[0].text === 'point'));
  }
});

// ---- overlay styles ----
function on() { const v = new View(); v.input_bot_aim_point(true); return v; }
const badges = (g) => g.filter((q) => q.type === 'label').map((q) => q.lines[0].text);
const ringSegs = (g, ax, ay) => g.filter((q) => q.type === 'guide' && near(Math.hypot(q.x1 - ax, q.y1 - ay), BOT_AIM_RING_M, 1e-6) && near(Math.hypot(q.x2 - ax, q.y2 - ay), BOT_AIM_RING_M, 1e-6));

test('overlay: point target = ring + crosshair + "point" badge, no line style', () => {
  const g = botAimGuides([{ aim: [10, 0], ak: 'point' }], on());
  assert.deepEqual(badges(g), ['point']);
  assert.ok(ringSegs(g, 10, 0).length >= 16, 'ring');
  assert.ok(!g.some((q) => q.px), 'no thick line');
  // Older states without ak: the point style too.
  assert.deepEqual(badges(botAimGuides([{ aim: [10, 0] }], on())), ['point']);
});

test('overlay: line target = thick line + end ticks + middle dot + "line" badge, no ring or crosshair', () => {
  for (const s of [{ aim: [0, 59.5], ak: 'line', aln: [0, 57, 0, 62] }, { aim: [3, -55], ak: 'line', aln: [5, -55, 1, -55] }, { aim: [0, 59.5], aln: [0, 57, 0, 62] }]) {
    const g = botAimGuides([s], on());
    const [x1, y1, x2, y2] = s.aln;
    assert.deepEqual(badges(g), ['line'], JSON.stringify(s));
    assert.equal(ringSegs(g, s.aim[0], s.aim[1]).length, 0, 'no ring');
    const thick = g.filter((q) => q.type === 'guide' && q.px === BOT_LINE_TARGET_PX);
    assert.ok(BOT_LINE_TARGET_PX > 2, 'thicker than the 2 px guides');
    assert.ok(thick.some((q) => q.x1 === x1 && q.y1 === y1 && q.x2 === x2 && q.y2 === y2), 'the line');
    const len = Math.hypot(x2 - x1, y2 - y1), ux = (x2 - x1) / len, uy = (y2 - y1) / len;
    for (const [ex, ey] of [[x1, y1], [x2, y2]]) {
      const tick = thick.find((q) => near((q.x1 + q.x2) / 2, ex, 1e-6) && near((q.y1 + q.y2) / 2, ey, 1e-6) && Math.hypot(q.x2 - q.x1, q.y2 - q.y1) > 0.5);
      assert.ok(tick, 'end tick at ' + ex + ',' + ey);
      assert.ok(near((tick.x2 - tick.x1) * ux + (tick.y2 - tick.y1) * uy, 0, 1e-6), 'perpendicular');
    }
    const dot = thick.filter((q) => Math.hypot(q.x1 - s.aim[0], q.y1 - s.aim[1]) < 0.5 && Math.hypot(q.x2 - s.aim[0], q.y2 - s.aim[1]) < 0.5);
    assert.ok(dot.length >= 6, 'middle dot');
  }
  // ak 'point' wins over a stale aln: one style only.
  const g = botAimGuides([{ aim: [0, 59.5], ak: 'point', aln: [0, 57, 0, 62] }], on());
  assert.deepEqual(badges(g), ['point']);
  assert.ok(!g.some((q) => q.px));
});
