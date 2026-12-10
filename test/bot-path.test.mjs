// Path planner (bot-path.js): zig-zag base path, tight zone wrap, the
// post-tack comparison and determinism; debug draw labels.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planPath, basePath, pathWindFrame, offWindDeg, closeHauledDir, PATH_TACK_COST_M, PATH_CLEAR_M, pathForScene, PATH_MAX_POINTS } from '../src/bot-path.js';
import { capsuleOutside, zoneCapsule } from '../src/bot-rules.js';
import { botAimGuides } from '../src/scene-build.js';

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

test('avoidance: the path wraps the drawn zone tightly round its stern end, sailable and smooth', () => {
  // Starboard boat at (12, -19) on starboard (heading up-left at 2.7 m/s).
  const v = { vx: -2.7 * Math.sin(50 * Math.PI / 180), vy: 2.7 * Math.cos(50 * Math.PI / 180) };
  const z = { kind: 'row', rule: 'Rule 10', other: 'o', x: 12, y: -19, ...v, r: 4, r2: 6 };
  const r = planPath({ x: -8, y: -19 }, { x: 5, y: 55 }, WIND, 1, [z], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.ok(r.detours >= 1);
  assert.equal(r.blocked, false);
  const cap = zoneCapsule(z);
  // Never inside the zone as drawn (the capsule), and hugging it: about
  // PATH_CLEAR_M at the closest, not metres more.
  let mn = Infinity;
  for (let i = 1; i < r.pts.length; i++) for (let k = 0; k <= 40; k++) {
    const p = { x: r.pts[i - 1].x + (r.pts[i].x - r.pts[i - 1].x) * k / 40, y: r.pts[i - 1].y + (r.pts[i].y - r.pts[i - 1].y) * k / 40 };
    mn = Math.min(mn, capsuleOutside(p, cap));
  }
  assert.ok(mn >= PATH_CLEAR_M - 0.15, String(mn));
  assert.ok(mn <= PATH_CLEAR_M + 0.4, String(mn));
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
  // Round the stern end: the path goes below her position now (y < -19) at
  // the capsule's x range, then continues up on the same tack.
  const below = r.pts.filter((q) => q.x > 4 && q.x < 14 && q.y < 0);
  assert.ok(below.length && below.every((q) => q.y < -19 - 0.4), JSON.stringify(below));
  assert.ok(r.pts.length > 3);
});

test('a zone far from the path: no wrap', () => {
  const z = { kind: 'row', rule: 'Rule 10', other: 'o', x: 60, y: -10, vx: 2.2, vy: 1.5, r: 4, r2: 6 };
  const r = planPath({ x: -30, y: 0 }, { x: 5, y: 55 }, WIND, 1, [z], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.equal(r.detours, 0);
});

test('a start within the clearance of a zone (outside it) does not count as inside', () => {
  const z = { kind: 'row', rule: 'Rule 10', other: 'o', x: 0, y: 0, vx: 0, vy: 0, r: 4, r2: 4 };
  const r = planPath({ x: 4.3, y: 0 }, { x: 5, y: 55 }, WIND, 1, [z], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.equal(r.blocked, false);
});

test('avoidance downwind: round the mark-room zone', () => {
  const room = { kind: 'room', x: 0, y: 0, vx: 0, vy: 0, r: 11, r2: 11 };
  const r = planPath({ x: 0, y: 30 }, { x: 0, y: -30 }, WIND, 1, [room], map);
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
  const g = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0], pth: [[0, 0], [20, 20], [0, 40]], pl: 212, ptk: [[0, 0], [-20, 20], [0, 40]], ptl: 198 }], {});
  const labels = g.filter((q) => q.type === 'label').map((q) => q.lines[0].text);
  assert.ok(labels.includes('212 m') && labels.includes('tack: 198 m'), JSON.stringify(labels));
  const l1 = g.find((q) => q.type === 'label' && q.lines[0].text === '212 m');
  assert.ok(l1.y > 10, String(l1.y));   // above the first leg's midpoint (10, 10)
});
