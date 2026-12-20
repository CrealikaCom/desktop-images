// Images page: Generate (the form, the current generation, recent images), History (all images,
// filtered and paged) and Models (downloading models, models the user adds themselves).
import { applyTheme, createBusy, createDropzone, createSlider, mountAppHeader, showToast } from '/crealika-ui-core/crealika-ui.js';
import { removeImageBackground } from './bg-removal.js';
import { checkImageBeforeUpload } from './media-check.js';

const $ = (id) => document.getElementById(id);
let state = null;
// Recent images on the Generate tab, newest first.
let images = [];
// The last image generated since the page opened, by name; shown on the Generate tab.
let shown = null;
let busy = null;
let busyFor = null;
let bgInFlight = null;
const bgDone = new Set();
const isTransparent = (info) => Boolean(info?.transparentBackground && info.backgroundRemoved !== false);
const imageSrc = (info) => `/api/images/${encodeURIComponent(info.name)}${info.backgroundRemoved ? '?t=1' : ''}`;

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
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
};
const ACCEL = { cpu: 'CPU', vulkan: 'Vulkan', cuda: 'CUDA', metal: 'Metal' };
const STAGES = {
  queued: 'Waiting in the queue',
  waiting: 'Waiting for the engine',
  preparing: 'Loading the model',
  conditioning: 'Reading the prompt',
  vae_encode: 'Reading the source image',
  sampling: 'Drawing',
  vae_decode: 'Finishing the image',
  encoding: 'Saving',
};
const RUNNING = ['starting', 'queued', 'generating'];

// Basic settings: Speed is the weight of the speed-up LoRA, Quality one of three step counts of the model.
const SPEEDS = { slow: 0, normal: 0.5, fast: 1 };
const QUALITIES = ['low', 'average', 'best'];
const NAMES = { slow: 'Slow', normal: 'Normal', fast: 'Fast', low: 'Low', average: 'Average', best: 'Best' };

// Names of the formats by their (rounded) aspect ratio.
const FORMATS = { 1: 'Square 1:1', 1.29: 'Landscape 4:3', 0.78: 'Portrait 3:4', 1.46: 'Landscape 3:2', 0.68: 'Portrait 2:3', 1.75: 'Wide 16:9', 0.57: 'Tall 9:16' };

function ratio(w, h) {
  const name = FORMATS[Math.round((w / h) * 100) / 100];
  return `${name ?? 'Custom'} · ${w}×${h}`;
}

function option(value, label, selected) {
  return Object.assign(document.createElement('option'), { value, textContent: label, selected });
}

const modelById = (id) => state?.models.find((m) => m.id === id);
const currentModel = () => modelById($('model').value) ?? state?.models[0];

// ---- tabs ----

const TABS = ['generate', 'history', 'models'];
let tab = 'generate';

function selectTab(next, focus = false) {
  tab = next;
  for (const id of TABS) {
    const button = $(`tab-${id}`);
    button.setAttribute('aria-selected', String(id === tab));
    button.tabIndex = id === tab ? 0 : -1;
    $(`panel-${id}`).hidden = id !== tab;
  }
  if (focus) $(`tab-${tab}`).focus();
  if (tab === 'history') archive.show();
  if (tab === 'models') renderModels();
  if (tab === 'generate') layoutRecent();
}

for (const id of TABS) {
  $(`tab-${id}`).addEventListener('click', () => selectTab(id));
  $(`tab-${id}`).addEventListener('keydown', (e) => {
    const i = TABS.indexOf(id);
    const next = { ArrowLeft: TABS[(i + TABS.length - 1) % TABS.length], ArrowRight: TABS[(i + 1) % TABS.length], Home: TABS[0], End: TABS.at(-1) }[e.key];
    if (next) {
      e.preventDefault();
      selectTab(next, true);
    }
  });
}

// ---- generation settings ----

// Basic: speed, quality and the format. adv: the Advanced values once changed by hand, else null;
// while it is set, Basic is not used. The seed is apart: Basic has none, so it never locks Basic.
// Kept by the service: its port, and so the page's localStorage, is new on every start.
const settings = { model: null, pane: 'basic', speed: 'fast', quality: 'average', size: '1024x1024', adv: null, transparentBackground: false, strength: 0.6 };
Object.assign(settings, await api('/api/settings').catch((err) => console.error(err)));

// One request at a time, so the last change is the one that stays.
let saving = false;
let unsaved = false;
async function saveSettings() {
  unsaved = true;
  if (saving) return;
  saving = true;
  while (unsaved) {
    unsaved = false;
    await api('/api/settings', { method: 'PUT', body: settings }).catch((err) => console.error(err));
  }
  saving = false;
}

const loraSlider = createSlider({
  label: 'Turbo LoRA weight', min: 0, max: 1, step: 0.05, value: 1, format: (v) => v.toFixed(2),
  onInput: () => readAdvanced(),
});
$('lora-slot').append(loraSlider.element);

// A model without a speed-up LoRA runs only at Slow.
const speedOf = (m) => (m?.lora && m.presets[settings.speed] ? settings.speed : 'slow');

function basicValues(m = currentModel()) {
  const speed = speedOf(m);
  const p = m.presets[speed];
  const [width, height] = settings.size.split('x').map(Number);
  return { lora: SPEEDS[speed], steps: p.steps[QUALITIES.indexOf(settings.quality)], cfg: p.cfg, width, height };
}

// What a generation uses: the Advanced values by hand, else Basic; no LoRA for a model without one,
// and the model's own step count when its schedule is fixed.
function values(m = currentModel()) {
  if (!settings.adv) return basicValues(m);
  return { ...settings.adv, lora: m.lora ? settings.adv.lora : 0, steps: m.fixedSteps ?? settings.adv.steps };
}
const same = (a, b) => ['lora', 'steps', 'cfg', 'width', 'height'].every((k) => a[k] === b[k]);

// The Basic settings these values come from, or null when they were set by hand.
function presetOf(m, v) {
  if (!m || m.fixedSteps) return null;
  for (const [speed, p] of Object.entries(m.presets)) {
    const quality = QUALITIES[p.steps.indexOf(v.steps)];
    if (quality && SPEEDS[speed] === v.lora && p.cfg === v.cfg) return { speed, quality };
  }
  return null;
}

function basicHint(m, v) {
  if (m.fixedSteps) return `${m.name} always draws in ${m.fixedSteps} steps, CFG ${v.cfg}, so Speed and Quality do not apply.`;
  if (!m.lora) {
    const tail = { low: ' The quickest: good for trying prompts.', best: ' The slowest, with the most detail.' }[settings.quality] ?? '';
    return `${v.steps} steps, CFG ${v.cfg}.${tail} ${m.name} has no speed-up LoRA, so Speed does not apply.`;
  }
  const lora = { 0: 'without the speed-up LoRA', 0.5: 'with the speed-up LoRA at half weight', 1: 'with the speed-up LoRA' }[v.lora];
  const speed = speedOf(m);
  let tail = '';
  if (speed === 'slow' && settings.quality === 'best') tail = ' The slowest, with the most detail.';
  else if (speed === 'fast' && settings.quality === 'low') tail = ' The quickest: good for trying prompts.';
  else if (speed === 'slow') tail = ' Slower, more steps and more detail.';
  else if (speed === 'fast') tail = ' Fast, a little less detail.';
  return `${v.steps} steps ${lora}, CFG ${v.cfg}.${tail}`;
}

function setStops(name, value, disabledValues = []) {
  for (const input of document.querySelectorAll(`input[name="${name}"]`)) {
    input.checked = input.value === value;
    input.disabled = settings.adv !== null || disabledValues.includes(input.value);
  }
}

function renderSettings() {
  const m = currentModel();
  if (!m) return;
  const locked = settings.adv !== null;
  $('show-basic').setAttribute('aria-pressed', String(settings.pane === 'basic'));
  $('show-advanced').setAttribute('aria-pressed', String(settings.pane === 'advanced'));
  $('basic').hidden = settings.pane !== 'basic';
  $('advanced').hidden = settings.pane !== 'advanced';

  // Basic
  $('basic').classList.toggle('is-locked', locked);
  $('basic-locked').hidden = !locked;
  const lockedTitle = locked ? 'Advanced settings were changed, so Basic is not used. Reset them to use Basic again.' : '';
  $('basic').title = lockedTitle;
  setStops('speed', speedOf(m), m.lora ? Object.keys(SPEEDS).filter((s) => !m.presets[s]) : ['normal', 'fast']);
  setStops('quality', settings.quality, m.fixedSteps ? QUALITIES : []);
  $('size').disabled = locked;
  $('basic-hint').textContent = locked ? '' : basicHint(m, basicValues(m));

  // Advanced shows what will be used, Basic or not.
  const v = values();
  loraSlider.setValue(v.lora);
  loraSlider.setDisabled(!m.lora);
  loraSlider.setLabel(m.lora ? 'Turbo LoRA weight' : `Turbo LoRA weight (${m.name} has none)`);
  for (const k of ['steps', 'cfg', 'width', 'height']) {
    if (document.activeElement !== $(k)) $(k).value = String(v[k]);
  }
  $('steps').disabled = Boolean(m.fixedSteps);
  $('steps').title = m.fixedSteps ? `${m.name} always draws in ${m.fixedSteps} steps` : '';
  $('advanced-reset').disabled = !locked;
  const transparent = Boolean(settings.transparentBackground);
  $('transparent-bg').checked = transparent;
  $('transparent-bg-adv').checked = transparent;
  renderSizeHint();
  renderSource();
}

function renderSizeHint() {
  const problem = advancedProblem();
  const w = Number($('width').value);
  const h = Number($('height').value);
  $('size-hint').classList.toggle('is-error', Boolean(problem));
  $('size-hint').textContent = problem ?? (w && h ? `${ratio(w, h)} · ${((w * h) / 1e6).toFixed(1)} MP` : '');
}

// What is wrong with the Advanced fields, or null.
function advancedProblem() {
  const lim = state?.sizeLimits ?? { min: 512, max: 4096, step: 16, pixels: 4194304 };
  const steps = Number($('steps').value);
  const cfg = Number($('cfg').value);
  const w = Number($('width').value);
  const h = Number($('height').value);
  if (!Number.isInteger(steps) || steps < 1 || steps > 100) return 'Steps are a whole number from 1 to 100.';
  if (!$('cfg').value || !(cfg >= 1 && cfg <= 10)) return 'CFG is a number from 1 to 10.';
  const m = currentModel();
  const step = Math.max(lim.step, m?.sizeMultiple ?? 0);
  const side = (n) => Number.isInteger(n) && n >= lim.min && n <= lim.max && n % step === 0;
  if (!side(w) || !side(h)) return `Width and height${step > lim.step ? ` of ${m.name}` : ''} are from ${lim.min} to ${lim.max} px in steps of ${step}.`;
  if (w * h > lim.pixels) return `At most ${Math.round(lim.pixels / 2 ** 20)} megapixels: ${((w * h) / 2 ** 20).toFixed(1)} now.`;
  return null;
}

// Advanced edited: keep the values by hand, unless they are what Basic gives anyway.
function readAdvanced() {
  const next = {
    lora: currentModel().lora ? loraSlider.value : 0,
    steps: Number($('steps').value),
    cfg: Math.round(Number($('cfg').value) * 100) / 100,
    width: Number($('width').value),
    height: Number($('height').value),
  };
  settings.adv = same(next, basicValues()) ? null : next;
  saveSettings();
  $('advanced-reset').disabled = settings.adv === null;
  const locked = settings.adv !== null;
  if ($('basic').classList.contains('is-locked') !== locked) renderSettings();
  else renderSizeHint();
}

for (const k of ['steps', 'cfg', 'width', 'height']) {
  $(k).addEventListener('input', readAdvanced);
  $(k).addEventListener('change', () => renderSettings());
}
for (const name of ['speed', 'quality']) {
  for (const input of document.querySelectorAll(`input[name="${name}"]`)) {
    input.addEventListener('change', () => {
      settings[name] = input.value;
      saveSettings();
      renderSettings();
    });
  }
}
$('show-basic').addEventListener('click', () => {
  settings.pane = 'basic';
  saveSettings();
  renderSettings();
});
$('show-advanced').addEventListener('click', () => {
  settings.pane = 'advanced';
  saveSettings();
  renderSettings();
});
function resetAdvanced() {
  settings.adv = null;
  saveSettings();
  renderSettings();
}
$('advanced-reset').addEventListener('click', resetAdvanced);
$('basic-reset').addEventListener('click', resetAdvanced);
$('size').addEventListener('change', () => {
  settings.size = $('size').value;
  saveSettings();
  renderSettings();
});
$('seed-clear').addEventListener('click', () => {
  $('seed').value = '';
});
for (const id of ['transparent-bg', 'transparent-bg-adv']) {
  $(id).addEventListener('change', (e) => {
    settings.transparentBackground = e.target.checked;
    $('transparent-bg').checked = settings.transparentBackground;
    $('transparent-bg-adv').checked = settings.transparentBackground;
    saveSettings();
  });
}

// ---- source image (image to image) ----

// The picked image: { name, bitmap, url } or null. It is not kept: the section is empty after a reload.
let source = null;
const SOURCE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const MAX_SOURCE_FILE = 64 * 1024 * 1024;

const strengthSlider = createSlider({
  label: 'Denoising strength', min: 0, max: 1, step: 0.05, value: settings.strength, format: (v) => v.toFixed(2),
  onInput: (v) => {
    settings.strength = v;
    renderSource();
  },
  onChange: () => saveSettings(),
});
$('strength-slot').append(strengthSlider.element);

const sourceDrop = createDropzone({
  label: 'Choose an image', hint: 'PNG, JPEG or WebP, or drop it here', accept: SOURCE_TYPES.join(','), onFile: pickSource,
});
$('source-drop').append(sourceDrop.element);

async function pickSource(file) {
  if (!SOURCE_TYPES.includes(file.type)) return showToast('Choose a PNG, JPEG or WebP image.');
  if (file.size > MAX_SOURCE_FILE) return showToast(`The image is larger than ${MAX_SOURCE_FILE / 2 ** 20} MB.`);
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return showToast('This image cannot be read.');
  }
  clearSource();
  source = { name: file.name, bitmap, url: URL.createObjectURL(file) };
  $('source-image').src = source.url;
  renderSource();
}

function clearSource() {
  if (!source) return;
  source.bitmap.close();
  URL.revokeObjectURL(source.url);
  source = null;
  $('source-image').removeAttribute('src');
}

function renderSource() {
  const picked = Boolean(source);
  $('source-drop').hidden = picked;
  $('source-picked').hidden = !picked;
  strengthSlider.element.hidden = !picked;
  strengthSlider.setValue(settings.strength);
  // Collapsed, the summary still tells that the next image starts from the picture.
  $('source-summary').textContent = picked ? `${source.name} · ${settings.strength.toFixed(2)}` : '';
  if (!picked) {
    $('source-hint').textContent = 'Start from your own picture instead of noise: image to image.';
    return;
  }
  const { bitmap } = source;
  $('source-caption').textContent = `${source.name} · ${bitmap.width}×${bitmap.height}`;
  const m = currentModel();
  const v = m ? values(m) : null;
  const strength = { 0: 'The image stays as it is.', 1: 'The image is drawn from the prompt alone.' }[settings.strength]
    ?? '0 keeps the source image, 1 draws from the prompt alone.';
  let fit = '';
  if (v && (bitmap.width !== v.width || bitmap.height !== v.height)) {
    const crop = Math.abs(bitmap.width / bitmap.height - v.width / v.height) > 0.01 ? 'cropped from the centre and scaled' : 'scaled';
    fit = ` The picture is ${crop} to ${v.width}×${v.height}.`;
  }
  $('source-hint').textContent = `${strength}${fit}`;
}

$('source-replace').addEventListener('click', () => $('source-file').click());
$('source-file').addEventListener('change', () => {
  const file = $('source-file').files?.[0];
  $('source-file').value = '';
  if (file) pickSource(file);
});
$('source-remove').addEventListener('click', () => {
  clearSource();
  renderSource();
});
// A picture dropped on the picked one replaces it.
$('source-picked').addEventListener('dragover', (e) => e.preventDefault());
$('source-picked').addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (file) pickSource(file);
});

// The source cropped from the centre to the image size (the engine would crop it too, but with
// nearest-neighbour scaling) as a PNG data URL; the alpha channel stays for the models that use it.
async function sourceData(width, height) {
  const { bitmap } = source;
  const scale = Math.max(width / bitmap.width, height / bitmap.height);
  const sw = width / scale;
  const sh = height / scale;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, (bitmap.width - sw) / 2, (bitmap.height - sh) / 2, sw, sh, 0, 0, width, height);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// ---- the form ----

// In the list: the models that come with the service, the downloaded ones and the chosen one.
function listedModels(keep) {
  return state.models.filter((m) => m.featured || m.ready || m.id === keep);
}

function renderForm() {
  const keepModel = $('model').value || settings.model;
  const listed = listedModels(keepModel);
  $('model').replaceChildren(...listed.map((m) => option(m.id, m.ready ? m.name : `${m.name} (not downloaded)`, m.id === keepModel)));
  if (!$('size').options.length) {
    $('size').replaceChildren(...state.sizes.map((s) => option(`${s.width}x${s.height}`, ratio(s.width, s.height), false)));
  }
  if (!state.sizes.some((s) => `${s.width}x${s.height}` === settings.size)) settings.size = `${state.sizes[0].width}x${state.sizes[0].height}`;
  $('size').value = settings.size;

  const m = currentModel();
  const d = state.download;
  const downloading = d && d.stage !== 'failed' && d.model === m.id;
  const manualMissing = m.manual.some((f) => !f.ready);
  $('model-box').hidden = m.ready && !downloading;
  let status = m.missingBytes ? `${m.name} needs ${gb(m.missingBytes)} of files in ${state.modelsDir}.` : '';
  if (manualMissing) status += `${status ? ' ' : ''}Some of its files you add yourself: see Models.`;
  if (downloading) status = `${d.stage === 'checking' ? 'Checking' : 'Downloading'} ${m.name}: ${gb(d.received)} of ${gb(d.total)}`;
  else if (d?.stage === 'failed' && d.model === m.id) status = `Download stopped: ${d.error}`;
  else if (d && d.stage !== 'failed') status += ` Downloading ${modelById(d.model)?.name} first.`;
  $('model-status').textContent = status;
  $('download-track').hidden = !downloading;
  $('download-bar').style.width = downloading && d.total ? `${(d.received / d.total) * 100}%` : '0';
  $('download').hidden = downloading || !m.missingBytes;
  $('download').disabled = Boolean(d && d.stage !== 'failed');
  $('download').textContent = `Download (${gb(m.missingBytes)})`;
  $('download-cancel').hidden = !downloading;

  renderSettings();

  const e = state.engine;
  let engine = 'stable-diffusion.cpp is not in the engine catalog of Crealika Desktop.';
  if (e && !e.installed) engine = 'Install stable-diffusion.cpp in Crealika Desktop, Engines.';
  else if (e) engine = `stable-diffusion.cpp ${e.version} · ${ACCEL[e.accel] ?? e.accel}${e.running ? ' · running' : ''}`;
  $('engine').textContent = engine;

  const g = state.generation;
  const running = g && RUNNING.includes(g.status);
  $('generate').textContent = running ? 'Cancel' : 'Generate';
  $('generate').classList.toggle('cr-button-primary', !running);
  $('generate').disabled = running ? Boolean(g.cancelling) : Boolean(bgInFlight) || !m.ready || !e?.installed;
}

// "Fast · Average · 8 steps" for Basic values, the numbers otherwise.
function describe(info) {
  const m = modelById(info.model);
  const lora = info.lora ?? (info.turbo ? 1 : 0);
  const preset = info.speed ? { speed: info.speed, quality: info.quality } : presetOf(m, { lora, steps: info.steps, cfg: info.cfg });
  const settingsText = preset
    ? `${NAMES[preset.speed]} · ${NAMES[preset.quality]}`
    : [lora ? `LoRA ${lora}` : null, info.steps && `${info.steps} steps`, info.cfg && `CFG ${info.cfg}`].filter(Boolean).join(' · ');
  return [
    info.modelName ?? m?.name, settingsText, info.width && `${info.width}×${info.height}`,
    isTransparent(info) && 'Transparent background',
    info.strength !== undefined && `From an image, denoising ${info.strength}`,
    info.seed !== undefined && `seed ${info.seed}`,
    info.seconds && `${info.seconds} s`,
  ].filter(Boolean).join(' · ');
}

// The details under an image: on the Generate tab and in the viewer.
function fillInfo(root, info) {
  root.querySelector('.js-prompt').textContent = info.prompt ?? '';
  root.querySelector('.js-meta').textContent = describe(info);
  const download = root.querySelector('.js-download');
  download.href = imageSrc(info);
  download.download = info.name;
  const send = root.querySelector('.js-send');
  send.disabled = Boolean(info.media);
  send.textContent = info.media ? 'In the media library' : 'Send to media library';
  root.querySelector('.js-status').textContent = '';
  root.dataset.name = info.name;
}

async function sendToMedia(root) {
  const name = root.dataset.name;
  const send = root.querySelector('.js-send');
  const status = root.querySelector('.js-status');
  const setStatus = (text) => {
    if (root.dataset.name === name) status.textContent = text;
  };
  send.disabled = true;
  try {
    const img = root === $('viewer') ? $('viewer-image') : $('result').querySelector('img');
    const check = await checkImageBeforeUpload(img, { onStatus: setStatus });
    if (check.blocked) {
      setStatus('This image cannot be sent to the Crealika media library (blocked by content filter)');
      if (root.dataset.name === name) send.disabled = false;
      return;
    }
    setStatus('Sending…');
    const { image } = await api(`/api/images/${encodeURIComponent(name)}/media`, { method: 'POST' });
    images = images.map((x) => (x.name === name ? image : x));
    archive.replace(image);
    for (const r of [$('result-info'), $('viewer')]) if (r.dataset.name === name) fillInfo(r, image);
    showToast('Sent to the media library');
  } catch (err) {
    setStatus(err.message);
    if (root.dataset.name === name) send.disabled = false;
  }
}

function reuse(info) {
  $('prompt').value = info.prompt ?? '';
  const m = modelById(info.model);
  if (m) {
    if (![...$('model').options].some((o) => o.value === m.id)) $('model').append(option(m.id, m.ready ? m.name : `${m.name} (not downloaded)`));
    $('model').value = m.id;
    settings.model = m.id;
  }
  $('seed').value = info.seed ?? '';
  const v = { lora: info.lora ?? (info.turbo ? 1 : 0), steps: info.steps, cfg: info.cfg, width: info.width, height: info.height };
  const preset = m && presetOf(m, v);
  const size = `${v.width}x${v.height}`;
  const listedSize = state.sizes.some((s) => `${s.width}x${s.height}` === size);
  if (preset && listedSize) {
    Object.assign(settings, { speed: preset.speed, quality: preset.quality, size, adv: null });
  } else if (m?.fixedSteps && listedSize && !v.lora && v.cfg === m.presets.slow.cfg) {
    Object.assign(settings, { size, adv: null });
  } else if (m && v.steps && v.cfg && v.width) {
    settings.adv = { ...v, lora: m.lora ? v.lora : 0 };
    settings.pane = 'advanced';
  }
  settings.transparentBackground = Boolean(info.transparentBackground);
  // The source image is not kept, only how strongly it was redrawn.
  if (typeof info.strength === 'number') settings.strength = info.strength;
  saveSettings();
  renderForm();
  selectTab('generate');
  $('prompt').focus({ preventScroll: true });
}

for (const root of [$('result-info'), $('viewer')]) {
  root.querySelector('.js-send').addEventListener('click', () => sendToMedia(root));
}
$('viewer-reuse').addEventListener('click', () => {
  const info = findImage($('viewer').dataset.name);
  $('viewer').close();
  if (info) reuse(info);
});

function showImage(info) {
  if (busy) {
    busy.stop();
    busy = null;
    busyFor = null;
  }
  shown = info?.name ?? null;
  if (!info) {
    $('result').replaceChildren(el('p', { className: 'images-empty', textContent: 'Describe a picture and press Generate.' }));
    $('result-info').hidden = true;
    return;
  }
  const img = el('img', { src: imageSrc(info), alt: info.prompt ?? '' });
  img.classList.toggle('is-transparent', isTransparent(info));
  $('result').replaceChildren(img);
  $('result-info').hidden = false;
  fillInfo($('result-info'), info);
}

function renderGeneration() {
  if (bgInFlight) return true;
  const g = state.generation;
  if (!g || !RUNNING.includes(g.status)) return false;
  if (busyFor !== g.id) {
    busy?.stop();
    busy = createBusy({
      title: 'Generating…',
      startedAt: Date.now() - g.elapsed * 1000,
      elapsed: (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`,
    });
    busyFor = g.id;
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

// ---- image grids ----

const CELL = 140;
const GAP = 10;

// How many cells of at least CELL px fit in a row of the grid; the grid gets that as --cols.
function fitColumns(grid) {
  const width = grid.clientWidth || grid.parentElement.clientWidth;
  const cols = Math.max(1, Math.floor((width + GAP) / (CELL + GAP)));
  grid.style.setProperty('--cols', String(cols));
  return { cols, cell: (width - GAP * (cols - 1)) / cols };
}

// The current details of an image in Recent or on the open page of History.
const findImage = (name) => images.find((x) => x.name === name) ?? archive.find(name);

function thumb(info) {
  const b = el('button', { type: 'button', title: info.prompt ?? info.name });
  b.classList.toggle('is-transparent', isTransparent(info));
  b.append(el('img', { src: imageSrc(info), alt: '', loading: 'lazy' }));
  b.addEventListener('click', () => openViewer(findImage(info.name) ?? info));
  return el('li', {}, b);
}

// Recent: at most three full rows, as many as fit in a row of this window.
const RECENT_ROWS = 3;
const RECENT_LOAD = 60;
let recentCols = 0;

function layoutRecent() {
  if ($('panel-generate').hidden) return;
  const { cols } = fitColumns($('recent'));
  if (cols !== recentCols) {
    recentCols = cols;
    renderRecent();
  }
}

function renderRecent() {
  const grid = $('recent');
  if (!images.length) {
    grid.replaceChildren(el('li', { className: 'muted', textContent: 'Nothing yet.' }));
    return;
  }
  const count = Math.max(1, recentCols || fitColumns(grid).cols) * RECENT_ROWS;
  grid.replaceChildren(...images.slice(0, count).map(thumb));
}

async function loadRecent() {
  const data = await api(`/api/images?limit=${RECENT_LOAD}`);
  images = data.images;
  $('history-dir').textContent = `Saved in ${data.dir}`;
  renderRecent();
  archive.stale();
}

// History: whole rows only; how many rows, columns and pages follow the window. The first image
// of the page is kept as the anchor, so after a resize the page still starts about there.
const archive = (() => {
  let filter = { q: '', model: '' };
  let anchor = 0;
  let size = 0;
  let page = { images: [], total: 0, offset: 0 };
  let request = 0;
  let dirty = true;

  function pageSize() {
    const grid = $('archive');
    const { cols, cell } = fitColumns(grid);
    const top = grid.getBoundingClientRect().top + window.scrollY;
    const free = window.innerHeight - top - 80;
    const rows = Math.max(1, Math.floor((free + GAP) / (cell + GAP)));
    return cols * rows;
  }

  async function load() {
    const mine = ++request;
    size = pageSize();
    const offset = Math.floor(anchor / size) * size;
    const params = new URLSearchParams({ offset: String(offset), limit: String(size) });
    if (filter.q) params.set('q', filter.q);
    if (filter.model) params.set('model', filter.model);
    try {
      const data = await api(`/api/images?${params}`);
      if (mine !== request) return;
      // The images went away below this page (deleted from the folder): the last page.
      if (!data.images.length && data.total && offset) {
        anchor = Math.floor((data.total - 1) / size) * size;
        return load();
      }
      page = data;
      dirty = false;
      render();
    } catch (err) {
      if (mine !== request) return;
      $('archive').replaceChildren();
      $('archive-empty').hidden = false;
      $('archive-empty').textContent = `Error: ${err.message}`;
    }
  }

  function render() {
    $('archive').replaceChildren(...page.images.map(thumb));
    $('archive-empty').hidden = page.images.length > 0;
    $('archive-empty').textContent = filter.q || filter.model ? 'No images match these filters.' : 'Nothing yet.';
    const pages = Math.max(1, Math.ceil(page.total / size));
    const index = Math.floor(page.offset / size);
    $('pages').hidden = pages < 2;
    $('page-info').textContent = `Page ${index + 1} of ${pages}`;
    $('page-prev').disabled = index === 0;
    $('page-next').disabled = index + 1 >= pages;
  }

  function go(delta) {
    anchor = Math.max(0, Math.floor(page.offset / size + delta) * size);
    load();
  }
  $('page-prev').addEventListener('click', () => go(-1));
  $('page-next').addEventListener('click', () => go(1));

  $('filters').addEventListener('submit', (e) => {
    e.preventDefault();
    filter = { q: $('filter-q').value.trim(), model: $('filter-model').value };
    anchor = 0;
    load();
  });

  let resizeTimer = null;
  return {
    show() {
      if (dirty || pageSize() !== size) load();
    },
    // New images: the next look at History reloads it.
    stale() {
      dirty = true;
      if (tab === 'history') load();
    },
    resized() {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (tab === 'history' && pageSize() !== size) load();
      }, 120);
    },
    find: (name) => page.images.find((x) => x.name === name),
    replace(info) {
      page.images = page.images.map((x) => (x.name === info.name ? info : x));
    },
    models(list) {
      const keep = $('filter-model').value;
      $('filter-model').replaceChildren(option('', 'All models', keep === ''), ...list.map((m) => option(m.id, m.name, m.id === keep)));
    },
  };
})();

function openViewer(info) {
  $('viewer-image').src = imageSrc(info);
  $('viewer-image').alt = info.prompt ?? '';
  $('viewer-image').classList.toggle('is-transparent', isTransparent(info));
  fillInfo($('viewer'), info);
  $('viewer').showModal();
}
$('viewer-close').addEventListener('click', () => $('viewer').close());
$('viewer').addEventListener('click', (e) => {
  if (e.target === $('viewer')) $('viewer').close();
});

new ResizeObserver(() => {
  layoutRecent();
  archive.resized();
}).observe(document.querySelector('.images'));
window.addEventListener('resize', () => archive.resized());

// ---- Models ----

function renderModels() {
  if (!state || $('panel-models').hidden) return;
  $('models-intro').textContent = `Models are kept in ${state.modelsDir}, where other services using stable-diffusion.cpp find them too. `
    + 'The ones marked “In the list” are always offered on Generate; the others appear there once they are on this computer.';
  const d = state.download;
  const busyDownload = Boolean(d && d.stage !== 'failed');
  $('models').replaceChildren(...state.models.map((m) => {
    const downloading = busyDownload && d.model === m.id;
    let status = m.ready ? gb(m.size) : `${gb(m.size)} in all`;
    if (!m.ready && m.missingBytes && m.missingBytes < m.size) status += `, ${gb(m.missingBytes)} still to download`;
    if (downloading) status = `${d.stage === 'checking' ? 'Checking' : 'Downloading'}: ${gb(d.received)} of ${gb(d.total)}`;
    else if (d?.stage === 'failed' && d.model === m.id) status = `Download stopped: ${d.error}`;

    const title = m.source ? el('a', { href: m.source, target: '_blank', rel: 'noopener', textContent: m.name }) : m.name;
    const badges = [
      m.featured ? el('span', { className: 'images-badge', textContent: 'In the list' }) : null,
      el('span', { className: `images-badge${m.ready ? ' is-ready' : ''}`, textContent: m.ready ? 'Ready' : 'Not on this computer' }),
    ];
    const manual = m.manual.filter((f) => !f.ready).map((f) => {
      const copy = el('button', { type: 'button', className: 'cr-button', textContent: 'Copy folder path' });
      copy.addEventListener('click', () => navigator.clipboard.writeText(f.folder).then(() => showToast('Folder path copied'), () => showToast(f.folder)));
      return el('div', { className: 'images-manual' },
        el('p', {}, 'This file is not downloaded for you: its license asks you to get it yourself from ',
          el('a', { href: f.page, target: '_blank', rel: 'noopener', textContent: new URL(f.page).hostname }), '.'),
        el('p', {}, 'Put it in ', el('code', { textContent: f.folder }), ` (for example as ${f.name}). The model is ready as soon as the file is there.`),
        el('div', { className: 'images-row' }, copy));
    });

    const buttons = [];
    if (downloading) {
      const pause = el('button', { type: 'button', className: 'cr-button', textContent: 'Pause' });
      pause.addEventListener('click', async () => {
        await api('/api/download/cancel', { method: 'POST' }).catch((err) => showToast(err.message));
        schedule(0);
      });
      buttons.push(pause);
    } else if (m.missingBytes) {
      const download = el('button', { type: 'button', className: 'cr-button cr-button-primary', textContent: `Download (${gb(m.missingBytes)})`, disabled: busyDownload });
      if (busyDownload) download.title = `${modelById(d.model)?.name} is downloading`;
      download.addEventListener('click', async () => {
        try {
          await api(`/api/models/${encodeURIComponent(m.id)}/download`, { method: 'POST' });
        } catch (err) {
          showToast(err.message);
        }
        schedule(0);
      });
      buttons.push(download);
    }
    if (m.ready) {
      const use = el('button', { type: 'button', className: 'cr-button', textContent: 'Use' });
      use.addEventListener('click', () => {
        settings.model = m.id;
        saveSettings();
        $('model').value = m.id;
        renderForm();
        selectTab('generate');
      });
      buttons.push(use);
    }
    const track = downloading
      ? el('div', { className: 'cr-busy-track' }, el('div', { className: 'cr-busy-bar' }))
      : null;
    if (track && d.total) track.firstChild.style.width = `${(d.received / d.total) * 100}%`;

    return el('li', { className: 'images-panel images-model-card' },
      el('h3', {}, title, ...badges),
      el('p', { className: 'muted', textContent: [status, m.licenses.length ? `License: ${m.licenses.join(', ')}` : null].filter(Boolean).join(' · ') }),
      track, ...manual,
      buttons.length ? el('div', { className: 'images-row' }, buttons) : null);
  }));
}

// ---- polling ----

let lastGeneration = null;
let shownUser;
let shownTheme = null;
let modelsKey = '';

async function processTransparentBackground(info) {
  bgInFlight = info.name;
  renderForm();
  if (!busy) {
    busy = createBusy({
      title: 'Removing background…',
      startedAt: Date.now(),
      elapsed: (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`,
    });
    busyFor = `bg:${info.name}`;
    $('result').replaceChildren(busy.element);
    $('result-info').hidden = true;
  }
  const hint = info.prompt?.slice(0, 140) ?? '';
  try {
    const blob = await removeImageBackground(`/api/images/${encodeURIComponent(info.name)}`, {
      onStatus: (title) => busy?.update({ title, hint, progress: null }),
    });
    busy?.update({ title: 'Saving transparent PNG…', hint, progress: null });
    const res = await fetch(`/api/images/${encodeURIComponent(info.name)}/transparent`, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: blob,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message ?? `HTTP ${res.status}`);
    bgDone.add(info.name);
    bgInFlight = null;
    await loadRecent();
    showImage(images.find((x) => x.name === info.name) ?? data.image);
  } catch (err) {
    bgDone.add(info.name);
    bgInFlight = null;
    $('form-error').textContent = `Background removal failed: ${err.message}`;
    await loadRecent();
    showImage(images.find((x) => x.name === info.name) ?? info);
  } finally {
    renderForm();
    schedule(0);
  }
}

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
  const ids = state.models.map((m) => m.id).join();
  if (ids !== modelsKey) {
    modelsKey = ids;
    archive.models(state.models);
  }
  for (const b of document.querySelectorAll('.js-send')) b.hidden = !state.media;
  renderForm();
  renderModels();
  const g = state.generation;
  const running = renderGeneration();
  // A generation just ended: reload the history and show the new image or the error.
  if (!running && g && lastGeneration !== `${g.id}:${g.status}`) {
    const first = lastGeneration === null;
    lastGeneration = `${g.id}:${g.status}`;
    if (g.status === 'completed' && g.image?.transparentBackground && !g.image.backgroundRemoved && !bgDone.has(g.image.name)) {
      processTransparentBackground(g.image);
      return true;
    }
    if (!first || g.status === 'completed') await loadRecent();
    if (g.status === 'completed' && g.image) showImage(images.find((x) => x.name === g.image.name) ?? g.image);
    else if (!first && g.status === 'failed') {
      $('form-error').textContent = g.error?.message ?? 'Generation failed';
      showImage(findImage(shown));
    } else if (!first && g.status === 'cancelled') showImage(findImage(shown));
  } else if (running) {
    lastGeneration = `${g.id}:${g.status}`;
  }
  return running || Boolean(state.download && state.download.stage !== 'failed');
}

$('model').addEventListener('change', () => {
  settings.model = $('model').value;
  saveSettings();
  renderForm();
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
  if (g && RUNNING.includes(g.status)) {
    await api('/api/generate/cancel', { method: 'POST' }).catch((err) => showToast(err.message));
    return schedule(0);
  }
  const seedText = $('seed').value.trim();
  if (seedText && !/^\d{1,10}$/.test(seedText)) {
    $('form-error').textContent = 'The seed is a whole number, or empty for a random one (Advanced).';
    return;
  }
  if (settings.adv && advancedProblem()) {
    $('form-error').textContent = advancedProblem();
    return;
  }
  $('generate').disabled = true;
  try {
    const v = values();
    const img2img = source ? { initImage: await sourceData(v.width, v.height), strength: settings.strength } : {};
    await api('/api/generate', {
      method: 'POST',
      body: {
        prompt: $('prompt').value, model: currentModel().id, ...v, seed: seedText ? Number(seedText) : null,
        transparentBackground: Boolean(settings.transparentBackground), ...img2img,
      },
    });
  } catch (err) {
    $('form-error').textContent = err.message;
  }
  schedule(0);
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

await loadRecent().catch(() => {});
showImage(null);
schedule(0);
