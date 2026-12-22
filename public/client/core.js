'use strict';

// Shared state, preferences, element helpers and the API client. Loaded first; every other file uses it.

const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const kinds = ['fact', 'gotcha', 'decision', 'preference', 'pattern', 'wisdom'];
const tiers = ['open', 'gated', 'encrypted'];
const modes = ['read-write', 'on-demand'];
const fields = ['name', 'role', 'routine', 'focus', 'email', 'age', 'timezone', 'location', 'handles', 'languages', 'hardware'];
const fieldLabel = key => t('identity.field.' + key);
const harnesses = ['antigravity', 'codex', 'claude-code', 'opencode'];
const adapters = ['obsidian', 'opencode', 'antigravity', 'claude-memory', 'codex', 'cursor', 'mcp-memory', 'native-jsonl'];
const edgeKinds = ['supersedes', 'contradicts', 'relates_to', 'derived_from', 'blocks'];
const workbenches = [
  ['constellation', 'atlas'],
  ['slips', 'slips'],
  ['identity', 'identity'],
  ['vaults', 'lock'],
  ['sessions', 'fork'],
  ['hygiene', 'health'],
  ['settings', 'settings'],
];
const paths = {
  atlas: 'M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4',
  slips: 'M5 5h14v15H5zM8 2h8M8 9h8m-8 4h8m-8 4h5',
  identity: 'M3 5h18v14H3zM13 9h5m-5 5h5M6 15c0-3 5-3 5 0m-1-5a1.4 1.4 0 1 1-2.8 0 1.4 1.4 0 1 1 2.8 0',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 5v2',
  fork: 'M6 5v14M6 15c0-5 12 0 12-9M4 4h4v4H4zm12 0h4v4h-4zM4 17h4v4H4z',
  settings: 'M9 3h6l.5 2.5 2 .9 2.1-.9 2.1 3.7-1.8 1.6v2.4l1.8 1.6-2.1 3.7-2.1-.9-2 .9L15 21H9l-.5-2.5-2-.9-2.1.9-2.1-3.7 1.8-1.6v-2.4L2.3 9.2l2.1-3.7 2.1.9 2-.9L9 3Zm6 9a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  health: 'M3 12h4l3-7 4 14 3-7h4',
  add: 'M12 5v14M5 12h14',
  copy: 'M9 9h11v12H9zM15 5V3H4v12h2',
  download: 'M12 3v11m-4-4 4 4 4-4M5 15v5h14v-5',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19m0-14-1.5 1.5m-11 11L5 19',
  moon: 'M20.9 13.4A8.9 8.9 0 0 1 10.6 3a9 9 0 1 0 10.3 10.4Z',
};
let fmt = new Intl.NumberFormat('en');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const all = (value) => Array.isArray(value) ? value : [];
const fold = (value) => String(value ?? '').toLocaleLowerCase('en').replace(/ı/g, 'i').normalize('NFKD').replace(/\p{M}/gu, '');
const clean = (value) => String(value ?? '').trim();
const words = (value) => [...new Set(fold(value).match(/[\p{L}\p{N}]+/gu) || [])];
const unique = (values) => [...new Set(values.filter(Boolean))];
const tagsOf = (value) => Array.isArray(value) ? value.map(String) : unique(clean(value).split(/[,;\s]+/));
const titleOf = (slip) => slip.title || slip.label || 'Slip #' + slip.id;
const revOf = (slip) => Number(slip.headRev ?? slip.rev ?? slip.head_rev) || 1;
const vaultOf = (slip) => slip.vault || 'engineering';
const keyOf = (slip) => vaultOf(slip) + ':' + slip.id;
const flag = (slip, camel, snake) => Boolean(slip[camel] ?? slip[snake]);
const pathPart = (part) => encodeURIComponent(String(part));
const slipPath = (slip) => '/slips/' + pathPart(vaultOf(slip)) + '/' + pathPart(slip.id);
const emptyGraph = () => ({ nodes: [], edges: [], clusters: [], highlightedIds: [] });

let sessionToken = null;
let mode = 'opening';
let state = {};
let active = 'constellation';
let localId = 0;
let pack = null;
let sealedEntries = null;
let sealedEpoch = 0;
let staticJournal = [];
let staticPassphraseDigest = '';
let toastTimer;
let leaseTimers = [];
let leaseClock;
let graphFilter = { domain: '', kind: '' };
let graphFilterIndex = -1;
let slipFilters = { vault: 'engineering', state: 'active', kind: '', domain: '', tag: '', q: '' };
let slipItems = [];
let slipCursor = null;
let slipDetails = null;
let selectedSlip = null;
let revision = null;
let slipQueryVersion = 0;
let slipDetailVersion = 0;
let slipSearchTimer;
let slipTagList;
let sessionFilter = '';
let timeline = null;
let timelineVersion = 0;
let bridgeReport = null;

const graphDefaults = Object.freeze({ orbStyle: 'glass', nodeScale: 1, repulsion: 185, linkForce: 0.78,
  labelDensity: 1, haloScale: 1, showHalos: true, showArrows: true });
const prefKey = 'slipdex.studio.preferences';
function readPrefs() {
  try {
    const value = JSON.parse(localStorage.getItem(prefKey));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }
  catch { return {}; }
}
const preferences = readPrefs();
let uiLang = preferences.uiLanguage === 'tr' ? 'tr' : 'en';
function normalizedGraphPrefs(value = {}) {
  const prefs = { ...graphDefaults };
  if (['glass', 'minimal', 'rings'].includes(value?.orbStyle)) prefs.orbStyle = value.orbStyle;
  for (const [key, min, max] of [['nodeScale', .6, 1.8], ['repulsion', 40, 260], ['linkForce', .2, 2], ['labelDensity', 0, 2], ['haloScale', .4, 2.2]]) {
    if (Number.isFinite(value?.[key])) prefs[key] = Math.max(min, Math.min(max, value[key]));
  }
  for (const key of ['showHalos', 'showArrows']) if (typeof value?.[key] === 'boolean') prefs[key] = value[key];
  return prefs;
}
let graphPrefs = normalizedGraphPrefs(preferences.graphPrefs);
let pendingSettings = {};
let savingSettings = false;
let settingsTimer;
let cleanReport;
let sourceReport;
let doctorReport;
const t = (key, vars) => window.__SLIPDEX_I18N__.t(uiLang, key, vars);
const localText = (en, tr) => uiLang === 'tr' ? tr : en;
const motionReduced = () => preferences.reducedMotion ?? reduced.matches;
function rememberPrefs(update, remote = false) {
  Object.assign(preferences, update);
  try { localStorage.setItem(prefKey, JSON.stringify(preferences)); }
  catch { notify(localText('Settings apply to this tab only.', 'Ayarlar yalnızca bu sekmede geçerli.')); }
  if (remote && mode === 'live') {
    Object.assign(pendingSettings, update);
    clearTimeout(settingsTimer);
    if (update.graphPrefs) settingsTimer = setTimeout(flushSettings, 220);
    else void flushSettings();
  }
}

async function flushSettings(keepalive = false) {
  if (savingSettings || !Object.keys(pendingSettings).length) return;
  const patch = pendingSettings;
  pendingSettings = {};
  savingSettings = true;
  try { await api('/settings', { method: 'PATCH', body: patch, keepalive }); }
  catch (error) { notify(error.message); }
  finally {
    savingSettings = false;
    if (Object.keys(pendingSettings).length) void flushSettings();
  }
}

function el(tag, attrs = {}, children = [], ns = null) {
  const node = ns ? document.createElementNS(ns, tag) : document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'className') node.setAttribute('class', value);
    else if (name.startsWith('on') && typeof value === 'function') node.addEventListener(name.slice(2), value);
    else if (name === 'text') node.textContent = value;
    else if (name === 'value' && !ns) continue;
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  if (!ns && attrs.value != null) node.value = attrs.value;
  for (const child of (Array.isArray(children) ? children : [children]).flat()) {
    if (child instanceof Node) node.append(child);
    else if (child != null && child !== false) node.append(document.createTextNode(String(child)));
  }
  return node;
}

function svg(tag, attrs, children) {
  return el(tag, attrs, children, NS);
}

function icon(key, size = 17) {
  return svg('svg', { className: 'icon', viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true' }, [
    svg('path', { d: paths[key] }),
  ]);
}

const text = (value, className = '') => el('p', { className, text: value });
const mono = (value) => el('span', { className: 'technical', text: value });
const badge = (value, type = '') => el('span', { className: 'badge ' + type, text: value });
const empty = (value) => text(value, 'empty');
const preview = (value, label) => el('pre', { className: 'preview', tabindex: '0', role: 'region', 'aria-label': label, text: value });

function notify(message) {
  clearTimeout(toastTimer);
  $('toast').hidden = false;
  $('toast').textContent = message;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4500);
}

function button(label, fn, options = {}) {
  return el('button', {
    type: 'button', className: 'button ' + (options.className || ''), disabled: options.disabled,
    'aria-label': options.ariaLabel,
    'aria-pressed': options.pressed === undefined ? undefined : String(options.pressed), onclick: fn,
  }, [options.icon && icon(options.icon, 15), label]);
}

function action(label, fn, options) {
  return button(label, async (event) => {
    const control = event.currentTarget;
    control.disabled = true;
    try {
      await fn();
    } catch (error) {
      notify(error.message);
    } finally {
      control.disabled = false;
    }
  }, options);
}

function heading(id, category, title, description, control) {
  return el('header', { className: 'bench-heading' }, [
    el('div', {}, [el('p', { className: 'eyebrow path-label' }, [el('span', { 'aria-hidden': 'true' }), category]),
      el('h1', { id: id + '-title', text: title }), text(description, 'subtitle')]),
    control,
  ]);
}

function panel(title, children, symbol) {
  return el('section', { className: 'panel' }, [
    el('header', { className: 'panel-heading' }, el('div', { className: 'panel-title' }, [
      symbol && icon(symbol), el('h2', { text: title }),
    ])),
    el('div', { className: 'panel-body stack' }, children),
  ]);
}

function field(label, control, full = false) {
  return el('label', { className: 'field' + (full ? ' span-all' : '') }, [label, control]);
}

const input = (name, value = '', attrs = {}) => el('input', { type: 'text', name, value, ...attrs });

function area(name, value = '', attrs = {}) {
  return el('textarea', { name, rows: 3, value, ...attrs });
}

const enumLabels = { active: 'etkin', archived: 'arşivlenmiş', superseded: 'değiştirilmiş', fact: 'bilgi', gotcha: 'tuzak',
  decision: 'karar', preference: 'tercih', pattern: 'örüntü', wisdom: 'deneyim', open: 'açık', gated: 'izinli',
  encrypted: 'şifreli', 'read-write': 'okuma ve yazma', 'on-demand': 'isteğe bağlı', read: 'okuma',
  blocks: 'engeller', supersedes: 'yerine geçer', contradicts: 'çelişir', relates_to: 'ilişkili', derived_from: 'türetilmiş' };
const enumLabel = value => uiLang === 'tr' && Object.hasOwn(enumLabels, value) ? enumLabels[value] : value;

function select(name, options, current, attrs = {}) {
  const node = el('select', { name, ...attrs }, options.map((item) => {
    const [value, label] = Array.isArray(item) ? item : [item, item];
    return el('option', { value, text: ['state','kind','graph-kind','mode','tier','scope'].includes(name) ? enumLabel(label) : label });
  }));
  node.value = current ?? options[0]?.[0] ?? '';
  return node;
}

function check(name, label, checked, options = {}) {
  const control = el('input', {
    type: 'checkbox', name, checked, role: options.switch ? 'switch' : undefined,
    disabled: options.disabled, 'aria-label': options.ariaLabel, onchange: options.change,
  });
  return el('label', { className: options.switch ? 'switch' : 'check' }, [control, label]);
}

function form(children, onSubmit, submitLabel, options = {}) {
  const errorNode = el('p', { className: 'form-error span-all', role: 'alert', hidden: true });
  const submit = el('button', { className: 'button primary span-all', type: 'submit', text: submitLabel });
  return el('form', { className: options.className || 'form-grid', onsubmit: async (event) => {
    event.preventDefault();
    const node = event.currentTarget;
    if (submit.disabled) return;
    const values = new FormData(node);
    submit.disabled = true;
    errorNode.hidden = true;
    try {
      await onSubmit(values, node, submit);
    } catch (error) {
      errorNode.textContent = error.message;
      errorNode.hidden = false;
    } finally {
      submit.disabled = false;
    }
  } }, [...children, submit, errorNode]);
}

function modal(title, content) {
  $('dialog-title').textContent = title;
  $('dialog-content').replaceChildren(content);
  if (!$('dialog').open) $('dialog').showModal();
}

function closeModal() {
  if ($('dialog').open) $('dialog').close();
}

async function api(path, methodOrOpts = 'GET', body, signal) {
  let method = methodOrOpts;
  let rawBody;
  if (methodOrOpts && typeof methodOrOpts === 'object') {
    method = methodOrOpts.method || 'GET';
    signal = methodOrOpts.signal || signal;
    if (typeof methodOrOpts.body === 'string') rawBody = methodOrOpts.body;
    else if (methodOrOpts.body !== undefined) body = methodOrOpts.body;
  }
  const isExchange = path === '/session/exchange' || path === '/api/v1/session/exchange';
  if (!isExchange && mode !== 'live') throw new Error(localText("Open an authenticated Studio to use this operation.", "Bu işlem için kimliği doğrulanmış bir Studio oturumu açın."));
  const headers = { Accept: 'application/json' };
  if (sessionToken) headers.Authorization = 'Bearer ' + sessionToken;
  if (rawBody !== undefined || body !== undefined) headers['Content-Type'] = 'application/json';
  const targetPath = path.startsWith('/api/') ? path : '/api/v1' + path;
  const response = await fetch(targetPath, {
    method, headers, signal, keepalive: methodOrOpts?.keepalive === true, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    body: rawBody !== undefined ? rawBody : (body === undefined ? undefined : JSON.stringify(body)),
  });
  const data = await response.json();
  if (!response.ok) {
    const details = all(data.errors).map((item) => item.detail).filter(Boolean).join(' ');
    throw Object.assign(new Error(details || data.detail || 'Studio request failed (' + response.status + ').'), { status: response.status });
  }
  return data;
}

const qs = (values) => {
  const valuesPresent = Object.entries(values).filter(([, value]) => value !== '' && value != null);
  return valuesPresent.length ? '?' + new URLSearchParams(valuesPresent) : '';
};

function download(filename, value, mime = 'text/plain') {
  const url = URL.createObjectURL(new Blob([value], { type: mime + ';charset=utf-8' }));
  const link = el('a', { href: url, download: filename, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copy(value) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
  } else {
    const snapshot = el('textarea', { className: 'clipboard-snapshot', value, readonly: true, 'aria-label': localText('Text to copy', 'Kopyalanacak metin') });
    const previous = document.activeElement;
    ($('dialog').open ? $('dialog-content') : document.body).append(snapshot);
    snapshot.select();
    const copied = document.execCommand('copy');
    snapshot.remove();
    previous?.focus();
    if (!copied) throw new Error(t('masthead.clipboardUnavailable'));
  }
  notify(t('pack.copied'));
}

function meter(segments, label, height = 12) {
  let x = 0;
  return svg('svg', { className: 'meter icon', viewBox: '0 0 400 12', width: 400, height, preserveAspectRatio: 'none', role: 'img', 'aria-label': label }, [
    svg('rect', { x: 0, width: 400, height: 12, className: 'meter-track' }),
    ...segments.map(([fraction, className]) => {
      const width = Math.max(0, Math.min(400 - x, (Number(fraction) || 0) * 400));
      const bar = svg('rect', { x, width, height: 12, className });
      x += width;
      return bar;
    }),
  ]);
}

function vaultNames() {
  return unique(['engineering', ...all(state.vaults).filter((vault) => vault.mode !== 'write-only' && vault.storeKind !== 'sealed').map((vault) => vault.name)]);
}

function graphData() {
  return state.graph || emptyGraph();
}

const tokenEstimate = (value) => Math.ceil(Array.from(String(value || '')).length / 4);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const domainOf = (slip) => slip.domain || 'general';
const sectionOf = (slip) => ({ preference: 'preferences', gotcha: 'gotchas' })[slip.kind] || 'decisionsAndPatterns';
const digest = async (value) => {
  const bytes = new TextEncoder().encode(value);
  const output = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(output, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

function proposalSlip(proposal) {
  return { vault: vaultOf(proposal), id: proposal.memoryId ?? proposal.slipId ?? proposal.slip?.id, title: proposal.slip?.title };
}

const pending = (items) => all(items).filter((item) => (item.status ?? item.outcome ?? 'pending') === 'pending');
const proposalId = (item) => item.proposalId ?? item.id;
const statusOf = (slip) => slip.state || 'active';
const when = (value) => {
  const date = new Date(value);
  return value == null || Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat(uiLang, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
};
const displayValue = (value) => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
