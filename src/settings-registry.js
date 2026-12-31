// Settings registry: every control on the settings panel (#settings), in
// panel order, with
//   id         element id (preferences are never URL keys; see prefUrlKeys)
//   scope      'room': a room-wide setting, sent as a validated room command
//              (apps/server/room.js ROOM_COMMANDS / validateRoomCommand,
//              broadcast to everyone in a server room);
//              'player': this page only, or a per-client subscription
//   panel      'room' (#admin_panel TOML), 'player' (#player_panel)
//              or 'dev' (#dev_panel TOML, src/dev-config.js). Dev is still
//              scope 'player': this page only, saved in this browser, never
//              a room command. Dev entries are control:false (one textarea).
//   control    false: no per-setting DOM (room settings use the TOML box)
//   type       'bool' | 'number' | 'int' | 'enum' | 'text'
//   default    the control's default (applied to the page by
//              settings-panel.js; nothing else in the markup)
//   validation min / max (inclusive), nullable, values (enum)
//   command    room settings: { type, field } of the room command carrying
//              it; required: the command needs this field; key: present
//              whenever the key is (even undefined), else when defined.
//              Player settings
//              may name a per-client command (plot).
//   state      room settings: path of the value in SimCore.settings /
//              roomState().settings (remote mode shows the room's values)
//   subscription  per-client stream it switches: 'flow' | 'field' | 'perf'
//   ui         number inputs: { min, max } spinner hints when they differ
//              from the validation range (null: no attribute); the wind
//              speed max then follows the mode (controls.js setWindCeiling)
//   devModeDisabled  disabled while dev mode is on (no fluid)
//   markDefault  the default option's label says so ("(default, ...)")
//
// No DOM here: the server (room.js) and the sim (host.js) read it too.
// Its only import is sim-modes.js, which imports nothing.

// Simulation resolution modes, their default and wind ceilings: sim-modes.js
// (no imports either). The simRes setting's values and default come from
// there: the panel, every map size (map-size.js), the server's new rooms.
import {
  DEFAULT_BOAT_REFINE_RADIUS,
  DEFAULT_MAX_LEVEL,
  DEFAULT_SIM_RES,
  SIM_RES_MODES,
  windCeilingMps,
} from './sim-modes.js';
export { SIM_RES_MODES, DEFAULT_SIM_RES };
export const DEFAULT_MAP_SIZE = '100x200';
export const MAX_WIND_MPS = 30;
// Autopilot PID defaults. Same numbers as boat.js AUTOPILOT_KP / AUTOPILOT_KI /
// AUTOPILOT_KD: P 2, I 0, D 0 (D was about 29.9 before #200). The registry does
// not import boat.js; test/dev-config.test.mjs checks these stay equal to the
// boat constants.
export const AUTOPILOT_KP_DEFAULT = 2;
export const AUTOPILOT_KI_DEFAULT = 0;
export const AUTOPILOT_KD_DEFAULT = 0;
// Manual helm hard-over. Dev default 50°; boat.js RUDDER_MAX_DEG (60°) stays the
// sim's own value for boats that never got the page's gains. Ranges match
// boat.js RUDDER_MAX_DEG_MIN / RUDDER_MAX_DEG_MAX.
export const RUDDER_MAX_DEG_DEFAULT = 50;
export const RUDDER_MAX_DEG_LIMITS = Object.freeze({ min: 10, max: 90 });
// Rudder blade load limit, newtons; 0 is no limit. Dev default 150 N; boat.js
// RUDDER_MAX_FORCE_N (200) stays the sim's own value. Ranges match boat.js
// _MIN / _MAX (test/rudder-force-limit.test.mjs checks).
export const RUDDER_MAX_FORCE_N_DEFAULT = 150;
export const RUDDER_MAX_FORCE_N_LIMITS = Object.freeze({ min: 0, max: 5000 });
// Autopilot holdoff, milliseconds of sim time after Left / Right is
// released before the heading-hold autopilot engages; 0 = on the release
// tick, negative (-1) = never (plain manual helm). Dev default 750 ms; boat.js
// AUTOPILOT_HOLDOFF_MS (500) stays the sim's own value. Ranges match boat.js
// _MIN / _MAX (test/autopilot-holdoff.test.mjs checks).
export const AUTOPILOT_HOLDOFF_MS_DEFAULT = 750;
export const AUTOPILOT_HOLDOFF_MS_LIMITS = Object.freeze({ min: -1, max: 10000 });
// Layline half-angle corrections (degrees) for drawn laylines only.
// Added to BEST_VMG_UPWIND_DEG (50) / (180 − BEST_VMG_DOWNWIND_DEG) (20).
// Does not touch Rule 13's CLOSE_HAULED_TWA_DEG (40) in rules.js.
export const LAYLINE_UPWIND_CORR_DEG_DEFAULT = 5;
export const LAYLINE_DOWNWIND_CORR_DEG_DEFAULT = 0;
export const LAYLINE_CORR_DEG_LIMITS = Object.freeze({ min: -30, max: 30 });

export const SETTINGS = [
  // Player panel. Trails, ghost and the autopilot holdoff live in the Dev TOML.
  // Name field lives in the instrument Player menu (host:player_menu), not the Preferences drawer.
  { id: 'boat_name', scope: 'player', panel: 'player', type: 'text', default: '', host: 'player_menu' },
  { id: 'show_row_outline', scope: 'player', panel: 'player', type: 'bool', default: false },
  { id: 'show_row_lines', scope: 'player', panel: 'player', type: 'bool', default: true },
  { id: 'show_boat_names', scope: 'player', panel: 'player', type: 'bool', default: true },
  // Mark wind overlay: the wind measured at each mark (speed, direction, arrow).
  { id: 'show_mark_wind', scope: 'player', panel: 'player', type: 'bool', default: false },
  // Computer-player debug overlay (scene-build.js botAimGuides): aim point, planned paths, meeting circles and danger zones.
  { id: 'bot_aim_point', scope: 'player', panel: 'player', type: 'bool', default: false },
  { id: 'camera_follow', scope: 'player', panel: 'player', type: 'bool', default: false },
  { id: 'field_plane', scope: 'player', panel: 'player', type: 'bool', default: true, subscription: 'field' },
  // Default off; touch-controls.js turns it on for phones and touch screens.
  { id: 'touch', scope: 'player', panel: 'player', type: 'bool', default: false },
  // Default off: PlayStation pads drive the boats chosen in Input mapping (gamepad.js, input-map.js).
  { id: 'gamepad', scope: 'player', panel: 'player', type: 'bool', default: false },
  { id: 'vibrate', scope: 'player', panel: 'player', type: 'bool', default: true },
  // Round autopilot drag button over the race view (autopilot-handle.js). Opt-in.
  { id: 'autopilot_drag', scope: 'player', panel: 'player', type: 'bool', default: false },
  // Start sounds volumes (start-audio.js): 0–100%, default 100% is the current
  // tick / start-tone level and SpeechSynthesisUtterance.volume = 1. Saved in
  // fields.playerPrefs; never URL state. iOS may ignore the voice volume.
  { id: 'voice_volume', scope: 'player', panel: 'player', type: 'int', default: 100, min: 0, max: 100 },
  { id: 'tick_volume', scope: 'player', panel: 'player', type: 'int', default: 100, min: 0, max: 100 },
  // touch_layout (Classic / Overlay) removed: Overlay is the only touch layout.
  // Dev tab: still this page only (scope player), one TOML document
  // (src/dev-config.js). control:false = no per-setting DOM. Saved only in
  // this browser (fields.devConfig), never in the URL.
  { id: 'show_field', scope: 'player', panel: 'dev', control: false, type: 'bool', default: true, subscription: 'flow' },
  { id: 'ladder', scope: 'player', panel: 'dev', control: false, type: 'bool', default: true },
  // Course mark, gate, start and finish line name labels (scene-build.js).
  { id: 'mark_names', scope: 'player', panel: 'dev', control: false, type: 'bool', default: false },
  // Pale cyan 1σ ellipse around each live gust column (gusts.js). Off by default.
  { id: 'gust_outlines', scope: 'player', panel: 'dev', control: false, type: 'bool', default: false },
  // Drawn-layline half-angle corrections (degrees). Client draw only; Rule 13 untouched.
  { id: 'laylineUpwindCorr', scope: 'player', panel: 'dev', control: false, type: 'number', default: LAYLINE_UPWIND_CORR_DEG_DEFAULT, min: LAYLINE_CORR_DEG_LIMITS.min, max: LAYLINE_CORR_DEG_LIMITS.max },
  { id: 'laylineDownwindCorr', scope: 'player', panel: 'dev', control: false, type: 'number', default: LAYLINE_DOWNWIND_CORR_DEG_DEFAULT, min: LAYLINE_CORR_DEG_LIMITS.min, max: LAYLINE_CORR_DEG_LIMITS.max },
  { id: 'tracers', scope: 'player', panel: 'dev', control: false, type: 'number', default: 250, nullable: true, min: 10, max: 20000 },
  { id: 'tracerLife', scope: 'player', panel: 'dev', control: false, type: 'number', default: 8, min: 0.5, max: 30 },
  { id: 'tracerTail', scope: 'player', panel: 'dev', control: false, type: 'number', default: 3, min: 0, max: 10 },
  { id: 'show_forces', scope: 'player', panel: 'dev', control: false, type: 'bool', default: false },
  { id: 'show_refinement', scope: 'player', panel: 'dev', control: false, type: 'bool', default: false },
  { id: 'perf', scope: 'player', panel: 'dev', control: false, type: 'bool', default: false, subscription: 'perf' },
  // The plot shapes only this page's field messages ('plot' is a per-client
  // command, never a room command). The URL holds the option text.
  { id: 'plotSelect', scope: 'player', panel: 'dev', control: false, type: 'enum', default: 'Plot speed', values: ['Plot density', 'Plot x velocity', 'Plot y velocity', 'Plot speed', 'Plot curl'], command: { type: 'plot', field: 'plotType' }, devModeDisabled: true },
  { id: 'contrastSlider', scope: 'player', panel: 'dev', control: false, type: 'number', default: 0, min: -10, max: 10, command: { type: 'plot', field: 'contrastExp' }, devModeDisabled: true },
  { id: 'boat_trails', scope: 'player', panel: 'dev', control: false, type: 'bool', default: true },
  { id: 'trailInterval', scope: 'player', panel: 'dev', control: false, type: 'number', default: 1, min: 0.1, max: 30 },
  { id: 'trailDuration', scope: 'player', panel: 'dev', control: false, type: 'number', default: 60, min: 1, max: 1200 },
  { id: 'trailSize', scope: 'player', panel: 'dev', control: false, type: 'number', default: 0.4, min: 0.05, max: 5 },
  { id: 'ghost', scope: 'player', panel: 'dev', control: false, type: 'bool', default: false },
  { id: 'ghostAhead', scope: 'player', panel: 'dev', control: false, type: 'number', default: 2, min: 0, max: 30 },
  // Autopilot holdoff (ms): heading hold engages this long after Left / Right is released. Sent with the PID (autopilotGains).
  { id: 'autopilot_holdoff_ms', scope: 'player', panel: 'dev', control: false, type: 'number', default: AUTOPILOT_HOLDOFF_MS_DEFAULT, min: AUTOPILOT_HOLDOFF_MS_LIMITS.min, max: AUTOPILOT_HOLDOFF_MS_LIMITS.max },
  // Autopilot PID. Defaults P 2, I 0, D 0 (P only since #200).
  { id: 'autopilotKp', scope: 'player', panel: 'dev', control: false, type: 'number', default: AUTOPILOT_KP_DEFAULT, min: 0, max: 20 },
  { id: 'autopilotKi', scope: 'player', panel: 'dev', control: false, type: 'number', default: AUTOPILOT_KI_DEFAULT, min: 0, max: 2 },
  { id: 'autopilotKd', scope: 'player', panel: 'dev', control: false, type: 'number', default: AUTOPILOT_KD_DEFAULT, min: 0, max: 200 },
  // Manual helm hard-over, degrees each side. Sent with the PID (autopilotGains).
  { id: 'rudderMax', scope: 'player', panel: 'dev', control: false, type: 'number', default: RUDDER_MAX_DEG_DEFAULT, min: RUDDER_MAX_DEG_LIMITS.min, max: RUDDER_MAX_DEG_LIMITS.max },
  // Rudder blade load limit, newtons (0 = none). Sent with the PID (autopilotGains).
  { id: 'rudderMaxForce', scope: 'player', panel: 'dev', control: false, type: 'number', default: RUDDER_MAX_FORCE_N_DEFAULT, min: RUDDER_MAX_FORCE_N_LIMITS.min, max: RUDDER_MAX_FORCE_N_LIMITS.max },

  // Room settings: still validated / applied as room commands, but the
  // Room settings panel is a single TOML textarea (src/room-config.js).
  // control:false = no per-setting DOM. None of them is written to the URL.
  // The scenario's existence and fit depend on the room: checks.scenario.
  { id: 'scenario_selector', scope: 'room', panel: 'room', control: false, type: 'int', default: 0, min: 0, coerce: true, check: 'scenario', ui: { min: 0, max: 26 },
    command: { type: 'restart', field: 'scenario', required: true }, invalid: (v) => 'no scenario ' + v },
  { id: 'windAngle', scope: 'room', panel: 'room', control: false, type: 'number', default: 90, ui: { min: 0, max: 360 },
    command: { type: 'wind', field: 'angle' }, state: 'wind.angle', normalize: (v) => ((v % 360) + 360) % 360, invalid: () => 'bad wind angle' },
  { id: 'windSpeed', scope: 'room', panel: 'room', control: false, type: 'number', default: 4.5, min: 0, max: MAX_WIND_MPS, ui: { min: 0, max: windCeilingMps(DEFAULT_SIM_RES) },
    command: { type: 'wind', field: 'speed' }, state: 'wind.speed', invalid: () => 'wind speed must be 0..' + MAX_WIND_MPS + ' m/s' },
  { id: 'devmode', scope: 'room', panel: 'room', control: false, type: 'bool', default: false, command: { type: 'devMode', field: 'on', required: true }, state: 'devMode' },
  { id: 'amr', scope: 'room', panel: 'room', control: false, type: 'bool', default: true, command: { type: 'options', field: 'amr', key: true }, state: 'amr', devModeDisabled: true },
  { id: 'barrier', scope: 'room', panel: 'room', control: false, type: 'bool', default: false, command: { type: 'barrier', field: 'on', required: true }, state: 'barrier', devModeDisabled: true },
  { id: 'boat_energy', scope: 'room', panel: 'room', control: false, type: 'bool', default: true, command: { type: 'options', field: 'boatEnergy', key: true }, state: 'boatEnergy', devModeDisabled: true },
  { id: 'simRes', scope: 'room', panel: 'room', control: false, type: 'enum', default: DEFAULT_SIM_RES, values: Object.keys(SIM_RES_MODES), markDefault: true,
    command: { type: 'simRes', field: 'mode', required: true }, state: 'simRes', invalid: (v) => 'unknown simRes ' + v },
  { id: 'amrMode', scope: 'room', panel: 'room', control: false, type: 'enum', default: 'auto', values: ['auto', 'fixed'],
    command: { type: 'amrMode', field: 'mode', required: true }, state: 'amrMode', invalid: () => 'amrMode must be auto or fixed' },
  { id: 'sailWakeGain', scope: 'room', panel: 'room', control: false, type: 'number', default: 16, min: 0, max: 64,
    command: { type: 'sailWake', field: 'gain', required: true }, state: 'sailWakeGain', invalid: () => 'sailWake gain must be 0..64', devModeDisabled: true },
  { id: 'maxLevel', scope: 'room', panel: 'room', control: false, type: 'int', default: DEFAULT_MAX_LEVEL, nullable: true, min: 1, max: 5,
    command: { type: 'refine', field: 'maxLevel' }, state: 'refine.maxLevel', invalid: () => 'maxLevel must be 1..5 or null', devModeDisabled: true },
  { id: 'boatRefineRadius', scope: 'room', panel: 'room', control: false, type: 'number', default: DEFAULT_BOAT_REFINE_RADIUS, nullable: true, min: 0.5, max: 16,
    command: { type: 'refine', field: 'boatRefineRadius' }, state: 'refine.boatRefineRadius', invalid: () => 'boatRefineRadius must be 0.5..16 m or null', devModeDisabled: true },
  // Set when the room is created (the creator's init options); no command.
  { id: 'map_size', scope: 'room', panel: 'room', control: false, type: 'enum', default: DEFAULT_MAP_SIZE },
  // Default off: TOML budget_target = -1 means unlimited (tune false).
  { id: 'cellBudgetTune', scope: 'room', panel: 'room', control: false, type: 'bool', default: false, command: { type: 'cellBudget', field: 'tune', required: true }, state: 'cellBudget.tune' },
  { id: 'cellBudget', scope: 'room', panel: 'room', control: false, type: 'number', default: null, nullable: true, min: 1000, max: 1e8, ui: { min: 1000, max: null },
    command: { type: 'cellBudget', field: 'target' }, state: 'cellBudget.target', invalid: () => 'cellBudget target must be 1000..1e8 or null' },
  { id: 'fieldSkip', scope: 'room', panel: 'room', control: false, type: 'int', default: 0, min: 0, max: 29, coerce: true,
    command: { type: 'fieldSkip', field: 'n', required: true }, state: 'fieldSkip', invalid: () => 'fieldSkip must be 0..29',
    remoteOnly: true },
  // Gust rate spawner (room-config.js TOML). Applied via atomic `config` → `gusts`
  // command; not individual panel controls. See gusts.js / ROOM_CONFIG_DEFAULTS.
  { id: 'gusts', scope: 'room', panel: 'room', control: false, type: 'bool', default: false, state: 'gusts.enabled' },
  { id: 'gust_rate_per_min', scope: 'room', panel: 'room', control: false, type: 'number', default: 0, min: 0, max: 120, state: 'gusts.ratePerMin' },
  { id: 'gust_force_gain', scope: 'room', panel: 'room', control: false, type: 'number', default: 0.003, min: 0, max: 1, state: 'gusts.forceGain' },
  { id: 'gust_along_sigma_m', scope: 'room', panel: 'room', control: false, type: 'number', default: 2.5, min: 0, max: 100, state: 'gusts.alongSigmaM' },
  { id: 'gust_cross_sigma_m', scope: 'room', panel: 'room', control: false, type: 'number', default: 12.5, min: 0, max: 200, state: 'gusts.crossSigmaM' },
  { id: 'gust_life_s', scope: 'room', panel: 'room', control: false, type: 'number', default: 10, min: 0, max: 120, state: 'gusts.lifeS' },
  { id: 'gust_dir_deg', scope: 'room', panel: 'room', control: false, type: 'number', default: 0, state: 'gusts.dirDeg' },
  { id: 'gust_ramp_s', scope: 'room', panel: 'room', control: false, type: 'number', default: 1.5, min: 0, max: 60, state: 'gusts.rampS' },
];

export const SETTING_BY_ID = new Map(SETTINGS.map((s) => [s.id, s]));
export const ROOM_SETTINGS = SETTINGS.filter((s) => s.scope === 'room');
export const PLAYER_SETTINGS = SETTINGS.filter((s) => s.scope === 'player');

export function setting(id) {
  const s = SETTING_BY_ID.get(id);
  if (!s) throw new Error('unknown setting ' + id);
  return s;
}
export function settingDefault(id) { return setting(id).default; }

// Room command types and the settings each carries, in panel order.
export const ROOM_COMMAND_FIELDS = new Map();
for (const s of ROOM_SETTINGS) {
  if (!s.command) continue;
  if (!ROOM_COMMAND_FIELDS.has(s.command.type)) ROOM_COMMAND_FIELDS.set(s.command.type, []);
  ROOM_COMMAND_FIELDS.get(s.command.type).push(s);
}
export const ROOM_COMMANDS = new Set(ROOM_COMMAND_FIELDS.keys());
// Atomic TOML apply (src/room-config.js); validated in apps/server/room.js /
// SimCore, not as per-field registry entries.
ROOM_COMMANDS.add('config');
// Compound gust spawner (room-config.js); validated in apps/server/room.js /
// SimCore via the config path, also accepted as a standalone room command.
ROOM_COMMANDS.add('gusts');
export function isRoomCommand(type) { return ROOM_COMMANDS.has(type); }

// One value against its setting: { v } (normalised) or { error }.
export function validateSettingValue(s, raw) {
  const field = s.command ? s.command.field : s.id;
  const bad = () => ({ error: s.invalid ? s.invalid(raw) : (s.command && s.command.required ? s.command.type + ' needs ' + field + ': true | false' : field + ' must be true | false') });
  if (s.nullable && (raw === null || raw === undefined)) return { v: null };
  switch (s.type) {
    case 'bool':
      return typeof raw === 'boolean' ? { v: raw } : bad();
    case 'int': case 'number': {
      const v = s.coerce ? Number(raw) : raw;
      if (s.type === 'int' ? !Number.isInteger(v) : !Number.isFinite(v)) return bad();
      if ((s.min !== undefined && v < s.min) || (s.max !== undefined && v > s.max)) return bad();
      return { v: s.normalize ? s.normalize(v) : v };
    }
    case 'enum':
      return s.values && s.values.some((x) => x === raw || (typeof raw === 'number' && x === String(raw))) ? { v: raw } : bad();
    case 'text':
      return typeof raw === 'string' ? { v: raw } : bad();
    default:
      return bad();
  }
}

// A room command checked against the registry: { c } (normalised) or
// { error }. checks: room-dependent checks by name (check: 'scenario'),
// each (value) → error string or null.
export function validateRoomSettingCommand(c, checks = {}) {
  const fields = c && ROOM_COMMAND_FIELDS.get(c.type);
  if (!fields) return { error: 'unknown command ' + (c && c.type) };
  const out = { type: c.type };
  for (const s of fields) {
    const f = s.command.field;
    const present = s.command.key || s.nullable ? f in c : c[f] !== undefined;
    if (!present) {
      if (s.command.required) {
        const r = validateSettingValue(s, c[f]);
        if (r.error) return r;
      }
      if (s.nullable) out[f] = null;
      continue;
    }
    const r = validateSettingValue(s, c[f]);
    if (r.error) return r;
    if (s.check && checks[s.check]) {
      const e = checks[s.check](r.v, c[f]);
      if (e) return { error: e };
    }
    out[f] = r.v;
  }
  // Commands whose fields are all optional need at least one of them.
  if (!fields.some((s) => s.command.required)) {
    const given = fields.filter((s) => (s.nullable ? s.command.field in c : out[s.command.field] !== undefined));
    if (!given.length) return { error: c.type + ' needs ' + fields.map((s) => s.command.field).join(' or ') };
  }
  return { c: out };
}

// The room command for edited settings: values { id: value } of settings
// sharing one command (e.g. cellBudgetTune + cellBudget).
export function roomCommandFor(values) {
  let out = null;
  for (const [id, v] of Object.entries(values)) {
    const s = setting(id);
    if (s.scope !== 'room' || !s.command) throw new Error(id + ' is not sent as a room command');
    if (out && out.type !== s.command.type) throw new Error('settings of different commands: ' + Object.keys(values).join(', '));
    out = out || { type: s.command.type };
    out[s.command.field] = v;
  }
  return out;
}

// A room setting's value in SimCore.settings (roomState().settings).
export function roomStateValue(s, settings) {
  if (!s.state || !settings) return undefined;
  let v = settings;
  for (const k of s.state.split('.')) { if (v === null || v === undefined) return undefined; v = v[k]; }
  return v;
}

// Query keys that once carried a preference (every player setting, plus the
// old ?sticky_autopilot link). Preferences live only in localStorage; these
// keys are ignored and stripped from old links (player-prefs.js).
export const LEGACY_PREF_URL_KEYS = ['sticky_autopilot', 'show_rule_labels'];
export function prefUrlKeys() {
  return [...SETTINGS.filter((s) => s.scope === 'player').map((s) => s.id), ...LEGACY_PREF_URL_KEYS];
}

// Per-client streams and the player setting that switches each.
export const SUBSCRIPTION_IDS = Object.fromEntries(SETTINGS.filter((s) => s.subscription).map((s) => [s.subscription, s.id]));

export const DEV_MODE_DISABLED = SETTINGS.filter((s) => s.devModeDisabled).map((s) => s.id);

// Display / visual settings kept in the Preferences drawer during a replay
// (/play/?replay=). Decided from what the setting does (view, camera, field,
// tracers, trails, overlays, instrument layout), not only from which tab it
// lives on. Controls, room settings, autopilot and other sim inputs are hidden.
export const REPLAY_DISPLAY_SETTING_IDS = new Set([
  'show_row_outline',
  'show_row_lines',
  'show_boat_names',
  'show_mark_wind',
  'bot_aim_point',
  'mark_names',
  'gust_outlines',
  'camera_follow',
  'field_plane',
  'show_field',
  'ladder',
  'laylineUpwindCorr',
  'laylineDownwindCorr',
  'tracers',
  'tracerLife',
  'tracerTail',
  'show_forces',
  'show_refinement',
  'plotSelect',
  'contrastSlider',
  'boat_trails',
  'trailInterval',
  'trailDuration',
  'trailSize',
  'ghost',
  'ghostAhead',
]);

export function isReplayDisplaySetting(s) {
  const id = typeof s === 'string' ? s : s && s.id;
  return REPLAY_DISPLAY_SETTING_IDS.has(id);
}
