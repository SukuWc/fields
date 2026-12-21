// Phase 4: browser/worker sim backend selection, URL resolution, WASM
// loading via fetch, and client ReplayHost parity on sim_core.wasm.
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIM_BACKENDS } from '../src/sim-backend.js';
import { getRootBackend } from '../src/sim-backend.js';
import { rootBackendName } from '../src/sim-backend.js';
import { setRootBackend } from '../src/sim-backend.js';
import { simBackendFromQuery } from '../src/sim-backend-browser.js';
import { defaultWasmUrl } from '../src/sim-backend-browser.js';
import { installBrowserBackend } from '../src/sim-backend-browser.js';
import { ReplayHost } from '../src/replay-host.js';
import { ReplayStepper } from '../src/replay-stepper.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM_PATH = join(ROOT, 'sim-core', 'pkg', 'sim_core.wasm');
const HAS_WASM = existsSync(WASM_PATH);

test('simBackendFromQuery parses query, env fallback, and defaults to js', () => {
  assert.equal(simBackendFromQuery(''), 'js');
  assert.equal(simBackendFromQuery('?simBackend=wasm'), 'wasm');
  assert.equal(simBackendFromQuery('?simBackend=wasm-ref'), 'wasm-ref');
  assert.equal(simBackendFromQuery('?simBackend=wasm-fused'), 'wasm-fused');
  assert.equal(simBackendFromQuery('?simBackend=unknown'), 'js');
  assert.equal(simBackendFromQuery('', 'wasm'), 'wasm');
  assert.equal(simBackendFromQuery('?simBackend=js', 'wasm'), 'js');
  assert.equal(simBackendFromQuery('?simBackend=bogus', 'wasm-ref'), 'wasm-ref');
  assert.ok(SIM_BACKENDS.includes('wasm'));
});

test('defaultWasmUrl resolves sim_core.wasm for dev, Pages, preview, and Coolify bases', () => {
  assert.equal(defaultWasmUrl('/', 'http://localhost:5173/?replay=1'), 'http://localhost:5173/sim_core.wasm');
  assert.equal(defaultWasmUrl('/fields/', 'https://sukuwc.github.io/fields/?simBackend=wasm'), 'https://sukuwc.github.io/fields/sim_core.wasm');
  assert.equal(defaultWasmUrl('/fields/pr-preview/pr-42/', 'https://sukuwc.github.io/fields/pr-preview/pr-42/'), 'https://sukuwc.github.io/fields/pr-preview/pr-42/sim_core.wasm');
  assert.equal(defaultWasmUrl('/play/', 'https://sailzone.app/play/?replay=abc'), 'https://sailzone.app/play/sim_core.wasm');
  assert.equal(defaultWasmUrl('/play', 'https://sailzone.app/play/'), 'https://sailzone.app/play/sim_core.wasm');
});

test('installBrowserBackend loads sim_core.wasm via fetch, handles errors, and resets to js', { skip: !HAS_WASM }, async () => {
  const prev = getRootBackend();
  try {
    const raw = readFileSync(WASM_PATH);
    const bytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    let fetchedUrl = null;
    const mockFetch = async (url) => {
      fetchedUrl = url;
      return { ok: true, status: 200, arrayBuffer: async () => bytes.slice(0) };
    };

    const r1 = await installBrowserBackend('wasm', { wasmUrl: 'https://sailzone.app/play/sim_core.wasm', fetchImpl: mockFetch });
    assert.equal(fetchedUrl, 'https://sailzone.app/play/sim_core.wasm');
    assert.equal(r1.name, 'wasm');
    assert.equal(rootBackendName(), 'wasm');

    const r2 = await installBrowserBackend('wasm-ref', { bytes: bytes.slice(0) });
    assert.equal(r2.name, 'wasm-ref');
    assert.equal(rootBackendName(), 'wasm-ref');

    await assert.rejects(
      () => installBrowserBackend('wasm', { wasmUrl: 'https://example.test/missing.wasm', fetchImpl: async () => ({ ok: false, status: 404 }) }),
      /404/
    );

    const r3 = await installBrowserBackend('js');
    assert.equal(r3.name, 'js');
    assert.equal(rootBackendName(), 'js');
  } finally {
    setRootBackend(prev);
  }
});

test('ReplayHost (client on-page) with simBackend=wasm loads and reports backend=wasm', { skip: !HAS_WASM }, async () => {
  const prev = getRootBackend();
  const quietLog = console.log;
  const quietInfo = console.info;
  console.log = () => {};
  console.info = () => {};
  try {
    const record = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/replay-europe-1-mww066n9-1.json'), 'utf8'));
    const raw = readFileSync(WASM_PATH);
    const wasmBytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const host = new ReplayHost(record.id, {
      fetchRecord: async () => record,
      worker: false,
      scan: false,
      simBackend: 'wasm',
      wasmBytes,
    });
    const info = await host.ready;
    assert.equal(info.backend, 'wasm');
    assert.equal(info.mode, 'replay');
    host.terminate();

    // Full replay parity under the installed browser wasm backend
    const stepper = new ReplayStepper(record);
    const res = stepper.run();
    assert.equal(res.firstMismatch, null);
    assert.equal(res.finalHash.all, record.finalHash.all);
  } finally {
    console.log = quietLog;
    console.info = quietInfo;
    setRootBackend(prev);
  }
});
