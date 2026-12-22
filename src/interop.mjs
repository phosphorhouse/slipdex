import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  STORE_FORMAT, VALID_ADAPTERS, VALID_EDGE_KINDS, VALID_KINDS, VALID_PROFILE_FIELDS,
  SlipdexError, computeSlipHash, findSecretFingerprints, normalizeFiles, normalizeTags,
  normalizeVaultName, pickSlipFields, redactSecrets, resolveConfinedWorkspaceFile, slugifyProject,
} from './contracts.mjs';
import { classifyIngest } from './classifier.mjs';
import { validateProfileFieldValue } from './profile.mjs';
import { discoverSessions } from './sessions.mjs';

const startFence = '<!-- slipdex:start -->';
const endFence = '<!-- slipdex:end -->';
const privateMark = /<!--\s*slipdex:private\b/i;
const kindDirs = { fact: 'facts', gotcha: 'gotchas', decision: 'decisions', preference: 'preferences', pattern: 'patterns', wisdom: 'wisdom' };
const kindColors = { gotcha: '1', preference: '3', decision: '4', pattern: '4', fact: '5', wisdom: '6' };
const claudeKinds = { user: 'preference', feedback: 'gotcha', project: 'decision', reference: 'fact' };
const network = (value) => /^[\\/]{2}/.test(value);
const codexPrivate = (value) => /(?:^|[/\\])(?:\.codex[/\\]memories|\.git)(?:[/\\]|$)/i.test(value);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function validate(format, value) {
  if (!VALID_ADAPTERS.includes(format)) {
    throw new SlipdexError('INVALID_ADAPTER', 'Unsupported interop adapter.', { status: 422, exitCode: 2 });
  }
  if (typeof value !== 'string' || !value.trim() || network(value.trim())) {
    throw new SlipdexError('INVALID_ADAPTER_PATH', 'A local adapter path is required.', { status: 422, exitCode: 2 });
  }
  return path.resolve(value);
}

function stat(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    return null;
  }
}

function* scan(root, predicate, depth = 5, directory = root) {
  if (depth < 0 || !stat(directory)?.isDirectory()) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (['.git', 'node_modules'].includes(entry.name.toLowerCase()) || entry.isSymbolicLink()) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* scan(root, predicate, depth - 1, file);
    if (entry.isFile() && predicate(file)) yield file;
  }
}

function read(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

/** The records of a JSON or JSON Lines file. Only a file that is no backup may have broken lines. */
function jsonRecords(text, file, format, warnings) {
  const json = parseJson(text);
  if (json !== undefined) return json;
  return text.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    const record = parseJson(line);
    if (record === undefined && ['native-jsonl', 'mcp-memory'].includes(format)) {
      throw new SlipdexError('MALFORMED_IMPORT', `Line ${index + 1} of ${path.basename(file)} is not valid JSON, so nothing was imported.`, { status: 422, exitCode: 2 });
    }
    if (record === undefined) warnings.push(`Skipped malformed JSON on line ${index + 1}.`);
    return record === undefined ? [] : [record];
  });
}

function discoveryEntry(candidate) {
  if (typeof candidate !== 'string' || network(candidate) || !path.isAbsolute(candidate)) return null;
  try {
    const resolved = path.resolve(candidate);
    const { root } = path.parse(resolved);
    let current = root;
    let entry = fs.lstatSync(root);
    for (const segment of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) return null;
      current = path.join(current, segment);
      entry = fs.lstatSync(current);
    }
    if (entry.isSymbolicLink()) return null;
    const real = fs.realpathSync(resolved);
    if (network(real) || path.relative(resolved, real) !== '') return null;
    return { path: real, stat: entry };
  } catch {
    return null;
  }
}

function discoveryChildren(directory) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

function readDiscoveryJson(entry, lines = false) {
  if (!entry?.stat.isFile()) return undefined;
  try {
    const raw = read(entry.path);
    if (!lines) return parseJson(raw);
    const records = raw.split(/\r?\n/).filter((line) => line.trim());
    return records.length > 0 && records.every((line) => parseJson(line) !== undefined);
  } catch {
    return undefined;
  }
}

function discoverHistoricalSessions(store, { includeHostDirs = true, customDirs = [] } = {}) {
  try {
    return discoverSessions({ includeHostDirs, customDirs, limit: 40, store });
  } catch {
    return [];
  }
}

/** Locate local migration sources without importing or exposing their contents. */
export function discoverExternalMemorySources({
  homeDir,
  cwd = process.cwd(),
  env = process.env,
  store,
  includeHostDirs,
  customDirs = [],
} = {}) {
  const effectiveIncludeHostDirs =
    typeof includeHostDirs === 'boolean'
      ? includeHostDirs
      : !(homeDir || env.SLIPDEX_HOME_OVERRIDE);
  const localRoot = (dir) => discoveryEntry(dir)?.path;
  const home = localRoot(homeDir ?? (env.SLIPDEX_HOME_OVERRIDE || os.homedir()));
  const workspace = localRoot(cwd);
  const configHome = env.XDG_CONFIG_HOME ? localRoot(env.XDG_CONFIG_HOME) : home && path.join(home, '.config');
  const codexHome = env.CODEX_HOME ? localRoot(env.CODEX_HOME) : home && path.join(home, '.codex');
  const at = (root, ...parts) => root ? path.join(root, ...parts) : null;
  const sources = [];
  const seen = new Set();
  const add = (entry, { id, tool, label, format, kind = 'file', detail }) => {
    if (!entry || (kind === 'dir' ? !entry.stat.isDirectory() : !entry.stat.isFile())) return;
    const key = `${format}:${entry.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    sources.push({
      id, tool, label, format, path: entry.path, kind,
      exists: true, sizeBytes: entry.stat.size, detail, recommendedVault: 'engineering',
    });
  };
  const file = (root, relative, info) => add(discoveryEntry(at(root, relative)), info);
  const claude = { tool: 'claude-code', format: 'claude-memory' };
  file(home, '.claude/CLAUDE.md', { ...claude, id: 'claude-global', label: 'Claude Code global rules', detail: 'Global CLAUDE.md' });
  file(workspace, 'CLAUDE.md', { ...claude, id: 'claude-workspace', label: 'Claude Code workspace rules', detail: 'Workspace CLAUDE.md' });
  const projects = discoveryEntry(at(home, '.claude/projects'));
  if (projects?.stat.isDirectory()) {
    const memories = discoveryChildren(projects.path)
      .filter((item) => item.isDirectory())
      .map(({ name }) => {
        const memDir = discoveryEntry(at(projects.path, name, 'memory'));
        const indexFile = discoveryEntry(at(projects.path, name, 'memory', 'MEMORY.md'));
        if (!memDir?.stat.isDirectory() || !indexFile?.stat.isFile()) return null;
        return { memDir, indexFile, project: name };
      })
      .filter(Boolean)
      .sort((a, b) => b.indexFile.stat.mtimeMs - a.indexFile.stat.mtimeMs || a.memDir.path.localeCompare(b.memDir.path))
      .slice(0, 6);
    for (const { memDir, project } of memories) {
      const hash = createHash('sha256').update(memDir.path).digest('hex').slice(0, 12);
      const noteCount = discoveryChildren(memDir.path).filter((item) => item.isFile() && /\.md$/i.test(item.name)).length;
      add(memDir, {
        ...claude,
        id: `claude-project-${hash}`,
        label: 'Claude Code project memory',
        kind: 'dir',
        detail: `${project} (${noteCount} note file(s))`,
      });
    }
  }

  file(codexHome, 'AGENTS.md', {
    id: 'codex-global', tool: 'codex', label: 'Codex global rules', format: 'codex', detail: 'Global AGENTS.md',
  });
  for (const [id, root, scope] of [['cursor-global', home, 'Global'], ['cursor-workspace', workspace, 'Workspace']]) {
    const entry = discoveryEntry(at(root, '.cursor', 'rules'));
    if (!entry?.stat.isDirectory()) continue;
    const count = discoveryChildren(entry.path).filter((item) =>
      item.isFile() && /\.mdc$/i.test(item.name) && item.name.toLowerCase() !== 'slipdex.mdc'
    ).length;
    if (count > 0) add(entry, {
      id, tool: 'cursor', label: `Cursor ${scope.toLowerCase()} rules`, format: 'cursor', kind: 'dir',
      detail: `${count} ${scope.toLowerCase()} rule file(s)`,
    });
  }
  file(configHome, 'opencode/AGENTS.md', {
    id: 'opencode-global', tool: 'opencode', label: 'OpenCode global rules', format: 'opencode', detail: 'Global AGENTS.md',
  });
  file(home, '.gemini/GEMINI.md', {
    id: 'antigravity-global', tool: 'antigravity', label: 'Antigravity global rules', format: 'antigravity', detail: 'Global GEMINI.md',
  });
  for (const [id, relative] of [
    ['antigravity-brain', '.gemini/antigravity/memory/brain.db'],
    ['legacy-brain', '.brain/brain.db'],
  ]) {
    file(home, relative, {
      id, tool: 'antigravity', label: 'Legacy brain.db', format: 'legacy-db', kind: 'legacy-db',
      detail: 'Migrate with slipdex migrate-v1 --source <path>',
    });
  }

  const obsidian = [
    at(home, '.config', 'obsidian', 'obsidian.json'),
    at(localRoot(env.APPDATA), 'obsidian', 'obsidian.json'),
  ].flatMap((filePath) => {
    const config = readDiscoveryJson(discoveryEntry(filePath));
    return object(config?.vaults) ? Object.values(config.vaults).filter(object) : [];
  });
  let obsidianCount = 0;
  const lastOpened = (vault) => Number.isFinite(vault.ts) ? vault.ts : 0;
  for (const vault of obsidian.sort((a, b) => lastOpened(b) - lastOpened(a))) {
    const entry = discoveryEntry(vault.path);
    if (!entry?.stat.isDirectory() || seen.has(`obsidian:${entry.path}`)) continue;
    const hash = createHash('sha256').update(entry.path).digest('hex').slice(0, 12);
    add(entry, {
      id: `obsidian-${hash}`, tool: 'obsidian', label: path.basename(entry.path) || 'Obsidian vault',
      format: 'obsidian', kind: 'dir', detail: 'Obsidian vault',
    });
    obsidianCount += 1;
    if (obsidianCount >= 5) break;
  }

  for (const [id, root, relative] of [
    ['mcp-home', home, '.mcp/memory.json'],
    ['mcp-config', home, '.config/mcp/memory.json'],
    ['mcp-workspace-json', workspace, 'memory.json'],
    ['mcp-workspace-jsonl', workspace, 'memory.jsonl'],
  ]) {
    const entry = discoveryEntry(at(root, relative));
    const lines = relative.endsWith('.jsonl');
    const parsed = readDiscoveryJson(entry, lines);
    if (lines ? !parsed : parsed === undefined) continue;
    add(entry, {
      id, tool: 'mcp-memory', label: 'MCP Memory Server', format: 'mcp-memory',
      detail: lines ? 'Local JSONL memory' : 'Local JSON memory',
    });
  }

  const sessions = discoverHistoricalSessions(store, {
    includeHostDirs: effectiveIncludeHostDirs,
    customDirs,
  });
  if (sessions.length > 0) {
    const harnesses = [...new Set(sessions.map((item) => item.harness))].sort().join(', ');
    sources.push({
      id: 'harvest-sessions', tool: 'sessions', label: 'Past Agent Sessions (30d Harvester)',
      format: 'harvest', path: 'local-transcripts', kind: 'sessions', sessionCount: sessions.length,
      exists: true, sizeBytes: 0, detail: `${sessions.length} local sessions across ${harnesses}`, recommendedVault: 'engineering',
    });
  }
  return { sources, scannedAt: new Date().toISOString() };
}

function yamlValue(raw) {
  const value = raw.trim();
  const json = parseJson(value);
  if (json !== undefined) return json;
  if (/^'[^]*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  if (value.startsWith('[') && value.endsWith(']')) return value.slice(1, -1).split(',').filter((entry) => entry.trim()).map(yamlValue);
  return value.replace(/\s+#.*$/, '');
}

function markdownParts(raw) {
  const meta = Object.create(null);
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (!match) return { meta, body: raw.trim() };
  let key;
  let block;
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([\w-]+):[ \t]*(.*)$/.exec(line);
    const bullet = /^\s+-\s+(.+)$/.exec(line);
    if (field) {
      key = field[1];
      block = /^[|>][-+]?$/.test(field[2]) ? field[2][0] : null;
      meta[key] = block ? '' : yamlValue(field[2]);
    } else if (key && block && /^\s+/.test(line)) {
      meta[key] += (meta[key] ? block === '|' ? '\n' : ' ' : '') + line.trim();
    } else if (key && bullet) {
      if (!Array.isArray(meta[key])) meta[key] = [];
      meta[key].push(yamlValue(bullet[1]));
    }
  }
  return { meta, body: raw.slice(match[0].length).trim() };
}

function markdownSlip(body, meta = {}) {
  const heading = /^#{1,6}[ \t]+(\S.*)(?:\r?\n|$)/.exec(body);
  const title = meta.title ?? meta.name ?? meta.description ?? heading?.[1];
  let text = heading && heading[1] === title ? body.slice(heading[0].length).trim() : body;
  const typedLinks = [];
  const typedTargets = new Set();
  for (const match of text.matchAll(/^[ \t]*[-*+][ \t]+([a-z_ -]+?)[ \t]+\[\[([^\]#|]+)(?:[#|][^\]]*)?\]\]/gim)) {
    const target = match[2].trim();
    typedLinks.push({ target, kind: match[1].trim() });
    typedTargets.add(target.toLowerCase());
  }
  for (const match of text.matchAll(/\[\[([^\]#|]+)(?:[#|][^\]]*)?\]\]/g)) {
    const target = match[1].trim();
    if (!typedTargets.has(target.toLowerCase())) typedLinks.push({ target, kind: 'relates_to' });
  }
  text = text.replace(/(?:^|\n)#{2,6} Links[ \t]*\r?\n(?:[ \t]*(?:[-*+][ \t]+[a-z_ -]+[ \t]+)?\[\[[^\]]+\]\][ \t]*(?:\r?\n|$))+(?=\s*$)/i, '').trim();
  const sections = text.split(/\r?\n#{2,6}[ \t]+(Fix|Rationale)[ \t]*\r?\n/i);
  const values = {};
  for (let index = 1; index < sections.length; index += 2) values[sections[index].toLowerCase()] = sections[index + 1].trim();
  return { ...meta, title, text: sections[0].trim(), ...values, links: typedLinks };
}

function stripManagedSlipdexBlocks(raw) {
  return String(raw || '')
    .replace(/<!--\s*slipdex:protocol:start\s*-->[\s\S]*?<!--\s*slipdex:protocol:end\s*-->/gi, '')
    .replace(/<!--\s*slipdex:packs:start\s*-->[\s\S]*?<!--\s*slipdex:packs:end\s*-->/gi, '')
    .trim();
}

/** Whether a file calls an entry private: yes, no, or null when it does not say. A value that nobody can read counts as yes. */
function gatedValue(value) {
  if (value == null || value === '') return null;
  return ![false, 'false'].includes(value);
}

/**
 * Earlier versions also wrote entries of a private vault into rule files, with a mark below their headings.
 * One mark makes the whole file private, because an export holds one vault and a mark is easily misplaced.
 * Only a file that says itself that it is open may contain the mark as normal text.
 */
function withoutPrivateMarks(body, meta) {
  if (gatedValue(meta.gated) === false || !privateMark.test(body)) return { body, meta };
  const vault = /<!--\s*slipdex:private\s+(\S+)\s*-->/i.exec(body)?.[1];
  return { body: body.replace(/<!--\s*slipdex:private\b[^>]*-->\s*/gi, ''), meta: { ...meta, gated: true, ...(vault ? { vault } : {}) } };
}

function markdownEntries(raw, format) {
  const { meta: fields, body: rawBody } = markdownParts(raw);
  const fullBody = stripManagedSlipdexBlocks(rawBody);
  const begin = fullBody.indexOf(startFence);
  const end = fullBody.indexOf(endFence, begin + startFence.length);
  const { body, meta } = withoutPrivateMarks(begin >= 0 && end >= 0 ? fullBody.slice(begin + startFence.length, end).trim() : fullBody, fields);
  if (!body) return [];
  const rules = format === 'antigravity';
  const split = ['opencode', 'claude-memory', 'codex', 'legacy-cursor'].includes(format);
  if (!rules && (!split || ['id', 'kind', 'name', 'description', 'title'].some((key) => key in meta))) return [markdownSlip(body, meta)];
  const sections = body.split(/(?=^#{1,6}[ \t](?!(?:Fix|Rationale)[ \t]*$))/mi).map((section) => section.trim()).filter(Boolean);
  return sections.flatMap((section) => {
    const item = markdownSlip(section, meta);
    const bullets = rules ? [...item.text.matchAll(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+(.+(?:\r?\n[ \t]{2,}(?![-*+]\s).+)*)/gm)] : [];
    return bullets.length ? bullets.map((match) => ({ ...item, title: undefined, text: match[1].trim() })) : [item];
  });
}

/** A point in time from a file: milliseconds or a date. */
function timeValue(value) {
  if (value == null || value === '') return null;
  return Number.isFinite(Number(value)) ? Number(value) : Date.parse(value) || null;
}

function makeCandidate(raw, file) {
  if (typeof raw === 'string') raw = { text: raw };
  if (!object(raw)) return null;
  const value = object(raw.slip) ? { ...raw.slip, ...raw } : raw;
  const field = value.field ?? value.profileField ?? value.profile_field;
  if (VALID_PROFILE_FIELDS.includes(field) && (Object.hasOwn(value, 'proposedValue') || Object.hasOwn(value, 'value'))) {
    return { field, proposedValue: value.proposedValue ?? value.value, file };
  }
  const text = value.text ?? value.lesson ?? value.summary ?? value.memory ?? value.content ?? value.description;
  if (typeof text !== 'string' || !text.trim()) return null;
  const kind = value.kind ?? claudeKinds[value.type];
  const immutable = [true, 1, 'true'].includes(value.immutable);
  // Rows from the older `brain` tool name a project and a successor instead of a vault and a state.
  const supersededBy = value.supersededBy ?? value.superseded_by ?? null;
  return {
    id: value.id, supersededBy,
    exportKey:
      typeof value.exportKey === 'string' && value.exportKey.trim()
        ? value.exportKey.trim()
        : (typeof value.revisions?.[0]?.originId === 'string' && value.revisions[0].originId.trim()
            ? value.revisions[0].originId.trim()
            : null),
    exportScope:
      typeof value.exportScope === 'string' && /^[0-9a-f]{16}$/.test(value.exportScope.trim())
        ? value.exportScope.trim()
        : null,
    acceptedAncestry: Array.isArray(value.acceptedAncestry) ? value.acceptedAncestry : [],
    gated: gatedValue(value.gated),
    sourceVault: [value.vault, value.slipdexVault].find((name) => typeof name === 'string' && name.trim()) ?? null,
    file, title: value.title ?? value.name, text: text.trim(),
    state: ['active', 'superseded', 'archived'].includes(value.state) ? value.state : supersededBy == null ? 'active' : 'superseded',
    kind: VALID_KINDS.includes(kind) ? kind : (kind === 'prefer' ? 'preference' : 'fact'),
    domain: typeof value.domain === 'string' ? value.domain.trim().toLowerCase() || 'general' : 'general',
    project: value.project ?? value.projectName, fix: value.fix, rationale: value.rationale, alternatives: value.alternatives,
    confidence: value.confidence, tentative: [true, 1, 'true'].includes(value.tentative), expiresAt: timeValue(value.expiresAt ?? value.expires_at),
    pinned: immutable || [true, 1, 'true'].includes(value.pinned ?? value.alwaysApply ?? value.always_apply),
    humanVerified: immutable || [true, 1, 'true'].includes(value.humanVerified ?? value.human_verified),
    legacyLocked: [true, 1, 'true'].includes(value.legacyLocked ?? value.legacy_locked),
    createdAt: value.createdAt ?? value.created_at,
    updatedAt: value.updatedAt ?? value.updated_at,
    repeatCount: value.repeatCount ?? value.repeat_count,
    tags: normalizeTags(value.tags), files: normalizeFiles(value.files ?? value.globs), links: Array.isArray(value.links) ? value.links : [],
    revisions: Array.isArray(value.revisions) ? value.revisions : [],
    origins: Array.isArray(value.origins) ? value.origins : value.origin ? [value.origin] : [],
  };
}

function addJson(data, file, state, projects = new Map()) {
  if (Array.isArray(data)) {
    for (const record of data) addJson(record, file, state, projects);
    return;
  }
  if (typeof data === 'string') state.items.push(makeCandidate(data, file));
  if (!object(data)) return;
  const type = data.type;
  if (['edge', 'relation'].includes(type) || (data.fromId != null && data.toId != null)) {
    const edge = data.edge ?? data;
    state.edges.push({
      from: edge.fromId ?? edge.from, to: edge.toId ?? edge.to, kind: edge.edgeKind ?? edge.relationType,
      label: edge.label, validFrom: edge.validFrom, validUntil: edge.validUntil, createdAt: edge.createdAt,
      file, vault: edge.vault,
    });
    return;
  }
  if (type === 'entity' && data.entityType !== 'shared-profile') {
    const fields = object(data.slipdex) ? data.slipdex : {};
    const observations = Array.isArray(data.observations) ? data.observations : [];
    state.items.push(makeCandidate({
      ...fields, id: data.name, title: fields.title ?? data.name, kind: fields.kind ?? data.entityType,
      text: observations.filter((observation) => typeof observation === 'string').join('\n') || data.name,
    }, file));
    return;
  }
  if (['header', 'metadata', 'entity'].includes(type)) return;
  const profile = data.sharedProfile ?? (['shared-profile', 'shared_profile', 'profile'].includes(type)
    ? data.profile ?? data.fields ?? data.projection ?? data.data ?? data : null);
  for (const [field, proposedValue] of Object.entries(profile ?? {})) {
    if (VALID_PROFILE_FIELDS.includes(field)) state.items.push(makeCandidate({ field, proposedValue }, file));
  }
  let container = Boolean(profile);
  const groups = { slips: null, memories: null, entries: null, rules: null, entities: 'entity', relations: 'relation',
    edges: 'edge', project_memories: null, projects: null };
  for (const [key, inferred] of Object.entries(groups)) {
    if (!Array.isArray(data[key])) continue;
    container = true;
    for (const entry of data[key]) addJson(inferred && object(entry) ? { type: inferred, ...entry } : entry, file, state, projects);
  }
  if (typeof data.conversations_memory === 'string') {
    container = true;
    addJson(data.conversations_memory, file, state, projects);
  }
  if (object(data.project_memories)) {
    container = true;
    for (const [id, memory] of Object.entries(data.project_memories)) {
      const project = projects.get(id) ?? id;
      addJson(typeof memory === 'string' ? { text: memory, project } : { ...memory, project }, file, state, projects);
    }
  }
  if (!container) {
    const project = data.project ?? data.projectId ?? data.project_id;
    state.items.push(makeCandidate({ ...data, project: projects.get(String(project)) ?? project }, file));
  }
}

function addCanvas(raw, file, state) {
  const canvas = parseJson(raw);
  if (!Array.isArray(canvas?.nodes) || !Array.isArray(canvas?.edges)) {
    state.warnings.push('Skipped invalid JSON Canvas.');
    return;
  }
  const groups = canvas.nodes.filter((node) => node?.type === 'group').sort((a, b) => a.width * a.height - b.width * b.height);
  const root = path.dirname(file);
  const nodes = new Map();
  for (const node of canvas.nodes) {
    if (!node || !['text', 'file'].includes(node.type) || typeof node.id !== 'string') continue;
    const group = groups.find((item) => node.x >= item.x && node.y >= item.y &&
      node.x + node.width <= item.x + item.width && node.y + node.height <= item.y + item.height);
    let item;
    if (node.type === 'file') {
      const confined = typeof node.file === 'string' && resolveConfinedWorkspaceFile(node.file, root);
      if (!confined || !stat(confined)?.isFile() || !/\.md$/i.test(confined) || /(?:^|[/\\])\.git(?:[/\\]|$)/i.test(confined)) {
        state.warnings.push('Skipped an invalid or out-of-root JSON Canvas file node.');
        continue;
      }
      item = state.items.find((entry) => entry?.file === confined);
      if (!item) {
        const parsed = markdownParts(read(confined));
        item = makeCandidate(markdownSlip(parsed.body, parsed.meta), confined);
        if (item) state.items.push(item);
      }
    } else if (typeof node.text === 'string') {
      item = makeCandidate({ ...markdownEntries(node.text, 'obsidian')[0], id: node.id }, file);
      if (item) state.items.push(item);
    }
    if (!item) continue;
    if (typeof group?.label === 'string' && group.label.trim()) item.domain = group.label.trim().toLowerCase();
    nodes.set(node.id, item);
  }
  for (const edge of canvas.edges) {
    const from = nodes.get(edge?.fromNode);
    const to = nodes.get(edge?.toNode);
    if (!from || !to) continue;
    // The visible label of a Slipdex link is its kind. Somebody who writes another text there wants that text.
    const { label, validFrom, validUntil } = object(edge.slipdex) && VALID_EDGE_KINDS.includes(edge.label) ? edge.slipdex : { label: edge.label };
    state.edges.push({ from, to, kind: edge.label, label, validFrom, validUntil });
  }
}

function sourceFiles(source, format) {
  if (!stat(source)?.isDirectory()) return [source];
  const literal = (file) => resolveConfinedWorkspaceFile(file, source);
  const md = (file) => /\.md$/i.test(file);
  switch (format) {
    case 'native-jsonl':
      return [...scan(source, (file) => /\.jsonl?$/i.test(file), 0)];
    case 'obsidian':
      return [...scan(source, (file) => /\.(?:md|canvas)$/i.test(file) && !/^index\.md$/i.test(path.basename(file)))];
    case 'opencode':
      return [literal('AGENTS.md'), ...scan(path.join(source, '.opencode', 'memory'), (file) => /\.(?:md|json)$/i.test(file)),
        ...scan(source, (file) => /\.json$/i.test(file), 0)].filter(Boolean);
    case 'antigravity':
      return [literal('GEMINI.md'), ...scan(path.join(source, '.agents', 'rules'), md)].filter(Boolean);
    case 'claude-memory':
      return [...scan(source, (file) => /\.(?:md|json)$/i.test(file) && !/^projects\.json$/i.test(path.basename(file)))];
    case 'codex': {
      const memories = literal('.codex/memories');
      const isMemory = (file) => /^(?:MEMORY|memory_summary)\.md$/i.test(path.basename(file));
      return [literal('AGENTS.md'), ...scan(memories ?? source, isMemory, 0)].filter(Boolean);
    }
    case 'cursor': {
      const isCursorRule = (file) => /\.mdc$/i.test(file) && path.basename(file).toLowerCase() !== 'slipdex.mdc';
      return [literal('.cursorrules'), ...scan(path.join(source, '.cursor', 'rules'), isCursorRule),
        ...scan(source, isCursorRule, 0)].filter(Boolean);
    }
    case 'mcp-memory':
      return [literal('memory.jsonl') ?? literal('memory.json')].filter(Boolean);
    default:
      return [];
  }
}

function claudeProjects(file) {
  const sibling = resolveConfinedWorkspaceFile('projects.json', path.dirname(file));
  const parsed = sibling && stat(sibling)?.isFile() ? parseJson(read(sibling)) : null;
  const projects = parsed?.projects ?? parsed;
  return new Map(Array.isArray(projects)
    ? projects.filter(object).map((item) => [String(item.id ?? item.uuid), item.name ?? item.title])
    : Object.entries(projects ?? {}).map(([id, item]) => [id, typeof item === 'string' ? item : item?.name ?? item?.title]));
}

function readSource(source, format) {
  const real = validate(format, fs.realpathSync(source));
  const git = (file) => /(?:^|[/\\])\.git(?:[/\\]|$)/i.test(file);
  if (format === 'codex' && (git(source) || git(real))) {
    throw new SlipdexError('INVALID_ADAPTER_PATH', 'Git metadata is outside the Codex adapter scope.', { status: 422, exitCode: 2 });
  }
  const root = stat(real)?.isDirectory() ? real : path.dirname(real);
  const files = [...new Set(sourceFiles(real, format).map((file) => resolveConfinedWorkspaceFile(file, root)))]
    .filter((file) => file && !git(file) && stat(file)?.isFile());
  const state = { items: [], edges: [], warnings: [], root };
  for (const file of files.sort((a, b) => Number(/\.canvas$/i.test(a)) - Number(/\.canvas$/i.test(b)))) {
    const raw = read(file);
    if (format === 'obsidian' && /\.canvas$/i.test(file)) {
      addCanvas(raw, file, state);
    } else if (['native-jsonl', 'mcp-memory'].includes(format) || /\.jsonl?$/i.test(file)) {
      const projects = format === 'claude-memory' && /^memories\.json$/i.test(path.basename(file)) ? claudeProjects(file) : undefined;
      addJson(jsonRecords(raw, file, format, state.warnings), file, state, projects);
    } else {
      const index = format === 'claude-memory' && /^MEMORY\.md$/i.test(path.basename(file));
      const content = index ? raw.replace(/^[ \t]*[-*]\s+\[[^\]]+\]\([^)]+\.md\).*$/gm, '') : raw;
      const adapter = format === 'cursor' && /\.cursorrules$/i.test(file) ? 'legacy-cursor' : format;
      state.items.push(...markdownEntries(content, adapter).map((entry) => makeCandidate(entry, file)));
    }
  }
  state.items = state.items.filter(Boolean);
  return state;
}

function itemInput(item, vault, allowSecret, extra = {}) {
  const { title, project, humanVerified, legacyLocked, state } = item;
  return { ...pickSlipFields(item), title, project, vault, humanVerified, legacyLocked, state, allowSecret, ...extra };
}

function guardSecrets(items) {
  const fingerprints = new Set();
  for (const item of items) {
    for (const { text, title, fix, rationale, proposedValue } of [item, ...(item.revisions ?? [])].filter(object)) {
      for (const value of [text, title, fix, rationale, JSON.stringify(proposedValue)]) {
        for (const hit of findSecretFingerprints(value)) fingerprints.add(hit.sha256Prefix);
      }
    }
  }
  if (fingerprints.size) {
    throw new SlipdexError('BRAIN_001_SECRET_BLOCKED', `Blocked secret fingerprints (SHA-256): ${[...fingerprints].join(', ')}`,
      { status: 422, exitCode: 2 });
  }
}

function listSlips(store, vault, ctx, state = 'active', includeExpired = true) {
  const items = [];
  let cursor = 0;
  do {
    const page = store.listSlips({ vault, state, includeExpired, cursor, limit: 100, ctx });
    items.push(...page.items);
    if (page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  } while (cursor != null);
  return items;
}

/** Where the store will put an entry that is meant for `vault`. */
function routePreview(item, vault) {
  const { action, targetVault } = classifyIngest({ ...item, targetVault: vault });
  if (action === 'reject-mixed') {
    throw new SlipdexError('PROFILE_REVIEW_REQUIRED', 'The entry mixes personal details with technical instructions. Split it into two entries', { status: 422, exitCode: 1 });
  }
  const profile = action === 'route-profile-candidate';
  return { profile, vault: profile ? vault : targetVault };
}

function edgeKind(kind) {
  const normalized = typeof kind === 'string' ? kind.toLowerCase().trim().replace(/[\s-]+/g, '_') : '';
  return VALID_EDGE_KINDS.includes(normalized) ? normalized : 'relates_to';
}

function resolveEdges(items, edges, root) {
  // Notes link to each other by name across the whole folder. The ids in a JSON file count only in that file and vault.
  const aliases = new Map();
  const aliasKey = (alias, scope) => JSON.stringify([...scope, String(alias).toLowerCase()]);
  const positions = new Map(items.map((item, index) => [item, index]));
  for (const item of items) {
    const relative = path.relative(root, item.file).replaceAll('\\', '/').replace(/\.md$/i, '');
    for (const alias of [item.id, item.title, relative, path.posix.basename(relative)]) {
      if (alias == null) continue;
      for (const scope of [[], [item.file], [item.file, item.sourceVault]]) {
        const key = aliasKey(alias, scope);
        if (!aliases.has(key)) aliases.set(key, item);
      }
    }
  }
  const resolve = (value, ...scope) => aliases.get(aliasKey(String(value).replace(/\.md$/i, ''), scope));
  const endpoint = (value, { file, vault }) => {
    if (object(value)) return value;
    return vault == null ? resolve(value, file) : resolve(value, file, vault) ?? resolve(value, file, null);
  };
  const resolved = edges.map((edge) => ({ ...edge, from: endpoint(edge.from, edge), to: endpoint(edge.to, edge), kind: edgeKind(edge.kind) }));
  const pair = (from, to) => `${positions.get(from)}:${positions.get(to)}`;
  // Links can also name earlier successors, so the entry itself decides which one is current. The store keeps the first that it gets.
  const successors = new Map(items.filter((item) => item.supersededBy != null)
    .map((item) => [item, endpoint(item.supersededBy, { file: item.file, vault: item.sourceVault })]));
  const isCurrent = ({ from, to, kind }) => kind === 'supersedes' && from !== undefined && successors.get(to) === from;
  const linked = new Set(resolved.filter(isCurrent).map(({ to }) => to));
  for (const [item, successor] of successors) {
    if (successor && !linked.has(item)) resolved.push({ from: successor, to: item, kind: 'supersedes' });
  }
  const explicit = new Set(resolved.map(({ from, to }) => pair(from, to)));
  for (const item of items) {
    for (const link of item.links ?? []) {
      const target = typeof link === 'string' ? link : link?.target;
      const kind = edgeKind(typeof link === 'string' ? 'relates_to' : link?.kind);
      const to = resolve(target);
      if (to && !explicit.has(pair(item, to))) resolved.push({ from: item, to, kind });
    }
  }
  return resolved.sort((a, b) => Number(isCurrent(b)) - Number(isCurrent(a)));
}

function originContext(ctx, origin) {
  if (!origin) return ctx;
  return {
    ...ctx,
    provenanceOverride: {
      sourceSessionId: origin.sourceSessionId ?? ctx.sessionId,
      sourceHarness: origin.sourceHarness ?? ctx.harness,
      sourceTurn: origin.sourceTurn ?? ctx.turn,
      externalRef: origin.externalRef ?? ctx.externalRef,
    },
  };
}

function extractCandidateHistory(item) {
  return item.revisions
    .filter((entry) => object(entry) && typeof (entry.body?.text ?? entry.text) === 'string' && String(entry.body?.text ?? entry.text).trim())
    .sort((a, b) => (a.rev ?? a.revision ?? 0) - (b.rev ?? b.revision ?? 0));
}

function isNativeRestoreCandidate(item, history) {
  return (
    Boolean(item.exportKey) ||
    history.length >= 2 ||
    Boolean(item.state && item.state !== 'active') ||
    // A note without an id can only be recognised by its text. A key made from its place in the folder would copy it on every import.
    Boolean((item.legacyLocked || item.humanVerified) && !/\.mdc?$/i.test(item.file)) ||
    Boolean(item.sourceVault && item.id != null)
  );
}

function normalizeCandidateImportKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 200) return trimmed;
  return `longkey:${trimmed.slice(0, 96)}:sha256:${createHash('sha256').update(trimmed, 'utf8').digest('hex')}`;
}

function computeCandidateImportKey(item, vault, history, recordIndex = 0) {
  return normalizeCandidateImportKey(
    item.exportKey ||
      `jsonl:${createHash('sha256')
        .update(
          JSON.stringify([
            item.sourceVault || vault,
            item.id ?? `idx-${recordIndex}`,
            item.createdAt ?? '',
            item.title ?? '',
            item.text ?? '',
            item.fix ?? '',
            item.rationale ?? '',
            item.state ?? 'active',
            history,
          ]),
          'utf8'
        )
        .digest('hex')}`
  );
}

const isOpenVault = ({ mode, encryptionTier }) => mode === 'read-write' && encryptionTier === 'open';
const denied = (message) => new SlipdexError('VAULT_ACCESS_DENIED', message, { status: 403, exitCode: 2 });

/** The vault or project that the file names for an entry. */
function vaultInFile(item) {
  if (item.sourceVault) return normalizeVaultName(item.sourceVault);
  const slug = typeof item.project === 'string' && item.project.trim() ? slugifyProject(item.project) : 'global';
  return slug === 'global' ? 'engineering' : `project:${slug}`;
}

/** Whether any version of an entry is private. Every agent of a project reads all versions in its vault. */
function hasPrivateContent(item) {
  return [item, ...extractCandidateHistory(item).map((entry) => ({ ...entry, ...entry.body }))].some((entry) =>
    classifyIngest({ ...entry, targetVault: 'engineering', skipProfileRouting: true }).action === 'redirect-vault');
}

/**
 * Where an entry belongs: in the vault that the caller chose, or else back in the one that the file names.
 * `vaults` holds the vaults that this store had before the import, and `privateInFile` names the ones that
 * hold a private entry in the file.
 *
 * The owner decides. Only without a chosen vault, nothing private goes into an open one.
 * An agent may bring in what is certainly open, and nothing else: the target is an open vault that was there
 * before, and both the store and the file say that the entry is not private. What nobody says is not certain.
 * One thing stays possible besides: with the owner's lease, an entry goes back into its own gated vault by name.
 */
function vaultForItem(item, { chosenVault, vaults, privateInFile, ctx }) {
  const byOwner = ['human', 'import'].includes(ctx.actor);
  const named = vaultInFile(item);
  const vault = chosenVault ?? named;
  const target = vaults.get(vault);
  const source = vaults.get(named);
  const isProtected = ['sealed-journal', 'personal-profile'].includes(named);
  const isPrivate = isProtected || item.gated === true || privateInFile.has(named) || Boolean(source && !isOpenVault(source));
  if (isProtected && !chosenVault) throw denied(`The file names the protected vault "${named}", and only the owner can choose another one for it (--vault)`);
  if (byOwner) {
    if (isPrivate && !chosenVault && target && isOpenVault(target)) {
      throw denied(`The entry comes from a private vault, but "${vault}" is open to agents. Choose a vault for this import (--vault)`);
    }
  } else {
    const ownProjects = (ctx.projects ?? []).map((name) => `project:${slugifyProject(name)}`);
    if (!chosenVault && named.startsWith('project:') && !ownProjects.includes(named)) {
      throw denied(`The file names "${named}", and you work in another project. Choose a vault with --vault, or let the owner import the file`);
    }
    const backIntoItsOwnVault = chosenVault === named && target && target.encryptionTier !== 'open' && !isProtected;
    if (backIntoItsOwnVault) return { isPrivate, vault }; // The store checks the lease when it writes.
    if (isPrivate) throw denied(`The entry comes from the private vault "${named}", so only the owner can import it`);
    if (item.sourceVault && item.gated !== false) {
      throw denied(`The file does not say whether "${named}" was open or private, so only the owner can import it. Exports from this version say it`);
    }
    if (!target) throw denied(`The vault "${vault}" does not exist yet. An agent can only import into an open vault that is already there, so let the owner import the file`);
    if (!isOpenVault(target)) throw denied(`The vault "${vault}" is private, so only the owner can import into it`);
  }
  // From `engineering` the classifier moves private content on to the private vault. The owner's own backup is
  // put back as it was, but a file can say anything, so its word is not enough when an agent imports it.
  const staysThere = byOwner && (chosenVault || item.sourceVault);
  return { isPrivate, vault: !staysThere && vault.startsWith('project:') && hasPrivateContent(item) ? 'engineering' : vault };
}

function rememberCandidate(store, item, vault, allowSecret, ctx, recordIndex = 0) {
  const history = extractCandidateHistory(item);
  if (isNativeRestoreCandidate(item, history) && typeof store.restoreNativeSlip === 'function') {
    const importKey = computeCandidateImportKey(item, vault, history, recordIndex);
    return store.restoreNativeSlip(
      itemInput(item, vault, allowSecret, {
        revisions: history,
        origin: item.origins[0] ?? null,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        repeatCount: item.repeatCount,
        importKey,
        importScope: item.exportScope ?? null,
        acceptedAncestry: item.acceptedAncestry ?? [],
      }),
      originContext(ctx, item.origins[0])
    );
  }
  const head = itemInput(item, vault, allowSecret);
  return store.rememberSlip(head, originContext(ctx, item.origins[0]));
}

function previewText(value) {
  return redactSecrets(String(value ?? ''));
}

export function importExternal({
  store, profileStore, sourcePath, format, vault, dryRun = false, allowSecret = false, ctx = {},
}) {
  if (dryRun !== true && ctx?.offTheRecord) {
    throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active', {
      status: 403,
      exitCode: 1,
    });
  }
  const source = validate(format, sourcePath ?? (format === 'codex' ? path.join(os.homedir(), '.codex', 'memories') : undefined));
  const chosenVault = vault ? normalizeVaultName(vault) : null;
  const { items, edges, warnings, root } = readSource(source, format);
  if (allowSecret !== true) guardSecrets(items);
  const report = { format, dryRun, imported: 0, deduplicated: 0, profileCandidates: 0, edgesImported: 0, warnings, preview: [] };
  const effectiveActor = ctx.actor ?? 'import';
  const ingestion = { ...ctx, actor: effectiveActor, harness: ctx.harness || format };
  const vaults = new Map(store.listVaults({ sessionContext: ingestion }).map((entry) => [entry.name, entry]));
  if (!vaults.has('engineering')) vaults.set('engineering', { mode: 'read-write', encryptionTier: 'open' });
  const privateInFile = new Set(items.filter((item) => item.gated === true).map(vaultInFile));
  const active = new Map();
  const seenDryNativeKeys = new Map();
  const resolved = new Map();
  const proposedItems = new Map();
  const existingSlipsFor = (name) => {
    try {
      return listSlips(store, name, ingestion);
    } catch (error) {
      if (error instanceof SlipdexError && [403, 404].includes(error.status)) return [];
      throw error;
    }
  };
  const hashesFor = (name) => {
    if (!active.has(name)) {
      active.set(name, new Map(existingSlipsFor(name).map((slip) => [computeSlipHash(slip), slip.id])));
    }
    return active.get(name);
  };
  /** Says which entry stopped the import. Nothing of the file is saved then. */
  const forEachItem = (visit) => {
    for (const [index, item] of items.entries()) {
      try {
        visit(item, index);
      } catch (error) {
        if (!(error instanceof SlipdexError)) throw error;
        const { status, exitCode, errors, hint } = error;
        throw new SlipdexError(error.code, `${error.detail.replace(/[.]$/, '')}. This is entry ${index + 1} of ${items.length}, and nothing was imported.`, { status, exitCode, errors, hint });
      }
    }
  };
  const run = () => {
    const details = [];
    const targets = new Map();
    const privateTargets = new Set();
    forEachItem((item) => {
      if (item.field) return;
      const { vault: target, isPrivate } = vaultForItem(item, { chosenVault, vaults, privateInFile, ctx: ingestion });
      targets.set(item, target);
      if (isPrivate && !vaults.has(target)) privateTargets.add(target);
    });
    // A vault that is new here is private from its first entry on when any of its entries is.
    if (dryRun !== true) for (const name of privateTargets) store.ensureVault(name, { mode: 'on-demand', encryptionTier: 'gated' }, ingestion);
    forEachItem((item, index) => {
      if (item.field) {
        if (dryRun === true || profileStore?.queueCandidate) {
          details.push({ field: item.field, proposedValue: validateProfileFieldValue(item.field, item.proposedValue) });
          report.profileCandidates++;
          report.preview.push({ field: item.field, action: 'profile-candidate' });
        } else warnings.push('Skipped a profile field because no profile store is available.');
        return;
      }
      const itemVault = targets.get(item);
      const routing = routePreview(item, itemVault);
      const entry = { title: previewText(item.title), text: previewText(item.text), vault: routing.vault };
      const history = extractCandidateHistory(item);
      const isNative = isNativeRestoreCandidate(item, history) && typeof store.restoreNativeSlip === 'function';
      const hash = computeSlipHash(item);

      if (dryRun === true && isNative && !routing.profile) {
        const importKey = computeCandidateImportKey(item, itemVault, history, index);
        const previewRes =
          typeof store.previewNativeRestore === 'function'
            ? store.previewNativeRestore(
                itemInput(item, itemVault, allowSecret === true, {
                  revisions: history,
                  origin: item.origins[0] ?? null,
                  createdAt: item.createdAt,
                  updatedAt: item.updatedAt,
                  repeatCount: item.repeatCount,
                  importKey,
                  importScope: item.exportScope ?? null,
                  acceptedAncestry: item.acceptedAncestry ?? [],
                }),
                originContext(ingestion, item.origins[0])
              )
            : {
                action: 'inserted',
                vault: routing.vault,
                leaseScopeId: '',
                sourceScopeId: item.exportScope ?? '',
                incomingRevFps: [`fp-${index}`],
                projectedRevFps: [`fp-${index}`],
                acceptedAncestry: item.acceptedAncestry ?? [],
                slip: { id: `preview-${index}`, state: item.state || 'active' },
              };
        const routedVault = previewRes.vault ?? routing.vault;
        if (previewRes.action === 'profile-candidate') {
          report.profileCandidates++;
          report.preview.push({ vault: routedVault, action: 'profile-candidate' });
          return;
        }
        const nextRevFps = previewRes.incomingRevFps || [`fp-${index}`];
        const nextHistoryFp = createHash('sha256').update(JSON.stringify(nextRevFps), 'utf8').digest('hex').slice(0, 24);
        const dryMapKey = `${routedVault}\0${previewRes.leaseScopeId || ''}\0${previewRes.sourceScopeId || ''}\0${importKey}`;
        if (seenDryNativeKeys.has(dryMapKey)) {
          const prior = seenDryNativeKeys.get(dryMapKey);
          let prevIsPrefixOfNext =
            prior.revFps.length <= nextRevFps.length &&
            prior.revFps.every((fp, idx) => fp === nextRevFps[idx]);
          let nextIsPrefixOfPrev =
            nextRevFps.length <= prior.revFps.length &&
            nextRevFps.every((fp, idx) => fp === prior.revFps[idx]);
          let ffSliceStart = prior.revFps.length;

          if (!prevIsPrefixOfNext && !nextIsPrefixOfPrev && Array.isArray(prior.acceptedAncestry)) {
            for (const acc of prior.acceptedAncestry) {
              if (acc.historyFp === nextHistoryFp) {
                nextIsPrefixOfPrev = true;
                break;
              }
              const appliedRev = Number(acc.appliedRev);
              const accFps = acc.revFps;
              if (
                Array.isArray(accFps) &&
                accFps.length > 0 &&
                appliedRev >= 1 &&
                appliedRev <= prior.revFps.length &&
                accFps.length <= nextRevFps.length &&
                accFps.every((fp, idx) => fp === nextRevFps[idx])
              ) {
                const localPost = prior.revFps.slice(appliedRev);
                const incomingPost = nextRevFps.slice(accFps.length);
                if (incomingPost.length <= localPost.length && incomingPost.every((fp, idx) => fp === localPost[idx])) {
                  nextIsPrefixOfPrev = true;
                  break;
                }
                if (localPost.length < incomingPost.length && localPost.every((fp, idx) => fp === incomingPost[idx])) {
                  prevIsPrefixOfNext = true;
                  ffSliceStart = accFps.length + localPost.length;
                  break;
                }
              }
            }
          }

          const isIntraBatchDivergent = !prevIsPrefixOfNext && !nextIsPrefixOfPrev;
          const isLockedAgentAdvance =
            !nextIsPrefixOfPrev && effectiveActor === 'agent' && (prior.humanVerified || prior.legacyLocked || prior.pinned);
          if (isIntraBatchDivergent || isLockedAgentAdvance) {
            warnings.push('An imported slip was queued as a proposal.');
            proposedItems.set(item, null);
            resolved.set(item, { vault: routedVault, id: prior.id });
            report.preview.push({ ...entry, vault: routedVault, action: 'proposed' });
            return;
          }
          if (prevIsPrefixOfNext && nextRevFps.length > ffSliceStart) {
            prior.revFps = [...prior.revFps, ...nextRevFps.slice(ffSliceStart)];
          }
          if (item.humanVerified && (effectiveActor === 'human' || effectiveActor === 'import')) {
            prior.humanVerified = true;
          }
          if (item.legacyLocked && (effectiveActor === 'human' || effectiveActor === 'import' || effectiveActor === 'legacy')) {
            prior.legacyLocked = true;
          }
          report.deduplicated++;
          resolved.set(item, { vault: routedVault, id: prior.id });
          report.preview.push({ ...entry, vault: routedVault, action: 'dedup-hit' });
          return;
        }
        const previewId = previewRes.slip?.id ?? `preview-${index}`;
        seenDryNativeKeys.set(dryMapKey, {
          id: previewId,
          revFps: previewRes.projectedRevFps || nextRevFps,
          acceptedAncestry: Array.isArray(previewRes.acceptedAncestry) ? [...previewRes.acceptedAncestry] : [],
          humanVerified: Boolean(previewRes.slip?.humanVerified),
          legacyLocked: Boolean(previewRes.slip?.legacyLocked),
          pinned: Boolean(previewRes.slip?.pinned ?? item.pinned),
        });
        if (previewRes.action === 'inserted') report.imported++;
        if (previewRes.action === 'dedup-hit') report.deduplicated++;
        if (previewRes.action === 'proposed') {
          warnings.push('An imported slip was queued as a proposal.');
          proposedItems.set(item, null);
        }
        resolved.set(item, { vault: routedVault, id: previewId });
        report.preview.push({ ...entry, vault: routedVault, action: previewRes.action });
        return;
      }

      const hashes = dryRun === true && !routing.profile ? hashesFor(routing.vault) : null;
      if (dryRun === true && (item.state || 'active') === 'active' && hashes?.has(hash)) {
        report.deduplicated++;
        resolved.set(item, { vault: routing.vault, id: hashes.get(hash) });
        report.preview.push({ ...entry, action: 'dedup-hit' });
        return;
      }
      const result = dryRun === true
        ? { action: routing.profile ? 'profile-candidate' : 'inserted', vault: routing.vault, slip: { id: `preview-${index}`, state: item.state || 'active' } }
        : rememberCandidate(store, item, itemVault, allowSecret === true, ingestion, index);
      const routedVault = result.vault ?? routing.vault;
      if (result.action === 'profile-candidate') {
        report.profileCandidates++;
        report.preview.push({ vault: routedVault, action: result.action });
        return;
      }
      if (result.action === 'inserted') report.imported++;
      if (result.action === 'dedup-hit') report.deduplicated++;
      if (result.action === 'proposed') {
        warnings.push('An imported slip was queued as a proposal.');
        proposedItems.set(item, result.proposal?.proposalId ?? null);
      }
      if (result.slip?.id != null) {
        if (dryRun === true && (result.slip.state || 'active') === 'active') {
          hashesFor(routedVault).set(hash, result.slip.id);
        }
        resolved.set(item, { vault: routedVault, id: result.slip.id });
      }
      report.preview.push({ ...entry, vault: routedVault, action: result.action });
    });
    const importedEdges = new Set();
    for (const edge of resolveEdges(items, edges, root)) {
      const from = resolved.get(edge.from);
      const to = resolved.get(edge.to);
      if (!from || !to || from.vault !== to.vault || from.id === to.id) {
        warnings.push('Skipped an edge without two distinct slips in the same vault.');
        continue;
      }
      if (proposedItems.has(edge.from) || proposedItems.has(edge.to)) {
        const propFrom = proposedItems.get(edge.from) || null;
        const propTo = proposedItems.get(edge.to) || null;
        const primaryProp = propFrom || propTo;
        const companionProp = propFrom && propTo && propFrom !== propTo ? propTo : null;
        if (dryRun !== true && primaryProp && typeof store.attachDeferredProposalEdge === 'function') {
          store.attachDeferredProposalEdge(
            from.vault,
            primaryProp,
            {
              proposalIdB: companionProp,
              fromId: from.id,
              toId: to.id,
              edgeKind: edge.kind,
              label: edge.label,
              validFrom: edge.validFrom,
              validUntil: edge.validUntil,
            },
            ingestion
          );
        }
        warnings.push('Deferred an edge referencing a slip with a pending proposal.');
        continue;
      }
      const key = JSON.stringify([from.vault, from.id, to.id, edge.kind]);
      if (importedEdges.has(key)) continue;
      importedEdges.add(key);
      try {
        if (dryRun !== true) store.linkSlips(from.vault, {
          fromId: from.id, toId: to.id, edgeKind: edge.kind, label: edge.label, validFrom: edge.validFrom, validUntil: edge.validUntil,
          createdAt: edge.createdAt,
        }, ingestion);
      } catch (error) {
        if (error?.code !== 'HUMAN_APPROVAL_REQUIRED') throw error;
        warnings.push('Left out a link: only the owner can say that a checked or pinned entry was replaced.');
        continue;
      }
      report.edgesImported++;
    }
    if (dryRun !== true) {
      for (const { field, proposedValue } of details) {
        profileStore.queueCandidate({
          field, proposedValue, sourceSessionId: ctx.sessionId, sourceHarness: format,
          offTheRecord: Boolean(ctx.offTheRecord), sessionId: ctx.sessionId,
        });
      }
    }
  };
  if (dryRun === true) run();
  else store.withDeferredPackSync(() => store.withAtomicWrites(run), ingestion);

  return report;
}

/** The real path of a target that may not exist yet: links in the part that exists are followed. */
export function canonicalPath(target) {
  const tail = [];
  let parent = target;
  while (!stat(parent)) {
    tail.unshift(path.basename(parent));
    parent = path.dirname(parent);
  }
  const root = fs.realpathSync(parent);
  if (network(root)) throw new SlipdexError('INVALID_ADAPTER_PATH', 'Network share paths are forbidden.', { status: 422, exitCode: 2 });
  return path.join(root, ...tail);
}

function targetFile(root, relative, format) {
  const file = path.resolve(root, relative);
  const canonicalRoot = canonicalPath(root);
  const canonicalFile = canonicalPath(file);
  const expected = path.resolve(canonicalRoot, relative);
  if (canonicalFile !== expected || !expected.startsWith(canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep)) {
    throw new SlipdexError('INVALID_ADAPTER_PATH', 'An output file escapes its adapter directory.', { status: 422, exitCode: 2 });
  }
  if (format === 'codex' && (codexPrivate(file) || codexPrivate(canonicalFile))) {
    throw new SlipdexError('CODEX_MEMORIES_READ_ONLY', 'The destination is outside the Codex export scope.', { status: 403, exitCode: 2 });
  }
  return canonicalFile;
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.slipdex-${randomUUID()}.tmp`);
  const fd = fs.openSync(temporary, 'wx', stat(file)?.mode ?? 0o600);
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

function frontmatter(fields) {
  return `---\n${Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value ?? '')}`).join('\n')}\n---\n`;
}

/**
 * What a note or a rule file cannot show as text but must not lose: the vault that an import puts it back
 * into (always an open one, see `exportExternal`), the limits of a trial, and that a person checked or locked
 * the entry. An import by an agent ignores the last two.
 */
function portableDetails(slip, vault) {
  return {
    vault, gated: false, confidence: slip.confidence,
    ...(slip.humanVerified ? { humanVerified: true } : {}),
    ...(slip.legacyLocked ? { legacyLocked: true } : {}),
    ...(slip.alternatives ? { alternatives: slip.alternatives } : {}),
    ...(slip.tentative ? { tentative: true } : {}),
    ...(slip.expiresAt ? { expiresAt: slip.expiresAt } : {}),
  };
}

/** What a link says besides its two entries and its kind. */
const linkDetails = ({ label, validFrom, validUntil }) => ({ label, validFrom, validUntil });

function body(slip) {
  return [
    String(slip.text ?? '').trim(),
    slip.fix ? `## Fix\n\n${slip.fix}` : '',
    slip.rationale ? `## Rationale\n\n${slip.rationale}` : '',
  ].filter(Boolean).join('\n\n');
}

const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
/** Text of an entry must not look like one of the marks that an import reads. */
const safeFence = (value) => value.replaceAll(startFence, '&lt;!-- slipdex:start --&gt;').replaceAll(endFence, '&lt;!-- slipdex:end --&gt;')
  .replace(new RegExp(privateMark, 'gi'), '&lt;!-- slipdex:private');
const serializeLines = (records) => records.length ? records.map((record) => JSON.stringify(record)).join('\n') + '\n' : '';

function ruleSections(slips, profile) {
  return [
    ...slips.map((slip) => `## ${oneLine(slip.title) || 'Memory'}\n\n${body(slip)}`),
    ...(profile ? [`## Shared profile\n\n${JSON.stringify(profile)}`] : []),
  ].map(safeFence);
}

function boundedSections(prefix, sections, suffix, maxBytes, maxLines = Infinity, crlf = false) {
  let result = prefix;
  for (const section of sections) {
    const next = result + section + '\n\n';
    const candidate = next + suffix;
    const sized = crlf ? candidate.replace(/\r?\n/g, '\r\n') : candidate;
    if (Buffer.byteLength(sized) <= maxBytes && candidate.trimEnd().split('\n').length <= maxLines) result = next;
  }
  return result + suffix;
}

function updateFence(original, block, crlf) {
  const begin = original.indexOf(startFence);
  const end = original.indexOf(endFence, begin + startFence.length);
  const replacement = crlf ? block.replace(/\r?\n/g, '\r\n') : block;
  const nl = crlf ? '\r\n' : '\n';
  if (begin === -1 && !original.includes(endFence)) return original + (original && !original.endsWith('\n') ? nl + nl : '') + replacement + nl;
  if (begin < 0 || end < 0 || original.indexOf(startFence, begin + 1) !== -1 ||
      original.indexOf(endFence) !== end || original.indexOf(endFence, end + 1) !== -1) {
    throw new SlipdexError('INVALID_AGENTS_FENCE', 'The AGENTS.md integration fence is malformed.', { status: 422, exitCode: 2 });
  }
  return original.slice(0, begin) + replacement + original.slice(end + endFence.length);
}

function lineage(store, slips, vault, ctx) {
  const ids = new Set(slips.map((slip) => String(slip.id)));
  const edges = new Map();
  const details = new Map();
  for (const slip of slips) {
    const detail = store.getSlip?.(vault, slip.id, ctx);
    if (detail) details.set(slip.id, detail);
    for (const raw of detail?.edges ?? slip.edges ?? []) {
      const fromId = raw.fromId ?? raw.from_id ?? raw.from;
      const toId = raw.toId ?? raw.to_id ?? raw.to;
      if (!ids.has(String(fromId)) || !ids.has(String(toId))) continue;
      const kind = edgeKind(raw.edgeKind ?? raw.edge_kind ?? raw.kind);
      edges.set(JSON.stringify([String(fromId), String(toId), kind]), { ...raw, fromId, toId, edgeKind: kind });
    }
  }
  return { details, edges: [...edges.values()] };
}

function vaultSlugPrefix(vault) {
  return vault.startsWith('project:')
    ? `proj~${vault.slice('project:'.length).replace(/[^a-z0-9._-]/gi, '-')}`
    : vault.replace(/[^a-z0-9._-]/gi, '-');
}

function slipName(slip, vault) {
  const id = String(slip.id);
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new SlipdexError('INVALID_SLIP_ID', 'A slip has an invalid file identifier.', { status: 422, exitCode: 2 });
  return `${vaultSlugPrefix(vault)}-${id}`;
}

function obsidianFiles(slips, edges, vault, profile) {
  const files = new Map();
  const names = new Map(slips.map((slip) => [String(slip.id), `${kindDirs[slip.kind] ?? 'facts'}/${slipName(slip, vault)}`]));
  const groups = new Map();
  const links = new Map();
  for (const { fromId, toId, edgeKind: rel } of edges) {
    const key = String(fromId);
    if (!links.has(key)) links.set(key, []);
    links.get(key).push(`- ${rel} [[${names.get(String(toId))}]]`);
  }
  for (const slip of slips) {
    const { id, title, kind, domain = 'general', tags, files: sources, pinned } = slip;
    const note = names.get(String(id));
    const outgoing = links.get(String(id)) ?? [];
    files.set(`${note}.md`, frontmatter({
      id, title, kind, domain, ...portableDetails(slip, vault), rev: slip.rev ?? slip.headRev ?? 1, tags: tags ?? [], files: sources ?? [],
      pinned: Boolean(pinned), source_harness: slip.origin?.sourceHarness ?? slip.sourceHarness ?? '',
    }) + '\n' + body(slip) + (outgoing.length ? `\n\n## Links\n${[...new Set(outgoing)].join('\n')}` : '') + '\n');
    if (!groups.has(domain)) groups.set(domain, []);
    groups.get(domain).push(slip);
  }
  const boxes = [];
  const cards = [];
  let y = 0;
  for (const [domain, entries] of groups) {
    const groupColor = String(boxes.length % 6 + 1);
    const columns = Math.min(entries.length, 3);
    const height = Math.ceil(entries.length / columns) * 200 + 75;
    boxes.push({ id: `domain-${boxes.length + 1}`, type: 'group', label: String(domain), x: 0, y, width: columns * 360 + 45, height, color: groupColor });
    for (const [index, slip] of entries.entries()) {
      const cardColor = slip.state === 'superseded' ? '2' : (kindColors[slip.kind] ?? groupColor);
      cards.push({
        id: `slip-${slip.id}`, type: 'file', file: `${names.get(String(slip.id))}.md`, color: cardColor,
        x: 30 + (index % columns) * 360, y: y + 55 + Math.floor(index / columns) * 200, width: 330, height: 170,
      });
    }
    y += height + 55;
  }
  files.set('INDEX.md', '# Slipdex Memory\n\n' + slips.map((slip) => `- [[${names.get(String(slip.id))}|${oneLine(slip.title).replace(/[\[\]|]/g, '') || slip.id}]]`).join('\n') +
    (profile ? `\n\n## Shared profile\n\n${JSON.stringify(profile)}` : '') + '\n');
  files.set('memory-graph.canvas', JSON.stringify({
    nodes: [...boxes, ...cards],
    edges: edges.map((edge, index) => ({
      id: `edge-${index + 1}`, fromNode: `slip-${edge.fromId}`, toNode: `slip-${edge.toId}`,
      toEnd: 'arrow', label: edge.edgeKind, slipdex: linkDetails(edge),
    })),
  }, null, 2) + '\n');
  return files;
}

function nativeRecords(slips, details, edges, profile) {
  return [
    { type: 'header', format: STORE_FORMAT },
    ...slips.map((slip) => {
      const detail = details.get(slip.id);
      const head = detail?.slip ?? slip;
      const revs = detail?.revisions ?? head.revisions ?? [];
      const exportKey =
        detail?.importKey ??
        revs[0]?.originId ??
        head.originId ??
        `export:${createHash('sha256')
          .update(JSON.stringify([head.vaultId ?? head.vault ?? '', head.id, head.createdAt ?? '', head.text ?? '']), 'utf8')
          .digest('hex')}`;
      return {
        type: 'slip',
        exportKey,
        gated: slip.gated,
        ...(detail?.importScope ? { exportScope: detail.importScope } : {}),
        ...(detail?.acceptedAncestry?.length ? { acceptedAncestry: detail.acceptedAncestry } : {}),
        slip: head,
        revisions: revs,
        origins: detail?.origins ?? head.origins ?? (head.origin ? [head.origin] : []),
      };
    }),
    ...edges.map((edge) => ({ ...edge, type: 'edge' })),
    ...(profile ? [{ type: 'shared-profile', profile }] : []),
  ];
}

/**
 * The mark in a Claude Memory note that proves that Slipdex wrote it: a checksum of its name and its content.
 * It no longer fits as soon as somebody edits, renames or copies the note. Changed line ends do not count.
 */
function noteChecksum(name, content) {
  return createHash('sha256').update(`${name}\n${content.replaceAll('\r\n', '\n')}`).digest('hex');
}

function markNote(name, content) {
  return content.replace('\n---\n', `\nslipdexDigest: "${noteChecksum(name, content)}"\n---\n`);
}

function isUntouchedNote(name, raw) {
  const content = raw.replaceAll('\r\n', '\n');
  const mark = /\nslipdexDigest: "([0-9a-f]{64})"(?=\n---\n)/.exec(content);
  return mark !== null && noteChecksum(name, content.replace(mark[0], '')) === mark[1];
}

function claudeNotes(slips, vault, profile, indexName) {
  const files = new Map();
  const links = [];
  for (const slip of slips) {
    const name = `${slipName(slip, vault)}.md`;
    const type = ({ preference: 'user', gotcha: 'feedback', decision: 'project' })[slip.kind] ?? 'reference';
    const title = oneLine(slip.title) || 'Memory';
    files.set(name, markNote(name, frontmatter({
      name: title, description: title, type, kind: slip.kind, domain: slip.domain,
      tags: slip.tags, files: slip.files, pinned: slip.pinned, ...portableDetails(slip, vault),
    }) + '\n' + body(slip) + '\n'));
    links.push(`- [${title.replace(/[\[\]]/g, '')}](${name})`);
  }
  let index = '# Memory\n';
  if (profile) links.unshift(`## Shared profile\n${JSON.stringify(profile)}`);
  for (const link of links) {
    const next = index + link + '\n';
    if (Buffer.byteLength(next) <= 22528 && next.trimEnd().split('\n').length <= 180) index = next;
  }
  files.set(indexName, index);
  return files;
}

function cursorRules(slips, vault, profile, filename) {
  const files = new Map();
  if (filename && /\.cursorrules$/i.test(filename)) {
    files.set(filename, ruleSections(slips, profile).join('\n\n') + '\n');
    return files;
  }
  if (filename && slips.length !== 1) {
    files.set(filename, frontmatter({ description: 'Slipdex memory', globs: [], alwaysApply: false, slipdexManaged: true, slipdexVault: vault, gated: false }) + '\n' + ruleSections(slips, profile).join('\n\n') + '\n');
    return files;
  }
  if (filename) {
    const slip = slips[0];
    const sharedBlock = profile ? `\n\n## Shared profile\n\n${JSON.stringify(profile)}` : '';
    files.set(filename, frontmatter({
      description: oneLine(slip.title), globs: normalizeFiles(slip.files), alwaysApply: Boolean(slip.pinned),
      kind: slip.kind, domain: slip.domain, tags: slip.tags, ...portableDetails(slip, vault), slipdexManaged: true, slipdexVault: vault,
    }) + '\n' + body(slip) + sharedBlock + '\n');
    return files;
  }
  const directory = '.cursor/rules/';
  for (const slip of slips) {
    files.set(`${directory}${slipName(slip, vault)}.mdc`, frontmatter({
      description: oneLine(slip.title), globs: normalizeFiles(slip.files), alwaysApply: Boolean(slip.pinned),
      kind: slip.kind, domain: slip.domain, tags: slip.tags, ...portableDetails(slip, vault), slipdexManaged: true, slipdexVault: vault,
    }) + '\n' + body(slip) + '\n');
  }
  if (profile) files.set(`${directory}slipdex-shared-profile.mdc`, frontmatter({ description: 'Shared profile', alwaysApply: true, slipdexManaged: true }) + '\n' + JSON.stringify(profile) + '\n');
  return files;
}

function mcpGraph(slips, edges, vault, profile, filename) {
  const entities = slips.map((slip) => ({
    type: 'entity', name: slipName(slip, vault), entityType: slip.kind, observations: [slip.text],
    slipdex: {
      title: slip.title, domain: slip.domain, fix: slip.fix, rationale: slip.rationale, files: slip.files, tags: slip.tags, pinned: slip.pinned,
      ...portableDetails(slip, vault),
    },
  }));
  const names = new Map(slips.map((slip, index) => [String(slip.id), entities[index].name]));
  const relations = edges.map((edge) => ({
    type: 'relation', from: names.get(String(edge.fromId)), to: names.get(String(edge.toId)), relationType: edge.edgeKind, ...linkDetails(edge),
  }));
  if (profile) entities.push({ type: 'entity', name: 'slipdex-shared-profile', entityType: 'shared-profile', observations: [JSON.stringify(profile)] });
  return filename.toLowerCase().endsWith('.json')
    ? JSON.stringify({ entities, relations }, null, 2) + '\n' : serializeLines([...entities, ...relations]);
}

function outputFiles({ format, slips, details, edges, vault, scope, profile, root, filename }) {
  switch (format) {
    case 'native-jsonl':
      return new Map([[filename ?? 'slipdex.jsonl', serializeLines(nativeRecords(slips, details, edges, profile))]]);
    case 'obsidian':
      return obsidianFiles(slips, edges, vault, profile);
    case 'opencode':
    case 'codex': {
      const name = filename ?? 'AGENTS.md';
      const file = targetFile(root, name, format);
      const original = stat(file) ? fs.readFileSync(file, 'utf8') : '';
      const limit = format === 'opencode' ? 28672 : 30720;
      const crlf = original.includes('\r\n');
      const sections = ruleSections(slips, profile);
      const outsideBytes = Buffer.byteLength(updateFence(original, '', crlf));
      const blockLimit = Math.max(Buffer.byteLength(`${startFence}\r\n\r\n${endFence}`), limit - outsideBytes);
      const block = boundedSections(startFence + '\n\n', sections, endFence, blockLimit, Infinity, crlf);
      const files = new Map([[name, updateFence(original, block, crlf)]]);
      if (format === 'opencode') files.set('.opencode/memory/slipdex.md', boundedSections('# Slipdex Memory\n\n', sections, '', limit));
      return files;
    }
    case 'antigravity': {
      const name = `.agents/rules/slipdex-${(scope ?? vault).replace(/[^a-z0-9._-]/gi, '-')}.md`;
      return new Map([[name, boundedSections(frontmatter({ trigger: 'always_on' }) + '\n', ruleSections(slips, profile), '', 22528)]]);
    }
    case 'claude-memory':
      return claudeNotes(slips, vault, profile, filename ?? 'MEMORY.md');
    case 'cursor':
      return cursorRules(slips, vault, profile, filename);
    case 'mcp-memory': {
      const name = filename ?? 'memory.jsonl';
      return new Map([[name, mcpGraph(slips, edges, vault, profile, name)]]);
    }
    default:
      return new Map();
  }
}

export function exportExternal({
  store, profileStore, targetPath, format, vault = 'engineering', project, includeSharedProfile = false, dryRun = false, ctx = {},
}) {
  if (dryRun !== true && ctx?.offTheRecord) {
    throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Exports to disk are blocked while off-the-record is active', {
      status: 403,
      exitCode: 1,
    });
  }
  const target = validate(format, targetPath);
  vault = normalizeVaultName(vault);
  if (vault === 'sealed-journal' || vault === 'personal-profile' || store.listVaults?.({ includeSealed: false, sessionContext: ctx })
    ?.some(({ name, mode }) => name === vault && mode === 'write-only')) {
    throw new SlipdexError('SEALED_VAULT_EXPORT_FORBIDDEN', 'Write-only or private profile vaults cannot be exported.', { status: 403, exitCode: 2 });
  }
  const canonical = canonicalPath(target);
  if (format === 'antigravity' && [target, canonical].some((file) => path.basename(file).toLowerCase() === 'gemini.md')) {
    throw new SlipdexError('GEMINI_MD_PROTECTED', 'GEMINI.md is protected from adapter writes.', { status: 400, exitCode: 2 });
  }
  if (format === 'codex' && [target, canonical].some(codexPrivate)) {
    throw new SlipdexError('CODEX_MEMORIES_READ_ONLY', 'The destination is outside the Codex export scope.', { status: 403, exitCode: 2 });
  }
  const scope = project == null ? null : slugifyProject(project);
  const availableVaults = store.listVaults?.({ includeSealed: false, sessionContext: ctx }) ?? [];
  const projectVault = scope && scope !== 'global' ? `project:${scope}` : null;
  const effectiveVault = vault === 'engineering' && projectVault && availableVaults.some((entry) => entry.name === projectVault && entry.mode !== 'write-only')
    ? store.vaultOfProject(scope, ctx) : vault;
  const sourceVault = availableVaults.find((entry) => entry.name === effectiveVault);
  const isPrivate = Boolean(sourceVault && !isOpenVault(sourceVault));
  // The other formats are made for agents and other programs to read. So a private entry cannot get out through them.
  if (isPrivate && format !== 'native-jsonl') {
    throw new SlipdexError('PRIVATE_VAULT_EXPORT', `"${effectiveVault}" is a private vault. Its entries only go into a backup (native-jsonl), because other programs and agents read the ${format} files. Nothing was written.`, {
      status: 403, exitCode: 2,
    });
  }
  const states = format === 'native-jsonl' ? ['active', 'superseded', 'archived'] : ['active'];
  // Agents read these files as rules, so a trial that has ended must not be in them. The other formats are copies of the memory.
  const readByAgents = ['codex', 'opencode', 'antigravity', 'cursor', 'claude-memory'].includes(format);
  const unique = new Map();
  for (const state of states) {
    for (const slip of listSlips(store, effectiveVault, ctx, state, !readByAgents)) {
      if (scope === null || effectiveVault === projectVault || !slip.project || slip.project === 'global' || slip.project === scope) {
        unique.set(slip.id, slip);
      }
    }
  }
  const slips = [...unique.values()].map((slip) => ({ ...slip, gated: isPrivate }));
  const profile = includeSharedProfile === true
    ? profileStore?.getAgentProjection?.({ offTheRecord: Boolean(ctx?.offTheRecord) || dryRun === true, sessionId: ctx?.sessionId })
    : null;
  const { details, edges } = ['native-jsonl', 'obsidian', 'mcp-memory'].includes(format)
    ? lineage(store, slips, effectiveVault, ctx) : {};
  const directory = stat(canonical)?.isDirectory();
  const explicitFile = !directory && (
    (['opencode', 'codex'].includes(format) && /^AGENTS\.md$/i.test(path.basename(target))) ||
    (['native-jsonl', 'mcp-memory'].includes(format) && /\.jsonl?$/i.test(target)) ||
    (format === 'claude-memory' && /^MEMORY\.md$/i.test(path.basename(target))) ||
    (format === 'cursor' && /(?:\.mdc|\.cursorrules)$/i.test(target))
  );
  const root = explicitFile ? path.dirname(target) : target;
  const filename = explicitFile ? path.basename(target) : null;
  const files = outputFiles({ format, slips, details, edges, vault: effectiveVault, scope, profile, root, filename });
  const destinations = [...files].map(([relative, content]) => [targetFile(root, relative, format), content]);
  const isLegacyCursorSlipFile = (fileName, metaObj, targetVault) => {
    if (metaObj.slipdexManaged !== undefined || metaObj.slipdexVault !== undefined) return false;
    if (targetVault.startsWith('project:')) return false;
    const pfx = `${vaultSlugPrefix(targetVault)}-`.toLowerCase();
    const lower = fileName.toLowerCase();
    return (
      lower.startsWith(pfx) &&
      /^\d+\.mdc$/.test(lower.slice(pfx.length)) &&
      VALID_KINDS.includes(metaObj.kind) &&
      typeof metaObj.domain === 'string' &&
      Array.isArray(metaObj.tags)
    );
  };
  if (dryRun !== true) {
    if (format === 'cursor' && !filename) {
      for (const [destFile] of destinations) {
        if (!/\.mdc$/i.test(destFile) || !stat(destFile)?.isFile()) continue;
        const existingParsed = markdownParts(read(destFile));
        const baseName = path.basename(destFile);
        const isSharedProfileDest = baseName.toLowerCase() === 'slipdex-shared-profile.mdc';
        const owned = isSharedProfileDest
          ? existingParsed.meta.slipdexManaged === true
          : (existingParsed.meta.slipdexManaged === true &&
              (!existingParsed.meta.slipdexVault || existingParsed.meta.slipdexVault === effectiveVault)) ||
            isLegacyCursorSlipFile(baseName, existingParsed.meta, effectiveVault);
        if (!owned) {
          throw new SlipdexError(
            'CURSOR_RULE_CONFLICT',
            `Refusing to overwrite unmanaged or cross-vault Cursor rule file: ${baseName}`,
            { status: 409, exitCode: 1 }
          );
        }
      }
    }
    for (const [file, content] of destinations) atomicWrite(file, content);
    if (format === 'claude-memory') {
      // Claude reads every note in the folder, so notes of entries that are no longer exported have to go.
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isFile() || !/\.md$/i.test(entry.name) || files.has(entry.name)) continue;
        const raw = read(path.join(root, entry.name));
        if (isUntouchedNote(entry.name, raw) && markdownParts(raw).meta.vault === effectiveVault) fs.rmSync(targetFile(root, entry.name, format));
      }
    }
    if (format === 'cursor' && !filename) {
      const writtenSet = new Set(destinations.map(([file]) => file));
      const dotCursorLexical = path.resolve(root, '.cursor');
      const rulesLexical = path.resolve(root, '.cursor', 'rules');
      const hasSymlinkLink =
        Boolean(stat(dotCursorLexical)?.isSymbolicLink()) ||
        Boolean(stat(rulesLexical)?.isSymbolicLink());
      if (!hasSymlinkLink && stat(rulesLexical)?.isDirectory()) {
        const rulesDir = targetFile(root, '.cursor/rules', format);
        for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
          if (!entry.isFile() || entry.isSymbolicLink() || !/\.mdc$/i.test(entry.name)) continue;
          const existingFile = targetFile(root, `.cursor/rules/${entry.name}`, format);
          if (writtenSet.has(existingFile)) continue;
          const parsed = markdownParts(read(existingFile));
          const lowerName = entry.name.toLowerCase();
          const isSharedProfileRule = lowerName === 'slipdex-shared-profile.mdc';
          const isLegacyVaultSlipRule = isLegacyCursorSlipFile(entry.name, parsed.meta, effectiveVault);
          const managed = parsed.meta.slipdexManaged === true || isLegacyVaultSlipRule;
          const matchesScope = isSharedProfileRule
            ? parsed.meta.slipdexManaged === true && (includeSharedProfile !== true || !profile)
            : isLegacyVaultSlipRule || parsed.meta.slipdexVault === effectiveVault;
          if (managed && matchesScope) {
            fs.rmSync(existingFile, { force: true });
          }
        }
      }
    }
  }
  return {
    format, dryRun, targetPath: target, exportedCount: slips.length,
    filesWritten: dryRun === true ? [] : destinations.map(([file]) => file),
    canvasPath: format === 'obsidian' ? targetFile(root, 'memory-graph.canvas', format) : undefined,
  };
}
