// Crealika Desktop Images: image generation on this computer through the shared
// stable-diffusion.cpp engine. Downloads its models into the shared models/sd directory, keeps
// the images in its output directory and, for a signed-in user, sends them to the media library.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  accessToken, acquireEngine, EngineUnavailable, launcherGet, listEngines, preferences, preferencesMeta, readEnv, readJson, releaseEngine,
  sendJson, sendText, serve, servicesRoute, serveUiCore, setPreferences,
} from './lib/crealika-service.js';
import { BgRemovalError, createBgRemoval } from './src/bg-removal.js';
import { createGallery, createGenerator, GenerationError, isImageName, MAX_SOURCE_BYTES, SIZE } from './src/generator.js';
import { MediaError, mediaUrl, uploadImage } from './src/media.js';
import { createMediaCheck, MediaCheckError } from './src/media-check.js';
import { createModels, ModelsError } from './src/models.js';
import { createSettings, isSettings } from './src/settings.js';

const cfg = readEnv();
const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(await fs.readFile(path.join(here, 'crealika-service.json'), 'utf8'));
const ENGINE = 'sd';
// CREALIKA_IMAGES_CATALOG: another models.json, for trying other model files during development.
const catalog = JSON.parse(await fs.readFile(process.env.CREALIKA_IMAGES_CATALOG || path.join(here, 'models.json'), 'utf8'));
// The engine's own models folder (models/sd), where sd-server looks for files.
const engineInfo = (await listEngines(cfg).catch(() => ({ engines: [] }))).engines?.find((e) => e.id === ENGINE);
const models = createModels({
  catalog,
  dir: engineInfo?.models ?? path.join(cfg.modelsDir ?? path.join(cfg.home, 'models'), ENGINE),
  stateFile: path.join(cfg.dataDir, 'models-verified.json'),
});
await models.makeFolders().catch(() => {});
const gallery = createGallery(cfg.outputDir);
const settings = createSettings(path.join(cfg.dataDir, 'settings.json'));
let held = false;
const generator = createGenerator({
  catalog,
  models,
  outputDir: cfg.outputDir,
  acquire: async () => {
    const e = await acquireEngine(cfg, ENGINE);
    held = true;
    return e;
  },
});

const mediaCheckManifest = process.env.CREALIKA_MEDIA_CHECK_MANIFEST
  ? JSON.parse(await fs.readFile(process.env.CREALIKA_MEDIA_CHECK_MANIFEST, 'utf8'))
  : null;
const mediaCheck = createMediaCheck({
  dir: path.join(cfg.dataDir, 'media-check'),
  stateFile: path.join(cfg.dataDir, 'media-check-verified.json'),
  ...(mediaCheckManifest ? { assets: mediaCheckManifest.assets, threshold: mediaCheckManifest.threshold } : {}),
});

const bgRemovalManifest = process.env.CREALIKA_BG_REMOVAL_MANIFEST
  ? JSON.parse(await fs.readFile(process.env.CREALIKA_BG_REMOVAL_MANIFEST, 'utf8'))
  : null;
const bgRemoval = createBgRemoval({
  dir: path.join(cfg.dataDir, 'bg-removal'),
  stateFile: path.join(cfg.dataDir, 'bg-removal-verified.json'),
  ...(bgRemovalManifest ? { assets: bgRemovalManifest.assets } : {}),
});

const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
  '/bg-removal.js': ['public/bg-removal.js', 'text/javascript; charset=utf-8'],
  '/bg-removal-worker.js': ['public/bg-removal-worker.js', 'text/javascript; charset=utf-8'],
  '/media-check.js': ['public/media-check.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['public/style.css', 'text/css; charset=utf-8'],
};

const ERRORS = [GenerationError, MediaError, MediaCheckError, BgRemovalError];
const MAX_PNG_BYTES = 64 * 1024 * 1024;

async function readBinary(req, maxBytes = MAX_PNG_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new GenerationError(413, 'too_large', 'Image exceeds maximum size');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

serve(cfg, async (req, res, url) => {
  try {
    await route(req, res, url);
  } catch (err) {
    if (ERRORS.some((E) => err instanceof E)) return sendJson(res, err.status, { error: err.code, message: err.message });
    if (err instanceof ModelsError) return sendJson(res, err.code === 'unknown_model' ? 404 : 409, { error: err.code, message: err.message });
    if (err instanceof EngineUnavailable) {
      return sendJson(res, err.code === 'not_installed' ? 409 : 503, { error: err.code, message: err.code === 'not_installed' ? 'Install stable-diffusion.cpp in Crealika Desktop, Engines' : err.message });
    }
    throw err;
  }
});

async function route(req, res, url) {
  const { pathname } = url;
  if (req.method === 'GET' && (await serveUiCore(res, pathname))) return;
  if (await servicesRoute(cfg, req, res, url)) return;
  const file = STATIC[pathname];
  if (file && req.method === 'GET') {
    let body = await fs.readFile(path.join(here, file[0]));
    // The page gets the shared theme before its first paint.
    if (pathname === '/') body = String(body).replace('<!--preferences-->', preferencesMeta(await preferences(cfg)));
    res.writeHead(200, {
      'content-type': file[1],
      'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob:; worker-src 'self' blob:",
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
    });
    return res.end(body);
  }
  if (pathname === '/api/state' && req.method === 'GET') {
    const [session, prefs, modelState, engines, bgState] = await Promise.all([
      launcherGet(cfg, '/v1/session'), preferences(cfg), models.status(), listEngines(cfg).catch(() => ({ engines: [] })), bgRemoval.status(),
    ]);
    const sd = engines.engines?.find((e) => e.id === ENGINE) ?? null;
    return sendJson(res, 200, {
      user: session.user ? { sub: session.user.sub, username: session.user.username ?? null } : null,
      media: Boolean(mediaUrl(session)),
      preferences: prefs,
      engine: sd ? { installed: sd.installed, version: sd.version, accel: sd.accel, running: sd.running, held } : null,
      models: modelState.models,
      download: modelState.download,
      modelsDir: modelState.dir,
      bgRemoval: bgState,
      sizes: catalog.sizes.map(([width, height]) => ({ width, height })),
      sizeLimits: SIZE,
      generation: generator.current(),
    });
  }
  if (pathname === '/api/preferences' && req.method === 'PUT') {
    return sendJson(res, 200, await setPreferences(cfg, await readJson(req)));
  }
  if (pathname === '/api/settings' && req.method === 'GET') {
    return sendJson(res, 200, await settings.read());
  }
  if (pathname === '/api/settings' && req.method === 'PUT') {
    const value = await readJson(req);
    if (!isSettings(value)) return sendJson(res, 400, { error: 'bad_settings', message: 'Settings are a JSON object' });
    await settings.write(value);
    return sendJson(res, 200, value);
  }
  let m = /^\/api\/models\/([a-z0-9.-]+)\/download$/.exec(pathname);
  if (m && req.method === 'POST') {
    await models.download(m[1]);
    return sendJson(res, 202, { download: (await models.status()).download });
  }
  if (pathname === '/api/download/cancel' && req.method === 'POST') {
    await models.cancel();
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/generate' && req.method === 'POST') {
    // Room for the source image of image to image, as base64. A body that is too large is not read
    // to the end, so the connection is closed after the answer.
    const limit = Math.ceil(MAX_SOURCE_BYTES / 3) * 4 + (1 << 20);
    const tooLarge = () => {
      res.setHeader('connection', 'close');
      return new GenerationError(413, 'too_large', 'The source image is too large');
    };
    if (Number(req.headers['content-length']) > limit) throw tooLarge();
    const body = await readJson(req, limit).catch((err) => {
      throw err.message === 'request body is too large' ? tooLarge() : err;
    });
    return sendJson(res, 202, await generator.submit({
      prompt: body.prompt, model: body.model, lora: body.lora, steps: body.steps, cfg: body.cfg,
      width: body.width, height: body.height, seed: body.seed,
      transparentBackground: body.transparentBackground, initImage: body.initImage, strength: body.strength,
    }));
  }
  if (pathname === '/api/generate/cancel' && req.method === 'POST') {
    return sendJson(res, 200, await generator.cancel());
  }
  if (pathname === '/api/engine/release' && req.method === 'POST') {
    generator.forget();
    held = false;
    await releaseEngine(cfg, ENGINE);
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/images' && req.method === 'GET') {
    const q = url.searchParams;
    const int = (name, fallback, max) => Math.min(max, Math.max(0, Number.parseInt(q.get(name) ?? '', 10) || fallback));
    const page = await gallery.list({
      offset: int('offset', 0, Number.MAX_SAFE_INTEGER), limit: int('limit', 48, 500), q: (q.get('q') ?? '').slice(0, 200), model: q.get('model') ?? '',
    });
    return sendJson(res, 200, { ...page, dir: cfg.outputDir });
  }
  m = /^\/api\/images\/([^/]+)$/.exec(pathname);
  if (m && req.method === 'GET') {
    const name = decodeURIComponent(m[1]);
    if (!isImageName(name)) return sendText(res, 404, 'not found');
    const bytes = await fs.readFile(path.join(cfg.outputDir, name)).catch(() => null);
    if (!bytes) return sendText(res, 404, 'not found');
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=31536000, immutable' });
    return res.end(bytes);
  }
  if (pathname === '/api/media-check/ensure' && req.method === 'POST') {
    return sendJson(res, 200, await mediaCheck.ensure());
  }
  m = /^\/api\/media-check\/assets\/([a-z0-9._-]+)$/.exec(pathname);
  if (m && req.method === 'GET') {
    const asset = await mediaCheck.readAsset(m[1]);
    if (!asset) return sendText(res, 404, 'not found');
    res.writeHead(200, { 'content-type': asset.mime, 'cache-control': 'private, max-age=31536000, immutable' });
    return res.end(asset.bytes);
  }
  if (pathname === '/api/bg-removal/ensure' && req.method === 'POST') {
    return sendJson(res, 200, await bgRemoval.ensure());
  }
  m = /^\/api\/bg-removal\/assets\/([a-z0-9._-]+)$/.exec(pathname);
  if (m && req.method === 'GET') {
    const asset = await bgRemoval.readAsset(m[1]);
    if (!asset) return sendText(res, 404, 'not found');
    res.writeHead(200, {
      'content-type': asset.mime,
      'cache-control': 'private, max-age=31536000, immutable',
      'cross-origin-resource-policy': 'same-origin',
    });
    return res.end(asset.bytes);
  }
  m = /^\/api\/images\/([^/]+)\/transparent$/.exec(pathname);
  if (m && req.method === 'PUT') {
    const name = decodeURIComponent(m[1]);
    if (!isImageName(name)) return sendJson(res, 404, { error: 'not_found' });
    const bytes = await readBinary(req);
    const updated = await gallery.replaceImage(name, bytes, { transparentBackground: true, backgroundRemoved: true });
    if (!updated) return sendJson(res, 404, { error: 'not_found' });
    generator.patchImage(name, updated);
    return sendJson(res, 200, { image: updated });
  }
  m = /^\/api\/images\/([^/]+)\/media$/.exec(pathname);
  if (m && req.method === 'POST') {
    const name = decodeURIComponent(m[1]);
    if (!isImageName(name)) return sendJson(res, 404, { error: 'not_found' });
    const base = mediaUrl(await launcherGet(cfg, '/v1/session'));
    if (!base) throw new MediaError(403, 'no_media', 'Sign in with Crealika ID in Crealika Desktop to use the media library');
    const bytes = await fs.readFile(path.join(cfg.outputDir, name)).catch(() => null);
    if (!bytes) return sendJson(res, 404, { error: 'not_found' });
    const info = (await gallery.get(name)) ?? { name };
    const asset = await uploadImage({
      base,
      token: () => accessToken(cfg, base),
      bytes,
      filename: name,
      title: (info.prompt ?? name).slice(0, 120),
      clientVersion: manifest.version,
      metadata: {
        generator: 'Crealika Desktop Images',
        generatorVersion: manifest.version,
        prompt: info.prompt, model: info.modelName ?? info.model, seed: info.seed, width: info.width, height: info.height,
        steps: info.steps, cfg: info.cfg, lora: info.lora, speed: info.speed, quality: info.quality, strength: info.strength,
        transparentBackground: Boolean(info.transparentBackground && info.backgroundRemoved !== false),
      },
    });
    const updated = await gallery.update(name, { media: { assetId: asset.id, at: new Date().toISOString() } });
    return sendJson(res, 201, { image: updated });
  }
  return sendText(res, 404, 'not found');
}
