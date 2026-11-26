// Generation through the shared stable-diffusion.cpp engine (sd-server, native /sdcpp/v1 API):
// one image at a time, with progress and cancel. Finished images go to the service output
// directory as PNG with a JSON file next to each (prompt, model, seed and so on).
import { randomInt } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const NAME_RE = /^[0-9TZ-]{20,40}-[0-9]{1,10}\.png$/;
const MAX_PROMPT = 4000;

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
    if (!catalog.sizes.some(([w, h]) => w === input.width && h === input.height)) throw new GenerationError(400, 'bad_size', 'Unsupported size');
    let seed = input.seed;
    if (seed === undefined || seed === null || seed === '') seed = randomInt(0, 2 ** 31 - 1);
    if (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 31) throw new GenerationError(400, 'bad_seed', 'The seed is a whole number from 0 to 2147483647');
    return { prompt, model, turbo: Boolean(input.turbo) && Boolean(model.turbo), width: input.width, height: input.height, seed };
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
      turbo: job.params.turbo,
      width: job.params.width,
      height: job.params.height,
      seed: job.params.seed,
      steps: job.params.steps,
      cfg: job.params.cfg,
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
      const sel = models.selection(p.model.id, p.turbo);
      const job = {
        id: `g${now().toString(36)}`,
        status: 'starting',
        createdAt: now(),
        params: {
          prompt: p.prompt, model: p.model.id, modelName: p.model.name, turbo: p.turbo,
          width: p.width, height: p.height, seed: p.seed, steps: sel.params.steps, cfg: sel.params.cfg,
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
        const guidance = { txt_cfg: sel.params.cfg };
        const sample = { sample_method: sel.params.sampler ?? 'euler', sample_steps: sel.params.steps, guidance };
        if (sel.params.scheduler) sample.scheduler = sel.params.scheduler;
        if (sel.params.flowShift !== undefined) sample.flow_shift = sel.params.flowShift;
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
            lora: sel.lora,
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
  };
}

// Images in the output directory, newest first, from the JSON files next to them.
export async function listImages(outputDir, limit = 48) {
  const names = (await fs.readdir(outputDir).catch(() => [])).filter(isImageName).sort().reverse().slice(0, limit);
  const out = [];
  for (const name of names) {
    try {
      out.push(JSON.parse(await fs.readFile(path.join(outputDir, name.replace(/\.png$/, '.json')), 'utf8')));
    } catch {
      out.push({ name });
    }
  }
  return out;
}

export async function updateInfo(outputDir, name, patch) {
  const file = path.join(outputDir, name.replace(/\.png$/, '.json'));
  const info = JSON.parse(await fs.readFile(file, 'utf8').catch(() => JSON.stringify({ name })));
  Object.assign(info, patch);
  await fs.writeFile(file, JSON.stringify(info, null, 2));
  return info;
}
