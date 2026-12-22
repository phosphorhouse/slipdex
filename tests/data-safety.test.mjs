import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SLIP_BODY_FIELDS, pickSlipFields } from '../src/contracts.mjs';
import { exportExternal, importExternal } from '../src/interop.mjs';
import { createLeaseManager } from '../src/leases.mjs';
import { createProfileStore } from '../src/profile.mjs';
import { createSlipdexStore } from '../src/store.mjs';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'slipdex.mjs');
const human = { actor: 'human', sessionId: 'data-safety', harness: 'cli' };
const importer = { actor: 'import', sessionId: 'data-safety', harness: 'cli' };
const agent = { actor: 'agent', sessionId: 'data-safety', harness: 'codex' };
const DAY = 86_400_000;

function openStore(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slipdex-data-')));
  const dataDir = path.join(folder, 'data');
  const leaseManager = createLeaseManager({ dataDir, env: {} });
  const profileStore = createProfileStore({ dataDir, env: {}, leaseManager });
  const store = createSlipdexStore({ dataDir, env: {}, leaseManager, profileStore });
  t.after(() => {
    store.close();
    profileStore.close();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { folder, dataDir, store, profileStore };
}

const fullEntry = () => ({
  kind: 'decision', domain: 'payments', text: 'Try the ledger queue for refunds this week', fix: 'Restart the queue worker', rationale: 'The old path loses events',
  alternatives: 'A nightly batch job', tags: ['queue'], files: ['src/ledger.mjs'], confidence: 0.6, pinned: true, tentative: true, expiresAt: Date.now() + 7 * DAY,
});
const writeRows = (folder, rows) => {
  const file = path.join(folder, 'rows.jsonl');
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return file;
};
const active = (store, vault = 'engineering') => store.listSlips({ vault, ctx: human }).items;

test('no copy of an entry loses a field: export and import, correction, restore and replacement', (t) => {
  const { folder, store } = openStore(t);
  const entry = fullEntry();
  assert.deepEqual(Object.keys(entry).sort(), [...SLIP_BODY_FIELDS].sort(), 'this test must fill every field');
  const first = store.rememberSlip({ ...entry, vault: 'engineering' }, human).slip;
  assert.deepEqual(pickSlipFields(first), entry);

  store.editSlip('engineering', first.id, { ifRev: 1, title: 'Refund trial' }, human);
  assert.deepEqual(pickSlipFields(store.getSlip('engineering', first.id, human).slip), entry);
  for (const format of ['native-jsonl', 'obsidian', 'mcp-memory', 'claude-memory', 'cursor']) {
    const target = openStore(t);
    const out = path.join(folder, format);
    exportExternal({ store, targetPath: out, format, ctx: human });
    const sourcePath = format === 'cursor' ? path.join(out, '.cursor', 'rules') : out;
    importExternal({ store: target.store, sourcePath, format, ctx: importer });
    assert.deepEqual(active(target.store).map(pickSlipFields), [entry], format);
  }
  store.undoSlip('engineering', first.id, { toRev: 1, ifRev: 2 }, human);
  assert.deepEqual(pickSlipFields(store.getSlip('engineering', first.id, human).slip), entry);

  const text = 'Use the ledger queue for refunds of every size';
  const replaced = store.supersedeSlip('engineering', first.id, { text }, human).newSlip;
  assert.deepEqual(pickSlipFields(replaced), { ...entry, text });
  assert.equal(replaced.humanVerified, false, 'nobody checked the new text yet');
  const settled = store.supersedeSlip('engineering', replaced.id, { text: `${text} from now on`, tentative: false, ttl: 'none', fix: '' }, human).newSlip;
  assert.deepEqual([settled.tentative, settled.expiresAt, settled.fix, settled.alternatives], [false, null, '', entry.alternatives]);
});

test('an expired trial with several versions stays expired after a restore', (t) => {
  const { folder, store } = openStore(t);
  const trial = store.rememberSlip({ text: 'Try the violet theme on the start page', tentative: true, expiresAt: 1000 }, human).slip;
  store.editSlip('engineering', trial.id, { ifRev: 1, rationale: 'Marketing asked for it' }, human);
  const file = path.join(folder, 'copy.jsonl');
  exportExternal({ store, targetPath: file, format: 'native-jsonl', ctx: human });
  const target = openStore(t).store;
  importExternal({ store: target, sourcePath: file, format: 'native-jsonl', ctx: importer });
  const [restored] = active(target);
  assert.deepEqual([restored.headRev, restored.tentative, restored.expiresAt], [2, true, 1000]);
  assert.deepEqual(target.recallSlips('violet theme', { ctx: agent }).hits, []);
});

test('rule files that agents read do not contain an expired trial', (t) => {
  const { folder, store } = openStore(t);
  store.rememberSlip({ text: 'Try the violet theme on the start page', expiresAt: 1000 }, human);
  store.rememberSlip({ text: 'Use the green theme on the start page' }, human);
  const file = path.join(folder, 'AGENTS.md');
  exportExternal({ store, targetPath: file, format: 'codex', ctx: human });
  assert.match(fs.readFileSync(file, 'utf8'), /green theme/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /violet theme/);
});

test('the command line keeps tags and files of a replaced entry, and a plain replacement settles a trial', (t) => {
  const { folder, dataDir, store } = openStore(t);
  const first = store.rememberSlip({ ...fullEntry(), vault: 'engineering', pinned: false }, human).slip;
  const { stdout, stderr } = spawnSync(process.execPath, ['--no-warnings', BIN, 'supersede', String(first.id), 'Use the ledger queue for all refunds', '--data-dir', dataDir, '--json'], {
    cwd: folder, encoding: 'utf8', env: { ...process.env, HOME: folder, USERPROFILE: folder },
  });
  const { newSlip } = JSON.parse(stdout || stderr);
  assert.deepEqual([newSlip.tags, newSlip.files, newSlip.alternatives], [['queue'], ['src/ledger.mjs'], 'A nightly batch job']);
  assert.deepEqual([newSlip.tentative, newSlip.expiresAt], [false, null]);

  const cleared = spawnSync(process.execPath, [BIN, 'supersede', String(newSlip.id), 'Run the style check', '--input-json', '{"tags":[],"files":[]}', '--json', '--data-dir', dataDir], {
    cwd: folder, encoding: 'utf8', windowsHide: true, env: { ...process.env, HOME: folder, USERPROFILE: folder },
  });
  const { newSlip: empty } = JSON.parse(cleared.stdout);
  assert.deepEqual([empty.tags, empty.files, empty.alternatives], [[], [], 'A nightly batch job'], 'an empty list clears the field');
});

test('an import saves everything or nothing, in every vault and in the profile', (t) => {
  const { folder, store, profileStore } = openStore(t);
  store.rememberSlip({ text: 'The entry that was there before' }, human);
  const rows = [
    { text: 'The first row is fine' },
    { project: 'shop', text: 'The second row goes into another vault' },
    { field: 'languages', value: ['en'] },
    { text: 'My name is Sample Person.' },
    { text: 'x'.repeat(16_001) },
  ];
  assert.throws(() => importExternal({ store, profileStore, sourcePath: writeRows(folder, rows), format: 'native-jsonl', ctx: importer }),
    (error) => error.code === 'TEXT_TOO_LONG' && /entry 5 of 5, and nothing was imported/.test(error.detail));
  assert.deepEqual(active(store).map(({ text }) => text), ['The entry that was there before']);
  assert.equal(store.listVaults({ sessionContext: human }).some(({ name }) => name === 'project:shop'), false, 'the new vault is gone too');
  assert.deepEqual(profileStore.getHumanView(human).candidates, []);
  const broken = [[{ text: 'Keep this' }, { text: 'My name is Alice' }, { text: 'My timezone is Mars/Phobos' }], [{ text: 'Keep this' }]];
  for (const [index, code] of ['INVALID_PROFILE_VALUE', 'MALFORMED_IMPORT'].entries()) {
    const sourcePath = writeRows(folder, broken[index]);
    if (index) fs.appendFileSync(sourcePath, '{"text":"cut off');
    assert.throws(() => importExternal({ store, profileStore, sourcePath, format: 'native-jsonl', ctx: importer }), { code });
    assert.deepEqual([active(store).length, profileStore.getHumanView(human).candidates], [1, []], code);
  }

  const report = importExternal({ store, profileStore, sourcePath: writeRows(folder, rows.slice(0, 4)), format: 'native-jsonl', ctx: importer });
  assert.deepEqual([report.imported, report.profileCandidates], [2, 2]);
  assert.equal(active(store).length, 2);
  assert.equal(active(store, 'project:shop').length, 1);
  assert.equal(profileStore.getHumanView(human).candidates.length, 2);
  assert.equal(store.rememberSlip({ text: 'Writing still works afterwards' }, human).action, 'inserted');
});

test('other processes can write while an import that needs a new vault is running', (t) => {
  const { folder, dataDir, store } = openStore(t);
  store.rememberSlip({ text: 'The entry that was there before' }, human);
  const other = store.withAtomicWrites(() => {
    store.rememberSlip({ vault: 'project:shop', text: 'The first row of a long import' }, importer);
    return spawnSync(process.execPath, [BIN, 'remember', 'A note from another process', '--project', 'blog', '--json', '--data-dir', dataDir], {
      cwd: folder, encoding: 'utf8', windowsHide: true, timeout: 20_000, env: { ...process.env, HOME: folder, USERPROFILE: folder },
    });
  });
  assert.equal(other.status, 0, other.stderr);
  assert.deepEqual([active(store, 'project:shop').length, active(store, 'project:blog').length], [1, 1]);

  // Another process that already uses the new vault keeps it, also when the import fails.
  assert.throws(() => store.withAtomicWrites(() => {
    store.ensureVault('project:news');
    const run = spawnSync(process.execPath, [BIN, 'remember', 'A note from another process', '--vault', 'project:news', '--json', '--data-dir', dataDir], {
      cwd: folder, encoding: 'utf8', windowsHide: true, timeout: 20_000, env: { ...process.env, HOME: folder, USERPROFILE: folder },
    });
    assert.equal(run.status, 0, run.stderr);
    throw new Error('The import fails');
  }), /The import fails/);
  assert.equal(active(store, 'project:news').length, 1);
});

test('several processes can create the same vaults at the same time', async (t) => {
  const { dataDir, store } = openStore(t);
  store.ensureVault('engineering');
  const load = (name) => JSON.stringify(pathToFileURL(path.resolve(path.dirname(BIN), '..', 'src', name)).href);
  const script = `
    import { createSlipdexStore } from ${load('store.mjs')};
    import { createLeaseManager } from ${load('leases.mjs')};
    const options = { dataDir: ${JSON.stringify(dataDir)}, env: {} };
    const store = createSlipdexStore({ ...options, leaseManager: createLeaseManager(options) });
    store.ensureVault('engineering');
    process.stdout.write('ready');
    process.stdin.once('data', () => {
      for (let i = 0; i < 25; i++) store.ensureVault('project:p' + i);
      store.close();
      process.exit(0);
    });`;
  const children = Array.from({ length: 4 }, () => {
    const child = spawn(process.execPath, ['--input-type=module', '--no-warnings', '-e', script], { windowsHide: true });
    child.errors = '';
    child.stderr.on('data', (chunk) => { child.errors += chunk; });
    child.ready = once(child.stdout, 'data');
    child.closed = once(child, 'close');
    return child;
  });
  await Promise.all(children.map(({ ready }) => ready));
  for (const child of children) child.stdin.write('go');
  await Promise.all(children.map(({ closed }) => closed));
  assert.deepEqual(children.map(({ exitCode, errors }) => [exitCode, errors]), Array(4).fill([0, '']));
  assert.equal(store.listVaults({ sessionContext: human }).filter(({ name }) => /^project:p\d+$/.test(name)).length, 25);
});

test('an old row finds its successor when one id is a number and the other is text', (t) => {
  const { folder, store } = openStore(t);
  const report = importExternal({
    store, sourcePath: writeRows(folder, [{ id: 1, text: 'Deploy on Friday', supersededBy: '2' }, { id: 2, text: 'Deploy on Monday' }]), format: 'native-jsonl', ctx: importer,
  });
  assert.equal(report.edgesImported, 1);
  const [old] = store.listSlips({ state: 'superseded', ctx: human }).items;
  assert.equal(store.getSlip('engineering', old.supersededBy, human).slip.text, 'Deploy on Monday');
});

test('a handoff cannot overwrite the saved handoff or a database', (t) => {
  const { store } = openStore(t);
  const saved = store.handoffSave({ project: 'shop', goal: 'Finish the refund flow' }, human);
  const catalog = path.join(store.paths.dataRoot, 'catalog.db');
  store.rememberSlip({ text: 'Creates the catalog file' }, human);
  const before = fs.readFileSync(catalog);
  for (const out of [saved.handoffPath, saved.handoffPath.replace('shop.json', 'blog.json'), catalog, path.join(store.paths.vaultsDir, 'engineering.db')]) {
    assert.throws(() => store.handoffSave({ project: 'shop', goal: 'Another goal', out }, human), { code: 'UNSAFE_OUT_PATH' }, out);
  }
  assert.equal(store.handoffShow('shop').handoff.goal, 'Finish the refund flow');
  assert.deepEqual(fs.readFileSync(catalog), before);
});

test('a handoff replaces an earlier handoff file, but no other text', (t) => {
  const { dataDir, store } = openStore(t);
  fs.mkdirSync(dataDir, { recursive: true });
  const [notes, handoff] = ['README.md', 'handoff.md'].map((name) => path.join(dataDir, name));
  fs.writeFileSync(notes, '# My project');
  const save = (goal, out) => store.handoffSave({ project: 'shop', goal, out }, human);
  assert.throws(() => save('First goal', notes), { code: 'OUT_PATH_IN_USE' });
  assert.equal(fs.readFileSync(notes, 'utf8'), '# My project');
  save('First goal', handoff);
  save('Second goal', handoff);
  assert.match(fs.readFileSync(handoff, 'utf8'), /Second goal/);
});

test('a handoff that cannot be written completely leaves the earlier one in place', (t) => {
  const { store } = openStore(t);
  store.handoffSave({ project: 'shop', goal: 'Finish the refund flow' }, human);
  const out = path.join(store.paths.handoffsDir, 'shop.md');
  const rename = fs.renameSync;
  t.after(() => { fs.renameSync = rename; });
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('.md')) throw Object.assign(new Error('simulated failure'), { code: 'EPERM' });
    return rename(from, to);
  };
  assert.throws(() => store.handoffSave({ project: 'shop', goal: 'Another goal', out }, human), /simulated failure/);
  fs.renameSync = rename;
  assert.equal(store.handoffShow('shop').handoff.goal, 'Finish the refund flow');
  assert.deepEqual(fs.readdirSync(store.paths.handoffsDir), ['shop.json'], 'no temporary file stays behind');
});

test('a replaced entry knows its successor again after two restores', (t) => {
  const { store } = openStore(t);
  const old = store.rememberSlip({ text: 'Deploy on Friday' }, human).slip;
  const { newSlip } = store.supersedeSlip('engineering', old.id, { text: 'Deploy on Monday' }, human);
  assert.equal(store.undoSlip('engineering', old.id, { toRev: 1, ifRev: 2 }, human).slip.supersededBy, null);
  const again = store.undoSlip('engineering', old.id, { toRev: 2, ifRev: 3 }, human).slip;
  assert.deepEqual([again.state, again.supersededBy], ['superseded', newSlip.id]);

  // The same when an agent suggests the restore and the owner accepts it.
  store.undoSlip('engineering', old.id, { toRev: 1, ifRev: 4 }, human);
  store.editSlip('engineering', old.id, { ifRev: 5, humanVerified: true }, human);
  const { proposal } = store.undoSlip('engineering', old.id, { toRev: 2, ifRev: 6 }, agent);
  const accepted = store.decideProposal('engineering', proposal.proposalId, { outcome: 'accepted' }, human).slip;
  assert.deepEqual([accepted.state, accepted.supersededBy], ['superseded', newSlip.id]);
});

const importFrom = (store, sourcePath, format, ctx = importer) =>
  importExternal({ store, sourcePath: format === 'cursor' ? path.join(sourcePath, '.cursor', 'rules') : sourcePath, format, ctx });

test('a locked entry from an older version stays locked in every format that keeps single entries', (t) => {
  const { folder, store } = openStore(t);
  importFrom(store, writeRows(folder, [{ id: 1, vault: 'engineering', text: 'Never rename the ledger table', legacyLocked: true }]), 'native-jsonl');
  for (const format of ['native-jsonl', 'mcp-memory', 'obsidian', 'claude-memory', 'cursor']) {
    const out = path.join(folder, format);
    exportExternal({ store, targetPath: out, format, ctx: human });
    const owner = openStore(t).store;
    importFrom(owner, out, format);
    importFrom(owner, out, format);
    assert.deepEqual(active(owner).map(({ legacyLocked }) => legacyLocked), [true], format);
    assert.equal(owner.editSlip('engineering', active(owner)[0].id, { ifRev: 1, text: 'An agent changed the rule' }, agent).action, 'proposed', format);
  }
});

test('a checked entry stays checked when the owner brings it back, in every format that keeps single entries', (t) => {
  const { folder, store } = openStore(t);
  store.rememberSlip({ text: 'Only the owner edits this rule', humanVerified: true }, human);
  for (const format of ['native-jsonl', 'mcp-memory', 'obsidian', 'claude-memory', 'cursor']) {
    const out = path.join(folder, format);
    exportExternal({ store, targetPath: out, format, ctx: human });
    const owner = openStore(t).store;
    importFrom(owner, out, format);
    importFrom(owner, out, format);
    assert.deepEqual(active(owner).map((slip) => slip.humanVerified), [true], `${format}: checked, and only once after a second import`);
    const edit = owner.editSlip('engineering', active(owner)[0].id, { ifRev: 1, text: 'An agent changed the rule' }, agent);
    assert.equal(edit.action, 'proposed', format);

    const other = openStore(t).store;
    importFrom(other, out, format, agent);
    assert.deepEqual(active(other).map((slip) => slip.humanVerified), [false], `${format}: an agent cannot bring in a checked entry`);
  }
  // A rule file without an id is recognised by its text, wherever it stands in the folder.
  for (const format of ['claude-memory', 'cursor']) importFrom(store, path.join(folder, format), format);
  assert.equal(active(store).length, 1);
});

test('a restored entry points to the successor it had, not to an earlier one', (t) => {
  const { folder, store } = openStore(t);
  const file = path.join(folder, 'copy.jsonl');
  const copy = () => exportExternal({ store, targetPath: file, format: 'native-jsonl', ctx: human });
  const successorText = (target) => {
    const [old] = target.listSlips({ state: 'superseded', ctx: human }).items;
    return target.getSlip('engineering', old.supersededBy, human).slip.text;
  };
  const old = store.rememberSlip({ text: 'Deploy on Friday' }, human).slip;
  store.supersedeSlip('engineering', old.id, { text: 'Deploy on Monday' }, human);
  copy();
  const olderCopy = openStore(t).store;
  importFrom(olderCopy, file, 'native-jsonl');
  assert.equal(successorText(olderCopy), 'Deploy on Monday');

  store.undoSlip('engineering', old.id, { toRev: 1, ifRev: 2 }, human);
  store.supersedeSlip('engineering', old.id, { text: 'Deploy on Tuesday' }, human);
  copy();
  const fresh = openStore(t).store;
  assert.equal(importFrom(fresh, file, 'native-jsonl').edgesImported, 2, 'the earlier replacement stays in the history');
  assert.equal(successorText(fresh), 'Deploy on Tuesday');
  const { id } = fresh.listSlips({ state: 'superseded', ctx: human }).items[0];
  fresh.undoSlip('engineering', id, { toRev: 1, ifRev: 4 }, human);
  fresh.undoSlip('engineering', id, { toRev: 4, ifRev: 5 }, human);
  assert.equal(successorText(fresh), 'Deploy on Tuesday', 'and again after two more restores');
  importFrom(olderCopy, file, 'native-jsonl');
  assert.equal(successorText(olderCopy), 'Deploy on Tuesday', 'also when the store already knew the entry');
});

test('links stay inside their own file and vault when several files use the same ids', (t) => {
  const { folder } = openStore(t);
  const files = path.join(folder, 'files');
  for (const project of ['shop', 'blog']) {
    const { store } = openStore(t);
    const vault = `project:${project}`;
    for (const text of [`Backup retention policy of the ${project}`, `Rainbow deployment flags of the ${project}`]) store.rememberSlip({ vault, text }, human);
    store.linkSlips(vault, { fromId: 1, toId: 2, edgeKind: 'relates_to', label: project }, human);
    exportExternal({ store, targetPath: path.join(files, `${project}.jsonl`), format: 'native-jsonl', vault, ctx: human });
  }
  const joined = path.join(folder, 'joined.jsonl');
  fs.writeFileSync(joined, fs.readdirSync(files).map((name) => fs.readFileSync(path.join(files, name), 'utf8')).join(''));
  for (const sourcePath of [files, joined]) {
    const { store } = openStore(t);
    const report = importFrom(store, sourcePath, 'native-jsonl');
    assert.deepEqual([report.imported, report.edgesImported, report.warnings], [4, 2, []]);
    for (const project of ['shop', 'blog']) {
      const from = active(store, `project:${project}`).find(({ text }) => text.startsWith('Backup'));
      assert.deepEqual(store.getSlip(`project:${project}`, from.id, human).edges.map(({ label }) => label), [project]);
    }
  }
});

test('a link keeps its note and its dates in every format that has links', (t) => {
  const { folder, store } = openStore(t);
  for (const text of ['Backup retention policy', 'Rainbow deployment flags', 'Violet theme on the start page']) store.rememberSlip({ text }, human);
  store.linkSlips('engineering', { fromId: 1, toId: 2, edgeKind: 'blocks', label: 'since the audit', validFrom: 111_111, validUntil: 222_222 }, human);
  store.linkSlips('engineering', { fromId: 2, toId: 3, edgeKind: 'relates_to', validFrom: 333_333 }, human);
  for (const format of ['native-jsonl', 'mcp-memory', 'obsidian']) {
    const out = path.join(folder, format);
    exportExternal({ store, targetPath: out, format, ctx: human });
    const target = openStore(t).store;
    importFrom(target, out, format);
    const [first] = active(target).filter(({ text }) => text.startsWith('Rainbow'));
    const links = target.getSlip('engineering', first.id, human).edges.map((edge) => [edge.edgeKind, edge.label, edge.validFrom, edge.validUntil]).sort();
    assert.deepEqual(links, [['blocks', 'since the audit', 111_111, 222_222], ['relates_to', null, 333_333, null]], format);
  }
});

test('a new Claude Memory export removes its own old files and nothing else', (t) => {
  const { folder, store } = openStore(t);
  const out = path.join(folder, 'memory');
  const write = (vault = 'engineering', options = {}) => exportExternal({ store, targetPath: out, format: 'claude-memory', vault, ctx: human, ...options });
  for (const text of ['Try the violet theme', 'Try the green theme', 'Try the ledger queue', 'Always back up first']) store.rememberSlip({ text }, human);
  store.rememberSlip({ vault: 'project:shop', text: 'The shop closes at noon' }, human);
  write('project:shop');
  write();
  const file = (name) => path.join(out, name);
  const first = fs.readFileSync(file('engineering-1.md'), 'utf8');
  fs.writeFileSync(file('my-copy.md'), first);
  fs.writeFileSync(file('my-note.md'), '# My note\n\nWritten by hand\n');
  fs.appendFileSync(file('engineering-2.md'), '\nA person added this line.\n');
  // What an earlier version wrote, without the mark.
  fs.writeFileSync(file('engineering-9.md'), first.replace(/^slipdex.*\n/gm, ''));
  // Git may change the line ends. That is not an edit.
  fs.writeFileSync(file('engineering-3.md'), fs.readFileSync(file('engineering-3.md'), 'utf8').replaceAll('\n', '\r\n'));
  for (const id of [1, 2, 3]) store.editSlip('engineering', id, { ifRev: 1, expiresAt: 1000 }, human);

  write('engineering', { dryRun: true });
  assert.ok(fs.existsSync(file('engineering-1.md')), 'a preview removes nothing');
  write();
  assert.deepEqual(fs.readdirSync(out).sort(), [
    'MEMORY.md', 'engineering-2.md', 'engineering-4.md', 'engineering-9.md', 'my-copy.md', 'my-note.md', 'proj~shop-1.md',
  ]);
  assert.match(fs.readFileSync(file('engineering-2.md'), 'utf8'), /A person added this line/);
});
