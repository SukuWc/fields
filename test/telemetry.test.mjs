// Server room telemetry (apps/server/telemetry.js): per-room perf windows
// summarised into one room_perf event, a bounded queue batched to Mixpanel's
// EU /import with retries, and room lifecycle events from the room server.
import { NoopTelemetry } from '../apps/server/telemetry.js';
import { RoomPerfWindow } from '../apps/server/telemetry.js';
import { summarize } from '../apps/server/telemetry.js';
import { Telemetry } from '../apps/server/telemetry.js';
import { telemetryFromEnv } from '../apps/server/telemetry.js';
import { Room } from '../apps/server/room.js';
import { startServer } from '../apps/server/index.js';
import { WebSocket } from 'ws';

let failed = 0;
const check = (name, ok, extra = '') => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (extra ? '  ' + extra : '')); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quietLog = { warn() {}, info() {} };

// Fake fetch: records requests, answers from a script of statuses.
function fakeFetch(script = []) {
  const calls = [];
  const f = async (url, o) => {
    calls.push({ url, headers: o.headers, body: JSON.parse(o.body) });
    const s = script.length ? script.shift() : 200;
    if (s === 'throw') throw new Error('network down');
    return { ok: s >= 200 && s < 300, status: s, text: async () => JSON.stringify({ code: s }) };
  };
  f.calls = calls;
  return f;
}
const fakeRoom = (name = 'europe-1') => ({
  name, clients: new Set(), fieldSubs: new Map(), core: null, persistent: true,
  frameBytesSent: 0, fieldBytesSent: 0, staticsBytesSent: 0, controlBytesSent: 0,
  frameMessagesSent: 0, fieldMessagesSent: 0, staticsMessagesSent: 0, controlMessagesSent: 0, sendSkips: 0,
  windSeed: () => ({ seed: 7 }),
});

// 1. Off unless MIXPANEL_TOKEN is set.
{
  check('no MIXPANEL_TOKEN: no-op telemetry', telemetryFromEnv({}) instanceof NoopTelemetry && !telemetryFromEnv({}).enabled);
  const t = telemetryFromEnv({ MIXPANEL_TOKEN: ' abc ' }, { timers: false });
  check('MIXPANEL_TOKEN: enabled, EU host by default', t.enabled && t.host === 'https://api-eu.mixpanel.com' && t.token === 'abc');
  const u = telemetryFromEnv({ MIXPANEL_TOKEN: 'abc', MIXPANEL_PERF_INTERVAL_S: '300', MIXPANEL_ENV: 'staging' }, { timers: false });
  check('MIXPANEL_PERF_INTERVAL_S and MIXPANEL_ENV read', u.perfIntervalS === 300 && u.env === 'staging');
}

// 2. Percentiles.
{
  const s = summarize([5, 1, 3, 2, 4]);
  check('summarize: min/mean/p50/max', s.min === 1 && s.mean === 3 && s.p50 === 3 && s.max === 5, JSON.stringify(s));
  const big = Array.from({ length: 100 }, (_, i) => i + 1);
  const b = summarize(big);
  check('summarize: p95/p99 nearest rank', b.p95 === 95 && b.p99 === 99, JSON.stringify(b));
  check('summarize: empty -> null', summarize([]) === null);
}

// 3. Perf window -> one room_perf event with the stats.
{
  const f = fakeFetch();
  const t = new Telemetry({ token: 'tok', env: 'dev-test', fetchImpl: f, timers: false });
  const room = fakeRoom();
  t.roomCreated(room, { fixed: true });
  const w0 = 1000, wall0 = 1_700_000_000_000;
  t.windows.get(room).reset(w0, wall0);
  // 30 ticks over 1 s: compute 1..30 ms (physics = compute), publish 0.5 ms,
  // interval 33.33, no timer lag; tick 30 is an overrun (30 + 0.5 < 33.3? no) ->
  // add one long tick.
  for (let i = 1; i <= 30; i++) t.tick(room, i, i, i % 2 === 0, 0.5, i === 1 ? NaN : 33.33, 0.2, 2, 1);
  t.tick(room, 40, 38, true, 1, 50, 0.2, 3, 2);
  room.frameBytesSent = 30000; room.fieldBytesSent = 60000; room.frameMessagesSent = 60; room.fieldMessagesSent = 15;
  t.emitPerf(w0 + 1000, wall0 + 1000);
  await t.flush();
  const evs = f.calls.flatMap((c) => c.body);
  const perf = evs.filter((e) => e.event === 'room_perf');
  check('one room_perf per window', perf.length === 1, String(perf.length));
  const p = perf[0].properties;
  check('room_perf distinct_id is room:<name>', p.distinct_id === 'room:europe-1');
  check('room_perf: ticks, tick_hz', p.ticks === 31 && p.tick_hz === 31, `${p.ticks} ${p.tick_hz}`);
  check('room_perf: tick_ms min/max/mean', p.tick_ms_min === 1 && p.tick_ms_max === 40 && Math.abs(p.tick_ms_mean - (465 + 40) / 31) < 0.01, JSON.stringify([p.tick_ms_min, p.tick_ms_mean, p.tick_ms_max]));
  check('room_perf: overrun = compute + publish > 33.3 ms', p.overrun_count === 1, String(p.overrun_count));
  check('room_perf: interval skips the first slot (NaN)', p.interval_ms_min === 33.33 && p.interval_ms_max === 50);
  check('room_perf: clients/boats max', p.clients_max === 3 && p.boats_max === 2);
  check('room_perf: outbound bytes delta by kind', p.out_bytes === 90000 && p.out_frame_bytes === 30000 && p.out_field_bytes === 60000 && p.out_messages === 75, JSON.stringify([p.out_bytes, p.out_frame_bytes, p.out_field_bytes, p.out_messages]));
  check('room_perf: field ticks counted', p.field_ticks === 16, String(p.field_ticks));
  check('room_perf: time is window end, insert id, ip 0, env', p.time === wall0 + 1000 && /^[0-9a-f-]{36}$/.test(p.$insert_id) && p.ip === '0' && p.env === 'dev-test');
  check('EU /import URL and token basic auth', f.calls[0].url === 'https://api-eu.mixpanel.com/import?strict=1' && f.calls[0].headers.authorization === 'Basic ' + Buffer.from('tok:').toString('base64'));
  // Next window starts empty.
  t.emitPerf(w0 + 2000, wall0 + 2000);
  const w = t.windows.get(room);
  check('window reset after emit', w.n === 0);
}

// 4. Batching: 2000 per request, bounded queue.
{
  const f = fakeFetch();
  const t = new Telemetry({ token: 'tok', fetchImpl: f, timers: false, queueMax: 4500 });
  for (let i = 0; i < 4600; i++) t.track('e', 'room:x', { i });
  check('bounded queue drops newest', t.queue.length === 4500 && t.dropped === 100, `${t.queue.length} ${t.dropped}`);
  check('dropped event is the newest (head kept)', t.queue[0].properties.i === 0 && t.queue[4499].properties.i === 4499);
  await t.flush();
  check('batches of at most 2000', f.calls.length === 3 && f.calls.every((c) => c.body.length <= 2000) && f.calls.reduce((a, c) => a + c.body.length, 0) === 4500, f.calls.map((c) => c.body.length).join(','));
}

// 5. Retries: 429 / 5xx / network retried with the same $insert_id; 400 dropped.
{
  const f = fakeFetch([429, 503, 'throw', 200]);
  const t = new Telemetry({ token: 'tok', fetchImpl: f, timers: false, retryBaseMs: 5, retryMaxMs: 10 });
  t.track('e', 'room:x');
  const id = t.queue[0].properties.$insert_id;
  await t.flush();
  check('429: kept for retry', t.queue.length === 1 && t.retryTimer !== null);
  for (let i = 0; i < 50 && t.queue.length; i++) await sleep(10);
  check('retried until accepted', t.queue.length === 0 && t.sent === 1 && f.calls.length === 4, `${f.calls.length} calls`);
  check('retries resend the same $insert_id', f.calls.every((c) => c.body[0].properties.$insert_id === id));
  if (t.retryTimer) clearTimeout(t.retryTimer);

  const g = fakeFetch([400]);
  const u = new Telemetry({ token: 'tok', fetchImpl: g, timers: false, log: quietLog });
  u.track('e', 'room:x');
  await u.flush();
  check('400 validation: dropped, not retried', u.queue.length === 0 && u.failed === 1 && g.calls.length === 1);
}

// 6. Shutdown flush sends queued events and a server_stop.
{
  const f = fakeFetch();
  const t = new Telemetry({ token: 'tok', fetchImpl: f, timers: false });
  t.track('e', 'room:x');
  const r = await t.shutdown('SIGTERM', 2000);
  const evs = f.calls.flatMap((c) => c.body);
  check('shutdown: queue flushed with server_stop', r.queued === 0 && evs.some((e) => e.event === 'server_stop' && e.properties.reason === 'SIGTERM') && evs.some((e) => e.event === 'e'));
}

// 7. Room lifecycle events through a real server.
{
  const f = fakeFetch();
  const t = new Telemetry({ token: 'tok', env: 'dev-test', fetchImpl: f, timers: false });
  const srv = await startServer({ port: 0, fixedRooms: ['europe-1'], telemetry: t, adminGate: false });
  const room = srv.rooms.get('europe-1');
  await sleep(20);
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/?room=europe-1`);
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'init', token: 'reconnect-token-abc' }));
  await sleep(200);
  ws.send(JSON.stringify({ type: 'command', id: 1, c: { type: 'spawnBoat', name: 'Secret Name' } }));
  await sleep(400);
  room.applyTomlConfig(room.tomlConfig(), { source: 'admin_api' });
  await sleep(20);
  ws.close(1000);
  await sleep(200);
  room.newRace('vote');
  await sleep(20);
  t.emitPerf();
  await t.flush();
  const evs = f.calls.flatMap((c) => c.body).map((e) => ({ event: e.event, ...e.properties }));
  const names = evs.map((e) => e.event);
  check('server_start, room_created', names.includes('server_start') && names.includes('room_created'));
  check('startup TOML apply is not a restart or commit', !evs.some((e) => e.event === 'room_restart' && e.time < evs.find((x) => x.event === 'room_join').time), names.join(','));
  const join = evs.find((e) => e.event === 'room_join');
  const disc = evs.find((e) => e.event === 'room_disconnect');
  check('room_join and room_disconnect share the server client id', join && disc && join.client_id === disc.client_id && /^[0-9a-f-]{36}$/.test(join.client_id));
  check('room_disconnect: session length, close code', disc && disc.session_s >= 0.5 && disc.close_code === 1000 && disc.reason === 'normal' && disc.initialized === true, JSON.stringify(disc));
  check('boat_join on spawn', evs.some((e) => e.event === 'boat_join' && e.reason === 'spawn' && e.client_id === join.client_id));
  const cfg = evs.filter((e) => e.event === 'config_commit');
  check('config_commit from admin API', cfg.length === 1 && cfg[0].source === 'admin_api', JSON.stringify(cfg));
  check('room_restart reason vote', evs.some((e) => e.event === 'room_restart' && e.reason === 'vote' && e.kind === 'new_core'), JSON.stringify(evs.filter((e) => e.event === 'room_restart')));
  const perf = evs.filter((e) => e.event === 'room_perf');
  check('room_perf sampled from the room clock', perf.length >= 1 && perf[0].ticks > 0 && perf[0].tick_ms_p50 > 0, JSON.stringify(perf[0] && { ticks: perf[0].ticks, p50: perf[0].tick_ms_p50 }));
  const all = JSON.stringify(evs);
  check('no PII: reconnect token and boat name not sent', !all.includes('reconnect-token-abc') && !all.includes('Secret Name'));
  check('every event has distinct_id, time, $insert_id', evs.every((e) => e.distinct_id && e.time && e.$insert_id));
  await srv.close();
}

// 8. sim_backend on every event, including each race start (room_restart).
{
  const f = fakeFetch();
  const t = new Telemetry({ token: 'tok', fetchImpl: f, timers: false });
  const room = fakeRoom();
  t.serverStart({ rooms: ['europe-1'] });
  t.restart(room, 'vote', { kind: 'new_core' });
  t.roomCreated(room);
  t.emitPerf();
  await t.flush();
  const evs = f.calls.flatMap((c) => c.body);
  check('default sim_backend is js on every event', evs.length === 4 && evs.every((e) => e.properties.sim_backend === 'js'), JSON.stringify(evs.map((e) => [e.event, e.properties.sim_backend])));

  const g = fakeFetch();
  const u = new Telemetry({ token: 'tok', fetchImpl: g, timers: false, simBackend: 'native' });
  u.serverStart({ rooms: ['europe-1'] });
  u.restart(room, 'finished', { kind: 'scenario' });
  u.restart(room, 'restart', { kind: 'scenario' });
  await u.flush();
  const ue = g.calls.flatMap((c) => c.body);
  const restarts = ue.filter((e) => e.event === 'room_restart');
  check('overridden sim_backend native on each room_restart', restarts.length === 2 && restarts.every((e) => e.properties.sim_backend === 'native'), JSON.stringify(restarts.map((e) => e.properties.sim_backend)));
  check('overridden sim_backend native on server_start', ue.some((e) => e.event === 'server_start' && e.properties.sim_backend === 'native'));

  // Through a real server: startServer stamps the installed backend.
  const h = fakeFetch();
  const v = new Telemetry({ token: 'tok', fetchImpl: h, timers: false });
  const srv = await startServer({ port: 0, fixedRooms: ['europe-1'], telemetry: v, adminGate: false });
  const r2 = srv.rooms.get('europe-1');
  r2.newRace('vote');
  await sleep(20);
  v.emitPerf();
  await v.shutdown('test', 2000);
  const he = h.calls.flatMap((c) => c.body);
  const want = process.env.SIM_BACKEND || 'js';
  check('server stamps the installed sim backend on every event', he.length > 0 && he.every((e) => e.properties.sim_backend === want), JSON.stringify([...new Set(he.map((e) => e.event + ':' + e.properties.sim_backend))]));
  check('server room_restart (race start) carries sim_backend', he.some((e) => e.event === 'room_restart' && e.properties.sim_backend === want));
  check('server room_perf and server_start carry sim_backend', he.some((e) => e.event === 'room_perf' && e.properties.sim_backend === want) && he.some((e) => e.event === 'server_start' && e.properties.sim_backend === want));
  await srv.close();
}

// 9. Telemetry off: room runs unchanged, nothing queued.
{
  const r = new Room('x', {});
  check('Room default telemetry is the no-op', r.telemetry instanceof NoopTelemetry);
}

if (failed) { console.log(failed + ' FAILED'); process.exit(1); }
console.log('all telemetry checks passed');
process.exit(0);
