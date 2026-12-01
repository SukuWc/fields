// Settings drawer tabs: one pane, three tabs. The Dev tab is always shown;
// it does not depend on dev view (backtick / ?dev=1).
//   Preferences  #player_panel  this page's preferences (player-prefs.js saves them)
//   Dev     #dev_panel     this page's TOML preferences (dev-prefs.js)
//   Room    #admin_panel   the room's TOML settings (room-config.js / controls.js)
// The active tab is #settings[data-tab]; CSS hides the other panes. The last
// tab is remembered in this browser (localStorage 'fields.settingsTab').
const STORE_KEY = 'fields.settingsTab';
export const SETTINGS_TABS = ['player', 'dev', 'room'];
const TABS = SETTINGS_TABS;

export function setupSettingsTabs(doc = document) {
  const root = doc.getElementById('settings');
  const bar = doc.getElementById('settings_tabs');
  if (!root || !bar) return null;
  const buttons = Array.from(bar.querySelectorAll('[data-tab]'));
  const visibleTabs = () => buttons.filter((b) => !b.hidden).map((b) => b.dataset.tab).filter((t) => TABS.includes(t));
  const select = (tab, remember) => {
    const shown = visibleTabs();
    if (!shown.includes(tab)) tab = shown[0] || 'player';
    root.dataset.tab = tab;
    for (const b of buttons) {
      const on = b.dataset.tab === tab;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    }
    if (remember) { try { localStorage.setItem(STORE_KEY, tab); } catch { /* no storage */ } }
  };
  for (const b of buttons) b.addEventListener('click', () => select(b.dataset.tab, true));
  bar.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault(); e.stopPropagation();
    const shown = visibleTabs();
    if (!shown.length) return;
    const i = Math.max(0, shown.indexOf(root.dataset.tab));
    const next = shown[(i + (e.key === 'ArrowRight' ? 1 : shown.length - 1)) % shown.length];
    select(next, true);
    const btn = buttons.find((b) => b.dataset.tab === next);
    if (btn) btn.focus();
  });
  let stored = null;
  try { stored = localStorage.getItem(STORE_KEY); } catch { /* no storage */ }
  select(stored || 'player', false);
  return { select };
}
