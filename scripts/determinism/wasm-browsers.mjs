// Phase 4 browser WASM parity harness: runs full replay fixtures (golden race
// and live recorded race, boats included) in Node (js + wasm) and in Chromium,
// Firefox and WebKit (Playwright) loading sim_core.wasm over HTTP via
// installBrowserBackend, plus a real browser Web Worker check.
//
//   npm run build:wasm
//   npx playwright install chromium firefox webkit   (once)
//   npm run parity:browsers -- [--engines chromium,firefox,webkit] [--backends wasm] [--fixtures path1,path2] [--out dir]
import '../../test/dom-stub.mjs';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename } from 'node:path';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { ReplayStepper } from '../../src/replay-stepper.js';
import { setRootBackend } from '../../src/sim-backend.js';
import { installWasmBackend } from '../../src/sim-backend-node.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : def;
};

const defaultFixtures = [
  join(root, 'test', 'fixtures', 'golden-race.json'),
  join(root, 'test', 'fixtures', 'replay-europe-1-mww066n9-1.json'),
];
const fixturePaths = arg('fixtures', null)
  ? String(arg('fixtures')).split(',').filter(Boolean).map((p) => resolve(root, p))
  : defaultFixtures;
const engines = String(arg('engines', 'chromium,firefox,webkit')).split(',').filter(Boolean);
const backends = String(arg('backends', 'wasm')).split(',').filter(Boolean);
const outDir = arg('out', join(tmpdir(), 'fields-wasm-parity'));
const wasmPath = join(root, 'sim-core', 'pkg', 'sim_core.wasm');
const CHUNK = 150;

if (!existsSync(wasmPath)) {
  console.error('sim-core/pkg/sim_core.wasm not found; run `npm run build:wasm` first.');
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });

function compareHashes(ref, got) {
  if (!got || !got.finalHash) return { ok: false, reason: 'missing finalHash' };
  if (got.firstMismatch) return { ok: false, reason: `fixture mismatch at t=${got.firstMismatch.t}` };
  if (ref.hashes.length !== got.hashes.length) {
    return { ok: false, reason: `hash count ${got.hashes.length} != ${ref.hashes.length}` };
  }
  for (let i = 0; i < ref.hashes.length; i++) {
    const a = ref.hashes[i];
    const b = got.hashes[i];
    if (a.t !== b.t || a.all !== b.all || a.boats !== b.boats || a.wind !== b.wind || a.rules !== b.rules || a.amr !== b.amr) {
      const diffs = ['boats', 'wind', 'rules', 'amr', 'all'].filter((k) => a[k] !== b[k]);
      return { ok: false, reason: `diverged at t=${b.t} (${diffs.join(',')})` };
    }
  }
  if (ref.finalHash.all !== got.finalHash.all) {
    return { ok: false, reason: `finalHash ${got.finalHash.all} != ${ref.finalHash.all}` };
  }
  return { ok: true, reason: null };
}

async function runNodeFixture(record, backend) {
  const quietLog = console.log;
  const quietInfo = console.info;
  console.log = () => {};
  console.info = () => {};
  try {
    if (backend === 'js') setRootBackend(null);
    else await installWasmBackend(backend);
    const t0 = performance.now();
    const s = new ReplayStepper(record);
    const r = s.run();
    const ms = performance.now() - t0;
    return {
      backend,
      ticks: record.ticks,
      msPerTick: Math.round((ms / Math.max(1, record.ticks)) * 100) / 100,
      firstMismatch: r.firstMismatch,
      hashes: r.hashes,
      finalHash: r.finalHash,
    };
  } finally {
    console.log = quietLog;
    console.info = quietInfo;
    setRootBackend(null);
  }
}

const fixtures = fixturePaths.map((p) => ({
  name: basename(p, '.json'),
  path: p,
  record: JSON.parse(readFileSync(p, 'utf8')),
}));

console.log(`[parity:browsers] Node reference (${fixtures.map((f) => f.name).join(', ')})...`);
const nodeRefs = {};
const rows = [];
for (const fx of fixtures) {
  const jsRes = await runNodeFixture(fx.record, 'js');
  const wasmRes = await runNodeFixture(fx.record, 'wasm');
  const cmp = compareHashes(jsRes, wasmRes);
  nodeRefs[fx.name] = { js: jsRes, wasm: wasmRes };
  rows.push({
    engine: 'node',
    version: process.version,
    fixture: fx.name,
    backend: 'js',
    ticks: jsRes.ticks,
    msPerTick: jsRes.msPerTick,
    finalHash: jsRes.finalHash.all,
    matchesNode: true,
    worker: '-',
  });
  rows.push({
    engine: 'node',
    version: process.version,
    fixture: fx.name,
    backend: 'wasm',
    ticks: wasmRes.ticks,
    msPerTick: wasmRes.msPerTick,
    finalHash: wasmRes.finalHash.all,
    matchesNode: cmp.ok,
    worker: '-',
    error: cmp.reason || undefined,
  });
  if (!cmp.ok) {
    console.error(`Node wasm vs js mismatch on ${fx.name}: ${cmp.reason}`);
    process.exit(1);
  }
}

// Build browser main-thread and worker bundles
const [entryBuild, workerBuild] = await Promise.all([
  build({
    entryPoints: [join(here, 'wasm-browser-entry.mjs')],
    bundle: true, format: 'iife', write: false, platform: 'browser', target: 'es2020', logLevel: 'warning',
  }),
  build({
    entryPoints: [join(here, 'wasm-worker-entry.mjs')],
    bundle: true, format: 'iife', write: false, platform: 'browser', target: 'es2020', logLevel: 'warning',
  }),
]);
const entryJs = entryBuild.outputFiles[0].text;
const workerJs = workerBuild.outputFiles[0].text;
const wasmBytes = readFileSync(wasmPath);

// Serve HTML, bundles, and sim_core.wasm over HTTP so browsers exercise real fetch() + application/wasm.
const server = createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><title>wasm-parity</title><script src="/entry.js"></script>');
  } else if (req.url === '/entry.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
    res.end(entryJs);
  } else if (req.url === '/replay-worker.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
    res.end(workerJs);
  } else if (req.url === '/sim_core.wasm') {
    res.writeHead(200, { 'content-type': 'application/wasm' });
    res.end(wasmBytes);
  } else {
    res.writeHead(404);
    res.end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

async function runEngine(name) {
  const pw = await import('playwright');
  const browser = await pw[name].launch();
  const outRows = [];
  try {
    const version = browser.version();
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(baseUrl + '/');
    if (errors.length) throw new Error(`${name}: ${errors.join('; ')}`);

    // Real Web Worker check on the first fixture
    const workerRes = await page.evaluate(
      ({ workerUrl, record, wasmUrl }) => window.__wasmParity.testWorker(workerUrl, record, wasmUrl, 'wasm'),
      { workerUrl: baseUrl + '/replay-worker.js', record: fixtures[0].record, wasmUrl: baseUrl + '/sim_core.wasm' }
    );
    const workerOk = workerRes && workerRes.backend === 'wasm' && workerRes.frames >= 3;

    for (const fx of fixtures) {
      for (const backend of backends) {
        await page.evaluate(({ b, u }) => window.__wasmParity.setBackend(b, u), { b: backend, u: baseUrl + '/sim_core.wasm' });
        await page.evaluate((rec) => window.__wasmParity.start(rec), fx.record);
        let done = false;
        while (!done) {
          const st = await page.evaluate((n) => window.__wasmParity.step(n), CHUNK);
          done = st.done;
        }
        const res = await page.evaluate(() => window.__wasmParity.result());
        const cmp = compareHashes(nodeRefs[fx.name].js, res);
        console.log(`[${name} ${version}] ${fx.name} (${backend}): ${cmp.ok ? 'OK' : 'FAIL ' + cmp.reason}  hash=${res.finalHash && res.finalHash.all}  ${res.msPerTick} ms/tick`);
        outRows.push({
          engine: name,
          version,
          fixture: fx.name,
          backend: res.backend,
          ticks: res.ticks,
          msPerTick: res.msPerTick,
          finalHash: res.finalHash ? res.finalHash.all : null,
          matchesNode: cmp.ok,
          worker: workerOk ? 'OK' : 'FAIL',
          error: cmp.reason || undefined,
        });
      }
    }
  } finally {
    await browser.close();
  }
  return outRows;
}

const t0 = Date.now();
try {
  const engineResults = await Promise.all(engines.map((e) => runEngine(e)));
  for (const r of engineResults) rows.push(...r);
} finally {
  server.close();
}

const summary = {
  wallSeconds: Math.round((Date.now() - t0) / 1000),
  wasmBytes: wasmBytes.length,
  rows,
};
writeFileSync(join(outDir, 'wasm-summary.json'), JSON.stringify(summary, null, 2));
console.table(rows.map(({ error, ...r }) => (error ? { ...r, error } : r)));
const failed = rows.some((r) => !r.matchesNode || r.worker === 'FAIL');
process.exit(failed ? 1 : 0);
