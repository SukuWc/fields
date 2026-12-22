// Settings registry (src/settings-registry.js): the server validates every
// room setting through it, a player setting is never a room command, the URL
// sync and its remote-mode exclusions follow it, and the settings panel in
// index.html holds exactly its controls (no defaults of its own).
import fs from 'node:fs';
import { SimCore } from '../src/host.js';
import { Room, validateRoomCommand, ROOM_COMMANDS as SERVER_ROOM_COMMANDS } from '../apps/server/room.js';
import {
  SETTINGS, ROOM_SETTINGS, PLAYER_SETTINGS, ROOM_COMMANDS, SIM_RES_MODES, DEFAULT_SIM_RES, DEFAULT_MAP_SIZE,
  prefUrlKeys, roomCommandFor, roomStateValue, settingDefault, SUBSCRIPTION_IDS, MAX_WIND_MPS,
} from '../src/settings-registry.js';
import { SIM_RES_MODES as SIM_SIM_RES_MODES } from '../src/sim.js';
import { MAP_SIZES, MAP_SIZE_ORDER, DEFAULT_MAP_SIZE as MAP_DEFAULT, mapDims, mapSizeFromQuery, fitMapSize, scenarioExtent, WALL_INSET_M } from '../src/map-size.js';
import { applySettingDefaults, PANEL_IDS } from '../src/settings-panel.js';
import { parseServerMessage } from '../src/wire-codec.js';

let failed = 0;
const check = (name, ok, extra = '') => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (extra ? '  ' + extra : '')); if (!ok) failed++; };

// The validator as it was before the registry (apps/server/room.js at
// 1c7276b), kept here to show the registry-driven one answers the same.
const MAX_WIND_MPS_OLD = 30;
function oldValidateRoomCommand(c, core) {
  const bool = (v) => typeof v === 'boolean';
  switch (c.type) {
    case 'restart': {
      const n = Number(c.scenario);
      const sc = core.sim.scenarios;
      if (!Number.isInteger(n) || n < 0 || n >= sc.length || !sc[n]) return { error: 'no scenario ' + c.scenario };
      const e = scenarioExtent(n);
      if (e.x > core.map.width / 2 - WALL_INSET_M || e.y > core.map.height / 2 - WALL_INSET_M) return { error: 'scenario ' + n + ' does not fit this ' + core.map.width + ' x ' + core.map.height + ' m room' };
      return { c: { type: 'restart', scenario: n } };
    }
    case 'wind': {
      const out = { type: 'wind' };
      if (c.angle !== undefined) {
        if (!Number.isFinite(c.angle)) return { error: 'bad wind angle' };
        out.angle = ((c.angle % 360) + 360) % 360;
      }
      if (c.speed !== undefined) {
        if (!Number.isFinite(c.speed) || c.speed < 0 || c.speed > MAX_WIND_MPS_OLD) return { error: 'wind speed must be 0..' + MAX_WIND_MPS_OLD + ' m/s' };
        out.speed = c.speed;
      }
      if (!('angle' in out) && !('speed' in out)) return { error: 'wind needs angle or speed' };
      return { c: out };
    }
    case 'devMode': case 'barrier':
      return bool(c.on) ? { c: { type: c.type, on: c.on } } : { error: c.type + ' needs on: true | false' };
    case 'simRes':
      return Object.prototype.hasOwnProperty.call(SIM_RES_MODES, c.mode) ? { c: { type: 'simRes', mode: c.mode } } : { error: 'unknown simRes ' + c.mode };
    case 'amrMode':
      return c.mode === 'auto' || c.mode === 'fixed' ? { c: { type: 'amrMode', mode: c.mode } } : { error: 'amrMode must be auto or fixed' };
    case 'cellBudget': {
      if (!bool(c.tune)) return { error: 'cellBudget needs tune: true | false' };
      if (c.target !== null && c.target !== undefined && !(Number.isFinite(c.target) && c.target >= 1000 && c.target <= 1e8)) return { error: 'cellBudget target must be 1000..1e8 or null' };
      return { c: { type: 'cellBudget', tune: c.tune, target: c.target ?? null } };
    }
    case 'options': {
      const out = { type: 'options' };
      for (const k of ['amr', 'boatEnergy']) {
        if (!(k in c)) continue;
        if (!bool(c[k])) return { error: k + ' must be true | false' };
        out[k] = c[k];
      }
      return Object.keys(out).length > 1 ? { c: out } : { error: 'options needs amr or boatEnergy' };
    }
    default: return { error: 'unknown command ' + c.type };
  }
}

// A small room (50 x 100 m) so some scenarios do not fit.
const core = new SimCore({ mapW: 50, mapH: 100, simRes: '4' });

// 1. Same answers as before, over valid, invalid and odd commands.
{
  const vals = [undefined, null, true, false, 0, 1, -1, 3, 4, 12, 19, 20, 999, 45.5, 361, -90, 30, 30.01, 1000, 1e8, 1e9, NaN, Infinity, '', '1', '4', '4f', '2f', '2f34', 'auto', 'fixed', 'bogus', 'yes', '12', '3.0', {}, []];
  const fields = ['scenario', 'angle', 'speed', 'on', 'mode', 'tune', 'target', 'amr', 'boatEnergy', 'ladder'];
  // 'refine' / 'sailWake' / 'fieldSkip' came after the old validator (their own checks below).
  const types = [...ROOM_COMMANDS].filter((t) => t !== 'refine' && t !== 'sailWake' && t !== 'fieldSkip' && t !== 'config' && t !== 'gusts').concat(['plot', 'spawnBoat', 'bogus']);
  const cmds = [];
  for (const type of types) {
    cmds.push({ type });
    for (const f of fields) for (const v of vals) cmds.push({ type, [f]: v });
    for (const a of [true, false, 'x', undefined]) for (const t of [null, undefined, 5000, 10, 'x', 2e8]) cmds.push({ type, tune: a, target: t });
    for (const a of [90, 'x', undefined, null]) for (const s of [4, -1, 31, undefined]) cmds.push({ type, angle: a, speed: s });
    for (const a of [true, 1, undefined]) for (const b of [false, 'no', undefined]) { cmds.push({ type, amr: a, boatEnergy: b, ladder: a }); cmds.push({ type, boatEnergy: b }); cmds.push({ type, ladder: b }); }
  }
  const diff = [];
  for (const c of cmds) {
    const a = JSON.stringify(oldValidateRoomCommand(c, core)), b = JSON.stringify(validateRoomCommand(c, core));
    if (a !== b) diff.push(JSON.stringify(c) + ' old ' + a + ' new ' + b);
  }
  check('registry validator answers exactly as the old room.js validator', diff.length === 0, `${cmds.length} commands` + (diff.length ? '; ' + diff.slice(0, 5).join(' | ') : ''));
  check('ROOM_COMMANDS: the registry\'s, the same set as before', SERVER_ROOM_COMMANDS === ROOM_COMMANDS && [...ROOM_COMMANDS].sort().join() === ['restart', 'wind', 'devMode', 'barrier', 'simRes', 'amrMode', 'refine', 'sailWake', 'cellBudget', 'options', 'fieldSkip', 'config', 'gusts'].sort().join(), [...ROOM_COMMANDS].join());
}

// 2. Every room setting is validated by the server through the registry:
// a good value is accepted and lands in the room state, a bad one is
// refused, through a real Room.
const sent = [];
const client = { send: (s) => sent.push(parseServerMessage(s)) };
const room = new Room('t', { lockstep: true, graceMs: 0 });
room.join(client);
room.message(client, { type: 'init', opts: { mapW: 50, mapH: 100, simRes: '4', scenario: 0 } });
let nextId = 1;
const command = (c) => {
  sent.length = 0;
  const id = nextId++;
  room.message(client, { type: 'command', id, c });
  const r = sent.find((m) => m.type === 'result' && m.id === id);
  const ev = sent.find((m) => m.type === 'event' && m.ev.type === 'room');
  return { r: r && r.r, room: ev && ev.ev.room };
};
const GOOD = { bool: (s) => !s.default, int: () => 2, number: (s) => (s.max !== undefined ? s.max : 45), enum: (s) => s.values.find((v) => v !== s.default) };
const BAD = { bool: () => 'yes', int: () => 'x', number: (s) => (s.max !== undefined ? s.max * 2 + 1 : NaN), enum: () => 'bogus' };
for (const s of ROOM_SETTINGS) {
  if (!s.command) {
    check(`${s.id}: no room command (create-time or TOML-only via config)`,
      s.id === 'map_size' || s.id === 'gusts' || s.id.startsWith('gust_'));
    continue;
  }
  const other = ROOM_SETTINGS.filter((o) => o !== s && o.command && o.command.type === s.command.type && o.command.required);
  const base = Object.fromEntries(other.map((o) => [o.id, o.default]));
  // cellBudget target is ignored unless tune is on (host._trackSetting).
  if (s.id === 'cellBudget') base.cellBudgetTune = true;
  // Wind speed: below this room's mode ceiling (sim.js clamps to it).
  const good = s.id === 'windSpeed' ? 7 : GOOD[s.type](s);
  const ok = command(roomCommandFor({ ...base, [s.id]: good }));
  const stv = roomStateValue(s, ok.room && ok.room.settings);
  const want = s.normalize ? s.normalize(good) : good;
  const applied = s.state ? stv === want : (s.id === 'scenario_selector' && !!ok.room && ok.room.scenario.index === good);
  check(`${s.id}: ${JSON.stringify(good)} accepted (${s.command.type}.${s.command.field}) and in the room state`, !(ok.r && ok.r.error) && !!ok.room && applied, JSON.stringify(ok.r) + ' state ' + JSON.stringify(stv));
  const bad = BAD[s.type](s);
  const no = command(roomCommandFor({ ...base, [s.id]: bad }));
  check(`${s.id}: ${JSON.stringify(bad)} refused with an error, nothing broadcast`, !!(no.r && no.r.error) && !no.room, JSON.stringify(no.r));
  if (s.state) command(roomCommandFor({ ...base, [s.id]: s.default }));
}
{
  const v = (c) => JSON.stringify(validateRoomCommand(c, core));
  check('refine: needs maxLevel or boatRefineRadius; null resets; out of range refused',
    /needs/.test(v({ type: 'refine' })) && v({ type: 'refine', maxLevel: null }) === JSON.stringify({ c: { type: 'refine', maxLevel: null, boatRefineRadius: null } })
    && v({ type: 'refine', maxLevel: 3 }) === JSON.stringify({ c: { type: 'refine', maxLevel: 3, boatRefineRadius: null } })
    && /error/.test(v({ type: 'refine', maxLevel: 0 })) && /error/.test(v({ type: 'refine', maxLevel: 2.5 })) && /error/.test(v({ type: 'refine', boatRefineRadius: 0.1 })) && /error/.test(v({ type: 'refine', boatRefineRadius: 17 })));
}
check('the wind speed limit is the registry\'s', JSON.stringify(command({ type: 'wind', speed: MAX_WIND_MPS + 1 }).r) === JSON.stringify({ error: 'wind speed must be 0..' + MAX_WIND_MPS + ' m/s' }));
check('a scenario that does not fit the room is refused (room-dependent check)', /does not fit/.test((command({ type: 'restart', scenario: 12 }).r || {}).error || ''));

// 3. A player setting is never accepted as a room command.
for (const s of PLAYER_SETTINGS) {
  const v = s.type === 'bool' ? true : s.type === 'enum' ? s.values[0] : s.type === 'text' ? 'x' : 1;
  const before = JSON.stringify(room.core.roomState());
  const viaId = command({ type: s.id, on: v, value: v, mode: v });
  let thrown = false;
  try { roomCommandFor({ [s.id]: v }); } catch { thrown = true; }
  const own = s.command ? command({ type: s.command.type, [s.command.field]: s.type === 'enum' ? 0 : v }) : null;
  const ok = thrown && !ROOM_COMMANDS.has(s.id) && !!(viaId.r && viaId.r.error) && !viaId.room
    && (!s.command || (!ROOM_COMMANDS.has(s.command.type) && !own.room && !(own.r && own.r.error)))
    && JSON.stringify(room.core.roomState()) === before;
  check(`${s.id}: never a room command (refused by id${s.command ? '; its ' + s.command.type + ' command stays per client' : ''}), room unchanged`, ok, JSON.stringify(viaId.r));
}
check('the per-client subscriptions are player settings', Object.keys(SUBSCRIPTION_IDS).sort().join() === 'field,flow,perf' && Object.values(SUBSCRIPTION_IDS).every((id) => PLAYER_SETTINGS.some((s) => s.id === id)), JSON.stringify(SUBSCRIPTION_IDS));

// The settings panel in index.html: each control's id, tag, markup and the
// panel it sits in.
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const spanOf = (id) => {
  const i = html.indexOf('<div id="' + id + '"');
  const re = /<div\b|<\/div>/g;
  re.lastIndex = i;
  let d = 0, m;
  while ((m = re.exec(html))) { d += m[0] === '</div>' ? -1 : 1; if (d === 0) return [i, re.lastIndex]; }
  return [i, html.length];
};
const panels = { settings: spanOf('settings'), player: spanOf(PANEL_IDS.player), dev: spanOf(PANEL_IDS.dev), room: spanOf(PANEL_IDS.room) };
const SKIP = new Set(['button', 'submit', 'reset', 'image', 'file', 'hidden']);
const controls = [];
for (const m of html.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
  const attrs = m[2];
  const id = (attrs.match(/\bid="([^"]*)"/) || [])[1];
  const type = (attrs.match(/\btype="([^"]*)"/) || [])[1] || (m[1] === 'input' ? 'text' : '');
  if (!id || (m[1] === 'input' && SKIP.has(type))) continue;
  const at = m.index;
  if (at < panels.settings[0] || at > panels.settings[1]) continue;
  const inside = (p) => at > panels[p][0] && at < panels[p][1];
  const panel = inside('player') ? 'player' : inside('dev') ? 'dev' : inside('room') ? 'room' : null;
  let options = null;
  if (m[1] === 'select') {
    const body = html.slice(at, html.indexOf('</select>', at));
    options = [...body.matchAll(/<option([^>]*)>([^<]*)<\/option>/g)].map((o) => ({ value: (o[1].match(/value="([^"]*)"/) || [])[1] ?? o[2], text: o[2], selected: /\bselected\b/.test(o[1]) }));
  }
  controls.push({ id, tag: m[1].toUpperCase(), type, attrs, panel, options });
}

// 4. No URL state: the keys stripped from old links are the player settings
// (Preferences + Dev TOML ids) and the old ?sticky_autopilot, never a room
// setting or an infrastructure key.
{
  const keys = prefUrlKeys();
  check('stripped keys: every player setting plus legacy keys', keys.join() === [...PLAYER_SETTINGS.map((s) => s.id), 'sticky_autopilot', 'show_rule_labels'].join(), keys.join());
  check('no room setting is a stripped key', ROOM_SETTINGS.every((s) => !keys.includes(s.id)));
  const infra = ['host', 'server', 'room', 'map_size', 'mapSize', 'scenario_selector', 'devmode', 'dev', 'hud', 'field_mode', 'replay', 'workerQueue', 'simPasses', 'settingsEdge', 'transport', 'send'];
  check('infrastructure keys are kept', infra.every((k) => !keys.includes(k)), infra.filter((k) => keys.includes(k)).join());
  check('the registry has no url flag any more', SETTINGS.every((s) => !('url' in s)));
}

// 5. Panel contents: player controls match the registry; room panel is the
// TOML textarea + Commit / Reset (room settings have control:false).
{
  const byPanel = (p) => controls.filter((c) => c.panel === p).map((c) => c.id).join();
  const playerIds = SETTINGS.filter((s) => s.panel === 'player' && s.control !== false && s.host !== 'player_menu').map((s) => s.id).join();
  check('the Preferences panel holds the drawer player settings (name is in the Player menu)', byPanel('player') === playerIds, byPanel('player'));
  check('boat_name lives in the Player menu, not the Preferences drawer',
    /id="boat_name"/.test(html) && html.indexOf('id="boat_name"') < panels.settings[0]
    || (html.indexOf('id="boat_name"') > panels.settings[1]),
    'boat_name at ' + html.indexOf('id="boat_name"'));
  // Force boolean: boat_name is outside #settings
  {
    const at = html.indexOf('id="boat_name"');
    check('boat_name is outside the settings drawer', at > 0 && (at < panels.settings[0] || at > panels.settings[1]));
  }
  check('the Dev panel is the TOML editor (no per-setting controls)', byPanel('dev') === 'dev_config', byPanel('dev'));
  check('dev settings are control:false', SETTINGS.filter((s) => s.panel === 'dev').every((s) => s.control === false));
  check('the Room settings panel is the TOML editor plus the admin login field (not registry settings)', byPanel('room') === 'room_admin_secret,room_config', byPanel('room'));
  check('room_config textarea is in #admin_panel', /id="room_config"/.test(html) && html.indexOf('id="room_config"') > panels.room[0] && html.indexOf('id="room_config"') < panels.room[1]);
  check('Commit and Reset buttons are in #admin_panel', /id="room_config_commit"/.test(html) && /id="room_config_reset"/.test(html));
  check('Reset heading describes default TOML preset (not discard-to-applied)',
    /Reset fills the default TOML preset/.test(html) && !/discards edits and reloads the current applied/.test(html));
  check('every control is in one of the three panels', controls.every((c) => c.panel));
  check('room settings are control:false (no per-setting DOM)', ROOM_SETTINGS.every((s) => s.control === false));
  check('room settings sit on the room panel; player-scope settings sit on Player or Dev', SETTINGS.every((s) => s.scope === 'room' ? s.panel === 'room' : s.panel === 'player' || s.panel === 'dev'));
  check('Dev panel settings stay player-scoped', SETTINGS.filter((s) => s.panel === 'dev').every((s) => s.scope === 'player'));
  const own = controls.filter((c) => (c.panel === 'player' || c.panel === 'dev') && (/\s(value|min|max)="|\schecked\b/.test(' ' + c.attrs) || (c.options && c.options.some((o) => o.selected))));
  check('the player markup carries no defaults or ranges of its own (value, checked, selected, min, max)', own.length === 0, own.map((c) => c.id).join());
  for (const s of SETTINGS.filter((x) => x.type === 'enum' && x.control !== false)) {
    const c = controls.find((x) => x.id === s.id);
    const vals = c.options.map((o) => o.value);
    check(`${s.id}: the options are the allowed values`, [...vals].sort().join() === [...s.values].sort().join() && vals.includes(String(s.default)), vals.join());
  }
  check('player control types match (checkbox = bool, select = enum, number / range = number / int, text)', SETTINGS.filter((s) => s.control !== false).every((s) => {
    let c = controls.find((x) => x.id === s.id);
    if (!c && s.host === 'player_menu') {
      const re = new RegExp('<(input|select|textarea)\\b([^>]*\\bid="' + s.id + '"[^>]*)>', 'i');
      const mm = re.exec(html);
      if (!mm) return false;
      const type = (mm[2].match(/\btype="([^"]*)"/) || [])[1] || (mm[1].toLowerCase() === 'input' ? 'text' : '');
      c = { id: s.id, tag: mm[1].toUpperCase(), type };
    }
    if (!c) return false;
    return s.type === 'bool' ? c.type === 'checkbox' : s.type === 'enum' ? c.tag === 'SELECT' : s.type === 'text' ? c.type === 'text' : (c.type === 'number' || c.type === 'range');
  }));
}

// 6. Defaults from one place.
check('simRes default: the registry\'s, for every map size; sim.js modes are the registry\'s', settingDefault('simRes') === DEFAULT_SIM_RES && Object.values(MAP_SIZES).every((m) => m.simRes === DEFAULT_SIM_RES) && SIM_SIM_RES_MODES === SIM_RES_MODES && !!SIM_RES_MODES[DEFAULT_SIM_RES]);
check('arbitrary map size via ?map_size: 60x120 parsed with the default simRes', mapSizeFromQuery('?map_size=60x120') === '60x120' && mapDims('60x120').w === 60 && mapDims('60x120').h === 120 && mapDims('60x120').simRes === DEFAULT_SIM_RES);
check('bad ?map_size falls back to the default', mapSizeFromQuery('?map_size=61x120') === DEFAULT_MAP_SIZE && mapSizeFromQuery('?map_size=1000x1000') === DEFAULT_MAP_SIZE);
check('fitMapSize keeps a fitting arbitrary size, grows a too-small one to a preset', fitMapSize(0, '60x120') === '60x120' && fitMapSize(18, '60x120') === '100x200');
check('map size default: the registry\'s', MAP_DEFAULT === DEFAULT_MAP_SIZE && settingDefault('map_size') === DEFAULT_MAP_SIZE && !!MAP_SIZES[DEFAULT_MAP_SIZE]);
{
  const st = core.roomState().settings;
  const off = ROOM_SETTINGS.filter((s) => s.state && s.id !== 'simRes' && roomStateValue(s, st) !== s.default);
  check('a new SimCore starts with the registry defaults (wind, dev mode, options, layout, budget tune off)', off.length === 0, off.map((s) => s.id + '=' + JSON.stringify(roomStateValue(s, st))).join());
  const r = new Room('d', { lockstep: true, graceMs: 0 });
  const c2 = { send() {} };
  r.join(c2);
  r.message(c2, { type: 'init', opts: { mapW: 50, mapH: 100 } });
  check('a server room created without options gets the registry\'s simRes and wind', r.core.settings.simRes === DEFAULT_SIM_RES && r.core.settings.wind.angle === settingDefault('windAngle') && r.core.settings.wind.speed === settingDefault('windSpeed'), JSON.stringify(r.core.settings));
  r.leave(c2);
}

// 7. applySettingDefaults on a stand-in DOM built from the player markup:
// every player control gets the registry default; room settings are skipped.
{
  const els = new Map();
  for (const c of controls.filter((x) => x.panel === 'player' || x.panel === 'dev')) {
    const el = { id: c.id, tagName: c.tag, type: c.tag === 'SELECT' ? 'select-one' : c.type, value: '', defaultValue: '', checked: false, defaultChecked: false,
      closest: (sel) => (sel === '#' + PANEL_IDS[c.panel] ? {} : null) };
    if (c.options) {
      el.options = c.options.map((o) => ({ value: o.value, textContent: o.text, defaultSelected: false }));
      delete el.value;
      Object.defineProperty(el, 'value', { get() { const o = this.options.find((x) => x.defaultSelected); return this._v ?? (o ? o.value : this.options[0].value); }, set(v) { this._v = v; } });
    }
    els.set(c.id, el);
  }
  // boat_name lives in the Player menu (host:player_menu); include a stand-in.
  for (const s of SETTINGS.filter((x) => x.host === 'player_menu' && x.control !== false)) {
    els.set(s.id, { id: s.id, tagName: 'INPUT', type: 'text', value: '', defaultValue: '', checked: false, defaultChecked: false,
      closest: () => null });
  }
  const warn = console.warn; console.warn = () => {};
  const problems = applySettingDefaults({ getElementById: (id) => els.get(id) || null });
  console.warn = warn;
  check('applySettingDefaults: every player setting has its control, in its panel', problems.length === 0, problems.join('; '));
  const wrong = SETTINGS.filter((s) => s.control !== false).filter((s) => {
    const el = els.get(s.id);
    if (s.type === 'bool') return el.checked !== s.default || el.defaultChecked !== s.default;
    const want = s.default === null ? '' : String(s.default);
    return el.value !== want || (el.options ? !el.options.find((o) => o.value === want).defaultSelected : el.defaultValue !== want);
  });
  check('applySettingDefaults: each player control holds the registry default', wrong.length === 0, wrong.map((s) => s.id).join());
  const e = (id) => els.get(id);
  check('applySettingDefaults: remaining player checkboxes take the registry default', e('vibrate').checked === true && e('vibrate').defaultChecked === true && e('touch').checked === false);
}

room.leave(client);
if (failed) { console.log(failed + ' FAILED'); process.exit(1); }
console.log('all settings-registry checks passed');
process.exit(0);
