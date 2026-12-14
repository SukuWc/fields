// Statistics of the A/B bench (scripts/ab-bench/stats.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { quantile } from '../scripts/ab-bench/stats.mjs';
import { summary } from '../scripts/ab-bench/stats.mjs';
import { mannWhitney } from '../scripts/ab-bench/stats.mjs';
import { bootstrapRatioCI } from '../scripts/ab-bench/stats.mjs';
import { compare } from '../scripts/ab-bench/stats.mjs';

test('quantiles and summary', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  const s = summary([5, 1, 3, 2, 4]);
  assert.equal(s.median, 3);
  assert.equal(s.iqr, 2);
  assert.equal(s.p95, 4.8);
});

test('Mann-Whitney: identical samples are not significant, separated ones are', () => {
  const a = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
  assert.ok(mannWhitney(a, a.slice()).p > 0.9);
  const b = a.map((x) => x + 20);
  const r = mannWhitney(a, b);
  assert.equal(r.U, 0);
  assert.ok(r.p < 0.001, String(r.p));
});

test('bootstrap CI is reproducible and brackets the ratio', () => {
  const a = [20, 21, 19, 22, 20, 21, 20, 19];
  const b = [10, 10.5, 9.5, 11, 10, 10.5, 10, 9.5];
  const ci = bootstrapRatioCI(a, b);
  assert.deepEqual(ci, bootstrapRatioCI(a, b));
  assert.ok(ci[0] > 1.7 && ci[1] < 2.3, ci.join(' '));
});

test('compare: verdicts', () => {
  const a = [20, 21, 19, 22, 20, 21, 20, 19, 20, 21];
  assert.equal(compare(a, a.slice()).verdict, 'no significant difference');
  assert.equal(compare(a, a.map((x) => x / 2)).verdict, 'B faster');
  assert.equal(compare(a, a.map((x) => x * 2)).verdict, 'B slower');
});
