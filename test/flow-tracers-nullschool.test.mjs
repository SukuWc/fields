// Nullschool-style flow traces (src/flow-tracers.js, src/renderer.js):
// stratified initial seeding, occupancy-grid anti-clumping respawn, the dense
// auto particle counts for the ping-pong trail FBO, step quads stamped into
// the trail target, and Dev TOML compatibility (flow_tracers, tracer_count,
// tracer_life_s, tracer_tail_s).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FlowTracers, mulberry32, tracerCountFor,
  TRACER_COUNT, TRACER_COUNT_MIN, TRACER_COUNT_MAX, TRACER_COUNT_TOUCH_MIN, TRACER_COUNT_LIMIT,
} from '../src/flow-tracers.js';
import { DEV_CONFIG_DEFAULTS, parseAndValidateDevConfig, stringifyDevConfig, devClientEffects } from '../src/dev-config.js';

// 100 x 200 m map. Wind blows to -Y at 5 m/s, slower (1 m/s) in the left quarter.
function grid() {
  const nx = 51, ny = 101, cell = 2, v = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) v.push(0, -50 + i * cell < -25 ? -1 : -5);
  return { x0: -50, y0: -100, cell, nx, ny, v };
}

// Spread of live tracers over a 16 x 32 bin grid: coefficient of variation,
// empty bins and the fullest bin.
function spread(xs, ys, n) {
  const C = 16, R = 32, cnt = new Array(C * R).fill(0);
  for (let i = 0; i < n; i++) {
    const cx = Math.min(C - 1, Math.max(0, Math.floor((xs[i] + 50) / 100 * C)));
    const cy = Math.min(R - 1, Math.max(0, Math.floor((ys[i] + 100) / 200 * R)));
    cnt[cy * C + cx]++;
  }
  const mean = n / (C * R);
  const varr = cnt.reduce((s, c) => s + (c - mean) ** 2, 0) / cnt.length;
  return { cv: Math.sqrt(varr) / mean, empty: cnt.filter((c) => c === 0).length, max: Math.max(...cnt) };
}
const poolSpread = (t) => spread(t.x, t.y, t.count);

function randomPoints(n, seed) {
  const rng = mulberry32(seed), xs = [], ys = [];
  for (let i = 0; i < n; i++) { xs.push(-50 + 100 * rng()); ys.push(-100 + 200 * rng()); }
  return spread(xs, ys, n);
}

// The old spawn: uniform random point kept with probability |v| / max|v|.
function oldSpawn(t, i) {
  const rng = t.rng, v = { x: 0, y: 0 };
  let x = 0, y = 0;
  for (let k = 0; k < 30; k++) {
    x = -50 + rng() * 100; y = -100 + rng() * 200;
    t.velocityAt(x, y, v);
    if (rng() * t.maxSpeed <= Math.hypot(v.x, v.y)) break;
  }
  t.x[i] = x; t.y[i] = y; t.age[i] = 0; t.life[i] = t.lifetime;
}

function runPool(count, seed, old) {
  const t = new FlowTracers({ count, rng: mulberry32(seed) });
  if (old) {
    t.spawn = function (i) { oldSpawn(this, i); };
    t.setGrid(grid());
    for (let i = 0; i < count; i++) { oldSpawn(t, i); t.age[i] = t.rng() * t.life[i]; }
  } else {
    t.setGrid(grid());
  }
  const init = poolSpread(t);
  const later = [];
  for (let s = 0; s < 1500; s++) {
    t.step(1 / 30);
    if (s >= 300 && s % 10 === 0) later.push(poolSpread(t));
  }
  const avg = (k) => later.reduce((s, m) => s + m[k], 0) / later.length;
  let slow = 0;
  for (let i = 0; i < count; i++) if (t.x[i] < -25) slow++;
  return { t, init, later: { cv: avg('cv'), empty: avg('empty'), max: avg('max') }, slowShare: slow / count };
}

test('auto tracer counts: dense pool for the trail FBO, ~40% on touch', () => {
  assert.equal(TRACER_COUNT, 3200);
  assert.equal(tracerCountFor(100, 200), 3200);
  assert.equal(tracerCountFor(100, 200, { touch: true }), 1280);
  // Scaled with map area and clamped.
  assert.equal(tracerCountFor(50, 100), TRACER_COUNT_MIN);
  assert.equal(tracerCountFor(400, 800), TRACER_COUNT_MAX);
  assert.equal(tracerCountFor(50, 100, { touch: true }), TRACER_COUNT_TOUCH_MIN);
  // Explicit Dev TOML tracer_count overrides auto on both device kinds.
  assert.equal(tracerCountFor(100, 200, { override: 600 }), 600);
  assert.equal(tracerCountFor(100, 200, { touch: true, override: 600 }), 600);
  assert.equal(tracerCountFor(100, 200, { override: 1e6 }), TRACER_COUNT_LIMIT);
});

for (const count of [3200, 1280]) {
  test(`stratified initial seeding spreads ${count} tracers more evenly than random`, () => {
    const t = new FlowTracers({ count, rng: mulberry32(7) });
    t.setGrid(grid());
    const s = poolSpread(t), r = randomPoints(count, 7);
    assert.ok(s.cv < r.cv * 0.7, `cv ${s.cv.toFixed(3)} vs random ${r.cv.toFixed(3)}`);
    assert.ok(s.max < r.max, `max bin ${s.max} vs random ${r.max}`);
    assert.ok(s.empty <= 2 && s.empty <= r.empty, `empty bins ${s.empty} vs random ${r.empty}`);
    // Every tracer is inside the map and ages are staggered.
    for (let i = 0; i < count; i++) {
      assert.ok(t.x[i] >= -50 && t.x[i] <= 50 && t.y[i] >= -100 && t.y[i] <= 100);
      assert.ok(t.age[i] >= 0 && t.age[i] < t.life[i]);
    }
  });

  test(`occupancy-grid respawn keeps ${count} tracers spread out over time`, () => {
    const now = runPool(count, 7, false);
    const old = runPool(count, 7, true);
    assert.ok(now.later.cv < old.later.cv * 0.7, `cv ${now.later.cv.toFixed(3)} vs old ${old.later.cv.toFixed(3)}`);
    assert.ok(now.later.empty < old.later.empty * 0.5, `empty ${now.later.empty.toFixed(1)} vs old ${old.later.empty.toFixed(1)}`);
    assert.ok(now.later.max < old.later.max, `max ${now.later.max.toFixed(1)} vs old ${old.later.max.toFixed(1)}`);
    // The slow quarter still carries tracers (not emptied by the speed tiebreak).
    assert.ok(now.slowShare > 0.12, `slow share ${now.slowShare.toFixed(3)}`);
  });
}

test('occupancy grid counts every live tracer exactly once', () => {
  const t = new FlowTracers({ count: 500, rng: mulberry32(3) });
  t.setGrid(grid());
  for (let s = 0; s < 900; s++) t.step(1 / 30);
  let sum = 0;
  for (const c of t._occ) sum += c;
  assert.equal(sum, t.count);
  // Recount from positions and compare.
  const recount = new Uint16Array(t._occ.length);
  for (let i = 0; i < t.count; i++) recount[t._occCell[i]]++;
  assert.deepEqual(Array.from(recount), Array.from(t._occ));
});

test('writeStepQuads writes one quad per moved tracer, none for freshly spawned ones', () => {
  const t = new FlowTracers({ count: 200, rng: mulberry32(5) });
  t.setGrid(grid());
  const pos = new Float32Array(200 * 12), uv = new Float32Array(200 * 8), col = new Float32Array(200 * 16);
  assert.equal(t.writeStepQuads(pos, uv, col), 0); // just seeded: nothing moved yet
  t.step(1 / 30);
  const q = t.writeStepQuads(pos, uv, col);
  let moved = 0;
  for (let i = 0; i < t.count; i++) if (t.moved[i]) moved++;
  assert.ok(q > 0 && q <= moved);
  for (let k = 0; k < q * 4; k++) {
    const a = col[k * 4 + 3];
    assert.ok(a >= 0 && a <= 1);
    assert.ok(pos[k * 3] >= -51 && pos[k * 3] <= 51);
  }
  assert.equal(uv[0], -1);
  assert.equal(uv[2], 1);
});

test('Dev TOML flow tracer keys still map to the client tracer settings', () => {
  const d = DEV_CONFIG_DEFAULTS;
  assert.equal(d.flow_tracers, true);
  assert.equal(d.tracer_count, 0);
  const fx = devClientEffects(d);
  assert.equal(fx.flowTracers, true);
  assert.equal(fx.tracerCount, null); // 0 = auto dense count
  assert.equal(fx.tracerLife, d.tracer_life_s);
  assert.equal(fx.tracerTail, d.tracer_tail_s);

  const text = stringifyDevConfig(d)
    .replace('flow_tracers = true', 'flow_tracers = false')
    .replace('tracer_count = 0', 'tracer_count = 1500')
    .replace(/^tracer_life_s = .*$/m, 'tracer_life_s = 4')
    .replace(/^tracer_tail_s = .*$/m, 'tracer_tail_s = 2.5');
  const parsed = parseAndValidateDevConfig(text);
  assert.ok(!parsed.error, parsed.error);
  const fx2 = devClientEffects(parsed.config);
  assert.equal(fx2.flowTracers, false);
  assert.equal(fx2.tracerCount, 1500);
  assert.equal(fx2.tracerLife, 4);
  assert.equal(fx2.tracerTail, 2.5);
});

test('renderer draws the tracers from the world-anchored ping-pong trail targets', () => {
  const src = readFileSync(new URL('../src/renderer.js', import.meta.url), 'utf8');
  assert.match(src, /new THREE\.WebGLRenderTarget\(/);
  assert.match(src, /type: THREE\.UnsignedByteType/);
  assert.match(src, /tracerLines\.renderOrder = ORDER_TRACERS;/);
  assert.doesNotMatch(src, /new THREE\.LineSegments\(geo, mat\)/);
});
