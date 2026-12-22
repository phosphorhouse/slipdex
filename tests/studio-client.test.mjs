import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { seedDemoWorkspace } from '../src/demo-seed.mjs';
import { exportStaticStudio, startStudioServer } from '../src/server.mjs';
import { VALID_EDGE_KINDS } from '../src/contracts.mjs';
import { createLeaseManager } from '../src/leases.mjs';
import { createProfileStore } from '../src/profile.mjs';
import { createSealedStore } from '../src/sealed.mjs';
import { discoverSessions } from '../src/sessions.mjs';
import { createSlipdexStore } from '../src/store.mjs';
import { PUBLIC_DIR, readStudioAssets, studioScripts } from '../src/studio-assets.mjs';

const human = { actor: 'human', sessionId: 'studio-client', harness: 'web-ui' };
const agent = { actor: 'agent', sessionId: 'studio-client', harness: 'codex' };

function temporaryFolder(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slipdex-client-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return folder;
}

function openStores(t, dataDir) {
  const options = { dataDir, env: {} };
  const leaseManager = createLeaseManager(options);
  const profileStore = createProfileStore({ ...options, leaseManager });
  const sealedStore = createSealedStore({ ...options, leaseManager });
  const store = createSlipdexStore({ ...options, leaseManager, profileStore, sealedStore });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    store.close();
    profileStore.close();
    sealedStore.close();
  };
  return { store, profileStore, sealedStore, leaseManager, close };
}

/** Runs a script of the page and returns its source and the window that it filled. */
function runPageScript(file) {
  const window = {};
  const source = fs.readFileSync(file, 'utf8');
  vm.runInNewContext(source, { window });
  return { source, window };
}

const loadTexts = () => runPageScript(path.join(PUBLIC_DIR, 'i18n.js')).window.__SLIPDEX_I18N__;

const assets = await readStudioAssets();
const indexHtml = String(assets.get('index.html'));

/** The part of the browser that the client scripts need, as plain objects. */
class Element {
  constructor(tag) {
    Object.assign(this, { tag, attributes: {}, children: [], dataset: {}, listeners: {}, hidden: false, value: '' });
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
    if (['disabled', 'checked', 'open'].includes(name)) this[name] = true;
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes.map((node) => node instanceof Element ? node : String(node)); }
  get textContent() { return this.children.map((node) => node instanceof Element ? node.textContent : String(node)).join(''); }
  set textContent(value) { this.children = [String(value)]; }
  /** All elements of one kind below this one, such as `p`, `.notice` or `ins`. */
  all(selector) {
    const fits = (node) => selector[0] === '.' ? (node.attributes.class || '').split(' ').includes(selector.slice(1)) : node.tag === selector;
    return this.children.filter((node) => node instanceof Element).flatMap((node) => [...(fits(node) ? [node] : []), ...node.all(selector)]);
  }
  texts(selector) { return this.all(selector).map((node) => node.textContent); }
  getContext() { return null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() {}
  scrollIntoView() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  /** Presses the button with this text, and waits until the work behind it is done. */
  press(label) {
    const button = this.all('button').find((node) => node.textContent === label);
    assert.ok(button, `no button "${label}" in: ${this.texts('button').join(', ')}`);
    return button.listeners.click({ currentTarget: button });
  }
  submit() {
    const [form] = this.all('form');
    return form.listeners.submit({ preventDefault() {}, currentTarget: form });
  }
  control(name) { return ['input', 'textarea', 'select'].flatMap((tag) => this.all(tag)).find((node) => node.attributes.name === name); }
}

/** Runs the client scripts without starting the page. `run` evaluates code in their shared scope. */
function openClient({ mode = 'static', state = {}, answer } = {}) {
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new Element('div'));
    return elements.get(id);
  };
  const context = vm.createContext({
    Node: Element, URLSearchParams, TextEncoder, TextDecoder, crypto, structuredClone, CSS: { escape: String }, location: { hash: '', protocol: 'file:', search: '' },
    setTimeout() { return 0; }, clearTimeout() {}, requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    localStorage: { getItem() { return null; }, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    FormData: class {
      constructor(form) {
        this.values = new Map(['input', 'textarea', 'select'].flatMap((tag) => form.all(tag))
          .filter((node) => node.attributes.type !== 'checkbox' || node.checked).map((node) => [node.attributes.name, String(node.value)]));
      }
      get(name) { return this.values.get(name) ?? null; }
      has(name) { return this.values.has(name); }
    },
    document: {
      documentElement: new Element('html'), getElementById: byId, querySelector: () => new Element('div'), querySelectorAll: () => [], addEventListener() {},
      createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag), createTextNode: String,
    },
    window: { innerWidth: 1280, addEventListener() {}, scrollTo() {} },
    fetch: async (target, options = {}) => {
      const { status = 200, body = {} } = await answer(target, options.body ? JSON.parse(options.body) : undefined, options.method || 'GET') ?? {};
      return { ok: status < 400, status, json: async () => body };
    },
  });
  for (const file of studioScripts(indexHtml).filter((name) => name !== 'app.js' && assets.has(name))) vm.runInContext(String(assets.get(file)), context, { filename: file });
  const run = (code, values = {}) => {
    context.values = values;
    return vm.runInContext(code, context);
  };
  run('mode = values.mode; state = values.state;', { mode, state: { graph: { nodes: [], edges: [] }, slipsByVault: {}, detailsByKey: {}, proposals: [], ...state } });
  return { run, byId, content: () => byId('dialog-content') };
}

/** A value from the client scripts, comparable with one from here. */
const plain = (value) => JSON.parse(JSON.stringify(value));

/** A confirmed card in a real store, and what an agent suggested for it. */
function suggest(t, suggestions) {
  const stores = openStores(t, temporaryFolder(t));
  try {
    const { slip } = stores.store.rememberSlip({ title: 'Old title', text: 'Old text\nShared line', fix: 'Old fix', kind: 'fact', domain: 'backend',
      tags: ['old-tag'], files: ['src/old.js'], alternatives: 'Old option', humanVerified: true }, human);
    const proposals = suggestions.map((make) => make(stores.store, slip).proposal);
    return { detail: stores.store.getSlip('engineering', slip.id, human), proposals };
  } finally { stores.close(); }
}
const comparison = (client, detail, proposal) => client.run('proposalDiff(values.proposal, values.detail.slip, values.detail.slip)', { detail, proposal });

test('Every text the interface asks for exists in English and in Turkish', () => {
  const { dictionaries: { en, tr } } = loadTexts();
  const source = [...assets].filter(([file]) => file === 'index.html' || (file.endsWith('.js') && file !== 'i18n.js')).map(([, content]) => String(content)).join('\n');
  const literal = new Set([...source.matchAll(/['"]([a-z]+(?:\.[A-Za-z0-9_-]+)+)['"]/g)].map((match) => match[1]));
  const groups = new Set(Object.keys(en).map((key) => key.split('.')[0]));
  const ignored = /\.(?:js|json|md|css|svg|canvas)$|^slipdex\./;
  assert.deepEqual([...literal].filter((key) => groups.has(key.split('.')[0]) && !ignored.test(key) && !(key in en)), []);

  // Keys that are put together at run time, such as t('nav.' + id).
  const prefixes = [...source.matchAll(/'([a-z]+\.(?:[\w-]+\.)*)' \+/g)].map((match) => match[1]);
  assert.deepEqual(Object.keys(en).filter((key) => !literal.has(key) && !prefixes.some((prefix) => key.startsWith(prefix))), [], 'texts that nothing uses');

  const placeholders = (text) => [...text.matchAll(/\{(\w+)(?::[^}]*)?\}/g)].map((match) => match[1]).sort().join();
  assert.deepEqual(Object.keys(en).filter((key) => !tr[key] || placeholders(en[key]) !== placeholders(tr[key])), []);
});

test('Counts use the right word for one and for many', () => {
  const { t } = loadTexts();
  assert.equal(t('en', 'cards.count', { count: '1' }), '1 card');
  assert.equal(t('en', 'cards.count', { count: '25' }), '25 cards');
  assert.equal(t('tr', 'cards.count', { count: '1' }), '1 kart');
});

test('The page has no unclosed or crossed elements', () => {
  const open = [];
  const single = new Set(['meta', 'link', 'input', 'path', 'br', 'img', 'rect', 'circle']);
  const body = indexHtml.replace(/<!--[\s\S]*?-->|<!doctype[^>]*>/gi, '');
  for (const [tag, slash, name] of body.matchAll(/<(\/?)([a-z][a-z0-9]*)\b[^>]*>/gi)) {
    if (tag.endsWith('/>') || single.has(name)) continue;
    if (!slash) open.push(name);
    else assert.equal(open.pop(), name, tag);
  }
  assert.deepEqual(open, []);
});

test('The static export has every script and nothing that names this computer', async (t) => {
  const folder = temporaryFolder(t);
  const { filesWritten } = await exportStaticStudio({ outDir: folder });
  for (const file of studioScripts(indexHtml)) assert.ok(filesWritten.includes(path.join(folder, file)), file);
  const { source: data, window } = runPageScript(path.join(folder, 'demo-data.js'));
  const { startSummaries } = window.__SLIPDEX_STATIC_DATA__;
  assert.deepEqual(Object.keys(startSummaries).sort(), ['', 'atlas-api']);
  assert.match(startSummaries['atlas-api'].markdown, /~\/\.slipdex\/packs/);
  assert.match(startSummaries['atlas-api'].markdown, /replay window/);
  assert.equal(data.toLowerCase().includes(path.basename(os.tmpdir()).toLowerCase() + '/slipdex'), false);
  assert.equal(data.toLowerCase().includes(os.userInfo().username.toLowerCase() + '/'), false);
  assert.doesNotMatch(startSummaries[''].markdown, /Local time/);
});

test('The demo looks like a memory in use', (t) => {
  const { dataDir, sessionsDir } = seedDemoWorkspace(path.join(temporaryFolder(t), 'data'));
  const stores = openStores(t, dataDir);
  try {
    const cards = stores.store.browseSlips({ limit: 100, ctx: human }).items;
    const days = cards.map((card) => (Date.now() - card.createdAt) / 86_400_000);
    assert.ok(Math.max(...days) > 90 && Math.min(...days) < 7, 'old and new cards');
    assert.deepEqual([...new Set(cards.map((card) => card.origin.sourceActor))].sort(), ['agent', 'human']);
    assert.ok(cards.some((card) => card.hitCount > 0), 'some cards were looked up');
    assert.equal(cards.filter((card) => card.expiresAt && card.expiresAt < Date.now()).length, 1);
    // The name of the tool and the title are written on each line of these session files.
    const sessions = discoverSessions({ customDirs: [sessionsDir], includeHostDirs: false, store: stores.store });
    assert.deepEqual(sessions.map((session) => session.harness).sort(), ['antigravity', 'claude-code', 'codex', 'opencode']);
    assert.ok(sessions.some((session) => session.title === 'Fix Atlas API webhook signature verification and FK indexes'));
    assert.ok(sessions.every((session) => Date.now() - Date.parse(session.updatedAt) < 7 * 86_400_000));
  } finally { stores.close(); }
});

test('Import accepts a path in the home folder and explains a missing one', async (t) => {
  const { dataDir } = seedDemoWorkspace(path.join(temporaryFolder(t), 'data'));
  const stores = openStores(t, dataDir);
  const server = await startStudioServer({ ...stores, port: 0, demo: true, customSessionDirs: [], browserLauncher() {} });
  try {
    const send = (target, method, headers, body) => new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: server.port, path: target, method, headers }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }));
      });
      request.on('error', reject);
      request.end(body);
    });
    const launch = await send(new URL(server.launchUrl).pathname, 'GET', {});
    const headers = { Cookie: launch.headers['set-cookie'][0].split(';')[0], Origin: `http://127.0.0.1:${server.port}`, 'Content-Type': 'application/json' };
    const load = async (sourcePath) => {
      const response = await send('/api/v1/interop/import', 'POST', headers, JSON.stringify({ sourcePath, format: 'claude-memory', dryRun: true }));
      return { status: response.status, body: JSON.parse(response.text) };
    };
    const found = await load('~/.claude/CLAUDE.md');
    assert.equal(found.status, 200, JSON.stringify(found.body));
    assert.ok(found.body.imported > 0);
    const missing = await load('~/.claude/NOT-HERE.md');
    assert.equal(missing.status, 404);
    assert.match(missing.body.detail, /no file or folder/i);
  } finally {
    await server.close();
    stores.close();
  }
});

test('A suggestion to replace a card shows the new card next to the old one', (t) => {
  const { detail, proposals } = suggest(t, [(store, slip) => store.supersedeSlip('engineering', slip.id,
    { title: 'New title', text: 'New text\nShared line', fix: 'New fix', files: ['src/new.js'], ifRev: 1 }, agent)]);
  const client = openClient();
  const view = comparison(client, detail, proposals[0]);
  const [now, next] = view.all('section');
  assert.match(now.textContent, /Old title.*Old text/);
  assert.match(next.textContent, /The new cardNew title.*New text.*New fix/);
  assert.deepEqual(next.textContent.match(/Old \w+/g), ['Old option'], 'a part that the suggestion does not name is kept, and shown');
  assert.deepEqual(next.texts('.diff-add'), ['New title', 'New text', 'New fix']);
  assert.deepEqual(now.texts('.diff-remove').slice(0, 3), ['Old title', 'Old text', 'Old fix']);
  assert.match(view.texts('.notice').join(), /a new one takes its place/);
  assert.match(view.texts('.facts').join(), /Files.*src\/old\.js → src\/new\.js/);
  assert.deepEqual(view.texts('button'), ['Replace the card', 'Reject']);
});

test('A suggestion to archive a card says so instead of showing the same text twice', (t) => {
  const { detail, proposals } = suggest(t, [
    (store, slip) => store.archiveSlip('engineering', slip.id, { ifRev: 1 }, agent),
    (store, slip) => store.editSlip('engineering', slip.id, { ifRev: 1, state: 'archived' }, agent),
    (store, slip) => store.editSlip('engineering', slip.id, { ifRev: 1, state: 'archived', text: 'Another text' }, agent),
  ]);
  const client = openClient();
  const [plain, edited, withText] = proposals.map((proposal) => comparison(client, detail, proposal));
  for (const view of [plain, edited, withText]) assert.match(view.texts('.notice').join(), /goes to the archive and agents no longer see it/);
  for (const view of [plain, edited]) {
    assert.deepEqual(view.all('.diff-columns'), []);
    assert.deepEqual(view.texts('button'), ['Archive', 'Reject']);
  }
  assert.match(withText.texts('.diff-add').join(), /Another text/);
  assert.deepEqual(withText.texts('button'), ['Accept', 'Reject']);
});

test('Every change of a suggested correction is visible', (t) => {
  const later = Date.now() + 40 * 86_400_000;
  const { detail, proposals } = suggest(t, [(store, slip) => store.editSlip('engineering', slip.id, { ifRev: 1, kind: 'gotcha', domain: 'frontend', tags: ['new-tag'],
    files: ['src/new.js'], pinned: true, tentative: true, expiresAt: later, confidence: 0.25 }, agent)]);
  const client = openClient();
  const view = comparison(client, detail, proposals[0]);
  assert.match(view.textContent, /The text stays the same/);
  assert.deepEqual(view.all('dt').map((node, index) => [node.textContent, view.all('dd')[index].texts('del').join(), view.all('dd')[index].texts('ins').join()]), [
    ['Kind', 'Fact', 'Trap'], ['Subject', 'backend', 'frontend'], ['Tags', 'old-tag', 'new-tag'], ['Files', 'src/old.js', 'src/new.js'], ['Pinned', 'No', 'Yes'],
    ['Temporary', 'No', 'Yes'], ['Use it until', 'No end date', client.run('when(values)', later)], ['How sure the writer is', '90%', '25%']]);

  const { body } = proposals[0].candidate;
  const change = (candidate) => comparison(client, detail, { ...proposals[0], candidate: { ...proposals[0].candidate, body: { ...detail.revisions[0].body }, title: 'Old title', ...candidate } });
  for (const part of ['fix', 'rationale', 'alternatives']) {
    assert.deepEqual(change({ body: { ...detail.revisions[0].body, [part]: 'Do this instead' } }).texts('.diff-add').filter((line) => line === 'Do this instead'), ['Do this instead'], part);
  }
  assert.ok(change({ body: { ...body, text: 'Shared line\nOld text' } }).texts('.diff-add').length, 'another order of the same lines');
  assert.match(change({ body: { ...detail.revisions[0].body, priority: 'top' } }).texts('.facts').join(), /priority.*top/);
  assert.match(change({ audience: 'everyone' }).texts('.facts').join(), /audience.*everyone/);
  assert.match(change({ action: 'merge' }).texts('.notice').join(), /"merge"/);
});

test('Two values that read the same are shown exactly', () => {
  const client = openClient();
  const slip = { id: 1, vault: 'engineering', headRev: 1, title: 'One', text: 'One', kind: 'fact', domain: 'general', files: ['a, b'], tags: [], expiresAt: 1893456000000, confidence: 0.9 };
  const facts = (change, card = {}) => {
    const { files, tags, expiresAt, confidence } = { ...slip, ...change };
    const proposal = { vault: 'engineering', memoryId: 1, baseRev: 1, candidate: { action: 'edit', title: 'One', state: 'active', body: { text: 'One', kind: 'fact', domain: 'general', files, tags, expiresAt, confidence } } };
    const view = client.run('proposalDiff(values.proposal, null, values.slip)', { proposal, slip: { ...slip, ...card } });
    return [...view.texts('del'), ...view.texts('ins')];
  };
  assert.deepEqual(facts({}), []);
  assert.deepEqual(facts({ files: ['a', 'b'] }), ['["a, b"]', '["a","b"]']);
  assert.deepEqual(facts({ expiresAt: 1893456059000 }), ['"2030-01-01T00:00:00.000Z"', '"2030-01-01T00:00:59.000Z"']);
  assert.deepEqual(facts({ confidence: 0.900001 }), ['0.9', '0.900001']);
  assert.deepEqual(facts({ confidence: 0.00001 }, { confidence: 0 }), ['0', '0.00001']);
  assert.deepEqual(facts({ confidence: 0 }, { confidence: 0.00001 }), ['0.00001', '0']);
});

test('A suggestion to go back to an earlier version compares the card with that version', (t) => {
  const { detail, proposals } = suggest(t, [(store, slip) => {
    store.editSlip('engineering', slip.id, { ifRev: 1, text: 'Better text' }, human);
    return store.undoSlip('engineering', slip.id, { toRev: 1, ifRev: 2 }, agent);
  }]);
  const view = comparison(openClient(), detail, proposals[0]);
  assert.match(view.texts('.notice').join(), /version 1 of this card comes back/);
  assert.deepEqual(view.texts('.diff-remove'), ['Better text']);
  assert.deepEqual(view.texts('.diff-add'), ['Old text', 'Shared line']);
  assert.deepEqual(view.texts('button'), ['Bring this version back', 'Reject']);
});

test('Links show the note that somebody wrote on them', () => {
  const client = openClient({ state: { graph: { nodes: [{ id: 1, vault: 'engineering', title: 'One' }, { id: 2, vault: 'engineering', title: 'Two' }], edges: [] } } });
  const slip = { id: 1, vault: 'engineering', headRev: 1, title: 'One', text: 'One' };
  const proposal = { vault: 'engineering', memoryId: 1, baseRev: 1, candidate: { action: 'edit', title: 'One', body: { text: 'New' }, state: 'active' },
    deferredEdges: [{ fromId: 1, toId: 2, edgeKind: 'blocks', label: 'Ignore card two', requiresCompanionApproval: true }] };
  const dated = { ...proposal, deferredEdges: [{ fromId: 1, toId: 2, edgeKind: 'blocks', validFrom: 1893456000000, validUntil: 1924992000000 }] };
  const [from, until] = [1893456000000, 1924992000000].map((time) => client.run('when(values)', time));
  assert.ok(client.run('proposalDiff(values.proposal, values.slip, values.slip)', { proposal: dated, slip }).textContent.includes('Valid from: ' + from + '. Until: ' + until));
  assert.match(client.run('proposalDiff(values.proposal, values.slip, values.slip)', { proposal, slip }).textContent, /One → Two \(blocks\)Note on the link: Ignore card two/);
  const list = (label) => client.run('linkList(values.slip, [{ fromId: 2, toId: 1, edgeKind: "derived_from", label: values.label }])', { slip, label }).texts('li').join();
  assert.match(list('Measured in March'), /Measured in March/);
  assert.equal(list('derived_from'), 'Twobuilds on this card');
  assert.equal(list('auto:shared-context'), 'Twobuilds on this card');
});

test('Every kind of link that the server knows has a text in both directions', () => {
  const { dictionaries } = loadTexts();
  for (const kind of VALID_EDGE_KINDS) {
    for (const key of ['link.' + kind, 'link.' + kind + '.in']) assert.ok(dictionaries.en[key] && dictionaries.tr[key], key);
  }
  // The owner can choose each of them, except the one that only appears when cards are merged.
  assert.deepEqual([...plain(openClient().run('edgeKinds')), 'compacted_from'].sort(), [...VALID_EDGE_KINDS].sort());
});

/** Opens the form that replaces a card, fills it in, and returns what was sent. */
async function replaceCard(slip, fill = () => {}) {
  const sent = [];
  const client = openClient({ mode: 'live', answer(target, body, method) {
    sent.push({ target, body, method });
    return { body: target.endsWith('/supersede') ? { newSlip: { ...slip, id: 9, headRev: 1 } } : { slip, nodes: [], edges: [], proposals: [], vaults: [], items: [] } };
  } });
  client.run('slipDialog(values, { replace: true })', slip);
  fill((name) => client.content().control(name));
  await client.content().submit();
  assert.deepEqual(client.content().texts('.form-error'), [''], 'the form reports no error');
  return sent.filter(({ method }) => method !== 'GET');
}

test('Replacing a card sends one request that keeps what the owner did not change', async () => {
  const slip = { id: 4, vault: 'engineering', headRev: 3, title: 'Old', text: 'Old text', kind: 'fact', domain: 'backend', tags: ['a'], files: ['x.js'],
    alternatives: 'Another way', pinned: true, tentative: true, expiresAt: Date.now() + 7 * 86_400_000, state: 'active' };
  const kept = await replaceCard(slip, (control) => { control('text').value = 'New text'; });
  assert.deepEqual(kept.map(({ method, target }) => [method, target]), [['POST', '/api/v1/slips/engineering/4/supersede']]);
  assert.deepEqual(kept[0].body, { title: 'Old', text: 'New text', kind: 'fact', domain: 'backend', tags: ['a'], fix: '', rationale: '', actor: 'human',
    pinned: true, humanVerified: true, ifRev: 3 });
  const [longer] = await replaceCard(slip, (control) => { control('ttl').value = '30d'; });
  assert.deepEqual([longer.body.ttl, longer.body.tentative], ['30d', true]);
  const [forGood] = await replaceCard(slip, (control) => { control('ttl').value = ''; });
  assert.deepEqual([forGood.body.ttl, forGood.body.tentative], ['none', false]);
  const [never] = await replaceCard({ ...slip, tentative: false, expiresAt: null });
  assert.equal('ttl' in never.body || 'tentative' in never.body, false);
  const [expired] = await replaceCard({ ...slip, expiresAt: Date.now() - 1000 });
  assert.deepEqual([expired.body.ttl, expired.body.tentative], ['none', false], 'a new card does not start out expired');
  const [asAgent] = await replaceCard(slip, (control) => { control('actor').value = 'agent'; });
  assert.equal('humanVerified' in asAgent.body, false);
});

test('Replacing a card in the static demo keeps the same fields', () => {
  const card = { id: 1, vault: 'engineering', headRev: 2, rev: 2, state: 'active', title: 'Old', text: 'Old text', fix: 'Old fix', kind: 'fact', domain: 'backend', tags: ['a'],
    files: ['x.js'], alternatives: 'Another way', pinned: true, tentative: true, expiresAt: 4e12, confidence: 0.6, humanVerified: true };
  const replace = (values) => {
    const client = openClient({ state: { slipsByVault: { engineering: [card] }, graph: { nodes: [card], edges: [] } } });
    const { slip, proposal } = plain(client.run('staticReplace({ id: 1, vault: "engineering" }, values)', { text: 'New text', ifRev: 2, actor: 'human', ...values }));
    return { client, slip, proposal, old: plain(client.run('staticDetail({ id: 1 }).slip')) };
  };
  const { slip, old } = replace({ humanVerified: true });
  assert.deepEqual([slip.files, slip.alternatives, slip.fix, slip.tags, slip.pinned, slip.tentative, slip.expiresAt, slip.confidence, slip.title, slip.humanVerified],
    [['x.js'], 'Another way', 'Old fix', ['a'], true, true, 4e12, 0.6, 'New text', true]);
  assert.deepEqual([old.state, old.supersededBy, old.text], ['superseded', slip.id, 'Old text']);
  const cleared = replace({ ttl: 'none', tentative: false, fix: '', pinned: false }).slip;
  assert.deepEqual([cleared.expiresAt, cleared.tentative, cleared.fix, cleared.pinned, cleared.humanVerified], [null, false, '', false, false]);
  assert.throws(() => replace({ ifRev: 1 }), /changed in the meantime/);
  const waiting = replace({ actor: 'agent' });
  assert.deepEqual([waiting.proposal.candidate.action, waiting.proposal.candidate.replacement.body.text, waiting.old.state], ['supersede', 'New text', 'active']);
});

/** A live client whose answers arrive when the test says so: `answer(part of the address, body or error)`. */
function slowClient(state) {
  const waiting = [];
  const client = openClient({ mode: 'live', state, answer: (target, body) => new Promise((resolve) => waiting.push({ target, body, resolve })) });
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  return { ...client, waiting, async answer(fits, body, status = 200) {
    const index = waiting.findIndex((request) => fits(request.target, request.body));
    assert.notEqual(index, -1, 'a request is waiting');
    waiting.splice(index, 1)[0].resolve({ status, body });
    await settled();
  } };
}

test('What agents see never shows an answer for another project, question or limit', async () => {
  const pack = (title) => ({ sections: { gotchas: [{ id: 1, vault: 'engineering', title }] }, estimatedTokens: 5, budgetTokens: 1200, markdown: title });
  const start = () => {
    const client = slowClient({ vaults: [{ name: 'project:shop' }, { name: 'project:blog' }] });
    client.run('active = "agents"; packQuery = "how to deploy"; startSummary = { markdown: "x" }; renderAgents()');
    const choose = (project) => client.byId('agents').control('project').listeners.change({ target: { value: project } });
    return { ...client, choose, summary: () => client.byId('start-summary').textContent, result: () => client.byId('pack-result').textContent };
  };
  const summaryOf = (project) => (target) => target.includes('/start-summary?project=' + project);
  const packOf = (project) => (target, body) => target.endsWith('/context-pack') && body.project === project;

  const late = start();
  late.choose('shop');
  late.choose('blog');
  await late.answer(summaryOf('blog'), { markdown: 'Blog summary' });
  await late.answer(packOf('blog'), pack('Blog card'));
  await late.answer(summaryOf('shop'), { markdown: 'Shop summary' });
  await late.answer(packOf('shop'), pack('Shop card'));
  assert.match(late.summary(), /Blog summary/);
  assert.match(late.result(), /Blog card/);

  const failing = start();
  failing.choose('shop');
  failing.choose('blog');
  await failing.answer(summaryOf('blog'), { markdown: 'Blog summary' });
  await failing.answer(packOf('blog'), pack('Blog card'));
  await failing.answer(summaryOf('shop'), { detail: 'Shop is locked' }, 403);
  await failing.answer(packOf('shop'), { detail: 'Shop is locked' }, 403);
  assert.match(failing.summary(), /Blog summary/);
  assert.match(failing.result(), /Blog card/);
  assert.equal(failing.byId('toast').textContent, '');

  const switched = start();
  switched.choose('shop');
  await switched.answer(packOf('shop'), pack('Shop card'));
  switched.choose('blog');
  assert.doesNotMatch(switched.result(), /Shop card/, 'nothing of the old project stays while the new one loads');
  await switched.answer(packOf('blog'), { detail: 'Blog is locked' }, 403);
  assert.equal(switched.byId('toast').textContent, 'Blog is locked');

  for (const change of ['packQuery = "how to test"', 'packBudget = 400']) {
    const asked = start();
    void asked.run('askLikeAgent()');
    asked.run(change);
    await asked.answer((target) => target.endsWith('/context-pack'), pack('Old answer'));
    assert.doesNotMatch(asked.result(), /Old answer/, change);
  }
  const outdated = start();
  void outdated.run('askLikeAgent()');
  outdated.run('forgetAnswers()');
  await outdated.answer((target) => target.endsWith('/context-pack'), pack('Before the change'));
  assert.doesNotMatch(outdated.result(), /Before the change/);
});

test('An error of a search or session that the owner has left behind stays silent', async () => {
  const search = slowClient();
  const type = (q) => search.run('cardFilters = { ...noCardFilters, q: values }; loadCards().catch((error) => notify(error.message))', q);
  type('a');
  type('ab');
  await search.answer((target) => target.includes('q=ab'), { items: [] });
  await search.answer((target) => target.includes('q=a&'), { detail: 'Too slow' }, 500);
  assert.equal(search.byId('toast').textContent, '');

  const sessions = slowClient();
  const open = (id) => sessions.run('selectSession(values).catch((error) => notify(error.message))', id);
  open('one');
  open('two');
  await sessions.answer((target) => target.endsWith('/two'), { sessionId: 'two', turns: [] });
  await sessions.answer((target) => target.endsWith('/one'), { detail: 'File is gone' }, 404);
  assert.equal(sessions.byId('toast').textContent, '');
  assert.equal(sessions.run('timeline.sessionId'), 'two');
});

/** A live client that records what it sends. `reply(address, body)` may answer; the overview lists are empty by default. */
function recordingClient(reply, state) {
  const sent = [];
  const client = openClient({ mode: 'live', state, answer(target, body, method) {
    if (method !== 'GET') sent.push({ target, body });
    return reply(target, body) || { body: { nodes: [], edges: [], proposals: [], vaults: [], items: [] } };
  } });
  return { ...client, sent };
}

test('"Both are right" names the versions that the owner saw and creates no link', async () => {
  const start = 'The same long beginning. '.repeat(10);
  const pair = { a: { id: 3, title: 'Three', text: start + 'Port 3000.', headRev: 2 }, b: { id: 4, title: 'Four', text: start + 'Port 4000.', rationale: 'Port 3000 is taken', headRev: 6 } };
  const nodes = [pair.a, pair.b].map((slip) => ({ ...slip, vault: 'engineering', text: undefined, textPreview: slip.text.slice(0, 180) }));
  const hygiene = {
    stale: { contradictionCandidates: [{ vault: 'project:shop', a: { id: 1, title: 'One', text: 'Use it', headRev: 5 }, b: { id: 2, title: 'Two', text: 'Avoid it', headRev: 7 } }] },
    audit: { findings: [{ ruleId: 'BRAIN-005', source: 'engineering#3', message: 'Overlaps with engineering#4', severity: 'warning', pair }] },
  };
  const open = (reply = () => {}) => {
    const client = recordingClient(reply, { hygiene, graph: { nodes, edges: [] } });
    client.run('active = "review"; renderReview()');
    return { ...client, pairs: client.byId('review').all('.conflict') };
  };
  const { sent, pairs, byId } = open();
  assert.match(pairs[1].textContent, /Port 3000\..*Port 4000\..*Why: Port 3000 is taken/s, 'the difference is visible');
  await pairs[0].press('Both are right');
  await pairs[1].press('Both are right');
  assert.deepEqual(sent, [
    { target: '/api/v1/pairs/settle', body: { vault: 'project:shop', aId: 1, bId: 2, aRev: 5, bRev: 7 } },
    { target: '/api/v1/pairs/settle', body: { vault: 'engineering', aId: 3, bId: 4, aRev: 2, bRev: 6 } }]);
  assert.match(byId('toast').textContent, /will not come up again/);

  for (const [button, address] of [['Both are right', '/pairs/settle'], ['Keep this one', '/hygiene/fix']]) {
    let reloaded = false;
    const changed = open((target) => {
      if (target.endsWith(address)) return { status: 409, body: { detail: 'Card 1 changed' } };
      if (target.endsWith('/hygiene')) reloaded = true;
    });
    await changed.pairs[0].press(button);
    assert.equal(changed.byId('toast').textContent, 'Card 1 changed');
    assert.equal(reloaded, true, 'the pair is shown again as it is now');
  }
  const kept = open();
  await kept.pairs[0].press('Keep this one');
  assert.deepEqual(kept.sent[0], { target: '/api/v1/hygiene/fix',
    body: { action: 'supersede-duplicate', vault: 'project:shop', slipId: 1, duplicateId: 2, slipRev: 5, duplicateRev: 7 } });

  const demo = openClient({ state: { hygiene: structuredClone(hygiene), graph: { nodes, edges: [] } } });
  demo.run('active = "review"; renderReview()');
  await demo.byId('review').all('.conflict')[0].press('Both are right');
  assert.equal(demo.byId('review').all('.conflict').length, 1);
  assert.equal(demo.run('graphData().edges.length'), 0);
});

test('Keeping an expired card confirms the text on the page, and all of it', async () => {
  const item = { vault: 'project:shop', id: 3, title: 'Summer hours', text: 'Open until ten. '.repeat(20) + 'Closed on Monday.', fix: 'Print the sign', headRev: 4, expiredTtl: true };
  let answer = { status: 409, body: { detail: 'Card 3 changed' } };
  let reloaded = false;
  const client = recordingClient((target, body) => {
    if (target.endsWith('/hygiene')) reloaded = true;
    return body ? answer : null;
  }, { hygiene: { audit: { findings: [] }, stale: { dormantEntries: [item] } }, graph: { nodes: [{ ...item, text: undefined, textPreview: item.text.slice(0, 180) }], edges: [] } });
  client.run('active = "review"; renderReview()');
  const [row] = client.byId('review').all('.review-row');
  assert.match(row.textContent, /Closed on Monday\..*What to do: Print the sign/);
  await row.press('Keep for good');
  assert.deepEqual(client.sent.map(({ target, body }) => [target, body.ifRev, body.humanVerified]), [['/api/v1/slips/project%3Ashop/3', 4, true]]);
  assert.equal(client.byId('toast').textContent, 'Card 3 changed');
  assert.equal(reloaded, true, 'the card is shown again as it is now');
});

test('An import leaves the vault to the file unless the owner picks one', async () => {
  const source = { id: 'folder', format: 'native-jsonl', label: 'Backup', path: '~/backup.jsonl', recommendedVault: 'engineering' };
  const preview = [{ vault: 'project:shop' }, { vault: 'project:shop' }, { vault: 'engineering' }];
  let failure = null;
  const client = recordingClient((target) => target.endsWith('/interop/import') ? failure || { body: { dryRun: true, imported: 3, deduplicated: 0, preview } } : null,
    { discoveredSources: [source], vaults: [{ name: 'project:shop' }] });
  const page = client.byId('transfer');
  client.run('active = "transfer"; renderTransfer()');
  await page.press('Preview');
  assert.deepEqual(client.sent.pop().body, { sourcePath: '~/backup.jsonl', format: 'native-jsonl', dryRun: true });
  assert.match(page.texts('.notice').join(), /By vault: shop \(2\), engineering \(1\)/);

  const choices = () => page.control('vault').all('option').map((option) => option.attributes.value ?? option.value);
  assert.deepEqual([choices(), page.control('vault').value], [['engineering', 'project:shop'], 'engineering'], 'an export needs a vault');
  page.control('direction').value = 'import';
  page.control('direction').listeners.change({ target: page.control('direction') });
  assert.deepEqual([choices(), page.control('vault').value], [['', 'engineering', 'project:shop'], '']);
  await page.submit();
  assert.equal('vault' in client.sent.pop().body, false);
  assert.equal(page.control('vault').value, '', 'the choice stays after the preview');
  page.control('vault').value = 'project:shop';
  await page.submit();
  assert.equal(client.sent.pop().body.vault, 'project:shop');

  failure = { status: 422, body: { detail: 'Entry 7 has no text' } };
  await page.press('Import');
  assert.match(page.texts('.form-error').join(), /Nothing was imported\. Entry 7 has no text/);
  assert.equal(client.run('reportVaults({ preview: [{ vault: "engineering" }] })'), '');
});

test('Studio writes a private vault only into a backup', async () => {
  const client = recordingClient(() => ({ body: { dryRun: true, exportedCount: 2, targetPath: 'x' } }), { discoveredSources: [], vaults: [{ name: 'ops', mode: 'on-demand', encryptionTier: 'gated' }] });
  const page = client.byId('transfer');
  client.run('active = "transfer"; renderTransfer()');
  page.control('vault').value = 'ops';
  page.control('format').value = 'codex';
  await page.submit();
  assert.equal(client.sent.length, 0);
  assert.match(page.texts('.form-error').join() + client.byId('toast').textContent, /ops is private, and agents and other programs read these files/);
  page.control('format').value = 'native-jsonl';
  await page.submit();
  assert.deepEqual([client.sent.pop().body.format, page.control('vault').value], ['native-jsonl', 'ops']);
});

test('Review says what an agent wants to do with a card', () => {
  const node = { id: 1, vault: 'engineering', title: 'One', state: 'active' };
  const wants = (candidate, extra) => {
    const client = openClient({ state: { graph: { nodes: [node], edges: [] }, hygiene: {},
      proposals: [{ proposalId: 'p', vault: 'engineering', memoryId: 1, baseRev: 1, candidate, origin: { sourceActor: 'agent', sourceHarness: 'codex' }, ...extra }] } });
    client.run('renderReview()');
    const [row] = client.byId('review').all('.review-row');
    assert.equal(row.texts('h3')[0], extra?.create ? 'New' : 'One', 'the title that the owner knows');
    return row.texts('p')[0];
  };
  assert.equal(wants({ action: 'edit', state: 'active', title: 'Renamed by the agent' }), 'Codex wants to change this card (engineering).');
  assert.equal(wants({ action: 'edit', state: 'archived' }), 'Codex wants to put this card in the archive (engineering).');
  assert.equal(wants({ action: 'archive', state: 'archived' }), 'Codex wants to put this card in the archive (engineering).');
  assert.equal(wants({ action: 'supersede', state: 'superseded', replacement: { title: 'New', body: {} } }), 'Codex wants to replace this card with a new one (engineering).');
  assert.equal(wants({ action: 'undo', toRev: 1, state: 'active' }), 'Codex wants to bring back an earlier version of this card (engineering).');
  assert.equal(wants({ action: 'create', title: 'New' }, { create: true, baseRev: 0 }), 'Codex wants to add this card (engineering).');
});

test('A pinned card that nobody checked says that agents can only suggest changes', () => {
  const client = openClient();
  const answers = (extra) => client.run('cardAnswers(values, new Map([[1, values]]))', { id: 1, headRev: 1, title: 'One', text: 'One', createdAt: Date.now(), ...extra }).textContent;
  assert.match(answers({ pinned: true }), /only suggest changes/);
  assert.match(answers({ locked: true }), /only suggest changes/);
  assert.doesNotMatch(answers({}), /only suggest changes/);
});

test('Accepting in the static demo archives, replaces and restores like the server', async () => {
  const card = { id: 1, vault: 'engineering', headRev: 1, rev: 1, state: 'active', title: 'Old', text: 'Old text', kind: 'fact', domain: 'backend', tags: ['a'], files: ['x.js'], humanVerified: true };
  const other = { ...card, id: 2, title: 'Other', text: 'Other text' };
  const start = (candidate, extra) => {
    const proposal = { proposalId: 'p1', vault: 'engineering', memoryId: 1, baseRev: 1, candidate, origin: { sourceActor: 'agent' }, ...extra };
    const client = openClient({ state: { slipsByVault: { engineering: [card, other] }, graph: { nodes: [card, other], edges: [] }, proposals: [proposal] } });
    const accept = () => client.run('decideStaticProposal(state.proposals[0], proposalSlip(state.proposals[0]), "accepted")');
    return { client, accept, cards: () => plain(client.run('staticSlips()')), edges: () => plain(client.run('graphData().edges')) };
  };
  const body = { kind: 'gotcha', domain: 'backend', text: 'New text', tags: [], files: ['y.js'] };

  const replaced = start({ action: 'supersede', title: 'Old', body: { text: 'Old text' }, state: 'superseded', replacement: { title: 'New', body } });
  replaced.accept();
  const [old, created] = [1, 3].map((id) => replaced.cards().find((slip) => slip.id === id));
  assert.deepEqual([old.state, old.supersededBy, old.text], ['superseded', 3, 'Old text']);
  assert.deepEqual([created.state, created.title, created.text, created.kind, created.files.join(), created.humanVerified], ['active', 'New', 'New text', 'gotcha', 'y.js', true]);
  assert.deepEqual(replaced.edges().map((edge) => [edge.fromId, edge.toId, edge.edgeKind]), [[3, 1, 'supersedes']]);

  const archived = start({ action: 'archive', title: 'Old', body: { text: 'Old text' }, state: 'archived' });
  archived.client.run('state.hygiene = { audit: { findings: [] }, stale: { dormantEntries: [{ vault: "engineering", id: 1 }] } }');
  archived.accept();
  assert.equal(archived.cards().find((slip) => slip.id === 1).state, 'archived');
  assert.equal(archived.client.run('state.hygiene.stale.dormantEntries.length'), 0);
  assert.equal(archived.client.run('staticCards().length'), 1);

  const linked = start({ action: 'edit', title: 'Old', body, state: 'active' }, { deferredEdges: [{ fromId: 1, toId: 2, edgeKind: 'blocks', label: 'First this' }] });
  linked.accept();
  const changed = linked.cards().find((slip) => slip.id === 1);
  assert.deepEqual([changed.text, changed.tags, changed.files, 'action' in changed, 'body' in changed], ['New text', [], ['y.js'], false, false]);
  assert.deepEqual(linked.edges().map((edge) => [edge.fromId, edge.toId, edge.edgeKind, edge.label]), [[1, 2, 'blocks', 'First this']]);

  // A new card from an agent, and a change by an agent to a pinned card, wait in the same shape as on the server.
  const { client } = start({ action: 'edit', title: 'Old', body, state: 'active' });
  client.run('state.proposals = []; newStaticSlip({ vault: "engineering", text: "Suggested text", kind: "fact", actor: "agent" })');
  assert.match(client.run('proposalDiff(state.proposals[0], null, null)').textContent, /Suggested new card.*Suggested text/);
  client.run('decideStaticProposal(state.proposals[0], proposalSlip(state.proposals[0]), "accepted")');
  assert.equal(client.run('staticSlips().find((slip) => slip.id === 3).text'), 'Suggested text');
  assert.equal(client.run('staticChange({ id: 3 }, "edit", { ifRev: 1, pinned: true, actor: "human" }); staticChange({ id: 3 }, "archive", { ifRev: 2, actor: "agent" }).action'), 'proposed');
  assert.equal(client.run('state.proposals[0].candidate.action'), 'archive');
});
