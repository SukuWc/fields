// Wind-field flow tracers (client side, no DOM, no three.js).
//
// Local / worker hosts sample the active wind (dev mode: the uniform
// ConstantWind; full fluid: the lattice velocity) on a coarse grid,
// sampleFlowGrid(), and put it on the frame (frame.flow) every
// FLOW_GRID_EVERY ticks while "Flow tracers" (view.show_fields) is on.
// Remote clients instead advect from the vector field keyframe
// (src/vector-field.js), passed to FlowTracers.setGrid as a kind:'vec'
// message. The client keeps a fixed pool of tracers (FlowTracers) and
// draws each one with a tail along its own past path, one LineSegments
// buffer for all of them (renderer.js). Live segments are packed densely; the renderer draws only
// that many via setDrawRange (no alpha-0 padding submitted).
//
// Tracers spawn at random points on the map, accepted with probability
// |v| / max|v| (rejection sampling), so spawn density is proportional to the
// local wind speed: the fast flow around and between boats fills in and the
// slow wind shadows thin out. Each lives TRACER_LIFETIME_S with a fade in and
// out (TRACER_FADE), is advected every frame with the bilinearly
// interpolated grid velocity (midpoint step), and is respawned when it dies
// or leaves the map. Initial ages are staggered so they don't blink together.
//
// Tail: every tracer keeps a ring buffer of TRACER_TAIL_POINTS past
// positions, one stored every tail / TRACER_TAIL_POINTS seconds. The tail is
// a uniform Catmull-Rom curve through head → newest → … → oldest point,
// TRACER_TAIL_SUBDIV segments per interval, fading towards the end. A
// respawn clears the buffer, so no tail jumps across the map.

import { FIELD_TO_MPS } from './wind.js';
import { sampleVectorField, vectorFieldBounds, speedFromByte, VECTOR_BARRIER } from './vector-field.js';

// Lattice velocity (Boltzmann.get_field_velocity, wind.js vx/vy) → m/s.
// Re-exported from wind.js so existing `flow-tracers.js` imports keep working.
export { FIELD_TO_MPS };
// Grid: at most FLOW_GRID_MAX_X × 2·FLOW_GRID_MAX_X nodes (2:1 maps), at
// least 1 m apart. 50×100 → 1 m, 100×200 → 1.35 m, 200×400 → 2.7 m (finer
// than the 4 m fast-wind root cell; refined cells near boats are finer still).
export const FLOW_GRID_MAX_X = 75;
// Host sends the grid every Nth presented tick (30 Hz ticks → 10 Hz).
export const FLOW_GRID_EVERY = 3;
// Default pool is a fixed TRACER_DEFAULT_COUNT on every device and map.
// Automatic pool (tracer_count = 0): size on the 100 × 200 map; scaled with map area (clamped). On
// coarse-pointer (touch) devices the auto count is /5 (never below
// TRACER_COUNT_TOUCH_MIN) and tails use the lite quality below — Firefox
// mobile WebGL was dropping ~30→8 FPS at the old 125×20-segment defaults
// from per-frame DynamicDraw uploads of transparent LineSegments (including
// alpha-0 padding). UI / URL: Tracers (?tracers=N, empty = this auto count),
// Life (?tracerLife=s), Tail (?tracerTail=s).
export const TRACER_DEFAULT_COUNT = 250;
export const TRACER_COUNT = 2200;
export const TRACER_COUNT_MIN = 1000;
export const TRACER_COUNT_MAX = 3600;
export const TRACER_COUNT_TOUCH_MIN = 800;
export const TRACER_COUNT_LIMIT = 20000;
export const TRACER_LIFETIME_S = 8;
// Fraction of the lifetime spent fading in (and again fading out).
export const TRACER_FADE = 0.25;
// Tail length in seconds of the tracer's own past path.
export const TRACER_TAIL_S = 3;
export const TRACER_TAIL_MAX_S = 10;
// Stored past positions per tracer, and Catmull-Rom segments per interval.
// "lite" (touch): fewer history points, polyline (subdiv 1) — ~4× less
// geometry per tracer; desktop keeps the smooth Catmull-Rom.
export const TRACER_TAIL_POINTS = 18;
export const TRACER_TAIL_SUBDIV = 2;
export const TRACER_TAIL_POINTS_LITE = 12;
export const TRACER_TAIL_SUBDIV_LITE = 2;
// LineSegments segments per tracer at full quality (buffer sizing / checks).
export const TRACER_SEGMENTS = TRACER_TAIL_POINTS * TRACER_TAIL_SUBDIV;
export const TRACER_SEGMENTS_LITE = TRACER_TAIL_POINTS_LITE * TRACER_TAIL_SUBDIV_LITE;
export const TRACER_QUALITY = {
  full: { points: TRACER_TAIL_POINTS, subdiv: TRACER_TAIL_SUBDIV },
  lite: { points: TRACER_TAIL_POINTS_LITE, subdiv: TRACER_TAIL_SUBDIV_LITE },
};
// Spawn tries before a point is taken anyway (all-calm field).
export const TRACER_SPAWN_TRIES = 30;

export function tracerCountFor(mapW, mapH, { touch = false, override } = {}) {
  if (Number.isFinite(override) && override > 0) return Math.min(TRACER_COUNT_LIMIT, Math.round(override));
  let n = Math.round(TRACER_COUNT * (mapW * mapH) / (100 * 200));
  n = Math.max(TRACER_COUNT_MIN, Math.min(TRACER_COUNT_MAX, n));
  // Touch: ~40% of desktop pool keeps 60 FPS on Firefox mobile with the
  // ping-pong trail FBO (1 step quad per particle instead of 20-seg lines).
  return touch ? Math.max(TRACER_COUNT_TOUCH_MIN, Math.round(n * 0.42)) : n;
}

const k2_ = (k, n) => (k + 2 < n ? k + 2 : n - 1);

export function tracerSegmentsFor(quality = 'full') {
  const q = TRACER_QUALITY[quality] || TRACER_QUALITY.full;
  return q.points * q.subdiv;
}

// Host side. map: Map (map.js). Returns plain data (survives postMessage and
// JSON): { x0, y0, cell, nx, ny, v: [vx, vy, ...] in m/s, row-major from
// (x0, y0) }.
export function sampleFlowGrid(map, maxX = FLOW_GRID_MAX_X) {
  const w = map.width, h = map.height;
  const cell = Math.max(1, w / (maxX - 1), h / (2 * maxX - 1));
  const nx = Math.floor(w / cell) + 1, ny = Math.floor(h / cell) + 1;
  const x0 = -w / 2, y0 = -h / 2;
  const v = new Array(nx * ny * 2);
  const fluid = !map.devMode && map.bm;
  // Fast-wind grids run a lower lattice U (wind.js FluidWind): velScale.
  const vs = fluid && Number.isFinite(map.bm.velScale) ? map.bm.velScale : 1;
  if (fluid && map.bm._lat && typeof map.bm.sampleFieldVelocities === 'function') {
    const count = nx * ny;
    const coords = new Float64Array(count * 2);
    let c = 0;
    for (let j = 0; j < ny; j++) {
      const y = y0 + j * cell;
      for (let i = 0; i < nx; i++) {
        coords[c++] = x0 + i * cell;
        coords[c++] = y;
      }
    }
    const sampled = map.bm.sampleFieldVelocities(coords, null, count);
    const scale = FIELD_TO_MPS * vs;
    for (let idx = 0; idx < count * 2; idx++) {
      const val = sampled[idx] * scale;
      v[idx] = Number.isFinite(val) ? Math.round(val * 1000) / 1000 : 0;
    }
  } else {
    let k = 0;
    for (let j = 0; j < ny; j++) {
      const y = y0 + j * cell;
      for (let i = 0; i < nx; i++) {
        const x = x0 + i * cell;
        let vx, vy;
        if (fluid) { const f = map.bm.get_field_velocity(x, y); vx = f.x; vy = f.y; }
        else { const f = map.get_wind(x, y); vx = f.vx; vy = f.vy; }
        vx *= FIELD_TO_MPS * (fluid ? vs : 1); vy *= FIELD_TO_MPS * (fluid ? vs : 1);
        v[k++] = Number.isFinite(vx) ? Math.round(vx * 1000) / 1000 : 0;
        v[k++] = Number.isFinite(vy) ? Math.round(vy * 1000) / 1000 : 0;
      }
    }
  }
  return { x0, y0, cell, nx, ny, v };
}

// Small seeded PRNG (mulberry32), so checks are reproducible.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class FlowTracers {
  constructor({ count = TRACER_DEFAULT_COUNT, lifetime = TRACER_LIFETIME_S, tail = TRACER_TAIL_S, fade = TRACER_FADE, quality = 'full', rng = Math.random } = {}) {
    this.lifetime = lifetime;
    this.fade = fade;
    this.rng = rng;
    this.grid = null;
    this.maxSpeed = 0;
    this.minSpeed = 0;
    this.spawned = 0; // total spawns (checks)
    this.quality = 'full';
    this.H = TRACER_TAIL_POINTS;
    this.subdiv = TRACER_TAIL_SUBDIV;
    this.segments = TRACER_SEGMENTS;
    this.setQuality(quality);
    this.setTail(tail);
    this._alloc(count);
  }

  // 'full' = desktop Catmull-Rom; 'lite' = touch polyline, fewer points.
  // Returns true when the history / segment layout changed (caller rebuilds the GPU buffer).
  setQuality(quality) {
    const q = TRACER_QUALITY[quality] || TRACER_QUALITY.full;
    const name = TRACER_QUALITY[quality] ? quality : 'full';
    if (this.H === q.points && this.subdiv === q.subdiv && this.quality === name) return false;
    this.quality = name;
    this.H = q.points;
    this.subdiv = q.subdiv;
    this.segments = q.points * q.subdiv;
    this.setTail(this.tail ?? TRACER_TAIL_S);
    if (this.x) {
      this._alloc(this.count);
      if (this.grid) this._fill();
    }
    return true;
  }

  _alloc(count) {
    this.count = count;
    this.x = new Float32Array(count);
    this.y = new Float32Array(count);
    this.px = new Float32Array(count);
    this.py = new Float32Array(count);
    this.moved = new Uint8Array(count);
    this.speed = new Float32Array(count);
    this.age = new Float32Array(count);
    this.life = new Float32Array(count);
    this._occCell = new Int32Array(count).fill(-1);
    // History ring buffer: hx/hy[i * H + k], hHead[i] = slot of the newest,
    // hLen[i] = stored points, hAcc[i] = time since the last store.
    this.hx = new Float32Array(count * this.H);
    this.hy = new Float32Array(count * this.H);
    this.hHead = new Uint16Array(count);
    this.hLen = new Uint16Array(count);
    this.hAcc = new Float32Array(count);
  }

  // Live settings (UI inputs). Count reallocates and refills the pool.
  setCount(n) {
    n = Math.max(1, Math.min(TRACER_COUNT_LIMIT, Math.round(n)));
    if (n === this.count) return false;
    this._alloc(n);
    if (this.grid) this._fill();
    return true;
  }
  setLifetime(s) {
    if (!(s > 0)) return;
    this.lifetime = s;
    for (let i = 0; i < this.count; i++) this.life[i] = s;
  }
  setTail(s) {
    this.tail = Math.max(0, Math.min(TRACER_TAIL_MAX_S, s));
    this.histDt = this.tail / this.H;
  }

  _gridBounds() {
    const g = this.grid;
    if (g.kind === 'vec') {
      const b = vectorFieldBounds(g);
      return { x0: b.x0, y0: b.y0, W: b.x1 - b.x0, H: b.y1 - b.y0 };
    }
    return { x0: g.x0, y0: g.y0, W: (g.nx - 1) * g.cell, H: (g.ny - 1) * g.cell };
  }

  _initOccupancy(W, H) {
    const aspect = W > 0 && H > 0 ? W / H : 0.5;
    // Coarse occupancy grid (~16x32 on a 1:2 map, ~512 cells total) for O(1) anti-clumping.
    const targetCells = 512;
    const cols = Math.max(8, Math.min(48, Math.round(Math.sqrt(targetCells * aspect))));
    const rows = Math.max(8, Math.min(64, Math.round(targetCells / cols)));
    this._occCols = cols;
    this._occRows = rows;
    this._occ = new Uint16Array(cols * rows);
    this._occCell.fill(-1);
  }

  _cellIndex(x, y, x0, y0, W, H) {
    const cx = Math.max(0, Math.min(this._occCols - 1, Math.floor(((x - x0) / W) * this._occCols)));
    const cy = Math.max(0, Math.min(this._occRows - 1, Math.floor(((y - y0) / H) * this._occRows)));
    return cy * this._occCols + cx;
  }

  _setOcc(i, newCell) {
    const oldCell = this._occCell[i];
    if (oldCell === newCell) return;
    if (oldCell >= 0 && this._occ[oldCell] > 0) this._occ[oldCell]--;
    if (newCell >= 0) this._occ[newCell]++;
    this._occCell[i] = newCell;
  }

  // Stratified jittered-grid initial seeding so particles start evenly distributed
  // across the entire course with zero clumping.
  _fill() {
    const { x0, y0, W, H } = this._gridBounds();
    this._initOccupancy(W, H);
    const n = this.count;
    const rng = this.rng;
    const aspect = W > 0 && H > 0 ? W / H : 0.5;
    const cols = Math.max(1, Math.round(Math.sqrt(n * aspect)));
    const rows = Math.max(1, Math.ceil(n / cols));
    const total = cols * rows;
    // Shuffle cell order (Fisher-Yates) so ages and cells aren't correlated.
    const order = new Int32Array(total);
    for (let k = 0; k < total; k++) order[k] = k;
    for (let k = total - 1; k > 0; k--) {
      const j = Math.floor(rng() * (k + 1));
      const tmp = order[k]; order[k] = order[j]; order[j] = tmp;
    }
    const cw = W / cols, ch = H / rows;
    for (let i = 0; i < n; i++) {
      const cell = order[i];
      const cx = cell % cols;
      const cy = (cell / cols) | 0;
      const x = x0 + (cx + 0.15 + 0.7 * rng()) * cw;
      const y = y0 + (cy + 0.15 + 0.7 * rng()) * ch;
      this.x[i] = x; this.y[i] = y;
      this.px[i] = x; this.py[i] = y;
      this.moved[i] = 0;
      this.speed[i] = 0;
      this.life[i] = this.lifetime;
      this.age[i] = rng() * this.life[i];
      this.hLen[i] = 0;
      this.hAcc[i] = 0;
      this.spawned++;
      if (W > 0 && H > 0) this._setOcc(i, this._cellIndex(x, y, x0, y0, W, H));
    }
  }

  setGrid(g) {
    const vec = g && g.kind === 'vec' && Array.isArray(g.grids) && g.grids.length;
    const uni = g && g.v && g.nx > 1 && g.ny > 1;
    if (!vec && !uni) return;
    const first = !this.grid;
    this.grid = g;
    let m = 0, lo = Infinity;
    if (vec) {
      const vmax = g.vmax;
      for (const gr of g.grids) {
        for (let k = 0; k < gr.speed.length; k++) {
          const b = gr.speed[k];
          if (b >= VECTOR_BARRIER) continue;
          const sp = speedFromByte(b, vmax);
          if (sp > m) m = sp;
          if (sp < lo) lo = sp;
        }
      }
    } else {
      for (let k = 0; k < g.v.length; k += 2) {
        const sp = Math.hypot(g.v[k], g.v[k + 1]);
        if (sp > m) m = sp;
        if (sp < lo) lo = sp;
      }
    }
    this.maxSpeed = m;
    this.minSpeed = Number.isFinite(lo) ? lo : 0;
    if (first) this._fill();
  }

  // Spawn every tracer again (staggered ages, empty tails). Visual only:
  // used after a replay seek so tails do not jump across the field.
  reseed() {
    if (this.grid) this._fill();
  }

  // Bilinear velocity at (x, y), clamped to the grid; out.x / out.y in m/s.
  velocityAt(x, y, out = { x: 0, y: 0 }) {
    const g = this.grid;
    if (!g) { out.x = 0; out.y = 0; return out; }
    if (g.kind === 'vec') return sampleVectorField(g, x, y, out);
    let fx = (x - g.x0) / g.cell, fy = (y - g.y0) / g.cell;
    fx = Math.max(0, Math.min(g.nx - 1.000001, fx));
    fy = Math.max(0, Math.min(g.ny - 1.000001, fy));
    const i = Math.floor(fx), j = Math.floor(fy);
    const tx = fx - i, ty = fy - j;
    const v = g.v, nx = g.nx;
    const a = (j * nx + i) * 2, b = a + 2, c = a + nx * 2, d = c + 2;
    const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
    out.x = v[a] * w00 + v[b] * w10 + v[c] * w01 + v[d] * w11;
    out.y = v[a + 1] * w00 + v[b + 1] * w10 + v[c + 1] * w01 + v[d + 1] * w11;
    return out;
  }

  inside(x, y) {
    const g = this.grid;
    if (g.kind === 'vec') {
      const b = vectorFieldBounds(g);
      return x >= b.x0 && y >= b.y0 && x <= b.x1 && y <= b.y1;
    }
    return x >= g.x0 && y >= g.y0 && x <= g.x0 + (g.nx - 1) * g.cell && y <= g.y0 + (g.ny - 1) * g.cell;
  }

  // Anti-clumping respawn: sample K candidates from the coarse occupancy grid
  // and pick the least-occupied cell (with a gentle wind-speed tiebreaker so
  // fast flow stays rich while slow wind shadows remain evenly populated).
  spawn(i) {
    const rng = this.rng, v = this._v || (this._v = { x: 0, y: 0 });
    const { x0, y0, W, H } = this._gridBounds();
    if (!this._occ) this._initOccupancy(W, H);
    const cols = this._occCols, rows = this._occRows;
    const cw = W / cols, ch = H / rows;
    const invMax = this.maxSpeed > 1e-6 ? 1 / this.maxSpeed : 0;

    let bestX = x0 + rng() * W, bestY = y0 + rng() * H;
    let bestCell = W > 0 && H > 0 ? this._cellIndex(bestX, bestY, x0, y0, W, H) : -1;
    let bestScore = Infinity;
    const K = 12;
    for (let k = 0; k < K; k++) {
      const cx = Math.floor(rng() * cols);
      const cy = Math.floor(rng() * rows);
      const cell = cy * cols + cx;
      const occ = this._occ[cell];
      const tx = x0 + (cx + 0.1 + 0.8 * rng()) * cw;
      const ty = y0 + (cy + 0.1 + 0.8 * rng()) * ch;
      let speedBonus = 0;
      if (invMax > 0) {
        this.velocityAt(tx, ty, v);
        speedBonus = 0.4 * Math.min(1, Math.hypot(v.x, v.y) * invMax);
      }
      const score = occ - speedBonus;
      if (score < bestScore) {
        bestScore = score;
        bestX = tx; bestY = ty; bestCell = cell;
      }
    }
    this.x[i] = bestX; this.y[i] = bestY;
    this.px[i] = bestX; this.py[i] = bestY;
    this.moved[i] = 0;
    this.speed[i] = 0;
    this.age[i] = 0;
    this.life[i] = this.lifetime;
    this.hLen[i] = 0;
    this.hAcc[i] = 0;
    this.spawned++;
    if (bestCell >= 0) this._setOcc(i, bestCell);
  }

  // k-th stored point back from the newest (0 = newest).
  histPoint(i, k, out) {
    const H = this.H;
    const slot = (this.hHead[i] - k + H * 2) % H;
    out.x = this.hx[i * H + slot]; out.y = this.hy[i * H + slot];
    return out;
  }

  _store(i) {
    const H = this.H;
    const slot = this.hLen[i] === 0 ? 0 : (this.hHead[i] + 1) % H;
    this.hx[i * H + slot] = this.x[i]; this.hy[i * H + slot] = this.y[i];
    this.hHead[i] = slot;
    if (this.hLen[i] < H) this.hLen[i]++;
  }

  // Advance every tracer dt seconds (midpoint rule); respawn the dead ones.
  // Before moving, the position is stored every histDt seconds.
  step(dt) {
    if (!this.grid || !(dt > 0)) return;
    dt = Math.min(dt, 0.1);
    const v = this._s || (this._s = { x: 0, y: 0 });
    const hd = this.histDt;
    const { x0, y0, W, H } = this._gridBounds();
    const trackOcc = !!(this._occ && W > 0 && H > 0);
    for (let i = 0; i < this.count; i++) {
      this.age[i] += dt;
      if (this.age[i] >= this.life[i]) { this.spawn(i); continue; }
      if (hd > 0) {
        if (this.hLen[i] === 0) this._store(i);
        this.hAcc[i] += dt;
        if (this.hAcc[i] >= hd) { this.hAcc[i] -= hd; if (this.hAcc[i] > hd) this.hAcc[i] = 0; this._store(i); }
      }
      const x = this.x[i], y = this.y[i];
      this.velocityAt(x, y, v);
      const mx = x + v.x * dt * 0.5, my = y + v.y * dt * 0.5;
      this.velocityAt(mx, my, v);
      const nx = x + v.x * dt, ny = y + v.y * dt;
      if (!this.inside(nx, ny)) { this.spawn(i); continue; }
      this.px[i] = x; this.py[i] = y;
      this.x[i] = nx; this.y[i] = ny;
      this.moved[i] = 1;
      this.speed[i] = Math.hypot(v.x, v.y);
      if (trackOcc) this._setOcc(i, this._cellIndex(nx, ny, x0, y0, W, H));
    }
  }

  // 0..1: fade in over the first `fade` of the life, out over the last.
  alpha(i) {
    const u = this.age[i] / this.life[i];
    const f = this.fade;
    if (u < f) return u / f;
    if (u > 1 - f) return Math.max(0, (1 - u) / f);
    return 1;
  }

  // Tail control points of tracer i: head, then newest → oldest stored.
  // Returns the point count (1 + stored, capped by the tail length).
  tailPoints(i, px, py) {
    px[0] = this.x[i]; py[0] = this.y[i];
    const n = this.tail > 0 ? this.hLen[i] : 0;
    const H = this.H, base = i * H;
    let slot = this.hHead[i];
    for (let k = 0; k < n; k++) {
      px[k + 1] = this.hx[base + slot]; py[k + 1] = this.hy[base + slot];
      slot = slot === 0 ? H - 1 : slot - 1;
    }
    return n + 1;
  }

  // Pack live LineSegments densely into the buffers and return the segment
  // count. The renderer draws only that many (geometry.setDrawRange) so
  // alpha-0 padding is never submitted — that padding was free on desktop
  // Chrome and expensive on Firefox mobile WebGL. The curve is Catmull-Rom
  // at full quality (subdiv > 1) or a polyline through the history (lite).
  // Alpha falls off linearly to 0 at the tail end, times the life fade;
  // colour runs slow → fast over the grid's speed range.
  write(positions, colors, z = 0, slow = [0.15, 0.3, 0.75], fast = [0.85, 1, 1]) {
    const v = this._w || (this._w = { x: 0, y: 0 });
    const span = this.maxSpeed - this.minSpeed, inv = span > 1e-6 ? 1 / span : 0;
    const S = this.subdiv;
    if (!this._px || this._px.length < this.H + 1) {
      this._px = new Float32Array(this.H + 1);
      this._py = new Float32Array(this.H + 1);
    }
    const px = this._px, py = this._py;
    let o = 0, oc = 0, totalSegs = 0;
    for (let i = 0; i < this.count; i++) {
      const n = this.tailPoints(i, px, py);
      if (n < 2) continue;
      this.velocityAt(px[0], py[0], v);
      const a = this.alpha(i);
      const u = inv ? Math.max(0, Math.min(1, (Math.hypot(v.x, v.y) - this.minSpeed) * inv)) : 1;
      const r = slow[0] + (fast[0] - slow[0]) * u;
      const gg = slow[1] + (fast[1] - slow[1]) * u;
      const b = slow[2] + (fast[2] - slow[2]) * u;
      const total = (n - 1) * S;
      let lx = px[0], ly = py[0], lf = 1, seg = 0;
      for (let k = 0; k < n - 1; k++) {
        const k0 = k > 0 ? k - 1 : 0, k3 = k + 2 < n ? k + 2 : n - 1;
        const p0x = px[k0], p0y = py[k0], p1x = px[k], p1y = py[k], p2x = px[k + 1], p2y = py[k + 1], p3x = px[k3], p3y = py[k3];
        for (let s = 1; s <= S; s++) {
          const t = s / S, t2 = t * t, t3 = t2 * t;
          const cx = 0.5 * ((2 * p1x) + (-p0x + p2x) * t + (2 * p0x - 5 * p1x + 4 * p2x - p3x) * t2 + (-p0x + 3 * p1x - 3 * p2x + p3x) * t3);
          const cy = 0.5 * ((2 * p1y) + (-p0y + p2y) * t + (2 * p0y - 5 * p1y + 4 * p2y - p3y) * t2 + (-p0y + 3 * p1y - 3 * p2y + p3y) * t3);
          const f = 1 - (seg + 1) / total;
          positions[o] = lx; positions[o + 1] = ly; positions[o + 2] = z;
          positions[o + 3] = cx; positions[o + 4] = cy; positions[o + 5] = z;
          colors[oc] = r; colors[oc + 1] = gg; colors[oc + 2] = b; colors[oc + 3] = a * lf;
          colors[oc + 4] = r; colors[oc + 5] = gg; colors[oc + 6] = b; colors[oc + 7] = a * f;
          lx = cx; ly = cy; lf = f; o += 6; oc += 8; seg++; totalSegs++;
        }
      }
    }
    return totalSegs;
  }

  // Points per tracer ribbon at most (head + history, subdivided).
  ribbonPointsMax() { return this.H * this.subdiv + 1; }

  // Pack every tracer's tail as a quad-strip ribbon into fixed slots (tracer i
  // owns ribbonPointsMax() points = 2 vertices each), so the index buffer is
  // static. Each vertex stores the centre-line position, the unit normal
  // (scaled by the miter factor at joints), the side (-1 / +1, in aAlong.y),
  // the position along the tail (0 = tail end, 1 = head) and an RGBA colour
  // whose alpha is the life fade × speed brightness × longitudinal fade.
  // The renderer expands the ribbon to a constant pixel width in the vertex
  // shader. The ribbon quad keeps a constant pixel width (core + AA feather +
  // halo); the taper towards the tail is in the visible core width
  // (position.z: 1 at the head → tailCore at the end) and in alpha, so the
  // quad never gets thinner than ~3.5 CSS px. aAlong.y is the side (-1 / +1)
  // times the joint miter factor. Returns the number of tracers with a visible
  // ribbon.
  writeRibbons(position, normal, along, color, {
    minAlpha = 0.35,
    maxAlpha = 0.95,
    tailCore = 0.6,
    opacity = 1,
    tailFade = 0.85,
    speedFade = 0.75,
    slow = [0.70, 0.86, 1.0],
    fast = [0.97, 0.99, 1.0],
  } = {}) {
    const span = this.maxSpeed - this.minSpeed, inv = span > 1e-6 ? 1 / span : 0;
    const S = this.subdiv, P = this.ribbonPointsMax();
    const v = this._w || (this._w = { x: 0, y: 0 });
    if (!this._px || this._px.length < this.H + 1) { this._px = new Float32Array(this.H + 1); this._py = new Float32Array(this.H + 1); }
    if (!this._rx || this._rx.length < P) { this._rx = new Float32Array(P); this._ry = new Float32Array(P); this._rl = new Float32Array(P); }
    const px = this._px, py = this._py, rx = this._rx, ry = this._ry, rl = this._rl;
    let live = 0;
    for (let i = 0; i < this.count; i++) {
      const base = i * P;
      const n = this.tail > 0 ? this.tailPoints(i, px, py) : 1;
      let m = 0;
      if (n >= 2) {
        // Catmull-Rom through head → newest → … → oldest.
        rx[0] = px[0]; ry[0] = py[0]; m = 1;
        for (let k = 0; k < n - 1; k++) {
          const k0 = k > 0 ? k - 1 : 0, k3 = k + 2 < n ? k + 2 : n - 1;
          for (let s = 1; s <= S; s++) {
            const t = s / S, t2 = t * t, t3 = t2 * t;
            rx[m] = 0.5 * ((2 * px[k]) + (-px[k0] + px[k + 1]) * t + (2 * px[k0] - 5 * px[k] + 4 * px[k + 1] - px[k2_(k, n)]) * t2 + (-px[k0] + 3 * px[k] - 3 * px[k + 1] + px[k2_(k, n)]) * t3);
            ry[m] = 0.5 * ((2 * py[k]) + (-py[k0] + py[k + 1]) * t + (2 * py[k0] - 5 * py[k] + 4 * py[k + 1] - py[k2_(k, n)]) * t2 + (-py[k0] + 3 * py[k] - 3 * py[k + 1] + py[k2_(k, n)]) * t3);
            m++;
          }
        }
      }
      if (m < 2) {
        // No ribbon: collapse the slot to degenerate, transparent vertices.
        for (let q = 0; q < P * 2; q++) {
          const o = (base * 2 + q);
          position[o * 3] = this.x[i]; position[o * 3 + 1] = this.y[i]; position[o * 3 + 2] = 0;
          normal[o * 2] = 0; normal[o * 2 + 1] = 0;
          along[o * 2] = 0; along[o * 2 + 1] = 0;
          color[o * 4 + 3] = 0;
        }
        continue;
      }
      live++;
      // Arc length from the head.
      rl[0] = 0;
      for (let k = 1; k < m; k++) rl[k] = rl[k - 1] + Math.hypot(rx[k] - rx[k - 1], ry[k] - ry[k - 1]);
      const total = rl[m - 1] > 1e-9 ? rl[m - 1] : 1e-9;
      this.velocityAt(rx[0], ry[0], v);
      const u = inv ? Math.max(0, Math.min(1, (Math.hypot(v.x, v.y) - this.minSpeed) * inv)) : 1;
      const a0 = Math.min(1, this.alpha(i) * (minAlpha + (maxAlpha - minAlpha) * Math.pow(u, speedFade)) * opacity);
      const r = slow[0] + (fast[0] - slow[0]) * u;
      const g = slow[1] + (fast[1] - slow[1]) * u;
      const b = slow[2] + (fast[2] - slow[2]) * u;
      for (let k = 0; k < P; k++) {
        const kk = Math.min(k, m - 1);
        const ka = kk > 0 ? kk - 1 : 0, kb = kk < m - 1 ? kk + 1 : m - 1;
        let tx = rx[ka] - rx[kb], ty = ry[ka] - ry[kb];
        let tl = Math.hypot(tx, ty);
        if (tl < 1e-9) { tx = 1; ty = 0; tl = 1; }
        tx /= tl; ty /= tl;
        let nx = -ty, ny = tx, miter = 1;
        if (kk > 0 && kk < m - 1) {
          // Miter: scale normal by 1 / cos(half turn) using the incoming segment normal.
          let sx = rx[kk - 1] - rx[kk], sy = ry[kk - 1] - ry[kk];
          const sl = Math.hypot(sx, sy);
          if (sl > 1e-9) {
            sx /= sl; sy /= sl;
            const snx = -sy, sny = sx;
            const d = nx * snx + ny * sny;
            if (d > 0.35) miter = 1 / d;
          }
        }
        nx *= miter; ny *= miter;
        const f = k < m ? 1 - rl[kk] / total : 0; // 1 at head → 0 at tail end
        const w = tailCore + (1 - tailCore) * f;
        const a = k < m ? a0 * Math.pow(f, tailFade) : 0;
        for (let side = 0; side < 2; side++) {
          const o = base * 2 + k * 2 + side;
          position[o * 3] = rx[kk]; position[o * 3 + 1] = ry[kk]; position[o * 3 + 2] = w;
          normal[o * 2] = nx; normal[o * 2 + 1] = ny;
          along[o * 2] = f; along[o * 2 + 1] = (side === 0 ? -1 : 1) * miter;
          color[o * 4] = r; color[o * 4 + 1] = g; color[o * 4 + 2] = b; color[o * 4 + 3] = a;
        }
      }
    }
    return live;
  }
}
