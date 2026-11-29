// Client-side pre-upload check for sending an image to the Crealika media library.
// Runs the Apache-2.0 Marqo 384 ONNX model in WebAssembly inside the Electron window so obvious
// NSFW images are rejected locally before uploading bytes. Local generation is never filtered,
// and the Crealika media library server remains the authoritative enforcement boundary.

const INPUT_SIZE = 384;
const MEAN = [0.5, 0.5, 0.5];
const STD = [0.5, 0.5, 0.5];

let cachedRuntime = null;
let cachedSession = null;

// Convert a 384x384 RGBA pixel buffer into a normalized [1, 3, H, W] Float32Array.
export function preprocessRgbaToNchw(rgba, width = INPUT_SIZE, height = INPUT_SIZE) {
  const pixels = width * height;
  if (rgba.length < pixels * 4) throw new Error('RGBA buffer smaller than expected dimensions');
  const out = new Float32Array(3 * pixels);
  for (let i = 0; i < pixels; i++) {
    const off = i * 4;
    out[i] = (rgba[off] / 255 - MEAN[0]) / STD[0];
    out[pixels + i] = (rgba[off + 1] / 255 - MEAN[1]) / STD[1];
    out[pixels * 2 + i] = (rgba[off + 2] / 255 - MEAN[2]) / STD[2];
  }
  return out;
}

// Compute binary softmax probabilities [nsfw, safe] from two raw logits.
export function softmax2(logits) {
  const max = Math.max(logits[0], logits[1]);
  const e0 = Math.exp(logits[0] - max);
  const e1 = Math.exp(logits[1] - max);
  const sum = e0 + e1;
  return [e0 / sum, e1 / sum];
}

// High-confidence client-side pre-filter: obvious NSFW blocks locally, while borderline images
// continue to the server where the full two-stage cascade decides.
export function shouldBlockLocally(nsfwScore, threshold = 0.9) {
  return Number.isFinite(nsfwScore) && nsfwScore >= threshold;
}

async function loadSession() {
  if (cachedSession) return { ort: cachedRuntime, session: cachedSession };
  const ort = await import('/api/media-check/assets/ort.wasm.min.mjs');
  ort.env.wasm.wasmPaths = '/api/media-check/assets/';
  ort.env.wasm.numThreads = 1;
  const session = await ort.InferenceSession.create('/api/media-check/assets/marqo-384.onnx', {
    executionProviders: ['wasm'],
  });
  cachedRuntime = ort;
  cachedSession = session;
  return { ort, session };
}

function drawImageRgba(img) {
  const canvas = document.createElement('canvas');
  canvas.width = INPUT_SIZE;
  canvas.height = INPUT_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, INPUT_SIZE, INPUT_SIZE);
  return ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;
}

// Ensure model assets, run Marqo 384 in WASM, and report whether to reject before upload.
// Falls back cleanly (skipped: true) on any runtime/network error so server moderation still runs.
export async function checkImageBeforeUpload(img, { onStatus } = {}) {
  try {
    if (!img) return { blocked: false, skipped: true };
    if (!img.complete) await img.decode?.().catch(() => {});
    if (!img.complete || !img.naturalWidth) return { blocked: false, skipped: true };
    onStatus?.('Preparing content check…');
    const res = await fetch('/api/media-check/ensure', { method: 'POST' });
    const meta = await res.json().catch(() => ({}));
    if (!res.ok || !meta.ready) return { blocked: false, skipped: true };

    onStatus?.('Checking image…');
    const { ort, session } = await loadSession();
    const tensorData = preprocessRgbaToNchw(drawImageRgba(img), INPUT_SIZE, INPUT_SIZE);
    const inputName = session.inputNames[0];
    const tensor = new ort.Tensor('float32', tensorData, [1, 3, INPUT_SIZE, INPUT_SIZE]);
    const outputs = await session.run({ [inputName]: tensor });
    const logits = outputs[session.outputNames[0]].data;
    const [nsfw] = softmax2(logits);
    const threshold = typeof meta.threshold === 'number' ? meta.threshold : 0.9;
    return { blocked: shouldBlockLocally(nsfw, threshold), nsfw, threshold, skipped: false };
  } catch {
    return { blocked: false, skipped: true };
  }
}
