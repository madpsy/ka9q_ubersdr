// The HamNoise worker: dist/hamnoise-worker.js, a bundle of its own (build.sh).
// All it does is hand messages to the host; the work is in workerHost.js and
// denoiser.js, which the tests run directly.
import { createHamNoiseHost } from './workerHost.js';

const onMessage = createHamNoiseHost((msg, transfer) => self.postMessage(msg, transfer || []));
self.onmessage = (e) => { onMessage(e.data); };
