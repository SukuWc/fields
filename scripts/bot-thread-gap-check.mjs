// Headless check for the three-boat situation (scenario 38,
// src/bot-situations.js THREAD_GAP_SITUATION; replay europe-1-myanz422-1):
// a port-tack bot meets two starboard bots on parallel tracks. She must duck
// the first (Rule 10) and should then head back up and thread the gap,
// crossing ahead of the second, instead of ducking the second as well.
// Dev (uniform) wind, deterministic. Measures, for the port boat:
//   maxTwa          her largest TWA during the encounter (until 10 s after
//                   she passed the second boat's track)
//   maxTwaAfter1    her largest TWA after she passed astern of the first boat
//   secondDuck      true if the second boat crossed ahead of her as well
//                   (she dropped astern of it within DUCK_LATERAL_M of its track)
//   minClear1/2     smallest hull clearance (m) to the first / second boat
//   heightLostM     upwind distance she is behind a solo run (same start,
//                   no other boats) at HEIGHT_AT_S
//   infringements / penalties / collisions, and how far each starboard boat
//                   turned before the crossing.
// Pass (THREAD_GAP_PASS): no infringement, penalty or collision, starboard
// boats hold within 15°, maxTwa ≤ 110°, no second duck, heightLostM ≤ 6.
// Run: node scripts/bot-thread-gap-check.mjs  (exit 1 if it fails)
import '../test/dom-stub.mjs';
import { SimCore } from '../src/host.js';
import { getIncidents, pendingPenaltyCount, resetContacts, polygonClearance, hullVerticesWorld } from '../src/rules.js';
import { THREAD_GAP_SITUATION } from '../src/bot-situations.js';

const DT = 1 / 30;
export const THREAD_GAP_RUN_S = 40;
export const HEIGHT_AT_S = 30;
export const DUCK_LATERAL_M = 8;
export const THREAD_GAP_PASS = { maxTwa: 110, heightLostM: 6, stbdTurnDeg: 15 };

function wrap180(d) { return ((((d + 180) % 360) + 360) % 360) - 180; }

function start(index, solo) {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: index });
  core.tick({ dt: DT, held: [], present: false });
  const sim = core.sim;
  if (solo) {
    // Keep only the port boat (and her bot).
    const port = sim.players.find((b) => b.twa > 0);
    for (const b of sim.players.slice()) if (b !== port) {
      if (sim.world && b.physics_model) sim.world.destroyBody(b.physics_model);
    }
    sim.players.splice(0, sim.players.length, port);
    if (sim.raceBots) sim.raceBots = sim.raceBots.filter((bot) => bot.boat() === port);
  }
  resetContacts();
  return { core, sim };
}

// Upwind coordinate (wind from +Y in the bot situations).
const up = (b) => b.y;

export function runThreadGap({ index = THREAD_GAP_SITUATION.index, runS = THREAD_GAP_RUN_S, trace = false } = {}) {
  const { core, sim } = start(index, false);
  const boats = sim.players.slice();
  const port = boats.find((b) => b.twa > 0);
  const stbds = boats.filter((b) => b !== port).sort((a, b) => up(b) - up(a));
  const [s1, s2] = stbds;
  const bot = (sim.raceBots || []).find((x) => x.boat() === port);
  const prevPending = new Map(boats.map((b) => [b, 0]));
  let penalties = 0, collisions = 0, wasTouching = false;
  const rows = [];
  let minClear1, minClear2;
  for (let i = 0; i < runS * 30; i++) {
    core.tick({ dt: DT, held: [], present: false });
    const t = (i + 1) * DT;
    let touching = false;
    for (const b of boats) {
      for (let e = b.physics_model.getContactList(); e; e = e.next) {
        if (e.contact.isTouching() && boats.some((o) => o !== b && o.physics_model === e.other)) touching = true;
      }
      const p = pendingPenaltyCount(b);
      if (p > prevPending.get(b)) penalties += p - prevPending.get(b);
      prevPending.set(b, p);
    }
    if (touching && !wasTouching) collisions++;
    wasTouching = touching;
    const ph = hullVerticesWorld(port);
    const c1 = polygonClearance(ph, hullVerticesWorld(s1)), c2 = polygonClearance(ph, hullVerticesWorld(s2));
    // Port's position along each starboard boat's heading (> 0: ahead of her).
    const along = (o) => (port.x - o.x) * Math.sin(o.hull_angle) + (port.y - o.y) * -Math.cos(o.hull_angle);
    // ... and across her track (> 0: on the windward side of it, wind from +Y).
    const across = (o) => { const sg = Math.cos(o.hull_angle) > 0 ? 1 : -1; return sg * ((port.x - o.x) * Math.cos(o.hull_angle) + (port.y - o.y) * Math.sin(o.hull_angle)); };
    rows.push({ t, twa: port.twa, x: port.x, y: port.y, c1, c2, a1: along(s1), a2: along(s2), p1: across(s1), p2: across(s2), st1: s1.twa, st2: s2.twa, h1: s1.hull_angle * 180 / Math.PI, h2: s2.hull_angle * 180 / Math.PI,
      av: bot && bot.avoiding ? bot.avoiding.kind + ':' + bot.avoiding.other : '', leg: bot ? bot.layer + '/' + bot.leg + '/' + bot.reason : '' });
  }
  // Closest approach to each starboard boat (in the first 25 s: the crossings).
  const early = rows.filter((r) => r.t <= 25);
  const ci1 = early.reduce((m, r, k) => (r.c1 < early[m].c1 ? k : m), 0);
  const ci2 = early.reduce((m, r, k) => (r.c2 < early[m].c2 ? k : m), 0);
  minClear1 = early[ci1].c1; minClear2 = early[ci2].c2;
  // A starboard boat "crosses ahead" of her (she ducks it) when she drops
  // from ahead of it to astern of it (along its heading) while she is
  // within DUCK_LATERAL_M across its track: it passed her bow. Threading,
  // she stays ahead of the second boat until she is well to windward of it.
  const crossAhead = (ak, pk, sk) => { for (let k = 1; k < early.length; k++) { if (early[k][sk] >= 0) break; if (early[k - 1][ak] >= 0 && early[k][ak] < 0 && Math.abs(early[k][pk]) < DUCK_LATERAL_M) return { t: early[k].t, lateral: early[k][pk] }; } return null; };
  const x1 = crossAhead('a1', 'p1', 'st1'), x2 = crossAhead('a2', 'p2', 'st2');
  const passedAstern1 = !!x1;
  const secondDuck = !!x2;
  const tEnd = Math.max(early[ci1].t, early[ci2].t, x1 ? x1.t : 0, x2 ? x2.t : 0) + 10;
  const enc = rows.filter((r) => r.t <= tEnd);
  const maxTwa = enc.reduce((m, r) => Math.max(m, r.twa), 0);
  const maxTwaAfter1 = enc.filter((r) => r.t >= (x1 ? x1.t : early[ci1].t)).reduce((m, r) => Math.max(m, r.twa), 0);
  const inc = getIncidents().filter((x) => x.time <= tEnd + 0.5);
  let tacks = 0, gybes = 0;
  for (let k = 1; k < enc.length; k++) {
    if (Math.sign(enc[k - 1].twa) !== Math.sign(enc[k].twa)) { if (Math.abs(enc[k].twa) < 90) tacks++; else gybes++; }
  }
  // Solo reference.
  const solo = start(index, true);
  let soloUp = null;
  for (let i = 0; i < HEIGHT_AT_S * 30; i++) solo.core.tick({ dt: DT, held: [], present: false });
  soloUp = up(solo.sim.players[0]);
  const atH = rows[Math.min(rows.length, HEIGHT_AT_S * 30) - 1];
  const byRule = {};
  for (const x of inc) { const r = String(x.finalRule || '?').replace(/^Rule /, '').replace(/ .*/, ''); byRule[r] = (byRule[r] || 0) + 1; }
  const res = {
    portId: port.boatId, s1Id: s1.boatId, s2Id: s2.boatId,
    maxTwa: Math.round(maxTwa * 10) / 10, maxTwaAfter1: Math.round(maxTwaAfter1 * 10) / 10,
    passedAstern1, secondDuck,
    minClear1: Math.round(minClear1 * 100) / 100, tClosest1: Math.round(early[ci1].t * 10) / 10,
    minClear2: Math.round(minClear2 * 100) / 100, tClosest2: Math.round(early[ci2].t * 10) / 10,
    upAtH: Math.round(atH.y * 100) / 100, soloUpAtH: Math.round(soloUp * 100) / 100, heightLostM: Math.round((soloUp - atH.y) * 100) / 100,
    infringements: inc.length, byRule, penalties, collisions, tacks, gybes,
  };
  // Starboard course change before the crossing (until port's closest approach + 1 s; they tack at the boundary after it).
  const turnUntil = (key, ci) => rows.filter((r) => r.t <= early[ci].t + 1).reduce((m, r) => Math.max(m, Math.abs(wrap180(r[key] - rows[0][key]))), 0);
  res.stbdTurnDeg = Math.round(Math.max(turnUntil('h1', ci1), turnUntil('h2', ci2)) * 10) / 10;
  if (trace) res.rows = rows;
  return res;
}

export function threadGapOk(r) {
  return !r.infringements && !r.penalties && !r.collisions && !r.tacks && !r.gybes && r.passedAstern1 && !r.secondDuck
    && r.maxTwa <= THREAD_GAP_PASS.maxTwa && r.heightLostM <= THREAD_GAP_PASS.heightLostM && r.stbdTurnDeg <= THREAD_GAP_PASS.stbdTurnDeg;
}

export function formatThreadGap(r) {
  return `${threadGapOk(r) ? 'ok  ' : 'FAIL'} 38 thread-gap: port (${r.portId}) max TWA ${r.maxTwa}° (after the first duck ${r.maxTwaAfter1}°), `
    + `astern of the first ${r.passedAstern1 ? 'yes' : 'NO'}, second duck ${r.secondDuck ? 'YES' : 'no'}, `
    + `closest ${r.minClear1} m to the first (${r.s1Id}) at ${r.tClosest1} s, ${r.minClear2} m to the second (${r.s2Id}) at ${r.tClosest2} s, `
    + `height lost vs solo at ${HEIGHT_AT_S} s ${r.heightLostM} m (y ${r.upAtH} vs ${r.soloUpAtH}), starboard turned ${r.stbdTurnDeg}°, `
    + `tacks ${r.tacks}, gybes ${r.gybes}, infringements ${r.infringements} ${JSON.stringify(r.byRule)}, penalties ${r.penalties}, collisions ${r.collisions}`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = runThreadGap({ trace: process.env.TRACE === '1' });
  if (r.rows) for (const x of r.rows) if (Math.round(x.t * 30) % 15 === 0) console.log(x.t.toFixed(1), 'twa', x.twa.toFixed(1), 'x', x.x.toFixed(1), 'y', x.y.toFixed(1), 'c1', x.c1.toFixed(2), 'c2', x.c2.toFixed(2), 'a1', x.a1.toFixed(1), 'a2', x.a2.toFixed(1), x.av);
  delete r.rows;
  console.log(formatThreadGap(r));
  process.exit(threadGapOk(r) ? 0 : 1);
}
