// On-demand assets for the client-side media library pre-upload check.
// Local generation is never filtered; these files are downloaded only when a signed-in user sends
// an image to the Crealika media library, and each file is verified against its pinned SHA-256.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const BLOCK_THRESHOLD = 0.9;

export const ORT_WASM_ASSETS = [
  {
    name: 'ort.wasm.min.mjs',
    mime: 'text/javascript; charset=utf-8',
    license: 'MIT',
    url: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.wasm.min.mjs',
    size: 53725,
    sha256: 'c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234',
  },
  {
    name: 'ort-wasm-simd-threaded.mjs',
    mime: 'text/javascript; charset=utf-8',
    license: 'MIT',
    url: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.mjs',
    size: 24738,
    sha256: '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3',
  },
  {
    name: 'ort-wasm-simd-threaded.wasm',
    mime: 'application/wasm',
    license: 'MIT',
    url: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm',
    size: 14848852,
    sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d',
  },
];

export const MEDIA_CHECK_ASSETS = [
  {
    name: 'marqo-384.onnx',
    mime: 'application/octet-stream',
    license: 'Apache-2.0',
    url: 'https://huggingface.co/KanariKanaru/nsfw-image-detection-384-onnx/resolve/8edc47eedf74b30fd379673bc202fe3b754b1538/model.onnx',
    size: 22450633,
    sha256: 'e9350e576608afe4b57a089ffeb0ebafa1389cdcea4882dd61df28c45f1c24d2',
  },
  ...ORT_WASM_ASSETS,
];

export class MediaCheckError extends Error {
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

export function createMediaCheck({
  dir,
  stateFile,
  assets = MEDIA_CHECK_ASSETS,
  threshold = BLOCK_THRESHOLD,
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
    const tmp = `${stateFile}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(map, null, 2));
    await fs.rename(tmp, stateFile);
  }

  async function isReady(asset, map) {
    const target = path.join(dir, asset.name);
    const st = await fs.stat(target).catch(() => null);
    if (!st || !st.isFile() || st.size !== asset.size) return false;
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
    await fs.mkdir(dir, { recursive: true });
    const target = path.join(dir, asset.name);
    const part = `${target}.part`;
    let res;
    try {
      res = await fetchImpl(asset.url, {
        headers: { 'accept-encoding': 'identity' },
        signal: AbortSignal.timeout(120000),
      });
    } catch (err) {
      throw new MediaCheckError(502, 'download_failed', `Could not download ${asset.name}: ${err.message}`);
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new MediaCheckError(502, 'download_failed', `Could not download ${asset.name}: HTTP ${res.status}`);
    }

    const hash = createHash('sha256');
    let received = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        if (received > asset.size) {
          cb(new MediaCheckError(502, 'size_mismatch', `${asset.name} exceeded expected size`));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(part));
      if (received !== asset.size) {
        throw new MediaCheckError(502, 'size_mismatch', `${asset.name} size mismatch`);
      }
      const actual = hash.digest('hex');
      if (actual !== asset.sha256) {
        throw new MediaCheckError(502, 'sha256_mismatch', `${asset.name} checksum mismatch`);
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
    threshold,

    async status() {
      const map = await loadVerified();
      let missingBytes = 0;
      let totalBytes = 0;
      for (const a of assets) {
        totalBytes += a.size;
        if (!(await isReady(a, map))) missingBytes += a.size;
      }
      return { ready: missingBytes === 0, totalBytes, missingBytes, threshold };
    },

    async ensure() {
      if (pending) return pending;
      pending = (async () => {
        const map = await loadVerified();
        for (const asset of assets) {
          await downloadOne(asset, map);
        }
        return { ready: true, threshold };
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
