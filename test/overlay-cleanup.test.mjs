// In-game text overlay cleanup:
// - Boat names: Preferences checkbox (show_boat_names), ON by default
// - Bot debug overlays: Preferences checkbox (bot_aim_point), OFF by default
// - Room mark names: Dev TOML key (mark_names), OFF by default
// - All other in-game text overlays (rule labels, room badges, penalty badges,
//   OCS/STARTED badges, away countdown) are omitted from buildGuides.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildGuides, botAimGuides } from '../src/scene-build.js';
import { View } from '../src/view.js';
import { setting, settingDefault, isReplayDisplaySetting } from '../src/settings-registry.js';
import { DEV_CONFIG_DEFAULTS, parseAndValidateDevConfig, stringifyDevConfig, configFromStored, devClientEffects } from '../src/dev-config.js';
import { applyDevEffects } from '../src/dev-prefs.js';

const MOCK_STATICS = {
  defs: [{ name: 'Alice' }, { name: 'Bob' }],
  bodies: [],
  hulls: [2.2, 2.2],
  marks: [[0, 20]],
  start: { a: { x: -8, y: -20 }, b: { x: 8, y: -20 }, mid: { x: 0, y: -20 }, len: 16, tx: 1, ty: 0, nx: 0, ny: 1 },
  course: {
    n: 2,
    anchors: [{ x: 0, y: 20 }, { x: 0, y: -10 }],
    sides: [1, 1],
    gates: [null, [{ x: -5, y: -10 }, { x: 5, y: -10 }]],
    start: { x: 0, y: -20 },
    fin: { x: 0, y: 10 },
    lapsFinite: true,
  },
  finish: { a: { x: -8, y: 10 }, b: { x: 8, y: 10 }, mid: { x: 0, y: 10 }, len: 16, tx: 1, ty: 0 },
};

const MOCK_STATE = {
  t: 1000,
  boats: [
    { id: 'b0', x: 0, y: 0, ha: 0, aim: [10, 15], pth: [[0, 0], [10, 15]], pl: 18, zn: [[5, 5, 4, 15, 5, 6]] },
    { id: 'b1', x: 4, y: 0, ha: 0 },
  ],
  bt: [],
  mk: [[0, 20]],
  aw: [12, 0],
  start: { st: 'ocs', clock: 5, t0: 1 },
  course: { display: 0, rounded: [], c: [{ x: 0, y: 20 }, [{ x: -5, y: -10 }, { x: 5, y: -10 }]], view: { index: 0, midDeg: 0, rounded: false } },
  finish: { next: true },
  br: [['b0', 'b1']],
  mr: [['b0', 'b1']],
  pair: [{ a: 'b0', b: 'b1', r: 10, k: 'b', ln: [] }],
  pen: {
    boats: [{ i: 'b0', c: 1, t: { sh: 0, pd: 90, dir: 1, left: 270 } }],
    cleared: [{ i: 'b1', c: 0 }],
  },
};

function labelTexts(guides) {
  return guides
    .filter((g) => g.type === 'label')
    .flatMap((g) => (g.lines ? g.lines.map((l) => l.text) : [g.text]));
}

test('defaults: Preferences checkboxes and Dev TOML mark_names', () => {
  assert.equal(setting('show_boat_names').panel, 'player');
  assert.equal(settingDefault('show_boat_names'), true);
  assert.equal(setting('bot_aim_point').panel, 'player');
  assert.equal(settingDefault('bot_aim_point'), false);
  assert.equal(setting('mark_names').panel, 'dev');
  assert.equal(settingDefault('mark_names'), false);
  assert.equal(DEV_CONFIG_DEFAULTS.mark_names, false);
  assert.equal('bot_aim_point' in DEV_CONFIG_DEFAULTS, false);
  assert.ok(isReplayDisplaySetting('show_boat_names'));
  assert.ok(isReplayDisplaySetting('bot_aim_point'));
  assert.ok(isReplayDisplaySetting('mark_names'));

  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /id="show_boat_names"[^>]*>Boat names/);
  assert.match(html, /id="bot_aim_point"[^>]*>Bot debug overlays/);
  assert.doesNotMatch(html, /id="show_rule_labels"/);
});

test('default View shows only boat names; all other in-game text overlays are hidden', () => {
  const view = new View();
  assert.equal(view.show_boat_names, true);
  assert.equal(view.bot_aim_point, false);
  assert.equal(view.mark_names, false);

  const guides = buildGuides(MOCK_STATE, MOCK_STATICS, view);
  assert.deepEqual(labelTexts(guides), ['Alice', 'Bob']);
  // Non-text geometry still renders (start dashes, finish dashes, penalty arc, ROW line).
  assert.ok(guides.some((g) => g.type === 'rule'), 'ROW line kept');
  assert.ok(guides.some((g) => g.type === 'guide'), 'course/penalty geometry kept');
});

test('toggling show_boat_names off hides boat names too', () => {
  const view = new View();
  view.input_show_boat_names(false);
  const guides = buildGuides(MOCK_STATE, MOCK_STATICS, view);
  assert.deepEqual(labelTexts(guides), []);
});

test('toggling bot_aim_point on shows bot debug overlays and their labels', () => {
  const view = new View();
  view.input_show_boat_names(false);
  view.input_bot_aim_point(true);
  const guides = buildGuides(MOCK_STATE, MOCK_STATICS, view);
  const texts = labelTexts(guides);
  assert.ok(texts.includes('danger zone'), JSON.stringify(texts));
  assert.ok(texts.includes('18 m'), JSON.stringify(texts));
  assert.ok(botAimGuides(MOCK_STATE.boats, view).length > 0);
});

test('Dev TOML mark_names = true shows mark, gate, start/RC/PIN and finish labels (not OCS/rules/penalties)', () => {
  const parsed = parseAndValidateDevConfig('mark_names = true\n');
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.config.mark_names, true);
  assert.match(stringifyDevConfig(DEV_CONFIG_DEFAULTS), /(^|\n)mark_names = false/);

  const view = new View();
  view.input_show_boat_names(false);
  applyDevEffects(devClientEffects(parsed.config), { view });
  assert.equal(view.mark_names, true);

  const guides = buildGuides(MOCK_STATE, MOCK_STATICS, view);
  const texts = labelTexts(guides);
  assert.ok(texts.includes('START LINE'), JSON.stringify(texts));
  assert.ok(texts.includes('RC'), JSON.stringify(texts));
  assert.ok(texts.includes('PIN'), JSON.stringify(texts));
  assert.ok(texts.includes('NEXT 1 · port'), JSON.stringify(texts));
  assert.ok(texts.includes('GATE 2'), JSON.stringify(texts));
  assert.ok(texts.includes('NEXT FINISH'), JSON.stringify(texts));
  // Non-mark overlays remain hidden even when mark_names is on.
  assert.ok(!texts.includes('OCS — return'), JSON.stringify(texts));
  assert.ok(!texts.includes('CLEARED'), JSON.stringify(texts));
  assert.ok(!texts.some((t) => /MARK-ROOM|BOUNDARY ROOM|Rule 10|CW /.test(t)), JSON.stringify(texts));
});

test('stored fields.devConfig with legacy bot_aim_point loads cleanly without error', () => {
  const { config } = configFromStored({ bot_aim_point: true, ladder_lines: false }, null, null);
  assert.equal(config.ladder_lines, false);
  assert.equal(config.mark_names, false);
  assert.equal('bot_aim_point' in config, false);
});
