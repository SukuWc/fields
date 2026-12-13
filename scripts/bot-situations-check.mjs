// Headless check for the isolated upwind port / starboard situations
// (scenarios 29+, src/bot-situations.js). For each one it runs the two bots
// deterministically for RUN_S seconds and reports: which boat had to keep
// clear (the port-tack boat, Rule 10) and whether she did, what she actually
// did (cross ahead / tack onto starboard / duck astern / held on), whether
// that matches the expected best choice, how far the starboard boat changed
// course before the crossing, and infringements, penalties and collisions.
// Report only (exit 0) unless BOT_SITUATIONS_STRICT=1 (fails on any
// infringement, penalty, collision or on the starboard boat turning > 15°).
// Env: BOT_SITUATIONS_ONLY=30,31 (indices), BOT_SITUATIONS_MODES=dev,webapp
// (default dev), BOT_SITUATIONS_SEEDS=1,2 (webapp wind seeds).
// Run: node scripts/bot-situations-check.mjs
import '../test/dom-stub.mjs';
import { SimCore } from '../src/host.js';
import { getIncidents, pendingPenaltyCount, resetContacts } from '../src/rules.js';
import { ROOM_CONFIG_BASE } from '../src/room-config.js';
import { SITUATIONS, situationByIndex } from '../src/bot-situations.js';

const DT = 1 / 30;
export const RUN_S = 60;
const WINDOW_AFTER_CLOSEST_S = 8;
export const CLOSEST_SEARCH_S = 20;
export const DUCK_TWA_DEG = 55;      // port bore away beyond this: she ducked
export const STBD_HOLD_DEG = 15;     // starboard keeps her course to within this

function wrap180(d) { return ((((d + 180) % 360) + 360) % 360) - 180; }

// Run situation `index`. mode: 'dev' (uniform wind) or 'webapp' (room
// defaults, wind schedule + gusts, fixed `seed`). Returns the result.
export function runSituation(index, { mode = 'dev', seed = 1 } = {}) {
  const S = situationByIndex(index);
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  if (mode === 'webapp') {
    const r = core.command({ type: 'config', config: { ...ROOM_CONFIG_BASE, scenario: index, dev_mode: false, wind_schedule_seed: [seed, 0] } });
    if (r && r.error) throw new Error(r.error);
  } else {
    core.command({ type: 'devMode', on: true });
    core.command({ type: 'restart', scenario: index });
  }
  core.tick({ dt: DT, held: [], present: false });
  const sim = core.sim;
  resetContacts();
  const boats = sim.players.slice();
  // Boats by role: the port-tack boat is the one that starts on port.
  const byTwa = boats.slice().sort((a, b) => b.twa - a.twa);
  const port = byTwa[0], stbd = byTwa[1];
  const prevPending = new Map(boats.map((b) => [b, 0]));
  let penalties = 0, collisions = 0, wasTouching = false;
  const penaltyTimes = [];
  const rows = []; // per tick: t, gap, portTwa, stbdTwa, along (port rel. starboard along her heading), collision
  let t0 = null;
  for (let i = 0; i < RUN_S * 30; i++) {
    core.tick({ dt: DT, held: [], present: false });
    let touching = false;
    for (const b of boats) {
      for (let e = b.physics_model.getContactList(); e; e = e.next) {
        if (e.contact.isTouching() && boats.some((o) => o !== b && o.physics_model === e.other)) touching = true;
      }
      const p = pendingPenaltyCount(b);
      if (p > prevPending.get(b)) { penalties += p - prevPending.get(b); penaltyTimes.push((i + 1) * DT); }
      prevPending.set(b, p);
    }
    if (touching && !wasTouching) collisions++;
    wasTouching = touching;
    const t = (i + 1) * DT;
    const fx = Math.sin(stbd.hull_angle), fy = -Math.cos(stbd.hull_angle);
    rows.push({ t, gap: Math.hypot(port.x - stbd.x, port.y - stbd.y), pt: port.twa, st: stbd.twa, along: (port.x - stbd.x) * fx + (port.y - stbd.y) * fy, touching, ps: Math.sign(port.twa) });
    if (t0 === null) t0 = sim.time ?? 0;
  }
  // Encounter window: up to WINDOW_AFTER_CLOSEST_S after the closest approach
  // (searched in the first CLOSEST_SEARCH_S: the crossing, not a later meeting at the mark).
  let ci = 0;
  for (let i = 1; i < Math.min(rows.length, CLOSEST_SEARCH_S * 30); i++) if (rows[i].gap < rows[ci].gap) ci = i;
  const tClosest = rows[ci].t;
  const tEnd = tClosest + WINDOW_AFTER_CLOSEST_S;
  const win = rows.filter((r) => r.t <= tEnd);
  const before = rows.filter((r) => r.t <= tClosest);
  // Starboard's course change up to the crossing (when she reaches the
  // crossing point, + 2 s), not her own mark rounding after it.
  const tCross = Math.min(tClosest, S.stbdSec + 2);
  const st0 = rows[Math.min(29, rows.length - 1)].st;
  const stbdTurn = rows.filter((r) => r.t <= tCross).reduce((m, r) => Math.max(m, Math.abs(wrap180(r.st - st0))), 0);
  let gybed = false;
  for (let k = 1; k < before.length; k++) if (before[k - 1].pt > 90 && before[k].pt < -90) gybed = true;
  const maxPortTwa = win.reduce((m, r) => Math.max(m, r.pt), 0);
  // Only tacks before the closest approach count (a tack after passing
  // astern is her course, not the give-way action).
  // A sign flip of her TWA through head to wind is a tack; through dead
  // downwind (bearing away past 90°) it is a gybe, which counts as ducking.
  let tacked = false;
  for (let k = 1; k < before.length; k++) {
    if (before[k - 1].pt > 0 && before[k].pt <= 0 && Math.abs(before[k].pt) < 90 && Math.abs(before[k - 1].pt) < 90) tacked = true;
  }
  const incAll = getIncidents();
  const inc = incAll;
  const incWin = inc.filter((x) => x.time <= tEnd + 0.5);
  const incPortFault = incWin.filter((x) => (x.faultBoat && (x.faultBoat.boatId ?? x.faultBoat.id)) === port.boatId).length;
  const collWin = rows.filter((r, k) => r.touching && !(k > 0 && rows[k - 1].touching) && r.t <= tEnd).length;
  const passedAhead = rows[ci].along > 0;
  let did;
  if (tacked) did = 'tack';
  else if ((incWin.length || collWin) && maxPortTwa <= DUCK_TWA_DEG) did = 'held on';
  else if (maxPortTwa > DUCK_TWA_DEG) did = gybed ? 'duck (gybe)' : 'duck';
  else did = passedAhead ? 'cross' : 'astern';  // astern: she was already far enough behind to pass astern without turning
  const byRule = {};
  for (const x of incWin) { const r = String(x.finalRule || '?').replace(/^Rule /, '').replace(/ .*/, ''); byRule[r] = (byRule[r] || 0) + 1; }
  return {
    index, key: S.key, mode, seed, expect: S.expect, did, matches: did === S.expect || (S.expect === 'duck' && (did === 'astern' || did === 'duck (gybe)')),
    portId: port.boatId, stbdId: stbd.boatId, keptClear: incPortFault === 0 && collWin === 0,
    stbdTurnDeg: Math.round(stbdTurn * 10) / 10, minGapM: Math.round(rows[ci].gap * 10) / 10, tClosest: Math.round(tClosest * 10) / 10,
    maxPortTwa: Math.round(maxPortTwa), infringements: incWin.length, byRule, penalties: penaltyTimes.filter((x) => x <= tEnd + 0.5).length, collisions: collWin,
    laterIncidents: inc.length - incWin.length, laterCollisions: collisions - collWin, laterPenalties: penalties - penaltyTimes.filter((x) => x <= tEnd + 0.5).length,
  };
}

export function formatResult(r) {
  const ok = r.matches && r.keptClear && !r.infringements && !r.penalties && !r.collisions && r.stbdTurnDeg <= STBD_HOLD_DEG;
  return `${ok ? 'ok  ' : 'FAIL'} ${r.index} ${r.key} (${r.mode}${r.mode === 'webapp' ? ' seed ' + r.seed : ''}): expect ${r.expect}, port (${r.portId}) did ${r.did}${r.matches ? '' : ' (MISMATCH)'}, `
    + `kept clear ${r.keptClear ? 'yes' : 'NO'}, starboard (${r.stbdId}) turned ${r.stbdTurnDeg}°, closest ${r.minGapM} m at ${r.tClosest} s, port max TWA ${r.maxPortTwa}°, `
    + `infringements ${r.infringements} ${JSON.stringify(r.byRule)}, penalties ${r.penalties}, collisions ${r.collisions}`
    + (r.laterIncidents || r.laterCollisions || r.laterPenalties ? ` (later, at the mark: ${r.laterIncidents} incidents, ${r.laterPenalties} penalties, ${r.laterCollisions} collisions)` : '');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const only = (process.env.BOT_SITUATIONS_ONLY || '').split(',').filter(Boolean).map(Number);
  const modes = (process.env.BOT_SITUATIONS_MODES || 'dev').split(',');
  const seeds = (process.env.BOT_SITUATIONS_SEEDS || '1').split(',').map(Number);
  let bad = 0;
  for (const mode of modes) for (const S of SITUATIONS) {
    if (only.length && !only.includes(S.index)) continue;
    for (const seed of mode === 'webapp' ? seeds : [1]) {
      const r = runSituation(S.index, { mode, seed });
      console.log(formatResult(r));
      if (!formatResult(r).startsWith('ok')) bad++;
    }
  }
  console.log(`${bad} of the runs differ from the expected clean, matching crossing`);
  process.exit(process.env.BOT_SITUATIONS_STRICT === '1' && bad ? 1 : 0);
}
