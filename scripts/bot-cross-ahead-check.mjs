// Headless check for the port boat crossing ahead of a starboard boat
// (scenario 39, src/bot-situations.js CROSS_AHEAD_SITUATION; replay
// europe-1-myba50b2-1, first beat ~27 s). The port-tack boat reaches the
// crossing point 3 s before the starboard boat: holding her course she
// crosses well ahead of the starboard bow. She should hold, not duck or tack.
// The same layout with lead 1 (port only ~1 s ahead) is the unsafe crossing:
// holding would pass close to the starboard bow, so she must still give way
// (duck or tack) and the boats must not touch.
// Dev (uniform) wind, deterministic. Measures, for the port boat:
//   maxTwa       her largest TWA until 3 s after the closest approach
//   tacked       true if she went onto starboard tack during the encounter
//   crossedAhead true if, when her bow crossed the starboard boat's track,
//                it was ahead of the starboard boat's centre
//   bowAheadM    how far ahead of the starboard bow (m) her bow crossed
//   minClearM    smallest hull clearance (m)
//   heightLostM  upwind distance behind a solo run at 25 s
// Pass: scenario 39 holds (maxTwa <= 60, not tacked, crossed ahead,
// minClearM >= 1.5, no penalty / collision, heightLostM <= 1);
// the unsafe lead-1 layout gives way (ducks or tacks), no collision, and
// minClearM >= 1.5.
// Run: node scripts/bot-cross-ahead-check.mjs  (exit 1 if it fails)
import '../test/dom-stub.mjs';
import { SimCore } from '../src/host.js';
import { pendingPenaltyCount, resetContacts, polygonClearance, hullVerticesWorld } from '../src/rules.js';
import { CROSS_AHEAD_SITUATION, setupBotSituation } from '../src/bot-situations.js';

const DT = 1 / 30;
const BOAT_LENGTH_M = 4;
export const RUN_S = 30;
export const HEIGHT_AT_S = 25;
export const CROSS_AHEAD_PASS = { maxTwa: 60, minClearM: 1.5, heightLostM: 1 };
export const UNSAFE_LEAD = 1;

function start(lead, solo) {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 31 });
  core.tick({ dt: DT, held: [], present: false });
  const sim = core.sim;
  let r0;
  {
    // Build the layout for this lead (scenario 31 is a plain two-boat situation).
    for (const b of sim.players.slice()) if (sim.world && b.physics_model) sim.world.destroyBody(b.physics_model);
    r0 = setupBotSituation(sim, { ...CROSS_AHEAD_SITUATION, lead });
    const r = r0;
    sim.players.splice(0, sim.players.length, ...r.boats);
    sim.raceBots = r.bots;
    sim.marks.splice(0, sim.marks.length, ...r.marks);
    sim.course = r.course;
    sim.raceResults = r.results;
  }
  const port = r0.port;
  const stbd = r0.stbd;
  if (solo) {
    for (const b of sim.players.slice()) if (b !== port && sim.world && b.physics_model) sim.world.destroyBody(b.physics_model);
    sim.players.splice(0, sim.players.length, port);
    sim.raceBots = sim.raceBots.filter((bot) => bot.boat() === port);
  }
  resetContacts();
  return { core, sim, port, stbd };
}

export function runCrossAhead({ lead = CROSS_AHEAD_SITUATION.lead, runS = RUN_S } = {}) {
  const S = { ...CROSS_AHEAD_SITUATION, lead };
  const { core, port, stbd } = start(lead, false);
  const soloRun = start(lead, true);
  const boats = [port, stbd];
  const prevPending = new Map(boats.map((b) => [b, 0]));
  let penalties = 0, collisions = 0, wasTouching = false;
  let minClear = Infinity, closestT = 0;
  let crossedAhead = null, bowAheadM = null, prevLat = null;
  const samples = [];
  for (let i = 0; i < runS * 30; i++) {
    core.tick({ dt: DT, held: [], present: false });
    soloRun.core.tick({ dt: DT, held: [], present: false });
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
    const c = polygonClearance(hullVerticesWorld(port), hullVerticesWorld(stbd));
    if (c < minClear) { minClear = c; closestT = t; }
    samples.push({ t, twa: port.twa, y: port.y, soloY: soloRun.port.y });
    const ux = Math.sin(port.hull_angle), uy = -Math.cos(port.hull_angle);
    const bx = port.x + ux * BOAT_LENGTH_M / 2, by = port.y + uy * BOAT_LENGTH_M / 2;
    const fx = Math.sin(stbd.hull_angle), fy = -Math.cos(stbd.hull_angle);
    const lat = (bx - stbd.x) * fy - (by - stbd.y) * fx;
    const along = (bx - stbd.x) * fx + (by - stbd.y) * fy;
    if (crossedAhead === null && prevLat !== null && Math.sign(lat) !== Math.sign(prevLat) && port.twa > 0 && port.twa < 90) {
      bowAheadM = along - BOAT_LENGTH_M / 2;
      crossedAhead = along > 0;
    }
    prevLat = lat;
  }
  const endT = Math.min(runS, closestT + 3);
  let maxTwa = 0, tacked = false;
  for (const s of samples) {
    if (s.t > endT) break;
    maxTwa = Math.max(maxTwa, s.twa);
    if (s.twa < 0) tacked = true;
  }
  const at = samples.find((s) => s.t >= HEIGHT_AT_S) || samples[samples.length - 1];
  const heightLostM = at.soloY - at.y;
  return { lead, maxTwa, tacked, crossedAhead: !!crossedAhead, bowAheadM, minClearM: minClear, heightLostM, penalties, collisions };
}

export function crossAheadOk(r) {
  return r.maxTwa <= CROSS_AHEAD_PASS.maxTwa && !r.tacked && r.crossedAhead
    && r.minClearM >= CROSS_AHEAD_PASS.minClearM && r.collisions === 0 && r.penalties === 0
    && r.heightLostM <= CROSS_AHEAD_PASS.heightLostM;
}

export function unsafeOk(r) {
  const gaveWay = r.tacked || r.maxTwa > CROSS_AHEAD_PASS.maxTwa || !r.crossedAhead;
  return gaveWay && r.collisions === 0 && r.minClearM >= CROSS_AHEAD_PASS.minClearM;
}

export function formatCrossAhead(r) {
  const f = (v, d = 2) => (v == null ? '-' : Number(v).toFixed(d));
  return `lead ${r.lead}: maxTwa ${f(r.maxTwa, 1)} tacked ${r.tacked} crossedAhead ${r.crossedAhead} bowAhead ${f(r.bowAheadM, 1)} m minClear ${f(r.minClearM)} m heightLost ${f(r.heightLostM, 1)} m penalties ${r.penalties} collisions ${r.collisions}`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const safe = runCrossAhead();
  const unsafe = runCrossAhead({ lead: UNSAFE_LEAD });
  const okSafe = crossAheadOk(safe);
  const okUnsafe = unsafeOk(unsafe);
  console.log((okSafe ? 'ok   ' : 'FAIL ') + 'scenario 39 cross ahead: ' + formatCrossAhead(safe));
  console.log((okUnsafe ? 'ok   ' : 'FAIL ') + 'unsafe crossing still gives way: ' + formatCrossAhead(unsafe));
  process.exit(okSafe && okUnsafe ? 0 : 1);
}
