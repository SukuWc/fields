// Browser bundle entry for scripts/determinism/wasm-browsers.mjs:
// installs a sim backend via fetch('/sim_core.wasm') and replays a recorded
// race with ReplayStepper, plus tests a real Web Worker loading sim_core.wasm.
import { installBrowserBackend } from '../../src/sim-backend-browser.js';
import { rootBackendName } from '../../src/sim-backend.js';
import { ReplayStepper } from '../../src/replay-stepper.js';

let job = null;

window.__wasmParity = {
  async setBackend(name, wasmUrl) {
    return installBrowserBackend(name, { wasmUrl });
  },
  start(record) {
    console.log = () => {};
    console.info = () => {};
    const t0 = performance.now();
    const stepper = new ReplayStepper(record);
    job = { stepper, t0, ticks: 0, backend: rootBackendName() };
    return { backend: job.backend, total: record.ticks };
  },
  step(n = 150) {
    for (let i = 0; i < n && !job.stepper.done; i++) {
      job.stepper.step();
      job.ticks++;
    }
    return { t: job.stepper.t, done: job.stepper.done };
  },
  result() {
    const ms = performance.now() - job.t0;
    const s = job.stepper;
    return {
      backend: job.backend,
      ticks: job.ticks,
      msPerTick: Math.round((ms / Math.max(1, job.ticks)) * 100) / 100,
      firstMismatch: s.firstMismatch,
      hashes: s.hashes,
      finalHash: s.finalHash,
    };
  },
  testWorker(workerUrl, record, wasmUrl, backend = 'wasm') {
    return new Promise((resolve, reject) => {
      const w = new Worker(workerUrl);
      let info = null;
      let frames = 0;
      const done = (err, val) => {
        w.terminate();
        if (err) reject(err);
        else resolve(val);
      };
      w.onerror = (e) => done(new Error(e && e.message ? e.message : 'worker error'));
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'error') { done(new Error(m.message)); return; }
        if (m.type === 'info') {
          info = m.info;
          w.postMessage({ type: 'tick' });
          return;
        }
        if (m.type === 'frame') {
          frames++;
          if (frames >= 3) done(null, { backend: info && info.backend, mode: info && info.mode, frames });
          else w.postMessage({ type: 'tick' });
        }
      };
      w.postMessage({ type: 'init', record, opts: { simBackend: backend, wasmUrl, scan: false } });
    });
  },
};
