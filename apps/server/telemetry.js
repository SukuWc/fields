// Server-only room telemetry -> Mixpanel (EU). Off unless MIXPANEL_TOKEN is
// set: telemetryFromEnv() then returns a no-op whose calls cost nothing.
//
// Two kinds of events, all distinct_id "room:<room name>":
//   room_perf          one per room per MIXPANEL_PERF_INTERVAL_S (default 60 s):
//                      tick compute / publish / interval percentiles, slot
//                      overruns, sim time ratio, clients, boats, outbound
//                      bytes, event-loop lag. Fed one sample per tick by
//                      Room._start with plain numbers (no allocation).
//   room lifecycle     server_start, server_stop, room_created, room_closed,
//                      room_join, room_disconnect (reason, session length),
//                      boat_join, boat_leave (explicit, disconnect, grace
//                      expired), room_restart (reason), config_commit
//                      (source, reset = default preset, restarted).
// No PII: no IP (ip: "0" turns Mixpanel geolocation off), no names, no chat.
// A client's id is a random id made per WebSocket connection by the server;
// the client's reconnect token (which reclaims its boats) is never sent.
//
// Sending: events queue in memory (bounded, newest dropped when full), go out in
// batches to POST <host>/import?strict=1 every MIXPANEL_FLUSH_S, with
// exponential backoff + jitter on network errors, 429 and 5xx, and no retry
// on other 4xx. $insert_id is fixed per event so a retry is deduplicated.
// Nothing here runs in, awaits in, or blocks the room's tick loop.
import crypto from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';

export const MIXPANEL_EU_HOST = 'https://api-eu.mixpanel.com';
export const DEFAULT_PERF_INTERVAL_S = 60;
export const DEFAULT_FLUSH_S = 30;
export const DEFAULT_QUEUE_MAX = 5000;
export const IMPORT_MAX_EVENTS = 2000; // Mixpanel /import: 2000 events per request
const IMPORT_MAX_BYTES = 8 * 1024 * 1024; // Mixpanel: 10 MB uncompressed per request
const TICK_HZ = 30;
const SLOT_MS = 1000 / TICK_HZ;

const round = (v, d = 2) => {
  if (!Number.isFinite(v)) return null;
  const k = 10 ** d;
  return Math.round(v * k) / k;
};

// min / mean / p50 / p95 / p99 / max of the first n values of arr (sorted copy).
export function summarize(arr, n = arr.length) {
  if (!n) return null;
  const s = Array.prototype.slice.call(arr, 0, n).sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += s[i];
  const q = (p) => s[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))];
  return { min: s[0], mean: sum / n, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s[n - 1] };
}

function putSummary(props, prefix, sum, d = 2) {
  if (!sum) return;
  for (const k of ['min', 'mean', 'p50', 'p95', 'p99', 'max']) props[`${prefix}_${k}`] = round(sum[k], d);
}

// Per-room window of per-tick samples (typed arrays, reused every window).
export class RoomPerfWindow {
  // cap: one window of ticks at 30 Hz plus slack for a late window timer.
  constructor(room, cap = 4096) {
    this.room = room;
    this.cap = cap;
    this.compute = new Float64Array(cap);
    this.physics = new Float64Array(cap);
    this.publish = new Float64Array(cap);
    this.interval = new Float64Array(cap);
    this.late = new Float64Array(cap);
    this.n = 0;
    this.dropped = 0;
    this.reset(performance.now(), Date.now());
  }

  reset(nowMs, wallMs) {
    this.n = 0;
    this.dropped = 0;
    this.startMs = nowMs;
    this.startWallMs = wallMs;
    this.overruns = 0;
    this.lateMsTotal = 0;
    this.lateMax = 0;
    this.fieldTicks = 0;
    this.clientsMax = 0;
    this.boatsMax = 0;
    this.busyMsTotal = 0;
  }

  push(computeMs, physicsMs, fieldEncoded, publishMs, intervalMs, lateMs, clients, boats) {
    if (this.n >= this.cap) { this.dropped++; return; }
    const i = this.n++;
    this.compute[i] = computeMs;
    this.physics[i] = physicsMs;
    this.publish[i] = publishMs;
    this.interval[i] = intervalMs;
    this.late[i] = lateMs;
    if (lateMs > 0) { this.lateMsTotal += lateMs; this.lateMax = Math.max(this.lateMax, lateMs); }
    // Overrun: the tick's own work (physics + field encode + publish) took
    // longer than its 33.3 ms slot.
    if (computeMs + publishMs > SLOT_MS) this.overruns++;
    if (fieldEncoded) this.fieldTicks++;
    if (clients > this.clientsMax) this.clientsMax = clients;
    if (boats > this.boatsMax) this.boatsMax = boats;
    this.busyMsTotal += computeMs + publishMs;
  }
}

export class NoopTelemetry {
  constructor() { this.enabled = false; }
  serverStart() {}
  roomCreated() {}
  roomClosed() {}
  clientJoin() {}
  clientInit() {}
  clientLeave() {}
  boat() {}
  restart() {}
  config() {}
  tick() {}
  async shutdown() {}
}

export class Telemetry {
  constructor({
    token, host = MIXPANEL_EU_HOST, env = 'production', build = null, simBackend = 'js',
    perfIntervalS = DEFAULT_PERF_INTERVAL_S, flushS = DEFAULT_FLUSH_S, queueMax = DEFAULT_QUEUE_MAX,
    fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, retryBaseMs = 2000, retryMaxMs = 60000, maxAttempts = 8,
    timers = true,
  } = {}) {
    this.enabled = true;
    this.token = token;
    this.host = String(host || MIXPANEL_EU_HOST).replace(/\/+$/, '');
    this.env = env;
    this.build = build;
    // Sim backend the server runs (SIM_BACKEND: js, wasm, native, ...), on every event.
    this.simBackend = simBackend || 'js';
    this.perfIntervalS = perfIntervalS;
    this.windowCap = Math.ceil(perfIntervalS * TICK_HZ * 1.1) + 64;
    this.flushS = flushS;
    this.queueMax = queueMax;
    this.fetch = fetchImpl;
    this.now = now;
    this.log = log;
    this.retryBaseMs = retryBaseMs;
    this.retryMaxMs = retryMaxMs;
    this.maxAttempts = maxAttempts;
    this.queue = [];
    this.dropped = 0;
    this.sent = 0;
    this.failed = 0;
    this.inflight = null;
    this.attempts = 0;
    this.retryTimer = null;
    this.flushTimer = null;
    this.perfTimer = null;
    this.loopDelay = null;
    this.windows = new Map(); // Room -> RoomPerfWindow
    this.sessions = new WeakMap(); // client -> { id, joinedAt, room, inited, boats }
    this.serverId = crypto.randomUUID();
    this.startedAt = now();
    this.closed = false;
    if (timers) this._startTimers();
  }

  _startTimers() {
    try {
      this.loopDelay = monitorEventLoopDelay({ resolution: 20 });
      this.loopDelay.enable();
    } catch { this.loopDelay = null; }
    this.flushTimer = setInterval(() => { this.flush().catch(() => {}); }, this.flushS * 1000);
    this.flushTimer.unref();
    this.perfTimer = setInterval(() => { this.emitPerf(); }, this.perfIntervalS * 1000);
    this.perfTimer.unref();
  }

  // ---------- queue ----------
  track(event, distinctId, props = {}, timeMs = this.now()) {
    const e = {
      event,
      properties: {
        time: Math.round(timeMs),
        distinct_id: distinctId,
        $insert_id: crypto.randomUUID(),
        ip: '0',
        env: this.env,
        server_id: this.serverId,
        ...(this.build ? { build: this.build } : {}),
        sim_backend: this.simBackend,
        ...props,
      },
    };
    // Bounded: drop the newest event when full, so a batch in flight (the
    // head of the queue) is never removed under it.
    if (this.queue.length >= this.queueMax) { this.dropped++; return; }
    this.queue.push(e);
  }

  roomId(room) { return `room:${room.name}`; }

  // Take up to one request's worth from the head of the queue.
  _takeBatch() {
    const batch = [];
    let bytes = 2;
    while (batch.length < this.queue.length && batch.length < IMPORT_MAX_EVENTS) {
      const e = this.queue[batch.length];
      const n = JSON.stringify(e).length + 1;
      if (batch.length && bytes + n > IMPORT_MAX_BYTES) break;
      batch.push(e);
      bytes += n;
    }
    return batch;
  }

  // Send queued events. Resolves when the queue is empty, a send failed
  // (retry scheduled unless final), or deadlineMs passed.
  async flush({ deadlineMs = Infinity, final = false } = {}) {
    if (this.inflight) await this.inflight;
    if (!this.queue.length) return;
    if (this.retryTimer && !final) return; // backing off
    if (this.inflight) { await this.inflight; return; }
    const run = async () => {
      while (this.queue.length && this.now() < deadlineMs) {
        const batch = this._takeBatch();
        const r = await this._post(batch, deadlineMs);
        if (r === 'ok') {
          this.queue.splice(0, batch.length);
          this.sent += batch.length;
          this.attempts = 0;
        } else if (r === 'drop') {
          this.queue.splice(0, batch.length);
          this.failed += batch.length;
        } else {
          // retryable: keep the batch (same $insert_id) for later
          if (!final) this._scheduleRetry();
          return;
        }
      }
    };
    this.inflight = run().finally(() => { this.inflight = null; });
    await this.inflight;
  }

  async _post(batch, deadlineMs) {
    const url = `${this.host}/import?strict=1`;
    const auth = 'Basic ' + Buffer.from(`${this.token}:`).toString('base64');
    const timeout = Math.max(1000, Math.min(10000, deadlineMs - this.now()));
    let res;
    try {
      res = await this.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: auth },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(Number.isFinite(timeout) ? timeout : 10000),
      });
    } catch (e) {
      this.log.warn?.(`telemetry: send failed (${e && e.message || e}); ${batch.length} events kept for retry`);
      return 'retry';
    }
    if (res.ok) return 'ok';
    let text = '';
    try { text = (await res.text()).slice(0, 500); } catch { /* ignore */ }
    if (res.status === 429 || res.status >= 500) {
      this.log.warn?.(`telemetry: Mixpanel ${res.status}; ${batch.length} events kept for retry ${text}`);
      return 'retry';
    }
    if (res.status === 400) {
      // strict=1: events that passed validation were imported; only the
      // failed records are rejected. Drop the batch rather than resend.
      this.log.warn?.(`telemetry: Mixpanel 400 (validation), batch dropped: ${text}`);
      return 'drop';
    }
    this.log.warn?.(`telemetry: Mixpanel ${res.status}, batch dropped: ${text}`);
    return 'drop';
  }

  _scheduleRetry() {
    if (this.retryTimer || this.closed) return;
    const exp = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** this.attempts);
    const delay = exp / 2 + Math.random() * exp / 2;
    this.attempts = Math.min(this.attempts + 1, 10);
    if (this.attempts > this.maxAttempts) {
      // Give up on the oldest batch after many failures; keep memory bounded.
      const batch = this._takeBatch();
      this.queue.splice(0, batch.length);
      this.failed += batch.length;
      this.attempts = 0;
      this.log.warn?.(`telemetry: giving up on ${batch.length} events after repeated failures`);
      if (!this.queue.length) return;
    }
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.flush().catch(() => {}); }, delay);
    this.retryTimer.unref();
  }

  // ---------- room perf ----------
  _window(room) {
    let w = this.windows.get(room);
    if (!w) { w = new RoomPerfWindow(room, this.windowCap); this.windows.set(room, w); }
    return w;
  }

  // One completed tick of the fixed clock (Room._start). Plain numbers only.
  tick(room, computeMs, physicsMs, fieldEncoded, publishMs, intervalMs, lateMs, clients, boats) {
    const w = this._window(room);
    if (!w.primed) { w.primed = true; this._primeCounters(room, w); }
    w.push(computeMs, physicsMs, fieldEncoded, publishMs, intervalMs, lateMs, clients, boats);
  }

  _primeCounters(room, w) {
    const c = counters(room);
    w.lastBytes = c.bytes;
    w.lastFrame = c.frame;
    w.lastField = c.field;
    w.lastMessages = c.messages;
    w.lastSkips = c.skips;
  }

  _loopLag() {
    const h = this.loopDelay;
    if (!h) return null;
    // The histogram records the sampling interval (resolution) plus the delay.
    const res = 20;
    const v = (ns) => Math.max(0, ns / 1e6 - res);
    const out = { mean: v(h.mean), p50: v(h.percentile(50)), p95: v(h.percentile(95)), p99: v(h.percentile(99)), max: v(h.max) };
    h.reset();
    return out;
  }

  emitPerf(nowMs = performance.now(), wallMs = this.now()) {
    const lag = this._loopLag();
    for (const [room, w] of this.windows) {
      const windowS = (nowMs - w.startMs) / 1000;
      const props = this._perfProps(room, w, windowS, lag);
      this.track('room_perf', this.roomId(room), props, wallMs);
      w.reset(nowMs, wallMs);
    }
  }

  _perfProps(room, w, windowS, lag) {
    const n = w.n;
    const props = {
      room: room.name,
      window_s: round(windowS, 1),
      ticks: n,
      tick_hz: windowS > 0 ? round(n / windowS, 2) : null,
      target_tick_hz: TICK_HZ,
      // Sim seconds advanced per wall second: < 1 when the room falls behind.
      sim_time_ratio: windowS > 0 ? round(n / TICK_HZ / windowS, 4) : null,
      overrun_count: w.overruns,
      overrun_pct: n ? round(100 * w.overruns / n, 2) : null,
      field_ticks: w.fieldTicks,
      busy_pct: windowS > 0 ? round(100 * w.busyMsTotal / (windowS * 1000), 2) : null,
      samples_dropped: w.dropped,
    };
    putSummary(props, 'tick_ms', summarize(w.compute, n));
    putSummary(props, 'physics_ms', summarize(w.physics, n));
    putSummary(props, 'publish_ms', summarize(w.publish, n));
    // Broadcast intervals: NaN for the first slot after the clock (re)started.
    let k = 0;
    for (let i = 0; i < n; i++) if (Number.isFinite(w.interval[i])) w.interval[k++] = w.interval[i];
    if (k) putSummary(props, 'interval_ms', summarize(w.interval, k));
    let kl = 0;
    let behind = 0;
    for (let i = 0; i < n; i++) if (Number.isFinite(w.late[i])) { if (w.late[i] > 5) behind++; w.late[kl++] = w.late[i]; }
    if (kl) putSummary(props, 'timer_lag_ms', summarize(w.late, kl));
    // Slots whose timer fired more than 5 ms after their schedule.
    props.timer_lag_over5_slots = behind;
    props.clients = room.clients.size;
    props.clients_max = w.clientsMax;
    const boats = playerBoats(room);
    props.boats = boats;
    props.boats_max = Math.max(w.boatsMax, boats);
    props.field_subscribers = fieldSubscribers(room);
    const c = counters(room);
    const dt = Math.max(1e-6, windowS);
    const primed = w.lastBytes !== undefined;
    props.out_bytes = primed ? c.bytes - w.lastBytes : 0;
    props.out_frame_bytes = primed ? c.frame - w.lastFrame : 0;
    props.out_field_bytes = primed ? c.field - w.lastField : 0;
    props.out_messages = primed ? c.messages - w.lastMessages : 0;
    props.out_bytes_per_s = round(props.out_bytes / dt, 1);
    props.out_messages_per_s = round(props.out_messages / dt, 2);
    props.send_skips = primed ? c.skips - w.lastSkips : 0;
    w.lastBytes = c.bytes;
    w.lastFrame = c.frame;
    w.lastField = c.field;
    w.lastMessages = c.messages;
    w.lastSkips = c.skips;
    if (lag) {
      props.loop_lag_mean_ms = round(lag.mean);
      props.loop_lag_p50_ms = round(lag.p50);
      props.loop_lag_p95_ms = round(lag.p95);
      props.loop_lag_p99_ms = round(lag.p99);
      props.loop_lag_max_ms = round(lag.max);
    }
    props.telemetry_queue = this.queue.length;
    props.telemetry_dropped = this.dropped;
    return props;
  }

  // ---------- room lifecycle ----------
  serverStart({ rooms = [], version = null } = {}) {
    this.track('server_start', 'server', { rooms: rooms.length, room_names: rooms.slice(0, 20), version: version || this.build || null, node: process.version });
  }

  roomCreated(room, { fixed = false } = {}) {
    this._window(room);
    this.track('room_created', this.roomId(room), { room: room.name, fixed, persistent: !!room.persistent });
  }

  roomClosed(room, reason = 'empty') {
    const w = this.windows.get(room);
    this.windows.delete(room);
    this.track('room_closed', this.roomId(room), { room: room.name, reason });
  }

  _session(client, room) {
    let s = this.sessions.get(client);
    if (!s) {
      s = { id: crypto.randomUUID(), joinedAt: this.now(), room, inited: false, boats: 0, reconnect: false };
      this.sessions.set(client, s);
    }
    return s;
  }

  clientJoin(room, client) {
    const s = this._session(client, room);
    this.track('room_join', this.roomId(room), { room: room.name, client_id: s.id, clients: room.clients.size });
  }

  // The client's init ({ type: 'init', token }). reconnect = it got parked
  // boats back. The token itself is not recorded.
  clientInit(room, client, { reconnect = false } = {}) {
    const s = this._session(client, room);
    if (s.inited) return;
    s.inited = true;
    s.reconnect = !!reconnect;
  }

  clientLeave(room, client, { code = null, parked = false, boats = 0 } = {}) {
    const s = this._session(client, room);
    const now = this.now();
    this.track('room_disconnect', this.roomId(room), {
      room: room.name,
      client_id: s.id,
      session_s: round((now - s.joinedAt) / 1000, 1),
      close_code: Number.isInteger(code) ? code : null,
      reason: closeReason(code),
      initialized: s.inited,
      reconnect: s.reconnect,
      boats_parked: parked ? boats : 0,
      clients: room.clients.size,
    }, now);
  }

  // kind: 'join' | 'leave'; reason: 'spawn' | 'remove' | 'disconnect' | 'grace_expired'
  boat(room, client, kind, reason, count = 1) {
    const s = client ? this._session(client, room) : null;
    this.track(kind === 'join' ? 'boat_join' : 'boat_leave', this.roomId(room), {
      room: room.name,
      client_id: s ? s.id : null,
      reason,
      count,
      boats: playerBoats(room),
      clients: room.clients.size,
    });
  }

  // reason: restart | config | resize | vote | finished | timeLimit | join | simRes ...
  restart(room, reason, { kind = 'new_race' } = {}) {
    const w = this.windSeed(room);
    this.track('room_restart', this.roomId(room), {
      room: room.name,
      reason,
      kind,
      clients: room.clients.size,
      boats: playerBoats(room),
      wind_seed: w,
    });
  }

  // source: admin_api (PUT /api/rooms/:id/config) | client (WebSocket config command)
  //         | new_race (room re-applies its own TOML) | startup
  config(room, { source = 'unknown', ok = true, reset = false, changed = null, restarted = false } = {}) {
    this.track('config_commit', this.roomId(room), {
      room: room.name,
      source,
      ok,
      reset,
      changed,
      restarted,
      clients: room.clients.size,
      wind_seed: this.windSeed(room),
    });
  }

  windSeed(room) {
    try { const w = room.windSeed && room.windSeed(); return w ? w.seed : null; } catch { return null; }
  }

  // Stop timers, emit the partial perf windows and server_stop, send what is
  // queued within timeoutMs.
  async shutdown(reason = 'shutdown', timeoutMs = 3000) {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.perfTimer) clearInterval(this.perfTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.flushTimer = this.perfTimer = this.retryTimer = null;
    const nowMs = performance.now();
    for (const [room, w] of this.windows) {
      if (!w.n) continue;
      this.track('room_perf', this.roomId(room), { ...this._perfProps(room, w, (nowMs - w.startMs) / 1000, null), partial: true });
    }
    this.track('server_stop', 'server', { reason, uptime_s: round((this.now() - this.startedAt) / 1000, 1), sent: this.sent, dropped: this.dropped });
    if (this.loopDelay) this.loopDelay.disable();
    await this.flush({ deadlineMs: this.now() + timeoutMs, final: true });
    this.closed = true;
    return { queued: this.queue.length, sent: this.sent, dropped: this.dropped, failed: this.failed };
  }
}

function closeReason(code) {
  if (code === 1000) return 'normal';
  if (code === 1001) return 'going_away';
  if (code === 1006) return 'abnormal';
  if (code === 1008) return 'policy';
  if (code == null) return 'unknown';
  return 'other';
}

export function playerBoats(room) {
  const players = room.core && room.core.sim && room.core.sim.players;
  if (!players) return 0;
  let n = 0;
  for (const b of players) if (b.spawnId) n++;
  return n;
}

export function fieldSubscribers(room) {
  let n = 0;
  for (const [c, sub] of room.fieldSubs) if (sub.on && room.clients.has(c)) n++;
  return n;
}

// Cumulative outbound counters kept by the room: frame, field and statics
// messages, plus JSON control messages (counted only while telemetry is on).
export function counters(room) {
  return {
    frame: room.frameBytesSent || 0,
    field: room.fieldBytesSent || 0,
    bytes: (room.frameBytesSent || 0) + (room.fieldBytesSent || 0) + (room.staticsBytesSent || 0) + (room.controlBytesSent || 0),
    messages: (room.frameMessagesSent || 0) + (room.fieldMessagesSent || 0) + (room.staticsMessagesSent || 0) + (room.controlMessagesSent || 0),
    skips: room.sendSkips || 0,
  };
}

function num(v, def, lo, hi) {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
}

// MIXPANEL_TOKEN unset: no-op. Otherwise a Telemetry posting to the EU host.
export function telemetryFromEnv(env = process.env, opts = {}) {
  const token = String(env.MIXPANEL_TOKEN || '').trim();
  if (!token) return new NoopTelemetry();
  return new Telemetry({
    token,
    host: env.MIXPANEL_API_HOST || MIXPANEL_EU_HOST,
    env: env.MIXPANEL_ENV || env.NODE_ENV || 'production',
    perfIntervalS: num(env.MIXPANEL_PERF_INTERVAL_S, DEFAULT_PERF_INTERVAL_S, 5, 3600),
    flushS: num(env.MIXPANEL_FLUSH_S, DEFAULT_FLUSH_S, 1, 600),
    ...opts,
  });
}
