import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEV_CONFIG_DEFAULTS, DEV_CONFIG_KEYS, DEV_DISPLAY_KEYS,
  parseAndValidateDevConfig, stringifyDevConfig, devClientEffects, configFromStored,
} from '../src/dev-config.js';
import { settingDefault } from '../src/settings-registry.js';
import { FlowTracers, tracerCountFor } from '../src/flow-tracers.js';
import { collectNonDefaultPaths, highlightTomlHtml } from '../src/toml-highlight.js';

const expected = {
  tracer_count: 250,
  tracer_life_s: 8,
  tracer_tail_s: 3,
  tracer_width_px: 2,
  tracer_opacity: 0.5,
};

test('Dev TOML flow tracer defaults apply to live sessions and replays without a non-default highlight', () => {
  for (const [k, v] of Object.entries(expected)) assert.equal(DEV_CONFIG_DEFAULTS[k], v, k);
  assert.equal(settingDefault('tracers'), 250);
  assert.equal(settingDefault('tracerLife'), 8);
  assert.equal(settingDefault('tracerTail'), 3);

  for (const keys of [DEV_CONFIG_KEYS, DEV_DISPLAY_KEYS]) {
    const base = stringifyDevConfig(DEV_CONFIG_DEFAULTS, { keys });
    for (const [k, v] of Object.entries(expected)) {
      assert.ok(base.split(String.fromCharCode(10)).includes(k + ' = ' + v), k);
    }
    for (const text of [base, Object.entries(expected).map(([k, v]) => k + ' = ' + v).join(String.fromCharCode(10))]) {
      const p = parseAndValidateDevConfig(text);
      assert.equal(p.error, undefined);
      assert.equal(p.warnings, undefined);
      assert.deepEqual([...collectNonDefaultPaths(p.config, DEV_CONFIG_DEFAULTS)], []);
      assert.equal(highlightTomlHtml(text, DEV_CONFIG_DEFAULTS, p.config).includes('toml-nondefault'), false);
    }
  }

  for (const stored of [configFromStored(null, null, null).config, parseAndValidateDevConfig('').config]) {
    const fx = devClientEffects(stored);
    assert.equal(fx.tracerCount, 250);
    assert.equal(fx.tracerLife, 8);
    assert.equal(fx.tracerTail, 3);
    assert.equal(fx.tracerWidthPx, 2);
    assert.equal(fx.tracerOpacity, 0.5);
    for (const touch of [false, true]) {
      for (const [w, h] of [[50, 100], [100, 200], [400, 800]]) {
        assert.equal(tracerCountFor(w, h, { touch, override: fx.tracerCount }), 250);
      }
    }
  }
  const pool = new FlowTracers();
  assert.equal(pool.count, 250);
  assert.equal(pool.lifetime, 8);
  assert.equal(pool.tail, 3);
});

test('an explicit tracer_count of 0 still means automatic and is marked as non-default', () => {
  const p = parseAndValidateDevConfig('tracer_count = 0');
  assert.equal(p.error, undefined);
  assert.equal(p.config.tracer_count, 0);
  assert.equal(devClientEffects(p.config).tracerCount, null);
  assert.deepEqual([...collectNonDefaultPaths(p.config, DEV_CONFIG_DEFAULTS)], ['tracer_count']);
  assert.equal(configFromStored({ ...DEV_CONFIG_DEFAULTS, tracer_count: 0 }, null, null).config.tracer_count, 0);
  assert.equal(tracerCountFor(100, 200, { override: 0 }), 2200);
  assert.equal(tracerCountFor(100, 200, { touch: true, override: 0 }), 924);
});
