// Dedicated Web Worker for CPU WASM fallback of BEN3 ONNX inference so the main UI thread
// stays responsive on machines without WebGPU.

let cachedRuntime = null;
let cachedSession = null;

async function loadSession() {
  if (cachedSession) return { ort: cachedRuntime, session: cachedSession };
  const ort = await import('/api/bg-removal/assets/ort.webgpu.min.mjs');
  ort.env.wasm.wasmPaths = '/api/bg-removal/assets/';
  ort.env.wasm.numThreads = 1;
  const session = await ort.InferenceSession.create('/api/bg-removal/assets/ben3.onnx', {
    executionProviders: ['wasm'],
  });
  cachedRuntime = ort;
  cachedSession = session;
  return { ort, session };
}

self.addEventListener('message', async (event) => {
  const { id, tensorData, size } = event.data;
  try {
    self.postMessage({ id, status: 'Loading BEN3 model (CPU)…' });
    const { ort, session } = await loadSession();
    self.postMessage({ id, status: 'Removing background (CPU)…' });
    const inputName = session.inputNames[0];
    const tensor = new ort.Tensor('float32', tensorData, [1, 3, size, size]);
    const outputs = await session.run({ [inputName]: tensor });
    const raw = outputs[session.outputNames[0]].data;
    // Copy into an owned Float32Array before transferring back to the main thread.
    const mask = new Float32Array(raw.length);
    mask.set(raw);
    self.postMessage({ id, mask }, [mask.buffer]);
  } catch (err) {
    cachedSession = null;
    self.postMessage({ id, error: err?.message ?? String(err) });
  }
});
