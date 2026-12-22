import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { seedDemoWorkspace } from '../src/demo-seed.mjs';
import { exportStaticStudio, startStudioServer } from '../src/server.mjs';
import { createLeaseManager } from '../src/leases.mjs';
import { createProfileStore } from '../src/profile.mjs';
import { createSealedStore } from '../src/sealed.mjs';
import { discoverSessions } from '../src/sessions.mjs';
import { createSlipdexStore } from '../src/store.mjs';
import { PUBLIC_DIR, readStudioAssets, studioScripts } from '../src/studio-assets.mjs';

const human = { actor: 'human', sessionId: 'studio-client', harness: 'web-ui' };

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

function loadTexts() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(PUBLIC_DIR, 'i18n.js'), 'utf8'), { window });
  return window.__SLIPDEX_I18N__;
}

const assets = await readStudioAssets();
const indexHtml = String(assets.get('index.html'));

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
  const window = {};
  const data = fs.readFileSync(path.join(folder, 'demo-data.js'), 'utf8');
  vm.runInNewContext(data, { window });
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
