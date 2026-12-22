import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

import { openSqlite } from '../src/driver.mjs';
import { VERSION, foldTurkish, redactSecrets } from '../src/contracts.mjs';
import { classifyIngest, enforceSecretGuard, synthesizeTitle } from '../src/classifier.mjs';
import {
  listMemoryPackIndex,
  locateManagedFence,
  refreshHooklessIdentityLine,
  syncMemoryPacks,
  updateHooklessClientPackIndexes,
} from '../src/packs.mjs';
import { createSlipdexStore } from '../src/store.mjs';
import { migrateLegacyBrainDb } from '../src/migrate.mjs';
import {
  decryptAead,
  derivePassphraseKey,
  encryptAead,
  generateSealedKeypair,
  sealPayload,
  unlockSealedPrivateKey,
  unsealPayload,
} from '../src/crypto.mjs';
import { createSealedStore } from '../src/sealed.mjs';
import { createProfileStore } from '../src/profile.mjs';
import { createLeaseManager } from '../src/leases.mjs';
import { discoverExternalMemorySources, exportExternal, importExternal } from '../src/interop.mjs';
import {
  compileForkCapsule,
  discoverSessions,
  distillTurnToSlip,
  readSessionTimeline,
} from '../src/sessions.mjs';
import { runMcpStdioServer, setupMcpClient } from '../src/mcp.mjs';
import { exportStaticStudio, startStudioServer, tryReuseStudioSingleton } from '../src/server.mjs';
import { seedDemoWorkspace } from '../src/demo-seed.mjs';
import {
  getDesktopStatus,
  installDesktopLauncher,
  renderIconIco,
  renderIconPng,
  renderIconSvg,
  uninstallDesktopLauncher,
} from '../src/desktop.mjs';
import {
  injectWorkspaceAgentsProtocol,
  isSymlinkOrJunctionInSkillPath,
  renderCompactHookProtocolBlock,
  renderSlipdexSkillMarkdown,
  runOnboardInit,
} from '../src/onboard.mjs';
import { buildMemoryRadar, isReadOnlySubagentHook, runLifecycleHook } from '../src/radar.mjs';
import { applyHarvestAgentPack, buildHarvestAgentPack, harvestSessions } from '../src/harvest.mjs';
import zlib from 'node:zlib';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SLIPDEX_BIN = path.join(REPO_ROOT, 'bin', 'slipdex.mjs');
const BRAIN_SHIM_BIN = path.join(REPO_ROOT, 'bin', 'brain-shim.mjs');

function makeTempDir(prefix = 'slipdex-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createStack(dataDir) {
  const leaseManager = createLeaseManager({ dataDir });
  const profileStore = createProfileStore({ dataDir, leaseManager });
  const sealedStore = createSealedStore({ dataDir });
  const store = createSlipdexStore({ dataDir, leaseManager, profileStore, sealedStore });
  return {
    leaseManager,
    profileStore,
    sealedStore,
    store,
    close() {
      store.close();
      profileStore.close();
      sealedStore.close();
    },
  };
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in test payload: ${err.message}`);
  }
}

async function runMcpRequests(stack, requests, { framed = false, customSessionDirs = [] } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', (chunk) => chunks.push(Buffer.from(chunk)));

  const serverPromise = runMcpStdioServer({
    store: stack.store,
    profileStore: stack.profileStore,
    leaseManager: stack.leaseManager,
    customSessionDirs,
    input,
    output,
  });

  for (const req of requests) {
    const json = JSON.stringify(req);
    if (framed) {
      input.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    } else {
      input.write(`${json}\n`);
    }
  }
  input.end();
  await serverPromise;

  const raw = Buffer.concat(chunks).toString('utf8');
  if (!framed) {
    return raw
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => parseJsonSafe(line));
  }

  const parsed = [];
  let offset = 0;
  const buf = Buffer.concat(chunks);
  while (offset < buf.length) {
    const headerEnd = buf.indexOf('\r\n\r\n', offset);
    assert.ok(headerEnd > offset, 'MCP Content-Length frame must include CRLF header delimiter');
    const header = buf.subarray(offset, headerEnd).toString('ascii');
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    assert.ok(match, 'MCP framed response must include Content-Length header');
    const len = Number(match[1]);
    const bodyStart = headerEnd + 4;
    const body = buf.subarray(bodyStart, bodyStart + len).toString('utf8');
    parsed.push(parseJsonSafe(body));
    offset = bodyStart + len;
  }
  return parsed;
}

function rawHttpRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const parts = [];
        res.on('data', (d) => parts.push(Buffer.from(d)));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(parts).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

function readAllFilesRecursive(dir) {
  let acc = '';
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      acc += readAllFilesRecursive(full);
    } else if (entry.isFile()) {
      acc += fs.readFileSync(full, 'utf8') + '\n';
    }
  }
  return acc;
}

test('Canary isolation excludes gated vault, share=0 profile, and sealed-journal across all 8 agent surfaces', async () => {
  const tmp = makeTempDir('slipdex-canary-');
  const dataDir = path.join(tmp, 'data');
  const stack = createStack(dataDir);

  const CANARY_OPS = 'CANARY_GATED_OPS_948172_NEVER_LEAK';
  const CANARY_PROFILE = 'canary-private-552910@example.test';
  const CANARY_SEALED = 'CANARY_SEALED_JOURNAL_773641_OPAQUE';
  const allCanaries = [CANARY_OPS, CANARY_PROFILE, CANARY_SEALED];

  try {
    // Default recall (noTouch=false) on an uninitialized empty directory must succeed with 0 disk files created
    const emptyRecall = stack.store.recallSlips('anything');
    assert.equal(emptyRecall.hits.length, 0);
    assert.equal(fs.existsSync(path.join(dataDir, 'catalog.db')), false, 'Empty recall must not create catalog.db');
    assert.equal(fs.existsSync(path.join(dataDir, 'vaults', 'engineering.db')), false, 'Empty recall must not create orphan engineering.db');
    stack.store.rememberSlip(
      {
        kind: 'pattern',
        domain: 'database',
        text: 'Use keyset cursor pagination instead of deep SQL OFFSET queries.',
        tags: ['sqlite', 'pagination'],
        pinned: true,
      },
      { actor: 'human', sessionId: 'human-1', harness: 'web-ui' }
    );

    stack.store.ensureVault('ops', { mode: 'on-demand', encryptionTier: 'gated' });
    stack.store.rememberSlip(
      {
        vault: 'ops',
        kind: 'fact',
        domain: 'ops',
        text: `Internal browser account metadata ${CANARY_OPS} kept gated.`,
      },
      { actor: 'human', sessionId: 'human-1', harness: 'web-ui' }
    );

    stack.profileStore.setCardEnabled(true, { actor: 'human' });
    stack.profileStore.setField('timezone', 'Europe/Istanbul', {
      shareWithAgents: true,
      confirmShare: true,
      actor: 'human',
    });
    stack.profileStore.setField('email', CANARY_PROFILE, {
      shareWithAgents: false,
      actor: 'human',
    });

    const sealedReceipt = stack.sealedStore.append(`Private note ${CANARY_SEALED}`);
    assert.ok(sealedReceipt.receipt.length >= 8);

    const agentCtx = { actor: 'agent', sessionId: 'agent-canary', harness: 'codex' };

    const recallDefault = stack.store.recallSlips(CANARY_OPS, { ctx: agentCtx, noTouch: true });
    const recallExplicitOps = stack.store.recallSlips(CANARY_OPS, { vault: 'ops', ctx: agentCtx, noTouch: true });
    const recallSealed = stack.store.recallSlips(CANARY_SEALED, { vault: 'sealed-journal', ctx: agentCtx, noTouch: true });
    const recallProfile = stack.store.recallSlips(CANARY_PROFILE, { ctx: agentCtx, noTouch: true });
    const pack = stack.store.buildContextPack(`${CANARY_OPS} ${CANARY_SEALED} pagination`, { budget: 1200, ctx: agentCtx });
    const packExplicitOps = stack.store.buildContextPack(CANARY_OPS, { vault: 'ops', budget: 800, ctx: agentCtx });
    const stats = stack.store.getStats({ ctx: agentCtx });
    const taxonomy = stack.store.getTaxonomy({ ctx: agentCtx });
    const radar = buildMemoryRadar({ store: stack.store, profileStore: stack.profileStore, cwd: tmp, ctx: agentCtx });
    const hookOut = runLifecycleHook({
      event: 'session-start',
      stdinText: JSON.stringify({ conversationId: 'canary-hook-conv', cwd: tmp, hookEventName: 'SessionStart' }),
      dataDir,
    });
    const audit = stack.store.runAudit({ ctx: agentCtx });
    const graph = stack.store.getGraph({ query: CANARY_OPS, ctx: agentCtx });
    const vaultsWithSealed = stack.store.listVaults({ includeSealed: true, sessionContext: agentCtx });

    assert.equal(recallExplicitOps.hits.length, 0);
    assert.equal(recallExplicitOps.vaultsQueried.length, 0);
    assert.equal(packExplicitOps.vaultsQueried.length, 0);
    assert.throws(
      () =>
        exportExternal({
          store: stack.store,
          profileStore: stack.profileStore,
          targetPath: path.join(tmp, 'ops-denied.jsonl'),
          format: 'native-jsonl',
          vault: 'ops',
          ctx: agentCtx,
        }),
      (err) => err.code === 'VAULT_LEASE_REQUIRED'
    );

    assert.throws(
      () => stack.store.ensureVault('drop-box', { mode: 'write-only', encryptionTier: 'open' }),
      /constraint failed|write-only/i
    );
    assert.throws(
      () => stack.store.listSlips({ vault: 'sealed-journal', ctx: agentCtx }),
      (err) => err.code === 'VAULT_ACCESS_DENIED'
    );

    const sealedMeta = vaultsWithSealed.find((v) => v.name === 'sealed-journal');
    assert.ok(sealedMeta, 'includeSealed should expose locked metadata row for UI rail');
    assert.equal('slipCount' in sealedMeta, false, 'sealed-journal must omit slipCount when locked');
    assert.equal(stats.vaults.some((v) => v.name === 'sealed-journal' || v.name === 'ops'), false);
    assert.deepEqual(pack.sharedProfile, { timezone: 'Europe/Istanbul' });
    assert.ok(pack.markdown.includes('## Shared profile\n{"timezone":"Europe/Istanbul"}'));

    const jsonlOut = path.join(tmp, 'export.jsonl');
    exportExternal({
      store: stack.store,
      profileStore: stack.profileStore,
      targetPath: jsonlOut,
      format: 'native-jsonl',
      includeSharedProfile: true,
      ctx: agentCtx,
    });
    const jsonlText = fs.readFileSync(jsonlOut, 'utf8');

    const obsidianDir = path.join(tmp, 'obsidian-out');
    exportExternal({
      store: stack.store,
      profileStore: stack.profileStore,
      targetPath: obsidianDir,
      format: 'obsidian',
      includeSharedProfile: true,
      ctx: agentCtx,
    });
    const obsidianText = readAllFilesRecursive(obsidianDir);

    const mcpReplies = await runMcpRequests(stack, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slipdex_recall', arguments: { query: CANARY_OPS, vault: 'ops' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slipdex_context_pack', arguments: { query: 'pagination', includeSharedProfile: true } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'slipdex_vault_status', arguments: {} } },
    ]);
    assert.equal(mcpReplies.length, 3);
    const mcpRecallPayload = JSON.parse(mcpReplies[0].result.content[0].text);
    const mcpPackPayload = JSON.parse(mcpReplies[1].result.content[0].text);
    const mcpStatusPayload = JSON.parse(mcpReplies[2].result.content[0].text);
    assert.equal(mcpRecallPayload.hits.length, 0);
    const mcpText = JSON.stringify({
      recall: { vaultsQueried: mcpRecallPayload.vaultsQueried, hits: mcpRecallPayload.hits },
      pack: {
        vaultsQueried: mcpPackPayload.vaultsQueried,
        sharedProfile: mcpPackPayload.sharedProfile,
        sections: mcpPackPayload.sections,
        markdown: mcpPackPayload.markdown,
      },
      status: mcpStatusPayload,
    });
    assert.ok(mcpText.includes('Europe/Istanbul'));

    assert.equal(recallDefault.hits.length, 0);
    assert.equal(recallSealed.hits.length, 0);
    assert.equal(recallProfile.hits.length, 0);

    const surfaces = [
      [
        'recall',
        JSON.stringify({
          default: { vaultsQueried: recallDefault.vaultsQueried, hits: recallDefault.hits },
          sealed: { vaultsQueried: recallSealed.vaultsQueried, hits: recallSealed.hits },
          profile: { vaultsQueried: recallProfile.vaultsQueried, hits: recallProfile.hits },
        }),
      ],
      ['context-pack-md', pack.markdown],
      [
        'context-pack-json',
        JSON.stringify({
          vaultsQueried: pack.vaultsQueried,
          sharedProfile: pack.sharedProfile,
          sections: pack.sections,
          markdown: pack.markdown,
        }),
      ],
      ['stats', JSON.stringify(stats)],
      ['taxonomy', JSON.stringify(taxonomy)],
      ['radar', JSON.stringify(radar)],
      ['hook-session-start', JSON.stringify(hookOut)],
      ['audit', JSON.stringify(audit)],
      ['export-jsonl', jsonlText],
      ['export-obsidian', obsidianText],
      ['graph', JSON.stringify(graph)],
      ['mcp', mcpText],
    ];

    for (const [surfaceName, payload] of surfaces) {
      for (const canary of allCanaries) {
        assert.equal(
          payload.includes(canary),
          false,
          `Canary "${canary}" leaked on surface "${surfaceName}"`
        );
      }
    }
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('handoffSave exports Markdown within data and handoff roots', t => {
  const tmp = makeTempDir('slipdex-handoff-');
  const stack = createStack(path.join(tmp, 'data'));
  t.after(() => {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const { dataRoot, handoffsDir } = stack.store.paths;
  for (const out of [path.join(dataRoot, 'notes', 'release.md'), path.join(handoffsDir, 'release.md')]) {
    const saved = stack.store.handoffSave({ goal: 'Verify the release', out });
    assert.equal(saved.outPath, out);
    assert.equal(fs.readFileSync(out, 'utf8'), saved.markdown);
    assert.match(saved.markdown, /Verify the release/);
  }
});

test('handoffSave rejects traversal, linked ancestors, and existing linked output leaves', t => {
  const tmp = makeTempDir('slipdex-handoff-');
  const data = path.join(tmp, 'data');
  const outside = path.join(tmp, 'data-other');
  fs.mkdirSync(data);
  const stack = createStack(data);
  t.after(() => {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  fs.mkdirSync(outside);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outside, path.join(data, 'linked-parent'), linkType);
  fs.symlinkSync(data, path.join(data, 'linked-leaf.md'), linkType);
  for (const out of [
    path.join(data, '..', 'data-other', 'traversal', 'escape.md'),
    path.join(data, 'linked-parent', 'nested', 'escape.md'),
    path.join(data, 'linked-leaf.md'),
  ]) {
    assert.throws(() => stack.store.handoffSave({ goal: 'Verify the release', out }), {
      code: 'UNSAFE_OUT_PATH',
      status: 422,
      exitCode: 2,
    });
  }
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.lstatSync(path.join(data, 'linked-leaf.md')).isSymbolicLink(), true);
  assert.equal(stack.store.handoffShow().found, false);
});

test('handoff save confines structured input at the CLI boundary', t => {
  const tmp = makeTempDir('slipdex-handoff-cli-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, 'workspace');
  const data = path.join(tmp, 'data');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(tmp, 'outside'));
  fs.symlinkSync(path.join(tmp, 'outside'), path.join(cwd, 'linked-parent'),
    process.platform === 'win32' ? 'junction' : 'dir');
  const env = { ...process.env, SLIPDEX_HOME: data };
  const save = out => spawnSync(process.execPath, [
    SLIPDEX_BIN, 'handoff', 'save', '--project', 'release', '--goal', 'Verify the release',
    '--input-json', JSON.stringify({ out }), '--json',
  ], { cwd, env, encoding: 'utf8' });
  for (const out of ['../outside/traversal.md', 'linked-parent/escape.md']) {
    const result = save(out);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout + result.stderr, /UNSAFE_OUT_PATH/);
  }
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'outside')), []);
  assert.equal(fs.existsSync(path.join(data, 'handoffs', 'release.json')), false);

  const result = save('exports/release.md');
  assert.equal(result.status, 0, result.stderr);
  const saved = JSON.parse(result.stdout);
  const exported = path.join(cwd, 'exports', 'release.md');
  assert.equal(saved.outPath, exported);
  assert.equal(fs.readFileSync(exported, 'utf8'), saved.markdown);
});

test('CLI enforces forbidden password flags, unknown flag exit 2, tag splitting, stdin literal $, BRAIN-001 redaction, and brain shim', () => {
  const tmp = makeTempDir('slipdex-cli-');
  const dataDir = path.join(tmp, 'data');
  const env = { ...process.env, SLIPDEX_HOME: dataDir };

  try {
    const pwRes = spawnSync(process.execPath, [SLIPDEX_BIN, 'unlock', 'ops', '--password', 'hunter2'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(pwRes.status, 2);
    assert.match(pwRes.stderr, /password|passphrase|forbidden/i);

    const pwEqRes = spawnSync(process.execPath, [SLIPDEX_BIN, 'sealed', 'read', '--passphrase=hunter2'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(pwEqRes.status, 2);
    assert.equal(fs.existsSync(path.join(dataDir, 'catalog.db')), false);

    const unknownRes = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'handoff', 'save', '--goal', 'Ship v0.1', '--state', 'done'],
      { encoding: 'utf8', env }
    );
    assert.equal(unknownRes.status, 2);
    assert.match(unknownRes.stderr, /unknown flag|--state/i);

    const tagStdinRes = spawnSync(
      process.execPath,
      [
        SLIPDEX_BIN,
        'gotcha',
        '--stdin',
        '--domain',
        'shell',
        '--tags',
        'alpha beta,gamma;delta',
        '--tag',
        'epsilon',
        '--fix',
        'Pipe sensitive text over stdin',
        '--json',
      ],
      {
        encoding: 'utf8',
        env,
        input: 'Keep $5 price and $HOME literal without PowerShell variable expansion.',
      }
    );
    assert.equal(tagStdinRes.status, 0, tagStdinRes.stderr);
    const saved = JSON.parse(tagStdinRes.stdout);
    assert.equal(saved.action, 'inserted');
    assert.ok(saved.slip.text.includes('$5 price and $HOME'));
    assert.deepEqual(saved.slip.tags, ['alpha', 'beta', 'gamma', 'delta', 'epsilon']);

    const syntheticSecret = ['sk', 'proj', 'SyntheticCliTestToken998877665544332211'].join('-');
    const secRes = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'remember', '--stdin', '--json'],
      {
        encoding: 'utf8',
        env,
        input: `Do not persist ${syntheticSecret} in memory stores`,
      }
    );
    assert.equal(secRes.status, 1);
    const combinedOut = `${secRes.stdout}\n${secRes.stderr}`;
    assert.ok(combinedOut.includes('sha256='), 'BRAIN-001 rejection must report SHA-256 fingerprint');
    assert.equal(combinedOut.includes(syntheticSecret), false, 'BRAIN-001 rejection must never echo raw secret');

    const shimRes = spawnSync(
      process.execPath,
      [BRAIN_SHIM_BIN, 'recall', 'PowerShell', '--json'],
      { encoding: 'utf8', env }
    );
    assert.equal(shimRes.status, 0, shimRes.stderr);
    assert.equal(shimRes.stderr, '', 'brain-shim --json must suppress stderr deprecation warning');
    const shimPayload = parseJsonSafe(shimRes.stdout);
    assert.equal(shimPayload.hits.length, 1);
    assert.ok(shimPayload.hits[0].text.includes('$5'));

    const shimTextRes = spawnSync(
      process.execPath,
      [BRAIN_SHIM_BIN, 'recall', 'PowerShell'],
      { encoding: 'utf8', env }
    );
    assert.equal(shimTextRes.status, 0);
    assert.match(shimTextRes.stderr, /deprecated/i);

    // Regression check: symlinked / junction global npm bin entrypoints must execute CLI (realpathSync vs path.resolve)
    const linkParent = path.join(tmp, 'symlinked-pkg');
    try {
      fs.symlinkSync(REPO_ROOT, linkParent, process.platform === 'win32' ? 'junction' : 'dir');
      const linkedBin = path.join(linkParent, 'bin', path.basename(SLIPDEX_BIN));
      const symRes = spawnSync(process.execPath, [linkedBin, '--version', '--json'], { encoding: 'utf8', env });
      assert.equal(symRes.status, 0, symRes.stderr);
      assert.equal(parseJsonSafe(symRes.stdout).name, 'slipdex');
    } finally {
      fs.rmSync(linkParent, { recursive: true, force: true });
    }

    const agentEscalateHuman = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'remember', 'Agent trying to spoof human flag', '--human', '--json'],
      { encoding: 'utf8', env: { ...env, ANTIGRAVITY_CONVERSATION_ID: 'conv-spoof-1' } }
    );
    assert.equal(agentEscalateHuman.status, 1);
    assert.match(`${agentEscalateHuman.stdout}\n${agentEscalateHuman.stderr}`, /HUMAN_TTY_REQUIRED/i);

    const agentEscalateGrant = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'lease', 'grant', 'ops', '--json'],
      { encoding: 'utf8', env: { ...env, CODEX_THREAD_ID: 'thr-spoof-2' } }
    );
    assert.equal(agentEscalateGrant.status, 1);
    assert.match(`${agentEscalateGrant.stdout}\n${agentEscalateGrant.stderr}`, /HUMAN_TTY_REQUIRED/i);

    const tmpLm = createLeaseManager({ dataDir });
    tmpLm.grantLease({ vault: 'ops', sessionId: 'other-secret-session-777', scope: 'read', ttlMs: 60_000, actor: 'human' });
    const agentLeaseList = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'lease', 'list', '--json'],
      { encoding: 'utf8', env: { ...env, CODEX_THREAD_ID: 'thr-caller-999' } }
    );
    assert.equal(agentLeaseList.status, 0);
    assert.equal(agentLeaseList.stdout.includes('other-secret-session-777'), false, 'Agent lease list must never disclose other session IDs');

    const pemBegin = `-----${['BEGIN', 'ENCRYPTED', 'PRIVATE', 'KEY'].join(' ')}-----`;
    const pemEnd = `-----${['END', 'ENCRYPTED', 'PRIVATE', 'KEY'].join(' ')}-----`;
    const pemSample = [
      pemBegin,
      'MIIFDjBABgkqhkiG9w0BBQ0wMzAbBgkqhkiG9w0BBQwwDgQISyntheticEncryptedBody',
      pemEnd,
    ].join('\n');
    const serializedJsonWithPem = JSON.stringify({ note: pemSample, trailingField: 'must-remain-valid-json' });
    const redactedJson = redactSecrets(serializedJsonWithPem);
    assert.equal(redactedJson.includes('MIIFDjBABgkqhkiG9w0BBQ0wMzAbBgkqhkiG9w0BBQwwDgQISyntheticEncryptedBody'), false);
    const reparsed = parseJsonSafe(redactedJson);
    assert.equal(reparsed.trailingField, 'must-remain-valid-json');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Pre-ingest classifier routes hobby and PII properly and profileStore enforces double-lock and re-consent', () => {
  const tmp = makeTempDir('slipdex-profile-');
  const dataDir = path.join(tmp, 'data');
  const stack = createStack(dataDir);

  try {
    const hobby = classifyIngest({
      text: 'SillyTavern character_card_v2 roleplay persona card tips',
      targetVault: 'engineering',
    });
    assert.equal(hobby.action, 'redirect-vault');
    assert.equal(hobby.targetVault, 'hobby');

    const hobbyWrite = stack.store.rememberSlip(
      { text: 'SillyTavern st card lorebook ordering tricks', vault: 'engineering' },
      { actor: 'agent', sessionId: 's-hobby', harness: 'codex' }
    );
    assert.equal(hobbyWrite.vault, 'hobby');
    assert.equal(stack.store.recallSlips('SillyTavern', { noTouch: true }).hits.length, 0);

    const piiWrite = stack.store.rememberSlip(
      { text: 'My email is engineer@example.test' },
      { actor: 'agent', sessionId: 's-pii', harness: 'antigravity' }
    );
    assert.equal(piiWrite.action, 'profile-candidate');
    assert.equal(piiWrite.vault, 'personal-profile');

    const humanViewBefore = stack.profileStore.getHumanView();
    assert.equal(humanViewBefore.candidates.length, 1);
    assert.equal(humanViewBefore.candidates[0].field, 'email');

    assert.throws(
      () =>
        stack.store.rememberSlip(
          { text: 'My timezone is Europe/Istanbul and always set PRAGMA foreign_keys = ON in SQLite' },
          { actor: 'agent' }
        ),
      (err) => err.code === 'PROFILE_REVIEW_REQUIRED'
    );

    const sysRule = stack.store.rememberSlip(
      { text: 'Cron jobs run in Europe/Istanbul across scheduled containers' },
      { actor: 'agent' }
    );
    assert.equal(sysRule.action, 'inserted');
    assert.equal(sysRule.vault, 'engineering');

    stack.profileStore.setField('timezone', 'Europe/Istanbul', {
      shareWithAgents: true,
      confirmShare: true,
      actor: 'human',
    });
    assert.equal(stack.profileStore.getAgentProjection(), null, 'card_enabled=0 must suppress all shared fields');
    assert.equal(stack.profileStore.formatMarkdownProjection(), '');

    stack.profileStore.setCardEnabled(true, { actor: 'human' });
    assert.deepEqual(stack.profileStore.getAgentProjection(), { timezone: 'Europe/Istanbul' });
    assert.equal(
      stack.profileStore.formatMarkdownProjection(),
      '## Shared profile\n{"timezone":"Europe/Istanbul"}'
    );

    stack.profileStore.setField('timezone', 'UTC', { actor: 'human' });
    assert.equal(
      stack.profileStore.getAgentProjection(),
      null,
      'Changing field value without confirmShare must reset share_with_agents to 0'
    );

    stack.profileStore.setField('timezone', 'America/New_York', {
      shareWithAgents: true,
      confirmShare: true,
      actor: 'human',
    });
    assert.deepEqual(stack.profileStore.getAgentProjection(), { timezone: 'America/New_York' });

    const secretToken = ['ghp', 'SyntheticProfileGuardToken1234567890ABCD'].join('_');
    assert.throws(
      () => enforceSecretGuard(`Token ${secretToken}`),
      (err) => err.code === 'BRAIN_001_SECRET_BLOCKED' && !err.message.includes(secretToken)
    );
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Sealed journal & crypto enforce X25519/ChaCha20-Poly1305 AEAD, tamper rejection, triggers, and bootstrap rekey', () => {
  const tmp = makeTempDir('slipdex-sealed-');
  const dataDir = path.join(tmp, 'data');
  const sealedStore = createSealedStore({ dataDir });

  try {
    const derived = derivePassphraseKey('strong-local-passphrase');
    const aad = Buffer.from('unit-aad-v1', 'utf8');
    const blob = encryptAead(Buffer.from('classified payload', 'utf8'), derived.key, aad);
    assert.equal(decryptAead(blob, derived.key, aad).toString('utf8'), 'classified payload');

    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] ^= 0xff;
    assert.throws(() => decryptAead(tampered, derived.key, aad), (err) => err.code === 'DECRYPT_FAILED' && err.status === 401);
    assert.throws(
      () => decryptAead(blob, derived.key, Buffer.from('wrong-aad', 'utf8')),
      (err) => err.code === 'DECRYPT_FAILED' && err.status === 401
    );

    const kp = generateSealedKeypair('seal-pass-1');
    const sealedBytes = sealPayload('asymmetric test body', kp.publicKeyRaw, kp.keyId);
    const privKey = unlockSealedPrivateKey(kp.encryptedPrivkey, 'seal-pass-1', kp.kdfParamsJson, kp.keyId);
    assert.equal(unsealPayload(sealedBytes, privKey, kp.keyId), 'asymmetric test body');

    const tamperedSealed = Buffer.from(sealedBytes);
    tamperedSealed[tamperedSealed.length - 2] ^= 0x01;
    assert.throws(
      () => unsealPayload(tamperedSealed, privKey, kp.keyId),
      (err) => err.code === 'DECRYPT_FAILED' && err.status === 401
    );

    const rec1 = sealedStore.append('First sealed entry written while locked');
    assert.ok(rec1.receipt && rec1.keyId);
    const bootstrapKeyPath = path.join(dataDir, 'sealed', '.bootstrap.key');
    assert.equal(fs.existsSync(bootstrapKeyPath), true);

    const rawDb = openSqlite(sealedStore.dbPath, { readOnly: false });
    try {
      assert.throws(
        () => rawDb.exec("UPDATE sealed_entries SET ciphertext = X'00'"),
        /append only/
      );
      assert.throws(
        () => rawDb.exec('DELETE FROM sealed_entries'),
        /append only/
      );
    } finally {
      rawDb.close();
    }

    sealedStore.initialize('human-master-passphrase-2026');
    assert.equal(sealedStore.hasHumanPassphrase(), true);
    assert.equal(fs.existsSync(bootstrapKeyPath), false, 'Bootstrap key must be shredded after passphrase rekey');

    const rec2 = sealedStore.append('Second sealed entry appended while locked after rekey');
    assert.throws(
      () => sealedStore.unlockAndRead('wrong-passphrase'),
      (err) => err.status === 401
    );

    const entries = sealedStore.unlockAndRead('human-master-passphrase-2026');
    assert.equal(entries.length, 2);
    assert.equal(entries[0].receipt, rec1.receipt);
    assert.equal(entries[0].text, 'First sealed entry written while locked');
    assert.equal(entries[1].receipt, rec2.receipt);
    assert.equal(entries[1].text, 'Second sealed entry appended while locked after rekey');
  } finally {
    sealedStore.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Out-of-band session leases enforce scope, tags, TTL expiry, panicLockAll, and off-the-record zero WAL writes', async () => {
  const tmp = makeTempDir('slipdex-leases-');
  const dataDir = path.join(tmp, 'data');
  const stack = createStack(dataDir);

  try {
    stack.store.ensureVault('ops', { mode: 'on-demand', encryptionTier: 'gated' });
    const seedSlip = stack.store.rememberSlip(
      { vault: 'ops', text: 'Deployment checklist for staging runners', tags: ['deploy'] },
      { actor: 'human', sessionId: 'human-1', harness: 'web-ui' }
    );
    const restrictedSlip = stack.store.rememberSlip(
      { vault: 'ops', text: 'Restricted billing ledger rotation checklist', tags: ['billing'], pinned: true },
      { actor: 'human', sessionId: 'human-1', harness: 'web-ui' }
    );

    const deniedBefore = stack.leaseManager.checkAccess({
      vault: 'ops',
      mode: 'on-demand',
      encryptionTier: 'gated',
      sessionId: 'agent-sess-1',
      explicitVault: true,
      operation: 'read',
      tags: ['deploy'],
    });
    assert.equal(deniedBefore.allowed, false);

    const oob = await stack.leaseManager.requestOutOfBandAccess({
      vault: 'ops',
      reason: 'Verify staging checklist',
      sessionId: 'agent-sess-1',
      ttlMs: 1100,
      nonInteractiveApproveForTest: {
        approved: true,
        scope: 'read',
        allowedTags: ['deploy'],
        ttlMs: 1100,
      },
    });
    assert.equal(oob.approved, true);
    assert.ok(oob.lease.leaseId);

    const okRead = stack.leaseManager.checkAccess({
      vault: 'ops',
      mode: 'on-demand',
      encryptionTier: 'gated',
      sessionId: 'agent-sess-1',
      explicitVault: true,
      operation: 'read',
      tags: ['deploy'],
    });
    assert.equal(okRead.allowed, true);

    const scopedRecall = stack.store.recallSlips('checklist', {
      vault: 'ops',
      noTouch: true,
      ctx: { actor: 'agent', sessionId: 'agent-sess-1' },
    });
    assert.equal(scopedRecall.hits.length, 1);
    assert.equal(scopedRecall.hits[0].id, seedSlip.slip.id);

    const scopedPack = stack.store.buildContextPack('checklist', {
      vault: 'ops',
      budget: 800,
      ctx: { actor: 'agent', sessionId: 'agent-sess-1' },
    });
    assert.equal(scopedPack.markdown.includes('billing ledger'), false);
    assert.throws(
      () => stack.store.getSlip('ops', restrictedSlip.slip.id, { actor: 'agent', sessionId: 'agent-sess-1' }),
      (err) => err.code === 'VAULT_LEASE_REQUIRED'
    );
    const scopedStats = stack.store.getStats({ vault: 'ops', ctx: { actor: 'agent', sessionId: 'agent-sess-1' } });
    assert.equal(scopedStats.vaults[0].activeCount, 1, 'Tag-scoped lease stats must count only authorized slips');

    const denyWrite = stack.leaseManager.checkAccess({
      vault: 'ops',
      mode: 'on-demand',
      encryptionTier: 'gated',
      sessionId: 'agent-sess-1',
      explicitVault: true,
      operation: 'write',
      tags: ['deploy'],
    });
    assert.equal(denyWrite.allowed, false);

    const denyTag = stack.leaseManager.checkAccess({
      vault: 'ops',
      mode: 'on-demand',
      encryptionTier: 'gated',
      sessionId: 'agent-sess-1',
      explicitVault: true,
      operation: 'read',
      tags: ['billing'],
    });
    assert.equal(denyTag.allowed, false);

    await new Promise((resolve) => setTimeout(resolve, 1200));
    const afterExpiry = stack.leaseManager.checkAccess({
      vault: 'ops',
      mode: 'on-demand',
      encryptionTier: 'gated',
      sessionId: 'agent-sess-1',
      explicitVault: true,
      operation: 'read',
      tags: ['deploy'],
    });
    assert.equal(afterExpiry.allowed, false, 'Lease must expire after ttlMs');

    const keyBuf = crypto.randomBytes(32);
    const encLease = stack.leaseManager.grantLease({
      vault: 'ops',
      sessionId: 'agent-sess-2',
      scope: 'read-write',
      ttlMs: 60_000,
      derivedKeyBuf: keyBuf,
      actor: 'human',
    });
    assert.equal(stack.leaseManager.listActiveLeases().length, 1);

    const peerProcessLeaseManager = createLeaseManager({ dataDir });
    const hydratedKey = peerProcessLeaseManager.getLeaseKey(encLease.leaseId);
    assert.ok(hydratedKey && Buffer.compare(hydratedKey, keyBuf) === 0, 'Separate CLI/MCP process must hydrate active wrapped lease key');
    const wrapKeyFile = path.join(dataDir, 'runtime', '.lease-wrap.key');
    assert.equal(fs.existsSync(wrapKeyFile), true);

    const panic = stack.leaseManager.panicLockAll();
    assert.equal(panic.clearedLeases, 1);
    assert.equal(stack.leaseManager.listActiveLeases().length, 0);
    assert.equal(fs.existsSync(wrapKeyFile), false, 'PANIC LOCK ALL must shred .lease-wrap.key');
    assert.equal(peerProcessLeaseManager.getLeaseKey(encLease.leaseId), null);

    const otr = stack.leaseManager.startOffTheRecordSession({ sessionId: 'agent-otr', ttlMs: 60_000 });
    const otrOther = stack.leaseManager.startOffTheRecordSession({ sessionId: 'agent-otr-2', ttlMs: 60_000 });
    assert.ok(otr.sessionToken);
    assert.ok(otrOther.sessionToken);
    assert.equal(stack.leaseManager.isOffTheRecord(undefined, { sessionId: 'agent-otr' }), true);
    assert.throws(
      () => stack.leaseManager.stopOffTheRecordSession({ sessionId: 'agent-otr', actor: 'agent' }),
      (err) => err.code === 'OFF_THE_RECORD_MONOTONIC'
    );
    stack.leaseManager.stopOffTheRecordSession({ sessionId: 'agent-otr-2', actor: 'human' });
    assert.equal(stack.leaseManager.isOffTheRecord(undefined, { sessionId: 'agent-otr-2' }), false);
    assert.equal(
      stack.leaseManager.isOffTheRecord(undefined, { sessionId: 'agent-otr' }),
      true,
      'Stopping one scoped OTR session must never clear another active OTR session'
    );

    assert.throws(
      () => stack.store.rememberSlip({ text: 'Must not persist during OTR' }, { actor: 'agent', sessionId: 'agent-otr' }),
      (err) => err.code === 'OFF_THE_RECORD_ACTIVE'
    );

    // Caller in OTR must not be able to grant a lease for a different target session
    const callerOtrLm = createLeaseManager({
      dataDir,
      env: { ...process.env, SLIPDEX_SESSION_ID: 'agent-otr' },
    });
    assert.throws(
      () =>
        callerOtrLm.grantLease({
          vault: 'ops',
          sessionId: 'clean-recipient-session',
          scope: 'read',
          ttlMs: 60_000,
          actor: 'human',
        }),
      (err) => err.code === 'OFF_THE_RECORD_ACTIVE'
    );

    const opsWalPath = path.join(dataDir, 'vaults', 'ops.db-wal');
    const walBefore = fs.existsSync(opsWalPath) ? fs.statSync(opsWalPath).size : 0;
    const hitBefore = stack.store.getSlip('ops', seedSlip.slip.id, { actor: 'human', sessionId: 'agent-otr' }).slip.hitCount;
    stack.store.recallSlips('Deployment checklist', { vault: 'ops', ctx: { actor: 'human', sessionId: 'agent-otr' } });
    const hitAfter = stack.store.getSlip('ops', seedSlip.slip.id, { actor: 'human', sessionId: 'agent-otr' }).slip.hitCount;
    const walAfter = fs.existsSync(opsWalPath) ? fs.statSync(opsWalPath).size : 0;

    assert.equal(hitAfter, hitBefore, 'Off-the-record reads must never mutate hit_count');
    assert.equal(walAfter, walBefore, 'Off-the-record reads must produce 0 WAL writes');
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Anti-Self-Lobotomy routes locked edits to proposals, enforces CAS race winner/409, and supports non-destructive undo', async () => {
  const tmp = makeTempDir('slipdex-cas-');
  const dataDir = path.join(tmp, 'data');
  const stack = createStack(dataDir);

  try {
    const locked = stack.store.rememberSlip(
      {
        kind: 'preference',
        domain: 'security',
        text: 'Never commit secrets or unredacted environment variables into Git history.',
        humanVerified: true,
        pinned: true,
      },
      { actor: 'human', sessionId: 'human-1', harness: 'web-ui' }
    );
    assert.equal(locked.slip.humanVerified, true);
    assert.equal(locked.slip.headRev, 1);

    const p1 = stack.store.editSlip(
      'engineering',
      locked.slip.id,
      { ifRev: 1, text: 'Always block secrets with pre-commit hooks and SHA-256 redaction.' },
      { actor: 'agent', sessionId: 'agent-1', harness: 'codex' }
    );
    const p2 = stack.store.editSlip(
      'engineering',
      locked.slip.id,
      { ifRev: 1, text: 'Block secrets using pre-commit hooks plus CI secret scanning.' },
      { actor: 'agent', sessionId: 'agent-2', harness: 'claude-code' }
    );
    const pArch = stack.store.archiveSlip(
      'engineering',
      locked.slip.id,
      { ifRev: 1 },
      { actor: 'agent', sessionId: 'agent-3', harness: 'opencode' }
    );

    assert.equal(p1.action, 'proposed');
    assert.equal(p2.action, 'proposed');
    assert.equal(pArch.action, 'proposed');
    assert.equal(stack.store.getSlip('engineering', locked.slip.id).slip.headRev, 1);

    assert.throws(
      () => stack.store.decideProposal('engineering', p1.proposal.proposalId, { outcome: 'accepted' }, { actor: 'agent' }),
      (err) => err.code === 'HUMAN_APPROVAL_REQUIRED' && err.status === 403
    );

    const barrierBuf = new SharedArrayBuffer(8);
    const barrier = new Int32Array(barrierBuf);
    const storeModUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'store.mjs')).href;
    const workerCode = `
      import { parentPort, workerData } from 'node:worker_threads';
      const { createSlipdexStore } = await import(workerData.storeModUrl);
      const sync = new Int32Array(workerData.barrierBuf);
      const s = createSlipdexStore({ dataDir: workerData.dataDir });
      try {
        const arrived = Atomics.add(sync, 0, 1) + 1;
        if (arrived === 2) {
          Atomics.store(sync, 1, 1);
          Atomics.notify(sync, 1, 2);
        } else {
          Atomics.wait(sync, 1, 0, 5000);
        }
        const res = s.decideProposal('engineering', workerData.proposalId, { outcome: 'accepted' }, {
          actor: 'human',
          sessionId: workerData.sessionId,
          harness: 'web-ui',
        });
        parentPort.postMessage({ ok: true, appliedRev: res.appliedRev });
      } catch (err) {
        parentPort.postMessage({ ok: false, code: err.code, status: err.status });
      } finally {
        s.close();
      }
    `;
    const runDecideWorker = (proposalId, sessionId) =>
      new Promise((resolve, reject) => {
        const w = new Worker(workerCode, {
          eval: true,
          workerData: { storeModUrl, dataDir, proposalId, sessionId, barrierBuf },
        });
        w.once('message', resolve);
        w.once('error', reject);
      });

    const raceOutcomes = await Promise.all([
      runDecideWorker(p1.proposal.proposalId, 'human-w1'),
      runDecideWorker(p2.proposal.proposalId, 'human-w2'),
    ]);
    const winners = raceOutcomes.filter((r) => r.ok);
    const losers = raceOutcomes.filter((r) => !r.ok);
    assert.equal(winners.length, 1, 'Exactly one concurrent worker must win proposal approval');
    assert.equal(winners[0].appliedRev, 2);
    assert.equal(losers.length, 1, 'Concurrent stale proposal worker must be rejected');
    assert.equal(losers[0].code, 'STALE_PROPOSAL_CONFLICT');
    assert.equal(losers[0].status, 409);

    const restored = stack.store.undoSlip(
      'engineering',
      locked.slip.id,
      { toRev: 1, ifRev: 2 },
      { actor: 'human', sessionId: 'human-1', harness: 'web-ui' }
    );
    assert.equal(restored.action, 'restored');
    assert.equal(restored.slip.headRev, 3);
    assert.equal(restored.slip.text, 'Never commit secrets or unredacted environment variables into Git history.');

    const full = stack.store.getSlip('engineering', locked.slip.id);
    assert.equal(full.revisions.length, 3);
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Legacy brain.db v1.1 lossless migration reconciles 100%, repairs tags, builds supersedes edges, and leaves source untouched', () => {
  const tmp = makeTempDir('slipdex-migrate-');
  const legacyDir = path.join(tmp, 'legacy');
  const targetDir = path.join(tmp, 'migrated');
  fs.mkdirSync(path.join(legacyDir, 'handoffs'), { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, 'handoffs', 'global.json'),
    JSON.stringify({ project: 'global', goal: 'Legacy handoff', done: [], next: [], files: [], blockers: [] }),
    'utf8'
  );

  const legacyDbPath = path.join(legacyDir, 'brain.db');
  const ldb = new DatabaseSync(legacyDbPath);
  const now = Date.now();
  try {
    ldb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content_hash TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        domain TEXT NOT NULL DEFAULT 'general',
        project TEXT NOT NULL DEFAULT 'global',
        text TEXT NOT NULL,
        fix TEXT NOT NULL DEFAULT '',
        rationale TEXT NOT NULL DEFAULT '',
        alternatives TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '[]',
        files TEXT NOT NULL DEFAULT '[]',
        text_ascii TEXT NOT NULL DEFAULT '',
        fix_ascii TEXT NOT NULL DEFAULT '',
        confidence REAL NOT NULL DEFAULT 0.9,
        pinned INTEGER NOT NULL DEFAULT 0,
        immutable INTEGER NOT NULL DEFAULT 0,
        repeat_count INTEGER NOT NULL DEFAULT 1,
        superseded_by INTEGER DEFAULT NULL,
        hit_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_accessed_at INTEGER NOT NULL
      );
    `);
    const ins = ldb.prepare(
      `INSERT INTO memories(id, content_hash, kind, domain, project, text, fix, tags, immutable, repeat_count, superseded_by, hit_count, created_at, updated_at, last_accessed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    ins.run(73, 'h73', 'decision', 'backend', 'C:\\token-pulse', 'Old polling interval config', '', '["polling"]', 0, 1, 74, 2, now - 4000, now - 3000, now - 2000);
    ins.run(74, 'h74', 'decision', 'backend', 'C:\\token-pulse', 'New SSE streaming listener config', '', '["sse"]', 1, 1, null, 7, now - 2000, now - 1000, now);
    ins.run(85, 'h85', 'gotcha', 'frontend', 'global', 'Old blur transition frame drop', 'Use transform', '["css"]', 0, 1, 87, 1, now - 4000, now - 3000, now - 2000);
    ins.run(87, 'h87', 'gotcha', 'frontend', 'global', 'Use compositor-only transform and opacity animations', 'Avoid layout thrashing', '["threejs glsl showcase webaudio"]', 1, 2, null, 4, now - 2000, now - 1000, now);
    ins.run(90, 'h90', 'fact', 'finance', 'global', 'Midas BIST hisse stop-loss rules in TRADING_MEMORY', '', '["midas","bist"]', 0, 1, null, 2, now, now, now);
    ins.run(91, 'h91', 'fact', 'ops', 'global', 'browser_hub vault slot github-main cookieCount active', '', '["browser"]', 0, 1, null, 1, now, now, now);
  } finally {
    ldb.close();
  }

  let migratedStore = null;
  try {
    const srcHashBefore = crypto.createHash('sha256').update(fs.readFileSync(legacyDbPath)).digest('hex');

    const dry = migrateLegacyBrainDb({ sourceDbPath: legacyDbPath, dataDir: targetDir, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.sourceCounts.total, 6);
    assert.equal(fs.existsSync(targetDir), false);

    const preExistingStore = createSlipdexStore({ dataDir: targetDir });
    preExistingStore.ensureVault('trading', { mode: 'read-write', encryptionTier: 'open' });
    preExistingStore.close();

    const report = migrateLegacyBrainDb({
      sourceDbPath: legacyDbPath,
      sourceHandoffsDir: path.join(legacyDir, 'handoffs'),
      dataDir: targetDir,
      dryRun: false,
    });
    const srcHashAfter = crypto.createHash('sha256').update(fs.readFileSync(legacyDbPath)).digest('hex');

    assert.equal(srcHashAfter, srcHashBefore, 'Source brain.db must never be modified');
    assert.equal(report.reconciled, true);
    assert.equal(report.migratedCounts.total, 6);
    assert.equal(report.migratedCounts.active, 4);
    assert.equal(report.migratedCounts.superseded, 2);
    assert.equal(report.migratedCounts.edges, 2);
    assert.equal(report.handoffsMigrated, 1);
    assert.equal(report.vaultBreakdown['project:token-pulse'].total, 2);
    assert.equal(report.vaultBreakdown.engineering.total, 2);
    assert.equal(report.vaultBreakdown.trading.total, 1);
    assert.equal(report.vaultBreakdown.ops.total, 1);
    assert.equal(report.verification.allIntegrityOk, true);
    assert.equal(report.verification.foreignKeyErrors, 0);
    assert.equal(report.verification.allFtsRankOk, true);

    migratedStore = createSlipdexStore({ dataDir: targetDir });
    const migratedVaults = migratedStore.listVaults({ sessionContext: { actor: 'human' } });
    const tradingMeta = migratedVaults.find((v) => v.name === 'trading');
    assert.equal(tradingMeta.mode, 'on-demand', 'Pre-existing trading vault must be upgraded to on-demand');
    assert.equal(tradingMeta.encryptionTier, 'gated', 'Pre-existing trading vault must be upgraded to gated');
    const slip87 = migratedStore.getSlip('engineering', 87);
    assert.deepEqual(slip87.slip.tags, ['threejs', 'glsl', 'showcase', 'webaudio']);
    assert.equal(slip87.slip.legacyLocked, true);
    assert.equal(slip87.slip.humanVerified, false);
    assert.equal(slip87.edges.some((e) => e.edgeKind === 'supersedes' && e.fromId === 87 && e.toId === 85), true);
    migratedStore.close();
    migratedStore = null;

    // Local supersede and local undo on migrated slips must survive an unchanged migration retry without conflict or pointer clobbering
    const postMigStore = createSlipdexStore({ dataDir: targetDir });
    postMigStore.supersedeSlip(
      'project:token-pulse',
      74,
      { title: 'Local v3 SSE config', text: 'Updated local SSE streaming listener config v3' },
      { actor: 'human', sessionId: 'h-mig', harness: 'web-ui' }
    );
    postMigStore.undoSlip(
      'engineering',
      85,
      { toRev: 1, ifRev: 1 },
      { actor: 'human', sessionId: 'h-mig', harness: 'web-ui' }
    );
    postMigStore.editSlip(
      'engineering',
      85,
      { ifRev: 2, state: 'active', text: 'Restored active blur transition note locally' },
      { actor: 'human', sessionId: 'h-mig', harness: 'web-ui' }
    );
    postMigStore.close();

    const retryAfterLocalEdits = migrateLegacyBrainDb({
      sourceDbPath: legacyDbPath,
      sourceHandoffsDir: path.join(legacyDir, 'handoffs'),
      dataDir: targetDir,
      dryRun: false,
    });
    assert.equal(retryAfterLocalEdits.reconciled, true);
    const checkAfterLocal = createSlipdexStore({ dataDir: targetDir });
    assert.equal(checkAfterLocal.getSlip('engineering', 85).slip.state, 'active', 'Local active edit on #85 must survive retry');
    assert.equal(checkAfterLocal.getSlip('engineering', 85).slip.supersededBy, null, 'Local cleared supersededBy must not be clobbered');
    assert.ok(checkAfterLocal.getSlip('project:token-pulse', 74).slip.supersededBy != null, 'Local supersede on #74 must survive retry');
    checkAfterLocal.close();

    // Caller in OTR must fail before creating any migration backup or directory
    const otrCallerDir = path.join(tmp, 'otr-caller-mig');
    const otrLm = createLeaseManager({ dataDir: otrCallerDir });
    otrLm.startOffTheRecordSession({ sessionId: 'caller-in-otr', ttlMs: 60_000 });
    const backupsDir = path.join(otrCallerDir, 'backups');
    assert.throws(
      () =>
        migrateLegacyBrainDb({
          sourceDbPath: legacyDbPath,
          dataDir: otrCallerDir,
          sessionId: 'different-explicit-target',
          env: { ...process.env, SLIPDEX_SESSION_ID: 'caller-in-otr' },
          dryRun: false,
        }),
      (err) => err.code === 'OFF_THE_RECORD_ACTIVE'
    );
    assert.equal(fs.existsSync(backupsDir), false, 'OTR caller migration must fail before creating backup snapshot');

    // Conflicting legacy DB reusing id 87 with different content must fail pre-commit with MIGRATION_ID_CONFLICT
    const conflictLegacyDb = path.join(tmp, 'conflict-brain.db');
    const cdb = new DatabaseSync(conflictLegacyDb);
    try {
      cdb.exec(`
        CREATE TABLE memories (
          id INTEGER PRIMARY KEY,
          kind TEXT NOT NULL,
          domain TEXT NOT NULL,
          project TEXT NOT NULL,
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      cdb.prepare('INSERT INTO memories(id, kind, domain, project, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        87,
        'fact',
        'frontend',
        'global',
        'Conflicting legacy content at id 87',
        now,
        now
      );
    } finally {
      cdb.close();
    }
    assert.throws(
      () => migrateLegacyBrainDb({ sourceDbPath: conflictLegacyDb, dataDir: targetDir, dryRun: false }),
      (err) => err.code === 'MIGRATION_ID_CONFLICT' && err.status === 409
    );
  } finally {
    if (migratedStore) migratedStore.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('All 8 cross-harness adapters export and re-import cleanly with Obsidian JSON Canvas 1.0 and guardrails', () => {
  const tmp = makeTempDir('slipdex-interop-');
  const srcStack = createStack(path.join(tmp, 'src-data'));

  try {
    const a = srcStack.store.rememberSlip(
      {
        kind: 'gotcha',
        domain: 'backend',
        title: 'Index all foreign keys',
        text: 'PostgreSQL never auto-indexes foreign key columns on child tables.',
        fix: 'Declare an explicit index on every FK column.',
        tags: ['postgres', 'drizzle'],
        files: ['src/schema.ts'],
        pinned: true,
      },
      { actor: 'human', sessionId: 'h1', harness: 'web-ui' }
    );
    const b = srcStack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'security',
        title: 'Use RFC 9457 error payloads',
        text: 'Return application/problem+json with trace_id on all API failures.',
        rationale: 'Uniform machine-readable error parsing across CLI and UI.',
        tags: ['http', 'rfc9457'],
      },
      { actor: 'human', sessionId: 'h1', harness: 'web-ui' }
    );
    srcStack.store.linkSlips('engineering', {
      fromId: b.slip.id,
      toId: a.slip.id,
      edgeKind: 'relates_to',
      label: 'api-db',
    });

    assert.throws(
      () =>
        exportExternal({
          store: srcStack.store,
          profileStore: srcStack.profileStore,
          targetPath: path.join(tmp, 'GEMINI.md'),
          format: 'antigravity',
        }),
      (err) => err.code === 'GEMINI_MD_PROTECTED'
    );

    const adapters = [
      'native-jsonl',
      'obsidian',
      'opencode',
      'antigravity',
      'claude-memory',
      'codex',
      'cursor',
      'mcp-memory',
    ];

    for (const format of adapters) {
      const exportTarget = path.join(tmp, `exp-${format}`);
      const exp = exportExternal({
        store: srcStack.store,
        profileStore: srcStack.profileStore,
        targetPath: exportTarget,
        format,
        vault: 'engineering',
      });
      assert.equal(exp.exportedCount, 2, `${format} should export 2 slips`);
      assert.ok(exp.filesWritten.length >= 1, `${format} should write at least 1 file`);

      if (format === 'obsidian') {
        assert.ok(exp.canvasPath && fs.existsSync(exp.canvasPath), 'Obsidian export must write memory-graph.canvas');
        const canvas = JSON.parse(fs.readFileSync(exp.canvasPath, 'utf8'));
        assert.ok(Array.isArray(canvas.nodes) && canvas.nodes.length >= 2);
        assert.ok(Array.isArray(canvas.edges) && canvas.edges.length >= 1);
      }

      if (format === 'antigravity') {
        for (const written of exp.filesWritten) {
          assert.ok(fs.statSync(written).size <= 22528, 'Antigravity rule export must stay <= 22 KB');
        }
      }

      if (format === 'claude-memory') {
        const memMd = path.join(exportTarget, 'MEMORY.md');
        const raw = fs.readFileSync(memMd, 'utf8');
        assert.ok(raw.split(/\r?\n/).length <= 180, 'Claude MEMORY.md must stay <= 180 lines');
        assert.ok(Buffer.byteLength(raw, 'utf8') <= 22528, 'Claude MEMORY.md must stay <= 22 KB');
      }

      const dstStack = createStack(path.join(tmp, `imp-${format}`));
      try {
        const dryImp = importExternal({
          store: dstStack.store,
          profileStore: dstStack.profileStore,
          sourcePath: exportTarget,
          format,
          dryRun: true,
        });
        assert.equal(dryImp.dryRun, true);
        assert.equal(
          fs.existsSync(path.join(tmp, `imp-${format}`, 'catalog.db')),
          false,
          `${format} dryRun must never create catalog.db on an empty dataDir`
        );
        assert.equal(dstStack.store.listSlips({ vault: 'engineering' }).items.length, 0);

        const realImp = importExternal({
          store: dstStack.store,
          profileStore: dstStack.profileStore,
          sourcePath: exportTarget,
          format,
          dryRun: false,
        });
        assert.ok(realImp.imported >= 1, `${format} round-trip import must import >= 1 slip`);
      } finally {
        dstStack.close();
      }
    }

    const cursorPruneDir = path.join(tmp, 'exp-cursor');
    const customUserMdc = path.join(cursorPruneDir, '.cursor', 'rules', 'custom-team-rule.mdc');
    fs.writeFileSync(customUserMdc, '---\ndescription: "User authored rule"\n---\nKeep user rules untouched.\n', 'utf8');

    const retired = srcStack.store.rememberSlip(
      { kind: 'fact', domain: 'ops', title: 'Retired flag 東京 猫', text: 'ARCHIVED_CANARY_RULE_9922 東京 猫' },
      { actor: 'human', sessionId: 'h1', harness: 'web-ui' }
    );
    srcStack.store.archiveSlip('engineering', retired.slip.id, { ifRev: 1 }, { actor: 'human', sessionId: 'h1', harness: 'web-ui' });

    const archSearch = srcStack.store.listSlips({ vault: 'engineering', state: 'archived', q: '東京' });
    assert.equal(archSearch.items.length, 1, 'Non-Latin archived slip search via listSlips(q) must return matching archived slip');

    const dupeActiveAfterArchive = srcStack.store.rememberSlip(
      { kind: 'fact', domain: 'ops', title: 'Obsolete rev1 A text', text: 'OBSOLETE_REV1_TEXT_MUST_STAY_HISTORICAL_4411', humanVerified: true },
      { actor: 'human', sessionId: 'h1', harness: 'web-ui' }
    );
    srcStack.store.editSlip(
      'engineering',
      dupeActiveAfterArchive.slip.id,
      {
        ifRev: 1,
        kind: 'decision',
        domain: 'security',
        title: 'Retired flag 東京 猫',
        text: 'ARCHIVED_CANARY_RULE_9922 東京 猫',
        fix: 'Verified replacement note',
        humanVerified: true,
      },
      { actor: 'human', sessionId: 'h1', harness: 'web-ui' }
    );
    const singleCjkRecall = srcStack.store.recallSlips('猫', { vault: 'engineering', noTouch: true, includeSuperseded: true });
    assert.equal(singleCjkRecall.hits.length, 1, 'Single-character CJK recall must return only matching slip');
    const singleCharZ = srcStack.store.recallSlips('z', { vault: 'engineering', noTouch: true });
    assert.equal(
      singleCharZ.hits.every((h) =>
        foldTurkish([h.title, h.text, h.fix, h.rationale, h.alternatives, ...(h.tags || [])].join(' ')).includes('z')
      ),
      true
    );
    const singleCharQ = srcStack.store.recallSlips('q', { vault: 'engineering', noTouch: true });
    assert.equal(
      singleCharQ.hits.every((h) =>
        foldTurkish([h.title, h.text, h.fix, h.rationale, h.alternatives, ...(h.tags || [])].join(' ')).includes('q')
      ),
      true,
      'Single-character fallback must never match JSON schema keys'
    );
    const retiredDistinct2 = srcStack.store.rememberSlip(
      { kind: 'fact', domain: 'ops', title: 'Retired flag 東京 猫', text: 'ARCHIVED_CANARY_RULE_9922 東京 猫', fix: 'Second distinct archived fix' },
      { actor: 'human', sessionId: 'h1', harness: 'web-ui' }
    );
    srcStack.store.archiveSlip('engineering', retiredDistinct2.slip.id, { ifRev: 1 }, { actor: 'human', sessionId: 'h1', harness: 'web-ui' });
    const supRes = srcStack.store.supersedeSlip(
      'engineering',
      a.slip.id,
      { title: 'Index all foreign keys v2', text: 'Always add explicit indexes on PostgreSQL FK columns.' },
      { actor: 'human', sessionId: 'h1', harness: 'web-ui' }
    );

    srcStack.store.archiveSlip('engineering', b.slip.id, { ifRev: 1 }, { actor: 'human', sessionId: 'h1', harness: 'web-ui' });
    const customProfileRule = path.join(cursorPruneDir, '.cursor', 'rules', 'slipdex-shared-profile.mdc');
    fs.writeFileSync(customProfileRule, '---\ndescription: "User custom profile rule"\n---\nMust survive.\n', 'utf8');
    const reExpCursor = exportExternal({
      store: srcStack.store,
      profileStore: srcStack.profileStore,
      targetPath: cursorPruneDir,
      format: 'cursor',
      vault: 'engineering',
    });
    assert.equal(reExpCursor.exportedCount, 2);
    assert.equal(fs.existsSync(customUserMdc), true, 'User-authored Cursor .mdc file must remain untouched');
    assert.equal(fs.existsSync(customProfileRule), true, 'Unmarked user slipdex-shared-profile.mdc must remain untouched');
    const remainingMdc = fs.readdirSync(path.join(cursorPruneDir, '.cursor', 'rules')).filter((f) => f.endsWith('.mdc'));
    assert.equal(remainingMdc.length, 4, 'Withdrawn Slipdex Cursor .mdc rule must be pruned while keeping active + user rules');

    assert.throws(
      () =>
        exportExternal({
          store: srcStack.store,
          profileStore: srcStack.profileStore,
          targetPath: cursorPruneDir,
          format: 'cursor',
          vault: 'engineering',
          ctx: { actor: 'human', offTheRecord: true },
        }),
      (err) => err.code === 'OFF_THE_RECORD_ACTIVE'
    );

    const nativeArchiveDir = path.join(tmp, 'exp-native-archived');
    exportExternal({
      store: srcStack.store,
      profileStore: srcStack.profileStore,
      targetPath: nativeArchiveDir,
      format: 'native-jsonl',
      vault: 'engineering',
    });
    const archiveRestoreStack = createStack(path.join(tmp, 'imp-native-archived'));
    try {
      importExternal({
        store: archiveRestoreStack.store,
        profileStore: archiveRestoreStack.profileStore,
        sourcePath: nativeArchiveDir,
        format: 'native-jsonl',
      });
      // Repeat restore idempotency check (must NOT resurrect obsolete rev 1 text)
      const secondImp = importExternal({
        store: archiveRestoreStack.store,
        profileStore: archiveRestoreStack.profileStore,
        sourcePath: nativeArchiveDir,
        format: 'native-jsonl',
      });
      assert.equal(secondImp.imported, 0, 'Repeat native-jsonl restore must be 100% idempotent');
      const leakSearch = archiveRestoreStack.store.recallSlips('OBSOLETE_REV1_TEXT_MUST_STAY_HISTORICAL_4411', {
        vault: 'engineering',
        noTouch: true,
      });
      assert.equal(leakSearch.hits.length, 0, 'Repeat restore must never reactivate historical revision text');

      const restoredActive = archiveRestoreStack.store.listSlips({ vault: 'engineering', state: 'active' }).items;
      const restoredArchived = archiveRestoreStack.store.listSlips({ vault: 'engineering', state: 'archived' }).items;
      const restoredSuperseded = archiveRestoreStack.store.listSlips({ vault: 'engineering', state: 'superseded' }).items;
      assert.equal(restoredActive.length, 2, 'Active slips must remain active after native-jsonl restore');
      assert.equal(restoredArchived.length, 3, 'Distinct archived slips sharing canonical text must all survive restore');
      assert.equal(restoredSuperseded.length, 1, 'Superseded slips must remain superseded');
      assert.ok(restoredSuperseded[0].supersededBy != null, 'Superseded slip must retain supersededBy successor ID');
      const restoredVerified = restoredActive.find((s) => s.text.includes('ARCHIVED_CANARY_RULE_9922'));
      assert.equal(restoredVerified.humanVerified, true, 'humanVerified must survive multi-revision native-jsonl restore');
      assert.equal(restoredVerified.repeatCount, 1, 'Repeat native-jsonl restore must not inflate repeatCount');
      assert.equal(restoredVerified.origin.sourceActor, 'human', 'Original revision sourceActor must survive native-jsonl restore');
      assert.equal(restoredVerified.kind, 'decision', 'Kind evolution across revisions must survive native-jsonl restore');
      assert.equal(restoredVerified.domain, 'security', 'Domain evolution across revisions must survive native-jsonl restore');
      assert.equal(restoredVerified.headRev, 2, 'Revision history must survive native-jsonl restore on humanVerified slips');
      assert.equal(supRes.newSlip.state, 'active');

      // Re-export from Store B -> import into Store C must preserve canonical exportKey and deduplicate against Store A
      const reExportDir = path.join(tmp, 're-exp-from-b');
      exportExternal({
        store: archiveRestoreStack.store,
        profileStore: archiveRestoreStack.profileStore,
        targetPath: reExportDir,
        format: 'native-jsonl',
        vault: 'engineering',
      });
      const chainStackC = createStack(path.join(tmp, 'chain-stack-c'));
      try {
        const cFirst = importExternal({
          store: chainStackC.store,
          profileStore: chainStackC.profileStore,
          sourcePath: nativeArchiveDir,
          format: 'native-jsonl',
        });
        const cDrySecond = importExternal({
          store: chainStackC.store,
          profileStore: chainStackC.profileStore,
          sourcePath: reExportDir,
          format: 'native-jsonl',
          dryRun: true,
        });
        const cLiveSecond = importExternal({
          store: chainStackC.store,
          profileStore: chainStackC.profileStore,
          sourcePath: reExportDir,
          format: 'native-jsonl',
          dryRun: false,
        });
        assert.ok(cFirst.imported >= 4);
        assert.equal(cDrySecond.imported, 0, 'dryRun preview must match live import_ledger deduplication');
        assert.equal(cLiveSecond.imported, 0, 'Store A -> Store B -> Store C re-export must preserve exportKey');
        assert.equal(cDrySecond.deduplicated, cLiveSecond.deduplicated);

        // Fast-forward newer revision from Store A into Store B without duplicating slip rows
        const activeInA = srcStack.store.listSlips({ vault: 'engineering', state: 'active' }).items[0];
        srcStack.store.editSlip(
          'engineering',
          activeInA.id,
          { ifRev: activeInA.headRev, text: 'FAST_FORWARDED_REV_TEXT_7788' },
          { actor: 'human', sessionId: 'h1', harness: 'web-ui' }
        );
        const updatedExportDir = path.join(tmp, 'exp-native-fast-forward');
        exportExternal({
          store: srcStack.store,
          profileStore: srcStack.profileStore,
          targetPath: updatedExportDir,
          format: 'native-jsonl',
          vault: 'engineering',
        });
        const ffRes = importExternal({
          store: archiveRestoreStack.store,
          profileStore: archiveRestoreStack.profileStore,
          sourcePath: updatedExportDir,
          format: 'native-jsonl',
        });
        assert.equal(ffRes.imported, 0, 'Fast-forward import must update existing slip in place without inserting duplicates');
        const ffRecall = archiveRestoreStack.store.recallSlips('FAST_FORWARDED_REV_TEXT_7788', {
          vault: 'engineering',
          noTouch: true,
        });
        assert.equal(ffRecall.hits.length, 1, 'Fast-forwarded revision text must be indexed in FTS');

        // Divergent edit in Store B must NOT be overwritten when importing another branch; repeat import must reuse pending proposal
        const targetInB = archiveRestoreStack.store
          .listSlips({ vault: 'engineering', state: 'active' })
          .items.find((s) => s.text.includes('FAST_FORWARDED_REV_TEXT_7788'));
        archiveRestoreStack.store.editSlip(
          'engineering',
          targetInB.id,
          { ifRev: targetInB.headRev, text: 'LOCAL_DIVERGENT_BRANCH_B_9911' },
          { actor: 'human', sessionId: 'hb', harness: 'web-ui' }
        );
        srcStack.store.editSlip(
          'engineering',
          activeInA.id,
          { ifRev: activeInA.headRev + 1, text: 'REMOTE_DIVERGENT_BRANCH_A_9922' },
          { actor: 'human', sessionId: 'ha', harness: 'web-ui' }
        );
        const divExportDir = path.join(tmp, 'exp-native-divergent');
        exportExternal({
          store: srcStack.store,
          profileStore: srcStack.profileStore,
          targetPath: divExportDir,
          format: 'native-jsonl',
          vault: 'engineering',
        });
        const divImp1 = importExternal({
          store: archiveRestoreStack.store,
          profileStore: archiveRestoreStack.profileStore,
          sourcePath: divExportDir,
          format: 'native-jsonl',
        });
        const divImp2 = importExternal({
          store: archiveRestoreStack.store,
          profileStore: archiveRestoreStack.profileStore,
          sourcePath: divExportDir,
          format: 'native-jsonl',
        });
        assert.equal(divImp1.preview.some((p) => p.action === 'proposed'), true, 'Divergent branch must queue conflict proposal');
        assert.equal(divImp2.preview.some((p) => p.action === 'proposed'), true);
        const afterDiv = archiveRestoreStack.store.getSlip('engineering', targetInB.id);
        assert.equal(afterDiv.slip.text, 'LOCAL_DIVERGENT_BRANCH_B_9911', 'Local divergent head must not be overwritten');
        const pendingProps = afterDiv.proposals.filter((p) => p.status === 'pending');
        assert.equal(
          pendingProps.length,
          1,
          'Repeating divergent import must reuse pending proposal without duplicates'
        );

        // Accepting the divergent proposal must resolve it so re-importing the same snapshot becomes an idempotent dedup-hit
        archiveRestoreStack.store.decideProposal(
          'engineering',
          pendingProps[0].proposalId,
          { outcome: 'accepted' },
          { actor: 'human', sessionId: 'hb', harness: 'web-ui' }
        );
        const divImpAfterAccept = importExternal({
          store: archiveRestoreStack.store,
          profileStore: archiveRestoreStack.profileStore,
          sourcePath: divExportDir,
          format: 'native-jsonl',
        });
        assert.equal(
          divImpAfterAccept.preview.some((p) => p.action === 'proposed'),
          false,
          'Re-importing an already accepted divergent branch must not queue another proposal'
        );
        assert.equal(
          archiveRestoreStack.store.getSlip('engineering', targetInB.id).proposals.filter((p) => p.status === 'pending').length,
          0
        );

        // Descendant fast-forward after accepting a conflict must also deduplicate cleanly on replay
        srcStack.store.editSlip(
          'engineering',
          activeInA.id,
          { ifRev: activeInA.headRev + 2, text: 'DESCENDANT_AFTER_ACCEPTED_CONFLICT_9933' },
          { actor: 'human', sessionId: 'ha', harness: 'web-ui' }
        );
        const descExportDir = path.join(tmp, 'exp-native-descendant');
        exportExternal({
          store: srcStack.store,
          profileStore: srcStack.profileStore,
          targetPath: descExportDir,
          format: 'native-jsonl',
          vault: 'engineering',
        });
        const descFf1 = importExternal({
          store: archiveRestoreStack.store,
          profileStore: archiveRestoreStack.profileStore,
          sourcePath: descExportDir,
          format: 'native-jsonl',
        });
        const descFf2 = importExternal({
          store: archiveRestoreStack.store,
          profileStore: archiveRestoreStack.profileStore,
          sourcePath: descExportDir,
          format: 'native-jsonl',
        });
        assert.equal(descFf1.preview.some((p) => p.action === 'proposed'), false, 'Descendant of accepted branch must fast-forward');
        assert.equal(descFf2.preview.some((p) => p.action === 'proposed'), false, 'Replaying fast-forwarded descendant must deduplicate');
        assert.equal(
          archiveRestoreStack.store.getSlip('engineering', targetInB.id).slip.text,
          'DESCENDANT_AFTER_ACCEPTED_CONFLICT_9933'
        );

        // Two tag-isolated agent imports sharing canonical exportKey must both survive full-vault backup & restore
        const isoStack1 = createStack(path.join(tmp, 'iso-stack-1'));
        const isoStack2 = createStack(path.join(tmp, 'iso-stack-2'));
        try {
          isoStack1.store.ensureVault('ops', { mode: 'on-demand', encryptionTier: 'gated' }, { actor: 'human' });
          isoStack1.leaseManager.grantLease({
            vault: 'ops',
            sessionId: 'ag-alpha',
            scope: 'read-write',
            allowedTags: ['alpha'],
            ttlMs: 60_000,
            actor: 'human',
          });
          isoStack1.leaseManager.grantLease({
            vault: 'ops',
            sessionId: 'ag-beta',
            scope: 'read-write',
            allowedTags: ['beta'],
            ttlMs: 60_000,
            actor: 'human',
          });
          const sharedKey = 'orig_shared_key_#scope:0123456789abcdef';
          isoStack1.store.restoreNativeSlip(
            { vault: 'ops', text: 'Alpha isolated copy', tags: ['alpha'], importKey: sharedKey },
            { actor: 'agent', sessionId: 'ag-alpha', harness: 'codex' }
          );
          isoStack1.store.restoreNativeSlip(
            { vault: 'ops', text: 'Beta isolated copy', tags: ['beta'], importKey: sharedKey },
            { actor: 'agent', sessionId: 'ag-beta', harness: 'codex' }
          );
          const dryBetaRepeat = isoStack1.store.previewNativeRestore(
            { vault: 'ops', text: 'Beta isolated copy', tags: ['beta'], importKey: sharedKey },
            { actor: 'agent', sessionId: 'ag-beta', harness: 'codex' }
          );
          assert.equal(dryBetaRepeat.action, 'dedup-hit', 'Scoped previewNativeRestore must find tag-scoped ledger row');

          const opsBackupDir = path.join(tmp, 'ops-full-backup');
          exportExternal({
            store: isoStack1.store,
            profileStore: isoStack1.profileStore,
            targetPath: opsBackupDir,
            format: 'native-jsonl',
            vault: 'ops',
            ctx: { actor: 'human' },
          });
          importExternal({
            store: isoStack2.store,
            profileStore: isoStack2.profileStore,
            sourcePath: opsBackupDir,
            format: 'native-jsonl',
            vault: 'ops',
            ctx: { actor: 'human' },
          });
          const restoredOpsItems = isoStack2.store.listSlips({ vault: 'ops', ctx: { actor: 'human' } }).items;
          assert.equal(restoredOpsItems.length, 2, 'Full-vault backup must preserve both tag-isolated rows');

          // Agent under lease alpha importing into the human-restored isoStack2 must match ('', S, K) without duplicating
          isoStack2.leaseManager.grantLease({
            vault: 'ops',
            sessionId: 'ag-alpha-restored',
            scope: 'read-write',
            allowedTags: ['alpha'],
            ttlMs: 60_000,
            actor: 'human',
          });
          const alphaOnlyBackup = path.join(tmp, 'ops-alpha-backup');
          exportExternal({
            store: isoStack1.store,
            profileStore: isoStack1.profileStore,
            targetPath: alphaOnlyBackup,
            format: 'native-jsonl',
            vault: 'ops',
            ctx: { actor: 'agent', sessionId: 'ag-alpha' },
          });
          const alphaOnRestored = importExternal({
            store: isoStack2.store,
            profileStore: isoStack2.profileStore,
            sourcePath: alphaOnlyBackup,
            format: 'native-jsonl',
            vault: 'ops',
            ctx: { actor: 'agent', sessionId: 'ag-alpha-restored' },
          });
          assert.equal(alphaOnRestored.imported, 0, 'Scoped agent importing into human-restored store must match portable scope');
          const alphaReimport = importExternal({
            store: isoStack1.store,
            profileStore: isoStack1.profileStore,
            sourcePath: alphaOnlyBackup,
            format: 'native-jsonl',
            vault: 'ops',
            ctx: { actor: 'agent', sessionId: 'ag-alpha' },
          });
          assert.equal(alphaReimport.imported, 0, 'Scoped agent re-importing its own exported slip must deduplicate');
        } finally {
          isoStack1.close();
          isoStack2.close();
        }
      } finally {
        chainStackC.close();
      }
    } finally {
      archiveRestoreStack.close();
    }
  } finally {
    srcStack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Session timeline, turn distill, Turn #2 Fork Capsule, MCP NDJSON + Content-Length, and setupMcpClient work end-to-end', async () => {
  const tmp = makeTempDir('slipdex-sessions-mcp-');
  const stack = createStack(path.join(tmp, 'data'));
  const sessionsDir = path.join(tmp, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const syntheticLeak = ['sk', 'ant', 'SyntheticSessionLeakToken00998877665544'].join('-');
  const sessionId = '11111111-2222-3333-4444-555555555555';
  const sessionFile = path.join(sessionsDir, `${sessionId}.jsonl`);
  const turns = [
    { role: 'user', timestamp: '2026-11-28T10:00:00Z', content: 'Investigate SQLite WAL locking behavior in src/driver.mjs', filesTouched: ['src/driver.mjs'] },
    { role: 'assistant', timestamp: '2026-11-28T10:01:00Z', content: `Avoid wal_checkpoint TRUNCATE on 3.50.4 and never log ${syntheticLeak}`, filesTouched: ['src/driver.mjs'] },
    { role: 'user', timestamp: '2026-11-28T10:02:00Z', content: 'Now add unit tests for migration.' },
    { role: 'assistant', timestamp: '2026-11-28T10:03:00Z', content: 'TURN_FOUR_MARKER_MUST_NOT_APPEAR_IN_TURN_TWO_FORK' },
  ];
  fs.writeFileSync(sessionFile, turns.map((t) => JSON.stringify(t)).join('\n') + '\n', 'utf8');

  try {
    const found = discoverSessions({ customDirs: [sessionsDir], store: stack.store, includeHostDirs: false });
    assert.equal(found.some((s) => s.sessionId === sessionId), true);
    assert.equal('filePath' in found[0], false, 'discoverSessions must omit raw host filePath');

    const realTmp = fs.realpathSync(tmp);
    const strayLogLocation = path.resolve(realTmp, 'unregistered-transcript.jsonl');
    assert.ok(strayLogLocation.startsWith(realTmp + path.sep));
    fs.writeFileSync(strayLogLocation, JSON.stringify({ role: 'user', content: 'Outside allowed roots' }) + '\n', 'utf8');
    assert.throws(
      () => readSessionTimeline(strayLogLocation, { customDirs: [sessionsDir], store: stack.store, includeHostDirs: false }),
      (err) => err.code === 'SESSION_NOT_FOUND'
    );

    stack.store.ensureVault('ops', { mode: 'on-demand', encryptionTier: 'gated' });
    stack.store.rememberSlip(
      { vault: 'ops', text: 'Gated ops secret LEASE_BORROW_CANARY_8811' },
      { actor: 'human', sessionId: 'h-ops', harness: 'web-ui' }
    );
    stack.leaseManager.grantLease({ vault: 'ops', sessionId, scope: 'read', ttlMs: 60_000, actor: 'human' });
    const unleasedFork = await compileForkCapsule({
      store: stack.store,
      sessionRef: sessionFile,
      upToTurn: 2,
      branchGoal: 'LEASE_BORROW_CANARY_8811',
      vault: 'ops',
      customDirs: [sessionsDir],
      includeHostDirs: false,
      ctx: { actor: 'agent', sessionId: 'other-mcp-caller', harness: 'mcp' },
    });
    assert.equal(unleasedFork.markdown.includes('Gated ops secret LEASE_BORROW_CANARY_8811'), false);

    const timeline = readSessionTimeline(sessionFile, { customDirs: [sessionsDir], store: stack.store });
    assert.equal(timeline.turnCount, 4);
    assert.equal(timeline.turns[1].textPreview.includes(syntheticLeak), false, 'Session preview must redact secrets');

    const distilled = distillTurnToSlip({
      store: stack.store,
      sessionRef: sessionFile,
      turnIndex: 2,
      vault: 'engineering',
      kind: 'gotcha',
      domain: 'sqlite',
      customTitle: 'Avoid WAL truncate checkpoint on SQLite 3.50.4',
      customText: 'Use VACUUM INTO instead of wal_checkpoint TRUNCATE on SQLite 3.50.4.',
      fix: 'Snapshot read-only via VACUUM INTO.',
      tags: ['sqlite', 'wal'],
      customDirs: [sessionsDir],
    });
    assert.equal(distilled.slip.origin.sourceTurn, '2');

    const timelineLinked = readSessionTimeline(sessionFile, { customDirs: [sessionsDir], store: stack.store });
    assert.equal(timelineLinked.turns[1].linkedSlips.length, 1);
    assert.equal(timelineLinked.turns[1].linkedSlips[0].id, distilled.slip.id);

    const forkOut = path.join(tmp, 'capsules', 'turn2-fork.md');
    const capsule = await compileForkCapsule({
      store: stack.store,
      sessionRef: sessionFile,
      upToTurn: 2,
      branchGoal: 'Switch driver to VACUUM INTO backups',
      vault: 'engineering',
      budget: 800,
      outPath: forkOut,
      customDirs: [sessionsDir],
    });
    assert.equal(capsule.upToTurn, 2);
    assert.ok(fs.existsSync(forkOut));
    assert.equal(capsule.markdown.includes('TURN_FOUR_MARKER_MUST_NOT_APPEAR_IN_TURN_TWO_FORK'), false);
    assert.equal(capsule.markdown.includes(syntheticLeak), false);
    assert.ok(capsule.markdown.includes('## Ready-to-Paste Starter Prompt'));

    const ndjsonReplies = await runMcpRequests(
      stack,
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'slipdex_recall', arguments: { query: 'VACUUM INTO' } } },
      ],
      { framed: false, customSessionDirs: [sessionsDir] }
    );
    assert.equal(ndjsonReplies.length, 3);
    assert.equal(ndjsonReplies[1].result.tools.length, 6);
    assert.ok(ndjsonReplies[2].result.content[0].text.includes('VACUUM INTO'));

    const framedReplies = await runMcpRequests(
      stack,
      [
        { jsonrpc: '2.0', id: 10, method: 'ping', params: {} },
        {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'slipdex_session_fork', arguments: { sessionRef: sessionFile, upToTurn: 2, branchGoal: 'Check MCP fork' } },
        },
      ],
      { framed: true, customSessionDirs: [sessionsDir] }
    );
    assert.equal(framedReplies.length, 2);
    assert.deepEqual(framedReplies[0].result, {});
    assert.ok(framedReplies[1].result.content[0].text.includes('Check MCP fork'));

    const cfgPath = path.join(tmp, 'cursor-mcp.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ mcpServers: { existing: { command: 'echo', args: [] } } }), 'utf8');
    const setupRes = setupMcpClient({ client: 'cursor', configPathOverride: cfgPath, dryRun: false });
    assert.ok(setupRes.backupPath && fs.existsSync(setupRes.backupPath));
    const mergedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.ok(mergedCfg.mcpServers.slipdex);
    assert.ok(mergedCfg.mcpServers.existing);
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('127.0.0.1 Studio server enforces Host, Origin, single-use code exchange, TRACE 405, malformed JSON 400, zero-write GET, and static export', async () => {
  const tmp = makeTempDir('slipdex-server-');
  const seeded = seedDemoWorkspace(path.join(tmp, 'demo-data'));
  const stack = createStack(seeded.dataDir);
  let studio = null;

  try {
    studio = await startStudioServer({
      store: stack.store,
      profileStore: stack.profileStore,
      sealedStore: stack.sealedStore,
      leaseManager: stack.leaseManager,
      port: 0,
      demo: true,
      customSessionDirs: [seeded.sessionsDir],
    });
    assert.equal(studio.host, '127.0.0.1');
    assert.ok(studio.port > 0);
    assert.equal(studio.launchUrl, `http://127.0.0.1:${studio.port}/launch/${studio.bootstrapCode}`);
    assert.equal(studio.runtimePath, null, 'Non-singleton Studio run must not write studio-runtime.json');
    assert.equal(fs.existsSync(path.join(seeded.dataDir, 'studio-runtime.json')), false);

    const validHost = `127.0.0.1:${studio.port}`;
    const validOrigin = `http://127.0.0.1:${studio.port}`;

    const health = await rawHttpRequest({ port: studio.port, method: 'GET', path: '/api/v1/health', headers: { host: validHost } });
    assert.equal(health.status, 200);
    assert.equal(health.headers['x-frame-options'], 'DENY');
    assert.equal(health.headers['x-content-type-options'], 'nosniff');
    assert.equal(health.headers['cache-control'], 'no-store');
    assert.ok(String(health.headers['content-security-policy'] || '').includes("script-src 'self'"));

    const traceRes = await rawHttpRequest({ port: studio.port, method: 'TRACE', path: '/api/v1/health', headers: { host: validHost } });
    assert.equal(traceRes.status, 405);
    assert.match(String(traceRes.headers['content-type'] || ''), /application\/problem\+json/);

    const badHost = await rawHttpRequest({
      port: studio.port,
      method: 'GET',
      path: '/api/v1/health',
      headers: { host: `evil.localhost:${studio.port}` },
    });
    assert.equal(badHost.status, 403);
    assert.match(String(badHost.headers['content-type'] || ''), /application\/problem\+json/);

    const badOrigin = await rawHttpRequest({
      port: studio.port,
      method: 'POST',
      path: '/api/v1/session/exchange',
      headers: {
        host: validHost,
        origin: 'http://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ code: studio.bootstrapCode }),
    });
    assert.equal(badOrigin.status, 403);

    const missingOrigin = await rawHttpRequest({
      port: studio.port,
      method: 'POST',
      path: '/api/v1/session/exchange',
      headers: { host: validHost, 'content-type': 'application/json' },
      body: JSON.stringify({ code: studio.bootstrapCode }),
    });
    assert.equal(missingOrigin.status, 403);

    const exchange1 = await rawHttpRequest({
      port: studio.port,
      method: 'POST',
      path: '/api/v1/session/exchange',
      headers: { host: validHost, origin: validOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ code: studio.bootstrapCode }),
    });
    assert.equal(exchange1.status, 200);
    const { token } = JSON.parse(exchange1.text);
    assert.ok(typeof token === 'string' && token.length >= 32);

    const cookie = exchange1.headers['set-cookie'][0];
    assert.match(cookie, /; HttpOnly(?:;|$)/);
    assert.match(cookie, /; SameSite=Strict(?:;|$)/);
    assert.match(cookie, /; Path=\/(?:;|$)/);
    assert.match(cookie, /; Max-Age=43200(?:;|$)/);
    // Plain loopback HTTP must not depend on browser-specific Secure-cookie exceptions.
    assert.doesNotMatch(cookie, /; Secure(?:;|$)/);
    const cookieBootstrap = await rawHttpRequest({
      port: studio.port,
      method: 'GET',
      path: '/api/v1/bootstrap',
      headers: { host: validHost, cookie: cookie.split(';')[0] },
    });
    assert.equal(cookieBootstrap.status, 200, 'A revisit must authenticate using only the session cookie');
    assert.ok(JSON.parse(cookieBootstrap.text).vaults.length > 0);

    const exchangeReplay = await rawHttpRequest({
      port: studio.port,
      method: 'POST',
      path: '/api/v1/session/exchange',
      headers: { host: validHost, origin: validOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ code: studio.bootstrapCode }),
    });
    assert.equal(exchangeReplay.status, 401);

    const unauthBootstrap = await rawHttpRequest({
      port: studio.port,
      method: 'GET',
      path: '/api/v1/bootstrap',
      headers: { host: validHost },
    });
    assert.equal(unauthBootstrap.status, 401);

    const engWal = path.join(seeded.dataDir, 'vaults', 'engineering.db-wal');
    const walBefore = fs.existsSync(engWal) ? fs.statSync(engWal).size : 0;
    const authBootstrap = await rawHttpRequest({
      port: studio.port,
      method: 'GET',
      path: '/api/v1/bootstrap',
      headers: { host: validHost, authorization: `Bearer ${token}` },
    });
    assert.equal(authBootstrap.status, 200);
    const walAfter = fs.existsSync(engWal) ? fs.statSync(engWal).size : 0;
    assert.equal(walAfter, walBefore, 'GET /api/v1/bootstrap must execute 0 DB writes');

    const badJson = await rawHttpRequest({
      port: studio.port,
      method: 'POST',
      path: '/api/v1/slips',
      headers: {
        host: validHost,
        origin: validOrigin,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: '{"broken":',
    });
    assert.equal(badJson.status, 400);
    assert.match(String(badJson.headers['content-type'] || ''), /application\/problem\+json/);
    assert.equal(badJson.text.includes('at '), false, 'Malformed JSON response must never expose stack traces');

    const nonDemoDir = path.join(tmp, 'real-workstation-data');
    const nonDemoStack = createStack(nonDemoDir);
    nonDemoStack.store.rememberSlip({ text: 'Private workstation engineering note' }, { actor: 'human', sessionId: 'h1', harness: 'web-ui' });
    nonDemoStack.close();
    await assert.rejects(
      () => exportStaticStudio({ outDir: path.join(tmp, 'blocked-static'), sourceDataDir: nonDemoDir }),
      (err) => err.code === 'SYNTHETIC_DEMO_ONLY'
    );

    const staticOut = path.join(tmp, 'static-studio');
    const staticRes = await exportStaticStudio({ outDir: staticOut });
    const demoDataPath = staticRes.filesWritten.find((f) => f.endsWith('demo-data.js'));
    assert.ok(staticRes.filesWritten.some((f) => f.endsWith('index.html')));
    assert.ok(demoDataPath, 'exportStaticStudio must emit demo-data.js');

    const prevWindow = globalThis.window;
    globalThis.window = {};
    try {
      await import(`${pathToFileURL(demoDataPath).href}?v=${Date.now()}`);
      const staticData = globalThis.window.__SLIPDEX_STATIC_DATA__;
      assert.ok(staticData && typeof staticData === 'object');
      assert.equal(staticData.demo, true);
      assert.equal(staticData.doctor.dataRoot, '~/.local/share/slipdex');
      assert.equal(JSON.stringify(staticData).includes(seeded.dataDir), false, 'Static export must never leak workstation paths');
      assert.equal(staticData.sessions.length, 4, 'Static demo export must include only synthetic demo sessions');
      assert.equal(
        staticData.sessions.every((s) => String(s.sessionId).includes('atlas') || String(s.sessionId).includes('ui') || String(s.sessionId).startsWith('opencode-')),
        true,
        'Static demo export must never bundle real workstation sessions'
      );
      assert.ok(Array.isArray(staticData.vaults) && staticData.vaults.length >= 2);
      assert.ok(staticData.graph && Array.isArray(staticData.graph.nodes) && staticData.graph.nodes.length >= 10);
    } finally {
      if (prevWindow === undefined) {
        delete globalThis.window;
      } else {
        globalThis.window = prevWindow;
      }
    }
  } finally {
    if (studio) await studio.close();
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function makeCleanHumanEnv(extra = {}) {
  const clean = { ...process.env };
  delete clean.ANTIGRAVITY_CONVERSATION_ID;
  delete clean.ANTIGRAVITY_TRAJECTORY_ID;
  delete clean.CLAUDE_SESSION_ID;
  delete clean.CODEX_THREAD_ID;
  delete clean.OPENCODE_SESSION_ID;
  delete clean.SLIPDEX_AGENT_MODE;
  return { ...clean, ...extra };
}

test('Windows desktop launcher rejects batch metacharacters before writing files', () => {
  const tmp = makeTempDir('slipdex-batch-validation-');
  try {
    for (const field of ['nodeExecPath', 'slipdexBinPath', 'dataDir', 'dbPath', 'idleTimeout', 'port']) {
      for (const char of ['%', '!', '"', '^', '&', '|', '<', '>', '\r', '\n', '\0']) {
        assert.throws(() => installDesktopLauncher({
          platform: 'win32', dataDir: path.join(tmp, 'data'), shortcutDir: path.join(tmp, 'shortcuts'),
          [field]: `unsafe${char}token`,
        }), { code: 'INVALID_LAUNCHER_ARG' }, `${field}: ${JSON.stringify(char)}`);
      }
    }
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Windows generated batch preserves spaced paths, optional port and db, and exit status', { skip: process.platform !== 'win32' }, () => {
  const tmp = makeTempDir('slipdex-batch execution-');
  try {
    const binPath = path.join(tmp, 'fixture cli.mjs');
    const outputPath = path.join(tmp, 'arguments.json');
    fs.writeFileSync(binPath, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(outputPath)}, JSON.stringify(process.argv.slice(2))); process.exitCode = 23;`);
    const dbPath = path.join(tmp, 'database files', 'memory.db');
    const report = installDesktopLauncher({ platform: 'win32', dbPath, shortcutDir: path.join(tmp, 'shortcuts'), slipdexBinPath: binPath, port: 4388, idleTimeout: '45m' });
    const cmdPath = report.launcherFiles.find((file) => file.endsWith('.cmd'));
    const result = spawnSync('cmd.exe', ['/d', '/c', cmdPath], { shell: false, windowsHide: true, encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 23, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(outputPath, 'utf8')), ['desktop', 'open', '--idle-timeout', '45m', '--port', '4388', '--db', dbPath]);
    const shortcut = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$sc = (New-Object -ComObject WScript.Shell).CreateShortcut($env:SLIPDEX_TEST_LNK); @{target=$sc.TargetPath; arguments=$sc.Arguments; workingDir=$sc.WorkingDirectory; icon=$sc.IconLocation; windowStyle=$sc.WindowStyle} | ConvertTo-Json -Compress'], {
      shell: false, windowsHide: true, encoding: 'utf8', env: { ...process.env, SLIPDEX_TEST_LNK: report.shortcutPaths[0] }, timeout: 60_000,
    });
    assert.equal(shortcut.status, 0, shortcut.stderr);
    assert.deepEqual(JSON.parse(shortcut.stdout), { target: cmdPath, arguments: '', workingDir: report.launcherDir, icon: `${path.join(report.launcherDir, 'slipdex.ico')},0`, windowStyle: 7 });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Pure-Node brand assets (.svg/.png/.ico) and isolated win32/linux/darwin desktop launchers install, inspect, and uninstall cleanly', () => {
  const assetsDir = path.join(REPO_ROOT, 'assets');
  const svgPath = path.join(assetsDir, 'icon.svg');
  const pngPath = path.join(assetsDir, 'icon-512.png');
  const icoPath = path.join(assetsDir, 'icon.ico');

  assert.equal(fs.existsSync(svgPath), true, 'Static assets/icon.svg must exist');
  assert.equal(fs.existsSync(pngPath), true, 'Static assets/icon-512.png must exist');
  assert.equal(fs.existsSync(icoPath), true, 'Static assets/icon.ico must exist');

  const svgText = fs.readFileSync(svgPath, 'utf8');
  assert.equal(svgText, renderIconSvg(), 'Static icon.svg must match deterministic renderer');
  assert.ok(svgText.includes('#111318'), 'icon.svg must include obsidian #111318 squircle');
  assert.ok(svgText.includes('#E5A93C'), 'icon.svg must include warm brass #E5A93C index slips');

  const pngBuf = fs.readFileSync(pngPath);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.deepEqual(pngBuf.subarray(0, 8), pngSig, 'icon-512.png must start with valid PNG signature');
  assert.equal(pngBuf.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.equal(pngBuf.readUInt32BE(16), 512);
  assert.equal(pngBuf.readUInt32BE(20), 512);
  assert.equal(Buffer.compare(pngBuf, renderIconPng(512)), 0, 'PNG renderer must be 100% deterministic');

  const icoBuf = fs.readFileSync(icoPath);
  assert.equal(Buffer.compare(icoBuf, renderIconIco([16, 32, 48, 256])), 0, 'ICO renderer must be 100% deterministic');
  assert.deepEqual(icoBuf.subarray(0, 4), Buffer.from([0x00, 0x00, 0x01, 0x00]), 'icon.ico must start with 00 00 01 00');
  const frameCount = icoBuf.readUInt16LE(4);
  assert.equal(frameCount, 4, 'icon.ico must embed 4 resolution frames (16, 32, 48, 256)');

  const expectedEncodedWidths = [16, 32, 48, 0];
  const expectedDims = [16, 32, 48, 256];
  for (let i = 0; i < 4; i += 1) {
    const entryOff = 6 + i * 16;
    assert.equal(icoBuf[entryOff], expectedEncodedWidths[i]);
    assert.equal(icoBuf[entryOff + 1], expectedEncodedWidths[i]);
    assert.equal(icoBuf.readUInt16LE(entryOff + 6), 32);
    const bytesInRes = icoBuf.readUInt32LE(entryOff + 8);
    const imgOff = icoBuf.readUInt32LE(entryOff + 12);
    const frameSlice = icoBuf.subarray(imgOff, imgOff + bytesInRes);
    assert.deepEqual(frameSlice.subarray(0, 8), pngSig, `ICO frame #${i} must embed valid PNG header`);
    assert.equal(frameSlice.readUInt32BE(16), expectedDims[i]);
    assert.equal(frameSlice.readUInt32BE(20), expectedDims[i]);
    const idatLen = frameSlice.readUInt32BE(33);
    assert.equal(frameSlice.subarray(37, 41).toString('ascii'), 'IDAT');
    const inflated = zlib.inflateSync(frameSlice.subarray(41, 41 + idatLen));
    assert.equal(inflated.length, expectedDims[i] * (expectedDims[i] * 4 + 1));
  }

  const tmp = makeTempDir('slipdex-desktop-');
  try {
    // 1. Windows (`win32`) isolated `.lnk` + `.cmd` + `.ico`
    const winData = path.join(tmp, 'win-data');
    const winShortcuts = path.join(tmp, 'win-shortcuts');
    const vbsPath = path.join(winData, 'launcher', 'slipdex-studio.vbs');
    fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
    fs.writeFileSync(vbsPath, 'legacy launcher');
    installDesktopLauncher({ dataDir: winData, shortcutDir: winShortcuts, platform: 'win32', dryRun: true });
    assert.equal(fs.readFileSync(vbsPath, 'utf8'), 'legacy launcher', 'dry run must preserve legacy launcher');
    const winInstallCli = spawnSync(
      process.execPath,
      [
        SLIPDEX_BIN,
        'desktop',
        'install',
        '--data-dir',
        winData,
        '--shortcut-dir',
        winShortcuts,
        '--platform',
        'win32',
        '--idle-timeout',
        '45m',
        '--json',
      ],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(winInstallCli.status, 0, winInstallCli.stderr);
    const winReport = parseJsonSafe(winInstallCli.stdout);
    const lnkPath = path.join(winShortcuts, 'Slipdex Studio.lnk');
    const cmdPath = path.join(winData, 'launcher', 'slipdex-studio.cmd');
    const launcherIco = path.join(winData, 'launcher', 'slipdex.ico');
    assert.equal(winReport.platform, 'win32');
    assert.equal(fs.existsSync(lnkPath), true, 'Slipdex Studio.lnk must be created');
    assert.ok(fs.statSync(lnkPath).size >= 64, 'Windows .lnk file must be non-empty');
    assert.equal(fs.readFileSync(lnkPath).readUInt32LE(0), 0x0000004c, 'Windows .lnk must start with MS-SHLLINK 0x4C header');
    assert.equal(fs.existsSync(vbsPath), false, 'install must remove legacy VBS');
    assert.equal(fs.existsSync(cmdPath), true);
    assert.equal(fs.existsSync(launcherIco), true);
    const cmdText = fs.readFileSync(cmdPath, 'utf8');
    assert.equal(cmdText, `@echo off\r\nsetlocal\r\n"${process.execPath}" "${SLIPDEX_BIN}" desktop open --idle-timeout 45m --data-dir "${winData}"\r\nexit /b %ERRORLEVEL%\r\n`);
    assert.deepEqual(winReport.launcherFiles, [launcherIco, cmdPath]);

    const winStatus = getDesktopStatus({ dataDir: winData, shortcutDir: winShortcuts, platform: 'win32' });
    assert.equal(winStatus.installed, true);
    fs.writeFileSync(vbsPath, 'legacy launcher');
    const winUninst = uninstallDesktopLauncher({ dataDir: winData, shortcutDir: winShortcuts, platform: 'win32' });
    assert.equal(winUninst.uninstalled, true);
    assert.equal(fs.existsSync(lnkPath), false);
    assert.equal(fs.existsSync(cmdPath), false);
    assert.equal(fs.existsSync(vbsPath), false);

    // 2. Linux (`linux`) isolated `.desktop`
    const linData = path.join(tmp, 'lin-data');
    const linShortcuts = path.join(tmp, 'lin-shortcuts');
    const linInst = installDesktopLauncher({
      dataDir: linData,
      shortcutDir: linShortcuts,
      platform: 'linux',
      idleTimeout: '20m',
    });
    const desktopEntryPath = path.join(linShortcuts, 'slipdex-studio.desktop');
    assert.equal(linInst.platform, 'linux');
    assert.equal(fs.existsSync(desktopEntryPath), true);
    const desktopText = fs.readFileSync(desktopEntryPath, 'utf8');
    assert.ok(desktopText.includes('[Desktop Entry]'));
    assert.ok(desktopText.includes('icon-512.png'));
    assert.equal(getDesktopStatus({ dataDir: linData, shortcutDir: linShortcuts, platform: 'linux' }).installed, true);
    uninstallDesktopLauncher({ dataDir: linData, shortcutDir: linShortcuts, platform: 'linux' });
    assert.equal(fs.existsSync(desktopEntryPath), false);

    // 3. macOS (`darwin`) isolated `.app` bundle
    const macData = path.join(tmp, 'mac-data');
    const macShortcuts = path.join(tmp, 'mac-shortcuts');
    const macInst = installDesktopLauncher({
      dataDir: macData,
      shortcutDir: macShortcuts,
      platform: 'darwin',
      idleTimeout: '0',
    });
    const appDir = path.join(macShortcuts, 'Slipdex Studio.app');
    const plistPath = path.join(appDir, 'Contents', 'Info.plist');
    const macExec = path.join(appDir, 'Contents', 'MacOS', 'slipdex-studio');
    assert.equal(macInst.platform, 'darwin');
    assert.equal(macInst.idleTimeoutMs, 0);
    assert.equal(fs.existsSync(plistPath), true);
    assert.equal(fs.existsSync(macExec), true);
    assert.ok(fs.readFileSync(plistPath, 'utf8').includes('local.slipdex.studio'));
    assert.equal(getDesktopStatus({ dataDir: macData, shortcutDir: macShortcuts, platform: 'darwin' }).installed, true);
    uninstallDesktopLauncher({ dataDir: macData, shortcutDir: macShortcuts, platform: 'darwin' });
    assert.equal(fs.existsSync(appDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Singleton Studio reuses running instance in <150ms (<100MB RSS), never leaks launch code over HTTP, refuses OTR/port mismatch, and auto-closes on --idle-timeout 250ms', async () => {
  const tmp = makeTempDir('slipdex-singleton-');
  const dataDir = path.join(tmp, 'data');
  const stack = createStack(dataDir);
  const launchedBrowserUrls = [];
  let studio = null;

  try {
    studio = await startStudioServer({
      store: stack.store,
      profileStore: stack.profileStore,
      sealedStore: stack.sealedStore,
      leaseManager: stack.leaseManager,
      port: 0,
      idleTimeoutMs: 0,
      writeRuntimeFile: true,
      browserLauncher: (targetUrl) => {
        launchedBrowserUrls.push(targetUrl);
        return true;
      },
    });

    const runtimePath = path.join(dataDir, 'studio-runtime.json');
    assert.equal(fs.existsSync(runtimePath), true, 'Singleton startStudioServer must write studio-runtime.json');
    const runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
    assert.equal(runtime.pid, process.pid);
    assert.equal(runtime.host, '127.0.0.1');
    assert.equal(runtime.port, studio.port);
    assert.equal(typeof runtime.mintSecret, 'string');
    assert.equal(runtime.mintSecret.length, 64, 'mintSecret must be 32 random bytes encoded as 64 hex chars');

    const validHost = `127.0.0.1:${studio.port}`;
    const validOrigin = `http://127.0.0.1:${studio.port}`;

    // Bad mint secret must fail with 403 RFC 9457 Problem Details
    const badMint = await rawHttpRequest({
      port: studio.port,
      method: 'POST',
      path: '/api/auth/mint-code',
      headers: {
        host: validHost,
        'content-type': 'application/json',
        'x-slipdex-mint-secret': '0'.repeat(64),
      },
      body: '{}',
    });
    assert.equal(badMint.status, 403);
    assert.match(String(badMint.headers['content-type'] || ''), /application\/problem\+json/);

    // Ephemeral / port-mismatched singleton callers must NOT silently attach to the standard instance
    const otrRefused = await tryReuseStudioSingleton({ dataDir, offTheRecord: true, timeoutMs: 800 });
    assert.equal(otrRefused.reused, false);
    assert.equal(otrRefused.reason, 'ephemeral-mode');

    const portRefused = await tryReuseStudioSingleton({ dataDir, requestedPort: studio.port + 1, timeoutMs: 800 });
    assert.equal(portRefused.reused, false);
    assert.equal(portRefused.reason, 'port-mismatch');

    // Valid mint secret must succeed in <150ms and open a shell-safe path without exposing credentials in HTTP JSON.
    const t0 = performance.now();
    const reused = await tryReuseStudioSingleton({ dataDir, noOpen: false, timeoutMs: 800 });
    const elapsedMs = performance.now() - t0;
    assert.equal(reused.reused, true);
    assert.equal(reused.reusedSingleton, true);
    assert.equal(reused.openedBrowser, true);
    assert.ok(elapsedMs < 150, `Singleton reuse took ${elapsedMs.toFixed(1)}ms (expected < 150ms)`);
    assert.ok(reused.rssBytes > 0 && reused.rssBytes < 160 * 1024 * 1024, `Unexpected RSS bytes: ${reused.rssBytes}`);
    assert.equal(reused.url, `http://127.0.0.1:${studio.port}/`, 'HTTP mint response must NEVER expose a launch code');
    assert.equal(JSON.stringify(reused).includes('code='), false, 'HTTP mint payload must contain zero credential material');

    assert.equal(launchedBrowserUrls.length, 1);
    const launchedParsed = new URL(launchedBrowserUrls[0]);
    assert.match(launchedParsed.pathname, /^\/launch\/[A-Za-z0-9_-]{16,128}$/);
    assert.equal(launchedParsed.hash, '');
    assert.equal(launchedParsed.search, '');
    const mintedCode = launchedParsed.pathname.slice('/launch/'.length);
    assert.ok(mintedCode && mintedCode.length >= 16);

    // Readiness check with noOpen: true must NOT mint or launch another browser tab
    const readyOnly = await tryReuseStudioSingleton({ dataDir, noOpen: true, timeoutMs: 800 });
    assert.equal(readyOnly.reused, true);
    assert.equal(readyOnly.openedBrowser, false);
    assert.equal(launchedBrowserUrls.length, 1);

    // Minted single-use code exchanges once for Bearer token and fails on replay
    const exOk = await rawHttpRequest({
      port: studio.port,
      method: 'POST',
      path: '/api/v1/session/exchange',
      headers: { host: validHost, origin: validOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ code: mintedCode }),
    });
    assert.equal(exOk.status, 200);
    const { token } = JSON.parse(exOk.text);

    const exReplay = await rawHttpRequest({
      port: studio.port,
      method: 'POST',
      path: '/api/v1/session/exchange',
      headers: { host: validHost, origin: validOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ code: mintedCode }),
    });
    assert.equal(exReplay.status, 401);

    // POST /api/ping requires Bearer auth
    const pingUnauth = await rawHttpRequest({
      port: studio.port,
      method: 'POST',
      path: '/api/ping',
      headers: { host: validHost, origin: validOrigin, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(pingUnauth.status, 401);

    const pingOk = await rawHttpRequest({
      port: studio.port,
      method: 'POST',
      path: '/api/ping',
      headers: {
        host: validHost,
        origin: validOrigin,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(pingOk.status, 200);
    assert.equal(JSON.parse(pingOk.text).ok, true);

    // CLI `slipdex ui --singleton --no-open --json` reuses existing singleton (async spawn so in-process HTTP server event loop answers /api/auth/mint-code)
    const runAsyncCli = (args, envObj) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, { env: envObj, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });

    const cliReuse = await runAsyncCli(
      [SLIPDEX_BIN, 'ui', '--singleton', '--no-open', '--data-dir', dataDir, '--json'],
      makeCleanHumanEnv()
    );
    assert.equal(cliReuse.status, 0, cliReuse.stderr);
    const cliReuseData = parseJsonSafe(cliReuse.stdout);
    assert.equal(cliReuseData.reusedSingleton, true);
    assert.equal(cliReuseData.port, studio.port);

    const agentBlocked = await runAsyncCli(
      [SLIPDEX_BIN, 'ui', '--singleton', '--no-open', '--data-dir', dataDir, '--json'],
      makeCleanHumanEnv({ CODEX_THREAD_ID: 'agent-spoof-singleton' })
    );
    assert.equal(agentBlocked.status, 1);
    assert.match(`${agentBlocked.stdout}\n${agentBlocked.stderr}`, /HUMAN_TTY_REQUIRED/i);

    const desktopReuse = await runAsyncCli(
      [SLIPDEX_BIN, 'desktop', 'open', '--no-open', '--data-dir', dataDir, '--json'],
      makeCleanHumanEnv()
    );
    assert.equal(desktopReuse.status, 0, desktopReuse.stderr);
    assert.equal(parseJsonSafe(desktopReuse.stdout).reusedSingleton, true);
    assert.equal(parseJsonSafe(desktopReuse.stdout).pid, process.pid);
    const desktopBlocked = await runAsyncCli(
      [SLIPDEX_BIN, 'desktop', 'open', '--data-dir', dataDir, '--json'],
      makeCleanHumanEnv({ CODEX_THREAD_ID: 'agent-desktop-launch' })
    );
    assert.equal(desktopBlocked.status, 1);
    assert.match(desktopBlocked.stderr, /HUMAN_TTY_REQUIRED/);

    await studio.close();
    studio = null;
    assert.equal(fs.existsSync(runtimePath), false, 'studio-runtime.json must be cleaned up on close()');

    // Verify `--idle-timeout 250ms` automatic clean shutdown on a separate Studio instance
    const idleDataDir = path.join(tmp, 'idle-data');
    const idleCli = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'ui', '--singleton', '--idle-timeout', '250ms', '--port', '0', '--no-open', '--data-dir', idleDataDir, '--json'],
      { encoding: 'utf8', timeout: 8000, env: makeCleanHumanEnv() }
    );
    assert.equal(idleCli.status, 0, `Idle timeout Studio process should exit 0 cleanly: ${idleCli.stderr}`);
    const idleOut = parseJsonSafe(idleCli.stdout);
    assert.equal(idleOut.idleTimeoutMs, 250);
    assert.equal(
      fs.existsSync(path.join(idleDataDir, 'studio-runtime.json')),
      false,
      'Auto-closed idle Studio must remove studio-runtime.json on exit'
    );
  } finally {
    if (studio) await studio.close();
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('slipdex init configures all 6 agent harnesses inside isolated --home, resolves PATH vs local vs npx MCP commands, forwards --data-dir, and is 100% idempotent', () => {
  const tmp = makeTempDir('slipdex-init-');
  const fakeHome = path.join(tmp, 'home');
  const fakeBinDir = path.join(tmp, 'fake-bin');
  const workspaceDir = path.join(tmp, 'workspace');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeBinDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(fakeBinDir, 'slipdex'), '#!/usr/bin/env node\n', { mode: 0o755 });

  // Pre-seed Codex config.toml and workspace AGENTS.md to verify non-destructive merge
  const codexDir = path.join(fakeHome, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'config.toml'),
    'model = "gpt-5-codex"\n\n[mcp_servers.other]\ncommand = "echo"\nargs = ["hi"]\n',
    'utf8'
  );
  fs.writeFileSync(path.join(workspaceDir, 'AGENTS.md'), '# Existing Team Rules\n\nKeep strict TypeScript.\n', 'utf8');

  try {
    const first = runOnboardInit({
      clients: 'all',
      workspace: workspaceDir,
      homeOverride: fakeHome,
      platform: 'linux',
      desktop: true,
      env: { PATH: fakeBinDir },
    });
    const expectedHomeDataDir = path.join(fs.realpathSync(fakeHome), '.slipdex');
    assert.equal(first.ok, true);
    assert.equal(first.vaultInitialized, true);
    assert.equal(first.doctorOk, true);
    assert.equal(first.configuredClients.length, 6);
    assert.equal(first.workspace.changed, true);
    assert.equal(first.desktop.ok, true);

    const agyMcp = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'));
    assert.deepEqual(agyMcp.mcpServers.slipdex, {
      command: 'slipdex',
      args: ['mcp', 'serve', '--data-dir', expectedHomeDataDir],
    });
    const agySkill = fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'skills', 'slipdex', 'SKILL.md'), 'utf8');
    assert.ok(agySkill.includes('slipdex_context_pack'));

    const codexToml = fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('model = "gpt-5-codex"'), 'Existing Codex config must remain intact');
    assert.ok(codexToml.includes('[mcp_servers.other]'), 'Other Codex MCP servers must remain intact');
    assert.ok(codexToml.includes('# BEGIN SLIPDEX MCP'));
    assert.ok(codexToml.includes('[mcp_servers.slipdex]'));
    assert.ok(codexToml.includes('# END SLIPDEX MCP'));
    assert.equal(fs.existsSync(path.join(fakeHome, '.codex', 'skills', 'slipdex', 'SKILL.md')), true);

    const claudeCodeJson = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude.json'), 'utf8'));
    assert.ok(claudeCodeJson.mcpServers.slipdex);
    assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'slipdex', 'SKILL.md')), true);

    const claudeDesktopJson = JSON.parse(
      fs.readFileSync(path.join(fakeHome, '.config', 'Claude', 'claude_desktop_config.json'), 'utf8')
    );
    assert.ok(claudeDesktopJson.mcpServers.slipdex);

    const cursorJson = JSON.parse(fs.readFileSync(path.join(fakeHome, '.cursor', 'mcp.json'), 'utf8'));
    assert.ok(cursorJson.mcpServers.slipdex);
    const cursorMdc = fs.readFileSync(path.join(fakeHome, '.cursor', 'rules', 'slipdex.mdc'), 'utf8');
    assert.ok(cursorMdc.includes('alwaysApply: true'));

    const opencodeJson = JSON.parse(fs.readFileSync(path.join(fakeHome, '.config', 'opencode', 'opencode.json'), 'utf8'));
    assert.deepEqual(opencodeJson.mcp.slipdex, {
      type: 'local',
      command: ['slipdex', 'mcp', 'serve', '--data-dir', expectedHomeDataDir],
      enabled: true,
    });
    assert.equal(fs.existsSync(path.join(fakeHome, '.config', 'opencode', 'skills', 'slipdex', 'SKILL.md')), true);

    const agentsMd = fs.readFileSync(path.join(workspaceDir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.includes('# Existing Team Rules'));
    assert.ok(agentsMd.includes('<!-- slipdex:protocol:start -->'));
    assert.ok(agentsMd.includes('<!-- slipdex:protocol:end -->'));

    // Enforce zero em-dashes across all generated agent guidance files
    for (const content of [agySkill, cursorMdc, agentsMd]) {
      assert.equal(content.includes('\u2014'), false, 'Generated protocol must contain zero em-dashes');
      assert.equal(content.includes('\u2013'), false, 'Generated protocol must contain zero en-dashes');
    }

    // Second run via CLI with matching PATH + SLIPDEX_HOME_OVERRIDE must be 100% idempotent (zero changed configs/skills/workspace)
    const cliSecond = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'init', '--clients', 'all', '--workspace', workspaceDir, '--platform', 'linux', '--json'],
      {
        encoding: 'utf8',
        env: {
          ...makeCleanHumanEnv(),
          PATH: fakeBinDir,
          Path: fakeBinDir,
          SLIPDEX_HOME_OVERRIDE: fakeHome,
          SLIPDEX_HOME: expectedHomeDataDir,
        },
      }
    );
    assert.equal(cliSecond.status, 0, cliSecond.stderr);
    const second = parseJsonSafe(cliSecond.stdout);
    assert.equal(second.workspace.changed, false, 'Second init run must not rewrite AGENTS.md');
    assert.equal(
      second.clients.every(
        (c) => c.mcpChanged === false && c.skillChanged === false && c.globalRuleChanged === false && c.hooksChanged === false
      ),
      true,
      'Second init run must report 0 changes across MCP, skills, global rules, and hooks'
    );
    assert.equal(second.desktop.ok, true, 'CLI slipdex init must install Desktop launcher by default outside CI');
    assert.equal(fs.existsSync(path.join(fakeHome, '.gemini', 'GEMINI.md')), true, 'Antigravity global GEMINI.md must be created');
    assert.equal(fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json')), true, 'Antigravity hooks.json must be created');
    assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'CLAUDE.md')), true, 'Claude Code global CLAUDE.md must be created');
    assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'settings.json')), true, 'Claude Code settings.json hooks must be created');
    assert.equal(fs.existsSync(path.join(fakeHome, '.codex', 'AGENTS.md')), true, 'Codex global AGENTS.md must be created');
    assert.equal(fs.existsSync(path.join(fakeHome, '.config', 'opencode', 'AGENTS.md')), true, 'OpenCode global AGENTS.md must be created');
    assert.equal(fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8'), codexToml);
    assert.equal(fs.readFileSync(path.join(workspaceDir, 'AGENTS.md'), 'utf8'), agentsMd);

    // Zero-MCP CLI + Hooks mode (`--no-mcp`) must skip MCP config creation while wiring global rules and hooks
    const noMcpHome = path.join(tmp, 'no-mcp-home');
    fs.mkdirSync(noMcpHome, { recursive: true });
    const noMcpRes = runOnboardInit({
      clients: 'antigravity,claude-code',
      homeOverride: noMcpHome,
      mcp: false,
      desktop: false,
      platform: 'linux',
      env: { PATH: fakeBinDir },
    });
    assert.equal(noMcpRes.mcpEnabled, false);
    assert.equal(noMcpRes.clients.every((c) => c.mcpSkipped === true && c.mcpChanged === false), true);
    assert.equal(fs.existsSync(path.join(noMcpHome, '.gemini', 'antigravity', 'mcp_config.json')), false, '--no-mcp must not create mcp_config.json');
    assert.equal(fs.existsSync(path.join(noMcpHome, '.gemini', 'config', 'hooks.json')), true, '--no-mcp must still install lifecycle hooks');

    // Passing --no-desktop skips desktop shortcut installation cleanly
    const cliNoDesktop = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'init', '--clients', 'cursor', '--no-desktop', '--platform', 'linux', '--json'],
      {
        encoding: 'utf8',
        env: {
          ...makeCleanHumanEnv(),
          PATH: fakeBinDir,
          Path: fakeBinDir,
          SLIPDEX_HOME_OVERRIDE: fakeHome,
          SLIPDEX_HOME: expectedHomeDataDir,
        },
      }
    );
    assert.equal(cliNoDesktop.status, 0, cliNoDesktop.stderr);
    const noDesk = parseJsonSafe(cliNoDesktop.stdout);
    assert.equal(noDesk.desktop, null, '--no-desktop must skip desktop launcher installation');

    // Fresh machine without global `slipdex` on PATH + explicit `--data-dir` must write runnable node + script path
    const freshHome = path.join(tmp, 'fresh-home');
    const customVaultDir = path.join(tmp, 'custom-vault-store');
    fs.mkdirSync(freshHome, { recursive: true });
    runOnboardInit({
      clients: 'cursor',
      homeOverride: freshHome,
      dataDir: customVaultDir,
      platform: 'linux',
      env: { PATH: path.join(tmp, 'empty-bin') },
    });
    const freshCursor = JSON.parse(fs.readFileSync(path.join(freshHome, '.cursor', 'mcp.json'), 'utf8'));
    assert.deepEqual(freshCursor.mcpServers.slipdex, {
      command: process.execPath,
      args: [SLIPDEX_BIN, 'mcp', 'serve', '--data-dir', path.resolve(customVaultDir)],
    });

    // Ephemeral `_npx` cache execution must emit `npx -y slipdex mcp serve --data-dir ...`
    const npxCacheCli = ['/tmp/npm-cache/_npx/abcd1234/node_modules/slipdex/bin', 'slipdex' + '.mjs'].join('/');
    const npxRes = setupMcpClient({
      client: 'cursor',
      configPathOverride: path.join(tmp, 'npx-cursor.json'),
      dataDir: customVaultDir,
      platform: 'linux',
      env: { PATH: path.join(tmp, 'empty-bin') },
      cliEntryPath: npxCacheCli,
    });
    assert.equal(npxRes.changed, true);
    assert.deepEqual(npxRes.snippet.mcpServers.slipdex, {
      command: 'npx',
      args: ['-y', 'slipdex', 'mcp', 'serve', '--data-dir', path.resolve(customVaultDir)],
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('slipdex harvest extracts deterministic slips with secret redaction, 100% provenance idempotency, and --agent-pack -> --apply-pack round-trip', () => {
  const tmp = makeTempDir('slipdex-harvest-');
  const dataDir = path.join(tmp, 'data');
  const sessionsDir = path.join(tmp, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const fakeApiSecret = ['sk', 'proj', 'HarvestSecretToken77889900112233445566'].join('-');
  const sessionAFile = path.join(sessionsDir, 'sess-alpha-101.jsonl');
  const sessionATurns = [
    {
      role: 'user',
      timestamp: new Date().toISOString(),
      content: 'From now on, always use keyset cursor pagination instead of deep SQL OFFSET in all API list endpoints.',
      filesTouched: ['C:/billing-core/src/orders.ts'],
    },
    {
      role: 'assistant',
      timestamp: new Date().toISOString(),
      content: `Root cause: webhook signature verification parsed JSON before checking HMAC with ${fakeApiSecret}.\nFix: verify crypto.timingSafeEqual over raw request bytes before JSON.parse.`,
      filesTouched: ['C:/billing-core/src/webhook.ts'],
    },
    {
      role: 'assistant',
      timestamp: new Date().toISOString(),
      content: 'Decision: store all ledger balances as integer minor units in PostgreSQL.\nRationale: eliminates IEEE-754 binary floating-point rounding drift.',
      filesTouched: ['C:/billing-core/src/ledger.ts'],
    },
    {
      role: 'user',
      timestamp: new Date().toISOString(),
      content: 'ok thanks',
    },
  ];
  fs.writeFileSync(sessionAFile, sessionATurns.map((t) => JSON.stringify(t)).join('\n') + '\n', 'utf8');

  const sessionBFile = path.join(sessionsDir, 'sess-beta-202.jsonl');
  const sessionBTurns = [
    {
      role: 'user',
      timestamp: new Date().toISOString(),
      content: 'Investigate why SQLite busy_timeout was not firing during concurrent worker writes.',
      filesTouched: ['C:/billing-core/src/db.ts'],
    },
    {
      role: 'assistant',
      timestamp: new Date().toISOString(),
      content: `Traced worker contention across connection pools while rotating ${fakeApiSecret} in staging logs.`,
      filesTouched: ['C:/billing-core/src/db.ts'],
    },
  ];
  fs.writeFileSync(sessionBFile, sessionBTurns.map((t) => JSON.stringify(t)).join('\n') + '\n', 'utf8');

  const stack = createStack(dataDir);
  try {
    // 1. Dry-run must preview without creating SQLite catalog
    const dryRes = harvestSessions({
      store: stack.store,
      customDirs: [sessionsDir],
      dryRun: true,
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.harvested.length, 3);
    assert.equal(fs.existsSync(path.join(dataDir, 'catalog.db')), false, 'harvest dry-run must not write to disk');

    // 2. Live Mode A deterministic harvest via CLI (`slipdex harvest`)
    stack.close();
    const cliRun1 = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'harvest', '--session-dir', sessionsDir, '--data-dir', dataDir, '--since', '7d', '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(cliRun1.status, 0, cliRun1.stderr);
    const run1 = parseJsonSafe(cliRun1.stdout);
    assert.equal(run1.insertedCount, 3, 'Deterministic harvester should insert preference, gotcha, and decision');
    assert.ok(run1.redactedSecretsCount >= 1, 'Harvester must detect and redact embedded secret tokens');
    assert.equal(cliRun1.stdout.includes(fakeApiSecret), false, 'Raw secret must never appear in harvest output');
    assert.equal(run1.harvested.every((h) => h.vault === 'project:billing-core'), true, 'Vault must infer project:billing-core from filesTouched');

    // 3. Re-running `slipdex sessions harvest` must be 100% idempotent (`insertedCount === 0`, `skippedAlreadyHarvested === 3`)
    const cliRun2 = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'sessions', 'harvest', '--session-dir', sessionsDir, '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(cliRun2.status, 0, cliRun2.stderr);
    const run2 = parseJsonSafe(cliRun2.stdout);
    assert.equal(run2.insertedCount, 0, 'Second harvest run must insert 0 duplicate slips');
    assert.equal(run2.skippedAlreadyHarvested, 3, 'Second harvest run must skip all 3 already-harvested turns');

    // 4. Mode B `--agent-pack` -> `--apply-pack` round-trip
    const agentPackPath = path.join(tmp, 'agent-pack.md');
    const packCli = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'harvest', '--session-dir', sessionsDir, '--data-dir', dataDir, '--agent-pack', agentPackPath, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(packCli.status, 0, packCli.stderr);
    const packReport = parseJsonSafe(packCli.stdout);
    assert.ok(packReport.sessionsIncluded >= 1);
    assert.equal(packReport.skippedAlreadyHarvested, 3);
    const packMd = fs.readFileSync(agentPackPath, 'utf8');
    assert.equal(packMd.includes(fakeApiSecret), false, 'Agent distillation pack must redact secrets');
    assert.ok(packMd.includes('slipdex harvest --apply-pack'), 'Agent pack must document exact apply-pack command');
    assert.ok(packMd.includes('sess-beta-202'), 'Unharvested session B must appear in agent-pack');

    const distilledPath = path.join(tmp, 'distilled.json');
    fs.writeFileSync(
      distilledPath,
      JSON.stringify([
        {
          sessionId: 'sess-beta-202',
          turnIndex: 2,
          harness: 'codex',
          vault: 'project:billing-core',
          kind: 'gotcha',
          domain: 'database',
          title: 'Set PRAGMA busy_timeout on every worker connection',
          text: `Each worker SQLite handle must configure PRAGMA busy_timeout = 5000 without logging ${fakeApiSecret}.`,
          fix: 'Apply PRAGMA busy_timeout = 5000 immediately inside openSqlite().',
          rationale: '',
          tags: ['sqlite', 'concurrency'],
          files: ['C:/billing-core/src/db.ts'],
        },
      ], null, 2),
      'utf8'
    );

    const applyCli1 = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'harvest', '--data-dir', dataDir, '--apply-pack', distilledPath, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(applyCli1.status, 0, applyCli1.stderr);
    const applyRes1 = parseJsonSafe(applyCli1.stdout);
    assert.equal(applyRes1.insertedCount, 1);
    assert.equal(applyRes1.redactedSecretsCount, 1);

    // Re-applying same distilled.json must skip already-harvested turn
    const applyCli2 = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'harvest', '--data-dir', dataDir, '--apply-pack', distilledPath, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(applyCli2.status, 0, applyCli2.stderr);
    const applyRes2 = parseJsonSafe(applyCli2.stdout);
    assert.equal(applyRes2.insertedCount, 0);
    assert.equal(applyRes2.skippedAlreadyHarvested, 1);

    // Verify stored slips in project:billing-core have full provenance and zero leaked secret bytes
    const checkStack = createStack(dataDir);
    try {
      const stored = checkStack.store.listSlips({ vault: 'project:billing-core', ctx: { actor: 'human' } }).items;
      assert.equal(stored.length, 4);
      const serializedVault = JSON.stringify(stored);
      assert.equal(serializedVault.includes(fakeApiSecret), false, 'Stored vault rows must contain zero raw secret characters');
      const betaSlip = stored.find((s) => s.origin?.sourceSessionId === 'sess-beta-202');
      assert.ok(betaSlip);
      assert.equal(betaSlip.origin.sourceTurn, '2');
      assert.equal(betaSlip.origin.sourceHarness, 'codex');
    } finally {
      checkStack.close();
    }
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Taxonomy, 130-token Session Radar, Antigravity/Claude Lifecycle Hooks, and lossless --merge brain.db reconciliation work end-to-end', () => {
  const tmp = makeTempDir('slipdex-radar-merge-');
  const dataDir = path.join(tmp, 'data');
  const repoDir = path.join(tmp, 'polystrata');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });

  const stack = createStack(dataDir);
  try {
    // 1. Seed consented user name + unshared private email + 2 slips across existing categories
    stack.profileStore.setCardEnabled(true, { actor: 'human' });
    stack.profileStore.setField('name', 'Can', {
      shareWithAgents: true,
      confirmShare: true,
      actor: 'human',
    });
    stack.profileStore.setField('languages', ['tr', 'en'], {
      shareWithAgents: true,
      confirmShare: true,
      actor: 'human',
    });
    stack.profileStore.setField('email', 'private-never-share@example.test', {
      shareWithAgents: false,
      actor: 'human',
    });

    stack.store.rememberSlip(
      {
        kind: 'preference',
        domain: 'workflow',
        text: 'Keep MCP config empty on workstation and prefer zero-overhead CLI + lifecycle hooks.',
        tags: ['cli', 'zero-mcp'],
        pinned: true,
      },
      { actor: 'human', sessionId: 'h-init', harness: 'web-ui' }
    );
    stack.store.rememberSlip(
      {
        vault: 'project:polystrata',
        kind: 'fact',
        domain: 'local-llm',
        text: 'RTX 5070 Ti 12GB runs Qwen3.6-35B-A3B Q4_K_M at 107 tok/s decode with --cache-bias 0.5 and 256K context.',
        tags: ['qwen3.6', 'rtx-5070-ti'],
      },
      { actor: 'agent', sessionId: 's-poly', harness: 'antigravity' }
    );
    stack.store.handoffSave(
      {
        project: 'polystrata',
        goal: 'Benchmark cache-bias 0.5 vs 0.35 on 256K context',
        done: ['Enabled q8_0 KV cache'],
        next: ['Compare Inkling 2 Mini'],
      },
      { actor: 'agent', sessionId: 's-poly', harness: 'antigravity' }
    );

    // 2. Verify getTaxonomy + ~130-token buildMemoryRadar
    const agentCtx = { actor: 'agent', sessionId: 'conv-live-1', harness: 'antigravity' };
    const tax = stack.store.getTaxonomy({ project: 'polystrata', ctx: agentCtx });
    assert.deepEqual(
      tax.domains.map((d) => d.domain).sort(),
      ['local-llm', 'workflow']
    );
    assert.ok(tax.projects.includes('polystrata'));
    assert.ok(tax.topTags.some((t) => t.tag === 'qwen3.6'));

    const radar = buildMemoryRadar({
      store: stack.store,
      profileStore: stack.profileStore,
      cwd: repoDir,
      ctx: agentCtx,
    });
    assert.equal(radar.projectSlug, 'polystrata');
    assert.equal(radar.sharedProfile.name, 'Can');
    assert.equal(radar.markdown.includes('private-never-share@example.test'), false, 'Unshared profile field must never appear in radar');
    assert.ok(radar.markdown.includes('"name":"Can"'), 'Consented shared name must appear in radar for Turn-1 greetings');
    assert.ok(radar.markdown.includes('local-llm(1)'), 'Existing domain counts must appear in radar');
    assert.ok(radar.markdown.includes('Benchmark cache-bias 0.5'), 'Active project handoff must appear in radar');
    assert.ok(radar.estimatedTokens <= 380, `Radar must stay compact <= 380 tokens (got ${radar.estimatedTokens} tokens)`);

    // 3. Verify Antigravity + Claude Code lifecycle hooks (`session-start` + `pre-invocation` gating & cooldown)
    stack.close();

    const agyStart = runLifecycleHook({
      event: 'session-start',
      stdinText: JSON.stringify({ conversationId: 'conv-hook-42', cwd: repoDir, hookEventName: 'SessionStart' }),
      dataDir,
    });
    assert.ok(Array.isArray(agyStart.injectSteps) && agyStart.injectSteps.length === 1);
    assert.ok(agyStart.injectSteps[0].systemMessage.systemMessage.includes('"name":"Can"'));

    const claudeStart = runLifecycleHook({
      event: 'session-start',
      stdinText: JSON.stringify({ session_id: 'claude-sess-42', cwd: repoDir, hook_event_name: 'SessionStart' }),
      dataDir,
    });
    assert.equal(claudeStart.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.ok(claudeStart.hookSpecificOutput.additionalContext.includes('local-llm(1)'));

    // Turns 1..5 must emit `{}` (zero tokens!)
    const earlyPre = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({ conversationId: 'conv-hook-42', cwd: repoDir, invocationNum: 3 }),
      dataDir,
    });
    assert.deepEqual(earlyPre, {});

    // Turn 6 with 0 slips saved since SessionStart must emit a 1-time checkpoint nudge
    const deepNudge = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({ conversationId: 'conv-hook-42', cwd: repoDir, invocationNum: 6 }),
      dataDir,
    });
    assert.ok(Array.isArray(deepNudge.injectSteps) && deepNudge.injectSteps.length === 1);
    assert.ok(deepNudge.injectSteps[0].systemMessage.systemMessage.includes('[Slipdex Checkpoint]'));

    // Immediate next turn (invocation 7, within 12-step cooldown) must stay silent
    const cooldownPre = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({ conversationId: 'conv-hook-42', cwd: repoDir, invocationNum: 7 }),
      dataDir,
    });
    assert.deepEqual(cooldownPre, {});

    // Once the agent records a memory in this session, even invocation 25 must stay silent!
    const cliWrite = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'gotcha', 'Inkling 2 Mini cache-bias 0.5 drops top-1 alignment to 85.4%', '--fix', 'Keep cache-bias <= 0.1 on Inkling', '--domain', 'local-llm', '--project', 'polystrata', '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: { ...makeCleanHumanEnv(), SLIPDEX_SESSION_ID: 'conv-hook-42' } }
    );
    assert.equal(cliWrite.status, 0, cliWrite.stderr);

    const afterWritePre = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({ conversationId: 'conv-hook-42', cwd: repoDir, invocationNum: 25 }),
      dataDir,
    });
    assert.deepEqual(afterWritePre, {}, 'Checkpoint hook must stay silent after agent records a slip in the session');

    // Off-the-record sessions must NEVER persist session IDs into runtime/leases.db hook_sessions (and hook-sessions.json must never exist)
    const otrLm = createLeaseManager({ dataDir });
    otrLm.startOffTheRecordSession({ sessionId: 'otr-secret-sess-888', ttlMs: 60_000 });
    runLifecycleHook({
      event: 'session-start',
      stdinText: JSON.stringify({ session_id: 'otr-secret-sess-888', cwd: repoDir, hook_event_name: 'SessionStart' }),
      dataDir,
    });
    runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({ session_id: 'otr-secret-sess-888', cwd: repoDir, invocationNum: 10 }),
      dataDir,
    });
    assert.equal(fs.existsSync(path.join(dataDir, 'runtime', 'hook-sessions.json')), false, 'Legacy hook-sessions.json must never be created');
    assert.equal(otrLm.getHookSessionState('otr-secret-sess-888'), null, 'Off-the-record hook run must never persist session ID to leases.db');
    otrLm.stopOffTheRecordSession({ sessionId: 'otr-secret-sess-888' });

    // 4. Verify conflict-free `--merge` migration when target Slipdex store already has native slips at overlapping IDs + newer handoffs
    const legacyDbPath = path.join(tmp, 'legacy-brain.db');
    const legacyHandoffsDir = path.join(tmp, 'legacy-handoffs');
    fs.mkdirSync(legacyHandoffsDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyHandoffsDir, 'polystrata.json'),
      JSON.stringify({ project: 'polystrata', goal: 'Older legacy goal', updatedAt: '2020-01-01T00:00:00.000Z' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(legacyHandoffsDir, 'wiretok.json'),
      JSON.stringify({ project: 'wiretok', goal: 'Preserve legacy wiretok handoff', updatedAt: '2026-11-25T00:00:00.000Z' }),
      'utf8'
    );

    const ldb = new DatabaseSync(legacyDbPath);
    try {
      ldb.exec(`
        CREATE TABLE memories (
          id INTEGER PRIMARY KEY,
          kind TEXT NOT NULL,
          domain TEXT NOT NULL,
          project TEXT NOT NULL,
          text TEXT NOT NULL,
          superseded_by INTEGER,
          immutable INTEGER DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const now = Date.now();
      // ID 1 collides with native slip #1 already in engineering.db!
      ldb.prepare('INSERT INTO memories(id, kind, domain, project, text, superseded_by, immutable, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        1, 'decision', 'backend', 'global', 'Old offset pagination rule', 2, 0, now - 5000, now - 4000
      );
      ldb.prepare('INSERT INTO memories(id, kind, domain, project, text, superseded_by, immutable, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        2, 'decision', 'backend', 'global', 'New keyset pagination rule replacing id 1', null, 1, now - 3000, now - 2000
      );
    } finally {
      ldb.close();
    }

    const mergeRes1 = migrateLegacyBrainDb({
      sourceDbPath: legacyDbPath,
      sourceHandoffsDir: legacyHandoffsDir,
      dataDir,
      mergeExisting: true,
    });
    assert.equal(mergeRes1.reconciled, true);
    assert.equal(mergeRes1.migratedCounts.total, 2);
    assert.equal(mergeRes1.migratedCounts.edges, 1);

    // Re-running `--merge` after superseding #2 -> #3 and matching an unlocked native slip with immutable=1 must transition #2 to superseded and lock the matching native slip!
    const unlockStack = createStack(dataDir);
    unlockStack.store.rememberSlip(
      {
        kind: 'preference',
        domain: 'security',
        text: 'Bind local Studio servers strictly to 127.0.0.1.',
      },
      { actor: 'agent', sessionId: 's-unlocked', harness: 'codex' }
    );
    unlockStack.close();

    const ldb2 = new DatabaseSync(legacyDbPath);
    try {
      const now2 = Date.now();
      ldb2.prepare('UPDATE memories SET superseded_by = ? WHERE id = 2').run(3);
      ldb2.prepare('INSERT INTO memories(id, kind, domain, project, text, superseded_by, immutable, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        3, 'decision', 'backend', 'global', 'Cursor pagination with deterministic tie-breaker', null, 1, now2, now2
      );
      ldb2.prepare('INSERT INTO memories(id, kind, domain, project, text, superseded_by, immutable, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        4, 'preference', 'security', 'global', 'Bind local Studio servers strictly to 127.0.0.1.', null, 1, now2, now2
      );
    } finally {
      ldb2.close();
    }

    const mergeRes2 = migrateLegacyBrainDb({
      sourceDbPath: legacyDbPath,
      sourceHandoffsDir: legacyHandoffsDir,
      dataDir,
      mergeExisting: true,
    });
    assert.equal(mergeRes2.reconciled, true);
    assert.equal(mergeRes2.migratedCounts.active, 2);
    assert.equal(mergeRes2.migratedCounts.superseded, 2);

    const verifyStack = createStack(dataDir);
    try {
      const engItems = verifyStack.store.listSlips({ vault: 'engineering', state: 'active', ctx: { actor: 'human' } }).items;
      assert.equal(engItems.some((s) => s.text.includes('New keyset pagination rule')), false, 'Incremental --merge must transition newly superseded legacy slip out of active state');
      assert.equal(engItems.some((s) => s.text.includes('Cursor pagination with deterministic tie-breaker')), true);
      const matchedSecPref = engItems.find((s) => s.text.includes('Bind local Studio servers strictly to 127.0.0.1.'));
      assert.ok(matchedSecPref);
      assert.equal(matchedSecPref.legacyLocked, true, 'Merging an immutable legacy slip into an unlocked matching native slip must upgrade legacyLocked to true');
      assert.equal(verifyStack.store.doctor().ok, true, 'All vaults and FTS indexes must pass doctor after incremental --merge');
      assert.equal(
        verifyStack.store.handoffShow('polystrata').handoff.goal,
        'Benchmark cache-bias 0.5 vs 0.35 on 256K context',
        'Newer Slipdex handoff must win over older legacy handoff'
      );
      assert.equal(
        verifyStack.store.handoffShow('wiretok').handoff.goal,
        'Preserve legacy wiretok handoff',
        'Missing legacy handoff must be imported cleanly'
      );
    } finally {
      verifyStack.close();
    }
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});


test('16. Memory language defaults to English (en), supports optional native/ISO override, and bridges native-language alias recall', async () => {
  const tmp = makeTempDir('slipdex-mem-lang-');
  const homeDir = path.join(tmp, 'home');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });

  try {
    // 1. Default config is 'en' without creating files on read
    const showDefault = spawnSync(process.execPath, [SLIPDEX_BIN, 'config', '--data-dir', dataDir, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(showDefault.status, 0);
    assert.equal(parseJsonSafe(showDefault.stdout).memoryLanguage, 'en');
    assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), false);

    // 2. Onboarding with default 'en' injects English-by-default rule; radar & MCP reflect 'en'
    const initEn = runOnboardInit({
      clients: 'antigravity',
      desktop: false,
      mcp: false,
      homeOverride: homeDir,
      dataDir,
    });
    assert.equal(initEn.ok, true);
    assert.equal(initEn.memoryLanguage, 'en');
    assert.equal(/Language \(`en` default\)/i.test(renderSlipdexSkillMarkdown({ memoryLanguage: 'en' })), true);
    assert.match(renderSlipdexSkillMarkdown({ memoryLanguage: 'tr' }), /Memory Language \(`tr`\)[^\n]*\n[^\n]+\n\n## /, 'The next heading keeps its blank line');

    const stack = createStack(dataDir);
    try {
      const radarEn = buildMemoryRadar({ store: stack.store, profileStore: stack.profileStore, cwd: tmp });
      assert.equal(radarEn.memoryLanguage, 'en');
      assert.equal(radarEn.markdown.includes('Memory language: en'), true);

      // English slip with native-language alias tags resolves both English and Turkish FTS5 queries
      stack.store.rememberSlip(
        {
          kind: 'pattern',
          domain: 'social-launch',
          text: 'Publish Reddit tech launches Tue-Thu 14:30-17:30 TRT and X/Threads 16:00-19:00 TRT.',
          tags: ['schedule', 'posting-hours', 'sosyal-medya', 'saatler'],
        },
        { actor: 'agent', sessionId: 's-lang', harness: 'antigravity' }
      );
      const trHits = stack.store.recallSlips('sosyal medya saatler', { noTouch: true });
      assert.equal(trHits.hits.length, 1);
      assert.equal(trHits.hits[0].domain, 'social-launch');

      // 3. Switching to optional native language ('tr') persists to config.json and updates radar & MCP status
      const setTr = spawnSync(
        process.execPath,
        [SLIPDEX_BIN, 'config', '--memory-lang', 'tr', '--data-dir', dataDir, '--json'],
        { encoding: 'utf8' }
      );
      assert.equal(setTr.status, 0);
      assert.equal(parseJsonSafe(setTr.stdout).memoryLanguage, 'tr');

      const radarTr = buildMemoryRadar({ store: stack.store, profileStore: stack.profileStore, cwd: tmp });
      assert.equal(radarTr.memoryLanguage, 'tr');
      assert.equal(radarTr.markdown.includes('Memory language: tr'), true);

      const mcpResp = await runMcpRequests(stack, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slipdex_vault_status', arguments: {} } },
      ]);
      assert.equal(mcpResp[0].result.instructions.includes('Store and query slips in tr.'), true);
      assert.equal(parseJsonSafe(mcpResp[1].result.content[0].text).memoryLanguage, 'tr');

      // 4. Reject invalid language code and block writes during off-the-record
      const badLang = spawnSync(
        process.execPath,
        [SLIPDEX_BIN, 'config', '--memory-lang', 'not valid!!!', '--data-dir', dataDir],
        { encoding: 'utf8' }
      );
      assert.equal(badLang.status, 2);

      const otrBlocked = spawnSync(
        process.execPath,
        [SLIPDEX_BIN, 'config', '--memory-lang', 'en', '--off-the-record', '--data-dir', dataDir],
        { encoding: 'utf8' }
      );
      assert.equal(otrBlocked.status, 1);
    } finally {
      stack.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('17. v0.4 migrates legacy 8-field profile.db, routes routine/role/focus PII, auto-links slips, compiles read_file packs with See Also, and activates mid-session Radar once', () => {
  const tmp = makeTempDir('slipdex-v04-');
  const dataDir = path.join(tmp, 'data');
  const profileDir = path.join(dataDir, 'profile');
  const legacyProfileDbPath = path.join(profileDir, 'personal-profile.db');
  const localKeyPath = path.join(profileDir, '.profile.key');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  assert.equal(VERSION, JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version);

  const CANARY_UNSHARED_EMAIL = 'canary-unshared-040@example.test';
  const CANARY_GATED_PACK = 'CANARY_GATED_PACK_991122_NEVER_IN_MD';
  const CANARY_SEALED_PACK = 'CANARY_SEALED_PACK_883344_NEVER_IN_MD';

  // 1. Seed authentic pre-v0.4 personal-profile.db with legacy 8-field CHECK constraint
  const localKey = crypto.randomBytes(32);
  fs.writeFileSync(localKeyPath, localKey, { mode: 0o600 });
  const keyCheck = encryptAead(
    Buffer.from('slipdex-profile-key-check-v1', 'utf8'),
    localKey,
    Buffer.from('slipdex-profile-meta-v1', 'utf8')
  );
  const nameCipher = encryptAead(
    Buffer.from(JSON.stringify('Can'), 'utf8'),
    localKey,
    Buffer.from('slipdex-profile-field-v1:name', 'utf8')
  );
  const emailCipher = encryptAead(
    Buffer.from(JSON.stringify(CANARY_UNSHARED_EMAIL), 'utf8'),
    localKey,
    Buffer.from('slipdex-profile-field-v1:email', 'utf8')
  );

  const legacyDb = new DatabaseSync(legacyProfileDbPath);
  try {
    legacyDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE profile_settings (
        id           INTEGER PRIMARY KEY CHECK (id = 1),
        card_enabled INTEGER NOT NULL DEFAULT 0 CHECK (card_enabled IN (0,1)),
        updated_at   INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE profile_fields (
        field             TEXT PRIMARY KEY NOT NULL CHECK (field IN
          ('name','email','age','timezone','location','handles','languages','hardware')),
        value_ciphertext  BLOB,
        shared_json       TEXT CHECK (shared_json IS NULL OR json_valid(shared_json)),
        share_with_agents INTEGER NOT NULL DEFAULT 0 CHECK (share_with_agents IN (0,1)),
        version           INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
        updated_at        INTEGER NOT NULL,
        CHECK ((share_with_agents = 1) = (shared_json IS NOT NULL))
      ) STRICT;
      CREATE TABLE profile_candidates (
        candidate_id        TEXT PRIMARY KEY NOT NULL,
        field               TEXT NOT NULL,
        proposed_json       TEXT NOT NULL CHECK (json_valid(proposed_json)),
        proposed_ciphertext BLOB,
        source_session_id   TEXT,
        source_harness      TEXT,
        status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
        created_at          INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE profile_crypto_meta (
        id              INTEGER PRIMARY KEY CHECK (id = 1),
        mode            TEXT NOT NULL CHECK (mode IN ('local-key','passphrase')),
        kdf_params_json TEXT NOT NULL CHECK (json_valid(kdf_params_json)),
        key_check       BLOB NOT NULL,
        updated_at      INTEGER NOT NULL
      ) STRICT;
    `);
    legacyDb.prepare('INSERT INTO profile_settings (id, card_enabled, updated_at) VALUES (1, 1, ?)').run(1700000000000);
    legacyDb
      .prepare('INSERT INTO profile_crypto_meta (id, mode, kdf_params_json, key_check, updated_at) VALUES (1, ?, ?, ?, ?)')
      .run('local-key', JSON.stringify({ kdf: 'local-key', version: 1 }), keyCheck, 1700000000000);
    legacyDb
      .prepare(
        'INSERT INTO profile_fields (field, value_ciphertext, shared_json, share_with_agents, version, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run('name', nameCipher, JSON.stringify('Can'), 1, 3, 1700000000111);
    legacyDb
      .prepare(
        'INSERT INTO profile_fields (field, value_ciphertext, shared_json, share_with_agents, version, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run('email', emailCipher, null, 0, 2, 1700000000222);

    // Prove the old 8-field CHECK constraint rejects 'routine' before migration
    assert.throws(
      () =>
        legacyDb
          .prepare(
            'INSERT INTO profile_fields (field, value_ciphertext, shared_json, share_with_agents, version, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
          .run('routine', null, null, 0, 1, 1700000000333),
      /CHECK constraint failed/i
    );
  } finally {
    legacyDb.close();
  }

  const stack = createStack(dataDir);
  try {
    // Verify lossless migration on open preserved ciphertexts, versions, updatedAt, and share flags
    const migratedHuman = stack.profileStore.getHumanView();
    assert.equal(migratedHuman.cardEnabled, true);
    assert.equal(migratedHuman.fields.name.value, 'Can');
    assert.equal(migratedHuman.fields.name.shareWithAgents, true);
    assert.equal(migratedHuman.fields.name.version, 3);
    assert.equal(migratedHuman.fields.name.updatedAt, 1700000000111);
    assert.equal(migratedHuman.fields.email.value, CANARY_UNSHARED_EMAIL);
    assert.equal(migratedHuman.fields.email.shareWithAgents, false);
    assert.equal(migratedHuman.fields.email.version, 2);
    assert.equal(migratedHuman.fields.email.updatedAt, 1700000000222);

    // Accept new role, routine, and focus fields with double-lock enforcement
    stack.profileStore.setField('role', 'Computer Engineering student & systems builder', {
      shareWithAgents: true,
      confirmShare: true,
      actor: 'human',
    });
    stack.profileStore.setField('focus', 'Shipping Slipdex v0.4 ambient memory', {
      shareWithAgents: true,
      confirmShare: true,
      actor: 'human',
    });
    stack.profileStore.setField('routine', 'Tue classes end at 15:30', {
      shareWithAgents: false,
      actor: 'human',
    });

    const projBeforeShare = stack.profileStore.getAgentProjection();
    assert.equal(projBeforeShare.name, 'Can');
    assert.equal(projBeforeShare.role, 'Computer Engineering student & systems builder');
    assert.equal(projBeforeShare.focus, 'Shipping Slipdex v0.4 ambient memory');
    assert.equal('routine' in projBeforeShare, false, 'routine with shareWithAgents=false must stay hidden');
    assert.equal('email' in projBeforeShare, false, 'email with shareWithAgents=false must stay hidden');

    stack.profileStore.setCardEnabled(false, { actor: 'human' });
    assert.equal(stack.profileStore.getAgentProjection(), null, 'card_enabled=0 must suppress all profile fields');
    stack.profileStore.setCardEnabled(true, { actor: 'human' });

    // 2. Verify Turkish & English routine/role/focus disclosures route to profile_candidates instead of open vaults
    const trRoutineText = "Sal\u0131 g\u00fcnleri 15:30'da okuldan \u00e7\u0131k\u0131yorum";
    const trRouted = stack.store.rememberSlip(
      { text: trRoutineText, domain: 'general' },
      { actor: 'agent', sessionId: 'sess-tr-routine', harness: 'antigravity' }
    );
    assert.equal(trRouted.action, 'profile-candidate');
    assert.equal(trRouted.vault, 'personal-profile');
    assert.equal(trRouted.candidate.field, 'routine');
    assert.equal(trRouted.candidate.proposedValue, trRoutineText);
    assert.equal(
      stack.store.listSlips({ vault: 'engineering', state: 'active' }).items.length,
      0,
      'Personal routine disclosure must not enter open engineering vault'
    );

    const longEnRoutine = `My daily routine is ${'deep systems study and evening coding '.repeat(12)}`;
    const enClass = classifyIngest({ text: longEnRoutine, targetVault: 'engineering' });
    assert.equal(enClass.action, 'route-profile-candidate');
    assert.equal(enClass.candidate.field, 'routine');
    assert.ok(enClass.candidate.proposedValue.length <= 300, 'Extracted routine must be capped at <= 300 chars');

    const roleClass = classifyIngest({ text: 'B\u00f6l\u00fcm\u00fcm Bilgisayar M\u00fchendisli\u011fi', targetVault: 'engineering' });
    assert.equal(roleClass.action, 'route-profile-candidate');
    assert.equal(roleClass.candidate.field, 'role');

    const focusClass = classifyIngest({ text: '\u015eu anki oda\u011f\u0131m Slipdex v0.4 s\u00fcr\u00fcm\u00fc', targetVault: 'engineering' });
    assert.equal(focusClass.action, 'route-profile-candidate');
    assert.equal(focusClass.candidate.field, 'focus');

    // Approve the queued Turkish routine candidate with agent sharing enabled
    stack.profileStore.decideCandidate(trRouted.candidate.candidateId, {
      outcome: 'approved',
      shareWithAgents: true,
      actor: 'human',
    });
    assert.equal(stack.profileStore.getAgentProjection().routine, trRoutineText);

    // 3. Auto-linker + compiled read_file memory packs + See Also + canary & OTR isolation
    stack.store.ensureVault('ops', { mode: 'on-demand', encryptionTier: 'gated' }, { actor: 'human' });
    stack.store.rememberSlip(
      { vault: 'ops', domain: 'ops', text: `Restricted ops deployment key slot ${CANARY_GATED_PACK}` },
      { actor: 'human', sessionId: 'h-ops', harness: 'web-ui' }
    );
    stack.sealedStore.append(`Private journal reflection ${CANARY_SEALED_PACK}`);

    const slipSocial = stack.store.rememberSlip(
      {
        kind: 'pattern',
        domain: 'social-launch',
        title: 'Schedule launch posts for peak developer windows',
        text: 'Publish Reddit Show HN posts Tue-Thu 14:30-17:30 TRT after backend health checks pass.',
        tags: ['launch-window', 'backend'],
        files: ['src/scheduler.mjs'],
        pinned: true,
      },
      { actor: 'agent', sessionId: 's-auto', harness: 'antigravity' }
    );
    const slipBackend = stack.store.rememberSlip(
      {
        kind: 'gotcha',
        domain: 'backend',
        title: 'Drain HTTP keep-alive sockets on deploy',
        text: 'Close idle keep-alive connections during rolling deploy before social launch traffic spikes.',
        fix: 'Call server.closeIdleConnections() inside SIGTERM handler.',
        tags: ['launch-window', 'social-launch'],
        files: ['src/scheduler.mjs'],
      },
      { actor: 'agent', sessionId: 's-auto', harness: 'antigravity' }
    );

    const backendDetail = stack.store.getSlip('engineering', slipBackend.slip.id);
    assert.equal(
      backendDetail.edges.some(
        (e) =>
          e.edgeKind === 'relates_to' &&
          e.label === 'auto:shared-context' &&
          e.fromId === slipBackend.slip.id &&
          e.toId === slipSocial.slip.id
      ),
      true,
      'autoLinkRelatedSlips must create cross-domain relates_to edge on shared tags/domain/files'
    );

    const socialPackPath = path.join(dataDir, 'packs', 'social-launch.md');
    const backendPackPath = path.join(dataDir, 'packs', 'backend.md');
    const opsPackPath = path.join(dataDir, 'packs', 'ops.md');
    assert.equal(fs.existsSync(socialPackPath), true, 'Open domain social-launch.md pack must be compiled on write');
    assert.equal(fs.existsSync(backendPackPath), true, 'Open domain backend.md pack must be compiled on write');
    assert.equal(fs.existsSync(opsPackPath), false, 'Gated on-demand ops vault must never be compiled to packs/');

    const socialPackMd = fs.readFileSync(socialPackPath, 'utf8');
    const backendPackMd = fs.readFileSync(backendPackPath, 'utf8');
    assert.ok(socialPackMd.includes('## See Also (Connected Packs)'));
    assert.ok(socialPackMd.includes('[backend.md](./backend.md)'));
    assert.ok(backendPackMd.includes('[social-launch.md](./social-launch.md)'));
    assert.ok(backendPackMd.includes(`#${slipSocial.slip.id}`));
    assert.ok(backendPackMd.includes('(relates_to)'));

    const allPacksText = readAllFilesRecursive(path.join(dataDir, 'packs'));
    assert.equal(allPacksText.includes(CANARY_GATED_PACK), false, 'Gated vault canary must never leak into packs/');
    assert.equal(allPacksText.includes(CANARY_UNSHARED_EMAIL), false, 'Unshared profile canary must never leak into packs/');
    assert.equal(allPacksText.includes(CANARY_SEALED_PACK), false, 'Sealed journal canary must never leak into packs/');
    assert.equal(allPacksText.includes('\u2014') || allPacksText.includes('\u2013'), false, 'Pack markdown must contain zero em/en-dashes');

    // Stale pack pruning when last active slip in a domain is archived
    const tempSlip = stack.store.rememberSlip(
      { kind: 'fact', domain: 'ephemeral-domain', text: 'Temporary domain note to verify pack pruning on archive.' },
      { actor: 'agent', sessionId: 's-prune', harness: 'antigravity' }
    );
    const ephemeralPackPath = path.join(dataDir, 'packs', 'ephemeral-domain.md');
    assert.equal(fs.existsSync(ephemeralPackPath), true);
    stack.store.archiveSlip('engineering', tempSlip.slip.id, { ifRev: 1 }, { actor: 'agent', sessionId: 's-prune', harness: 'antigravity' });
    assert.equal(fs.existsSync(ephemeralPackPath), false, 'Archiving last active slip in domain must remove stale .md pack');

    // Off-the-record syncMemoryPacks performs 0 writes
    const otrDataDir = path.join(tmp, 'otr-empty');
    const otrStack = createStack(otrDataDir);
    try {
      const otrSync = syncMemoryPacks({ store: otrStack.store, dataDir: otrDataDir, offTheRecord: true });
      assert.equal(otrSync.synced, false);
      assert.equal(otrSync.skippedOffTheRecord, true);
      assert.equal(fs.existsSync(path.join(otrDataDir, 'packs')), false, 'OTR syncMemoryPacks must perform 0 disk writes');
    } finally {
      otrStack.close();
    }

    // 4. Verify Ambient Radar fields (Local time, Shared identity, Recent pulse, Memory packs)
    const fixedNow = Date.UTC(2026, 11, 1, 13, 0, 0);
    const radar = buildMemoryRadar({
      store: stack.store,
      profileStore: stack.profileStore,
      cwd: tmp,
      now: fixedNow,
      timeZone: 'Europe/Istanbul',
      ctx: { actor: 'agent', sessionId: 's-radar-040', harness: 'antigravity' },
    });
    assert.ok(radar.markdown.includes('Local time: Tue 2026-12-01 16:00 (Europe/Istanbul)'));
    assert.ok(radar.markdown.includes('"role":"Computer Engineering student & systems builder"'));
    assert.ok(radar.markdown.includes('"focus":"Shipping Slipdex v0.4 ambient memory"'));
    assert.ok(radar.markdown.includes(trRoutineText));
    assert.equal(radar.markdown.includes(CANARY_UNSHARED_EMAIL), false);
    assert.equal(radar.markdown.includes(CANARY_GATED_PACK), false);
    assert.equal(radar.markdown.includes(CANARY_SEALED_PACK), false);
    assert.ok(radar.markdown.includes('Recent pulse:'));
    assert.ok(/Memory packs \(read via read_file when relevant\) in \S+\/packs\/:/.test(radar.markdown));
    assert.ok(radar.markdown.includes('- social-launch.md: 1 slip(s) - Schedule launch posts'));
    assert.ok(radar.markdown.includes('- backend.md: 1 slip(s) - Drain HTTP keep-alive'));
    assert.ok(radar.estimatedTokens <= 540, `Radar must remain <= 540 tokens (got ${radar.estimatedTokens})`);

    const packIndex = listMemoryPackIndex({ store: stack.store });
    assert.equal(packIndex.length, 2);

    // 5. Verify CLI `slipdex packs list`, hookless pack index upsert, `slipdex init` active session stdout, and mid-session Turn-1 Radar injection
    stack.close();

    const packsListCli = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'packs', 'list', '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(packsListCli.status, 0, packsListCli.stderr);
    assert.equal(parseJsonSafe(packsListCli.stdout).packs.length, 2);

    // Mid-session continuity (Antigravity pre-invocation on session that missed session-start)
    const midTurn1 = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({ conversationId: 'mid-open-session-1', cwd: tmp, invocationNum: 1 }),
      dataDir,
    });
    assert.ok(Array.isArray(midTurn1.injectSteps) && midTurn1.injectSteps.length === 1);
    assert.ok(midTurn1.injectSteps[0].systemMessage.systemMessage.includes('[Slipdex Memory Radar]'));
    assert.ok(midTurn1.injectSteps[0].systemMessage.systemMessage.includes('- social-launch.md: '));

    const midTurn2 = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({ conversationId: 'mid-open-session-1', cwd: tmp, invocationNum: 2 }),
      dataDir,
    });
    assert.deepEqual(midTurn2, {}, 'Turn 2 after mid-session Radar injection must stay silent');

    // Mid-session continuity for Claude Code UserPromptSubmit
    const claudeMid1 = runLifecycleHook({
      event: 'user-prompt-submit',
      stdinText: JSON.stringify({ session_id: 'mid-claude-1', cwd: tmp, hook_event_name: 'UserPromptSubmit' }),
      dataDir,
    });
    assert.equal(claudeMid1.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.ok(claudeMid1.hookSpecificOutput.additionalContext.includes('[Slipdex Memory Radar]'));

    const claudeMid2 = runLifecycleHook({
      event: 'user-prompt-submit',
      stdinText: JSON.stringify({ session_id: 'mid-claude-1', cwd: tmp, hook_event_name: 'UserPromptSubmit' }),
      dataDir,
    });
    assert.deepEqual(claudeMid2, {}, 'Second Claude UserPromptSubmit turn must stay silent');

    // Onboarding inside isolated home emits [SLIPDEX ACTIVE IN CURRENT SESSION], Claude UserPromptSubmit hook, and hookless pack indexes
    const isoHome = path.join(tmp, 'iso-home');
    fs.mkdirSync(isoHome, { recursive: true });
    const initHumanOut = spawnSync(
      process.execPath,
      [
        SLIPDEX_BIN,
        'init',
        '--clients',
        'claude-code,codex,cursor,opencode',
        '--home',
        isoHome,
        '--data-dir',
        dataDir,
        '--no-desktop',
        '--no-mcp',
        '--platform',
        'linux',
      ],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(initHumanOut.status, 0, initHumanOut.stderr);
    assert.ok(initHumanOut.stdout.includes('[SLIPDEX ACTIVE IN CURRENT SESSION]'));
    assert.ok(initHumanOut.stdout.includes('[Slipdex Memory Radar]'));

    const claudeSettings = JSON.parse(fs.readFileSync(path.join(isoHome, '.claude', 'settings.json'), 'utf8'));
    assert.ok(Array.isArray(claudeSettings.hooks.SessionStart) && claudeSettings.hooks.SessionStart.length >= 1);
    assert.ok(Array.isArray(claudeSettings.hooks.UserPromptSubmit) && claudeSettings.hooks.UserPromptSubmit.length >= 1);

    const codexAgents = fs.readFileSync(path.join(isoHome, '.codex', 'AGENTS.md'), 'utf8');
    const cursorMdc = fs.readFileSync(path.join(isoHome, '.cursor', 'rules', 'slipdex.mdc'), 'utf8');
    const opencodeAgents = fs.readFileSync(path.join(isoHome, '.config', 'opencode', 'AGENTS.md'), 'utf8');
    for (const docText of [codexAgents, cursorMdc, opencodeAgents]) {
      assert.ok(docText.includes('<!-- slipdex:packs:start -->'));
      assert.ok(docText.includes('/packs/social-launch.md'));
      assert.ok(docText.includes('<!-- slipdex:packs:end -->'));
    }

    const reindexRes = updateHooklessClientPackIndexes({
      packs: packIndex,
      dataDir,
      homeOverride: isoHome,
    });
    assert.equal(reindexRes.updated, false, 'Repeated updateHooklessClientPackIndexes with identical packs must be idempotent');
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});


test('v0.4.1 Hardening: SQLite hook_sessions, RRF + tech symbol ranking, <=500B rule hook, symlink preservation, O(1) batch pack sync, backup dedupe, and gated vault default', async () => {
  const tmp = makeTempDir('slipdex-v041-');
  const dataDir = path.join(tmp, 'data');
  const stack = createStack(dataDir);

  try {
    assert.equal(VERSION, JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version);

    // 1. Read-only subagent detection & per-session hook_sessions in leases.db (Items #1 & #2)
    assert.equal(isReadOnlySubagentHook({ subagentType: 'research' }, {}), true);
    assert.equal(isReadOnlySubagentHook({ role: 'Pass-B Security Critic' }, {}), true);
    assert.equal(isReadOnlySubagentHook({ availableTools: ['read_file', 'grep_search'] }, {}), true);
    assert.equal(isReadOnlySubagentHook({ subagentType: 'self', availableTools: ['read_file', 'run_command'] }, {}), false);

    stack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'engineering',
        title: 'Seed engineering baseline',
        text: 'orbital cadence glacier prism waterfall shared across core architecture.',
      },
      { actor: 'human', sessionId: 'seed-human', harness: 'cli' }
    );

    runLifecycleHook({
      event: 'session-start',
      stdinText: JSON.stringify({ conversationId: 'sess-v041', cwd: tmp, lastUserInput: 'Prompt 1' }),
      dataDir,
    });
    assert.equal(fs.existsSync(path.join(dataDir, 'runtime', 'hook-sessions.json')), false, 'hook-sessions.json must never be created');
    assert.equal(stack.leaseManager.getHookSessionState('sess-v041')?.radarInjected, true);
    assert.equal(stack.leaseManager.getHookSessionState('sess-v041')?.userTurnCount, 1);

    // Same user prompt at invocationNum 8 (tool-step counter incremented within turn 1) must NOT fire checkpoint
    const toolLoopSameTurn = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({ conversationId: 'sess-v041', cwd: tmp, invocationNum: 8, lastUserInput: 'Prompt 1' }),
      dataDir,
    });
    assert.deepEqual(toolLoopSameTurn, {}, 'Tool loop on user turn 1 must not trigger deep-session checkpoint');

    // Advance user prompts 2, 3, 4; verify read-only research subagent stays silent even on turn 4 + invocationNum 9
    for (const [idx, promptText] of [[2, 'Prompt 2'], [3, 'Prompt 3'], [4, 'Prompt 4']]) {
      runLifecycleHook({
        event: 'pre-invocation',
        stdinText: JSON.stringify({
          conversationId: 'sess-v041',
          cwd: tmp,
          invocationNum: idx + 2,
          lastUserInput: promptText,
          subagentType: 'research',
        }),
        dataDir,
      });
    }
    const roCheck = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({
        conversationId: 'sess-v041',
        cwd: tmp,
        invocationNum: 9,
        lastUserInput: 'Prompt 4',
        subagentType: 'research',
      }),
      dataDir,
    });
    assert.deepEqual(roCheck, {}, 'Read-only research subagent must never receive write checkpoint nudge');

    // Write-capable main agent on turn 4 + invocationNum 10 receives checkpoint once
    const mainNudge1 = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({
        conversationId: 'sess-v041',
        cwd: tmp,
        invocationNum: 10,
        lastUserInput: 'Prompt 4',
        subagentType: 'self',
      }),
      dataDir,
    });
    assert.ok(mainNudge1.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('[Slipdex Checkpoint]'));

    // Writing a slip in a DIFFERENT session ('other-session') must NOT silence 'sess-v041' after cooldown
    stack.store.rememberSlip(
      { kind: 'fact', domain: 'backend', text: 'Unrelated session write should not silence sess-v041.' },
      { actor: 'agent', sessionId: 'other-session', harness: 'antigravity' }
    );
    const mainNudge2 = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({
        conversationId: 'sess-v041',
        cwd: tmp,
        invocationNum: 24,
        lastUserInput: 'Prompt 5',
        subagentType: 'self',
      }),
      dataDir,
    });
    assert.ok(
      mainNudge2.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('[Slipdex Checkpoint]'),
      'Slip saved by another session must not silence sess-v041 checkpoint'
    );

    // Writing a slip in 'sess-v041' silences future checkpoints for 'sess-v041'
    stack.store.rememberSlip(
      { kind: 'gotcha', domain: 'backend', text: 'Session-scoped write silences sess-v041.', fix: 'Verified per-session counter.' },
      { actor: 'agent', sessionId: 'sess-v041', harness: 'antigravity' }
    );
    const afterOwnWrite = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({
        conversationId: 'sess-v041',
        cwd: tmp,
        invocationNum: 40,
        lastUserInput: 'Prompt 6',
        subagentType: 'self',
      }),
      dataDir,
    });
    assert.deepEqual(afterOwnWrite, {}, 'Slip saved in sess-v041 must silence subsequent checkpoints');

    // 2. RRF + BM25 + Tech Symbols + Punctuation Empty Guard (Item #3)
    stack.store.rememberSlip(
      {
        kind: 'gotcha',
        domain: '.github',
        text: 'C++ move constructors, C# async streams, .NET native AOT, and Node.js worker threads need deterministic cleanup.',
        fix: 'Dispose handles explicitly.',
      },
      { actor: 'agent', sessionId: 'sess-tech', harness: 'cli' }
    );
    stack.store.rememberSlip(
      {
        vault: 'project:tiny',
        kind: 'fact',
        domain: 'general',
        text: 'orbital note inside tiny single-slip project vault.',
      },
      { actor: 'agent', sessionId: 'sess-tech', harness: 'cli' }
    );

    assert.deepEqual(stack.store.recallSlips('???', { noTouch: true }).hits, []);
    assert.deepEqual(stack.store.recallSlips('***', { noTouch: true }).hits, []);
    for (const sym of ['C++', 'C#', '.NET', 'Node.js']) {
      const symHits = stack.store.recallSlips(sym, { noTouch: true }).hits;
      assert.ok(symHits.length >= 1 && symHits[0].domain === '.github', `Tech query ${sym} must match .github slip`);
    }
    const multiWordHits = stack.store.recallSlips('orbital cadence glacier prism waterfall', {
      project: 'tiny',
      noTouch: true,
    }).hits;
    assert.equal(
      multiWordHits[0].vault,
      'engineering',
      '5-word match in engineering must outrank 1-word match in project:tiny'
    );

    // 3. Batch O(1) Deferred Pack Sync, Safe Slugs (.github, con, project--tiny.md), & Policy Prune (Item #6 + Pass-B #1/#5)
    assert.equal(fs.existsSync(path.join(dataDir, 'packs', 'github.md')), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'packs', 'project--tiny.md')), true);

    stack.store.rememberSlip(
      { kind: 'fact', domain: 'con', text: 'Windows reserved stem con must map to domain-con.md.' },
      { actor: 'agent', sessionId: 'sess-tech', harness: 'cli' }
    );
    assert.equal(fs.existsSync(path.join(dataDir, 'packs', 'domain-con.md')), true);

    let packWriteCalls = 0;
    const origReaddirSync = fs.readdirSync;
    fs.readdirSync = (targetDir, opts) => {
      if (targetDir === stack.store.paths.packsDir && opts?.withFileTypes) {
        packWriteCalls += 1;
      }
      return origReaddirSync(targetDir, opts);
    };
    try {
      const batchRes = applyHarvestAgentPack({
        store: stack.store,
        rawJson: JSON.stringify([
          { sessionId: 'harv-1', turnIndex: 1, domain: 'batch-sync', text: 'First harvested rule in deferred batch.' },
          { sessionId: 'harv-1', turnIndex: 2, domain: 'batch-sync', text: 'Second harvested rule in deferred batch.' },
          { sessionId: 'harv-1', turnIndex: 3, domain: 'batch-sync', text: 'Third harvested rule in deferred batch.' },
        ]),
        ctx: { actor: 'agent', sessionId: 'harv-1', harness: 'cli' },
      });
      assert.equal(batchRes.insertedCount, 3);
      assert.equal(packWriteCalls, 1, 'Multi-item harvest pack apply must flush packs exactly once (O(1))');
    } finally {
      fs.readdirSync = origReaddirSync;
    }

    stack.store.setVaultPolicy('project:tiny', { mode: 'on-demand', encryptionTier: 'gated' }, { actor: 'human' });
    assert.equal(
      fs.existsSync(path.join(dataDir, 'packs', 'project--tiny.md')),
      false,
      'Locking project:tiny to on-demand/gated must immediately prune project--tiny.md'
    );

    // Regression (Pass-B P1): Concurrent pack sync compilation must never republish a vault locked mid-sync by a second store
    stack.store.rememberSlip(
      { vault: 'project:race', kind: 'fact', domain: 'general', text: 'Race condition regression fixture.' },
      { actor: 'human', sessionId: 'h-race', harness: 'cli' }
    );
    const racePackPath = path.join(dataDir, 'packs', 'project--race.md');
    assert.equal(fs.existsSync(racePackPath), true);
    const secondStore = createSlipdexStore({ dataDir });
    const origGetGraph = stack.store.getGraph;
    try {
      stack.store.getGraph = (args) => {
        const res = origGetGraph(args);
        if (args?.vault === 'project:race') {
          secondStore.setVaultPolicy('project:race', { mode: 'on-demand', encryptionTier: 'gated' }, { actor: 'human' });
        }
        return res;
      };
      syncMemoryPacks({ store: stack.store, dataDir });
      assert.equal(
        fs.existsSync(racePackPath),
        false,
        'Concurrent syncMemoryPacks must not recreate project--race.md after secondStore gated project:race'
      );
    } finally {
      stack.store.getGraph = origGetGraph;
      secondStore.close();
    }

    // 4. Third-person routine/role/focus & --domain profile classifier + SQL code guard (Pass-B #2)
    const thirdPerson = classifyIngest({ text: 'User has daily lectures Tue/Thu 09:00-15:30' });
    assert.equal(thirdPerson.action, 'route-profile-candidate');
    assert.equal(thirdPerson.candidate.field, 'routine');

    const profileDomainRoute = classifyIngest({ domain: 'profile', text: 'Evening open-source engineering focus block' });
    assert.equal(profileDomainRoute.action, 'route-profile-candidate');

    const sqlInProfileDomain = classifyIngest({ domain: 'profile', text: 'SELECT 1;' });
    assert.equal(sqlInProfileDomain.action, 'allow', 'SQL query must not be misrouted into profile candidates');

    // 5. Concurrent profile reader waits on busy_timeout: 5000 + migrateLegacyBrainDb SHA-256 backup dedupe (Item #5)
    stack.profileStore.setCardEnabled(true, { actor: 'human' });
    stack.profileStore.setField('name', 'Can', { actor: 'human', shareWithAgents: true, confirmShare: true });
    const profileDbPath = path.join(dataDir, 'profile', 'personal-profile.db');
    const lockWorker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       const { DatabaseSync } = require('node:sqlite');
       const db = new DatabaseSync(workerData);
       db.exec('BEGIN EXCLUSIVE');
       parentPort.postMessage('locked');
       setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 350);`,
      { eval: true, workerData: profileDbPath }
    );
    try {
      await new Promise((resolve, reject) => {
        lockWorker.once('message', resolve);
        lockWorker.once('error', reject);
      });
      const projected = stack.profileStore.getAgentProjection();
      assert.deepEqual(projected, { name: 'Can' }, 'Read-only profile projection must wait out short writer lock');
    } finally {
      await lockWorker.terminate();
    }

    const legacySrc = path.join(tmp, 'legacy-dedupe.db');
    const migTarget = path.join(tmp, 'mig-dedupe');
    const ldb = openSqlite(legacySrc);
    try {
      ldb.exec(`
        CREATE TABLE memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          content_hash TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL,
          domain TEXT NOT NULL DEFAULT 'engineering',
          project TEXT NOT NULL DEFAULT 'global',
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_accessed_at INTEGER NOT NULL
        );
      `);
      ldb.prepare('INSERT INTO memories(content_hash, kind, text, created_at, updated_at, last_accessed_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('h-dedupe-1', 'fact', 'C++ deterministic RAII rule in legacy store', 100, 100, 100);
    } finally {
      ldb.close();
    }
    const mig1 = migrateLegacyBrainDb({ sourceDbPath: legacySrc, dataDir: migTarget });
    const mig2 = migrateLegacyBrainDb({ sourceDbPath: legacySrc, dataDir: migTarget });
    assert.equal(mig1.backupPath, mig2.backupPath, 'Unchanged legacy DB must reuse existing SHA-256 backup');
    const backupFiles = fs.readdirSync(path.join(migTarget, 'backups')).filter((f) => f.endsWith('.db'));
    assert.equal(backupFiles.length, 1, 'Repeated migration of unchanged DB must leave exactly 1 backup file');

    // 6. Legacy untagged Cursor .mdc replacement, <=500B rule hook, canonical SKILL.md <=140 lines, & symlink preservation (Items #4, #8, #9)
    const compactBlock = renderCompactHookProtocolBlock({ memoryLanguage: 'en' });
    assert.ok(
      Buffer.byteLength(compactBlock, 'utf8') <= 500,
      `Compact hook protocol block must be <= 500 bytes (got ${Buffer.byteLength(compactBlock, 'utf8')})`
    );
    const skillLines = renderSlipdexSkillMarkdown({ memoryLanguage: 'en' }).trimEnd().split('\n');
    assert.ok(skillLines.length <= 140, `Canonical SKILL.md must stay <= 140 lines (got ${skillLines.length})`);

    const onboardHome = path.join(tmp, 'onboard-v041-home');
    fs.mkdirSync(path.join(onboardHome, '.cursor', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(onboardHome, '.codex', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(onboardHome, '.agents'), { recursive: true });

    // Pre-seed legacy v0.3 untagged Cursor slipdex.mdc
    const cursorRulePath = path.join(onboardHome, '.cursor', 'rules', 'slipdex.mdc');
    fs.writeFileSync(
      cursorRulePath,
      [
        '---',
        'description: Slipdex dynamic memory radar and lineage protocol',
        'alwaysApply: true',
        '---',
        '',
        '## Slipdex Dynamic Memory Protocol',
        'Legacy v0.3 untagged protocol text that must be replaced cleanly.',
      ].join('\n'),
      'utf8'
    );

    // Pre-seed an agent-kit directory junction/symlink at .codex/skills/slipdex
    const externalAgentKitDir = path.join(tmp, 'external-agent-kit-slipdex');
    fs.mkdirSync(externalAgentKitDir, { recursive: true });
    const sentinelSkillText = '---\nname: slipdex\ndescription: Managed by agent-kit junction\n---\n# External Junction Sentinel\n';
    fs.writeFileSync(path.join(externalAgentKitDir, 'SKILL.md'), sentinelSkillText, 'utf8');
    const codexSkillDirLink = path.join(onboardHome, '.codex', 'skills', 'slipdex');
    fs.symlinkSync(
      externalAgentKitDir,
      codexSkillDirLink,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    assert.equal(isSymlinkOrJunctionInSkillPath(path.join(codexSkillDirLink, 'SKILL.md'), onboardHome), true);

    // OTR guard on runOnboardInit
    assert.throws(
      () =>
        runOnboardInit({
          clients: 'cursor',
          homeOverride: onboardHome,
          dataDir,
          mcp: false,
          desktop: false,
          offTheRecord: true,
          platform: 'linux',
        }),
      (err) => err.code === 'OFF_THE_RECORD_ACTIVE'
    );

    stack.close();

    const initReport = runOnboardInit({
      clients: 'antigravity,claude-code,codex,cursor',
      homeOverride: onboardHome,
      dataDir,
      mcp: false,
      hooks: true,
      desktop: false,
      platform: 'linux',
    });
    assert.equal(initReport.ok, true);

    const updatedCursorMdc = fs.readFileSync(cursorRulePath, 'utf8');
    const protoMatches = updatedCursorMdc.match(/## Slipdex Dynamic Memory Protocol/g) || [];
    assert.equal(protoMatches.length, 1, 'Legacy untagged Cursor .mdc must be replaced cleanly without duplicate copy');
    assert.equal(updatedCursorMdc.includes('Legacy v0.3 untagged protocol text'), false);

    for (const ruleRel of [['.gemini', 'GEMINI.md'], ['.claude', 'CLAUDE.md']]) {
      const ruleText = fs.readFileSync(path.join(onboardHome, ...ruleRel), 'utf8');
      const m = ruleText.match(/<!-- slipdex:protocol:start -->[\s\S]*?<!-- slipdex:protocol:end -->/);
      assert.ok(m, `${ruleRel.join('/')} must contain fenced protocol block`);
      assert.ok(
        Buffer.byteLength(m[0], 'utf8') <= 500,
        `${ruleRel.join('/')} fenced block must be <= 500 bytes when hooks are enabled`
      );
    }
    const codexAgentsFull = fs.readFileSync(path.join(onboardHome, '.codex', 'AGENTS.md'), 'utf8');
    assert.ok(Buffer.byteLength(codexAgentsFull, 'utf8') > 1200, 'Hookless Codex AGENTS.md must retain full protocol');

    // Verify .codex/skills/slipdex junction was preserved untouched and .agents/skills/slipdex/SKILL.md was synced
    assert.equal(fs.lstatSync(codexSkillDirLink).isSymbolicLink(), true, 'agent-kit skill junction must remain a symlink');
    assert.equal(fs.readFileSync(path.join(externalAgentKitDir, 'SKILL.md'), 'utf8'), sentinelSkillText);
    assert.equal(fs.existsSync(path.join(onboardHome, '.agents', 'skills', 'slipdex', 'SKILL.md')), true);

    // 7. Quiet brain-shim (--json & SLIPDEX_QUIET_SHIM=1) + named on-demand vault defaults to gated (Item #10 + Pass-B #4)
    const shimJson = spawnSync(
      process.execPath,
      [BRAIN_SHIM_BIN, 'taxonomy', '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(shimJson.status, 0, shimJson.stderr);
    assert.equal(shimJson.stderr, '', 'brain-shim must emit 0 stderr bytes when --json is passed');

    const shimQuietEnv = spawnSync(
      process.execPath,
      [BRAIN_SHIM_BIN, 'taxonomy', '--data-dir', dataDir],
      { encoding: 'utf8', env: { ...makeCleanHumanEnv(), SLIPDEX_QUIET_SHIM: '1' } }
    );
    assert.equal(shimQuietEnv.status, 0, shimQuietEnv.stderr);
    assert.equal(shimQuietEnv.stderr, '', 'brain-shim must emit 0 stderr bytes when SLIPDEX_QUIET_SHIM=1');

    const vaultCreateCli = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'vault', 'create', 'ops-v041', '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(vaultCreateCli.status, 0, vaultCreateCli.stderr);
    const createdVault = parseJsonSafe(vaultCreateCli.stdout);
    assert.equal(createdVault.vault?.mode || createdVault.mode, 'on-demand');
    assert.equal(
      createdVault.vault?.encryptionTier || createdVault.encryptionTier,
      'gated',
      'Named on-demand vault created without --tier must default to gated'
    );

    const verifyStore = createSlipdexStore({ dataDir });
    try {
      verifyStore.rememberSlip(
        { vault: 'ops-v041', kind: 'fact', domain: 'ops', text: 'Gated ops secret tokencanary777' },
        { actor: 'human', sessionId: 'human-seed', harness: 'web-ui' }
      );
    } finally {
      verifyStore.close();
    }

    const agentRecallGated = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'recall', 'tokencanary777', '--vault', 'ops-v041', '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: { ...makeCleanHumanEnv(), CLAUDECODE: '1' } }
    );
    assert.equal(agentRecallGated.status, 0, agentRecallGated.stderr);
    assert.equal(parseJsonSafe(agentRecallGated.stdout).hits.length, 0, 'Unleased agent recall on default-gated vault must return 0 hits');

    const agentWriteDenied = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'remember', 'Unauthorized write to default-gated vault', '--vault', 'ops-v041', '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: { ...makeCleanHumanEnv(), CLAUDECODE: '1' } }
    );
    assert.notEqual(agentWriteDenied.status, 0, 'Unleased agent write on newly created default-gated vault must fail');

    // 8. Proportional Hygiene score: 25 warning-only decisions (0 errors) must never collapse to 0/100
    const warnOnlyDir = path.join(tmp, 'warn-score');
    const warnStore = createSlipdexStore({ dataDir: warnOnlyDir });
    try {
      warnStore.withDeferredPackSync(() => {
        for (let i = 1; i <= 25; i += 1) {
          warnStore.rememberSlip(
            { kind: 'decision', domain: `arch-${i}`, text: `Architecture milestone choice number ${i} without optional rationale metadata.` },
            { actor: 'human', sessionId: 'h-warn', harness: 'cli' }
          );
        }
      }, { actor: 'human', sessionId: 'h-warn', harness: 'cli' });
      const warnAudit = warnStore.runAudit({ ctx: { actor: 'human' } });
      assert.equal(warnAudit.errors, 0);
      assert.equal(warnAudit.warnings, 25);
      assert.equal(warnAudit.totalSlipsAudited, 25);
      assert.ok(warnAudit.score >= 65 && warnAudit.score < 100, `Expected proportional warning score in 65..99, got ${warnAudit.score}`);
    } finally {
      warnStore.close();
    }
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});


test('19. v0.4.2 Presentation-Ready: 1-click source discovery, Doctor auto-fix + prompt, monotonic full reset, settings API, hookless identity, and Cursor self-heal', async () => {
  const tmp = makeTempDir('slipdex-v042-');
  const fakeHome = path.join(tmp, 'home');
  const fakeWorkspace = path.join(tmp, 'workspace');
  const dataDir = path.join(tmp, 'data');
  const env = {
    ...makeCleanHumanEnv(),
    SLIPDEX_HOME_OVERRIDE: fakeHome,
    CODEX_HOME: path.join(fakeHome, '.codex'),
    XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
    APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
  };
  let studio = null;
  let stack = null;

  try {
    // 1. 1-Click source discovery across Claude (directory with linked notes), Codex, Cursor (excluding slipdex.mdc), OpenCode, Obsidian, MCP
    fs.mkdirSync(path.join(fakeHome, '.claude', 'projects', 'demo-app', 'memory'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.cursor', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.config', 'opencode'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.mcp'), { recursive: true });
    fs.mkdirSync(path.join(fakeWorkspace, 'src'), { recursive: true });
    const obsidianDir = path.join(tmp, 'obsidian-vault');
    fs.mkdirSync(obsidianDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.config', 'obsidian'), { recursive: true });

    fs.writeFileSync(path.join(fakeHome, '.claude', 'CLAUDE.md'), '# Claude Global\n- Always run strict typecheck before release.\n', 'utf8');
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'projects', 'demo-app', 'memory', 'MEMORY.md'),
      '# Demo Memory\n- [Redis Pool](redis-pool.md)\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'projects', 'demo-app', 'memory', 'redis-pool.md'),
      '# Redis Pool Note\nSet maxRetriesPerRequest to null on BullMQ worker connections.\n',
      'utf8'
    );
    fs.writeFileSync(path.join(fakeHome, '.codex', 'AGENTS.md'), '# Codex Rules\n- Keep migrations reversible.\n', 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.cursor', 'rules', 'slipdex.mdc'), '## Slipdex Dynamic Memory Protocol\nSelf rule must be ignored.\n', 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.cursor', 'rules', 'team.mdc'), '---\ndescription: Team rule\n---\nAlways use keyset pagination on audit logs.\n', 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.config', 'opencode', 'AGENTS.md'), '# OpenCode\n- Avoid global mutable singletons.\n', 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.gemini', 'GEMINI.md'), '# Gemini\n- Run deterministic tests before shipping.\n', 'utf8');
    fs.writeFileSync(
      path.join(fakeHome, '.config', 'obsidian', 'obsidian.json'),
      JSON.stringify({ vaults: { v1: { path: obsidianDir, ts: Date.now() } } }),
      'utf8'
    );
    fs.writeFileSync(path.join(obsidianDir, 'architecture.md'), '# Architecture\nPrefer WAL mode for concurrent local SQLite reads.\n', 'utf8');
    fs.writeFileSync(
      path.join(fakeHome, '.mcp', 'memory.json'),
      JSON.stringify({ entities: [{ name: 'CachePolicy', entityType: 'rule', observations: ['TTL for session cache is 300 seconds'] }] }),
      'utf8'
    );
    fs.writeFileSync(path.join(fakeWorkspace, 'src', 'valid.mjs'), 'export const ok = true;\n', 'utf8');

    const leaseManager = createLeaseManager({ dataDir });
    const profileStore = createProfileStore({ dataDir, leaseManager, env });
    const sealedStore = createSealedStore({ dataDir });
    const store = createSlipdexStore({ dataDir, leaseManager, profileStore, sealedStore, env });
    stack = {
      leaseManager,
      profileStore,
      sealedStore,
      store,
      close() {
        store.close();
        profileStore.close();
        sealedStore.close();
      },
    };
    const discovered = discoverExternalMemorySources({ homeDir: fakeHome, cwd: fakeWorkspace, env, store: stack.store });
    const ids = discovered.sources.map((s) => s.id);
    assert.ok(ids.includes('claude-global'), 'Must detect Claude global CLAUDE.md');
    assert.ok(ids.some((id) => id.startsWith('claude-project-')), 'Must detect Claude project memory directory');
    assert.ok(ids.includes('codex-global'), 'Must detect Codex global AGENTS.md');
    assert.ok(ids.includes('cursor-global'), 'Must detect Cursor non-slipdex .mdc rules');
    assert.ok(ids.includes('opencode-global'), 'Must detect OpenCode AGENTS.md');
    assert.ok(ids.includes('antigravity-global'), 'Must detect Antigravity GEMINI.md');
    assert.ok(ids.some((id) => id.startsWith('obsidian-')), 'Must detect Obsidian vault');
    assert.ok(ids.includes('mcp-home'), 'Must detect MCP memory JSON');

    const claudeProj = discovered.sources.find((s) => s.id.startsWith('claude-project-'));
    assert.equal(claudeProj.kind, 'dir', 'Claude project memory source must target memory directory so linked notes import');
    const claudeImport = importExternal({
      store: stack.store,
      profileStore: stack.profileStore,
      sourcePath: claudeProj.path,
      format: 'claude-memory',
      vault: 'engineering',
      ctx: { actor: 'import', sessionId: 'import-claude', harness: 'claude-memory', env },
    });
    assert.ok(claudeImport.imported >= 1, 'Importing discovered Claude project memory dir must ingest linked sibling notes');
    const recalledClaude = stack.store.recallSlips('BullMQ maxRetriesPerRequest', { ctx: { actor: 'human' } });
    assert.ok(recalledClaude.hits.some((h) => h.text.includes('BullMQ')), 'Linked Claude note must be searchable after 1-click import');

    // Cursor 1-click import must exclude slipdex.mdc
    const cursorSrc = discovered.sources.find((s) => s.id === 'cursor-global');
    const cursorImport = importExternal({
      store: stack.store,
      profileStore: stack.profileStore,
      sourcePath: cursorSrc.path,
      format: 'cursor',
      vault: 'engineering',
      ctx: { actor: 'import', sessionId: 'import-cursor', harness: 'cursor', env },
    });
    assert.equal(cursorImport.imported, 1, 'Cursor import must ingest team.mdc and ignore slipdex.mdc');

    // 2. Doctor deterministic auto-fixes (including dropped current_fts + cross-vault workspace safety) & copyable Agent Fix Prompt
    const humanCtx = { actor: 'human', sessionId: 'h-v042', harness: 'web-ui', env, workspaceRoot: fakeWorkspace };
    const lowSig = stack.store.rememberSlip(
      { kind: 'fact', domain: 'general', text: 'TODO' },
      humanCtx
    );
    const brokenFileSlip = stack.store.rememberSlip(
      {
        kind: 'fact',
        domain: 'backend',
        text: 'File reference audit slip with valid and missing paths.',
        files: ['src/valid.mjs', 'src/deleted-file.mjs'],
      },
      humanCtx
    );
    const otherProjSlip = stack.store.rememberSlip(
      {
        vault: 'project:other-repo',
        kind: 'fact',
        domain: 'backend',
        text: 'Relative path from another repository that bulk fix-all-safe must keep.',
        files: ['crates/engine/lib.rs'],
      },
      humanCtx
    );
    const missingFixGotcha = stack.store.rememberSlip(
      { kind: 'gotcha', domain: 'backend', text: 'Connection pool stalls during failover without explicit keepalive.' },
      humanCtx
    );
    const dupA = stack.store.rememberSlip(
      { kind: 'decision', domain: 'ops', text: 'Always rotate signing keys every ninety days for production tokens.', rationale: 'Limits blast radius.' },
      humanCtx
    );
    const dupB = stack.store.rememberSlip(
      { kind: 'decision', domain: 'ops', text: 'Always rotate signing keys every ninety days for production tokens now.', rationale: 'Reduces exposure window.' },
      humanCtx
    );

    // Simulate missing current_fts table in engineering vault -> runAudit must report BRAIN-008 instead of throwing, and rebuild-fts must recover it
    const engMeta = stack.store.listVaults({ sessionContext: humanCtx }).find((v) => v.name === 'engineering');
    const engDbPath = path.join(dataDir, 'vaults', `${engMeta.vaultId}.db`);
    const rawEng = openSqlite(engDbPath);
    try {
      rawEng.exec('DROP TABLE current_fts;');
    } finally {
      rawEng.close();
    }
    const auditBefore = stack.store.runAudit({ ctx: humanCtx, workspaceRoot: fakeWorkspace });
    assert.ok(auditBefore.findings.some((f) => f.ruleId === 'BRAIN-008'), 'Missing current_fts must surface as BRAIN-008');
    assert.ok(auditBefore.findings.some((f) => f.ruleId === 'BRAIN-002'), 'Low-signal slip must surface as BRAIN-002');
    assert.ok(auditBefore.findings.some((f) => f.ruleId === 'BRAIN-006'), 'Broken workspace file must surface as BRAIN-006');
    assert.ok(auditBefore.findings.some((f) => f.ruleId === 'BRAIN-003'), 'Gotcha without fix must surface as BRAIN-003');

    const promptRes = stack.store.buildHygieneAgentPrompt({ ctx: humanCtx });
    assert.ok(promptRes.findingCount >= 1);
    assert.ok(
      promptRes.prompt.includes(`slipdex edit ${missingFixGotcha.slip.id} --vault engineering --if-rev 1 --fix`),
      'Agent fix prompt must emit actionable CLI edit command with exact headRev'
    );

    // Bulk fix-all-safe WITHOUT workspaceRoot must NOT strip project:other-repo relative files
    const bulkSafe = stack.store.applyHygieneFix({
      action: 'fix-all-safe',
      ctx: { actor: 'human', sessionId: 'h-v042', harness: 'web-ui', env },
    });
    assert.ok(bulkSafe.details.ftsRebuilt >= 1, 'fix-all-safe must rebuild dropped FTS table');
    assert.equal(bulkSafe.details.lowSignalArchived, 1, 'fix-all-safe must archive low-signal slip');
    const otherAfterBulk = stack.store.getSlip('project:other-repo', otherProjSlip.slip.id, humanCtx).slip;
    assert.deepEqual(otherAfterBulk.files, ['crates/engine/lib.rs'], 'Bulk fix-all-safe without workspaceRoot must preserve other project relative paths');
    assert.equal(stack.store.getSlip('engineering', lowSig.slip.id, humanCtx).slip.state, 'archived');

    // Explicit prune-broken-files with workspaceRoot strips only the missing path and preserves append-only revision history
    const pruneRes = stack.store.applyHygieneFix({
      action: 'prune-broken-files',
      vault: 'engineering',
      slipId: brokenFileSlip.slip.id,
      ctx: humanCtx,
    });
    assert.equal(pruneRes.fixedCount, 1);
    const prunedSlip = stack.store.getSlip('engineering', brokenFileSlip.slip.id, humanCtx).slip;
    assert.deepEqual(prunedSlip.files, ['src/valid.mjs']);
    assert.equal(prunedSlip.headRev, 2, 'Doctor file prune must append a new revision rather than mutating in place');

    // Supersede duplicate
    const supRes = stack.store.applyHygieneFix({
      action: 'supersede-duplicate',
      vault: 'engineering',
      slipId: dupA.slip.id,
      duplicateId: dupB.slip.id,
      ctx: humanCtx,
    });
    assert.equal(supRes.fixedCount, 1);
    assert.equal(stack.store.getSlip('engineering', dupB.slip.id, humanCtx).slip.state, 'superseded');

    // 3. Corrupted duplicate Cursor slipdex.mdc self-heals on slipdex init (and installs hookless pack block in .codex/AGENTS.md)
    const corruptedCursorPath = path.join(fakeHome, '.cursor', 'rules', 'slipdex.mdc');
    fs.writeFileSync(
      corruptedCursorPath,
      [
        '---',
        'description: Slipdex memory',
        'alwaysApply: true',
        '---',
        '## Slipdex Dynamic Memory Protocol',
        'Legacy duplicated text above marker.',
        '<!-- slipdex:protocol:start -->',
        '## Slipdex Memory (`slipdex`)',
        'Marker block.',
        '<!-- slipdex:protocol:end -->',
      ].join('\n'),
      'utf8'
    );
    runOnboardInit({ homeDir: fakeHome, dataDir, configureMcp: false, installDesktop: false, env });
    const healedCursor = fs.readFileSync(corruptedCursorPath, 'utf8');
    assert.equal(healedCursor.includes('Legacy duplicated text above marker'), false, 'slipdex init must remove legacy duplicated Cursor protocol text');
    assert.equal((healedCursor.match(/<!-- slipdex:protocol:start -->/g) || []).length, 1);

    // 4. Hookless consented identity line auto-sync + instant strip on card_enabled=0
    stack.profileStore.setCardEnabled(true, { actor: 'human', sessionId: 'h-v042' });
    stack.profileStore.setField('name', 'Ada Lovelace', { actor: 'human', sessionId: 'h-v042', shareWithAgents: true });
    stack.profileStore.setField('routine', 'Weekday classes 09:00-15:00', { actor: 'human', sessionId: 'h-v042', shareWithAgents: true });
    const codexAgentsAfterOn = fs.readFileSync(path.join(fakeHome, '.codex', 'AGENTS.md'), 'utf8');
    assert.ok(codexAgentsAfterOn.includes('Consented user identity:'), 'Hookless AGENTS.md must receive consented identity summary');
    assert.ok(codexAgentsAfterOn.includes('Ada Lovelace'));

    // Importing AGENTS.md after slipdex init must strip managed slipdex:protocol and slipdex:packs blocks
    const codexReimport = importExternal({
      store: stack.store,
      profileStore: stack.profileStore,
      sourcePath: path.join(fakeHome, '.codex', 'AGENTS.md'),
      format: 'codex',
      vault: 'engineering',
      dryRun: true,
      ctx: { actor: 'import', sessionId: 'import-codex-managed', harness: 'codex', env },
    });
    const previewJson = JSON.stringify(codexReimport.preview || []);
    assert.equal(previewJson.includes('Ada Lovelace'), false, 'Managed slipdex:packs identity line must never be self-imported');
    assert.equal(previewJson.includes('Slipdex Memory'), false, 'Managed slipdex:protocol block must never be self-imported');

    // Prune-broken-files must never mutate already-archived slips
    const archivedBroken = stack.store.rememberSlip(
      { kind: 'fact', domain: 'backend', text: 'Archived slip with missing file ref.', files: ['src/never-existed.mjs'] },
      humanCtx
    );
    stack.store.archiveSlip('engineering', archivedBroken.slip.id, { ifRev: 1 }, humanCtx);
    const pruneArchivedRes = stack.store.applyHygieneFix({
      action: 'prune-broken-files',
      vault: 'engineering',
      slipId: archivedBroken.slip.id,
      ctx: humanCtx,
    });
    assert.equal(pruneArchivedRes.fixedCount, 0, 'prune-broken-files must ignore archived slips');
    assert.equal(stack.store.getSlip('engineering', archivedBroken.slip.id, humanCtx).slip.headRev, 2);

    stack.profileStore.setCardEnabled(false, { actor: 'human', sessionId: 'h-v042' });
    const codexAgentsAfterOff = fs.readFileSync(path.join(fakeHome, '.codex', 'AGENTS.md'), 'utf8');
    assert.equal(codexAgentsAfterOff.includes('Ada Lovelace'), false, 'Disabling Identity Card must strip consented identity from hookless AGENTS.md immediately');

    // 5. Authenticated Studio API (i18n.js, settings PATCH + OTR block, discover, hygiene/fix, hygiene/prompt, maintenance/clean)
    studio = await startStudioServer({
      store: stack.store,
      profileStore: stack.profileStore,
      sealedStore: stack.sealedStore,
      leaseManager: stack.leaseManager,
      port: 0,
      demo: false,
      env,
      allowHostSessions: false,
    });
    const validHost = `127.0.0.1:${studio.port}`;
    const baseUrl = `http://${validHost}`;
    const apiReq = (reqPath, opts = {}) =>
      rawHttpRequest({ port: studio.port, path: reqPath, ...opts, headers: { host: validHost, ...(opts.headers || {}) } });

    const i18nRes = await apiReq('/i18n.js');
    assert.equal(i18nRes.status, 200);
    assert.ok(i18nRes.text.includes('__SLIPDEX_I18N__'), '/i18n.js must serve bilingual dictionary bundle');

    const exchange = await apiReq('/api/v1/session/exchange', {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ code: studio.bootstrapCode }),
    });
    assert.equal(exchange.status, 200, exchange.text);
    const { token } = parseJsonSafe(exchange.text);
    const setCookieHeader = String(exchange.headers['set-cookie']?.[0] || '');
    assert.ok(setCookieHeader.includes('slipdex_sid=') && setCookieHeader.includes('HttpOnly') && setCookieHeader.includes('SameSite=Strict'),
      'Session exchange must set HttpOnly SameSite=Strict cookie for omnibox revisit');
    const sidCookie = setCookieHeader.split(';')[0];
    const cookieRevisit = await apiReq('/api/v1/bootstrap', { headers: { cookie: sidCookie } });
    assert.equal(cookieRevisit.status, 200, 'Same-origin browser revisit with HttpOnly cookie must resume session');
    const crossSiteBlocked = await apiReq('/api/v1/bootstrap', { headers: { cookie: sidCookie, 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSiteBlocked.status, 401, 'Cross-site cookie fetch must be rejected');
    const readHeaders = { authorization: `Bearer ${token}` };
    const authHeaders = { origin: baseUrl, authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    const patchSettings = await apiReq('/api/v1/settings', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ uiLanguage: 'tr', packAutoSync: false, graphPrefs: { orbStyle: 'glass', nodeScale: 1.25, haloScale: 1.4 } }),
    });
    assert.equal(patchSettings.status, 200, patchSettings.text);
    const savedSettings = parseJsonSafe(patchSettings.text);
    assert.equal(savedSettings.uiLanguage, 'tr');
    assert.equal(savedSettings.packAutoSync, false);
    assert.equal(savedSettings.memoryLanguage, 'en', 'PATCH settings must preserve untouched memoryLanguage');
    assert.equal(savedSettings.graphPrefs.orbStyle, 'glass');
    assert.equal(savedSettings.graphPrefs.haloScale, 1.4);

    // OTR must block PATCH /api/v1/settings
    const otrOn = await apiReq('/api/v1/session/off-the-record', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(otrOn.status, 200, otrOn.text);
    const blockedSettings = await apiReq('/api/v1/settings', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ uiLanguage: 'en' }),
    });
    assert.equal(blockedSettings.status, 403, 'OTR must block settings writes');
    await apiReq('/api/v1/session/off-the-record', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ enabled: false }),
    });

    const apiDiscover = await apiReq('/api/v1/interop/discover', { headers: readHeaders });
    assert.equal(apiDiscover.status, 200, apiDiscover.text);
    const liveSources = parseJsonSafe(apiDiscover.text).sources;
    assert.ok(liveSources.length >= 5);
    assert.equal(liveSources.some((s) => s.id === 'harvest-sessions'), false, 'Isolated home discovery must not leak real host sessions');

    // Live --demo mode must never leak real host filesystem paths on /api/v1/interop/discover
    const demoStudio = await startStudioServer({
      store: stack.store,
      profileStore: stack.profileStore,
      sealedStore: stack.sealedStore,
      leaseManager: stack.leaseManager,
      port: 0,
      demo: true,
      env,
      allowHostSessions: false,
    });
    try {
      const demoHost = `127.0.0.1:${demoStudio.port}`;
      const demoEx = await rawHttpRequest({
        port: demoStudio.port,
        method: 'POST',
        path: '/api/v1/session/exchange',
        headers: { host: demoHost, origin: `http://${demoHost}`, 'content-type': 'application/json' },
        body: JSON.stringify({ code: demoStudio.bootstrapCode }),
      });
      const demoToken = parseJsonSafe(demoEx.text).token;
      const demoDisc = await rawHttpRequest({
        port: demoStudio.port,
        method: 'GET',
        path: '/api/v1/interop/discover',
        headers: { host: demoHost, authorization: `Bearer ${demoToken}` },
      });
      assert.equal(demoDisc.status, 200, demoDisc.text);
      assert.equal(demoDisc.text.includes(fakeHome), false, 'Live --demo discover must never expose host home paths');
      assert.ok(demoDisc.text.includes('~/.claude/CLAUDE.md'), 'Live --demo discover must return synthetic sample paths');
    } finally {
      await demoStudio.close();
    }

    const apiPrompt = await apiReq('/api/v1/hygiene/prompt', { headers: readHeaders });
    assert.equal(apiPrompt.status, 200, apiPrompt.text);
    assert.ok(parseJsonSafe(apiPrompt.text).findingCount >= 1);

    // 6. Cleanup & Full Reset safety: rejects missing confirmation / agent actor, backs up, preserves sealed + profile, keeps IDs strictly monotonic
    assert.throws(
      () => stack.store.cleanWorkspace({ scope: 'all', confirmReset: false, ctx: humanCtx }),
      (err) => err.code === 'RESET_CONFIRMATION_REQUIRED'
    );
    assert.throws(
      () => stack.store.cleanWorkspace({ scope: 'all', confirmReset: true, ctx: { actor: 'agent', sessionId: 'a1' } }),
      (err) => err.code === 'RESET_CONFIRMATION_REQUIRED'
    );

    // Seed sealed-journal entry to prove full reset never touches protected vaults
    stack.sealedStore.initialize('v042-sealed-passphrase-123!');
    const sealedAdded = stack.sealedStore.append('Private note that must survive full reset intact.');
    assert.ok(sealedAdded.receipt);

    const prevMaxId = Math.max(dupA.slip.id, dupB.slip.id, brokenFileSlip.slip.id, missingFixGotcha.slip.id);
    const cleanAllRes = await apiReq('/api/v1/maintenance/clean', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ scope: 'all', createBackup: true, confirmReset: true }),
    });
    assert.equal(cleanAllRes.status, 200, cleanAllRes.text);
    const resetReport = parseJsonSafe(cleanAllRes.text);
    assert.equal(resetReport.ok, true);
    assert.ok(resetReport.backupDir && fs.existsSync(resetReport.backupDir), 'Full reset must create backup directory');
    assert.deepEqual(resetReport.preservedVaults.sort(), ['personal-profile', 'sealed-journal']);
    assert.equal(stack.store.listSlips({ vault: 'engineering', state: 'active', ctx: humanCtx }).items.length, 0);

    // Protected vaults remain completely intact
    assert.equal(stack.profileStore.getHumanView().fields.name?.value, 'Ada Lovelace');
    assert.equal(stack.sealedStore.unlockAndRead('v042-sealed-passphrase-123!').length, 1);

    // Post-reset new slip ID must be strictly greater than pre-reset max ID (zero ID reuse!)
    const postResetSlip = stack.store.rememberSlip(
      { kind: 'fact', domain: 'engineering', text: 'Fresh slip created after full reset.' },
      humanCtx
    );
    assert.ok(
      postResetSlip.slip.id > prevMaxId,
      `Post-reset slip ID (${postResetSlip.slip.id}) must exceed pre-reset max ID (${prevMaxId}) to prevent stale reference collisions`
    );
  } finally {
    if (studio) await studio.close();
    if (stack) stack.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('20. v0.4.3 Field-Report Hardening: write-time conflict detection, pack-read decay protection, compaction radar/PreCompact, clean auto-titles, and tentative/TTL BRAIN-009 hygiene', async () => {
  const tmp = makeTempDir('slipdex-v043-');
  const dataDir = path.join(tmp, 'data');
  const fakeHome = path.join(tmp, 'home');
  const repoDir = path.join(tmp, 'demo-service');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const stack = createStack(dataDir);
  const humanCtx = { actor: 'human', sessionId: 'h-v043', harness: 'cli' };
  const agentCtx = { actor: 'agent', sessionId: 'a-v043', harness: 'antigravity' };

  try {
    // 1. [P2] Auto-title clean clause/word truncation & balanced delimiters (no unclosed "(" or dangling "+")
    const noisyText =
      'Always use transactional outbox publishing across distributed payment workers (including retry backoff + dead-letter queue routing and idempotency keys)';
    const derived = synthesizeTitle(noisyText);
    assert.ok(derived.length <= 96, `Derived title must be <= 96 chars (got ${derived.length}: ${derived})`);
    assert.equal(derived.includes('('), false, `Must not leave an unclosed parenthesis in truncated title: "${derived}"`);
    assert.equal(/[+\-:/|&]$/.test(derived.replace(/\.+$/, '')), false, `Must not end with dangling operator: "${derived}"`);
    assert.equal(derived.endsWith('...'), true, `Truncated single-clause title should append clean "...": "${derived}"`);

    const nestedOpeners = '(alpha (beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega';
    const derivedNested = synthesizeTitle(nestedOpeners);
    assert.equal(derivedNested.includes('('), false, `Nested unmatched openers must be stripped cleanly: "${derivedNested}"`);
    assert.ok(derivedNested.length <= 96);

    const quoteInsideParens =
      'Always use (primary `alpha` and `beta) for production workloads across all clusters and services in this environment';
    const derivedQuoteParens = synthesizeTitle(quoteInsideParens);
    assert.equal(derivedQuoteParens.includes('('), false, `Quote stripping must never leave unclosed '(': "${derivedQuoteParens}"`);
    assert.equal(synthesizeTitle('('.repeat(100)), 'Untitled slip', 'Pure delimiter junk must fall back safely to Untitled slip');

    const balancedClause = 'Use keyset cursor pagination on audit tables. Never run deep OFFSET scans above one hundred thousand rows in production.';
    assert.equal(
      synthesizeTitle(balancedClause),
      'Use keyset cursor pagination on audit tables',
      'Clean first sentence boundary should be preferred without ellipsis'
    );

    // 2. [P1] Generic write-time conflict detection prioritizing pinned slips in same vault (zero hardcoded keywords)
    const pinnedPref = stack.store.rememberSlip(
      {
        kind: 'preference',
        domain: 'backend',
        text: 'Always use sequential blocking batch flush for event pipeline exports.',
        tags: ['pipeline', 'exports', 'batch'],
        pinned: true,
      },
      humanCtx
    );
    assert.deepEqual(pinnedPref.potentialConflicts, [], 'First slip in domain must report zero potentialConflicts');

    const opposingDecision = stack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'backend',
        text: 'Never use sequential blocking batch flush for event pipeline exports; switch to streaming async chunks.',
        rationale: 'Cuts p99 flush latency by 4x under load.',
        tags: ['pipeline', 'exports', 'streaming'],
      },
      agentCtx
    );
    assert.ok(
      Array.isArray(opposingDecision.potentialConflicts) && opposingDecision.potentialConflicts.length >= 1,
      'Opposing decision in same domain must return structured potentialConflicts'
    );
    const topConflict = opposingDecision.potentialConflicts[0];
    assert.equal(topConflict.id, pinnedPref.slip.id, 'Pinned conflicting preference must rank first');
    assert.equal(topConflict.pinned, true);
    assert.equal(topConflict.domain, 'backend');
    assert.equal(topConflict.rev, 1);
    assert.ok(topConflict.score >= 0.42, `Expected conflict score >= 0.42, got ${topConflict.score}`);
    assert.ok(topConflict.suggestedCommand.includes(`slipdex supersede ${pinnedPref.slip.id}`));

    // Unrelated slip in another domain must NOT trigger false-positive conflicts
    const unrelatedSlip = stack.store.rememberSlip(
      {
        kind: 'fact',
        domain: 'graphics',
        text: 'WebGPU compute shaders align storage buffer offsets to 256 bytes.',
        tags: ['webgpu', 'shaders'],
      },
      agentCtx
    );
    assert.deepEqual(unrelatedSlip.potentialConflicts, [], 'Unrelated domain/topic write must produce zero potentialConflicts');

    // Verify CLI human output surfaces [potential-conflict] warning line and MCP returns potentialConflicts JSON
    const cliConflict = spawnSync(
      process.execPath,
      [
        SLIPDEX_BIN,
        'decision',
        'Avoid sequential blocking batch flush in event pipeline exports and use chunked streams.',
        '--domain',
        'backend',
        '--tags',
        'pipeline,exports',
        '--data-dir',
        dataDir,
      ],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(cliConflict.status, 0, cliConflict.stderr);
    assert.ok(
      cliConflict.stdout.includes('[potential-conflict]'),
      `CLI write must print [potential-conflict] warning line:\n${cliConflict.stdout}`
    );

    const mcpConflictRes = await runMcpRequests(stack, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'slipdex_remember',
          arguments: {
            kind: 'decision',
            domain: 'backend',
            text: 'Disable sequential blocking batch flush in event pipeline exports.',
            tags: ['pipeline', 'exports'],
            tentative: true,
            ttl: '7d',
          },
        },
      },
    ]);
    const mcpWritePayload = parseJsonSafe(mcpConflictRes[1].result.content[0].text);
    assert.equal(mcpWritePayload.slip.tentative, true);
    assert.equal(mcpWritePayload.slip.confidence, 0.6);
    assert.ok(Number.isInteger(mcpWritePayload.slip.expiresAt) && mcpWritePayload.slip.expiresAt > Date.now());
    assert.ok(
      mcpWritePayload.potentialConflicts.some((c) => c.id === pinnedPref.slip.id),
      'MCP slipdex_remember must return potentialConflicts against active pinned slip'
    );

    // 3. [P2] Tentative plans, TTL expiry, and BRAIN-009 hygiene audit + actionable agent fix prompt
    const tentativeOld = stack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'deploy',
        text: 'Try canary rollout across blue-green cluster nodes during initial staging tests.',
        rationale: 'Provisional rollout plan before production metrics arrive.',
        tags: ['rollout', 'cluster', 'canary'],
        tentative: true,
        ttl: '14d',
      },
      agentCtx
    );
    assert.equal(tentativeOld.slip.tentative, true);
    assert.equal(tentativeOld.slip.confidence, 0.6, '--tentative without explicit confidence must default to 0.6');
    assert.ok(tentativeOld.slip.expiresAt > Date.now() + 13 * 86_400_000);

    // Age tentativeOld by 2 hours and record a newer locked decision in the same domain with overlapping tags
    const engMeta = stack.store.listVaults({ sessionContext: humanCtx }).find((v) => v.name === 'engineering');
    const engDbPath = path.join(dataDir, 'vaults', `${engMeta.vaultId}.db`);
    const now = Date.now();
    const expiredTs = now - 3_600_000;
    const rawEng = openSqlite(engDbPath);
    try {
      rawEng.prepare('UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?').run(
        now - 7_200_000,
        now - 7_200_000,
        tentativeOld.slip.id
      );
    } finally {
      rawEng.close();
    }

    const lockedNewer = stack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'deploy',
        text: 'Adopt immutable rolling blue-green cluster rollout for production releases.',
        rationale: 'Verified zero-downtime cutover across 10 staging runs.',
        tags: ['rollout', 'cluster', 'canary'],
      },
      humanCtx
    );
    assert.equal(lockedNewer.slip.tentative, false);

    // Verify TTL slip persisted tentative + future expiresAt inside immutable memory_revisions and is NOT prematurely flagged expired
    const expiringSlip = stack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'experiments',
        text: 'Temporary feature flag routing experiment for telemetry sampling.',
        rationale: 'Expires after 24h benchmark.',
        tags: ['telemetry', 'experiment'],
        tentative: true,
        ttl: '1h',
      },
      agentCtx
    );
    const rawEng2 = openSqlite(engDbPath);
    try {
      const revRow = rawEng2
        .prepare('SELECT body_json FROM memory_revisions WHERE memory_id = ? AND rev = 1')
        .get(expiringSlip.slip.id);
      const parsedBody = JSON.parse(revRow.body_json);
      assert.equal(parsedBody.tentative, true, 'memory_revisions JSON must persist tentative flag');
      assert.ok(
        Number.isInteger(parsedBody.expiresAt) && parsedBody.expiresAt > now,
        'memory_revisions JSON must persist future expiresAt timestamp from --ttl'
      );
    } finally {
      rawEng2.close();
    }

    const alreadyExpired = stack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'experiments',
        text: 'Expired provisional benchmark experiment awaiting cleanup.',
        rationale: 'Short-lived spike.',
        tags: ['spike'],
        tentative: true,
        expiresAt: expiredTs,
      },
      agentCtx
    );

    const audit009 = stack.store.runAudit({ ctx: humanCtx });
    const brain009Findings = audit009.findings.filter((f) => f.ruleId === 'BRAIN-009');
    assert.ok(
      brain009Findings.some((f) => f.source === `engineering#${tentativeOld.slip.id}` && /tentative decision overlaps newer/i.test(f.message)),
      `Expected BRAIN-009 overshadowed tentative decision finding for engineering#${tentativeOld.slip.id}`
    );
    assert.ok(
      brain009Findings.some((f) => f.source === `engineering#${alreadyExpired.slip.id}` && /TTL slip expired/i.test(f.message)),
      `Expected BRAIN-009 expired TTL finding for engineering#${alreadyExpired.slip.id}`
    );
    assert.equal(
      brain009Findings.some((f) => f.source === `engineering#${expiringSlip.slip.id}`),
      false,
      'Unexpired future TTL slip must NOT be falsely flagged by BRAIN-009'
    );
    const hygienePrompt009 = stack.store.buildHygieneAgentPrompt({ ctx: humanCtx });
    assert.ok(
      hygienePrompt009.prompt.includes('BRAIN-009'),
      'Hygiene agent prompt must include BRAIN-009 cleanup instructions'
    );

    // Invalid TTL must exit 2 with INVALID_TTL
    const badTtlCli = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'decision', 'Bad ttl duration test', '--domain', 'deploy', '--ttl', 'forever', '--data-dir', dataDir],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(badTtlCli.status, 2, 'Invalid --ttl must exit 2');

    // 4. [P1] read_file pack-read decay protection: active compiled pack-head slips with hitCount=0 & age > 90d MUST NOT be archived as stale!
    syncMemoryPacks({ store: stack.store, ctx: humanCtx });
    const oldTs = now - 120 * 86_400_000;
    const rawEng3 = openSqlite(engDbPath);
    try {
      // Backdate unrelatedSlip (compiled into packs/graphics.md, hit_count=0, unpinned) AND pinnedPref
      rawEng3.prepare('UPDATE memories SET created_at = ?, updated_at = ?, last_accessed_at = NULL, hit_count = 0 WHERE id = ?').run(
        oldTs,
        oldTs,
        unrelatedSlip.slip.id
      );
      rawEng3.prepare('UPDATE memories SET created_at = ?, updated_at = ?, last_accessed_at = NULL, hit_count = 0 WHERE id = ?').run(
        oldTs,
        oldTs,
        pinnedPref.slip.id
      );
    } finally {
      rawEng3.close();
    }

    // Create an aged slip in a gated (non-pack) vault that SHOULD still be flagged as dormant & archived when stale
    stack.store.ensureVault('private-archive-test', { mode: 'on-demand', encryptionTier: 'gated' }, humanCtx);
    const nonPackAged = stack.store.rememberSlip(
      {
        vault: 'private-archive-test',
        kind: 'fact',
        domain: 'misc',
        text: 'Aged unpinned slip in gated non-pack vault with zero recall hits.',
      },
      humanCtx
    );
    const gatedMeta = stack.store.listVaults({ sessionContext: humanCtx }).find((v) => v.name === 'private-archive-test');
    const gatedDbPath = path.join(dataDir, 'vaults', `${gatedMeta.vaultId}.db`);
    const rawGated = openSqlite(gatedDbPath);
    try {
      rawGated.prepare('UPDATE memories SET created_at = ?, updated_at = ?, last_accessed_at = NULL, hit_count = 0 WHERE id = ?').run(
        oldTs,
        oldTs,
        nonPackAged.slip.id
      );
    } finally {
      rawGated.close();
    }

    const staleReport = stack.store.runAuditStale({ staleDays: 90, ctx: humanCtx });
    assert.ok(staleReport.packProtectedCount >= 1, 'runAuditStale must report packProtectedCount >= 1');
    assert.ok(typeof staleReport.hitCountNote === 'string' && staleReport.hitCountNote.includes('read_file'));
    assert.equal(
      staleReport.dormantEntries.some((d) => d.vault === 'engineering' && d.id === unrelatedSlip.slip.id),
      false,
      'Active compiled pack-head slip must NOT be flagged dormant despite hitCount === 0'
    );
    assert.equal(
      staleReport.dormantEntries.some((d) => d.vault === 'engineering' && d.id === pinnedPref.slip.id),
      false,
      'Pinned slip must NOT be flagged dormant despite hitCount === 0'
    );
    const gatedStaleReport = stack.store.runAuditStale({
      vault: 'private-archive-test',
      staleDays: 90,
      ctx: humanCtx,
    });
    assert.equal(
      gatedStaleReport.dormantEntries.some((d) => d.vault === 'private-archive-test' && d.id === nonPackAged.slip.id && d.reason === 'dormant'),
      true,
      'Non-pack aged unpinned slip with hitCount === 0 must still be detected as dormant when auditing that vault'
    );
    assert.equal(
      staleReport.dormantEntries.some((d) => d.vault === 'engineering' && d.id === alreadyExpired.slip.id && d.reason === 'ttl-expired'),
      true,
      'Explicitly expired TTL slip must still be eligible for stale cleanup even if compiled into a pack'
    );

    const staleClean = stack.store.cleanWorkspace({ scope: 'stale', ctx: humanCtx });
    assert.ok(staleClean.skippedPackProtectedCount >= 1, 'cleanWorkspace(stale) must report skippedPackProtectedCount');
    assert.equal(
      stack.store.getSlip('engineering', unrelatedSlip.slip.id, humanCtx).slip.state,
      'active',
      'Pack-protected slip must remain active after stale cleanup'
    );
    assert.equal(
      stack.store.getSlip('engineering', alreadyExpired.slip.id, humanCtx).slip.state,
      'archived',
      'Expired TTL unpinned slip must be archived by stale cleanup'
    );
    // Explicit stale cleanup on gated non-pack vault must archive the dormant slip
    const gatedClean = stack.store.cleanWorkspace({ scope: 'stale', vault: 'private-archive-test', ctx: humanCtx });
    assert.equal(gatedClean.archivedCount, 1);
    assert.equal(
      stack.store.getSlip('private-archive-test', nonPackAged.slip.id, humanCtx).slip.state,
      'archived',
      'Non-pack dormant slip must be archived by explicit stale cleanup'
    );

    // 5. [P2] Compaction resilience: `radar --compact`, `PreCompact` / `source=compact` hooks, and onboarding hook registration
    const compactRadar = buildMemoryRadar({
      store: stack.store,
      profileStore: stack.profileStore,
      cwd: repoDir,
      compact: true,
      ctx: agentCtx,
    });
    assert.equal(compactRadar.compact, true);
    assert.ok(compactRadar.markdown.startsWith('[Slipdex Memory Radar (compact)]'));
    assert.ok(compactRadar.markdown.includes('Pinned:'), 'Compact radar must preserve pinned preferences');
    assert.ok(compactRadar.markdown.includes('Packs (read_file'), 'Compact radar must preserve pack paths');
    assert.ok(compactRadar.markdown.includes('.md'), `Compact radar must list concrete .md pack filenames:\n${compactRadar.markdown}`);
    assert.equal(compactRadar.markdown.includes(', ,'), false, `Compact radar must never emit empty pack slots:\n${compactRadar.markdown}`);
    assert.ok(
      compactRadar.estimatedTokens <= 140,
      `Compact radar must stay strictly <= 140 tokens (got ${compactRadar.estimatedTokens})`
    );

    // 6. Pass-B Hardening Regressions (P1 #1..#6):
    // 6a. Hobby-redirect tag-scoped lease isolation in detectPotentialConflictsOnWrite
    stack.store.ensureVault('hobby', { mode: 'on-demand', encryptionTier: 'gated' }, humanCtx);
    const privateHobby = stack.store.rememberSlip(
      {
        vault: 'hobby',
        kind: 'preference',
        domain: 'hobby',
        text: 'Always practice acoustic fingerpicking daily for thirty minutes.',
        tags: ['private'],
        pinned: true,
      },
      humanCtx
    );
    stack.leaseManager.grantLease({
      vault: 'hobby',
      sessionId: 'sess-hobby-lease',
      scope: 'read-write',
      allowedTags: ['guitar'],
      ttlMs: 60_000,
      actor: 'human',
    });
    const hobbyRedirectWrite = stack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'hobby',
        text: 'Never practice acoustic fingerpicking daily for thirty minutes.',
        tags: ['guitar'],
      },
      { actor: 'agent', sessionId: 'sess-hobby-lease', harness: 'codex' }
    );
    assert.equal(hobbyRedirectWrite.vault, 'hobby');
    assert.equal(
      hobbyRedirectWrite.potentialConflicts.some((c) => c.id === privateHobby.slip.id),
      false,
      'Hobby-redirect conflict detection must enforce read lease filterTags and never leak private slips'
    );

    // 6b. CLI `edit --no-tentative` / `--ttl none` + `supersede` tentative/ttl & confidence reset
    const promoSlip = stack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'release',
        text: 'Evaluate temporary canary traffic weighting at five percent.',
        rationale: 'Provisional canary test.',
        tags: ['canary-promo'],
        tentative: true,
        ttl: '7d',
      },
      humanCtx
    );
    assert.equal(promoSlip.slip.tentative, true);
    assert.equal(promoSlip.slip.confidence, 0.6);
    assert.ok(promoSlip.slip.expiresAt > Date.now());

    const cliEditPromote = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'edit', String(promoSlip.slip.id), '--if-rev', '1', '--no-tentative', '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(cliEditPromote.status, 0, cliEditPromote.stderr);
    const promoted = parseJsonSafe(cliEditPromote.stdout).slip;
    assert.equal(promoted.tentative, false, 'edit --no-tentative must clear tentative flag');
    assert.equal(promoted.confidence, 0.9, 'edit --no-tentative must restore provisional confidence 0.6 -> 0.9');
    assert.equal(promoted.expiresAt, null, 'edit --no-tentative must clear temporary expiresAt');

    const cliBadEditTtl = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'edit', String(promoSlip.slip.id), '--if-rev', '2', '--ttl', 'bogus', '--data-dir', dataDir],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(cliBadEditTtl.status, 2, 'edit --ttl bogus must exit 2');

    // Supersede finalized -> provisional (--tentative --ttl) and provisional -> finalized (restores 0.9)
    const supProvCli = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'supersede', String(promoSlip.slip.id), 'Provisional second rollout wave', '--tentative', '--ttl', '3d', '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(supProvCli.status, 0, supProvCli.stderr);
    const supProv = parseJsonSafe(supProvCli.stdout).newSlip;
    assert.equal(supProv.tentative, true);
    assert.equal(supProv.confidence, 0.6);
    assert.ok(supProv.expiresAt > Date.now());

    const supFinalCli = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'supersede', String(supProv.id), 'Final locked rollout wave policy', '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(supFinalCli.status, 0, supFinalCli.stderr);
    const supFinal = parseJsonSafe(supFinalCli.stdout).newSlip;
    assert.equal(supFinal.tentative, false);
    assert.equal(supFinal.confidence, 0.9, 'Superseding tentative slip with finalized replacement must restore confidence to 0.9');
    assert.equal(supFinal.expiresAt, null);

    // 6c. BRAIN-009 zero false positives on unrelated decisions in same domain + pinned expired-TTL parity with audit-stale
    const orthoTentative = stack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'ortho-domain',
        text: 'Try Redis sliding window limiter for edge caching tier.',
        rationale: 'Exploratory cache test.',
        tags: ['caching'],
        tentative: true,
      },
      agentCtx
    );
    stack.store.rememberSlip(
      {
        kind: 'decision',
        domain: 'ortho-domain',
        text: 'Require Ed25519 signing keys for hardware deployment artifacts.',
        rationale: 'Strict supply-chain verification.',
        tags: ['crypto'],
        humanVerified: true,
      },
      humanCtx
    );
    const orthoAudit = stack.store.runAudit({ ctx: humanCtx });
    assert.equal(
      orthoAudit.findings.some((f) => f.ruleId === 'BRAIN-009' && f.source === `engineering#${orthoTentative.slip.id}`),
      false,
      'BRAIN-009 must not flag unrelated decisions in the same domain with 0 shared tags and 0 topical overlap'
    );

    const pinnedExpired = stack.store.rememberSlip(
      {
        kind: 'preference',
        domain: 'ortho-domain',
        text: 'Always require manual signoff before rotating root keys.',
        pinned: true,
        expiresAt: expiredTs,
      },
      humanCtx
    );
    const staleParity = stack.store.runAuditStale({ ctx: humanCtx });
    assert.equal(
      staleParity.dormantEntries.some((d) => d.vault === 'engineering' && d.id === pinnedExpired.slip.id),
      false,
      'Pinned slip with expired TTL must not appear in audit-stale dormantEntries (matching cleanWorkspace)'
    );
    assert.ok(
      stack.store.runAudit({ ctx: humanCtx }).findings.some((f) => f.ruleId === 'BRAIN-009' && f.source === `engineering#${pinnedExpired.slip.id}`),
      'runAudit BRAIN-009 must still surface expired TTL on pinned slip for human review'
    );

    const compactCli = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'radar', '--compact', '--data-dir', dataDir, '--json'],
      { encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(compactCli.status, 0, compactCli.stderr);
    const compactCliJson = parseJsonSafe(compactCli.stdout);
    assert.equal(compactCliJson.compact, true);

    stack.close();

    // Lifecycle hook: pre-compact (Antigravity + Claude Code), SessionStart(source=compact), PreInvocation(compacted=true), read-only subagent skip
    const agyPreCompact = runLifecycleHook({
      event: 'pre-compact',
      stdinText: JSON.stringify({ conversationId: 'conv-compact-1', cwd: repoDir, hookEventName: 'PreCompact' }),
      dataDir,
    });
    assert.ok(Array.isArray(agyPreCompact.injectSteps) && agyPreCompact.injectSteps.length === 1);
    assert.ok(agyPreCompact.injectSteps[0].systemMessage.systemMessage.includes('[Slipdex Memory Radar (compact)]'));

    const claudePreCompact = runLifecycleHook({
      event: 'pre-compact',
      stdinText: JSON.stringify({ session_id: 'claude-compact-1', cwd: repoDir, hook_event_name: 'PreCompact' }),
      dataDir,
    });
    assert.equal(claudePreCompact.hookSpecificOutput.hookEventName, 'PreCompact');
    assert.ok(claudePreCompact.hookSpecificOutput.additionalContext.includes('[Slipdex Memory Radar (compact)]'));

    const sessionStartCompact = runLifecycleHook({
      event: 'session-start',
      stdinText: JSON.stringify({ session_id: 'claude-compact-2', cwd: repoDir, hook_event_name: 'SessionStart', source: 'compact' }),
      dataDir,
    });
    assert.ok(sessionStartCompact.hookSpecificOutput.additionalContext.includes('[Slipdex Memory Radar (compact)]'));

    const preInvCompacted = runLifecycleHook({
      event: 'pre-invocation',
      stdinText: JSON.stringify({ conversationId: 'conv-compact-1', cwd: repoDir, invocationNum: 12, compacted: true }),
      dataDir,
    });
    assert.ok(Array.isArray(preInvCompacted.injectSteps) && preInvCompacted.injectSteps.length === 1);
    assert.ok(preInvCompacted.injectSteps[0].systemMessage.systemMessage.includes('[Slipdex Memory Radar (compact)]'));

    const readonlyPreCompact = runLifecycleHook({
      event: 'pre-compact',
      stdinText: JSON.stringify({ conversationId: 'conv-ro-compact', cwd: repoDir, subagentType: 'research' }),
      dataDir,
    });
    assert.deepEqual(readonlyPreCompact, {}, 'Read-only subagent must skip pre-compact injection');

    // Onboarding must wire PreCompact hooks for both Antigravity and Claude Code cleanly & idempotently
    const onboardCompactRes = runOnboardInit({
      clients: 'antigravity,claude-code',
      homeOverride: fakeHome,
      dataDir,
      mcp: false,
      hooks: true,
      desktop: false,
      platform: 'linux',
    });
    assert.equal(onboardCompactRes.ok, true);
    const agyHooks = JSON.parse(fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json'), 'utf8'));
    const claudeSettings = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8'));
    assert.ok(
      JSON.stringify(agyHooks['slipdex-radar']?.PreCompact || []).includes('hook pre-compact --harness antigravity'),
      'Antigravity hooks.json must include PreCompact hook under slipdex-radar'
    );
    assert.ok(
      JSON.stringify(claudeSettings.hooks.PreCompact || []).includes('hook pre-compact --harness claude-code'),
      'Claude Code settings.json must include PreCompact hook'
    );
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('slipdex CLI handoff save --out forwards confinement through store and rejects outside writes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slipdex-cli-handoff-out-'));
  const workDir = path.join(tmp, 'work');
  const outsideDir = path.join(tmp, 'outside');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  try {
    const insideOut = path.join(workDir, 'handoff.md');
    const okRun = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'handoff', 'save', '--data-dir', dataDir, '--goal', 'Verify CLI out', '--out', insideOut, '--json'],
      { cwd: workDir, encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    const okJson = parseJsonSafe(okRun.stdout);
    assert.equal(path.resolve(okJson.outPath), path.resolve(insideOut));
    assert.ok(fs.readFileSync(insideOut, 'utf8').includes('Verify CLI out'));

    const escapeOut = path.join(outsideDir, 'escape.md');
    const badRun = spawnSync(
      process.execPath,
      [SLIPDEX_BIN, 'handoff', 'save', '--data-dir', dataDir, '--goal', 'Escape attempt', '--out', escapeOut, '--json'],
      { cwd: workDir, encoding: 'utf8', env: makeCleanHumanEnv() }
    );
    assert.equal(badRun.status, 2, `Expected exit 2, got ${badRun.status}: stdout=${badRun.stdout} stderr=${badRun.stderr}`);
    assert.match(badRun.stderr, /UNSAFE_OUT_PATH/);
    assert.equal(fs.existsSync(escapeOut), false, 'Outside --out file must not be created');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('locateManagedFence only honors standalone delimiter lines and rejects ambiguous ones', () => {
  const S = '<!-- slipdex:protocol:start -->';
  const E = '<!-- slipdex:protocol:end -->';
  assert.deepEqual(locateManagedFence('plain user text', S, E), { state: 'absent' });
  assert.deepEqual(locateManagedFence(`Docs quote ${S} and ${E} inline.\n`, S, E), { state: 'absent' });
  const crlf = `intro\r\n  ${S}\r\nbody with inline ${S} quote\r\n${E}\r\ntail\r\n`;
  const located = locateManagedFence(crlf, S, E);
  assert.equal(located.state, 'ok');
  assert.equal(crlf.slice(located.start, located.end), `  ${S}\r\nbody with inline ${S} quote\r\n${E}`);
  for (const ambiguous of [
    `${S}\nno end\n`,
    `${E}\nreversed\n${S}\n`,
    `${S}\nuser rules\n${S}\nbody\n${E}\n`,
    `${S}\na\n${E}\n${S}\nb\n${E}\n`,
    `${E}\n${S}\nbody\n${E}\n`,
  ]) {
    assert.equal(locateManagedFence(ambiguous, S, E).state, 'malformed', ambiguous);
  }
});

test('workspace protocol upsert never deletes user rules around unmatched markers and stays bounded', () => {
  const tmp = makeTempDir('slipdex-fence-ws-');
  try {
    const agentsPath = path.join(tmp, 'AGENTS.md');
    const S = '<!-- slipdex:protocol:start -->';
    const E = '<!-- slipdex:protocol:end -->';

    // Orphaned start marker (end marker lost) followed by user-authored rules.
    const orphaned = `# Team\n\n${S}\nold partial block\n\n## My own rules\nNever push to main.\n`;
    fs.writeFileSync(agentsPath, orphaned, 'utf8');
    const first = injectWorkspaceAgentsProtocol(tmp);
    const second = injectWorkspaceAgentsProtocol(tmp);
    assert.equal(first.changed, false);
    assert.equal(first.skippedMalformedFence, true);
    assert.equal(second.skippedMalformedFence, true);
    assert.equal(fs.readFileSync(agentsPath, 'utf8'), orphaned, 'Malformed fence must leave the file byte-identical');

    // A stray end marker quoted in user text must not cause one more block per run.
    const quoted = `# Team\n\nOur docs quote ${E} literally.\n\n## My own rules\nNever push to main.\n`;
    fs.writeFileSync(agentsPath, quoted, 'utf8');
    const results = [1, 2, 3].map(() => injectWorkspaceAgentsProtocol(tmp));
    const finalText = fs.readFileSync(agentsPath, 'utf8');
    assert.deepEqual(results.map((r) => r.changed), [true, false, false]);
    assert.equal(finalText.split(S).length - 1, 1, 'Exactly one managed protocol block');
    assert.ok(finalText.startsWith(quoted.trimEnd()), 'User text must be preserved verbatim');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('hookless pack index refuses malformed packs fences and does not grow on stray end markers', () => {
  const tmp = makeTempDir('slipdex-fence-packs-');
  try {
    const isoHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const codexAgents = path.join(isoHome, '.codex', 'AGENTS.md');
    fs.mkdirSync(path.dirname(codexAgents), { recursive: true });
    const PS = '<!-- slipdex:packs:start -->';
    const PE = '<!-- slipdex:packs:end -->';
    const proto = '<!-- slipdex:protocol:start -->\nproto\n<!-- slipdex:protocol:end -->\n';
    const run = () => updateHooklessClientPackIndexes({ packs: [], dataDir, homeOverride: isoHome, clients: ['codex'] });

    // Stray end marker quoted before the protocol block.
    fs.writeFileSync(codexAgents, `Docs quote ${PE} literally.\n\n${proto}`, 'utf8');
    const updates = [run(), run(), run()].map((r) => r.updated);
    const grown = fs.readFileSync(codexAgents, 'utf8');
    assert.deepEqual(updates, [true, false, false], 'Pack index publishing must be idempotent');
    assert.equal(grown.split(PS).length - 1, 1, 'Exactly one managed packs block');
    assert.ok(grown.startsWith(`Docs quote ${PE} literally.`));

    // Orphaned packs start followed by user rules: file must be left untouched.
    const orphaned = `${proto}\n${PS}\n- stale entry\n\n## My own rules\nNever push to main.\n`;
    fs.writeFileSync(codexAgents, orphaned, 'utf8');
    const skipped = run();
    assert.equal(skipped.updated, false);
    assert.equal(skipped.files[0].skippedMalformedFence, true);
    assert.equal(refreshHooklessIdentityLine({ dataDir, homeOverride: isoHome }).updated, false);
    assert.equal(fs.readFileSync(codexAgents, 'utf8'), orphaned);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('corrupt decrypted profile JSON fails with a clean error that never echoes plaintext', () => {
  const tmp = makeTempDir('slipdex-profile-corrupt-');
  const dataDir = path.join(tmp, 'data');
  const stack = createStack(dataDir);
  try {
    stack.profileStore.setField('name', 'Ada Lovelace', { actor: 'human', sessionId: 'h-corrupt' });
    const profileDir = path.join(dataDir, 'profile');
    const key = fs.readFileSync(path.join(profileDir, '.profile.key'));
    // Authenticated ciphertext over non-JSON plaintext: AEAD succeeds, JSON.parse must not leak it.
    const marker = 'LEAKCANARY-7f3a private routine notes';
    const ciphertext = encryptAead(
      Buffer.from(marker, 'utf8'),
      key,
      Buffer.from('slipdex-profile-field-v1:name', 'utf8')
    );
    const raw = new DatabaseSync(path.join(profileDir, 'personal-profile.db'));
    try {
      raw.prepare('UPDATE profile_fields SET value_ciphertext = ? WHERE field = ?').run(ciphertext, 'name');
    } finally {
      raw.close();
    }

    let caught;
    try {
      stack.profileStore.getHumanView();
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'Reading a corrupt profile field must fail closed');
    assert.equal(caught.code, 'PROFILE_FIELD_CORRUPT');
    assert.equal(caught.cause, undefined, 'The JSON.parse error must not be chained');
    const surfaced = [caught.message, caught.detail, caught.stack, JSON.stringify(caught.toProblemDetails())].join('\n');
    assert.equal(surfaced.includes('LEAKCANARY'), false, 'Error output must not contain decrypted plaintext');
  } finally {
    stack.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('pack index publishing requires a valid matched protocol fence', () => {
  const tmp = makeTempDir('slipdex-fence-proto-');
  try {
    const isoHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const codexAgents = path.join(isoHome, '.codex', 'AGENTS.md');
    fs.mkdirSync(path.dirname(codexAgents), { recursive: true });
    const run = () => updateHooklessClientPackIndexes({ packs: [], dataDir, homeOverride: isoHome, clients: ['codex'] });
    const cases = {
      // Orphaned protocol start; the only end marker is quoted inline before it.
      orphanWithQuotedEnd: 'Docs quote <!-- slipdex:protocol:end --> inline.\n\n<!-- slipdex:protocol:start -->\nmy rules, end marker lost\n',
      // Standalone stray end line ahead of an otherwise valid block is ambiguous.
      strayEndLine: '<!-- slipdex:protocol:end -->\n\n<!-- slipdex:protocol:start -->\nproto\n<!-- slipdex:protocol:end -->\n',
    };
    for (const [name, text] of Object.entries(cases)) {
      fs.writeFileSync(codexAgents, text, 'utf8');
      const result = run();
      assert.equal(result.updated, false, name);
      assert.equal(result.files[0]?.skippedMalformedFence, true, name);
      assert.equal(fs.readFileSync(codexAgents, 'utf8'), text, `${name} must stay byte-identical`);
    }
    // Only quoted (inline) protocol markers: not a Slipdex-managed file, so it is not touched at all.
    const quotedOnly = 'Docs quote <!-- slipdex:protocol:start --> and <!-- slipdex:protocol:end --> inline.\n';
    fs.writeFileSync(codexAgents, quotedOnly, 'utf8');
    assert.deepEqual(run().files, []);
    assert.equal(fs.readFileSync(codexAgents, 'utf8'), quotedOnly);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('slip titles with inline packs markers cannot block consented identity revocation', () => {
  const tmp = makeTempDir('slipdex-identity-revoke-');
  const isoHome = path.join(tmp, 'home');
  const dataDir = path.join(tmp, 'data');
  const env = { ...process.env, SLIPDEX_HOME_OVERRIDE: isoHome, SLIPDEX_OFF_THE_RECORD: '' };
  const codexAgents = path.join(isoHome, '.codex', 'AGENTS.md');
  fs.mkdirSync(path.dirname(codexAgents), { recursive: true });
  const proto = '<!-- slipdex:protocol:start -->\nproto\n<!-- slipdex:protocol:end -->\n';
  fs.writeFileSync(codexAgents, `# Mine\n\n${proto}\n## My own rules\nNever push to main.\n`, 'utf8');
  const leaseManager = createLeaseManager({ dataDir });
  const profileStore = createProfileStore({ dataDir, leaseManager, env });
  const sealedStore = createSealedStore({ dataDir });
  const store = createSlipdexStore({ dataDir, leaseManager, profileStore, sealedStore });
  const human = { actor: 'human', sessionId: 'h-revoke' };
  try {
    profileStore.setCardEnabled(true, human);
    profileStore.setField('name', 'Ada Lovelace', { ...human, shareWithAgents: true });
    store.rememberSlip(
      {
        kind: 'gotcha',
        domain: 'engineering',
        title: 'Parser keeps <!-- slipdex:packs:start --> literal',
        text: 'The parser must keep <!-- slipdex:packs:start --> literal when it appears inside slip titles.',
      },
      { actor: 'human', sessionId: 'h-revoke', harness: 'web-ui' }
    );
    const packs = listMemoryPackIndex({ store });
    assert.ok(
      packs.some((p) => (p.sampleTitles || []).some((t) => t.includes('<!-- slipdex:packs:start -->'))),
      'Precondition: a pack title carries the raw marker'
    );
    updateHooklessClientPackIndexes({ packs, store, dataDir, homeOverride: isoHome, env, clients: ['codex'] });
    const published = fs.readFileSync(codexAgents, 'utf8');
    assert.ok(published.includes('Ada Lovelace'));
    assert.equal(published.includes('Parser keeps'), false, 'Slip titles stay out of always-loaded files');
    assert.equal(published.match(/^<!-- slipdex:packs:start -->$/gm).length, 1);

    const revoked = profileStore.setCardEnabled(false, human);
    assert.equal(revoked.identitySyncWarnings, undefined);
    const afterRevoke = fs.readFileSync(codexAgents, 'utf8');
    assert.equal(afterRevoke.includes('Ada Lovelace'), false, 'Revocation must remove the identity line');
    assert.ok(afterRevoke.includes('Never push to main.'));

    // A block written before escaping existed (raw inline marker in a title line) still revokes.
    profileStore.setCardEnabled(true, human);
    const legacy = `${proto}\n<!-- slipdex:packs:start -->\n### Compiled Memory Packs\n- Consented user identity: {"name":"Ada Lovelace"}\n- \`eng\` (\`/p/eng.md\`, 1 slip(s)) - Parser keeps <!-- slipdex:packs:start --> literal\n<!-- slipdex:packs:end -->\n\nNever push to main.\n`;
    fs.writeFileSync(codexAgents, legacy, 'utf8');
    assert.equal(profileStore.setCardEnabled(false, human).identitySyncWarnings, undefined);
    assert.equal(fs.readFileSync(codexAgents, 'utf8'), legacy.replace('- Consented user identity: {"name":"Ada Lovelace"}\n', ''));

    // An ambiguous block cannot be revoked safely: the file is untouched and the result says so.
    profileStore.setCardEnabled(true, human);
    const ambiguous = `${proto}\n<!-- slipdex:packs:start -->\n- Consented user identity: {"name":"Ada Lovelace"}\n\nNever push to main.\n`;
    fs.writeFileSync(codexAgents, ambiguous, 'utf8');
    const incomplete = profileStore.setCardEnabled(false, human);
    assert.equal(incomplete.cardEnabled, false);
    assert.equal(incomplete.identitySyncWarnings?.length, 1);
    assert.ok(incomplete.identitySyncWarnings[0].includes(fs.realpathSync(codexAgents)));
    assert.equal(fs.readFileSync(codexAgents, 'utf8'), ambiguous);
  } finally {
    store.close();
    profileStore.close();
    sealedStore.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('slipdex init never rewrites a Cursor rule file with malformed protocol delimiters', () => {
  const tmp = makeTempDir('slipdex-fence-cursor-');
  try {
    const isoHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const env = { ...process.env, SLIPDEX_HOME_OVERRIDE: isoHome, SLIPDEX_OFF_THE_RECORD: '' };
    const cursorRule = path.join(isoHome, '.cursor', 'rules', 'slipdex.mdc');
    fs.mkdirSync(path.dirname(cursorRule), { recursive: true });
    const malformed = '---\nalwaysApply: true\n---\n<!-- slipdex:protocol:start -->\nold block, end lost\n\n## My own rules\nNever push to main.\n';
    fs.writeFileSync(cursorRule, malformed, 'utf8');
    const report = runOnboardInit({
      clients: ['cursor'], homeOverride: isoHome, dataDir, mcp: false, hooks: false, desktop: false, platform: 'linux', env,
    });
    const cursorReport = report.clients.find((c) => c.client === 'cursor');
    assert.equal(cursorReport.skillSkippedMalformedFence, true);
    assert.equal(cursorReport.skillChanged, false);
    assert.equal(fs.readFileSync(cursorRule, 'utf8'), malformed);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
