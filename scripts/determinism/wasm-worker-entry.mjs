// Classic-worker bundle entry for scripts/determinism/wasm-browsers.mjs:
// runs the real src/replay-worker-core.js inside a browser Web Worker.
import { createReplayWorker } from '../../src/replay-worker-core.js';

const onMessage = createReplayWorker((msg, transfer) => self.postMessage(msg, transfer || []));
self.onmessage = (e) => onMessage(e.data);
