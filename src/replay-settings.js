// Replay session UI for the settings drawer: hide every control that is
// not a display / visual preference (src/settings-registry.js
// REPLAY_DISPLAY_SETTING_IDS). The Room tab is hidden; the Dev TOML is
// filtered separately in dev-prefs.js.
import { SETTINGS } from './settings-registry.js';
import { isReplayDisplaySetting } from './settings-registry.js';

/** Mark the settings drawer as a replay session and hide non-display prefs. */
export function applyReplaySettingsView(doc = document) {
  const root = doc.getElementById('settings');
  if (root) root.classList.add('replay-session');
  if (doc.body) doc.body.classList.add('replay-session');

  const roomTab = doc.getElementById('settings_tab_room');
  const roomPanel = doc.getElementById('admin_panel');
  if (roomTab) {
    roomTab.hidden = true;
    roomTab.setAttribute('aria-hidden', 'true');
  }
  if (roomPanel) roomPanel.hidden = true;
  if (root && root.dataset.tab === 'room') {
    root.dataset.tab = 'player';
    const playerTab = doc.getElementById('settings_tab_player');
    const bar = doc.getElementById('settings_tabs');
    if (bar) {
      for (const b of bar.querySelectorAll('[data-tab]')) {
        const on = b === playerTab;
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
      }
    }
  }

  for (const s of SETTINGS) {
    if (s.panel !== 'player' || s.control === false) continue;
    if (isReplayDisplaySetting(s)) continue;
    const el = doc.getElementById(s.id);
    const row = el && el.closest && el.closest('.setting-row');
    if (row) row.hidden = true;
  }
  const map = doc.getElementById('input_map_group');
  if (map) map.hidden = true;
  const panel = doc.getElementById('player_panel');
  if (panel) {
    for (const fs of panel.querySelectorAll('fieldset.pref-group')) {
      const rows = [...fs.querySelectorAll('.setting-row, .input-map-grid')];
      if (rows.length && rows.every((row) => row.hidden || row.closest('[hidden]'))) fs.hidden = true;
    }
  }
}
