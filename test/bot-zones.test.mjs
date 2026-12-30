// No-go zones (bot-rules.js noGoZones / zoneHit) and their debug draw.
import test from 'node:test';
import assert from 'node:assert/strict';
import './dom-stub.mjs';
import { snapshot, noGoZones, zoneHit, WALL_ZONE_M, segmentDistance, capsuleOutside, zoneCapsule, ZONE_R_NOW_M, ZONE_R_AHEAD_M, DANGER_SOFT, DANGER_ROW } from '../src/bot-rules.js';
import { headingForTwa } from '../src/course-bot.js';
import { botAimGuides } from '../src/scene-build.js';

// Right-of-way ovals are level 1 and ignored by zoneHit unless asked for.
const SOFT = { minDanger: 1 };

test('a moving right-of-way zone blocks the heading into it, not the one away', () => {
  const me = { x: 0, y: 0 };
  // Zone 20 m to the east, moving west at 1 m/s, radius 6.
  const zones = [{ kind: 'row', other: 'o', x: 20, y: 0, vx: -1, vy: 0, r: 6 }];
  const east = Math.PI / 2, west = -Math.PI / 2;   // heading (sin h, -cos h)
  const hit = zoneHit(me, east, 2, zones, SOFT);
  assert.ok(hit && hit.zone.other === 'o' && hit.t <= 8, JSON.stringify(hit));
  assert.equal(zoneHit(me, west, 2, zones, SOFT), null);
});

test('a zone she is already inside only counts while she gets deeper', () => {
  const zones = [{ kind: 'row', other: 'o', x: 2, y: 0, vx: 0, vy: 0, r: 6 }];
  assert.ok(zoneHit({ x: 0, y: 0 }, Math.PI / 2, 2, zones, SOFT));
  assert.equal(zoneHit({ x: 0, y: 0 }, -Math.PI / 2, 2, zones, SOFT), null);
});

test('walls: the map edge WALL_ZONE_M inside it', () => {
  const zones = noGoZones({ x: 0, y: 0, vx: 0, vy: 0, hull: [] }, [], 0, { map: { width: 100, height: 200 } });
  assert.equal(zones.length, 1);
  assert.equal(zones[0].kind, 'wall');
  assert.equal(zones[0].halfW, 50 - WALL_ZONE_M);
  assert.ok(zoneHit({ x: 40, y: 0 }, Math.PI / 2, 2, zones));        // east into the wall
  assert.equal(zoneHit({ x: 40, y: 0 }, -Math.PI / 2, 2, zones), null);
});

test('capsule covers the space between the two circles', () => {
  // Zone 20 m east, moving east at 2.5 m/s: the capsule runs (20, 0) to (40, 0), r 6.
  const zones = [{ kind: 'row', other: 'o', x: 20, y: 0, vx: 2.5, vy: 0, r: 6 }];
  // A boat south of the middle, heading north at 2 m/s: crosses between the
  // two circles (mid-segment, 10 m from each centre).
  const hit = zoneHit({ x: 30, y: -20 }, Math.PI, 2, zones, SOFT);
  assert.ok(hit && hit.zone.other === 'o', JSON.stringify(hit));
  // Heading away: none.
  assert.equal(zoneHit({ x: 30, y: -20 }, 0, 2, zones, SOFT), null);
  // Past the far end cap: within r beyond (40, 0).
  assert.ok(zoneHit({ x: 44, y: -20 }, Math.PI, 2, zones, SOFT));
  // Beyond the cap: (48, 0) is 8 m past the end.
  assert.equal(zoneHit({ x: 48, y: -20 }, Math.PI, 2, zones, SOFT), null);
});

test('segment distance', () => {
  assert.ok(Math.abs(segmentDistance({ x: 5, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 }) - 3) < 1e-9);
  assert.ok(Math.abs(segmentDistance({ x: 13, y: 4 }, { x: 0, y: 0 }, { x: 10, y: 0 }) - 5) < 1e-9);
  assert.ok(Math.abs(segmentDistance({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 }) - 5) < 1e-9);
});

test('debug draw: one dashed capsule outline per zone', () => {
  const g = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0], zn: [[20, 0, 6, 40, 0]] }], { bot_aim_point: true });
  const onOutline = (q) => Math.abs(q.y1) <= 6 + 1e-6 && Math.abs(q.y2) <= 6 + 1e-6 && q.x1 >= 14 - 1e-6 && q.x2 >= 14 - 1e-6 && q.x1 <= 46 + 1e-6 && q.x2 <= 46 + 1e-6;
  const outline = g.filter((q) => q.type === 'guide' && onOutline(q));
  assert.ok(outline.length >= 10, String(outline.length));
  // Sides at r from the segment, and a cap beyond each end.
  assert.ok(outline.some((q) => Math.abs(Math.abs(q.y1) - 6) < 1e-6 && Math.abs(Math.abs(q.y2) - 6) < 1e-6));
  assert.ok(outline.some((q) => q.x1 > 40 && q.x2 > 40));
  assert.ok(outline.some((q) => q.x1 < 20 && q.x2 < 20));
  // No line along the core between the ends.
  assert.equal(outline.filter((q) => Math.abs(q.y1) < 1e-9 && Math.abs(q.y2) < 1e-9).length, 0);
});

test('no aim lines: neither boat to aim nor a second line, no diamond', () => {
  const all = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0], sa: [10, 20], wpr: 'duck' }], { bot_aim_point: true });
  // The only label is the aim's "point" badge.
  assert.deepEqual(all.filter((q) => q.type === 'label').map((q) => q.lines[0].text), ['point']);
  const g = all.filter((q) => q.type === 'guide');
  const none = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0] }], { bot_aim_point: true }).filter((q) => q.type === 'guide');
  // Only the ring and its ticks: nothing but around the aim (10, 0).
  assert.ok(none.every((q) => Math.hypot(q.x1 - 10, q.y1) <= 2.7 && Math.hypot(q.x2 - 10, q.y2) <= 2.7));
  assert.ok(g.every((q) => Math.hypot(q.x1 - 10, q.y1) <= 2.7 && Math.hypot(q.x2 - 10, q.y2) <= 2.7));
});

test('row zone: constant 3 m radius (6 m diameter), not speed dependent', () => {
  assert.equal(ZONE_R_NOW_M, 3);
  assert.equal(ZONE_R_AHEAD_M, 3);
  // Heading (sin h, -cos h): north = PI.
  // Zone at (0, 0) moving north at 2.5 m/s: segment (0, 0) -> (0, 20).
  const zones = [{ kind: 'row', other: 'o', x: 0, y: 0, vx: 0, vy: 2.5, r: ZONE_R_NOW_M, r2: ZONE_R_AHEAD_M }];
  // 2.9 m to the east is inside, 3.1 m outside, at the far end, the boat end and the middle.
  for (const y of [19, 1, 10]) {
    assert.ok(capsuleOutside({ x: 2.9, y }, zoneCapsule(zones[0])) < 0, 'inside at y ' + y);
    assert.ok(capsuleOutside({ x: 3.1, y }, zoneCapsule(zones[0])) > 0, 'outside at y ' + y);
  }
});

test('mark-room zone keeps one radius at both ends', () => {
  const cap = zoneCapsule({ kind: 'room', x: 0, y: 0, vx: 0, vy: 0, r: 11 });
  assert.equal(cap.rA, 11);
  assert.equal(cap.rB, 11);
});

test('debug draw: tapered outline reaches 4 m at the boat end and 6 m ahead', () => {
  const g = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0], zn: [[20, 0, 4, 40, 0, 6]] }], { bot_aim_point: true }).filter((q) => q.type === 'guide');
  const near = g.filter((q) => Math.abs(q.x1 - 20) < 0.3 && Math.abs(q.y1) > 3);
  assert.ok(near.some((q) => Math.abs(Math.abs(q.y1) - 4) < 0.05), JSON.stringify(near));
  const far = g.filter((q) => Math.abs(q.x1 - 40) < 0.3 && Math.abs(q.y1) > 3);
  assert.ok(far.some((q) => Math.abs(Math.abs(q.y1) - 6) < 0.05), JSON.stringify(far));
});

// Rule 11 / 12: a simple stationary level-2 circle around the right-of-way
// boat's position now, instead of the 8 s D1 oval.
const ZWIND = 90; // from +Y
function zboat(id, x, y, twa, speed = 2) {
  const h = headingForTwa(twa, ZWIND);
  const fx = Math.sin(h), fy = -Math.cos(h);
  const rx = fy, ry = -fx;
  const pts = [[2, 0], [0.6, 0.7], [-2, 0.7], [-2, -0.7], [0.6, -0.7]].map(([a, b]) => ({ x: x + fx * a + rx * b, y: y + fy * a + ry * b }));
  return snapshot({ boatId: id, x, y, hull_angle: h, twa, vx: fx * speed, vy: fy * speed, _ruleHull: pts, tacking: false });
}

function assertStationaryD2(z, rule, o) {
  assert.equal(z.kind, 'row');
  assert.equal(z.rule, rule);
  assert.equal(z.stationary, true);
  assert.equal(z.danger, DANGER_ROW);
  assert.equal(z.meetDanger, DANGER_ROW);
  assert.equal(z.vx, 0);
  assert.equal(z.vy, 0);
  assert.equal(z.x, o.x);
  assert.equal(z.y, o.y);
  assert.equal(z.r, 3);
  assert.equal(z.r, ZONE_R_NOW_M);
  assert.equal(z.r2, ZONE_R_NOW_M);
  const cap = zoneCapsule(z);
  assert.deepEqual(cap.a, cap.b, 'zero-length capsule: a circle');
}

test('Rule 11: windward keep-clear boat gets a stationary D2 circle around the leeward boat', () => {
  const lee = zboat('l', 0, 0, -50, 2);
  const win = zboat('w', 2.4, 4.4, -45, 2.4);
  const zones = noGoZones(win, [lee], ZWIND);
  assert.equal(zones.length, 1);
  assertStationaryD2(zones[0], 'Rule 11', lee);
  assert.equal(noGoZones(lee, [win], ZWIND).length, 0, 'the leeward right-of-way boat gets no zone');
});

test('Rule 12: clear-astern keep-clear boat gets a stationary D2 circle around the boat ahead', () => {
  const ahead = zboat('a', 0, 0, -50, 1);
  const h = headingForTwa(-50, ZWIND);
  const astern = zboat('b', -Math.sin(h) * 7, Math.cos(h) * 7, -50, 2.5);
  const zones = noGoZones(astern, [ahead], ZWIND);
  assert.equal(zones.length, 1);
  assertStationaryD2(zones[0], 'Rule 12', ahead);
});

test('Rule 10 keeps the D1 velocity oval (danger 1, moving with her velocity)', () => {
  const port = zboat('p', -8, -19, 50);
  const stbd = zboat('s', 12, -19, -50, 2.7);
  const zones = noGoZones(port, [stbd], ZWIND);
  assert.equal(zones.length, 1);
  const z = zones[0];
  assert.equal(z.rule, 'Rule 10');
  assert.equal(z.stationary, undefined);
  assert.equal(z.danger, DANGER_SOFT);
  assert.equal(z.meetDanger, DANGER_ROW);
  assert.equal(z.vx, stbd.vx);
  assert.equal(z.vy, stbd.vy);
  assert.ok(Math.hypot(z.vx, z.vy) > 1);
});

test('Rule 18 mark-room keeps the moving row zone of the boat entitled to room', () => {
  const me = zboat('m', 0, 0, -50, 2);
  const inside = { ...zboat('i', 3, 5, -50, 2), room: true };
  const zones = noGoZones(me, [inside], ZWIND, { mark: { x: 2, y: 8 } });
  const row = zones.find((z) => z.kind === 'row');
  assert.ok(row, 'row zone for the boat entitled to mark-room');
  assert.equal(row.rule, 'Rule 18');
  assert.equal(row.stationary, undefined);
  assert.equal(row.danger, DANGER_SOFT);
  assert.equal(row.vx, inside.vx);
  assert.equal(row.vy, inside.vy);
  assert.ok(zones.some((z) => z.kind === 'room'), 'mark-room circle around the mark');
});

test('debug draw: a zero-length D2 capsule is a clean dashed circle with one D2 badge', () => {
  const g = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [40, 0], zn: [[5, 5, 3, 5, 5, 3, DANGER_ROW]] }], { bot_aim_point: true });
  const ring = g.filter((q) => q.type === 'guide' && [q.x1, q.y1, q.x2, q.y2].every(Number.isFinite)
    && Math.hypot((q.x1 + q.x2) / 2 - 5, (q.y1 + q.y2) / 2 - 5) < 3.2);
  assert.ok(ring.length >= 12, 'circle outline drawn: ' + ring.length);
  for (const q of ring) {
    assert.equal(q.opacity, 0.6, 'D2 drawn at opacity 0.6');
    for (const [x, y] of [[q.x1, q.y1], [q.x2, q.y2]]) assert.ok(Math.abs(Math.hypot(x - 5, y - 5) - 3) < 0.1, 'on the 3 m circle');
  }
  // Covers all directions around the centre.
  const quads = new Set(ring.map((q) => (q.x1 >= 5 ? 1 : 0) + (q.y1 >= 5 ? 2 : 0)));
  assert.equal(quads.size, 4, 'outline all round the circle');
  assert.equal(g.some((q) => [q.x1, q.y1, q.x2, q.y2, q.x, q.y].some((v) => v !== undefined && !Number.isFinite(v))), false, 'no NaN');
  const labels = g.filter((q) => q.type === 'label' && !String(q.lines[0].id).startsWith('botak')).map((q) => q.lines[0].text);
  assert.deepEqual(labels, ['danger zone · D2']);
});
