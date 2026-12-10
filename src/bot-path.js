// Per-bot path planner (course-bot.js; debug draw scene-state.js pth / ptk).
// Each bot plans from its own state only: a polyline from her position to
// her strategic aim (mark, layline or start target), re-planned every step.
//   - aim upwind (inside the no-go angle, closer than UPWIND_VMG_DEG to the
//     wind): a zig-zag at the upwind VMG angle, first on her current tack to
//     the layline, then the other tack to the aim; a leg that would run past
//     a side wall (WALL_MARGIN_M inside it) tacks there instead;
//   - otherwise (reach / run, for now): straight at the aim;
//   - an exclusion zone (bot-rules.js noGoZones: right-of-way capsules,
//     mark-room circle) across a leg: that part becomes a smooth detour round
//     the zone, PATH_CLEAR_M clear of it, on a side she can sail (never inside
//     the no-go angle), astern / to leeward of a right-of-way boat first.
//     On a beat the leeward detour bears away and then sails on parallel to
//     the old leg (she cannot climb back up to it), and the rest of the path
//     is re-planned from there. Neither side sailable: path.blocked (the
//     keep-clear layer / tactical waypoint handles it).
// Effective length = sailed length + PATH_TACK_COST_M per tack, so the path
// after tacking now (planPath with the other tack) compares with the path on
// her tack: tack only if it is shorter by PATH_TACK_HYST_M (course-bot.js).
// DOM free, DMath only (det-math-guard SIM_FILES).

import { DMath } from './det-math.js';
import { capsuleOutside, zoneCapsule } from './bot-rules.js';

const DEG = 180 / Math.PI;

export const PATH_TACK_COST_M = 15;      // a tack costs about this much distance (≈ 5 s at 2.7 m/s)
export const PATH_TACK_HYST_M = 5;       // tack only if the tacked path is this much shorter
export const PATH_CLEAR_M = 1.5;         // detours stay this far outside a zone
export const PATH_SAMPLE_M = 1;          // zone test / detour sampling step along a leg
export const PATH_RAMP_MIN_M = 6;        // detour ramp at least this long ...
export const PATH_RAMP_SLOPE = 2.5;      // ... and this many times its offset (≤ ~22° off the leg)
export const PATH_MAX_POINTS = 48;       // scene state cap
export const PATH_MAX_TACKS = 12;
export const PATH_NOGO_TOL_DEG = 1;      // a detour heading within this of close-hauled counts as sailable

export function pathWindFrame(windFromDeg) {
  const th = windFromDeg / DEG;
  const ux = DMath.cos(th), uy = DMath.sin(th);
  return { ux, uy, nx: uy, ny: -ux };
}

// Unit direction on tack s (+1 port: heads to +n) at angle vmgDeg off the wind.
export function closeHauledDir(f, s, vmgDeg) {
  const c = DMath.cos(vmgDeg / DEG), sn = DMath.sin(vmgDeg / DEG);
  return { x: f.ux * c + s * f.nx * sn, y: f.uy * c + s * f.ny * sn };
}

// Angle (deg) of direction (dx, dy) off the wind (0 = head to wind), signed
// + toward +n (port tack).
export function offWindDeg(f, dx, dy) {
  return DMath.atan2(dx * f.nx + dy * f.ny, dx * f.ux + dy * f.uy) * DEG;
}

export function polylineLength(pts) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += DMath.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return L;
}

// Zig-zag / straight base path from p to aim, first leg on tack s.
// opts: { vmgDeg, wallC (half width in n of the sailable band, or null) }.
export function basePath(p, aim, f, s, { vmgDeg, wallC = null } = {}) {
  const pts = [{ x: p.x, y: p.y }];
  const ang = offWindDeg(f, aim.x - p.x, aim.y - p.y);
  if (Math.abs(ang) >= vmgDeg) { pts.push({ x: aim.x, y: aim.y }); return { pts, tacks: 0, upwind: false }; }
  const cosV = DMath.cos(vmgDeg / DEG), sinV = DMath.sin(vmgDeg / DEG);
  let q = { x: p.x, y: p.y }, t = s, tacks = 0;
  for (let k = 0; k < PATH_MAX_TACKS; k++) {
    const da = (aim.x - q.x) * f.ux + (aim.y - q.y) * f.uy;
    const dc = (aim.x - q.x) * f.nx + (aim.y - q.y) * f.ny;
    // Legs L1 (tack t) + L2 (tack -t) to the aim: da = (L1 + L2) cosV,
    // dc = t (L1 - L2) sinV.
    let L1 = (da / cosV + t * dc / sinV) / 2;
    if (!(L1 > 1e-6)) {
      // On / past the layline for tack t: tack now (first leg) or fetch.
      if (k === 0) { t = -t; tacks++; continue; }
      L1 = 0;
    }
    const d = closeHauledDir(f, t, vmgDeg);
    // Side wall on the side tack t heads for.
    if (wallC !== null && L1 > 0) {
      const c = q.x * f.nx + q.y * f.ny;
      const room = (t * wallC - c) / (t * sinV);        // distance to the wall along d
      if (room < L1 && room > 0.5) {
        q = { x: q.x + d.x * room, y: q.y + d.y * room };
        pts.push(q);
        t = -t; tacks++;
        continue;
      }
    }
    if (L1 > 0) {
      q = { x: q.x + d.x * L1, y: q.y + d.y * L1 };
      pts.push(q);
      tacks++;
    }
    pts.push({ x: aim.x, y: aim.y });
    break;
  }
  if (pts[pts.length - 1].x !== aim.x || pts[pts.length - 1].y !== aim.y) pts.push({ x: aim.x, y: aim.y });
  return { pts, tacks, upwind: true };
}

function zoneCaps(zones) {
  const out = [];
  for (const z of zones || []) if (z && z.kind !== 'wall' && Number.isFinite(z.x) && Number.isFinite(z.r)) out.push({ z, cap: zoneCapsule(z) });
  return out;
}

function clearOf(p, caps, margin) {
  for (const c of caps) if (capsuleOutside(p, c.cap) < margin) return false;
  return true;
}

// First zone crossing on segment a-b: { s0, s1 } (metres along it, the span
// within PATH_CLEAR_M of a zone), the zone, or null.
function firstHit(a, b, caps) {
  const L = DMath.hypot(b.x - a.x, b.y - a.y);
  if (!(L > 1e-6)) return null;
  const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
  const n = Math.max(1, Math.ceil(L / PATH_SAMPLE_M));
  for (const c of caps) {
    let s0 = -1, s1 = -1;
    for (let i = 0; i <= n; i++) {
      const sd = L * i / n;
      const pt = { x: a.x + ux * sd, y: a.y + uy * sd };
      if (capsuleOutside(pt, c.cap) < PATH_CLEAR_M) { if (s0 < 0) s0 = sd; s1 = sd; }
      else if (s0 >= 0) break;
    }
    if (s0 >= 0) return { s0, s1, L, ux, uy, zone: c };
  }
  return null;
}

// Raised-cosine ramp 0 → 1 over [0, 1].
function ramp(x) { return x <= 0 ? 0 : x >= 1 ? 1 : (1 - DMath.cos(Math.PI * x)) / 2; }

// Detour for the hit on leg a-b to side sd (+1 left of the leg, -1 right):
// offset D, ramp up before the hit, hold to past it, and (hold) stay offset
// to the end of the leg, or (bump) ramp back to the leg. Returns the sampled
// points from a, or null if no offset up to 3 x the zone radius clears it.
function detour(a, b, hit, caps, side, hold, inBand = () => true) {
  const { L, ux, uy } = hit;
  const px = -uy * side, py = ux * side;        // offset direction
  for (let D = 2; D <= 30; D += 1.5) {
    const R = Math.max(PATH_RAMP_MIN_M, PATH_RAMP_SLOPE * D);
    const r0 = Math.max(0, hit.s0 - R), r1 = hit.s0;
    const e0 = hit.s1, e1 = Math.min(L, hit.s1 + (hold ? PATH_RAMP_MIN_M : R));
    const pts = [];
    const n = Math.max(2, Math.ceil(L / (PATH_SAMPLE_M / 4)));   // fine steps: smooth heading along the ramps
    let ok = true;
    const sds = [];
    for (let i = 0; i <= n; i++) sds.push(L * i / n);
    for (const x of [r0, r1, e0, e1]) if (x > 0 && x < L) sds.push(x);
    sds.sort((u, v) => u - v);
    for (let i = 0; i < sds.length; i++) {
      const sd = sds[i];
      let w;
      if (hold && sd > e1 + 1e-9) break;          // re-planned from here
      if (sd < r0) w = 0;
      else if (sd < r1) w = r1 > r0 ? ramp((sd - r0) / (r1 - r0)) : 1;
      else if (sd <= e0 || hold) w = 1;
      else w = e1 > e0 ? 1 - ramp((sd - e0) / (e1 - e0)) : 0;
      const pt = { x: a.x + ux * sd + px * D * w, y: a.y + uy * sd + py * D * w };
      if (w > 0 && (!clearOf(pt, caps, PATH_CLEAR_M) || !inBand(pt))) { ok = false; break; }
      // Keep the sample count low: the ramps and the ends only.
      if (i === 0 || i === sds.length - 1 || (sd >= r0 - 1e-9 && sd <= r1 + 1e-9) || (sd >= e0 - 1e-9 && sd <= e1 + 1e-9)) pts.push(pt);
    }
    if (ok) {
      // The hold / plateau point at the end of the hit, so the polyline does
      // not cut the zone between the ramps.
      return { pts: pts.filter((q, i) => i === 0 || DMath.hypot(q.x - pts[i - 1].x, q.y - pts[i - 1].y) > 0.05), D };
    }
  }
  return null;
}

function sailable(pts, f, vmgDeg) {
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i].x - pts[i - 1].x, dy = pts[i].y - pts[i - 1].y;
    if (DMath.hypot(dx, dy) < 1e-6) continue;
    if (Math.abs(offWindDeg(f, dx, dy)) < vmgDeg - PATH_NOGO_TOL_DEG) return false;
  }
  return true;
}

// Full plan: { pts, length, tacks, eff (length + tacks × cost), upwind,
// detours, blocked }. p: her position, aim: strategic aim, s: first tack,
// zones: noGoZones() output, map: { width, height } (walls), opts.vmgDeg.
export function planPath(p, aim, windFromDeg, s, zones, map, { vmgDeg = 50, wallMarginM = 9, depth = 0 } = {}) {
  const f = pathWindFrame(windFromDeg);
  const wallC = map ? map.width / 2 - 2 - wallMarginM : null;
  const base = basePath(p, aim, f, s, { vmgDeg, wallC });
  const caps = zoneCaps(zones);
  const inBand = (q) => wallC === null || Math.abs(q.x * f.nx + q.y * f.ny) <= wallC + 2;
  let pts = base.pts, tacks = base.tacks, detours = 0, blocked = false;
  // Corners of the base polyline before leg i (each a tack on a beat); a
  // base path that starts on the other tack counts that tack too.
  const startTack = base.upwind && base.pts.length > 1 && (offWindDeg(f, base.pts[1].x - p.x, base.pts[1].y - p.y) >= 0 ? 1 : -1) !== s ? 1 : 0;
  const countTacksBefore = (i) => (base.upwind ? i - 1 : 0) + startTack;
  if (caps.length) {
    const out = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const a = out[out.length - 1], b = pts[i];
      const hit = firstHit(a, b, caps);
      if (!hit) { out.push(b); continue; }
      // Astern of a right-of-way boat: the side of the leg her position now
      // (the capsule's near end) is on; leeward: away from the wind.
      const cz = hit.zone.cap;
      const crossA = hit.ux * (cz.a.y - a.y) - hit.uy * (cz.a.x - a.x);
      const astern = crossA >= 0 ? 1 : -1;                         // +1: left of the leg
      const leftIsLeeward = (-hit.uy * f.ux + hit.ux * f.uy) < 0;   // left normal points downwind
      const leeward = leftIsLeeward ? 1 : -1;
      const pref = hit.zone.z.kind === 'row' ? [astern, -astern] : [leeward, -leeward];
      const legAng = Math.abs(offWindDeg(f, hit.ux, hit.uy));
      const onBeat = legAng < vmgDeg + 5;
      let done = null;
      for (const side of pref) {
        // On a beat only the leeward side is sailable, and she stays on the
        // lower, parallel line (hold) and re-plans from its end.
        if (onBeat && side !== leeward) continue;
        const dt = detour(a, b, hit, caps, side, onBeat, inBand);
        if (!dt || !sailable(dt.pts, f, vmgDeg)) continue;
        done = dt;
        break;
      }
      if (!done) { blocked = true; out.push(b); continue; }
      detours++;
      for (let k = 1; k < done.pts.length; k++) out.push(done.pts[k]);
      if (onBeat && depth < 2) {
        const e = out[out.length - 1];
        const legS = offWindDeg(f, hit.ux, hit.uy) >= 0 ? 1 : -1;
        // Re-plan the rest from the end of the parallel stretch, on the same tack.
        const rest = planPath(e, aim, windFromDeg, legS, zones, map, { vmgDeg, wallMarginM, depth: depth + 1 });
        for (let k = 1; k < rest.pts.length; k++) out.push(rest.pts[k]);
        tacks = countTacksBefore(i) + rest.tacks;
        detours += rest.detours;
        blocked = blocked || rest.blocked;
        pts = out;
        const length = polylineLength(pts);
        return { pts, length, tacks, eff: length + tacks * PATH_TACK_COST_M, upwind: base.upwind, detours, blocked, s };
      }
    }
    pts = out;
  }
  const length = polylineLength(pts);
  return { pts, length, tacks, eff: length + tacks * PATH_TACK_COST_M, upwind: base.upwind, detours, blocked, s };
}

// Decimated copy for the scene state (at most PATH_MAX_POINTS, 0.1 m).
export function pathForScene(pts, max = PATH_MAX_POINTS) {
  const q = (v) => Math.round(v * 10) / 10;
  if (!pts || !pts.length) return null;
  let src = pts;
  if (src.length > max) {
    const step = (src.length - 1) / (max - 1);
    const out = [];
    for (let i = 0; i < max; i++) out.push(src[Math.round(i * step)]);
    src = out;
  }
  return src.map((p) => [q(p.x), q(p.y)]);
}
