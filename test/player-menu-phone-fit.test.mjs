// Player menu on phones: the bottom instrument panel has the fixed readout
// height (162 px) and overflow: hidden. After joining, the "Add second player"
// row pushed the Bots / Add bot row below the panel, off screen. While the
// Player menu is open the phone panel now grows with its content, and
// instrument-panel.js publishes the grown height as --ph-h so the touch
// controls stay above it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../src/instrument-panel.js', import.meta.url), 'utf8');

test('phones: the Player menu panel grows with its content instead of clipping the bots row', () => {
  assert.match(html, /\.bp-phone:not\(\.bp-phone-landscape\) #instrument_panel\[data-mode="player"\] \{\s*height: auto; min-height: calc\(162px \+ env\(safe-area-inset-bottom\)\);\s*max-height: calc\(100dvh[^;]+;\s*\}/);
  assert.match(html, /\.bp-phone-landscape #instrument_panel\[data-mode="player"\] \{\s*height: auto; min-height: 162px;\s*max-height: calc\(100dvh[^;]+;\s*\}/);
  // flex column so the menu can shrink and scroll once the panel hits its max height
  assert.match(html, /\.bp-phone #instrument_panel\[data-mode="player"\] \{ display: flex; flex-direction: column; \}/);
  assert.match(html, /\.bp-phone #instrument_panel\[data-mode="player"\] \.instr-player \{ flex: 0 1 auto; min-height: 0; max-height: none; overflow-y: auto; \}/);
});

test('phones: the grown Player menu height is published as --ph-h and reset in other modes', () => {
  assert.match(js, /root\.dataset\.mode !== PLAYER\) \{ body\.style\.removeProperty\('--ph-h'\)/);
  assert.match(js, /body\.style\.setProperty\('--ph-h'/);
  assert.match(js, /new win\.ResizeObserver\(publishPhoneHeight\)\.observe\(root\)/);
  assert.match(js, /attributeFilter: \['data-mode'\]/);
});
