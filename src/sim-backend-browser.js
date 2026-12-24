// Browser and Web Worker entry for the sim backend (native sim core, phase 4).
// Selects js (default) | wasm | wasm-fused | wasm-ref from ?simBackend= (or
// VITE_SIM_BACKEND), fetches the static sim_core.wasm built by sim-core, and
// installs it via setRootBackend before any Boltzmann is constructed.
// No DOM and no Node APIs: safe in browser main thread and Web Workers.
import { createWasmRootBackend } from './sim-core-wasm.js';
import { SIM_BACKENDS } from './sim-backend.js';
import { kernelForBackend } from './sim-backend.js';
import { setRootBackend } from './sim-backend.js';

export { SIM_BACKENDS };

export function simBackendFromQuery(search, envBackend) {
  const q = new URLSearchParams(search || '');
  const asked = q.get('simBackend');
  // native* is the Node-only addon (SIM_BACKEND=native); the browser ignores it.
  const known = (n) => SIM_BACKENDS.includes(n) && !n.startsWith('native');
  if (asked && known(asked)) return asked;
  if (envBackend && known(envBackend)) return envBackend;
  return 'js';
}

// URL of sim_core.wasm served from Vite's public/ folder (at BASE_URL, e.g.
// '/', '/fields/', '/play/'). Pass this resolved URL into Web Workers so they
// do not resolve relative to /assets/sim.worker-*.js.
export function defaultWasmUrl(baseUrl, originHref) {
  let base = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : './';
  if (!base.endsWith('/')) base += '/';
  const rel = base + 'sim_core.wasm';
  const origin = originHref || (typeof globalThis.location !== 'undefined' && globalThis.location && globalThis.location.href) || null;
  if (!origin) return rel;
  try {
    return new URL(rel, origin).href;
  } catch {
    return rel;
  }
}

// Loads sim_core.wasm (from bytes or by fetching wasmUrl) and installs it as
// the active root backend. Returns { name, url?, byteLength? }.
export async function installBrowserBackend(name = 'js', { wasmUrl, bytes, fetchImpl = globalThis.fetch } = {}) {
  if (name.startsWith('native')) throw new Error(`simBackend=${name}: the native addon is Node-only (use wasm in the browser)`);
  const kernel = kernelForBackend(name);
  if (!kernel) {
    setRootBackend(null);
    return { name: 'js' };
  }
  let buf = bytes;
  let url = wasmUrl || null;
  if (!buf) {
    url = wasmUrl || defaultWasmUrl();
    if (typeof fetchImpl !== 'function') {
      throw new Error(`simBackend=${name}: fetch is unavailable and no wasm bytes were provided`);
    }
    const res = await fetchImpl(url);
    if (!res || !res.ok) {
      throw new Error(`simBackend=${name}: failed to fetch ${url} (HTTP ${res ? res.status : 'error'})`);
    }
    buf = await res.arrayBuffer();
  }
  const backend = await createWasmRootBackend(buf, { kernel });
  setRootBackend(backend);
  return { name: backend.name, url, byteLength: buf.byteLength };
}
