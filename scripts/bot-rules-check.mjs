// Headless check for the rules-aware computer players (scenario 28,
// src/course-bot.js + src/bot-rules.js, M4): three bots start together,
// cross on the beat and meet at the windward mark. Reports rule
// infringements (contact incidents), penalties charged and turns taken,
// boat-boat collisions, avoidance actions, and whether every bot finishes.
// Target: every bot finishes, zero penalties, zero collisions.
// Runs in dev mode (uniform wind) and, unless BOT_RULES_DEV_ONLY=1, also with
// the fluid wind (reported, not failed: M2 tunes the bots for fluid wind).
// Run: node --import ./test/register.mjs scripts/bot-rules-check.mjs

import './../test/dom-stub.mjs';
import { SimCore } from '../src/host.js';
import { getMarkTouches } from '../src/mark-touch.js';
import { getIncidents, pendingPenaltyCount } from '../src/rules.js';
import { ROOM_CONFIG_BASE } from '../src/room-config.js';

const SCENARIO = 28;
const DT = 1 / 30;
const TICK_BUDGET = 30 * 360;

let failed = 0;
function check(cond, message, strict = true) {
  console.log(`${cond ? 'ok  ' : strict ? 'FAIL' : 'warn'} ${message}`);
  if (!cond && strict) failed++;
}

// webapp: the webapp's room defaults (ROOM_CONFIG_BASE: wind schedule and
// gusts on) applied as a room config, the way the browser starts scenario 28;
// the webapp draws a fresh wind seed per game, here a fixed one (seed, sd 0).
function run(dev, { webapp = false, seed = 1 } = {}) {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  if (webapp) {
    const r = core.command({ type: 'config', config: { ...ROOM_CONFIG_BASE, scenario: SCENARIO, dev_mode: false, wind_schedule_seed: [seed, 0] } });
    if (r && r.error) throw new Error(r.error);
  } else {
    core.command({ type: 'devMode', on: dev });
    core.command({ type: 'restart', scenario: SCENARIO });
  }
  core.tick({ dt: DT, held: [], present: false });
  const sim = core.sim;
  const label = dev ? 'dev (uniform wind)' : webapp ? `webapp fluid (room defaults, wind seed ${seed})` : 'fluid wind';
  const strict = dev;
  const n = sim.players.length;
  check(n >= 2 && n <= 3, `${label}: scenario ${SCENARIO} has ${n} boats`);
  check(sim.raceBots.length === n && sim.raceBots.every((b) => b.constructor.name === 'CourseBot'), `${label}: one CourseBot per boat`);
  const seq = sim.startSequence;
  check(!!seq, `${label}: start sequence enabled`);
  const boats = sim.players.slice();
  const finishedAt = new Map();
  let collisionTicks = 0, collisions = 0, wasTouching = false, ocsTicks = 0, minGap = Infinity;
  let penaltiesCharged = 0;
  const prevPending = new Map(boats.map((b) => [b, 0]));
  const avoidKinds = {};
  let lastKinds = boats.map(() => null);
  for (let i = 0; i < TICK_BUDGET; i++) {
    core.tick({ dt: DT, held: [], present: false });
    let touching = false;
    for (const b of boats) {
      for (let e = b.physics_model.getContactList(); e; e = e.next) {
        if (e.contact.isTouching() && boats.some((o) => o !== b && o.physics_model === e.other)) touching = true;
      }
      if (seq.statusOf(b) === 'ocs') ocsTicks++;
      const p = pendingPenaltyCount(b);
      if (p > prevPending.get(b)) penaltiesCharged += p - prevPending.get(b);
      prevPending.set(b, p);
      if (sim.raceResults.isFinished(b) && !finishedAt.has(b)) finishedAt.set(b, seq.clock);
    }
    for (let a = 0; a < boats.length; a++) for (let c = a + 1; c < boats.length; c++) {
      if (finishedAt.has(boats[a]) || finishedAt.has(boats[c])) continue;
      minGap = Math.min(minGap, Math.hypot(boats[a].x - boats[c].x, boats[a].y - boats[c].y));
    }
    if (touching) { collisionTicks++; if (!wasTouching) collisions++; }
    wasTouching = touching;
    sim.raceBots.forEach((bot, k) => {
      const kind = bot.avoiding ? bot.avoiding.kind : null;
      if (kind && kind !== lastKinds[k]) avoidKinds[kind] = (avoidKinds[kind] || 0) + 1;
      lastKinds[k] = kind;
    });
    if (finishedAt.size === boats.length && seq.clock > Math.max(...finishedAt.values()) + 3) break;
  }
  const turns = sim.raceBots.reduce((s, b) => s + b.penalties, 0);
  const refused = sim.raceBots.reduce((s, b) => s + b.tackRefused, 0);
  const incidents = getIncidents().length;
  const byRule = {};
  for (const inc of getIncidents()) { const r = String(inc.finalRule || inc.rule || '?').replace(/^Rule /, '').replace(/ .*/, ''); byRule[r] = (byRule[r] || 0) + 1; }
  console.log(`  ${label}: infringements (contact incidents) ${incidents} ${JSON.stringify(byRule)}, penalties charged ${penaltiesCharged}, penalty turns ${turns}, collisions ${collisions} (${collisionTicks} ticks), min centre gap ${minGap.toFixed(1)} m`);
  console.log(`  ${label}: avoidance episodes ${JSON.stringify(avoidKinds)}, Rule 13 tack refusals (steps) ${refused}, mark touches ${getMarkTouches().length}, OCS ticks ${ocsTicks}`);
  console.log(`  ${label}: finishes ${boats.map((b) => (finishedAt.has(b) ? `${b.boatId}@${finishedAt.get(b).toFixed(1)}s` : `${b.boatId}:DNF`)).join(', ')}`);
  check(finishedAt.size === boats.length, `${label}: every bot finishes (${finishedAt.size}/${boats.length})`, strict);
  check(incidents === 0, `${label}: no rule infringements (${incidents})`, strict);
  check(penaltiesCharged === 0, `${label}: no penalties (${penaltiesCharged})`, strict);
  check(collisions === 0, `${label}: no boat-boat collisions (${collisions})`, strict);
  check(Object.keys(avoidKinds).length > 0, `${label}: the bots met and avoided each other`, strict);
}

if (process.env.BOT_RULES_FLUID_ONLY !== '1' && process.env.BOT_RULES_WEBAPP_ONLY !== '1') run(true);
if (process.env.BOT_RULES_DEV_ONLY !== '1' && process.env.BOT_RULES_WEBAPP_ONLY !== '1') run(false);
if (process.env.BOT_RULES_DEV_ONLY !== '1' && process.env.BOT_RULES_FLUID_ONLY !== '1') run(false, { webapp: true, seed: Number(process.env.BOT_RULES_WEBAPP_SEED || 1) });
process.exit(failed ? 1 : 0);
