// Regenerates test/fixtures/golden-race.json on purpose. Run it only when a
// sim change is meant to change results, and say so in the PR:
//   npm run golden:regen        (node --import ./test/register.mjs scripts/golden-race/make-fixture.mjs)
//   [--boats 4] [--ticks 1500] [--out test/fixtures/golden-race.json]
// With --amr it writes the AMR parity cases (amr-cases.mjs) instead, one
// test/fixtures/amr-<name>.json each (the golden race is left alone):
//   npm run golden:regen -- --amr
import '../../test/dom-stub.mjs';
import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordGoldenRace } from './golden.mjs';
import { GOLDEN_BOATS } from './golden.mjs';
import { GOLDEN_TICKS } from './golden.mjs';
import { GOLDEN_SEED } from './golden.mjs';
import { AMR_CASES } from './amr-cases.mjs';
import { recordAmrCase } from './amr-cases.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : def;
};
const nBoats = Number(arg('boats', GOLDEN_BOATS));
const ticks = Number(arg('ticks', GOLDEN_TICKS));
const seed = Number(arg('seed', GOLDEN_SEED));
const out = arg('out', join(root, 'test/fixtures/golden-race.json'));

const log = console.log;
if (process.argv.includes('--amr')) {
  console.log = () => {};
  for (const c of AMR_CASES) {
    const t0 = performance.now();
    const record = recordAmrCase(c);
    const file = join(root, 'test/fixtures/amr-' + c.name + '.json');
    const json = JSON.stringify(record) + '\n';
    writeFileSync(file, json);
    console.log = log;
    console.log(`wrote ${file}: ${record.ticks} ticks, ${record.spawns.length} boats, ${json.length} bytes, coverage ${JSON.stringify(record.golden.coverage)}, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    console.log = () => {};
  }
  console.log = log;
  process.exit(0);
}
console.log = () => {};
const t0 = performance.now();
const record = recordGoldenRace({ nBoats, ticks, seed, onTick: (t) => { if (t % 300 === 0) process.stderr.write(`golden ${t}/${ticks}\n`); } });
console.log = log;
const json = JSON.stringify(record) + '\n';
writeFileSync(out, json);
console.log(`wrote ${out}: ${record.ticks} ticks, ${record.spawns.length} boats, ${record.hashes.length} hashes every ${record.hashEvery} ticks, ${json.length} bytes, coverage ${JSON.stringify(record.golden.coverage)}, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
