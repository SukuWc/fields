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
// Target: a point { x, y }, or a line target { kind: 'line', a, b, mid, from }
// (lineTarget: the windward mark, windwardLineTarget; a leeward gate,
// gateMarkLineTarget / segmentLineTarget; the finish, segmentLineTarget): the zig-zag
// still aims at mid, but the path ends where a leg first crosses segment
// a-b (from the 'from' side), so the leg she is on already crossing it is
// a path with 0 tacks.
// Effective length = sailed length + PATH_TACK_COST_M per tack, so the path
// after tacking now (planPath with the other tack) compares with the path on
// her tack: tack only if it is shorter by PATH_TACK_HYST_M (course-bot.js).
// DOM free, DMath only (det-math-guard SIM_FILES).

import { DMath } from './det-math.js';
import { capsuleOutside, zoneCapsule, zoneDanger, meetingDanger, DEFAULT_MIN_DANGER, ZONE_LOOK_S, BOUNDARY_ZONE_CLEAR_M } from './bot-rules.js';

const DEG = 180 / Math.PI;

export const PATH_TACK_COST_M = 10;      // a tack costs this much distance (overlay: "200m + 2*10m")
export const PATH_TACK_HYST_M = 8;       // tack only if the tacked path is this much shorter once she follows a wrap (a duck; 8 m since the tack cost dropped to 10 m, so the ducks in situations 31/34 hold)
export const PATH_TACK_HYST0_M = 5;      // ... and this much otherwise (solo beat: no flip on a tiny wind / aim wiggle)
export const PATH_CLEAR_M = 0.5;         // the wrap hugs a zone at this clearance
export const PATH_BOUNDARY_TURN_M = 0.5; // boundary turning points sit this far inside the boundary danger-zone edge (±halfW)
export const PATH_ACTIVE_M = 10;         // a meeting bends the path only within this far along it (further ones are drawn, ignored)
export const PATH_ACTIVE_HYST_M = 3;     // ... and stays active up to this much further (no flicker at the threshold)
export const PATH_HIT_S = 16;            // row zones are met up to this far ahead along the path
export const PATH_HIT_ROOM_S = 10;   // the mark-room zone only this far ahead
export const PATH_SPEED_MPS = 2.7;       // default speed: time along the path = length / her speed (course-bot.js passes her own, low-passed)
export const PATH_DUCK_MARGIN_S = 0;     // duck: cross her track this long after she has passed it
export const PATH_POLY_N = 18;           // outline samples per end circle
export const PATH_SAMPLE_M = 1;          // zone test / detour sampling step along a leg
export const PATH_MAX_POINTS = 48;       // scene state cap
export const PATH_MAX_TACKS = 12;
export const PATH_NOGO_TOL_DEG = 1;      // a detour heading within this of close-hauled counts as sailable

// Windward-mark line target (course-bot.js courseStep): from LINE_TARGET_LO_M
// to LINE_TARGET_HI_M straight upwind of the mark (it turns with the wind).
// Low end 2 m, not 1 m: a hull crossing d upwind of the mark close-hauled
// (50° off the wind) passes its centreline d·sin 50° from the mark centre,
// so the gap to the 0.5 m mark is 0.77 d − 0.75 m half-beam − 0.5 m: −0.48 m
// at 1 m (a Rule 31 touch), +0.28 m at 2 m (the zig-zag aims at the 4.5 m
// middle; the low end only bounds what still counts as laying it).
export const LINE_TARGET_LO_M = 2;
export const LINE_TARGET_HI_M = 7;
// Below the line's low end its axis is a barrier (the mark) for this far
// further down: a leg that would cross the axis there does not lay the line
// and tacks (a hitch) LINE_HITCH_M before it instead (basePath; course-bot.js
// sailTo 'line hitch').
export const LINE_BARRIER_BELOW_M = 5;
export const LINE_HITCH_M = 8;

// Line target a-b. from: unit normal of the side she must cross it from
// (null: either way). mid: where the zig-zag aims.
// guard: metres of the axis beyond a (away from b) that a leg must not
// cross from the 'from' side (0: none).
export function lineTarget(a, b, from = null, guard = 0) {
  return { kind: 'line', a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y }, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, from: from ? { x: from.x, y: from.y } : null, guard };
}

export function isLineTarget(t) { return !!(t && t.kind === 'line' && t.a && t.b && t.mid); }

// The point a target is aimed at (a line target's middle).
export function targetPoint(t) { return isLineTarget(t) ? t.mid : t; }

// Windward mark at m, wind from windFromDeg, rounded to sideSign (+1 port:
// left to port, so she comes from the right looking upwind, +n): the line
// lo..hi upwind of it, crossed from the rounding side.
export function windwardLineTarget(m, windFromDeg, sideSign, { lo = LINE_TARGET_LO_M, hi = LINE_TARGET_HI_M } = {}) {
  const f = pathWindFrame(windFromDeg);
  const sg = sideSign > 0 ? 1 : sideSign < 0 ? -1 : 0;
  return lineTarget(
    { x: m.x + f.ux * lo, y: m.y + f.uy * lo },
    { x: m.x + f.ux * hi, y: m.y + f.uy * hi },
    sg ? { x: f.nx * sg, y: f.ny * sg } : null,
    lo + LINE_BARRIER_BELOW_M,
  );
}

// Gate / finish line targets (course-bot.js gateLine, finishLine): the
// course's own line between two marks, its ends LINE_END_INSET_M in from
// each mark centre. A hull crossing d from a mark centre at angle th to the
// line passes its centreline d sin th from it, so the gap to the 0.5 m mark
// is d sin th - 0.75 m half-beam - 0.5 m: a beat across a line square to the
// wind (th = 40 deg) leaves +0.68 m at 3 m (-0.29 m at 1.5 m), a run (th =
// 70 deg) +1.57 m. Her bow (the finish counts the bow) is 2 m ahead of her
// centre, at most 2 m along the line, still inside the 3 m inset.
export const LINE_END_INSET_M = 3;
// Turning-back gate (a leeward gate, the next leg back upwind): the half of
// the gate line at the gate mark she rounds, GATE_LINE_LO_M..GATE_LINE_HI_M
// in from it toward the other mark (middle 5 m: the old gate slot,
// course-bot.js ROUND_OFFSET_M).
export const GATE_LINE_LO_M = 3;
export const GATE_LINE_HI_M = 7;

// Line target on segment p1-p2 (gate marks, finish ends), each end inset
// along it (capped so at least 1 m of line is left), crossed from the side
// of unit normal from. mid: the inset segment's middle unless given.
export function segmentLineTarget(p1, p2, from, { insetA = LINE_END_INSET_M, insetB = LINE_END_INSET_M, mid = null } = {}) {
  const ex = p2.x - p1.x, ey = p2.y - p1.y, L = DMath.hypot(ex, ey);
  if (!(L > 1e-6)) return null;
  const tx = ex / L, ty = ey / L;
  const room = Math.max(0, L - 1);
  let ia = Math.max(0, insetA), ib = Math.max(0, insetB);
  if (ia + ib > room) { const k = room / (ia + ib || 1); ia *= k; ib *= k; }
  const t = lineTarget({ x: p1.x + tx * ia, y: p1.y + ty * ia }, { x: p2.x - tx * ib, y: p2.y - ty * ib }, from);
  if (mid && Number.isFinite(mid.x) && Number.isFinite(mid.y)) t.mid = { x: mid.x, y: mid.y };
  return t;
}

// Turning-back gate: from mark M toward the other gate mark O, the stretch
// lo..hi in from M (hi capped at half the gate, lo below it), crossed from
// the side of unit normal from.
export function gateMarkLineTarget(M, O, from, { lo = GATE_LINE_LO_M, hi = GATE_LINE_HI_M } = {}) {
  const L = DMath.hypot(O.x - M.x, O.y - M.y);
  if (!(L > 1e-6)) return null;
  const h = Math.min(hi, L / 2);
  const l = Math.min(lo, Math.max(0, h - 1));
  const tx = (O.x - M.x) / L, ty = (O.y - M.y) / L;
  return lineTarget({ x: M.x + tx * l, y: M.y + ty * l }, { x: M.x + tx * h, y: M.y + ty * h }, from);
}

// Side of the line target's 'from' normal p is on (> 0: the side she must
// cross from; always 1 without one).
export function lineSide(p, line) {
  if (!line.from) return 1;
  return (p.x - line.a.x) * line.from.x + (p.y - line.a.y) * line.from.y;
}

// Does segment p-q cross the line target (from its 'from' side)? The
// fraction along p-q where it does, or null.
export function lineCrossing(p, q, line) {
  const ex = line.b.x - line.a.x, ey = line.b.y - line.a.y;
  const e2 = ex * ex + ey * ey;
  if (!(e2 > 1e-12)) return null;
  // Normal used for the side test: 'from', or the line's own left normal.
  const nx = line.from ? line.from.x : -ey, ny = line.from ? line.from.y : ex;
  const sp = (p.x - line.a.x) * nx + (p.y - line.a.y) * ny;
  const sq = (q.x - line.a.x) * nx + (q.y - line.a.y) * ny;
  if (line.from) { if (!(sp > 0 && sq <= 0)) return null; }
  else if (!((sp > 0 && sq <= 0) || (sp < 0 && sq >= 0))) return null;
  const u = sp / (sp - sq);
  const x = p.x + (q.x - p.x) * u, y = p.y + (q.y - p.y) * u;
  const w = ((x - line.a.x) * ex + (y - line.a.y) * ey) / e2;
  if (w < -1e-9 || w > 1 + 1e-9) return null;
  return u;
}

// Where a leg from p along unit direction d meets the line target's axis
// (from the 'from' side): { D (distance along the leg), h (metres along
// the axis from a toward b: < 0 below the low end) }, or null.
export function lineAxisCrossing(p, d, line) {
  if (!line.from) return null;
  const sp = (p.x - line.a.x) * line.from.x + (p.y - line.a.y) * line.from.y;
  const dn = d.x * line.from.x + d.y * line.from.y;
  if (!(sp > 0) || !(dn < -1e-9)) return null;
  const D = sp / -dn;
  const ex = line.b.x - line.a.x, ey = line.b.y - line.a.y, el = DMath.hypot(ex, ey);
  if (!(el > 1e-9)) return null;
  const h = ((p.x + d.x * D - line.a.x) * ex + (p.y + d.y * D - line.a.y) * ey) / el;
  return { D, h };
}

// Does a leg from p along d cross the axis into the guard below the line
// (the mark: she must not lay that)? { D, h } or null.
export function lineGuardCrossing(p, d, line) {
  if (!(line.guard > 0)) return null;
  const c = lineAxisCrossing(p, d, line);
  return c && c.h < 0 && c.h >= -line.guard ? c : null;
}

// Is point q on the line target's segment (within eps)?
function onLine(q, line, eps = 1e-6) {
  const ex = line.b.x - line.a.x, ey = line.b.y - line.a.y, e2 = ex * ex + ey * ey;
  if (!(e2 > 1e-12)) return false;
  const w = Math.min(1, Math.max(0, ((q.x - line.a.x) * ex + (q.y - line.a.y) * ey) / e2));
  return DMath.hypot(q.x - (line.a.x + ex * w), q.y - (line.a.y + ey * w)) <= eps;
}

// Does a leg from p along unit direction d (up to maxL) cross the line target?
export function legCrossesLine(p, d, line, maxL = 1000) {
  return lineCrossing(p, { x: p.x + d.x * maxL, y: p.y + d.y * maxL }, line) !== null;
}

// Polyline pts cut where it first crosses the line target, or null.
export function cutAtLine(pts, line) {
  for (let i = 1; i < pts.length; i++) {
    const u = lineCrossing(pts[i - 1], pts[i], line);
    if (u === null) continue;
    const a = pts[i - 1], b = pts[i];
    const out = pts.slice(0, i);
    if (u > 1e-9) out.push({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u });
    if (out.length < 2) out.push({ x: a.x, y: a.y });
    return out;
  }
  return null;
}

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

function resolveBoundary(boundary, zones) {
  let b = boundary && Number.isFinite(boundary.x) ? boundary : null;
  if (!b) {
    for (const z of zones || []) {
      if (z && z.kind === 'boundary' && Number.isFinite(z.x)) { b = z; break; }
    }
  }
  if (!b) return null;
  const halfW = Number.isFinite(b.halfW) ? b.halfW : Math.max(0, b.x - BOUNDARY_ZONE_CLEAR_M);
  return {
    x: b.x,
    // Turn PATH_BOUNDARY_TURN_M inside the danger-zone edge, never on it: a
    // turning point exactly on ±halfW can round a few ulps outside and make
    // pathDanger read a phantom boundary hit (danger 4).
    limitX: Math.max(0, halfW - PATH_BOUNDARY_TURN_M),
    yMin: Number.isFinite(b.yMin) ? b.yMin : -Infinity,
    yMax: Number.isFinite(b.yMax) ? b.yMax : Infinity,
  };
}

// Zig-zag / straight base path from p to aim, first leg on tack s.
// opts: { vmgDeg, wallC (half width in n of the sailable band, or null),
// bound ({ limitX, yMin, yMax } virtual room boundary, or null) }.
// target: a point or a line target (the path ends where it first crosses it).
export function basePath(p, target, f, s, opts = {}) {
  const line = isLineTarget(target) ? target : null;
  if (line && Number.isFinite(opts.vmgDeg)) {
    // The beat she is on already crosses the line: that leg, 0 tacks (also
    // above its middle, where the zig-zag to the middle would bear away).
    const d = closeHauledDir(f, s, opts.vmgDeg);
    const u = lineCrossing(p, { x: p.x + d.x * 1000, y: p.y + d.y * 1000 }, line);
    if (u !== null) return { pts: [{ x: p.x, y: p.y }, { x: p.x + d.x * 1000 * u, y: p.y + d.y * 1000 * u }], tacks: 0, upwind: true, lineHit: true };
  }
  const res = basePathTo(p, line ? line.mid : target, f, s, opts);
  if (!line) return res;
  let src = res.pts, hitch = false;
  let cut = cutAtLine(src, line);
  if (!cut && res.upwind) {
    // A leg that would cross the axis just below the line (into the mark)
    // does not lay it: tack LINE_HITCH_M before that (or now) and zig-zag
    // to the line from there on the other tack.
    for (let i = 1; i < src.length; i++) {
      const a = src[i - 1], b = src[i];
      const L = DMath.hypot(b.x - a.x, b.y - a.y);
      if (!(L > 1e-6)) continue;
      const d = { x: (b.x - a.x) / L, y: (b.y - a.y) / L };
      const g = lineGuardCrossing(a, d, line);
      if (!g || g.D > L + 1e-6) continue;
      const t = offWindDeg(f, d.x, d.y) >= 0 ? 1 : -1;
      const back = Math.max(0, g.D - LINE_HITCH_M);
      const H = { x: a.x + d.x * back, y: a.y + d.y * back };
      const rest = basePathTo(H, line.mid, f, -t, opts);
      src = src.slice(0, i);
      if (back > 1e-6) src.push(H);
      for (let k = 1; k < rest.pts.length; k++) src.push(rest.pts[k]);
      hitch = true;
      break;
    }
    cut = cutAtLine(src, line);
  }
  if (!cut) return hitch ? { pts: src, tacks: countTacks(src, f, s), upwind: true } : res;
  // Each turning point (interior point) is a tack; a tack right at p (on /
  // past her layline) has no point of its own.
  return { pts: cut, tacks: res.upwind ? countTacks(cut, f, s) : 0, upwind: res.upwind, lineHit: true };
}

function basePathTo(p, aim, f, s, { vmgDeg, wallC = null, bound = null } = {}) {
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
    // Side wall or virtual room boundary on the side tack t heads for.
    let room = Infinity;
    if (wallC !== null && L1 > 0) {
      const c = q.x * f.nx + q.y * f.ny;
      const rw = (t * wallC - c) / (t * sinV);        // distance to the wall along d
      if (rw > 0.5 && rw < room) room = rw;
    }
    if (bound && L1 > 0 && Math.abs(d.x) > 1e-6) {
      const sx = d.x > 0 ? 1 : -1;
      const rb = (sx * bound.limitX - q.x) / d.x;
      if (rb > 0.5 && rb < room) {
        const yb = q.y + d.y * rb;
        if (yb >= bound.yMin && yb <= bound.yMax) room = rb;
      }
    }
    if (room < L1 && room > 0.5) {
      q = { x: q.x + d.x * room, y: q.y + d.y * room };
      pts.push(q);
      t = -t; tacks++;
      continue;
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
  for (const z of zones || []) if (z && z.kind !== 'wall' && z.kind !== 'boundary' && Number.isFinite(z.x) && Number.isFinite(z.r)) out.push({ z, cap: zoneCapsule(z), poly: null });
  return out;
}

// Does polyline pts enter any zone with danger strictly greater than maxAllowed
// (relative to starting point p0, so already-inside points only count when
// getting deeper)?
function polylineExceedsDanger(pts, zones, maxAllowed, p0) {
  const higher = [];
  for (const z of zones || []) {
    if (!z || zoneDanger(z) <= maxAllowed) continue;
    if (z.kind === 'boundary') {
      const yMin = Number.isFinite(z.yMin) ? z.yMin : -Infinity;
      const yMax = Number.isFinite(z.yMax) ? z.yMax : Infinity;
      const out0 = p0.y >= yMin && p0.y <= yMax ? Math.abs(p0.x) - z.halfW : -Infinity;
      higher.push({ kind: 'boundary', z, yMin, yMax, out0 });
    } else if (z.kind === 'wall') {
      const out0 = Math.max(Math.abs(p0.x) - z.halfW, Math.abs(p0.y) - z.halfH);
      higher.push({ kind: 'wall', z, out0 });
    } else if (Number.isFinite(z.x) && Number.isFinite(z.r)) {
      const cap = zoneCapsule(z);
      higher.push({ kind: 'cap', z, cap, d0: capsuleOutside(p0, cap) });
    }
  }
  if (!higher.length) return false;
  const hitPt = (q) => {
    for (const h of higher) {
      if (h.kind === 'boundary') {
        if (q.y >= h.yMin && q.y <= h.yMax) {
          const out = Math.abs(q.x) - h.z.halfW;
          if (out > 0 && out > h.out0 + 1e-6) return true;
        }
      } else if (h.kind === 'wall') {
        const out = Math.max(Math.abs(q.x) - h.z.halfW, Math.abs(q.y) - h.z.halfH);
        if (out > 0 && out > h.out0 + 1e-6) return true;
      } else {
        const d = capsuleOutside(q, h.cap);
        if (d < 0 && d < h.d0 - 1e-6) return true;
      }
    }
    return false;
  };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const L = DMath.hypot(b.x - a.x, b.y - a.y);
    const n = Math.max(1, Math.ceil(L / PATH_SAMPLE_M));
    for (let k = 1; k <= n; k++) {
      const u = k / n;
      if (hitPt({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u })) return true;
    }
  }
  return false;
}

// Danger evaluation along a planned polyline: { maxDanger, dangerCost }.
// Checks static higher-danger zones (boundary, wall) and time-aware dynamic
// zones (room, row) within PATH_HIT_S and the activation range.
export function pathDanger(pts, zones, { speed = PATH_SPEED_MPS, dist0 = 0, active = null, range = PATH_ACTIVE_M, minDanger = DEFAULT_MIN_DANGER } = {}) {
  if (!pts || pts.length < 2 || !zones || !zones.length) return { maxDanger: 0, dangerCost: 0 };
  const p0 = pts[0];
  const statics = [];
  const dynamics = [];
  for (const z of zones) {
    if (!z) continue;
    const d = zoneDanger(z);
    if (z.kind === 'boundary') {
      if (d < minDanger) continue;
      const yMin = Number.isFinite(z.yMin) ? z.yMin : -Infinity;
      const yMax = Number.isFinite(z.yMax) ? z.yMax : Infinity;
      const out0 = p0.y >= yMin && p0.y <= yMax ? Math.abs(p0.x) - z.halfW : -Infinity;
      statics.push({ kind: 'boundary', z, d, yMin, yMax, out0 });
    } else if (z.kind === 'wall') {
      if (d < minDanger) continue;
      const out0 = Math.max(Math.abs(p0.x) - z.halfW, Math.abs(p0.y) - z.halfH);
      statics.push({ kind: 'wall', z, d, out0 });
    } else if (Number.isFinite(z.x) && Number.isFinite(z.r)) {
      // Time-matched meeting circle: level 2 for a right-of-way boat.
      const md = meetingDanger(z);
      if (md < minDanger) continue;
      dynamics.push({ z, d: md, key: zoneKey(z) });
    }
  }
  let maxDanger = 0;
  let dangerCost = 0;
  let along = dist0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const L = DMath.hypot(b.x - a.x, b.y - a.y);
    if (!(L > 1e-6)) continue;
    const n = Math.max(1, Math.ceil(L / PATH_SAMPLE_M));
    const stepL = L / n;
    for (let k = 1; k <= n; k++) {
      const u = k / n;
      const x = a.x + (b.x - a.x) * u, y = a.y + (b.y - a.y) * u;
      const distHere = along + stepL * k;
      const t = distHere / speed;
      let sampleD = 0;
      for (const s of statics) {
        if (s.kind === 'boundary') {
          if (y >= s.yMin && y <= s.yMax) {
            const out = Math.abs(x) - s.z.halfW;
            if (out > 0 && out > s.out0 + 1e-6 && s.d > sampleD) sampleD = s.d;
          }
        } else {
          const out = Math.max(Math.abs(x) - s.z.halfW, Math.abs(y) - s.z.halfH);
          if (out > 0 && out > s.out0 + 1e-6 && s.d > sampleD) sampleD = s.d;
        }
      }
      if (t > 0.05 && t <= PATH_HIT_S) {
        const tt = t < ZONE_LOOK_S ? t : ZONE_LOOK_S;
        for (const dyn of dynamics) {
          const z = dyn.z;
          if (z.kind === 'room' && t > PATH_HIT_ROOM_S) continue;
          if (distHere > range + (active && active[dyn.key] ? PATH_ACTIVE_HYST_M : 0)) continue;
          const r = z.r + ((Number.isFinite(z.r2) ? z.r2 : z.r) - z.r) * tt / ZONE_LOOK_S;
          const cx = z.x + (z.vx || 0) * t, cy = z.y + (z.vy || 0) * t;
          if (DMath.hypot(x - cx, y - cy) < r && dyn.d > sampleD) sampleD = dyn.d;
        }
      }
      if (sampleD > 0) {
        if (sampleD > maxDanger) maxDanger = sampleD;
        dangerCost += stepL * sampleD * sampleD * 10;
      }
    }
    along += L;
  }
  return { maxDanger, dangerCost };
}

// Pick the best candidate path: lowest maxDanger first, then lowest
// danger-weighted effective length (dangerEff), then plain eff.
export function chooseBestPath(candidates) {
  let best = null;
  for (const c of candidates || []) {
    if (!c) continue;
    if (!best) { best = c; continue; }
    const mdA = Number.isFinite(c.maxDanger) ? c.maxDanger : 0;
    const mdB = Number.isFinite(best.maxDanger) ? best.maxDanger : 0;
    if (mdA !== mdB) { if (mdA < mdB) best = c; continue; }
    const deA = Number.isFinite(c.dangerEff) ? c.dangerEff : c.eff;
    const deB = Number.isFinite(best.dangerEff) ? best.dangerEff : best.eff;
    if (deA < deB) best = c;
  }
  return best;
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

// Key of a zone's boat (the committed side / activation memory).
function zoneKey(z) { return z.other != null ? String(z.other) : 'mark'; }

// First meeting of segment a-b with a zone, time aware: at path distance
// dist0 + sd (time t = that / PATH_SPEED_MPS, up to PATH_HIT_S) the zone's
// boat is at z + v t with radius rA + (rB - rA) min(t, ZONE_LOOK_S) /
// ZONE_LOOK_S; a meeting is within that radius plus PATH_CLEAR_M. Returns
// { sd, zone, L, ux, uy, cx, cy, r }: where she will be then and her radius.
function firstHit(a, b, caps, dist0, speed = PATH_SPEED_MPS, active = null, range = PATH_ACTIVE_M, minDanger = DEFAULT_MIN_DANGER) {
  const L = DMath.hypot(b.x - a.x, b.y - a.y);
  if (!(L > 1e-6)) return null;
  const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
  const n = Math.max(1, Math.ceil(L / PATH_SAMPLE_M));
  for (let i = 0; i <= n; i++) {
    const sd = L * i / n;
    const t = (dist0 + sd) / speed;
    if (t > PATH_HIT_S) break;
    const tt = t < ZONE_LOOK_S ? t : ZONE_LOOK_S;
    const px = a.x + ux * sd, py = a.y + uy * sd;
    for (const c of caps) {
      const z = c.z;
      if (meetingDanger(z) < minDanger) continue;   // level-1 meeting circles are ignored by default
      if (z.kind === 'room' && t > PATH_HIT_ROOM_S) continue;
      // Only a meeting within the activation range along the path counts.
      if (dist0 + sd > range + (active && active[zoneKey(z)] ? PATH_ACTIVE_HYST_M : 0)) continue;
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
// detours, blocked, s, line, lineHit }. p: her position, aim: strategic aim
// (a point or a line target: the path ends where it crosses it), s: first tack,
// zones: noGoZones() output, map: { width, height } (walls).
export function planPath(p, aim, windFromDeg, s, zones, map, { vmgDeg = 50, wallMarginM = 9, boundary = null, depth = 0, dist0 = 0, speed = PATH_SPEED_MPS, sides = null, active = null, range = PATH_ACTIVE_M, minDanger = DEFAULT_MIN_DANGER } = {}) {
  const f = pathWindFrame(windFromDeg);
  const wallC = map ? map.width / 2 - 2 - wallMarginM : null;
  const bound = resolveBoundary(boundary, zones);
  const base = basePath(p, aim, f, s, { vmgDeg, wallC, bound });
  const caps = zoneCaps(zones).filter((c) => meetingDanger(c.z) >= minDanger);
  let pts = base.pts, detours = 0, blocked = false;
  const usedSides = {}, usedActive = {};
  if (caps.length) {
    const out = [pts[0]];
    let dist = dist0;
    let done = false;
    for (let i = 1; i < pts.length && !done; i++) {
      const a = out[out.length - 1], b = pts[i];
      const hit = firstHit(a, b, caps, dist, speed, active, range, minDanger);
      if (!hit) { out.push(b); dist += DMath.hypot(b.x - a.x, b.y - a.y); continue; }
      // Where she will be when the path reaches her, not the whole capsule:
      // the wrap goes round that circle (her radius then plus the clearance).
      if (hit.sd < 0.5) { out.push(b); dist += hit.L; continue; }   // already in it: keep-clear acts
      // Plan against her track line (fixed in space while she holds her
      // course): the circle is where she will be when this leg reaches her
      // track, plus PATH_DUCK_MARGIN_S, so a lower aim only slides the
      // crossing point along the track (no oscillating meeting point).
      let mc = { x: hit.cx, y: hit.cy, r: hit.r };
      const zz = hit.zone.z;
      const vv = DMath.hypot(zz.vx || 0, zz.vy || 0);
      if (zz.kind === 'row' && vv > 0.3) {
        const den = hit.ux * zz.vy - hit.uy * zz.vx;
        if (Math.abs(den) > 1e-6 * vv) {
          // a + u s = z + v tau
          const dx = zz.x - a.x, dy = zz.y - a.y;
          const sx = (dx * zz.vy - dy * zz.vx) / den;
          const tau = (dx * hit.uy - dy * hit.ux) / den;
          if (sx > 0 && tau > 0) {
            const tp = (dist + sx) / speed + PATH_DUCK_MARGIN_S;
            if (tp <= PATH_HIT_S + 2) {
              const tt = tp < ZONE_LOOK_S ? tp : ZONE_LOOK_S;
              mc = { x: zz.x + zz.vx * tp, y: zz.y + zz.vy * tp, r: zz.r + ((Number.isFinite(zz.r2) ? zz.r2 : zz.r) - zz.r) * tt / ZONE_LOOK_S };
            }
          }
        }
      }
      // Wrapped: her swept circle from the first meeting (hit) to that track
      // crossing (both on her track line), so the approach to her stern is
      // clear at every time in between too.
      const circ = { a: { x: hit.cx, y: hit.cy }, b: { x: mc.x, y: mc.y }, rA: hit.r, rB: mc.r };
      const poly = zonePolygon(circ, PATH_CLEAR_M + 0.1);
      const legA = offWindDeg(f, hit.ux, hit.uy);
      const beatLeg = base.upwind && Math.abs(legA) < vmgDeg + 5;
      const t = beatLeg ? (legA >= 0 ? 1 : -1) : 0;
      // Astern: the side her stern is on (she moves toward the path's left
      // when cross(path, v) > 0, so her stern is to the right).
      const crossV = hit.ux * (hit.zone.z.vy || 0) - hit.uy * (hit.zone.z.vx || 0);
      const astern = crossV > 0 ? -1 : 1;
      const leeward = (-hit.uy * f.ux + hit.ux * f.uy) < 0 ? 1 : -1;
      let pref = hit.zone.z.kind === 'row' ? [astern, -astern] : [leeward, -leeward];
      // Commit: the side she wrapped this boat on last step stays first.
      const key = zoneKey(hit.zone.z);
      if (sides && (sides[key] === 1 || sides[key] === -1)) pref = [sides[key], -sides[key]];
      const dZone = meetingDanger(hit.zone.z);
      let chosen = 0;
      let wrap = null;
      for (const side of pref) {
        const cand = wrapZone(a, poly, side, t, f, vmgDeg, (E) => {
          // The zig-zag (or straight line) from E must start clear of her.
          const nb = basePath(E, aim, f, t || s, { vmgDeg, wallC, bound });
          if (nb.pts.length < 2) return true;
          if (!beatLeg && !stepSailable(E, nb.pts[1], f, vmgDeg, 0)) return false;
          return segmentClear(E, nb.pts[1], [{ cap: circ }]);
        });
        // Never wrap a lower-danger zone into a higher-danger zone (e.g. a
        // level-2 right-of-way boat across a level-4 room boundary or wall).
        if (cand && !polylineExceedsDanger(cand.pts, zones, dZone, a)) { wrap = cand; chosen = side; break; }
      }
      if (!wrap) { blocked = true; out.push(b); dist += hit.L; continue; }
      usedSides[key] = chosen;
      usedActive[key] = 1;
      detours++;
      for (let k = 1; k < wrap.pts.length; k++) out.push(wrap.pts[k]);
      for (let k = 1; k < wrap.pts.length; k++) dist += DMath.hypot(wrap.pts[k].x - wrap.pts[k - 1].x, wrap.pts[k].y - wrap.pts[k - 1].y);
      const E = wrap.exit;
      if (depth < 3) {
        const rest = planPath(E, aim, windFromDeg, t || s, zones, map, { vmgDeg, wallMarginM, boundary, depth: depth + 1, dist0: dist, speed, sides, active, range, minDanger });
        Object.assign(usedSides, rest.sides);
        Object.assign(usedActive, rest.active);
        for (let k = 1; k < rest.pts.length; k++) out.push(rest.pts[k]);
        detours += rest.detours;
        blocked = blocked || rest.blocked;
      } else {
        // Depth limit: the plain zig-zag from the exit on (never a straight
        // line through the no-go angle, which would look shorter).
        const nb = basePath(E, aim, f, t || s, { vmgDeg, wallC, bound });
        for (let k = 1; k < nb.pts.length; k++) out.push(nb.pts[k]);
      }
      done = true;
    }
    pts = out;
  }
  const length = polylineLength(pts);
  const tacks = base.upwind ? countTacks(pts, f, s) : 0;
  // Where she meets each boat with a zone (closest approach along this path,
  // same timing and radius as the planning check): the drawn meeting circle.
  // A line target: wraps and detours re-plan to the mid, so cut there too.
  if (isLineTarget(aim) && pts.length > 2) { const cut = cutAtLine(pts, aim); if (cut) pts = cut; }
  const lineHit = isLineTarget(aim) && pts.length >= 2 && onLine(pts[pts.length - 1], aim);
  const meets = depth === 0 ? meetings(pts, zones, speed, dist0, usedActive, active, range, minDanger) : [];
  if (meets.some((m) => m.conflict)) blocked = true;
  const eff = length + tacks * PATH_TACK_COST_M;
  const pd = depth === 0 ? pathDanger(pts, zones, { speed, dist0, active: usedActive, range, minDanger }) : { maxDanger: 0, dangerCost: 0 };
  if (pd.maxDanger > 0) blocked = true;
  return { pts, length, tacks, eff, maxDanger: pd.maxDanger, dangerEff: eff + pd.dangerCost, upwind: base.upwind, detours, blocked, s, sides: usedSides, active: usedActive, meets, line: isLineTarget(aim), lineHit };
}

// Closest approach of the path (arrival time = distance / speed) to each
// moving zone's boat (holding course and speed), within PATH_HIT_S: { x, y
// (her position then), r (her radius then: rA -> rB over ZONE_LOOK_S), gap
// (centre distance - r), t, ox, oy (our point then), other, conflict (gap < 0) }.
export function meetings(pts, zones, speed = PATH_SPEED_MPS, dist0 = 0, used = null, prev = null, range = PATH_ACTIVE_M, minDanger = DEFAULT_MIN_DANGER) {
  const out = [];
  for (const z of zones || []) {
    if (!z || z.kind !== 'row' || !Number.isFinite(z.x)) continue;
    if (z.stationary) continue;   // Rule 11 / 12: the stationary D2 circle itself, no meeting circle
    if (meetingDanger(z) < minDanger) continue;
    let best = null, along = dist0, d0 = null;
    for (let i = 1; i < pts.length && !(best && best.stop); i++) {
      const L = DMath.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      const n = Math.max(1, Math.ceil(L / 0.5));
      for (let k = i === 1 ? 0 : 1; k <= n; k++) {
        const t = (along + L * k / n) / speed;
        if (t > PATH_HIT_S) { if (best) best.stop = true; break; }
        const ox = pts[i - 1].x + (pts[i].x - pts[i - 1].x) * k / n, oy = pts[i - 1].y + (pts[i].y - pts[i - 1].y) * k / n;
        const tt = t < ZONE_LOOK_S ? t : ZONE_LOOK_S;
        const r = z.r + ((Number.isFinite(z.r2) ? z.r2 : z.r) - z.r) * tt / ZONE_LOOK_S;
        const x = z.x + z.vx * t, y = z.y + z.vy * t;
        const gap = DMath.hypot(ox - x, oy - y) - r;
        if (gap < 0 && t > 0.05 && d0 === null) d0 = along + L * k / n;
        if (!best || gap < best.gap) best = { x, y, r, gap, t, ox, oy, d: along + L * k / n };
      }
      along += L;
    }
    if (best) {
      const key = zoneKey(z), lim = range + (prev && prev[key] ? PATH_ACTIVE_HYST_M : 0);
      const raw = best.gap < 0 && best.t > 0.05;
      // conflict: the path still meets her inside the activation range
      // (the keep-clear layer acts); far: beyond it, drawn but ignored.
      out.push({ x: best.x, y: best.y, r: best.r, gap: best.gap, t: best.t, ox: best.ox, oy: best.oy, other: z.other, d: best.d, danger: meetingDanger(z), wrapped: !!(used && used[key]), conflict: raw && d0 !== null && d0 <= lim, far: !(used && used[key]) && best.d - dist0 > lim });
    }
  }
  return out;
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
