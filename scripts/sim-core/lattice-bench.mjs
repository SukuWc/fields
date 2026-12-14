#!/usr/bin/env node
// Root-lattice A/B bench (native sim core phase 1): times Boltzmann
// .physics_model_step on a root lattice with no refinement domains (collide,
// stream, bounce around the centre barrier, boundaries, curl) for each
// backend and grid size. This isolates the kernel the phase 1 WASM backend
// replaces, so it is the bench that picks the kernel layout; the whole-race
// bench is `npm run bench:ab`. Each run is a fresh process; backends are
// interleaved in a rotated order; final field hashes must match (exit 2).
//
//   node scripts/sim-core/lattice-bench.mjs [--backend js --backend wasm --backend wasm-ref] [--res 0.5,1,2,4] [--reps 10] [--steps 300] [--warmup 100] [--pin 3]
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { loadavg } from 'node:os';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summary } from '../ab-bench/stats.mjs';
import { compare } from '../ab-bench/stats.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAP_W = 100;
const MAP_H = 200;

async function child() {
  const arg = (n) => process.argv[process.argv.indexOf('--' + n) + 1];
  await import('../../test/dom-stub.mjs');
  const { simBackend } = await import('../../src/sim-backend-node.js');
  const { Boltzmann } = await import('../../src/boltzmann.js');
  const { hashField } = await import('../../src/state-hash.js');
  const res = Number(arg('res'));
  const steps = Number(arg('steps'));
  const warmup = Number(arg('warmup'));
  const bm = new Boltzmann(MAP_W, MAP_H, res, 30, 6, null);
  bm.setBarriers(true);
  const ms = [];
  for (let s = 0; s < warmup + steps; s++) {
    const t0 = performance.now();
    bm.physics_model_step();
    if (s >= warmup) ms.push(performance.now() - t0);
  }
  const cells = bm.width * bm.height;
  process.stdout.write(JSON.stringify({ backend: simBackend.name, cells, w: bm.width, h: bm.height, msPerStep: ms.reduce((a, b) => a + b, 0) / ms.length, hash: hashField(bm) }));
}

function parent() {
  const o = { backends: [], res: [0.5, 1, 2, 4], reps: 10, steps: 300, warmup: 100, pin: null, out: null, maxLoad: 1.5 };
  for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i];
    const v = () => process.argv[++i];
    if (k === '--backend') o.backends.push(v());
    else if (k === '--res') o.res = v().split(',').map(Number);
    else if (k === '--reps') o.reps = Number(v());
    else if (k === '--steps') o.steps = Number(v());
    else if (k === '--warmup') o.warmup = Number(v());
    else if (k === '--pin') o.pin = v();
    else if (k === '--out') o.out = resolve(v());
    else if (k === '--max-load') o.maxLoad = Number(v());
    else throw new Error('unknown option ' + k);
  }
  if (!o.backends.length) o.backends = ['js', 'wasm', 'wasm-ref'];
  const load = loadavg()[0];
  if (load > o.maxLoad) throw new Error(`load average ${load.toFixed(2)} > --max-load ${o.maxLoad}`);
  const out = { meta: { date: new Date().toISOString(), node: process.version, cpu: cpus()[0].model, loadavg: load, ...o }, sizes: [] };
  let gateFail = false;
  for (const res of o.res) {
    const runs = o.backends.map(() => []);
    for (let r = 0; r < o.reps; r++) {
      for (let k = 0; k < o.backends.length; k++) {
        const i = (k + r) % o.backends.length;
        const args = [fileURLToPath(import.meta.url), '--child', '--res', String(res), '--steps', String(o.steps), '--warmup', String(o.warmup)];
        const cmd = o.pin != null ? 'taskset' : process.execPath;
        const full = o.pin != null ? ['-c', String(o.pin), process.execPath, ...args] : args;
        const p = spawnSync(cmd, full, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, SIM_BACKEND: o.backends[i] }, maxBuffer: 1 << 24 });
        if (p.status !== 0) throw new Error(`${o.backends[i]} res ${res}: ${p.stderr}`);
        runs[i].push(JSON.parse(p.stdout));
      }
    }
    const hashes = new Set(runs.flat().map((x) => x.hash));
    const size = { res, w: runs[0][0].w, h: runs[0][0].h, cells: runs[0][0].cells, gate: hashes.size === 1 ? 'pass' : 'fail', variants: [], comparisons: [] };
    if (hashes.size !== 1) gateFail = true;
    o.backends.forEach((b, i) => size.variants.push({ backend: b, ms: runs[i].map((x) => x.msPerStep), run: summary(runs[i].map((x) => x.msPerStep)) }));
    if (!gateFail) {
      for (let i = 1; i < o.backends.length; i++) size.comparisons.push({ a: o.backends[0], b: o.backends[i], ...compare(size.variants[0].ms, size.variants[i].ms) });
      const fi = o.backends.indexOf('wasm');
      const ri = o.backends.indexOf('wasm-ref');
      if (fi >= 0 && ri >= 0) size.comparisons.push({ a: 'wasm-ref', b: 'wasm', ...compare(size.variants[ri].ms, size.variants[fi].ms) });
    }
    out.sizes.push(size);
    process.stderr.write(`res ${res} (${size.w}x${size.h}) gate ${size.gate}\n`);
  }
  const file = o.out || join(ROOT, 'ab-bench-results', `lattice-${out.meta.date.replace(/[:.]/g, '-')}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
  const f = (x, d = 3) => x.toFixed(d);
  const lines = [`${out.meta.cpu}, node ${out.meta.node}, load ${load.toFixed(2)}${o.pin != null ? ', pinned to CPU ' + o.pin : ''}; ${o.reps} runs x ${o.steps} steps (warmup ${o.warmup}), interleaved`, ''];
  lines.push('| root grid | cells | hash gate | ' + o.backends.map((b) => `${b} ms/step median [IQR]`).join(' | ') + ' |');
  lines.push('|---|---|---|' + o.backends.map(() => '---').join('|') + '|');
  for (const s of out.sizes) lines.push(`| ${s.w}x${s.h} | ${s.cells} | ${s.gate} | ` + s.variants.map((v) => `${f(v.run.median)} [${f(v.run.iqr)}]`).join(' | ') + ' |');
  lines.push('', '| root grid | comparison | speedup | 95% CI | Mann-Whitney p | verdict |', '|---|---|---|---|---|---|');
  for (const s of out.sizes) for (const c of s.comparisons) lines.push(`| ${s.w}x${s.h} | ${c.b} vs ${c.a} | ${f(c.speedup)}x | ${f(c.ci95[0])}-${f(c.ci95[1])} | ${c.mannWhitney.p.toPrecision(2)} | ${c.verdict} |`);
  lines.push('', 'JSON: ' + file);
  console.log(lines.join('\n'));
  if (gateFail) { console.error('HASH GATE FAILED: backends computed different fields'); process.exitCode = 2; }
}

if (process.argv.includes('--child')) await child();
else {
  try { parent(); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
