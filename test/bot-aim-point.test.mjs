// Computer-player aim point overlay (Dev setting bot_aim_point, default
// true): the scene state carries boats[i].aim for bot boats only, and
// scene-build.js draws a crosshair + dashed line from state when on.
import './dom-stub.mjs';
import { SimCore } from '../src/host.js';
import { sceneFrame } from '../src/scene-state.js';
import { botAimGuides, buildGuides } from '../src/scene-build.js';
import { settingDefault } from '../src/settings-registry.js';
import { DEV_CONFIG_DEFAULTS, validateDevConfig, parseAndValidateDevConfig, stringifyDevConfig } from '../src/dev-config.js';
import { View } from '../src/view.js';
const FRAME = (c, view = new View()) => c.tick({ dt: 0, held: [], present: true, view }).state;
const STATICS = (c) => c.statics;
import { applyDevEffects } from '../src/dev-prefs.js';
import { boatColor } from '../src/boat-colors.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failed++;
};
const DT = 1 / 30;
function core(scenario) {
  const c = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  c.command({ type: 'devMode', on: true });
  c.command({ type: 'restart', scenario });
  for (let i = 0; i < 30 * 5; i++) c.tick({ dt: DT, held: [], present: false });
  return c;
}

// --- setting default ---
check('registry: bot_aim_point default true', settingDefault('bot_aim_point') === true);
check('Dev TOML: bot_aim_point default true', DEV_CONFIG_DEFAULTS.bot_aim_point === true);
check('Dev TOML text shows bot_aim_point = true', /(^|\n)bot_aim_point = true/.test(stringifyDevConfig(DEV_CONFIG_DEFAULTS)));
{
  const v = parseAndValidateDevConfig('bot_aim_point = false\n');
  check('Dev TOML: bot_aim_point = false accepted', !v.error && v.config.bot_aim_point === false, v.error);
}
{
  const view = new View();
  check('view: bot_aim_point on by default', view.bot_aim_point === true);
  applyDevEffects({ botAimPoint: false }, { view });
  check('applyDevEffects turns it off on the view', view.bot_aim_point === false);
}

// --- state ---
{
  const c = core(26);
  const st = FRAME(c);
  const bot = c.sim.raceBots[0];
  const bs = st.boats[0];
  check('scenario 26: bot boat state has aim [x, y]', Array.isArray(bs.aim) && bs.aim.length === 2 && bs.aim.every(Number.isFinite), JSON.stringify(bs.aim));
  const a = bot.aimPoint();
  check('aim equals the bot aim point (0.1 m)', a && Math.abs(bs.aim[0] - a.x) <= 0.05 && Math.abs(bs.aim[1] - a.y) <= 0.05);
  check('leg / mode present', typeof bs.bl === 'string', bs.bl);
  // Snapshot / restore keeps the aim.
  const snap = c.snapshot();
  const d = core(0);
  d.restore(snap);
  const st2 = FRAME(d);
  check('snapshot restore keeps aim', JSON.stringify(st2.boats[0].aim) === JSON.stringify(bs.aim));
  // User takes the helm: bot stops, aim gone.
  bot.stopped = true;
  const st3 = FRAME(c);
  check('stopped bot: no aim in state', st3.boats[0].aim === undefined);
  bot.stopped = false;
}
{
  const c = core(0);
  const st = FRAME(c);
  check('scenario 0 (human boat): no aim in state', st.boats.every((b) => b.aim === undefined));
}
{
  const c = core(17);
  const st = FRAME(c);
  check('scenario 17 race bots (no aim point): no aim in state', st.boats.every((b) => b.aim === undefined));
}

// --- drawing ---
{
  const boats = [{ id: 's1', x: 0, y: 0, aim: [10, 0] }, { id: 's2', x: 5, y: 5 }];
  const on = botAimGuides(boats, { bot_aim_point: true });
  const off = botAimGuides(boats, { bot_aim_point: false });
  check('overlay on: guides drawn', on.length > 0, String(on.length));
  check('overlay off: nothing drawn', off.length === 0);
  check('no view: drawn (default on)', botAimGuides(boats).length === on.length);
  check('only the bot boat gets guides (all in boat 0 colour)', on.every((g) => g.color === boatColor(0)));
  const ring = on.filter((g) => Math.hypot(g.x1 - 10, g.y1) < 1.61 && Math.hypot(g.x2 - 10, g.y2) < 1.61);
  check('crosshair ring around the aim', ring.length >= 16, String(ring.length));
  const dash = on.filter((g) => Math.abs(g.y1) < 1e-9 && Math.abs(g.y2) < 1e-9 && g.x1 >= 0 && g.x2 <= 10 - 1.6 + 1e-9);
  check('dashed line from boat toward the aim stops at the ring', dash.length >= 3, String(dash.length));
  const second = botAimGuides([{ id: 'a', x: 0, y: 0 }, { id: 'b', x: 0, y: 0, aim: [3, 3] }], {});
  check('bot in second slot uses its own colour', second.length > 0 && second.every((g) => g.color === boatColor(1)));
  const c = core(26);
  const st = FRAME(c);
  const g1 = buildGuides(st, STATICS(c), { bot_aim_point: true });
  const g0 = buildGuides(st, STATICS(c), { bot_aim_point: false });
  check('buildGuides includes the overlay only when on', g1.length > g0.length, `${g1.length} vs ${g0.length}`);
}

// --- strategic aim / tactical waypoint split ---
{
  const c = core(26);
  FRAME(c);
  const bot = c.sim.raceBots[0];
  const sa = bot.strategicPoint();
  check('strategic aim set by the course logic', sa && Number.isFinite(sa.x), JSON.stringify(sa));
  bot.setTactical({ x: sa.x + 7, y: sa.y - 3 }, 'duck', 'x');
  check('tactical waypoint: steers for it', bot.aimPoint().x === sa.x + 7 && bot.steerAim().y === sa.y - 3);
  check('tactical waypoint: strategic aim kept', bot.strategicPoint() === sa);
  for (let k = 0; k < 3; k++) c.tick({ dt: 1 / 30, held: [], present: false });
  // The course logic rewrote the aim, which clears the waypoint.
  check('a new strategic aim clears the waypoint', !bot.tactical || bot.tactical.reason !== 'duck', JSON.stringify(bot.tactical));
  bot.setTactical(null, 'avoid-10-bear', 'x');
  check('heading-only keep clear: no aim point', bot.aimPoint() === null && bot.tacticalPoint() === null);
  bot.aim = { x: 1, y: 2 };
  check('aim write: strategic, waypoint cleared', bot.tactical === null && bot.aimPoint().x === 1);
  const g = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0], sa: [0, 20], wpr: 'duck' }], {});
  const dia = g.filter((q) => Math.hypot(q.x1, q.y1 - 20) < 1.61 && Math.hypot(q.x2, q.y2 - 20) < 1.61);
  check('strategic aim diamond drawn while a waypoint is set', dia.length === 4, String(dia.length));
  const lab = g.filter((q) => q.type === 'label');
  check('waypoint reason label drawn', lab.length === 1 && lab[0].lines[0].text === 'duck', JSON.stringify(lab));
}

process.exitCode = failed ? 1 : 0;
