// Node entry for the sim backend: SIM_BACKEND=js (default) | wasm |
// wasm-fused | wasm-ref | native | native-fused | native-ref. Importing this module installs the backend
// (top-level await), so a server, test or bench imports it before building
// a sim. sim_core.wasm is looked up at SIM_CORE_WASM, next to this module
// (the server bundle copies it to dist-server/), then sim-core/pkg/.
// Build it with `npm run build:wasm`.
import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createWasmRootBackend } from './sim-core-wasm.js';
import { createNativeRootBackend } from './sim-core-native.js';
import { SIM_BACKENDS } from './sim-backend.js';
import { kernelForBackend } from './sim-backend.js';
import { setRootBackend } from './sim-backend.js';

export { SIM_BACKENDS };

export function wasmCandidates() {
  const list = [];
  if (process.env.SIM_CORE_WASM) list.push(process.env.SIM_CORE_WASM);
  list.push(fileURLToPath(new URL('./sim_core.wasm', import.meta.url)));
  list.push(fileURLToPath(new URL('../sim-core/pkg/sim_core.wasm', import.meta.url)));
  return list;
}

export function findWasm() {
  return wasmCandidates().find((p) => existsSync(p)) || null;
}

// Loads sim_core.wasm and installs it as the root backend. Returns
// { name, path, sha256 }. Throws with a build hint when the file is missing
// or its .sha256 sidecar does not match.
export async function installWasmBackend(name = 'wasm') {
  const kernel = kernelForBackend(name);
  if (!kernel) { setRootBackend(null); return { name: 'js' }; }
  const path = findWasm();
  if (!path) throw new Error(`SIM_BACKEND=${name}: sim_core.wasm not found (looked in ${wasmCandidates().join(', ')}). Run \`npm run build:wasm\`.`);
  const bytes = readFileSync(path);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (existsSync(path + '.sha256')) {
    const want = readFileSync(path + '.sha256', 'utf8').trim().split(/\s+/)[0];
    if (want !== sha256) throw new Error(`sim_core.wasm sha256 ${sha256} does not match ${path}.sha256 (${want})`);
  }
  const backend = await createWasmRootBackend(bytes, { kernel });
  setRootBackend(backend);
  return { name: backend.name, path, sha256 };
}

// Native addon lookup: SIM_CORE_NATIVE, then next to this module (the server
// bundle copies it to dist-server/), then sim-core-native/pkg/.
// Build it with `npm run build:native`.
export function nativeCandidates() {
  const list = [];
  if (process.env.SIM_CORE_NATIVE) list.push(process.env.SIM_CORE_NATIVE);
  list.push(fileURLToPath(new URL('./sim_core_native.node', import.meta.url)));
  list.push(fileURLToPath(new URL('../sim-core-native/pkg/sim_core_native.node', import.meta.url)));
  return list;
}

export function installNativeBackend(name = 'native') {
  const kernel = kernelForBackend(name);
  const path = nativeCandidates().find((p) => existsSync(p));
  if (!path) throw new Error(`SIM_BACKEND=${name}: sim_core_native.node not found (looked in ${nativeCandidates().join(', ')}). Run \`npm run build:native\`.`);
  let backend;
  try {
    backend = createNativeRootBackend(path, { kernel });
  } catch (err) {
    throw new Error(`SIM_BACKEND=${name}: cannot load ${path} (${err.message}). The addon is platform-specific: rebuild it here with \`npm run build:native\`.`);
  }
  setRootBackend(backend);
  return { name: backend.name, path };
}

export async function installFromEnv(env = process.env) {
  const name = env.SIM_BACKEND || 'js';
  if (!SIM_BACKENDS.includes(name)) throw new Error(`SIM_BACKEND=${name} is not a backend (known: ${SIM_BACKENDS.join(', ')})`);
  if (name === 'js') { setRootBackend(null); return { name: 'js' }; }
  if (name.startsWith('native')) return installNativeBackend(name);
  return installWasmBackend(name);
}

export const simBackend = await installFromEnv();
