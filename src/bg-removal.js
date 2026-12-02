// On-demand assets for client-side background removal with BEN3 (PramaLLC/BEN3, MIT).
// Downloads and SHA-256-verifies the ONNX model and ONNX Runtime Web WASM files when the user
// generates an image with a transparent background. Until a hosted BEN3 ONNX URL is pinned here
// (or provided via CREALIKA_BG_REMOVAL_MANIFEST), a locally exported ben3.onnx placed in
// <dataDir>/bg-removal/ben3.onnx is used directly.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const BEN3_MODEL_NAME = 'ben3.onnx';

export const ORT_WEBGPU_ASSETS = [
  {
    name: 'ort.webgpu.min.mjs',
    mime: 'text/javascript; charset=utf-8',
    license: 'MIT',
    url: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs',
    size: 70742,
    sha256: '329cd956772397a1aedd668e911195d39afefb182f6fc14aafa4f08ac8d8f379',
  },
  {
    name: 'ort-wasm-simd-threaded.asyncify.mjs',
    mime: 'text/javascript; charset=utf-8',
    license: 'MIT',
    url: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.mjs',
    size: 53457,
    sha256: '59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302',
  },
  {
    name: 'ort-wasm-simd-threaded.asyncify.wasm',
    mime: 'application/wasm',
    license: 'MIT',
    url: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm',
    size: 28747738,
    sha256: 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec',
  },
];

export const BG_REMOVAL_ASSETS = [
  {
    name: BEN3_MODEL_NAME,
    mime: 'application/octet-stream',
    license: 'MIT',
    url: 'https://huggingface.co/Crealika/BEN3-ONNX/resolve/39eec8b229faabf547c4952993288dcf81dc3309/ben3.onnx',
    size: 434057333,
    sha256: '798ff57f5cd8eef08eb8475f663369644ace44af14e2f3f261146e2322379af2',
  },
  ...ORT_WEBGPU_ASSETS,
];

export class BgRemovalError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

export function createBgRemoval({
  dir,
  stateFile,
  assets = BG_REMOVAL_ASSETS,
  fetch: fetchImpl = globalThis.fetch,
}) {
  const byName = new Map(assets.map((a) => [a.name, a]));
  let verified = null;
  let pending = null;

  async function loadVerified() {
    if (verified) return verified;
    try {
      verified = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    } catch {
      verified = {};
    }
    return verified;
  }

  async function saveVerified(map) {
    verified = map;
    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(map, null, 2));
    await fs.rename(tmp, stateFile);
  }

  async function isReady(asset, map) {
    const target = path.join(dir, asset.name);
    const st = await fs.stat(target).catch(() => null);
    if (!st || !st.isFile() || st.size === 0) return false;
    // Unpinned local drop-in (used before a hosted BEN3 ONNX URL is configured).
    if (!asset.url) return true;
    if (st.size !== asset.size) return false;
    const rec = map[asset.name];
    if (rec && rec.size === st.size && rec.mtimeMs === st.mtimeMs && rec.sha256 === asset.sha256) {
      return true;
    }
    const actual = await sha256File(target);
    if (actual !== asset.sha256) return false;
    map[asset.name] = { size: st.size, mtimeMs: st.mtimeMs, sha256: actual };
    await saveVerified(map);
    return true;
  }

  async function downloadOne(asset, map) {
    if (await isReady(asset, map)) return;
    if (!asset.url) {
      throw new BgRemovalError(
        409,
        'model_not_configured',
        `Background removal model ${asset.name} is not installed. Export PramaLLC/BEN3 to ONNX and place ${asset.name} in ${dir}, or set CREALIKA_BG_REMOVAL_MANIFEST.`,
      );
    }
    await fs.mkdir(dir, { recursive: true });
    const target = path.join(dir, asset.name);
    const part = `${target}.part`;
    let res;
    try {
      res = await fetchImpl(asset.url, {
        headers: { 'accept-encoding': 'identity' },
        signal: AbortSignal.timeout(600000),
      });
    } catch (err) {
      throw new BgRemovalError(502, 'download_failed', `Could not download ${asset.name}: ${err.message}`);
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new BgRemovalError(502, 'download_failed', `Could not download ${asset.name}: HTTP ${res.status}`);
    }

    const hash = createHash('sha256');
    let received = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        if (received > asset.size) {
          cb(new BgRemovalError(502, 'size_mismatch', `${asset.name} exceeded expected size`));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(part));
      if (received !== asset.size) {
        throw new BgRemovalError(502, 'size_mismatch', `${asset.name} size mismatch`);
      }
      const actual = hash.digest('hex');
      if (actual !== asset.sha256) {
        throw new BgRemovalError(502, 'sha256_mismatch', `${asset.name} checksum mismatch`);
      }
      await fs.rename(part, target);
      const st = await fs.stat(target);
      map[asset.name] = { size: st.size, mtimeMs: st.mtimeMs, sha256: actual };
      await saveVerified(map);
    } catch (err) {
      await fs.rm(part, { force: true });
      throw err;
    }
  }

  return {
    async status() {
      const map = await loadVerified();
      let ready = true;
      let missingBytes = 0;
      let totalBytes = 0;
      let configured = true;
      for (const a of assets) {
        const assetReady = await isReady(a, map);
        if (typeof a.size === 'number') totalBytes += a.size;
        if (!assetReady) {
          ready = false;
          if (!a.url) configured = false;
          if (typeof a.size === 'number') missingBytes += a.size;
        }
      }
      return { ready, configured, totalBytes, missingBytes, dir };
    },

    async ensure() {
      if (pending) return pending;
      pending = (async () => {
        const map = await loadVerified();
        for (const asset of assets) {
          await downloadOne(asset, map);
        }
        return { ready: true };
      })().finally(() => {
        pending = null;
      });
      return pending;
    },

    async readAsset(name) {
      const asset = byName.get(name);
      if (!asset) return null;
      const map = await loadVerified();
      if (!(await isReady(asset, map))) return null;
      const bytes = await fs.readFile(path.join(dir, asset.name)).catch(() => null);
      if (!bytes) return null;
      return { bytes, mime: asset.mime };
    },
  };
}
