// Image models: which files each one needs, which of them are on disk, and downloading the rest.
//
// Files go to the shared models/sd directory, where stable-diffusion.cpp finds them, so another
// service can use them too. A file counts as ready once its SHA-256 matched: the result is kept
// in the service data directory with the file's size and modification time, so the files are
// not hashed again on every start. Downloads resume from a .part file next to the target.
//
// A file without a url is one the user gets and puts in place themselves (a model whose license
// does not allow downloading it for them): any file in its folder whose name matches its pattern
// is used, so it does not have to be renamed.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const KEY_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const SLOTS = new Set(['diffusion_model', 'llm', 'llm_vision', 'embeddings_connectors', 'vae', 'tokenizer', 'model', 'clip_l', 't5xxl']);
// Basic settings: Speed is the weight of the speed-up LoRA, Quality picks one of three step counts.
export const SPEEDS = Object.freeze({ slow: 0, normal: 0.5, fast: 1 });
export const QUALITIES = Object.freeze(['low', 'average', 'best']);

export class ModelsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// https, or http on this computer (development and tests).
function isAllowedUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
  } catch {
    return false;
  }
}

export function validateCatalog(catalog) {
  const files = catalog?.files ?? {};
  for (const [key, f] of Object.entries(files)) {
    if (!KEY_RE.test(key)) throw new Error(`models: bad file key ${key}`);
    const rel = path.posix.normalize(f.path ?? '');
    if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel) || rel !== f.path) throw new Error(`models: bad path for ${key}`);
    if (f.manual) {
      if (f.url) throw new Error(`models: ${key} is either downloaded or put in place by the user`);
      // The size of the suggested file, shown on the Models tab; any matching file is used.
      if (f.size !== undefined && !(Number.isSafeInteger(f.size) && f.size > 0)) throw new Error(`models: bad size for ${key}`);
      if (!isAllowedUrl(f.manual.page)) throw new Error(`models: ${key} needs a page to get it from`);
      try {
        new RegExp(f.manual.pattern ?? '', 'i');
      } catch {
        throw new Error(`models: ${key} has a bad pattern`);
      }
      continue;
    }
    if (!isAllowedUrl(f.url)) throw new Error(`models: ${key} needs an https url`);
    if (!Number.isSafeInteger(f.size) || f.size <= 0) throw new Error(`models: ${key} needs a size`);
    if (!/^[0-9a-f]{64}$/.test(f.sha256 ?? '')) throw new Error(`models: ${key} needs a sha256`);
  }
  const ids = new Set();
  for (const m of catalog?.models ?? []) {
    if (!KEY_RE.test(m.id ?? '') || ids.has(m.id)) throw new Error(`models: bad or repeated model id ${m.id}`);
    ids.add(m.id);
    if (typeof m.recipe !== 'string' || !m.recipe) throw new Error(`models: ${m.id} needs a recipe`);
    for (const [slot, key] of Object.entries(m.components ?? {})) {
      if (!SLOTS.has(slot)) throw new Error(`models: ${m.id} has an unknown slot ${slot}`);
      if (!files[key]) throw new Error(`models: ${m.id} needs an unknown file ${key}`);
    }
    if (m.lora && !files[m.lora]) throw new Error(`models: ${m.id} needs an unknown file ${m.lora}`);
    if (m.lora && !files[m.lora].path.startsWith('loras/')) throw new Error(`models: the LoRA of ${m.id} must be in loras/`);
    if (!m.presets?.slow) throw new Error(`models: ${m.id} needs slow presets`);
    for (const [speed, p] of Object.entries(m.presets)) {
      if (!(speed in SPEEDS)) throw new Error(`models: ${m.id} has an unknown speed ${speed}`);
      if (SPEEDS[speed] > 0 && !m.lora) throw new Error(`models: ${m.id} ${speed} needs a speed-up LoRA`);
      if (!Array.isArray(p.steps) || p.steps.length !== QUALITIES.length || !p.steps.every((n) => Number.isInteger(n) && n >= 1 && n <= 100)) {
        throw new Error(`models: ${m.id} ${speed} needs ${QUALITIES.length} step counts`);
      }
      if (typeof p.cfg !== 'number' || p.cfg < 1 || p.cfg > 10) throw new Error(`models: ${m.id} ${speed} needs cfg`);
    }
    if (m.sizeMultiple !== undefined && ![16, 32, 64].includes(m.sizeMultiple)) throw new Error(`models: ${m.id} has a bad sizeMultiple`);
  }
  if (!ids.size) throw new Error('models: no models');
  for (const s of catalog.sizes ?? []) {
    if (!Array.isArray(s) || s.length !== 2 || !s.every((n) => Number.isInteger(n) && n >= 256 && n <= 2048 && n % 16 === 0)) {
      throw new Error(`models: bad size ${JSON.stringify(s)}`);
    }
  }
  if (!catalog.sizes?.length) throw new Error('models: no sizes');
  // Every format of the Basic list has to suit every model.
  for (const m of catalog.models) {
    if (m.sizeMultiple && catalog.sizes.flat().some((n) => n % m.sizeMultiple)) throw new Error(`models: a size does not suit ${m.id}`);
  }
  return catalog;
}

// The files a model needs: its components and the speed-up LoRA.
export function modelFiles(catalog, model) {
  const keys = [...Object.values(model.components ?? {})];
  if (model.lora) keys.push(model.lora);
  return [...new Set(keys)];
}

// A model whose sampling schedule is fixed by its recipe (custom sigmas): it has no speed-up LoRA
// and the same step count everywhere. sd-server takes the step count from the schedule.
export function fixedSteps(model) {
  if (model.lora) return null;
  const all = Object.values(model.presets).flatMap((p) => p.steps);
  return all.every((n) => n === all[0]) ? all[0] : null;
}

// The Basic settings these values come from, or null when they were set by hand (or there is no
// choice: the steps are fixed).
export function presetOf(model, { lora, steps, cfg }) {
  if (fixedSteps(model)) return null;
  for (const [speed, p] of Object.entries(model.presets)) {
    const quality = QUALITIES[p.steps.indexOf(steps)];
    if (quality && SPEEDS[speed] === lora && p.cfg === cfg) return { speed, quality };
  }
  return null;
}

export function createModels({ catalog, dir, stateFile, fetch = globalThis.fetch, now = () => Date.now() }) {
  validateCatalog(catalog);
  let verified = null;
  // The one download running at a time: { model, file, received, total, done, controller }.
  let job = null;
  let lastError = null;

  async function loadVerified() {
    if (verified) return verified;
    try {
      verified = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    } catch {
      verified = {};
    }
    return verified;
  }

  async function saveVerified() {
    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(verified, null, 2));
    await fs.rename(tmp, stateFile);
  }

  const target = (key) => path.join(dir, ...catalog.files[key].path.split('/'));

  // Where a file put in place by the user is: its own name first, then any name matching the pattern.
  async function locate(key) {
    const f = catalog.files[key];
    const folder = path.posix.dirname(f.path);
    const pattern = f.manual.pattern ? new RegExp(f.manual.pattern, 'i') : null;
    const names = await fs.readdir(path.join(dir, ...folder.split('/'))).catch(() => []);
    const name = names.includes(path.posix.basename(f.path)) ? path.posix.basename(f.path) : names.sort().find((n) => pattern?.test(n) && !n.endsWith('.part'));
    if (!name) return null;
    const st = await fs.stat(path.join(dir, ...folder.split('/'), name)).catch(() => null);
    return st?.isFile() && st.size > 0 ? `${folder}/${name}` : null;
  }

  async function fileReady(key) {
    const f = catalog.files[key];
    if (f.manual) return Boolean(await locate(key));
    const st = await fs.stat(target(key)).catch(() => null);
    if (!st || st.size !== f.size) return false;
    const v = (await loadVerified())[f.path];
    return Boolean(v && v.sha256 === f.sha256 && v.size === st.size && v.mtimeMs === st.mtimeMs);
  }

  async function markVerified(key) {
    const f = catalog.files[key];
    const st = await fs.stat(target(key));
    // Re-read first, so a record written meanwhile by another process is kept.
    verified = null;
    (await loadVerified())[f.path] = { sha256: f.sha256, size: st.size, mtimeMs: st.mtimeMs, at: new Date(now()).toISOString() };
    await saveVerified();
  }

  async function hashFile(file, onBytes) {
    const hash = createHash('sha256');
    await pipeline(createReadStream(file), new Transform({
      transform(chunk, _enc, cb) {
        hash.update(chunk);
        onBytes?.(chunk.length);
        cb();
      },
    }));
    return hash.digest('hex');
  }

  async function status() {
    const files = {};
    for (const key of Object.keys(catalog.files)) files[key] = await fileReady(key);
    const size = (k) => catalog.files[k].size ?? 0;
    return {
      dir,
      models: catalog.models.map((m) => {
        const keys = modelFiles(catalog, m);
        const missing = keys.filter((k) => !files[k] && !catalog.files[k].manual);
        return {
          id: m.id,
          name: m.name,
          source: m.source ?? null,
          featured: Boolean(m.featured),
          lora: Boolean(m.lora),
          presets: m.presets,
          fixedSteps: fixedSteps(m),
          sizeMultiple: m.sizeMultiple ?? 16,
          licenses: [...new Set(keys.map((k) => catalog.files[k].license).filter(Boolean))],
          ready: keys.every((k) => files[k]),
          size: keys.reduce((n, k) => n + size(k), 0),
          missingBytes: missing.reduce((n, k) => n + size(k), 0),
          // Files the user gets themselves: where from, and the folder to put them in.
          manual: keys.filter((k) => catalog.files[k].manual).map((k) => ({
            name: path.posix.basename(catalog.files[k].path),
            folder: path.join(dir, ...path.posix.dirname(catalog.files[k].path).split('/')),
            page: catalog.files[k].manual.page,
            ready: files[k],
          })),
        };
      }),
      download: job
        ? { model: job.model, file: catalog.files[job.file]?.path ?? null, stage: job.stage, received: job.received, total: job.total, error: null }
        : lastError,
    };
  }

  async function ready(modelId) {
    const m = catalog.models.find((x) => x.id === modelId);
    if (!m) return false;
    for (const key of modelFiles(catalog, m)) if (!(await fileReady(key))) return false;
    return true;
  }

  // Downloads one file into <target>.part, resuming what is there, checks it and moves it in place.
  async function fetchFile(key, signal) {
    const f = catalog.files[key];
    const dest = target(key);
    const part = `${dest}.part`;
    await fs.mkdir(path.dirname(dest), { recursive: true });

    // A complete file that was never checked (copied by hand, or a crash before the record).
    const st = await fs.stat(dest).catch(() => null);
    if (st?.size === f.size) {
      job.stage = 'checking';
      if ((await hashFile(dest, (n) => { job.received += n; })) === f.sha256) return markVerified(key);
      job.received -= f.size;
      await fs.rm(dest, { force: true });
    }

    let have = (await fs.stat(part).catch(() => null))?.size ?? 0;
    if (have > f.size) {
      await fs.rm(part, { force: true });
      have = 0;
    }
    const hash = createHash('sha256');
    if (have) {
      job.stage = 'checking';
      await pipeline(createReadStream(part), new Transform({ transform(c, _e, cb) { hash.update(c); cb(); } }));
    }
    job.received += have;
    job.stage = 'downloading';
    if (have < f.size) {
      const res = await fetch(f.url, { headers: have ? { range: `bytes=${have}-` } : {}, signal, redirect: 'follow' });
      if (have && res.status === 200) {
        // No range support: start over.
        await res.body?.cancel();
        await fs.rm(part, { force: true });
        job.received -= have;
        return fetchFile(key, signal);
      }
      if (!(res.ok || res.status === 206) || !res.body) throw new ModelsError('download_failed', `${f.path}: HTTP ${res.status}`);
      await pipeline(
        Readable.fromWeb(res.body),
        new Transform({
          transform(chunk, _enc, cb) {
            hash.update(chunk);
            job.received += chunk.length;
            have += chunk.length;
            cb(have > f.size ? new ModelsError('download_failed', `${f.path}: larger than expected`) : null, chunk);
          },
        }),
        createWriteStream(part, { flags: have ? 'a' : 'w' }),
        { signal },
      );
    }
    if (have !== f.size) throw new ModelsError('download_failed', `${f.path}: got ${have} of ${f.size} bytes`);
    if (hash.digest('hex') !== f.sha256) {
      await fs.rm(part, { force: true });
      throw new ModelsError('checksum_mismatch', `${f.path}: SHA-256 does not match`);
    }
    await fs.rename(part, dest);
    await markVerified(key);
  }

  async function run(model, keys) {
    try {
      for (const key of keys) {
        if (job.controller.signal.aborted) break;
        job.file = key;
        await fetchFile(key, job.controller.signal);
      }
      lastError = null;
    } catch (err) {
      lastError = job.controller.signal.aborted
        ? null
        : { model, file: catalog.files[job.file]?.path ?? null, stage: 'failed', received: job.received, total: job.total, error: String(err.message ?? err) };
    } finally {
      job = null;
    }
  }

  return {
    status,
    ready,

    // Starts downloading what the model is missing; returns at once. One download at a time.
    async download(modelId) {
      const m = catalog.models.find((x) => x.id === modelId);
      if (!m) throw new ModelsError('unknown_model', `unknown model ${modelId}`);
      if (job) {
        if (job.model === modelId) return;
        throw new ModelsError('busy', 'another model is downloading');
      }
      const keys = [];
      for (const key of modelFiles(catalog, m)) if (!catalog.files[key].manual && !(await fileReady(key))) keys.push(key);
      if (!keys.length) return;
      const total = keys.reduce((n, k) => n + catalog.files[k].size, 0);
      await fs.mkdir(dir, { recursive: true });
      const { bavail, bsize } = await fs.statfs(dir);
      // Partly downloaded files already take some of the space; the margin covers that roughly.
      if (bavail * bsize < total + 1e9) {
        throw new ModelsError('no_space', `${Math.ceil(total / 1e9)} GB are needed in ${dir}, ${Math.floor((bavail * bsize) / 1e9)} GB are free`);
      }
      lastError = null;
      job = { model: modelId, file: keys[0], stage: 'downloading', received: 0, total, controller: new AbortController() };
      job.done = run(modelId, keys);
    },

    // Stops the download; the .part file stays and the next download resumes it.
    async cancel() {
      if (!job) return;
      const { done } = job;
      job.controller.abort();
      await done;
    },

    // What sd-server needs for a generation: the recipe, component file paths and the LoRA path
    // (sd-server names LoRAs by their path inside loras/).
    async selection(modelId) {
      const m = catalog.models.find((x) => x.id === modelId);
      if (!m) throw new ModelsError('unknown_model', `unknown model ${modelId}`);
      const where = async (key) => (catalog.files[key].manual ? await locate(key) : catalog.files[key].path);
      const models = {};
      for (const [slot, key] of Object.entries(m.components)) models[slot] = await where(key);
      const lora = m.lora ? await where(m.lora) : null;
      return {
        recipe: m.recipe,
        models,
        sampler: m.sampler ?? 'euler',
        scheduler: m.scheduler ?? null,
        flowShift: m.flowShift ?? null,
        lora: lora ? lora.slice('loras/'.length) : null,
      };
    },

    // The folders for files the user puts in place, so the folder named on the page is there.
    async makeFolders() {
      for (const f of Object.values(catalog.files)) {
        if (f.manual) await fs.mkdir(path.join(dir, ...path.posix.dirname(f.path).split('/')), { recursive: true });
      }
    },

    // Waits for a running download (tests and shutdown).
    async idle() {
      await job?.done;
    },
  };
}
