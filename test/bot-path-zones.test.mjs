// Meeting circles (bot-path.js): no planned path point comes within the
// meeting radius of the predicted position of the boat she keeps clear of at
// that time (arrival time = distance along the path / the bot's own low-passed
// speed, bot.pathSpeed; the other boat holds course and speed; radius rA ->
// rB over ZONE_LOOK_S, capped beyond), computed here independently of the
// planner, for the path on her tack, in situations 29-35 and scenario 28.
// A path the planner could not clear is flagged blocked; those are counted and
// bounded. And no oscillation: in each situation the duck/cross choice, the
// side she wraps and the meeting centre do not flip back and forth.
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SimCore } from '../src/host.js';
import { ZONE_LOOK_S } from '../src/bot-rules.js';
import { PATH_HIT_S } from '../src/bot-path.js';

const DT = 1 / 30;

// Smallest gap (centre distance - radius) between the path and each moving zone boat.
function meetGap(pts, zones, speed) {
  let mn = Infinity;
  for (const z of zones) {
    let along = 0;
    for (let i = 1; i < pts.length; i++) {
      const L = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      const n = Math.max(1, Math.ceil(L / 0.25));
      for (let k = 0; k <= n; k++) {
        const t = (along + L * k / n) / speed;
        if (t > PATH_HIT_S || t < 0.1) continue;
        const x = pts[i - 1].x + (pts[i].x - pts[i - 1].x) * k / n, y = pts[i - 1].y + (pts[i].y - pts[i - 1].y) * k / n;
        const r = z.r + (z.r2 - z.r) * Math.min(t, ZONE_LOOK_S) / ZONE_LOOK_S;
        mn = Math.min(mn, Math.hypot(x - (z.x + z.vx * t), y - (z.y + z.vy * t)) - r);
      }
      along += L;
    }
  }
  return mn;
}

function scan(scenario, seconds, every) {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario });
  core.tick({ dt: DT, held: [], present: false });
  const sim = core.sim;
  let checked = 0, blockedN = 0;
  const bad = [];
  const hist = new Map();   // boat -> { kind, side, cx, cy, flips, sideFlips, jumps }
  for (let i = 0; i < seconds * 30; i++) {
    core.tick({ dt: DT, held: [], present: false });
    for (const bt of sim.raceBots || []) {
      const b = bt.boat();
      const path = bt.path;
      if (!path || !path.pts || path.pts.length < 2) continue;
      const zones = (bt.zones || []).filter((z) => z.kind === 'row' && Number.isFinite(z.x));
      // Oscillation bookkeeping, every step.
      const h = hist.get(b.boatId) || { kind: null, side: null, flips: 0, sideFlips: 0, jumps: 0, cx: null, cy: null };
      if (zones.length) {
        const kind = path.detours > 0 ? 'wrap' : 'clear';
        const same = h.kind === kind && h.s === path.s;   // a jump on a change of plan (a tack, duck <-> cross) is that change
        h.s = path.s;
        if (h.kind && kind !== h.kind) h.flips++;
        h.kind = kind;
        const side = path.sides && zones[0].other != null ? path.sides[String(zones[0].other)] : undefined;
        if (side && h.side && side !== h.side) h.sideFlips++;
        if (side) h.side = side;
        const m = (path.meets || [])[0];
        if (m && same && h.cx !== null && Math.hypot(m.x - h.cx, m.y - h.cy) > 3) { h.jumps++; if (process.env.MEET_DEBUG) console.log(scenario, (i / 30).toFixed(1), b.boatId, m.x.toFixed(1), m.y.toFixed(1), h.cx.toFixed(1), h.cy.toFixed(1), m.t.toFixed(1), m.gap.toFixed(1)); }
        if (m) { h.cx = m.x; h.cy = m.y; }
      } else { h.kind = null; h.cx = null; h.cy = null; }
      hist.set(b.boatId, h);
      if (i % every || !zones.length) continue;
      const speed = bt.pathSpeed || 2.7;
      // Already within the radius now: the keep-clear layer's business.
      if (meetGap([path.pts[0], path.pts[0], path.pts[0]], zones, 1e9) < 0) continue;
      checked++;
      const mn = meetGap(path.pts, zones, speed);
      if (mn < -0.05 && path.blocked) blockedN++;
      else if (mn < -0.05) bad.push({ scenario, t: +(i / 30).toFixed(1), boat: b.boatId, mn: +mn.toFixed(2) });
    }
  }
  return { checked, bad, blockedN, hist: [...hist.values()] };
}

test('situations 29-35: planned paths stay out of the meeting circles, without oscillating', () => {
  let total = 0;
  for (let sc = 29; sc <= 35; sc++) {
    const r = scan(sc, 20, 3);
    total += r.checked;
    assert.deepEqual(r.bad, [], `scenario ${sc}: ${JSON.stringify(r.bad.slice(0, 3))}`);
    assert.ok(r.blockedN <= Math.max(2, r.checked * 0.1), `scenario ${sc}: ${r.blockedN} of ${r.checked} blocked`);
    for (const h of r.hist) {
      assert.ok(h.flips <= 4, `scenario ${sc}: duck/cross flipped ${h.flips} times`);
      assert.ok(h.sideFlips <= 1, `scenario ${sc}: wrap side flipped ${h.sideFlips} times`);
      assert.ok(h.jumps <= 3, `scenario ${sc}: meeting centre jumped ${h.jumps} times`);
    }
  }
  assert.ok(total > 50, `only ${total} path checks with a zone`);
});

test('scenario 28: planned paths stay out of the meeting circles', () => {
  const r = scan(28, 150, 10);
  assert.deepEqual(r.bad, [], JSON.stringify(r.bad.slice(0, 3)));
  console.log(`scenario 28: ${r.checked} paths checked, ${r.blockedN} blocked`);
  assert.ok(r.blockedN <= r.checked * 0.15, `${r.blockedN} of ${r.checked} blocked`);
  assert.ok(r.checked > 30, `only ${r.checked} path checks with a zone`);
});
