// Client-side background removal using BEN3 (PramaLLC/BEN3, MIT) in ONNX Runtime Web.
// Uses WebGPU directly on the main thread when available (async GPU execution, <1s on discrete GPUs),
// falling back to a dedicated Web Worker with WASM when no WebGPU adapter is available.
// Resizes the generated image to 1024x1024 with ImageNet normalization, runs ben3.onnx to predict
// the foreground alpha matte, scales the matte back to the original image dimensions, and applies
// it to the original RGB pixels without altering their colors.

export const INPUT_SIZE = 1024;
export const IMAGENET_MEAN = [0.485, 0.456, 0.406];
export const IMAGENET_STD = [0.229, 0.224, 0.225];

let webgpuRuntime = null;
let webgpuSession = null;
let webgpuChecked = false;
let webgpuAvailable = false;

let worker = null;
let nextRequestId = 1;
const pending = new Map();

// Convert an RGBA pixel buffer into a [1, 3, H, W] Float32Array normalized with ImageNet stats.
export function preprocessBen3RgbaToNchw(rgba, width = INPUT_SIZE, height = INPUT_SIZE) {
  const pixels = width * height;
  if (rgba.length < pixels * 4) throw new Error('RGBA buffer smaller than expected dimensions');
  const out = new Float32Array(3 * pixels);
  for (let i = 0; i < pixels; i++) {
    const off = i * 4;
    out[i] = (rgba[off] / 255 - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
    out[pixels + i] = (rgba[off + 1] / 255 - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
    out[pixels * 2 + i] = (rgba[off + 2] / 255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
  }
  return out;
}

// Convert a [1, 1, H, W] float32 alpha matte in [0, 1] into an RGBA buffer whose alpha channel
// carries the mask, ready to be drawn onto a canvas and resized smoothly to the original size.
export function maskToAlphaRgba(mask, width = INPUT_SIZE, height = INPUT_SIZE) {
  const pixels = width * height;
  if (mask.length < pixels) throw new Error('Mask buffer smaller than expected dimensions');
  const out = new Uint8ClampedArray(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    const off = i * 4;
    const raw = mask[i];
    const clamped = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
    out[off] = 255;
    out[off + 1] = 255;
    out[off + 2] = 255;
    out[off + 3] = Math.round(clamped * 255);
  }
  return out;
}

// Apply a resized mask RGBA buffer's alpha channel onto the original image RGBA buffer,
// keeping the original RGB channels intact.
export function applyAlphaMask(rgbRgba, alphaRgba) {
  if (rgbRgba.length !== alphaRgba.length || rgbRgba.length % 4 !== 0) {
    throw new Error('Image and mask buffers must have matching RGBA length');
  }
  const out = new Uint8ClampedArray(rgbRgba.length);
  for (let i = 0; i < rgbRgba.length; i += 4) {
    out[i] = rgbRgba[i];
    out[i + 1] = rgbRgba[i + 1];
    out[i + 2] = rgbRgba[i + 2];
    out[i + 3] = Math.round((rgbRgba[i + 3] * alphaRgba[i + 3]) / 255);
  }
  return out;
}

async function hasWebGpu() {
  if (webgpuChecked) return webgpuAvailable;
  webgpuChecked = true;
  try {
    if (typeof navigator !== 'undefined' && navigator.gpu) {
      webgpuAvailable = Boolean(await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }));
    }
  } catch {
    webgpuAvailable = false;
  }
  return webgpuAvailable;
}

async function runBen3WebGpu(tensorData, size, onStatus) {
  if (!webgpuSession) {
    onStatus?.('Loading BEN3 model (GPU)…');
    const ort = await import('/api/bg-removal/assets/ort.webgpu.min.mjs');
    ort.env.wasm.wasmPaths = '/api/bg-removal/assets/';
    ort.env.wasm.numThreads = 1;
    webgpuSession = await ort.InferenceSession.create('/api/bg-removal/assets/ben3.onnx', {
      executionProviders: ['webgpu'],
    });
    webgpuRuntime = ort;
  }
  onStatus?.('Removing background (GPU)…');
  const inputName = webgpuSession.inputNames[0];
  const tensor = new webgpuRuntime.Tensor('float32', tensorData, [1, 3, size, size]);
  const outputs = await webgpuSession.run({ [inputName]: tensor });
  return outputs[webgpuSession.outputNames[0]].data;
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker('/bg-removal-worker.js', { type: 'module' });
  worker.addEventListener('message', (event) => {
    const { id, status, mask, error } = event.data;
    const req = pending.get(id);
    if (!req) return;
    if (status) {
      req.onStatus?.(status);
      return;
    }
    pending.delete(id);
    if (error) req.reject(new Error(error));
    else req.resolve(mask);
  });
  worker.addEventListener('error', (event) => {
    const err = new Error(event.message || 'Background removal worker crashed');
    for (const req of pending.values()) req.reject(err);
    pending.clear();
    worker?.terminate();
    worker = null;
  });
  return worker;
}

function runBen3InWorker(tensorData, size, onStatus) {
  return new Promise((resolve, reject) => {
    const id = nextRequestId++;
    pending.set(id, { resolve, reject, onStatus });
    getWorker().postMessage({ id, tensorData, size }, [tensorData.buffer]);
  });
}

async function runBen3(tensorData, size, onStatus) {
  if (await hasWebGpu()) {
    try {
      return await runBen3WebGpu(tensorData, size, onStatus);
    } catch (err) {
      console.warn('[bg-removal] WebGPU failed, falling back to CPU WASM worker:', err);
      webgpuSession = null;
      webgpuAvailable = false;
    }
  }
  return runBen3InWorker(tensorData, size, onStatus);
}

function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Could not encode transparent PNG'));
    }, 'image/png');
  });
}

// Ensure BEN3 ONNX and runtime assets, run BEN3 on the image at imageUrl, and return a PNG Blob
// with a transparent background.
export async function removeImageBackground(imageUrl, { onStatus } = {}) {
  onStatus?.('Preparing background removal…');
  const ensureRes = await fetch('/api/bg-removal/ensure', { method: 'POST' });
  const ensureData = await ensureRes.json().catch(() => ({}));
  if (!ensureRes.ok || !ensureData.ready) {
    throw new Error(ensureData.message ?? `Could not prepare background removal (HTTP ${ensureRes.status})`);
  }

  const imgRes = await fetch(imageUrl, { cache: 'no-store' });
  if (!imgRes.ok) throw new Error(`Could not load generated image (HTTP ${imgRes.status})`);
  const bitmap = await createImageBitmap(await imgRes.blob());
  try {
    const origW = bitmap.width;
    const origH = bitmap.height;

    onStatus?.('Removing background…');

    // Downscale/resize to 1024x1024 for BEN3 inference.
    const inputCanvas = makeCanvas(INPUT_SIZE, INPUT_SIZE);
    const inputCtx = inputCanvas.getContext('2d', { willReadFrequently: true });
    inputCtx.drawImage(bitmap, 0, 0, INPUT_SIZE, INPUT_SIZE);
    const inputRgba = inputCtx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;

    const tensorData = preprocessBen3RgbaToNchw(inputRgba, INPUT_SIZE, INPUT_SIZE);
    const maskData = await runBen3(tensorData, INPUT_SIZE, onStatus);

    // Put the 1024x1024 alpha matte on a canvas and resize it back to the original image dimensions.
    const maskCanvas = makeCanvas(INPUT_SIZE, INPUT_SIZE);
    const maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true });
    maskCtx.putImageData(new ImageData(maskToAlphaRgba(maskData, INPUT_SIZE, INPUT_SIZE), INPUT_SIZE, INPUT_SIZE), 0, 0);

    const resizedMaskCanvas = makeCanvas(origW, origH);
    const resizedMaskCtx = resizedMaskCanvas.getContext('2d', { willReadFrequently: true });
    resizedMaskCtx.imageSmoothingEnabled = true;
    resizedMaskCtx.imageSmoothingQuality = 'high';
    resizedMaskCtx.drawImage(maskCanvas, 0, 0, origW, origH);
    const resizedMaskRgba = resizedMaskCtx.getImageData(0, 0, origW, origH).data;

    // Apply alpha matte to original RGB pixels.
    const outCanvas = makeCanvas(origW, origH);
    const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
    outCtx.drawImage(bitmap, 0, 0, origW, origH);
    const origRgba = outCtx.getImageData(0, 0, origW, origH).data;
    const finalRgba = applyAlphaMask(origRgba, resizedMaskRgba);
    outCtx.putImageData(new ImageData(finalRgba, origW, origH), 0, 0);

    return await canvasToPngBlob(outCanvas);
  } finally {
    bitmap.close();
  }
}
