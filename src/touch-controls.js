// Touch controls for boat 1, docked to the bottom of the screen (35% of its height).
//
// Each button presses the same key code the keyboard uses for players[0]
// (see autokeybind in controls.js), through setVirtualKey, so the boat
// behaves exactly as with the keyboard. Hold buttons stay pressed while a
// finger is down (pointer capture, one pointer set per button, so several
// buttons can be held at once). Tap buttons press on touch and release on
// lift, like a key.
//
// Default: on for phones, small windows and touch-only devices (the same
// media query as the mobile settings menu), off otherwise. That device
// default is the checkbox's markup default, so the URL only carries
// touch=1 / touch=0 when it differs, and Reset settings returns to it.
// Precedence: ?touch= wins, then a saved player preference, then the device
// default. An explicit choice (URL, saved value, or a real click) is not
// replaced when the window is resized or the pointer type changes. A page
// with no explicit choice follows the media query, including across resize.

import { setVirtualKey, keyBindings, currentKeyBindings, onBindingChange } from './controls.js';
import { PREFS_KEY } from './player-prefs.js';

import { TOUCH_DEVICE_QUERY, TABLET_QUERY, PHONE_QUERY } from './layout.js';
export { TABLET_QUERY, PHONE_QUERY };
export const TOUCH_DEFAULT_QUERY = TOUCH_DEVICE_QUERY;
// Plan M10: a touch tablet (at least 769 x 600) gets the desktop zones and
// always the overlay controls; anything smaller is a phone.

// Overlay is the only touch layout (Classic removed 2026-11-05).
export const TOUCH_LAYOUTS = ['overlay'];
export function normalizeTouchLayout(v) { return 'overlay'; }

const STOP_EVENTS = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'touchstart', 'touchmove', 'touchend', 'mousedown', 'mousemove', 'mouseup', 'wheel', 'click', 'dblclick', 'contextmenu'];

// True when this load already chose Touch controls (a saved pref; the URL
// never carries preferences).
export function touchChoiceIsExplicit(win = window) {
  try {
    const raw = win.localStorage && win.localStorage.getItem(PREFS_KEY);
    const o = raw ? JSON.parse(raw) : null;
    if (o && Object.prototype.hasOwnProperty.call(o, 'touch')) return true;
  } catch { /* no storage or bad JSON */ }
  return false;
}

// Desktop key tooltips (idea #26): hovering a touch control with a mouse
// names the keyboard key(s) that do the same thing. Each button presses its
// data-key through setVirtualKey, so the keys come from the live binding
// list (controls.js keyBindings): the button's own key plus any other key
// bound to the same command.
const KEY_NAMES = { 13: 'Enter', 32: 'Space', 37: '←', 38: '↑', 39: '→', 40: '↓', 188: ',', 190: '.', 191: '/' };
export function keyName(code) {
  if (KEY_NAMES[code]) return KEY_NAMES[code];
  if ((code >= 65 && code <= 90) || (code >= 48 && code <= 57)) return String.fromCharCode(code);
  return 'key ' + code;
}
const sameCommand = (a, b) => !!a && !!b && a.type === b.type && a.boat === b.boat && a.dir === b.dir;
// Key codes that do what pressing `code` does under `bindings`; [] when the
// key is not bound (no boat to drive).
export function keysForTouchKey(code, bindings) {
  const own = bindings.find((b) => b.activation_key === code);
  if (!own) return [];
  const keys = [code];
  for (const b of bindings) {
    if (b.type === own.type && sameCommand(b.command, own.command) && !keys.includes(b.activation_key)) keys.push(b.activation_key);
  }
  return keys;
}
// Tooltip text for a touch button: "Tack — keyboard: Enter". With no boat
// bound yet it uses the one-boat layout the buttons will drive.
export function touchKeyTooltip(button, bindings) {
  const code = Number(button.dataset.key);
  let keys = keysForTouchKey(code, bindings);
  if (!keys.length) keys = keysForTouchKey(code, keyBindings(1, 'boat1'));
  if (!keys.length) return '';
  const label = String(button.getAttribute('aria-label') || '').replace(/\s*\(hold\)\s*$/, '');
  const hold = bindings.concat(keyBindings(1, 'boat1')).find((b) => b.activation_key === code);
  const tail = hold && hold.type === 'PRESSED' ? ' (hold)' : '';
  return (label ? label + ' — ' : '') + 'keyboard: ' + keys.map(keyName).join(' / ') + tail;
}

function setupKeyTooltips(doc, panel, buttons) {
  if (!doc.createElement) return null;
  const tip = doc.createElement('div');
  tip.id = 'tc_key_tip';
  tip.className = 'tc-key-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  (doc.body || panel).appendChild(tip);
  let over = null;
  const place = (button) => {
    tip.textContent = touchKeyTooltip(button, currentKeyBindings());
    if (!tip.textContent) { tip.hidden = true; return; }
    tip.hidden = false;
    const r = button.getBoundingClientRect();
    const w = tip.offsetWidth || 0, h = tip.offsetHeight || 0;
    const vw = (doc.documentElement && doc.documentElement.clientWidth) || 0;
    let x = r.left + r.width / 2 - w / 2;
    if (vw) x = Math.max(4, Math.min(vw - w - 4, x));
    tip.style.left = Math.round(x) + 'px';
    tip.style.top = Math.round(Math.max(4, r.top - h - 6)) + 'px';
  };
  for (const button of buttons) {
    button.addEventListener('pointerenter', (e) => {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      over = button; place(button);
    });
    button.addEventListener('pointerleave', () => { if (over === button) { over = null; tip.hidden = true; } });
  }
  onBindingChange(() => { if (over) place(over); });
  return tip;
}

export function setupTouchControls(doc = document, win = window) {
  const box = doc.getElementById('touch');
  const panel = doc.getElementById('touch_controls');
  if (!box || !panel) return;

  const mq = win.matchMedia && win.matchMedia(TOUCH_DEFAULT_QUERY);
  const deviceDefault = !!(mq && mq.matches);
  box.defaultChecked = deviceDefault;
  box.checked = deviceDefault;

  const buttons = Array.from(panel.querySelectorAll('[data-key]'));
  const held = new Map(buttons.map((b) => [b, new Set()]));

  function release(button) {
    const pointers = held.get(button);
    if (!pointers.size) return;
    pointers.clear();
    button.classList.remove('pressed');
    setVirtualKey(Number(button.dataset.key), false);
  }

  for (const button of buttons) {
    const key = Number(button.dataset.key);
    const pointers = held.get(button);
    button.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try { button.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointer */ }
      const first = pointers.size === 0;
      pointers.add(e.pointerId);
      if (first) {
        button.classList.add('pressed');
        setVirtualKey(key, true);
      }
    });
    const up = (e) => {
      if (!pointers.delete(e.pointerId)) return;
      if (pointers.size === 0) {
        button.classList.remove('pressed');
        setVirtualKey(key, false);
      }
    };
    button.addEventListener('pointerup', up);
    button.addEventListener('pointercancel', up);
    button.addEventListener('lostpointercapture', up);
  }

  // Nothing on the panel reaches the canvas or document-level listeners, and
  // no long-press menu, selection or double-tap zoom.
  for (const type of STOP_EVENTS) {
    panel.addEventListener(type, (e) => {
      e.stopPropagation();
      if (type === 'contextmenu' || type === 'dblclick' || type === 'touchstart' || type === 'touchmove') {
        if (e.cancelable) e.preventDefault();
      }
    }, { passive: false });
  }

  const tip = setupKeyTooltips(doc, panel, buttons);

  function apply(on) {
    doc.body.classList.toggle('touch-on', !!on);
    panel.hidden = !on;
    if (!on) buttons.forEach(release);
    if (!on && tip) tip.hidden = true;
    // The canvas box changes; renderer.js resizes from it (ResizeObserver),
    // and a resize event covers browsers without one.
    win.dispatchEvent(new Event('resize'));
  }

  // Overlay-only: Classic grid is gone; every touch layout is the see-through
  // Overlay controls over a full-height map (phones, tablets, and the Touch
  // controls checkbox on larger screens). The panel stays hidden until apply().
  if (!doc.body.classList.contains('tc-overlay')) {
    doc.body.classList.add('tc-overlay');
    win.dispatchEvent(new Event('resize'));
  }

  // A real click pins the choice. Restoring saved prefs also dispatches
  // change, but those are not trusted; they are pinned via touchChoiceIsExplicit.
  let pinned = touchChoiceIsExplicit(win);
  box.addEventListener('change', (e) => {
    if (e && e.isTrusted) pinned = true;
    apply(box.checked);
  });
  if (mq && mq.addEventListener) mq.addEventListener('change', () => {
    if (pinned) return;
    const on = !!mq.matches;
    if (box.checked === on) return;
    box.checked = on;
    apply(on);
  });
  win.addEventListener('blur', () => buttons.forEach(release));
  apply(box.checked);
  return { apply, get pinned() { return pinned; } };
}
