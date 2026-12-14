// One A/B bench run (scripts/ab-bench/ab-bench.mjs spawns one fresh process
// per run). Re-simulates the pinned golden race with the sim code of --root
// (a git worktree of the ref under test) on the backend in SIM_BACKEND, times
// every tick after the warmup, and prints JSON: per-tick ms, CPU time and the
// state hashes for the hash gate.
//   node --import <root>/test/register.mjs scripts/ab-bench/child.mjs --root <dir> --fixture <file> [--warmup 300] [--ticks N]
import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : def;
};
const root = arg('root');
const fixture = arg('fixture');
const warmup = Number(arg('warmup', 300));
const record = JSON.parse(readFileSync(fixture, 'utf8'));
const limit = Math.min(record.ticks, Number(arg('ticks', record.ticks)));

const mod = (p) => import(pathToFileURL(join(root, p)).href);
await mod('test/dom-stub.mjs');
// Installs the SIM_BACKEND backend (refs from before phase 1 only have JS).
let backendName = 'js';
if (existsSync(join(root, 'src/sim-backend-node.js'))) backendName = (await mod('src/sim-backend-node.js')).simBackend.name;
else if ((process.env.SIM_BACKEND || 'js') !== 'js') throw new Error(`${root} has no SIM_BACKEND support`);
const { ReplayStepper } = await mod('src/replay-stepper.js');

const log = console.log;
console.log = () => {};
const stepper = new ReplayStepper(record);
const tickMs = [];
let cpu0 = null;
let t0 = 0;
for (let t = 0; t < limit; t++) {
  if (t === warmup) { cpu0 = process.cpuUsage(); t0 = performance.now(); }
  const a = performance.now();
  stepper.step();
  if (t >= warmup) tickMs.push(performance.now() - a);
}
const wallMs = performance.now() - t0;
const cpu = cpu0 ? process.cpuUsage(cpu0) : { user: 0, system: 0 };
console.log = log;
process.stdout.write(JSON.stringify({
  backend: backendName,
  node: process.version,
  ticks: limit,
  warmup,
  tickMs,
  wallMs,
  cpuMs: (cpu.user + cpu.system) / 1000,
  hashes: stepper.hashes.map((h) => ({ t: h.t, all: h.all, field: h.field, boats: h.boats, wind: h.wind, race: h.race })),
  fixtureMismatch: stepper.firstMismatch,
}));
