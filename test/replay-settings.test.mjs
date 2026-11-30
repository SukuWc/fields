// Replay session: the Preferences drawer hides non-display settings, and
// the Dev TOML is reduced to display keys.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SETTINGS } from '../src/settings-registry.js';
import { isReplayDisplaySetting } from '../src/settings-registry.js';
import { REPLAY_DISPLAY_SETTING_IDS } from '../src/settings-registry.js';
import { applyReplaySettingsView } from '../src/replay-settings.js';
import { DEV_CONFIG_DEFAULTS } from '../src/dev-config.js';
import { DEV_DISPLAY_KEYS } from '../src/dev-config.js';
import { DEV_CONFIG_KEYS } from '../src/dev-config.js';
import { DEV_TOML_FIELDS } from '../src/dev-config.js';
import { stringifyDevConfig } from '../src/dev-config.js';

test('display settings are the visual ones: field, tracers, contrast, camera, overlays', () => {
  const shown = [...REPLAY_DISPLAY_SETTING_IDS].sort();
  assert.ok(shown.includes('camera_follow'));
  assert.ok(shown.includes('field_plane'));
  assert.ok(shown.includes('show_field'));
  assert.ok(shown.includes('contrastSlider'));
  assert.ok(shown.includes('tracers'));
  assert.ok(shown.includes('boat_trails'));
  for (const id of ['touch', 'gamepad', 'vibrate', 'autopilot_drag', 'boat_name',
    'autopilot_holdoff_ms', 'autopilotKp', 'rudderMax', 'perf', 'scenario_selector', 'windAngle']) {
    assert.equal(isReplayDisplaySetting(id), false, id + ' is not a display pref');
  }
  for (const s of SETTINGS) {
    assert.equal(isReplayDisplaySetting(s), REPLAY_DISPLAY_SETTING_IDS.has(s.id));
  }
});

test('the replay Dev TOML omits autopilot and rudder keys, keeps tracers and contrast', () => {
  for (const k of ['autopilot_kp', 'autopilot_ki', 'autopilot_kd', 'autopilot_holdoff_ms', 'rudder_max_deg', 'rudder_max_force_n', 'perf_overlay']) {
    assert.ok(!DEV_DISPLAY_KEYS.includes(k), k);
  }
  for (const k of ['flow_tracers', 'tracer_count', 'contrast', 'plot', 'boat_trails', 'ghost_boat', 'ladder_lines']) {
    assert.ok(DEV_DISPLAY_KEYS.includes(k), k);
  }
  const text = stringifyDevConfig(DEV_CONFIG_DEFAULTS, { keys: DEV_DISPLAY_KEYS });
  assert.match(text, /flow_tracers/);
  assert.match(text, /contrast/);
  assert.doesNotMatch(text, /autopilot_kp/);
  assert.doesNotMatch(text, /rudder_max_deg/);
  assert.ok(DEV_DISPLAY_KEYS.length < DEV_CONFIG_KEYS.length);
  assert.ok(DEV_TOML_FIELDS.every((f) => DEV_CONFIG_KEYS.includes(f.key)));
});

function el(id, { tag = 'input', hidden = false, parent } = {}) {
  const node = {
    id,
    tagName: tag.toUpperCase(),
    hidden,
    dataset: {},
    classList: { _s: new Set(), add(c) { this._s.add(c); }, contains(c) { return this._s.has(c); } },
    attributes: {},
    children: [],
    parent: null,
    setAttribute(k, v) { this.attributes[k] = v; },
    closest(sel) {
      if (sel === '.setting-row' && this.className && this.className.includes('setting-row')) return this;
      if (sel === '[hidden]' && this.hidden) return this;
      return this.parent && this.parent.closest ? this.parent.closest(sel) : (this.parent && sel === '.setting-row' && this.parent.className && this.parent.className.includes('setting-row') ? this.parent : null);
    },
  };
  if (parent) { node.parent = parent; parent.children.push(node); }
  return node;
}

test('applyReplaySettingsView hides controls, input mapping and the Room tab', () => {
  const byId = new Map();
  const put = (node) => { byId.set(node.id, node); return node; };
  const settings = put(el('settings', { tag: 'div' }));
  settings.dataset.tab = 'room';
  const body = { classList: { _s: new Set(), add(c) { this._s.add(c); }, contains(c) { return this._s.has(c); } } };
  const bar = put(el('settings_tabs', { tag: 'div' }));
  const playerTab = put(el('settings_tab_player', { tag: 'button' }));
  playerTab.dataset.tab = 'player';
  const roomTab = put(el('settings_tab_room', { tag: 'button' }));
  roomTab.dataset.tab = 'room';
  bar.querySelectorAll = (sel) => sel === '[data-tab]' ? [playerTab, roomTab] : [];
  const roomPanel = put(el('admin_panel', { tag: 'div' }));
  const playerPanel = put(el('player_panel', { tag: 'div' }));
  const viewFs = el('view_group', { tag: 'fieldset' });
  viewFs.className = 'pref-group';
  viewFs.querySelectorAll = (sel) => {
    if (sel === '.setting-row, .input-map-grid') return viewFs._rows;
    return [];
  };
  const ctrlFs = el('ctrl_group', { tag: 'fieldset' });
  ctrlFs.className = 'pref-group';
  ctrlFs.querySelectorAll = (sel) => {
    if (sel === '.setting-row, .input-map-grid') return ctrlFs._rows;
    return [];
  };
  const camRow = el('camera_follow_row', { tag: 'label' });
  camRow.className = 'setting-row';
  const cam = put(el('camera_follow'));
  cam.closest = (sel) => sel === '.setting-row' ? camRow : null;
  camRow.children = [cam];
  const touchRow = el('touch_row', { tag: 'label' });
  touchRow.className = 'setting-row';
  const touch = put(el('touch'));
  touch.closest = (sel) => sel === '.setting-row' ? touchRow : (sel === '[hidden]' && touchRow.hidden ? touchRow : null);
  touchRow.children = [touch];
  viewFs._rows = [camRow];
  ctrlFs._rows = [touchRow];
  const map = put(el('input_map_group', { tag: 'fieldset' }));
  map.className = 'pref-group';
  map.querySelectorAll = () => [el('grid', { tag: 'div' })];
  playerPanel.querySelectorAll = (sel) => sel === 'fieldset.pref-group' ? [viewFs, ctrlFs, map] : [];

  const doc = {
    body,
    getElementById: (id) => byId.get(id) || null,
  };
  applyReplaySettingsView(doc);
  assert.ok(settings.classList.contains('replay-session'));
  assert.ok(body.classList.contains('replay-session'));
  assert.equal(roomTab.hidden, true);
  assert.equal(roomPanel.hidden, true);
  assert.equal(settings.dataset.tab, 'player');
  assert.notEqual(camRow.hidden, true);
  assert.equal(touchRow.hidden, true);
  assert.equal(map.hidden, true);
  assert.equal(ctrlFs.hidden, true);
  assert.notEqual(viewFs.hidden, true);
});
