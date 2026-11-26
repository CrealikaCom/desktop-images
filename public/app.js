// Images page: the form, model downloads, the current generation and recent images.
import { applyTheme, createBusy, mountAppHeader, showToast } from '/crealika-ui-core/crealika-ui.js';

const $ = (id) => document.getElementById(id);
let state = null;
let images = [];
// The image shown on the right: a name from the history.
let shown = null;
let turbo = true;
let busy = null;
let busyFor = null;

async function api(url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message ?? `HTTP ${res.status}`);
  return data;
}

// The switcher between Crealika Desktop services: the host focuses a running service, starts an
// installed one, or shows the rest in the launcher. Without the list the header shows the title.
async function serviceSwitcher() {
  try {
    const { services } = await api('/api/services');
    return {
      current: services.find((s) => s.current)?.id,
      guests: true,
      items: services.map((s) => ({
        id: s.id,
        name: s.name,
        summary: s.installed ? undefined : 'Not installed: opens Crealika Desktop',
        onSelect: () => {
          api(`/api/services/${s.id}/open`, { method: 'POST' }).catch((err) => showToast(err.message));
        },
      })),
    };
  } catch {
    return undefined;
  }
}

// Signing in and out happens in the launcher, so the header has no sign-in button or sign out.
const header = mountAppHeader({
  locale: 'en',
  locales: ['en'],
  title: 'Images',
  switcher: await serviceSwitcher(),
  account: undefined,
  preferences: {
    get: () => ({ locale: 'en', theme: state?.preferences.theme ?? 'system' }),
    preview: (value) => applyTheme(value.theme),
    store: (value) => {
      api('/api/preferences', { method: 'PUT', body: value }).catch((err) => console.error(err));
    },
  },
});

const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;
const ACCEL = { cpu: 'CPU', vulkan: 'Vulkan', cuda: 'CUDA', metal: 'Metal' };
const STAGES = {
  queued: 'Waiting in the queue',
  waiting: 'Waiting for the engine',
  preparing: 'Loading the model',
  conditioning: 'Reading the prompt',
  sampling: 'Drawing',
  vae_decode: 'Finishing the image',
  encoding: 'Saving',
};

// Names of the formats by their (rounded) aspect ratio.
const FORMATS = { 1: 'Square 1:1', 1.29: 'Landscape 4:3', 0.78: 'Portrait 3:4', 1.46: 'Landscape 3:2', 0.68: 'Portrait 2:3', 1.75: 'Wide 16:9', 0.57: 'Tall 9:16' };

function ratio(w, h) {
  const name = FORMATS[Math.round((w / h) * 100) / 100];
  return `${name ?? 'Custom'} · ${w}×${h}`;
}

function option(value, label, selected) {
  return Object.assign(document.createElement('option'), { value, textContent: label, selected });
}

function currentModel() {
  return state?.models.find((m) => m.id === $('model').value) ?? state?.models[0];
}

function renderForm() {
  const keepModel = $('model').value || localStorage.getItem('images.model');
  $('model').replaceChildren(...state.models.map((m) => option(m.id, m.ready ? m.name : `${m.name} (not downloaded)`, m.id === keepModel)));
  const keepSize = $('size').value || localStorage.getItem('images.size');
  $('size').replaceChildren(...state.sizes.map((s) => option(`${s.width}x${s.height}`, ratio(s.width, s.height), `${s.width}x${s.height}` === keepSize)));

  const m = currentModel();
  const d = state.download;
  const downloading = d && d.stage !== 'failed' && d.model === m.id;
  $('model-box').hidden = m.ready && !downloading;
  let status = `${m.name} needs ${gb(m.missingBytes)} of files in ${state.modelsDir}.`;
  if (downloading) status = `${d.stage === 'checking' ? 'Checking' : 'Downloading'} ${m.name}: ${gb(d.received)} of ${gb(d.total)}`;
  else if (d?.stage === 'failed' && d.model === m.id) status = `Download stopped: ${d.error}`;
  else if (d && d.stage !== 'failed') status += ` Downloading ${state.models.find((x) => x.id === d.model)?.name} first.`;
  $('model-status').textContent = status;
  $('download-track').hidden = !downloading;
  $('download-bar').style.width = downloading && d.total ? `${(d.received / d.total) * 100}%` : '0';
  $('download').hidden = downloading;
  $('download').disabled = Boolean(d && d.stage !== 'failed');
  $('download').textContent = `Download (${gb(m.missingBytes)})`;
  $('download-cancel').hidden = !downloading;

  $('mode-turbo').disabled = !m.turbo;
  $('mode-turbo').setAttribute('aria-pressed', String(turbo && m.turbo));
  $('mode-normal').setAttribute('aria-pressed', String(!(turbo && m.turbo)));
  $('mode-hint').textContent = turbo && m.turbo ? 'Faster: 8 steps with a speed-up LoRA.' : 'Slower, more steps and more detail.';

  const e = state.engine;
  let engine = 'stable-diffusion.cpp is not in the engine catalog of Crealika Desktop.';
  if (e && !e.installed) engine = 'Install stable-diffusion.cpp in Crealika Desktop, Engines.';
  else if (e) engine = `stable-diffusion.cpp ${e.version} · ${ACCEL[e.accel] ?? e.accel}${e.running ? ' · running' : ''}`;
  $('engine').textContent = engine;

  const g = state.generation;
  const running = g && ['starting', 'queued', 'generating'].includes(g.status);
  $('generate').textContent = running ? 'Cancel' : 'Generate';
  $('generate').classList.toggle('cr-button-primary', !running);
  $('generate').disabled = running ? Boolean(g.cancelling) : !m.ready || !e?.installed;
}

function showImage(info) {
  if (busy) {
    busy.stop();
    busy = null;
    busyFor = null;
  }
  shown = info?.name ?? null;
  if (!info) {
    $('result').replaceChildren(Object.assign(document.createElement('p'), {
      className: 'images-empty',
      textContent: 'Describe a picture and press Generate. Images stay on this computer.',
    }));
    $('result-info').hidden = true;
    return;
  }
  const img = Object.assign(document.createElement('img'), { src: `/api/images/${encodeURIComponent(info.name)}`, alt: info.prompt ?? '' });
  $('result').replaceChildren(img);
  $('result-info').hidden = false;
  $('result-prompt').textContent = info.prompt ?? '';
  $('result-meta').textContent = [
    info.modelName, info.turbo ? 'Turbo' : 'Quality', info.width && `${info.width}×${info.height}`, info.seed !== undefined && `seed ${info.seed}`,
    info.seconds && `${info.seconds} s`,
  ].filter(Boolean).join(' · ');
  $('send-media').hidden = !state?.media;
  $('send-media').disabled = Boolean(info.media);
  $('send-media').textContent = info.media ? 'In the media library' : 'Send to media library';
  $('media-status').textContent = '';
  for (const b of $('history').querySelectorAll('button')) b.setAttribute('aria-current', String(b.dataset.name === shown));
}

function renderGeneration() {
  const g = state.generation;
  if (!g || !['starting', 'queued', 'generating'].includes(g.status)) return false;
  if (busyFor !== g.id) {
    busy?.stop();
    busy = createBusy({
      title: 'Generating…',
      startedAt: Date.now() - g.elapsed * 1000,
      elapsed: (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`,
    });
    busyFor = g.id;
    shown = null;
    $('result').replaceChildren(busy.element);
    $('result-info').hidden = true;
  }
  let title = STAGES[g.stage] ?? 'Generating…';
  if (g.stage === 'sampling' && g.steps) title = `${title}: step ${g.step} of ${g.steps}`;
  if (g.cancelling) title = 'Stopping after the current step…';
  busy.update({
    title,
    hint: g.stage === 'preparing' ? 'The first image after a start takes longer: the model is loaded into memory.' : g.params.prompt.slice(0, 140),
    progress: g.stage === 'sampling' && g.steps ? g.step / g.steps : null,
  });
  return true;
}

function renderHistory() {
  $('history').replaceChildren(...images.map((info) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', title: info.prompt ?? info.name });
    b.dataset.name = info.name;
    b.setAttribute('aria-current', String(info.name === shown));
    b.append(Object.assign(document.createElement('img'), { src: `/api/images/${encodeURIComponent(info.name)}`, alt: '', loading: 'lazy' }));
    b.addEventListener('click', () => showImage(info));
    const li = document.createElement('li');
    li.append(b);
    return li;
  }));
  if (!images.length) $('history').replaceChildren(Object.assign(document.createElement('li'), { className: 'muted', textContent: 'Nothing yet.' }));
}

let lastGeneration = null;
let shownUser;
let shownTheme = null;

async function refresh() {
  state = await api('/api/state');
  if (state.preferences.theme !== shownTheme) {
    shownTheme = state.preferences.theme;
    applyTheme(shownTheme);
  }
  const key = state.user?.sub ?? null;
  if (key !== shownUser) {
    shownUser = key;
    header.setAccount(state.user ? { username: state.user.username ?? state.user.sub } : null);
  }
  renderForm();
  const g = state.generation;
  const running = renderGeneration();
  // A generation just ended: reload the history and show the new image or the error.
  if (!running && g && lastGeneration !== `${g.id}:${g.status}`) {
    const first = lastGeneration === null;
    lastGeneration = `${g.id}:${g.status}`;
    if (!first || g.status === 'completed') await loadHistory();
    if (g.status === 'completed' && g.image) showImage(images.find((x) => x.name === g.image.name) ?? g.image);
    else if (!first && g.status === 'failed') {
      $('form-error').textContent = g.error?.message ?? 'Generation failed';
      showImage(images[0] ?? null);
    } else if (!first && g.status === 'cancelled') showImage(images[0] ?? null);
  } else if (running) {
    lastGeneration = `${g.id}:${g.status}`;
  }
  return running || Boolean(state.download && state.download.stage !== 'failed');
}

async function loadHistory() {
  const data = await api('/api/images');
  images = data.images;
  $('history-dir').textContent = `Saved in ${data.dir}`;
  renderHistory();
}

$('model').addEventListener('change', () => {
  localStorage.setItem('images.model', $('model').value);
  renderForm();
});
$('size').addEventListener('change', () => localStorage.setItem('images.size', $('size').value));
$('mode-turbo').addEventListener('click', () => {
  turbo = true;
  renderForm();
});
$('mode-normal').addEventListener('click', () => {
  turbo = false;
  renderForm();
});
$('seed-clear').addEventListener('click', () => {
  $('seed').value = '';
});

$('download').addEventListener('click', async () => {
  $('form-error').textContent = '';
  try {
    await api(`/api/models/${encodeURIComponent(currentModel().id)}/download`, { method: 'POST' });
  } catch (err) {
    $('form-error').textContent = err.message;
  }
  schedule(0);
});
$('download-cancel').addEventListener('click', async () => {
  await api('/api/download/cancel', { method: 'POST' }).catch((err) => showToast(err.message));
  schedule(0);
});

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('form-error').textContent = '';
  const g = state?.generation;
  if (g && ['starting', 'queued', 'generating'].includes(g.status)) {
    await api('/api/generate/cancel', { method: 'POST' }).catch((err) => showToast(err.message));
    return schedule(0);
  }
  const seedText = $('seed').value.trim();
  if (seedText && !/^\d{1,10}$/.test(seedText)) {
    $('form-error').textContent = 'The seed is a whole number, or empty for a random one.';
    return;
  }
  const [width, height] = $('size').value.split('x').map(Number);
  $('generate').disabled = true;
  try {
    await api('/api/generate', {
      method: 'POST',
      body: { prompt: $('prompt').value, model: currentModel().id, turbo, width, height, seed: seedText ? Number(seedText) : null },
    });
  } catch (err) {
    $('form-error').textContent = err.message;
  }
  schedule(0);
});

$('send-media').addEventListener('click', async () => {
  const name = shown;
  if (!name) return;
  $('send-media').disabled = true;
  $('media-status').textContent = 'Sending…';
  try {
    const { image } = await api(`/api/images/${encodeURIComponent(name)}/media`, { method: 'POST' });
    images = images.map((x) => (x.name === name ? image : x));
    if (shown === name) showImage(image);
    showToast('Sent to the media library');
  } catch (err) {
    $('media-status').textContent = err.message;
    $('send-media').disabled = false;
  }
});

$('reuse').addEventListener('click', () => {
  const info = images.find((x) => x.name === shown);
  if (!info) return;
  $('prompt').value = info.prompt ?? '';
  if (info.model) $('model').value = info.model;
  if (info.width) $('size').value = `${info.width}x${info.height}`;
  $('seed').value = info.seed ?? '';
  turbo = info.turbo !== false;
  renderForm();
});

// Polls fast while something is running, slowly otherwise (sign-in and theme change elsewhere).
let timer = null;
function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    let active = false;
    try {
      active = await refresh();
    } catch (err) {
      $('form-error').textContent = `Error: ${err.message}`;
    }
    schedule(active ? 1000 : 5000);
  }, ms);
}

await loadHistory().catch(() => {});
showImage(images[0] ?? null);
schedule(0);
