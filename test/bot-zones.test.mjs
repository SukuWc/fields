// No-go zones (bot-rules.js noGoZones / zoneHit) and their debug draw.
import test from 'node:test';
import assert from 'node:assert/strict';
import { noGoZones, zoneHit, WALL_ZONE_M, segmentDistance, capsuleOutside, zoneCapsule, ZONE_R_NOW_M, ZONE_R_AHEAD_M } from '../src/bot-rules.js';
import { botAimGuides } from '../src/scene-build.js';

test('a moving right-of-way zone blocks the heading into it, not the one away', () => {
  const me = { x: 0, y: 0 };
  // Zone 20 m to the east, moving west at 1 m/s, radius 6.
  const zones = [{ kind: 'row', other: 'o', x: 20, y: 0, vx: -1, vy: 0, r: 6 }];
  const east = Math.PI / 2, west = -Math.PI / 2;   // heading (sin h, -cos h)
  const hit = zoneHit(me, east, 2, zones);
  assert.ok(hit && hit.zone.other === 'o' && hit.t <= 8, JSON.stringify(hit));
  assert.equal(zoneHit(me, west, 2, zones), null);
});

test('a zone she is already inside only counts while she gets deeper', () => {
  const zones = [{ kind: 'row', other: 'o', x: 2, y: 0, vx: 0, vy: 0, r: 6 }];
  assert.ok(zoneHit({ x: 0, y: 0 }, Math.PI / 2, 2, zones));
  assert.equal(zoneHit({ x: 0, y: 0 }, -Math.PI / 2, 2, zones), null);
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
  const hit = zoneHit({ x: 30, y: -20 }, Math.PI, 2, zones);
  assert.ok(hit && hit.zone.other === 'o', JSON.stringify(hit));
  // Heading away: none.
  assert.equal(zoneHit({ x: 30, y: -20 }, 0, 2, zones), null);
  // Past the far end cap: within r beyond (40, 0).
  assert.ok(zoneHit({ x: 44, y: -20 }, Math.PI, 2, zones));
  // Beyond the cap: (48, 0) is 8 m past the end.
  assert.equal(zoneHit({ x: 48, y: -20 }, Math.PI, 2, zones), null);
});

test('segment distance', () => {
  assert.ok(Math.abs(segmentDistance({ x: 5, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 }) - 3) < 1e-9);
  assert.ok(Math.abs(segmentDistance({ x: 13, y: 4 }, { x: 0, y: 0 }, { x: 10, y: 0 }) - 5) < 1e-9);
  assert.ok(Math.abs(segmentDistance({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 }) - 5) < 1e-9);
});

test('debug draw: one dashed capsule outline per zone', () => {
  const g = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0], zn: [[20, 0, 6, 40, 0]] }], {});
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

test('aim lines: boat to waypoint, waypoint to strategic aim; diamond fully visible', () => {
  const g = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0], sa: [10, 20], wpr: 'duck' }], {});
  const second = g.filter((q) => q.type === 'guide' && Math.abs(q.x1 - 10) < 1e-6 && Math.abs(q.x2 - 10) < 1e-6 && q.y1 > 1.5 && q.y2 < 18.5 && q.y2 > q.y1);
  assert.ok(second.length >= 3, String(second.length));
  const dia = g.filter((q) => q.type === 'guide' && Math.abs(Math.hypot(q.x1 - 10, q.y1 - 20) - 1.6) < 0.01);
  assert.ok(dia.length >= 4 && dia.every((q) => q.opacity >= 0.95), JSON.stringify(dia.map((q) => q.opacity)));
  // No waypoint: no second line (the ring is symmetric about y = 0).
  const none = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0] }], {});
  const up = none.filter((q) => q.y1 > 3), down = none.filter((q) => q.y1 < -3);
  assert.equal(up.length, 0);
  assert.equal(down.length, 0);
});

test('tapered row zone: 4 m at the boat, 6 m ahead, not speed dependent', () => {
  assert.equal(ZONE_R_NOW_M, 4);
  assert.equal(ZONE_R_AHEAD_M, 6);
  // Heading (sin h, -cos h): north = PI.
  // Zone at (0, 0) moving north at 2.5 m/s: segment (0, 0) -> (0, 20).
  const zones = [{ kind: 'row', other: 'o', x: 0, y: 0, vx: 0, vy: 2.5, r: ZONE_R_NOW_M, r2: ZONE_R_AHEAD_M }];
  // 5 m to the east of the far end, heading west: inside (radius 6 there).
  assert.ok(capsuleOutside({ x: 5, y: 19 }, zoneCapsule(zones[0])) < 0);

  // 5 m to the east of the boat end, heading west: outside (radius 4 there).
  assert.ok(capsuleOutside({ x: 5, y: 1 }, zoneCapsule(zones[0])) > 0);

  // Linear in between: 4.9 m east at the middle (radius 5) is inside, 5.1 m outside.
  assert.ok(capsuleOutside({ x: 4.9, y: 10 }, zoneCapsule(zones[0])) < 0);
  assert.ok(capsuleOutside({ x: 5.1, y: 10 }, zoneCapsule(zones[0])) > 0);
});

test('mark-room zone keeps one radius at both ends', () => {
  const cap = zoneCapsule({ kind: 'room', x: 0, y: 0, vx: 0, vy: 0, r: 11 });
  assert.equal(cap.rA, 11);
  assert.equal(cap.rB, 11);
});

test('debug draw: tapered outline reaches 4 m at the boat end and 6 m ahead', () => {
  const g = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0], zn: [[20, 0, 4, 40, 0, 6]] }], {}).filter((q) => q.type === 'guide');
  const near = g.filter((q) => Math.abs(q.x1 - 20) < 0.3 && Math.abs(q.y1) > 3);
  assert.ok(near.some((q) => Math.abs(Math.abs(q.y1) - 4) < 0.05), JSON.stringify(near));
  const far = g.filter((q) => Math.abs(q.x1 - 40) < 0.3 && Math.abs(q.y1) > 3);
  assert.ok(far.some((q) => Math.abs(Math.abs(q.y1) - 6) < 0.05), JSON.stringify(far));
});
