// Sim backend registry (native sim core plan). The JS sim is the reference
// and the default. A host that loaded sim_core.wasm installs it here
// (src/sim-backend-node.js does that for Node when SIM_BACKEND=wasm); a
// Boltzmann captures the backend that is installed when it is constructed.
// No DOM and no Node APIs, so the sim modules stay portable.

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
