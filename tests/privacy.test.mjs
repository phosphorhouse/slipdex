import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { seedDemoWorkspace } from '../src/demo-seed.mjs';
import { exportExternal, importExternal } from '../src/interop.mjs';
import { createLeaseManager } from '../src/leases.mjs';
import { listMemoryPackIndex, syncMemoryPacks, updateHooklessClientPackIndexes } from '../src/packs.mjs';
import { createProfileStore } from '../src/profile.mjs';
import { buildMemoryRadar } from '../src/radar.mjs';
import { createSealedStore } from '../src/sealed.mjs';
import { startStudioServer } from '../src/server.mjs';
import { createSlipdexStore } from '../src/store.mjs';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'slipdex.mjs');
const human = { actor: 'human', sessionId: 'privacy', harness: 'cli' };
const importer = { actor: 'import', sessionId: 'privacy', harness: 'cli' };
const agent = { actor: 'agent', sessionId: 'privacy', harness: 'codex' };
const inShop = { ...agent, projects: ['shop'] };

function openStore(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slipdex-privacy-')));
  const dataDir = path.join(folder, 'data');
  const leaseManager = createLeaseManager({ dataDir, env: {} });
  const store = createSlipdexStore({ dataDir, env: {}, leaseManager });
  t.after(() => {
    store.close();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { folder, dataDir, store, leaseManager };
}

const writeRows = (folder, rows, name = 'rows.jsonl') => {
  const file = path.join(folder, name);
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return file;
};
const recalled = (store, query, options = {}) => store.recallSlips(query, { ctx: agent, noTouch: true, ...options }).hits.map((hit) => hit.text);
const vaultsWith = (store) => store.listVaults({ sessionContext: human })
  .filter(({ storeKind }) => storeKind === 'text')
  .flatMap(({ name }) => store.listSlips({ vault: name, ctx: human }).items.map((slip) => [name, slip.text]));

test('an import keeps private notes private, also when the row names a project', (t) => {
  const { folder, store } = openStore(t);
  const note = 'Notes on a roleplay character for the weekend';
  const file = writeRows(folder, [
    { project: 'alpha', domain: 'hobby', tags: ['hobby'], text: note },
    { project: 'alpha', text: 'The alpha checkout service listens on port 4100' },
  ]);
  const preview = importExternal({ store, sourcePath: file, format: 'native-jsonl', dryRun: true, ctx: importer });
  importExternal({ store, sourcePath: file, format: 'native-jsonl', ctx: importer });
  assert.deepEqual(vaultsWith(store).sort(), [['hobby', note], ['project:alpha', 'The alpha checkout service listens on port 4100']]);
  assert.deepEqual(preview.preview.map(({ vault }) => vault), ['hobby', 'project:alpha'], 'the preview must name the same vaults');
  assert.deepEqual(recalled(store, 'roleplay character', { project: 'alpha' }), []);
});

test('an export goes back into the vaults it came from', (t) => {
  const source = openStore(t);
  source.store.ensureVault('ops', { mode: 'on-demand', encryptionTier: 'gated', storeKind: 'text' });
  source.store.rememberSlip({ vault: 'project:shop', kind: 'decision', text: 'The shop refunds orders through the ledger queue' }, human);
  source.store.rememberSlip({ vault: 'ops', kind: 'fact', text: 'The ops ledger key is rotated on the first Monday' }, human);

  for (const format of ['native-jsonl', 'obsidian', 'mcp-memory', 'claude-memory', 'cursor']) {
    const target = openStore(t);
    for (const vault of ['project:shop', 'ops']) {
      const out = path.join(source.folder, `${format}-${vault.replace(':', '-')}`);
      exportExternal({ store: source.store, targetPath: out, format, vault, ctx: human });
      const sourcePath = format === 'cursor' ? path.join(out, '.cursor', 'rules') : out;
      importExternal({ store: target.store, sourcePath, format, ctx: importer });
    }
    assert.deepEqual([...new Set(vaultsWith(target.store).map(([name]) => name))].sort(), ['ops', 'project:shop'], format);
    assert.deepEqual(recalled(target.store, 'ledger', { project: 'blog' }), [], format);
  }
});

test('a vault that the owner chooses still takes the whole file', (t) => {
  const { folder, store } = openStore(t);
  const file = writeRows(folder, [{ vault: 'project:shop', text: 'The shop refunds orders through the ledger queue' }]);
  importExternal({ store, sourcePath: file, format: 'native-jsonl', vault: 'project:blog', ctx: importer });
  assert.deepEqual(vaultsWith(store).map(([name]) => name), ['project:blog']);
});

/** Two projects with a pinned card, a conflict, a suggestion and a weak card each. */
function seedProjects(store) {
  for (const project of ['shop', 'blog']) {
    const vault = `project:${project}`;
    const add = (text, extra = {}) => store.rememberSlip({ vault, kind: 'preference', domain: project, tags: [project], text, ...extra }, human).slip;
    const checked = add(`Always deploy the ${project} secret feature after lunch`, { pinned: true, humanVerified: true });
    add(`Never deploy the ${project} secret feature after lunch`);
    add(`The ${project} secret build crashes`, { kind: 'gotcha' });
    store.editSlip(vault, checked.id, { ifRev: checked.headRev, text: `Deploy the ${project} secret feature before lunch` }, agent);
  }
  store.rememberSlip({ vault: 'engineering', kind: 'fact', text: 'SQLite writes one transaction at a time' }, human);
}

test('an agent sees its own project and nothing of the others in lists, audits and overviews', (t) => {
  const { store } = openStore(t);
  seedProjects(store);
  const views = (options) => ({
    proposals: store.listProposals(options),
    audit: store.runAudit(options).findings,
    prompt: store.buildHygieneAgentPrompt(options),
    stale: store.runAuditStale(options),
    stats: store.getStats(options),
    taxonomy: store.getTaxonomy(options),
    graph: store.getGraph(options),
    cards: store.browseSlips(options),
    packs: listMemoryPackIndex({ store, ...options }),
  });
  for (const [name, view] of Object.entries(views({ ctx: inShop }))) {
    assert.match(JSON.stringify(view), /shop/, `${name} must show the own project`);
    assert.doesNotMatch(JSON.stringify(view), /blog/, `${name} must not show another project`);
  }
  for (const [name, view] of Object.entries(views({ ctx: agent }))) {
    assert.doesNotMatch(JSON.stringify(view), /blog|shop/, `${name} without a project must not show one`);
  }
  assert.equal(store.listProposals({ ctx: human }).length, 2, 'the owner sees everything');
  assert.equal(store.runAuditStale({ ctx: human }).contradictionCandidates.length, 2);
  assert.equal(store.listProposals({ vault: 'project:blog', ctx: inShop }).length, 1, 'a vault that is named stays readable');
});

test('the start-up summary and files that every project loads do not mention other projects', (t) => {
  const { folder, dataDir, store } = openStore(t);
  seedProjects(store);
  const options = { store, cwd: null, now: Date.now(), ctx: human };
  const shop = buildMemoryRadar({ ...options, project: 'shop' });
  assert.match(shop.markdown, /shop/);
  assert.doesNotMatch(JSON.stringify(shop), /blog/);
  assert.doesNotMatch(JSON.stringify(buildMemoryRadar({ ...options, project: 'shop', compact: true })), /blog/);
  assert.doesNotMatch(JSON.stringify(buildMemoryRadar({ ...options, project: 'global' })), /blog|shop/);

  const rules = path.join(folder, 'home', '.codex', 'AGENTS.md');
  fs.mkdirSync(path.dirname(rules), { recursive: true });
  fs.writeFileSync(rules, '# My rules\n\n<!-- slipdex:protocol:start -->\nUse Slipdex.\n<!-- slipdex:protocol:end -->\n');
  const { packs } = syncMemoryPacks({ store, dataDir, env: {} });
  assert.ok(packs.some((pack) => pack.vaultName === 'project:blog'), 'the pack itself is still written');
  updateHooklessClientPackIndexes({ store, packs, dataDir, env: {}, homeOverride: path.join(folder, 'home') });
  const written = fs.readFileSync(rules, 'utf8');
  assert.match(written, /slipdex:packs:start/);
  assert.doesNotMatch(written, /shop|blog/);
});

test('the command line and the tool server work out the project of the agent from the folder', (t) => {
  const { folder, dataDir, store } = openStore(t);
  seedProjects(store);
  const cwd = path.join(folder, 'shop');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'package.json'), '{"name":"shop"}');
  const env = { ...process.env, HOME: folder, USERPROFILE: folder, SLIPDEX_HOME: dataDir, CODEX_THREAD_ID: 'privacy-test' };
  const run = (args, input) => spawnSync(process.execPath, ['--no-warnings', BIN, ...args, '--data-dir', dataDir], { cwd, env, input, encoding: 'utf8' });
  for (const args of [['proposals', 'list', '--json'], ['audit', '--json'], ['audit-stale', '--json'], ['taxonomy', '--json'], ['stats', '--json'], ['packs', 'list', '--json']]) {
    const { stdout, stderr } = run(args);
    assert.match(stdout, /shop/, `${args.join(' ')}: ${stderr}`);
    assert.doesNotMatch(stdout, /blog/, args.join(' '));
  }
  const status = run(['mcp'], `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slipdex_vault_status', arguments: {} } })}\n`).stdout;
  assert.match(status, /shop/);
  assert.doesNotMatch(status, /blog/);
});

test('the Studio demo does not follow a sample folder that is a link', (t) => {
  const { folder } = openStore(t);
  const outside = path.join(folder, 'outside');
  for (const name of ['demo-home', 'demo-sessions']) {
    const dataDir = path.join(folder, 'with-' + name);
    fs.mkdirSync(dataDir);
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(dataDir, name), 'junction');
    assert.throws(() => seedDemoWorkspace(dataDir), { code: 'DEMO_PATH_CONFINED' }, name);
    assert.deepEqual(fs.readdirSync(outside), []);
  }
});

test('the Studio demo reads and writes only its own sample folder', async (t) => {
  const { folder, dataDir, store, leaseManager } = openStore(t);
  seedDemoWorkspace(dataDir);
  const profileStore = createProfileStore({ dataDir, env: {}, leaseManager });
  const sealedStore = createSealedStore({ dataDir, env: {}, leaseManager });
  const server = await startStudioServer({ store, profileStore, sealedStore, leaseManager, port: 0, demo: true, customSessionDirs: [], browserLauncher() {} });
  try {
    const outside = path.join(folder, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.jsonl'), '{"text":"A file outside of the demo"}\n');
    fs.symlinkSync(outside, path.join(dataDir, 'demo-home', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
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
    const post = (target, body) => send(target, { method: 'POST', body, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' } });

    for (const place of ['~/../../outside', '~\\..\\..\\outside', outside, '../../outside', '~/linked']) {
      if (place.includes('\\..') && process.platform !== 'win32') continue;
      const read = await post('/api/v1/interop/import', { sourcePath: `${place}/secret.jsonl`, format: 'native-jsonl', dryRun: true });
      assert.equal(read.status, 403, `${place}: ${read.text}`);
      assert.doesNotMatch(read.text, /outside of the demo/);
      assert.equal((await post('/api/v1/interop/export', { targetPath: `${place}/copy.jsonl`, format: 'native-jsonl' })).status, 403, place);
    }
    assert.deepEqual(fs.readdirSync(outside), ['secret.jsonl']);
    const inside = await post('/api/v1/interop/export', { targetPath: '~/copy.jsonl', format: 'native-jsonl' });
    assert.equal(inside.status, 200, inside.text);
    assert.ok(fs.existsSync(path.join(dataDir, 'demo-home', 'copy.jsonl')));
  } finally {
    await server.close();
    profileStore.close();
    sealedStore.close();
  }
});
