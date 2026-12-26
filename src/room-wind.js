// Measured room wind: what the room's wind readouts show (ROOM WD / ROOM WS
// tiles and chart strips, instrument-readout.js / instrument-chart.js; the
// minimap's wind indicator, minimap.js), built host-side by scene-state.js
// and carried in every frame's state, so local, worker and server-room
// clients read the same numbers without running the lattice.
//
// Every mark buoy in sim.marks (course marks, gate marks, start / finish line
// ends where the layout makes them buoys) is a measuring station: the field
// wind is sampled at the buoy's position with Map.get_wind (the same ±2 m
// stencil a boat uses; read-only, no sim state changes, so state hashes and
// replays are unaffected). The room wind is the VECTOR average of those
// samples: vx and vy are averaged separately and direction and speed come
// from the mean vector (angles are never averaged), so a wind around north
// does not average 359° and 1° to 180°, and samples that disagree in
// direction give a lower mean speed, like a real averaged anemometer.
//
// Fallback: with no marks (open water scenarios), or when no mark sample is
// finite, the room wind is the theoretical boundary / forcing wind
// (map.wind_direction / wind_speed: the base wind or the wind schedule), as
// before. state.rwn says which one a frame carries: the number of marks
// averaged, 0 for the fallback.
//
// Units and conventions (wind.js windSample):
//   sample  { vx, vy } field velocity (downwind; velScale applied),
//           direction = atan2(vy, vx) + 180 (math °, wind FROM, 0 = from +X)
//   output  [from compass ° (0 = from north, clockwise, 0–360), speed m/s]
//           like state.rw always was: compass = 90 − math direction.
// No DOM here: the host (worker / server) runs this module.
import { windSample } from './wind.js';

// Math "from" direction (0 = from +X, 90 = from +Y) → compass "from"
// (0 = from north / +Y, 90 = from east / +X), wrapped to [0, 360).
export function mathFromToCompass(deg) {
  const c = ((90 - deg) % 360 + 360) % 360;
  return c === 360 ? 0 : c;
}

// One wind sample → [from compass °, speed m/s], or null when not finite.
export function compassWind(sample) {
  if (!sample || !Number.isFinite(sample.vx) || !Number.isFinite(sample.vy)) return null;
  const w = windSample(sample.vx, sample.vy);
  return [mathFromToCompass(w.direction), w.speed];
}

// Vector average of wind samples ({ vx, vy }): { vx, vy, n } over the finite
// ones (n of them), or null when there are none.
export function averageWindVectors(samples) {
  let sx = 0, sy = 0, n = 0;
  for (const s of samples || []) {
    if (!s || !Number.isFinite(s.vx) || !Number.isFinite(s.vy)) continue;
    sx += s.vx; sy += s.vy; n++;
  }
  return n ? { vx: sx / n, vy: sy / n, n } : null;
}

// The theoretical boundary wind as [from compass °, m/s], or null.
export function boundaryRoomWind(map) {
  if (!map || !Number.isFinite(map.wind_direction) || !Number.isFinite(map.wind_speed)) return null;
  return [mathFromToCompass(map.wind_direction), map.wind_speed];
}

// Room wind for a frame from mark positions [[x, y], ...] and a sampler
// getWind(x, y) → { vx, vy } (Map.get_wind):
//   { rw: [from compass °, m/s] | null, n (marks averaged; 0 = boundary
//     fallback), marks: [[from compass °, m/s] | null per mark] }
export function measuredRoomWind(positions, getWind, fallback = null) {
  const samples = (positions || []).map((p) => (p && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? getWind(p[0], p[1]) : null));
  const marks = samples.map(compassWind);
  const avg = averageWindVectors(samples);
  if (!avg) return { rw: fallback, n: 0, marks };
  return { rw: compassWind(avg), n: avg.n, marks };
}
