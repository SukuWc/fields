// Wind providers. Boats ask Map.get_wind(x, y) and never sample the lattice
// themselves, so a rules engine can swap the source without touching boat code.
//
// Every provider returns the same sample:
//   { vx, vy, speed, direction }
// vx/vy match Boltzmann.get_field_velocity (lattice velocity / 4).
// speed is true-wind speed, |v| * FIELD_TO_WIND_SPEED, which recovers the
// UI wind speed (Boltzmann stores inlet speed as uiSpeed / 100, then
// get_field_velocity divides by 4).
// direction is degrees, atan2(vy, vx) * 180/π + 180. That is where the wind
// comes from (0 = from +X, 90 = from +Y), matching the Wind angle input.
// (vx, vy) themselves point the other way: downwind, which is the lattice
// flow and the direction sail drag pushes the boat.

// FIELD_TO_WIND_SPEED turns a field sample into the boat's internal wind
// units (the old UI wind: 100 × Default lattice U). Those units still drive
// the boat's sail model, unchanged. WIND_UNIT_MPS is one such unit in true
// m/s: Default lattice U × 1 m × 30 steps/s / 100 = 0.3 m/s. Every external
// wind (UI, Boltzmann, Map, ConstantWind, sample.speed) is in m/s.
import { DMath } from './det-math.js';
import { isGhost } from './finish-ghost.js';

const FIELD_TO_WIND_SPEED = 100 * 4;
export const WIND_UNIT_MPS = 0.3;
export const FIELD_TO_MPS = FIELD_TO_WIND_SPEED * WIND_UNIT_MPS;

export function windSample(vx, vy) {
  const speed = Math.sqrt(vx * vx + vy * vy) * FIELD_TO_MPS;
  const direction = DMath.atan2(vy, vx) / Math.PI * 180 + 180;
  return { speed, direction, vx, vy };
}

// Boat true-wind sample: the mean wind VECTOR of n points evenly spaced on
// a circle of radius r (world m) around (x, y). vx and vy are averaged
// separately and speed / direction come from the mean vector (angles are
// never averaged), so opposite samples cancel and directions near 0 / 360
// wrap correctly. Non-finite samples are skipped; null when none is finite.
// When every finite sample is identical (ConstantWind, dev mode) that exact
// sample's vector is returned, bit for bit.
export const BOAT_WIND_RING_R = 1;
export const BOAT_WIND_RING_N = 20;
export function ringWindSample(getWind, x, y, r = BOAT_WIND_RING_R, n = BOAT_WIND_RING_N) {
  let sx = 0, sy = 0, k = 0, first = null, same = true;
  for (let i = 0; i < n; i++) {
    const a = 2 * Math.PI * i / n;
    const w = getWind(x + r * DMath.cos(a), y + r * DMath.sin(a));
    if (!w || !Number.isFinite(w.vx) || !Number.isFinite(w.vy)) continue;
    if (first === null) first = w;
    else if (w.vx !== first.vx || w.vy !== first.vy) same = false;
    sx += w.vx; sy += w.vy; k++;
  }
  if (!k) return null;
  return same ? windSample(first.vx, first.vy) : windSample(sx / k, sy / k);
}

// Uniform wind. angleDeg and speed use the same units as the wind_angle /
// wind_speed constants in main.js and the Wind angle / Wind speed inputs.
export class ConstantWind {
  constructor(angleDeg, speed) {
    this.angleDeg = angleDeg;
    this.speed = speed;
    this._sample = windSample(0, 0);
    this._recompute();
  }

  setAngle(angleDeg) {
    this.angleDeg = angleDeg;
    this._recompute();
  }

  setSpeed(speed) {
    this.speed = speed;
    this._recompute();
  }

  _recompute() {
    // Boltzmann.initFluid sets lattice (ux, uy) from cos/sin of (uiAngle + 180)
    // at uiSpeed/100. get_field_velocity returns that divided by 4, and the
    // +180 in windSample brings the reported direction back to uiAngle.
    const rad = (this.angleDeg + 180) * Math.PI / 180;
    const mag = this.speed / FIELD_TO_MPS;
    let vx = DMath.cos(rad) * mag;
    let vy = DMath.sin(rad) * mag;
    if (Math.abs(vx) < 1e-12) vx = 0;
    if (Math.abs(vy) < 1e-12) vy = 0;
    this._sample = windSample(vx, vy);
  }

  getWind(_x, _y) {
    return {
      speed: this._sample.speed,
      direction: this._sample.direction,
      vx: this._sample.vx,
      vy: this._sample.vy,
    };
  }
}

// Lattice-sampled wind. Averages get_field_velocity over a ±2 world-unit
// stencil, which is the previous Map.get_wind body.
export class FluidWind {
  constructor(bm) {
    this.bm = bm;
    this._pt = new Float64Array(2);
    this._sum = new Float64Array(2);
  }

  getWind(x, y) {
    const WIND_SAMPLE_RADIUS = 2;
    const WIND_SAMPLE_STEP = 1;
    let vx, vy, n;
    if (this.bm && this.bm._lat && typeof this.bm.sampleWindStencils === 'function') {
      this._pt[0] = x;
      this._pt[1] = y;
      this.bm.sampleWindStencils(this._pt, WIND_SAMPLE_RADIUS, WIND_SAMPLE_STEP, this._sum, 1);
      vx = this._sum[0];
      vy = this._sum[1];
      n = 25;
    } else {
      vx = 0; vy = 0; n = 0;
      for (let dx = -WIND_SAMPLE_RADIUS; dx <= WIND_SAMPLE_RADIUS; dx += WIND_SAMPLE_STEP) {
        for (let dy = -WIND_SAMPLE_RADIUS; dy <= WIND_SAMPLE_RADIUS; dy += WIND_SAMPLE_STEP) {
          const v = this.bm.get_field_velocity(x + dx, y + dy);
          vx += v.x;
          vy += v.y;
          n++;
        }
      }
    }
    // Fast-wind grids run a lower lattice U for the same physical wind;
    // velScale turns lattice velocity back into Default-grid units.
    const vs = this.bm.velScale;
    if (vs !== undefined && vs !== 1) { vx *= vs; vy *= vs; }
    return windSample(vx / n, vy / n);
  }

  // Ordered batch of wind samples at [x0, y0, ...] (count points).
  getWindBatch(coords, count = coords ? (coords.length >>> 1) : 0) {
    const out = new Array(count);
    if (!(count > 0)) return out;
    const WIND_SAMPLE_RADIUS = 2;
    const WIND_SAMPLE_STEP = 1;
    const n = 25;
    const vs = this.bm.velScale;
    const scale = vs !== undefined && vs !== 1;
    if (this.bm && typeof this.bm.sampleWindStencils === 'function') {
      const sums = this.bm.sampleWindStencils(coords, WIND_SAMPLE_RADIUS, WIND_SAMPLE_STEP, null, count);
      for (let i = 0; i < count; i++) {
        let vx = sums[2 * i];
        let vy = sums[2 * i + 1];
        if (scale) { vx *= vs; vy *= vs; }
        out[i] = windSample(vx / n, vy / n);
      }
      return out;
    }
    for (let i = 0; i < count; i++) out[i] = this.getWind(coords[2 * i], coords[2 * i + 1]);
    return out;
  }
}

// Own-sail-force true-wind correction (default 2f).
// Sample at the boat centre (map.get_wind), then undo own wake with
//   u_est = u_meas + k_eff · F_boat,
//   k_eff = k0(gain) + ka(gain) · acc,
//   acc = d(|v_boat|)/dt at 30 Hz
// where (k0, ka) are piecewise-linear in sailWakeGain through closed-loop
// fits on scenario 20 / 2f with point sampling (scripts/truewind-fva-fit.mjs).
// Knots (k0, ka): gain 0 → (0, 0); see TRUE_WIND_OWN_FORCE_BY_GAIN.
// |F| soft-capped at 20. TRUE_WIND_OWN_FORCE_K is the table k0 at gain 16 and
// scales the whole (k0, ka) map when setTrueWindOwnForceK changes it (fit
// scripts). boatTrueWind applies it only on 2f (velScale 2); other modes and
// dev mode keep the plain centre sample. Live sailWakeGain is read from
// map.sailWakeGain (Sim keeps it in sync with the room setting).
const TRUE_WIND_ACC_HZ = 30;
// Bound |acc| in k_eff so high-wind acceleration cannot overshoot
// the close-hauled window (wind-sweep-check at 15 m/s). Scenario 20 fit
// stays well inside ±1.5 m/s².
export const TRUE_WIND_ACC_CAP = 1.5;
let _trueWindOwnForceK = 0.00008625; // gain-16 k0 (point+mod fit)
export function getTrueWindOwnForceK() { return _trueWindOwnForceK; }
export function setTrueWindOwnForceK(k) { _trueWindOwnForceK = Number.isFinite(k) ? k : 0; }
export { _trueWindOwnForceK as TRUE_WIND_OWN_FORCE_K };
// Same default as boat.js SAIL_WAKE_GAIN (kept local to avoid a boat↔wind import cycle).
export const TRUE_WIND_OWN_FORCE_GAIN_REF = 16;
// Absolute (k0, ka) at listed gains. k_eff = k0 + ka·acc; kv omitted (≈0 in fits).
// Sorted by gain ascending. Point-sample closed-loop fit, scenario 20 / 2f.
export const TRUE_WIND_OWN_FORCE_BY_GAIN = Object.freeze([
  Object.freeze({ gain: 0, k0: 0, ka: 0 }),
  Object.freeze({ gain: 10, k0: 0.0000525, ka: 0.0000805 }),
  Object.freeze({ gain: 16, k0: 0.00008625, ka: 0.000117875 }),
  Object.freeze({ gain: 25, k0: 0.00022, ka: 0.000145 }),
]);
// Backward-compatible k0-only view of the table (gain, k0).
export const TRUE_WIND_OWN_FORCE_K_BY_GAIN = Object.freeze(
  TRUE_WIND_OWN_FORCE_BY_GAIN.map((p) => Object.freeze([p.gain, p.k0])),
);

// Cap |F| used in the undo. k was fitted near |F| ≈ 11 on scenario 20 at
// 4.5 m/s; at 15 m/s |F| reaches ~250 and a linear undo overshoots, yanking
// the autopilot off close-hauled (wind-sweep-check). Soft-cap at 20 (~2× the
// fit mean) so normal 2f sailing keeps the full correction.
export const TRUE_WIND_OWN_FORCE_CAP = 20;

// Optional closed-loop fit override: { k0, ka } used instead of the gain table.
let _trueWindCoeffOverride = null;
export function getTrueWindOwnForceCoeffsOverride() { return _trueWindCoeffOverride; }
export function setTrueWindOwnForceCoeffsOverride(c) {
  if (!c || typeof c !== 'object') { _trueWindCoeffOverride = null; return; }
  const k0 = Number(c.k0), ka = Number(c.ka);
  _trueWindCoeffOverride = {
    k0: Number.isFinite(k0) ? k0 : 0,
    ka: Number.isFinite(ka) ? ka : 0,
  };
}

// Per-boat |v| finite-difference state, on the boat itself (non-enumerable
// _speedAcc, so boat hashes and frames do not see it, and a sim snapshot
// copies it with the boat); stepped with map._trueWindUndoStep (bumped once
// per Sim.step) so HUD/rules re-entry in the same tick reuses the same acc.
export function resetTrueWindAccState() { /* the state lives on each boat */ }

export function boatSpeedAcc(boat, hz = TRUE_WIND_ACC_HZ) {
  const body = boat && boat.physics_model;
  const v = body && body.m_linearVelocity;
  if (!v || !Number.isFinite(v.x) || !Number.isFinite(v.y)) return 0;
  const speed = DMath.hypot(v.x, v.y);
  const step = boat.map && Number.isFinite(boat.map._trueWindUndoStep)
    ? boat.map._trueWindUndoStep : null;
  let st = boat._speedAcc;
  if (!st) {
    st = { prevSpeed: speed, acc: 0, step };
    Object.defineProperty(boat, '_speedAcc', { value: st, writable: true, configurable: true, enumerable: false });
    return 0;
  }
  if (step != null && st.step === step) return st.acc;
  const dt = Number.isFinite(hz) && hz > 0 ? 1 / hz : 1 / TRUE_WIND_ACC_HZ;
  st.acc = (speed - st.prevSpeed) / dt;
  st.prevSpeed = speed;
  st.step = step;
  return st.acc;
}

export function correctWindOwnForce(sample, forceOnBoat, k = _trueWindOwnForceK, fCap = TRUE_WIND_OWN_FORCE_CAP) {
  if (!sample || !forceOnBoat || !Number.isFinite(k) || k === 0) return sample;
  let fx = forceOnBoat.x, fy = forceOnBoat.y;
  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return sample;
  if (fx === 0 && fy === 0) return sample;
  if (Number.isFinite(fCap) && fCap > 0) {
    const mag = DMath.hypot(fx, fy);
    if (mag > fCap) { fx *= fCap / mag; fy *= fCap / mag; }
  }
  return windSample(sample.vx + k * fx, sample.vy + k * fy);
}

// Boat true wind: centre sample, then undo own sail wake on 2f. Uses the
// force currently on the boat (previous tick at the start of
// physics_model_step). Coeffs fitted on 2f; other modes keep the plain
// centre sample until they get their own.
export function trueWindForceCorrectActive(map) {
  if (!map || map.devMode) return false;
  const bm = map.bm;
  return !!(bm && bm.velScale === 2);
}

function lerpGainKnot(table, gain, key) {
  const g = Number.isFinite(gain) ? Math.max(0, gain) : TRUE_WIND_OWN_FORCE_GAIN_REF;
  if (g <= table[0].gain) return table[0][key];
  if (g >= table[table.length - 1].gain) {
    const a = table[table.length - 2], b = table[table.length - 1];
    return b[key] + (b[key] - a[key]) * (g - b.gain) / (b.gain - a.gain);
  }
  let i = 1;
  while (i < table.length && table[i].gain < g) i++;
  const a = table[i - 1], b = table[i];
  return a[key] + (b[key] - a[key]) * (g - a.gain) / (b.gain - a.gain);
}

// Piecewise-linear absolute {k0, ka} at `gain`, then scaled so the table's
// gain-16 k0 tracks the live TRUE_WIND_OWN_FORCE_K (setTrueWindOwnForceK).
export function trueWindOwnForceCoeffs(gain, k = _trueWindOwnForceK) {
  if (_trueWindCoeffOverride) {
    return { k0: _trueWindCoeffOverride.k0, ka: _trueWindCoeffOverride.ka };
  }
  const table = TRUE_WIND_OWN_FORCE_BY_GAIN;
  const k0Table = lerpGainKnot(table, gain, 'k0');
  const kaTable = lerpGainKnot(table, gain, 'ka');
  const ref = table.find((p) => p.gain === TRUE_WIND_OWN_FORCE_GAIN_REF);
  const kRef = ref ? ref.k0 : table[table.length - 1].k0;
  if (!kRef) return { k0: 0, ka: 0 };
  const scale = k / kRef;
  return { k0: k0Table * scale, ka: kaTable * scale };
}

// k_eff = k0 + ka·acc. `acc` defaults to 0 so existing call sites that only
// pass (gain, k) still get the base k0.
export function trueWindOwnForceKEff(gain, accOrK, maybeK) {
  let acc = 0, k = _trueWindOwnForceK;
  if (arguments.length >= 3) {
    acc = Number.isFinite(accOrK) ? accOrK : 0;
    k = maybeK;
  } else if (arguments.length === 2) {
    // Legacy: trueWindOwnForceKEff(gain, k) → base k0 (acc = 0).
    k = accOrK;
  }
  const { k0, ka } = trueWindOwnForceCoeffs(gain, k);
  return k0 + ka * acc;
}

export function boatTrueWind(boat, k = _trueWindOwnForceK) {
  if (!boat || !boat.map) return null;
  const m = boat.map;
  const raw = m.get_wind(boat.x, boat.y);
  if (!raw) return null;
  // A ghost (finish-ghost.js: finish or penalty) puts no wake into the field:
  // nothing to undo.
  if (isGhost(boat)) return raw;
  if (!trueWindForceCorrectActive(m)) return raw;
  const gain = Number.isFinite(m.sailWakeGain) ? m.sailWakeGain : TRUE_WIND_OWN_FORCE_GAIN_REF;
  let acc = boatSpeedAcc(boat);
  if (Number.isFinite(TRUE_WIND_ACC_CAP) && TRUE_WIND_ACC_CAP > 0) {
    acc = Math.max(-TRUE_WIND_ACC_CAP, Math.min(TRUE_WIND_ACC_CAP, acc));
  }
  const kEff = trueWindOwnForceKEff(gain, acc, k);
  return correctWindOwnForce(raw, boat.mainsail_force, kEff);
}

// Three line segments (shaft + two head barbs). directionDeg is the heading
// the arrow points (0 = +X, 90 = +Y). Pass the downwind / flow angle,
// atan2(vy, vx), not windSample.direction (that one is 180° off, upwind).
export function windArrowSegments(x, y, directionDeg, length) {
  const ang = directionDeg / 180 * Math.PI;
  const x2 = x + DMath.cos(ang) * length;
  const y2 = y + DMath.sin(ang) * length;
  const back = length * 0.22;
  const flank = length * 0.14;
  const px = DMath.cos(ang + Math.PI / 2) * flank;
  const py = DMath.sin(ang + Math.PI / 2) * flank;
  const bx = x2 - DMath.cos(ang) * back;
  const by = y2 - DMath.sin(ang) * back;
  return [
    { x1: x, y1: y, x2, y2 },
    { x1: x2, y1: y2, x2: bx + px, y2: by + py },
    { x1: x2, y1: y2, x2: bx - px, y2: by - py },
  ];
}
