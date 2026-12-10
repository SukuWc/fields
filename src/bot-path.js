// Per-bot path planner (course-bot.js; debug draw scene-state.js pth / ptk).
// Each bot plans from its own state only: a polyline from her position to
// her strategic aim (mark, layline or start target), re-planned every step.
//   - aim upwind (inside the no-go angle, closer than UPWIND_VMG_DEG to the
//     wind): a zig-zag at the upwind VMG angle, first on her current tack to
//     the layline, then the other tack to the aim; a leg that would run past
//     a side wall (WALL_MARGIN_M inside it) tacks there instead;
//   - otherwise (reach / run, for now): straight at the aim;
//   - an exclusion zone (bot-rules.js noGoZones: right-of-way capsules,
//     mark-room circle) that the path meets (the zone's boat is there when
//     she is: the zone circle moves along its boat's velocity, radius
//     growing from rA to rB over ZONE_LOOK_S) is wrapped tightly: a tangent
//     line from the path to the zone outline, along the outline (the
//     capsule inflated by PATH_CLEAR_M, a convex polygon) and off it at the
//     first point from which the zig-zag toward the aim is clear again; the
//     rest of the path is re-planned from there. Sides: astern (the side of
//     the boat's position now) first for a right-of-way boat, leeward first
//     for mark-room; a side counts only if every step of the wrap is
//     sailable (never inside the no-go angle, on a beat never on the other
//     tack). Neither: path.blocked (the keep-clear layer handles it).
// Effective length = sailed length + PATH_TACK_COST_M per tack, so the path
// after tacking now (planPath with the other tack) compares with the path on
// her tack: tack only if it is shorter by PATH_TACK_HYST_M (course-bot.js).
// DOM free, DMath only (det-math-guard SIM_FILES).

import { DMath } from './det-math.js';
import { capsuleOutside, zoneCapsule, ZONE_LOOK_S } from './bot-rules.js';

const DEG = 180 / Math.PI;

export const PATH_TACK_COST_M = 15;      // a tack costs about this much distance (≈ 5 s at 2.7 m/s)
export const PATH_TACK_HYST_M = 5;       // tack only if the tacked path is this much shorter once she follows a wrap (a duck)
export const PATH_TACK_HYST0_M = 1;      // ... and this much otherwise (a decision between a duck and a tack is near a tie)
export const PATH_CLEAR_M = 0.5;         // the wrap hugs a zone at this clearance
export const PATH_HIT_S = 16;            // row zones are met up to this far ahead along the path
export const PATH_HIT_ROOM_S = 10;   // the mark-room zone only this far ahead
export const PATH_SPEED_MPS = 2.7;       // time along the path = length / this (when the zone's boat is where)
export const PATH_POLY_N = 18;           // outline samples per end circle
export const PATH_SAMPLE_M = 1;          // zone test / detour sampling step along a leg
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
  for (const z of zones || []) if (z && z.kind !== 'wall' && Number.isFinite(z.x) && Number.isFinite(z.r)) out.push({ z, cap: zoneCapsule(z), poly: null });
  return out;
}

// Convex hull (CCW) of points, monotone chain.
function convexHull(pts) {
  const p = pts.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y));
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lo = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 1e-9) lo.pop(); lo.push(q); }
  const up = [];
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 1e-9) up.pop(); up.push(q); }
  lo.pop(); up.pop();
  return lo.concat(up);
}

// The zone outline (the capsule bot-rules.js capsuleOutside tests: end
// circles rA at a, rB at b, joined by their widest points) inflated by off.
export function zonePolygon(cap, off) {
  const L = DMath.hypot(cap.b.x - cap.a.x, cap.b.y - cap.a.y);
  const ang = L > 1e-6 ? DMath.atan2(cap.b.y - cap.a.y, cap.b.x - cap.a.x) : 0;
  const pts = [];
  const n = PATH_POLY_N;
  for (let k = 0; k <= n; k++) {
    const t = ang + Math.PI / 2 - Math.PI * k / n;
    pts.push({ x: cap.b.x + (cap.rB + off) * DMath.cos(t), y: cap.b.y + (cap.rB + off) * DMath.sin(t) });
  }
  for (let k = 0; k <= n; k++) {
    const t = ang - Math.PI / 2 - Math.PI * k / n;
    pts.push({ x: cap.a.x + (cap.rA + off) * DMath.cos(t), y: cap.a.y + (cap.rA + off) * DMath.sin(t) });
  }
  return convexHull(pts);
}

function clearOf(p, caps, margin) {
  for (const c of caps) if (capsuleOutside(p, c.cap) < margin) return false;
  return true;
}

// First meeting of segment a-b with a zone, time aware: at path distance
// dist0 + sd (time t = that / PATH_SPEED_MPS, up to PATH_HIT_S) the zone's
// boat is at z + v t with radius rA + (rB - rA) min(t, ZONE_LOOK_S) /
// ZONE_LOOK_S; a meeting is within that radius plus PATH_CLEAR_M. Returns
// { sd, zone, L, ux, uy, cx, cy, r }: where she will be then and her radius.
function firstHit(a, b, caps, dist0) {
  const L = DMath.hypot(b.x - a.x, b.y - a.y);
  if (!(L > 1e-6)) return null;
  const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
  const n = Math.max(1, Math.ceil(L / PATH_SAMPLE_M));
  for (let i = 0; i <= n; i++) {
    const sd = L * i / n;
    const t = (dist0 + sd) / PATH_SPEED_MPS;
    if (t > PATH_HIT_S) break;
    const tt = t < ZONE_LOOK_S ? t : ZONE_LOOK_S;
    const px = a.x + ux * sd, py = a.y + uy * sd;
    for (const c of caps) {
      const z = c.z;
      if (z.kind === 'room' && t > PATH_HIT_ROOM_S) continue;
      const r = z.r + ((Number.isFinite(z.r2) ? z.r2 : z.r) - z.r) * tt / ZONE_LOOK_S;
      const cx = z.x + z.vx * t, cy = z.y + z.vy * t;
      if (DMath.hypot(px - cx, py - cy) < r + PATH_CLEAR_M) return { sd, zone: c, L, ux, uy, cx, cy, r };
    }
  }
  return null;
}

// Is a step from p to q sailable? On a beat (tack t = +1 / -1) she needs the
// close-hauled angle or more on tack t; otherwise just not inside the no-go angle.
function stepSailable(p, q, f, vmgDeg, t) {
  const dx = q.x - p.x, dy = q.y - p.y;
  if (DMath.hypot(dx, dy) < 1e-6) return true;
  const a = offWindDeg(f, dx, dy);
  if (t !== 0) return t * a >= vmgDeg - PATH_NOGO_TOL_DEG && t * a <= 178;
  return Math.abs(a) >= vmgDeg - PATH_NOGO_TOL_DEG;
}

function segmentClear(a, b, caps) {
  const L = DMath.hypot(b.x - a.x, b.y - a.y);
  const n = Math.max(1, Math.ceil(L / PATH_SAMPLE_M));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    if (!clearOf({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, caps, PATH_CLEAR_M - 0.05)) return false;
  }
  return true;
}

function wrapAngle(a) { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; }

// Wrap zone c from a on side sd (+1: pass on the left of it, the zone to
// her right) with tack t (0: not a beat): [a, tangent point, ...outline
// points..., exit] and the exit point, or null. exitOk(E): is the path from
// E onward clear and sailable.
function wrapZone(a, poly, sd, t, f, vmgDeg, exitOk) {
  const n = poly.length;
  let cx = 0, cy = 0;
  for (const q of poly) { cx += q.x; cy += q.y; }
  cx /= n; cy /= n;
  const th0 = DMath.atan2(cy - a.y, cx - a.x);
  let kl = 0, kr = 0, relL = -Infinity, relR = Infinity;
  for (let k = 0; k < n; k++) {
    const rel = wrapAngle(DMath.atan2(poly[k].y - a.y, poly[k].x - a.x) - th0);
    if (rel > relL) { relL = rel; kl = k; }
    if (rel < relR) { relR = rel; kr = k; }
  }
  if (relL - relR >= Math.PI - 1e-6) return null;      // inside / on the outline
  let k = sd > 0 ? kl : kr;
  const dir = sd > 0 ? -1 : 1;                           // CCW polygon: the zone on her right = clockwise
  const pts = [a];
  if (!stepSailable(a, poly[k], f, vmgDeg, t)) return null;
  for (let steps = 0; steps <= n; steps++) {
    const q = poly[k];
    pts.push({ x: q.x, y: q.y });
    if (exitOk(q)) return { pts, exit: q };
    const k2 = (k + dir + n) % n;
    if (!stepSailable(q, poly[k2], f, vmgDeg, t)) return null;
    k = k2;
  }
  return null;
}

function countTacks(pts, f, s) {
  let tacks = 0, prev = s;
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i].x - pts[i - 1].x, dy = pts[i].y - pts[i - 1].y;
    if (DMath.hypot(dx, dy) < 1e-6) continue;
    const a = offWindDeg(f, dx, dy);
    if (Math.abs(a) >= 90) continue;                    // bearing away past beam: not a tack
    const sg = a >= 0 ? 1 : -1;
    if (sg !== prev) tacks++;
    prev = sg;
  }
  return tacks;
}

// Full plan: { pts, length, tacks, eff (length + tacks x cost), upwind,
// detours, blocked, s }. p: her position, aim: strategic aim, s: first tack,
// zones: noGoZones() output, map: { width, height } (walls).
export function planPath(p, aim, windFromDeg, s, zones, map, { vmgDeg = 50, wallMarginM = 9, depth = 0, dist0 = 0 } = {}) {
  const f = pathWindFrame(windFromDeg);
  const wallC = map ? map.width / 2 - 2 - wallMarginM : null;
  const base = basePath(p, aim, f, s, { vmgDeg, wallC });
  const caps = zoneCaps(zones);
  let pts = base.pts, detours = 0, blocked = false;
  if (caps.length) {
    const out = [pts[0]];
    let dist = dist0;
    let done = false;
    for (let i = 1; i < pts.length && !done; i++) {
      const a = out[out.length - 1], b = pts[i];
      const hit = firstHit(a, b, caps, dist);
      if (!hit) { out.push(b); dist += DMath.hypot(b.x - a.x, b.y - a.y); continue; }
      // Where she will be when the path reaches her, not the whole capsule:
      // the wrap goes round that circle (her radius then plus the clearance).
      if (hit.sd < 0.5) { out.push(b); dist += hit.L; continue; }   // already in it: keep-clear acts
      const circ = { a: { x: hit.cx, y: hit.cy }, b: { x: hit.cx, y: hit.cy }, rA: hit.r, rB: hit.r };
      const poly = zonePolygon(circ, PATH_CLEAR_M + 0.1);
      const legA = offWindDeg(f, hit.ux, hit.uy);
      const beatLeg = base.upwind && Math.abs(legA) < vmgDeg + 5;
      const t = beatLeg ? (legA >= 0 ? 1 : -1) : 0;
      // Astern: the side her stern is on (she moves toward the path's left
      // when cross(path, v) > 0, so her stern is to the right).
      const crossV = hit.ux * (hit.zone.z.vy || 0) - hit.uy * (hit.zone.z.vx || 0);
      const astern = crossV > 0 ? -1 : 1;
      const leeward = (-hit.uy * f.ux + hit.ux * f.uy) < 0 ? 1 : -1;
      const pref = hit.zone.z.kind === 'row' ? [astern, -astern] : [leeward, -leeward];
      let wrap = null;
      for (const side of pref) {
        wrap = wrapZone(a, poly, side, t, f, vmgDeg, (E) => {
          // The zig-zag (or straight line) from E must start clear of her.
          const nb = basePath(E, aim, f, t || s, { vmgDeg, wallC });
          if (nb.pts.length < 2) return true;
          if (!beatLeg && !stepSailable(E, nb.pts[1], f, vmgDeg, 0)) return false;
          return segmentClear(E, nb.pts[1], [{ cap: circ }]);
        });
        if (wrap) break;
      }
      if (!wrap) { blocked = true; out.push(b); dist += hit.L; continue; }
      detours++;
      for (let k = 1; k < wrap.pts.length; k++) out.push(wrap.pts[k]);
      for (let k = 1; k < wrap.pts.length; k++) dist += DMath.hypot(wrap.pts[k].x - wrap.pts[k - 1].x, wrap.pts[k].y - wrap.pts[k - 1].y);
      const E = wrap.exit;
      if (depth < 3) {
        const rest = planPath(E, aim, windFromDeg, t || s, zones, map, { vmgDeg, wallMarginM, depth: depth + 1, dist0: dist });
        for (let k = 1; k < rest.pts.length; k++) out.push(rest.pts[k]);
        detours += rest.detours;
        blocked = blocked || rest.blocked;
      } else {
        // Depth limit: the plain zig-zag from the exit on (never a straight
        // line through the no-go angle, which would look shorter).
        const nb = basePath(E, aim, f, t || s, { vmgDeg, wallC });
        for (let k = 1; k < nb.pts.length; k++) out.push(nb.pts[k]);
      }
      done = true;
    }
    pts = out;
  }
  const length = polylineLength(pts);
  const tacks = base.upwind ? countTacks(pts, f, s) : 0;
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
