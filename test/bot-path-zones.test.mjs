// The planned paths never enter a drawn exclusion zone: for every bot, every
// sampled step, the path on her tack and the one after tacking now (the paths
// the scene state draws, boats[i].pth / ptk) stay outside every zone outline
// the scene draws (bot.zones: static tapered capsule from the other boat now
// to +ZONE_LOOK_S, radius rA to rB, or the mark-room circle), segment against
// capsule (bot-rules.js capsuleOutside), in situations 29-35 and scenario 28.
// A path with neither side sailable is flagged blocked (path.blocked); those
// are counted and bounded, not excluded silently.
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SimCore } from '../src/host.js';
import { capsuleOutside, zoneCapsule } from '../src/bot-rules.js';

const DT = 1 / 30;
const SEG_STEP_M = 0.25;

// Smallest outline clearance along a polyline (negative: inside a zone).
function clearance(pts, zones) {
  let mn = Infinity;
  const caps = zones.filter((z) => z.kind !== 'wall' && Number.isFinite(z.x)).map((z) => zoneCapsule(z));
  for (let i = 1; i < pts.length; i++) {
    const L = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    const n = Math.max(1, Math.ceil(L / SEG_STEP_M));
    for (let k = 0; k <= n; k++) {
      const p = { x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * k / n, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * k / n };
      for (const c of caps) mn = Math.min(mn, capsuleOutside(p, c));
    }
  }
  return mn;
}

// Run, check every `every` steps; returns { checked, bad: [...] }.
function scan(scenario, seconds, every, opts = {}) {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario });
  core.tick({ dt: DT, held: [], present: false });
  const sim = core.sim;
  let checked = 0, withZone = 0;
  const bad = [];
  let blockedN = 0;
  for (let i = 0; i < seconds * 30; i++) {
    core.tick({ dt: DT, held: [], present: false });
    if (i % every) continue;
    for (const bt of sim.raceBots || []) {
      const b = bt.boat();
      for (const [name, path] of [['path', bt.path], ['pathTack', bt.pathTack]]) {
        if (!path || !path.pts || path.pts.length < 2) continue;
        const zones = (bt.zones || []).filter((z) => z.kind !== 'wall' && Number.isFinite(z.x));
        if (!zones.length) continue;
        // A boat already inside a zone is the keep-clear layer's business.
        if (clearance([path.pts[0], path.pts[0]], zones) < 0.25) continue;
        withZone++;
        const mn = clearance(path.pts, zones);
        checked++;
        if (mn < -0.02 && path.blocked) blockedN++;
        else if (mn < -0.02) bad.push({ scenario, t: +(i / 30).toFixed(1), boat: b.boatId, name, mn: +mn.toFixed(2), blocked: path.blocked });
      }
    }
  }
  return { checked, withZone, bad, blockedN };
}

test('situations 29-35: no planned path enters a drawn zone', () => {
  let total = 0;
  for (let sc = 29; sc <= 35; sc++) {
    const r = scan(sc, 20, 3);
    total += r.checked;
    assert.deepEqual(r.bad, [], `scenario ${sc}: ${JSON.stringify(r.bad.slice(0, 3))}`);
    assert.ok(r.blockedN <= r.checked * 0.05, `scenario ${sc}: ${r.blockedN} of ${r.checked} blocked`);
  }
  assert.ok(total > 100, `only ${total} path checks with a zone`);
});

test('scenario 28: no planned path enters a drawn zone', () => {
  const r = scan(28, 150, 10);
  assert.deepEqual(r.bad, [], JSON.stringify(r.bad.slice(0, 3)));
  assert.ok(r.blockedN <= r.checked * 0.1, `${r.blockedN} of ${r.checked} blocked`);
  console.log(`scenario 28: ${r.checked} paths checked, ${r.blockedN} blocked`);
  assert.ok(r.checked > 30, `only ${r.checked} path checks with a zone`);
});
