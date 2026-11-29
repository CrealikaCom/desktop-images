import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { uploadImage } from '../src/media.js';
import { BLOCK_THRESHOLD, createMediaCheck, MediaCheckError } from '../src/media-check.js';
import { preprocessRgbaToNchw, shouldBlockLocally, softmax2 } from '../public/media-check.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  const url = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
  try {
    return await fn(url);
  } finally {
    server.close();
  }
}

test('createMediaCheck downloads, verifies, caches and serves pinned assets', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'media-check-test-'));
  try {
    const modelBytes = Buffer.from('fake-onnx-model-bytes');
    const wasmBytes = Buffer.from('fake-wasm-runtime-bytes');
    const hits = new Map();

    await withServer((req, res) => {
      hits.set(req.url, (hits.get(req.url) ?? 0) + 1);
      if (req.url === '/model.onnx') return res.end(modelBytes);
      if (req.url === '/ort.wasm') return res.end(wasmBytes);
      res.writeHead(404);
      res.end();
    }, async (base) => {
      const assets = [
        { name: 'marqo-384.onnx', mime: 'application/octet-stream', url: `${base}/model.onnx`, size: modelBytes.length, sha256: sha(modelBytes) },
        { name: 'ort-wasm-simd-threaded.wasm', mime: 'application/wasm', url: `${base}/ort.wasm`, size: wasmBytes.length, sha256: sha(wasmBytes) },
      ];
      const dir = path.join(tmp, 'media-check');
      const stateFile = path.join(tmp, 'media-check-verified.json');
      const mc = createMediaCheck({ dir, stateFile, assets });

      const before = await mc.status();
      assert.equal(before.ready, false);
      assert.equal(before.missingBytes, modelBytes.length + wasmBytes.length);
      assert.equal(await mc.readAsset('marqo-384.onnx'), null);

      const ensured = await mc.ensure();
      assert.deepEqual(ensured, { ready: true, threshold: BLOCK_THRESHOLD });
      assert.equal((await mc.status()).ready, true);
      assert.equal(hits.get('/model.onnx'), 1);
      assert.equal(hits.get('/ort.wasm'), 1);

      // Subsequent ensure uses verified cache and does not re-download.
      await mc.ensure();
      assert.equal(hits.get('/model.onnx'), 1);
      assert.equal(hits.get('/ort.wasm'), 1);

      const loaded = await mc.readAsset('marqo-384.onnx');
      assert.equal(loaded.mime, 'application/octet-stream');
      assert.deepEqual(loaded.bytes, modelBytes);
      assert.equal(await mc.readAsset('../media-check-verified.json'), null);
      assert.equal(await mc.readAsset('unknown.bin'), null);

      // A new instance reads the persisted verification state without downloading again.
      const mc2 = createMediaCheck({ dir, stateFile, assets });
      assert.equal((await mc2.status()).ready, true);
      await mc2.ensure();
      assert.equal(hits.get('/model.onnx'), 1);
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('createMediaCheck rejects checksum mismatch, size mismatch and HTTP errors', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'media-check-err-'));
  try {
    const good = Buffer.from('0123456789');
    const wrongHash = Buffer.from('9876543210');
    const tooLong = Buffer.from('0123456789EXTRA');
    const tooShort = Buffer.from('0123');

    await withServer((req, res) => {
      if (req.url === '/wrong-hash') return res.end(wrongHash);
      if (req.url === '/too-long') return res.end(tooLong);
      if (req.url === '/too-short') return res.end(tooShort);
      res.writeHead(500);
      res.end();
    }, async (base) => {
      const checkCase = async (name, url, expectedCode) => {
        const dir = path.join(tmp, name);
        const mc = createMediaCheck({
          dir,
          stateFile: path.join(tmp, `${name}.json`),
          assets: [{ name: 'a.bin', mime: 'application/octet-stream', url, size: good.length, sha256: sha(good) }],
        });
        await assert.rejects(() => mc.ensure(), (err) => err instanceof MediaCheckError && err.code === expectedCode);
        const files = await fs.readdir(dir).catch(() => []);
        assert.deepEqual(files, []);
      };

      await checkCase('hash', `${base}/wrong-hash`, 'sha256_mismatch');
      await checkCase('long', `${base}/too-long`, 'size_mismatch');
      await checkCase('short', `${base}/too-short`, 'size_mismatch');
      await checkCase('http', `${base}/err`, 'download_failed');
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('preprocessRgbaToNchw, softmax2 and shouldBlockLocally behave as expected', () => {
  // 2x1 RGBA: pixel 0 = (255, 0, 127.5->128, 255), pixel 1 = (0, 255, 0, 255)
  const rgba = new Uint8ClampedArray([255, 0, 128, 255, 0, 255, 0, 255]);
  const nchw = preprocessRgbaToNchw(rgba, 2, 1);
  assert.equal(nchw.length, 6);
  // R plane: [1, -1]
  assert.ok(Math.abs(nchw[0] - 1) < 1e-6);
  assert.ok(Math.abs(nchw[1] - (-1)) < 1e-6);
  // G plane: [-1, 1]
  assert.ok(Math.abs(nchw[2] - (-1)) < 1e-6);
  assert.ok(Math.abs(nchw[3] - 1) < 1e-6);
  // B plane: [(128/255 - 0.5)/0.5, -1]
  assert.ok(Math.abs(nchw[4] - ((128 / 255 - 0.5) / 0.5)) < 1e-6);
  assert.ok(Math.abs(nchw[5] - (-1)) < 1e-6);

  assert.throws(() => preprocessRgbaToNchw(new Uint8ClampedArray(4), 2, 1));

  const [pNsfw, pSafe] = softmax2([1002, 1000]);
  assert.ok(Math.abs(pNsfw + pSafe - 1) < 1e-6);
  assert.ok(pNsfw > 0.88 && pNsfw < 0.89);

  assert.equal(shouldBlockLocally(0.9, 0.9), true);
  assert.equal(shouldBlockLocally(0.95, 0.9), true);
  assert.equal(shouldBlockLocally(0.89, 0.9), false);
  assert.equal(shouldBlockLocally(Number.NaN, 0.9), false);
});

test('uploadImage surfaces content_blocked and moderation_unavailable errors cleanly', async () => {
  const bytes = Buffer.from('png-bytes');
  let completeStatus = 422;
  let completeBody = { error: 'content_blocked' };

  await withServer(async (req, res) => {
    if (req.url === '/api/v1/uploads' && req.method === 'POST') {
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ uploadId: 'u1', chunkSize: 100, chunks: 1, chunkPath: '/u1/{index}' }));
    }
    if (req.url === '/u1/0' && req.method === 'PUT') {
      res.writeHead(200);
      return res.end('{}');
    }
    if (req.url === '/api/v1/uploads/u1/complete' && req.method === 'POST') {
      res.writeHead(completeStatus, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(completeBody));
    }
    res.writeHead(404);
    res.end();
  }, async (base) => {
    await assert.rejects(
      () => uploadImage({ base, token: async () => ({ access_token: 't' }), bytes, filename: 'a.png', title: 'a', metadata: {} }),
      (err) => err.status === 422 && err.code === 'content_blocked' && /content filter/i.test(err.message),
    );

    completeStatus = 503;
    completeBody = { error: 'moderation_unavailable' };
    await assert.rejects(
      () => uploadImage({ base, token: async () => ({ access_token: 't' }), bytes, filename: 'a.png', title: 'a', metadata: {} }),
      (err) => err.status === 503 && err.code === 'moderation_unavailable' && /temporarily unavailable/i.test(err.message),
    );
  });
});
