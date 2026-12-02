import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BgRemovalError, createBgRemoval } from '../src/bg-removal.js';
import { applyAlphaMask, IMAGENET_MEAN, IMAGENET_STD, maskToAlphaRgba, preprocessBen3RgbaToNchw } from '../public/bg-removal.js';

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

test('createBgRemoval downloads, verifies, caches and serves pinned assets', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bg-removal-test-'));
  try {
    const modelBytes = Buffer.from('fake-ben3-onnx-bytes');
    const wasmBytes = Buffer.from('fake-ort-wasm-bytes');
    const hits = new Map();

    await withServer((req, res) => {
      hits.set(req.url, (hits.get(req.url) ?? 0) + 1);
      if (req.url === '/ben3.onnx') return res.end(modelBytes);
      if (req.url === '/ort.wasm') return res.end(wasmBytes);
      res.writeHead(404);
      res.end();
    }, async (base) => {
      const assets = [
        { name: 'ben3.onnx', mime: 'application/octet-stream', url: `${base}/ben3.onnx`, size: modelBytes.length, sha256: sha(modelBytes) },
        { name: 'ort-wasm-simd-threaded.wasm', mime: 'application/wasm', url: `${base}/ort.wasm`, size: wasmBytes.length, sha256: sha(wasmBytes) },
      ];
      const dir = path.join(tmp, 'bg-removal');
      const stateFile = path.join(tmp, 'bg-removal-verified.json');
      const bg = createBgRemoval({ dir, stateFile, assets });

      const before = await bg.status();
      assert.equal(before.ready, false);
      assert.equal(before.configured, true);
      assert.equal(before.missingBytes, modelBytes.length + wasmBytes.length);
      assert.equal(await bg.readAsset('ben3.onnx'), null);

      const ensured = await bg.ensure();
      assert.deepEqual(ensured, { ready: true });
      assert.equal((await bg.status()).ready, true);
      assert.equal(hits.get('/ben3.onnx'), 1);

      await bg.ensure();
      assert.equal(hits.get('/ben3.onnx'), 1);

      const loaded = await bg.readAsset('ben3.onnx');
      assert.equal(loaded.mime, 'application/octet-stream');
      assert.deepEqual(loaded.bytes, modelBytes);
      assert.equal(await bg.readAsset('../bg-removal-verified.json'), null);
      assert.equal(await bg.readAsset('unknown.bin'), null);

      const bg2 = createBgRemoval({ dir, stateFile, assets });
      assert.equal((await bg2.status()).ready, true);
      await bg2.ensure();
      assert.equal(hits.get('/ben3.onnx'), 1);
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('createBgRemoval supports local drop-in ben3.onnx when url is null and reports model_not_configured when missing', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bg-removal-local-'));
  try {
    const dir = path.join(tmp, 'bg-removal');
    const stateFile = path.join(tmp, 'bg-removal-verified.json');
    const assets = [{ name: 'ben3.onnx', mime: 'application/octet-stream', url: null, size: null, sha256: null }];
    const bg = createBgRemoval({ dir, stateFile, assets });

    const before = await bg.status();
    assert.equal(before.ready, false);
    assert.equal(before.configured, false);
    await assert.rejects(() => bg.ensure(), (err) => err instanceof BgRemovalError && err.code === 'model_not_configured' && err.status === 409);

    const localBytes = Buffer.from('local-exported-ben3-onnx');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'ben3.onnx'), localBytes);

    const after = await bg.status();
    assert.equal(after.ready, true);
    assert.equal(after.configured, true);
    assert.deepEqual(await bg.ensure(), { ready: true });
    const loaded = await bg.readAsset('ben3.onnx');
    assert.deepEqual(loaded.bytes, localBytes);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('createBgRemoval rejects checksum mismatch, size mismatch and HTTP errors', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bg-removal-err-'));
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
        const bg = createBgRemoval({
          dir,
          stateFile: path.join(tmp, `${name}.json`),
          assets: [{ name: 'ben3.onnx', mime: 'application/octet-stream', url, size: good.length, sha256: sha(good) }],
        });
        await assert.rejects(() => bg.ensure(), (err) => err instanceof BgRemovalError && err.code === expectedCode);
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

test('BEN3 preprocessing and alpha mask helpers preserve RGB and normalize with ImageNet stats', () => {
  const rgba = new Uint8ClampedArray([255, 0, 128, 255, 0, 255, 64, 255]);
  const nchw = preprocessBen3RgbaToNchw(rgba, 2, 1);
  assert.equal(nchw.length, 6);
  assert.ok(Math.abs(nchw[0] - (1 - IMAGENET_MEAN[0]) / IMAGENET_STD[0]) < 1e-6);
  assert.ok(Math.abs(nchw[1] - (0 - IMAGENET_MEAN[0]) / IMAGENET_STD[0]) < 1e-6);
  assert.ok(Math.abs(nchw[2] - (0 - IMAGENET_MEAN[1]) / IMAGENET_STD[1]) < 1e-6);
  assert.ok(Math.abs(nchw[3] - (1 - IMAGENET_MEAN[1]) / IMAGENET_STD[1]) < 1e-6);
  assert.ok(Math.abs(nchw[4] - (128 / 255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2]) < 1e-6);
  assert.ok(Math.abs(nchw[5] - (64 / 255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2]) < 1e-6);

  const maskRgba = maskToAlphaRgba(new Float32Array([-0.5, 0.5, 1.5, Number.NaN]), 2, 2);
  assert.deepEqual([maskRgba[3], maskRgba[7], maskRgba[11], maskRgba[15]], [0, 128, 255, 0]);

  const orig = new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 200]);
  const alpha = new Uint8ClampedArray([255, 255, 255, 0, 255, 255, 255, 128]);
  const combined = applyAlphaMask(orig, alpha);
  assert.deepEqual([...combined], [10, 20, 30, 0, 40, 50, 60, Math.round((200 * 128) / 255)]);
});
