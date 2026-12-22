import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { SlipdexError, detectProvenance, normalizeFiles, redactSecrets } from './contracts.mjs';

const sessionExtension = /\.jsonl?$/i;
const skippedDirectories = new Set(['.git', 'node_modules']);
const ignoredEntryTypes = new Set(['reasoning', 'compaction', 'contextCompaction', 'turn_context']);

function safePath(value) {
  if (typeof value !== 'string' || !value.trim() || /^[\\/]{2}/.test(value.trim())) {
    throw new SlipdexError('INVALID_SESSION_PATH', 'A local session path is required.', { status: 422, exitCode: 2 });
  }
  return path.resolve(value);
}

function missing(error) {
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code);
}

function inside(root, candidate) {
  return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function sessionRoots(customDirs, includeHostDirs = true) {
  const roots = customDirs.map((directory) => [directory, 'custom']);
  if (!includeHostDirs) return roots;
  const home = os.homedir();
  return [
    ...roots,
    [path.join(home, '.gemini', 'antigravity', 'brain'), 'antigravity'],
    [path.join(home, '.codex', 'sessions'), 'codex'],
    [path.join(home, '.claude', 'projects'), 'claude-code'],
    [path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode'), 'opencode'],
    [path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode'), 'opencode'],
  ];
}

function* walkSessions(root, directory, depth) {
  if (depth < 0) return;
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (skippedDirectories.has(entry.name.toLowerCase()) || entry.isSymbolicLink()) continue;
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkSessions(root, candidate, depth - 1);
    } else if (entry.isFile() && sessionExtension.test(entry.name)) {
      const realFile = fs.realpathSync(candidate);
      if (inside(root, realFile)) yield realFile;
    }
  }
}

/**
 * Antigravity keeps one transcript per conversation, always at the same place. The folders around it
 * can hold tens of thousands of other files, so this looks there directly instead of walking them.
 */
function* antigravityTranscripts(root) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || skippedDirectories.has(entry.name.toLowerCase())) continue;
    const candidate = path.join(root, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (!fs.lstatSync(candidate).isFile() || hasSymlinkBetween(root, candidate)) continue;
      const realFile = fs.realpathSync(candidate);
      if (inside(root, realFile)) yield realFile;
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}

function sessionFiles(customDirs, harnessFilter, includeHostDirs = true) {
  const files = new Map();
  for (const [directory, harness] of sessionRoots(customDirs, includeHostDirs)) {
    if (harnessFilter && harness !== 'custom' && harnessFilter !== harness) continue;
    const candidate = safePath(directory);
    let root;
    try {
      if (fs.lstatSync(candidate).isSymbolicLink()) continue;
      root = fs.realpathSync(candidate);
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    if (/^[\\/]{2}/.test(root)) continue;
    for (const file of harness === 'antigravity' ? antigravityTranscripts(root) : walkSessions(root, root, 8)) {
      if (!files.has(file)) files.set(file, harness);
    }
  }
  return files;
}

function stripHarnessWrappers(raw) {
  if (!raw) return '';
  let cleaned = String(raw)
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, ' ')
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/^#\s*AGENTS\.md instructions[^\n]*\n?/gim, ' ')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .trim();
  if (!cleaned) cleaned = String(raw).trim();
  return cleaned;
}

function readRecordsFastSummary(file) {
  const stat = fs.statSync(file);
  if (/\.json$/i.test(file) || stat.size <= 384 * 1024) {
    return { stat, ...readRecords(file), partial: false };
  }
  const fd = fs.openSync(file, 'r');
  try {
    const headLen = 192 * 1024;
    const tailLen = 128 * 1024;
    const headBuf = Buffer.alloc(headLen);
    const tailBuf = Buffer.alloc(tailLen);
    const headRead = fs.readSync(fd, headBuf, 0, headLen, 0);
    const tailOffset = Math.max(headRead, stat.size - tailLen);
    const tailRead = tailOffset < stat.size ? fs.readSync(fd, tailBuf, 0, tailLen, tailOffset) : 0;
    const headLines = headBuf.subarray(0, headRead).toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    headLines.pop();
    const tailLines = tailRead > 0 ? tailBuf.subarray(0, tailRead).toString('utf8').split(/\r?\n/).slice(1) : [];
    const entries = [...headLines, ...tailLines].filter((line) => line.trim()).map(parseJson);
    return { stat, metadata: {}, entries, partial: true };
  } finally {
    fs.closeSync(fd);
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function readRecords(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const json = /\.json$/i.test(file) ? parseJson(raw) : null;
  if (Array.isArray(json)) return { metadata: {}, entries: json };
  if (json && typeof json === 'object') {
    return { metadata: json.session ?? json, entries: json.turns ?? json.messages ?? json.entries ?? json.transcript ?? [json] };
  }
  return { metadata: {}, entries: raw.split(/\r?\n/).filter((line) => line.trim()).map(parseJson) };
}

function textOf(value, depth = 0) {
  if (typeof value === 'string') return value;
  if (!value || depth === 8) return '';
  if (Array.isArray(value)) return value.map((item) => textOf(item, depth + 1)).filter(Boolean).join('\n');
  return textOf(value.text ?? value.output_text ?? value.content ?? value.output ?? value.message ?? value.parts, depth + 1);
}

function timestamp(value) {
  if (value == null || value === '') return null;
  const date = new Date(typeof value === 'number' && Math.abs(value) < 1e11 ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function turnFiles(entry, payload, message) {
  const files = [];
  for (const item of [entry, payload, message, ...[payload?.parts, message?.content].flat().filter(Boolean)]) {
    const explicit = item?.filesTouched ?? item?.files ?? item?.filePaths;
    files.push(...normalizeFiles(explicit?.map?.((file) => file?.path ?? file?.filePath ?? file) ?? explicit));
    const toolInput = item?.input ?? item?.arguments ?? item?.state?.input;
    const params = typeof toolInput === 'string' ? parseJson(toolInput) : toolInput;
    files.push(...normalizeFiles(params?.file_path ?? params?.filePath ?? item?.filePath));
  }
  return normalizeFiles(files).map(redactText);
}

function normalizedTurn(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const payload = entry.payload ?? entry;
  const message = payload.message && typeof payload.message === 'object' ? payload.message : payload.info ?? payload;
  const type = payload.type ?? entry.type;
  if (ignoredEntryTypes.has(type) || entry.type === 'summary' || entry.type === 'session_meta') return null;
  let role = message.role ?? payload.role ?? entry.role;
  if (['tool_use', 'tool_result', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(type)) role = 'tool';
  if (!role) role = ({ user_message: 'user', agent_message: 'assistant', model: 'assistant' })[type] ?? type;
  if (role === 'model' || role === 'agent') role = 'assistant';
  if (!['user', 'assistant', 'tool'].includes(role)) return null;
  const rawText = textOf(message.content ?? message.text ?? payload.text ?? payload.message ?? payload.parts ?? payload.output ?? entry.text);
  const text = role === 'user' ? stripHarnessWrappers(rawText) : rawText;
  const filesTouched = turnFiles(entry, payload, message);
  if (!text && !filesTouched.length && role !== 'tool') return null;
  return { role, text, filesTouched, timestamp: timestamp(entry.timestamp ?? payload.timestamp ?? message.timestamp ?? message.time?.created) };
}

function redactText(value) {
  return redactSecrets(String(value ?? ''));
}

function inferHarness(file, declared, entries) {
  const named = [declared, entries.find((entry) => typeof entry?.harness === 'string')?.harness].find((name) => typeof name === 'string' && /^[a-z][a-z0-9-]{1,39}$/i.test(name) && name !== 'custom');
  if (named) return named === 'claude' ? 'claude-code' : named;
  if (/[/\\]\.system_generated[/\\]logs[/\\]transcript\.jsonl$/i.test(file)) return 'antigravity';
  if (/[/\\]\.codex[/\\]sessions[/\\]/i.test(file) || entries.some((entry) => entry?.type === 'session_meta')) return 'codex';
  if (/[/\\]\.claude[/\\]projects[/\\]/i.test(file) || entries.some((entry) => entry?.sessionId && entry?.message?.role)) return 'claude-code';
  if (/[/\\]opencode[/\\]/i.test(file)) return 'opencode';
  return 'custom';
}

function loadSession(filePath, hint, { fastSummary = false } = {}) {
  const loaded = fastSummary ? readRecordsFastSummary(filePath) : { stat: fs.statSync(filePath), ...readRecords(filePath), partial: false };
  const { metadata, entries, stat } = loaded;
  const records = Array.isArray(entries) ? entries : [];
  const metaEntry = records.find((entry) => entry?.type === 'session_meta');
  const firstSessionEntry = records.find((entry) => entry?.sessionId || entry?.sessionID || entry?.conversationId || entry?.session_id);
  const harness = inferHarness(filePath, metadata.harness ?? hint, records);
  const stem = path.basename(filePath, path.extname(filePath));
  const pathId = harness === 'antigravity' && stem === 'transcript' ? path.basename(path.resolve(filePath, '../../..')) : stem;
  const sessionId = String(metadata.sessionId ?? metadata.sessionID ?? metadata.conversationId ?? metadata.session_id ?? metadata.id ??
    metaEntry?.payload?.id ?? firstSessionEntry?.sessionId ?? firstSessionEntry?.sessionID ?? firstSessionEntry?.conversationId ?? firstSessionEntry?.session_id ?? pathId);
  const turns = records.map(normalizedTurn).filter(Boolean);
  const rawCandidateTitle = metadata.title ?? metaEntry?.payload?.title ?? firstSessionEntry?.title ?? records.find((entry) => entry?.type === 'summary')?.summary ??
    turns.find((turn) => turn.role === 'user' && turn.text.trim().length > 0)?.text ?? sessionId;
  const title = redactText(stripHarnessWrappers(rawCandidateTitle)).replace(/\s+/g, ' ').trim().slice(0, 96) || sessionId;
  const startedAt = timestamp(metadata.startedAt ?? metadata.createdAt ?? metadata.time?.created ?? metaEntry?.payload?.timestamp) ??
    turns.find((turn) => turn.timestamp)?.timestamp ?? timestamp(stat.birthtimeMs);
  const updatedAt = timestamp(metadata.updatedAt ?? metadata.time?.updated) ??
    turns.findLast((turn) => turn.timestamp)?.timestamp ?? timestamp(stat.mtimeMs);
  return { sessionId, harness, title, startedAt, updatedAt, turnCount: turns.length, filePath, turns };
}

export function loadSessionForHarvest(filePath, hint) {
  return loadSession(filePath, hint, { fastSummary: false });
}

export function listSessionCandidates({ customDirs = [], harnessFilter, includeHostDirs = true } = {}) {
  const filter = harnessFilter === 'claude' ? 'claude-code' : (harnessFilter === 'all' ? undefined : harnessFilter);
  const candidates = [];
  for (const [file, harness] of sessionFiles(customDirs, filter, includeHostDirs)) {
    try {
      const st = fs.statSync(file);
      candidates.push({ file, harness, mtimeMs: st.mtimeMs });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

export function discoverSessions({ customDirs = [], harnessFilter, limit = 40, store, includeHostDirs = true, ctx } = {}) {
  const filter = harnessFilter === 'claude' ? 'claude-code' : harnessFilter;
  const safeLimit = Math.max(0, limit);
  if (safeLimit === 0) return [];
  const counts = sessionSlipCounts(store, ctx);
  const candidates = [];
  for (const [file, harness] of sessionFiles(customDirs, filter, includeHostDirs)) {
    try {
      const st = fs.statSync(file);
      candidates.push({ file, harness, mtimeMs: st.mtimeMs });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const maxInspect = Math.max(safeLimit * 3, 60);
  const summaries = [];
  for (let i = 0; i < candidates.length && i < maxInspect; i++) {
    const { file, harness } = candidates[i];
    const { turns, filePath: _internalPath, ...summary } = loadSession(file, harness, { fastSummary: true });
    if (turns.length && (!filter || summary.harness === filter)) {
      summaries.push({ ...summary, linkedSlipCount: counts.get(summary.sessionId) ?? 0 });
    }
  }
  return summaries.sort((a, b) => b.updatedAt?.localeCompare(a.updatedAt ?? '') || a.sessionId.localeCompare(b.sessionId))
    .slice(0, safeLimit);
}

function hasSymlinkBetween(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let current = baseDir;
  for (const part of rel.split(path.sep)) {
    if (!part || part === '.') continue;
    current = path.join(current, part);
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) return true;
    } catch (err) {
      if (missing(err)) return false;
      throw err;
    }
  }
  return false;
}

async function hasSymlinkInChainAsync(targetPath) {
  const parsed = path.parse(targetPath);
  let current = parsed.root;
  try {
    const rootStat = await fsp.lstat(current);
    if (rootStat.isSymbolicLink()) return true;
  } catch (err) {
    if (!missing(err)) throw err;
  }
  const rest = targetPath.slice(parsed.root.length);
  for (const part of rest.split(path.sep)) {
    if (!part || part === '.') continue;
    current = path.join(current, part);
    try {
      const st = await fsp.lstat(current);
      if (st.isSymbolicLink()) return true;
    } catch (err) {
      if (missing(err)) return false;
      throw err;
    }
  }
  return false;
}

function resolveConfinedSessionPath(sessionRef, customDirs, includeHostDirs = true) {
  const requested = safePath(sessionRef);
  if (!sessionExtension.test(requested)) return null;
  if (/(?:^|[/\\])(?:\.git|node_modules)(?:[/\\]|$)/i.test(requested)) return null;

  const allowedRoots = sessionRoots(customDirs, includeHostDirs).filter(
    ([directory]) => typeof directory === 'string' && directory.trim() && !/^[\\/]{2}/.test(directory.trim())
  );
  // Check lexical confinement BEFORE touching the filesystem to prevent probing arbitrary or remote paths
  const lexicallyMatched = allowedRoots.filter(([directory]) => inside(path.resolve(directory), requested));
  if (lexicallyMatched.length === 0) return null;

  for (const [directory, harness] of lexicallyMatched) {
    const resolvedRoot = path.resolve(directory);
    let root;
    try {
      if (fs.lstatSync(resolvedRoot).isSymbolicLink()) continue;
      root = fs.realpathSync(resolvedRoot);
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    if (/^[\\/]{2}/.test(root)) continue;
    if (hasSymlinkBetween(resolvedRoot, requested)) continue;

    let file;
    try {
      file = fs.realpathSync(requested);
      if (/^[\\/]{2}/.test(file) || !fs.statSync(file).isFile()) continue;
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }

    if (inside(root, file)) {
      if (harness === 'antigravity' && !/[/\\]\.system_generated[/\\]logs[/\\]transcript\.jsonl$/i.test(file)) {
        continue;
      }
      return { file, harness };
    }
  }
  return null;
}

function findSession(sessionRef, customDirs, includeHostDirs = true) {
  if (typeof sessionRef !== 'string' || !sessionRef.trim()) {
    throw new SlipdexError('SESSION_NOT_FOUND', 'A session ID or local file is required.', { status: 404, exitCode: 2 });
  }
  if (sessionExtension.test(sessionRef) || /[/\\]/.test(sessionRef)) {
    const confined = resolveConfinedSessionPath(sessionRef, customDirs, includeHostDirs);
    if (!confined) {
      throw new SlipdexError('SESSION_NOT_FOUND', 'The requested session path is outside allowed session roots.', {
        status: 404,
        exitCode: 2,
      });
    }
    return loadSession(confined.file, confined.harness);
  }
  const candidates = [];
  for (const [file, harness] of sessionFiles(customDirs, undefined, includeHostDirs)) {
    const stem = path.basename(file, path.extname(file));
    const pathId = harness === 'antigravity' && stem === 'transcript' ? path.basename(path.resolve(file, '../../..')) : stem;
    if (pathId === sessionRef) {
      const loaded = loadSession(file, harness);
      if (loaded.sessionId === sessionRef) return loaded;
    }
    try {
      candidates.push({ file, harness, mtimeMs: fs.statSync(file).mtimeMs });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { file, harness } of candidates) {
    const quick = loadSession(file, harness, { fastSummary: true });
    if (quick.sessionId === sessionRef) return loadSession(file, harness, { fastSummary: false });
  }
  throw new SlipdexError('SESSION_NOT_FOUND', 'The requested session was not found.', { status: 404, exitCode: 2 });
}

function sessionSlipCounts(store, callerCtx) {
  const counts = new Map();
  if (!store) return counts;
  const ctx = callerCtx ?? { actor: 'agent', sessionId: 'session-explorer', harness: 'cli' };
  for (const name of store.readableVaultNames({ ctx })) {
    let cursor = 0;
    do {
      const page = store.listSlips({ vault: name, cursor, ctx });
      for (const slip of page.items) {
        const seen = new Set();
        const origins = slip.origins ?? [slip.origin ?? slip];
        for (const origin of origins) {
          const sid = origin?.sourceSessionId;
          if (!sid || seen.has(sid)) continue;
          seen.add(sid);
          counts.set(sid, (counts.get(sid) ?? 0) + 1);
        }
      }
      if (page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    } while (cursor != null);
  }
  return counts;
}

function slipsByTurn(store, sessionId, callerCtx) {
  const byTurn = new Map();
  if (!store) return byTurn;
  const ctx = callerCtx ?? { actor: 'agent', sessionId: 'session-explorer', harness: 'cli' };
  for (const name of store.readableVaultNames({ ctx })) {
    let cursor = 0;
    do {
      const page = store.listSlips({ vault: name, cursor, ctx });
      for (const slip of page.items) {
        const origins = slip.origins ?? [slip.origin ?? slip];
        for (const origin of origins) {
          if (origin?.sourceSessionId !== sessionId) continue;
          const turn = Number(origin.sourceTurn);
          if (!Number.isInteger(turn) || turn < 1) continue;
          const linked = byTurn.get(turn) ?? [];
          if (!linked.some(({ id, vault }) => id === slip.id && vault === name)) {
            linked.push({ id: slip.id, vault: name, title: redactText(slip.title) });
          }
          byTurn.set(turn, linked);
        }
      }
      if (page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    } while (cursor != null);
  }
  return byTurn;
}

export function readSessionTimeline(sessionRef, { customDirs = [], store, includeHostDirs = true, ctx } = {}) {
  const { filePath, turns, ...session } = findSession(sessionRef, customDirs, includeHostDirs);
  const linked = slipsByTurn(store, session.sessionId, ctx);
  return {
    ...session,
    turns: turns.map(({ text, ...turn }, index) => {
      const safeText = redactText(text);
      return {
        turnIndex: index + 1, ...turn, summary: safeText.replace(/\s+/g, ' ').trim().slice(0, 140),
        textPreview: safeText.slice(0, 600), linkedSlips: linked.get(index + 1) ?? [],
      };
    }),
  };
}

export function distillTurnToSlip({
  store, sessionRef, turnIndex, vault = 'engineering', kind = 'decision', domain = 'general',
  customTitle, customText, fix, rationale, tags = [], customDirs = [], includeHostDirs = true, ctx: callerCtx,
}) {
  const session = findSession(sessionRef, customDirs, includeHostDirs);
  const turn = session.turns[turnIndex - 1];
  if (!Number.isInteger(turnIndex) || !turn) {
    throw new SlipdexError('INVALID_TURN', 'The requested turn is outside the session.', { status: 422, exitCode: 2 });
  }
  const authCtx = {
    actor: callerCtx?.actor || 'human',
    sessionId: callerCtx?.sessionId,
    harness: callerCtx?.harness || session.harness,
    turn: String(turnIndex),
    offTheRecord: callerCtx?.offTheRecord,
    provenanceOverride: {
      sourceSessionId: session.sessionId,
      sourceHarness: session.harness,
      sourceTurn: String(turnIndex),
    },
  };
  const result = store.rememberSlip({
    title: customTitle, text: customText ?? redactText(turn.text), vault, kind, domain,
    fix, rationale, tags, files: turn.filesTouched,
  }, authCtx);
  return { slip: result.slip, origin: result.slip?.origin ?? detectProvenance({ actor: authCtx.actor, sessionId: session.sessionId, harness: session.harness, turn: String(turnIndex) }) };
}

function endpoint(address) {
  const raw = String(address).trim();
  const url = URL.parse(raw.includes('://') ? raw : `http://${raw}`);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password ||
      !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(url.href) ||
      !/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(raw)) {
    throw new SlipdexError('ANTIGRAVITY_LOOPBACK_REQUIRED', 'Antigravity requires a loopback URL.', { status: 422, exitCode: 2 });
  }
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return new URL('/product.v1.ConversationService/CreateConversation', url);
}

export async function compileForkCapsule({
  store, sessionRef, upToTurn, branchGoal = '', vault = 'engineering', budget = 1000, outPath,
  customDirs = [], spawnAntigravity = false, env = process.env, includeHostDirs = true, ctx,
}) {
  const session = readSessionTimeline(sessionRef, { customDirs, includeHostDirs });
  const through = upToTurn ?? session.turnCount;
  if (!Number.isInteger(through) || through < 1 || through > session.turnCount) {
    throw new SlipdexError('INVALID_TURN', 'The fork point is outside the session.', { status: 422, exitCode: 2 });
  }
  const spawnUrl = spawnAntigravity && env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN
    ? endpoint(env.ANTIGRAVITY_LS_ADDRESS) : null;
  const turns = session.turns.slice(0, through);
  const files = [...new Set(turns.flatMap((turn) => turn.filesTouched))];
  const timeline = turns.map(({ turnIndex, role, summary }) => `- #${turnIndex} [${role}] ${summary}`).join('\n');
  const goal = redactText(branchGoal);
  const packCtx = ctx ?? { actor: 'agent', sessionId: 'fork-capsule', harness: 'cli' };
  const pack = store?.buildContextPack(goal || turns.at(-1).summary, {
    vault, budget, files, ctx: packCtx,
  });
  const context = redactText(pack?.markdown) || 'No context pack available.';
  const sessionId = redactText(session.sessionId);
  const harness = redactText(session.harness);
  const sessionLink = harness === 'antigravity' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sessionId)
    ? `\n- [Open conversation](conversation://${sessionId})` : '';
  const starterPrompt = [
    goal ? `Branch goal: ${goal}` : `Continue this session from turn #${through}.`,
    'Use the following prior conversation and recalled notes as context.',
    timeline,
    context,
  ].join('\n\n');
  const fence = '`'.repeat(Math.max(3, ...(starterPrompt.match(/`+/g) ?? []).map((run) => run.length + 1)));
  const markdown = [
    '# Session Fork Capsule',
    `## Provenance\n- Session: ${sessionId}\n- Harness: ${harness}\n- Title: ${session.title}${sessionLink}`,
    `## Condensed Timeline through Turn #${through}\n${timeline}`,
    `## Touched Files\n${files.map((file) => `- ${file}`).join('\n') || 'None recorded.'}`,
    `## Relevant Slipdex Context Pack\n${context}`,
    `## Ready-to-Paste Starter Prompt\n${fence}text\n${starterPrompt}\n${fence}`,
  ].join('\n\n') + '\n';

  const output = outPath == null ? null : safePath(outPath);
  if (output !== null) {
    if (await hasSymlinkInChainAsync(output)) {
      throw new SlipdexError('INVALID_SESSION_PATH', 'Symlinked capsule output paths are forbidden.', { status: 422, exitCode: 2 });
    }
    const parentTarget = path.dirname(output);
    let ancestor = parentTarget;
    for (;;) {
      try {
        await fsp.access(ancestor);
        break;
      } catch {
        const next = path.dirname(ancestor);
        if (next === ancestor) break;
        ancestor = next;
      }
    }
    const ancestorReal = await fsp.realpath(ancestor);
    if (/^[\\/]{2}/.test(ancestorReal)) {
      throw new SlipdexError('INVALID_SESSION_PATH', 'Network UNC output paths are forbidden.', { status: 422, exitCode: 2 });
    }
    await fsp.mkdir(parentTarget, { recursive: true, mode: 0o700 });
    const parent = await fsp.realpath(parentTarget);
    if (/^[\\/]{2}/.test(parent)) {
      throw new SlipdexError('INVALID_SESSION_PATH', 'Network UNC output paths are forbidden.', { status: 422, exitCode: 2 });
    }
    const destination = path.join(parent, path.basename(output));
    try {
      const destReal = await fsp.realpath(destination);
      if (destReal !== destination) {
        throw new SlipdexError('INVALID_SESSION_PATH', 'The capsule destination must be a local file.', { status: 422, exitCode: 2 });
      }
    } catch (err) {
      if (err instanceof SlipdexError || !missing(err)) throw err;
    }
    const temp = await fsp.mkdtemp(path.join(parent, '.slipdex-'));
    const pending = path.join(temp, 'capsule');
    try {
      await fsp.writeFile(pending, markdown, { mode: 0o600, flag: 'wx' });
      await fsp.rename(pending, destination);
    } finally {
      await fsp.rm(pending, { force: true });
      await fsp.rmdir(temp);
    }
  }

  let spawnedConversationId = null;
  if (spawnUrl) {
    const payload = {
      title: `Fork: ${goal || session.title}`.slice(0, 96),
      tags: ['slipdex-fork'],
      prompt: [{ text: starterPrompt }],
    };
    if (env.ANTIGRAVITY_PROJECT_ID) payload.projectId = env.ANTIGRAVITY_PROJECT_ID;
    const result = await fetch(spawnUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: {
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        'x-antigravity-csrf-token': env.ANTIGRAVITY_CSRF_TOKEN,
      },
      body: JSON.stringify(payload),
    });
    if (!result.ok) throw new SlipdexError('ANTIGRAVITY_CREATE_FAILED', 'Antigravity could not create the conversation.', { status: 502, exitCode: 2 });
    const created = await result.json();
    spawnedConversationId = created.conversation?.id ?? created.conversation?.conversationId ??
      created.conversationId ?? created.conversation_id ?? created.id ?? null;
  }
  return { sessionId: session.sessionId, harness: session.harness, upToTurn: through, outPath: output, markdown, starterPrompt, spawnedConversationId };
}
