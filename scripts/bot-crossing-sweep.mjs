// Sweep of upwind port / starboard crossings with 2–4 bots (dev wind,
// deterministic): one port-tack bot meets one to three starboard-tack bots
// on parallel tracks (scenario 38's layout, src/bot-situations.js
// THREAD_GAP_SITUATION, with the lead, distances, track spacing and the
// room boundary varied). For each layout it reports infringements,
// penalties, collisions, the smallest hull clearance between any two boats,
// collisions and infringements involving the port bot, the port bot's largest TWA, and her height lost against a solo run at
// HEIGHT_AT_S. Report only (exit 0). Run: node scripts/bot-crossing-sweep.mjs
// Env: SWEEP_JSON=1 prints one JSON line per layout; SWEEP_ONLY=4,13 runs only
// those layouts (SWEEP_TRACE=1 also traces the port bot).
import '../test/dom-stub.mjs';
import { SimCore } from '../src/host.js';
import { getIncidents, pendingPenaltyCount, resetContacts, polygonClearance, hullVerticesWorld } from '../src/rules.js';
import { THREAD_GAP_SITUATION as S } from '../src/bot-situations.js';

const DT = 1 / 30;
const RUN_S = 30;
const HEIGHT_AT_S = 30;
const BASE = { ...S };

export function layouts() {
  const out = [];
  for (const boundary of [true, false]) {
    for (const lead of [-2, 0, 1]) {
      for (const stbdSec of [5.5, 8]) {
        out.push({ boundary, lead, stbdSec, second: [] });                                      // 2 bots
        for (const lw of [8, 10.8, 14]) {
          for (const dt of [3.5, 6]) {
            out.push({ boundary, lead, stbdSec, second: [{ leewardM: lw, stbdSec: stbdSec + dt }] });  // 3 bots
          }
          out.push({ boundary, lead, stbdSec, second: [{ leewardM: lw, stbdSec: stbdSec + 3.5 }, { leewardM: lw * 2, stbdSec: stbdSec + 7 }] }); // 4 bots
        }
      }
    }
  }
  return out;
}

export function runOne(L, solo, trace = false) {
  Object.assign(S, BASE, { cross: { x: L.boundary ? -24 : -4, y: -4 }, lead: L.lead, stbdSec: L.stbdSec, boundary: L.boundary, second: L.second.length ? L.second : null });
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: S.index });
  core.tick({ dt: DT, held: [], present: false });
  const sim = core.sim;
  const port = sim.players.find((b) => b.twa > 0);
  if (solo) {
    for (const b of sim.players.slice()) if (b !== port && sim.world && b.physics_model) sim.world.destroyBody(b.physics_model);
    sim.players.splice(0, sim.players.length, port);
    sim.raceBots = (sim.raceBots || []).filter((x) => x.boat() === port);
  }
  resetContacts();
  const boats = sim.players.slice();
  let minClear = Infinity, maxTwa = 0, collisions = 0, wasTouching = false, penalties = 0, portColl = 0, portTouching = false;
  const prev = new Map(boats.map((b) => [b, 0]));
  for (let i = 0; i < RUN_S * 30; i++) {
    core.tick({ dt: DT, held: [], present: false });
    let touching = false;
    for (const b of boats) {
      for (let e = b.physics_model.getContactList(); e; e = e.next) if (e.contact.isTouching() && boats.some((o) => o !== b && o.physics_model === e.other)) touching = true;
      const pp = pendingPenaltyCount(b); if (pp > prev.get(b)) penalties += pp - prev.get(b); prev.set(b, pp);
    }
    if (touching && !wasTouching) collisions++;
    wasTouching = touching;
    let pt = false;
    for (let e = port.physics_model.getContactList(); e; e = e.next) if (e.contact.isTouching() && boats.some((o) => o !== port && o.physics_model === e.other)) pt = true;
    if (pt && !portTouching) portColl++;
    portTouching = pt;
    const ph = hullVerticesWorld(port);
    for (const o of boats) if (o !== port) minClear = Math.min(minClear, polygonClearance(ph, hullVerticesWorld(o)));
    if ((i + 1) * DT <= 20) maxTwa = Math.max(maxTwa, Math.abs(port.twa));
    if (trace && i % 6 === 0) {
      const bot = (sim.raceBots || []).find((x) => x.boat() === port);
      console.log(((i + 1) * DT).toFixed(1), 'twa', port.twa.toFixed(0), bot ? bot.layer + ' ' + (bot.avoiding ? bot.avoiding.kind + ':' + bot.avoiding.other : '') : '', '|', boats.filter((o) => o !== port).map((o) => o.boatId + ' ' + polygonClearance(ph, hullVerticesWorld(o)).toFixed(1) + ' twa' + o.twa.toFixed(0)).join(' '), pt ? 'TOUCH' : '');
    }
  }
  const inc = getIncidents();
  const portFault = inc.filter((x) => x.faultBoat && (x.faultBoat.boatId ?? x.faultBoat.id) === port.boatId).length;
  return { y: port.y, minClear, maxTwa, collisions, penalties, incidents: inc.length, portColl, portFault };
}

export function runSweep() {
  const res = [];
  const soloY = new Map();
  const only = (typeof process !== 'undefined' && process.env.SWEEP_ONLY || '').split(',').filter(Boolean).map(Number);
  try {
    for (const [li, L] of layouts().entries()) {
      if (only.length && !only.includes(li)) continue;
      const key = JSON.stringify([L.boundary, L.lead, L.stbdSec]);
      if (!soloY.has(key)) soloY.set(key, runOne(L, true).y);
      const r = runOne(L, false);
      const r2 = only.length && process.env.SWEEP_TRACE === '1' ? runOne(L, false, true) : r;
      void r2;
      res.push({ i: li, bots: 2 + L.second.length, ...L, ...r, heightLostM: soloY.get(key) - r.y });
    }
  } finally { Object.assign(S, BASE); }
  return res;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const res = runSweep();
  const r2 = (x) => Math.round(x * 100) / 100;
  for (const r of res) {
    if (process.env.SWEEP_JSON === '1') console.log(JSON.stringify({ ...r, minClear: r2(r.minClear), heightLostM: r2(r.heightLostM), maxTwa: Math.round(r.maxTwa) }));
  }
  for (const n of [2, 3, 4]) {
    const g = res.filter((r) => r.bots === n);
    const sum = (f) => g.reduce((m, r) => m + f(r), 0);
    console.log(`${n} bots: ${g.length} layouts, infringements ${sum((r) => r.incidents)}, penalties ${sum((r) => r.penalties)}, collisions ${sum((r) => r.collisions)}, `
      + `port: collisions ${sum((r) => r.portColl)}, at fault ${sum((r) => r.portFault)}; min clearance ${r2(Math.min(...g.map((r) => r.minClear)))} m (mean of per-layout minima ${r2(sum((r) => r.minClear) / g.length)} m), `
      + `mean height lost ${r2(sum((r) => r.heightLostM) / g.length)} m, max TWA > 110° in ${g.filter((r) => r.maxTwa > 110).length}`);
  }
}
