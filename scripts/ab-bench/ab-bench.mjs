#!/usr/bin/env node
// A/B sim benchmark (native sim core plan, phase 0). Compares git refs and/or
// sim backends on the pinned golden race (test/fixtures/golden-race.json).
//
//   npm run bench:ab -- --ref main --ref my-branch [--backend js] [--reps 10]
//   npm run bench:ab -- --ref main --ref main            (A/A noise check)
//
// Each variant (ref × backend) runs in a git worktree under the OS temp dir.
// Every run is a fresh Node process; variants are interleaved in a rotated
// order each rep so drift on a shared machine hits all of them. Timings are
// shown only if every run of every variant produced the same state hashes
// (hash gate, exit 2 otherwise). Output: a table on stdout and a JSON file.
// See docs/ab-bench.md.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { symlinkSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { loadavg } from 'node:os';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summary } from './stats.mjs';
import { compare } from './stats.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
// Backends the sim can run on, selected through SIM_BACKEND
// (src/sim-backend-node.js): the JS reference, and the Rust/WASM root
// lattice (sim-core/) with its default kernel or a named one.
export const KNOWN_BACKENDS = ['js', 'wasm', 'wasm-fused', 'wasm-ref'];

function args(argv) {
  const o = { refs: [], backends: [], reps: 10, warmup: 300, ticks: null, fixture: join(ROOT, 'test/fixtures/golden-race.json'), pin: null, out: null, maxLoad: 1.5, keep: false, alpha: 0.05, minChange: 0.03 };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === '--ref') o.refs.push(v());
    else if (k === '--backend') o.backends.push(v());
    else if (k === '--reps') o.reps = Number(v());
    else if (k === '--warmup') o.warmup = Number(v());
    else if (k === '--ticks') o.ticks = Number(v());
    else if (k === '--fixture') o.fixture = resolve(v());
    else if (k === '--pin') o.pin = v();
    else if (k === '--out') o.out = resolve(v());
    else if (k === '--max-load') o.maxLoad = Number(v());
    else if (k === '--keep-worktrees') o.keep = true;
    else if (k === '--alpha') o.alpha = Number(v());
    else if (k === '--min-change') o.minChange = Number(v());
    else if (k === '--help' || k === '-h') { o.help = true; }
    else throw new Error('unknown option ' + k);
  }
  return o;
}

const git = (...a) => {
  const r = spawnSync('git', a, { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.trim();
};

// A worktree for a commit (shared by every variant on that commit). It reuses
// this checkout's node_modules when package-lock.json is the same, otherwise
// runs npm ci there.
function worktreeFor(sha, made) {
  const dir = join(tmpdir(), 'fields-ab-' + sha.slice(0, 12));
  if (!existsSync(join(dir, 'package.json'))) {
    git('worktree', 'add', '--detach', dir, sha);
    made.push(dir);
  }
  if (!existsSync(join(dir, 'node_modules'))) {
    const same = readFileSync(join(dir, 'package-lock.json'), 'utf8') === readFileSync(join(ROOT, 'package-lock.json'), 'utf8');
    if (same && existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
    else {
      const r = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit' });
      if (r.status !== 0) throw new Error('npm ci failed in ' + dir);
    }
  }
  return dir;
}

// A worktree whose variants use a WASM backend needs sim_core.wasm built
// from its own sim-core/ (each ref benches its own Rust).
function buildWasm(dir) {
  if (existsSync(join(dir, 'sim-core/pkg/sim_core.wasm'))) return;
  if (!existsSync(join(dir, 'scripts/build-sim-core.mjs'))) throw new Error(`${dir}: this ref has no sim-core, so it has no wasm backend`);
  const r = spawnSync(process.execPath, [join(dir, 'scripts/build-sim-core.mjs')], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] });
  if (r.status !== 0) throw new Error('sim-core build failed in ' + dir);
}

function runOnce(variant, o) {
  const childArgs = ['--import', join(variant.dir, 'test/register.mjs'), join(HERE, 'child.mjs'), '--root', variant.dir, '--fixture', o.fixture, '--warmup', String(o.warmup)];
  if (o.ticks) childArgs.push('--ticks', String(o.ticks));
  const cmd = o.pin != null ? 'taskset' : process.execPath;
  const full = o.pin != null ? ['-c', String(o.pin), process.execPath, ...childArgs] : childArgs;
  const r = spawnSync(cmd, full, { encoding: 'utf8', env: { ...process.env, SIM_BACKEND: variant.backend }, maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${variant.label}: run failed\n${r.stderr}`);
  return JSON.parse(r.stdout);
}

const fmt = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '-');

function main() {
  const o = args(process.argv);
  if (o.help) {
    process.stdout.write(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n') + '\n');
    return;
  }
  if (!o.backends.length) o.backends = ['js'];
  for (const b of o.backends) if (!KNOWN_BACKENDS.includes(b)) throw new Error(`backend '${b}' does not exist yet (known: ${KNOWN_BACKENDS.join(', ')})`);
  const refs = o.refs.length ? o.refs : ['HEAD'];
  const variants = [];
  const made = [];
  const shas = new Map();
  for (const ref of refs) {
    if (!shas.has(ref)) shas.set(ref, git('rev-parse', '--verify', ref + '^{commit}'));
    for (const backend of o.backends) variants.push({ ref, sha: shas.get(ref), backend });
  }
  if (variants.length < 2) throw new Error('need at least two variants: give two --ref (they may be the same, for an A/A check) or two --backend');
  variants.forEach((v, i) => { v.label = `${String.fromCharCode(65 + i)}: ${v.ref}@${v.sha.slice(0, 8)} ${v.backend}`; });
  const load = loadavg()[0];
  if (load > o.maxLoad) throw new Error(`load average ${load.toFixed(2)} > --max-load ${o.maxLoad}: the machine is busy, timings would be noise`);

  const record = JSON.parse(readFileSync(o.fixture, 'utf8'));
  const meta = {
    date: new Date().toISOString(), node: process.version, cpu: cpus()[0].model, ncpu: cpus().length, loadavg: load,
    fixture: o.fixture.replace(ROOT + '/', ''), fixtureTicks: record.ticks, boats: record.spawns.length,
    ticks: o.ticks || record.ticks, warmup: o.warmup, reps: o.reps, pin: o.pin, alpha: o.alpha, minChange: o.minChange,
  };
  try {
    for (const v of variants) v.dir = worktreeFor(v.sha, made);
    for (const v of variants) if (v.backend !== 'js') buildWasm(v.dir);
    const runs = variants.map(() => []);
    for (let r = 0; r < o.reps; r++) {
      for (let k = 0; k < variants.length; k++) {
        const i = (k + r) % variants.length;
        const res = runOnce(variants[i], o);
        runs[i].push(res);
        process.stderr.write(`rep ${r + 1}/${o.reps} ${variants[i].label}: ${fmt(res.wallMs / res.tickMs.length)} ms/tick\n`);
      }
    }
    // Hash gate: every run of every variant must agree.
    const key = (res) => JSON.stringify(res.hashes);
    const ref0 = key(runs[0][0]);
    const gate = runs.every((rs) => rs.every((res) => key(res) === ref0));
    const fixtureMismatch = runs.flat().find((res) => res.fixtureMismatch);
    const out = { meta, gate: gate ? 'pass' : 'fail', fixtureMatch: !fixtureMismatch, variants: [], comparisons: [] };
    variants.forEach((v, i) => {
      const perRun = runs[i].map((res) => res.wallMs / res.tickMs.length);
      const cpuPerTick = runs[i].map((res) => res.cpuMs / res.tickMs.length);
      const ticks = runs[i].flatMap((res) => res.tickMs);
      out.variants.push({
        label: v.label, ref: v.ref, sha: v.sha, backend: v.backend,
        hashes: [...new Set(runs[i].map((res) => runs[i].length && res.hashes.length ? res.hashes.at(-1).all : null))],
        msPerTickRun: perRun, run: summary(perRun), cpuMsPerTick: summary(cpuPerTick), tick: summary(ticks),
      });
    });
    if (!gate) {
      writeResult(out, o);
      console.error('HASH GATE FAILED: the variants computed different states, so their timings are not comparable. Last hash per variant:');
      for (const v of out.variants) console.error(`  ${v.label}: ${v.hashes.join(', ')}`);
      process.exitCode = 2;
      return;
    }
    const base = out.variants[0];
    for (const v of out.variants.slice(1)) out.comparisons.push({ a: base.label, b: v.label, ...compare(base.msPerTickRun, v.msPerTickRun, { alpha: o.alpha, minChange: o.minChange }) });
    writeResult(out, o);
    printTable(out);
  } finally {
    if (!o.keep) for (const dir of made) spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: ROOT });
  }
}

function writeResult(out, o) {
  const file = o.out || join(ROOT, 'ab-bench-results', `ab-${out.meta.date.replace(/[:.]/g, '-')}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
  out.file = file;
}

function printTable(out) {
  const m = out.meta;
  const lines = [];
  lines.push(`${m.cpu} x${m.ncpu}, node ${m.node}, load ${m.loadavg.toFixed(2)}${m.pin != null ? ', pinned to CPU ' + m.pin : ''}`);
  lines.push(`fixture ${m.fixture}: ${m.boats} boats, ticks ${m.warmup + 1}–${m.ticks} timed (warmup ${m.warmup}), ${m.reps} runs per variant, interleaved`);
  lines.push(`hash gate: ${out.gate}${out.fixtureMatch ? ', matches fixture' : ', DIFFERS FROM FIXTURE (all variants agree with each other)'}`);
  lines.push('');
  lines.push('| variant | ms/tick median [IQR] | ms/tick p95 (runs) | tick p95 | CPU ms/tick |');
  lines.push('|---|---|---|---|---|');
  for (const v of out.variants) lines.push(`| ${v.label} | ${fmt(v.run.median, 3)} [${fmt(v.run.iqr, 3)}] | ${fmt(v.run.p95, 3)} | ${fmt(v.tick.p95, 2)} | ${fmt(v.cpuMsPerTick.median, 3)} |`);
  lines.push('');
  lines.push('| comparison | speedup (median A / median B) | 95% CI (bootstrap) | Mann-Whitney p | verdict |');
  lines.push('|---|---|---|---|---|');
  for (const c of out.comparisons) lines.push(`| ${c.b.split(':')[0]} vs ${c.a.split(':')[0]} | ${fmt(c.speedup, 3)}× | ${fmt(c.ci95[0], 3)}–${fmt(c.ci95[1], 3)} | ${c.mannWhitney.p.toPrecision(2)} | ${c.verdict} |`);
  lines.push('');
  lines.push(`JSON: ${out.file}`);
  console.log(lines.join('\n'));
}

try { main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
