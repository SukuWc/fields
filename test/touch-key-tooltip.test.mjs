// Idea #26: hovering a touch control with a mouse names the keyboard key(s)
// that do the same thing, read from the live key bindings (controls.js).
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { keyName, keysForTouchKey, touchKeyTooltip } = await import('../src/touch-controls.js');
const { keyBindings } = await import('../src/controls.js');

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const buttons = [...html.matchAll(/<button[^>]*class="[^"]*tc-btn[^"]*"[^>]*>/g)].map((m) => {
  const tag = m[0];
  const attr = (n) => { const a = tag.match(new RegExp(n + '="([^"]*)"')); return a ? a[1] : null; };
  return { dataset: { key: attr('data-key') }, getAttribute: (n) => attr(n) };
});

test('key names', () => {
  assert.equal(keyName(37), '←');
  assert.equal(keyName(32), 'Space');
  assert.equal(keyName(13), 'Enter');
  assert.equal(keyName(81), 'Q');
  assert.equal(keyName(188), ',');
});

test('every touch button maps to a bound key in the one-boat layout', () => {
  const one = keyBindings(1, 'split');
  assert.equal(buttons.length, 9);
  for (const b of buttons) {
    const keys = keysForTouchKey(Number(b.dataset.key), one);
    assert.deepEqual(keys, [Number(b.dataset.key)], b.getAttribute('aria-label'));
  }
});

test('tooltips name the key from the bindings', () => {
  const one = keyBindings(1, 'split');
  const tip = (k) => touchKeyTooltip(buttons.find((b) => b.dataset.key === String(k)), one);
  assert.equal(tip(37), 'Steer left — keyboard: ← (hold)');
  assert.equal(tip(39), 'Steer right — keyboard: → (hold)');
  assert.equal(tip(38), 'Head up — keyboard: ↑ (hold)');
  assert.equal(tip(40), 'Bear away — keyboard: ↓ (hold)');
  assert.equal(tip(32), 'Autopilot — keyboard: Space');
  assert.equal(tip(13), 'Tack — keyboard: Enter');
  assert.equal(tip(81), 'Penalty turn counter-clockwise — keyboard: Q');
  assert.equal(tip(69), 'Penalty turn clockwise — keyboard: E');
  assert.equal(tip(88), 'Depower toggle — keyboard: X');
});

test('with no boat bound the tooltip still names the one-boat key', () => {
  assert.equal(touchKeyTooltip(buttons.find((b) => b.dataset.key === '13'), []), 'Tack — keyboard: Enter');
});

test('a second key bound to the same command is listed too', () => {
  const list = keyBindings(1, 'split').concat([{ type: 'KEYDOWN', activation_key: 84, prohibition_key: -1, command: { type: 'tack', boat: 0 } }]);
  assert.deepEqual(keysForTouchKey(13, list), [13, 84]);
  assert.equal(touchKeyTooltip(buttons.find((b) => b.dataset.key === '13'), list), 'Tack — keyboard: Enter / T');
});

test('index.html styles the tooltip', () => {
  assert.match(html, /\.tc-key-tip \{/);
});
