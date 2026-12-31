// Host side of the scene: the compact game state the client draws from.
// Runs wherever the Sim runs (LocalHost: main thread, WorkerHost: the
// worker, apps/server). Instead of drawn geometry (guide segments, body
// outlines) a frame carries `state`, a few numbers per object, and the host
// sends `statics` (shapes and layouts that only change on restart, spawn,
// resolution change) once per change. scene-build.js turns state + statics
// into the guides and outlines the renderer draws, with the same code in
// every host mode.
//
// sceneState(sim, rec, view, nowMs) → state:
//   t      host clock (ms) for pulses and flash ages
//   hud    readout / HUD values (hud.js hudState; marked exact: no rounding)
//   boats  per racing boat: Boat.renderState (boat-draw.js); id (boat id),
//          vx, vy, w (ghost prediction, 1e-3)
//          gh: 1 on a finish ghost (finish-ghost.js: finished, no wake,
//          no collisions, no rules), 2 on a penalty ghost (penalty-ghost.js:
//          two or more unserved penalties, same ghost)
//          aim: [x, y] computer-player aim point (course-bot.js), bl: its leg
//          ('upwind' | 'reach' | 'downwind' | 'round'); bot boats only, absent otherwise
//          ak: 'point' | 'line' the kind of that aim; aln: [ax, ay, bx, by] the
//          line target's ends (ak 'line' only; bot-path.js lineTarget)
//          gw: seconds into the penalty-ghost wind-up (0..2, 1e-2; not a
//          ghost yet), absent otherwise; drawn flashing (finish-ghost.js
//          ghostDrawn)
//   ts, ep sim time (Sim.rulesTime) and scenario epoch, for boat trails
//   bc     own boat colours (spawnBoat color) or null per boat, when any
//   aw     per boat: whole seconds until an absent owner's boat is removed
//          (server grace period, apps/server/room.js) or null, when any
//   mk     mark buoy positions [[x, y], ...] (anchors in statics.marks)
//   start  startGuideState (start.js) for boat 0
//   course courseGuideState (course.js) for boat 0
//   finish finishGuideState (finish.js): { next }
//   fp     finish places [[boat id, place (0 = DSQ)]] for finished boats
//          (finish.js finishPlaceState: corrected-time order), when any
//   br, mr boundary-room / mark-room badges: [[entitled, giving boat id]]
//          (rules.js roomGuideState)
//   pair   rule-resolver pair overlays: [rules.js pairStateFor] (only
//          during encounters; boat ids and rule codes, host-protocol.js)
//   mt, cf mark-touch and contact flashes ([{ ..., age }])
//   pen    penaltyGuideState (rules.js)
//   amr    refinement domains (outline only): { mode, d: [domain] } with
//          domain = { x, y, w, h (parent cells), dx, rx, ry (root origin),
//          k: [cx, cy, radius] | 0 (disk), m: run lengths of the mask | null,
//          c: [children] }; absent in dev mode
//   wind   dev mode: flow direction (deg) for the wind arrow
//   rw     room wind: [from (compass °, 0 = from north), speed (m/s)], the
//          MEASURED room wind (room-wind.js measuredRoomWind): the vector
//          average of the field wind sampled at every mark buoy (mk); with
//          no marks the applied boundary / forcing wind (map.wind_direction /
//          wind_speed: the base wind, or the wind schedule when it is on).
//          The ROOM WD / WS tiles and chart strips and the minimap's wind
//          indicator (instrument-readout.js, minimap.js). Exact (markExact)
//   rwn    marks averaged into rw; 0 when rw is the boundary-wind fallback
//   mw     per-mark wind, aligned with mk: [[from compass ° (0.1), m/s
//          (0.01)] | null, ...]; the Mark wind overlay (scene-build.js)
//   ladder ladder lines (ladder-lines.js): square to the wind at the next
//          course target (gate/finish mid or a mark), 10 m apart on the
//          approach side, each between the laylines and inside the map,
//          no farther than the previous mark / gate / start mid (map
//          edge with no course): [[x0,y0,x1,y1], …]; none before the start; when
//          view.show_ladder is on
//   layline the two laylines from that target (from each gate mark, on its
//          outer side, for a gate; 50° off dead downwind for
//          an upwind mark, 20° off dead upwind for a downwind mark) to the
//          map edge: [[x0,y0,x1,y1], …]; same conditions as ladder (player Dev setting; falls back to
//          sim.options.ladder when the view flag is absent)
//   gust   moving-column 1σ ellipses (gusts.js): [[x,y,σ_along,σ_cross,ax,ay], …]
//          for each alive column; (ax,ay) = along-wind unit, cross = (−ay,ax);
//          absent in dev mode (gusts are paused there, sim.js)
//   bt     transforms of the moving bodies, flat, in statics.bodies order
// sceneStatics(sim) → statics:
//   lat    { w, h, res } root lattice (for the refinement outlines)
//   defs   per racing boat: Boat.renderDef + name (spawned boats)
//   marks  mark anchors [[x, y], ...]
//   hulls  { [boat id]: { v (local hull vertices), com } } for ghost boats
//          and the rule overlays' stern marks
//   start, finish  line geometry; course courseStatics; boundary { x, zone, yMin, yMax }
//   bodies [{ id, kind, stroke, pts }] (static bodies: final outline) or
//          { id, kind, stroke, r | v (local vertices), com? } (moving bodies);
//          b: the boat id on a boat hull (finish ghost outlines)
import { lineState, startGuideState } from './start.js';
import { ZONE_LOOK_S, zoneDanger, DANGER_ROW } from './bot-rules.js';
import { pathForScene } from './bot-path.js';
import { courseStatics, courseGuideState } from './course.js';
import { finishLineState, finishGuideState, finishPlaceState } from './finish.js';
import {
  contactFlashState,
  pairStateFor,
  penaltyGuideState,
  roomGuideState,
} from './rules.js';
import { markTouchState } from './mark-touch.js';
import { hudState } from './hud.js';
import { markExact } from './host-protocol.js';
import { boundaryRoomWind, measuredRoomWind } from './room-wind.js';
import {
  ladderAnchorsForSim,
  ladderDrawable,
  ladderBuildKey,
  ladderGeometry,
  createLadderCache,
  mapBoundsFromLat,
} from './ladder-lines.js';
import { gustState } from './gusts.js';

// Mask (Uint8Array, refined = 1) → run lengths, alternating starting with
// unrefined, base 36, comma separated.
export function encodeMaskRuns(mask) {
  const runs = [];
  let cur = 0, n = 0;
  for (let i = 0; i < mask.length; i++) {
    const v = mask[i] === 1 ? 1 : 0;
    if (v === cur) { n++; continue; }
    runs.push(n.toString(36));
    cur = v;
    n = 1;
  }
  runs.push(n.toString(36));
  return runs.join(',');
}

function domainState(d) {
  return {
    x: d.cx0, y: d.cy0, w: d.cx1 - d.cx0, h: d.cy1 - d.cy0, dx: d.dx, rx: d.cx0_root, ry: d.cy0_root,
    k: d.disk ? [d.disk.cx, d.disk.cy, d.disk.radius] : 0,
    m: d.mask ? encodeMaskRuns(d.mask) : null,
    c: d.domains.map(domainState),
  };
}

const COLOR_BY_TYPE = { circle: 0x00ff00, edge: 0xff0000, polygon: 0x0000ff };
let _nextFixtureId = 1;

// Body outlines split into statics (shapes) and per-frame transforms.
// ids: WeakMap fixture → id, shared with present.js bodyOutlines.
export function bodyScene(world, ids) {
  const statics = [];
  const bt = [];
  for (let body = world.getBodyList(); body; body = body.getNext()) {
    for (let fixture = body.getFixtureList(); fixture; fixture = fixture.getNext()) {
      if (body.render && body.render.hidden) continue;
      const kind = fixture.getType();
      if (kind !== 'circle' && kind !== 'edge' && kind !== 'polygon') continue;
      let id = ids.get(fixture);
      if (id === undefined) { id = _nextFixtureId++; ids.set(fixture, id); }
      const stroke = body.render && typeof body.render.stroke === 'number' ? body.render.stroke : COLOR_BY_TYPE[kind];
      const shape = fixture.getShape();
      const moving = !body.isStatic();
      const e = { id, kind, stroke };
      if (kind === 'circle') {
        e.r = shape.m_radius;
        const p = body.getPosition();
        if (moving) bt.push(p.x, p.y); else e.at = [p.x, p.y];
      } else if (kind === 'edge') {
        const v1 = shape.m_vertex1, v2 = shape.m_vertex2, p = body.m_xf.p;
        e.v = [v1.x, v1.y, v2.x, v2.y];
        if (moving) bt.push(p.x, p.y); else e.at = [p.x, p.y];
      } else {
        const v = [];
        for (const q of shape.m_vertices) v.push(q.x, q.y);
        e.v = v;
        const com = body.getLocalCenter();
        e.com = [com.x, com.y];
        const c = fixture.m_body.c_position.c;
        if (moving) bt.push(body.getAngle(), c.x, c.y); else e.at = [body.getAngle(), c.x, c.y];
      }
      if (moving) e.mv = 1;
      if (body.boatOf) e.b = body.boatOf.boatId;
      statics.push(e);
    }
  }
  return { statics, bt };
}

// Ghost hulls (ghost-boat.js): body-local hull outline per boat id.
export function hullStatics(racing) {
  const out = {};
  for (const b of racing) { const h = b.hullDef && b.hullDef(); if (h) out[b.boatId] = h; }
  return out;
}

export function sceneStatics(sim, ids, bodies = bodyScene(sim.map.world, ids)) {
  const racing = sim.players;
  const bm = sim.bm;
  const st = {
    lat: { w: bm.width, h: bm.height, res: bm.resolution },
    defs: racing.map((b) => (b.spawnName ? { ...b.renderDef(), name: b.spawnName } : b.renderDef())),
    marks: sim.marks.map((m) => [m.anchor.x, m.anchor.y]),
    bodies: bodies.statics,
    hulls: hullStatics(racing),
  };
  if (sim.startSequence) st.start = lineState(sim.startSequence.line);
  const course = sim.course;
  // A custom (TOML) layout sends its course before any boat joins, so the
  // statics are ready when the first player spawns.
  if (course && (racing[0] || sim.scenarioIndex === 'custom')) st.course = courseStatics(course);
  if (course && course.finish && sim.raceResults) st.finish = finishLineState(course.finish);
  if (sim.boundary) st.boundary = sim.boundary.boundaryState();
  return st;
}

// Ladder memo per sim (scene-state ladder block).
const ladderCaches = new WeakMap();

export function sceneState(sim, rec, view, nowMs, ids, bodies = bodyScene(sim.map.world, ids)) {
  sim.activate();
  const map = sim.map, bm = sim.bm;
  const racing = sim.players;
  const s = { t: nowMs, boats: racing.map((b) => b.renderState(view)) };
  racing.forEach((b, i) => {
    if (b.finishGhost) s.boats[i].gh = 1;
    else if (b.penaltyGhost) s.boats[i].gh = 2;
    else if (b.penaltyGhostWindupS != null) s.boats[i].gw = Math.round(b.penaltyGhostWindupS * 100) / 100;
  });
  // Course distance (leaderboard.js legState, the same numbers the ranking
  // uses): next_mark_dist_m = legM (to the next rounding target / start line
  // mid / finish mid, upwind legs as beat distance), to_finish_m = toFinishM
  // (null on a looping course). Left out when there is no leaderboard state.
  const lb = sim.leaderboard;
  if (lb && lb.states) racing.forEach((b, i) => {
    const st = lb.states.get(b);
    if (!st) return;
    s.boats[i].next_mark_dist_m = Number.isFinite(st.legM) ? st.legM : null;
    s.boats[i].to_finish_m = Number.isFinite(st.toFinishM) ? st.toFinishM : null;
  });
  // Computer-player aim point (course-bot.js): aim: [x, y] (0.1 m) (the
  // strategic aim; she steers along her planned path to it) and bl:
  // leg / mode ('upwind' | 'reach' | 'downwind' | 'round') on boats sailed by
  // a CourseBot while it has an aim; absent for human boats, parked or
  // stopped bots. Drawn by the client when the Dev setting bot_aim_point is on.
  // Helm bots (Sim._stepHelmBots: a player boat set to Bot in Input mapping)
  // are CourseBots too, kept in sim.helmBots (Map boatId → CourseBot) instead
  // of sim.raceBots; both feed the same lookup, keyed by boat id.
  const helmBots = sim.helmBots && typeof sim.helmBots.values === 'function' ? [...sim.helmBots.values()] : [];
  if ((sim.raceBots && sim.raceBots.length) || helmBots.length) {
    const byId = new Map();
    for (const bot of [...(sim.raceBots || []), ...helmBots]) {
      if (!bot || typeof bot.aimPoint !== 'function') continue;
      const a = bot.aimPoint();
      if (a && Number.isFinite(a.x) && Number.isFinite(a.y)) byId.set(bot.boatId, bot);
    }
    if (byId.size) racing.forEach((b, i) => {
      const bot = byId.get(b.boatId);
      if (!bot) return;
      const a = bot.aimPoint();
      s.boats[i].aim = [Math.round(a.x * 10) / 10, Math.round(a.y * 10) / 10];
      // Target kind (ak: 'point' | 'line') and, for a line target round the
      // aim (bot-path.js lineTarget: windward mark, gate, finish), its ends
      // aln: [ax, ay, bx, by] (0.1 m). The overlay draws one style or the
      // other (scene-build.js botAimGuides).
      const ln = bot.aimLine;
      const isLine = !!(ln && ln.a && ln.b && [ln.a.x, ln.a.y, ln.b.x, ln.b.y].every(Number.isFinite));
      s.boats[i].ak = isLine ? 'line' : 'point';
      if (isLine) s.boats[i].aln = [ln.a.x, ln.a.y, ln.b.x, ln.b.y].map((v) => Math.round(v * 10) / 10);
      // No-go zones (bot-rules.js noGoZones, walls left out): zn: [[x, y,
      // r, x2, y2], ...]: one capsule from the boat now to where she is
      // ZONE_LOOK_S ahead (x2, y2); tapered, radius r at the boat and r2
      // ahead (scene-build.js draws its outline).
      const zl = Array.isArray(bot.zones) ? bot.zones.filter((z) => z.kind !== 'wall' && z.kind !== 'boundary' && Number.isFinite(z.x) && Number.isFinite(z.r)) : [];
      if (zl.length) {
        const T = ZONE_LOOK_S, q = (v) => Math.round(v * 10) / 10;
        s.boats[i].zn = zl.map((z) => [q(z.x), q(z.y), q(z.r), q(z.x + z.vx * T), q(z.y + z.vy * T), q(Number.isFinite(z.r2) ? z.r2 : z.r), zoneDanger(z)]);
      }
      // Boundary / nearby wall danger strips (danger 4): bz [[side, xLine, xInner, yMin, yMax, danger], ...].
      const q = (v) => Math.round(v * 10) / 10;
      const bzList = [];
      const bZone = Array.isArray(bot.zones) ? bot.zones.find((z) => z && z.kind === 'boundary' && Number.isFinite(z.x)) : null;
      if (bZone) {
        const mh = sim.map ? sim.map.height / 2 : 200;
        const yMin = Number.isFinite(bZone.yMin) ? Math.max(-mh, bZone.yMin) : -mh;
        const yMax = Number.isFinite(bZone.yMax) ? Math.min(mh, bZone.yMax) : mh;
        const d = zoneDanger(bZone);
        for (const side of [1, -1]) {
          bzList.push([side, q(side * bZone.x), q(side * bZone.halfW), q(yMin), q(yMax), d]);
        }
      } else {
        const wZone = Array.isArray(bot.zones) ? bot.zones.find((z) => z && z.kind === 'wall' && Number.isFinite(z.halfW)) : null;
        if (wZone && sim.map && Number.isFinite(b.x) && Number.isFinite(b.y)) {
          const wallX = sim.map.width / 2 - 2;
          const d = zoneDanger(wZone);
          for (const side of [1, -1]) {
            if (Math.abs(side * wallX - b.x) <= 18) {
              const mh = sim.map.height / 2 - 2;
              bzList.push([side, q(side * wallX), q(side * wZone.halfW), q(Math.max(-mh, b.y - 25)), q(Math.min(mh, b.y + 25)), d]);
            }
          }
        }
      }
      if (bzList.length) s.boats[i].bz = bzList;
      // Planned path (bot-path.js): pth [[x, y], ...] (at most PATH_MAX_POINTS),
      // pl its effective length (m, tacks included); ptk / ptl the path after
      // tacking now, while she is beating.
      if (bot.path && bot.path.pts && bot.path.pts.length > 1) {
        s.boats[i].pth = pathForScene(bot.path.pts);
        s.boats[i].pl = Math.round(bot.path.eff);
        // plr / pt the sailed length and tack count (label "200m + 2*10m");
        // ptlr / ptt the same for the post-tack path.
        s.boats[i].plr = Math.round(bot.path.length);
        s.boats[i].pt = bot.path.tacks || 0;
        if (bot.pathTack && bot.pathTack.pts && bot.pathTack.pts.length > 1) {
          s.boats[i].ptk = pathForScene(bot.pathTack.pts);
          s.boats[i].ptl = Math.round(bot.pathTack.eff);
          s.boats[i].ptlr = Math.round(bot.pathTack.length);
          s.boats[i].ptt = bot.pathTack.tacks || 0;
        }
      }
      // Meeting circles (bot-path.js meetings, the planner's own check): mt
      // [[x, y, r, ox, oy, conflict], ...]: where the boat she keeps clear of
      // will be at the closest approach along the planned path, her radius
      // then, and where this boat will be at that moment.
      const mts = bot.path && Array.isArray(bot.path.meets) ? bot.path.meets.filter((m) => m.t > 0.05 && (m.gap <= 0 || m.wrapped)) : [];   // flag: 0 clear, 1 conflict, 2 beyond the activation range (drawn, ignored)
      // Only a real proposed collision point (the path's closest approach is
      // inside her circle, gap <= 0, even if far) or a circle the plan wrapped
      // round to avoid one; a non-colliding pass (gap > 0, not wrapped) is not drawn.
      if (mts.length) {
        const q = (v) => Math.round(v * 10) / 10;
        s.boats[i].mt = mts.slice(0, 4).map((m) => [q(m.x), q(m.y), q(m.r), q(m.ox), q(m.oy), m.conflict ? 1 : m.far ? 2 : 0, Number.isFinite(m.danger) ? m.danger : DANGER_ROW]);
      }
      if (bot.leg) s.boats[i].bl = bot.leg;
    });
  }
  // Boat trails (boat-trails.js): sim time, scenario epoch, own boat colours.
  s.ts = sim.rulesTime;
  s.ep = sim.epoch || 0;
  if (racing.some((b) => Number.isFinite(b.spawnColor))) s.bc = racing.map((b) => (Number.isFinite(b.spawnColor) ? b.spawnColor : null));
  if (racing.some((b) => b.awayUntil != null)) s.aw = racing.map((b) => (b.awayUntil != null ? Math.max(0, Math.ceil((b.awayUntil - nowMs) / 1000)) : null));
  s.hud = markExact(hudState(sim, rec));
  if (sim.marks.length) s.mk = sim.marks.map((m) => { const p = m.physics_model.getPosition(); return [p.x, p.y]; });
  // Ladder lines and laylines (ladder-lines.js): from the wind direction
  // sampled once at the local player's next course target (next mark or
  // gate mid, finish-line mid), not sim.marks[0] (which may be a
  // start-line pin); nothing before the start. Laylines at fixed angles on
  // the approach side, ladder lines every 10 m between them. Remote rooms
  // pass view.omitLadder and let the client build the same segments from
  // the vector field (main.js).
  // view.show_ladder is the per-client Dev setting; tests and scenario 21
  // that only set sim.options.ladder still work when the view flag is absent.
  // Memoised per sim: rebuilt only when the anchor moves (0.5 m), the wind
  // direction at it changes (1°) or the upwind/downwind side flips.
  const wantLadder = view && 'show_ladder' in view ? !!view.show_ladder : !!sim.options.ladder;
  if (wantLadder && !(view && view.omitLadder)) {
    const anchors = ladderAnchorsForSim(sim, racing[0] || null);
    if (ladderDrawable(anchors)) {
      const bounds = mapBoundsFromLat(map) || mapBoundsFromLat({ w: bm.width, h: bm.height, res: bm.resolution });
      let cache = ladderCaches.get(sim);
      if (!cache) {
        cache = createLadderCache();
        ladderCaches.set(sim, cache);
      }
      const getWind = (x, y) => map.get_wind(x, y);
      const laylineCorr = {
        upwind: Number.isFinite(view && view.layline_upwind_corr_deg) ? view.layline_upwind_corr_deg : 0,
        downwind: Number.isFinite(view && view.layline_downwind_corr_deg) ? view.layline_downwind_corr_deg : 0,
      };
      const key = [map, sim.epoch || 0, ...ladderBuildKey(getWind, anchors, laylineCorr)];
      const geo = cache(key, () => ladderGeometry(getWind, anchors, { bounds, laylineCorr }));
      s.ladder = geo.ladder;
      s.layline = geo.layline;
    }
  }
  // Moving-column gust 1σ outlines (gusts.js): centre + σ axes + along unit.
  // None in dev mode: the gust system is paused there (sim.js), so nothing
  // is drawn on any client.
  if (!map.devMode && sim.gusts && sim.gusts.columns.length) {
    const g = gustState(sim.gusts, map);
    if (g) s.gust = g;
  }
  const seq = sim.startSequence;
  if (seq) s.start = startGuideState(seq, racing[0]);
  const course = sim.course;
  if (course && racing[0]) s.course = courseGuideState(course, course.progressFor(racing[0]));
  const results = sim.raceResults;
  if (course && course.finish && results) s.finish = finishGuideState(course, racing[0] ? course.progressFor(racing[0]) : null, results);
  if (course && course.finish && results && results.entries.length) {
    const fp = finishPlaceState(results, racing);
    if (fp.length) s.fp = fp;
  }
  const res = rec.resolutions;
  const br = roomGuideState(res, racing, 'boundaryRoom');
  if (br.length) s.br = br;
  const mr = roomGuideState(res, racing, 'markRoom');
  if (mr.length) s.mr = mr;
  const pair = [];
  for (let i = 0; i < res.length; i++) {
    const p = res[i].pairState && pairStateFor(res[i].pairState, racing);
    if (p) pair.push(p);
  }
  if (pair.length) s.pair = pair;
  const mt = markTouchState(nowMs);
  if (mt.length) s.mt = mt;
  const cf = contactFlashState(nowMs);
  if (cf.length) s.cf = cf;
  const pen = penaltyGuideState(racing, nowMs);
  // Penalty badges and finish places carry numbers that end up as text.
  if (pen.boats.length || pen.cleared.length) s.pen = markExact(pen);
  if (s.fp) markExact(s.fp);
  if (!map.devMode) s.amr = { mode: bm.amrMode, d: bm.domains.map(domainState) };
  else {
    const wind = map.get_wind(0, 0);
    s.wind = Math.atan2(wind.vy, wind.vx) * 180 / Math.PI;
  }
  // Room wind (room-wind.js): the vector average of the field wind sampled
  // at every mark buoy (state.mk positions), the boundary wind when there
  // are no marks (rwn 0). Read-only sampling: no sim state changes.
  const room = measuredRoomWind(s.mk || [], (x, y) => map.get_wind(x, y), boundaryRoomWind(map));
  if (room.rw) {
    // Exact: the tiles, chart and minimap print it.
    s.rw = markExact(room.rw);
    s.rwn = room.n;
  }
  // Per-mark samples (aligned with state.mk) for the Preferences "Mark wind"
  // overlay: [from compass ° (0.1), m/s (0.01)] or null.
  if (room.marks.length) s.mw = room.marks.map((w) => (w ? [Math.round(w[0] * 10) / 10 % 360, Math.round(w[1] * 100) / 100] : null));
  s.bt = bodies.bt;
  return s;
}

// Both at once (one walk over the bodies).
export function sceneFrame(sim, rec, view, nowMs, ids) {
  const bodies = bodyScene(sim.map.world, ids);
  const state = sceneState(sim, rec, view, nowMs, ids, bodies);
  return { state, statics: sceneStatics(sim, ids, bodies) };
}
