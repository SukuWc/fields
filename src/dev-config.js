// Dev preferences as one TOML document (the Dev tab). Same rules as the
// room document (src/room-config.js): parse the whole text, reject unknown
// keys, wrong types and out-of-range values, and only then is there a
// config to apply. A missing key is the default (the editor always shows
// every key). Nothing is applied until the whole document validates.
//
// Scope. Every key is this page only (settings-registry panel 'dev').
// Visual keys (flow tracers, forces, refinement border, perf overlay, plot,
// contrast, boat trails, ghost boat) change this client; the
// autopilot holdoff rides on the boat command below. They are not room commands and do not change another client's view.
//
// Autopilot PID (autopilot_kp / autopilot_ki / autopilot_kd). The sim owns
// the gains on each boat (boat.js). Defaults are AUTOPILOT_KP (2), integral
// 0 and AUTOPILOT_KD (0; it was ~29.9 before #200), so an untouched
// document steers with the boat defaults.
// Apply sends { type: 'autopilotGains', kp, ki, kd } with no boat index.
//   local / worker: the page owns the sim, so the gains become the sim
//     default and are written onto every current boat by boat id (spawn id
//     or scenario uid, never an array index). Boats created later (scenario
//     restart, spawn) get the same gains.
//   remote: the server writes them only onto boats that client owns, looked
//     up by those boats' ids. Another player's boat is left alone. A
//     spectator has no boat: the gains are remembered on that client and
//     applied when they spawn, and this page's visuals still apply. The
//     server rejects an out-of-range command without writing any boat.
// One document has one P, I and D. It cannot give two of your boats
// different gains.
//
// Max rudder (rudder_max_deg, default 50°, 10..90). The manual helm's
// hard-over each side, Boat.rudder_angle_max. It rides on the same
// autopilotGains command as optional `rudderMax`, so it reaches the same
// boats by the same rules as the PID above (local/worker: every boat and
// later ones; remote: this client's boats, remembered for spawns and
// reconnects). The autopilot saturates at this limit too; the
// penalty-turn limit (50°) stays, capped at this one. A command without rudderMax leaves each
// boat's limit alone.
//
// Rudder force limit (rudder_max_force_n, newtons, default 150, 0..5000; 0
// is no limit). Each step, if the blade load (lift and drag together, NACA
// 0012 model) at the commanded angle (helm, autopilot or penalty turn) is
// over it, the blade takes the nearest angle within ±rudder_max_deg whose
// load is within it: less or more rudder, either side (src/rudder-limit.js).
// It rides on autopilotGains as optional `rudderMaxForce`, by the same rules
// as rudderMax; a command without it leaves each boat's limit alone.
//
// Autopilot holdoff (autopilot_holdoff_ms, default 750,
// -1..10000). After Left / Right is released, the boat waits this many
// milliseconds of sim time (no helm meanwhile) and then engages the
// heading-hold autopilot on the heading she has then. 0 engages on the
// release tick; a negative value (-1) never engages (plain manual helm, the
// old sticky_autopilot = false). Up / Down and tack never disengage the
// autopilot, so it does not apply to them. It rides on autopilotGains as
// optional `autopilotHoldoffMs`, per boat, by the same rules as rudderMax.
// Replaces sticky_autopilot (true / false): a saved or legacy false becomes
// -1, true the default.
//
// Instrument panel layout (readout_tiles / readout_columns / chart_strips /
// chart_columns). This page only, like the visuals. readout_tiles lists the
// Readout tab's tiles in order (READOUT_TILES keys), chart_strips the Chart
// tab's strips in order (CHART_STRIPS keys); an id left out is not shown.
// An unknown or repeated id is dropped with a warning (the document still
// validates). *_columns: 0 = the breakpoint's own grid (default), N = N
// columns on desktop and tablet; phones keep their two-row block. Defaults
// are every tile / strip in today's order and 0, so an untouched document
// draws the panel as before. Applied by instrument-panel.js setLayout; not
// in the URL (no registry setting), saved with the rest of the document.
//
// Persistence. Applied config is localStorage 'fields.devConfig'. Older
// saves (fields.playerPrefs keys for these settings, and
// fields.stickyAutopilot) are copied in once and then removed. A query
// key (?show_field, ?boat_trails, ?autopilot_holdoff_ms, ?autopilotKp, …;
// the old ?sticky_autopilot=0 / 1 maps to -1 / the default)
// still wins over the saved value for that load. Invalid TOML is not
// written and does not change the applied config.
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import {
  AUTOPILOT_KD_DEFAULT,
  AUTOPILOT_KI_DEFAULT,
  AUTOPILOT_KP_DEFAULT,
  RUDDER_MAX_DEG_DEFAULT,
  RUDDER_MAX_FORCE_N_DEFAULT,
  AUTOPILOT_HOLDOFF_MS_DEFAULT,
  setting,
} from './settings-registry.js';
import { isReplayDisplaySetting } from './settings-registry.js';
import { READOUT_TILES } from './instrument-readout.js';
import { CHART_STRIPS } from './instrument-chart.js';

// Registry id → TOML key. Order is the document order. Every dev-panel
// setting is here (test checks the inventory).
export const DEV_TOML_FIELDS = [
  { key: 'flow_tracers', id: 'show_field' },
  { key: 'ladder_lines', id: 'ladder' },
  { key: 'mark_names', id: 'mark_names' },
  { key: 'gust_outlines', id: 'gust_outlines' },
  { key: 'layline_upwind_corr_deg', id: 'laylineUpwindCorr' },
  { key: 'layline_downwind_corr_deg', id: 'laylineDownwindCorr' },
  { key: 'tracer_count', id: 'tracers', zeroMeansAuto: true },
  { key: 'tracer_life_s', id: 'tracerLife' },
  { key: 'tracer_tail_s', id: 'tracerTail' },
  // ribbon styling keys (TRACER_STYLE_FIELDS) follow here
  { key: 'show_forces', id: 'show_forces' },
  { key: 'show_refinement', id: 'show_refinement' },
  { key: 'perf_overlay', id: 'perf' },
  { key: 'plot', id: 'plotSelect', plot: true },
  { key: 'contrast', id: 'contrastSlider' },
  { key: 'boat_trails', id: 'boat_trails' },
  { key: 'trail_interval_s', id: 'trailInterval' },
  { key: 'trail_duration_s', id: 'trailDuration' },
  { key: 'trail_size_m', id: 'trailSize' },
  { key: 'ghost_boat', id: 'ghost' },
  { key: 'ghost_ahead_s', id: 'ghostAhead' },
  { key: 'autopilot_holdoff_ms', id: 'autopilot_holdoff_ms' },
  { key: 'autopilot_kp', id: 'autopilotKp' },
  { key: 'autopilot_ki', id: 'autopilotKi' },
  { key: 'autopilot_kd', id: 'autopilotKd' },
  { key: 'rudder_max_deg', id: 'rudderMax' },
  { key: 'rudder_max_force_n', id: 'rudderMaxForce' },
];

// Instrument panel layout keys (no registry setting, not in the URL). They
// follow the registry fields in the document.
export const READOUT_TILE_IDS = Object.freeze(READOUT_TILES.map((t) => t.key));
export const CHART_STRIP_IDS = Object.freeze(CHART_STRIPS.map((s) => s.key));
export const PANEL_LAYOUT_FIELDS = [
  { key: 'readout_tiles', ids: READOUT_TILE_IDS },
  { key: 'readout_columns', max: READOUT_TILE_IDS.length },
  { key: 'chart_strips', ids: CHART_STRIP_IDS },
  { key: 'chart_columns', max: CHART_STRIP_IDS.length },
];

// Wind speed plot colours (no registry setting, not in the URL). This page
// only, applied on Apply through the 'plot' command. Colours are on-screen
// sRGB hex strings; boltzmann.js converts them to the stored linear bytes
// the field texture holds.
//   wind_palette        list of "#RRGGBB" stops spaced evenly from the
//                       weakest wind (first) to the strongest (last), or
//                       stops with positions: { at = 0..1, color = "#RRGGBB" }
//   wind_palette_blend  "screen": blend the on-screen colours (default blue
//                       ramp); "linear": blend the stored bytes, as the jet
//                       colormap did before the blue default
//   wind_speed_scale    palette position = position x scale + offset, clamped
//   wind_speed_offset   to 0..1. scale < 1 or offset < 0 lightens the typical
//                       water; scale > 1 or offset > 0 darkens it.
// A bad value falls back to that key's default with a warning.
export const WIND_PALETTE_FIELDS = [
  { key: 'wind_palette' },
  { key: 'wind_palette_blend' },
  { key: 'wind_speed_scale' },
  { key: 'wind_speed_offset' },
];
export const WIND_PALETTE_DEFAULT = Object.freeze(['#FFFFFF', '#1E3A78', '#000000']);
export const WIND_SCALE_DEFAULT = 2;
export const WIND_OFFSET_DEFAULT = -0.1;
// The previous default (#281: grayish light blue to dark blue, scale 1,
// offset 0). A saved document that still has exactly these values never
// changed the wind colours, so it moves to the new defaults.
export const WIND_PREVIOUS_DEFAULTS = Object.freeze({ wind_palette: ['#B8C7D6', '#1E3A78'], wind_palette_blend: 'screen', wind_speed_scale: 1, wind_speed_offset: 0 });
export const WIND_BLENDS = ['screen', 'linear'];
export const WIND_SCALE_RANGE = [0.05, 20];
export const WIND_OFFSET_RANGE = [-1, 1];

// Flow tracer ribbon styling (no registry setting, not in the URL). This page
// only, applied live on Apply through setTracerParams → renderer uniforms /
// writeRibbons options. Widths are CSS pixels.
//   tracer_width_px          bright core width at the head
//   tracer_aa_px             anti-aliasing feather per side outside the core
//   tracer_halo_px           soft dark halo per side beyond the feather
//   tracer_tail_taper        core width at the tail end, fraction of the head
//   tracer_opacity           overall opacity multiplier
//   tracer_min_opacity       head opacity of tracers in the slowest flow
//   tracer_max_opacity       head opacity of tracers in the fastest flow
//   tracer_nofield_min_opacity / tracer_nofield_max_opacity: the same when the
//                            wind field is hidden (or in dev mode)
//   tracer_halo_opacity      dark halo opacity over the wind field (0 hidden field)
//   tracer_halo_color        dark halo colour
//   tracer_tail_fade         exponent of the head → tail alpha fade
//   tracer_speed_fade        exponent of the slow → fast opacity ramp
//   tracer_life_fade         fraction of a tracer's life spent fading in / out
//   tracer_slow_color / tracer_fast_color  colour in slow / fast flow over the field
//   tracer_nofield_slow_color / tracer_nofield_fast_color  the same, field hidden
// Like the wind colours, a bad value falls back to that key's default with a warning.
export const TRACER_STYLE_FIELDS = [
  { key: 'tracer_width_px', def: 2, min: 0.5, max: 12, effect: 'tracerWidthPx' },
  { key: 'tracer_aa_px', def: 1.1, min: 0, max: 6, effect: 'tracerAaPx' },
  { key: 'tracer_halo_px', def: 0.6, min: 0, max: 6, effect: 'tracerHaloPx' },
  { key: 'tracer_tail_taper', def: 0.6, min: 0, max: 1, effect: 'tracerTailTaper' },
  { key: 'tracer_opacity', def: 0.5, min: 0, max: 2, effect: 'tracerOpacity' },
  { key: 'tracer_min_opacity', def: 0.32, min: 0, max: 1, effect: 'tracerMinOpacity' },
  { key: 'tracer_max_opacity', def: 0.9, min: 0, max: 1, effect: 'tracerMaxOpacity' },
  { key: 'tracer_nofield_min_opacity', def: 0.4, min: 0, max: 1, effect: 'tracerNofieldMinOpacity' },
  { key: 'tracer_nofield_max_opacity', def: 0.95, min: 0, max: 1, effect: 'tracerNofieldMaxOpacity' },
  { key: 'tracer_halo_opacity', def: 0.35, min: 0, max: 1, effect: 'tracerHaloOpacity' },
  { key: 'tracer_halo_color', def: '#08122E', exact: [0.03, 0.07, 0.18], color: true, effect: 'tracerHaloColor' },
  { key: 'tracer_tail_fade', def: 0.85, min: 0, max: 5, effect: 'tracerTailFade' },
  { key: 'tracer_speed_fade', def: 0.75, min: 0, max: 5, effect: 'tracerSpeedFade' },
  { key: 'tracer_life_fade', def: 0.25, min: 0, max: 0.5, effect: 'tracerLifeFade' },
  { key: 'tracer_slow_color', def: '#B3DBFF', exact: [0.70, 0.86, 1.0], color: true, effect: 'tracerSlowColor' },
  { key: 'tracer_fast_color', def: '#F7FCFF', exact: [0.97, 0.99, 1.0], color: true, effect: 'tracerFastColor' },
  { key: 'tracer_nofield_slow_color', def: '#59ADFF', exact: [0.35, 0.68, 1.0], color: true, effect: 'tracerNofieldSlowColor' },
  { key: 'tracer_nofield_fast_color', def: '#FAFCFF', exact: [0.98, 0.99, 1.0], color: true, effect: 'tracerNofieldFastColor' },
];
const TRACER_STYLE_KEYS = TRACER_STYLE_FIELDS.map((f) => f.key);

const withTracerStyle = (keys) => { const i = keys.indexOf('tracer_tail_s') + 1; return keys.slice(0, i).concat(TRACER_STYLE_KEYS, keys.slice(i)); };
export const DEV_CONFIG_KEYS = withTracerStyle(DEV_TOML_FIELDS.map((f) => f.key).concat(PANEL_LAYOUT_FIELDS.map((f) => f.key), WIND_PALETTE_FIELDS.map((f) => f.key)));
export const DEV_DISPLAY_KEYS = withTracerStyle(DEV_TOML_FIELDS.filter((f) => isReplayDisplaySetting(f.id)).map((f) => f.key)).concat(PANEL_LAYOUT_FIELDS.map((f) => f.key), WIND_PALETTE_FIELDS.map((f) => f.key));
const KNOWN_KEYS = new Set(DEV_CONFIG_KEYS);
const FIELD_BY_ID = new Map(DEV_TOML_FIELDS.map((f) => [f.id, f]));

// Plot tokens in the TOML, in #plotSelect index order. The URL keeps the
// old option text ("Plot speed") so existing links still work.
export const PLOT_TOKENS = ['density', 'x_velocity', 'y_velocity', 'speed', 'curl'];
export const PLOT_LABELS = ['Plot density', 'Plot x velocity', 'Plot y velocity', 'Plot speed', 'Plot curl'];

const HEADER = [
  '# This page only. Apply sends the autopilot gains to boats this page may control.',
  '# tracer_count (default 250, a fixed count on all devices): 0 is automatic. tracer_life_s (default 8) / tracer_tail_s (default 3): seconds. Default gains are P 2, I 0, D 0 (P only); D was about 29.9 before #200.',
  '# ladder_lines (default true): laylines at the next course mark (one from each mark of a gate; 50° off downwind at an upwind mark, 20° off upwind at a downwind one) and lines square to the wind every 10 m between them, back to the previous mark or the start line; none before the start.',
  '# mark_names (default false): draw course mark, gate, start and finish line name labels.',
  '# gust_outlines (default false): draw the pale cyan 1σ ellipse outline around each live gust column.',
  '# layline_upwind_corr_deg / layline_downwind_corr_deg (upwind default 5, downwind default 0, −30..30): degrees added to the drawn layline half-angle (50° upwind / 20° downwind) to offset the boat wake shifting local wind. Drawn guides only; Rule 13 close-hauled 40° is unchanged.',
  '# rudder_max_deg: manual helm hard-over each side, 10..90 degrees (default 50). The autopilot uses the same limit; penalty turns stay at 50 or less.',
  '# rudder_max_force_n: rudder blade load limit in newtons, 0..5000 (default 150, 0 = none). Over it, the blade takes the nearest angle within the stop whose load is within it.',
  '# readout_tiles / chart_strips: the Readout tiles and Chart strips in order; leave an id out to hide it. Unknown ids are ignored.',
  '#   tiles: ' + READOUT_TILE_IDS.join(', '),
  '#   strips: ' + CHART_STRIP_IDS.join(', '),
  '# readout_columns / chart_columns: 0 = automatic (default), N = N columns on desktop and tablet; phones keep two rows.',
  '# wind_palette: speed-plot colours as on-screen "#RRGGBB", weakest wind first, strongest last (default ["#FFFFFF", "#1E3A78", "#000000"]: white to dark blue to black). Plain strings are spaced evenly; { at = 0..1, color = "#RRGGBB" } places a stop. A middle colour, e.g. ["#B8C7D6", "#6B80A7", "#1E3A78"].',
  '# wind_palette_blend: "screen" (default) blends the on-screen colours; "linear" blends the stored texture bytes, as the old jet colormap did.',
  '# wind_speed_scale / wind_speed_offset (defaults 2 / -0.1): palette position = position x scale + offset, clamped to 0..1. Below 1 / below 0 lightens typical water; above darkens it. Scale 0.05..20, offset -1..1.',
  '# A bad wind colour value falls back to its default (a warning is shown). To compare with the old jet colormap, replace the wind_palette and wind_palette_blend lines with these two:',
  '# wind_palette = [{ at = 0.0, color = "#0000BC" }, { at = 0.125, color = "#0000FF" }, { at = 0.375, color = "#00FFFF" }, { at = 0.625, color = "#FFFF00" }, { at = 0.875, color = "#FF0000" }, { at = 1.0, color = "#BC0000" }]',
  '# wind_palette_blend = "linear"',
  '# tracer_width_px / tracer_aa_px / tracer_halo_px (defaults 2 / 1.1 / 0.6, CSS px): flow tracer bright core width at the head (0.5..12), anti-aliasing feather per side (0..6), soft dark halo per side (0..6). tracer_tail_taper (0.6, 0..1): core width at the tail end as a fraction of the head.',
  '# tracer_opacity (0.5, 0..2): overall tracer opacity. tracer_min_opacity / tracer_max_opacity (0.32 / 0.9, 0..1): head opacity in the slowest / fastest flow over the wind field; tracer_nofield_min_opacity / tracer_nofield_max_opacity (0.4 / 0.95) when the field is hidden. tracer_halo_opacity (0.35, 0..1) and tracer_halo_color ("#08122E"): the dark halo over the field.',
  '# tracer_tail_fade (0.85, 0..5) / tracer_speed_fade (0.75, 0..5): exponents of the head → tail alpha fade and the slow → fast opacity ramp. tracer_life_fade (0.25, 0..0.5): fraction of a tracer life spent fading in and out.',
  '# tracer_slow_color / tracer_fast_color ("#B3DBFF" / "#F7FCFF"): tracer colour in slow / fast flow over the field; tracer_nofield_slow_color / tracer_nofield_fast_color ("#59ADFF" / "#FAFCFF") when the field is hidden.',
  '# autopilot_holdoff_ms: after Left / Right is released, heading hold engages on the then-current heading after this many ms (default 750; 0 = at once, -1 = never). Up / Down never disengage the autopilot.',
  '',
].join('\n');

function defaultValue(field) {
  if (field.plot) return 'speed';
  return setting(field.id).default;
}

export const DEV_CONFIG_DEFAULTS = Object.freeze(Object.fromEntries(
  DEV_TOML_FIELDS.map((f) => [f.key, defaultValue(f)])
    .concat(PANEL_LAYOUT_FIELDS.map((f) => [f.key, f.ids ? f.ids : 0]))
    .concat(TRACER_STYLE_FIELDS.map((f) => [f.key, f.def]))
    .concat([['wind_palette', [...WIND_PALETTE_DEFAULT]], ['wind_palette_blend', 'screen'], ['wind_speed_scale', WIND_SCALE_DEFAULT], ['wind_speed_offset', WIND_OFFSET_DEFAULT]]),
));

/** Equal dev values: plain === or, for the layout lists, the same ids in order. */
export function sameDevValue(a, b) {
  if ((a && typeof a === 'object') || (b && typeof b === 'object')) return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

// One layout key → value, or throws the error text. Unknown and repeated
// ids are dropped into warnings.
function validateLayoutValue(field, v, warnings) {
  if (field.ids) {
    const what = field.key + ' must be a list of ids (' + field.ids.join(', ') + ')';
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw what;
    const out = [];
    for (const id of v) {
      if (!field.ids.includes(id)) warnings.push(field.key + ': unknown id "' + id + '" ignored');
      else if (out.includes(id)) warnings.push(field.key + ': repeated id "' + id + '" ignored');
      else out.push(id);
    }
    return out;
  }
  if (!Number.isInteger(v) || v < 0 || v > field.max) throw field.key + ' must be 0 (auto) or an integer 1..' + field.max;
  return v;
}

export const DEV_CONFIG_KEY = 'fields.devConfig';

const CHECKED = new Set(['1', 'true', 'on', 'yes']);
const UNCHECKED = new Set(['0', 'false', 'off', 'no']);

function rangeText(s) {
  if (s.min != null && s.max != null) return s.min + '..' + s.max;
  if (s.min != null) return '≥ ' + s.min;
  if (s.max != null) return '≤ ' + s.max;
  return 'a number';
}

function inRange(s, v) {
  if (s.min != null && v < s.min) return false;
  if (s.max != null && v > s.max) return false;
  return true;
}

/**
 * One legacy saved value (registry id) → TOML value, or undefined to skip.
 * Accepts the types the old player-prefs store actually held:
 * booleans, numeric strings, "Plot speed", and tracers "" / null for auto.
 */
export function coerceLegacy(id, raw) {
  const field = FIELD_BY_ID.get(id);
  if (!field) return undefined;
  const s = setting(id);
  if (field.zeroMeansAuto) {
    if (raw === null || raw === undefined || raw === '') return 0;
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (n === 0) return 0;
    if (Number.isInteger(n) && inRange(s, n)) return n;
    return undefined;
  }
  if (field.plot) {
    const text = String(raw);
    const byLabel = PLOT_LABELS.indexOf(text);
    if (byLabel >= 0) return PLOT_TOKENS[byLabel];
    if (PLOT_TOKENS.includes(text)) return text;
    return undefined;
  }
  if (s.type === 'bool') {
    if (typeof raw === 'boolean') return raw;
    const t = String(raw).trim().toLowerCase();
    if (CHECKED.has(t)) return true;
    if (UNCHECKED.has(t)) return false;
    return undefined;
  }
  if (s.type === 'number' || s.type === 'int') {
    if (raw === null || raw === undefined || raw === '') return undefined;
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n) || !inRange(s, n)) return undefined;
    return n;
  }
  return undefined;
}

const DISPLAY_HEADER = [
  '# This page only. Display settings for a replay: field, tracers, contrast, trails, ghost, ladder lines, instruments.',
  '# tracer_count (default 250, a fixed count on all devices): 0 is automatic. tracer_life_s (default 8) / tracer_tail_s (default 3): seconds.',
  '# gust_outlines (default false): draw the pale cyan 1σ ellipse outline around each live gust column.',
  '# readout_tiles / chart_strips: the Readout tiles and Chart strips in order; leave an id out to hide it. Unknown ids are ignored.',
  '#   tiles: ' + READOUT_TILE_IDS.join(', '),
  '#   strips: ' + CHART_STRIP_IDS.join(', '),
  '# readout_columns / chart_columns: 0 = automatic (default), N = N columns on desktop and tablet; phones keep two rows.',
  '# wind_palette: speed-plot colours as on-screen "#RRGGBB", weakest wind first, strongest last (default ["#B8C7D6", "#1E3A78"]: grayish light blue to dark blue). Plain strings are spaced evenly; { at = 0..1, color = "#RRGGBB" } places a stop. A middle colour, e.g. ["#B8C7D6", "#6B80A7", "#1E3A78"].',
  '# wind_palette_blend: "screen" (default) blends the on-screen colours; "linear" blends the stored texture bytes, as the old jet colormap did.',
  '# wind_speed_scale / wind_speed_offset (defaults 1 / 0): palette position = position x scale + offset, clamped to 0..1. Below 1 / below 0 lightens typical water; above darkens it. Scale 0.05..20, offset -1..1.',
  '# A bad wind colour value falls back to its default (a warning is shown). To compare with the old jet colormap, replace the wind_palette and wind_palette_blend lines with these two:',
  '# wind_palette = [{ at = 0.0, color = "#0000BC" }, { at = 0.125, color = "#0000FF" }, { at = 0.375, color = "#00FFFF" }, { at = 0.625, color = "#FFFF00" }, { at = 0.875, color = "#FF0000" }, { at = 1.0, color = "#BC0000" }]',
  '# wind_palette_blend = "linear"',
  '',
].join('\n');

// Old jet colormap (before the blue default) as it looked on screen, with
// the blend it used. Commented out directly above wind_palette.
const JET_COMMENT_LINES = [
  '# wind_palette = [{ at = 0.0, color = "#0000BC" }, { at = 0.125, color = "#0000FF" }, { at = 0.375, color = "#00FFFF" }, { at = 0.625, color = "#FFFF00" }, { at = 0.875, color = "#FF0000" }, { at = 1.0, color = "#BC0000" }]',
  '# wind_palette_blend = "linear"',
  '# Previous blue default:',
  '# wind_palette = ["#B8C7D6", "#1E3A78"]',
  '# wind_palette_blend = "screen"',
  '# wind_speed_scale = 1',
  '# wind_speed_offset = 0',
].join('\n');

function tomlInline(v) {
  if (Array.isArray(v)) return '[' + v.map(tomlInline).join(', ') + ']';
  if (v && typeof v === 'object') return '{ ' + Object.keys(v).map((k) => k + ' = ' + tomlInline(v[k])).join(', ') + ' }';
  return JSON.stringify(v);
}

export function stringifyDevConfig(cfg, { keys = DEV_CONFIG_KEYS, header } = {}) {
  const ordered = {};
  for (const key of keys) if (key in cfg || DEV_CONFIG_DEFAULTS[key] !== undefined) ordered[key] = key in cfg ? cfg[key] : DEV_CONFIG_DEFAULTS[key];
  const head = header !== undefined ? header : (keys === DEV_DISPLAY_KEYS ? DISPLAY_HEADER : HEADER);
  // wind_palette stays one line (smol-toml would spread positioned stops
  // over [[wind_palette]] tables), with the old jet lines commented above it.
  const wind = {};
  for (const f of WIND_PALETTE_FIELDS) if (f.key in ordered) { wind[f.key] = ordered[f.key]; delete ordered[f.key]; }
  let body = stringifyToml(ordered).trim();
  if ('wind_palette' in wind) {
    body += (body ? '\n' : '') + JET_COMMENT_LINES + '\n' + WIND_PALETTE_FIELDS.filter((f) => f.key in wind).map((f) => f.key + ' = ' + tomlInline(wind[f.key])).join('\n');
  }
  return head + body + '\n';
}

export function parseDevConfigToml(text) {
  let raw;
  try {
    raw = parseToml(String(text ?? ''));
  } catch (e) {
    const msg = e && e.message ? String(e.message).split('\n')[0] : String(e);
    return { error: 'TOML: ' + msg, line: e && Number.isInteger(e.line) ? e.line : null };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'TOML must be a table of keys' };
  }
  const unknown = Object.keys(raw).filter((k) => !KNOWN_KEYS.has(k));
  if (unknown.length) return { error: 'unknown key(s): ' + unknown.join(', ') };
  const config = { ...DEV_CONFIG_DEFAULTS };
  for (const key of DEV_CONFIG_KEYS) if (key in raw) config[key] = raw[key];
  return { config };
}

/**
 * Validate a full config object. Returns { config } or { error }.
 * Does not read the sim and does not apply anything.
 */
const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** "#abc" / "#AABBCC" → "#AABBCC" upper case, or null. */
export function normalizeHexColor(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!HEX_RE.test(t)) return null;
  const h = t.slice(1);
  return ('#' + (h.length === 3 ? h.split('').map((c) => c + c).join('') : h)).toUpperCase();
}

// One wind key → value. A bad value becomes the default and adds a warning,
// so the rest of the document still applies.
function validateWindValue(key, v, warnings) {
  const def = DEV_CONFIG_DEFAULTS[key];
  const bad = (why) => {
    warnings.push(key + ' ' + why + '; using the default');
    return Array.isArray(def) ? def.map((x) => (x && typeof x === 'object' ? { ...x } : x)) : def;
  };
  if (key === 'wind_palette') {
    if (!Array.isArray(v) || v.length < 2) return bad('must be a list of at least 2 colours');
    if (v.every((x) => typeof x === 'string')) {
      const hexes = v.map(normalizeHexColor);
      if (hexes.some((h) => h === null)) return bad('colours must be "#RRGGBB"');
      return hexes;
    }
    if (v.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      const stops = [];
      for (const x of v) {
        const color = normalizeHexColor(x.color);
        if (typeof x.at !== 'number' || !Number.isFinite(x.at) || x.at < 0 || x.at > 1 || color === null
          || Object.keys(x).some((k) => k !== 'at' && k !== 'color')) {
          return bad('stops must be { at = 0..1, color = "#RRGGBB" }');
        }
        stops.push({ at: x.at, color });
      }
      for (let i = 1; i < stops.length; i++) if (!(stops[i].at > stops[i - 1].at)) return bad('stop positions must increase');
      return stops;
    }
    return bad('must be a list of "#RRGGBB" or of { at, color } stops');
  }
  if (key === 'wind_palette_blend') {
    return WIND_BLENDS.includes(v) ? v : bad('must be ' + WIND_BLENDS.join(' or '));
  }
  const [lo, hi] = key === 'wind_speed_scale' ? WIND_SCALE_RANGE : WIND_OFFSET_RANGE;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) return bad('must be ' + lo + '..' + hi);
  return v;
}

const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/**
 * Normalized wind palette for boltzmann.js setWindPalette, from a validated
 * dev config: { stops: [{ at, rgb }], blend, scale, offset }.
 */
export function windPaletteSpec(cfg = DEV_CONFIG_DEFAULTS) {
  const list = Array.isArray(cfg.wind_palette) ? cfg.wind_palette : WIND_PALETTE_DEFAULT;
  const stops = list.map((x, i) => (typeof x === 'string'
    ? { at: i / (list.length - 1), rgb: hexRgb(normalizeHexColor(x) || '#000000') }
    : { at: x.at, rgb: hexRgb(normalizeHexColor(x.color) || '#000000') }));
  return {
    stops,
    blend: WIND_BLENDS.includes(cfg.wind_palette_blend) ? cfg.wind_palette_blend : 'screen',
    scale: typeof cfg.wind_speed_scale === 'number' ? cfg.wind_speed_scale : WIND_SCALE_DEFAULT,
    offset: typeof cfg.wind_speed_offset === 'number' ? cfg.wind_speed_offset : WIND_OFFSET_DEFAULT,
  };
}

// One tracer styling key → value. Missing or bad: the default plus a warning.
function validateTracerStyleValue(field, v, warnings) {
  if (v === undefined) return field.def;
  const bad = (why) => { warnings.push(field.key + ' ' + why + '; using the default'); return field.def; };
  if (field.color) return normalizeHexColor(v) || bad('must be "#RRGGBB"');
  if (typeof v !== 'number' || !Number.isFinite(v) || v < field.min || v > field.max) return bad('must be ' + field.min + '..' + field.max);
  return v;
}

/** Normalized rgb triple (0..1) of a "#RRGGBB" colour. */
export function hexToRgb01(h) {
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
}

export function validateDevConfig(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { error: 'config must be an object' };
  const unknown = Object.keys(cfg).filter((k) => !KNOWN_KEYS.has(k) && !k.startsWith('_'));
  if (unknown.length) return { error: 'unknown key(s): ' + unknown.join(', ') };
  const out = {};
  const warnings = [];
  try {
    for (const field of DEV_TOML_FIELDS) {
      const v = cfg[field.key];
      const s = setting(field.id);
      if (field.zeroMeansAuto) {
        if (!Number.isInteger(v) || (v !== 0 && !inRange(s, v))) {
          throw field.key + ' must be 0 (auto) or an integer ' + s.min + '..' + s.max;
        }
        out[field.key] = v;
        continue;
      }
      if (field.plot) {
        if (!PLOT_TOKENS.includes(v)) throw field.key + ' must be ' + PLOT_TOKENS.join(', ');
        out[field.key] = v;
        continue;
      }
      if (s.type === 'bool') {
        if (typeof v !== 'boolean') throw field.key + ' must be true or false';
        out[field.key] = v;
        continue;
      }
      if (s.type === 'number' || s.type === 'int') {
        if (typeof v !== 'number' || !Number.isFinite(v) || !inRange(s, v)) {
          throw field.key + ' must be ' + rangeText(s);
        }
        out[field.key] = v;
        continue;
      }
      throw field.key + ' is not a dev setting';
    }
    for (const field of PANEL_LAYOUT_FIELDS) out[field.key] = validateLayoutValue(field, cfg[field.key], warnings);
    for (const field of TRACER_STYLE_FIELDS) out[field.key] = validateTracerStyleValue(field, cfg[field.key], warnings);
    for (const field of WIND_PALETTE_FIELDS) out[field.key] = validateWindValue(field.key, cfg[field.key], warnings);
  } catch (msg) {
    return { error: typeof msg === 'string' ? msg : String(msg) };
  }
  return warnings.length ? { config: out, warnings } : { config: out };
}

export function parseAndValidateDevConfig(text) {
  const p = parseDevConfigToml(text);
  if (p.error) return p;
  return validateDevConfig(p.config);
}

/**
 * { kp, ki, kd[, rudderMax] } or { error }. Used by the sim and the server
 * before any boat is written. rudderMax is optional (absent: boats keep
 * their limit) and is returned only when the command carries it.
 */
export function validateAutopilotGains(c) {
  if (!c || typeof c !== 'object') return { error: 'autopilotGains needs kp, ki, kd' };
  const hasRudder = c.rudderMax !== undefined;
  const hasForce = c.rudderMaxForce !== undefined;
  const hasHoldoff = c.autopilotHoldoffMs !== undefined;
  const v = validateDevConfig({
    ...DEV_CONFIG_DEFAULTS,
    autopilot_kp: c.kp,
    autopilot_ki: c.ki,
    autopilot_kd: c.kd,
    ...(hasRudder ? { rudder_max_deg: c.rudderMax } : {}),
    ...(hasForce ? { rudder_max_force_n: c.rudderMaxForce } : {}),
    ...(hasHoldoff ? { autopilot_holdoff_ms: c.autopilotHoldoffMs } : {}),
  });
  if (v.error) {
    if (/autopilot_k[pid]|rudder_max_deg|rudder_max_force_n|autopilot_holdoff_ms/.test(v.error)) return { error: v.error };
    return { error: 'autopilotGains needs kp, ki, kd' };
  }
  const g = { kp: v.config.autopilot_kp, ki: v.config.autopilot_ki, kd: v.config.autopilot_kd };
  if (hasRudder) g.rudderMax = v.config.rudder_max_deg;
  if (hasForce) g.rudderMaxForce = v.config.rudder_max_force_n;
  if (hasHoldoff) g.autopilotHoldoffMs = v.config.autopilot_holdoff_ms;
  return g;
}

export function autopilotGainsOf(cfg) {
  return { kp: cfg.autopilot_kp, ki: cfg.autopilot_ki, kd: cfg.autopilot_kd };
}

/** The boat command a dev Apply sends: the PID, the rudder limits and the autopilot holdoff. */
export function devBoatCommand(cfg) {
  return { type: 'autopilotGains', ...autopilotGainsOf(cfg), rudderMax: cfg.rudder_max_deg, rudderMaxForce: cfg.rudder_max_force_n, autopilotHoldoffMs: cfg.autopilot_holdoff_ms };
}

/** Flow tracer ribbon styling from a validated config (colours as 0..1 rgb). */
export function tracerStyleEffects(cfg) {
  const out = {};
  for (const f of TRACER_STYLE_FIELDS) {
    const v = cfg[f.key] !== undefined ? cfg[f.key] : f.def;
    // The default hex is the rounded form of the renderer's original float
    // colour; an unchanged default keeps those exact values.
    if (f.color && f.exact && normalizeHexColor(v) === f.def) out[f.effect] = [...f.exact];
    else out[f.effect] = f.color ? hexToRgb01(normalizeHexColor(v) || f.def) : v;
  }
  return out;
}

/** What the client applies locally from a validated config. PID is separate (the sim command). */
export function devClientEffects(cfg) {
  return {
    flowTracers: cfg.flow_tracers,
    ladderLines: cfg.ladder_lines,
    markNames: cfg.mark_names,
    gustOutlines: cfg.gust_outlines,
    laylineUpwindCorrDeg: cfg.layline_upwind_corr_deg,
    laylineDownwindCorrDeg: cfg.layline_downwind_corr_deg,
    tracerCount: cfg.tracer_count === 0 ? null : cfg.tracer_count,
    tracerLife: cfg.tracer_life_s,
    tracerTail: cfg.tracer_tail_s,
    ...tracerStyleEffects(cfg),
    showForces: cfg.show_forces,
    showRefinement: cfg.show_refinement,
    perf: cfg.perf_overlay,
    plotType: PLOT_TOKENS.indexOf(cfg.plot),
    windPalette: windPaletteSpec(cfg),
    contrastExp: cfg.contrast,
    boatTrails: cfg.boat_trails,
    trailInterval: cfg.trail_interval_s,
    trailDuration: cfg.trail_duration_s,
    trailSize: cfg.trail_size_m,
    ghost: cfg.ghost_boat,
    ghostAhead: cfg.ghost_ahead_s,
    panelLayout: {
      readoutTiles: [...cfg.readout_tiles],
      readoutColumns: cfg.readout_columns,
      chartStrips: [...cfg.chart_strips],
      chartColumns: cfg.chart_columns,
    },
  };
}

/**
 * Line (1-based) a validation or parse error points at, or null.
 * Same idea as roomConfigErrorLine: the parse error's own line, else the
 * key named in the message.
 */
export function devConfigErrorLine(text, err) {
  if (!err) return null;
  if (Number.isInteger(err.line)) return err.line;
  const msg = String(err.error || err);
  const lines = String(text ?? '').split('\n');
  const esc = (k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const findKey = (k) => {
    const re = new RegExp('^\\s*' + esc(k) + '\\s*=');
    const i = lines.findIndex((l) => re.test(l));
    return i < 0 ? null : i + 1;
  };
  const unk = /unknown key\(s\): ([\w-]+)/.exec(msg);
  if (unk) return findKey(unk[1]);
  const keys = [...DEV_CONFIG_KEYS].sort((a, b) => b.length - a.length);
  for (const k of keys) if (new RegExp('\\b' + esc(k) + '\\b').test(msg)) { const l = findKey(k); if (l) return l; }
  return null;
}

/**
 * Build a config from saved dev JSON plus leftover player-prefs / sticky
 * values. `saved` wins when it validates (the new store). Otherwise the
 * legacy values fill the defaults. Returns { config, migrated }.
 * `stickyRaw` is the old fields.stickyAutopilot value ('0' / '1' / null).
 */
export function configFromStored(saved, legacyPrefs, stickyRaw) {
  if (saved && typeof saved === 'object') {
    const known = {};
    for (const key of DEV_CONFIG_KEYS) if (key in saved) known[key] = saved[key];
    // A save from before the holdoff: sticky_autopilot false = never engage.
    if (!('autopilot_holdoff_ms' in saved) && LEGACY_STICKY_KEY in saved) {
      const v = holdoffFromLegacySticky(saved[LEGACY_STICKY_KEY]);
      if (v !== undefined) known.autopilot_holdoff_ms = v;
    }
    // Wind colours untouched (all four keys missing, from before #281, or
    // still the #281 defaults): take the current defaults.
    const windKeys = Object.keys(WIND_PREVIOUS_DEFAULTS);
    const untouched = windKeys.every((k) => !(k in known))
      || windKeys.every((k) => k in known && sameDevValue(known[k], WIND_PREVIOUS_DEFAULTS[k]));
    let windMigrated = false;
    if (untouched) {
      for (const k of windKeys) if (k in known) { delete known[k]; windMigrated = true; }
    }
    const v = validateDevConfig({ ...DEV_CONFIG_DEFAULTS, ...known });
    if (!v.error) return { config: v.config, migrated: windMigrated };
  }
  const next = { ...DEV_CONFIG_DEFAULTS };
  let migrated = false;
  if (legacyPrefs && typeof legacyPrefs === 'object') {
    for (const [id, raw] of Object.entries(legacyPrefs)) {
      const field = FIELD_BY_ID.get(id);
      if (!field) continue;
      const v = coerceLegacy(id, raw);
      if (v === undefined) continue;
      next[field.key] = v;
      migrated = true;
    }
  }
  if (legacyPrefs && typeof legacyPrefs === 'object' && LEGACY_STICKY_KEY in legacyPrefs) {
    const v = holdoffFromLegacySticky(legacyPrefs[LEGACY_STICKY_KEY]);
    if (v !== undefined) { next.autopilot_holdoff_ms = v; migrated = true; }
  }
  if (stickyRaw != null && stickyRaw !== '') {
    const v = holdoffFromLegacySticky(stickyRaw);
    if (v !== undefined) {
      next.autopilot_holdoff_ms = v;
      migrated = true;
    }
  }
  const out = validateDevConfig(next);
  return { config: out.error ? { ...DEV_CONFIG_DEFAULTS } : out.config, migrated };
}

// The boolean sticky_autopilot this holdoff replaced (TOML key and old
// player-prefs id; an old ?sticky_autopilot link key is only stripped), and its own localStorage key before the Dev TOML.
export const LEGACY_STICKY_KEY = 'sticky_autopilot';
export const LEGACY_STICKY_STORAGE_KEY = 'fields.stickyAutopilot';
// Old true / false → holdoff ms: false = -1 (never), true = the default; else undefined.
export function holdoffFromLegacySticky(raw) {
  let on;
  if (typeof raw === 'boolean') on = raw;
  else {
    const t = String(raw ?? '').trim().toLowerCase();
    if (CHECKED.has(t)) on = true;
    else if (UNCHECKED.has(t)) on = false;
    else return undefined;
  }
  return on ? AUTOPILOT_HOLDOFF_MS_DEFAULT : -1;
}

export function devConfigIds() {
  return DEV_TOML_FIELDS.map((f) => f.id);
}

export { AUTOPILOT_KP_DEFAULT, AUTOPILOT_KI_DEFAULT, AUTOPILOT_KD_DEFAULT, RUDDER_MAX_DEG_DEFAULT, RUDDER_MAX_FORCE_N_DEFAULT };
