// Issue #18: the tab title; issue #25: the room wind readout on the minimap is
// always shown (never hidden), direction included, on every layout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const landing = readFileSync(new URL('../apps/landing/index.html', import.meta.url), 'utf8');
const minimap = readFileSync(new URL('../src/minimap.js', import.meta.url), 'utf8');

test('tab title on every HTML entry point', () => {
  for (const page of [html, landing]) {
    assert.match(page, /<title>SailZone · Tactical Sailboat Racing<\/title>/);
    assert.doesNotMatch(page, /New webpage/);
  }
});

test('room wind readout: never hidden, direction shown on every layout', () => {
  const tag = html.match(/<div class="mm-wind"[^>]*>/)[0];
  assert.doesNotMatch(tag, /\shidden/);
  assert.match(html, /<span class="mm-wind-dir">—°<\/span>/);
  assert.doesNotMatch(html, /\.mm-wind\[hidden\]/);
  assert.doesNotMatch(html, /\.mm-wind-dir \{ display: none; \}/);
  assert.doesNotMatch(html, /\.mm-wind[^{]*\{[^}]*display: none/);
  assert.doesNotMatch(minimap, /windEl\.hidden/);
  // Phone round map: outside the circle (fixed, under it), so the map never covers it.
  assert.match(html, /\.bp-phone #minimap:not\(\.mm-open\) \.mm-wind \{\n\s+position: fixed;/);
  assert.match(html, /\.bp-phone-landscape #minimap:not\(\.mm-open\) \.mm-wind \{/);
  // Collapsed compact desktop: the map hides, the readout does not.
  assert.doesNotMatch(html, /\.bp-desktop-compact body:not\(\.mm-expanded\) #hud_grid #minimap \{ display: none; \}/);
});
