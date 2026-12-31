// Dev TOML gust_outlines (off by default): the pale cyan 1σ ellipse around
// each live gust column is drawn only when gust_outlines = true.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGuides, buildScene } from '../src/scene-build.js';
import { View } from '../src/view.js';
import { setting, settingDefault, isReplayDisplaySetting } from '../src/settings-registry.js';
import {
  DEV_CONFIG_DEFAULTS, DEV_DISPLAY_KEYS, parseAndValidateDevConfig, stringifyDevConfig, configFromStored, devClientEffects,
} from '../src/dev-config.js';
import { applyDevEffects } from '../src/dev-prefs.js';
import { GUST_OUTLINE_COLOR, GUST_OUTLINE_STEPS, gustGuidesFromState } from '../src/gusts.js';

const GUST = [[0, 10, 4, 12, 0, 1], [-15, -5, 3, 9, 0.2, 0.98]];
const STATE = { t: 1000, boats: [{ id: 'b0', x: 0, y: 0, ha: 0 }], bt: [], gust: GUST };
const STATICS = { defs: [{ name: 'Alice' }], bodies: [], hulls: [2.2], marks: [] };

const outlineCount = (guides) => guides.filter((g) => g.type === 'guide' && g.color === GUST_OUTLINE_COLOR).length;

test('gust_outlines defaults to false (registry, Dev TOML, View, replay Dev TOML)', () => {
  assert.equal(setting('gust_outlines').panel, 'dev');
  assert.equal(settingDefault('gust_outlines'), false);
  assert.equal(DEV_CONFIG_DEFAULTS.gust_outlines, false);
  assert.equal(new View().gust_outlines, false);
  assert.ok(isReplayDisplaySetting('gust_outlines'));
  assert.ok(DEV_DISPLAY_KEYS.includes('gust_outlines'));
  const text = stringifyDevConfig(DEV_CONFIG_DEFAULTS);
  assert.match(text, /(^|\n)gust_outlines = false/);
  assert.match(text, /# gust_outlines \(default false\)/);
  assert.match(stringifyDevConfig(DEV_CONFIG_DEFAULTS, { keys: DEV_DISPLAY_KEYS }), /(^|\n)gust_outlines = false/);
  // A saved document from before the key takes the default (off).
  assert.equal(configFromStored({ ladder_lines: false }, null, null).config.gust_outlines, false);
});

test('default view hides the gust outlines; gust_outlines = true draws them', () => {
  const expected = gustGuidesFromState(GUST).length;
  assert.equal(expected, 2 * GUST_OUTLINE_STEPS);
  assert.equal(outlineCount(buildGuides(STATE, STATICS, new View())), 0);
  assert.equal(outlineCount(buildGuides(STATE, STATICS, null)), 0);
  assert.equal(outlineCount(buildScene(STATE, STATICS, new View()).guides), 0);

  const parsed = parseAndValidateDevConfig('gust_outlines = true\n');
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.config.gust_outlines, true);
  const view = new View();
  applyDevEffects(devClientEffects(parsed.config), { view });
  assert.equal(view.gust_outlines, true);
  assert.equal(outlineCount(buildGuides(STATE, STATICS, view)), expected);
  assert.equal(outlineCount(buildScene(STATE, STATICS, view).guides), expected);

  // Apply back to false hides them again, live (same view object).
  const off = parseAndValidateDevConfig('gust_outlines = false\n');
  applyDevEffects(devClientEffects(off.config), { view });
  assert.equal(view.gust_outlines, false);
  assert.equal(outlineCount(buildGuides(STATE, STATICS, view)), 0);
});

test('gust_outlines must be true or false', () => {
  const bad = parseAndValidateDevConfig('gust_outlines = 1\n');
  assert.match(String(bad.error), /gust_outlines must be true or false/);
});
