// Sim backend registry (native sim core plan). The JS sim is the reference
// and the default. A host that loaded sim_core.wasm installs it here
// (src/sim-backend-node.js for Node, src/sim-backend-browser.js for browsers
// and Web Workers); a Boltzmann captures the backend that is installed when
// it is constructed. No DOM and no Node APIs, so the sim modules stay portable.

export const SIM_BACKENDS = ['js', 'wasm', 'wasm-fused', 'wasm-ref', 'native', 'native-fused', 'native-ref'];

export function kernelForBackend(name) {
  if (!SIM_BACKENDS.includes(name)) {
    throw new Error(`SIM_BACKEND=${name} is not a backend (known: ${SIM_BACKENDS.join(', ')})`);
  }
  if (name === 'js') return null;
  if (name === 'wasm' || name === 'native') return 'fused';
  return name.startsWith('native-') ? name.slice('native-'.length) : name.slice('wasm-'.length);
}

let current = null;

// backend: null for JS, or { name, createRootLattice(w, h) } (sim-core-wasm.js).
export function setRootBackend(backend) {
  current = backend || null;
}

export function getRootBackend() {
  return current;
}

export function rootBackendName() {
  return current ? current.name : 'js';
}
