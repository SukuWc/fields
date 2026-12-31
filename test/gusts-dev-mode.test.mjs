// Gusts in dev mode (sim.js gates GustField.step on map.devMode;
// scene-state.js leaves state.gust out): while dev mode is on nothing in the
// gust system is computed (no spawning or random draws, no column ageing,
// advection or envelope, no lattice injection) and no outlines are sent;
// turning it off resumes the columns and the spawner exactly where they
// stopped; with dev mode off the gust system steps every tick as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SimCore } from '../src/host.js';

const DT = 1 / 30;
const quiet = (fn) => { const l = console.log, i = console.info, w = console.warn; console.log = console.info = console.warn = () => {}; try { return fn(); } finally { console.log = l; console.info = i; console.warn = w; } };
// The whole gust system: clock, random generator, spawner and every column.
const gustState = (core) => JSON.stringify({ tick: core.sim.gusts._tick, rng: core.sim.gusts.rngState, spawner: core.sim.gusts.spawner, columns: core.sim.gusts.columns });

// Scenario 22 (two scripted columns) plus a busy rate spawner.
function gustyCore() {
  const core = new SimCore({ mapW: 100, mapH: 200, windAngle: 90, windSpeed: 4.5 });
  quiet(() => {
    core.command({ type: 'restart', scenario: 22 });
    core.command({ type: 'gusts', enabled: true, ratePerMin: 30, seed: 7 });
    for (let i = 0; i < 60; i++) core.tick({ dt: DT, held: [], present: false });
  });
  return core;
}
const step = (core, n, present = false) => quiet(() => { let f; for (let i = 0; i < n; i++) f = core.tick({ dt: DT, held: [], present, view: {} }); return f; });

test('dev mode off: the gust system steps every tick and frames carry state.gust', () => {
  const core = gustyCore();
  const t0 = core.sim.gusts._tick;
  const before = gustState(core);
  const f = step(core, 30, true);
  assert.equal(core.sim.gusts._tick, t0 + 30);
  assert.notEqual(gustState(core), before);
  assert.ok(core.sim.gusts.columns.length > 0);
  assert.ok(Array.isArray(f.state.gust) && f.state.gust.length > 0, 'outlines sent');
});

test('dev mode on: no gust state advances and no state.gust is sent', () => {
  const core = gustyCore();
  assert.ok(core.sim.gusts.columns.length > 0, 'live columns before dev mode');
  quiet(() => core.command({ type: 'devMode', on: true }));
  const frozen = gustState(core);
  const f = step(core, 90, true);
  assert.equal(gustState(core), frozen, 'clock, rng, spawner and columns unchanged');
  assert.equal(f.state.gust, undefined, 'no outlines while dev mode is on');
  assert.equal(f.devMode, true);
});

test('dev mode off again: gusts resume from where they stopped (dev-mode time not counted)', () => {
  const a = gustyCore();
  const b = gustyCore();
  assert.equal(gustState(a), gustState(b), 'same start');
  // a: 90 ticks of dev mode in between; b: none.
  quiet(() => a.command({ type: 'devMode', on: true }));
  step(a, 90);
  quiet(() => a.command({ type: 'devMode', on: false }));
  assert.equal(gustState(a), gustState(b), 'resumes exactly at the frozen state');
  step(a, 45);
  step(b, 45);
  assert.equal(gustState(a), gustState(b), 'then steps on exactly like a run without dev mode');
  const f = step(a, 1, true);
  assert.ok(Array.isArray(f.state.gust) && f.state.gust.length > 0, 'outlines are back');
});

test('replay: devMode toggles are recorded, so a race with dev mode replays bit-identically', async () => {
  const { RaceRecorder, resimulate } = await import('../apps/server/replays.js');
  const opts = { mapW: 100, mapH: 200, windAngle: 90, windSpeed: 4.5 };
  const core = new SimCore(opts);
  const rec = new RaceRecorder({ room: 'gust-dev', core, opts });
  quiet(() => {
    core.command({ type: 'restart', scenario: 22 });
    core.command({ type: 'gusts', enabled: true, ratePerMin: 30, seed: 7 });
    core.command({ type: 'spawnBoat', name: 'Ann' }); // a race needs a player to be kept
    for (let i = 0; i < 120; i++) core.tick({ dt: DT, held: [], present: false });
    core.command({ type: 'devMode', on: true });
    for (let i = 0; i < 90; i++) core.tick({ dt: DT, held: [], present: false });
    core.command({ type: 'devMode', on: false });
    for (let i = 0; i < 120; i++) core.tick({ dt: DT, held: [], present: false });
  });
  const record = quiet(() => rec.finish('test'));
  const toggles = record.log.filter((e) => e.c && e.c.type === 'devMode').map((e) => [e.t, e.c.on]);
  assert.deepEqual(toggles, [[120, true], [210, false]]);
  const again = quiet(() => resimulate(JSON.parse(JSON.stringify(record))));
  assert.equal(again.firstMismatch, null, JSON.stringify(again.firstMismatch));
  assert.equal(again.finalHash.all, record.finalHash.all);
  // The toggles matter: without them the gust state (hashed) differs.
  const noDev = JSON.parse(JSON.stringify(record));
  noDev.log = noDev.log.filter((e) => !(e.c && e.c.type === 'devMode'));
  const off = quiet(() => resimulate(noDev));
  assert.ok(off.firstMismatch, 'a replay without the toggles is caught');
});
