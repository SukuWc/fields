// Room bot opponents (Sim.spawnBoat { bot: true }, Room spawnBots / removeBots,
// RemoteHost roomBots event): adding 1 or more bot opponents in a room,
// removing / clearing them, room cap enforcement, restart persistence,
// non-voter status, admin-gate freedom, empty-room cleanup, and replay logging.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SimCore } from '../src/host.js';
import { Room } from '../apps/server/room.js';
import { MAX_PLAYER_BOATS } from '../apps/server/room.js';
import { MAX_BOATS_PER_CLIENT } from '../apps/server/room.js';
import { WebSocket } from 'ws';
import { startServer } from '../apps/server/index.js';
import { RemoteHost } from '../src/remote-host.js';

function fakeClient() {
  const sent = [];
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent,
    send(s) { sent.push(typeof s === 'string' ? JSON.parse(s) : s); },
    results() { return sent.filter((m) => m.type === 'result'); },
    events(type) { return sent.filter((m) => m.type === 'event' && m.ev && m.ev.type === type).map((m) => m.ev); },
  };
}

function makeRoom(opts = {}) {
  const room = new Room('bots-test', { lockstep: true, fieldHz: 0, ...opts });
  const c1 = fakeClient();
  room.join(c1);
  room.message(c1, { type: 'init', opts: { mapW: 100, mapH: 200, simRes: '4f', scenario: 2 } });
  // Step 3 frames so the scenario is initialised (start line placed).
  for (let i = 0; i < 3; i++) room.step({ dt: 1 / 30, held: [], present: false });
  return { room, c1 };
}

test('Sim.spawnBoat({ bot: true }) enables botHelm and CourseBot, and removeBoat cleans helmBots', () => {
  const core = new SimCore({ mapW: 100, mapH: 200, simRes: '4f' });
  core.command({ type: 'restart', scenario: 2 });
  for (let i = 0; i < 3; i++) core.tick({ dt: 1 / 30, held: [], present: false });
  const r = core.command({ type: 'spawnBoat', name: 'Bot 1', color: 0x1e88e5, bot: true });
  assert.ok(r && r.id);
  assert.equal(r.bot, true);
  const boat = core.sim.players.find((b) => b.spawnId === r.id);
  assert.ok(boat);
  assert.equal(boat.botHelm, true);
  assert.equal(boat.autopilot_enabled, true);
  core.tick({ dt: 1 / 30, held: [], present: false });
  assert.equal(core.sim.helmBots.has(boat.boatId), true);
  const removed = core.command({ type: 'removeBoat', id: r.id });
  assert.equal(removed, true);
  assert.equal(core.sim.helmBots.has(boat.boatId), false);
});

test('Room spawnBots adds 1 or multiple bots, broadcasts roomBots, and does not affect client ownership or bindings', () => {
  const { room, c1 } = makeRoom();
  const c2 = fakeClient();
  room.join(c2);
  room.message(c2, { type: 'init' });

  // Add 1 bot
  room.message(c1, { type: 'command', id: 1, c: { type: 'spawnBots', count: 1 } });
  const r1 = c1.results().find((m) => m.id === 1).r;
  assert.equal(r1.ok, true);
  assert.equal(r1.added, 1);
  assert.equal(r1.bots.length, 1);
  assert.equal(r1.bots[0].name, 'Bot 1');

  // Add 3 more bots
  room.message(c1, { type: 'command', id: 2, c: { type: 'spawnBots', count: 3 } });
  const r2 = c1.results().find((m) => m.id === 2).r;
  assert.equal(r2.ok, true);
  assert.equal(r2.added, 3);
  assert.deepEqual(r2.bots.map((b) => b.name), ['Bot 1', 'Bot 2', 'Bot 3', 'Bot 4']);

  // Both clients received roomBots events
  assert.equal(c1.events('roomBots').at(-1).bots.length, 4);
  assert.equal(c2.events('roomBots').at(-1).bots.length, 4);

  // New client joining sees bots in welcome
  const c3 = fakeClient();
  room.join(c3);
  room.message(c3, { type: 'init' });
  const welcome3 = c3.sent.find((m) => m.type === 'welcome');
  assert.equal(welcome3.bots.length, 4);

  // Every bot in sim has botHelm = true
  for (const b of r2.bots) {
    const simBoat = room.core.sim.players.find((p) => p.spawnId === b.id);
    assert.ok(simBoat && simBoat.botHelm === true, b.name + ' has botHelm');
  }

  // Human client still owns 0 boats and can spawn MAX_BOATS_PER_CLIENT own boats
  assert.equal((room.owned.get(c1) || []).length, 0);
  for (let i = 0; i < MAX_BOATS_PER_CLIENT; i++) {
    room.message(c1, { type: 'command', id: 10 + i, c: { type: 'spawnBoat', name: 'Human ' + (i + 1) } });
    const rh = c1.results().find((m) => m.id === 10 + i).r;
    assert.ok(rh && rh.id, 'human boat ' + (i + 1) + ' spawned');
  }
  assert.equal((room.owned.get(c1) || []).length, MAX_BOATS_PER_CLIENT);

  // Bots are not voters: only c1 (with human boats) is a voter
  assert.equal(room._voters().size, 1);
  assert.equal(room._voters().has(c1), true);
});

test('Room enforces MAX_PLAYER_BOATS across humans + bots, supports partial add, removeBots, and clear', () => {
  const { room, c1 } = makeRoom();
  // Spawn 1 human boat
  room.message(c1, { type: 'command', id: 1, c: { type: 'spawnBoat', name: 'Ann' } });
  // Ask for MAX_PLAYER_BOATS bots -> fills remaining MAX_PLAYER_BOATS - 1 slots
  room.message(c1, { type: 'command', id: 2, c: { type: 'spawnBots', count: MAX_PLAYER_BOATS } });
  const r2 = c1.results().find((m) => m.id === 2).r;
  assert.equal(r2.ok, true);
  assert.equal(r2.added, MAX_PLAYER_BOATS - 1);
  assert.equal(r2.bots.length, MAX_PLAYER_BOATS - 1);

  // Room is now full -> error
  room.message(c1, { type: 'command', id: 3, c: { type: 'spawnBots', count: 1 } });
  const r3 = c1.results().find((m) => m.id === 3).r;
  assert.match(r3.error, /room is full/);

  // Remove 2 bots
  room.message(c1, { type: 'command', id: 4, c: { type: 'removeBots', count: 2 } });
  const r4 = c1.results().find((m) => m.id === 4).r;
  assert.equal(r4.ok, true);
  assert.equal(r4.removed, 2);
  assert.equal(r4.bots.length, MAX_PLAYER_BOATS - 3);

  // Clear remaining bots
  room.message(c1, { type: 'command', id: 5, c: { type: 'removeBots' } });
  const r5 = c1.results().find((m) => m.id === 5).r;
  assert.equal(r5.ok, true);
  assert.equal(r5.bots.length, 0);
  // Human boat is still there
  assert.equal(room.core.sim.players.filter((p) => p.spawnId).length, 1);
});

test('Room bots are not gated by adminGate and persist across restarts with botHelm intact', () => {
  const { room, c1 } = makeRoom({ adminGate: true, adminSecret: 'secret' });
  room.message(c1, { type: 'command', id: 1, c: { type: 'spawnBots', count: 2 } });
  const r1 = c1.results().find((m) => m.id === 1).r;
  assert.equal(r1.ok, true);
  assert.equal(r1.added, 2);

  // Restart the room (server-side _restart)
  room._restart(2);
  for (let i = 0; i < 4; i++) room.step({ dt: 1 / 30, held: [], present: false });

  assert.equal(room.bots.length, 2);
  assert.deepEqual(room.bots.map((b) => b.name), ['Bot 1', 'Bot 2']);
  for (const b of room.bots) {
    const simBoat = room.core.sim.players.find((p) => p.spawnId === b.id);
    assert.ok(simBoat && simBoat.botHelm === true, 'respawned bot keeps botHelm');
  }
  // Replay recorder recorded spawnBoat with bot: true
  const spawnEntries = room._recorder.log.filter((e) => e.c && e.c.type === 'spawnBoat' && e.c.bot === true);
  assert.ok(spawnEntries.length >= 2, 'replay log captures bot: true on spawnBoat');
});

test('Room clears bots when the last client leaves with no parked boats', () => {
  const { room, c1 } = makeRoom({ persistent: true, graceMs: 0 });
  room.message(c1, { type: 'command', id: 1, c: { type: 'spawnBots', count: 2 } });
  assert.equal(room.bots.length, 2);
  room.leave(c1);
  assert.equal(room.bots.length, 0);
  assert.equal(room.core.sim.players.filter((p) => p.spawnId).length, 0);
});

test('RemoteHost syncs roomBots over WebSocket (welcome + live events)', async () => {
  const srv = await startServer({ port: 0, adminGate: false, lockstep: true, fieldHz: 0 });
  const url = `ws://127.0.0.1:${srv.port}/?room=bots-ws`;
  const tex = () => ({ image: { data: new Uint8Array(0) } });
  const opts = { mapW: 100, mapH: 200, simRes: '4f', scenario: 2 };
  const a = new RemoteHost(url, opts, tex(), { WebSocketImpl: WebSocket, coalesce: false });
  await a.ready;
  assert.deepEqual(a.bots, []);

  const eventsA = [];
  a.on((ev) => { if (ev.type === 'roomBots') eventsA.push(ev.bots); });
  const r1 = await a.command({ type: 'spawnBots', count: 2 });
  assert.equal(r1.ok, true);
  assert.equal(r1.added, 2);
  assert.equal(a.bots.length, 2);
  assert.equal(eventsA.at(-1).length, 2);

  // Second client connects and gets bots in welcome
  const b = new RemoteHost(url, opts, tex(), { WebSocketImpl: WebSocket, coalesce: false });
  await b.ready;
  assert.equal(b.bots.length, 2);

  // Removing 1 bot updates both clients
  const eventsB = [];
  b.on((ev) => { if (ev.type === 'roomBots') eventsB.push(ev.bots); });
  const r2 = await a.command({ type: 'removeBots', count: 1 });
  assert.equal(r2.ok, true);
  assert.equal(r2.removed, 1);
  // Wait briefly for broadcast delivery to B
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(a.bots.length, 1);
  assert.equal(b.bots.length, 1);
  assert.equal(eventsB.at(-1).length, 1);

  a.terminate();
  b.terminate();
  await srv.close();
});
