// Idea #27: only text fields keep keyboard focus, keys never steer while
// typing, and desktop dims the race view while the boat lacks the keys
// (src/game-focus.js, controls.js keysStayInField / releaseAllKeys).
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const { isTextEntry, dropsFocus, blursOnChange, gameUnfocused, setupGameFocus } = await import('../src/game-focus.js');
const { keysStayInField, releaseAllKeys, bindKeys, setVirtualKey, heldCommands } = await import('../src/controls.js');

const el = (tagName, extra = {}) => ({ tagName, type: '', blur() { this.blurred = true; if (this.doc && this.doc.activeElement === this) this.doc.activeElement = this.doc.body; }, ...extra });

test('text fields take typed keys; buttons and toggles do not', () => {
  assert.ok(isTextEntry(el('INPUT', { type: 'text' })));
  assert.ok(isTextEntry(el('INPUT', { type: '' })));
  assert.ok(isTextEntry(el('INPUT', { type: 'search' })));
  assert.ok(isTextEntry(el('TEXTAREA')));
  assert.ok(isTextEntry(el('DIV', { isContentEditable: true })));
  assert.ok(!isTextEntry(el('INPUT', { type: 'text', disabled: true })));
  for (const t of ['checkbox', 'radio', 'button', 'submit', 'range']) assert.ok(!isTextEntry(el('INPUT', { type: t })), t);
  assert.ok(!isTextEntry(el('BUTTON')));
  assert.ok(blursOnChange(el('SELECT')) && blursOnChange(el('INPUT', { type: 'range' })));
  assert.ok(dropsFocus(el('BUTTON')) && dropsFocus(el('INPUT', { type: 'checkbox' })) && dropsFocus(el('A')));
  assert.ok(!dropsFocus(el('INPUT', { type: 'text' })) && !dropsFocus(el('SELECT')));
});

test('boat keys stay out of text fields only (checkboxes no longer swallow them)', () => {
  assert.ok(keysStayInField(el('INPUT', { type: 'text' })));
  assert.ok(keysStayInField(el('TEXTAREA')));
  assert.ok(keysStayInField(el('SELECT')));
  assert.ok(!keysStayInField(el('INPUT', { type: 'checkbox' })));
  assert.ok(!keysStayInField(el('BUTTON')));
  assert.ok(!keysStayInField(null));
});

test('releaseAllKeys lets go of held keys', () => {
  bindKeys(1);
  setVirtualKey(37, true);
  assert.equal(heldCommands().length, 1);
  releaseAllKeys();
  assert.equal(heldCommands().length, 0);
  bindKeys(0);
});

test('overlay rule: desktop only, text focus or window blur', () => {
  const text = el('INPUT', { type: 'text' });
  assert.equal(gameUnfocused({ enabled: true, windowFocused: true, active: null }), false);
  assert.equal(gameUnfocused({ enabled: true, windowFocused: true, active: text }), true);
  assert.equal(gameUnfocused({ enabled: true, windowFocused: false, active: null }), true);
  assert.equal(gameUnfocused({ enabled: false, windowFocused: false, active: text }), false);
});

function fakeTarget() {
  const h = {};
  return {
    h,
    addEventListener(t, f) { (h[t] ||= []).push(f); },
    fire(t, e = {}) { for (const f of h[t] || []) f({ cancelable: true, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...e }); },
  };
}
function fakeDom() {
  const classes = new Set();
  const doc = fakeTarget();
  doc.body = { tagName: 'BODY', classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } };
  doc.documentElement = { tagName: 'HTML' };
  doc.activeElement = doc.body;
  const win = fakeTarget();
  win.focus = () => {};
  const overlay = fakeTarget(); overlay.hidden = true;
  const canvas = fakeTarget();
  const focus = (e) => { e.doc = doc; doc.activeElement = e; doc.fire('focusin', { target: e }); };
  return { doc, win, overlay, canvas, classes, focus };
}

test('a clicked button gives focus back at once; a text field keeps it', () => {
  const d = fakeDom();
  let released = 0;
  setupGameFocus({ ...d, enabled: () => true, releaseKeys: () => released++, defer: (f) => f() });
  const btn = el('BUTTON');
  d.focus(btn);
  assert.ok(btn.blurred);
  assert.equal(d.doc.activeElement, d.doc.body);
  const box = el('INPUT', { type: 'checkbox' });
  d.focus(box);
  assert.ok(box.blurred);
  const sel = el('SELECT');
  d.focus(sel);
  assert.ok(!sel.blurred, 'a dropdown keeps focus while open');
  d.doc.fire('change', { target: sel });
  assert.ok(sel.blurred, 'and gives it back after the change');
  const chat = el('INPUT', { type: 'text' });
  d.focus(chat);
  assert.ok(!chat.blurred);
  assert.equal(released, 1, 'typing releases held boat keys');
});

test('desktop: no overlay on load; dims while typing or blurred; a click returns control', () => {
  const d = fakeDom();
  const gf = setupGameFocus({ ...d, enabled: () => true, defer: (f) => f() });
  assert.equal(gf.shown, false, 'an already focused game is not nagged on load');
  assert.equal(d.overlay.hidden, true);
  const chat = el('INPUT', { type: 'text' });
  d.focus(chat);
  assert.equal(gf.shown, true);
  assert.equal(d.overlay.hidden, false);
  assert.ok(d.classes.has('game-unfocused'));
  d.overlay.fire('pointerdown');
  assert.ok(chat.blurred, 'the click blurs the text field');
  assert.equal(gf.shown, false);
  assert.equal(d.overlay.hidden, true);
  d.win.fire('blur');
  assert.equal(gf.shown, true, 'window blur dims');
  d.win.fire('focus');
  assert.equal(gf.shown, false);
  // A press on the race view also hands the keys back.
  const chat2 = el('INPUT', { type: 'text' });
  d.focus(chat2);
  d.canvas.fire('pointerdown');
  assert.ok(chat2.blurred);
  assert.equal(gf.shown, false);
});

test('touch layouts never show the overlay', () => {
  const d = fakeDom();
  const gf = setupGameFocus({ ...d, enabled: () => false, defer: (f) => f() });
  d.focus(el('INPUT', { type: 'text' }));
  d.win.fire('blur');
  assert.equal(gf.shown, false);
  assert.equal(d.overlay.hidden, true);
});

test('index.html has the overlay; main.js wires it with releaseAllKeys', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /id="game_focus_overlay"[^>]*hidden/);
  assert.match(html, /Click here to control the boat/);
  const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.match(main, /setupGameFocus\(\{ releaseKeys: releaseAllKeys \}\)/);
});

test('chat: a typed message keeps the focus in the box', () => {
  const src = fs.readFileSync(new URL('../src/chat-panel.js', import.meta.url), 'utf8');
  assert.match(src, /e\.submitter === send/);
  assert.match(src, /input\.focus\(\)/);
});
