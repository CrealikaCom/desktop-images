// Generation through the shared stable-diffusion.cpp engine (sd-server, native /sdcpp/v1 API):
// one image at a time, with progress and cancel. Finished images go to the service output
// directory as PNG with a JSON file next to each (prompt, model, seed and so on).
import { randomInt } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixedSteps, presetOf } from './models.js';

const NAME_RE = /^[0-9TZ-]{20,40}-[0-9]{1,10}\.png$/;
const MAX_PROMPT = 4000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Image size: each side from 512 px in steps of 16, at most 4 megapixels in all. The real limit is
// the video memory; a size that does not fit fails in the engine and the page shows its error.
export const SIZE = Object.freeze({ min: 512, max: 4096, step: 16, pixels: 4 * 1024 * 1024 });
// Image to image: the source image comes as a data URL (the page crops it to the image size).
export const MAX_SOURCE_BYTES = 24 * 1024 * 1024;
const SOURCE_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const SOURCE_MAGIC = {
  png: (b) => b.subarray(0, 8).equals(PNG_MAGIC),
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};

export class GenerationError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function imageName(createdAt, seed) {
  return `${new Date(createdAt).toISOString().replaceAll(':', '-').replace('.', '-')}-${seed}.png`;
}

export const isImageName = (name) => NAME_RE.test(name);

// acquire() returns the engine { url, apiKey } (the host starts it if needed). models: src/models.js.
export function createGenerator({ catalog, models, acquire, outputDir, pollMs = 1000, now = () => Date.now() }) {
  let engine = null;
  let refreshed = false;
  // The current or last generation: { id, status, params, progress, image, error, ... }.
  let current = null;

  async function engineFetch(pathname, init = {}) {
    const call = () => fetch(new URL(pathname, engine.url), {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${engine.apiKey}` },
      signal: init.signal ?? AbortSignal.timeout(30000),
    });
    if (!engine) engine = await acquire();
    try {
      const res = await call();
      if (res.status !== 401) return res;
      await res.body?.cancel();
    } catch {
      // Not reachable: the engine may have been restarted with a new address and key.
    }
    engine = await acquire();
    refreshed = false;
    return call();
  }

  async function engineJson(pathname, init) {
    const res = await engineFetch(pathname, init);
    const body = await res.json().catch(() => ({}));
    return { res, body };
  }

  function validate(input) {
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) throw new GenerationError(400, 'prompt_required', 'Describe the image');
    if (prompt.length > MAX_PROMPT) throw new GenerationError(400, 'prompt_too_long', `The prompt is longer than ${MAX_PROMPT} characters`);
    const model = catalog.models.find((m) => m.id === input.model);
    if (!model) throw new GenerationError(400, 'unknown_model', 'Unknown model');
    const { width, height } = input;
    const side = (n) => Number.isInteger(n) && n >= SIZE.min && n <= SIZE.max && n % SIZE.step === 0;
    if (!side(width) || !side(height)) {
      throw new GenerationError(400, 'bad_size', `Width and height are from ${SIZE.min} to ${SIZE.max} px in steps of ${SIZE.step}`);
    }
    if (width * height > SIZE.pixels) throw new GenerationError(400, 'bad_size', 'The image is larger than 4 megapixels');
    const multiple = model.sizeMultiple ?? SIZE.step;
    if (width % multiple || height % multiple) {
      throw new GenerationError(400, 'bad_size', `Width and height of ${model.name} are multiples of ${multiple} px`);
    }
    const steps = input.steps;
    if (!Number.isInteger(steps) || steps < 1 || steps > 100) throw new GenerationError(400, 'bad_steps', 'Steps are a whole number from 1 to 100');
    const fixed = fixedSteps(model);
    if (fixed && steps !== fixed) throw new GenerationError(400, 'bad_steps', `${model.name} always draws in ${fixed} steps`);
    if (typeof input.cfg !== 'number' || !(input.cfg >= 1 && input.cfg <= 10)) throw new GenerationError(400, 'bad_cfg', 'CFG is a number from 1 to 10');
    const cfg = Math.round(input.cfg * 100) / 100;
    const lora = input.lora ?? 0;
    if (typeof lora !== 'number' || !(lora >= 0 && lora <= 1)) throw new GenerationError(400, 'bad_lora', 'The LoRA weight is from 0 to 1');
    if (lora > 0 && !model.lora) throw new GenerationError(400, 'bad_lora', `${model.name} has no speed-up LoRA`);
    let seed = input.seed;
    if (seed === undefined || seed === null || seed === '') seed = randomInt(0, 2 ** 31 - 1);
    if (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 31) throw new GenerationError(400, 'bad_seed', 'The seed is a whole number from 0 to 2147483647');
    if (input.transparentBackground !== undefined && typeof input.transparentBackground !== 'boolean') {
      throw new GenerationError(400, 'bad_transparent_background', 'Transparent background must be a boolean');
    }
    // strength is the denoising strength: 0 keeps the source image, 1 draws only from the prompt.
    let initImage = null;
    let strength = null;
    if (input.initImage !== undefined && input.initImage !== null) {
      const m = typeof input.initImage === 'string' ? SOURCE_RE.exec(input.initImage) : null;
      const bytes = m && m[2].length <= Math.ceil(MAX_SOURCE_BYTES / 3) * 4 ? Buffer.from(m[2], 'base64') : null;
      if (!bytes || bytes.length > MAX_SOURCE_BYTES || !SOURCE_MAGIC[m[1]](bytes)) {
        throw new GenerationError(400, 'bad_source_image', `The source image is a PNG, JPEG or WebP of at most ${MAX_SOURCE_BYTES / 2 ** 20} MB`);
      }
      if (typeof input.strength !== 'number' || !(input.strength >= 0 && input.strength <= 1)) {
        throw new GenerationError(400, 'bad_strength', 'The denoising strength is from 0 to 1');
      }
      initImage = input.initImage;
      strength = Math.round(input.strength * 100) / 100;
    }
    return {
      prompt, model, lora: Math.round(lora * 100) / 100, steps, cfg, width, height, seed,
      transparentBackground: input.transparentBackground === true, initImage, strength,
    };
  }

  async function save(job, b64) {
    const bytes = Buffer.from(b64, 'base64');
    const name = imageName(job.createdAt, job.params.seed);
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(path.join(outputDir, name), bytes);
    const info = {
      name,
      prompt: job.params.prompt,
      model: job.params.model,
      modelName: job.params.modelName,
      lora: job.params.lora,
      steps: job.params.steps,
      cfg: job.params.cfg,
      speed: job.params.speed,
      quality: job.params.quality,
      width: job.params.width,
      height: job.params.height,
      seed: job.params.seed,
      transparentBackground: job.params.transparentBackground,
      ...(job.params.transparentBackground ? { backgroundRemoved: false } : {}),
      ...(job.params.strength !== null ? { strength: job.params.strength } : {}),
      createdAt: new Date(job.createdAt).toISOString(),
      seconds: Math.round((now() - job.createdAt) / 100) / 10,
      media: null,
    };
    await fs.writeFile(path.join(outputDir, name.replace(/\.png$/, '.json')), JSON.stringify(info, null, 2));
    return info;
  }

  async function follow(job) {
    try {
      for (;;) {
        await new Promise((r) => setTimeout(r, pollMs));
        const { res, body } = await engineJson(`/sdcpp/v1/jobs/${encodeURIComponent(job.engineJob)}`);
        if (res.status === 404 || res.status === 410) throw new GenerationError(502, 'engine_lost_job', 'The engine restarted and lost the generation');
        if (!res.ok) throw new GenerationError(502, 'engine', `engine: HTTP ${res.status}`);
        job.progress = body.progress ?? null;
        job.queuePosition = body.queue_position ?? 0;
        if (body.status === 'completed') {
          const image = body.result?.images?.[0]?.b64_json;
          if (!image) throw new GenerationError(502, 'engine', 'The engine returned no image');
          job.image = await save(job, image);
          job.status = 'completed';
          return;
        }
        if (body.status === 'cancelled') {
          job.status = 'cancelled';
          return;
        }
        if (body.status === 'failed') throw new GenerationError(502, body.error?.code ?? 'generation_failed', body.error?.message ?? 'Generation failed');
      }
    } catch (err) {
      job.status = 'failed';
      job.error = { code: err.code ?? 'error', message: String(err.message ?? err) };
    } finally {
      job.finishedAt = now();
    }
  }

  return {
    async submit(input) {
      if (current && ['starting', 'queued', 'generating'].includes(current.status)) {
        throw new GenerationError(409, 'busy', 'An image is already being generated');
      }
      const p = validate(input);
      if (!(await models.ready(p.model.id))) throw new GenerationError(409, 'model_not_ready', `Download ${p.model.name} first`);
      const sel = await models.selection(p.model.id);
      const preset = presetOf(p.model, p);
      const job = {
        id: `g${now().toString(36)}`,
        status: 'starting',
        createdAt: now(),
        params: {
          prompt: p.prompt, model: p.model.id, modelName: p.model.name, lora: p.lora, steps: p.steps, cfg: p.cfg,
          speed: preset?.speed ?? null, quality: preset?.quality ?? null, width: p.width, height: p.height, seed: p.seed,
          transparentBackground: p.transparentBackground, strength: p.strength,
        },
        progress: null,
        image: null,
        error: null,
      };
      current = job;
      try {
        // New files appear in models/sd after a download; sd-server lists them after a rescan.
        if (!refreshed) {
          await engineFetch('/sdcpp/v1/models/refresh', { method: 'POST' }).then((r) => r.body?.cancel());
          refreshed = true;
        }
        const sample = { sample_method: sel.sampler, sample_steps: p.steps, guidance: { txt_cfg: p.cfg } };
        if (sel.scheduler) sample.scheduler = sel.scheduler;
        if (sel.flowShift !== null) sample.flow_shift = sel.flowShift;
        const { res, body } = await engineJson('/sdcpp/v1/img_gen', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            prompt: p.prompt,
            negative_prompt: '',
            width: p.width,
            height: p.height,
            seed: p.seed,
            batch_count: 1,
            model: { recipe: sel.recipe, models: sel.models },
            sample_params: sample,
            lora: p.lora > 0 && sel.lora ? [{ path: sel.lora, multiplier: p.lora }] : [],
            ...(p.initImage ? { init_image: p.initImage, strength: p.strength } : {}),
            preview: 'none',
            output_format: 'png',
          }),
        });
        if (res.status !== 202 || !body.id) {
          throw new GenerationError(502, 'engine', body.error?.message ?? body.message ?? body.error ?? `engine: HTTP ${res.status}`);
        }
        job.engineJob = body.id;
        job.status = body.status === 'generating' ? 'generating' : 'queued';
      } catch (err) {
        job.status = 'failed';
        job.error = { code: err.code ?? 'engine', message: String(err.message ?? err) };
        job.finishedAt = now();
        throw err instanceof GenerationError ? err : new GenerationError(503, 'engine', job.error.message);
      }
      job.done = follow(job).then(() => {
        if (job.status === 'generating' || job.status === 'queued') job.status = 'failed';
      });
      return this.current();
    },

    async cancel() {
      const job = current;
      if (!job?.engineJob || !['queued', 'generating'].includes(job.status)) return this.current();
      await engineFetch(`/sdcpp/v1/jobs/${encodeURIComponent(job.engineJob)}/cancel`, { method: 'POST' }).then((r) => r.body?.cancel());
      // A running job stops at the end of the current step.
      job.cancelling = true;
      return this.current();
    },

    // What the page shows: status, progress of the current sampling pass and the result.
    current() {
      if (!current) return null;
      const { id, status, params, progress, image, error, createdAt, finishedAt, queuePosition } = current;
      if (status === 'queued' || status === 'generating') {
        if (progress?.stage && progress.stage !== 'queued' && progress.stage !== 'waiting') current.status = 'generating';
      }
      return {
        id, status: current.status, params, image, error, queuePosition: queuePosition ?? 0, cancelling: Boolean(current.cancelling),
        stage: progress?.stage ?? null,
        step: progress?.unit === 'steps' ? progress.completed : null,
        steps: progress?.unit === 'steps' ? progress.total : null,
        elapsed: Math.round(((finishedAt ?? now()) - createdAt) / 1000),
      };
    },

    async idle() {
      await current?.done;
    },

    // The engine was released (the page asked, or the service is stopping).
    forget() {
      engine = null;
      refreshed = false;
    },

    patchImage(name, info) {
      if (current?.image?.name === name) current.image = info;
    },
  };
}

// Images in the output directory, newest first, from the JSON files next to them. The details
// are read once and kept; the folder is listed again on every call, so new and removed files show.
export function createGallery(outputDir) {
  const known = new Map();

  async function read(name) {
    if (known.has(name)) return known.get(name);
    let info;
    try {
      info = JSON.parse(await fs.readFile(path.join(outputDir, name.replace(/\.png$/, '.json')), 'utf8'));
    } catch {
      info = { name };
    }
    // Images made before the free settings: Turbo was the full LoRA.
    if (info.lora === undefined && info.turbo !== undefined) info.lora = info.turbo ? 1 : 0;
    known.set(name, info);
    return info;
  }

  return {
    // offset and limit page through the images that match q (in the prompt) and the model.
    async list({ offset = 0, limit = 48, q = '', model = '' } = {}) {
      const names = (await fs.readdir(outputDir).catch(() => [])).filter(isImageName).sort().reverse();
      for (const name of known.keys()) if (!names.includes(name)) known.delete(name);
      const needle = q.trim().toLowerCase();
      let matching = names;
      if (needle || model) {
        matching = [];
        for (const name of names) {
          const info = await read(name);
          if (model && info.model !== model) continue;
          if (needle && !(info.prompt ?? '').toLowerCase().includes(needle)) continue;
          matching.push(name);
        }
      }
      const images = [];
      for (const name of matching.slice(offset, offset + limit)) images.push(await read(name));
      return { images, total: matching.length, offset };
    },

    async get(name) {
      const names = await fs.readdir(outputDir).catch(() => []);
      return names.includes(name) ? read(name) : null;
    },

    async update(name, patch) {
      const file = path.join(outputDir, name.replace(/\.png$/, '.json'));
      const info = JSON.parse(await fs.readFile(file, 'utf8').catch(() => JSON.stringify({ name })));
      Object.assign(info, patch);
      await fs.writeFile(file, JSON.stringify(info, null, 2));
      known.delete(name);
      return read(name);
    },

    async replaceImage(name, bytes, patch) {
      if (!Buffer.isBuffer(bytes) || bytes.length < PNG_MAGIC.length || !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
        throw new GenerationError(400, 'invalid_png', 'Expected a PNG image');
      }
      const existing = await this.get(name);
      if (!existing) return null;
      const target = path.join(outputDir, name);
      const tmp = path.join(outputDir, `${name}.${process.pid}.tmp`);
      await fs.writeFile(tmp, bytes);
      await fs.rename(tmp, target);
      return this.update(name, patch);
    },
  };
}
