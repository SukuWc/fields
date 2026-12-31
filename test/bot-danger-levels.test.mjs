// Tiered danger zones & room boundaries for the computer player:
// - bot-rules.js: DANGER_SOFT(1) < DANGER_ROW(2) < DANGER_MARK(3) < DANGER_BOUNDARY(4),
//   noGoZones with boundary, zoneHit/maxZoneDanger priority.
// - bot-path.js: boundary-aware basePath, never wrapping lower-danger zones
//   into higher-danger zones, chooseBestPath lowest maxDanger first.
// - course-bot.js: Scenario 37 (port/starboard crossing near east room boundary),
//   refusing boundary-crossing Rule 10 duck, rule13Filter not blocking boundary tacks.
// - scene-state.js & scene-build.js: zn 7th danger element, bz boundary strips,
//   overlay labels gated by bot_aim_point.
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DANGER_SOFT, DANGER_ROW, DANGER_MARK, DANGER_BOUNDARY,
  BOUNDARY_ZONE_CLEAR_M, ZONE_R_NOW_M, ZONE_R_AHEAD_M,
  DEFAULT_MIN_DANGER,
  snapshot, noGoZones, zoneDanger, meetingDanger, zoneHit, maxZoneDanger,
} from '../src/bot-rules.js';
import { planPath, chooseBestPath, meetings, pathDanger, PATH_SPEED_MPS } from '../src/bot-path.js';
import { headingForTwa } from '../src/course-bot.js';
import { SimCore } from '../src/host.js';
import { botAimGuides } from '../src/scene-build.js';
import { pendingPenaltyCount, getIncidents, polygonClearance, hullVerticesWorld } from '../src/rules.js';
import { Boundary } from '../src/boundary.js';

const DT = 1 / 30;

function boatSnap(id, x, y, twa, speed = 2.6, { wind = 90, room = false } = {}) {
  const h = headingForTwa(twa, wind);
  return snapshot({
    boatId: id,
    x,
    y,
    hull_angle: h,
    twa,
    vx: Math.sin(h) * speed,
    vy: -Math.cos(h) * speed,
    tacking: false,
  }, { room });
}

test('danger level constants are strictly ordered 1 < 2 < 3 < 4', () => {
  assert.equal(DANGER_SOFT, 1);
  assert.equal(DANGER_ROW, 2);
  assert.equal(DANGER_MARK, 3);
  assert.equal(DANGER_BOUNDARY, 4);
  assert.ok(DANGER_SOFT < DANGER_ROW && DANGER_ROW < DANGER_MARK && DANGER_MARK < DANGER_BOUNDARY);
});

test('noGoZones assigns danger 4 to boundary/wall, 3 to mark-room, 1 to the row boat oval', () => {
  const me = boatSnap('me', 10, 0, 50);
  const stbd = boatSnap('stbd', 20, 10, -50);
  const roomBoat = boatSnap('inside', 5, 50, -50, 2.5, { room: true });
  const boundary = new Boundary(100, { yMin: -98, yMax: 98 });
  const zones = noGoZones(me, [stbd, roomBoat], 90, {
    mark: { x: 0, y: 55 },
    map: { width: 100, height: 200 },
    boundary,
  });

  const zBoundary = zones.find((z) => z.kind === 'boundary');
  const zWall = zones.find((z) => z.kind === 'wall');
  const zRoom = zones.find((z) => z.kind === 'room');
  const zRows = zones.filter((z) => z.kind === 'row');

  assert.ok(zBoundary, 'boundary zone emitted');
  assert.equal(zBoundary.danger, DANGER_BOUNDARY);
  assert.equal(zBoundary.x, boundary.x);
  assert.equal(zBoundary.halfW, boundary.x - BOUNDARY_ZONE_CLEAR_M);

  assert.ok(zWall, 'wall zone emitted');
  assert.equal(zWall.danger, DANGER_BOUNDARY);

  assert.ok(zRoom, 'mark-room zone emitted');
  assert.equal(zRoom.danger, DANGER_MARK);

  assert.ok(zRows.length >= 1, 'row zones emitted');
  for (const z of zRows) { assert.equal(z.danger, DANGER_SOFT); assert.equal(meetingDanger(z), DANGER_ROW); }
  assert.equal(zoneDanger(zBoundary), 4);
  assert.equal(zoneDanger(zRoom), 3);
  assert.equal(zoneDanger(zRows[0]), 1);
});

test('zoneHit and maxZoneDanger support boundary and prioritize highest danger', () => {
  const me = boatSnap('me', 30, 0, 50);
  const boundaryZone = { kind: 'boundary', danger: DANGER_BOUNDARY, x: 40, halfW: 36, yMin: -98, yMax: 98 };
  const rowZone = { kind: 'row', danger: DANGER_ROW, other: 'o', x: 33, y: 2, vx: 0, vy: 0, r: ZONE_R_NOW_M, r2: ZONE_R_AHEAD_M };

  // Heading east (+X): hits row zone first, then boundary zone -> returns highest danger (4).
  const eastH = Math.PI / 2;
  const hit = zoneHit(me, eastH, 3, [rowZone, boundaryZone]);
  assert.ok(hit, 'expected a hit heading east');
  assert.equal(hit.zone.kind, 'boundary');
  assert.equal(hit.danger, DANGER_BOUNDARY);
  assert.equal(maxZoneDanger(me, eastH, 3, [rowZone, boundaryZone]), DANGER_BOUNDARY);

  // Heading west (-X): moves away from both -> no hit.
  const westH = -Math.PI / 2;
  assert.equal(maxZoneDanger(me, westH, 3, [rowZone, boundaryZone]), 0);

  // Outside boundary yMin..yMax: boundary does not trigger.
  const farMe = boatSnap('me', 30, 150, 50);
  assert.equal(maxZoneDanger(farMe, eastH, 3, [boundaryZone]), 0);

  // minDanger filters out lower-danger row zones.
  assert.equal(maxZoneDanger(me, eastH, 3, [rowZone], { minDanger: DANGER_MARK }), 0);
});

test('planPath respects boundary, refuses wrapping across boundary, and chooseBestPath picks lowest maxDanger', () => {
  const boundary = new Boundary(100, { yMin: -98, yMax: 98 }); // x = ±40, halfW = 36
  const map = { width: 100, height: 200 };
  const bZone = { kind: 'boundary', danger: DANGER_BOUNDARY, x: boundary.x, halfW: boundary.x - BOUNDARY_ZONE_CLEAR_M, yMin: -98, yMax: 98 };

  // Base path on port tack heading toward east boundary must tack before x = 36.
  const p = planPath({ x: 25, y: -20 }, { x: 0, y: 55 }, 90, 1, [bZone], map, { boundary });
  const maxX = Math.max(...p.pts.map((pt) => pt.x));
  assert.ok(maxX <= boundary.x - BOUNDARY_ZONE_CLEAR_M + 0.2, 'base path stays inside boundary danger zone, got maxX=' + maxX);
  assert.equal(p.maxDanger, 0);

  // A row boat right beside the east boundary: wrapping behind her would cross x = 36 (danger 4),
  // so the wrap must not cross the boundary.
  const rowNearBoundary = { kind: 'row', danger: DANGER_ROW, rule: 'Rule 10', other: 'stbd', x: 34, y: -12, vx: -1.8, vy: 1.5, r: 4, r2: 6 };
  const pPort = planPath({ x: 28, y: -18 }, { x: 0, y: 55 }, 90, 1, [rowNearBoundary, bZone], map, { boundary });
  assert.ok(Math.max(...pPort.pts.map((pt) => pt.x)) <= boundary.x, 'wrap never crosses boundary line');

  // Starboard tack (heading west, away from boundary) has maxDanger 0, strictly lower than a boundary-violating candidate.
  const pStbd = planPath({ x: 28, y: -18 }, { x: 0, y: 55 }, 90, -1, [bZone], map, { boundary });
  assert.equal(pStbd.maxDanger, 0);

  const best = chooseBestPath([
    { id: 'bad', maxDanger: DANGER_BOUNDARY, eff: 50, dangerEff: 500 },
    { id: 'row', maxDanger: DANGER_ROW, eff: 120, dangerEff: 200 },
    { id: 'clean', maxDanger: 0, eff: 140, dangerEff: 140 },
  ]);
  assert.equal(best.id, 'clean');

  // When all zero-danger paths are blocked, choose lowest maxDanger (then lowest dangerEff).
  const fallback = chooseBestPath([
    { id: 'bound', maxDanger: DANGER_BOUNDARY, eff: 40, dangerEff: 200 },
    { id: 'row-long', maxDanger: DANGER_ROW, eff: 120, dangerEff: 250 },
    { id: 'row-short', maxDanger: DANGER_ROW, eff: 90, dangerEff: 180 },
  ]);
  assert.equal(fallback.id, 'row-short');
});

test('Scenario 37: port bot avoids east room boundary instead of ducking across it for Rule 10', () => {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 37 });
  const sim = core.sim;

  let maxX0 = -Infinity;
  let minBoundDist0 = Infinity;
  let minClear01 = Infinity;
  let sampleState = null;

  for (let i = 0; i < 600; i++) { // 20 s
    const out = core.tick({ dt: DT, held: [], present: i === 15 });
    const [b0] = sim.players;
    const d0 = sim.boundary.distanceOf(b0).dist;
    if (b0.x > maxX0) maxX0 = b0.x;
    if (d0 < minBoundDist0) minBoundDist0 = d0;
    minClear01 = Math.min(minClear01, polygonClearance(hullVerticesWorld(b0), hullVerticesWorld(sim.players[1])));
    if (i === 15) sampleState = out.state;
  }

  // The boats really meet (within 8 m) and boat 0 keeps clear. (Since the
  // keep-clear threat no longer predicts her own turn, her turn off the
  // boundary no longer raises a Rule 10 threat she then luffs for: she
  // passes 4.3 m clear on her course, no keep-clear layer needed.)
  assert.ok(minClear01 < 8, 'Boat 0 actually met boat 1: closest ' + minClear01);
  assert.ok(minClear01 > 1.5, 'Boat 0 kept clear of boat 1: closest ' + minClear01);
  assert.equal(getIncidents().length, 0, 'no incidents');
  assert.ok(maxX0 < sim.boundary.x, 'Boat 0 stayed inside east boundary: maxX0=' + maxX0);
  assert.ok(minBoundDist0 > 0, 'Boat 0 kept positive hull clearance from boundary: ' + minBoundDist0);
  assert.equal(sim.boundary.crossings.length, 0, '0 boundary crossings');
  assert.equal(pendingPenaltyCount(sim.players[0]), 0, 'Boat 0 has 0 penalties');
  assert.equal(pendingPenaltyCount(sim.players[1]), 0, 'Boat 1 has 0 penalties');

  // Verify sceneState emits danger levels in zn (7th element) and bz (boundary danger 4).
  assert.ok(sampleState, 'sample sceneState captured');
  const sb0 = sampleState.boats[0];
  assert.ok(Array.isArray(sb0.zn) && sb0.zn.length >= 1, 'zn emitted for boat 0');
  assert.equal(sb0.zn[0].length, 7, 'zn tuple includes 7th danger element');
  assert.equal(sb0.zn[0][6], DANGER_SOFT, 'row oval danger is 1');
  assert.ok(Array.isArray(sb0.bz) && sb0.bz.length === 2, 'bz emits both east/west boundary strips');
  assert.equal(sb0.bz[0][5], DANGER_BOUNDARY, 'boundary strip danger is 4');
});

test('botAimGuides renders danger level labels when bot_aim_point is on, stays silent when off', () => {
  const boats = [
    {
      id: 'b0', x: 26, y: -24, ha: 0,
      aim: [0, 55],
      zn: [
        [36, -16, 4, 20, -4, 6, DANGER_ROW],
        [0, 55, 11, 0, 55, 11, DANGER_MARK],
      ],
      bz: [[1, 40, 36, -98, 98, DANGER_BOUNDARY]],
    },
  ];

  // Off by default -> nothing drawn.
  assert.equal(botAimGuides(boats, { bot_aim_point: false }).length, 0);

  // On -> renders D2, D3, and boundary D4 badges + dashed boundary danger line.
  const guides = botAimGuides(boats, { bot_aim_point: true });
  const labels = guides.filter((g) => g.type === 'label').flatMap((g) => g.lines.map((l) => l.text));
  assert.ok(labels.includes('danger zone · D2'), JSON.stringify(labels));
  assert.ok(labels.includes('danger zone · D3'), JSON.stringify(labels));
  assert.ok(labels.includes('boundary · D4'), JSON.stringify(labels));
  assert.ok(guides.some((g) => g.type === 'guide' && Math.abs(g.x1 - 36) < 0.01 && Math.abs(g.x2 - 36) < 0.01), 'dashed inner boundary danger line drawn at x=36');

  // Legacy 6-element zn tuple still renders plain "danger zone".
  const legacy = botAimGuides([{ id: 'b0', x: 0, y: 0, aim: [0, 10], zn: [[5, 5, 4, 15, 5, 6]] }], { bot_aim_point: true });
  const legacyLabels = legacy.filter((g) => g.type === 'label').flatMap((g) => g.lines.map((l) => l.text));
  assert.ok(legacyLabels.includes('danger zone'), JSON.stringify(legacyLabels));
});

test('rule13Filter never postpones a boundary-avoiding tack (danger 4) for a lower-danger boat (danger 2)', () => {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 37 });
  const sim = core.sim;
  core.tick({ dt: DT, held: [], present: false });
  const [b0, b1] = sim.players;
  const bot0 = sim.raceBots[0];
  // Place boat 0 right beside the east boundary (x=37, heading east on port tack),
  // with boat 1 close by on starboard tack so wouldTackInto would normally postpone.
  const me = boatSnap(b0.boatId, 37, -15, 50, 2.6);
  const blocker = boatSnap(b1.boatId, 30, -10, -50, 2.6);
  bot0.zones = noGoZones(me, [blocker], 90, { map: sim.map, boundary: sim.boundary });
  const out = bot0.rule13Filter(b0, me, [blocker], 1, 90, -50);
  assert.equal(out, -50, 'boundary-avoiding tack onto starboard (-50) is not postponed');
});

// Bot debug overlay during a penalty turn: step() returns early while she takes
// the 360° turn, so the last planned zones / paths must not stay frozen in
// place; they come back on the first planning step after the turn.
test('bot danger zones and planned paths are cleared while a bot takes a penalty turn, and return after it', async () => {
  const { chargePendingPenalty } = await import('../src/rules.js');
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 32 });
  const sim = core.sim;
  let state = null;
  const tick = () => { state = core.tick({ dt: DT, held: [], present: true }).state; };
  for (let i = 0; i < 60; i++) tick();
  const bot = sim.raceBots[0], b = sim.players[0];

  // Before: zones planned, scene emits zn / bz and the planned path.
  assert.ok(bot.zones.length > 0, 'zones planned before the penalty');
  assert.ok(bot.path, 'path planned before the penalty');
  assert.ok(state.boats[0].zn && state.boats[0].zn.length >= 1, 'zn emitted before the penalty');
  assert.ok(state.boats[0].bz && state.boats[0].bz.length >= 1, 'bz emitted before the penalty');
  assert.ok(state.boats[0].pth, 'pth emitted before the penalty');

  chargePendingPenalty(b, { time: sim.rulesTime });
  tick();
  assert.equal(!!b.penalty_turn, true, 'bot entered the penalty turn');
  let turnSteps = 0;
  while (b.penalty_turn && turnSteps < 30 * 30) {
    assert.deepEqual(bot.zones, [], `zones cleared during the penalty turn (step ${turnSteps})`);
    assert.equal(bot.path, null, `path cleared during the penalty turn (step ${turnSteps})`);
    assert.equal(bot.pathTack, null, `tack path cleared during the penalty turn (step ${turnSteps})`);
    const sb = state.boats[0];
    assert.equal(sb.zn, undefined, 'no frozen zn during the penalty turn');
    assert.equal(sb.bz, undefined, 'no frozen bz during the penalty turn');
    assert.equal(sb.pth, undefined, 'no frozen pth during the penalty turn');
    assert.equal(sb.ptk, undefined, 'no frozen ptk during the penalty turn');
    assert.equal(sb.mt, undefined, 'no frozen mt during the penalty turn');
    tick();
    turnSteps++;
  }
  assert.ok(turnSteps > 30, `penalty turn lasted ${turnSteps} steps`);
  assert.equal(!!b.penalty_turn, false, 'penalty turn ended');

  // After: the step that ends the turn plans again.
  assert.ok(bot.zones.length > 0, 'zones populated again once the penalty turn ended');
  assert.ok(bot.path, 'path planned again once the penalty turn ended');
  assert.ok(state.boats[0].zn && state.boats[0].zn.length >= 1, 'zn emitted again after the penalty turn');
  assert.ok(state.boats[0].bz && state.boats[0].bz.length >= 1, 'bz emitted again after the penalty turn');
  assert.equal(bot.heldPaths, null, 'held paths restored');
  assert.equal(bot.stopped, false, 'bot still sailing');
});

test('Scenario 30: port bot ignores the far starboard boat (~50 m) and crosses ahead once she is close, with no fouls', () => {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 30 });
  core.tick({ dt: DT, held: [], present: false });
  const sim = core.sim;
  const boats = sim.players.slice();
  const [port, stbd] = boats.slice().sort((a, b) => b.twa - a.twa);
  const pb = sim.raceBots[boats.indexOf(port)];
  const tack0 = pb.tacks, sign0 = Math.sign(port.twa);
  const gap = () => Math.hypot(port.x - stbd.x, port.y - stbd.y);
  const prevP = boats.map((b) => pendingPenaltyCount(b));
  let pens = 0, coll = 0, wasT = false, tackAt = null, gapAt3s = null;
  for (let i = 0; i < 30 * 30; i++) {   // 30 s
    core.tick({ dt: DT, held: [], present: false });
    const t = (i + 1) * DT;
    if (tackAt === null && (pb.tacks > tack0 || Math.sign(port.twa) !== sign0)) tackAt = { t, gap: gap() };
    if (i === 3 * 30 - 1) gapAt3s = gap();
    boats.forEach((b, k) => { const n = pendingPenaltyCount(b); if (n > prevP[k]) pens += n - prevP[k]; prevP[k] = n; });
    let touching = false;
    for (const b of boats) for (let e = b.physics_model.getContactList(); e; e = e.next) if (e.contact.isTouching() && boats.some((o) => o !== b && o.physics_model === e.other)) touching = true;
    if (touching && !wasT) coll++;
    wasT = touching;
  }
  // On main (40 m activation range) she tacked at 0.03 s, 51.8 m apart.
  assert.ok(gapAt3s > 35, 'still well apart after 3 s: ' + gapAt3s);
  // Cross-ahead fix (scenario 39): 3 s ahead at the crossing she holds and
  // crosses ahead of the starboard bow instead of the lee-bow tack.
  // (A later tack, at ~24.7 s and ~57 m apart, is her course tack after the crossing.)
  if (tackAt && tackAt.t > 20) tackAt = null;
  assert.equal(tackAt, null, 'the port boat holds and crosses ahead instead of tacking' + (tackAt ? ' (tacked at ' + tackAt.t.toFixed(2) + ' s, ' + tackAt.gap.toFixed(1) + ' m)' : ''));
  assert.ok(boats.every((b) => Math.sign(b.twa) !== 0), 'boats still sailing');
  assert.equal(getIncidents().length, 0, 'no infringements');
  assert.equal(pens, 0, 'no penalties');
  assert.equal(coll, 0, 'no collisions');
});


// D1 / D2 split: the 8 s oval in front of a right-of-way boat is level 1 and
// ignored by default; level 2 is only the time-matched proposed collision
// point region (the meeting circle) along the planned path.
test('D1/D2 split: zoneHit and maxZoneDanger ignore the level-1 row oval by default, hit it with minDanger 1', () => {
  assert.equal(DEFAULT_MIN_DANGER, DANGER_ROW);
  const me = boatSnap('me', 0, 0, 50);
  const stbd = boatSnap('stbd', 12, 6, -50);
  const zones = noGoZones(me, [stbd], 90, {});
  const oval = zones.find((z) => z.kind === 'row');
  assert.ok(oval, 'row oval emitted');
  assert.equal(zoneDanger(oval), DANGER_SOFT, 'the 8 s oval is level 1');
  assert.equal(meetingDanger(oval), DANGER_ROW, 'its meeting circle is level 2');
  // Head straight at where the oval is.
  const h = Math.atan2(oval.x + oval.vx * 2 - me.x, -(oval.y + oval.vy * 2 - me.y));
  const soft = zoneHit(me, h, 2.6, zones, { minDanger: DANGER_SOFT });
  assert.ok(soft && soft.zone.kind === 'row' && soft.danger === DANGER_SOFT, 'asked for level 1: the oval is hit: ' + JSON.stringify(soft));
  assert.equal(maxZoneDanger(me, h, 2.6, zones, { minDanger: DANGER_SOFT }), DANGER_SOFT);
  assert.equal(zoneHit(me, h, 2.6, zones), null, 'by default the level-1 oval is ignored');
  assert.equal(maxZoneDanger(me, h, 2.6, zones), 0);
  // Mark-room (3), boundary and walls (4) are still seen by default.
  const wall = zones.concat([{ kind: 'wall', danger: DANGER_BOUNDARY, halfW: 2, halfH: 100 }]);
  assert.ok(maxZoneDanger({ x: 0, y: 0 }, Math.PI / 2, 3, wall) === DANGER_BOUNDARY);
});

test('D1/D2 split: the proposed collision point of a row boat is level 2 and still avoided by the planner', () => {
  const z = { kind: 'row', danger: DANGER_SOFT, meetDanger: DANGER_ROW, other: 's2', x: 12, y: -10, vx: -2.2, vy: 0, r: 3, r2: 3 };
  // Start (-4, -15): the meeting is ~10 m along the straight path, inside the 10 m activation range.
  const p = { x: -4, y: -15 }, aim = { x: 5, y: 55 };
  const map = { width: 100, height: 200 };
  const plain = planPath(p, aim, 90, 1, [], map, { vmgDeg: 50, wallMarginM: 9 });
  const m0 = meetings(plain.pts, [z], PATH_SPEED_MPS)[0];
  assert.ok(m0 && m0.conflict, JSON.stringify(m0));
  assert.equal(m0.danger, DANGER_ROW, 'meeting circle carries level 2');
  assert.equal(pathDanger(plain.pts, [z]).maxDanger, DANGER_ROW, 'the straight path through the collision point is level 2');
  const r = planPath(p, aim, 90, 1, [z], map, { vmgDeg: 50, wallMarginM: 9 });
  assert.ok(r.detours >= 1 && !r.blocked, 'the planner wraps the level-2 collision point');
  assert.equal(r.meets[0].danger, DANGER_ROW);
  assert.ok(r.maxDanger <= DANGER_ROW, 'maxDanger ' + r.maxDanger);
  // A truly level-1 meeting circle would be ignored by default.
  const l1 = { ...z, meetDanger: DANGER_SOFT };
  assert.equal(planPath(p, aim, 90, 1, [l1], map, { vmgDeg: 50, wallMarginM: 9 }).detours, 0);
  assert.equal(meetings(plain.pts, [l1], PATH_SPEED_MPS).length, 0);
});

test('D1/D2 split: scene emits the row oval as D1 and the meeting circle as D2; the overlay labels both', () => {
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 31 });
  let sawMt = null, sawZn = null, state = null;
  for (let i = 0; i < 30 * 14 && !sawMt; i++) {
    state = core.tick({ dt: DT, held: [], present: true }).state;
    for (const b of state.boats) {
      if (b.zn && b.zn.some((z) => z[6] === DANGER_SOFT)) sawZn = b;
      if (b.mt && b.mt.some((m) => m[5] !== 2)) { sawMt = b; break; }
    }
  }
  assert.ok(sawZn, 'a row oval emitted with danger 1');
  for (const b of state.boats) for (const z of b.zn || []) assert.notEqual(z[6], DANGER_ROW, 'no oval is emitted as level 2');
  assert.ok(sawMt, 'an active meeting circle emitted');
  const m = sawMt.mt.find((q) => q[5] !== 2);
  assert.equal(m.length, 7, 'mt tuple carries the danger as 7th element');
  assert.equal(m[6], DANGER_ROW, 'meeting circle is level 2');
  const guides = botAimGuides(state.boats, { bot_aim_point: true });
  const labels = guides.filter((g) => g.type === 'label');
  const texts = labels.flatMap((g) => g.lines.map((l) => l.text));
  assert.ok(texts.includes('danger zone · D1'), 'oval labelled D1: ' + JSON.stringify(texts));
  assert.ok(texts.includes('danger zone · D2'), 'meeting circle labelled D2: ' + JSON.stringify(texts));
  assert.ok(labels.some((g) => g.lines.some((l) => l.text === 'danger zone · D2') && /^botmt\d+_\d+$/.test(g.lines[0].id)), 'D2 badge id botmt<i>_<n>');
  // The D1 oval outline is drawn fainter than other zones.
  const faint = guides.filter((g) => g.type === 'guide' && g.opacity === 0.35);
  assert.ok(faint.length > 0, 'level-1 oval drawn fainter');
});

// Meeting circles (b.mt) and their D2 badge only for a real proposed
// collision point (gap <= 0) or a circle the plan wrapped round; a
// non-colliding pass (0 < gap, not wrapped) is not drawn.
test('meeting circles: a non-colliding pass within ~5-6 m draws no mt circle and no D2 badge, a wrapped crossing does', () => {
  // Scenario 32: the port boat is clearly behind the crossing and passes
  // astern of the starboard boat with a positive gap, never wrapping.
  const core = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.command({ type: 'devMode', on: true });
  core.command({ type: 'restart', scenario: 32 });
  const sim = core.sim;
  let passSteps = 0, znOnPass = 0, mtOnPass = 0, d2OnPass = 0;
  for (let i = 0; i < 30 * 20; i++) {
    const state = core.tick({ dt: DT, held: [], present: true }).state;
    const labels = botAimGuides(state.boats, { bot_aim_point: true }).filter((g) => g.type === 'label').flatMap((g) => g.lines.map((l) => l.text));
    (sim.raceBots || []).forEach((bt, k) => {
      const meets = bt.path && Array.isArray(bt.path.meets) ? bt.path.meets : [];
      const pass = meets.some((m) => m.t > 0.05 && m.gap > 0 && m.gap < 8 && !m.wrapped);
      if (!pass) return;
      passSteps++;
      const sb = state.boats[k];
      if (sb.zn && sb.zn.some((z) => z[6] === DANGER_SOFT)) znOnPass++;
      if (sb.mt) mtOnPass++;
    });
    if (passSteps > 0 && labels.includes('danger zone · D2')) d2OnPass++;
  }
  assert.ok(passSteps > 30, 'scenario 32 has non-colliding passes with 0 < gap < 8: ' + passSteps);
  assert.ok(znOnPass > 0, 'the D1 oval (zn) is still emitted on those steps');
  assert.equal(mtOnPass, 0, 'no mt circle on a non-colliding pass');
  assert.equal(d2OnPass, 0, 'no danger zone · D2 badge on a non-colliding pass');

  // Scenario 31: the port boat ducks, wrapping the starboard boat's meeting
  // circle: mt and the D2 badge are emitted.
  const c2 = new SimCore({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  c2.command({ type: 'devMode', on: true });
  c2.command({ type: 'restart', scenario: 31 });
  let wrappedMt = 0, wrappedD2 = 0, farReal = 0;
  for (let i = 0; i < 30 * 14; i++) {
    const state = c2.tick({ dt: DT, held: [], present: true }).state;
    const labels = botAimGuides(state.boats, { bot_aim_point: true }).filter((g) => g.type === 'label').flatMap((g) => g.lines.map((l) => l.text));
    (c2.sim.raceBots || []).forEach((bt, k) => {
      const meets = bt.path && Array.isArray(bt.path.meets) ? bt.path.meets : [];
      if (meets.some((m) => m.wrapped)) {
        const sb = state.boats[k];
        if (sb.mt && sb.mt.some((m) => m[5] !== 2 && m[6] === DANGER_ROW)) wrappedMt++;
        if (labels.includes('danger zone · D2')) wrappedD2++;
      }
      // A far collision course (gap <= 0, beyond the activation range) is still drawn, faint.
      if (meets.some((m) => m.t > 0.05 && m.gap <= 0 && m.far) && state.boats[k].mt) farReal++;
    });
  }
  assert.ok(wrappedMt > 0, 'wrapped avoidance emits mt with D2');
  assert.ok(wrappedD2 > 0, 'wrapped avoidance shows danger zone · D2');
  assert.ok(farReal > 0, 'a far real collision course is still drawn');
});
