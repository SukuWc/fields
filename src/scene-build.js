import { PATH_TACK_COST_M } from './bot-path.js';
// Client side of the scene: builds everything the renderer draws (guide
// segments, labels, body outlines) from the compact state and statics the
// host sends (scene-state.js). The same code runs in every host mode
// (local, worker, server), so they look the same. The drawing functions are
// the ones the Sim objects use (boat-draw.js, mark.js markGuides, start.js,
// course.js, finish.js, boundary.js, rules.js, mark-touch.js); here they get
// plain state instead of live objects.
//
// buildScene(state, statics, view) → { guides, bodies, hud, rowCircles? }
import { unionMaskBorderLines, RefinementDomain } from './boltzmann.js';
import { windArrowSegments } from './wind.js';
import { signedDeg } from './instrument-readout.js';
import { windTowardDeg } from './wind-arrow.js';
import { boatGuides } from './boat-draw.js';
import { boatColor } from './boat-colors.js';
import { ghostGuide, ghostDrawn } from './finish-ghost.js';
import { markGuides, MARK_RADIUS } from './mark.js';
import { startGuidesFromState } from './start.js';
import { courseGuidesFromState } from './course.js';
import { finishGuidesFromState, finishPlaceMap } from './finish.js';
import { boundaryGuides } from './boundary.js';
import { rowCircles, rowOutlineColors, rowPovId } from './row-outline.js';
import {
  contactGuidesFromState,
  pairBoatsFromState,
  pairGuidesFromState,
  penaltyGuidesFromState,
} from './rules.js';
import { hudFromState } from './hud.js';
import { markTouchGuidesFromState } from './mark-touch.js';
import { ladderGuidesFromState, laylineGuidesFromState } from './ladder-lines.js';
import { gustGuidesFromState } from './gusts.js';

// Smooth circle per boat disk. A field island has a mask and no disk, so
// only its staircase is drawn. The light staircase is the union of every
// mask at that level: overlapping boats share one border, and a detached
// curl island keeps its own outline. A rectangle with no disk and no mask
// still uses its four sides. domains: RefinementDomain or DomainOutline;
// bm: { width, height, resolution, amrMode }.
export function pushRefinementGuides(guides, domains, bm) {
  const masked = [];
  for (const domain of domains) {
    if (domain.mask && !domain.disk) {
      masked.push(domain);
      continue;
    }
    // Auto layout: only the finest boat level has a fixed disk. A coarser
    // level's disk is just its grading-shell floor, so its circle is not
    // drawn; its real extent is the mask outline below.
    const shellOnly = bm.amrMode === 'auto' && domain.disk && domain.domains.length > 0;
    for (const seg of shellOnly ? [] : domain.worldBorderLines(bm)) {
      if (domain.disk && seg.dim) continue;
      guides.push({
        color: seg.dim ? 0x8899aa : 0x000000,
        opacity: seg.dim ? 0.35 : 1,
        type: 'guide',
        refine: true,
        x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2,
      });
    }
    if (domain.disk) masked.push(domain);
  }
  for (const seg of unionMaskBorderLines(masked, bm)) {
    // Full-opacity light line: the 0.35 gray sat on the dark speed field
    // and the merged border could not be told from the black per-boat circles.
    guides.push({ color: 0x9ad0ff, opacity: 1, type: 'guide', refine: true, x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2 });
  }
  const children = [];
  for (const domain of domains) children.push(...domain.domains);
  if (children.length) pushRefinementGuides(guides, children, bm);
}

// Run lengths (scene-state.js encodeMaskRuns) → mask.
export function decodeMaskRuns(str, length) {
  const mask = new Uint8Array(length);
  let i = 0, v = 0;
  for (const r of str.split(',')) {
    const n = parseInt(r, 36);
    if (v) mask.fill(1, i, Math.min(length, i + n));
    i += n;
    v ^= 1;
  }
  return mask;
}

// Outline-only stand-in for a RefinementDomain: the fields its outline code
// reads, and that code itself (worldBorderLines, _rootX/_rootY, _maskAt).
export class DomainOutline {
  constructor(s) {
    this.cx0 = s.x; this.cy0 = s.y; this.cx1 = s.x + s.w; this.cy1 = s.y + s.h;
    this.dx = s.dx; this.cx0_root = s.rx; this.cy0_root = s.ry;
    this.disk = s.k ? { cx: s.k[0], cy: s.k[1], radius: s.k[2] } : null;
    this.mask = s.m === null || s.m === undefined ? null : decodeMaskRuns(s.m, s.w * s.h);
    this.domains = (s.c || []).map((c) => new DomainOutline(c));
  }
}
for (const name of ['worldBorderLines', '_rootX', '_rootY', '_maskAt']) {
  DomainOutline.prototype[name] = RefinementDomain.prototype[name];
}

// Body outlines from statics.bodies and state.bt (formulas of the old
// present.js bodyOutlines).
export function buildBodies(list, bt) {
  const out = [];
  let k = 0;
  for (const e of list || []) {
    let tf = e.at;
    if (e.mv) {
      const n = e.kind === 'polygon' ? 3 : 2;
      tf = bt.slice(k, k + n);
      k += n;
    }
    let pts;
    if (e.kind === 'circle') {
      const radius = e.r;
      pts = new Array(74);
      for (let i = 0; i < 36; i++) {
        const a = i * 10 / 180 * Math.PI;
        pts[i * 2] = radius * Math.cos(a) + tf[0];
        pts[i * 2 + 1] = radius * Math.sin(a) + tf[1];
      }
      pts[72] = pts[0]; pts[73] = pts[1];
    } else if (e.kind === 'edge') {
      const v = e.v;
      pts = [v[0] + tf[0], v[1] + tf[1], v[2] + tf[0], v[3] + tf[1]];
    } else {
      const v = e.v;
      const n = v.length / 2;
      const angle = tf[0] + Math.PI;
      const comx = e.com[0], comy = e.com[1];
      const cx = tf[1], cy = tf[2];
      const c = Math.cos(angle), s = Math.sin(angle);
      pts = new Array((n + 1) * 2);
      for (let i = 0; i <= n; i++) {
        const vx = v[(i % n) * 2], vy = v[(i % n) * 2 + 1];
        pts[i * 2] = (vx + comx) * c + (vy - comy) * s + cx;
        pts[i * 2 + 1] = (vx + comx) * s - (vy - comy) * c + cy;
      }
    }
    out.push({ id: e.id, kind: e.kind, stroke: e.stroke, pts });
  }
  return out;
}

// Mark the hull outlines of ghosts (state.boats[].gh, and a penalty-ghost
// wind-up's flash frames, gw: finish-ghost.js ghostDrawn) with gh: 1.
// bodies: buildBodies(list, …) output, in list order; list[k].b is the boat
// id of a boat hull (scene-state.js bodyScene).
export function markGhostBodies(bodies, list, boats) {
  const ghosts = new Set();
  for (const b of boats || []) if (b && ghostDrawn(b) && b.id != null) ghosts.add(b.id);
  if (!ghosts.size || !list) return bodies;
  for (let k = 0; k < bodies.length && k < list.length; k++) if (list[k].b != null && ghosts.has(list[k].b)) bodies[k].gh = 1;
  return bodies;
}

// Computer-player aim (course-bot.js; state.boats[i].aim = [x, y], target
// kind ak 'point' | 'line', line ends aln), in the boat's colour, one style
// at a time:
//   point: a small crosshair (ring + four ticks) at the aim and a "point"
//          badge;
//   line:  the line target as a thicker solid line (BOT_LINE_TARGET_PX)
//          between its ends, a short perpendicular tick at each end, a small
//          dot at its middle (the aim; no ring, no crosshair) and a "line"
//          badge.
// Client draw from state only, and only when the Dev setting bot_aim_point
// is on (view.bot_aim_point; on by default, also when there is no view).
export const BOT_AIM_RING_M = 1.6;
export const BOT_AIM_TICK_M = 1.0;
export const BOT_LINE_TARGET_PX = 4;      // line target stroke (guides are LINE_WIDTH_PX = 2 otherwise)
export const BOT_LINE_END_TICK_M = 0.9;   // half length of the end ticks
export const BOT_LINE_DOT_M = 0.35;       // middle dot radius
const BOT_AIM_LABEL_GAP_M = 1.2;
const BOT_AIM_SEGMENTS = 16;
const BOT_MEET_COLOR = 0xffffff;          // meeting circle
const BOT_MEET_CONFLICT_COLOR = 0xff8c1a; // meeting circle the path cuts (keep-clear acts)
const BOT_AIM_DASH_M = 1.2;
const BOT_AIM_GAP_M = 0.8;

// Dashed polyline [[x, y], ...]: dash / gap metres, continuous along it.
function dashedPolyline(out, pts, color, opacity, dashM, gapM) {
  const period = dashM + gapM;
  let along = 0;
  for (let k = 0; k + 1 < pts.length; k++) {
    const [x1, y1] = pts[k], [x2, y2] = pts[k + 1];
    const seg = Math.hypot(x2 - x1, y2 - y1);
    if (!(seg > 1e-9)) continue;
    // First dash start on this segment, from the phase carried along.
    let s0 = -(along % period);
    for (; s0 < seg; s0 += period) {
      const a = Math.max(0, s0), e = Math.min(seg, s0 + dashM);
      if (e > a) out.push({ type: 'guide', color, opacity, x1: x1 + (x2 - x1) * a / seg, y1: y1 + (y2 - y1) * a / seg, x2: x1 + (x2 - x1) * e / seg, y2: y1 + (y2 - y1) * e / seg });
    }
    along += seg;
  }
}

// Path length label: "200m", or "200m + 2*10m" when the path needs tacks
// (raw sailed length + tacks x PATH_TACK_COST_M). Older states without the
// raw length keep the effective length, "212 m".
function pathLabel(prefix, len, tacks, raw) {
  if (!raw) return prefix + Math.round(len) + ' m';
  const n = Number.isFinite(tacks) ? tacks : 0;
  return prefix + Math.round(len) + 'm' + (n > 0 ? ` + ${n}*${PATH_TACK_COST_M}m` : '');
}

export function botAimGuides(boats, view) {
  const out = [];
  if (!view || !view.bot_aim_point) return out;
  const bzLabeled = new Set();
  (boats || []).forEach((b, i) => {
    if (!b || !Array.isArray(b.aim) || !Number.isFinite(b.aim[0]) || !Number.isFinite(b.aim[1])) return;
    const color = boatColor(i);
    const ax = b.aim[0], ay = b.aim[1];
    const r = BOT_AIM_RING_M;
    // Line target (ak 'line', or an older state with only aln): the line,
    // end ticks, middle dot, "line" badge. Otherwise the point crosshair.
    const ln = b.ak !== 'point' && Array.isArray(b.aln) && b.aln.length >= 4 && b.aln.slice(0, 4).every(Number.isFinite) ? b.aln : null;
    const lineLen = ln ? Math.hypot(ln[2] - ln[0], ln[3] - ln[1]) : 0;
    if (ln && lineLen > 1e-6) {
      const px = BOT_LINE_TARGET_PX;
      out.push({ type: 'guide', color, opacity: 0.95, px, x1: ln[0], y1: ln[1], x2: ln[2], y2: ln[3] });
      // Unit normal, pointing up the screen (or right) for the badge.
      let nx = -(ln[3] - ln[1]) / lineLen, ny = (ln[2] - ln[0]) / lineLen;
      if (ny < -1e-9 || (Math.abs(ny) <= 1e-9 && nx < 0)) { nx = -nx; ny = -ny; }
      const t = BOT_LINE_END_TICK_M;
      for (const [ex, ey] of [[ln[0], ln[1]], [ln[2], ln[3]]]) {
        out.push({ type: 'guide', color, opacity: 0.95, px, x1: ex - nx * t, y1: ey - ny * t, x2: ex + nx * t, y2: ey + ny * t });
      }
      const dr = BOT_LINE_DOT_M;
      for (let k = 0; k < 8; k++) {
        const a0 = 2 * Math.PI * k / 8, a1 = 2 * Math.PI * (k + 1) / 8;
        out.push({ type: 'guide', color, opacity: 0.95, px, x1: ax + dr * Math.cos(a0), y1: ay + dr * Math.sin(a0), x2: ax + dr * Math.cos(a1), y2: ay + dr * Math.sin(a1) });
      }
      const g = t + BOT_AIM_LABEL_GAP_M;
      out.push({ type: 'label', badge: true, x: ax + nx * g, y: ay + ny * g, lines: [{ text: 'line', role: 'markno', id: 'botak' + i }] });
    } else {
      // Ring.
      for (let k = 0; k < BOT_AIM_SEGMENTS; k++) {
        const a0 = 2 * Math.PI * k / BOT_AIM_SEGMENTS, a1 = 2 * Math.PI * (k + 1) / BOT_AIM_SEGMENTS;
        out.push({ type: 'guide', color, opacity: 0.95, x1: ax + r * Math.cos(a0), y1: ay + r * Math.sin(a0), x2: ax + r * Math.cos(a1), y2: ay + r * Math.sin(a1) });
      }
      // Crosshair ticks outside the ring.
      for (const [ux, uy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        out.push({ type: 'guide', color, opacity: 0.95, x1: ax + ux * r, y1: ay + uy * r, x2: ax + ux * (r + BOT_AIM_TICK_M), y2: ay + uy * (r + BOT_AIM_TICK_M) });
      }
      out.push({ type: 'label', badge: true, x: ax, y: ay + r + BOT_AIM_TICK_M + BOT_AIM_LABEL_GAP_M, lines: [{ text: 'point', role: 'markno', id: 'botak' + i }] });
    }
    // No-go zone: one tapered capsule from the boat's position now (radius
    // rA) to where she is ZONE_LOOK_S ahead (radius rB): the two side lines
    // joining the end circles at their widest points across the axis, and
    // the outer end arcs, dashed (the outline of the zone check).
    let dzn = 0;
    if (Array.isArray(b.zn)) for (const z of b.zn) {
      if (!Array.isArray(z) || !z.slice(0, 5).every(Number.isFinite)) continue;
      const [zx, zy, rA, zx2, zy2] = z;
      const rB = Number.isFinite(z[5]) ? z[5] : rA;
      const L = Math.hypot(zx2 - zx, zy2 - zy);
      const ang = L > 1e-6 ? Math.atan2(zy2 - zy, zx2 - zx) : 0;
      // The hit test (bot-rules.js capsuleOutside) measures the distance to
      // the segment against the radius interpolated at the projection, so its
      // sides join the end circles at their widest points across the axis
      // (a slight corner there); draw exactly that outline (beta 0).
      const beta = 0;
      const pts = [];
      const half = BOT_AIM_SEGMENTS / 2;
      // Far end arc: from the upper tangent point round the far end.
      const f0 = ang + Math.PI / 2 + beta, f1 = ang - Math.PI / 2 - beta;
      for (let k = 0; k <= half; k++) {
        const a = f0 + (f1 - f0) * k / half;
        pts.push([zx2 + rB * Math.cos(a), zy2 + rB * Math.sin(a)]);
      }
      // Near end arc: from the lower tangent point round behind the boat.
      const n0 = ang - Math.PI / 2 - beta, n1 = ang - 3 * Math.PI / 2 + beta;
      for (let k = 0; k <= half; k++) {
        const a = n0 + (n1 - n0) * k / half;
        pts.push([zx + rA * Math.cos(a), zy + rA * Math.sin(a)]);
      }
      pts.push(pts[0]);
      const danger = Number.isFinite(z[6]) ? z[6] : null;
      // Level-1 ovals (ignored by default) are drawn fainter than D2-D4.
      dashedPolyline(out, pts, color, danger === 1 ? 0.35 : 0.6, BOT_AIM_DASH_M, BOT_AIM_GAP_M);
      const text = danger !== null ? 'danger zone · D' + danger : 'danger zone';
      out.push({ type: 'label', badge: true, x: zx2, y: zy2 + rB + 1.2, lines: [{ text, role: 'markno', id: 'botdz' + i + '_' + (dzn++) }] });
    }
    // Boundary / wall danger strips (bz): dashed inner danger line + D4 badge.
    let bzn = 0;
    if (Array.isArray(b.bz)) for (const bz of b.bz) {
      if (!Array.isArray(bz) || !bz.slice(0, 6).every(Number.isFinite)) continue;
      const [side, xLine, xInner, yMin, yMax, danger] = bz;
      dashedPolyline(out, [[xInner, yMin], [xInner, yMax]], color, 0.65, BOT_AIM_DASH_M, BOT_AIM_GAP_M);
      const by = Number.isFinite(b.y) ? Math.max(yMin + 4, Math.min(yMax - 4, b.y)) : (yMin + yMax) / 2;
      const showLabel = !Number.isFinite(b.x) || Math.abs(xLine - b.x) <= 35 || Math.abs(xLine - b.x) <= Math.abs(-xLine - b.x);
      const bKey = side + ':' + xLine;
      if (showLabel && !bzLabeled.has(bKey)) {
        bzLabeled.add(bKey);
        out.push({ type: 'label', badge: true, x: (xInner + xLine) / 2, y: by, lines: [{ text: 'boundary · D' + danger, role: 'markno', id: 'botbz' + i + '_' + (bzn++) }] });
      }
    }
    // Meeting circles (mt): solid, white (orange when the path conflicts),
    // where the other boat will be at the closest approach and her radius
    // then (the planner's check, bot-path.js meetings), plus a faint ring
    // where this boat will be at that moment.
    let mtn = 0;
    if (Array.isArray(b.mt)) for (const m of b.mt) {
      if (!Array.isArray(m) || !m.slice(0, 5).every(Number.isFinite)) continue;
      const [mx, my, mr, ox, oy] = m;
      const mc = m[5] === 1 ? BOT_MEET_CONFLICT_COLOR : BOT_MEET_COLOR;
      const fo = m[5] === 2 ? 0.4 : 1;   // beyond the activation range: drawn fainter, the path ignores it
      for (let k = 0; k < BOT_AIM_SEGMENTS; k++) {
        const a0 = 2 * Math.PI * k / BOT_AIM_SEGMENTS, a1 = 2 * Math.PI * (k + 1) / BOT_AIM_SEGMENTS;
        out.push({ type: 'guide', color: mc, opacity: 0.9 * fo, x1: mx + mr * Math.cos(a0), y1: my + mr * Math.sin(a0), x2: mx + mr * Math.cos(a1), y2: my + mr * Math.sin(a1) });
        out.push({ type: 'guide', color: mc, opacity: 0.35 * fo, x1: ox + Math.cos(a0), y1: oy + Math.sin(a0), x2: ox + Math.cos(a1), y2: oy + Math.sin(a1) });
      }
      out.push({ type: 'guide', color: mc, opacity: 0.35 * fo, x1: ox, y1: oy, x2: mx, y2: my });
      // The meeting circle is the proposed collision point region (level 2
      // for a right-of-way boat). Far meetings (drawn, ignored) get no badge.
      if (Number.isFinite(m[6]) && m[5] !== 2) {
        out.push({ type: 'label', badge: true, x: mx, y: my + mr + 1.2, lines: [{ text: 'danger zone · D' + m[6], role: 'markno', id: 'botmt' + i + '_' + (mtn++) }] });
      }
    }
    // Planned paths: the one she follows solid, the one after tacking now
    // fainter and dashed, each with its effective length above its first leg.
    // (No line from the boat to the aim: the path is the line.)
    const drawPath = (pts, len, tack, raw, tacks) => {
      if (!Array.isArray(pts) || pts.length < 2) return;
      const ok = pts.every((q) => Array.isArray(q) && Number.isFinite(q[0]) && Number.isFinite(q[1]));
      if (!ok) return;
      if (tack) dashedPolyline(out, pts, color, 0.4, 0.8, 0.8);
      else for (let k = 0; k + 1 < pts.length; k++) out.push({ type: 'guide', color, opacity: 0.9, x1: pts[k][0], y1: pts[k][1], x2: pts[k + 1][0], y2: pts[k + 1][1] });
      if (Number.isFinite(len)) {
        // Above (+y) the middle of the first leg that is at least 6 m long.
        let k = 0;
        while (k + 2 < pts.length && Math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]) < 6) k++;
        const mx = (pts[k][0] + pts[k + 1][0]) / 2, my = (pts[k][1] + pts[k + 1][1]) / 2;
        out.push({ type: 'label', badge: true, x: mx, y: my + (tack ? 4.2 : 2.4), lines: [{ text: pathLabel(tack ? 'tack: ' : '', Number.isFinite(raw) ? raw : len, tacks, Number.isFinite(raw)), role: tack ? 'turn' : 'markno', id: (tack ? 'botptk' : 'botpth') + i }] });
      }
    };
    drawPath(b.pth, b.pl, false, b.plr, b.pt);
    // The path after tacking now only while it is within 20% of the current one (less clutter).
    if (Number.isFinite(b.pl) && Number.isFinite(b.ptl) && b.ptl <= b.pl * 1.2) drawPath(b.ptk, b.ptl, true, b.ptlr, b.ptt);
    else if (!Number.isFinite(b.pl)) drawPath(b.ptk, b.ptl, true, b.ptlr, b.ptt);
  });
  return out;
}

// Mark wind overlay: per mark with a finite sample (state.mk positions,
// state.mw [from compass °, m/s]) a comic-book speech bubble above the buoy
// (speech-bubble.js, painted by renderer.js), two lines centred:
//   1. the minimap's wind arrow (wind-arrow.js: shape, fill #7fd3ff, 16 px,
//      turned to where the wind blows to, north up) and the direction the
//      wind comes from (signed degrees like ROOM WD and the minimap: 359°
//      reads −1°)
//   2. the speed (m/s, one decimal)
// The label is anchored at the buoy centre with anchorR = the buoy radius:
// the bubble keeps a fixed screen size and its tail tip stays just above
// the buoy at every zoom (speech-bubble.js tipOffsetPx).
export function markWindLines(w, i) {
  const id = 'mw' + i;
  return [
    { text: signedDeg(w[0]) + '°', role: 'wind', id, arrow: Math.round(windTowardDeg(w[0])) % 360 },
    { text: w[1].toFixed(1) + ' m/s', role: 'wind', id },
  ];
}
export function markWindGuides(mk, mw) {
  const out = [];
  if (!Array.isArray(mk) || !Array.isArray(mw)) return out;
  for (let i = 0; i < mk.length && i < mw.length; i++) {
    const p = mk[i], w = mw[i];
    if (!p || !w || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(w[0]) || !Number.isFinite(w[1])) continue;
    out.push({ type: 'label', badge: true, bubble: true, anchorR: MARK_RADIUS, x: p[0], y: p[1], lines: markWindLines(w, i) });
  }
  return out;
}

// Guides in the order the old present.js presentStep drew them. view: the
// client's View (dev-mode wind arrow position).
export function buildGuides(state, statics, view) {
  const guides = [];
  guides.push(...botAimGuides(state.boats, view));
  const now = state.t || 0;
  const defs = statics.defs || [];
  const boats = state.boats || [];
  for (let i = 0; i < boats.length; i++) {
    const g = boatGuides(boats[i], defs[i] || {});
    // Ghost (finish-ghost.js): the whole boat faded and greyed; a penalty
    // ghost wind-up flashes between that and her own colours (ghostDrawn).
    guides.push(...(ghostDrawn(boats[i]) ? g.map(ghostGuide) : g));
  }
  const anchors = statics.marks || [];
  const mk = state.mk || [];
  for (let i = 0; i < mk.length; i++) {
    const a = anchors[i];
    if (a) guides.push(...markGuides(a[0], a[1], mk[i][0], mk[i][1]));
  }
  // Spawned (player) boats carry a name badge. A finished boat's place
  // (state.fp, finish.js finishPlaceState) rides in the same badge: a medal
  // disc for 1–3, a navy number from 4, DSQ (renderer.js paints line.place);
  // a finished boat without a name gets the badge with 'Boat N'.
  if (!view || view.show_boat_names !== false) {
    const places = finishPlaceMap(state.fp);
    // state.pen.boats[]: { i boat id, c pending count } (rules.js penaltyGuideState)
    const pending = new Map();
    for (const e of (state.pen && state.pen.boats) || []) if (e && e.c > 0) pending.set(e.i, e.c);
    for (let i = 0; i < boats.length; i++) {
      const place = boats[i].id != null ? places.get(boats[i].id) : undefined;
      const name = (defs[i] && defs[i].name) || (place !== undefined ? 'Boat ' + i : null);
      if (!name) continue;
      const line = { text: name, role: 'markno', id: 'name' };
      if (place !== undefined) line.place = place;
      // Pending (unserved) penalties ride in the name badge as a red count
      // chip after the name (renderer.js line.pen); none at 0.
      const pen = boats[i].id != null ? pending.get(boats[i].id) : undefined;
      if (pen > 0) line.pen = pen;
      guides.push({ type: 'label', badge: true, x: boats[i].x, y: boats[i].y + 4, lines: [line] });
    }
  }
  const showMarkNames = !!(view && view.mark_names);
  const b0 = boats[0] ? { x: boats[0].x, y: boats[0].y } : null;
  if (state.start && statics.start) {
    const START_MARK_IDS = new Set(['start', 'rc', 'pin']);
    for (const g of startGuidesFromState(statics.start, state.start, b0, now)) {
      if (g.type !== 'label' || (showMarkNames && START_MARK_IDS.has(g.lines && g.lines[0] && g.lines[0].id))) guides.push(g);
    }
  }
  if (state.course && statics.course) {
    for (const g of courseGuidesFromState(statics.course, state.course, now)) {
      if (g.type !== 'label' || showMarkNames) guides.push(g);
    }
  }
  if (state.finish && statics.finish) {
    for (const g of finishGuidesFromState(statics.finish, state.finish, now)) {
      if (g.type !== 'label' || showMarkNames) guides.push(g);
    }
  }
  if (statics.boundary) guides.push(...boundaryGuides(statics.boundary));
  if (state.pair) {
    const at = pairBoatsFromState(state.boats, statics.hulls);
    // Player setting "Right-of-way lines" (red/green ribbons). Rule text labels
    // are omitted so only boat names (and optional bot debug / mark names) draw.
    const lines = !view || view.show_row_lines !== false;
    for (const p of state.pair) {
      let g = pairGuidesFromState(p, at).filter((r) => r.type !== 'label');
      if (!lines) g = g.filter((r) => r.type !== 'rule');
      guides.push(...g);
    }
  }
  if (state.mt) guides.push(...markTouchGuidesFromState(state.mt));
  if (state.cf) guides.push(...contactGuidesFromState(state.cf));
  if (state.pen) {
    for (const g of penaltyGuidesFromState(state.pen, boats)) {
      if (g.type !== 'label') guides.push(g);
    }
  }
  if (state.amr && statics.lat) {
    const bm = { width: statics.lat.w, height: statics.lat.h, resolution: statics.lat.res, amrMode: state.amr.mode };
    pushRefinementGuides(guides, state.amr.d.map((d) => new DomainOutline(d)), bm);
  }
  if (state.ladder) guides.push(...ladderGuidesFromState(state.ladder));
  if (state.layline) guides.push(...laylineGuidesFromState(state.layline));
  // Dev TOML gust_outlines (off by default): the 1σ ellipse around each live gust column.
  if (state.gust && view && view.gust_outlines) guides.push(...gustGuidesFromState(state.gust));
  // Preferences "Mark wind" (view.show_mark_wind, off by default): the wind
  // measured at each mark (state.mw, room-wind.js) as an arrow and a badge.
  if (view && view.show_mark_wind && state.mw) guides.push(...markWindGuides(state.mk, state.mw));
  if (state.wind !== undefined && view) {
    // The arrow points downwind, along the flow.
    const ox = view.camera_position_x - 14;
    const oy = view.camera_position_y + 4;
    for (const seg of windArrowSegments(ox, oy, state.wind, 8)) {
      guides.push({ color: 0x66eeff, type: 'guide', x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2 });
    }
  }
  return guides;
}

// { guides, bodies, hud, rowCircles? } (hud: hud.js hudFromState, null without
// HUD state). rowCircles is set only while show_row_outline is on.
// ownId: this client's player boat in a server room (its readout), or null.
export function buildScene(state, statics, view, ownId = null) {
  if (!state || !statics) return { guides: [], bodies: [], hud: null };
  const scene = { guides: buildGuides(state, statics, view), bodies: markGhostBodies(buildBodies(statics.bodies, state.bt), statics.bodies, state.boats), hud: state.hud ? hudFromState(state.hud, ownId, state.boats) : null };
  // Right-of-way circles: the player's boat by id (no owned boat: boat 0).
  // Hull colours stay as they are. Only opponents with an active rule pair
  // (inside the 12 m gate) are in the list.
  if (view && view.show_row_outline) {
    const me = rowPovId(ownId, state.boats);
    const colors = rowOutlineColors(me, state.pair, [...(state.br || []), ...(state.mr || [])]);
    scene.rowCircles = rowCircles(colors, state.boats);
  }
  return scene;
}
