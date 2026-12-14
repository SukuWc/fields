#!/usr/bin/env node
// Builds sim-core (Rust) into one wasm32-unknown-unknown module:
//   sim-core/pkg/sim_core.wasm (+ .sha256)   loaded by src/sim-backend-node.js
//   public/sim_core.wasm (+ .sha256)          copied by vite into the static build
//
// Installs what is missing: rustup (official installer, minimal profile, no
// default toolchain), then the toolchain pinned in rust-toolchain.toml (with
// the wasm32 target). Runs as the npm `prebuild` and `build:wasm` scripts and
// in the Docker simcore stage.
//
//   node scripts/build-sim-core.mjs            install if needed, build, copy
//   node scripts/build-sim-core.mjs --copy-to dist-server   only copy an existing build
//   node scripts/build-sim-core.mjs --if-rust  skip (exit 0, with a warning) when no rustup/cargo and no network install is wanted
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CRATE = join(ROOT, 'sim-core');
const PKG = join(CRATE, 'pkg', 'sim_core.wasm');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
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

function installRustup() {
  console.error('[sim-core] rustup not found: installing it (https://sh.rustup.rs, minimal profile, no default toolchain)');
  sh('sh', ['-c', 'curl --proto =https --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none --no-modify-path']);
  const r = rustup();
  if (!r) throw new Error('rustup install finished but rustup is still not found; set CARGO_HOME or add ~/.cargo/bin to PATH');
  return r;
}

function copyOut(dir) {
  mkdirSync(dir, { recursive: true });
  copyFileSync(PKG, join(dir, 'sim_core.wasm'));
  copyFileSync(PKG + '.sha256', join(dir, 'sim_core.wasm.sha256'));
}

const copyTo = opt('--copy-to');
if (copyTo) {
  if (!existsSync(PKG)) { console.error(`[sim-core] no ${PKG.replace(ROOT + '/', '')} to copy (run npm run build:wasm); SIM_BACKEND=wasm will not be available there`); process.exit(0); }
  copyOut(resolve(ROOT, copyTo));
  console.error(`[sim-core] copied sim_core.wasm to ${copyTo}/`);
  process.exit(0);
}

let ru = rustup();
if (!ru) {
  if (flag('--if-rust')) { console.error('[sim-core] WARNING: no rustup, skipping the sim-core build (SIM_BACKEND=wasm unavailable)'); process.exit(0); }
  ru = installRustup();
}
const ch = channel();
// Reads rust-toolchain.toml (channel, profile, wasm32 target). No-op when installed.
sh(ru, ['toolchain', 'install', ch, '--no-self-update', '--profile', 'minimal', '--target', 'wasm32-unknown-unknown']);
const t0 = Date.now();
sh(ru, ['run', ch, 'cargo', 'build', '--locked', '--release', '--target', 'wasm32-unknown-unknown'], { cwd: CRATE });
const out = join(CRATE, 'target', 'wasm32-unknown-unknown', 'release', 'sim_core.wasm');
mkdirSync(dirname(PKG), { recursive: true });
copyFileSync(out, PKG);
const bytes = readFileSync(PKG);
const sha = createHash('sha256').update(bytes).digest('hex');
writeFileSync(PKG + '.sha256', `${sha}  sim_core.wasm\n`);
copyOut(join(ROOT, 'public'));
console.error(`[sim-core] built sim_core.wasm with Rust ${ch}: ${bytes.length} bytes, sha256 ${sha}, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
