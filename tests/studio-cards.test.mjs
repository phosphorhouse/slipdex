import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createLeaseManager } from '../src/leases.mjs';
import { createProfileStore } from '../src/profile.mjs';
import { createSealedStore } from '../src/sealed.mjs';
import { startStudioServer } from '../src/server.mjs';
import { BOTH_RIGHT_LABEL, createSlipdexStore } from '../src/store.mjs';

const human = { actor: 'human', sessionId: 'studio-cards', harness: 'web-ui' };
const agent = { actor: 'agent', sessionId: 'studio-cards', harness: 'codex' };

function openWorkspace(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slipdex-cards-')));
  const options = { dataDir: path.join(folder, 'data'), env: {} };
  const leaseManager = createLeaseManager(options);
  const profileStore = createProfileStore({ ...options, leaseManager });
  const sealedStore = createSealedStore({ ...options, leaseManager });
  const store = createSlipdexStore({ ...options, leaseManager, profileStore, sealedStore });
  const workspace = { folder, store, profileStore, sealedStore, leaseManager, server: null };
  t.after(async () => {
    await workspace.server?.close();
    store.close();
    profileStore.close();
    sealedStore.close();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return workspace;
}

/** Starts the real server and returns a signed-in GET helper. */
async function openStudio(workspace) {
  const { store, profileStore, sealedStore, leaseManager, folder } = workspace;
  const home = process.env.USERPROFILE;
  const sessions = path.join(folder, 'sessions');
  fs.mkdirSync(sessions);
  workspace.server = await startStudioServer({
    store, profileStore, sealedStore, leaseManager, port: 0, demo: true, customSessionDirs: [sessions], browserLauncher() {},
  });
  assert.equal(process.env.USERPROFILE, home);
  const { port } = workspace.server;
  const send = (target, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method, path: target, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end(body);
  });
  const launch = await send(new URL(workspace.server.launchUrl).pathname);
  const cookie = launch.headers['set-cookie'][0].split(';')[0];
  return async (target) => {
    const response = await send(target, { headers: { Cookie: cookie } });
    return { status: response.status, body: JSON.parse(response.text) };
  };
}

function write(store, vault, text, extra = {}, ctx = human) {
  return store.rememberSlip({ vault, title: text.slice(0, 60), text, kind: 'fact', domain: 'testing', ...extra }, ctx).slip;
}

test('the card list pages through every vault once, newest first, even when timestamps are equal', (t) => {
  const { store } = openWorkspace(t);
  const fixed = Date.now();
  t.mock.method(Date, 'now', () => fixed);
  const written = [];
  for (let index = 0; index < 7; index += 1) {
    for (const vault of ['engineering', 'project:shop', 'project:blog']) {
      const slip = write(store, vault, `Entry number ${index} about topic ${vault} ${'abcdefg'[index].repeat(12)}`);
      written.push(`${slip.vault}:${slip.id}`);
    }
  }
  t.mock.restoreAll();
  const newest = write(store, 'project:blog', 'A later entry that belongs on top of the list');

  const seen = [];
  let cursor;
  do {
    const page = store.browseSlips({ limit: 4, cursor, ctx: human });
    assert.ok(page.items.length > 0 && page.items.length <= 4);
    seen.push(...page.items.map((slip) => `${slip.vault}:${slip.id}`));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(seen[0], `project:blog:${newest.id}`);
  assert.deepEqual(seen.slice(1).sort(), written.sort());
  assert.throws(() => store.browseSlips({ cursor: 'nonsense', ctx: human }), /list position/);
});

test('the card list separates usable, expired, replaced and unchecked entries', async (t) => {
  const workspace = openWorkspace(t);
  const { store } = workspace;
  const checked = write(store, 'project:shop', 'Checkout talks to the payment provider over a queue', { humanVerified: true });
  const unchecked = write(store, 'engineering', 'Codex noted that builds need the long path setting', {}, agent);
  const old = write(store, 'engineering', 'Use the first search index design with one shared table');
  store.supersedeSlip('engineering', old.id, { text: 'Use the second search index design with a table per vault' }, human);
  const trial = write(store, 'engineering', 'Try the experimental parser for one week only', { tentative: true, ttl: '7d' });
  const later = Date.now() + 8 * 86_400_000;
  t.mock.method(Date, 'now', () => later);

  const get = await openStudio(workspace);
  const ids = async (query) => {
    const { status, body } = await get('/api/v1/cards' + query);
    assert.equal(status, 200, JSON.stringify(body));
    return body.items.map((slip) => `${slip.vault}:${slip.id}`);
  };
  const usable = await ids('?expired=hide');
  assert.equal(usable.length, 3);
  assert.ok(!usable.includes(`engineering:${trial.id}`) && !usable.includes(`engineering:${old.id}`));
  assert.deepEqual(await ids('?expired=only'), [`engineering:${trial.id}`]);
  assert.deepEqual(await ids('?state=superseded'), [`engineering:${old.id}`]);
  assert.deepEqual(await ids('?verified=yes'), [`project:shop:${checked.id}`]);
  assert.ok((await ids('?verified=no')).includes(`engineering:${unchecked.id}`));
  assert.deepEqual(await ids('?vault=project:shop'), [`project:shop:${checked.id}`]);
  assert.equal((await ids('?q=how+does+checkout+pay'))[0], `project:shop:${checked.id}`, 'search covers project vaults');
  assert.equal((await get('/api/v1/cards?state=everything')).status, 422);
});

test('the start-up summary shown to the owner is the text an agent receives', async (t) => {
  const workspace = openWorkspace(t);
  write(workspace.store, 'project:shop', 'Never call the payment provider inside a database transaction', { kind: 'gotcha', pinned: true });
  const get = await openStudio(workspace);
  const shop = (await get('/api/v1/start-summary?project=shop')).body;
  assert.equal(shop.project, 'shop');
  assert.match(shop.markdown, /^\[Slipdex Memory Radar\]/);
  assert.match(shop.markdown, /Pinned for shop: .*payment provider/);
  assert.ok(shop.estimatedTokens > 0);
  assert.doesNotMatch((await get('/api/v1/start-summary')).body.markdown, /Pinned for/);
});

test('review covers project vaults: conflicts, suggestions and findings', async (t) => {
  const workspace = openWorkspace(t);
  const { store } = workspace;
  const locked = write(store, 'project:shop', 'Always run the migration before the deploy step', { humanVerified: true });
  store.editSlip('project:shop', locked.id, { ifRev: locked.headRev, text: 'Run the migration after the deploy step has finished' }, agent);
  const left = write(store, 'project:shop', 'Always use tabs for indentation in the shop repository');
  const right = write(store, 'project:shop', 'Never use tabs for indentation in the shop repository');
  store.linkSlips('project:shop', { fromId: right.id, toId: left.id, edgeKind: 'contradicts' }, human);
  write(store, 'project:shop', 'The preview build crashes when the cache folder is missing', { kind: 'gotcha' });

  const get = await openStudio(workspace);
  assert.equal((await get('/api/v1/proposals')).body.proposals.length, 1);
  const before = (await get('/api/v1/hygiene')).body;
  assert.equal(before.stale.contradictionCandidates.length, 1);
  assert.ok(before.audit.findings.some((finding) => finding.ruleId === 'BRAIN-003' && finding.source.startsWith('project:shop#')));

  store.linkSlips('project:shop', { fromId: left.id, toId: right.id, edgeKind: 'relates_to', label: BOTH_RIGHT_LABEL }, human);
  const after = (await get('/api/v1/hygiene')).body;
  assert.equal(after.stale.contradictionCandidates.length, 0, 'a settled pair must not come back');
  assert.ok(!after.audit.findings.some((finding) => finding.ruleId === 'BRAIN-005'));
});

test('only a person can settle a conflict, also when the two entries are already linked', (t) => {
  const { store } = openWorkspace(t);
  const left = write(store, 'project:shop', 'Always use tabs for indentation in the shop repository');
  const right = write(store, 'project:shop', 'Never use tabs for indentation in the shop repository');
  const link = (fromId, toId, label, ctx) => store.linkSlips('project:shop', { fromId, toId, edgeKind: 'relates_to', label }, ctx);
  const conflicts = () => store.runAuditStale({ ctx: human }).contradictionCandidates.length;
  assert.equal(conflicts(), 1);

  link(left.id, right.id, BOTH_RIGHT_LABEL, agent);
  assert.equal(conflicts(), 1, 'an agent must not hide a conflict from the owner');
  link(right.id, left.id, 'auto:shared-context', agent);
  assert.equal(link(right.id, left.id, BOTH_RIGHT_LABEL, human).label, BOTH_RIGHT_LABEL);
  assert.equal(conflicts(), 0);

  link(right.id, left.id, 'same topic', agent);
  assert.equal(conflicts(), 0, 'a later link from an agent must not undo the decision');
});

test('A title that was made from the text follows a correction, a written title stays', (t) => {
  const { store } = openWorkspace(t);
  const automatic = store.rememberSlip({ vault: 'engineering', kind: 'fact', text: 'Backups run every night at two.' }, human).slip;
  const corrected = store.editSlip('engineering', automatic.id, { ifRev: automatic.headRev, text: 'Backups run every hour.' }, human).slip;
  assert.equal(corrected.title, 'Backups run every hour.');
  const written = store.rememberSlip({ vault: 'engineering', kind: 'fact', title: 'Release day', text: 'Releases go out on Monday.' }, human).slip;
  const moved = store.editSlip('engineering', written.id, { ifRev: written.headRev, text: 'Releases go out on Tuesday.' }, human).slip;
  assert.equal(moved.title, 'Release day');
});
