import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  SlipdexError,
  normalizeMemoryLanguage,
  readSlipdexConfig,
  resolveDataPaths,
  writeSlipdexConfig,
} from './contracts.mjs';
import { installDesktopLauncher } from './desktop.mjs';
import { resolveDefaultMcpServerCommand, resolveMcpClientConfigPath, setupMcpClient } from './mcp.mjs';
import { createLeaseManager } from './leases.mjs';
import { migrateLegacyBrainDb } from './migrate.mjs';
import { locateManagedFence, syncMemoryPacks, updateHooklessClientPackIndexes } from './packs.mjs';
import { createProfileStore } from './profile.mjs';
import { buildMemoryRadar } from './radar.mjs';
import { createSealedStore } from './sealed.mjs';
import { createSlipdexStore } from './store.mjs';

export const ONBOARD_CLIENTS = Object.freeze([
  'antigravity',
  'codex',
  'claude-code',
  'claude-desktop',
  'cursor',
  'opencode',
]);

export const PROTOCOL_START_MARKER = '<!-- slipdex:protocol:start -->';
export const PROTOCOL_END_MARKER = '<!-- slipdex:protocol:end -->';

const CANONICAL_SKILL_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'SKILL.md');

function buildProtocolBody(memoryLanguage = 'en') {
  const lang = normalizeMemoryLanguage(memoryLanguage);
  const langBullet = lang === 'en'
    ? '- **Language (`en` default):** Store all slip text, fixes, rationales, and titles in clean English (configurable via `slipdex config --memory-lang <code|native>`). When the user chats in another language, translate `slipdex recall` queries to English (or filter by `--domain`) and include 1-2 native-language alias `--tags` on save.'
    : `- **Language (\`${lang}\`):** Store and query slips in ${lang === 'native' ? "the user's active chat language" : `\`${lang}\``} (switch back to English default anytime via \`slipdex config --memory-lang en\`).`;

  return [
    '## Slipdex Dynamic Memory Protocol',
    '',
    'Use Slipdex for low-token context recall, consented user awareness, and structured cross-session memory.',
    '',
    '### 1. Zero-Bloat Read, Compaction Recovery & Memory Packs',
    '- If `[Slipdex Memory Radar]` is not already injected at session start (or was dropped after context compaction), run `slipdex radar` (or `slipdex radar --compact` for a ~120-token post-compaction refresh; MCP: `slipdex_vault_status` / `slipdex_context_pack` with `budget: 800`) to load local time, consented user identity, recent pulse, pinned preferences, and active memory packs.',
    '- **Ambient Multi-Hop Synthesis:** Naturally connect `Local time`, consented `Shared identity` (`name`, `role`, `routine`, `focus`, `languages`), `Recent pulse`, and cross-pack `See Also` links like a perceptive teammate (e.g. greeting with awareness of time-of-day and schedule without sounding scripted). When the user shares durable personal schedule, role, or focus facts, capture them via `slipdex remember` (queued as `profile` candidates for user consent).',
    '- **Instant `read_file` Memory Packs:** When a prompt relates to any listed pack in `Memory packs`, call `read_file` directly on its `.md` path (`< 5 ms`, zero shell overhead), follow `See Also` links when relevant, and use `slipdex recall "<keywords>" --domain <domain> --no-touch --json` (or `slipdex context-pack "<task>" --budget 800 --json` / MCP `slipdex_recall`) for older or archived queries.',
    '',
    '### 2. Category & Language Hygiene',
    '- Inspect existing `Domains` in the Radar (`slipdex taxonomy`) first and reuse an existing domain whenever it fits; otherwise create a clean lowercase `kebab-case` domain.',
    '- Pass `--project <repo-slug>` ONLY when working inside an actual project repository; store cross-project knowledge in default `engineering`.',
    langBullet,
    '',
    '### 3. Concrete Write Triggers (Save Immediately When Verified)',
    '- **`preference`:** Persistent user workflow rule, stack choice, or style constraint -> `slipdex prefer "<rule>" --domain <d> --pinned` (or `slipdex_remember` with `kind: "preference"`, `pinned: true`).',
    '- **`gotcha`:** Reproduced bug root cause, library/OS/SQLite quirk, or config pitfall -> `slipdex gotcha "<cause>" --fix "<verified fix>" --domain <d> --files "<path>"`.',
    '- **`decision`:** Locked architectural, schema, config, or workflow trade-off -> `slipdex decision "<choice>" --rationale "<why>" --domain <d>` (add `--tentative` and optional `--ttl 14d` for exploratory plans).',
    '- **`fact`:** Empirically measured benchmark, hardware spec, or environment limit -> `slipdex remember "<verified fact>" --kind fact --domain <d>`.',
    '- **`pattern`:** Reusable multi-step setup, launch script, or integration recipe -> `slipdex remember "<recipe>" --kind pattern --fix "<commands/steps>" --domain <d>`.',
    '- **Conflict & Lineage Hygiene:** Check `potentialConflicts` returned on write and resolve contradictions via `slipdex supersede <id> "<new rule>"` or `slipdex edit <id> --if-rev <n>` (use `slipdex_propose_edit` on human-verified slips). Never store API keys, tokens, passwords, transient chat filler, or unverified guesses.',
  ].join('\n');
}

export function renderSlipdexSkillMarkdown(opts = {}) {
  const lang = normalizeMemoryLanguage(opts.memoryLanguage);
  if (fs.existsSync(CANONICAL_SKILL_PATH)) {
    const rawCanonical = fs
      .readFileSync(CANONICAL_SKILL_PATH, 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/[\u2013\u2014]/g, '-')
      .trimEnd();
    const normalizedCanonical = `${rawCanonical}\n`;
    if (lang === 'en') {
      return normalizedCanonical;
    }
    const langTarget = lang === 'native' ? "the user's active chat language" : `\`${lang}\``;
    const replacementSection = [
      `3. **Memory Language (\`${lang}\`):**`,
      `   - Store and query \`title\`, \`text\`, \`fix\`, and \`rationale\` in ${langTarget} (configured via \`slipdex config --memory-lang ${lang}\`; switch back to English default anytime via \`slipdex config --memory-lang en\`).`,
    ].join('\n');
    const adjusted = normalizedCanonical.replace(
      /3\. \*\*Memory Language \(`en` Default\):\*\*[\s\S]*?(?=\n\n---|\n---|\n## |$)/,
      replacementSection
    );
    return adjusted.endsWith('\n') ? adjusted : `${adjusted}\n`;
  }

  return [
    '---',
    'name: slipdex',
    'description: >-',
    '  Local multi-vault agent memory, dynamic taxonomy radar, hybrid FTS5 recall, revision',
    '  lineage, and session harvesting via Slipdex CLI and MCP. Activate for context recall,',
    '  category inspection, and recording verified preferences, gotchas, decisions, facts, and patterns.',
    '---',
    '',
    '# Slipdex Skill',
    '',
    buildProtocolBody(lang),
    '',
  ].join('\n');
}

const CURSOR_RULE_FRONTMATTER = [
  '---',
  'description: Slipdex dynamic memory radar, taxonomy-aware filing, and lineage protocol',
  'globs: "**/*"',
  'alwaysApply: true',
  '---',
].join('\n');

export function renderCursorRuleMdc(opts = {}) {
  const lang = normalizeMemoryLanguage(opts.memoryLanguage);
  return [
    CURSOR_RULE_FRONTMATTER,
    '',
    PROTOCOL_START_MARKER,
    buildProtocolBody(lang),
    PROTOCOL_END_MARKER,
    '',
  ].join('\n');
}

export function renderAgentsProtocolBlock(opts = {}) {
  const lang = normalizeMemoryLanguage(opts.memoryLanguage);
  return [
    PROTOCOL_START_MARKER,
    buildProtocolBody(lang),
    PROTOCOL_END_MARKER,
  ].join('\n');
}

export function renderCompactHookProtocolBlock(opts = {}) {
  const lang = normalizeMemoryLanguage(opts.memoryLanguage);
  const langPhrase = lang === 'native' ? 'user chat language' : `\`${lang}\``;
  return [
    PROTOCOL_START_MARKER,
    '## Slipdex Memory (`slipdex`)',
    '- Use `[Slipdex Memory Radar]` at start (or run `slipdex radar`). Read listed `.md` files in `Memory packs` via `read_file`; search older items via `slipdex recall "<query>" --no-touch`.',
    `- Save verified rules/fixes in ${langPhrase} (\`slipdex prefer|gotcha|decision|remember --domain <domain>\`; \`--domain profile\` for user schedule/role). Full commands in \`slipdex\` skill.`,
    PROTOCOL_END_MARKER,
  ].join('\n');
}

function isPathSymbolicLinkSafe(candidatePath) {
  try {
    return fs.lstatSync(candidatePath).isSymbolicLink();
  } catch {
    return false;
  }
}

export function isSymlinkOrJunctionInSkillPath(skillFilePath, stopAtRoot) {
  if (!skillFilePath || typeof skillFilePath !== 'string') return false;
  const resolvedFile = path.resolve(skillFilePath);
  const stopResolved = stopAtRoot ? path.resolve(stopAtRoot) : null;
  const insideStopRoot =
    stopResolved &&
    (resolvedFile === stopResolved ||
      resolvedFile.startsWith(stopResolved.endsWith(path.sep) ? stopResolved : stopResolved + path.sep));

  if (insideStopRoot) {
    let cur = resolvedFile;
    while (cur && cur !== stopResolved) {
      if (isPathSymbolicLinkSafe(cur)) {
        return true;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return false;
  }

  const skillDir = path.dirname(resolvedFile);
  const skillsParentDir = path.dirname(skillDir);
  for (const candidate of [resolvedFile, skillDir, skillsParentDir]) {
    if (isPathSymbolicLinkSafe(candidate)) {
      return true;
    }
  }
  return false;
}

function ensureSafeDirectory(rawDir, label) {
  if (typeof rawDir !== 'string' || !rawDir.trim() || /^[\\/]{2}/.test(rawDir.trim())) {
    throw new SlipdexError('INVALID_PATH', `Invalid ${label}: a local directory path is required.`, {
      status: 422,
      exitCode: 2,
    });
  }
  const resolved = path.resolve(rawDir);
  let ancestor = resolved;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const realAncestor = fs.realpathSync(ancestor);
  if (/^[\\/]{2}/.test(realAncestor)) {
    throw new SlipdexError('INVALID_PATH', `Network UNC paths are forbidden for ${label}.`, {
      status: 422,
      exitCode: 2,
    });
  }
  return { resolved, realAncestor };
}

function atomicWriteTextIfChanged(filePath, content, mode = 0o600) {
  const rawResolved = path.resolve(filePath);
  if (/^[\\/]{2}/.test(rawResolved)) {
    throw new SlipdexError('INVALID_PATH', 'Refusing to write to UNC path.', { status: 422, exitCode: 2 });
  }
  const dir = path.dirname(rawResolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realDir = fs.realpathSync(dir);
  const target = path.resolve(realDir, path.basename(rawResolved));
  const tmp = path.resolve(realDir, `.slipdex-onboard-${crypto.randomUUID()}.tmp`);
  if (!target.startsWith(realDir + path.sep) || !tmp.startsWith(realDir + path.sep)) {
    throw new SlipdexError('INVALID_PATH', 'Onboarding path escaped directory confinement.', { status: 422, exitCode: 2 });
  }
  let existingStat = null;
  if (fs.existsSync(target)) {
    existingStat = fs.lstatSync(target);
    if (!existingStat.isFile() || existingStat.isSymbolicLink()) {
      throw new SlipdexError('INVALID_PATH', `Refusing to overwrite non-regular or symlinked file: ${target}`, {
        status: 422,
        exitCode: 2,
      });
    }
    const realExisting = fs.realpathSync(target);
    if (!realExisting.startsWith(realDir + path.sep)) {
      throw new SlipdexError('INVALID_PATH', 'Existing target resolved outside directory confinement.', { status: 422, exitCode: 2 });
    }
    const current = fs.readFileSync(realExisting, 'utf8');
    if (current === content) {
      return { written: false, path: target };
    }
  }
  const fd = fs.openSync(tmp, 'wx', existingStat?.mode ?? mode);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { written: true, path: target };
}

function resolveCompanionSkillSpec(client, { home, isolated, env, memoryLanguage = 'en' }) {
  const configHome = isolated ? path.join(home, '.config') : (env.XDG_CONFIG_HOME || path.join(home, '.config'));
  switch (client) {
    case 'antigravity':
      return { path: path.join(home, '.gemini', 'config', 'skills', 'slipdex', 'SKILL.md'), content: renderSlipdexSkillMarkdown({ memoryLanguage }) };
    case 'codex': {
      const codexRoot = isolated ? path.join(home, '.codex') : (env.CODEX_HOME || path.join(home, '.codex'));
      return { path: path.join(codexRoot, 'skills', 'slipdex', 'SKILL.md'), content: renderSlipdexSkillMarkdown({ memoryLanguage }) };
    }
    case 'claude-code':
      return { path: path.join(home, '.claude', 'skills', 'slipdex', 'SKILL.md'), content: renderSlipdexSkillMarkdown({ memoryLanguage }) };
    case 'cursor':
      return { path: path.join(home, '.cursor', 'rules', 'slipdex.mdc'), content: renderCursorRuleMdc({ memoryLanguage }) };
    case 'opencode':
      return { path: path.join(configHome, 'opencode', 'skills', 'slipdex', 'SKILL.md'), content: renderSlipdexSkillMarkdown({ memoryLanguage }) };
    case 'claude-desktop':
      return null;
    default:
      return null;
  }
}

function resolveGlobalRulePath(client, { home, isolated, env }) {
  const configHome = isolated ? path.join(home, '.config') : (env.XDG_CONFIG_HOME || path.join(home, '.config'));
  switch (client) {
    case 'antigravity':
      return path.join(home, '.gemini', 'GEMINI.md');
    case 'codex': {
      const codexRoot = isolated ? path.join(home, '.codex') : (env.CODEX_HOME || path.join(home, '.codex'));
      return path.join(codexRoot, 'AGENTS.md');
    }
    case 'claude-code':
      return path.join(home, '.claude', 'CLAUDE.md');
    case 'opencode':
      return path.join(configHome, 'opencode', 'AGENTS.md');
    default:
      return null;
  }
}

function writeSkillFilePreservingSymlinks(skillFilePath, content, { stopAtRoot, mode = 0o644, dryRun = false } = {}) {
  if (isSymlinkOrJunctionInSkillPath(skillFilePath, stopAtRoot)) {
    return { written: false, skippedSymlink: true, path: skillFilePath };
  }
  if (dryRun) {
    const current = fs.existsSync(skillFilePath) ? fs.readFileSync(skillFilePath, 'utf8') : null;
    return { written: current !== content, skippedSymlink: false, path: skillFilePath };
  }
  const writeRes = atomicWriteTextIfChanged(skillFilePath, content, mode);
  return { written: writeRes.written, skippedSymlink: false, path: writeRes.path };
}

function upsertFencedProtocolInMarkdownFile(
  targetPath,
  {
    defaultHeading = '# Agent Instructions',
    maxBytes = 23_500,
    memoryLanguage = 'en',
    compact = false,
    blockOverride,
    dryRun = false,
  } = {}
) {
  const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : '';
  const nl = existing.includes('\r\n') ? '\r\n' : '\n';
  const block =
    blockOverride ||
    (compact
      ? renderCompactHookProtocolBlock({ memoryLanguage })
      : renderAgentsProtocolBlock({ memoryLanguage }));
  const normalizedBlock = nl === '\r\n' ? block.replace(/\n/g, '\r\n') : block;

  let nextContent;
  const fence = locateManagedFence(existing, PROTOCOL_START_MARKER, PROTOCOL_END_MARKER);
  if (fence.state === 'malformed') {
    // Leave user-owned instructions untouched rather than guess where the managed block ends.
    return { path: targetPath, changed: false, skippedForBudget: false, skippedMalformedFence: true };
  }
  if (fence.state === 'ok') {
    nextContent = existing.slice(0, fence.start) + normalizedBlock + existing.slice(fence.end);
  } else if (existing.trim().length > 0) {
    nextContent = `${existing.trimEnd()}${nl}${nl}${normalizedBlock}${nl}`;
  } else {
    nextContent = `${defaultHeading}${nl}${nl}${normalizedBlock}${nl}`;
  }

  if (maxBytes > 0 && Buffer.byteLength(nextContent, 'utf8') > maxBytes) {
    return { path: targetPath, changed: false, skippedForBudget: true };
  }

  const changed = nextContent !== existing;
  if (!dryRun && changed) {
    atomicWriteTextIfChanged(targetPath, nextContent, 0o644);
  }
  return { path: targetPath, changed, skippedForBudget: false, skippedMalformedFence: false };
}

function quoteShellToken(tok, platform) {
  const s = String(tok);
  if (!/[\s"'$`\\]/.test(s)) return s;
  if (platform === 'win32') {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function buildHookShellCommand({ subEvent, harness, dataDir, dbPath, env, platform }) {
  const resolved = resolveDefaultMcpServerCommand({ dataDir, dbPath, env, platform });
  // Strip trailing `['mcp', 'serve', ...]` down to the extra store flags (`--data-dir` / `--db`)
  const mcpIdx = resolved.args.indexOf('mcp');
  const prefixArgs = mcpIdx >= 0 ? resolved.args.slice(0, mcpIdx) : [];
  const storeFlags = mcpIdx >= 0 ? resolved.args.slice(mcpIdx + 2) : [];
  const fullTokens = [
    resolved.command,
    ...prefixArgs,
    'hook',
    subEvent,
    '--harness',
    harness,
    ...storeFlags,
  ];
  return fullTokens.map((t) => quoteShellToken(t, platform)).join(' ');
}

function installClientLifecycleHooks(client, { home, dataDir, dbPath, env, platform, dryRun = false }) {
  if (client === 'antigravity') {
    const hooksPath = path.join(home, '.gemini', 'config', 'hooks.json');
    let currentObj = {};
    let rawExisting = null;
    if (fs.existsSync(hooksPath)) {
      rawExisting = fs.readFileSync(hooksPath, 'utf8');
      try {
        const parsed = JSON.parse(rawExisting);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          currentObj = parsed;
        }
      } catch {
        return { hooksPath, changed: false, skippedInvalidJson: true };
      }
    }

    const sessionCmd = buildHookShellCommand({
      subEvent: 'session-start',
      harness: 'antigravity',
      dataDir,
      dbPath,
      env,
      platform,
    });
    const preInvCmd = buildHookShellCommand({
      subEvent: 'pre-invocation',
      harness: 'antigravity',
      dataDir,
      dbPath,
      env,
      platform,
    });
    const preCompactCmd = buildHookShellCommand({
      subEvent: 'pre-compact',
      harness: 'antigravity',
      dataDir,
      dbPath,
      env,
      platform,
    });

    const nextObj = {
      ...currentObj,
      'slipdex-radar': {
        SessionStart: [{ type: 'command', command: sessionCmd, timeout: 5 }],
        PreInvocation: [{ type: 'command', command: preInvCmd, timeout: 5 }],
        PreCompact: [{ type: 'command', command: preCompactCmd, timeout: 5 }],
      },
    };
    const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
    const changed = rawExisting !== nextText;
    if (!dryRun && changed) {
      atomicWriteTextIfChanged(hooksPath, nextText, 0o600);
    }
    return { hooksPath, changed };
  }

  if (client === 'claude-code') {
    const settingsPath = path.join(home, '.claude', 'settings.json');
    let currentObj = {};
    let rawExisting = null;
    if (fs.existsSync(settingsPath)) {
      rawExisting = fs.readFileSync(settingsPath, 'utf8');
      try {
        const parsed = JSON.parse(rawExisting);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          currentObj = parsed;
        }
      } catch {
        return { hooksPath: settingsPath, changed: false, skippedInvalidJson: true };
      }
    }

    const sessionCmd = buildHookShellCommand({
      subEvent: 'session-start',
      harness: 'claude-code',
      dataDir,
      dbPath,
      env,
      platform,
    });
    const promptSubmitCmd = buildHookShellCommand({
      subEvent: 'user-prompt-submit',
      harness: 'claude-code',
      dataDir,
      dbPath,
      env,
      platform,
    });
    const preCompactCmd = buildHookShellCommand({
      subEvent: 'pre-compact',
      harness: 'claude-code',
      dataDir,
      dbPath,
      env,
      platform,
    });

    const prevHooks = currentObj.hooks && typeof currentObj.hooks === 'object' && !Array.isArray(currentObj.hooks)
      ? currentObj.hooks
      : {};
    const prevSessionStart = Array.isArray(prevHooks.SessionStart) ? prevHooks.SessionStart : [];
    const filteredSessionStart = prevSessionStart.filter((group) => {
      const inner = Array.isArray(group?.hooks) ? group.hooks : [];
      return !inner.some((h) => typeof h?.command === 'string' && h.command.includes('hook session-start --harness claude-code'));
    });

    const prevUserPromptSubmit = Array.isArray(prevHooks.UserPromptSubmit) ? prevHooks.UserPromptSubmit : [];
    const filteredUserPromptSubmit = prevUserPromptSubmit.filter((group) => {
      const inner = Array.isArray(group?.hooks) ? group.hooks : [];
      return !inner.some(
        (h) =>
          typeof h?.command === 'string' &&
          (h.command.includes('hook user-prompt-submit --harness claude-code') ||
            h.command.includes('hook pre-invocation --harness claude-code'))
      );
    });

    const prevPreCompact = Array.isArray(prevHooks.PreCompact) ? prevHooks.PreCompact : [];
    const filteredPreCompact = prevPreCompact.filter((group) => {
      const inner = Array.isArray(group?.hooks) ? group.hooks : [];
      return !inner.some((h) => typeof h?.command === 'string' && h.command.includes('hook pre-compact --harness claude-code'));
    });

    const nextSessionStart = [
      ...filteredSessionStart,
      {
        hooks: [{ type: 'command', command: sessionCmd, timeout: 5 }],
      },
    ];
    const nextUserPromptSubmit = [
      ...filteredUserPromptSubmit,
      {
        hooks: [{ type: 'command', command: promptSubmitCmd, timeout: 5 }],
      },
    ];
    const nextPreCompact = [
      ...filteredPreCompact,
      {
        hooks: [{ type: 'command', command: preCompactCmd, timeout: 5 }],
      },
    ];

    const nextObj = {
      ...currentObj,
      hooks: {
        ...prevHooks,
        SessionStart: nextSessionStart,
        UserPromptSubmit: nextUserPromptSubmit,
        PreCompact: nextPreCompact,
      },
    };
    const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
    const changed = rawExisting !== nextText;
    if (!dryRun && changed) {
      atomicWriteTextIfChanged(settingsPath, nextText, 0o600);
    }
    return { hooksPath: settingsPath, changed };
  }

  return null;
}

/**
 * Auto-detect installed agent harnesses under `home`.
 */
export function detectInstalledClients({ homeDir, env = process.env, platform = process.platform } = {}) {
  const isolated = Boolean(homeDir);
  const home = isolated ? path.resolve(homeDir) : os.homedir();
  const configHome = isolated ? path.join(home, '.config') : (env.XDG_CONFIG_HOME || path.join(home, '.config'));
  const dataHome = isolated ? path.join(home, '.local', 'share') : (env.XDG_DATA_HOME || path.join(home, '.local', 'share'));
  const codexRoot = isolated ? path.join(home, '.codex') : (env.CODEX_HOME || path.join(home, '.codex'));
  const claudeDesktopDir = path.dirname(resolveMcpClientConfigPath('claude-desktop', { homeDir: isolated ? home : undefined, env, platform }));

  const detected = [];
  if (fs.existsSync(path.join(home, '.gemini'))) detected.push('antigravity');
  if (fs.existsSync(codexRoot)) detected.push('codex');
  if (fs.existsSync(path.join(home, '.claude')) || fs.existsSync(path.join(home, '.claude.json'))) {
    detected.push('claude-code');
  }
  if (fs.existsSync(claudeDesktopDir)) detected.push('claude-desktop');
  if (fs.existsSync(path.join(home, '.cursor'))) detected.push('cursor');
  if (fs.existsSync(path.join(configHome, 'opencode')) || fs.existsSync(path.join(dataHome, 'opencode'))) {
    detected.push('opencode');
  }
  return detected;
}

function parseRequestedClients(rawClients, detectionOpts) {
  const detected = detectInstalledClients(detectionOpts);
  if (!rawClients) {
    return {
      detectedClients: detected,
      selectedClients: detected.length > 0 ? detected : ['antigravity', 'codex', 'claude-code', 'cursor', 'opencode'],
    };
  }
  const raw = Array.isArray(rawClients) ? rawClients.join(',') : String(rawClients);
  const parts = raw
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (parts.includes('all')) {
    return { detectedClients: detected, selectedClients: [...ONBOARD_CLIENTS] };
  }

  const normalized = [];
  for (const p of parts) {
    const mapped = p === 'claude' ? 'claude-code' : p;
    if (!ONBOARD_CLIENTS.includes(mapped)) {
      throw new SlipdexError(
        'INVALID_MCP_CLIENT',
        `Unsupported client "${p}" in --clients (expected all or ${ONBOARD_CLIENTS.join(',')})`,
        { status: 422, exitCode: 2 }
      );
    }
    if (!normalized.includes(mapped)) normalized.push(mapped);
  }
  return { detectedClients: detected, selectedClients: normalized };
}

/**
 * Idempotently inject or update the Slipdex protocol block inside `<workspaceDir>/AGENTS.md` (`SEC-005`).
 */
export function injectWorkspaceAgentsProtocol(workspaceDir, { memoryLanguage = 'en', dryRun = false } = {}) {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim() || /^[\\/]{2}/.test(workspaceDir.trim())) {
    throw new SlipdexError('INVALID_WORKSPACE', 'Workspace path must be a local directory.', { status: 422, exitCode: 2 });
  }
  const resolvedCandidate = path.resolve(workspaceDir);
  if (!fs.existsSync(resolvedCandidate) || !fs.statSync(resolvedCandidate).isDirectory()) {
    throw new SlipdexError('INVALID_WORKSPACE', `Workspace directory does not exist: ${resolvedCandidate}`, {
      status: 422,
      exitCode: 2,
    });
  }
  const realWorkspace = fs.realpathSync(resolvedCandidate);
  if (/^[\\/]{2}/.test(realWorkspace)) {
    throw new SlipdexError('INVALID_WORKSPACE', 'Network UNC workspaces are forbidden.', { status: 422, exitCode: 2 });
  }

  const agentsPath = path.join(realWorkspace, 'AGENTS.md');
  if (fs.existsSync(agentsPath)) {
    const st = fs.lstatSync(agentsPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new SlipdexError('INVALID_WORKSPACE', 'Refusing to modify symlinked or non-regular AGENTS.md.', {
        status: 422,
        exitCode: 2,
      });
    }
    const realAgents = fs.realpathSync(agentsPath);
    if (!realAgents.startsWith(realWorkspace.endsWith(path.sep) ? realWorkspace : realWorkspace + path.sep)) {
      throw new SlipdexError('INVALID_WORKSPACE', 'AGENTS.md escaped workspace confinement.', {
        status: 422,
        exitCode: 2,
      });
    }
  }

  const res = upsertFencedProtocolInMarkdownFile(agentsPath, {
    defaultHeading: '# Workspace Agent Instructions',
    maxBytes: 0,
    memoryLanguage,
    dryRun,
  });

  return {
    workspaceDir: realWorkspace,
    agentsPath,
    changed: res.changed,
    skippedMalformedFence: res.skippedMalformedFence,
    dryRun: Boolean(dryRun),
  };
}

/**
 * One-command multi-agent onboarding (`slipdex init`).
 */
export function runOnboardInit({
  clients,
  workspace,
  desktop = false,
  mcp = true,
  hooks = true,
  globalRules = true,
  memoryLanguage: requestedMemoryLanguage,
  idleTimeout = '30m',
  port,
  shortcutDir,
  platform = process.platform,
  homeOverride: explicitHomeOverride,
  dataDir: explicitDataDir,
  dbPath,
  dryRun = false,
  offTheRecord = false,
  sessionId,
  env = process.env,
} = {}) {
  const rawHomeOverride = explicitHomeOverride || env.SLIPDEX_HOME_OVERRIDE || '';
  const isolated = Boolean(rawHomeOverride);
  const safeHome = isolated ? ensureSafeDirectory(rawHomeOverride, '--home / SLIPDEX_HOME_OVERRIDE') : null;
  const preTargetHome = isolated
    ? (fs.existsSync(safeHome.resolved) ? fs.realpathSync(safeHome.resolved) : safeHome.resolved)
    : os.homedir();

  const preEffectiveDataDir = explicitDataDir
    || env.SLIPDEX_HOME
    || (isolated ? path.join(preTargetHome, '.slipdex') : undefined);
  const preDataPaths = resolveDataPaths({ dataDir: preEffectiveDataDir, dbPath, env });

  if (!dryRun) {
    const preLm = createLeaseManager({ dataDir: preDataPaths.dataRoot, dbPath, env });
    if (
      Boolean(offTheRecord) ||
      preLm.isOffTheRecord(undefined, { env, sessionId, offTheRecord: Boolean(offTheRecord) })
    ) {
      throw new SlipdexError(
        'OFF_THE_RECORD_ACTIVE',
        'Onboarding writes are blocked while off-the-record is active.',
        { status: 403, exitCode: 1 }
      );
    }
  }

  let targetHome = preTargetHome;
  if (isolated && !dryRun) {
    fs.mkdirSync(safeHome.resolved, { recursive: true, mode: 0o700 });
    targetHome = fs.realpathSync(safeHome.resolved);
  }

  const hasCustomStoreTarget = Boolean(explicitDataDir || dbPath || env.SLIPDEX_HOME || isolated);
  const effectiveDataDir = explicitDataDir
    || env.SLIPDEX_HOME
    || (isolated ? path.join(targetHome, '.slipdex') : undefined);
  const dataPaths = resolveDataPaths({ dataDir: effectiveDataDir, dbPath, env });
  const customStoreDataDir = hasCustomStoreTarget && !dbPath ? dataPaths.dataRoot : undefined;
  const customStoreDbPath = dbPath ? path.resolve(dbPath) : undefined;

  const configState = requestedMemoryLanguage !== undefined
    ? writeSlipdexConfig(
        { memoryLanguage: requestedMemoryLanguage },
        { dataDir: dataPaths.dataRoot, dbPath, env, dryRun }
      )
    : readSlipdexConfig({ dataDir: dataPaths.dataRoot, dbPath, env });
  const memoryLanguage = configState.memoryLanguage;

  const { detectedClients, selectedClients } = parseRequestedClients(clients, {
    homeDir: isolated ? targetHome : undefined,
    env,
    platform,
  });

  const clientReports = [];
  for (const client of selectedClients) {
    let mcpReport = { configPath: null, changed: false, backupPath: null, skipped: true };
    if (mcp) {
      mcpReport = setupMcpClient({
        client,
        dryRun,
        homeDir: isolated ? targetHome : undefined,
        dataDir: customStoreDataDir,
        dbPath: customStoreDbPath,
        env,
        platform,
      });
    }

    const skillSpec = resolveCompanionSkillSpec(client, {
      home: targetHome,
      isolated,
      env,
      memoryLanguage,
    });
    let skillPath = null;
    let skillChanged = false;
    let skillSkippedSymlink = false;
    let skillSkippedMalformedFence = false;
    if (skillSpec) {
      skillPath = skillSpec.path;
      if (isSymlinkOrJunctionInSkillPath(skillPath, targetHome)) {
        skillChanged = false;
        skillSkippedSymlink = true;
      } else if (client === 'cursor') {
        const existingCursor = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, 'utf8') : null;
        const cursorFence = existingCursor !== null
          ? locateManagedFence(existingCursor, PROTOCOL_START_MARKER, PROTOCOL_END_MARKER)
          : { state: 'absent' };
        const hasDuplicateLegacyAbove =
          cursorFence.state === 'ok' &&
          cursorFence.start > 0 &&
          /##\s+Slipdex\s+Dynamic\s+Memory\s+Protocol/i.test(existingCursor.slice(0, cursorFence.start));
        if (cursorFence.state === 'malformed') {
          // Never rewrite a rule file with ambiguous delimiters: it may hold user-authored rules.
          skillSkippedMalformedFence = true;
        } else if (cursorFence.state === 'ok' && !hasDuplicateLegacyAbove) {
          const cursorRes = upsertFencedProtocolInMarkdownFile(skillPath, {
            defaultHeading: CURSOR_RULE_FRONTMATTER,
            maxBytes: 0,
            memoryLanguage,
            dryRun,
          });
          skillChanged = Boolean(cursorRes.changed);
        } else {
          const writeRes = writeSkillFilePreservingSymlinks(skillPath, skillSpec.content, {
            stopAtRoot: targetHome,
            mode: 0o644,
            dryRun,
          });
          skillChanged = Boolean(writeRes.written);
          skillSkippedSymlink = Boolean(writeRes.skippedSymlink);
        }
      } else {
        const writeRes = writeSkillFilePreservingSymlinks(skillPath, skillSpec.content, {
          stopAtRoot: targetHome,
          mode: 0o644,
          dryRun,
        });
        skillChanged = Boolean(writeRes.written);
        skillSkippedSymlink = Boolean(writeRes.skippedSymlink);
      }
    }

    let globalRulePath = null;
    let globalRuleChanged = false;
    let globalRuleSkippedMalformedFence = false;
    if (globalRules) {
      const candidateGlobalRule = resolveGlobalRulePath(client, {
        home: targetHome,
        isolated,
        env,
      });
      if (candidateGlobalRule) {
        const useCompactHookSummary =
          Boolean(hooks) && (client === 'antigravity' || client === 'claude-code');
        const ruleRes = upsertFencedProtocolInMarkdownFile(candidateGlobalRule, {
          defaultHeading: '# Global Agent Instructions',
          maxBytes: client === 'antigravity' ? 23_500 : 0,
          memoryLanguage,
          compact: useCompactHookSummary,
          dryRun,
        });
        globalRulePath = ruleRes.path;
        globalRuleChanged = Boolean(ruleRes.changed);
        globalRuleSkippedMalformedFence = Boolean(ruleRes.skippedMalformedFence);
      }
    }

    let hookReport = null;
    if (hooks) {
      hookReport = installClientLifecycleHooks(client, {
        home: targetHome,
        dataDir: customStoreDataDir,
        dbPath: customStoreDbPath,
        env,
        platform,
        dryRun,
      });
    }

    clientReports.push({
      client,
      mcpConfigPath: mcpReport.configPath,
      mcpChanged: Boolean(mcpReport.changed),
      mcpSkipped: Boolean(!mcp),
      backupPath: mcpReport.backupPath,
      skillPath,
      skillChanged,
      skillSkippedSymlink,
      skillSkippedMalformedFence,
      globalRulePath,
      globalRuleChanged,
      globalRuleSkippedMalformedFence,
      hooksPath: hookReport?.hooksPath ?? null,
      hooksChanged: Boolean(hookReport?.changed),
    });
  }

  let agentsSkillReport = null;
  const dotAgentsDir = path.join(targetHome, '.agents');
  const dotAgentsSkillsDir = path.join(dotAgentsDir, 'skills');
  let hasDotAgents = false;
  try {
    fs.lstatSync(dotAgentsDir);
    hasDotAgents = true;
  } catch {
    try {
      fs.lstatSync(dotAgentsSkillsDir);
      hasDotAgents = true;
    } catch {
      // intentional: ~/.agents directory is optional
      hasDotAgents = false;
    }
  }
  if (hasDotAgents) {
    const sharedSkillPath = path.join(dotAgentsSkillsDir, 'slipdex', 'SKILL.md');
    const sharedSkillRes = writeSkillFilePreservingSymlinks(
      sharedSkillPath,
      renderSlipdexSkillMarkdown({ memoryLanguage }),
      { stopAtRoot: targetHome, mode: 0o644, dryRun }
    );
    agentsSkillReport = {
      path: sharedSkillPath,
      changed: Boolean(sharedSkillRes.written),
      skippedSymlink: Boolean(sharedSkillRes.skippedSymlink),
    };
  }

  let workspaceReport = null;
  if (workspace) {
    workspaceReport = injectWorkspaceAgentsProtocol(workspace, { memoryLanguage, dryRun });
  }

  let legacyMigration = null;
  const candidateLegacyDb = path.join(targetHome, '.gemini', 'config', 'vault', 'brain.db');
  const candidateLegacyHandoffs = path.join(targetHome, '.gemini', 'config', 'vault', 'handoffs');
  if (!dbPath && fs.existsSync(candidateLegacyDb)) {
    try {
      const mig = migrateLegacyBrainDb({
        sourceDbPath: candidateLegacyDb,
        sourceHandoffsDir: fs.existsSync(candidateLegacyHandoffs) ? candidateLegacyHandoffs : undefined,
        dataDir: dataPaths.dataRoot,
        dryRun,
        mergeExisting: true,
        env,
      });
      legacyMigration = {
        reconciled: Boolean(mig.reconciled),
        total: mig.migratedCounts?.total ?? 0,
        handoffsMigrated: mig.handoffsMigrated ?? 0,
      };
    } catch {
      legacyMigration = { reconciled: false, skipped: true };
    }
  }

  let vaultInitialized = false;
  let doctorOk = true;
  let activeRadar = null;
  let packsSynced = 0;
  if (!dryRun) {
    const storeOpts = { dataDir: dataPaths.dataRoot, dbPath, env };
    const leaseManager = createLeaseManager(storeOpts);
    const profileStore = createProfileStore({ ...storeOpts, leaseManager });
    const sealedStore = createSealedStore({ ...storeOpts, leaseManager });
    const store = createSlipdexStore({
      ...storeOpts,
      leaseManager,
      profileStore,
      sealedStore,
    });
    try {
      store.ensureVault('engineering', { mode: 'read-write', encryptionTier: 'open' });
      vaultInitialized = true;
      const doc = store.doctor();
      doctorOk = doc.ok !== false;

      const packReport = syncMemoryPacks({
        store,
        dataDir: dataPaths.dataRoot,
        env,
        dryRun: false,
      });
      packsSynced = Array.isArray(packReport.packs) ? packReport.packs.length : 0;

      const hooklessClients = selectedClients.filter(
        (c) => c === 'cursor' || c === 'codex' || c === 'opencode'
      );
      if (hooklessClients.length > 0) {
        updateHooklessClientPackIndexes({
          packs: packReport.packs,
          dataDir: dataPaths.dataRoot,
          env,
          homeOverride: isolated ? targetHome : undefined,
          clients: hooklessClients,
          dryRun: false,
        });
      }

      const radar = buildMemoryRadar({
        store,
        profileStore,
        cwd: workspace || process.cwd(),
        memoryLanguage,
        ctx: { actor: 'agent', harness: 'cli' },
      });
      activeRadar = radar.markdown;
    } finally {
      store.close();
      profileStore.close();
      sealedStore.close();
    }
  }

  let desktopReport = null;
  if (desktop) {
    desktopReport = installDesktopLauncher({
      dataDir: dataPaths.dataRoot,
      dbPath,
      shortcutDir,
      platform,
      idleTimeout,
      port,
      homeOverride: isolated ? targetHome : undefined,
      dryRun,
      env,
    });
  }

  return {
    ok: doctorOk,
    dryRun: Boolean(dryRun),
    memoryLanguage,
    mcpEnabled: Boolean(mcp),
    hooksEnabled: Boolean(hooks),
    globalRulesEnabled: Boolean(globalRules),
    homeDir: targetHome,
    dataDir: dataPaths.dataRoot,
    vaultInitialized,
    doctorOk,
    packsSynced,
    activeRadar,
    legacyMigration,
    detectedClients,
    configuredClients: selectedClients,
    clients: clientReports,
    agentsSkill: agentsSkillReport,
    workspace: workspaceReport,
    desktop: desktopReport,
  };
}
