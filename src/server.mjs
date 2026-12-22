import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  DEFAULT_UI_PORT,
  STORE_FORMAT,
  SlipdexError,
  VERSION,
  VALID_ADAPTERS,
  VALID_EDGE_KINDS,
  VALID_ENCRYPTION_TIERS,
  VALID_KINDS,
  VALID_PROFILE_FIELDS,
  VALID_VAULT_MODES,
  normalizeFiles,
  normalizeTags,
  normalizeVaultName,
  pickSlipFields,
  readSlipdexConfig,
  resolveDataPaths,
  writeSlipdexConfig,
} from './contracts.mjs';
import { CLEANUP_SCOPES, HYGIENE_FIX_ACTIONS, createSlipdexStore } from './store.mjs';
import { createProfileStore } from './profile.mjs';
import { createSealedStore } from './sealed.mjs';
import { createLeaseManager } from './leases.mjs';
import { derivePassphraseKey, zeroBuffer } from './crypto.mjs';
import { seedDemoWorkspace } from './demo-seed.mjs';
import { readStudioAssets } from './studio-assets.mjs';
import { buildMemoryRadar } from './radar.mjs';
import { canonicalPath, discoverExternalMemorySources, exportExternal, importExternal } from './interop.mjs';
import { harvestSessions } from './harvest.mjs';
import {
  compileForkCapsule,
  discoverSessions,
  distillTurnToSlip,
  readSessionTimeline,
} from './sessions.mjs';

const MAX_JSON_BODY_BYTES = 262_144;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const STUDIO_RUNTIME_FILENAME = 'studio-runtime.json';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function postMintCodeLoopback({ port, mintSecret, noOpen = false, timeoutMs = 800 }) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ noOpen: Boolean(noOpen) });
    const hostHeader = `127.0.0.1:${port}`;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/auth/mint-code',
        headers: {
          Host: hostHeader,
          Origin: `http://${hostHeader}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
          'x-slipdex-mint-secret': mintSecret,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            finish(null);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(parsed && parsed.ok && typeof parsed.url === 'string' ? parsed : null);
          } catch {
            return finish(null);
          }
        });
      }
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, timeoutMs);
    timer.unref();

    req.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    req.on('close', () => {
      clearTimeout(timer);
    });
    req.end(body);
  });
}

/**
 * Attempt to reuse a live singleton Studio process via `<dataDir>/studio-runtime.json` within `timeoutMs` (`800ms`).
 */
export async function tryReuseStudioSingleton({
  dataDir,
  dbPath,
  env = process.env,
  noOpen = false,
  requestedPort,
  offTheRecord = false,
  demo = false,
  timeoutMs = 800,
} = {}) {
  if (offTheRecord || demo) {
    return { reused: false, reason: 'ephemeral-mode' };
  }
  const { dataRoot } = resolveDataPaths({ dataDir, dbPath, env });
  const runtimePath = path.join(dataRoot, STUDIO_RUNTIME_FILENAME);
  let raw;
  try {
    raw = await fs.readFile(runtimePath, 'utf8');
  } catch {
    return { reused: false, reason: 'missing-runtime' };
  }

  let runtime;
  try {
    runtime = JSON.parse(raw);
  } catch {
    return { reused: false, reason: 'invalid-runtime-json' };
  }

  if (runtime?.offTheRecord || runtime?.demo) {
    return { reused: false, reason: 'runtime-ephemeral' };
  }

  const pid = Number(runtime?.pid);
  const port = Number(runtime?.port);
  const mintSecret = typeof runtime?.mintSecret === 'string' ? runtime.mintSecret : '';
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port < 1 || port > 65535 || mintSecret.length < 32) {
    return { reused: false, reason: 'invalid-runtime-fields' };
  }

  if (requestedPort !== undefined) {
    const targetPort = Number(requestedPort);
    if (Number.isInteger(targetPort) && targetPort > 0 && targetPort !== port) {
      return { reused: false, reason: 'port-mismatch' };
    }
  }

  if (!isPidAlive(pid)) {
    await fs.unlink(runtimePath).catch(() => null);
    return { reused: false, reason: 'dead-pid' };
  }

  const minted = await postMintCodeLoopback({ port, mintSecret, noOpen, timeoutMs });
  if (!minted) {
    return { reused: false, reason: 'mint-failed' };
  }

  return {
    reused: true,
    reusedSingleton: true,
    openedBrowser: Boolean(minted.openedBrowser),
    host: '127.0.0.1',
    port,
    url: minted.url,
    launchUrl: minted.url,
    pid: minted.pid ?? pid,
    rssBytes: minted.rssBytes ?? 0,
  };
}

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32"><rect width="32" height="32" rx="7" fill="#141619"/><path d="M7 12V7h5m8 0h5v5m0 8v5h-5m-8 0H7v-5" fill="none" stroke="#ea9e2c" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/><line x1="11" y1="12.5" x2="21" y2="12.5" stroke="#f5efe4" stroke-width="2.2" stroke-linecap="round"/><line x1="11" y1="16.5" x2="21" y2="16.5" stroke="#f5efe4" stroke-width="2.2" stroke-linecap="round"/><line x1="11" y1="20.5" x2="17.5" y2="20.5" stroke="#38c495" stroke-width="2.2" stroke-linecap="round"/></svg>`;

function applySecurityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function sendProblem(res, status, code, detail, instance = '/api/v1', extra = {}) {
  applySecurityHeaders(res);
  const traceId = crypto.randomUUID();
  const payload = {
    type: `https://slipdex.local/problems/${String(code).toLowerCase().replace(/_/g, '-')}`,
    title: String(code),
    status,
    detail: String(detail || code),
    instance,
    trace_id: traceId,
  };
  if (Array.isArray(extra.errors) && extra.errors.length > 0) {
    payload.errors = extra.errors;
  }
  if (extra.hint) {
    payload.hint = extra.hint;
  }
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/problem+json; charset=utf-8',
    'Content-Length': String(raw.byteLength),
  });
  res.end(raw);
}

/** Carry identity sync warnings from a committed profile change into the HTTP response. */
function identitySyncWarningsOf(result) {
  return result?.identitySyncWarnings?.length ? { identitySyncWarnings: result.identitySyncWarnings } : {};
}

function sendJson(res, status, payload) {
  applySecurityHeaders(res);
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(raw.byteLength),
  });
  res.end(raw);
}

function sendBytes(res, status, contentType, buf) {
  applySecurityHeaders(res);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': String(buf.byteLength),
  });
  res.end(buf);
}

/**
 * Constant-time token comparison (`SEC-020`).
 * @param {string} candidate
 * @param {string} expected
 */
function safeTokenEquals(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
  if (!candidate || !expected) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.byteLength !== b.byteLength) return false;
  return crypto.timingSafeEqual(a, b);
}

function hasForbiddenProtoKeys(value) {
  const objects = [value];
  while (objects.length) {
    const object = objects.pop();
    for (const [key, item] of Object.entries(object)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
      if (item !== null && typeof item === 'object') objects.push(item);
    }
  }
  return false;
}

async function readJsonBody(req, instance) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new SlipdexError('PAYLOAD_TOO_LARGE', `JSON payload exceeds ${MAX_JSON_BODY_BYTES} bytes`, {
        status: 413,
      });
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SlipdexError('INVALID_JSON', 'Malformed JSON request body', {
      status: 400,
      detail: `Malformed JSON payload on ${instance}`,
    });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SlipdexError('INVALID_PAYLOAD_OBJECT', 'Request body must be a JSON object', {
      status: 400,
    });
  }
  if (hasForbiddenProtoKeys(parsed)) {
    throw new SlipdexError('PROTO_POLLUTION_BLOCKED', 'Forbidden prototype key in JSON payload', {
      status: 400,
    });
  }
  return parsed;
}

/**
 * Lightweight strict schema validator (`SEC-007` / `BE-BUG-002`).
 * @param {Record<string, any>} body
 * @param {{ allowed: string[], required?: string[], rejectNull?: boolean, rules?: Record<string, (v: any) => string | null> }} spec
 */
function validateSchema(body, spec) {
  const errors = [];
  const allowedSet = new Set(spec.allowed);
  for (const key of Object.keys(body)) {
    if (!allowedSet.has(key)) {
      errors.push({ pointer: `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, detail: `Unexpected property "${key}"` });
    }
  }
  for (const reqKey of spec.required || []) {
    if (body[reqKey] === undefined || body[reqKey] === null || body[reqKey] === '') {
      errors.push({ pointer: `/${reqKey}`, detail: `Missing required property "${reqKey}"` });
    }
  }
  if (spec.rules) {
    for (const [field, checkFn] of Object.entries(spec.rules)) {
      if (body[field] !== undefined && (spec.rejectNull || body[field] !== null)) {
        const msg = checkFn(body[field]);
        if (msg) errors.push({ pointer: `/${field}`, detail: msg });
      }
    }
  }
  if (errors.length > 0) {
    throw new SlipdexError('VALIDATION_ERROR', 'Request payload failed schema validation', {
      status: 422,
      errors,
    });
  }
  return body;
}

function validateQuery(params, spec) {
  const query = Object.create(null);
  for (const [key, value] of params) {
    if (Object.hasOwn(query, key)) {
      throw new SlipdexError('VALIDATION_ERROR', 'Query parameters must be unique.', { status: 422 });
    }
    query[key] = value;
  }
  return validateSchema(query, spec);
}

const booleanField = (value) => typeof value === 'boolean' ? null : 'Expected a boolean.';
const nonEmptyString = (value) => typeof value === 'string' && value.trim() ? null : 'Expected a non-empty string.';
const slipIdField = (value) => Number.isSafeInteger(value) && value > 0 ? null : 'Expected a positive integer slip ID.';

function createWindowLimiter(limitPerMinute) {
  const buckets = new Map();
  return function checkRate(bucketKey) {
    const now = Date.now();
    const entry = buckets.get(bucketKey);
    if (!entry || now >= entry.resetAt) {
      buckets.set(bucketKey, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    entry.count += 1;
    return entry.count <= limitPerMinute;
  };
}

function buildCanvasFromGraph(graphData) {
  const domainColors = ['1', '2', '3', '4', '5', '6'];
  const domains = [...new Set((graphData.nodes || []).map((n) => n.domain || 'general'))];
  const nodes = [];
  const nodePositions = new Map();

  domains.forEach((domain, dIdx) => {
    const col = dIdx % 3;
    const row = Math.floor(dIdx / 3);
    const gx = col * 860;
    const gy = row * 680;
    const members = (graphData.nodes || []).filter((n) => (n.domain || 'general') === domain);
    const rowsNeeded = Math.max(1, Math.ceil(members.length / 2));
    nodes.push({
      id: `group-${domain}`,
      type: 'group',
      label: domain,
      x: gx - 36,
      y: gy - 52,
      width: 760,
      height: rowsNeeded * 210 + 72,
      color: domainColors[dIdx % domainColors.length],
    });
    members.forEach((n, idx) => {
      const nx = gx + (idx % 2) * 360;
      const ny = gy + Math.floor(idx / 2) * 195;
      const nodeKey = `${n.vault || 'engineering'}:${n.id}`;
      const canvasNodeId = `slip-${(n.vault || 'engineering').replace(/[^a-z0-9_-]/gi, '-')}-${n.id}`;
      nodePositions.set(nodeKey, canvasNodeId);
      nodePositions.set(String(n.id), canvasNodeId);
      const title = n.title || n.label || `Slip #${n.id}`;
      const rev = n.headRev ?? n.rev ?? 1;
      nodes.push({
        id: canvasNodeId,
        type: 'text',
        x: nx,
        y: ny,
        width: 320,
        height: 160,
        color: domainColors[dIdx % domainColors.length],
        text: `### ${title}\n\`${n.vault || 'engineering'}#${n.id}\` · \`${n.kind || 'fact'}\` · \`rev ${rev}\`\n\n${(n.text || '').slice(0, 240)}`,
      });
    });
  });

  const edges = [];
  for (const edge of graphData.edges || []) {
    const v = edge.vault || 'engineering';
    const fromNode = nodePositions.get(`${v}:${edge.fromId}`) || nodePositions.get(String(edge.fromId));
    const toNode = nodePositions.get(`${v}:${edge.toId}`) || nodePositions.get(String(edge.toId));
    if (!fromNode || !toNode || fromNode === toNode) continue;
    edges.push({
      id: edge.edgeId || `edge-${fromNode}-${toNode}-${edge.edgeKind}`,
      fromNode,
      toNode,
      toEnd: 'arrow',
      label: edge.label || edge.edgeKind,
      color: edge.edgeKind === 'contradicts' ? '2' : edge.edgeKind === 'supersedes' ? '4' : '5',
    });
  }

  return { nodes, edges };
}

function sanitizeStaticDoctor(doc) {
  return {
    ...doc,
    dataRoot: '~/.local/share/slipdex',
    wslDrvFsHazard: false,
    advisories: Array.isArray(doc.advisories)
      ? doc.advisories.filter((a) => !String(a).includes('dataRoot'))
      : [],
  };
}

/**
 * Turns a path from a form into a full path. "~" is the home folder. A demo has its own home folder with sample
 * files and reads and writes nothing outside of it, however the path is written.
 */
function resolveFormPath(value, demoRoot) {
  // If the sample folder itself is a link, its target is not trusted either.
  const home = demoRoot ? path.join(canonicalPath(demoRoot), 'demo-home') : os.homedir();
  const target = path.resolve(demoRoot ? home : '.', value.trim().replace(/^~(?=$|[\\/])/, () => home));
  if (demoRoot) {
    const relative = path.relative(home, canonicalPath(target));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new SlipdexError('DEMO_PATH_CONFINED', 'The demo only uses its own sample folder. Start the path with ~/', { status: 403, exitCode: 2 });
    }
  }
  return target;
}

function buildSyntheticDiscoveredSources(sessionCount = 4) {
  return [
    {
      id: 'claude-global', tool: 'claude-code', label: 'Claude Code global rules', format: 'claude-memory',
      path: '~/.claude/CLAUDE.md', kind: 'file', sizeBytes: 1800, detail: 'Sample CLAUDE.md',
    },
    {
      id: 'codex-global', tool: 'codex', label: 'Codex global rules', format: 'codex',
      path: '~/.codex/AGENTS.md', kind: 'file', sizeBytes: 2400, detail: 'Sample AGENTS.md',
    },
    {
      id: 'obsidian-demo', tool: 'obsidian', label: 'Engineering Notes', format: 'obsidian',
      path: '~/Notes/Engineering', kind: 'dir', sizeBytes: 0, detail: 'Sample Obsidian vault',
    },
    {
      id: 'harvest-sessions', tool: 'sessions', label: 'Past Agent Sessions (30d Harvester)', format: 'harvest',
      path: 'local-transcripts', kind: 'sessions', sizeBytes: 0, sessionCount,
      detail: `${sessionCount} sample sessions`,
    },
  ].map((item) => ({ ...item, exists: true, recommendedVault: 'engineering' }));
}

function buildStaticDatasetSnapshot({ store, profileStore, sealedStore, customSessionDirs = [], isSyntheticDemo = true }) {
  const publicCtx = { actor: 'agent', sessionId: 'static-export', harness: 'web-ui', offTheRecord: true };
  const rawVaults = store.listVaults({ includeSealed: false, sessionContext: publicCtx });
  const vaults = rawVaults.map((v) => {
    const isPublicOpen = v.storeKind === 'text' && v.encryptionTier === 'open' && v.mode === 'read-write';
    if (isPublicOpen) return v;
    const { slipCount: _omitCount, ...masked } = v;
    return { ...masked, locked: true };
  });
  const openVaultNames = vaults
    .filter((v) => v.storeKind === 'text' && v.encryptionTier === 'open' && v.mode === 'read-write')
    .map((v) => v.name);

  const projects = openVaultNames.filter((name) => name.startsWith('project:')).map((name) => name.slice('project:'.length));
  // The owner exports every open vault, not the view from inside one project.
  const everyProjectCtx = { ...publicCtx, projects };
  const detailsByKey = {};

  const slipsByVault = Object.fromEntries(openVaultNames.map((vName) => {
    try {
      const listed = store.listSlips({ vault: vName, state: 'active', limit: 100, ctx: publicCtx });
      const sup = store.listSlips({ vault: vName, state: 'superseded', limit: 50, ctx: publicCtx });
      const arch = store.listSlips({ vault: vName, state: 'archived', limit: 50, ctx: publicCtx });
      const allItems = [...(listed.items || []), ...(sup.items || []), ...(arch.items || [])];
      for (const item of allItems) {
        const detail = store.getSlip(vName, item.id, publicCtx);
        detailsByKey[`${vName}:${item.id}`] = detail;
      }
      return [vName, allItems];
    } catch {
      return [vName, []];
    }
  }));

  const sessions = isSyntheticDemo
    ? discoverSessions({ customDirs: customSessionDirs, limit: 20, store, includeHostDirs: false, ctx: publicCtx })
    : [];
  const sessionTimelines = Object.fromEntries(sessions.map(({ sessionId }) => {
    try {
      const timeline = readSessionTimeline(sessionId, {
        customDirs: customSessionDirs,
        store,
        includeHostDirs: false,
        ctx: publicCtx,
      });
      return [sessionId, timeline];
    } catch (err) {
      if (err instanceof SlipdexError) return [sessionId, null];
      throw err;
    }
  }));

  const graph = openVaultNames.length > 0
    ? store.getGraph({ vaults: openVaultNames, ctx: publicCtx })
    : { nodes: [], edges: [], clusters: [], highlightedIds: [] };
  // Never publish real workstation identity card fields into a public static bundle; include only in synthetic demo mode.
  const sharedProfile = isSyntheticDemo ? profileStore.getAgentProjection() : null;
  const publicFields = Object.create(null);
  if (sharedProfile && typeof sharedProfile === 'object') {
    for (const [field, value] of Object.entries(sharedProfile)) {
      if (field === '__proto__' || field === 'constructor' || field === 'prototype') continue;
      publicFields[field] = {
        shareWithAgents: true,
        value,
        locked: false,
        version: 1,
        updatedAt: Date.now(),
      };
    }
  }
  const publicProfileView = {
    cardEnabled: Boolean(sharedProfile),
    encryptedLocked: false,
    fields: publicFields,
    candidates: [],
    agentPreviewMarkdown: sharedProfile ? `## Shared profile\n${JSON.stringify(sharedProfile)}` : '',
    agentPreviewJson: sharedProfile || null,
  };

  // The start-up summary per project, without the clock line and the folder path, which describe the computer that made the export.
  const startSummaries = Object.fromEntries(['', ...projects].map((project) => {
    const summary = buildMemoryRadar({ store, profileStore: isSyntheticDemo ? profileStore : null, cwd: null, project: project || 'global', ctx: publicCtx });
    const markdown = [store.paths.dataRoot, store.paths.dataRoot.replaceAll('\\', '/')].reduce((text, folder) => text.replaceAll(folder, '~/.slipdex'), summary.markdown.replace(/^Local time: .*\n/m, ''));
    return [project, { markdown, estimatedTokens: summary.estimatedTokens }];
  }));
  const safeDoctor = sanitizeStaticDoctor(store.doctor());
  const publicStats = store.getStats({ ctx: everyProjectCtx });
  const { configPath: _localConfigPath, ...settings } = readSlipdexConfig({ dataDir: store.paths.dataRoot });
  const discoveredSources = isSyntheticDemo ? buildSyntheticDiscoveredSources(sessions.length) : [];

  return {
    version: VERSION,
    storeFormat: STORE_FORMAT,
    demo: true,
    offTheRecord: false,
    settings,
    discoveredSources,
    vaults,
    sealedStatus: {
      initialized: sealedStore.hasHumanPassphrase(),
      bootstrapPending: sealedStore.isInitialized() && !sealedStore.hasHumanPassphrase(),
    },
    stats: publicStats,
    profile: publicProfileView,
    leases: [],
    doctor: safeDoctor,
    graph,
    proposals: store.listProposals({ status: 'pending', ctx: everyProjectCtx }),
    slipsByVault,
    detailsByKey,
    sessions,
    sessionTimelines,
    hygiene: {
      audit: store.runAudit({ withPairs: true, ctx: everyProjectCtx }),
      stale: store.runAuditStale({ ctx: everyProjectCtx }),
      stats: publicStats,
      doctor: safeDoctor,
    },
    startSummaries,
  };
}

/**
 * Safely launch default OS browser without shell interpolation (`SEC-003`).
 * @param {string} launchUrl
 */
export function openBrowserSafe(launchUrl) {
  let parsed;
  try {
    parsed = new URL(launchUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    return false;
  }
  try {
    if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const SAFE_WIN_START_URL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}(?:\/[A-Za-z0-9._~/-]*)?$/;
      if (SAFE_WIN_START_URL_RE.test(launchUrl)) {
        const cmdCandidate = path.join(systemRoot, 'System32', 'cmd.exe');
        const cmdExecutable = existsSync(cmdCandidate) ? cmdCandidate : 'cmd.exe';
        const child = spawn(cmdExecutable, ['/d', '/c', 'start', '', launchUrl], {
          shell: false,
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        });
        child.on?.('error', () => {});
        child.unref();
        return true;
      }
      const psCandidate = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const psExecutable = existsSync(psCandidate) ? psCandidate : 'powershell.exe';
      const child = spawn(psExecutable, [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
        '-Command', 'Start-Process -FilePath $env:SLIPDEX_LAUNCH_URL',
      ], {
        shell: false,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, SLIPDEX_LAUNCH_URL: launchUrl },
      });
      child.on?.('error', () => {});
      child.unref();
      return true;
    }
    if (process.platform === 'darwin') {
      const child = spawn('open', [launchUrl], {
        shell: false,
        detached: true,
        stdio: 'ignore',
      });
      child.on?.('error', () => {});
      child.unref();
      return true;
    }
    if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
      const child = spawn('xdg-open', [launchUrl], {
        shell: false,
        detached: true,
        stdio: 'ignore',
      });
      child.on?.('error', () => {});
      child.unref();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Start the hardened 127.0.0.1 Slipdex Studio HTTP server.
 */
export async function startStudioServer({
  store,
  profileStore,
  sealedStore,
  leaseManager,
  port = DEFAULT_UI_PORT,
  demo = false,
  offTheRecord: launchOffTheRecord = false,
  env,
  customSessionDirs = [],
  writeSessionTokenPath = null,
  idleTimeoutMs = 0,
  writeRuntimeFile = false,
  browserLauncher = openBrowserSafe,
  onIdleShutdown = null,
} = {}) {
  if (!store || !profileStore || !sealedStore || !leaseManager) {
    throw new SlipdexError('SERVER_INIT_INVALID', 'startStudioServer requires store, profileStore, sealedStore, and leaseManager', {
      status: 500,
    });
  }

  function isServerOffTheRecord(sessionId) {
    return (
      Boolean(launchOffTheRecord) ||
      Boolean(leaseManager.isOffTheRecord(env, sessionId ? { sessionId } : undefined))
    );
  }

  // Ensure default vault exists upfront when writable so GET handlers remain 100% mutation-free (REQ-004)
  if (!isServerOffTheRecord()) {
    store.ensureVault('engineering', { mode: 'read-write', encryptionTier: 'open' });
  }

  const studioAssets = await readStudioAssets();
  const faviconBuf = Buffer.from(FAVICON_SVG, 'utf8');
  const demoFallbackScriptBuf = Buffer.from('window.__SLIPDEX_STATIC_DATA__ = null;\n', 'utf8');

  const bootstrapCode = crypto.randomBytes(24).toString('base64url');
  const mintSecret = crypto.randomBytes(32).toString('hex');
  const pendingLaunchCodes = new Map([[bootstrapCode, Date.now() + 15 * 60 * 1000]]);
  const activeTokens = new Map();
  const persistedSessions = new Map();
  const canPersistSessions = () => writeRuntimeFile && !demo && !isServerOffTheRecord();
  let sessionDataRoot = null;
  let sessionWrite = Promise.resolve();

  function confinedSessionsPath() {
    const runtimeDir = realpathSync(path.join(sessionDataRoot, 'runtime'));
    if (!runtimeDir.startsWith(sessionDataRoot + path.sep)) {
      throw new SlipdexError('INVALID_SESSION_PATH', 'Session runtime directory must stay inside the data directory', { status: 500 });
    }
    const target = path.join(runtimeDir, 'studio-sessions.json');
    if (existsSync(target) && !realpathSync(target).startsWith(runtimeDir + path.sep)) {
      throw new SlipdexError('INVALID_SESSION_PATH', 'Session file must stay inside the runtime directory', { status: 500 });
    }
    return target;
  }

  function pruneSessions() {
    const now = Date.now();
    for (const [hash, expiresAtMs] of persistedSessions) {
      if (expiresAtMs <= now) persistedSessions.delete(hash);
    }
    while (persistedSessions.size > 8) {
      persistedSessions.delete(persistedSessions.keys().next().value);
    }
  }

  if (canPersistSessions()) {
    sessionDataRoot = realpathSync(store.paths.dataRoot);
    await fs.mkdir(path.join(sessionDataRoot, 'runtime'), { recursive: true, mode: 0o700 });
    const target = confinedSessionsPath();
    let saved = null;
    try {
      saved = JSON.parse(await fs.readFile(target, 'utf8'));
    } catch (err) {
      // A missing or corrupt cache requires a fresh launch; filesystem failures must remain visible.
      if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    }
    if (saved?.version === 1 && Array.isArray(saved.sessions)) {
      for (const entry of saved.sessions) {
        if (/^[a-f0-9]{64}$/.test(entry?.hash) && Number.isFinite(entry?.expiresAtMs) && entry.expiresAtMs > Date.now()) {
          persistedSessions.set(entry.hash, entry.expiresAtMs);
        }
      }
      pruneSessions();
    }
  }

  async function mintSession(req, res) {
    const sessionToken = crypto.randomBytes(32).toString('base64url');
    const expiresAtMs = Date.now() + SESSION_TTL_MS;
    if (sessionDataRoot && canPersistSessions()) {
      const hash = crypto.createHash('sha256').update(sessionToken).digest('hex');
      const write = sessionWrite.then(async () => {
        if (!canPersistSessions()) return;
        persistedSessions.set(hash, expiresAtMs);
        pruneSessions();
        const target = confinedSessionsPath();
        const tmp = path.join(path.dirname(target), `.studio-sessions-${crypto.randomUUID()}.tmp`);
        try {
          const sessions = Array.from(persistedSessions, ([hash, expiresAtMs]) => ({ hash, expiresAtMs }));
          await fs.writeFile(tmp, `${JSON.stringify({ version: 1, sessions })}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          await fs.rename(tmp, target);
        } finally {
          await fs.rm(tmp, { force: true });
        }
      });
      // The caller receives write errors; reset the queue so later launches can retry.
      sessionWrite = write.then(() => undefined, () => undefined);
      await write;
    }
    activeTokens.set(sessionToken, expiresAtMs);
    const secureCookie = Boolean(req.socket?.encrypted) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `slipdex_sid=${sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secureCookie}`);
    return { sessionToken, expiresAtMs };
  }

  function mintLaunchCode(ttlMs) {
    const now = Date.now();
    for (const [code, expiresAtMs] of pendingLaunchCodes) {
      if (expiresAtMs <= now) pendingLaunchCodes.delete(code);
    }
    if (pendingLaunchCodes.size >= 64) pendingLaunchCodes.delete(pendingLaunchCodes.keys().next().value);
    const code = crypto.randomBytes(24).toString('base64url');
    pendingLaunchCodes.set(code, now + ttlMs);
    return code;
  }
  const effectiveIdleTimeoutMs = Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0
    ? Math.trunc(Number(idleTimeoutMs))
    : 0;

  let idleTimer = null;
  let resolveClosed = null;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  function consumeOneTimeCode(candidateCode) {
    if (typeof candidateCode !== 'string' || !candidateCode) return false;
    const now = Date.now();
    let matchedKey = null;
    for (const [codeKey, exp] of pendingLaunchCodes.entries()) {
      if (now > exp) {
        pendingLaunchCodes.delete(codeKey);
        continue;
      }
      if (safeTokenEquals(candidateCode, codeKey)) {
        matchedKey = codeKey;
      }
    }
    if (!matchedKey) return false;
    pendingLaunchCodes.delete(matchedKey);
    return true;
  }

  let explicitQaToken = null;
  if (writeSessionTokenPath) {
    explicitQaToken = crypto.randomBytes(32).toString('hex');
    const resolvedTokenPath = path.resolve(writeSessionTokenPath);
    await fs.mkdir(path.dirname(resolvedTokenPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${resolvedTokenPath}.tmp-${process.pid}`;
    await fs.writeFile(tmpPath, `${explicitQaToken}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpPath, resolvedTokenPath);
  }

  const checkExchangeRate = createWindowLimiter(30);
  const checkAuthSensitiveRate = createWindowLimiter(45);
  const checkApiRate = createWindowLimiter(360);

  let actualPort = Number(port);
  let closingPromise = null;
  let runtimeFilePath = null;

  function touchActivity() {
    if (effectiveIdleTimeoutMs <= 0 || closingPromise) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      void close().then(() => {
        if (typeof onIdleShutdown === 'function') {
          onIdleShutdown();
        }
      });
    }, effectiveIdleTimeoutMs);
    idleTimer.unref();
  }

  function extractCookieToken(req) {
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite === 'cross-site') return null;
    const rawCookie = String(req.headers.cookie || '');
    if (!rawCookie) return null;
    for (const part of rawCookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      if (part.slice(0, idx).trim() === 'slipdex_sid') {
        return part.slice(idx + 1).trim();
      }
    }
    return null;
  }

  function isTokenActive(candidate) {
    if (!candidate) return false;
    const now = Date.now();
    pruneSessions();
    for (const [tok, exp] of activeTokens.entries()) {
      if (now >= exp) {
        activeTokens.delete(tok);
        continue;
      }
      if (safeTokenEquals(candidate, tok)) {
        return true;
      }
    }
    const candidateHash = crypto.createHash('sha256').update(candidate).digest('hex');
    for (const hash of persistedSessions.keys()) {
      if (safeTokenEquals(candidateHash, hash)) return true;
    }
    if (explicitQaToken && safeTokenEquals(candidate, explicitQaToken)) {
      return true;
    }
    return false;
  }

  function isBearerAuthorized(req) {
    const authHeader = String(req.headers.authorization || '');
    if (authHeader.startsWith('Bearer ')) {
      return isTokenActive(authHeader.slice('Bearer '.length).trim());
    }
    if (explicitQaToken) {
      const headerToken = String(req.headers['x-slipdex-token'] || '').trim();
      if (headerToken && safeTokenEquals(headerToken, explicitQaToken)) {
        return true;
      }
    }
    const cookieToken = extractCookieToken(req);
    return cookieToken ? isTokenActive(cookieToken) : false;
  }

  function makeCtx(actorOverride) {
    const actor = actorOverride === 'agent' ? 'agent' : 'human';
    const sessionId = actor === 'agent' ? 'studio-agent-sim' : 'studio-web-ui';
    return {
      actor,
      sessionId,
      harness: 'web-ui',
      env,
      offTheRecord: isServerOffTheRecord(sessionId),
    };
  }

  const server = http.createServer(async (req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    const rawUrl = String(req.url || '/');

    if (method === 'TRACE') {
      sendProblem(res, 405, 'METHOD_NOT_ALLOWED', 'HTTP TRACE method is disabled', rawUrl);
      return;
    }

    const expectedHost = `127.0.0.1:${actualPort}`;
    const hostHeader = String(req.headers.host || '');
    if (hostHeader !== expectedHost) {
      sendProblem(
        res,
        403,
        'INVALID_HOST',
        `Host header must strictly match ${expectedHost}`,
        rawUrl
      );
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, `http://${expectedHost}`);
    } catch {
      sendProblem(res, 400, 'INVALID_URL', 'Malformed request URL', '/');
      return;
    }
    const pathname = parsedUrl.pathname;

    if (pathname.startsWith('/launch/')) {
      applySecurityHeaders(res);
      if (method === 'HEAD') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (method !== 'GET') {
        sendProblem(res, 405, 'METHOD_NOT_ALLOWED', 'Launch links require GET or HEAD', '/launch');
        return;
      }
      if (/prefetch|prerender/i.test(`${req.headers['sec-purpose'] || ''} ${req.headers.purpose || ''}`)) {
        sendProblem(res, 425, 'TOO_EARLY', 'Launch links cannot be prefetched or prerendered', '/launch');
        return;
      }
      const fetchSite = req.headers['sec-fetch-site'];
      const fetchMode = req.headers['sec-fetch-mode'];
      if ((fetchSite !== undefined && fetchSite !== 'none' && fetchSite !== 'same-origin') ||
          (fetchMode !== undefined && fetchMode !== 'navigate')) {
        sendProblem(res, 403, 'FORBIDDEN_LAUNCH_CONTEXT', 'Launch links require a direct or same-origin navigation', '/launch');
        return;
      }
      if (!checkExchangeRate('exchange')) {
        sendProblem(res, 429, 'RATE_LIMITED', 'Session exchange rate limit exceeded', '/launch');
        return;
      }
      const candidateCode = pathname.slice('/launch/'.length);
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(candidateCode)) {
        sendProblem(res, 401, 'INVALID_BOOTSTRAP_CODE', 'Invalid launch code format', '/launch');
        return;
      }
      if (!consumeOneTimeCode(candidateCode)) {
        if (isBearerAuthorized(req)) {
          res.writeHead(303, { Location: '/' });
          res.end();
        } else {
          sendProblem(res, 401, 'INVALID_BOOTSTRAP_CODE', 'Bootstrap launch code is invalid or already consumed', '/launch');
        }
        return;
      }
      touchActivity();
      try {
        await mintSession(req, res);
        const handoffCode = mintLaunchCode(60 * 1000);
        res.writeHead(303, { Location: `/#code=${handoffCode}` });
        res.end();
      } catch {
        sendProblem(res, 500, 'SESSION_PERSIST_FAILED', 'Unable to establish a persistent Studio session', '/launch');
      }
      return;
    }

    // Serve allowlisted static Studio UI assets
    if (!pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendProblem(res, 405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed on static asset`, pathname);
        return;
      }
      if (pathname === '/' || pathname === '/index.html') {
        touchActivity();
        sendBytes(res, 200, 'text/html; charset=utf-8', studioAssets.get('index.html'));
        return;
      }
      const asset = studioAssets.get(pathname.slice(1));
      if (asset) {
        const type = pathname.endsWith('.css') ? 'text/css' : 'application/javascript';
        sendBytes(res, 200, `${type}; charset=utf-8`, asset);
        return;
      }
      if (pathname === '/demo-data.js') {
        sendBytes(res, 200, 'application/javascript; charset=utf-8', demoFallbackScriptBuf);
        return;
      }
      if (pathname === '/favicon.svg' || pathname === '/favicon.ico') {
        sendBytes(res, 200, 'image/svg+xml; charset=utf-8', faviconBuf);
        return;
      }
      sendProblem(res, 404, 'NOT_FOUND', `Static asset not found: ${pathname}`, pathname);
      return;
    }

    // Strict Origin check on state-changing HTTP methods (`REQ-004` / `SEC-011`)
    const isMintCodeRoute = method === 'POST' && (pathname === '/api/auth/mint-code' || pathname === '/api/v1/auth/mint-code');
    const isMutation = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    if (isMutation) {
      const expectedOrigin = `http://127.0.0.1:${actualPort}`;
      const originHeader = String(req.headers.origin || '');
      if (isMintCodeRoute) {
        if (originHeader && originHeader !== expectedOrigin) {
          sendProblem(
            res,
            403,
            'INVALID_ORIGIN',
            `Origin header must strictly match ${expectedOrigin}`,
            pathname
          );
          return;
        }
      } else if (originHeader !== expectedOrigin) {
        sendProblem(
          res,
          403,
          'INVALID_ORIGIN',
          `Origin header must strictly match ${expectedOrigin}`,
          pathname
        );
        return;
      }
    }

    if (!checkApiRate('loopback')) {
      sendProblem(res, 429, 'RATE_LIMITED', 'Too many requests to local studio API', pathname);
      return;
    }

    try {
      // Singleton Studio local IPC mint-code endpoint (`x-slipdex-mint-secret` verified in constant time; never returns launch code over HTTP)
      if (isMintCodeRoute) {
        if (!checkExchangeRate('mint-code')) {
          sendProblem(res, 429, 'RATE_LIMITED', 'Mint code rate limit exceeded', pathname);
          return;
        }
        const mintBody = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['noOpen'],
          rules: {
            noOpen: (v) => (v === undefined || typeof v === 'boolean' ? null : 'noOpen must be a boolean'),
          },
        });
        const candidateSecret = String(req.headers['x-slipdex-mint-secret'] || '').trim();
        if (!safeTokenEquals(candidateSecret, mintSecret)) {
          sendProblem(
            res,
            403,
            'INVALID_MINT_SECRET',
            'Missing or invalid x-slipdex-mint-secret header',
            pathname
          );
          return;
        }
        touchActivity();
        const baseUrl = `http://127.0.0.1:${actualPort}/`;
        let openedBrowser = false;
        if (!mintBody.noOpen) {
          const mintedCode = mintLaunchCode(5 * 60 * 1000);
          openedBrowser = Boolean(browserLauncher(`${baseUrl}launch/${mintedCode}`));
        }
        sendJson(res, 200, {
          ok: true,
          reusedSingleton: true,
          openedBrowser,
          url: baseUrl,
          pid: process.pid,
          rssBytes: process.memoryUsage().rss,
        });
        return;
      }

      // Public health check (read-only)
      if (method === 'GET' && (pathname === '/api/v1/health' || pathname === '/api/health')) {
        sendJson(res, 200, {
          status: 'ok',
          version: VERSION,
          storeFormat: STORE_FORMAT,
          demo: Boolean(demo),
          offTheRecord: isServerOffTheRecord(),
        });
        return;
      }

      // Preserve the legacy exchange contract for direct clients and browser handoffs.
      if (method === 'POST' && pathname === '/api/v1/session/exchange') {
        if (!checkExchangeRate('exchange')) {
          sendProblem(res, 429, 'RATE_LIMITED', 'Session exchange rate limit exceeded', pathname);
          return;
        }
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['code'],
          required: ['code'],
          rules: {
            code: (v) => (typeof v === 'string' && v.length >= 16 && v.length <= 128 ? null : 'Invalid launch code length'),
          },
        });
        if (!consumeOneTimeCode(body.code)) {
          sendProblem(res, 401, 'INVALID_BOOTSTRAP_CODE', 'Bootstrap launch code is invalid or already consumed', pathname);
          return;
        }
        touchActivity();
        const { sessionToken, expiresAtMs } = await mintSession(req, res);
        sendJson(res, 200, {
          token: sessionToken,
          expiresAt: new Date(expiresAtMs).toISOString(),
        });
        return;
      }

      // Require authenticated Bearer token on every other /api/* endpoint
      if (!isBearerAuthorized(req)) {
        sendProblem(res, 401, 'UNAUTHORIZED', 'Missing or invalid Bearer session token', pathname);
        return;
      }

      touchActivity();

      // Lightweight active-tab heartbeat (`POST /api/ping` & `/api/v1/ping`)
      if (method === 'POST' && (pathname === '/api/ping' || pathname === '/api/v1/ping')) {
        validateSchema(await readJsonBody(req, pathname), {
          allowed: ['ts'],
          rules: {
            ts: (v) => (Number.isFinite(v) ? null : 'ts must be numeric'),
          },
        });
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          idleTimeoutMs: effectiveIdleTimeoutMs,
          serverTime: Date.now(),
        });
        return;
      }

      const humanCtx = makeCtx('human');
      const configOpts = { dataDir: store.paths.dataRoot, env };

      // GET /api/v1/bootstrap
      if (method === 'GET' && pathname === '/api/v1/bootstrap') {
        sendJson(res, 200, {
          version: VERSION,
          storeFormat: STORE_FORMAT,
          demo: Boolean(demo),
          offTheRecord: humanCtx.offTheRecord,
          settings: readSlipdexConfig(configOpts),
          vaults: store.listVaults({ includeSealed: false, sessionContext: humanCtx }),
          sealedStatus: {
            initialized: sealedStore.hasHumanPassphrase(),
            bootstrapPending: sealedStore.isInitialized() && !sealedStore.hasHumanPassphrase(),
          },
          stats: store.getStats({ ctx: humanCtx }),
          profile: profileStore.getHumanView({ offTheRecord: humanCtx.offTheRecord, sessionId: humanCtx.sessionId }),
          leases: leaseManager.listActiveLeases(),
          doctor: store.doctor(),
        });
        return;
      }

      if (pathname === '/api/v1/settings' && method === 'GET') {
        validateQuery(parsedUrl.searchParams, { allowed: [] });
        sendJson(res, 200, readSlipdexConfig(configOpts));
        return;
      }

      if (pathname === '/api/v1/settings' && method === 'PATCH') {
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['memoryLanguage', 'uiLanguage', 'packAutoSync', 'graphPrefs'],
          rejectNull: true,
          rules: {
            memoryLanguage: nonEmptyString,
            uiLanguage: (value) => ['en', 'tr'].includes(value) ? null : 'Expected en or tr.',
            packAutoSync: booleanField,
            graphPrefs: (value) => value && typeof value === 'object' && !Array.isArray(value) ? null : 'Expected an object.',
          },
        });
        const settings = writeSlipdexConfig(body, { ...configOpts, offTheRecord: humanCtx.offTheRecord });
        sendJson(res, 200, settings);
        return;
      }

      if (pathname === '/api/v1/maintenance/clean' && method === 'POST') {
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['scope', 'vault', 'createBackup', 'confirmReset', 'dryRun'],
          rejectNull: true,
          rules: {
            scope: (value) => CLEANUP_SCOPES.includes(value) ? null : `Expected one of ${CLEANUP_SCOPES.join(', ')}.`,
            vault: nonEmptyString,
            createBackup: booleanField,
            confirmReset: booleanField,
            dryRun: booleanField,
          },
        });
        sendJson(res, 200, store.cleanWorkspace({ ...body, ctx: humanCtx }));
        return;
      }

      // Vaults
      if (method === 'GET' && pathname === '/api/v1/vaults') {
        sendJson(res, 200, {
          vaults: store.listVaults({ includeSealed: false, sessionContext: humanCtx }),
          sealedInitialized: sealedStore.hasHumanPassphrase(),
          sealedBootstrapPending: sealedStore.isInitialized() && !sealedStore.hasHumanPassphrase(),
          offTheRecord: humanCtx.offTheRecord,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/vaults') {
        if (humanCtx.offTheRecord) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active', { status: 403 });
        }
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['name', 'mode', 'encryptionTier'],
          required: ['name'],
          rules: {
            name: (v) => (typeof v === 'string' && v.trim().length <= 72 ? null : 'Invalid vault name'),
            mode: (v) => (VALID_VAULT_MODES.includes(v) && v !== 'write-only' ? null : 'Mode must be read-write or on-demand'),
            encryptionTier: (v) => (VALID_ENCRYPTION_TIERS.includes(v) ? null : 'Invalid encryptionTier'),
          },
        });
        const cleanName = normalizeVaultName(body.name);
        const resolvedMode = body.mode || 'on-demand';
        const resolvedTier = body.encryptionTier || (resolvedMode === 'on-demand' ? 'gated' : 'open');
        const vault = store.ensureVault(
          cleanName,
          {
            mode: resolvedMode,
            encryptionTier: resolvedTier,
          },
          humanCtx
        );
        sendJson(res, 201, { vault });
        return;
      }

      if (method === 'PATCH' && pathname.startsWith('/api/v1/vaults/')) {
        if (humanCtx.offTheRecord) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active', { status: 403 });
        }
        const vaultName = normalizeVaultName(decodeURIComponent(pathname.slice('/api/v1/vaults/'.length)));
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['mode', 'encryptionTier'],
          rules: {
            mode: (v) => (VALID_VAULT_MODES.includes(v) ? null : 'Invalid vault mode'),
            encryptionTier: (v) => (VALID_ENCRYPTION_TIERS.includes(v) ? null : 'Invalid encryption tier'),
          },
        });
        const vault = store.setVaultPolicy(vaultName, body, humanCtx);
        sendJson(res, 200, { vault });
        return;
      }

      // Leases & Panic Lock & Off-the-Record
      if (method === 'GET' && pathname === '/api/v1/leases') {
        sendJson(res, 200, {
          leases: leaseManager.listActiveLeases(),
          offTheRecord: humanCtx.offTheRecord,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/leases/panic-lock') {
        const result = leaseManager.panicLockAll();
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/leases') {
        if (isServerOffTheRecord()) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Cannot grant new vault leases while off-the-record is active', { status: 403 });
        }
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['vault', 'sessionId', 'scope', 'allowedTags', 'ttlMs', 'passphrase'],
          required: ['vault'],
          rules: {
            vault: (v) => (typeof v === 'string' && v.length <= 72 ? null : 'Invalid vault'),
            sessionId: (v) => (typeof v === 'string' && v.length <= 128 ? null : 'Invalid sessionId'),
            scope: (v) => (v === 'read' || v === 'read-write' ? null : 'Scope must be read or read-write'),
            ttlMs: (v) => (Number.isInteger(v) && v >= 1000 && v <= 86_400_000 ? null : 'ttlMs must be 1000..86400000'),
            passphrase: (v) => (typeof v === 'string' && v.length >= 1 && v.length <= 256 ? null : 'Invalid passphrase'),
          },
        });
        const targetVaultName = normalizeVaultName(body.vault);
        const knownVault = store
          .listVaults({ includeSealed: false, sessionContext: humanCtx })
          .find((v) => v.name === targetVaultName);
        if (!knownVault) {
          throw new SlipdexError('VAULT_NOT_FOUND', `Vault not found: ${targetVaultName}`, { status: 404 });
        }
        let derivedKeyBuf = null;
        if (knownVault.encryptionTier === 'encrypted') {
          if (!body.passphrase) {
            throw new SlipdexError(
              'PASSPHRASE_REQUIRED',
              `Passphrase is required to grant a lease for encrypted vault "${targetVaultName}"`,
              { status: 422 }
            );
          }
          derivedKeyBuf = derivePassphraseKey(body.passphrase).key;
        }
        try {
          const lease = leaseManager.grantLease({
            vault: targetVaultName,
            sessionId: body.sessionId || '*',
            scope: body.scope || 'read',
            allowedTags: normalizeTags(body.allowedTags),
            ttlMs: body.ttlMs ?? 1_800_000,
            derivedKeyBuf,
            actor: 'human',
          });
          sendJson(res, 201, lease);
        } finally {
          zeroBuffer(derivedKeyBuf);
        }
        return;
      }

      if (method === 'DELETE' && pathname.startsWith('/api/v1/leases/')) {
        const leaseId = decodeURIComponent(pathname.slice('/api/v1/leases/'.length));
        const revoked = leaseManager.revokeLease(leaseId);
        sendJson(res, 200, { revoked });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/session/off-the-record') {
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['enabled', 'ttlMs'],
          required: ['enabled'],
          rules: {
            enabled: (v) => (typeof v === 'boolean' ? null : 'enabled must be boolean'),
            ttlMs: (v) => (Number.isInteger(v) && v >= 1000 && v <= 86_400_000 ? null : 'Invalid ttlMs'),
          },
        });
        if (body.enabled) {
          const started = leaseManager.startOffTheRecordSession({
            sessionId: '*',
            ttlMs: body.ttlMs ?? 14_400_000,
          });
          sendJson(res, 200, { offTheRecord: true, ...started });
          return;
        }
        if (launchOffTheRecord) {
          throw new SlipdexError(
            'OFF_THE_RECORD_MONOTONIC',
            'Studio was launched with --off-the-record and remains read-only for this process',
            { status: 403 }
          );
        }
        if (typeof leaseManager.stopOffTheRecordSession === 'function') {
          leaseManager.stopOffTheRecordSession({ sessionId: '*', actor: 'human' });
        }
        sendJson(res, 200, { offTheRecord: isServerOffTheRecord() });
        return;
      }

      // Sealed Journal
      if (method === 'POST' && pathname === '/api/v1/sealed/init') {
        if (isServerOffTheRecord()) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active', { status: 403 });
        }
        if (!checkAuthSensitiveRate('sealed')) {
          sendProblem(res, 429, 'RATE_LIMITED', 'Too many sealed operations', pathname);
          return;
        }
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['passphrase'],
          required: ['passphrase'],
          rules: {
            passphrase: (v) => (typeof v === 'string' && v.length >= 6 && v.length <= 256 ? null : 'Passphrase must be 6..256 chars'),
          },
        });
        const info = sealedStore.initialize(body.passphrase, {
          offTheRecord: isServerOffTheRecord(),
          sessionId: humanCtx.sessionId,
        });
        sendJson(res, 201, info);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/sealed/append') {
        if (isServerOffTheRecord()) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active', { status: 403 });
        }
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['text'],
          required: ['text'],
          rules: {
            text: (v) => (typeof v === 'string' && v.trim().length >= 1 && v.length <= 16_000 ? null : 'Text must be 1..16000 chars'),
          },
        });
        const receipt = sealedStore.append(body.text, {
          offTheRecord: isServerOffTheRecord(),
          sessionId: humanCtx.sessionId,
        });
        sendJson(res, 201, receipt);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/sealed/unlock') {
        if (!checkAuthSensitiveRate('sealed-unlock')) {
          sendProblem(res, 429, 'RATE_LIMITED', 'Too many unlock attempts', pathname);
          return;
        }
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['passphrase', 'receipt'],
          required: ['passphrase'],
          rules: {
            passphrase: (v) => (typeof v === 'string' && v.length >= 1 && v.length <= 256 ? null : 'Invalid passphrase'),
            receipt: (v) => (typeof v === 'string' && v.length <= 128 ? null : 'Invalid receipt'),
          },
        });
        const entries = sealedStore.unlockAndRead(body.passphrase, {
          receipt: body.receipt || undefined,
        });
        sendJson(res, 200, { entries });
        return;
      }

      // Personal Identity Card (`profile`)
      if (method === 'GET' && pathname === '/api/v1/profile') {
        sendJson(res, 200, profileStore.getHumanView({ offTheRecord: humanCtx.offTheRecord, sessionId: humanCtx.sessionId }));
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/profile/unlock') {
        if (!checkAuthSensitiveRate('profile-unlock')) {
          sendProblem(res, 429, 'RATE_LIMITED', 'Too many profile unlock attempts', pathname);
          return;
        }
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['passphrase'],
          required: ['passphrase'],
          rules: {
            passphrase: (v) => (typeof v === 'string' && v.length >= 1 && v.length <= 256 ? null : 'Invalid passphrase'),
          },
        });
        sendJson(res, 200, profileStore.getHumanView({ passphrase: body.passphrase, offTheRecord: humanCtx.offTheRecord, sessionId: humanCtx.sessionId }));
        return;
      }

      if (method === 'PATCH' && pathname === '/api/v1/profile/card') {
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['enabled'],
          required: ['enabled'],
          rules: {
            enabled: (v) => (typeof v === 'boolean' ? null : 'enabled must be boolean'),
          },
        });
        const mutation = profileStore.setCardEnabled(body.enabled, { actor: 'human', offTheRecord: humanCtx.offTheRecord, sessionId: humanCtx.sessionId });
        sendJson(res, 200, { ...profileStore.getHumanView({ offTheRecord: humanCtx.offTheRecord, sessionId: humanCtx.sessionId }), ...identitySyncWarningsOf(mutation) });
        return;
      }

      const profileShareMatch = pathname.match(/^\/api\/v1\/profile\/fields\/([a-z]+)\/share$/);
      if (method === 'PATCH' && profileShareMatch) {
        const field = profileShareMatch[1];
        if (!VALID_PROFILE_FIELDS.includes(field)) {
          sendProblem(res, 422, 'INVALID_PROFILE_FIELD', `Unsupported profile field: ${field}`, pathname);
          return;
        }
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['shareWithAgents', 'passphrase', 'expectedVersion'],
          required: ['shareWithAgents'],
          rules: {
            shareWithAgents: (v) => (typeof v === 'boolean' ? null : 'shareWithAgents must be boolean'),
            passphrase: (v) => (typeof v === 'string' && v.length <= 256 ? null : 'Invalid passphrase'),
            expectedVersion: (v) => (Number.isInteger(v) && v >= 1 ? null : 'expectedVersion must be a positive integer'),
          },
        });
        if (body.shareWithAgents === true && body.expectedVersion === undefined) {
          sendProblem(res, 422, 'EXPECTED_VERSION_REQUIRED', 'expectedVersion is required when enabling profile field sharing', pathname);
          return;
        }
        const mutation = profileStore.setFieldShare(field, body.shareWithAgents, {
          passphrase: body.passphrase || undefined,
          expectedVersion: body.expectedVersion,
          actor: 'human',
          offTheRecord: humanCtx.offTheRecord,
          sessionId: humanCtx.sessionId,
        });
        sendJson(res, 200, { ...profileStore.getHumanView({ passphrase: body.passphrase || undefined, offTheRecord: humanCtx.offTheRecord, sessionId: humanCtx.sessionId }), ...identitySyncWarningsOf(mutation) });
        return;
      }

      const profileFieldMatch = pathname.match(/^\/api\/v1\/profile\/fields\/([a-z]+)$/);
      if (method === 'PUT' && profileFieldMatch) {
        const field = profileFieldMatch[1];
        if (!VALID_PROFILE_FIELDS.includes(field)) {
          sendProblem(res, 422, 'INVALID_PROFILE_FIELD', `Unsupported profile field: ${field}`, pathname);
          return;
        }
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['value', 'shareWithAgents', 'confirmShare', 'passphrase'],
          required: ['value'],
          rules: {
            shareWithAgents: (v) => (typeof v === 'boolean' ? null : 'shareWithAgents must be boolean'),
            confirmShare: (v) => (typeof v === 'boolean' ? null : 'confirmShare must be boolean'),
            passphrase: (v) => (typeof v === 'string' && v.length <= 256 ? null : 'Invalid passphrase'),
          },
        });
        const mutation = profileStore.setField(field, body.value, {
          shareWithAgents: Boolean(body.shareWithAgents),
          confirmShare: Boolean(body.confirmShare),
          passphrase: body.passphrase || undefined,
          actor: 'human',
          offTheRecord: humanCtx.offTheRecord,
          sessionId: humanCtx.sessionId,
        });
        sendJson(res, 200, { ...profileStore.getHumanView({ passphrase: body.passphrase || undefined, offTheRecord: humanCtx.offTheRecord, sessionId: humanCtx.sessionId }), ...identitySyncWarningsOf(mutation) });
        return;
      }

      const candidateMatch = pathname.match(/^\/api\/v1\/profile\/candidates\/([^/]+)\/decide$/);
      if (method === 'POST' && candidateMatch) {
        const candidateId = decodeURIComponent(candidateMatch[1]);
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['outcome', 'shareWithAgents', 'passphrase'],
          required: ['outcome'],
          rules: {
            outcome: (v) => (v === 'approved' || v === 'rejected' ? null : 'outcome must be approved or rejected'),
            shareWithAgents: (v) => (typeof v === 'boolean' ? null : 'shareWithAgents must be boolean'),
            passphrase: (v) => (typeof v === 'string' && v.length <= 256 ? null : 'Invalid passphrase'),
          },
        });
        const mutation = profileStore.decideCandidate(candidateId, {
          outcome: body.outcome,
          shareWithAgents: Boolean(body.shareWithAgents),
          passphrase: body.passphrase || undefined,
          actor: 'human',
          offTheRecord: humanCtx.offTheRecord,
          sessionId: humanCtx.sessionId,
        });
        sendJson(res, 200, { ...profileStore.getHumanView({ passphrase: body.passphrase || undefined, offTheRecord: humanCtx.offTheRecord, sessionId: humanCtx.sessionId }), ...identitySyncWarningsOf(mutation) });
        return;
      }

      // Slips, Revisions, Proposals, Edges, Graph, Context-Pack
      // The card list: newest change first, across every open vault unless one is named.
      if (method === 'GET' && pathname === '/api/v1/cards') {
        const query = validateQuery(parsedUrl.searchParams, {
          allowed: ['vault', 'state', 'expired', 'verified', 'kind', 'domain', 'tag', 'q', 'limit', 'cursor'],
          rules: {
            state: (value) => ['active', 'superseded', 'archived'].includes(value) ? null : 'Expected active, superseded or archived.',
            expired: (value) => ['hide', 'only'].includes(value) ? null : 'Expected hide or only.',
            verified: (value) => ['yes', 'no'].includes(value) ? null : 'Expected yes or no.',
          },
        });
        sendJson(res, 200, store.browseSlips({
          vault: query.vault ? normalizeVaultName(query.vault) : undefined,
          state: query.state,
          includeExpired: query.expired !== 'hide',
          onlyExpired: query.expired === 'only',
          verified: query.verified ? query.verified === 'yes' : undefined,
          kind: query.kind, domain: query.domain, tag: query.tag, q: query.q?.trim() || undefined,
          limit: query.limit, cursor: query.cursor,
          ctx: humanCtx,
        }));
        return;
      }

      // Exactly the text an agent receives when a session starts in this project.
      if (method === 'GET' && pathname === '/api/v1/start-summary') {
        const { project } = validateQuery(parsedUrl.searchParams, { allowed: ['project'] });
        const summary = buildMemoryRadar({
          store, profileStore, cwd: null, project: project || 'global',
          ctx: { actor: 'agent', sessionId: 'studio-pack-sim', harness: 'web-ui', offTheRecord: humanCtx.offTheRecord },
        });
        sendJson(res, 200, { project: summary.projectSlug, markdown: summary.markdown, estimatedTokens: summary.estimatedTokens });
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/slips') {
        const vault = normalizeVaultName(parsedUrl.searchParams.get('vault') || 'engineering');
        const state = parsedUrl.searchParams.get('state') || 'active';
        const kind = parsedUrl.searchParams.get('kind') || undefined;
        const domain = parsedUrl.searchParams.get('domain') || undefined;
        const tag = parsedUrl.searchParams.get('tag') || undefined;
        const q = (parsedUrl.searchParams.get('q') || '').trim();
        const rawLimit = Number(parsedUrl.searchParams.get('limit') || 50);
        const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 50;
        const rawCursor = Number(parsedUrl.searchParams.get('cursor') || 0);
        const cursor = Number.isFinite(rawCursor) && rawCursor >= 0 ? Math.trunc(rawCursor) : 0;

        if (q && state === 'active') {
          const recalled = store.recallSlips(q, {
            vault,
            kind,
            domain,
            tags: tag ? [tag] : undefined,
            limit,
            includeSuperseded: false,
            noTouch: true,
            ctx: humanCtx,
          });
          sendJson(res, 200, { items: recalled.hits || [], nextCursor: null });
          return;
        }

        const listed = store.listSlips({
          vault,
          state,
          kind,
          domain,
          tag,
          q: q || undefined,
          limit,
          cursor,
          ctx: humanCtx,
        });
        sendJson(res, 200, listed);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/slips') {
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: [
            'vault',
            'project',
            'title',
            'text',
            'kind',
            'domain',
            'fix',
            'rationale',
            'alternatives',
            'tags',
            'files',
            'confidence',
            'pinned',
            'tentative',
            'ttl',
            'humanVerified',
            'allowSecret',
            'actor',
          ],
          required: ['text'],
          rules: {
            text: (v) => (typeof v === 'string' && v.trim().length >= 3 && v.length <= 8000 ? null : 'text must be 3..8000 chars'),
            title: (v) => (typeof v === 'string' && v.length <= 96 ? null : 'title must be <= 96 chars'),
            kind: (v) => (VALID_KINDS.includes(v) ? null : `kind must be one of ${VALID_KINDS.join(', ')}`),
            tentative: (v) => (typeof v === 'boolean' ? null : 'tentative must be boolean'),
            ttl: (v) => (typeof v === 'string' && v.length <= 24 ? null : 'ttl must be a short duration string like 7d'),
            actor: (v) => (v === 'human' || v === 'agent' ? null : 'actor must be human or agent'),
          },
        });
        const ctx = makeCtx(body.actor);
        const result = store.rememberSlip({
          vault: body.vault ? normalizeVaultName(body.vault) : undefined,
          project: body.project || undefined,
          title: body.title || undefined,
          text: body.text,
          kind: body.kind || 'fact',
          domain: body.domain || 'general',
          fix: body.fix || undefined,
          rationale: body.rationale || undefined,
          alternatives: body.alternatives || undefined,
          tags: normalizeTags(body.tags),
          files: normalizeFiles(body.files),
          confidence: body.confidence,
          pinned: Boolean(body.pinned),
          tentative: Boolean(body.tentative),
          ttl: body.ttl || undefined,
          humanVerified: ctx.actor === 'human' ? Boolean(body.humanVerified) : false,
          allowSecret: Boolean(body.allowSecret),
        }, ctx);
        sendJson(res, 201, result);
        return;
      }

      const slipActionMatch = pathname.match(/^\/api\/v1\/slips\/([^/]+)\/(\d+)(?:\/(undo|archive|supersede))?$/);
      if (slipActionMatch) {
        const vault = normalizeVaultName(decodeURIComponent(slipActionMatch[1]));
        const id = Number(slipActionMatch[2]);
        const subAction = slipActionMatch[3] || '';

        if (method === 'GET' && !subAction) {
          const detail = store.getSlip(vault, id, humanCtx);
          sendJson(res, 200, detail);
          return;
        }

        if (method === 'PATCH' && !subAction) {
          const body = validateSchema(await readJsonBody(req, pathname), {
            allowed: [
              'ifRev',
              'title',
              'text',
              'kind',
              'domain',
              'fix',
              'rationale',
              'alternatives',
              'tags',
              'files',
              'confidence',
              'pinned',
              'tentative',
              'ttl',
              'humanVerified',
              'actor',
            ],
            required: ['ifRev'],
            rules: {
              ifRev: (v) => (Number.isInteger(v) && v >= 1 ? null : 'ifRev must be integer >= 1'),
              title: (v) => (typeof v === 'string' && v.length <= 96 ? null : 'title must be <= 96 chars'),
              kind: (v) => (VALID_KINDS.includes(v) ? null : 'Invalid kind'),
              tentative: (v) => (typeof v === 'boolean' ? null : 'tentative must be boolean'),
              ttl: (v) => (typeof v === 'string' && v.length <= 24 ? null : 'ttl must be a short duration string like 7d'),
              actor: (v) => (v === 'human' || v === 'agent' ? null : 'actor must be human or agent'),
            },
          });
          const ctx = makeCtx(body.actor);
          const patch = { ...body };
          delete patch.actor;
          if (patch.tags !== undefined) patch.tags = normalizeTags(patch.tags);
          if (patch.files !== undefined) patch.files = normalizeFiles(patch.files);
          if (ctx.actor !== 'human') delete patch.humanVerified;
          const result = store.editSlip(vault, id, patch, ctx);
          sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && subAction === 'undo') {
          const body = validateSchema(await readJsonBody(req, pathname), {
            allowed: ['toRev', 'ifRev', 'actor'],
            required: ['toRev', 'ifRev'],
            rules: {
              toRev: (v) => (Number.isInteger(v) && v >= 1 ? null : 'toRev must be integer >= 1'),
              ifRev: (v) => (Number.isInteger(v) && v >= 1 ? null : 'ifRev must be integer >= 1'),
              actor: (v) => (v === 'human' || v === 'agent' ? null : 'Invalid actor'),
            },
          });
          const result = store.undoSlip(vault, id, { toRev: body.toRev, ifRev: body.ifRev }, makeCtx(body.actor));
          sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && subAction === 'archive') {
          const body = validateSchema(await readJsonBody(req, pathname), {
            allowed: ['ifRev', 'actor'],
            rules: {
              ifRev: (v) => (Number.isInteger(v) && v >= 1 ? null : 'ifRev must be integer >= 1'),
              actor: (v) => (v === 'human' || v === 'agent' ? null : 'Invalid actor'),
            },
          });
          const result = store.archiveSlip(vault, id, { ifRev: body.ifRev }, makeCtx(body.actor));
          sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && subAction === 'supersede') {
          const body = validateSchema(await readJsonBody(req, pathname), {
            allowed: [
              'title', 'text', 'kind', 'domain', 'fix', 'rationale', 'alternatives', 'tags', 'files', 'pinned', 'tentative', 'ttl',
              'humanVerified', 'ifRev', 'actor',
            ],
            required: ['text'],
            rules: {
              alternatives: (v) => (typeof v === 'string' && v.length <= 8000 ? null : 'Invalid alternatives'),
              pinned: (v) => (typeof v === 'boolean' ? null : 'pinned must be boolean'),
              humanVerified: (v) => (typeof v === 'boolean' ? null : 'humanVerified must be boolean'),
              ifRev: (v) => (Number.isInteger(v) && v >= 1 ? null : 'ifRev must be integer >= 1'),
              text: (v) => (typeof v === 'string' && v.trim().length >= 3 && v.length <= 8000 ? null : 'Invalid text'),
              tentative: (v) => (typeof v === 'boolean' ? null : 'tentative must be boolean'),
              ttl: (v) => (typeof v === 'string' && v.length <= 24 ? null : 'ttl must be a short duration string like 7d'),
              actor: (v) => (v === 'human' || v === 'agent' ? null : 'Invalid actor'),
            },
          });
          const ctx = makeCtx(body.actor);
          const result = store.supersedeSlip(vault, id, {
            ...pickSlipFields(body), title: body.title, ttl: body.ttl, humanVerified: body.humanVerified, ifRev: body.ifRev,
          }, ctx);
          sendJson(res, 200, result);
          return;
        }
      }

      if (method === 'POST' && pathname === '/api/v1/edges') {
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['vault', 'fromId', 'toId', 'edgeKind', 'label', 'validFrom', 'validUntil'],
          required: ['fromId', 'toId', 'edgeKind'],
          rules: {
            fromId: (v) => (Number.isInteger(v) && v >= 1 ? null : 'fromId must be positive integer'),
            toId: (v) => (Number.isInteger(v) && v >= 1 ? null : 'toId must be positive integer'),
            edgeKind: (v) => (VALID_EDGE_KINDS.includes(v) ? null : 'Invalid edgeKind'),
          },
        });
        const vault = normalizeVaultName(body.vault || 'engineering');
        const edge = store.linkSlips(vault, {
          fromId: body.fromId,
          toId: body.toId,
          edgeKind: body.edgeKind,
          label: body.label || undefined,
          validFrom: body.validFrom,
          validUntil: body.validUntil,
        }, humanCtx);
        sendJson(res, 201, { edge });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/pairs/settle') {
        const { vault, ...pair } = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['vault', 'aId', 'bId', 'aRev', 'bRev'],
          required: ['aId', 'bId', 'aRev', 'bRev'],
          rules: { aId: slipIdField, bId: slipIdField, aRev: slipIdField, bRev: slipIdField },
        });
        sendJson(res, 200, store.settlePair(normalizeVaultName(vault || 'engineering'), pair, humanCtx));
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/proposals') {
        const vaultParam = parsedUrl.searchParams.get('vault');
        const status = parsedUrl.searchParams.get('status') || 'pending';
        const proposals = store.listProposals({
          vault: vaultParam ? normalizeVaultName(vaultParam) : undefined,
          status,
          ctx: humanCtx,
        });
        sendJson(res, 200, { proposals });
        return;
      }

      const proposalDecideMatch = pathname.match(/^\/api\/v1\/proposals\/([^/]+)\/([^/]+)\/decide$/);
      if (method === 'POST' && proposalDecideMatch) {
        const vault = normalizeVaultName(decodeURIComponent(proposalDecideMatch[1]));
        const proposalId = decodeURIComponent(proposalDecideMatch[2]);
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['outcome', 'ifReviewFingerprint'],
          required: ['outcome'],
          rules: {
            outcome: (v) => (v === 'accepted' || v === 'rejected' || v === 'withdrawn' ? null : 'Invalid outcome'),
            ifReviewFingerprint: (v) => (typeof v === 'string' && v.length >= 8 && v.length <= 64 ? null : 'Invalid ifReviewFingerprint'),
          },
        });
        const decision = store.decideProposal(
          vault,
          proposalId,
          { outcome: body.outcome, ifReviewFingerprint: body.ifReviewFingerprint },
          humanCtx
        );
        sendJson(res, 200, decision);
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/graph') {
        const rawVaults = parsedUrl.searchParams.get('vaults');
        const vaults = rawVaults
          ? rawVaults.split(',').map((s) => s.trim()).filter(Boolean).map(normalizeVaultName)
          : undefined;
        const domain = parsedUrl.searchParams.get('domain') || undefined;
        const kind = parsedUrl.searchParams.get('kind') || undefined;
        const query = parsedUrl.searchParams.get('query') || undefined;
        const rawBudget = Number(parsedUrl.searchParams.get('budgetPreviewTokens') || 0);
        const budgetPreviewTokens = rawBudget > 0 ? Math.min(8000, Math.max(100, Math.trunc(rawBudget))) : undefined;
        const graph = store.getGraph({
          vaults,
          domain,
          kind,
          query,
          budgetPreviewTokens,
          ctx: humanCtx,
        });
        sendJson(res, 200, graph);
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/canvas-export') {
        const vaultParam = parsedUrl.searchParams.get('vault');
        const vaults = vaultParam ? [normalizeVaultName(vaultParam)] : undefined;
        const graph = store.getGraph({ vaults, ctx: humanCtx });
        sendJson(res, 200, buildCanvasFromGraph(graph));
        return;
      }

      if ((method === 'POST' || method === 'GET') && pathname === '/api/v1/context-pack') {
        let params;
        if (method === 'POST') {
          params = validateSchema(await readJsonBody(req, pathname), {
            allowed: ['query', 'project', 'vault', 'domain', 'files', 'budget', 'includeSuperseded', 'sessionId'],
            rules: {
              query: (v) => (typeof v === 'string' && v.length <= 1000 ? null : 'Invalid query'),
              budget: (v) => (Number.isInteger(v) && v >= 100 && v <= 16_000 ? null : 'budget must be 100..16000'),
            },
          });
        } else {
          const rawBudget = Number(parsedUrl.searchParams.get('budget') || 1200);
          params = {
            query: parsedUrl.searchParams.get('query') || '',
            project: parsedUrl.searchParams.get('project') || undefined,
            vault: parsedUrl.searchParams.get('vault') || undefined,
            domain: parsedUrl.searchParams.get('domain') || undefined,
            budget: Number.isFinite(rawBudget) ? Math.min(16_000, Math.max(100, Math.trunc(rawBudget))) : 1200,
          };
        }

        const packSessionId = params.sessionId || 'studio-pack-sim';
        const pack = store.buildContextPack(params.query || '', {
          project: params.project || undefined,
          vault: params.vault ? normalizeVaultName(params.vault) : undefined,
          domain: params.domain || undefined,
          files: normalizeFiles(params.files),
          budget: params.budget ?? 1200,
          includeSuperseded: Boolean(params.includeSuperseded),
          ctx: {
            actor: 'agent',
            sessionId: packSessionId,
            harness: 'web-ui',
            offTheRecord: isServerOffTheRecord(packSessionId),
          },
        });
        const packedIds = [];
        for (const group of Object.values(pack.sections || {})) {
          if (Array.isArray(group)) {
            for (const item of group) {
              if (item && item.id != null) {
                packedIds.push(`${item.vault || 'engineering'}:${item.id}`);
              }
            }
          }
        }
        sendJson(res, 200, { ...pack, packedIds });
        return;
      }

      // Sessions & Turn Fork Capsule Studio
      const allowHostSessions = !demo;
      if (method === 'GET' && pathname === '/api/v1/sessions') {
        const harnessFilter = parsedUrl.searchParams.get('harness') || undefined;
        const rawLimit = Number(parsedUrl.searchParams.get('limit') || 40);
        const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 40;
        const sessions = discoverSessions({
          customDirs: customSessionDirs,
          harnessFilter,
          limit,
          store,
          includeHostDirs: allowHostSessions,
          ctx: humanCtx,
        });
        sendJson(res, 200, { sessions });
        return;
      }

      const sessionDistillMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/distill$/);
      if (method === 'POST' && sessionDistillMatch) {
        const sessionRef = decodeURIComponent(sessionDistillMatch[1]);
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['turnIndex', 'vault', 'kind', 'domain', 'customTitle', 'customText', 'fix', 'rationale', 'tags'],
          required: ['turnIndex'],
          rules: {
            turnIndex: (v) => (Number.isInteger(v) && v >= 0 ? null : 'turnIndex must be non-negative integer'),
            kind: (v) => (VALID_KINDS.includes(v) ? null : 'Invalid kind'),
          },
        });
        const distilled = distillTurnToSlip({
          store,
          sessionRef,
          turnIndex: body.turnIndex,
          vault: body.vault ? normalizeVaultName(body.vault) : 'engineering',
          kind: body.kind || 'decision',
          domain: body.domain || 'general',
          customTitle: body.customTitle || undefined,
          customText: body.customText || undefined,
          fix: body.fix || undefined,
          rationale: body.rationale || undefined,
          tags: normalizeTags(body.tags),
          customDirs: customSessionDirs,
          includeHostDirs: allowHostSessions,
          ctx: humanCtx,
        });
        sendJson(res, 201, distilled);
        return;
      }

      const sessionForkMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/fork$/);
      if (method === 'POST' && sessionForkMatch) {
        const sessionRef = decodeURIComponent(sessionForkMatch[1]);
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['upToTurn', 'branchGoal', 'vault', 'budget'],
          required: ['upToTurn'],
          rules: {
            upToTurn: (v) => (Number.isInteger(v) && v >= 0 ? null : 'upToTurn must be non-negative integer'),
            budget: (v) => (Number.isInteger(v) && v >= 100 && v <= 16_000 ? null : 'Invalid budget'),
          },
        });
        const capsule = await compileForkCapsule({
          store,
          sessionRef,
          upToTurn: body.upToTurn,
          branchGoal: body.branchGoal || '',
          vault: body.vault ? normalizeVaultName(body.vault) : 'engineering',
          budget: body.budget ?? 1000,
          customDirs: customSessionDirs,
          spawnAntigravity: false,
          includeHostDirs: allowHostSessions,
          ctx: humanCtx,
        });
        sendJson(res, 200, capsule);
        return;
      }

      const sessionTimelineMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/);
      if (method === 'GET' && sessionTimelineMatch) {
        const sessionRef = decodeURIComponent(sessionTimelineMatch[1]);
        const timeline = readSessionTimeline(sessionRef, {
          customDirs: customSessionDirs,
          store,
          includeHostDirs: allowHostSessions,
          ctx: humanCtx,
        });
        sendJson(res, 200, timeline);
        return;
      }

      // Hygiene & 8-Ecosystem Interop Bridge
      if (method === 'GET' && pathname === '/api/v1/hygiene') {
        const vaultParam = parsedUrl.searchParams.get('vault');
        const vault = vaultParam ? normalizeVaultName(vaultParam) : undefined;
        sendJson(res, 200, {
          audit: store.runAudit({ vault, withPairs: true, ctx: humanCtx }),
          stale: store.runAuditStale({ vault, ctx: humanCtx }),
          stats: store.getStats({ vault, ctx: humanCtx }),
          doctor: store.doctor(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/hygiene/fix') {
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['action', 'vault', 'slipId', 'duplicateId', 'slipRev', 'duplicateRev', 'dryRun'],
          required: ['action'],
          rejectNull: true,
          rules: {
            action: (value) => HYGIENE_FIX_ACTIONS.includes(value) ? null : `Expected one of ${HYGIENE_FIX_ACTIONS.join(', ')}.`,
            vault: nonEmptyString,
            slipId: slipIdField,
            duplicateId: slipIdField,
            slipRev: slipIdField,
            duplicateRev: slipIdField,
            dryRun: booleanField,
          },
        });
        sendJson(res, 200, store.applyHygieneFix({ ...body, ctx: humanCtx }));
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/hygiene/prompt') {
        const { vault } = validateQuery(parsedUrl.searchParams, { allowed: ['vault'], rules: { vault: nonEmptyString } });
        sendJson(res, 200, store.buildHygieneAgentPrompt({ vault, ctx: humanCtx }));
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/interop/discover') {
        validateQuery(parsedUrl.searchParams, { allowed: [] });
        if (demo) {
          const demoSessions = discoverSessions({
            customDirs: customSessionDirs,
            store,
            includeHostDirs: false,
            limit: 40,
          });
          sendJson(res, 200, {
            sources: buildSyntheticDiscoveredSources(demoSessions.length),
            scannedAt: new Date().toISOString(),
          });
          return;
        }
        sendJson(
          res,
          200,
          discoverExternalMemorySources({
            env,
            store,
            includeHostDirs: allowHostSessions && !env?.SLIPDEX_HOME_OVERRIDE,
            customDirs: customSessionDirs,
          })
        );
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/harvest') {
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['since', 'dryRun'],
          rejectNull: true,
          rules: { since: nonEmptyString, dryRun: booleanField },
        });
        sendJson(res, 200, harvestSessions({
          store, since: body.since || '30d', dryRun: Boolean(body.dryRun), ctx: humanCtx, customDirs: customSessionDirs,
          includeHostDirs: allowHostSessions,
        }));
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/interop/import') {
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['sourcePath', 'format', 'vault', 'dryRun', 'allowSecret'],
          required: ['sourcePath', 'format'],
          rules: {
            sourcePath: (v) => (typeof v === 'string' && v.trim().length > 0 && !v.startsWith('\\\\') && !v.startsWith('//')
              ? null
              : 'Invalid or network UNC sourcePath'),
            format: (v) => (VALID_ADAPTERS.includes(v) ? null : `format must be one of ${VALID_ADAPTERS.join(', ')}`),
          },
        });
        const report = importExternal({
          store,
          profileStore,
          sourcePath: resolveFormPath(body.sourcePath, demo && store.paths.dataRoot),
          format: body.format,
          vault: body.vault || undefined,
          dryRun: Boolean(body.dryRun),
          allowSecret: Boolean(body.allowSecret),
          ctx: {
            actor: 'import',
            sessionId: 'studio-import',
            harness: 'web-ui',
            offTheRecord: isServerOffTheRecord('studio-import'),
          },
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/interop/export') {
        const body = validateSchema(await readJsonBody(req, pathname), {
          allowed: ['targetPath', 'format', 'vault', 'project', 'includeSharedProfile', 'dryRun'],
          required: ['targetPath', 'format'],
          rules: {
            targetPath: (v) => (typeof v === 'string' && v.trim().length > 0 && !v.startsWith('\\\\') && !v.startsWith('//')
              ? null
              : 'Invalid or network UNC targetPath'),
            format: (v) => (VALID_ADAPTERS.includes(v) ? null : `format must be one of ${VALID_ADAPTERS.join(', ')}`),
          },
        });
        const exportCtx = { ...humanCtx, offTheRecord: isServerOffTheRecord(humanCtx.sessionId) };
        if (!body.dryRun && exportCtx.offTheRecord) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Exports to disk are blocked while off-the-record is active', { status: 403 });
        }
        const report = exportExternal({
          store,
          profileStore,
          targetPath: resolveFormPath(body.targetPath, demo && store.paths.dataRoot),
          format: body.format,
          vault: normalizeVaultName(body.vault || 'engineering'),
          project: body.project || undefined,
          includeSharedProfile: Boolean(body.includeSharedProfile),
          dryRun: Boolean(body.dryRun),
          ctx: exportCtx,
        });
        sendJson(res, 200, report);
        return;
      }

      sendProblem(res, 404, 'ROUTE_NOT_FOUND', `No API route matches ${method} ${pathname}`, pathname);
    } catch (err) {
      if (err instanceof SlipdexError) {
        sendProblem(res, err.status || 400, err.code, err.detail || err.message, pathname, {
          errors: err.errors,
          hint: err.hint,
        });
        return;
      }
      if (err?.code === 'ENOENT' && pathname === '/api/v1/interop/import') {
        return sendProblem(res, 404, 'SOURCE_NOT_FOUND', 'There is no file or folder at this path', pathname);
      }
      return sendProblem(
        res,
        500,
        'INTERNAL_SERVER_ERROR',
        'Unexpected local studio server failure',
        pathname
      );
    }
  });

  server.keepAliveTimeout = 5000;
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        actualPort = addr.port;
      }
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    // Bind strictly to loopback 127.0.0.1 (`SEC-021`)
    server.listen(Number(port), '127.0.0.1');
  });

  if (writeRuntimeFile && !demo && !isServerOffTheRecord() && store?.paths?.dataRoot) {
    const candidateRuntimePath = path.join(store.paths.dataRoot, STUDIO_RUNTIME_FILENAME);
    await fs.mkdir(store.paths.dataRoot, { recursive: true, mode: 0o700 });
    const runtimePayload = {
      pid: process.pid,
      host: '127.0.0.1',
      port: actualPort,
      demo: false,
      offTheRecord: false,
      startedAt: new Date().toISOString(),
      idleTimeoutMs: effectiveIdleTimeoutMs,
      mintSecret,
    };
    const tmpRuntime = path.join(store.paths.dataRoot, `.studio-runtime-${process.pid}-${crypto.randomUUID()}.tmp`);
    await fs.writeFile(tmpRuntime, `${JSON.stringify(runtimePayload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpRuntime, candidateRuntimePath);
    runtimeFilePath = candidateRuntimePath;
  }

  touchActivity();

  async function cleanupRuntimeFile() {
    if (!runtimeFilePath) return false;
    const target = runtimeFilePath;
    runtimeFilePath = null;
    try {
      const existingRaw = await fs.readFile(target, 'utf8');
      const existing = JSON.parse(existingRaw);
      if (existing && existing.pid === process.pid && existing.port === actualPort) {
        await fs.unlink(target);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async function close() {
    if (closingPromise) return closingPromise;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    closingPromise = (async () => {
      await cleanupRuntimeFile();
      await new Promise((resolve) => {
        process.off('SIGTERM', onSignal);
        process.off('SIGINT', onSignal);
        const hardTimer = setTimeout(() => {
          if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
          }
          resolve();
        }, 3000);
        hardTimer.unref();
        server.close(() => {
          clearTimeout(hardTimer);
          resolve();
        });
        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
      if (resolveClosed) resolveClosed();
    })();
    return closingPromise;
  }

  function onSignal() {
    const hardExit = setTimeout(() => process.exit(1), 5000);
    hardExit.unref();
    void close().finally(() => {
      clearTimeout(hardExit);
    });
  }

  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  const launchUrl = `http://127.0.0.1:${actualPort}/launch/${bootstrapCode}`;
  return {
    server,
    host: '127.0.0.1',
    port: actualPort,
    launchUrl,
    bootstrapCode,
    // In-process only (never over HTTP): fresh single-use launch link for a trusted parent such as the desktop shell.
    mintLaunchUrl: () => `http://127.0.0.1:${actualPort}/launch/${mintLaunchCode(5 * 60 * 1000)}`,
    runtimePath: runtimeFilePath,
    idleTimeoutMs: effectiveIdleTimeoutMs,
    close,
    closed: closedPromise,
  };
}

/**
 * Export a static Studio that needs no server: the client files plus `demo-data.js` with made-up entries.
 */
export async function exportStaticStudio({ outDir, sourceDataDir } = {}) {
  if (!outDir) {
    throw new SlipdexError('INVALID_OUT_DIR', 'exportStaticStudio requires outDir', {
      status: 422,
      exitCode: 2,
    });
  }
  if (sourceDataDir) {
    throw new SlipdexError(
      'SYNTHETIC_DEMO_ONLY',
      'exportStaticStudio builds public bundles exclusively from fresh synthetic fixtures and rejects external data directories.',
      { status: 403, exitCode: 2 }
    );
  }
  const resolvedOut = path.resolve(outDir);
  await fs.mkdir(resolvedOut, { recursive: true });

  let tempSeedDir = null;

  try {
    tempSeedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slipdex-static-seed-'));
    const seeded = seedDemoWorkspace(tempSeedDir);
    const dataDir = seeded.dataDir;
    const customSessionDirs = [seeded.sessionsDir];

    const leaseManager = createLeaseManager({ dataDir });
    const profileStore = createProfileStore({ dataDir, leaseManager });
    const sealedStore = createSealedStore({ dataDir });
    const store = createSlipdexStore({
      dataDir,
      leaseManager,
      profileStore,
      sealedStore,
    });

    let snapshot;
    try {
      store.ensureVault('engineering', { mode: 'read-write', encryptionTier: 'open' });
      snapshot = buildStaticDatasetSnapshot({
        store,
        profileStore,
        sealedStore,
        customSessionDirs,
        isSyntheticDemo: true,
      });
    } finally {
      store.close();
      profileStore.close();
      sealedStore.close();
    }

    const assets = await readStudioAssets();
    const safeJson = JSON.stringify(snapshot).replace(/</g, '\\u003c');
    const demoDataJs = `window.__SLIPDEX_STATIC_DATA__ = ${safeJson};\n`;

    const targets = [
      ...[...assets].map(([file, content]) => ({ file, content })),
      { file: 'demo-data.js', content: demoDataJs },
      { file: 'favicon.svg', content: FAVICON_SVG },
      { file: '.nojekyll', content: '' },
    ];

    const filesWritten = [];
    for (const item of targets) {
      const dest = path.join(resolvedOut, item.file);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, item.content);
      filesWritten.push(dest);
    }

    return { outDir: resolvedOut, filesWritten };
  } finally {
    if (tempSeedDir) {
      await fs.rm(tempSeedDir, { recursive: true, force: true });
    }
  }
}
