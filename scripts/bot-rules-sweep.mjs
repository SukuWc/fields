// Robustness sweep for the rules-aware bots (scenario 28, dev wind): the
// same check as bot-rules-check.mjs on a few other starting layouts / delays.
// Report only (never fails). Run: node --import ./test/register.mjs scripts/bot-rules-sweep.mjs
import './../test/dom-stub.mjs';
import { SimCore } from '../src/host.js';
import { getIncidents, pendingPenaltyCount, pendingPenaltyReason } from '../src/rules.js';
import { BOT_RULES_LAYOUT } from '../src/course-bot.js';

const BASE = BOT_RULES_LAYOUT.bots.map((b) => ({ ...b }));
const VARIANTS = {
  base: (b) => b,
  'mirrored': (b) => b.map((p) => ({ ...p, x: -p.x, twa: -p.twa, holdCenterM: -p.holdCenterM })),
  'C no delay': (b) => b.map((p, i) => (i === 2 ? { ...p, startDelayS: 0 } : p)),
  'A delayed 3 s': (b) => b.map((p, i) => (i === 0 ? { ...p, startDelayS: 3 } : p)),
  'boxes 6 m closer': (b) => b.map((p) => ({ ...p, holdCenterM: p.holdCenterM * 0.6, x: p.x * 0.6 })),
};
for (const [name, fn] of Object.entries(VARIANTS)) {
  if (process.env.SWEEP_ONLY && !name.includes(process.env.SWEEP_ONLY)) continue;
  const bots = fn(BASE.map((p) => ({ ...p })));
  BOT_RULES_LAYOUT.bots.length = 0;
  BOT_RULES_LAYOUT.bots.push(...bots);
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 28 });
  core.tick({ dt: 1 / 30, held: [], present: false });
  const sim = core.sim, seq = sim.startSequence, boats = sim.players.slice();
  const prev = new Map(boats.map((b) => [b, 0]));
  let charged = 0, collisions = 0, was = false;
  const fin = new Set();
  for (let i = 0; i < 30 * 360; i++) {
    core.tick({ dt: 1 / 30, held: [], present: false });
    let touching = false;
    for (const b of boats) {
      for (let e = b.physics_model.getContactList(); e; e = e.next) if (e.contact.isTouching() && boats.some((o) => o !== b && o.physics_model === e.other)) touching = true;
      const p = pendingPenaltyCount(b); if (p > prev.get(b)) {
        charged += p - prev.get(b);
        if (process.env.SWEEP_VERBOSE) console.log(`  ${name} penalty @${seq.clock.toFixed(1)}s on ${b.boatId}: ${pendingPenaltyReason(b)}`, sim.raceBots.map((bt) => { const q = bt.boat(); return `${q.boatId}(${q.x.toFixed(1)},${q.y.toFixed(1)} a${q.twa.toFixed(0)} ${bt.layer}/${bt.leg}${bt.avoiding ? ' av:' + bt.avoiding.rule : ''})`; }).join(' '));
      } prev.set(b, p);
      if (sim.raceResults.isFinished(b)) fin.add(b);
    }
    if (touching && !was) {
      collisions++;
      if (process.env.SWEEP_VERBOSE) console.log(`  ${name} collision @${seq.clock.toFixed(1)}s`, sim.raceBots.map((bt) => { const b = bt.boat(); return `${b.boatId}(${b.x.toFixed(1)},${b.y.toFixed(1)} a${b.twa.toFixed(0)} ${bt.layer}/${bt.leg}${b.penalty_turn ? ' PT' : ''}${bt.avoiding ? ' av:' + bt.avoiding.rule : ''})`; }).join(' '));
    }
    was = touching;
    if (fin.size === boats.length && seq.clock > 0) break;
  }
  console.log(`sweep ${name}: finishes ${fin.size}/${boats.length}, infringements ${getIncidents().length}, penalties ${charged}, collisions ${collisions}`);
}
BOT_RULES_LAYOUT.bots.length = 0;
BOT_RULES_LAYOUT.bots.push(...BASE);
