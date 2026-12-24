#!/usr/bin/env node
// Builds the native sim-core addon (sim-core-native/, the sim-core crate
// compiled for the host as a raw Node-API addon, SIM_BACKEND=native):
//   sim-core-native/pkg/sim_core_native.node   loaded by src/sim-backend-node.js
//
// The .node file is a platform-specific shared library (OS, CPU, libc), so it
// is never committed: build it on the machine (or in the image) that runs it.
// The build is portable by default (baseline CPU of the target); set
// NATIVE_RUSTFLAGS="-C target-cpu=native" only when building on the host that
// will run it.
//
// Uses the toolchain pinned in rust-toolchain.toml (rustup). Does not install
// Rust: without rustup it fails with a hint.
//
//   node scripts/build-native.mjs                 build sim-core-native/pkg/sim_core_native.node
//   node scripts/build-native.mjs --copy-to dist-server   only copy an existing build (skipped if not built)
import { spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CRATE = join(ROOT, 'sim-core-native');
const PKG = join(CRATE, 'pkg', 'sim_core_native.node');
const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };

function sh(cmd, args, o = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...o });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited with ${r.status}`);
}

function which(cmd) {
  const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function channel() {
  const m = readFileSync(join(ROOT, 'rust-toolchain.toml'), 'utf8').match(/^channel\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error('rust-toolchain.toml has no channel');
  return m[1];
}

function rustup() {
  const cargoHome = process.env.CARGO_HOME || join(homedir(), '.cargo');
  const local = join(cargoHome, 'bin', 'rustup');
  return which('rustup') || (existsSync(local) ? local : null);
}

// Name of the cdylib cargo produces on this platform.
function libName() {
  if (process.platform === 'darwin') return 'libsim_core_native.dylib';
  if (process.platform === 'win32') return 'sim_core_native.dll';
  return 'libsim_core_native.so';
}

const copyTo = opt('--copy-to');
if (copyTo) {
  if (!existsSync(PKG)) { console.error(`[sim-core-native] no ${PKG.replace(ROOT + '/', '')} to copy (run npm run build:native); SIM_BACKEND=native will not be available there`); process.exit(0); }
  const dir = resolve(ROOT, copyTo);
  mkdirSync(dir, { recursive: true });
  copyFileSync(PKG, join(dir, 'sim_core_native.node'));
  console.error(`[sim-core-native] copied sim_core_native.node to ${copyTo}/`);
  process.exit(0);
}

const ru = rustup();
if (!ru) {
  console.error('[sim-core-native] rustup not found: install Rust (https://rustup.rs) to build the native addon');
  process.exit(1);
}
const ch = channel();
sh(ru, ['toolchain', 'install', ch, '--no-self-update', '--profile', 'minimal']);
const flags = process.env.NATIVE_RUSTFLAGS;
const env = { ...process.env };
if (flags !== undefined && flags !== '') env.RUSTFLAGS = [process.env.RUSTFLAGS, flags].filter(Boolean).join(' ');
const t0 = Date.now();
sh(ru, ['run', ch, 'cargo', 'build', '--locked', '--release'], { cwd: CRATE, env });
const out = join(CRATE, 'target', 'release', libName());
mkdirSync(dirname(PKG), { recursive: true });
copyFileSync(out, PKG);
console.error(`[sim-core-native] built sim_core_native.node with Rust ${ch}${env.RUSTFLAGS ? ` (RUSTFLAGS=${env.RUSTFLAGS})` : ''}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
