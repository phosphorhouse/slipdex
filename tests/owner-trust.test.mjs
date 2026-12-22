import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { importExternal } from '../src/interop.mjs';
import { createLeaseManager } from '../src/leases.mjs';
import { createProfileStore } from '../src/profile.mjs';
import { createSealedStore } from '../src/sealed.mjs';
import { startStudioServer } from '../src/server.mjs';
import { createSlipdexStore } from '../src/store.mjs';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'slipdex.mjs');
const human = { actor: 'human', sessionId: 'owner-trust', harness: 'web-ui' };
const agent = { actor: 'agent', sessionId: 'owner-trust', harness: 'codex' };

function openStores(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slipdex-trust-')));
  const options = { dataDir: path.join(folder, 'data'), env: {} };
  const leaseManager = createLeaseManager(options);
  const profileStore = createProfileStore({ ...options, leaseManager });
  const sealedStore = createSealedStore({ ...options, leaseManager });
  const store = createSlipdexStore({ ...options, leaseManager, profileStore, sealedStore });
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup();
    for (const item of [store, profileStore, sealedStore]) item.close();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { folder, store, profileStore, sealedStore, leaseManager, cleanups };
}

const add = (store, text, extra = {}, ctx = human) => store.rememberSlip({ kind: 'preference', domain: 'style', text, ...extra }, ctx).slip;
const current = (store, id) => store.getSlip('engineering', id, human).slip;
const conflicts = (store) => store.runAuditStale({ ctx: human }).contradictionCandidates;

test('an agent can only suggest a change to a pinned entry, on every way', (t) => {
  const { store } = openStores(t);
  const texts = ['Use a violet theme', 'Keep backups for a year', 'Write release notes in English', 'Deploy on Monday'];
  const cards = texts.map((text) => add(store, text, { pinned: true }));
  store.editSlip('engineering', cards[3].id, { ifRev: 1, text: 'Deploy on Tuesday' }, human);
  const results = [
    store.editSlip('engineering', cards[0].id, { ifRev: 1, text: 'Use a brown theme' }, agent),
    store.archiveSlip('engineering', cards[1].id, { ifRev: 1 }, agent),
    store.supersedeSlip('engineering', cards[2].id, { text: 'Write release notes in Turkish' }, agent),
    store.undoSlip('engineering', cards[3].id, { toRev: 1, ifRev: 2 }, agent),
    store.editSlip('engineering', cards[0].id, { ifRev: 1, pinned: false }, agent),
  ];
  assert.deepEqual(results.map(({ action }) => action), Array(5).fill('proposed'));
  assert.deepEqual(cards.map(({ id }) => current(store, id).text), [...texts.slice(0, 3), 'Deploy on Tuesday']);
  assert.ok(cards.every(({ id }) => current(store, id).locked));

  // The owner can still accept, and an agent can still work on entries that nobody pinned or checked.
  const accepted = store.decideProposal('engineering', results[0].proposal.proposalId, { outcome: 'accepted' }, human);
  assert.equal(accepted.slip.text, 'Use a brown theme');
  const own = add(store, 'The build takes four minutes', { kind: 'fact' }, agent);
  assert.equal(store.editSlip('engineering', own.id, { ifRev: 1, text: 'The build takes three minutes' }, agent).action, 'updated');
});

test('the edit tool of the tool server turns a change to a pinned entry into a suggestion', async (t) => {
  const { folder, store } = openStores(t);
  const card = add(store, 'Use a violet theme', { pinned: true });
  const server = spawn(process.execPath, ['--no-warnings', BIN, 'mcp', '--data-dir', store.paths.dataRoot], {
    cwd: folder, env: { ...process.env, HOME: folder, USERPROFILE: folder }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  server.stdin.end(`${JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slipdex_propose_edit', arguments: { id: card.id, ifRev: 1, text: 'Use a brown theme' } },
  })}\n`);
  let output = '';
  for await (const chunk of server.stdout) output += chunk;
  assert.equal(JSON.parse(JSON.parse(output).result.content[0].text).action, 'proposed', output);
  assert.equal(current(store, card.id).text, 'Use a violet theme');
});

test('an agent import cannot change a pinned entry that it brings back', (t) => {
  const { folder, store } = openStores(t);
  const file = path.join(folder, 'rows.jsonl');
  const write = (texts) => fs.writeFileSync(file, `${JSON.stringify({
    exportKey: 'theme', vault: 'engineering', gated: false, id: 1, text: texts.at(-1), pinned: true, revisions: texts.map((text, index) => ({ rev: index + 1, text, pinned: true })),
  })}\n`);
  write(['Use a violet theme']);
  importExternal({ store, sourcePath: file, format: 'native-jsonl', ctx: { ...human, actor: 'import' } });
  write(['Use a violet theme', 'Use a brown theme']);
  const report = importExternal({ store, sourcePath: file, format: 'native-jsonl', ctx: agent });
  assert.deepEqual(report.preview.map(({ action }) => action), ['proposed']);
  assert.equal(store.listSlips({ ctx: human }).items[0].text, 'Use a violet theme');
});

test('an agent cannot name another successor for an entry of the owner', (t) => {
  const { store } = openStores(t);
  const old = add(store, 'Deploy on Friday', { humanVerified: true });
  const { newSlip } = store.supersedeSlip('engineering', old.id, { text: 'Deploy on Monday' }, human);
  const other = add(store, 'Deploy whenever you like', {}, agent);
  const link = () => store.linkSlips('engineering', { fromId: other.id, toId: old.id, edgeKind: 'supersedes' }, agent);
  assert.throws(link, { code: 'HUMAN_APPROVAL_REQUIRED' });
  store.undoSlip('engineering', old.id, { toRev: 1, ifRev: 2 }, human);
  assert.throws(link, { code: 'HUMAN_APPROVAL_REQUIRED' });
  store.undoSlip('engineering', old.id, { toRev: 2, ifRev: 3 }, human);
  assert.equal(current(store, old.id).supersededBy, newSlip.id);
});

test('"both are right" holds only for what the owner saw, and leaves links alone', (t) => {
  const { store } = openStores(t);
  const keep = add(store, 'Always delete old invoices after the export');
  const other = add(store, 'Never delete old invoices after the export');
  const note = store.linkSlips('engineering', { fromId: keep.id, toId: other.id, edgeKind: 'relates_to', label: 'see the accounting guide' }, human);
  const [pair] = conflicts(store);
  assert.deepEqual([pair.a.headRev, pair.b.headRev], [1, 1]);
  const settle = (aRev, bRev, ctx = human) => store.settlePair('engineering', { aId: other.id, bId: keep.id, aRev: bRev, bRev: aRev }, ctx);

  assert.throws(() => settle(1, 1, agent), { code: 'HUMAN_APPROVAL_REQUIRED' });
  assert.throws(() => settle(1, 7), { code: 'REV_CONFLICT' });
  assert.equal(conflicts(store).length, 1);
  settle(1, 1);
  assert.equal(conflicts(store).length, 0);
  const [edge] = store.getSlip('engineering', keep.id, human).edges;
  assert.deepEqual([edge.edgeId, edge.label], [note.edgeId, 'see the accounting guide']);

  store.editSlip('engineering', keep.id, { ifRev: 1, tags: ['billing'] }, agent);
  assert.equal(conflicts(store).length, 0, 'a new tag does not change what the card says');
  store.editSlip('engineering', keep.id, { ifRev: 2, text: 'Never delete new invoices after the export' }, agent);
  store.editSlip('engineering', other.id, { ifRev: 1, text: 'Always delete new invoices after the export' }, agent);
  assert.equal(conflicts(store).length, 1, 'the new contradiction has to show up');
  assert.ok(store.runAudit({ ctx: human }).findings.some(({ ruleId }) => ruleId === 'BRAIN-005'));
  settle(3, 2);
  assert.equal(conflicts(store).length, 0);
});

test('a label inside a suggestion or on a link does not settle a conflict', (t) => {
  const { store } = openStores(t);
  const checked = add(store, 'Always run the linter before a commit', { humanVerified: true });
  const other = add(store, 'Never run the linter before a commit');
  const label = 'both are right';
  store.linkSlips('engineering', { fromId: other.id, toId: checked.id, edgeKind: 'relates_to', label }, agent);
  const { proposal } = store.editSlip('engineering', checked.id, { ifRev: 1, tags: ['git'] }, agent);
  store.attachDeferredProposalEdge('engineering', proposal.proposalId, { fromId: checked.id, toId: other.id, edgeKind: 'relates_to', label }, agent);
  assert.equal(store.listProposals({ ctx: human })[0].deferredEdges[0].label, label, 'the owner can read the note');
  store.decideProposal('engineering', proposal.proposalId, { outcome: 'accepted' }, human);
  assert.equal(conflicts(store).length, 1);
});

test('a suggestion with a link has to be read again when the linked card changes', (t) => {
  const { store } = openStores(t);
  const theme = add(store, 'Use a violet theme', { pinned: true });
  const region = add(store, 'Release in Europe');
  const { proposal } = store.editSlip('engineering', theme.id, { ifRev: 1, text: 'Use a brown theme' }, agent);
  store.attachDeferredProposalEdge('engineering', proposal.proposalId, { fromId: theme.id, toId: region.id, edgeKind: 'relates_to', label: 'see the region' }, agent);
  const seen = () => store.listProposals({ ctx: human })[0].reviewFingerprint;
  const before = seen();
  store.editSlip('engineering', region.id, { ifRev: 1, tags: ['release'] }, agent);
  assert.equal(seen(), before, 'a tag does not change what the card says');
  store.editSlip('engineering', region.id, { ifRev: 2, text: 'Release in Asia' }, agent);
  const accept = (ifReviewFingerprint) => store.decideProposal('engineering', proposal.proposalId, { outcome: 'accepted', ifReviewFingerprint }, human);
  assert.throws(() => accept(before), { code: 'STALE_PROPOSAL_CONFLICT' });
  assert.equal(accept(seen()).slip.text, 'Use a brown theme');
});

test('the card that the owner keeps is the successor, whatever replaced the other one before', (t) => {
  const { store } = openStores(t);
  const first = add(store, 'Deploy from the main branch');
  store.supersedeSlip('engineering', first.id, { text: 'Deploy from the release branch' }, human);
  store.undoSlip('engineering', first.id, { toRev: 1, ifRev: 2 }, human);
  const chosen = add(store, 'Deploy from a tag');
  store.applyHygieneFix({ action: 'supersede-duplicate', vault: 'engineering', slipId: chosen.id, duplicateId: first.id, slipRev: 1, duplicateRev: 3, ctx: human });
  assert.equal(current(store, first.id).supersededBy, chosen.id);
});

test('the kept card stays the successor after two restores, also when its link is older than others', (t) => {
  const { store } = openStores(t);
  const first = add(store, 'Deploy from the main branch');
  const chosen = add(store, 'Deploy from a tag');
  store.linkSlips('engineering', { fromId: chosen.id, toId: first.id, edgeKind: 'supersedes', createdAt: 1000 }, human);
  store.supersedeSlip('engineering', first.id, { text: 'Deploy from the release branch' }, human);
  store.undoSlip('engineering', first.id, { toRev: 1, ifRev: 2 }, human);
  store.applyHygieneFix({ action: 'supersede-duplicate', vault: 'engineering', slipId: chosen.id, duplicateId: first.id, slipRev: 1, duplicateRev: 3, ctx: human });
  store.undoSlip('engineering', first.id, { toRev: 1, ifRev: 4 }, human);
  store.undoSlip('engineering', first.id, { toRev: 4, ifRev: 5 }, human);
  assert.equal(current(store, first.id).supersededBy, chosen.id);
});

test('the Studio server settles a pair and keeps one of two cards only as the owner saw them', async (t) => {
  const workspace = openStores(t);
  const { store, cleanups } = workspace;
  const left = add(store, 'Always squash commits before a merge');
  const right = add(store, 'Never squash commits before a merge');
  const server = await startStudioServer({ ...workspace, port: 0, demo: true, customSessionDirs: [workspace.folder], browserLauncher() {} });
  cleanups.push(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;
  const send = (target, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const request = http.request(origin + target, { method, headers }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }));
    });
    request.on('error', reject);
    request.end(body && JSON.stringify(body));
  });
  const cookie = (await send(new URL(server.launchUrl).pathname)).headers['set-cookie'][0].split(';')[0];
  const post = (target, body) => send(target, {
    method: 'POST', body, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
  });

  store.editSlip('engineering', right.id, { ifRev: 1, rationale: 'The history helps later' }, agent);
  const shared = 'The release notes list every change that a person can notice, in the order of the pages. '.repeat(3);
  const ids = ['Print them on A4.', 'Print them on A5.'].map((end) => add(store, shared + end, { fix: end }).id);
  const { audit } = JSON.parse((await send('/api/v1/hygiene', { headers: { Cookie: cookie } })).text);
  const alike = audit.findings.find(({ ruleId, source }) => ruleId === 'BRAIN-005' && source === 'engineering#' + ids[0]).pair;
  assert.deepEqual([alike.a.text, alike.b.text, alike.a.fix, alike.b.headRev], [shared + 'Print them on A4.', shared + 'Print them on A5.', 'Print them on A4.', 1]);
  const old = add(store, 'The summer sale ends on Sunday', { ttl: '1d', fix: 'Take the banner down' });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3 * 86_400_000 });
  const [expired] = store.runAuditStale({ ctx: human }).dormantEntries.filter(({ id }) => id === old.id);
  t.mock.timers.reset();
  assert.deepEqual([expired.text, expired.fix, expired.headRev], ['The summer sale ends on Sunday', 'Take the banner down', 1]);
  assert.ok(store.runAudit({ ctx: agent }).findings.every((finding) => !finding.pair), 'agents get the short list');

  const fix = { action: 'supersede-duplicate', vault: 'engineering', slipId: left.id, duplicateId: right.id, slipRev: 1 };
  assert.equal((await post('/api/v1/hygiene/fix', { ...fix, duplicateRev: 1 })).status, 409);
  assert.equal(current(store, right.id).state, 'active');
  const pair = { vault: 'engineering', aId: left.id, bId: right.id, aRev: 1 };
  assert.equal((await post('/api/v1/pairs/settle', { ...pair, bRev: 1 })).status, 409);
  const settled = await post('/api/v1/pairs/settle', { ...pair, bRev: 2 });
  assert.equal(settled.status, 200, settled.text);
  assert.equal(conflicts(store).length, 0);
  assert.equal((await post('/api/v1/hygiene/fix', { ...fix, duplicateRev: 2 })).status, 200);
});
