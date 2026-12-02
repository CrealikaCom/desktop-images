// Dedicated Web Worker for BEN3 ONNX inference so the main UI thread never freezes.
// Prefers WebGPU when available in Chromium/Electron, falling back to multithreaded WASM otherwise.

let cachedRuntime = null;
let cachedSession = null;
let cachedProvider = null;

async function hasWebGpuAdapter() {
  try {
    if (typeof navigator === 'undefined' || !navigator.gpu) return false;
    return Boolean(await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }));
  } catch {
    return false;
  }
}

async function loadSession() {
  if (cachedSession) return { ort: cachedRuntime, session: cachedSession, provider: cachedProvider };
  const ort = await import('/api/bg-removal/assets/ort.webgpu.min.mjs');
  ort.env.wasm.wasmPaths = '/api/bg-removal/assets/';
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1;

  const modelUrl = '/api/bg-removal/assets/ben3.onnx';
  let session = null;
  let provider = 'wasm';
  if (await hasWebGpuAdapter()) {
    try {
      session = await ort.InferenceSession.create(modelUrl, { executionProviders: ['webgpu', 'wasm'] });
      provider = 'webgpu';
    } catch (err) {
      console.warn('[bg-removal] WebGPU session failed, falling back to WASM:', err);
      session = null;
    }
  } else {
    console.info('[bg-removal] WebGPU adapter unavailable; using WASM with', ort.env.wasm.numThreads, 'thread(s)');
  }
  if (!session) {
    session = await ort.InferenceSession.create(modelUrl, { executionProviders: ['wasm'] });
    provider = 'wasm';
  }
  cachedRuntime = ort;
  cachedSession = session;
  cachedProvider = provider;
  return { ort, session, provider };
}

self.addEventListener('message', async (event) => {
  const { id, tensorData, size } = event.data;
  try {
    const { ort, session, provider } = await loadSession();
    self.postMessage({ id, status: provider === 'webgpu' ? 'Removing background (GPU)…' : 'Removing background (CPU)…' });
    const inputName = session.inputNames[0];
    const tensor = new ort.Tensor('float32', tensorData, [1, 3, size, size]);
    const outputs = await session.run({ [inputName]: tensor });
    const raw = outputs[session.outputNames[0]].data;
    // Copy into an owned Float32Array before transferring back to the main thread.
    const mask = new Float32Array(raw.length);
    mask.set(raw);
    self.postMessage({ id, mask, provider }, [mask.buffer]);
  } catch (err) {
    cachedSession = null;
    self.postMessage({ id, error: err?.message ?? String(err) });
  }
});
