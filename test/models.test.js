// Model files: catalog checks, download with resume and checksum, readiness without re-hashing.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createModels, modelFiles, validateCatalog } from '../src/models.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');
let tmp, server, base;
const blobs = { 'a.gguf': Buffer.alloc(300000, 1), 'b.safetensors': Buffer.alloc(120000, 2), 'lora.safetensors': Buffer.alloc(50000, 3) };
const requests = [];
let cutAfter = null;

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'images-models-'));
  server = http.createServer((req, res) => {
    const name = req.url.slice(1);
    const body = blobs[name];
    requests.push(`${name} ${req.headers.range ?? ''}`.trim());
    if (!body) {
      res.writeHead(404);
      return res.end();
    }
    const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    const start = m ? Number(m[1]) : 0;
    res.writeHead(m ? 206 : 200, { 'content-length': body.length - start });
    // cutAfter: the connection breaks after that many bytes, once.
    if (cutAfter !== null) {
      const n = cutAfter;
      cutAfter = null;
      res.write(body.subarray(start, start + n));
      return setTimeout(() => res.destroy(), 20);
    }
    res.end(body.subarray(start));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

function catalog(overrides = {}) {
  const file = (name, dir) => ({ path: `${dir}/${name}`, url: `${base}/${name}`, size: blobs[name].length, sha256: sha(blobs[name]) });
  return {
    files: { a: file('a.gguf', 'diffusion_models'), b: file('b.safetensors', 'vae'), lora: file('lora.safetensors', 'loras'), ...overrides.files },
    models: [{
      id: 'm', name: 'M', recipe: 'r', components: { diffusion_model: 'a', vae: 'b' },
      normal: { steps: 20, cfg: 4 }, turbo: { lora: 'lora', strength: 0.8, steps: 8, cfg: 1 },
    }],
    sizes: [[1024, 1024]],
  };
}

test('the built-in catalog is valid: pinned https files with sizes and checksums', async () => {
  const c = validateCatalog(JSON.parse(await fs.readFile(path.join(root, 'models.json'), 'utf8')));
  assert.deepEqual(c.models.map((m) => m.id), ['z-image', 'moss-image']);
  for (const m of c.models) {
    assert.ok(m.turbo?.lora, `${m.id} has a Turbo LoRA`);
    for (const key of modelFiles(c, m)) assert.match(c.files[key].url, /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//);
  }
});

test('catalog checks: paths, urls, checksums and model references', () => {
  assert.ok(validateCatalog(catalog()));
  const bad = (patch) => () => validateCatalog({ ...catalog(), ...patch });
  assert.throws(bad({ files: { a: { ...catalog().files.a, path: '../x.gguf' } } }), /path/);
  assert.throws(bad({ files: { ...catalog().files, a: { ...catalog().files.a, url: 'http://example.com/a' } } }), /https/);
  assert.throws(bad({ files: { ...catalog().files, a: { ...catalog().files.a, sha256: 'x' } } }), /sha256/);
  assert.throws(bad({ models: [{ ...catalog().models[0], components: { diffusion_model: 'nope' } }] }), /unknown file/);
  assert.throws(bad({ sizes: [[1000, 1000]] }), /size/);
});

test('download: resumes after a broken connection, checks the hash and marks the files ready', async () => {
  const dir = path.join(tmp, 'resume', 'models', 'sd');
  const stateFile = path.join(tmp, 'resume', 'data', 'verified.json');
  const models = createModels({ catalog: catalog(), dir, stateFile });
  assert.equal(await models.ready('m'), false);
  assert.equal((await models.status()).models[0].missingBytes, 470000);

  cutAfter = 100000;
  requests.length = 0;
  await models.download('m');
  await models.idle();
  const st = await models.status();
  assert.match(st.download.error, /got|terminated|aborted|socket|premature/i);
  assert.equal(st.models[0].ready, false);
  assert.equal((await fs.stat(path.join(dir, 'diffusion_models', 'a.gguf.part'))).size, 100000);

  await models.download('m');
  await models.idle();
  assert.ok(requests.includes('a.gguf bytes=100000-'), requests.join(', '));
  assert.equal(await models.ready('m'), true);
  assert.deepEqual(await fs.readFile(path.join(dir, 'diffusion_models', 'a.gguf')), blobs['a.gguf']);
  await assert.rejects(fs.stat(path.join(dir, 'diffusion_models', 'a.gguf.part')));

  // A new instance trusts the record and does not hash or download again.
  requests.length = 0;
  const again = createModels({ catalog: catalog(), dir, stateFile });
  assert.equal(await again.ready('m'), true);
  await again.download('m');
  assert.deepEqual(requests, []);

  // A file changed on disk is no longer ready.
  await fs.appendFile(path.join(dir, 'vae', 'b.safetensors'), 'x');
  assert.equal(await again.ready('m'), false);
});

test('download: a wrong checksum is refused and the part is removed', async () => {
  const dir = path.join(tmp, 'bad', 'sd');
  const c = catalog();
  c.files.b = { ...c.files.b, sha256: '0'.repeat(64) };
  const models = createModels({ catalog: c, dir, stateFile: path.join(tmp, 'bad', 'v.json') });
  await models.download('m');
  await models.idle();
  const st = await models.status();
  assert.match(st.download.error, /SHA-256/);
  assert.equal(st.download.file, 'vae/b.safetensors');
  await assert.rejects(fs.stat(path.join(dir, 'vae', 'b.safetensors.part')));
  await assert.rejects(fs.stat(path.join(dir, 'vae', 'b.safetensors')));
});

test('a file put in place by hand is checked once instead of downloaded', async () => {
  const dir = path.join(tmp, 'manual', 'sd');
  for (const [key, name] of [['diffusion_models', 'a.gguf'], ['vae', 'b.safetensors'], ['loras', 'lora.safetensors']]) {
    await fs.mkdir(path.join(dir, key), { recursive: true });
    await fs.writeFile(path.join(dir, key, name), blobs[name]);
  }
  requests.length = 0;
  const models = createModels({ catalog: catalog(), dir, stateFile: path.join(tmp, 'manual', 'v.json') });
  assert.equal(await models.ready('m'), false);
  await models.download('m');
  await models.idle();
  assert.equal(await models.ready('m'), true);
  assert.deepEqual(requests, []);
});

test('selection: recipe, component files and the Turbo LoRA', () => {
  const models = createModels({ catalog: catalog(), dir: tmp, stateFile: path.join(tmp, 's.json') });
  assert.deepEqual(models.selection('m', false), {
    recipe: 'r', models: { diffusion_model: 'diffusion_models/a.gguf', vae: 'vae/b.safetensors' }, params: { steps: 20, cfg: 4 }, lora: [],
  });
  const t = models.selection('m', true);
  assert.equal(t.params.steps, 8);
  assert.deepEqual(t.lora, [{ path: 'lora.safetensors', multiplier: 0.8 }]);
});
