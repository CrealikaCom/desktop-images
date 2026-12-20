// Starts the service the way the host does: CREALIKA_* environment and the readiness line on
// stdout. The host API, sd-server and the media library are fakes; model files are small blobs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const secret = 'test-secret-0123456789';
const ISSUER = 'http://127.0.0.1/auth';
// The smallest PNG: 1×1 transparent.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const blobs = {
  'dit.gguf': Buffer.alloc(4000, 1),
  'te.gguf': Buffer.alloc(3000, 2),
  'vae.safetensors': Buffer.alloc(2000, 3),
  'lora.safetensors': Buffer.alloc(1000, 4),
  'marqo-384.onnx': Buffer.from('fake-marqo-onnx'),
  'ben3.onnx': Buffer.from('fake-ben3-onnx'),
};
const sha = (b) => createHash('sha256').update(b).digest('hex');

let tmp, files, host, sd, serviceEnv, child, base, cookie;
const opened = [];
const engineCalls = [];
const imgGen = [];
const mediaCalls = [];
let jobPolls = 0;
let failNext = false;
let rejectNextMedia = false;

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
}

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'images-test-'));
  for (const d of ['data', 'output', 'models/sd']) await fs.mkdir(path.join(tmp, d), { recursive: true });

  // Model files and the media library on one server.
  files = http.createServer(async (req, res) => {
    const name = req.url.slice('/files/'.length);
    if (req.url.startsWith('/files/') && blobs[name]) return res.end(blobs[name]);
    const auth = req.headers.authorization;
    if (req.url === '/api/v1/uploads' && req.method === 'POST') {
      mediaCalls.push({ step: 'start', auth, body: JSON.parse(await body(req)) });
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ uploadId: 'up1', chunkSize: 40, chunks: Math.ceil(PNG.length / 40), chunkPath: '/upload/up1/{index}?t=tok' }));
    }
    const part = /^\/upload\/up1\/(\d+)\?t=tok$/.exec(req.url);
    if (part && req.method === 'PUT') {
      mediaCalls.push({ step: `part ${part[1]}`, size: (await body(req)).length });
      return res.end('{}');
    }
    if (req.url === '/api/v1/uploads/up1/complete' && req.method === 'POST') {
      mediaCalls.push({ step: 'complete', auth, ua: req.headers['user-agent'], body: JSON.parse(await body(req)) });
      if (rejectNextMedia) {
        rejectNextMedia = false;
        res.writeHead(422, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'content_blocked' }));
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 'asset-1', title: 'x' }));
    }
    res.writeHead(404);
    res.end();
  });
  const filesUrl = await listen(files);
  const file = (name, dir) => ({ path: `${dir}/${name}`, url: `${filesUrl}/files/${name}`, size: blobs[name].length, sha256: sha(blobs[name]) });
  const catalogFile = path.join(tmp, 'models.json');
  await fs.writeFile(catalogFile, JSON.stringify({
    files: { dit: file('dit.gguf', 'diffusion_models'), te: file('te.gguf', 'text_encoders'), vae: file('vae.safetensors', 'vae'), lora: file('lora.safetensors', 'loras') },
    models: [{
      id: 'tiny', name: 'Tiny', recipe: 'z-image', components: { diffusion_model: 'dit', llm: 'te', vae: 'vae' },
      featured: true, sampler: 'euler', flowShift: 3, lora: 'lora',
      presets: { slow: { cfg: 4, steps: [20, 30, 40] }, normal: { cfg: 2, steps: [10, 15, 20] }, fast: { cfg: 1, steps: [6, 8, 12] } },
    }],
    sizes: [[1024, 1024], [1216, 832]],
  }));
  const mediaCheckManifest = path.join(tmp, 'media-check.json');
  await fs.writeFile(mediaCheckManifest, JSON.stringify({
    threshold: 0.9,
    assets: [{
      name: 'marqo-384.onnx',
      mime: 'application/octet-stream',
      url: `${filesUrl}/files/marqo-384.onnx`,
      size: blobs['marqo-384.onnx'].length,
      sha256: sha(blobs['marqo-384.onnx']),
    }],
  }));
  const bgRemovalManifest = path.join(tmp, 'bg-removal.json');
  await fs.writeFile(bgRemovalManifest, JSON.stringify({
    assets: [{
      name: 'ben3.onnx',
      mime: 'application/octet-stream',
      url: `${filesUrl}/files/ben3.onnx`,
      size: blobs['ben3.onnx'].length,
      sha256: sha(blobs['ben3.onnx']),
    }],
  }));

  // sd-server: native API with a key; a job is generating on the first poll, done on the second.
  sd = http.createServer(async (req, res) => {
    const send = (status, b) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    if (req.headers.authorization !== 'Bearer sd-key') return send(401, {});
    if (req.url === '/sdcpp/v1/models/refresh' && req.method === 'POST') return send(200, { errors: [] });
    if (req.url === '/sdcpp/v1/img_gen' && req.method === 'POST') {
      imgGen.push(JSON.parse(await body(req)));
      jobPolls = 0;
      return send(202, { id: `job${imgGen.length}`, status: 'queued' });
    }
    const m = /^\/sdcpp\/v1\/jobs\/(job\d+)(\/cancel)?$/.exec(req.url);
    if (m && m[2]) return send(200, { id: m[1], status: 'generating', cancel_requested: true });
    if (m) {
      jobPolls++;
      if (jobPolls < 2) return send(200, { id: m[1], status: 'generating', progress: { stage: 'sampling', completed: 3, total: 8, unit: 'steps' } });
      if (failNext) {
        failNext = false;
        return send(200, { id: m[1], status: 'failed', error: { code: 'generation_failed', message: 'out of memory' } });
      }
      return send(200, { id: m[1], status: 'completed', result: { output_format: 'png', images: [{ index: 0, b64_json: PNG.toString('base64') }] } });
    }
    return send(404, {});
  });
  const sdUrl = await listen(sd);

  host = http.createServer(async (req, res) => {
    const send = (status, b) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    if (req.headers.authorization !== 'Bearer launcher-token') return send(401, { error: 'unauthorized' });
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/v1/session') {
      return send(200, { mode: 'signed-in', issuer: ISSUER, user: { sub: 'u1', username: 'tester' }, resources: [filesUrl] });
    }
    if (url.pathname === '/v1/preferences') return send(200, { locale: 'en', theme: 'dark' });
    if (url.pathname === '/v1/token') {
      return url.searchParams.get('resource') === filesUrl ? send(200, { access_token: 'media-token', expires_at: Date.now() + 60000 }) : send(403, {});
    }
    if (url.pathname === '/v1/engines') {
      return send(200, { engines: [{ id: 'sd', name: 'stable-diffusion.cpp', version: 'v1', accel: 'vulkan', installed: true, running: false, declared: true, perModel: false, models: path.join(tmp, 'models/sd') }], external: [] });
    }
    if (url.pathname === '/v1/services') {
      return send(200, { services: [{ id: 'dummy', name: 'Dummy', description: '', installed: true, running: false, current: false }, { id: 'images', name: 'Images', description: '', installed: true, running: true, current: true }] });
    }
    const open = /^\/v1\/services\/([\w-]+)\/open$/.exec(url.pathname);
    if (open && req.method === 'POST') {
      opened.push(open[1]);
      return send(200, { result: 'started' });
    }
    const m = /^\/v1\/engines\/(\w+)\/(acquire|release)$/.exec(url.pathname);
    if (m && req.method === 'POST') {
      engineCalls.push(`${m[2]} ${m[1]}`);
      return send(200, m[2] === 'acquire' ? { id: 'sd', url: sdUrl, apiKey: 'sd-key', version: 'v1', accel: 'vulkan', models: path.join(tmp, 'models/sd') } : { ok: true });
    }
    return send(404, { error: 'not_found' });
  });
  const hostUrl = await listen(host);

  serviceEnv = {
    CREALIKA_SERVICE_ID: 'images',
    CREALIKA_HOME: tmp,
    CREALIKA_DATA_DIR: path.join(tmp, 'data'),
    CREALIKA_OUTPUT_DIR: path.join(tmp, 'output'),
    CREALIKA_MODELS_DIR: path.join(tmp, 'models'),
    CREALIKA_LAUNCHER_URL: hostUrl,
    CREALIKA_LAUNCHER_TOKEN: 'launcher-token',
    CREALIKA_SERVICE_SECRET: secret,
    CREALIKA_IMAGES_CATALOG: catalogFile,
    CREALIKA_MEDIA_CHECK_MANIFEST: mediaCheckManifest,
    CREALIKA_BG_REMOVAL_MANIFEST: bgRemovalManifest,
    CREALIKA_MEDIA_URL: filesUrl,
  };
  await startService();
});

async function startService() {
  child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, ...serviceEnv },
  });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c;
      const m = /CREALIKA_READY (\{.*\})/.exec(buf);
      if (m) resolve(JSON.parse(m[1]).port);
    });
    child.on('exit', (code) => reject(new Error(`service exited with ${code}`)));
  });
  base = `http://127.0.0.1:${port}`;
  const launch = await fetch(`${base}/crealika/launch?secret=${secret}`, { redirect: 'manual' });
  cookie = launch.headers.get('set-cookie').split(';')[0];
}

after(async () => {
  child?.kill();
  for (const s of [files, sd, host]) s?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const get = (p) => fetch(base + p, { headers: { cookie } });
const post = (p, b) => fetch(base + p, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(b ?? {}) });
const state = async () => (await get('/api/state')).json();

async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const st = await state();
    if (check(st)) return st;
    if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(st)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('the page and the state need the launch cookie', async () => {
  assert.equal((await fetch(`${base}/api/state`)).status, 403);
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /crealika-preferences/);
  const st = await state();
  assert.deepEqual(st.sizeLimits, { min: 512, max: 4096, step: 16, pixels: 4194304 });
  assert.equal(st.models[0].featured, true);
  assert.deepEqual(st.models[0].presets.fast, { cfg: 1, steps: [6, 8, 12] });
  assert.equal(st.user.username, 'tester');
  assert.equal(st.media, true);
  assert.equal(st.engine.installed, true);
  assert.deepEqual(st.models.map((m) => [m.id, m.ready, m.missingBytes]), [['tiny', false, 10000]]);
  assert.equal(st.modelsDir, path.join(tmp, 'models/sd'));
});

test('generating needs the model files; downloading puts them into models/sd', async () => {
  const early = await post('/api/generate', { prompt: 'a fox', model: 'tiny', steps: 8, cfg: 1, width: 1024, height: 1024 });
  assert.equal(early.status, 409);
  assert.equal((await early.json()).error, 'model_not_ready');

  assert.equal((await post('/api/models/tiny/download')).status, 202);
  await until((st) => st.models[0].ready && !st.download);
  assert.deepEqual(await fs.readFile(path.join(tmp, 'models/sd/diffusion_models/dit.gguf')), blobs['dit.gguf']);
  assert.equal((await post('/api/models/nope/download')).status, 404);
});

const job = (patch) => ({ prompt: 'a fox', model: 'tiny', lora: 1, steps: 8, cfg: 1, width: 1024, height: 1024, ...patch });
const PNG_URL = `data:image/png;base64,${PNG.toString('base64')}`;

test('settings and sizes are checked: steps, CFG, LoRA weight, 512 px to 4 megapixels in steps of 16', async () => {
  for (const patch of [
    { width: 1000 }, { width: 496 }, { width: 2048, height: 2064 }, { steps: 0 }, { steps: 101 }, { steps: 8.5 },
    { cfg: 0.5 }, { cfg: 11 }, { cfg: '3' }, { lora: 1.2 }, { lora: -0.1 }, { prompt: ' ' }, { seed: -1 },
    { transparentBackground: 'yes' },
    { initImage: 'not-a-data-url', strength: 0.5 }, { initImage: PNG_URL }, { initImage: PNG_URL, strength: 1.5 },
    { initImage: PNG_URL, strength: '0.5' }, { initImage: `data:image/png;base64,${Buffer.from('not a png').toString('base64')}`, strength: 0.5 },
    { initImage: `data:image/gif;base64,${PNG.toString('base64')}`, strength: 0.5 },
  ]) {
    const res = await post('/api/generate', job(patch));
    assert.equal(res.status, 400, JSON.stringify(patch));
  }
});

test('a generation goes to sd-server with the recipe, files, LoRA weight, steps and CFG, and is saved', async () => {
  const res = await post('/api/generate', job({ prompt: 'a fox in snow', width: 1216, height: 832, seed: 42 }));
  assert.equal(res.status, 202);
  assert.equal((await post('/api/generate', job({ prompt: 'again' }))).status, 409);
  const st = await until((s) => s.generation.status === 'completed');
  assert.deepEqual(engineCalls, ['acquire sd']);

  const req = imgGen.at(-1);
  assert.equal(req.prompt, 'a fox in snow');
  assert.equal(req.seed, 42);
  assert.deepEqual([req.width, req.height], [1216, 832]);
  assert.deepEqual(req.model, { recipe: 'z-image', models: { diffusion_model: 'diffusion_models/dit.gguf', llm: 'text_encoders/te.gguf', vae: 'vae/vae.safetensors' } });
  assert.deepEqual(req.lora, [{ path: 'lora.safetensors', multiplier: 1 }]);
  assert.deepEqual(req.sample_params, { sample_method: 'euler', sample_steps: 8, guidance: { txt_cfg: 1 }, flow_shift: 3 });

  const name = st.generation.image.name;
  assert.match(name, /-42\.png$/);
  assert.deepEqual(await fs.readFile(path.join(tmp, 'output', name)), PNG);
  const img = await get(`/api/images/${name}`);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
  assert.equal((await get('/api/images/..%2Fdata%2Fmodels-verified.json')).status, 404);

  const { images } = await (await get('/api/images')).json();
  assert.equal(images[0].name, name);
  assert.equal(images[0].prompt, 'a fox in snow');
  assert.deepEqual([images[0].lora, images[0].steps, images[0].cfg, images[0].speed, images[0].quality], [1, 8, 1, 'fast', 'average']);
});

test('without the LoRA nothing is sent for it, half a LoRA is its weight; a missing seed is random; failures are reported', async () => {
  await post('/api/generate', job({ prompt: 'a cat', lora: 0, steps: 33, cfg: 3.5 }));
  let st = await until((s) => s.generation.status === 'completed' && s.generation.params.prompt === 'a cat');
  let req = imgGen.at(-1);
  assert.deepEqual(req.lora, []);
  assert.equal(req.sample_params.sample_steps, 33);
  assert.equal(req.sample_params.guidance.txt_cfg, 3.5);
  assert.ok(Number.isInteger(req.seed) && req.seed >= 0);
  assert.equal(st.generation.params.seed, req.seed);
  assert.equal(st.generation.params.speed, null);

  await post('/api/generate', job({ prompt: 'a cat at noon', lora: 0.5, steps: 15, cfg: 2, width: 2048, height: 2048 }));
  st = await until((s) => s.generation.status === 'completed' && s.generation.params.prompt === 'a cat at noon');
  req = imgGen.at(-1);
  assert.deepEqual(req.lora, [{ path: 'lora.safetensors', multiplier: 0.5 }]);
  assert.deepEqual([st.generation.params.speed, st.generation.params.quality], ['normal', 'average']);

  failNext = true;
  await post('/api/generate', job({ prompt: 'a dog' }));
  const failed = await until((s) => s.generation.status === 'failed');
  assert.equal(failed.generation.error.message, 'out of memory');
});

test('the history pages through the images and filters them by prompt and model', async () => {
  const all = await (await get('/api/images')).json();
  assert.equal(all.total, 3);
  assert.deepEqual(all.images.map((x) => x.prompt), ['a cat at noon', 'a cat', 'a fox in snow']);
  const page = await (await get('/api/images?offset=1&limit=1')).json();
  assert.deepEqual([page.total, page.offset, page.images.map((x) => x.prompt)], [3, 1, ['a cat']]);
  const cats = await (await get('/api/images?q=CAT&limit=10')).json();
  assert.deepEqual([cats.total, cats.images.map((x) => x.prompt)], [2, ['a cat at noon', 'a cat']]);
  assert.equal((await (await get('/api/images?model=other')).json()).total, 0);
  assert.equal((await (await get('/api/images?model=tiny&q=fox')).json()).total, 1);

  // An image made before the free settings: Turbo means the full LoRA.
  const old = '2026-01-01T00-00-00-000Z-7.png';
  await fs.writeFile(path.join(tmp, 'output', old), PNG);
  await fs.writeFile(path.join(tmp, 'output', old.replace('.png', '.json')), JSON.stringify({ name: old, prompt: 'old', model: 'tiny', turbo: true, steps: 8, cfg: 1 }));
  const last = await (await get('/api/images?offset=3')).json();
  assert.deepEqual([last.images[0].name, last.images[0].lora], [old, 1]);
});

test('an image goes to the media library with a token issued for it, in parts', async () => {
  const { images } = await (await get('/api/images')).json();
  const fox = images.find((x) => x.prompt === 'a fox in snow');
  const res = await post(`/api/images/${fox.name}/media`);
  assert.equal(res.status, 201);
  const { image } = await res.json();
  assert.equal(image.media.assetId, 'asset-1');

  const start = mediaCalls.find((c) => c.step === 'start');
  assert.equal(start.auth, 'Bearer media-token');
  assert.equal(start.body.size, PNG.length);
  assert.equal(start.body.sha256, sha(PNG));
  assert.equal(mediaCalls.filter((c) => c.step.startsWith('part')).reduce((n, c) => n + c.size, 0), PNG.length);
  const complete = mediaCalls.find((c) => c.step === 'complete');
  assert.equal(complete.body.metadata.prompt, 'a fox in snow');
  assert.equal(complete.body.metadata.seed, 42);
  assert.match(complete.body.metadata.generatorVersion, /^\d+\.\d+\.\d+/);
  assert.equal(complete.ua, `CrealikaDesktopImages/${complete.body.metadata.generatorVersion}`);
  // Kept next to the image, so the page shows it is already in the library.
  assert.equal(JSON.parse(await fs.readFile(path.join(tmp, 'output', fox.name.replace('.png', '.json')), 'utf8')).media.assetId, 'asset-1');

  const cat = images.find((x) => x.prompt === 'a cat');
  rejectNextMedia = true;
  const blocked = await post(`/api/images/${cat.name}/media`);
  assert.equal(blocked.status, 422);
  assert.equal((await blocked.json()).error, 'content_blocked');
  assert.equal(JSON.parse(await fs.readFile(path.join(tmp, 'output', cat.name.replace('.png', '.json')), 'utf8')).media, null);
});

test('media check assets are downloaded on demand and served only after verification', async () => {
  const script = await get('/media-check.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-security-policy'), /'wasm-unsafe-eval'/);
  assert.equal((await get('/api/media-check/assets/marqo-384.onnx')).status, 404);

  const ensured = await post('/api/media-check/ensure');
  assert.equal(ensured.status, 200);
  assert.deepEqual(await ensured.json(), { ready: true, threshold: 0.9 });

  const asset = await get('/api/media-check/assets/marqo-384.onnx');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'application/octet-stream');
  assert.deepEqual(Buffer.from(await asset.arrayBuffer()), blobs['marqo-384.onnx']);
  assert.equal((await get('/api/media-check/assets/..%2Fmedia-check-verified.json')).status, 404);
});

test('background removal assets and transparent PNG replacement work end to end', async () => {
  const script = await get('/bg-removal.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-security-policy'), /'wasm-unsafe-eval'/);
  const workerScript = await get('/bg-removal-worker.js');
  assert.equal(workerScript.status, 200);
  assert.equal((await get('/api/bg-removal/assets/ben3.onnx')).status, 404);

  const ensured = await post('/api/bg-removal/ensure');
  assert.equal(ensured.status, 200);
  assert.deepEqual(await ensured.json(), { ready: true });

  const asset = await get('/api/bg-removal/assets/ben3.onnx');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'application/octet-stream');
  assert.deepEqual(Buffer.from(await asset.arrayBuffer()), blobs['ben3.onnx']);
  assert.equal((await get('/api/bg-removal/assets/..%2Fbg-removal-verified.json')).status, 404);

  const genRes = await post('/api/generate', job({ prompt: 'a fox cutout', seed: 99, transparentBackground: true }));
  assert.equal(genRes.status, 202);
  const st = await until((s) => s.generation.status === 'completed' && s.generation.params.prompt === 'a fox cutout');
  assert.equal(st.generation.image.transparentBackground, true);
  assert.equal(st.generation.image.backgroundRemoved, false);

  const name = st.generation.image.name;
  const bad = await fetch(`${base}/api/images/${encodeURIComponent(name)}/transparent`, {
    method: 'PUT',
    headers: { cookie, origin: base, 'content-type': 'image/png' },
    body: Buffer.from('not-a-png'),
  });
  assert.equal(bad.status, 400);

  const transparentPng = Buffer.concat([PNG, Buffer.from('extra-meta-bytes')]);
  const putRes = await fetch(`${base}/api/images/${encodeURIComponent(name)}/transparent`, {
    method: 'PUT',
    headers: { cookie, origin: base, 'content-type': 'image/png' },
    body: transparentPng,
  });
  assert.equal(putRes.status, 200);
  const { image } = await putRes.json();
  assert.equal(image.transparentBackground, true);
  assert.equal(image.backgroundRemoved, true);
  assert.deepEqual(await fs.readFile(path.join(tmp, 'output', name)), transparentPng);
  assert.equal((await state()).generation.image.backgroundRemoved, true);
});

test('image to image sends the source image and the denoising strength, and keeps the strength', async () => {
  const res = await post('/api/generate', job({ prompt: 'a fox from a photo', seed: 7, initImage: PNG_URL, strength: 0.35 }));
  assert.equal(res.status, 202);
  const started = await res.json();
  assert.equal(started.params.strength, 0.35);
  assert.equal(JSON.stringify(started).includes(PNG.toString('base64')), false);
  const st = await until((s) => s.generation.status === 'completed' && s.generation.params.prompt === 'a fox from a photo');
  const req = imgGen.at(-1);
  assert.equal(req.init_image, PNG_URL);
  assert.equal(req.strength, 0.35);
  assert.equal(st.generation.image.strength, 0.35);
  const saved = JSON.parse(await fs.readFile(path.join(tmp, 'output', st.generation.image.name.replace(/\.png$/, '.json')), 'utf8'));
  assert.equal(saved.strength, 0.35);

  // Text to image sends neither and saves no strength.
  await post('/api/generate', job({ prompt: 'a fox from nothing', strength: 0.5 }));
  const plain = await until((s) => s.generation.status === 'completed' && s.generation.params.prompt === 'a fox from nothing');
  assert.equal('init_image' in imgGen.at(-1), false);
  assert.equal('strength' in imgGen.at(-1), false);
  assert.equal(plain.generation.image.strength, undefined);

  const huge = await post('/api/generate', job({ initImage: `data:image/png;base64,${'A'.repeat(34 * 2 ** 20)}`, strength: 0.5 }));
  assert.equal(huge.status, 413);
});

test('releasing the engine hands it back to the host', async () => {
  assert.equal((await post('/api/engine/release')).status, 200);
  assert.ok(engineCalls.includes('release sd'));
  assert.equal((await state()).engine.held, false);
});

test('the header switcher lists services and starts one through the host', async () => {
  const { services } = await (await get('/api/services')).json();
  assert.deepEqual(services.map((s) => [s.id, s.current]), [['dummy', false], ['images', true]]);
  const res = await post('/api/services/dummy/open');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { result: 'started' });
  assert.deepEqual(opened, ['dummy']);
});

test('the settings survive a restart on another port', async () => {
  const put = (b) => fetch(`${base}/api/settings`, { method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const read = async () => (await get('/api/settings')).json();
  assert.deepEqual(await read(), {});
  const settings = { model: 'tiny', speed: 'slow', adv: { lora: 0.5, steps: 12 } };
  assert.equal((await put(settings)).status, 200);
  assert.equal((await put([1])).status, 400);

  const exited = once(child, 'exit');
  child.kill();
  await exited;
  await startService();
  assert.deepEqual(await read(), settings);

  await fs.writeFile(path.join(tmp, 'data', 'settings.json'), '{"model":');
  assert.deepEqual(await read(), {});
});
