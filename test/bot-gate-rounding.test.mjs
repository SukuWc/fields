// Leeward gate rounding by the computer player (src/course-bot.js gate
// approach / exit, scenario 36). Dev wind, headless SimCore.
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SimCore } from '../src/host.js';
import { Boat } from '../src/boat.js';
import { Mark, markMassForBoat } from '../src/mark.js';
import { Course, Gate } from '../src/course.js';
import { CourseBot, headingForTwa } from '../src/course-bot.js';
import { pendingPenaltyCount, resetContacts } from '../src/rules.js';
import { DMath } from '../src/det-math.js';

const DT = 1 / 30;
const MIN_CLEAR_M = 2;

function newCore(scenario) {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario });
  return core;
}

function watch(core, boat, gateMarks, done, maxS = 90) {
  const sim = core.sim;
  let passed0 = false, unpassed = 0, pen = 0, minD = Infinity, cleared = false;
  for (let i = 0; i < maxS * 30; i++) {
    core.tick({ dt: DT, held: [], present: false });
    const passed = sim.course.progressFor(boat).target > 1;
    if (passed0 && !passed) unpassed++;
    passed0 = passed;
    for (const m of gateMarks) minD = Math.min(minD, DMath.hypot(boat.x - m.x, boat.y - m.y));
    pen = Math.max(pen, pendingPenaltyCount(boat));
    if (passed && done(boat)) { cleared = true; break; }
  }
  return { cleared, unpassed, pen, minD };
}

function custom({ gate, start, twa, next = null, done }) {
  const core = newCore(5);
  const sim = core.sim;
  resetContacts();
  const wind = sim.map.wind_direction ?? 90;
  const h = headingForTwa(twa, wind);
  const boat = new Boat(sim.map, start.x, start.y, h);
  boat.physics_model.setLinearVelocity({ x: DMath.sin(h) * 2.5, y: -DMath.cos(h) * 2.5 });
  const mass = markMassForBoat(boat.physics_model);
  const wm = new Mark(sim.map, 0, 55, { mass });
  const ga = new Mark(sim.map, gate[0].x, gate[0].y, { mass });
  const gb = new Mark(sim.map, gate[1].x, gate[1].y, { mass });
  const els = [wm, new Gate(ga, gb)];
  sim.marks.push(wm, ga, gb);
  if (next) { const nm = new Mark(sim.map, next.x, next.y, { mass }); sim.marks.push(nm); els.push(nm); }
  sim.players.push(boat);
  sim.course = new Course(els, { start: { x: 0, y: -70 }, laps: next ? 1 : 2 });
  sim.course.progressFor(boat).seed(1);
  sim.raceBots = [new CourseBot(boat, { sim })];
  return watch(core, boat, gate, done);
}

function clean(r) {
  assert.ok(r.cleared, JSON.stringify(r));
  assert.equal(r.unpassed, 0, 'gate un-passed');
  assert.equal(r.pen, 0, 'mark touch penalty');
  assert.ok(r.minD >= MIN_CLEAR_M, 'mark clearance ' + r.minD);
}

const up = (b) => b.y > -30;
const G16 = [{ x: -8, y: -55 }, { x: 8, y: -55 }];
const G12 = [{ x: -6, y: -55 }, { x: 6, y: -55 }];

test('scenario 36: bot passes the leeward gate, rounds and beats away cleanly', () => {
  const core = newCore(36);
  core.tick({ dt: DT, held: [], present: false });
  resetContacts();
  const sim = core.sim;
  const boat = sim.players[0];
  clean(watch(core, boat, [sim.marks[1], sim.marks[2]], up));
});

for (const [name, gate, x, twa] of [
  ['16 m centre port', G16, 0, 160], ['16 m centre starboard', G16, 0, -160],
  ['16 m west starboard', G16, -25, -160], ['16 m east port', G16, 25, 160],
  ['12 m centre port', G12, 0, 160], ['12 m west starboard', G12, -20, -160],
]) {
  test('leeward gate ' + name, () => clean(custom({ gate, start: { x, y: 10 }, twa, done: up })));
}

test('wrong side of the gate: comes back round and passes it', () =>
  clean(custom({ gate: G16, start: { x: -20, y: -60 }, twa: -50, done: up })));

test('straight-through gate (next mark beyond): sails through without turning back', () =>
  clean(custom({ gate: G16, start: { x: 0, y: -10 }, twa: -160, next: { x: 0, y: -88 }, done: (b) => b.y < -70 })));
