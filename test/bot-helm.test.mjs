// Computer helm (botHelm command, src/sim.js _stepHelmBots, course-bot.js):
// a player's boat sailed by the CourseBot, by boat index or id, switched back
// to manual. Scenario 26's course (windward mark, finish line) with its own
// bot removed, so only the helm bot sails.
import './dom-stub.mjs';
import { SimCore } from '../src/host.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failed++;
};

function load() {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 26 });
  core.tick({ dt: 1 / 30, held: [], present: false });
  core.sim.raceBots = [];   // the scenario's own bot would sail the boat
  return core;
}
const tick = (core, n, held = []) => { let f; for (let i = 0; i < n; i++) f = core.tick({ dt: 1 / 30, held, present: false }); return f; };

{
  const core = load();
  const sim = core.sim, boat = sim.players[0];
  check('manual boat: no bot, no bh flag', !boat.botHelm && sim.helmBots.size === 0);
  core.command({ type: 'botHelm', boat: 0, on: true });
  check('botHelm on (by index) sets the flag and engages the autopilot', boat.botHelm === true && boat.autopilot_enabled === true);
  tick(core, 3);
  check('the Sim runs one CourseBot for that boat id', sim.helmBots.size === 1 && sim.helmBots.has(boat.boatId));
  const frame = core.tick({ dt: 1 / 30, held: [], present: true, view: {} });
  check('the frame state marks the boat (bh: 1)', frame.state.boats[0].bh === 1);

  // Human input is ignored while the bot sails.
  const target = boat.autopilot_heading_target;
  tick(core, 5, [{ type: 'helm', boat: 0, dir: -1 }]);
  core.command({ type: 'autopilot', boat: 0 });
  core.command({ type: 'headingSet', boat: 0, aht: 170 });
  check('manual helm, autopilot toggle and heading set are ignored', boat.autopilot_enabled && boat.rudder_input === 0 && Math.abs(boat.autopilot_heading_target - 170) > 1, `aht ${boat.autopilot_heading_target} was ${target}`);

  // It sails the course: windward mark, round it, finish.
  let finished = false;
  for (let i = 0; i < 30 * 400 && !finished; i++) {
    tick(core, 1);
    finished = sim.raceResults.isFinished(boat);
  }
  check('an autopiloted player boat sails the course and finishes', finished, `t ${(sim.rulesTime).toFixed(0)} s`);

  // Back to manual: the bot is dropped and the keys work again.
  core.command({ type: 'botHelm', boat: 0, on: false });
  tick(core, 2);
  check('botHelm off drops the bot and the flag', !boat.botHelm && sim.helmBots.size === 0);
  core.command({ type: 'headingSet', boat: 0, aht: 77 });
  check('manual input works again', Math.abs(boat.autopilot_heading_target - 77) < 1e-9);
  core.command({ type: 'botHelm', boat: 0 });
  check('botHelm without `on` toggles', boat.botHelm === true);
}

{
  // Spawned boat by id (a server room's own boat), a second boat stays manual.
  const core = load();
  const sim = core.sim;
  const a = core.command({ type: 'spawnBoat', name: 'A' }), b = core.command({ type: 'spawnBoat', name: 'B' });
  core.command({ type: 'botHelm', boatId: a.id, on: true });
  tick(core, 3);
  const ba = sim.players.find((p) => p.spawnId === a.id), bb = sim.players.find((p) => p.spawnId === b.id);
  check('botHelm by boat id drives only that boat', ba.botHelm === true && !bb.botHelm && sim.helmBots.size === 1 && sim.helmBots.has(ba.boatId));
  core.command({ type: 'removeBoat', id: a.id });
  tick(core, 2);
  check('a removed boat\'s bot is dropped', sim.helmBots.size === 0);
}

process.exitCode = failed ? 1 : 0;
