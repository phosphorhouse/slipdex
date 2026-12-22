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
/** Views in the menu: everyday ones first, the rest behind "More". */
const everydayViews = [['cards', 'cards'], ['review', 'inbox'], ['agents', 'eye']];
const moreViews = [['map', 'map'], ['identity', 'person'], ['vaults', 'lock'], ['sessions', 'chat'], ['transfer', 'swap'], ['settings', 'settings']];
const views = [...everydayViews, ...moreViews].map(([id]) => id);
/** Addresses from before the views were renamed keep working. */
const formerViews = { constellation: 'map', slips: 'cards', hygiene: 'review' };
const paths = {
  cards: 'M4 8h16v12H4zM6 5h12M8 2h8M4 12h16',
  inbox: 'M4 13h4l2 3h4l2-3h4M4 13v6h16v-6L17 5H7l-3 8Z',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12ZM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z',
  map: 'M8 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM21 9a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM13 18.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM8 7.5l8 1M6.5 9.3l3 6.8M16.9 10.9l-4.7 5.7',
  person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4.5 20.5c.8-4 4-5.5 7.5-5.5s6.7 1.5 7.5 5.5',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 5v2',
  chat: 'M4 5h16v11H11l-4.5 4v-4H4z',
  swap: 'M4 8h14m-4-4 4 4-4 4M20 16H6m4-4-4 4 4 4',
  fork: 'M6 5v14M6 15c0-5 12 0 12-9M4 4h4v4H4zm12 0h4v4h-4zM4 17h4v4H4z',
  settings: 'M4 7h9m5 0h2M4 17h2m5 0h9M15.5 4.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM8.5 14.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z',
  more: 'm6 9 6 6 6-6',
  back: 'm14 6-6 6 6 6',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  clock: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM12 7.5V12l3 2',
  alert: 'M12 4 2.8 20h18.4L12 4Zm0 6v5m0 2.5v.1',
  pin: 'M9 4h6l-1 6 3 3H7l3-3-1-6Zm3 9v7',
  filter: 'M4 6h16M7 12h10M10 18h4',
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
const titleOf = (slip) => slip.title || slip.label || t('card.untitled', { id: slip.id });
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
let active = 'cards';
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
const noCardFilters = Object.freeze({ vault: '', show: 'use', checked: '', kind: '', domain: '', tag: '', q: '' });
let cardFilters = { ...noCardFilters };
let cardItems = [];
let cardCursor = null;
let cardDetails = null;
let selectedCard = null;
let revision = null;
let cardQueryVersion = 0;
let cardDetailVersion = 0;
let cardSearchTimer;
let filtersOpen = false;
let startSummary = null;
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
const t = (key, vars) => window.__SLIPDEX_I18N__.t(uiLang, key, vars);
const reducedMotion = () => preferences.reducedMotion ?? reduced.matches;
function rememberPrefs(update, remote = false) {
  Object.assign(preferences, update);
  try { localStorage.setItem(prefKey, JSON.stringify(preferences)); }
  catch { notify(t('shell.tabOnly')); }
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
const badge = (value, type = '', symbol) => el('span', { className: 'badge ' + type }, [symbol && icon(symbol, 13), value]);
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
    type: 'button', className: 'button ' + (options.className || ''), disabled: options.disabled, id: options.id,
    'aria-label': options.ariaLabel, 'aria-controls': options.controls,
    'aria-expanded': options.expanded === undefined ? undefined : String(options.expanded),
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

function heading(id, title, description, control) {
  return el('header', { className: 'bench-heading' }, [
    el('div', {}, [el('h1', { id: id + '-title', text: title }), description && text(description, 'subtitle')]),
    control,
  ]);
}

function panel(title, children) {
  return el('section', { className: 'panel' }, [el('h2', { text: title }), el('div', { className: 'stack' }, children)]);
}

/** A closed section for details that most visits do not need. */
function foldout(title, children, options = {}) {
  return el('details', { className: 'foldout', open: options.open, id: options.id }, [
    el('summary', {}, [el('span', { text: title }), options.count != null && el('span', { className: 'count', text: fmt.format(options.count) })]),
    el('div', { className: 'stack' }, children),
  ]);
}

function field(label, control, full = false) {
  return el('label', { className: 'field' + (full ? ' span-all' : '') }, [label, control]);
}

const input = (name, value = '', attrs = {}) => el('input', { type: 'text', name, value, ...attrs });

function area(name, value = '', attrs = {}) {
  return el('textarea', { name, rows: 3, value, ...attrs });
}

const hasLabel = (key) => Object.hasOwn(window.__SLIPDEX_I18N__.dictionaries.en, key);
/** Stored values such as "on-demand" in words. Unknown values are shown as they are. */
const enumLabel = (value) => hasLabel('enum.' + value) ? t('enum.' + value) : value;

function select(name, options, current, attrs = {}) {
  const node = el('select', { name, ...attrs }, options.map((item) => {
    const [value, label] = Array.isArray(item) ? item : [item, item];
    return el('option', { value, text: Array.isArray(item) ? label : enumLabel(label) });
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
  if (!isExchange && mode !== 'live') throw new Error(t('shell.needsSession'));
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
    throw Object.assign(new Error(details || data.detail || t('shell.requestFailed', { status: response.status })), { status: response.status });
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
    const snapshot = el('textarea', { className: 'clipboard-snapshot', value, readonly: true, 'aria-label': t('shell.copyText') });
    const previous = document.activeElement;
    ($('dialog').open ? $('dialog-content') : document.body).append(snapshot);
    snapshot.select();
    const copied = document.execCommand('copy');
    snapshot.remove();
    previous?.focus();
    if (!copied) throw new Error(t('shell.noClipboard'));
  }
  notify(t('shell.copied'));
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
  return unique(['engineering', ...all(state.vaults).filter((vault) => vault.mode !== 'write-only' && vault.storeKind !== 'sealed' && vault.name !== 'personal-profile').map((vault) => vault.name)]);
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
const DAY = 86400000;
const dayOf = (value) => value ? new Intl.DateTimeFormat(uiLang, { dateStyle: 'medium' }).format(new Date(value)) : '';
/** "3 days ago", or the date once that is easier to place. */
function ago(value) {
  const days = Math.round((new Date(value).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / DAY);
  return Math.abs(days) > 45 ? dayOf(value) : new Intl.RelativeTimeFormat(uiLang, { numeric: 'auto' }).format(days, 'day');
}
const isExpired = (slip) => Boolean(slip.expiresAt) && slip.expiresAt <= Date.now();
const isChecked = (slip) => flag(slip, 'humanVerified', 'human_verified');
const vaultLabel = (name) => name.startsWith('project:') ? name.slice('project:'.length) : name;
/** Title of a card that is only known by its number. */
const cardByRef = (ref) => all(graphData().nodes).find((node) => keyOf(node) === keyOf(ref));
const titleByRef = (vault, id) => titleOf(cardByRef({ vault, id }) || { id });
/** True if the title is only the first sentence or line of the text, as it is when nobody wrote one. */
function titleRepeatsText(title, value) {
  const start = clean(title).replace(/\s*(?:…|\.\.\.)$/, '');
  const rest = clean(value).slice(start.length);
  return clean(value).startsWith(start) && (/^($|[.!?;:,])/.test(rest) || start.length > 70);
}
/** The beginning of a card's text, as far as the overview data has it. */
const textByRef = (ref) => cardByRef(ref)?.text || cardByRef(ref)?.textPreview || '';

const toolNames = { antigravity: 'Antigravity', codex: 'Codex', 'claude-code': 'Claude Code', opencode: 'OpenCode', cursor: 'Cursor' };
const toolName = (harness) => toolNames[harness] || (['web-ui', 'studio', 'cli', 'custom', 'unknown', ''].includes(harness ?? '') ? '' : harness);
/** Who is behind a change: `you`, `agent` or `import`, with the name of the tool if one is known. */
function writerOf(item) {
  const origin = item?.origin || item || {};
  const tool = toolName(origin.sourceHarness ?? origin.harness);
  const actor = origin.sourceActor ?? origin.actor;
  return { who: actor === 'human' ? 'you' : ['import', 'legacy'].includes(actor) ? 'import' : 'agent', tool };
}
function writerLabel(item) {
  const { who, tool } = writerOf(item);
  return who === 'you' ? t('writer.you') : who === 'import' ? t('writer.import') : tool || t('writer.agent');
}
const displayValue = (value) => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
