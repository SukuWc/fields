// Path planner (bot-path.js): zig-zag base path, tight zone wrap, the
// post-tack comparison and determinism; debug draw labels.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planPath, meetings, basePath, pathWindFrame, offWindDeg, closeHauledDir, PATH_TACK_COST_M, PATH_TACK_HYST_M, PATH_TACK_HYST0_M, PATH_CLEAR_M, PATH_SPEED_MPS, pathForScene, PATH_MAX_POINTS, PATH_ACTIVE_M } from '../src/bot-path.js';
import { snapshot, noGoZones, capsuleOutside, zoneCapsule, DANGER_ROW } from '../src/bot-rules.js';
import { headingForTwa } from '../src/course-bot.js';
import { botAimGuides } from '../src/scene-build.js';
import './dom-stub.mjs';
import { CourseBot } from '../src/course-bot.js';

const WIND = 90;                       // from +y: upwind is +y, port tack heads +x
const map = { width: 100, height: 200 };
const f = pathWindFrame(WIND);

test('base path: zig-zag at the VMG angle, first leg on her tack, ends at the aim', () => {
  const r = basePath({ x: -10, y: -40 }, { x: 0, y: 40 }, f, 1, { vmgDeg: 50 });
  assert.equal(r.upwind, true);
  assert.equal(r.pts.length, 3);
  const a1 = offWindDeg(f, r.pts[1].x - r.pts[0].x, r.pts[1].y - r.pts[0].y);
  const a2 = offWindDeg(f, r.pts[2].x - r.pts[1].x, r.pts[2].y - r.pts[1].y);
  assert.ok(Math.abs(a1 - 50) < 1e-6 && Math.abs(a2 + 50) < 1e-6, `${a1} ${a2}`);
  assert.deepEqual(r.pts[2], { x: 0, y: 40 });
  // Same length on either tack without walls (L1 + L2 = da / cos V).
  const o = basePath({ x: -10, y: -40 }, { x: 0, y: 40 }, f, -1, { vmgDeg: 50 });
  const len = (p) => p.reduce((s, q, i) => s + (i ? Math.hypot(q.x - p[i - 1].x, q.y - p[i - 1].y) : 0), 0);
  assert.ok(Math.abs(len(r.pts) - len(o.pts)) < 1e-6);
});

test('base path: a leg that would pass the side wall tacks there', () => {
  const r = planPath({ x: 0, y: -80 }, { x: 5, y: 55 }, WIND, 1, [], map, { vmgDeg: 50, wallMarginM: 9 });
  const wall = 100 / 2 - 2 - 9;
  assert.ok(r.tacks >= 2, String(r.tacks));
  for (const q of r.pts) assert.ok(Math.abs(q.x) <= wall + 1e-6, JSON.stringify(q));
});

test('reach / run: straight at the aim', () => {
  const r = planPath({ x: -30, y: 0 }, { x: 30, y: -5 }, WIND, 1, [], map);
  assert.equal(r.pts.length, 2);
  assert.equal(r.tacks, 0);
});

test('avoidance: the path wraps the zone tightly, sailable and smooth', () => {
  // Starboard boat at (12, -19) on starboard (heading up-left at 2.7 m/s).
  const v = { vx: -2.7 * Math.sin(50 * Math.PI / 180), vy: 2.7 * Math.cos(50 * Math.PI / 180) };
  const z = { kind: 'row', rule: 'Rule 10', other: 'o', x: 12, y: -19, ...v, r: 4, r2: 6 };
  const r = planPath({ x: -8, y: -19 }, { x: 5, y: 55 }, WIND, 1, [z], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.equal(r.detours, 1);
  assert.equal(r.blocked, false);
  // Clear of her where she is when the path gets there (her radius then +
  // about PATH_CLEAR_M), hugging her stern rather than the whole 8 s capsule.
  let mn = Infinity, along = 0, inside = false;
  const cap = zoneCapsule(z);
  for (let i = 1; i < r.pts.length; i++) {
    const L = Math.hypot(r.pts[i].x - r.pts[i - 1].x, r.pts[i].y - r.pts[i - 1].y);
    for (let k = 0; k <= 20; k++) {
      const p = { x: r.pts[i - 1].x + (r.pts[i].x - r.pts[i - 1].x) * k / 20, y: r.pts[i - 1].y + (r.pts[i].y - r.pts[i - 1].y) * k / 20 };
      const t = (along + L * k / 20) / PATH_SPEED_MPS;
      if (t > 16) continue;
      const rr = 4 + 2 * Math.min(t, 8) / 8;
      mn = Math.min(mn, Math.hypot(p.x - z.x - z.vx * t, p.y - z.y - z.vy * t) - rr);
      if (capsuleOutside(p, cap) < 0) inside = true;
    }
    along += L;
  }
  assert.ok(mn >= PATH_CLEAR_M - 0.15, String(mn));
  assert.ok(mn <= PATH_CLEAR_M + 1.5, String(mn));
  assert.ok(inside, 'the wrap goes through the capsule space her stern clears, not round all of it');
  // Never inside the no-go angle (any leg), heading steps small along the wrap.
  let prev = null, maxJump = 0;
  for (let i = 1; i < r.pts.length; i++) {
    const dx = r.pts[i].x - r.pts[i - 1].x, dy = r.pts[i].y - r.pts[i - 1].y;
    if (Math.hypot(dx, dy) < 1e-6) continue;
    const a = offWindDeg(f, dx, dy);
    assert.ok(Math.abs(a) >= 49, `leg ${i} at ${a}`);
    if (prev !== null && Math.sign(a) === Math.sign(prev)) maxJump = Math.max(maxJump, Math.abs(a - prev));
    if (prev !== null && Math.sign(a) !== Math.sign(prev)) break;   // tack corner
    prev = a;
  }
  assert.ok(maxJump <= 25, String(maxJump));
  // Passes astern of her: where the path crosses her track she is already
  // past (the path point is behind her position at that time).
  let along2 = 0, behind = 0, ahead = 0;
  for (let i = 1; i < r.pts.length; i++) {
    const L = Math.hypot(r.pts[i].x - r.pts[i - 1].x, r.pts[i].y - r.pts[i - 1].y);
    const t = (along2 + L) / PATH_SPEED_MPS;
    along2 += L;
    if (t > 16 || r.pts[i].x < 0 || r.pts[i].x > 24 || r.pts[i].y > 5) continue;
    const dot = (r.pts[i].x - z.x - z.vx * t) * z.vx + (r.pts[i].y - z.y - z.vy * t) * z.vy;
    if (dot < 0) behind++; else ahead++;
  }
  assert.ok(behind >= 3 && ahead === 0, `${behind} ${ahead}`);
  // Far from the zone, along the zig-zag again.
  const far = planPath({ x: -8, y: -19 }, { x: 5, y: 55 }, WIND, 1, [], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.ok(r.length - far.length < 16, `${r.length} vs ${far.length}`);
});

test('zone the path never meets in time: no wrap (the zone boat is elsewhere by then)', () => {
  const z = { kind: 'row', rule: 'Rule 10', other: 'o', x: 60, y: -10, vx: 2.2, vy: 1.5, r: 4, r2: 6 };
  const r = planPath({ x: -30, y: 0 }, { x: 5, y: 55 }, WIND, 1, [z], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.equal(r.detours, 0);
});

test('avoidance downwind: round the mark-room zone', () => {
  const room = { kind: 'room', x: 0, y: 0, vx: 0, vy: 0, r: 11, r2: 11 };
  // Start 20 m from the mark: the zone edge is ~9 m ahead, inside the 10 m activation range
  // (from y = 30 it is ~19 m ahead and ignored until she gets closer).
  const r = planPath({ x: 0, y: 20 }, { x: 0, y: -30 }, WIND, 1, [room], map);
  assert.equal(r.detours, 1);
  for (const q of r.pts) assert.ok(Math.hypot(q.x, q.y) >= 11 + PATH_CLEAR_M - 0.1, JSON.stringify(q));
});

test('tack decision: the post-tack path is shorter only past the wall / layline geometry', () => {
  // Near the right side wall on port: tacking now saves the run to the wall.
  const p = { x: 36, y: -40 }, aim = { x: 0, y: 40 };
  const cur = planPath(p, aim, WIND, 1, [], map, { vmgDeg: 50, wallMarginM: 9 });
  const tk = planPath(p, aim, WIND, -1, [], map, { vmgDeg: 50, wallMarginM: 9 });
  const tackEff = tk.eff + PATH_TACK_COST_M;
  assert.ok(tackEff < cur.eff, `${tackEff} vs ${cur.eff}`);
  // Open water, both tacks the same length: tacking costs PATH_TACK_COST_M more.
  const c2 = planPath({ x: 0, y: -40 }, aim, WIND, 1, [], map);
  const t2 = planPath({ x: 0, y: -40 }, aim, WIND, -1, [], map);
  assert.ok(t2.eff + PATH_TACK_COST_M > c2.eff);
});

test('determinism: same inputs, same path', () => {
  const v = { vx: -1.7, vy: 2.1 };
  const z = [{ kind: 'row', other: 'o', x: 12, y: -19, ...v, r: 4, r2: 6 }];
  const a = JSON.stringify(planPath({ x: -20, y: -19 }, { x: 5, y: 55 }, WIND, 1, z, map));
  const b = JSON.stringify(planPath({ x: -20, y: -19 }, { x: 5, y: 55 }, WIND, 1, z, map));
  assert.equal(a, b);
});

test('scene payload capped; labels drawn above the paths', () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ x: i, y: 0 }));
  assert.equal(pathForScene(many).length, PATH_MAX_POINTS);
  const g = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0], pth: [[0, 0], [20, 20], [0, 40]], pl: 212, ptk: [[0, 0], [-20, 20], [0, 40]], ptl: 198 }], { bot_aim_point: true });
  const labels = g.filter((q) => q.type === 'label').map((q) => q.lines[0].text);
  assert.ok(labels.includes('212 m') && labels.includes('tack: 198 m'), JSON.stringify(labels));
  const l1 = g.find((q) => q.type === 'label' && q.lines[0].text === '212 m');
  assert.ok(l1.y > 10, String(l1.y));   // above the first leg's midpoint (10, 10)
});

test('meeting circle: the straight path conflicts, the planned one clears it; the circle slides with our speed but stays on her track', () => {
  const z = { kind: 'row', other: 's2', x: 12, y: -10, vx: -2.2, vy: 0, r: 3, r2: 3 };
  // Start (-4, -15): the meeting is ~10 m along the straight path, inside the 10 m activation range
  // (from (-8, -19) it was ~13 m along and is now ignored as far).
  const p = { x: -4, y: -15 }, aim = { x: 5, y: 55 };
  const plain = planPath(p, aim, WIND, 1, [], map, { vmgDeg: 50, wallMarginM: 9 });
  const m0 = meetings(plain.pts, [z], PATH_SPEED_MPS)[0];
  assert.ok(m0 && m0.conflict, JSON.stringify(m0));
  const r = planPath(p, aim, WIND, 1, [z], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.ok(r.detours >= 1 && !r.blocked);
  const m = r.meets[0];
  assert.ok(m && !m.conflict && m.gap >= 0, JSON.stringify(m));
  assert.equal(m.y, z.y);                      // on her track line
  // Slower: a meeting further along her track, still a clear path; same side.
  const r2 = planPath(p, aim, WIND, 1, [z], map, { vmgDeg: 50, wallMarginM: 9, speed: 2.2, sides: r.sides });
  assert.ok(!r2.meets[0].conflict && r2.meets[0].y === z.y);
  assert.deepEqual(r2.sides, r.sides);
});

test('far meeting: a port/starboard ROW meeting ~10 boat lengths (40 m) along the path is drawn but ignored', () => {
  assert.ok(PATH_ACTIVE_M < 40, 'activation range ' + PATH_ACTIVE_M + ' m is inside 40 m');
  const v = { vx: -2.7 * Math.sin(50 * Math.PI / 180), vy: 2.7 * Math.cos(50 * Math.PI / 180) };   // starboard tack
  const p = { x: -30, y: -40 }, aim = { x: 0, y: 55 };
  const plain = planPath(p, aim, WIND, 1, [], map, { vmgDeg: 50, wallMarginM: 9 });
  // Point on the straight (unwrapped) path at arc length s.
  const at = (s) => {
    let a = 0;
    for (let i = 1; i < plain.pts.length; i++) {
      const A = plain.pts[i - 1], B = plain.pts[i], L = Math.hypot(B.x - A.x, B.y - A.y);
      if (a + L >= s) { const u = (s - a) / L; return { x: A.x + (B.x - A.x) * u, y: A.y + (B.y - A.y) * u }; }
      a += L;
    }
    return null;
  };
  // Starboard boat placed so that she crosses our path s metres along it.
  const crossing = (s) => { const q = at(s), t = s / PATH_SPEED_MPS; return { kind: 'row', rule: 'Rule 10', other: 'o', x: q.x - v.vx * t, y: q.y - v.vy * t, ...v, r: 3, r2: 3 }; };
  const far = planPath(p, aim, WIND, 1, [crossing(40)], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.equal(far.detours, 0, 'no wrap around a meeting ~40 m along the path');
  assert.equal(far.maxDanger, 0, 'a far meeting adds no danger');
  assert.equal(far.meets.length, 1);
  assert.ok(Math.abs(far.meets[0].d - 40) < 3, 'meeting ~40 m along the path: ' + far.meets[0].d);
  assert.equal(far.meets[0].far, true, 'the far meeting is marked far (drawn, ignored)');
  assert.equal(far.meets[0].conflict, false);
  // Nearer, inside the activation range (< 10 m along the path): still wrapped.
  const near = planPath(p, aim, WIND, 1, [crossing(8)], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.equal(near.detours, 1, 'a meeting inside the activation range is still wrapped');
  assert.equal(near.meets[0].far, false);
});

test('tack cost: 10 m per tack, effective length = sailed length + tacks x 10', () => {
  assert.equal(PATH_TACK_COST_M, 10);
  const aim = { x: 0, y: 40 };
  // Reach: no tacks.
  const reach = planPath({ x: 0, y: 0 }, { x: 60, y: 0 }, WIND, 1, [], map);
  assert.equal(reach.tacks, 0);
  assert.ok(Math.abs(reach.eff - reach.length) < 1e-9);
  // Open-water beat: one tack.
  const one = planPath({ x: 0, y: -40 }, aim, WIND, 1, [], { width: 400, height: 400 });
  assert.equal(one.tacks, 1);
  assert.ok(Math.abs(one.eff - (one.length + 10)) < 1e-9, `${one.eff} vs ${one.length}`);
  // Near the right side wall on port: the wall forces an extra tack.
  const two = planPath({ x: 36, y: -40 }, aim, WIND, 1, [], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.ok(two.tacks >= 2, `tacks ${two.tacks}`);
  assert.ok(Math.abs(two.eff - (two.length + two.tacks * 10)) < 1e-9);
});

test('post-tack path counts the tack now (+1 tack, +10 m); solo beat needs a 5 m gain to tack', () => {
  const b = { boatId: 'b1', autopilot_heading_target: 0, twa: 50, x: 0, y: -40 };
  const sim = { players: [b], map: { width: 100, height: 200, wind_direction: WIND } };
  const bot = new CourseBot(b, { sim });
  bot.strategicAim = { x: 0, y: 40 };
  bot.zones = [];
  bot.planPaths(sim, b, { x: 0, y: -40, vx: 0, vy: 2.5 }, 1, WIND, []);
  assert.ok(bot.path && bot.pathTack);
  const raw = planPath({ x: 0, y: -40 }, { x: 0, y: 40 }, WIND, -1, [], sim.map, { vmgDeg: 50, wallMarginM: 9, speed: bot.pathSpeed });
  assert.equal(bot.pathTack.tacks, raw.tacks + 1);
  assert.ok(Math.abs(bot.pathTack.eff - (bot.pathTack.length + bot.pathTack.tacks * 10)) < 1e-9);
  // Open water, dead upwind aim: same sailed length, the tack now costs one tack more.
  assert.ok(Math.abs(bot.pathTack.length - bot.path.length) < 1e-6);
  assert.equal(bot.pathTack.tacks, bot.path.tacks + 1);
  assert.ok(Math.abs((bot.pathTack.eff - bot.path.eff) - 10) < 1e-6);
  assert.equal(bot.path.detours, 0);
  assert.equal(bot.pathHyst, PATH_TACK_HYST0_M);
  assert.equal(PATH_TACK_HYST0_M, 5);
  assert.equal(PATH_TACK_HYST_M, 8);
  // The shorter-path rule: tack only if shorter by more than the hysteresis.
  const flips = (tackEff, curEff, hyst) => tackEff < curEff - hyst;
  assert.equal(flips(200, 203, bot.pathHyst), false);   // 3 m gain: stay
  assert.equal(flips(200, 200.5, bot.pathHyst), false); // tiny wiggle: stay
  assert.equal(flips(200, 206, bot.pathHyst), true);    // 6 m gain: tack
});

test('overlay label: sailed length plus tacks x 10 m', () => {
  const base = { id: 'a', x: 0, y: 0, aim: [10, 0], pth: [[0, 0], [20, 20], [0, 40]], ptk: [[0, 0], [-20, 20], [0, 40]] };
  // (Leaving out the aim's point / line badge, id botak<i>.)
  const labels = (extra) => botAimGuides([{ ...base, ...extra }], { bot_aim_point: true }).filter((q) => q.type === 'label' && !String(q.lines[0].id).startsWith('botak')).map((q) => q.lines[0].text);
  assert.deepEqual(labels({ pl: 200, plr: 200, pt: 0 }), ['200m']);
  assert.deepEqual(labels({ pl: 210, plr: 200, pt: 1 }), ['200m + 1*10m']);
  assert.deepEqual(labels({ pl: 220, plr: 200, pt: 2 }), ['200m + 2*10m']);
  assert.deepEqual(labels({ pl: 220, plr: 200, pt: 2, ptl: 210, ptlr: 200, ptt: 1 }), ['200m + 2*10m', 'tack: 200m + 1*10m']);
  assert.deepEqual(labels({ pl: 200, plr: 200, pt: 0, ptl: 210, ptlr: 200, ptt: 1 }), ['200m', 'tack: 200m + 1*10m']);
});

// Rule 11 / 12: the planner avoids the stationary D2 circle at the
// right-of-way boat's position now; no collision-prediction meeting circle.
function pboat(id, x, y, twa, speed = 2) {
  const h = headingForTwa(twa, WIND);
  const fx = Math.sin(h), fy = -Math.cos(h);
  const rx = fy, ry = -fx;
  const pts = [[2, 0], [0.6, 0.7], [-2, 0.7], [-2, -0.7], [0.6, -0.7]].map(([a, b]) => ({ x: x + fx * a + rx * b, y: y + fy * a + ry * b }));
  return snapshot({ boatId: id, x, y, hull_angle: h, twa, vx: fx * speed, vy: fy * speed, _ruleHull: pts, tacking: false });
}
function minDistTo(pts, c) {
  let mn = Infinity;
  for (let i = 1; i < pts.length; i++) for (let k = 0; k <= 40; k++) {
    const x = pts[i - 1].x + (pts[i].x - pts[i - 1].x) * k / 40, y = pts[i - 1].y + (pts[i].y - pts[i - 1].y) * k / 40;
    mn = Math.min(mn, Math.hypot(x - c.x, y - c.y));
  }
  return mn;
}

test('Rule 11: planPath wraps the stationary D2 circle at the leeward boat, no meeting circle', () => {
  const lee = pboat('l', 0, 0, -50, 2);
  const win = pboat('w', 2.4, 4.4, -45, 2.4);
  const zones = noGoZones(win, [lee], WIND);
  assert.equal(zones[0].rule, 'Rule 11');
  const plain = planPath({ x: win.x, y: win.y }, { x: -6, y: -12 }, WIND, -1, [], map);
  assert.ok(minDistTo(plain.pts, lee) < 3 + PATH_CLEAR_M, 'without the zone the path crosses her circle');
  const r = planPath({ x: win.x, y: win.y }, { x: -6, y: -12 }, WIND, -1, zones, map);
  assert.equal(r.detours, 1);
  assert.equal(r.blocked, false);
  assert.ok(minDistTo(r.pts, lee) >= 3 + PATH_CLEAR_M - 0.05, 'stays outside the 3 m circle + clearance: ' + minDistTo(r.pts, lee));
  assert.deepEqual(r.meets, [], 'no meeting circle computed');
  assert.deepEqual(meetings(r.pts, zones), []);
  assert.deepEqual(meetings(plain.pts, zones), [], 'no meeting circle even on a path through her');
});

test('Rule 12: planPath wraps the stationary D2 circle at the boat ahead, no meeting circle', () => {
  const ahead = pboat('a', 0, 0, -50, 1);
  const h = headingForTwa(-50, WIND);
  const astern = pboat('b', -Math.sin(h) * 7, Math.cos(h) * 7, -50, 2.5);
  const zones = noGoZones(astern, [ahead], WIND);
  assert.equal(zones[0].rule, 'Rule 12');
  const r = planPath({ x: astern.x, y: astern.y }, { x: 0, y: 60 }, WIND, -1, zones, map);
  assert.equal(r.detours, 1);
  assert.equal(r.blocked, false);
  assert.ok(minDistTo(r.pts, ahead) >= 3 + PATH_CLEAR_M - 0.05, 'stays outside the 3 m circle + clearance: ' + minDistTo(r.pts, ahead));
  assert.deepEqual(r.meets, []);
});

test('Rule 12: a stationary circle beyond the 10 m activation range is ignored', () => {
  const ahead = pboat('a', 0, 0, -50, 1);
  const h = headingForTwa(-50, WIND);
  const astern = pboat('b', -Math.sin(h) * 14, Math.cos(h) * 14, -50, 2.5);
  const zones = noGoZones(astern, [ahead], WIND);
  assert.equal(zones[0].rule, 'Rule 12');
  const r = planPath({ x: astern.x, y: astern.y }, { x: astern.x + Math.sin(h) * 80, y: astern.y - Math.cos(h) * 80 }, WIND, -1, zones, map);
  assert.equal(r.detours, 0);
  assert.deepEqual(r.meets, []);
});

test('Rule 10: planPath still computes the D2 meeting circle ahead of the starboard boat', () => {
  const port = pboat('p', -8, -19, 50);
  const stbd = pboat('s', 12, -19, -50, 2.7);
  const zones = noGoZones(port, [stbd], WIND);
  assert.equal(zones[0].rule, 'Rule 10');
  assert.equal(zones[0].danger, 1);
  const r = planPath({ x: port.x, y: port.y }, { x: 5, y: 55 }, WIND, 1, zones, map);
  assert.equal(r.meets.length, 1);
  assert.equal(r.meets[0].danger, DANGER_ROW);
  // The meeting circle is where she will be, ahead of her position now.
  assert.ok(Math.hypot(r.meets[0].x - stbd.x, r.meets[0].y - stbd.y) > 1, JSON.stringify(r.meets[0]));
});

// Replay europe-1-my4gbez1-1: after the start Bot 1 beat up the right side of
// the 100 x 200 m map (virtual room boundary x = ±40, danger-zone edge
// ±36). The zig-zag put its boundary turning points exactly on ±36, and
// floating-point rounding sometimes landed them a few ulps outside, so
// pathDanger read a phantom boundary hit (danger 4) and the bot tacked back
// and forth ("lower danger") along the right boundary. Boundary turning
// points now sit PATH_BOUNDARY_TURN_M inside the edge.
test('boundary turning points stay inside the boundary danger zone (replay europe-1-my4gbez1-1)', async () => {
  const { PATH_BOUNDARY_TURN_M, pathDanger } = await import('../src/bot-path.js');
  const boundary = { x: 40, yMin: -90, yMax: 90 };
  const zones = [
    { kind: 'boundary', danger: 4, x: 40, halfW: 36, yMin: -90, yMax: 90 },
    { kind: 'wall', danger: 4, halfW: 46, halfH: 96 },
  ];
  const edge = boundary.x - 4;   // 36
  // [x, y, wind math deg, aim x, aim y] recorded from the replay, +20..+52 s.
  const fixtures = [
    [21.97419172303007, -64.0706543225419, 88.43264158435689, 5, 65],
    [28.647431626322366, -59.625887550931786, 86.36965251140252, 5, 65],
    [30.8164059106877, -53.21775140167933, 85.46089895728483, 5, 65],
    [31.904321788865865, -36.43631643652152, 85.1529961318748, 5, 65],
    [30.814814993898697, -35.412426584578704, 87.23343752105522, 5, 65],
    [30.74429109095842, -28.50266163893041, 86.84748377383085, 5, 65],
  ];
  let bouncedLeft = 0, bouncedRight = 0;
  for (const [x, y, wind, ax, ay] of fixtures) {
    for (const s of [1, -1]) {
      const P = planPath({ x, y }, { x: ax, y: ay }, wind, s, zones, map, { vmgDeg: 50, wallMarginM: 9, boundary });
      const turns = P.pts.slice(1, -1);
      for (const q of turns) {
        assert.ok(Math.abs(q.x) < edge, `turning point inside ±36: ${JSON.stringify(q)} (s=${s}, from ${x},${y})`);
        assert.ok(Math.abs(q.x) <= edge - PATH_BOUNDARY_TURN_M + 1e-9, `turning point at least ${PATH_BOUNDARY_TURN_M} m inside ±36: ${JSON.stringify(q)}`);
        if (q.x < -(edge - PATH_BOUNDARY_TURN_M) + 1e-6) bouncedLeft++;
        if (q.x > edge - PATH_BOUNDARY_TURN_M - 1e-6) bouncedRight++;
      }
      assert.equal(P.maxDanger, 0, `maxDanger 0 on tack ${s} from ${x},${y}: ${JSON.stringify(P.pts)}`);
    }
  }
  assert.ok(bouncedLeft > 0 && bouncedRight > 0, `paths bounce off both boundaries (left ${bouncedLeft}, right ${bouncedRight})`);

  // pathDanger itself is not weakened: a leg that really enters |x| > 36 is danger 4.
  const real = pathDanger([{ x: 30, y: -30 }, { x: 36.5, y: -25 }, { x: 30, y: -20 }], zones);
  assert.equal(real.maxDanger, 4);
});
