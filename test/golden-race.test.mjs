// Golden full race (native sim core plan, phase 0): re-simulates the checked-in
// race (test/fixtures/golden-race.json: 4 boats, 1 500 ticks, a state hash of
// field, boats, wind and race every 30 ticks) on the current sim backend and
// asserts every stored hash matches. A sim change that alters results fails
// here on purpose: if the change is intended, regenerate the fixture with
// `npm run golden:regen` and say so in the PR.
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReplayStepper } from '../src/replay-stepper.js';
import { CoverageMeter } from '../scripts/golden-race/golden.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const record = JSON.parse(readFileSync(join(root, 'test/fixtures/golden-race.json'), 'utf8'));

test('golden race fixture covers boats, hashes and refinement', () => {
  assert.ok(record.golden, 'golden block');
  assert.ok(record.spawns.length >= 4, 'at least 4 boats');
  assert.ok(record.ticks >= 1500, 'at least 1500 ticks');
  assert.equal(record.hashEvery, 30);
  assert.equal(record.hashes.length, Math.floor(record.ticks / record.hashEvery));
  for (const h of record.hashes) for (const k of ['all', 'field', 'boats', 'wind', 'race']) assert.match(h[k], /^[0-9a-f]{16}$/, k);
  assert.ok(record.golden.coverage.maxDomains > 0, 'refinement domains');
  assert.ok(record.golden.coverage.domainChanges > 0, 'domainTrack moved domains');
});

test('golden race re-simulates bit-identically on the current backend', () => {
  const log = console.log;
  console.log = () => {};
  let res;
  const meter = new CoverageMeter();
  try {
    const stepper = new ReplayStepper(record);
    while (!stepper.done) {
      // step() returns the tick's frame, or null once the race is over.
      if (stepper.step() !== null) meter.sample(stepper.core);
    }
    res = { hashes: stepper.hashes, finalHash: stepper.finalHash, firstMismatch: stepper.firstMismatch, checked: stepper.checked };
  } finally {
    console.log = log;
  }
  const m = res.firstMismatch;
  if (m) {
    const want = record.hashes.find((h) => h.t === m.t) || record.finalHash;
    const got = res.hashes.find((h) => h.t === m.t) || res.finalHash;
    const parts = ['field', 'boats', 'wind', 'race'].filter((k) => want && got && want[k] !== got[k]);
    assert.fail(`first mismatch at tick ${m.t} (${parts.join(', ') || 'all'}): want ${m.want}, got ${m.got}. If the sim change is intended, run npm run golden:regen.`);
  }
  assert.equal(res.checked, record.hashes.length, 'every stored hash checked');
  assert.equal(res.finalHash.all, record.finalHash.all, 'final hash');
  assert.deepEqual(meter.result(), record.golden.coverage, 'same refinement coverage');
});
