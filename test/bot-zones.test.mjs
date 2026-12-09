// No-go zones (bot-rules.js noGoZones / zoneHit) and their debug draw.
import test from 'node:test';
import assert from 'node:assert/strict';
import { noGoZones, zoneHit, WALL_ZONE_M } from '../src/bot-rules.js';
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

test('debug draw: zones drawn as circles now and ahead', () => {
  const g = botAimGuides([{ id: 'a', x: 0, y: 0, aim: [10, 0], zn: [[20, 0, 6, 12, 0]] }], {});
  const now = g.filter((q) => Math.abs(Math.hypot(q.x1 - 20, q.y1) - 6) < 1e-6);
  const ahead = g.filter((q) => Math.abs(Math.hypot(q.x1 - 12, q.y1) - 6) < 1e-6);
  assert.ok(now.length >= 8 && ahead.length >= 8, `${now.length} ${ahead.length}`);
});
