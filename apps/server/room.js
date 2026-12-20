// One room = one authoritative SimCore (src/host.js) and the clients
// connected to it. Speaks the host protocol (src/host-protocol.js).
//
// Ticks: by default the room runs on its own fixed 30 Hz clock (see _start:
// a frame is broadcast at the end of its slot, never faster than 30 Hz, no
// catch-up bursts) and sends every frame to every client. Held keys: each
// client's latest 'input' ({ held }), applied to that client's own boats only
// (see Player boats). With lockstep, clients' 'tick' messages drive the room
// instead (reproducible runs, tests; any client's tick steps it).
//
// Field streaming: each client says whether it wants the vector field
// ({ type: 'field', on }). Cadence is the room setting fieldSkip (0 = every
// tick, N = every N+1 ticks); --field-hz 0 still disables encoding entirely
// for tests. When due, the room encodes the lattice once for every
// subscriber (src/vector-field.js: two bytes per AMR cell, uint8 speed +
// uint8 direction) and sends a keyframe (src/field-codec.js, kind: 'vec',
// base: 0). Plot type and contrast are no longer encoded on the server:
// remote clients paint speed and apply contrast locally. Tracers and ladder
// lines are also derived on the client from this stream; the server does
// not send a 'flow' message or state.ladder. Nobody subscribed, or dev
// mode (frozen lattice): nothing is encoded.
//
// Frames carry compact scene state (src/scene-state.js), not geometry; each
// client builds its guides and body outlines (src/scene-build.js). Statics
// (hull and body shapes, course layout, ...) are not in the broadcast frame:
// a client gets { type: 'statics', sv, statics } before the first frame it
// needs them for (on join, and again whenever they change, e.g. a restart or
// a spawned boat). Numbers in these JSON messages are rounded to 1e-4
// (roundJson), which is well under a pixel at any zoom; values that end up
// as text (state.hud, penalty badges, finish labels) stay exact.
import { SimCore } from '../../src/host.js';
import { scenarioChatLines, scenarioOfSim } from '../../src/scenario-chat.js';
import {
  answer,
  eventForClient,
  EXACT_JSON,
} from '../../src/host-protocol.js';
import { BOAT_ACTIONS } from '../../src/sim.js';
import crypto from 'node:crypto';
import {
  MAX_WIND_MPS,
  ROOM_COMMANDS,
  settingDefault,
  SIM_RES_MODES,
  validateRoomSettingCommand,
} from '../../src/settings-registry.js';
import { validateAutopilotGains } from '../../src/dev-config.js';
import {
  commandsFromConfig,
  configFromRoomState,
  defaultRoomConfig,
  parseAndValidateRoomConfig,
  stringifyRoomConfig,
  validateRoomConfig,
} from '../../src/room-config.js';
import { encodeVectorGrids } from '../../src/vector-field.js';
import { encodeFieldText } from '../../src/field-codec.js';
import { encodeWire, fieldForWire } from '../../src/wire-codec.js';
import { FrameTimeHistory } from './frame-times.js';
import { RaceRecorder } from './replays.js';
import { saveReplay } from './replays.js';
import { ClientTx, rtcSignal } from './transport.js';
import { NoopTelemetry } from './telemetry.js';
import { playerBoats } from './telemetry.js';
export { FRAME_TIME_WINDOW_S, FRAME_TIME_HZ, FRAME_TIME_CAP } from './frame-times.js';
import {
  mapDimsError,
  scenarioExtent,
  WALL_INSET_M,
} from '../../src/map-size.js';
import { CUSTOM_SCENARIO } from '../../src/custom-scenario.js';
import { TRAIL_COLORS } from '../../src/boat-trails.js';

// Chat ({ type: 'chat', id, text }, answered with { type: 'result', id, r }):
// the text is trimmed, control characters dropped and cut to CHAT_MAX_LEN;
// empty is refused, and so is more than CHAT_RATE_N messages per client in
// CHAT_RATE_MS. Accepted, it goes to everyone in the room as
// { type: 'event', ev: { type: 'chat', msg } }, msg = { seq, tick, at (ms
// since epoch), rc (race clock, s from the start; only with a start
// sequence), text, from: { name, boatId, n (boat number: index in the
// race), color } }; system lines (a boat joined, left, disconnected) have
// sys: true and no from (join/leave, room seed on apply/restart, penalties
// via the client). The last CHAT_HISTORY go in every welcome (chat),
// so a joiner or a reconnect sees them. Plain text: clients render it as text.
//
// Vote to restart ({ type: 'vote', id, on }, answered with { type: 'result',
// id, r: { ok, cast, total } | { error } }): voters are connected clients with
// a player boat (spectators, scenario boats, race bots and owners away in
// their grace period do not count). When every voter has voted, the room
// starts a new race (newRace: new room seed). Votes can be revoked, clear on
// every restart, and the total is recomputed every tick (joins, leaves,
// spawns, removed boats). Each client gets { type: 'event', ev: { type:
// 'restartVote', cast, total, you, can } } when its view changes.
export const CHAT_MAX_LEN = 200;
export const CHAT_HISTORY = 50;
export const CHAT_RATE_N = 5;
export const CHAT_RATE_MS = 10000;

// Player boats: a client may spawn boats ({ type: 'spawnBoat', name?, color? },
// at most MAX_BOATS_PER_CLIENT each and MAX_PLAYER_BOATS per room) and owns
// them. Its boat commands and held keys are remapped: { boat: k } means its
// k-th own boat (boatId). On the server clock a client steers only its own
// boats: without one (a spectator, or after Leave) its boat commands and
// keys are dropped, never applied to scenario boats or other players' boats,
// and each boat has exactly one owner, so keys from several clients never
// combine on one boat. (A lockstep room, tests only, still lets a client
// without boats drive scenario boats 0/1, as the local and worker modes do.)
// removeBoat only works on own boats; a disconnect removes them all. A
// room-wide restart keeps them: each is spawned again, with its name and
// colour, once the new scenario has placed its own boats (after its first
// tick). Any player boat that appears in the restart→respawn window is
// dropped before that respawn so config commits cannot orphan old boats.
// Each client hears its list as
// { type: 'event', ev: { type: 'ownBoats', boats: [{ id, name, color }] } }
// and its key binding as { type: 'event', ev: { type: 'bindControls', boats } }
// (1 with an own boat, else 0; the scenario's own bindControls is not sent
// on the server clock).
//
// Room-wide settings (ROOM_COMMANDS, from src/settings-registry.js: restart,
// wind, devMode, barrier, simRes, amrMode, refine, options, cellBudget, config): any client may send them (no owner
// for now); each is validated (validateRoomCommand) and refused with
// { error } when invalid. After a change every client gets
// { type: 'event', ev: { type: 'room', room } } (room: SimCore.roomState(),
// scenario index / title / description, settings, lattice). A simRes or
// amrMode change that rebuilds the lattice restarts the scenario here.
//
// Joining: the reply to 'init' is one welcome message
//   { type: 'welcome', info, room, own: [...], bindings }
// The first client's init options create the Sim (map size, simRes, and
// scenario: the scenario loaded at creation); a later init changes nothing.
//
// Per-client subscriptions: 'field' (above), { type: 'flow', on } (flow
// tracers: the wind grid, sent as { type: 'flow', flow } before the frame,
// only to those clients) and { type: 'perf', on } (perf counters, sent as
// { type: 'perf', perf }). The broadcast frame carries neither.

// Reconnect: a client that sends a token in init ({ type: 'init', opts,
// token }) is known again on a later connection. When it disconnects, its
// boats stay in the room for graceMs (GRACE_MS, server --grace-s) instead of
// being removed: they keep sailing (on autopilot if they were) and nobody can
// steer them. An init with the same token within that time gets them back
// (same ids, ownership and key binding, in its welcome); a different token
// cannot. After graceMs they are removed. A room-wide restart in between
// spawns them again for the absent owner too. Without a token a disconnect
// removes the boats at once, as before. An empty room is kept (its clock
// paused) for graceMs too, so a reload or a short drop of the last client
// finds it as it was; then it is dropped (onDispose).
export const GRACE_MS = 10000;
// Skip frame/field when a client's ws outbound buffer exceeds this
// (~a few frames / one keyframe). Skipped clients just miss that tick's
// field; the next due keyframe arrives when the buffer has drained.
export const SEND_BUF_MAX = 256 * 1024;
export const TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;

export const MAX_BOATS_PER_CLIENT = 2;
export const MAX_PLAYER_BOATS = 8;
const BOT_PALETTE = [0xd81b60, 0x1e88e5, 0x43a047, 0xfb8c00, 0x8e24aa, 0x00897b, 0x6d4c41, 0x3949ab];
// Room-wide settings come from the settings registry
// (src/settings-registry.js): which commands are room commands, and each
// field's type, range or allowed values. Only the room-dependent part (the
// scenario exists and fits this room's map) is checked here.
export { MAX_WIND_MPS, ROOM_COMMANDS };

/** Constant-time secret compare (hashes first so lengths need not match). */
export function adminSecretsEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hb = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// A room-wide command checked against the room: { c } (normalised) or
// { error }.
export function validateRoomCommand(c, core) {
  if (c && c.type === 'config') {
    const v = validateRoomConfig(c.config, { core });
    if (v.error) return v;
    // A different map size rebuilds the room's core (Room._resize).
    return { c: { type: 'config', config: v.config } };
  }
  if (c && c.type === 'gusts') {
    // Accept a flat spawner payload (from commandsFromConfig) or refuse junk.
    if (!c || typeof c !== 'object') return { error: 'gusts needs a settings object' };
    const enabled = !!c.enabled;
    const rate = c.ratePerMin;
    if (!Number.isFinite(rate) || rate < 0 || rate > 120) return { error: 'gusts.ratePerMin must be 0..120' };
    const ramp = c.rampS;
    if (!Number.isFinite(ramp) || ramp < 0 || ramp > 60) return { error: 'gusts.rampS must be 0..60' };
    for (const [k, lo, hi] of [
      ['forceGain', 0, 1], ['forceGainSd', 0, 1],
      ['alongSigmaM', 0, 100], ['alongSigmaMSd', 0, 100],
      ['crossSigmaM', 0, 200], ['crossSigmaMSd', 0, 200],
      ['lifeS', 0, 120], ['lifeSSd', 0, 120],
      ['dirDegSd', 0, 180],
    ]) {
      const v = c[k];
      if (!Number.isFinite(v) || v < lo || v > hi) return { error: 'gusts.' + k + ' must be ' + lo + '..' + hi };
    }
    if (!Number.isFinite(c.dirDeg)) return { error: 'gusts.dirDeg must be a number' };
    const out = {
      type: 'gusts',
      enabled, ratePerMin: rate,
      forceGain: c.forceGain, forceGainSd: c.forceGainSd,
      alongSigmaM: c.alongSigmaM, alongSigmaMSd: c.alongSigmaMSd,
      crossSigmaM: c.crossSigmaM, crossSigmaMSd: c.crossSigmaMSd,
      lifeS: c.lifeS, lifeSSd: c.lifeSSd,
      dirDeg: c.dirDeg, dirDegSd: c.dirDegSd,
      rampS: ramp,
    };
    if (Number.isFinite(c.seed)) out.seed = c.seed >>> 0;
    return { c: out };
  }
  // Restart of the room's custom layout (loaded by a config commit; the
  // layout itself only comes in through config, where it is validated).
  if (c && c.type === 'restart' && c.scenario === CUSTOM_SCENARIO) {
    if (!core.sim.customLayout) return { error: 'no custom layout in this room (commit a TOML with scenario = "custom")' };
    return { c: { type: 'restart', scenario: CUSTOM_SCENARIO } };
  }
  return validateRoomSettingCommand(c, {
    scenario: (n, raw) => {
      const sc = core.sim.scenarios;
      if (n >= sc.length || !sc[n]) return 'no scenario ' + raw;
      const e = scenarioExtent(n);
      if (e.x > core.map.width / 2 - WALL_INSET_M || e.y > core.map.height / 2 - WALL_INSET_M) return 'scenario ' + n + ' does not fit this ' + core.map.width + ' x ' + core.map.height + ' m room';
      return null;
    },
  });
}

// A numbered scenario or a loaded custom layout is in play.
const hasScenario = (sim) => Number.isInteger(sim.scenarioIndex) || (sim.scenarioIndex === CUSTOM_SCENARIO && !!sim.customLayout);

export const TICK_HZ = 30;
const NOOP = new NoopTelemetry();

// JSON for state messages: non-integer numbers rounded to 4 decimals, except
// multiples of 1/4096 (cell sizes such as 0.03125 and the like are scale
// factors, kept exact; they print short anyway).
// Objects marked with host-protocol.js markExact (HUD values, badge numbers)
// keep their numbers exact.
function roundNum(_k, v) {
  return typeof v === 'number' && !Number.isInteger(v * 4096) && !this[EXACT_JSON] ? Math.round(v * 1e4) / 1e4 : v;
}
export function roundJson(m) { return JSON.stringify(m, roundNum); }
export const FIELD_HZ = 30;
// Kept for CLI/tests (--field-tol); keyframes ignore it (encode with tol 0).
export const FIELD_TOL = 1;

export class Room {
  constructor(name, { lockstep = false, persistent = false, fieldHz = FIELD_HZ, fieldTol = FIELD_TOL, now = () => performance.now(), graceMs = GRACE_MS, adminGate = false, adminSecret = null } = {}) {
    this.name = name;
    // Admin gate (index.js turns it on): room-wide commands (ROOM_COMMANDS:
    // config, restart, wind, …) need a client that sent the right
    // ADMIN_SECRET ('auth' / init.adminSecret). With the gate on and no
    // secret set, editing is open: everyone may send room commands
    // (adminState().open; the landing page and game show Commit / Reset
    // without Login).
    this.adminGate = !!adminGate;
    this.adminSecret = adminSecret || null;
    this.admins = new Set();
    this.graceMs = graceMs;
    // Per client: its token (init). Per absent token: { boats, timer, until }.
    this.tokens = new Map();
    this.parked = new Map();
    this._emptyTimer = null;
    // Called once the room is empty for good (index.js drops it).
    this.onDispose = null;
    this.lockstep = lockstep;
    // A persistent room (index.js fixed rooms) is never dropped: when the last
    // client leaves the clock keeps running so physics and /api/perf stay live.
    this.persistent = persistent;
    this.fieldHz = fieldHz;
    this.fieldTol = fieldTol;
    // One shared vector-field stream: { seq } for message numbering.
    this.fieldStream = { seq: 0 };
    this.fieldKeys = 0;
    // Per client: { on } (absent = field off).
    this.fieldSubs = new Map();
    // Clients that asked for perf counters. (flow grids are no longer sent.)
    this.flowSubs = new Set();
    this.perfSubs = new Set();
    this.chat = [];
    this.chatSeq = 0;
    this.chatTimes = new Map();
    this.fieldEncodes = 0;
    this.fieldBytesSent = 0;
    this.fieldEncodeMs = 0;
    this.fieldEncodeMsTotal = 0;
    // Physics + field encode for the last completed tick (ms), and a
    // ~180 s ring of those values for GET /api/perf. Non-persistent rooms
    // pause while empty (no append); persistent rooms keep ticking.
    this.frameMs = 0;
    this.frameTimes = new FrameTimeHistory();
    this.now = now;
    this.core = null;
    this.clients = new Set();
    this.inputs = new Map();
    // Per client: [{ id, name, color }] own boats.
    this.owned = new Map();
    // Room-level bot opponents: [{ id, name, color }].
    this.bots = [];
    // After a room-wide restart: per client [{ name, color }] to spawn again.
    this._respawn = null;
    // After a room-wide restart: [{ name, color, chat? }] bot opponents to spawn again.
    this._respawnBots = null;
    this._restarting = false;
    // Vote to restart (_vote): clients voting for a new race, and the last
    // { cast, total, you, can } sent to each client.
    this.restartVotes = new Set();
    this._voteSent = new Map();
    this.ticks = 0;
    this.broadcasts = 0;
    this.sendSkips = 0;
    // Statics version last sent to each client; bytes of frame and statics
    // messages sent (all clients).
    this.staticsSent = new Map();
    this.frameBytesSent = 0;
    this.staticsBytesSent = 0;
    this.lastFrameBytes = 0;
    this.timer = null;
    this.tickMs = 0;
    // Room telemetry (apps/server/telemetry.js): a no-op unless MIXPANEL_TOKEN
    // is set. index.js assigns it before the room is used. _telemPrev holds
    // the previous slot of the fixed clock: [slot start, publish end].
    this.telemetry = NOOP;
    this._telemPrev = null;
    this._telemRestartPending = null;
    // Cumulative per-client bytes of JSON control messages (welcome, events,
    // chat, results), which bypass ClientTx.
    this.controlBytesSent = 0;
    this.controlMessagesSent = 0;
    this.frameMessagesSent = 0;
    this.fieldMessagesSent = 0;
    this.staticsMessagesSent = 0;
  }

  // First client's init options build the Sim (and load opts.scenario);
  // later clients join it as it is.
  _create(opts) {
    const o = opts || {};
    // Any allowed size (map-size.js mapDimsError); anything else gets the
    // default, so a client cannot create a room past the size/area caps.
    const sizeOk = !mapDimsError(o.mapW, o.mapH);
    const core = this._makeCore({
      mapW: sizeOk ? o.mapW : 100, mapH: sizeOk ? o.mapH : 200, windAngle: o.windAngle ?? settingDefault('windAngle'), windSpeed: o.windSpeed ?? settingDefault('windSpeed'),
      simRes: Object.prototype.hasOwnProperty.call(SIM_RES_MODES, o.simRes) ? o.simRes : settingDefault('simRes'),
    });
    if (o.scenario !== undefined && o.scenario !== null) {
      const v = validateRoomCommand({ type: 'restart', scenario: o.scenario }, core);
      if (v.c) core.command(v.c);
    }
    if (!this.lockstep) this._start();
  }

  // A SimCore wired to this room (events broadcast). Gusts are seeded from
  // the room's drawn wind_schedule_seed (_windSeed) when a config is applied;
  // until then the default gust seed (1) stands.
  // Every core is one race for the replay recorder (apps/server/replays.js):
  // the race on the core being replaced ends with `reason`. nextSpawn carries
  // the spawn id counter over, so boat ids never repeat within a room.
  _makeCore({ mapW, mapH, windAngle, windSpeed, simRes }, { nextSpawn = 1, reason = 'resize' } = {}) {
    if (this.core) this._endRace(reason);
    const core = new SimCore({
      mapW, mapH, windAngle, windSpeed, simRes,
      // No texture: the server never paints RGBA (the painter is inert);
      // field messages are encoded from the lattice when due (_fieldMessages).
      texture: undefined,
    });
    core.sim._nextSpawn = nextSpawn;
    // Statics versions stay increasing across cores: _publish skips a client
    // whose last sent version equals the current one, so a new core counting
    // from 0 again would collide with the old core's versions (a frame
    // computed on the old core can still be published, and its statics
    // recorded as sent, after _freshCore cleared staticsSent) and the client
    // would keep stale statics: boats and marks of the new race not drawn.
    if (this.core) core.staticsVersion = this.core.staticsVersion;
    this._recorder = new RaceRecorder({ room: this.name, core, opts: { mapW, mapH, windAngle, windSpeed, simRes }, nextSpawn });
    core.sim.on((ev) => {
      // Events from a core replaced by _resize are dropped.
      if (this.core !== core) return;
      if (!this.lockstep) {
        // Key bindings are per client (_sendBindings), not the scenario's.
        if (ev.type === 'bindControls') return;
        if (ev.type === 'cleared' && !this._restarting) this._dropOwnership();
      }
      if (ev.type === 'raceLifecycle') this._onRaceLifecycle(ev);
      this.broadcast({ type: 'event', ev: eventForClient(core, ev) });
    });
    this.core = core;
    return core;
  }

  // Live map-size change (a config commit with new map_width_m /
  // map_height_m): build a new core at the new size (lattice, walls, AMR,
  // field buffers), keep every client connected, and tell them the new
  // dims with an 'info' message so they rebuild texture, plane and camera.
  // The caller applies the config on the new core and restarts, which
  // respawns the kept player boats as any restart does (_restart).
  _resize(mapW, mapH) {
    this._freshCore(mapW, mapH, 'resize');
  }

  // A new core (new race, see _makeCore) at mapW × mapH with the old core's
  // base wind and resolution; player boats are kept for the restart that
  // follows (the caller applies a config).
  // Telemetry: a new core or a scenario restart in the same synchronous
  // operation (a new race, a config commit) is one room_restart. A new core
  // wins over a plain scenario restart.
  _telemRestart(reason, kind) {
    if (!this.telemetry.enabled || this._telemQuiet) return;
    const cur = this._telemRestartPending;
    if (cur) {
      // The new core's reason (config, resize, vote, ...) describes the restart.
      if (kind === 'new_core' && cur.kind !== 'new_core') { cur.kind = kind; cur.reason = reason; }
      return;
    }
    this._telemRestartPending = { reason, kind };
    queueMicrotask(() => {
      const r = this._telemRestartPending;
      this._telemRestartPending = null;
      if (r) this.telemetry.restart(this, r.reason, { kind: r.kind });
    });
  }

  _freshCore(mapW, mapH, reason) {
    this._telemRestart(reason, 'new_core');
    const old = this.core;
    const keep = new Map();
    for (const [client, list] of this.owned) if (list.length) keep.set(client, list.map((b) => ({ name: b.name, color: b.color })));
    if (this._respawn) for (const [k, specs] of this._respawn) if (specs && specs.length && !keep.has(k)) keep.set(k, specs);
    for (const e of this.parked.values()) if (e.boats.length) keep.set(e, e.boats.map((b) => ({ name: b.name, color: b.color })));
    const st = old.roomState().settings;
    // The base wind, not the scheduled one: the config applied next restarts the schedule.
    this._makeCore({ mapW, mapH, windAngle: old.sim.windBase.angle, windSpeed: old.sim.windBase.speed, simRes: st.simRes }, { nextSpawn: old.sim._nextSpawn, reason });
    const keepBots = this.bots.length
      ? this.bots.map((b) => ({ name: b.name, color: b.color }))
      : (this._respawnBots ? this._respawnBots.map((s) => ({ name: s.name, color: s.color, ...(s.chat ? { chat: true } : {}) })) : []);
    // Old boat ids are gone with the old core; _restart respawns from _respawn.
    for (const key of keep.keys()) { if (key.parked) key.boats = []; else this.owned.set(key, []); }
    this.bots = [];
    this._respawn = keep.size ? keep : null;
    this._respawnBots = keepBots.length ? keepBots : null;
    // Statics (walls, marks) are new: resend to everyone.
    this.staticsSent.clear();
    this.broadcast({ type: 'info', info: this.info() });
  }

  info() { return { ...this.core.info(), mode: this.lockstep ? 'client' : 'server', room: this.name }; }

  /** Current room admin TOML (src/room-config.js), or null before the sim exists. */
  tomlConfig() {
    if (!this.core) return null;
    const mapW = this.core.map.width;
    const mapH = this.core.map.height;
    return stringifyRoomConfig(configFromRoomState(this.core.roomState(), { mapW, mapH }));
  }

  /** Default room TOML for Reset (keeps this room's map size). */
  defaultTomlConfig() {
    if (!this.core) return stringifyRoomConfig(defaultRoomConfig());
    return stringifyRoomConfig(defaultRoomConfig(this.core.map.width, this.core.map.height));
  }

  /**
   * Parse + validate TOML and apply as the atomic `config` room command
   * (same path as a WebSocket config command), then broadcast room state.
   * Returns { ok, config } or { error }.
   */
  // source (telemetry): 'admin_api' (PUT /api/rooms/:id/config), 'startup',
  // 'new_race' (the room re-applies its own TOML; not a commit).
  applyTomlConfig(text, { source = 'admin_api' } = {}) {
    const quiet = source === 'startup' && this.telemetry.enabled;
    if (quiet) this._telemQuiet = true;
    try { return this._applyTomlConfig(text, { source }); } finally { if (quiet) this._telemQuiet = false; }
  }

  _applyTomlConfig(text, { source = 'admin_api' } = {}) {
    if (!this.core) return { error: 'room not ready' };
    const parsed = parseAndValidateRoomConfig(text, { core: this.core });
    if (parsed.error) return { error: parsed.error };
    const v = validateRoomCommand({ type: 'config', config: parsed.config }, this.core);
    if (v.error) return { error: v.error };
    const t = this._telemConfigBefore(source);
    this._roomCommand(v.c);
    this._telemConfigAfter(t);
    this.broadcast({ type: 'event', ev: { type: 'room', room: this.core.roomState() } });
    return { ok: true, config: this.tomlConfig() };
  }

  _telemConfigBefore(source) {
    if (!this.telemetry.enabled || source === 'new_race' || source === 'startup') return null;
    return { source, before: this.tomlConfig(), core: this.core };
  }

  // reset = the applied TOML is the room's Reset preset (default room config).
  _telemConfigAfter(t) {
    if (!t) return;
    const after = this.tomlConfig();
    let reset = false;
    try {
      const def = stringifyRoomConfig(defaultRoomConfig(this.core.map.width, this.core.map.height));
      reset = after === def;
    } catch { reset = false; }
    this.telemetry.config(this, {
      source: t.source,
      ok: true,
      reset,
      changed: t.before !== after,
      restarted: this.core !== t.core || !!this._telemRestartPending,
    });
  }

  join(client) {
    this.clients.add(client);
    this.telemetry.clientJoin(this, client);
    if (this._emptyTimer) { clearTimeout(this._emptyTimer); this._emptyTimer = null; }
    // Back from empty: the clock runs again.
    if (this.core && !this.lockstep && !this.timer) this._start();
  }

  leave(client, { code = null } = {}) {
    this.admins.delete(client);
    const token = this.tokens.get(client);
    const list = this.owned.get(client) || [];
    const specs = this._respawn && this._respawn.get(client);
    const whos = this.core ? list.map((b) => this._chatBoat(b)) : [];
    const telemBoats = list.length + ((specs && specs.length) || 0);
    const telemParked = !!(token && this.graceMs > 0 && this.core && (list.length || specs));
    if (telemParked) {
      for (const w of whos) this._chatSystem(`${w.name} disconnected (boat ${w.n} kept ${Math.round(this.graceMs / 1000)} s)`);
      // Keep the boats for the owner's return (see GRACE_MS).
      const prev = this.parked.get(token);
      if (prev) clearTimeout(prev.timer);
      const entry = { parked: true, token, boats: list, until: this.now() + this.graceMs, gains: this._gainsFor(client) };
      entry.timer = setTimeout(() => this._expire(token), this.graceMs);
      this.parked.set(token, entry);
      this._markAway(entry);
      if (specs) { this._respawn.delete(client); this._respawn.set(entry, specs); }
    } else {
      for (const b of list) this.core.command({ type: 'removeBoat', id: b.id });
      if (this._respawn) this._respawn.delete(client);
      if (this.clients.size > 1) for (const w of whos) this._chatSystem(`${w.name} left (boat ${w.n})`);
    }
    this.chatTimes.delete(client);
    // Votes: a leaver's vote goes; the total is recomputed on the next tick
    // (_voteTick), which may pass the vote for the players still here.
    this.restartVotes.delete(client);
    this._voteSent.delete(client);
    this.tokens.delete(client);
    this.owned.delete(client);
    this.clients.delete(client);
    this.inputs.delete(client);
    this.fieldSubs.delete(client);
    this.flowSubs.delete(client);
    this.perfSubs.delete(client);
    this.staticsSent.delete(client);
    if (client.tx) client.tx.close();
    this.telemetry.clientLeave(this, client, { code, parked: telemParked, boats: telemBoats });
    if (!telemParked && telemBoats) this.telemetry.boat(this, client, 'leave', 'disconnect', telemBoats);
    if (this.clients.size === 0) {
      if (this.parked.size === 0) this._clearBots();
      // Non-persistent: pause while empty (no CPU), keep for graceMs, then drop.
      // Persistent: keep the clock running so the world and /api/perf advance.
      if (this.persistent) { /* kept, still ticking */ }
      else {
        this.stop();
        if (this.graceMs > 0 && this.core) this._emptyTimer = setTimeout(() => this._dispose(), this.graceMs);
        else this._dispose();
      }
    }
  }

  // Grace period over: the absent owner's boats go.
  _expire(token) {
    const e = this.parked.get(token);
    if (!e) return;
    this.parked.delete(token);
    if (this._respawn) this._respawn.delete(e);
    const whos = e.boats.map((b) => this._chatBoat(b));
    for (const b of e.boats) this.core.command({ type: 'removeBoat', id: b.id });
    for (const w of whos) this._chatSystem(`${w.name}'s boat ${w.n} was removed (did not come back)`);
    if (e.boats.length) this.telemetry.boat(this, null, 'leave', 'grace_expired', e.boats.length);
    if (this.clients.size === 0 && this.parked.size === 0) this._clearBots();
  }

  // A returning client (same token): its boats, ownership and binding back.
  _reclaim(client, token) {
    const e = this.parked.get(token);
    if (!e) return;
    clearTimeout(e.timer);
    this.parked.delete(token);
    this._markAway(e, false);
    this.owned.set(client, e.boats);
    if (e.gains) this._rememberGains(client, e.gains);
    if (this._respawn && this._respawn.has(e)) { this._respawn.set(client, this._respawn.get(e)); this._respawn.delete(e); }
  }

  // Countdown over an absent owner's boats (scene-state.js aw): the boat
  // carries its removal time on the clock sceneFrame is given
  // (performance.now(), host.js), whatever clock this room runs on.
  _markAway(e, away = true) {
    const until = away ? performance.now() + Math.max(0, e.until - this.now()) : undefined;
    for (const b of e.boats) {
      const boat = this.core.sim.players.find((p) => p.spawnId === b.id);
      if (boat) boat.awayUntil = until;
    }
  }

  _dispose() {
    if (this._emptyTimer) clearTimeout(this._emptyTimer);
    this._emptyTimer = null;
    if (this.clients.size > 0 || this.persistent) return;
    this._endRace('closed');
    for (const e of this.parked.values()) clearTimeout(e.timer);
    this.parked.clear();
    this.stop();
    this.telemetry.roomClosed(this, 'empty');
    if (this.onDispose) this.onDispose(this);
  }

  send(client, m) {
    const s = JSON.stringify(m);
    if (this.telemetry.enabled) { this.controlBytesSent += Buffer.byteLength(s); this.controlMessagesSent++; }
    client.send(s);
  }
  broadcast(m) {
    const s = JSON.stringify(m);
    if (this.telemetry.enabled) { this.controlBytesSent += Buffer.byteLength(s) * this.clients.size; this.controlMessagesSent += this.clients.size; }
    for (const c of this.clients) c.send(s);
  }

  // Who a boat is in chat: name, id, boat number (race index), colour.
  _chatBoat(b) {
    const players = this.core ? this.core.sim.players : [];
    const n = players.findIndex((p) => p.spawnId === b.id);
    const boat = players[n];
    const color = boat && Number.isFinite(boat.spawnColor) ? boat.spawnColor : Number.isInteger(b.color) ? b.color : n >= 0 ? TRAIL_COLORS[n % TRAIL_COLORS.length] : null;
    return { name: b.name || (n >= 0 ? 'Boat ' + n : 'boat'), boatId: b.id, n: n >= 0 ? n : null, color };
  }

  _chatPush(msg) {
    msg.seq = ++this.chatSeq;
    msg.tick = this.ticks;
    msg.at = Date.now();
    // Race time (s from the starting signal) when the race has a start
    // sequence: clients show it as the line's timestamp (chat-log.js).
    const seq = this.core && this.core.sim && this.core.sim.startSequence;
    if (seq && Number.isFinite(seq.clock)) msg.rc = seq.clock;
    this.chat.push(msg);
    // The race's replay keeps its chat (replays.js RaceRecorder.chat).
    if (this._recorder) this._recorder.chat(msg);
    if (this.chat.length > CHAT_HISTORY) this.chat.splice(0, this.chat.length - CHAT_HISTORY);
    this.broadcast({ type: 'event', ev: { type: 'chat', msg } });
    return msg;
  }

  _chatSystem(text) { if (this.core) this._chatPush({ sys: true, text }); }

  _chat(client, text) {
    if (!this.core) return { error: 'no room' };
    if (typeof text !== 'string') return { error: 'empty message' };
    // eslint-disable-next-line no-control-regex
    const t = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, CHAT_MAX_LEN).trim();
    if (!t) return { error: 'empty message' };
    const now = this.now();
    const times = (this.chatTimes.get(client) || []).filter((x) => now - x < CHAT_RATE_MS);
    if (times.length >= CHAT_RATE_N) { this.chatTimes.set(client, times); return { error: 'slow down: at most ' + CHAT_RATE_N + ' messages per ' + CHAT_RATE_MS / 1000 + ' s' }; }
    times.push(now);
    this.chatTimes.set(client, times);
    const own = (this.owned.get(client) || [])[0];
    const from = own ? this._chatBoat(own) : { name: 'spectator', boatId: null, n: null, color: null };
    return { ok: true, seq: this._chatPush({ from, text: t }).seq };
  }

  _ownList(client) { return (this.owned.get(client) || []).map((b) => ({ id: b.id, name: b.name, color: b.color })); }
  _botList() { return this.bots.map((b) => ({ id: b.id, name: b.name, color: b.color })); }
  _sendBots() { this.broadcast({ type: 'event', ev: { type: 'roomBots', bots: this._botList() } }); }
  _clearBots() {
    this._respawnBots = null;
    if (!this.bots.length) return;
    const list = this.bots;
    this.bots = [];
    if (this.core) {
      for (const b of list) this.core.command({ type: 'removeBoat', id: b.id });
    }
  }
  _nextBotSpec(usedNames) {
    let n = 1;
    while (usedNames.has('Bot ' + n)) n++;
    const name = 'Bot ' + n;
    usedNames.add(name);
    return { name, color: BOT_PALETTE[(n - 1) % BOT_PALETTE.length] };
  }
  _bindings(client) {
    if (this.lockstep) { const own = (this.owned.get(client) || []).length; return own > 0 ? Math.min(own, 2) : this.core.sim.players.length; }
    return Math.min((this.owned.get(client) || []).length, 2);
  }

  /** Admin state for one client: enabled (writes possible) and authed. */
  // Open editing: the gate is on but the server has no ADMIN_SECRET, so
  // every client may change room settings without logging in.
  get adminOpen() { return this.adminGate && !this.adminSecret; }

  adminState(client) {
    if (!this.adminGate) return { gate: false, enabled: true, authed: true };
    if (this.adminOpen) return { gate: true, enabled: true, authed: true, open: true };
    return { gate: true, enabled: true, authed: this.admins.has(client), open: false };
  }

  _auth(client, secret) {
    if (secret === null || secret === undefined || secret === '') {
      this.admins.delete(client);
      return { ok: true, admin: this.adminState(client) };
    }
    if (!this.adminGate) return { ok: true, admin: this.adminState(client) };
    if (!this.adminSecret) return { ok: true, admin: this.adminState(client) };
    if (typeof secret === 'string' && adminSecretsEqual(secret, this.adminSecret)) {
      this.admins.add(client);
      return { ok: true, admin: this.adminState(client) };
    }
    this.admins.delete(client);
    return { error: 'unauthorized', admin: this.adminState(client) };
  }

  message(client, m) {
    // Transport experiments (apps/server/transport.js).
    if (m.type === 'ack') { const tx = this._tx(client); if (m.s !== undefined) tx.onAckSeq(m.s, m.b); else tx.onAck(m.b); return; }
    if (m.type === 'rtc') {
      rtcSignal(this._tx(client), m, (x) => { if (this.clients.has(client)) this.send(client, x); }, this.rtcOpts || {})
        .catch((e) => this.send(client, { type: 'rtc', error: String(e.message || e) }));
      return;
    }
    if (m.type === 'wt') {
      if (!this.wt) this.send(client, { type: 'wt', error: 'server started without --wt-port' });
      else this.wt.offer(this._tx(client), (x) => { if (this.clients.has(client)) this.send(client, x); }, m.host || 'localhost');
      return;
    }
    if (m.type === 'auth') { this.send(client, { type: 'result', id: m.id, r: this._auth(client, m.secret) }); return; }
    if (m.type === 'init') {
      if (typeof m.adminSecret === 'string' && m.adminSecret) this._auth(client, m.adminSecret);
      if (!this.core) this._create(m.opts);
      let reclaimed = false;
      if (typeof m.token === 'string' && TOKEN_RE.test(m.token) && !this.tokens.has(client)) {
        this.tokens.set(client, m.token);
        reclaimed = this.parked.has(m.token);
        this._reclaim(client, m.token);
      }
      this.telemetry.clientInit(this, client, { reconnect: reclaimed });
      this.send(client, { type: 'welcome', info: this.info(), room: this.core.roomState(), own: this._ownList(client), bots: this._botList(), bindings: this._bindings(client), chat: this.chat, admin: this.adminState(client) });
      return;
    }
    if (m.type === 'chat') { this.send(client, { type: 'result', id: m.id, r: this._chat(client, m.text) }); return; }
    if (m.type === 'vote') { this.send(client, { type: 'result', id: m.id, r: this._vote(client, m.on) }); return; }
    if (m.type === 'field') { this._setField(client, m); return; }
    if (m.type === 'flow') { return; }
    if (m.type === 'perf') { if (m.on) this.perfSubs.add(client); else this.perfSubs.delete(client); return; }
    if (!this.core) return;
    if (m.type === 'command') {
      const c = m.c && typeof m.c === 'object' ? m.c : {};
      this.send(client, { type: 'result', id: m.id, r: this._command(client, c) });
      return;
    }
    if (m.type === 'query') { this.send(client, answer(this.core, m)); return; }
    if (m.type === 'input') this.inputs.set(client, { held: Array.isArray(m.held) ? m.held : [] });
    else if (m.type === 'tick' && this.lockstep && m.req) {
      const held = (m.req.held || []).map((c) => this._mapBoat(client, c)).filter(Boolean);
      this.step({ ...m.req, held });
    }
  }

  // One command from a client; returns the result to send back.
  _command(client, c) {
    // Plot / contrast are client-side in remote mode (speed only). Ignore.
    if (c.type === 'plot') {
      return undefined;
    }
    if (c.type === 'spawnBoat') {
      const name = typeof c.name === 'string' ? c.name.trim().slice(0, 24) : '';
      const color = Number.isInteger(c.color) && c.color >= 0 && c.color <= 0xffffff ? c.color : undefined;
      // A room-wide restart clears ownership then respawns after the scenario's
      // first ticks. Spawning in that window would orphan the mid-restart boat
      // when _respawnDue runs. The page shows Join again until the boats come
      // back, so a spawn while this client already has boats queued is that
      // re-join: leave the queue alone (appending duplicates a kept boat;
      // replacing would drop a second one). A spectator with nothing queued
      // records the one new boat.
      // First boat into a room whose race already ended (idle, see
      // _endRace): start a new race so the recording begins here.
      // The boat waits for the restart's respawn pass like any kept boat
      // (_respawnDue, from the scenario's third tick): spawned at once on the
      // fresh core it would land before the scenario set up its start line,
      // so in the middle of the map instead of below the line.
      if (!this._recorder && !this._respawn && !this._respawnBots && !this.core.sim.players.some((b) => b.spawnId)) {
        this.newRace('join');
        if (!this._respawn) this._respawn = new Map();
        // "<name> joined" is posted when the boat is spawned (_respawnDue).
        this._joinChat = client;
      }
      if (this._respawn || this._respawnBots) {
        if (!this._respawn) this._respawn = new Map();
        const pending = this._respawn.get(client) || [];
        if (pending.length === 0) this._respawn.set(client, [{ name, color }]);
        return { ok: true, pending: true };
      }
      const list = this.owned.get(client) || [];
      if (list.length >= MAX_BOATS_PER_CLIENT) return { error: 'at most ' + MAX_BOATS_PER_CLIENT + ' boats per client' };
      if (this.core.sim.players.filter((b) => b.spawnId).length >= MAX_PLAYER_BOATS) return { error: 'the room is full (' + MAX_PLAYER_BOATS + ' player boats)' };
      const r = this._spawn(client, { name, color });
      this._sendOwn(client);
      if (r && r.id) { const who = this._chatBoat({ id: r.id, name: r.name, color }); this._chatSystem(`${who.name} joined (boat ${who.n})`); }
      if (r && r.id) this.telemetry.boat(this, client, 'join', 'spawn');
      return r;
    }
    if (c.type === 'removeBoat') {
      const list = this.owned.get(client) || [];
      const i = list.findIndex((b) => b.id === c.id);
      const who = i >= 0 ? this._chatBoat(list[i]) : null;
      const r = i >= 0 && this.core.command({ type: 'removeBoat', id: c.id });
      if (i >= 0) list.splice(i, 1);
      this._sendOwn(client);
      if (r && who) this._chatSystem(`${who.name} left (boat ${who.n})`);
      if (r && who) this.telemetry.boat(this, client, 'leave', 'remove');
      return !!r;
    }
    if (c.type === 'spawnBots') {
      const rawCount = c.count === undefined ? 1 : c.count;
      if (!Number.isInteger(rawCount) || rawCount < 1) return { error: 'count must be a positive integer' };
      const requested = Math.min(rawCount, MAX_PLAYER_BOATS);
      if (!this._recorder && !this._respawn && !this._respawnBots && !this.core.sim.players.some((b) => b.spawnId)) {
        this.newRace('join');
        if (!this._respawnBots) this._respawnBots = [];
      }
      if (this._respawn || this._respawnBots) {
        let queued = (this._respawnBots && this._respawnBots.length) || 0;
        if (this._respawn) for (const specs of this._respawn.values()) queued += specs.length;
        const free = MAX_PLAYER_BOATS - queued;
        if (free <= 0) return { error: 'the room is full (' + MAX_PLAYER_BOATS + ' player boats)' };
        const toAdd = Math.min(requested, free);
        if (!this._respawnBots) this._respawnBots = [];
        const used = new Set(this._respawnBots.map((b) => b.name));
        for (let i = 0; i < toAdd; i++) this._respawnBots.push({ ...this._nextBotSpec(used), chat: true });
        return { ok: true, pending: true, added: toAdd, requested, bots: this._botList() };
      }
      const current = this.core.sim.players.filter((b) => b.spawnId).length;
      const free = MAX_PLAYER_BOATS - current;
      if (free <= 0) return { error: 'the room is full (' + MAX_PLAYER_BOATS + ' player boats)' };
      const toAdd = Math.min(requested, free);
      const used = new Set(this.bots.map((b) => b.name));
      const added = [];
      for (let i = 0; i < toAdd; i++) {
        const spec = this._nextBotSpec(used);
        const r = this.core.command({ type: 'spawnBoat', name: spec.name, color: spec.color, bot: true });
        if (r && r.id) {
          const entry = { id: r.id, name: r.name, color: spec.color };
          this.bots.push(entry);
          added.push(entry);
        }
      }
      if (added.length === 1) {
        const who = this._chatBoat(added[0]);
        this._chatSystem(`${who.name} joined (boat ${who.n})`);
      } else if (added.length > 1) {
        this._chatSystem(`Added ${added.length} bots: ${added.map((b) => b.name).join(', ')}`);
      }
      this._sendBots();
      return { ok: true, added: added.length, requested, bots: this._botList() };
    }
    if (c.type === 'removeBots') {
      if (this._respawnBots) {
        let removedCount = 0;
        if (typeof c.id === 'string') {
          const i = this._respawnBots.findIndex((b) => b.id === c.id);
          if (i >= 0) { this._respawnBots.splice(i, 1); removedCount = 1; }
        } else if (Number.isInteger(c.count) && c.count > 0) {
          const n = Math.min(c.count, this._respawnBots.length);
          this._respawnBots.splice(this._respawnBots.length - n, n);
          removedCount = n;
        } else {
          removedCount = this._respawnBots.length;
          this._respawnBots = [];
        }
        if (this._respawnBots.length === 0) this._respawnBots = null;
        this._sendBots();
        return { ok: true, removed: removedCount, bots: this._botList() };
      }
      const removed = [];
      if (typeof c.id === 'string') {
        const i = this.bots.findIndex((b) => b.id === c.id);
        if (i >= 0) removed.push(this.bots.splice(i, 1)[0]);
      } else if (Number.isInteger(c.count) && c.count > 0) {
        const n = Math.min(c.count, this.bots.length);
        removed.push(...this.bots.splice(this.bots.length - n, n));
      } else {
        removed.push(...this.bots.splice(0, this.bots.length));
      }
      const whos = removed.map((b) => this._chatBoat(b));
      for (const b of removed) this.core.command({ type: 'removeBoat', id: b.id });
      if (whos.length === 1) this._chatSystem(`${whos[0].name} left (boat ${whos[0].n})`);
      else if (whos.length > 1) this._chatSystem(`Removed ${whos.length} bots`);
      this._sendBots();
      return { ok: true, removed: removed.length, bots: this._botList() };
    }
    // Dev-tab autopilot PID, manual rudder limit (rudderMax), rudder force
    // limit (rudderMaxForce) and autopilot holdoff (autopilotHoldoffMs). Not a room
    // command: only this client's boats, by id. No boat yet: remember the gains and apply them on spawn.
    // A `boat` index on the message is ignored so it cannot select someone else.
    if (c.type === 'autopilotGains') {
      const g = validateAutopilotGains(c);
      if (g.error) return { error: g.error };
      this._rememberGains(client, g);
      const list = this.owned.get(client) || [];
      const boats = [];
      for (const b of list) {
        const r = this.core.command({ type: 'autopilotGains', boatId: b.id, ...g });
        if (r && r.error) return { error: r.error };
        boats.push(b.id);
      }
      return { ok: true, boats, pending: boats.length === 0 };
    }
    if (BOAT_ACTIONS[c.type]) {
      const mapped = this._mapBoat(client, c);
      return mapped ? this.core.command(mapped) : undefined;
    }
    if (ROOM_COMMANDS.has(c.type)) {
      if (this.adminGate && this.adminSecret && !this.admins.has(client)) {
        return { error: 'admin login required' };
      }
      const v = validateRoomCommand(c, this.core);
      if (v.error) return { error: v.error };
      const t = c.type === 'config' ? this._telemConfigBefore('client') : null;
      const r = this._roomCommand(v.c);
      this._telemConfigAfter(t);
      this.broadcast({ type: 'event', ev: { type: 'room', room: this.core.roomState() } });
      return r;
    }
    return { error: 'unknown command ' + c.type };
  }

  // The drawn room seed (wind schedule settings): drives wind-schedule
  // streams and the gust PRNG. For /api/rooms, the server log (onWindSeed)
  // and the in-game chat. Replay with wind_schedule_seed = [seed, 0].
  windSeed() {
    const w = this.core && this.core.sim.windSchedule;
    return w ? { enabled: w.enabled, seed: w.seed, spec: [...w.seedSpec] } : null;
  }

  _chatRoomSeed(w) {
    if (!w) return;
    // Player-facing: just the seed; the full [mean, sd] spec is in the server log (onWindSeed).
    this._chatSystem(`Room seed ${w.seed}`);
    this._chatScenario();
  }

  // The scenario name and description, right after "Room seed N" (issue #23;
  // the minimap scenario card is gone). src/scenario-chat.js.
  _chatScenario() {
    for (const text of scenarioChatLines(scenarioOfSim(this.core && this.core.sim))) this._chatSystem(text);
  }

  // After a config apply (every one draws a seed; room-config.js): log + chat.
  _noteWindSeed() {
    const w = this.windSeed();
    if (!w) return;
    if (this.onWindSeed) this.onWindSeed(this, w);
    this._chatRoomSeed(w);
  }

  // Race lifecycle events from the Sim (race-lifecycle.js): chat lines, and a
  // new race after the tick (not inside the Sim's step).
  _onRaceLifecycle(ev) {
    if (ev.phase === 'countdown') this._chatSystem(`All finished · new race in ${Math.round(ev.s)} s`);
    else if (ev.phase === 'restart') {
      this._chatSystem(ev.reason === 'timeLimit' ? 'Time limit reached · new race' : 'New race');
      this._newRacePending = ev.reason;
    }
  }

  _newRaceDue() {
    const reason = this._newRacePending;
    if (!reason) return;
    this._newRacePending = null;
    this.newRace(reason);
  }

  // Replay recorder (apps/server/replays.js): end the race on the current
  // core and keep it in the in-memory ring (races no player joined are
  // dropped). Reasons: 'timeLimit' | 'finished' (race lifecycle), 'vote',
  // 'join' (first boat into an idle room), 'resize', 'config' (TOML
  // commit/reset that restarts the room), 'idle' (no player boat for
  // REPLAY_IDLE_TICKS), 'truncated', 'closed' (room dropped).
  _endRace(reason) {
    const rec = this._recorder;
    this._recorder = null;
    if (!rec || !this.core) return null;
    const r = rec.finish(reason, { config: this.tomlConfig(), seed: this.windSeed() });
    saveReplay(r);
    return r;
  }

  // Vote to restart. Voters are connected clients racing a player boat
  // (owned, or waiting to respawn after a restart); spectators, scenario
  // boats, race bots and owners away in their grace period do not count.
  _voters() {
    const out = new Set();
    for (const c of this.clients) {
      if ((this.owned.get(c) || []).length || (this._respawn && (this._respawn.get(c) || []).length)) out.add(c);
    }
    return out;
  }

  _voteName(client) {
    const own = (this.owned.get(client) || [])[0];
    if (own) return this._chatBoat(own).name;
    const spec = this._respawn && (this._respawn.get(client) || [])[0];
    return (spec && spec.name) || 'A player';
  }

  // { type: 'vote', on }: cast (on) or revoke a vote for a new race.
  _vote(client, on) {
    if (!this.core) return { error: 'no room' };
    const voters = this._voters();
    if (!voters.has(client)) return { error: 'join the race to vote' };
    on = !!on;
    if (on !== this.restartVotes.has(client)) {
      const now = this.now();
      const times = (this.chatTimes.get(client) || []).filter((x) => now - x < CHAT_RATE_MS);
      if (times.length >= CHAT_RATE_N) { this.chatTimes.set(client, times); return { error: 'slow down: at most ' + CHAT_RATE_N + ' votes or messages per ' + CHAT_RATE_MS / 1000 + ' s' }; }
      times.push(now);
      this.chatTimes.set(client, times);
      if (on) this.restartVotes.add(client); else this.restartVotes.delete(client);
      const cast = [...this.restartVotes].filter((c) => voters.has(c)).length;
      const name = this._voteName(client);
      if (on && cast < voters.size) this._chatSystem(`${name} votes for a new race (${cast}/${voters.size})`);
      else if (!on) this._chatSystem(`${name} withdrew the restart vote (${cast}/${voters.size})`);
    }
    this._voteTick();
    const { cast, total } = this._voteState();
    return { ok: true, cast, total };
  }

  _voteState() {
    const voters = this._voters();
    for (const c of this.restartVotes) if (!voters.has(c)) this.restartVotes.delete(c);
    return { cast: this.restartVotes.size, total: voters.size, voters };
  }

  // Every tick and on each vote: drop votes of clients who no longer race,
  // pass the vote when every racer has voted, and send each client its view
  // { type: 'restartVote', cast, total, you, can } when it changed.
  _voteTick() {
    if (!this.core) return;
    let { cast, total, voters } = this._voteState();
    if (total > 0 && cast === total) {
      this._chatSystem(total === 1 ? 'Restart vote · new race' : `Restart vote passed (${cast}/${total}) · new race`);
      this.restartVotes.clear();
      this.newRace('vote');
      ({ cast, total, voters } = this._voteState());
    }
    for (const c of this.clients) {
      const ev = { type: 'restartVote', cast, total, you: this.restartVotes.has(c), can: voters.has(c) };
      const k = `${cast}/${total}/${ev.you ? 1 : 0}${ev.can ? 1 : 0}`;
      if (this._voteSent.get(c) === k) continue;
      this._voteSent.set(c, k);
      this.send(c, { type: 'event', ev });
    }
  }

  /**
   * New race: a fresh core (_freshCore, so the race replays from its start)
   * with the room's current TOML applied again, so validation draws a new
   * room seed from wind_schedule_seed = [mean, sd] (sd 0: the same seed), the
   * scenario restarts with the player boats kept, and "Room seed N" is posted.
   * reason: why the previous race ended (_endRace).
   */
  newRace(reason = 'newRace') {
    if (!this.core) return { error: 'room not ready' };
    const toml = this.tomlConfig();
    this._freshCore(this.core.map.width, this.core.map.height, reason);
    const r = this.applyTomlConfig(toml, { source: 'new_race' });
    if (this.onNewRace) this.onNewRace(this, r);
    return r;
  }

  // Reseed the gust PRNG from the room seed and clear live columns, so a
  // restart (or a config that did not change gust knobs) still starts the
  // gust stream from the same seed as the wind schedule.
  _reseedGustsFromRoomSeed() {
    const w = this.windSeed();
    if (!w || !this.core) return;
    const g = this.core.settings.gusts || {};
    this.core.command({ type: 'gusts', ...g, seed: w.seed >>> 0 });
  }

  _roomCommand(c) {
    if (c.type === 'restart') return this._restart(c.scenario);
    if (c.type === 'config') {
      // Expand and apply here so a lattice rebuild uses _restart (keeps boats).
      const mapW = c.config.map_width_m;
      const mapH = c.config.map_height_m;
      const resized = mapW !== this.core.map.width || mapH !== this.core.map.height;
      const cmds = commandsFromConfig(c.config);
      // A TOML commit/reset that restarts the room closes the current replay
      // (kept in the last-3 list if a player boat had joined) and starts a
      // new record on a fresh core: new replay id, new seed and config.
      // A brand-new or just-cleared recorder (no ticks, no players) stays.
      const wantsRestart = resized || cmds.some((cmd) => cmd.type === 'restart' || cmd.type === 'simRes' || cmd.type === 'amrMode' || cmd.type === 'refine');
      const rec = this._recorder;
      const needsClose = rec && (rec.players.length > 0 || rec.t > 0);
      if (resized || (wantsRestart && needsClose)) {
        this._freshCore(mapW, mapH, resized ? 'resize' : 'config');
      }
      let last;
      let rebuilt = false;
      let restartScenario = null;
      let layout;
      for (const cmd of cmds) {
        if (cmd.type === 'restart') { restartScenario = cmd.scenario; layout = cmd.layout; continue; }
        const r = this.core.command(cmd);
        last = r;
        if ((cmd.type === 'simRes' || cmd.type === 'amrMode' || cmd.type === 'refine') && r && r.rebuilt) rebuilt = true;
      }
      // Gusts command already carries _windSeed; if gust keys were unchanged
      // and skipped, still reseed so the gust stream matches this game's seed.
      this._reseedGustsFromRoomSeed();
      if (resized && restartScenario === null) restartScenario = c.config.scenario;
      if (restartScenario !== null || rebuilt) {
        const n = restartScenario !== null ? restartScenario
          : (hasScenario(this.core.sim) ? this.core.sim.scenarioIndex : c.config.scenario);
        // announceSeed false: _noteWindSeed posts once for this apply.
        last = this._restart(n, n === CUSTOM_SCENARIO ? layout : undefined, { announceSeed: false });
      }
      this._noteWindSeed();
      return last;
    }
    const r = this.core.command(c);
    // A rebuilt lattice restarts the scenario (the page used to click Restart).
    if ((c.type === 'simRes' || c.type === 'amrMode' || c.type === 'refine') && r && r.rebuilt && hasScenario(this.core.sim)) {
      this._restart(this.core.sim.scenarioIndex);
    }
    return r;
  }

  // Room-wide restart that keeps player boats (spawned again after the
  // scenario's first tick, see _compute). Reseeds gusts from the room seed
  // and (unless announceSeed is false) posts that seed in chat.
  _restart(n, layout, { announceSeed = true } = {}) {
    this._telemRestart('restart', 'scenario');
    const keep = new Map();
    // A prior restart may still be waiting to respawn (owned already cleared).
    if (this._respawn) {
      for (const [key, specs] of this._respawn) {
        if (specs && specs.length) keep.set(key, specs.map((s) => ({ name: s.name, color: s.color })));
      }
    }
    for (const [client, list] of this.owned) if (list.length) keep.set(client, list.map((b) => ({ name: b.name, color: b.color })));
    // Absent owners' boats (grace period) come back too.
    for (const e of this.parked.values()) if (e.boats.length) { keep.set(e, e.boats.map((b) => ({ name: b.name, color: b.color }))); }
    const keepBots = this.bots.length
      ? this.bots.map((b) => ({ name: b.name, color: b.color }))
      : (this._respawnBots ? this._respawnBots.map((s) => ({ name: s.name, color: s.color, ...(s.chat ? { chat: true } : {}) })) : []);
    this._restarting = true;
    // Every restart starts a fresh vote.
    this.restartVotes.clear();
    let r;
    try { r = this.core.command(layout ? { type: 'restart', scenario: n, layout } : { type: 'restart', scenario: n }); } finally { this._restarting = false; }
    // Scenario restart clears sim.players; drop any stray player boats that
    // appeared between stacked restarts, then arm a single respawn pass.
    this._removeAllPlayerBoats();
    for (const key of keep.keys()) { if (key.parked) key.boats = []; else this.owned.set(key, []); }
    this.bots = [];
    this._respawn = keep.size ? keep : null;
    this._respawnBots = keepBots.length ? keepBots : null;
    // Same room seed → same gust arrivals from the start of this race.
    this._reseedGustsFromRoomSeed();
    if (announceSeed) this._chatRoomSeed(this.windSeed());
    return r;
  }

  // Destroy every spawnBoat entity. Used around room-wide restart so a join
  // in the respawn window cannot leave an orphan beside the kept boat.
  _removeAllPlayerBoats() {
    const sim = this.core && this.core.sim;
    if (!sim) return;
    for (const id of sim.players.filter((b) => b.spawnId).map((b) => b.spawnId)) {
      this.core.command({ type: 'removeBoat', id });
    }
  }

  _rememberGains(client, g) {
    if (!this._gainByClient) this._gainByClient = new Map();
    // A later Apply without rudderMax / rudderMaxForce / autopilotHoldoffMs
    // (older client) keeps the remembered value.
    const prev = this._gainByClient.get(client);
    const rudderMax = g.rudderMax !== undefined ? g.rudderMax : prev && prev.rudderMax;
    const rudderMaxForce = g.rudderMaxForce !== undefined ? g.rudderMaxForce : prev && prev.rudderMaxForce;
    const autopilotHoldoffMs = g.autopilotHoldoffMs !== undefined ? g.autopilotHoldoffMs : prev && prev.autopilotHoldoffMs;
    this._gainByClient.set(client, {
      kp: g.kp, ki: g.ki, kd: g.kd,
      ...(rudderMax !== undefined ? { rudderMax } : {}),
      ...(rudderMaxForce !== undefined ? { rudderMaxForce } : {}),
      ...(autopilotHoldoffMs !== undefined ? { autopilotHoldoffMs } : {}),
    });
  }

  _gainsFor(client) {
    return this._gainByClient && this._gainByClient.get(client);
  }

  _applyRememberedGains(client, boatId) {
    const g = this._gainsFor(client);
    if (!g || !boatId) return;
    this.core.command({ type: 'autopilotGains', boatId, ...g });
  }

  _spawn(client, { name, color }) {
    const r = this.core.command({ type: 'spawnBoat', name, color });
    const list = this.owned.get(client) || [];
    list.push({ id: r.id, name: r.name, color });
    this.owned.set(client, list);
    this._applyRememberedGains(client, r.id);
    return r;
  }

  // Player boats kept across a restart, once the scenario placed its boats.
  _respawnDue() {
    if ((!this._respawn && !this._respawnBots) || this.core.sim.frame < 3) return;
    const due = this._respawn;
    const dueBots = this._respawnBots;
    this._respawn = null;
    this._respawnBots = null;
    // Drop any player boats that appeared while ownership was cleared
    // (e.g. a join during the restart window) so each kept client ends with
    // exactly the boats in `due`, not due + orphans.
    this._removeAllPlayerBoats();
    if (due) {
      for (const [key, specs] of due) {
        if (key.parked) {
          if (this.parked.get(key.token) !== key) continue;
          key.boats = [];
          for (const sp of specs) {
            const r = this.core.command({ type: 'spawnBoat', name: sp.name, color: sp.color });
            key.boats.push({ id: r.id, name: r.name, color: sp.color });
            if (key.gains) this.core.command({ type: 'autopilotGains', boatId: r.id, ...key.gains });
          }
          this._markAway(key);
          continue;
        }
        if (!this.clients.has(key)) continue;
        this.owned.set(key, []);
        for (const sp of specs) {
          const r = this._spawn(key, sp);
          if (this._joinChat === key && r && r.id) { const who = this._chatBoat({ id: r.id, name: r.name, color: sp.color }); this._chatSystem(`${who.name} joined (boat ${who.n})`); }
          if (this._joinChat === key && r && r.id) this.telemetry.boat(this, key, 'join', 'spawn');
        }
        if (this._joinChat === key) this._joinChat = null;
        this._sendOwn(key);
      }
    }
    if (dueBots) {
      this.bots = [];
      const chatted = [];
      for (const sp of dueBots) {
        const r = this.core.command({ type: 'spawnBoat', name: sp.name, color: sp.color, bot: true });
        if (r && r.id) {
          const entry = { id: r.id, name: r.name, color: sp.color };
          this.bots.push(entry);
          if (sp.chat) chatted.push(entry);
        }
      }
      if (chatted.length === 1) {
        const who = this._chatBoat(chatted[0]);
        this._chatSystem(`${who.name} joined (boat ${who.n})`);
      } else if (chatted.length > 1) {
        this._chatSystem(`Added ${chatted.length} bots: ${chatted.map((b) => b.name).join(', ')}`);
      }
      this._sendBots();
    }
  }

  // A boat command from this client, aimed at its own boat. Without one:
  // nothing on the server clock; scenario boats in a lockstep room.
  _mapBoat(client, c) {
    const list = this.owned.get(client);
    if (!list || list.length === 0) return this.lockstep ? c : null;
    const own = list[Number.isInteger(c.boat) ? c.boat : 0];
    if (!own) return null;
    const { boat: _b, boatId: _i, ...rest } = c;
    return { ...rest, boatId: own.id };
  }

  _setField(client, m) {
    // on / resync: subscription update only. Next due send is always a keyframe.
    const prev = this.fieldSubs.get(client) || { on: false };
    this.fieldSubs.set(client, {
      on: 'on' in m ? !!m.on : prev.on,
    });
  }

  // One shared vector-field keyframe for every subscriber, or [] if none.
  // Intra-keyframe compression stays in encodeFieldText; no delta path.
  _fieldMessages() {
    if (this.core.map.devMode) return [];
    const clients = [];
    for (const [client, sub] of this.fieldSubs) {
      if (sub.on && this.clients.has(client)) clients.push(client);
    }
    if (!clients.length) return [];
    const t0 = this.now();
    const grids = encodeVectorGrids(this.core.bm);
    const seq = this.fieldStream.seq + 1;
    const e = encodeFieldText(grids, seq, null, 0);
    this.fieldStream.seq = seq;
    this.fieldKeys++;
    const msg = encodeWire(fieldForWire(e.m), { exact: true });
    this.fieldEncodeMs = this.now() - t0;
    this.fieldEncodeMsTotal += this.fieldEncodeMs;
    this.fieldEncodes++;
    return [{ clients, msg }];
  }

  _sendOwn(client) {
    if (!this.clients.has(client)) return;
    this.send(client, { type: 'event', ev: { type: 'ownBoats', boats: this._ownList(client) } });
    this.send(client, { type: 'event', ev: { type: 'bindControls', boats: this._bindings(client) } });
  }

  _dropOwnership() {
    const had = [...this.owned.keys()];
    this.owned.clear();
    for (const c of had) this._sendOwn(c);
  }

  _heldUnion() {
    const seen = new Set();
    const out = [];
    for (const [client, { held }] of this.inputs) {
      for (const c0 of held) {
        if (!c0 || !BOAT_ACTIONS[c0.type]) continue;
        const c = this._mapBoat(client, c0);
        if (!c) continue;
        const k = JSON.stringify(c);
        if (!seen.has(k)) { seen.add(k); out.push(c); }
      }
    }
    return out;
  }

  // The camera and the other toggles are the client's own. omitLadder: the
  // server does not compute state.ladder; remote clients build it from the
  // vector field. show_fields is off so SimCore does not sample a flow grid.
  _view() {
    return { camera_position_x: 0, camera_position_y: 0, show_forces: false, show_fields: false, omitLadder: true };
  }

  // Compute one tick (req as SimCore.tick in lockstep, else built from the
  // inputs). Returns what to broadcast; nothing is sent here.
  _compute(req) {
    const r = req ? { ...req, view: { ...(req.view || {}), show_fields: false, omitLadder: true } } : { dt: 1 / TICK_HZ, held: this._heldUnion(), present: true, view: this._view() };
    this.core.perf = this.perfSubs.size > 0;
    // Cadence: room setting fieldSkip (0 = every tick, N = every N+1).
    // --field-hz 0 still disables field encoding (tests); otherwise fieldHz is ignored.
    const skip = this.core.settings.fieldSkip;
    const every = this.fieldHz > 0 ? Math.max(1, (Number.isFinite(skip) ? Math.round(skip) : 0) + 1) : 0;
    const fieldDue = every && r.dt !== undefined && this.ticks % every === 0;
    const t0 = this.now();
    const frame = this.core.tick(r);
    this.tickMs = this.now() - t0;
    if (r.dt !== undefined) this.ticks++;
    this._respawnDue();
    this._newRaceDue();
    this._voteTick();
    if (this._recorder && this._recorder.due) this._endRace(this._recorder.due);
    frame.fieldReady = false;
    // Per-client extras go to their subscribers only (_publish).
    const flow = null, perf = frame.perf || null;
    delete frame.flow;
    delete frame.perf;
    // Room tick number: increases by one per tick, the same on every client.
    frame.tick = this.ticks;
    // Statics go out as their own message (_publish), not in the frame.
    delete frame.statics;
    const statics = frame.state ? { sv: this.core.staticsVersion, statics: this.core.statics } : null;
    const fields = fieldDue ? this._fieldMessages() : [];
    // Total wall time for this tick: physics (tickMs) + field keyframe encode.
    this.frameMs = this.now() - t0;
    if (r.dt !== undefined) this.frameTimes.push(this.frameMs);
    return { frame, fields, statics, flow, perf };
  }

  // Prefer every client getting every frame, but skip a client whose outbound
  // WebSocket buffer is full (slow reader): further sends would only grow a
  // historical backlog. The next due keyframe arrives once the buffer drains.
  // Field goes first so a client drawing on the frame already has the texture.
  _sendOk(client) {
    return (client.bufferedAmount || 0) <= SEND_BUF_MAX;
  }

  _skipClient(client) {
    this.sendSkips = (this.sendSkips || 0) + 1;
  }

  // Hot-path sender for a client (apps/server/transport.js; ws.tx is set
  // from the connection URL in index.js, default = the old 256 KiB rule).
  _tx(c) {
    if (!c.tx) c.tx = new ClientTx(c, { bufMax: SEND_BUF_MAX });
    c.tx.lockstep = this.lockstep;
    return c.tx;
  }

  _publish({ frame, fields, statics, flow, perf }) {
    // Nobody connected: skip outbound work (encode already skipped with no fieldSubs).
    if (this.clients.size === 0) return;
    if (statics && statics.statics) {
      let msg = null;
      for (const c of this.clients) {
        if (this.staticsSent.get(c) === statics.sv) continue;
        if ((c.bufferedAmount || 0) > SEND_BUF_MAX) { this._skipClient(c); continue; }
        msg = msg || roundJson({ type: 'statics', sv: statics.sv, statics: statics.statics });
        c.send(msg);
        this.staticsSent.set(c, statics.sv);
        this.staticsBytesSent += msg.length;
        this.staticsMessagesSent = (this.staticsMessagesSent || 0) + 1;
      }
    }
    // Binary frame (src/wire-codec.js; same values as roundJson).
    const s = encodeWire({ type: 'frame', frame });
    const fs = s.byteLength;
    const fieldFor = new Map();
    for (const f of fields || []) for (const c of f.clients) fieldFor.set(c, f.msg);
    const flowMsg = null;
    const perfMsg = perf ? encodeWire({ type: 'perf', perf }, { exact: true }) : null;
    let sent = 0;
    for (const c of this.clients) {
      const tx = this._tx(c);
      const legacy = tx.mode() === 'legacy';
      // Flow-controlled clients: a due field that did not fit stays owed and
      // goes on a later tick when the window allows (until a newer one is due
      // or it is older than ~0.5 s), so with field_skip > 0 a slow link still
      // gets fields between the due ticks. Legacy: just skipped, as on main.
      if (fieldFor.has(c)) tx.owedField = null;
      else if (tx.owedField && this.ticks - tx.owedField.tick > 15) tx.owedField = null;
      const field = fieldFor.get(c) || (!legacy && tx.owedField ? tx.owedField.msg : null);
      const sendField = () => {
        if (!field) return;
        // The frame of this tick has priority over its field (ack window).
        if (!tx.ok(field.byteLength, legacy ? 0 : fs, 'field')) {
          this._skipClient(c);
          if (!legacy && fieldFor.has(c)) tx.owedField = { msg: field, tick: this.ticks };
          return;
        }
        tx.send(field, 'field');
        tx.owedField = null;
        this.fieldBytesSent += field.byteLength;
        this.fieldMessagesSent = (this.fieldMessagesSent || 0) + 1;
      };
      // Old order (legacy): field first, so the texture is there with the frame.
      if (legacy) sendField();
      // Flow grid and perf counters: before the frame they belong to.
      if (flowMsg && this.flowSubs.has(c)) { if (tx.ok(flowMsg.byteLength, fs, 'flow')) tx.send(flowMsg, 'flow'); else this._skipClient(c); }
      if (perfMsg && this.perfSubs.has(c)) { if (tx.ok(perfMsg.byteLength, fs, 'perf')) tx.send(perfMsg, 'perf'); else this._skipClient(c); }
      if (tx.ok(fs, 0, 'frame')) { tx.send(s, 'frame'); sent++; this.frameMessagesSent = (this.frameMessagesSent || 0) + 1; } else { this._skipClient(c); tx.stats.skips++; }
      // Other policies: the frame first, the field only if it still fits.
      if (!legacy) sendField();
    }
    this.lastFrameBytes = s.byteLength;
    this.frameBytesSent += s.byteLength * sent;
    this.broadcasts++;
  }

  step(req) {
    const out = this._compute(req);
    this._publish(out);
    return out.frame;
  }

  // Fixed 30 Hz clock. Slot k starts at T_k: the tick is computed then, and
  // its frame is broadcast at the end of the slot (T_k + 1/30 s) if it finished
  // early, so broadcasts never exceed 30 Hz and the sim never runs ahead of
  // real time. A tick slower than its slot is broadcast as soon as it is done,
  // and the next slot starts then (no catch-up burst; that time is dropped).
  _start() {
    const dt = 1000 / TICK_HZ;
    let slot = this.now();
    this._telemPrev = null;
    const runSlot = () => {
      this.timer = null;
      if (!this.core) return;
      const slotStart = slot;
      // Telemetry: how late this slot's timer fired (event-loop delay).
      const startLag = this.telemetry.enabled ? Math.max(0, this.now() - slot) : 0;
      const encodes = this.fieldEncodes;
      const out = this._compute();
      const end = slot + dt;
      const publish = () => {
        this.timer = null;
        if (this.telemetry.enabled) {
          const tp = this.now();
          this._publish(out);
          const tq = this.now();
          this._telemTick(slotStart, tp, tq, this.fieldEncodes !== encodes, startLag);
        } else this._publish(out);
        slot = Math.max(end, this.now());
        this.timer = setTimeout(runSlot, Math.max(0, slot - this.now()));
      };
      const wait = end - this.now();
      if (wait > 0) this.timer = setTimeout(publish, wait);
      else publish();
    };
    this.timer = setTimeout(runSlot, 0);
  }

  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; }

  // Telemetry sample for one slot: compute = physics + field encode (frameMs),
  // publish = encode + send of statics/field/frame to every client, interval =
  // publish end -> publish end (1/30 s unless the room fell behind), startLag =
  // how late this slot's timer fired.
  _telemTick(slotStart, pubStart, pubEnd, fieldEncoded, startLag) {
    // interval = publish end -> publish end (1/30 s unless the room fell
    // behind); startLag = how late this slot's timer fired.
    const prev = this._telemPrev;
    const interval = prev === null ? NaN : pubEnd - prev;
    this._telemPrev = pubEnd;
    this.telemetry.tick(this, this.frameMs, this.tickMs, fieldEncoded, pubEnd - pubStart, interval, startLag,
      this.clients.size, playerBoats(this));
  }
}
