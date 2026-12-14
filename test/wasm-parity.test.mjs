// Native sim core phase 1: the WASM root lattice (sim-core/, SIM_BACKEND=wasm)
// must give the same state as the JS reference on every tick of the golden
// race. The golden race refines (AMR, domainTrack): refined domains stay on
// JS and read and write the WASM root through view cells, so the hashes
// cover the root lattice, the root/fine coupling in both directions, and
// boats and wind fed by the root flow.
//
// sim_core.wasm comes from `npm run build:wasm` (also the npm prebuild).
// Without it, and with no Rust toolchain to build it, the parity tests are
// SKIPPED with a warning; if Rust is there, a failing build fails the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWasmRootBackend } from '../src/sim-core-wasm.js';
import { FIELDS } from '../src/sim-core-wasm.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM = join(ROOT, 'sim-core/pkg/sim_core.wasm');

function ensureWasm() {
  if (existsSync(WASM)) return null;
  const hasRust = spawnSync('sh', ['-c', 'command -v rustup'], { encoding: 'utf8' }).status === 0
    || existsSync(join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'bin', 'rustup'));
  if (!hasRust) {
    const msg = 'sim_core.wasm is not built and no Rust toolchain (rustup) is installed: WASM PARITY NOT TESTED. Run `npm run build:wasm`.';
    console.warn('\n' + '!'.repeat(80) + '\n' + msg + '\n' + '!'.repeat(80) + '\n');
    return msg;
  }
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/build-sim-core.mjs')], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, 'npm run build:wasm failed:\n' + r.stderr);
  return null;
}
const skip = ensureWasm() || false;

function tickHashes(backend) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', join(ROOT, 'test/register.mjs'), join(ROOT, 'scripts/golden-race/tick-hashes.mjs')], {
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

test('wasm root lattice matches JS on every tick of the golden race (both kernels)', { skip, timeout: 600000 }, async () => {
  const fixture = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/golden-race.json'), 'utf8'));
  const [js, fused, ref] = await Promise.all([tickHashes('js'), tickHashes('wasm-fused'), tickHashes('wasm-ref')]);
  assert.equal(js.backend, 'js');
  assert.equal(fused.backend, 'wasm');
  assert.equal(ref.backend, 'wasm-ref');
  assert.equal(js.ticks, fixture.ticks);
  for (const run of [js, fused, ref]) {
    assert.equal(run.firstMismatch, null, `${run.backend} differs from the fixture at ${JSON.stringify(run.firstMismatch)}`);
    assert.equal(run.checked, fixture.hashes.length, `${run.backend} checked ${run.checked} fixture hashes`);
  }
  for (const run of [fused, ref]) {
    assert.equal(run.ticks, js.ticks);
    for (let i = 0; i < js.hashes.length; i++) {
      const a = js.hashes[i];
      const b = run.hashes[i];
      if (a.all !== b.all) {
        const parts = ['field', 'boats', 'wind', 'race'].filter((k) => a[k] !== b[k]);
        assert.fail(`${run.backend} diverges from JS at tick ${a.t} (${parts.join(', ')})`);
      }
    }
  }
});

test('views are re-acquired after memory.grow and lattices have no size cap', { skip }, async () => {
  const backend = await createWasmRootBackend(readFileSync(WASM));
  const a = backend.createRootLattice(64, 32);
  a.v[FIELDS.indexOf('rho')][100] = 1.25;
  a.barrier[7] = 1;
  const before = backend.memory.buffer;
  // 1600 x 800 x 21 doubles is about 215 MB: forces memory.grow.
  const big = backend.createRootLattice(1600, 800);
  assert.notEqual(backend.memory.buffer, before, 'memory grew');
  assert.equal(a.v[0].buffer, backend.memory.buffer, 'old lattice views re-acquired');
  assert.equal(a.v[FIELDS.indexOf('rho')][100], 1.25);
  assert.equal(a.barrier[7], 1);
  assert.equal(big.v[0].length, 1600 * 800);
  big.v[0][1600 * 800 - 1] = 3;
  assert.equal(big.v[0][1600 * 800 - 1], 3);
  big.free();
  a.free();
});
