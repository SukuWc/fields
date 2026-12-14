// Prints the state hash after every tick of a replay record (default: the
// golden race) on the backend in SIM_BACKEND, as JSON:
//   { backend, ticks, hashes: [{ t, all, field, boats, wind, race }], checked, firstMismatch }
// The wasm parity test (test/wasm-parity.test.mjs) runs it once per backend
// and compares the lists tick by tick. --coverage adds `coverage` (what the
// refinement grid did, amr-cases.mjs AmrMeter), measured on this backend.
//   SIM_BACKEND=wasm node --import ./test/register.mjs scripts/golden-race/tick-hashes.mjs [--fixture f] [--ticks n] [--coverage]
import '../../test/dom-stub.mjs';
import { readFileSync } from 'node:fs';
import { simBackend } from '../../src/sim-backend-node.js';
import { ReplayStepper } from '../../src/replay-stepper.js';
import { hashCoreState } from '../../src/state-hash.js';
import { AmrMeter } from './amr-cases.mjs';

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i >= 0 ? process.argv[i + 1] : d; };
const fixture = arg('fixture', new URL('../../test/fixtures/golden-race.json', import.meta.url));
const record = JSON.parse(readFileSync(fixture, 'utf8'));
const limit = Math.min(record.ticks, Number(arg('ticks', record.ticks)));
const log = console.log;
console.log = () => {};
const stepper = new ReplayStepper(record);
const meter = process.argv.includes('--coverage') ? new AmrMeter() : null;
const hashes = [];
for (let t = 1; t <= limit; t++) {
  if (stepper.step() === null) break;
  if (meter) meter.sample(stepper.core);
  hashes.push({ t, ...hashCoreState(stepper.core, stepper.hashVersion) });
}
console.log = log;
process.stdout.write(JSON.stringify({ backend: simBackend.name, ticks: hashes.length, hashes, checked: stepper.checked, firstMismatch: stepper.firstMismatch, ...(meter ? { coverage: meter.result() } : {}) }));
