// Settings → Preferences → Input mapping: one row per boat (Boat 1, Boat 2),
// one column per thing that can drive it: Keyboard, Gamepad 1, Gamepad 2 and
// Bot (the computer helm: a CourseBot, course-bot.js, sails the boat; not the
// "Autopilot drag circle" preference below, which is the heading autopilot's
// drag handle). Cells are checkboxes with these rules:
//   - Keyboard ticked on both boats = the old Split layout (boat 1 arrows /
//     Space / Enter / , . /, boat 2 A D W S F G Q E X); on one boat only, the
//     whole keyboard (arrows, Space, Enter, Q / E, X) drives that boat;
//   - a gamepad drives one boat at most: ticking it on a boat clears it on
//     the other;
//   - Bot on a boat dims the human columns of its row (their choice is kept)
//     and the sim drops that boat's human commands (sim.js, botHelm).
// The routing itself is controls.js (setInputMap, keyBindings, setPadAction),
// fed the older { keyboard, pads } shape through tableToMap; this module wires
// the table, the gamepad status and persistence.
//
// Saved with the other player prefs ('fields.playerPrefs', key input_map,
// only when it differs from the default) as { boats: [[source, ...], ...] }
// with sources 'keyboard' | 'pad1' | 'pad2'. The earlier radio table saved
// { keyboard: 'split' | 'boat1' | 'boat2', pads: ['boat1' | 'boat2', ...] };
// tableFromLegacy reads it so current users keep their mapping. Bot is not
// saved (a reload never starts with a boat that ignores the keys); Reset
// settings returns to the defaults (Keyboard on both boats, pad 1 → boat 1,
// pad 2 → boat 2 = the behaviour before the mapping existed). The boxes are
// always editable: with one boat bound every device still drives it (a hint
// says the mapping applies with two boats), and the saved choice takes effect
// once a second boat is bound.
//
// The boxes have no ids on purpose: they are not registry controls
// (settings-registry.js), so player-prefs.js and the registry checks skip them.
import { setInputMap, DEFAULT_INPUT_MAP, onBindingChange, boundBoats, MAX_PADS } from './controls.js';
import { readPlayerPref, writePlayerPref } from './player-prefs.js';

export const INPUT_MAP_PREF = 'input_map';
export const BOAT_ROWS = 2;
const SOURCES = ['keyboard', 'pad1', 'pad2'];

// The default table: Keyboard on both boats (Split), pad 1 → boat 1, pad 2 → boat 2, no bot.
export function defaultTable() {
  return { boats: [{ src: ['keyboard', 'pad1'], bot: false }, { src: ['keyboard', 'pad2'], bot: false }] };
}

// A table from a saved value or a legacy { keyboard, pads } map; unknown or
// missing parts fall back to the default, a gamepad on both boats stays on boat 1.
export function normalizeTable(v) {
  const def = defaultTable();
  if (v && typeof v === 'object' && Array.isArray(v.boats)) {
    const taken = new Set();
    const boats = def.boats.map((d, i) => {
      const row = v.boats[i];
      const list = Array.isArray(row) ? row : row && Array.isArray(row.src) ? row.src : null;
      if (!list) return { src: [...d.src], bot: false };
      const src = SOURCES.filter((s) => list.includes(s) && (s === 'keyboard' || !taken.has(s)));
      for (const s of src) if (s !== 'keyboard') taken.add(s);
      return { src, bot: !!(row && row.bot) };
    });
    return { boats };
  }
  if (v && typeof v === 'object' && (v.keyboard !== undefined || v.pads !== undefined)) return tableFromLegacy(v);
  return def;
}

// Migration of the radio table's saved value ({ keyboard: 'split' | 'boat1' | 'boat2',
// pads: ['boat1' | 'boat2', ...] }) to the per-boat table.
export function tableFromLegacy(m) {
  const kb = m && m.keyboard;
  const pads = m && Array.isArray(m.pads) ? m.pads : [];
  const boats = [{ src: [], bot: false }, { src: [], bot: false }];
  const keyboard = kb === 'boat1' || kb === 'boat2' ? kb : 'split';
  if (keyboard !== 'boat2') boats[0].src.push('keyboard');
  if (keyboard !== 'boat1') boats[1].src.push('keyboard');
  for (let i = 0; i < MAX_PADS; i++) {
    const p = pads[i] === 'boat1' || pads[i] === 'boat2' ? pads[i] : DEFAULT_INPUT_MAP.pads[i];
    boats[p === 'boat2' ? 1 : 0].src.push('pad' + (i + 1));
  }
  return normalizeTable({ boats: boats.map((b) => b.src) });
}

// The { keyboard, pads } map controls.js routes by.
export function tableToMap(t) {
  const n = normalizeTable(t);
  const kb0 = n.boats[0].src.includes('keyboard'), kb1 = n.boats[1].src.includes('keyboard');
  const keyboard = kb0 && kb1 ? 'split' : kb0 ? 'boat1' : kb1 ? 'boat2' : 'none';
  const pads = Array.from({ length: MAX_PADS }, (_, i) => {
    const s = 'pad' + (i + 1);
    return n.boats[0].src.includes(s) ? 'boat1' : n.boats[1].src.includes(s) ? 'boat2' : 'none';
  });
  return { keyboard, pads };
}

// The saved value: only what differs from the default, or undefined.
export function inputMapPref(v) {
  const n = normalizeTable(v);
  const d = defaultTable();
  if (n.boats.every((b, i) => b.src.join() === d.boats[i].src.join())) return undefined;
  return { boats: n.boats.map((b) => b.src) };
}

// Computer-helm commands that bring the boats to the wanted state.
// wanted[k]: the Bot box of boat row k; actual[k]: true / false from the
// frame's boat state (bh), or undefined when boat k is not bound / not in
// the frame. Pure, for tests.
export function botHelmCommands(wanted, actual) {
  const out = [];
  for (let k = 0; k < BOAT_ROWS; k++) {
    if (actual[k] === undefined) continue;
    if (!!wanted[k] !== !!actual[k]) out.push({ type: 'botHelm', boat: k, on: !!wanted[k] });
  }
  return out;
}

export function setupInputMap(doc = document, storage = globalThis.localStorage) {
  const group = doc.getElementById('input_map_group');
  if (!group) return null;
  const box = (k, src) => Array.from(group.querySelectorAll('input[type="checkbox"]')).find((e) => e.dataset && e.dataset.boat === String(k) && e.dataset.src === src);
  let table = normalizeTable(readPlayerPref(INPUT_MAP_PREF, storage));

  function show() {
    for (let k = 0; k < BOAT_ROWS; k++) {
      for (const s of SOURCES) {
        const el = box(k, s);
        if (!el) continue;
        el.checked = table.boats[k].src.includes(s);
        el.disabled = table.boats[k].bot;
      }
      const bot = box(k, 'bot');
      if (bot) bot.checked = table.boats[k].bot;
    }
  }
  function apply(next, save) {
    table = normalizeTable(next);
    setInputMap(tableToMap(table));
    show();
    if (save) writePlayerPref(INPUT_MAP_PREF, inputMapPref(table), storage);
  }
  function read(changed) {
    const boats = table.boats.map((b, k) => ({ src: SOURCES.filter((s) => { const el = box(k, s); return el ? el.checked : b.src.includes(s); }), bot: (box(k, 'bot') || { checked: b.bot }).checked }));
    // A gamepad drives one boat: the box just ticked wins, the other row loses it.
    if (changed && changed.dataset && changed.checked && changed.dataset.src !== 'keyboard' && changed.dataset.src !== 'bot') {
      const k = Number(changed.dataset.boat);
      boats.forEach((b, j) => { if (j !== k) b.src = b.src.filter((s) => s !== changed.dataset.src); });
    }
    return { boats };
  }
  // The boxes stay editable with any number of boats; with fewer than two
  // the choice is saved but every device drives the one boat, so a hint says
  // when it applies.
  function syncHint(boats) {
    const single = !(boats > 1);
    group.classList.toggle('single', single);
    const hint = doc.getElementById('input_map_hint');
    if (hint) hint.hidden = !single;
  }
  function syncPads() {
    const nav = globalThis.navigator;
    const list = nav && nav.getGamepads ? Array.from(nav.getGamepads() || []).filter((p) => p && p.connected) : [];
    for (const el of group.querySelectorAll('[data-pad-status]')) {
      const p = list[Number(el.dataset.padStatus)];
      el.textContent = p ? 'connected' : 'not connected';
      if (el.parentElement) el.parentElement.title = 'Gamepad ' + (Number(el.dataset.padStatus) + 1) + ': ' + el.textContent;
    }
  }

  apply(table, false);
  group.addEventListener('change', (e) => {
    if (e.target && e.target.type === 'checkbox') apply(read(e.target), true);
  });
  const reset = doc.getElementById('reset_settings');
  if (reset) reset.addEventListener('click', () => apply(defaultTable(), false));
  onBindingChange(syncHint);
  syncHint(boundBoats());
  syncPads();
  if (globalThis.addEventListener) {
    globalThis.addEventListener('gamepadconnected', syncPads);
    globalThis.addEventListener('gamepaddisconnected', syncPads);
  }
  return { apply, table: () => table, botWanted: () => table.boats.map((b) => b.bot) };
}

// Frame hook (main.js): once per frame, send the botHelm commands the table
// wants and the boats do not show yet, at most one batch every 10 frames per
// boat (the answer comes with a later frame). boats: the frame's state.boats;
// own: remote room, the client's own boat ids by boat index, else null
// (local / worker: boat k = state.boats[k]).
export function createBotHelmSync(host, ui) {
  let wait = 0;
  return (boats, own) => {
    if (!ui || !host || host.kind === 'replay' || !Array.isArray(boats)) return;
    if (wait > 0) { wait--; return; }
    const bound = boundBoats();
    const actual = [];
    for (let k = 0; k < BOAT_ROWS; k++) {
      if (k >= bound) { actual.push(undefined); continue; }
      const e = own ? boats.find((b) => b && b.id === own[k]) : boats[k];
      actual.push(e ? !!e.bh : undefined);
    }
    const cmds = botHelmCommands(ui.botWanted(), actual);
    if (!cmds.length) return;
    wait = 10;
    for (const c of cmds) host.command(c);
  };
}
