// Model files: catalog checks, download with resume and checksum, readiness without re-hashing.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGenerator } from '../src/generator.js';
import { createModels, fixedSteps, modelFiles, presetOf, validateCatalog } from '../src/models.js';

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
      lora: 'lora', presets: { slow: { cfg: 4, steps: [20, 30, 40] }, fast: { cfg: 1, steps: [6, 8, 12] } },
    }, ...(overrides.models ?? [])],
    sizes: [[1024, 1024]],
  };
}

test('the built-in catalog is valid: pinned https files with sizes and checksums', async () => {
  const c = validateCatalog(JSON.parse(await fs.readFile(path.join(root, 'models.json'), 'utf8')));
  assert.deepEqual(c.models.filter((m) => m.featured).map((m) => m.id), ['z-image', 'moss-image']);
  for (const m of c.models) {
    if (m.featured) assert.ok(m.lora && m.presets.normal && m.presets.fast, `${m.id} has a speed-up LoRA and all speeds`);
    for (const key of modelFiles(c, m)) if (!c.files[key].manual) assert.match(c.files[key].url, /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//);
  }
  // A file put in place by hand is found by its own name, and no other file of its folder is taken for it.
  const manual = Object.entries(c.files).filter(([, f]) => f.manual);
  for (const [key, f] of manual) {
    const pattern = new RegExp(f.manual.pattern, 'i');
    assert.match(path.posix.basename(f.path), pattern, key);
    for (const [other, g] of Object.entries(c.files)) {
      if (other !== key && path.posix.dirname(g.path) === path.posix.dirname(f.path)) assert.doesNotMatch(path.posix.basename(g.path), pattern, `${key} / ${other}`);
    }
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
  const m = catalog().models[0];
  assert.throws(bad({ models: [{ ...m, presets: { fast: m.presets.fast } }] }), /slow/);
  assert.throws(bad({ models: [{ ...m, presets: { slow: { cfg: 4, steps: [20, 30] } } }] }), /3 step counts/);
  assert.throws(bad({ models: [{ ...m, lora: undefined }] }), /fast needs a speed-up LoRA/);
  assert.throws(bad({ files: { ...catalog().files, a: { path: 'diffusion_models/a.gguf', manual: { page: 'ftp://x' } } } }), /page/);
  assert.throws(bad({ files: { ...catalog().files, a: { path: 'diffusion_models/a.gguf', manual: { page: 'https://example.com/' }, size: -1 } } }), /size/);
});

test('fixed schedules and size multiples: models whose recipe sets the steps and the size grid', async () => {
  const fixed = {
    id: 'h3', name: 'H3', recipe: 'r', components: { diffusion_model: 'a', embeddings_connectors: 'b', vae: 'b' },
    sizeMultiple: 32, presets: { slow: { cfg: 1, steps: [6, 6, 6] } },
  };
  const c = validateCatalog(catalog({ models: [fixed] }));
  assert.equal(fixedSteps(c.models[1]), 6);
  assert.equal(fixedSteps(c.models[0]), null);
  assert.equal(fixedSteps({ presets: { slow: { cfg: 4, steps: [20, 30, 40] } } }), null);
  assert.equal(presetOf(c.models[1], { lora: 0, steps: 6, cfg: 1 }), null);
  assert.throws(() => validateCatalog(catalog({ models: [{ ...fixed, sizeMultiple: 24 }] })), /sizeMultiple/);
  assert.throws(() => validateCatalog({ ...catalog({ models: [fixed] }), sizes: [[1024, 1024], [1040, 1040]] }), /does not suit h3/);

  const st = await createModels({ catalog: c, dir: path.join(tmp, 'fixed'), stateFile: path.join(tmp, 'fixed.json') }).status();
  assert.deepEqual(st.models.map((m) => [m.fixedSteps, m.sizeMultiple]), [[null, 16], [6, 32]]);

  const generator = createGenerator({ catalog: c, models: { ready: async () => false }, acquire: async () => assert.fail('no engine'), outputDir: tmp });
  const input = { prompt: 'a cat', model: 'h3', width: 1024, height: 1024, steps: 6, cfg: 1 };
  await assert.rejects(generator.submit({ ...input, steps: 8 }), { code: 'bad_steps' });
  await assert.rejects(generator.submit({ ...input, width: 1040 }), { code: 'bad_size' });
  await assert.rejects(generator.submit(input), { code: 'model_not_ready' });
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

test('selection: recipe, component files and the LoRA path; presets back from the values', async () => {
  const models = createModels({ catalog: catalog(), dir: tmp, stateFile: path.join(tmp, 's.json') });
  assert.deepEqual(await models.selection('m'), {
    recipe: 'r', models: { diffusion_model: 'diffusion_models/a.gguf', vae: 'vae/b.safetensors' },
    sampler: 'euler', scheduler: null, flowShift: null, lora: 'lora.safetensors',
  });
  const m = catalog().models[0];
  assert.deepEqual(presetOf(m, { lora: 1, steps: 8, cfg: 1 }), { speed: 'fast', quality: 'average' });
  assert.deepEqual(presetOf(m, { lora: 0, steps: 40, cfg: 4 }), { speed: 'slow', quality: 'best' });
  assert.equal(presetOf(m, { lora: 1, steps: 9, cfg: 1 }), null);
  assert.equal(presetOf(m, { lora: 0.5, steps: 8, cfg: 1 }), null);
});

test('a file the user puts in place: found by its pattern under any name, never downloaded', async () => {
  const dir = path.join(tmp, 'own', 'sd');
  const c = catalog({
    files: { own: { path: 'diffusion_models/own-model.safetensors', manual: { page: 'https://example.com/own', pattern: '^own.*\\.(safetensors|gguf)$' }, license: 'Own license' } },
    models: [{ id: 'own', name: 'Own', recipe: 'own', components: { diffusion_model: 'own', vae: 'b' }, presets: { slow: { cfg: 3, steps: [10, 20, 30] } } }],
  });
  const models = createModels({ catalog: c, dir, stateFile: path.join(tmp, 'own', 'v.json') });
  let own = (await models.status()).models.find((m) => m.id === 'own');
  assert.equal(own.ready, false);
  assert.equal(own.missingBytes, blobs['b.safetensors'].length);
  assert.deepEqual(own.manual, [{ name: 'own-model.safetensors', folder: path.join(dir, 'diffusion_models'), page: 'https://example.com/own', ready: false }]);
  assert.deepEqual(own.licenses, ['Own license']);

  // Download gets only the files that have a url.
  requests.length = 0;
  await models.download('own');
  await models.idle();
  assert.deepEqual(requests, ['b.safetensors']);
  assert.equal(await models.ready('own'), false);

  await models.makeFolders();
  await fs.writeFile(path.join(dir, 'diffusion_models', 'Own_Model_v2.part'), 'x');
  assert.equal(await models.ready('own'), false);
  await fs.writeFile(path.join(dir, 'diffusion_models', 'Own_Model_v2.safetensors'), 'weights');
  assert.equal(await models.ready('own'), true);
  own = (await models.status()).models.find((m) => m.id === 'own');
  assert.equal(own.manual[0].ready, true);
  assert.equal((await models.selection('own')).models.diffusion_model, 'diffusion_models/Own_Model_v2.safetensors');
  assert.equal((await models.selection('own')).lora, null);
});
