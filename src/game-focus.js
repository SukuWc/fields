// Keyboard focus for the race view (Nov 26 idea #27).
//
// The boat listens for keys on the document (controls.js). A clicked HTML
// button, toggle or checkbox used to keep focus, so Enter / Space steered
// the boat AND pressed that control again. Now only text fields (the chat
// box, the player name, textareas) take and keep focus: every other control
// gives focus back as soon as it gets it (select and range inputs after
// their change, so a dropdown or slider drag still works). While a text field
// has focus no key reaches the boat (controls.js typingInControl), and held
// keys are released when typing starts or the window loses focus.
//
// Desktop only (mouse layouts, not bp-touch): while the game does not have
// the keyboard, because a text field is focused or the window lost focus,
// the race view is dimmed and #game_focus_overlay says "Click here to
// control the boat"; a click there blurs the text field and returns the
// keys to the boat. The overlay never shows on load: the window counts as
// focused until a real blur event, so an already focused game is not nagged.

import { TOUCH_UI_QUERY, matches } from './layout.js';

const TEXT_TYPES = new Set(['', 'text', 'search', 'email', 'password', 'url', 'tel', 'number']);

// True for elements that take typed text: they may keep focus.
export function isTextEntry(el) {
  if (!el || !el.tagName) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return !el.readOnly && !el.disabled;
  if (tag !== 'INPUT') return false;
  const type = String(el.type || el.getAttribute && el.getAttribute('type') || '').toLowerCase();
  return TEXT_TYPES.has(type) && !el.readOnly && !el.disabled;
}

// Controls that keep focus until their value changes (a native dropdown or a
// slider drag closes on blur).
export function blursOnChange(el) {
  if (!el || !el.tagName) return false;
  if (el.tagName === 'SELECT') return true;
  return el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'range';
}

// Everything else that can be focused (buttons, checkboxes, radios, links,
// summary, tabindex elements) must not keep focus.
export function dropsFocus(el, doc) {
  if (!el || !el.tagName) return false;
  if (doc && (el === doc.body || el === doc.documentElement)) return false;
  return !isTextEntry(el) && !blursOnChange(el);
}

// Whether the overlay should show.
export function gameUnfocused({ enabled, windowFocused, active }) {
  if (!enabled) return false;
  return !windowFocused || isTextEntry(active);
}

export function setupGameFocus({
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  overlay = doc ? doc.getElementById('game_focus_overlay') : null,
  canvas = doc ? doc.getElementById('sim_canvas') : null,
  // Desktop mouse layouts only; phones and tablets have no keyboard focus to lose.
  enabled = () => !matches(TOUCH_UI_QUERY, win),
  releaseKeys = () => {},
  defer = (f) => setTimeout(f, 0),
} = {}) {
  if (!doc) return null;
  let windowFocused = true;
  let shown = false;

  const active = () => doc.activeElement;
  function update() {
    const on = gameUnfocused({ enabled: enabled(), windowFocused, active: active() });
    if (on === shown) return;
    shown = on;
    if (overlay) overlay.hidden = !on;
    if (doc.body && doc.body.classList) doc.body.classList.toggle('game-unfocused', on);
  }
  function blurLater(el) {
    defer(() => { if (active() === el && el.blur) el.blur(); update(); });
  }

  doc.addEventListener('focusin', (e) => {
    const el = e.target;
    if (dropsFocus(el, doc)) {
      // The click / change still happens; only the focus is given back.
      if (el.blur) el.blur();
    } else if (isTextEntry(el)) {
      releaseKeys();
    }
    update();
  }, true);
  doc.addEventListener('focusout', () => defer(update), true);
  doc.addEventListener('change', (e) => { if (blursOnChange(e.target)) blurLater(e.target); }, true);
  doc.addEventListener('pointerup', (e) => {
    const el = e.target;
    if (el && el.tagName === 'INPUT' && blursOnChange(el)) blurLater(el);
  }, true);

  if (win && win.addEventListener) {
    win.addEventListener('blur', () => { windowFocused = false; releaseKeys(); update(); });
    win.addEventListener('focus', () => { windowFocused = true; update(); });
  }

  function takeControl() {
    const a = active();
    if (a && a !== doc.body && a.blur) a.blur();
    windowFocused = true;
    try { if (win && win.focus) win.focus(); } catch { /* embedded */ }
    update();
  }
  if (overlay) {
    overlay.addEventListener('pointerdown', (e) => {
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      takeControl();
    });
    overlay.addEventListener('click', (e) => { e.stopPropagation(); takeControl(); });
  }
  // A press on the race view itself also returns the keys to the boat (the
  // canvas is not focusable, and the drag-to-pan mousedown stops the
  // browser's own blur).
  if (canvas && canvas.addEventListener) {
    canvas.addEventListener('pointerdown', () => { if (isTextEntry(active())) takeControl(); });
  }
  if (win && win.matchMedia) {
    const mq = win.matchMedia(TOUCH_UI_QUERY);
    if (mq && mq.addEventListener) mq.addEventListener('change', update);
  }
  update();
  return {
    update,
    takeControl,
    get shown() { return shown; },
    get windowFocused() { return windowFocused; },
  };
}
