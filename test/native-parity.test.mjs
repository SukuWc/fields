// Phase 6 native backend: the sim-core crate compiled for the host as a
// Node-API addon (sim-core-native/, SIM_BACKEND=native) must give the same
// state as the JS reference on every tick of the golden race and of the
// AMR start-bunch case, with both kernels (native, native-ref).
//
// The addon (sim-core-native/pkg/sim_core_native.node) comes from
// `npm run build:native` and is not committed (it is platform-specific).
// Without it, these tests are SKIPPED with a warning, so a checkout that
// only builds sim_core.wasm still passes; when SIM_BACKEND=native is set
// explicitly, a missing addon fails instead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ADDON = process.env.SIM_CORE_NATIVE || join(ROOT, 'sim-core-native/pkg/sim_core_native.node');

let skip = false;
if (!existsSync(ADDON)) {
  const msg = `sim_core_native.node is not built (${ADDON}): NATIVE PARITY NOT TESTED. Run \`npm run build:native\`.`;
  if ((process.env.SIM_BACKEND || '').startsWith('native')) assert.fail(msg);
  console.warn('\n' + '!'.repeat(80) + '\n' + msg + '\n' + '!'.repeat(80) + '\n');
  skip = msg;
}

function tickHashes(backend, fixture) {
  const args = fixture ? ['--fixture', fixture] : [];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', join(ROOT, 'test/register.mjs'), join(ROOT, 'scripts/golden-race/tick-hashes.mjs'), ...args], {
      cwd: ROOT, env: { ...process.env, SIM_BACKEND: backend }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`${backend}: exit ${code}\n${err}`));
      else resolve(JSON.parse(out));
    });
  });
}

function assertParity(name, fixture, js, runs) {
  assert.equal(js.backend, 'js');
  assert.equal(js.ticks, fixture.ticks);
  for (const run of [js, ...runs]) {
    assert.equal(run.firstMismatch, null, `${name}: ${run.backend} differs from the fixture at ${JSON.stringify(run.firstMismatch)}`);
    assert.equal(run.checked, fixture.hashes.length, `${name}: ${run.backend} checked ${run.checked} fixture hashes`);
    assert.equal(run.ticks, js.ticks);
  }
  for (const run of runs) {
    for (let i = 0; i < js.hashes.length; i++) {
      const a = js.hashes[i];
      const b = run.hashes[i];
      if (a.all !== b.all) {
        const parts = ['field', 'boats', 'wind', 'race'].filter((k) => a[k] !== b[k]);
        assert.fail(`${name}: ${run.backend} diverges from JS at tick ${a.t} (${parts.join(', ')})`);
      }
    }
  }
}

const CASES = [
  ['golden race', null, 'test/fixtures/golden-race.json'],
  ['AMR case start-bunch', 'test/fixtures/amr-start-bunch.json', 'test/fixtures/amr-start-bunch.json'],
];

for (const [name, fixtureArg, fixtureFile] of CASES) {
  test(`native matches JS on every tick of the ${name} (both kernels)`, { skip, timeout: 600000 }, async () => {
    const fixture = JSON.parse(readFileSync(join(ROOT, fixtureFile), 'utf8'));
    const [js, fused, ref] = await Promise.all([
      tickHashes('js', fixtureArg && join(ROOT, fixtureArg)),
      tickHashes('native', fixtureArg && join(ROOT, fixtureArg)),
      tickHashes('native-ref', fixtureArg && join(ROOT, fixtureArg)),
    ]);
    assert.equal(fused.backend, 'native');
    assert.equal(ref.backend, 'native-ref');
    assertParity(name, fixture, js, [fused, ref]);
  });
}

test('SIM_BACKEND=native without the addon fails with a build hint', { skip: skip ? false : 'addon present' }, () => {
  const r = spawnSync(process.execPath, ['--import', join(ROOT, 'test/register.mjs'), '-e', "import('./src/sim-backend-node.js')"], {
    cwd: ROOT, env: { ...process.env, SIM_BACKEND: 'native', SIM_CORE_NATIVE: join(ROOT, 'does-not-exist.node') }, encoding: 'utf8',
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /npm run build:native/);
});
