import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { importExternal } from '../src/interop.mjs';
import { createLeaseManager } from '../src/leases.mjs';
import { syncMemoryPacks } from '../src/packs.mjs';
import { buildMemoryRadar } from '../src/radar.mjs';
import { conceptWeight, queryConcepts } from '../src/search-text.mjs';
import { createSlipdexStore } from '../src/store.mjs';
import { blindCases } from './fixtures/recall-blind-cases.mjs';
import { confidenceCases, everydayCases, subjectlessQuestions } from './fixtures/recall-everyday-cases.mjs';
import { cases, measureRecall, seedRecallFixture } from './fixtures/recall-cases.mjs';
import { meaningMisses, reportedCases, unseenMeaningCases } from './fixtures/recall-meaning-cases.mjs';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const human = { actor: 'human', sessionId: 'recall-quality', harness: 'cli' };
const agent = { actor: 'agent', sessionId: 'recall-quality', harness: 'cli' };
const DAY = 86_400_000;

function tempFolder(t, beforeRemoval = () => {}) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slipdex-recall-')));
  t.after(() => {
    beforeRemoval();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return folder;
}

function openStore(t) {
  let store;
  const folder = tempFolder(t, () => store?.close());
  const dataDir = path.join(folder, 'data');
  store = createSlipdexStore({ dataDir, env: {}, leaseManager: createLeaseManager({ dataDir, env: {} }) });
  return { folder, store };
}

function cli(folder, script, args) {
  return spawnSync(process.execPath, ['--no-warnings', path.join(BIN, script), ...args, '--data-dir', path.join(folder, 'data')], {
    cwd: folder,
    encoding: 'utf8',
    env: { ...process.env, HOME: folder, USERPROFILE: folder, SLIPDEX_HOME: path.join(folder, 'data'), SLIPDEX_QUIET_SHIM: '1' },
  });
}

test('recall finds the right entry for loosely worded English and Turkish questions', (t) => {
  const { store } = openStore(t);
  const ids = seedRecallFixture(store);
  const authored = measureRecall(store, ids, cases);
  const blind = measureRecall(store, ids, blindCases);
  const everyday = measureRecall(store, ids, everydayCases);
  // The base version of 0.5.0 answered 28 of 48 and 26 of 48 at the first place, and returned 15 stale entries.
  assert.ok(authored.top1 >= 46, `authored questions: ${authored.top1}/48 first\n${JSON.stringify(authored.misses, null, 1)}`);
  assert.ok(blind.top1 >= 40, `blind questions: ${blind.top1}/48 first`);
  assert.ok(blind.top3 >= 43, `blind questions: ${blind.top3}/48 in the first three`);
  assert.ok(blind.turkishTop3 >= 21, `blind Turkish questions: ${blind.turkishTop3}/24 in the first three`);
  assert.ok(everyday.top1 >= 10, `everyday questions: ${everyday.top1}/12 first`);
  assert.equal(authored.leaks + blind.leaks + everyday.leaks, 0, 'replaced, archived and expired entries must stay out');
  assert.equal(blind.unclaimed, blind.unanswerable, 'a coincidental word must be marked as a partial match');
});

test('a question without a subject finds nothing, an empty query still lists entries', (t) => {
  const { store } = openStore(t);
  seedRecallFixture(store);
  const cpp = store.rememberSlip({ vault: 'engineering', kind: 'preference', domain: 'native', text: 'Compile C++ with warnings as errors.' }, human).slip;
  for (const q of subjectlessQuestions) {
    assert.deepEqual(store.recallSlips(q, { noTouch: true }).hits.map((hit) => hit.text), [], q);
  }
  assert.equal(store.recallSlips('', { noTouch: true }).hits.length, 8);
  assert.deepEqual(store.recallSlips('c++', { noTouch: true }).hits.map((hit) => [hit.id, hit.match]), [[cpp.id, 'full']]);
  // One word is a keyword, also when it would say nothing inside a question. "Veriler" (data) only looks like "verir" (gives).
  assert.equal(store.recallSlips('work', { noTouch: true }).hits[0].match, 'full');
  store.rememberSlip({ vault: 'engineering', kind: 'fact', domain: 'privacy', text: 'Kişisel veriler Frankfurt bölgesinde tutulur.' }, human);
  assert.match(store.recallSlips('veriler nerede', { noTouch: true }).hits[0].text, /Frankfurt/);
});

test('recall marks one shared word as partial and hides it next to a real match', (t) => {
  const { store } = openStore(t);
  store.rememberSlip({ kind: 'fact', domain: 'security', text: 'Passwords are hashed with Argon2id.' }, human);
  for (const topic of ['invoices', 'colors', 'releases', 'fonts', 'images', 'tests', 'logs', 'forms']) {
    store.rememberSlip({ kind: 'fact', domain: topic, text: `Made-up entry about ${topic} for a larger memory.` }, human);
  }
  const weak = store.recallSlips('office wifi network password', { noTouch: true });
  assert.deepEqual(weak.hits.map((hit) => [hit.id, hit.match]), [[1, 'partial']]);
  const strong = store.recallSlips('argon2id password', { noTouch: true });
  assert.equal(strong.hits[0].match, 'full');
  assert.ok(strong.hits.every((hit) => hit.match === 'full'));
});

test('one shared word in a longer question is no confident answer', (t) => {
  const { store } = openStore(t);
  const ids = seedRecallFixture(store);
  const unseen = measureRecall(store, ids, confidenceCases);
  assert.equal(unseen.unclaimed, unseen.unanswerable, JSON.stringify(unseen.misses, null, 1));
  assert.ok(unseen.top1 >= 5, `${unseen.top1}/6 first\n${JSON.stringify(unseen.misses, null, 1)}`);
  for (const q of ['what is the wifi password at the office', 'how many vacation days do I have left', 'where do we start']) {
    assert.ok(store.recallSlips(q, { noTouch: true }).hits.every((hit) => hit.match === 'partial'), q);
  }
  const [first] = store.recallSlips('where do we keep api keys', { noTouch: true }).hits;
  assert.deepEqual([first.id, first.match], [ids.get('env-secrets'), 'full']);
});

test('recall understands short Turkish plurals, passive verbs and everyday words', (t) => {
  const stems = (word) => queryConcepts([word, 'nasil'])[0]?.terms.map(({ term }) => term) || [];
  for (const [word, stem] of [['loglar', 'log'], ['buglari', 'bug'], ['saklaniyor', 'sakla'], ['siliniyor', 'sil'], ['yazan', 'yaz']]) {
    assert.ok(stems(word).includes(stem), `${word} should give ${stem}`);
  }
  assert.ok(!stems('bugunku').includes('bug'), 'a short stem needs a plural ending');
  const { store } = openStore(t);
  const ids = seedRecallFixture(store);
  for (const [q, key] of [
    ['loglar kaç gün saklanıyor', 'log-retention'], ['kaç gün sonra loglar siliniyor', 'log-retention'],
    ['ikinci yazan islem hemen hata veriyor sqlite de', 'wal-busy'], ['hata düzeltmeden önce ne yazmalıyım', 'test-first'],
  ]) {
    const [first] = store.recallSlips(q, { noTouch: true }).hits;
    assert.deepEqual([first?.id, first?.match], [ids.get(key), 'full'], q);
  }
});

test('recall finds a Turkish noun in every case, plural or singular, in the question and in the entry', (t) => {
  const { store } = openStore(t);
  const forms = [
    ['Sunucuları yeniden başlat', ['Sunucudan mı?', 'sunucunun adı ne', 'sunucudaki mi', 'Sunucular nerede?']],
    ['Yedeği dış diske al', ['Yedekler nerede?', 'yedeklerden mi', 'yedeğin var mı', 'backups']],
    ['The database runs on Postgres', ['veritabanları nerede', 'veritabanından mı']],
  ];
  forms.forEach(([text, questions], index) => {
    const vault = `project:forms-${index}`;
    store.rememberSlip({ vault, kind: 'fact', domain: 'notes', text }, human);
    for (const q of questions) assert.equal(store.recallSlips(q, { vault, noTouch: true }).hits[0]?.match, 'full', `${q} -> ${text}`);
  });
});

test('a word with two meanings does not connect the words for each of them', (t) => {
  const { store } = openStore(t);
  const find = (text, q) => {
    const vault = `project:meaning-${text.toLowerCase().replace(/[^a-z]+/g, '-')}`;
    store.rememberSlip({ vault, kind: 'fact', domain: 'notes', text }, human);
    return store.recallSlips(q, { vault, noTouch: true }).hits[0]?.match;
  };
  assert.equal(find('An operating system process', 'Which transaction?'), undefined);
  assert.equal(find('Each transaction has a number', 'which process'), undefined);
  assert.equal(find('An operating system process', 'işlem nerede'), 'full');
  assert.equal(find('Each transaction has a number', 'işlem nerede'), 'full');
  // "Client" may be a customer or a program. On its own that is only a hint.
  assert.equal(find('The client closes idle connections', 'which customer'), 'partial');
});

test('recall accepts an ending on a word but not another word that starts the same', (t) => {
  const fit = (term, word) => conceptWeight({ terms: [{ term, weight: 1 }] }, [word]);
  for (const [term, word] of [
    ['test', 'testing'], ['commit', 'committed'], ['week', 'weekly'], ['fts', 'fts5'], ['log', 'loglarin'], ['kart', 'kartlarimin'],
    ['sunucu', 'sunucularimizdaki'], ['kilit', 'kilitlendi'], ['sakla', 'saklanmaz'], ['postgres', 'postgresql'],
  ]) assert.ok(fit(term, word) >= 0.7, `${word} is a form of ${term}`);
  for (const [term, word] of [
    ['soft', 'software'], ['port', 'portfolio'], ['form', 'format'], ['file', 'filename'], ['time', 'timeline'], ['log', 'login'],
    ['test', 'testere'], ['kart', 'kartal'], ['bug', 'bugun'],
  ]) assert.equal(fit(term, word), 0, `${word} is not a form of ${term}`);
  const { store } = openStore(t);
  assert.deepEqual(meaningMisses(store, [...reportedCases, ...unseenMeaningCases]), []);
  // A single word may still be half typed.
  store.rememberSlip({ kind: 'fact', domain: 'notes', text: 'Interpolation is linear.' }, human);
  assert.equal(store.recallSlips('inter', { noTouch: true }).hits.length, 1);
});

test('recall connects retries and duplicates with idempotent handling', (t) => {
  const { store } = openStore(t);
  const ids = seedRecallFixture(store);
  const [first] = store.recallSlips('avoid double charging when the client retries', { noTouch: true }).hits;
  assert.deepEqual([first.id, first.match], [ids.get('idempotency'), 'full']);
  // The same link in another memory, with other words and in both languages.
  const handlers = store.rememberSlip({ vault: 'project:events', kind: 'pattern', domain: 'queues', text: 'Queue handlers are idempotent: the event number is stored before any work starts.' }, human).slip;
  store.rememberSlip({ vault: 'project:events', kind: 'fact', domain: 'partners', text: 'The partner sends every event with a signature header.' }, human);
  store.rememberSlip({ vault: 'project:events', kind: 'fact', domain: 'calendar', text: 'Conference tickets are sold in June.' }, human);
  for (const q of ['what if the same message arrives twice', 'can we retry safely', 'aynı mesaj iki kez gelirse ne olur', 'bir işi tekrar denemek güvenli mi']) {
    assert.equal(store.recallSlips(q, { vault: 'project:events', noTouch: true }).hits[0]?.id, handlers.id, q);
  }
});

test('a search for verified cards looks past the first page of unverified ones', (t) => {
  const { store } = openStore(t);
  let last;
  for (let i = 1; i <= 51; i += 1) {
    // Pinned entries rank higher, so the only verified one comes last.
    last = store.rememberSlip({ kind: 'fact', domain: `area-${i}`, pinned: i <= 50, text: `Interpolation detail number ${i} for area ${i * 7}.` }, human).slip;
  }
  store.editSlip(last.vault, last.id, { ifRev: 1, humanVerified: true }, human);
  assert.equal(store.browseSlips({ q: 'interpolation', limit: 100, ctx: human }).items.at(-1).id, last.id);
  const verified = store.browseSlips({ q: 'interpolation', verified: true, ctx: human });
  assert.deepEqual(verified.items.map((item) => item.id), [last.id]);
  assert.equal(verified.nextCursor, null);
  const unverified = store.browseSlips({ q: 'interpolation', verified: false, ctx: human }).items;
  assert.equal(unverified.length, 50);
  assert.ok(unverified.every((item) => !item.humanVerified));
});

test('an expired trial leaves recall, context packs, compiled packs and the start-up summary', (t) => {
  const { store } = openStore(t);
  store.rememberSlip({ kind: 'preference', domain: 'tooling', pinned: true, tentative: true, text: 'Trial: format code with tabs instead of spaces.', expiresAt: Date.now() - DAY }, human);
  store.rememberSlip({ kind: 'preference', domain: 'tooling', pinned: true, tentative: true, text: 'Trial: format commit titles in lower case.', expiresAt: Date.now() + 9 * DAY }, human);
  assert.deepEqual(store.recallSlips('format code trial', { noTouch: true }).hits.map((hit) => hit.id), [2]);
  assert.deepEqual(store.recallSlips('format code trial', { noTouch: true, includeSuperseded: true }).hits.map((hit) => hit.id).sort(), [1, 2]);
  assert.doesNotMatch(store.buildContextPack('format code').markdown, /tabs instead/);
  syncMemoryPacks({ store, ctx: agent });
  const pack = fs.readFileSync(path.join(store.paths.packsDir, 'tooling.md'), 'utf8');
  assert.doesNotMatch(pack, /tabs instead/);
  assert.match(pack, new RegExp(`until ${new Date(Date.now() + 9 * DAY).toISOString().slice(0, 10)}`));
  const radar = buildMemoryRadar({ store, cwd: store.paths.dataRoot, ctx: agent });
  assert.doesNotMatch(radar.markdown, /tabs instead/);
  assert.match(radar.markdown, /lower case/);
});

test('the start-up summary shows a newly pinned rule, the project pack and the next step in a large memory', (t) => {
  const { store, folder } = openStore(t);
  for (let i = 0; i < 40; i += 1) {
    store.rememberSlip({ kind: 'preference', domain: `area-${i % 14}`, text: `Made-up preference ${i} about subject number ${i * 7}.` }, human);
  }
  store.rememberSlip({ kind: 'preference', domain: 'workflow', pinned: true, text: 'Explain changes in plain language first.' }, human);
  store.rememberSlip({ vault: 'project:shop', kind: 'gotcha', domain: 'build', pinned: true, text: 'The build fails when the locale folder is empty.', fix: 'Run npm run locales.' }, human);
  store.handoffSave({ project: 'shop', goal: 'Finish the refund flow', next: ['Add the partial refund test'] }, human);
  const { markdown, estimatedTokens } = buildMemoryRadar({ store, cwd: folder, project: 'shop', ctx: agent });
  assert.match(markdown, /Pinned preferences: \[workflow\] Explain changes in plain language first\./);
  assert.match(markdown, /Pinned for shop: \[gotcha\] The build fails when the locale folder is empty\./);
  assert.match(markdown, /Next: Add the partial refund test/);
  assert.match(markdown.split('Memory packs')[1].split('\n')[1], /^- project--shop\.md: 1 slip/);
  assert.ok(estimatedTokens <= 480, `summary needs ${estimatedTokens} tokens`);
});

test('recall prints the fix, the reason and the date of an entry', (t) => {
  const folder = tempFolder(t);
  assert.equal(cli(folder, 'slipdex.mjs', ['gotcha', 'Foreign keys have no index in Postgres', '--fix', 'Add an index', '--rationale', 'Deletes scan the table']).status, 0);
  const { stdout } = cli(folder, 'slipdex.mjs', ['recall', 'postgres foreign key', '--no-touch']);
  assert.match(stdout, /\[engineering#1 · gotcha · general · \d{4}-\d\d-\d\d\]/);
  assert.match(stdout, /Fix: Add an index/);
  assert.match(stdout, /Why: Deletes scan the table/);
});

test('handoff keeps the state, the branch and the blockers, and splits steps on semicolons only', (t) => {
  const folder = tempFolder(t);
  const saved = cli(folder, 'slipdex.mjs', ['handoff', 'save', '--project', 'shop', '--goal', 'Ship refunds', '--summary', 'API is done, UI is not', '--branch', 'feat/refunds',
    '--done', 'Added schema, table and index;Wrote tests', '--next', 'Build the form', '--blockers', 'Waiting for the bank key', '--json']);
  assert.equal(saved.status, 0, saved.stderr);
  const { handoff } = JSON.parse(saved.stdout);
  assert.deepEqual(handoff.done, ['Added schema, table and index', 'Wrote tests']);
  const shown = cli(folder, 'slipdex.mjs', ['handoff', 'show', '--project', 'shop']).stdout;
  assert.match(shown, /^# Session Handoff \(shop\)/);
  for (const part of ['API is done, UI is not', 'feat/refunds', 'Waiting for the bank key']) assert.ok(shown.includes(part), part);
});

test('audit checks the file that was named instead of the vault', (t) => {
  const folder = tempFolder(t);
  fs.writeFileSync(path.join(folder, 'AGENTS.md'), [
    '# Rules', '- todo', '- Use tabs in Makefiles because make requires them.', '- Use tabs in Makefiles because make requires them!',
    '- See [the guide](./missing.md) for the rest of the rules.', '```', '- todo', '```', `- The key is sk-${'proj'}-${'a1B2'.repeat(8)}`,
  ].join('\n'));
  const result = cli(folder, 'slipdex.mjs', ['audit', './AGENTS.md', '--json']);
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, 1);
  assert.deepEqual(report.findings.map((item) => [item.ruleId, Number(item.source.split(':').at(-1))]),
    [['BRAIN-002', 2], ['BRAIN-005', 4], ['BRAIN-006', 5], ['BRAIN-001', 9]]);
  assert.doesNotMatch(result.stdout, /a1B2a1B2/, 'the report must not repeat the secret');
  assert.equal(cli(folder, 'slipdex.mjs', ['audit', './nothing.md']).status, 2);
});

test('the brain shim accepts every write flag of the older tool and exports to standard output', (t) => {
  const folder = tempFolder(t);
  const pinned = cli(folder, 'brain-shim.mjs', ['prefer', 'Prefer short summaries with bullets', '--pin', '--mutable', '--files', 'a.md,b.md', '--json']);
  assert.equal(pinned.status, 0, pinned.stderr);
  const { slip } = JSON.parse(pinned.stdout);
  assert.equal(slip.pinned, true);
  assert.deepEqual(slip.files, ['a.md', 'b.md']);
  const suggested = cli(folder, 'brain-shim.mjs', ['supersede', '1', 'Prefer plain sentences', '--mutable', '--json']);
  assert.equal(JSON.parse(suggested.stdout).action, 'proposed', 'an agent only suggests a change to a pinned entry');
  assert.equal(cli(folder, 'brain-shim.mjs', ['remember', 'Builds take four minutes']).status, 0);
  assert.equal(cli(folder, 'brain-shim.mjs', ['supersede', '2', 'Builds take three minutes', '--mutable']).status, 0);
  assert.equal(cli(folder, 'brain-shim.mjs', ['handoff', 'save', 'Ship it', '--blockers', 'none left', '--project', 'demo']).status, 0);
  const exported = cli(folder, 'brain-shim.mjs', ['export']);
  assert.equal(exported.status, 0, exported.stderr);
  const rows = exported.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.filter((row) => row.type === 'slip').length, 3);
});

test('rows from the older tool keep their repository and stay replaced after an import', (t) => {
  const { folder, store } = openStore(t);
  const file = path.join(folder, 'legacy.jsonl');
  const row = (id, extra) => JSON.stringify({ id, kind: 'fact', domain: 'backend', project: 'global', immutable: false, supersededBy: null, ...extra });
  fs.writeFileSync(file, [
    row(1, { text: 'The checkout service times out after five seconds.', project: 'shop' }),
    row(2, { text: 'Sessions are stored in Memcached.', supersededBy: 3 }),
    row(3, { text: 'Sessions are stored in Redis.' }),
  ].join('\n'));
  importExternal({ store, sourcePath: file, format: 'native-jsonl', ctx: { ...human, actor: 'import' } });
  assert.deepEqual(store.listSlips({ vault: 'project:shop', ctx: human }).items.map((slip) => slip.text), ['The checkout service times out after five seconds.']);
  assert.deepEqual(store.recallSlips('where are sessions stored', { noTouch: true }).hits.map((hit) => hit.text), ['Sessions are stored in Redis.']);
});
