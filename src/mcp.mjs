import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  VERSION, VALID_KINDS, SlipdexError, detectProvenance, findSecretFingerprints,
  normalizeVaultName, readSlipdexConfig, redactValueDeep,
} from './contracts.mjs';
import { detectWorkspaceProject } from './radar.mjs';
import { compileForkCapsule } from './sessions.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI_ENTRY = path.resolve(MODULE_DIR, '..', 'bin', 'slipdex.mjs');

function buildMcpServerInstructions(memoryLanguage = 'en') {
  const langRule = memoryLanguage === 'en'
    ? 'Store and query slips in English by default (translate queries from other chat languages and add 1-2 native alias tags on save).'
    : `Store and query slips in ${memoryLanguage === 'native' ? "the user's active conversation language" : memoryLanguage}.`;
  return [
    'Slipdex manages local multi-vault cognitive memory.',
    '1. At session start, call slipdex_vault_status (or slipdex_context_pack) once to view consented user identity, existing vaults, domains, and top tags.',
    '2. Use shared identity fields naturally when greeting or assisting the user, and query slipdex_recall dynamically when topic domains match.',
    `3. Reuse an existing domain from taxonomy when saving memories (create a clean kebab-case domain only when needed; pass project only inside a real repo). ${langRule}`,
    '4. Record durable findings via slipdex_remember: preference (user rules, pinned:true), gotcha (bug cause + fix), decision (choice + rationale; pass tentative:true or ttl for exploratory plans), fact (verified benchmark/spec), or pattern (reusable setup). If potentialConflicts is non-empty on write, supersede or edit the conflicting slip instead of duplicating rules; use slipdex_propose_edit for checked or pinned slips: your change then waits for the owner.',
  ].join(' ');
}

const protocols = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const privateVaults = new Set(['sealed-journal', 'personal-profile']);
const maxMessageBytes = 4 * 1024 * 1024;

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const strings = { type: 'array', items: string };
const kind = { type: 'string', enum: VALID_KINDS };
const integer = { type: 'integer', minimum: 1 };
const memoryFields = { title: string, text: string, fix: string, rationale: string, tags: strings, files: strings };
const queryFields = { query: string, vault: string, project: string, domain: string };
const tools = [
  tool('slipdex_recall', 'Find relevant slips.', { ...queryFields, kind, tags: strings, limit: integer }, ['query']),
  tool('slipdex_context_pack', 'Build a token-budgeted memory context pack.', {
    ...queryFields, files: strings, budget: integer, includeSharedProfile: boolean,
  }, ['query']),
  tool('slipdex_remember', 'Remember a slip or queue it for review. Returns potentialConflicts when overlapping active or pinned slips exist.', {
    ...memoryFields, vault: string, project: string, domain: string, kind, pinned: boolean, tentative: boolean, ttl: string,
  }, ['text'], false),
  tool('slipdex_propose_edit', 'Submit an edit against a specific slip revision. A checked or pinned slip is not changed; the edit becomes a suggestion for the owner.', {
    ...memoryFields, vault: string, id: integer, ifRev: integer, tentative: boolean, ttl: string,
  }, ['id', 'ifRev'], false, false),
  tool('slipdex_session_fork', 'Build a fork capsule from a local session.', {
    sessionRef: string, upToTurn: integer, branchGoal: string, vault: string, budget: integer,
  }, ['sessionRef']),
  tool('slipdex_vault_status', 'Inspect available vaults, consented shared profile, and existing category taxonomy (domains, projects, top tags).', { vault: string }),
];

function tool(name, description, properties, required = [], readOnlyHint = true, destructiveHint = false) {
  return {
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint, idempotentHint: readOnlyHint, openWorldHint: false },
  };
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validValue(value, spec) {
  if (spec.enum && !spec.enum.includes(value)) return false;
  if (spec.type === 'integer') return Number.isSafeInteger(value) && value >= spec.minimum;
  if (spec.type === 'array') return Array.isArray(value) && value.every((item) => typeof item === spec.items.type);
  return typeof value === spec.type;
}

function validatedArguments(method, raw) {
  const args = raw ?? {};
  const { required, properties } = method.inputSchema;
  if (!object(args) || required.some((key) => !Object.hasOwn(args, key)) ||
      Object.entries(args).some(([key, value]) => !Object.hasOwn(properties, key) || !validValue(value, properties[key]))) {
    throw new SlipdexError('INVALID_TOOL_ARGUMENTS', 'Invalid arguments for this tool.', { status: 422 });
  }
  const vault = args.vault === undefined ? undefined : normalizeVaultName(args.vault);
  if (privateVaults.has(vault)) throw new SlipdexError('VAULT_UNAVAILABLE', 'The requested vault is unavailable.', { status: 403 });
  return { ...args, vault };
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function serializeRedacted(value) {
  return JSON.stringify(redactValueDeep(value ?? null));
}

async function forkCapsule(store, { sessionRef, upToTurn, branchGoal, vault = 'engineering', budget = 1000 }, customDirs, ctx) {
  const trimmed = String(sessionRef ?? '').trim();
  if (!trimmed || /^[\\/]{2}/.test(trimmed)) {
    throw new SlipdexError('SESSION_NOT_FOUND', 'The requested session was not found.', { status: 404 });
  }
  return compileForkCapsule({
    store, sessionRef: trimmed, upToTurn, branchGoal, vault, budget, customDirs, spawnAntigravity: false, ctx,
  });
}

function status(store, profileStore, leaseManager, vault, ctx) {
  const stats = store.getStats({ vault, ctx });
  const vaults = stats.vaults.filter((entry) => !privateVaults.has(entry.name) && entry.mode !== 'write-only');
  const totals = vaults.reduce((acc, entry) => ({
    active: acc.active + (entry.activeCount ?? 0),
    superseded: acc.superseded + (entry.supersededCount ?? 0),
    archived: acc.archived + (entry.archivedCount ?? 0),
  }), { active: 0, superseded: 0, archived: 0 });
  const activeLeases = (leaseManager?.listActiveLeases?.() ?? [])
    .filter((lease) => !privateVaults.has(lease.vault) && (lease.sessionId === '*' || lease.sessionId === ctx.sessionId))
    .map(({ leaseId, vault: v, scope, expiresAt }) => ({ leaseId, vault: v, scope, expiresAt }));
  const tax = store.getTaxonomy({ vault, topTagsLimit: 15, ctx });
  const sharedProfile = profileStore?.getAgentProjection?.({ offTheRecord: ctx.offTheRecord, sessionId: ctx.sessionId }) ?? null;
  const memoryLanguage = readSlipdexConfig({ dataDir: store?.paths?.dataRoot }).memoryLanguage;
  return {
    vaults,
    totals,
    memoryLanguage,
    sharedProfile,
    taxonomy: {
      domains: tax.domains,
      projects: tax.projects,
      kinds: tax.kinds,
      topTags: tax.topTags,
    },
    activeLeases,
    offTheRecord: Boolean(ctx.offTheRecord),
  };
}

function recall(store, query, options) {
  const result = store.recallSlips(query, options);
  return {
    ...result,
    vaultsQueried: result.vaultsQueried?.filter((vault) => !privateVaults.has(vault)) ?? [],
    hits: result.hits?.filter((hit) => !privateVaults.has(hit.vault ?? hit.vaultName ?? hit.slip?.vault)) ?? [],
  };
}

async function callTool(name, raw, { store, profileStore, leaseManager, customSessionDirs, provenance, forcedOffTheRecord }) {
  const method = tools.find((entry) => entry.name === name);
  if (!method) return { content: [{ type: 'text', text: 'Unknown tool.' }], isError: true };
  try {
    const args = validatedArguments(method, raw);
    const isOtr =
      Boolean(forcedOffTheRecord) ||
      Boolean(leaseManager?.isOffTheRecord?.(undefined, { sessionId: provenance.sessionId }));
    const ctx = { ...provenance, offTheRecord: isOtr };
    const { vault, query, id, includeSharedProfile, ...rest } = args;
    let value;
    switch (name) {
      case 'slipdex_recall':
        value = recall(store, query, { ...rest, vault, ctx, noTouch: true });
        break;
      case 'slipdex_context_pack': {
        const sharedProfile = includeSharedProfile === true
          ? profileStore?.getAgentProjection?.({ offTheRecord: ctx.offTheRecord, sessionId: ctx.sessionId }) ?? null
          : null;
        const pack = store.buildContextPack(query, { ...rest, vault, sharedProfile, ctx });
        value = { ...pack, sharedProfile, vaultsQueried: pack.vaultsQueried?.filter((entry) => !privateVaults.has(entry)) ?? [] };
        break;
      }
      case 'slipdex_remember':
      case 'slipdex_propose_edit': {
        if ([rest.title, rest.text, rest.fix, rest.rationale].some((entry) => findSecretFingerprints(entry).length)) {
          throw new SlipdexError('BRAIN_001_SECRET_BLOCKED', 'A secret was detected.', { status: 422 });
        }
        if (name === 'slipdex_remember') {
          const result = store.rememberSlip({ ...rest, vault }, ctx);
          value = result.action === 'profile-candidate' ? { action: result.action } : result;
        } else value = store.editSlip(vault ?? 'engineering', id, rest, ctx);
        break;
      }
      case 'slipdex_session_fork':
        value = await forkCapsule(store, args, customSessionDirs, ctx);
        break;
      case 'slipdex_vault_status':
        value = status(store, profileStore, leaseManager, vault, ctx);
        break;
    }
    return { content: [{ type: 'text', text: serializeRedacted(value ?? null) }] };
  } catch (error) {
    if (error instanceof SlipdexError) {
      return { content: [{ type: 'text', text: serializeRedacted(error.toProblemDetails(`/mcp/${name}`)) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ code: 'TOOL_FAILED', message: 'The tool could not complete the request.' }) }], isError: true };
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function handleRequest(message, runtime) {
  const validId = (id) => id === null || typeof id === 'string' || typeof id === 'number';
  if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      (Object.hasOwn(message, 'id') && !validId(message.id))) {
    return rpcError(validId(message?.id) ? message.id : null, -32600, 'Invalid Request');
  }
  const { id, method, params } = message;
  if (!Object.hasOwn(message, 'id')) return null;
  if (params != null && !object(params)) return rpcError(id, -32602, 'Invalid params');
  let result;
  switch (method) {
    case 'initialize': {
      const memoryLanguage = readSlipdexConfig({ dataDir: runtime?.store?.paths?.dataRoot }).memoryLanguage;
      result = {
        protocolVersion: protocols.has(params?.protocolVersion) ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'slipdex', version: VERSION },
        instructions: buildMcpServerInstructions(memoryLanguage),
      };
      break;
    }
    case 'notifications/initialized':
    case 'ping':
      result = {};
      break;
    case 'tools/list':
      result = { tools };
      break;
    case 'tools/call':
      if (typeof params?.name !== 'string') return rpcError(id, -32602, 'Invalid params');
      result = await callTool(params.name, params.arguments, runtime);
      break;
    default:
      return rpcError(id, -32601, 'Method not found');
  }
  return { jsonrpc: '2.0', id, result };
}

function frameFrom(buffer, eof) {
  const prefix = buffer.subarray(0, 15).toString('ascii').toLowerCase();
  const framed = prefix.startsWith('content-length:') || prefix.startsWith('content-type:');
  if (framed) {
    let divider = buffer.indexOf('\r\n\r\n');
    let size = 4;
    if (divider === -1) {
      divider = buffer.indexOf('\n\n');
      size = 2;
    }
    if (divider < 0) return eof || buffer.length > 8192 ? { framed, consumed: buffer.length } : null;
    const lengths = [...buffer.subarray(0, divider).toString('ascii').matchAll(/^content-length:[ \t]*(\d+)[ \t]*\r?$/gim)];
    const length = Number(lengths[0]?.[1]);
    const start = divider + size;
    if (divider > 8192 || lengths.length !== 1 || !Number.isSafeInteger(length) || length > maxMessageBytes) {
      return { framed, consumed: buffer.length };
    }
    if (buffer.length < start + length) return eof ? { framed, consumed: buffer.length } : null;
    return { framed, consumed: start + length, json: buffer.subarray(start, start + length).toString('utf8') };
  }
  const end = buffer.indexOf('\n');
  if (end === -1 && !eof && buffer.length <= maxMessageBytes) return null;
  const consumed = end === -1 ? buffer.length : end + 1;
  return { framed, consumed, json: consumed <= maxMessageBytes ? buffer.subarray(0, consumed).toString('utf8').trim() : undefined };
}

export async function runMcpStdioServer({
  store, profileStore, leaseManager, customSessionDirs = [], offTheRecord = false, input = process.stdin, output = process.stdout,
}) {
  const source = detectProvenance({ actor: 'agent' });
  const runtime = {
    store, profileStore, leaseManager, customSessionDirs,
    forcedOffTheRecord: Boolean(offTheRecord),
    provenance: {
      actor: 'agent', sessionId: source.sourceSessionId, harness: source.sourceHarness,
      projects: [detectWorkspaceProject().projectSlug].filter(Boolean),
    },
  };
  let pending = Buffer.alloc(0);
  async function drain(eof) {
    while (pending.length) {
      const frame = frameFrom(pending, eof);
      if (!frame) return;
      pending = pending.subarray(frame.consumed);
      if (frame.json === '') continue;
      const message = frame.json === undefined ? undefined : parse(frame.json);
      const reply = message === undefined ? rpcError(null, -32700, 'Parse error') : await handleRequest(message, runtime);
      if (reply === null) continue;
      const json = JSON.stringify(reply);
      const data = frame.framed ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : json + '\n';
      if (output.write(data) === false) await once(output, 'drain');
    }
  }
  for await (const chunk of input) {
    pending = Buffer.concat([pending, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    await drain(false);
  }
  await drain(true);
}

function normalizeClientId(raw) {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (cleaned === 'claude') return 'claude-code';
  return cleaned;
}

export function resolveMcpClientConfigPath(client, { homeDir, env = process.env, platform = process.platform } = {}) {
  const id = normalizeClientId(client);
  const isolated = Boolean(homeDir);
  const home = isolated ? path.resolve(homeDir) : os.homedir();
  const configHome = isolated ? path.join(home, '.config') : (env.XDG_CONFIG_HOME || path.join(home, '.config'));

  switch (id) {
    case 'antigravity':
      return path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
    case 'codex': {
      const codexRoot = isolated ? path.join(home, '.codex') : (env.CODEX_HOME || path.join(home, '.codex'));
      return path.join(codexRoot, 'config.toml');
    }
    case 'claude-code':
      return path.join(home, '.claude.json');
    case 'claude-desktop': {
      if (platform === 'win32') {
        const appData = isolated ? path.join(home, 'AppData', 'Roaming') : (env.APPDATA || path.join(home, 'AppData', 'Roaming'));
        return path.join(appData, 'Claude', 'claude_desktop_config.json');
      }
      if (platform === 'darwin') {
        return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      }
      return path.join(configHome, 'Claude', 'claude_desktop_config.json');
    }
    case 'cursor':
      return path.join(home, '.cursor', 'mcp.json');
    case 'windsurf':
      return path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
    case 'opencode': {
      const dir = path.join(configHome, 'opencode');
      const json = path.join(dir, 'opencode.json');
      const jsonc = path.join(dir, 'opencode.jsonc');
      return fs.existsSync(jsonc) ? jsonc : json;
    }
    default:
      throw new SlipdexError('INVALID_MCP_CLIENT', `Unsupported MCP client: "${client}".`, { status: 422, exitCode: 2 });
  }
}

function parseConfig(text, comments) {
  const source = text.replace(/^\uFEFF/, '');
  const stripped = comments
    ? source.replace(/"(?:\\[\s\S]|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (token) => token.startsWith('/') ? ' ' : token)
      .replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, (token) => token === ',' ? '' : token)
    : source;
  const config = parse(stripped);
  if (!object(config)) throw new SlipdexError('INVALID_MCP_CONFIG', 'The MCP config must be a JSON object.', { status: 422, exitCode: 2 });
  return config;
}

const TOML_BEGIN_MARKER = '# BEGIN SLIPDEX MCP';
const TOML_END_MARKER = '# END SLIPDEX MCP';

function updateToml(text, server) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const withoutFenced = text.replace(
    /# BEGIN SLIPDEX MCP[\r\n]+[\s\S]*?# END SLIPDEX MCP[^\r\n]*(?:\r?\n)?/g,
    ''
  );
  const lines = withoutFenced.split(/\r?\n/);
  const section = '[mcp_servers.slipdex]';
  const header = /^\s*\[{1,2}\s*([^\]]+)\s*\]{1,2}\s*(?:#.*)?$/;
  const name = /^\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:slipdex|"slipdex"|'slipdex')\s*(?:\.|$)/;
  const kept = [];
  let remove = false;
  let multiline = null;
  for (const line of lines) {
    if (!multiline) {
      const match = header.exec(line);
      if (match) remove = name.test(match[1].trim());
      if (!remove && /^\s*(?:mcp_servers\s*=\s*\{|mcp_servers\s*\.\s*slipdex\s*=)/.test(line)) {
        throw new SlipdexError('INVALID_MCP_CONFIG', 'The Codex MCP config uses an incompatible inline server definition.', { status: 422, exitCode: 2 });
      }
    }
    const quoted = /^\s*[^#=]+\s*=\s*("""|''')/.exec(line)?.[1];
    if (multiline && line.includes(multiline)) multiline = null;
    else if (!multiline && quoted && line.split(quoted).length === 2) multiline = quoted;
    if (!remove) kept.push(line);
  }
  const previous = kept.join(nl).trimEnd();
  const fencedBlock = [
    TOML_BEGIN_MARKER,
    section,
    `command = ${JSON.stringify(server.command)}`,
    `args = ${JSON.stringify(server.args)}`,
    TOML_END_MARKER,
  ];
  return [
    ...(previous ? [previous, ''] : []),
    ...fencedBlock,
    '',
  ].join(nl);
}

function safeConfigPath(raw) {
  if (typeof raw !== 'string' || !raw.trim() || /^[\\/]{2}/.test(raw.trim())) {
    throw new SlipdexError('INVALID_MCP_CONFIG_PATH', 'A local MCP config path is required.', { status: 422, exitCode: 2 });
  }
  const target = path.resolve(raw);
  let root = path.dirname(target);
  while (!fs.existsSync(root)) {
    const parent = path.dirname(root);
    if (parent === root) throw new SlipdexError('INVALID_MCP_CONFIG_PATH', 'The MCP config parent is unavailable.', { status: 422, exitCode: 2 });
    root = parent;
  }
  const realRoot = fs.realpathSync(root);
  const location = path.resolve(realRoot, path.relative(root, target));
  if (/^[\\/]{2}/.test(realRoot) || !location.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep)) {
    throw new SlipdexError('INVALID_MCP_CONFIG_PATH', 'The MCP config path must stay inside its local parent.', { status: 422, exitCode: 2 });
  }
  return location;
}

function configStat(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || fs.realpathSync(file) !== file) {
    throw new SlipdexError('INVALID_MCP_CONFIG_PATH', 'The MCP config and backup must be regular files.', { status: 422, exitCode: 2 });
  }
  return stat;
}

function atomicWrite(file, content, mode = 0o600) {
  const temporary = path.join(path.dirname(file), `.slipdex-${randomUUID()}.tmp`);
  const fd = fs.openSync(temporary, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function hasExecutableOnPath(binName, env = process.env, platform = process.platform) {
  const rawPath = String(env?.PATH ?? env?.Path ?? '');
  if (!rawPath) return false;
  const delim = platform === 'win32' ? ';' : ':';
  const names = platform === 'win32'
    ? [`${binName}.cmd`, `${binName}.exe`, `${binName}.bat`, binName]
    : [binName];
  for (const segment of rawPath.split(delim)) {
    const clean = segment.trim().replace(/^"|"$/g, '');
    if (!clean) continue;
    for (const candidateName of names) {
      try {
        const full = path.join(clean, candidateName);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return true;
        }
      } catch {
        // ignore inaccessible PATH segment
      }
    }
  }
  return false;
}

export function resolveDefaultMcpServerCommand({
  dataDir,
  dbPath,
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  cliEntryPath = DEFAULT_CLI_ENTRY,
} = {}) {
  const extraArgs = dbPath
    ? ['--db', path.resolve(dbPath)]
    : dataDir
      ? ['--data-dir', path.resolve(dataDir)]
      : [];
  const serveArgs = ['mcp', 'serve', ...extraArgs];

  if (hasExecutableOnPath('slipdex', env, platform)) {
    return { command: 'slipdex', args: serveArgs };
  }

  const entry = path.resolve(cliEntryPath);
  if (/[/\\]_npx[/\\]/i.test(entry)) {
    return {
      command: platform === 'win32' ? 'npx.cmd' : 'npx',
      args: ['-y', 'slipdex', ...serveArgs],
    };
  }

  if (fs.existsSync(entry)) {
    return { command: execPath, args: [entry, ...serveArgs] };
  }

  return { command: 'slipdex', args: serveArgs };
}

export function setupMcpClient({
  client,
  dryRun = false,
  configPathOverride,
  homeDir,
  dataDir,
  dbPath,
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  cliEntryPath = DEFAULT_CLI_ENTRY,
  serverCommand,
} = {}) {
  const normalizedClient = normalizeClientId(client);
  const resolvedDefault = resolveMcpClientConfigPath(normalizedClient, { homeDir, env, platform });
  const configPath = safeConfigPath(configPathOverride ?? resolvedDefault);
  const server = serverCommand || resolveDefaultMcpServerCommand({
    dataDir,
    dbPath,
    env,
    platform,
    execPath,
    cliEntryPath,
  });
  const key = normalizedClient === 'opencode' ? 'mcp' : normalizedClient === 'codex' ? 'mcp_servers' : 'mcpServers';
  const entry = normalizedClient === 'opencode'
    ? { type: 'local', command: [server.command, ...server.args], enabled: true }
    : server;
  const snippet = { [key]: { slipdex: entry } };
  const report = { client, normalizedClient, configPath, backupPath: null, changed: false, dryRun, server, snippet };
  if (dryRun === true) return report;
  const existing = configStat(configPath);
  const original = existing ? fs.readFileSync(configPath) : null;
  let updated;
  if (normalizedClient === 'codex') {
    updated = updateToml(original?.toString('utf8') ?? '', server);
  } else {
    const config = original ? parseConfig(original.toString('utf8'), normalizedClient === 'opencode') : {};
    if (config[key] !== undefined && !object(config[key])) {
      throw new SlipdexError('INVALID_MCP_CONFIG', 'The MCP server configuration must be an object.', { status: 422, exitCode: 2 });
    }
    updated = JSON.stringify({ ...config, [key]: { ...config[key], slipdex: entry } }, null, 2) + '\n';
  }
  if (original && original.toString('utf8') === updated) {
    return report;
  }
  report.changed = true;
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  if (original) {
    report.backupPath = configPath + '.bak';
    configStat(report.backupPath);
    atomicWrite(report.backupPath, original);
  }
  atomicWrite(configPath, updated, existing?.mode);
  return report;
}
