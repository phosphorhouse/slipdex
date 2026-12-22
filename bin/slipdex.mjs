#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

// 1. Runtime preflight BEFORE importing modules that load node:sqlite (`REQ-005` / packaging law)
if (!globalThis.Bun) {
  const verParts = String(process.versions.node || '0.0.0').split('.').map((n) => Number(n));
  const major = verParts[0] || 0;
  const minor = verParts[1] || 0;
  if (major < 22 || (major === 22 && minor < 13)) {
    process.stderr.write(
      [
        `[slipdex] Unsupported Node.js runtime v${process.versions.node} (requires Node >= 22.13.0 LTS or Bun >= 1.1).`,
        '  Slipdex uses unflagged built-in SQLite (node:sqlite / bun:sqlite) with 0 native C++ dependencies.',
        '  Fix options:',
        '    1. Upgrade Node.js to v22.13+ LTS or v24 LTS (https://nodejs.org)',
        '    2. Run with Bun: bunx slipdex <command>',
        '    3. Use the standalone precompiled slipdex binary for your OS.',
      ].join('\n') + '\n'
    );
    process.exit(2);
  }

  // Filter noisy ExperimentalWarning for built-in SQLite on Node 22.x-24.x
  const existingListeners = process.listeners('warning');
  process.removeAllListeners('warning');
  process.on('warning', (warning) => {
    if (warning && warning.name === 'ExperimentalWarning' && /SQLite/i.test(String(warning.message || ''))) {
      return;
    }
    for (const listener of existingListeners) {
      listener.call(process, warning);
    }
  });
}

const FORBIDDEN_PW_SET = new Set([
  'password',
  'passphrase',
  'vault-password',
  'secret-key',
  'master-password',
]);

const GLOBAL_FLAGS = new Set([
  'data-dir',
  'home',
  'db',
  'json',
  'off-the-record',
  'actor',
  'human',
  'session-id',
  'harness',
  'turn',
  'quiet',
  'help',
  'version',
  'mcp',
]);

const BOOLEAN_FLAGS = new Set([
  'json',
  'off-the-record',
  'human',
  'quiet',
  'help',
  'version',
  'mcp',
  'stdin',
  'pinned',
  'unpinned',
  'human-verified',
  'mutable',
  'allow-secret',
  'include-superseded',
  'no-touch',
  'include-sealed',
  'share',
  'confirm-share',
  'dry-run',
  'include-shared-profile',
  'no-open',
  'demo',
  'strict',
  'prompt',
  'confirm-reset',
  'no-backup',
  'spawn-antigravity',
  'all',
  'singleton',
  'stdio-control',
  'desktop',
  'no-desktop',
  'no-mcp',
  'no-hooks',
  'no-global-rules',
  'merge',
  'compact',
  'tentative',
  'no-tentative',
]);

const REPEATABLE_FLAGS = new Set([
  'tag',
  'tags',
  'file',
  'files',
  'done',
  'next',
  'session-dir',
]);

const COMMAND_ALLOWED_FLAGS = {
  mcp: ['session-dir'],
  remember: [
    'title', 'text', 'kind', 'domain', 'project', 'vault', 'fix', 'rationale',
    'alternatives', 'tags', 'tag', 'files', 'file', 'confidence', 'pinned',
    'unpinned', 'human-verified', 'mutable', 'allow-secret', 'stdin', 'input-json',
    'tentative', 'no-tentative', 'ttl',
  ],
  gotcha: [
    'title', 'text', 'domain', 'project', 'vault', 'fix', 'rationale',
    'alternatives', 'tags', 'tag', 'files', 'file', 'confidence', 'pinned',
    'unpinned', 'human-verified', 'mutable', 'allow-secret', 'stdin', 'input-json',
    'tentative', 'no-tentative', 'ttl',
  ],
  decision: [
    'title', 'text', 'domain', 'project', 'vault', 'fix', 'rationale',
    'alternatives', 'tags', 'tag', 'files', 'file', 'confidence', 'pinned',
    'unpinned', 'human-verified', 'mutable', 'allow-secret', 'stdin', 'input-json',
    'tentative', 'no-tentative', 'ttl',
  ],
  prefer: [
    'title', 'text', 'domain', 'project', 'vault', 'fix', 'rationale',
    'alternatives', 'tags', 'tag', 'files', 'file', 'confidence', 'pinned',
    'unpinned', 'human-verified', 'mutable', 'allow-secret', 'stdin', 'input-json',
    'tentative', 'no-tentative', 'ttl',
  ],
  edit: [
    'vault', 'if-rev', 'title', 'text', 'kind', 'domain', 'fix', 'rationale',
    'alternatives', 'tags', 'tag', 'files', 'file', 'confidence', 'pinned',
    'unpinned', 'human-verified', 'stdin', 'input-json', 'tentative', 'no-tentative', 'ttl',
  ],
  undo: ['vault', 'to-rev', 'if-rev'],
  forget: ['vault', 'if-rev'],
  archive: ['vault', 'if-rev'],
  supersede: [
    'vault', 'if-rev', 'title', 'text', 'kind', 'domain', 'fix', 'rationale',
    'alternatives', 'tags', 'tag', 'files', 'file', 'confidence', 'pinned',
    'allow-secret', 'stdin', 'input-json', 'tentative', 'no-tentative', 'ttl',
  ],
  link: ['vault', 'kind', 'edge-kind', 'label', 'valid-from', 'valid-until'],
  recall: ['vault', 'project', 'kind', 'domain', 'tags', 'tag', 'limit', 'include-superseded', 'no-touch'],
  'context-pack': ['vault', 'project', 'domain', 'files', 'file', 'budget', 'include-superseded', 'dedupe-rules'],
  list: ['vault', 'status', 'kind', 'domain', 'tag', 'limit', 'cursor'],
  slips: ['vault', 'status', 'kind', 'domain', 'tag', 'limit', 'cursor'],
  show: ['vault'],
  get: ['vault'],
  proposals: ['vault', 'status'],
  vault: ['include-sealed', 'mode', 'tier', 'encryption-tier'],
  profile: ['stdin', 'input-json', 'share', 'confirm-share', 'outcome'],
  sealed: ['stdin', 'receipt'],
  unlock: ['scope', 'ttl', 'tags', 'tag'],
  'request-access': ['reason', 'ttl'],
  lock: ['all'],
  lease: ['scope', 'ttl', 'tags', 'tag'],
  session: ['ttl', 'all'],
  sessions: [
    'harness', 'limit', 'session-dir', 'turn-index', 'vault', 'kind', 'domain',
    'title', 'text', 'fix', 'rationale', 'tags', 'tag', 'since', 'project',
    'dry-run', 'agent-pack', 'apply-pack', 'stdin',
  ],
  harvest: [
    'since', 'limit', 'harness', 'project', 'vault', 'session-dir',
    'dry-run', 'agent-pack', 'apply-pack', 'stdin',
  ],
  fork: ['at-turn', 'up-to-turn', 'goal', 'vault', 'budget', 'out', 'spawn-antigravity', 'session-dir'],
  import: ['from', 'format', 'vault', 'dry-run', 'allow-secret'],
  interop: [],
  export: ['out', 'format', 'vault', 'project', 'include-shared-profile', 'dry-run'],
  'export-md': ['vault', 'project', 'dry-run'],
  'export-static': [],
  ui: ['port', 'no-open', 'demo', 'session-dir', 'write-session-token', 'singleton', 'idle-timeout', 'stdio-control'],
  studio: ['port', 'no-open', 'demo', 'session-dir', 'write-session-token', 'singleton', 'idle-timeout', 'stdio-control'],
  desktop: ['idle-timeout', 'port', 'shortcut-dir', 'platform', 'no-open', 'dry-run'],
  init: [
    'clients', 'client', 'workspace', 'desktop', 'no-desktop', 'no-mcp', 'no-hooks',
    'no-global-rules', 'memory-lang', 'idle-timeout', 'port', 'shortcut-dir', 'platform', 'dry-run',
  ],
  config: ['memory-lang', 'ui-lang', 'pack-auto-sync', 'dry-run'],
  packs: ['dry-run', 'limit'],
  taxonomy: ['vault', 'project', 'limit'],
  radar: ['cwd', 'project', 'compact'],
  hook: ['harness', 'project'],
  compact: ['vault', 'domain', 'min-cluster', 'max-age-days', 'dry-run'],
  'sync-board': ['team', 'board', 'project', 'dry-run'],
  audit: ['vault', 'workspace-root', 'strict', 'fix', 'prompt', 'dry-run'],
  'audit-stale': ['vault', 'project', 'domain'],
  clean: ['scope', 'vault', 'confirm-reset', 'no-backup', 'dry-run'],
  handoff: ['project', 'goal', 'summary', 'done', 'next', 'blockers', 'files', 'file', 'branch', 'out', 'stdin', 'input-json'],
  stats: ['vault'],
  doctor: [],
  'migrate-v1': ['source', 'handoffs-dir', 'dry-run', 'merge'],
  setup: ['client', 'dry-run', 'config'],
  help: [],
};

const TYPO_HINTS = {
  state: 'done',
  immutable: 'human-verified',
  'force-human': 'human',
  tags_list: 'tags',
  pass: 'unlock',
  target: 'out',
  adapter: 'format',
  'turn-id': 'at-turn',
};

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => {
    const row = new Array(n + 1).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[m][n];
}

function suggestClosestFlag(unknownFlag, allowedFlags) {
  if (TYPO_HINTS[unknownFlag] && allowedFlags.has(TYPO_HINTS[unknownFlag])) {
    return TYPO_HINTS[unknownFlag];
  }
  let best = null;
  let bestDist = Infinity;
  for (const cand of allowedFlags) {
    const dist = levenshtein(unknownFlag, cand);
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return bestDist <= 4 ? best : null;
}

function parseDurationMs(raw, fallbackMs = 1_800_000) {
  if (raw === undefined || raw === null || raw === '') return fallbackMs;
  const s = String(raw).trim().toLowerCase();
  if (/^\d+$/.test(s)) return Number(s);
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|min|h|hr|d)$/);
  if (!m) {
    throw new Error(`Invalid duration "${raw}" (examples: 15m, 30m, 1h, 1800000)`);
  }
  const n = Number(m[1]);
  const unit = m[2];
  if (unit === 'ms') return Math.round(n);
  if (unit === 's') return Math.round(n * 1000);
  if (unit === 'm' || unit === 'min') return Math.round(n * 60_000);
  if (unit === 'h' || unit === 'hr') return Math.round(n * 3_600_000);
  return Math.round(n * 86_400_000);
}

async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isBooleanFlag(name, command) {
  return BOOLEAN_FLAGS.has(name) || (command === 'audit' && name === 'fix');
}

function parseArgv(rawArgs) {
  // Step 1: Hard Password Flag Ban (`REQ-002`) BEFORE anything else
  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = String(rawArgs[i]);
    if (!token.startsWith('--') || token === '--') continue;
    const eqIdx = token.indexOf('=');
    const flagName = (eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2)).toLowerCase();
    if (FORBIDDEN_PW_SET.has(flagName)) {
      const err = new Error(
        `Flag "--${flagName}" is strictly forbidden on CLI argv to prevent shell-history and process-table leaks. Use interactive "slipdex unlock" / "slipdex sealed read" or "slipdex ui" on 127.0.0.1 instead.`
      );
      err.exitCode = 2;
      err.code = 'FORBIDDEN_PASSWORD_FLAG';
      throw err;
    }
  }

  const flags = Object.create(null);
  const positionals = [];
  let passthrough = false;

  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = String(rawArgs[i]);
    if (passthrough) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      passthrough = true;
      continue;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token === '-v') {
      flags.version = true;
      continue;
    }
    if (token === '-q') {
      flags.quiet = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      let name;
      let val;
      if (eqIdx >= 0) {
        name = token.slice(2, eqIdx);
        val = token.slice(eqIdx + 1);
      } else {
        name = token.slice(2);
        if (isBooleanFlag(name, positionals[0])) {
          val = true;
        } else if (i + 1 < rawArgs.length && !String(rawArgs[i + 1]).startsWith('-')) {
          i += 1;
          val = String(rawArgs[i]);
        } else {
          val = true;
        }
      }

      if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
        const err = new Error(`Forbidden flag name "--${name}".`);
        err.exitCode = 2;
        err.code = 'PROTO_POLLUTION_BLOCKED';
        throw err;
      }

      if (REPEATABLE_FLAGS.has(name)) {
        if (!Array.isArray(flags[name])) flags[name] = [];
        flags[name].push(val);
      } else {
        flags[name] = val;
      }
      continue;
    }
    if (token.startsWith('-') && token.length > 1 && !/^-\d/.test(token)) {
      const err = new Error(`Unknown short option "${token}". Use long --flags or --help.`);
      err.exitCode = 2;
      err.code = 'UNKNOWN_FLAG';
      throw err;
    }
    positionals.push(token);
  }

  const command = flags.mcp ? 'mcp' : (positionals[0] || (flags.help ? 'help' : ''));
  const cmdArgs = flags.mcp ? positionals : positionals.slice(1);

  if (command && !Object.prototype.hasOwnProperty.call(COMMAND_ALLOWED_FLAGS, command)) {
    const knownCmds = new Set(Object.keys(COMMAND_ALLOWED_FLAGS));
    const suggestion = suggestClosestFlag(command, knownCmds);
    const hint = suggestion ? ` Did you mean "${suggestion}"?` : '';
    const err = new Error(`Unknown slipdex command "${command}".${hint}`);
    err.exitCode = 2;
    err.code = 'UNKNOWN_COMMAND';
    throw err;
  }

  const allowedSet = new Set([
    ...GLOBAL_FLAGS,
    ...(COMMAND_ALLOWED_FLAGS[command || 'help'] || []),
  ]);

  for (const usedFlag of Object.keys(flags)) {
    if (usedFlag === '__proto__' || usedFlag === 'constructor' || usedFlag === 'prototype') {
      continue;
    }
    if (!allowedSet.has(usedFlag)) {
      const suggestion = suggestClosestFlag(usedFlag, allowedSet);
      const hint = suggestion ? ` Did you mean --${suggestion}?` : '';
      const err = new Error(`Unknown flag "--${usedFlag}"${command ? ` for "${command}"` : ''}.${hint}`);
      err.exitCode = 2;
      err.code = 'UNKNOWN_FLAG';
      throw err;
    }
    if (!isBooleanFlag(usedFlag, command) && flags[usedFlag] === true) {
      const err = new Error(`Flag "--${usedFlag}" requires a value.`);
      err.exitCode = 2;
      err.code = 'MISSING_FLAG_VALUE';
      throw err;
    }
  }

  return { command, cmdArgs, flags };
}

function parseJsonStrict(raw, label) {
  try {
    return JSON.parse(String(raw ?? ''));
  } catch {
    const err = new Error(`Malformed JSON in ${label}`);
    err.exitCode = 2;
    err.code = 'INVALID_JSON';
    throw err;
  }
}

function parseOptionalJson(raw) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

function parseProfileValue(field, rawValue) {
  if (rawValue !== null && typeof rawValue === 'object') return rawValue;
  const trimmed = String(rawValue ?? '').trim();
  if (field === 'languages') {
    if (trimmed.startsWith('[')) return parseJsonStrict(trimmed, 'languages');
    return trimmed.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  }
  if (field === 'age') {
    if (trimmed.startsWith('{')) return parseJsonStrict(trimmed, 'age');
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 0) {
      throw new Error('age must be a non-negative integer or {"value": <int>, "asOf": "YYYY-MM-DD"}');
    }
    return { value: n, asOf: new Date().toISOString().slice(0, 10) };
  }
  if (field === 'handles' || field === 'hardware') {
    return parseJsonStrict(trimmed, field);
  }
  return trimmed;
}

function printHelp(VERSION) {
  const lines = [
    `slipdex v${VERSION} - Local-first multi-vault agent memory, revision lineage & visual studio`,
    '',
    'USAGE:',
    '  slipdex <command> [arguments] [flags]',
    '',
    'CORE CAPTURE & LINEAGE:',
    '  remember [text]           Store a slip (--kind, --domain, --vault, --project, --tags, --stdin)',
    '  gotcha [text]             Store a bug/gotcha slip (--fix, --domain, --tags)',
    '  decision [text]           Store an architectural decision (--rationale, --alternatives)',
    '  prefer [text]             Store a preference slip (--domain, --pinned)',
    '  edit <id>                 CAS-checked edit (--if-rev <n>, --title, --text, --vault)',
    '  undo <id>                 Restore revision R as head N+1 (--to-rev <r> --if-rev <n>)',
    '  forget <id>               Reversibly archive slip (--vault, --if-rev)',
    '  supersede <id> [newText]  Supersede slip with new head & lineage edge',
    '  link <fromId> <toId>      Create directed edge (--kind supersedes|relates_to|contradicts|...)',
    '',
    'RETRIEVAL, RADAR, PACKS, TAXONOMY & PROPOSALS:',
    '  radar                     Compile <=380-token Ambient Session Radar (time, identity, pulse, packs)',
    '  packs <sync|list>         Sync or inspect compiled read_file memory packs (--dry-run, --limit)',
    '  taxonomy                  Inspect existing vaults, domains, projects, kinds, and top tags',
    '  recall <query>            Hybrid FTS5 BM25 + recency RRF search (--vault, --limit, --no-touch)',
    '  context-pack [query]      Compile token-budgeted briefing (--project, --budget, --files)',
    '  proposals <list|approve|reject> [proposalId] [--vault <name>]',
    '',
    'PRIVACY VAULTS, IDENTITY CARD, LEASES & SEALED JOURNAL:',
    '  vault <list|create|policy> [name] [--mode read-write|on-demand] [--tier open|gated|encrypted]',
    '  profile <show|enable|disable|set|share|candidates|decide> ...',
    '  sealed <init|append|read> [--stdin] [--receipt <id>]',
    '  lease <list|grant|revoke> | unlock <vault> | request-access <vault> | lock',
    '  session <start|stop|status> [--off-the-record]',
    '',
    'SESSIONS, HARVESTING, ONBOARDING, HOOKS, DESKTOP & STUDIO UI:',
    '  init                      Configure rules, hooks, MCP & Desktop icon (--no-mcp, --no-desktop, --memory-lang)',
    '  config                    View or update preferences (--memory-lang, --ui-lang en|tr, --pack-auto-sync true|false)',
    '  hook <session-start|pre-invocation|project-pulse> [--project <slug>] [--harness antigravity|claude-code]',
    '  harvest                   Idempotently harvest past chat sessions (--since, --agent-pack, --apply-pack)',
    '  desktop <install|uninstall|open|status> [--idle-timeout 30m] [--shortcut-dir <dir>]',
    '  sessions <list|show|distill|harvest> ...',
    '  fork <sessionRef> --at-turn <n> [--goal "..."] [--out fork.md]',
    '  import <path> --from <obsidian|opencode|antigravity|claude-memory|codex|cursor|mcp-memory|native-jsonl>',
    '  export [path] --format <adapter> | export-md <dir> | export-static <outDir>',
    '  ui | studio [--port 4377] [--singleton] [--idle-timeout 30m|0] [--demo] [--no-open] [--stdio-control]',
    '  audit [file|folder] [--strict|--fix|--prompt] | audit-stale | interop discover',
    '  compact [--vault <v>] [--domain <d>] [--min-cluster <n>] [--max-age-days <n>] [--dry-run] [--json]',
    '  sync-board --team <slug> [--board <path>] [--project <slug>] [--dry-run] [--json]',
    '                            Imports broadcasts from the team board under POOLMUX_HOME (defaults to your home directory).',
    '  clean [--scope cache|stale|vault|all] [--vault <name>] [--confirm-reset] [--no-backup] [--dry-run]',
    '  handoff <save|show|clear> | stats | doctor | migrate-v1 | setup | --mcp',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

/**
 * Print identity sync warnings from a committed profile change to stderr.
 * Returns exit code 1 when hookless client files could not be updated, so an
 * incomplete identity revocation is not reported as success.
 */
function reportIdentitySyncWarnings(result) {
  const warnings = result?.identitySyncWarnings ?? [];
  for (const warning of warnings) process.stderr.write(`[slipdex] warning: ${warning}
`);
  return warnings.length > 0 ? 1 : 0;
}

/** `--files a.ts,b.ts` names two files. Use `--file` for a name that contains a comma. */
function splitFileLists(lists) {
  return (lists || []).flatMap((list) => String(list).split(','));
}

function writeOut(data, asJson, humanFormatter) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  if (typeof humanFormatter === 'function') {
    process.stdout.write(`${humanFormatter(data)}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

export async function runSlipdexCli(rawArgs = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgv(rawArgs);
  } catch (err) {
    const code = err.exitCode || 2;
    process.stderr.write(`[slipdex] ${err.message}\n`);
    return code;
  }

  const { command, cmdArgs, flags } = parsed;
  const asJson = Boolean(flags.json);

  const contracts = await import('../src/contracts.mjs');
  const {
    DEFAULT_UI_PORT,
    SlipdexError,
    VERSION,
    detectProvenance,
    isAgentHarnessEnv,
    normalizeFiles,
    normalizeTags,
    normalizeVaultName,
    readSlipdexConfig,
    writeSlipdexConfig,
  } = contracts;

  function isInteractiveHumanTerminal() {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY && !isAgentHarnessEnv(process.env));
  }

  function assertInteractiveHumanCli(actionLabel) {
    if (!isInteractiveHumanTerminal()) {
      throw new SlipdexError(
        'HUMAN_TTY_REQUIRED',
        `Interactive human terminal required to ${actionLabel}. Agent subprocesses cannot claim human privileges; use "slipdex ui" or "slipdex request-access <vault>".`,
        { status: 403, exitCode: 1 }
      );
    }
  }

  function booleanFlag(name) {
    const value = flags[name];
    if (value === undefined || value === 'false') return false;
    if (value === true || value === 'true') return true;
    throw new SlipdexError('INVALID_FLAG_VALUE', `--${name} expects true or false.`, { status: 422, exitCode: 2 });
  }

  if (flags.version) {
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ name: 'slipdex', version: VERSION })}\n`);
    } else {
      process.stdout.write(`${VERSION}\n`);
    }
    return 0;
  }

  if (!command || command === 'help' || flags.help) {
    printHelp(VERSION);
    return 0;
  }

  // Lifecycle hook fast-path (fail-open `{}` on any error; bounded stdin read so unclosed Windows pipes never hang)
  if (command === 'hook') {
    const { runLifecycleHook } = await import('../src/radar.mjs');
    const subEvent = cmdArgs[0] || 'session-start';
    const stdinText = await new Promise((resolve) => {
      if (process.stdin.isTTY) {
        resolve('');
        return;
      }
      const chunks = [];
      let settled = false;
      const isCompleteJsonObject = (str) => {
        try {
          const v = JSON.parse(str);
          return Boolean(v && typeof v === 'object' && !Array.isArray(v));
        } catch {
          return false;
        }
      };
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        process.stdin.removeListener('data', onData);
        process.stdin.removeListener('end', onEnd);
        process.stdin.removeListener('error', onErr);
        if (typeof process.stdin.pause === 'function') {
          process.stdin.pause();
        }
        resolve(val);
      };
      const onData = (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const current = Buffer.concat(chunks).toString('utf8').trim();
        if (current.startsWith('{') && current.endsWith('}') && isCompleteJsonObject(current)) {
          done(current);
        }
      };
      const onEnd = () => done(Buffer.concat(chunks).toString('utf8'));
      const onErr = () => done('');
      const timer = setTimeout(() => {
        done(chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '');
      }, 120);
      timer.unref();
      process.stdin.on('data', onData);
      process.stdin.once('end', onEnd);
      process.stdin.once('error', onErr);
      process.stdin.resume();
    });
    const out = runLifecycleHook({
      event: subEvent,
      stdinText,
      harnessOverride: flags.harness ? String(flags.harness) : undefined,
      project: flags.project,
      offTheRecord: Boolean(flags['off-the-record']),
      dataDir: flags['data-dir'] || flags.home ? String(flags['data-dir'] || flags.home) : undefined,
      dbPath: flags.db ? String(flags.db) : undefined,
      env: process.env,
    });
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  }

  // Commands that do not need local SQLite store opened upfront
  if (command === 'init') {
    const { runOnboardInit } = await import('../src/onboard.mjs');
    try {
      const installDesktop = flags['no-desktop']
        ? false
        : (flags.desktop !== undefined ? Boolean(flags.desktop) : !Boolean(process.env.CI));
      const report = runOnboardInit({
        clients: flags.clients || flags.client,
        workspace: flags.workspace ? String(flags.workspace) : undefined,
        desktop: installDesktop,
        mcp: !flags['no-mcp'],
        hooks: !flags['no-hooks'],
        globalRules: !flags['no-global-rules'],
        memoryLanguage: flags['memory-lang'] !== undefined ? String(flags['memory-lang']) : undefined,
        idleTimeout: flags['idle-timeout'] !== undefined ? String(flags['idle-timeout']) : '30m',
        port: flags.port !== undefined ? Number(flags.port) : undefined,
        shortcutDir: flags['shortcut-dir'] ? String(flags['shortcut-dir']) : undefined,
        platform: flags.platform ? String(flags.platform) : process.platform,
        homeOverride: flags.home ? String(flags.home) : undefined,
        dataDir: flags['data-dir'] ? String(flags['data-dir']) : undefined,
        dbPath: flags.db ? String(flags.db) : undefined,
        dryRun: Boolean(flags['dry-run']),
        offTheRecord: Boolean(flags['off-the-record']),
        sessionId: flags['session-id'] ? String(flags['session-id']) : undefined,
        env: process.env,
      });
      writeOut(
        report,
        asJson,
        (r) => {
          const base = [
            `Initialized Slipdex for ${r.configuredClients.length} client(s): ${r.configuredClients.join(', ')}${r.mcpEnabled ? '' : ' (CLI + hooks mode, MCP off)'}${r.workspace ? ` + ${r.workspace.agentsPath}` : ''}${r.desktop ? ' + desktop launcher' : ''}${r.dryRun ? ' (dry-run)' : ''}`,
            ...(r.legacyMigration?.reconciled ? [`Reconciled legacy brain.db (${r.legacyMigration.total} memories, ${r.legacyMigration.handoffsMigrated} handoffs)`] : []),
            ...(r.desktop?.shortcutPaths?.length ? [`Desktop Studio shortcut: ${r.desktop.shortcutPaths.join(', ')}`] : []),
            ...[
              ...r.clients.filter((c) => c.skillSkippedMalformedFence).map((c) => c.skillPath),
              ...r.clients.filter((c) => c.globalRuleSkippedMalformedFence).map((c) => c.globalRulePath),
              ...(r.workspace?.skippedMalformedFence ? [r.workspace.agentsPath] : []),
            ].map((p) => `Skipped ${p}: unmatched slipdex:protocol markers. Fix or remove them, then rerun init.`),
          ].join('\n');
          return r.activeRadar ? `${base}\n\n[SLIPDEX ACTIVE IN CURRENT SESSION]\n${r.activeRadar}` : base;
        }
      );
      return report.ok === false ? 1 : 0;
    } catch (err) {
      if (asJson && err instanceof SlipdexError) {
        process.stderr.write(`${JSON.stringify(err.toProblemDetails('cli://slipdex'))}\n`);
      } else {
        process.stderr.write(`[slipdex] ${err.message}\n`);
      }
      return err.exitCode || 1;
    }
  }

  if (command === 'config') {
    const cfgDataDir = flags['data-dir'] || flags.home ? String(flags['data-dir'] || flags.home) : undefined;
    const cfgDbPath = flags.db ? String(flags.db) : undefined;
    const positionalLang = cmdArgs[0] === 'memory-lang' && cmdArgs[1]
      ? String(cmdArgs[1])
      : (cmdArgs[0] === 'set' && cmdArgs[1] === 'memory-lang' && cmdArgs[2] ? String(cmdArgs[2]) : undefined);
    const nextLang = flags['memory-lang'] !== undefined ? String(flags['memory-lang']) : positionalLang;
    const formatConfig = (c) =>
      `Slipdex config (${c.configPath}): memoryLanguage = ${c.memoryLanguage}, uiLanguage = ${c.uiLanguage}, packAutoSync = ${c.packAutoSync}${c.dryRun ? ' (dry-run)' : ''}`;
    try {
      const patch = {};
      if (nextLang !== undefined) patch.memoryLanguage = nextLang;
      if (flags['ui-lang'] !== undefined) patch.uiLanguage = String(flags['ui-lang']);
      if (flags['pack-auto-sync'] !== undefined) patch.packAutoSync = booleanFlag('pack-auto-sync');
      if (Object.keys(patch).length > 0) {
        const { createLeaseManager: createLm } = await import('../src/leases.mjs');
        const lm = createLm({ dataDir: cfgDataDir, dbPath: cfgDbPath, env: process.env });
        const isOtr =
          Boolean(flags['off-the-record']) ||
          String(process.env.SLIPDEX_OFF_THE_RECORD || '') === '1' ||
          Boolean(lm.isOffTheRecord(undefined, { sessionId: flags['session-id'] ? String(flags['session-id']) : undefined, env: process.env }));
        const saved = writeSlipdexConfig(
          patch,
          { dataDir: cfgDataDir, dbPath: cfgDbPath, env: process.env, dryRun: booleanFlag('dry-run'), offTheRecord: isOtr }
        );
        writeOut(
          saved,
          asJson,
          formatConfig
        );
        return 0;
      }
      const current = readSlipdexConfig({ dataDir: cfgDataDir, dbPath: cfgDbPath, env: process.env });
      writeOut(
        current,
        asJson,
        formatConfig
      );
      return 0;
    } catch (err) {
      if (asJson && err instanceof SlipdexError) {
        process.stderr.write(`${JSON.stringify(err.toProblemDetails('cli://slipdex'))}\n`);
      } else {
        process.stderr.write(`[slipdex] ${err.message}\n`);
      }
      return err.exitCode || 1;
    }
  }

  if (command === 'desktop') {
    const {
      getDesktopStatus,
      installDesktopLauncher,
      openDesktopStudio,
      uninstallDesktopLauncher,
    } = await import('../src/desktop.mjs');
    const sub = cmdArgs[0] || 'status';
    const dDir = flags['data-dir'] || flags.home ? String(flags['data-dir'] || flags.home) : undefined;
    const dDb = flags.db ? String(flags.db) : undefined;
    try {
      if (sub === 'install') {
        const res = installDesktopLauncher({
          dataDir: dDir,
          dbPath: dDb,
          shortcutDir: flags['shortcut-dir'] ? String(flags['shortcut-dir']) : undefined,
          platform: flags.platform ? String(flags.platform) : undefined,
          idleTimeout: flags['idle-timeout'] !== undefined ? String(flags['idle-timeout']) : '30m',
          port: flags.port !== undefined ? Number(flags.port) : undefined,
          dryRun: Boolean(flags['dry-run']),
          env: process.env,
        });
        writeOut(res, asJson, (r) => `Installed Slipdex Studio launcher (${r.platform}) -> ${r.shortcutPaths.join(', ')}`);
        return 0;
      }
      if (sub === 'uninstall') {
        const res = uninstallDesktopLauncher({
          dataDir: dDir,
          dbPath: dDb,
          shortcutDir: flags['shortcut-dir'] ? String(flags['shortcut-dir']) : undefined,
          platform: flags.platform ? String(flags.platform) : undefined,
          env: process.env,
        });
        writeOut(res, asJson, (r) => `Removed Slipdex Studio launcher (${r.removedPaths.length} item(s)).`);
        return 0;
      }
      if (sub === 'status') {
        const res = getDesktopStatus({
          dataDir: dDir,
          dbPath: dDb,
          shortcutDir: flags['shortcut-dir'] ? String(flags['shortcut-dir']) : undefined,
          platform: flags.platform ? String(flags.platform) : undefined,
          env: process.env,
        });
        writeOut(res, asJson);
        return 0;
      }
      if (sub === 'open') {
        if (isAgentHarnessEnv(process.env)) {
          throw new SlipdexError(
            'HUMAN_TTY_REQUIRED',
            'Agent subprocesses cannot open the full-privilege Slipdex Studio UI.',
            { status: 403, exitCode: 1 }
          );
        }
        const res = await openDesktopStudio({
          dataDir: dDir,
          dbPath: dDb,
          port: flags.port !== undefined ? Number(flags.port) : undefined,
          idleTimeout: flags['idle-timeout'] !== undefined ? String(flags['idle-timeout']) : '30m',
          noOpen: Boolean(flags['no-open']),
          env: process.env,
        });
        writeOut(
          res,
          asJson,
          (r) => `Slipdex Studio ready (${r.reusedSingleton ? 'reused singleton' : 'started'}) -> ${r.url}`
        );
        return 0;
      }
      process.stderr.write(`[slipdex] Unknown desktop subcommand "${sub}" (expected install|uninstall|open|status)\n`);
      return 2;
    } catch (err) {
      if (asJson && err instanceof SlipdexError) {
        process.stderr.write(`${JSON.stringify(err.toProblemDetails('cli://slipdex'))}\n`);
      } else {
        process.stderr.write(`[slipdex] ${err.message}\n`);
      }
      return err.exitCode || 1;
    }
  }

  // The native desktop shell (--stdio-control) owns its child server, so it never attaches to another singleton.
  if ((command === 'ui' || command === 'studio') && flags.singleton && !flags['stdio-control'] && !flags.demo && !flags['off-the-record']) {
    if (isAgentHarnessEnv(process.env)) {
      const err = new SlipdexError(
        'HUMAN_TTY_REQUIRED',
        'Agent subprocesses cannot launch or reuse the full-privilege Slipdex Studio UI.',
        { status: 403, exitCode: 1 }
      );
      if (asJson) {
        process.stderr.write(`${JSON.stringify(err.toProblemDetails('cli://slipdex'))}\n`);
      } else {
        process.stderr.write(`[slipdex:${err.code}] ${err.message}\n`);
      }
      return 1;
    }
    const { tryReuseStudioSingleton } = await import('../src/server.mjs');
    const sDataDir = flags['data-dir'] || flags.home ? String(flags['data-dir'] || flags.home) : undefined;
    const sDbPath = flags.db ? String(flags.db) : undefined;
    const reused = await tryReuseStudioSingleton({
      dataDir: sDataDir,
      dbPath: sDbPath,
      env: process.env,
      noOpen: Boolean(flags['no-open']),
      requestedPort: flags.port !== undefined ? Number(flags.port) : undefined,
      offTheRecord: Boolean(flags['off-the-record']),
      demo: Boolean(flags.demo),
      timeoutMs: 800,
    });
    if (reused.reused) {
      if (asJson) {
        process.stdout.write(`${JSON.stringify({
          ok: true,
          reusedSingleton: true,
          openedBrowser: Boolean(reused.openedBrowser),
          host: reused.host,
          port: reused.port,
          url: reused.url,
          launchUrl: reused.url,
          pid: reused.pid,
          rssBytes: reused.rssBytes,
        })}\n`);
      } else {
        process.stdout.write(`Reused running Slipdex Studio singleton on http://${reused.host}:${reused.port}\nStudio URL: ${reused.url}\n`);
      }
      return 0;
    }
  }

  if (command === 'setup') {
    const { setupMcpClient } = await import('../src/mcp.mjs');
    const client = flags.client || cmdArgs[0];
    if (!client) {
      process.stderr.write('[slipdex] setup requires --client <antigravity|opencode|claude-code|claude-desktop|cursor|windsurf|codex>\n');
      return 2;
    }
    try {
      const report = setupMcpClient({
        client: String(client),
        dryRun: Boolean(flags['dry-run']),
        configPathOverride: flags.config ? String(flags.config) : undefined,
        dataDir: flags['data-dir'] || flags.home ? String(flags['data-dir'] || flags.home) : undefined,
        dbPath: flags.db ? String(flags.db) : undefined,
        env: process.env,
        platform: flags.platform ? String(flags.platform) : process.platform,
      });
      writeOut(report, asJson, (r) => `Configured MCP client "${r.client}" -> ${r.configPath}${r.dryRun ? ' (dry-run)' : ''}`);
      return 0;
    } catch (err) {
      process.stderr.write(`[slipdex] ${err.message}\n`);
      return err.exitCode || 1;
    }
  }

  if (command === 'export-static') {
    const outDir = cmdArgs[0];
    if (!outDir) {
      process.stderr.write('[slipdex] export-static requires <outDir>\n');
      return 2;
    }
    try {
      const { exportStaticStudio } = await import('../src/server.mjs');
      const report = await exportStaticStudio({
        outDir,
      });
      writeOut(report, asJson, (r) => `Exported static Slipdex Studio (${r.filesWritten.length} files) -> ${r.outDir}`);
      return 0;
    } catch (err) {
      process.stderr.write(`[slipdex] ${err.message}\n`);
      return err.exitCode || 1;
    }
  }

  if (command === 'migrate-v1') {
    const { migrateLegacyBrainDb } = await import('../src/migrate.mjs');
    const defaultLegacyDb = path.join(os.homedir(), '.gemini', 'config', 'vault', 'brain.db');
    const defaultHandoffs = path.join(os.homedir(), '.gemini', 'config', 'vault', 'handoffs');
    const sourceDbPath = String(flags.source || cmdArgs[0] || defaultLegacyDb);
    const sourceHandoffsDir = flags['handoffs-dir']
      ? String(flags['handoffs-dir'])
      : (fs.existsSync(defaultHandoffs) ? defaultHandoffs : undefined);
    const dataDir = flags['data-dir'] || flags.home ? String(flags['data-dir'] || flags.home) : undefined;
    try {
      const report = migrateLegacyBrainDb({
        sourceDbPath,
        sourceHandoffsDir,
        dataDir,
        dryRun: Boolean(flags['dry-run']),
        mergeExisting: Boolean(flags.merge),
        offTheRecord: Boolean(flags['off-the-record']),
        sessionId: flags['session-id'] ? String(flags['session-id']) : undefined,
        env: process.env,
      });
      writeOut(report, asJson);
      return 0;
    } catch (err) {
      if (asJson && err instanceof SlipdexError) {
        process.stderr.write(`${JSON.stringify(err.toProblemDetails('cli://slipdex'))}\n`);
      } else {
        process.stderr.write(`[slipdex] ${err.message}\n`);
      }
      return err.exitCode || 1;
    }
  }

  const [{ createSlipdexStore }, { createProfileStore }, { createSealedStore }, { createLeaseManager }] = await Promise.all([
    import('../src/store.mjs'),
    import('../src/profile.mjs'),
    import('../src/sealed.mjs'),
    import('../src/leases.mjs'),
  ]);

  let tempDemoDir = null;
  let dataDir = flags['data-dir'] || flags.home ? String(flags['data-dir'] || flags.home) : undefined;
  const dbPath = flags.db ? String(flags.db) : undefined;
  const customSessionDirs = Array.isArray(flags['session-dir']) ? flags['session-dir'].map((d) => path.resolve(String(d))) : [];

  if ((command === 'ui' || command === 'studio') && flags.demo && !dataDir && !dbPath) {
    const { seedDemoWorkspace } = await import('../src/demo-seed.mjs');
    tempDemoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slipdex-demo-'));
    const seeded = seedDemoWorkspace(tempDemoDir);
    dataDir = seeded.dataDir;
    customSessionDirs.push(seeded.sessionsDir);
  } else if ((command === 'ui' || command === 'studio') && flags.demo && dataDir) {
    if (fs.existsSync(path.join(dataDir, 'catalog.db'))) {
      process.stderr.write('[slipdex] Refusing to seed --demo into an existing Slipdex data directory. Omit --data-dir or pass a fresh directory.\n');
      return 2;
    }
    const { seedDemoWorkspace } = await import('../src/demo-seed.mjs');
    const seeded = seedDemoWorkspace(dataDir);
    customSessionDirs.push(seeded.sessionsDir);
  }

  const storeOpts = { dataDir, dbPath, env: process.env };
  const leaseManager = createLeaseManager(storeOpts);
  const profileStore = createProfileStore({ ...storeOpts, leaseManager });
  const sealedStore = createSealedStore({ ...storeOpts, leaseManager });
  const store = createSlipdexStore({
    ...storeOpts,
    leaseManager,
    profileStore,
    sealedStore,
  });

  if (flags.human || flags.actor === 'human') {
    try {
      assertInteractiveHumanCli('use --human or --actor human');
    } catch (err) {
      store.close();
      profileStore.close();
      sealedStore.close();
      if (asJson && err instanceof SlipdexError) {
        process.stderr.write(`${JSON.stringify(err.toProblemDetails('cli://slipdex'))}\n`);
      } else {
        process.stderr.write(`[slipdex:${err.code || 'FORBIDDEN'}] ${err.message}\n`);
      }
      return err.exitCode || 1;
    }
  }
  const interactiveMaintenance = (command === 'clean' || (command === 'audit' && (flags.fix === true || flags.fix === 'true'))) &&
    isInteractiveHumanTerminal();
  const actor = flags.human || flags.actor === 'human' || interactiveMaintenance ? 'human' : 'agent';
  if (flags['human-verified'] && actor !== 'human') {
    store.close();
    profileStore.close();
    sealedStore.close();
    process.stderr.write('[slipdex:HUMAN_TTY_REQUIRED] Only interactive human terminals may mark slips --human-verified.\n');
    return 1;
  }
  const prov = detectProvenance({
    env: process.env,
    actor,
    sessionId: actor === 'human' && flags['session-id'] ? String(flags['session-id']) : undefined,
    harness: flags.harness ? String(flags.harness) : undefined,
    turn: flags.turn !== undefined ? String(flags.turn) : undefined,
  });
  const launchFlagOtr = Boolean(flags['off-the-record']);
  const offTheRecord =
    launchFlagOtr ||
    Boolean(leaseManager.isOffTheRecord(process.env, { ...flags, sessionId: prov.sourceSessionId }));
  const { detectWorkspaceProject } = await import('../src/radar.mjs');
  const ctx = {
    actor: prov.sourceActor,
    sessionId: prov.sourceSessionId,
    harness: prov.sourceHarness,
    turn: prov.sourceTurn,
    offTheRecord,
    // What an agent sees without naming a vault depends on the project it works in.
    projects: [flags.project ? String(flags.project) : detectWorkspaceProject().projectSlug].filter(Boolean),
  };

  async function resolveWriteInput(positionalText) {
    let payload = {};
    if (flags['input-json']) {
      payload = parseJsonStrict(flags['input-json'], '--input-json');
    }
    let stdinText = '';
    if (flags.stdin) {
      stdinText = await readStdinUtf8();
      const trimmedStdin = stdinText.trim();
      if (!flags['input-json'] && trimmedStdin.startsWith('{') && trimmedStdin.endsWith('}')) {
        const maybeObj = parseOptionalJson(trimmedStdin);
        if (maybeObj && typeof maybeObj === 'object' && !Array.isArray(maybeObj) && (maybeObj.text || maybeObj.title || maybeObj.goal)) {
          payload = { ...maybeObj, ...payload };
          stdinText = '';
        }
      }
    }
    const combinedTags = normalizeTags([
      ...(payload.tags ? [payload.tags].flat() : []),
      ...(flags.tags || []),
      ...(flags.tag || []),
    ]);
    const combinedFiles = normalizeFiles([
      ...(payload.files ? [payload.files].flat() : []),
      ...splitFileLists(flags.files),
      ...(flags.file || []),
    ]);
    const text = flags.text !== undefined
      ? String(flags.text)
      : (stdinText ? stdinText.replace(/\r\n/g, '\n').trimEnd() : (positionalText ?? payload.text ?? ''));

    return {
      ...payload,
      cleared: ['tags', 'files'].filter((field) => Array.isArray(payload[field]) && payload[field].length === 0),
      title: flags.title !== undefined ? String(flags.title) : payload.title,
      text,
      kind: flags.kind !== undefined ? String(flags.kind) : payload.kind,
      domain: flags.domain !== undefined ? String(flags.domain) : payload.domain,
      project: flags.project !== undefined ? String(flags.project) : payload.project,
      vault: flags.vault !== undefined ? String(flags.vault) : payload.vault,
      fix: flags.fix !== undefined ? String(flags.fix) : payload.fix,
      rationale: flags.rationale !== undefined ? String(flags.rationale) : payload.rationale,
      alternatives: flags.alternatives !== undefined ? String(flags.alternatives) : payload.alternatives,
      tags: combinedTags.length > 0 ? combinedTags : normalizeTags(payload.tags),
      files: combinedFiles.length > 0 ? combinedFiles : normalizeFiles(payload.files),
      confidence: flags.confidence !== undefined ? Number(flags.confidence) : payload.confidence,
      pinned: flags.pinned ? true : (flags.unpinned ? false : payload.pinned),
      tentative: flags['no-tentative']
        ? false
        : flags.tentative !== undefined
          ? String(flags.tentative).toLowerCase() !== 'false' && String(flags.tentative) !== '0'
          : payload.tentative,
      ttl: flags.ttl !== undefined ? String(flags.ttl) : payload.ttl,
      expiresAt: payload.expiresAt,
      humanVerified: actor === 'human' && Boolean(flags['human-verified'] || payload.humanVerified),
      allowSecret: Boolean(flags['allow-secret'] || payload.allowSecret),
    };
  }

  try {
    // MCP stdio server
    if (command === 'mcp') {
      const { runMcpStdioServer } = await import('../src/mcp.mjs');
      await runMcpStdioServer({ store, profileStore, leaseManager, customSessionDirs, offTheRecord: launchFlagOtr });
      return 0;
    }

    // Studio Web UI server (`ui` / `studio`)
    if (command === 'ui' || command === 'studio') {
      // Desktop launchers (--singleton) and the native shell (--stdio-control) run without a TTY but still refuse agent harnesses.
      if (flags.singleton || flags['stdio-control']) {
        if (isAgentHarnessEnv(process.env)) {
          throw new SlipdexError(
            'HUMAN_TTY_REQUIRED',
            'Agent subprocesses cannot launch the full-privilege Slipdex Studio UI.',
            { status: 403, exitCode: 1 }
          );
        }
      } else {
        assertInteractiveHumanCli('launch the full-privilege Slipdex Studio UI');
      }
      const { openBrowserSafe, startStudioServer } = await import('../src/server.mjs');
      const { parseIdleTimeoutMs } = await import('../src/desktop.mjs');
      // The native shell owns a private server, so it takes an ephemeral port (unless --port is
      // explicit) and never touches studio-runtime.json, which belongs to the shared singleton.
      const nativeShell = Boolean(flags['stdio-control']);
      let port;
      if (flags.port !== undefined) {
        port = Number(flags.port);
      } else if (nativeShell) {
        port = 0;
      } else {
        port = Number(process.env.SLIPDEX_PORT || DEFAULT_UI_PORT);
      }
      const defaultIdleMs = flags.singleton && !nativeShell ? 1_800_000 : 0;
      const idleTimeoutMs = parseIdleTimeoutMs(flags['idle-timeout'], defaultIdleMs);

      const started = await startStudioServer({
        store,
        profileStore,
        sealedStore,
        leaseManager,
        port,
        demo: Boolean(flags.demo),
        offTheRecord: launchFlagOtr,
        customSessionDirs,
        writeSessionTokenPath: flags['write-session-token'] ? String(flags['write-session-token']) : null,
        idleTimeoutMs,
        writeRuntimeFile: Boolean(flags.singleton) && !nativeShell,
      });

      if (!flags['no-open']) {
        openBrowserSafe(started.launchUrl);
      }

      if (asJson) {
        process.stdout.write(`${JSON.stringify({
          ok: true,
          reusedSingleton: false,
          host: started.host,
          port: started.port,
          pid: process.pid,
          idleTimeoutMs: started.idleTimeoutMs,
          launchUrl: started.launchUrl,
          demo: Boolean(flags.demo),
        })}\n`);
      } else {
        process.stdout.write(
          `Slipdex Studio listening on http://${started.host}:${started.port}\nLaunch URL (one-time exchange): ${started.launchUrl}\n`
        );
      }

      if (flags['stdio-control']) {
        // Private pipe owned by the native desktop shell: "open-browser" opens a fresh one-time
        // launch link in the default browser, and EOF means the shell quit, so shut down gracefully.
        const readline = await import('node:readline');
        const control = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
        control.on('line', (line) => {
          if (line.trim() === 'open-browser') {
            openBrowserSafe(started.mintLaunchUrl());
          }
        });
        control.on('close', () => {
          void started.close();
        });
      }

      await Promise.race([
        started.closed,
        new Promise((resolve) => {
          const stop = () => {
            void started.close().finally(resolve);
          };
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
        }),
      ]);
      return 0;
    }

    // Capture commands (`remember`, `gotcha`, `decision`, `prefer`)
    if (command === 'remember' || command === 'gotcha' || command === 'decision' || command === 'prefer') {
      const input = await resolveWriteInput(cmdArgs.join(' ').trim());
      if (command === 'gotcha') input.kind = 'gotcha';
      if (command === 'decision') input.kind = 'decision';
      if (command === 'prefer') input.kind = 'preference';

      if (String(input.vault || '').trim().toLowerCase() === 'sealed-journal') {
        if (offTheRecord) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active');
        }
        const sealedRes = sealedStore.append(input.text);
        writeOut(sealedRes, asJson, (r) => `Sealed into sealed-journal (receipt=${r.receipt})`);
        return 0;
      }

      const res = store.rememberSlip(input, ctx);
      writeOut(res, asJson, (r) => {
        if (r.action === 'profile-candidate') {
          return `Routed personal identity note to profile_candidates (${r.candidate?.field || 'field'}) for human review.`;
        }
        const badge = r.promoteToCodeGate ? ` [repeat=${r.repeatCount} -> PROMOTE TO CODE GATE]` : '';
        const lines = [`[${r.action}] ${r.vault}#${r.slip?.id ?? 'pending'}: ${r.slip?.title || ''}${badge}`];
        if (Array.isArray(r.potentialConflicts) && r.potentialConflicts.length > 0) {
          for (const c of r.potentialConflicts) {
            const flagsLabel = [c.pinned ? 'pinned' : null, c.kind, c.domain].filter(Boolean).join(', ');
            lines.push(`  [potential-conflict] #${c.id} (${flagsLabel}, score=${c.score}): "${c.title}" -> consider: ${c.suggestedCommand}`);
          }
        }
        return lines.join('\n');
      });
      return 0;
    }

    // Edit
    if (command === 'edit') {
      const id = Number(cmdArgs[0]);
      if (!Number.isInteger(id) || id <= 0) {
        process.stderr.write('[slipdex] edit requires numeric <id>\n');
        return 2;
      }
      if (flags['if-rev'] === undefined) {
        process.stderr.write('[slipdex] edit requires --if-rev <n>\n');
        return 2;
      }
      const input = await resolveWriteInput(cmdArgs.slice(1).join(' ').trim() || undefined);
      const vault = normalizeVaultName(input.vault || 'engineering');
      const patch = { ifRev: Number(flags['if-rev']) };
      for (const k of ['title', 'text', 'kind', 'domain', 'fix', 'rationale', 'alternatives', 'confidence']) {
        if (input[k] !== undefined && input[k] !== '') patch[k] = input[k];
      }
      if (flags.tags || flags.tag) patch.tags = input.tags;
      if (flags.files || flags.file) patch.files = input.files;
      if (flags.pinned) patch.pinned = true;
      if (flags.unpinned) patch.pinned = false;
      if (input.tentative !== undefined) patch.tentative = Boolean(input.tentative);
      if (input.ttl !== undefined) patch.ttl = input.ttl;
      if (input.expiresAt !== undefined) patch.expiresAt = input.expiresAt;
      if (actor === 'human' && flags['human-verified']) patch.humanVerified = true;

      const res = store.editSlip(vault, id, patch, ctx);
      writeOut(res, asJson);
      return 0;
    }

    // Undo
    if (command === 'undo') {
      const id = Number(cmdArgs[0]);
      if (!Number.isInteger(id) || id <= 0 || flags['to-rev'] === undefined || flags['if-rev'] === undefined) {
        process.stderr.write('[slipdex] undo requires <id> --to-rev <r> --if-rev <n>\n');
        return 2;
      }
      const vault = normalizeVaultName(flags.vault || 'engineering');
      const res = store.undoSlip(vault, id, {
        toRev: Number(flags['to-rev']),
        ifRev: Number(flags['if-rev']),
      }, ctx);
      writeOut(res, asJson);
      return 0;
    }

    // Forget / Archive
    if (command === 'forget' || command === 'archive') {
      const id = Number(cmdArgs[0]);
      if (!Number.isInteger(id) || id <= 0) {
        process.stderr.write(`[slipdex] ${command} requires numeric <id>\n`);
        return 2;
      }
      const vault = normalizeVaultName(flags.vault || 'engineering');
      const ifRev = flags['if-rev'] !== undefined ? Number(flags['if-rev']) : undefined;
      const res = store.archiveSlip(vault, id, { ifRev }, ctx);
      writeOut(res, asJson);
      return 0;
    }

    // Supersede
    if (command === 'supersede') {
      const oldId = Number(cmdArgs[0]);
      if (!Number.isInteger(oldId) || oldId <= 0) {
        process.stderr.write('[slipdex] supersede requires numeric <oldId>\n');
        return 2;
      }
      const { cleared, ...input } = await resolveWriteInput(cmdArgs.slice(1).join(' ').trim());
      // Lists that nobody named come over from the old entry. An empty list in the JSON input clears them.
      for (const field of ['tags', 'files']) if (input[field].length === 0 && !cleared.includes(field)) input[field] = undefined;
      // A replacement that does not say "tentative" settles a trial, and with it the end date.
      if (input.tentative === undefined && input.ttl === undefined && input.expiresAt === undefined) input.tentative = false;
      const vault = normalizeVaultName(input.vault || 'engineering');
      const res = store.supersedeSlip(vault, oldId, { ...input, ifRev: flags['if-rev'] !== undefined ? Number(flags['if-rev']) : undefined }, ctx);
      writeOut(res, asJson);
      return 0;
    }

    // Link
    if (command === 'link') {
      const fromId = Number(cmdArgs[0]);
      const toId = Number(cmdArgs[1]);
      if (!Number.isInteger(fromId) || !Number.isInteger(toId)) {
        process.stderr.write('[slipdex] link requires <fromId> <toId>\n');
        return 2;
      }
      const vault = normalizeVaultName(flags.vault || 'engineering');
      const edgeKind = String(flags['edge-kind'] || flags.kind || 'relates_to');
      const res = store.linkSlips(vault, {
        fromId,
        toId,
        edgeKind,
        label: flags.label ? String(flags.label) : undefined,
        validFrom: flags['valid-from'] !== undefined ? Number(flags['valid-from']) : undefined,
        validUntil: flags['valid-until'] !== undefined ? Number(flags['valid-until']) : undefined,
      }, ctx);
      writeOut(res, asJson);
      return 0;
    }

    // Recall
    if (command === 'recall') {
      const query = cmdArgs.join(' ').trim();
      const res = store.recallSlips(query, {
        vault: flags.vault ? normalizeVaultName(String(flags.vault)) : undefined,
        project: flags.project ? String(flags.project) : undefined,
        kind: flags.kind ? String(flags.kind) : undefined,
        domain: flags.domain ? String(flags.domain) : undefined,
        tags: normalizeTags([...(flags.tags || []), ...(flags.tag || [])]),
        limit: flags.limit !== undefined ? Number(flags.limit) : 8,
        includeSuperseded: Boolean(flags['include-superseded']),
        noTouch: Boolean(flags['no-touch']) || offTheRecord,
        ctx,
      });
      writeOut(res, asJson, (r) => {
        if (!r.hits || r.hits.length === 0) return 'No matching slips.';
        return r.hits
          .map((h) => [
            `[${h.vault || 'engineering'}#${h.id} · ${h.kind} · ${h.domain} · ${new Date(h.updatedAt).toISOString().slice(0, 10)}` +
              `${h.humanVerified ? ' · verified' : ''}${h.state === 'superseded' ? ' · superseded' : ''}${h.match === 'partial' ? ' · partial match' : ''}] ${h.title}`,
            `  ${h.text}`,
            h.fix && `  Fix: ${h.fix}`,
            h.rationale && `  Why: ${h.rationale}`,
          ].filter(Boolean).join('\n'))
          .join('\n\n');
      });
      return 0;
    }

    // Context-Pack
    if (command === 'context-pack') {
      const query = cmdArgs.join(' ').trim();
      const dedupeRulesFiles = flags['dedupe-rules']
        ? String(flags['dedupe-rules']).split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      const sharedProfile = profileStore.getAgentProjection({ offTheRecord, sessionId: ctx.sessionId });
      const res = store.buildContextPack(query, {
        project: flags.project ? String(flags.project) : undefined,
        vault: flags.vault ? normalizeVaultName(String(flags.vault)) : undefined,
        domain: flags.domain ? String(flags.domain) : undefined,
        files: normalizeFiles([...(flags.files || []).flatMap((list) => String(list).split(',')), ...(flags.file || [])]),
        budget: flags.budget !== undefined ? Number(flags.budget) : 1200,
        includeSuperseded: Boolean(flags['include-superseded']),
        dedupeRulesFiles,
        sharedProfile,
        ctx,
      });
      writeOut(res, asJson, (r) => r.markdown || '<!-- empty context-pack -->');
      return 0;
    }

    // List / Show slips
    if (command === 'list' || command === 'slips') {
      const vault = normalizeVaultName(flags.vault || 'engineering');
      const res = store.listSlips({
        vault,
        state: flags.status ? String(flags.status) : 'active',
        kind: flags.kind ? String(flags.kind) : undefined,
        domain: flags.domain ? String(flags.domain) : undefined,
        tag: flags.tag ? String(Array.isArray(flags.tag) ? flags.tag[0] : flags.tag) : undefined,
        limit: flags.limit !== undefined ? Number(flags.limit) : 50,
        cursor: flags.cursor !== undefined ? Number(flags.cursor) : 0,
        ctx,
      });
      writeOut(res, asJson);
      return 0;
    }

    if (command === 'show' || command === 'get') {
      const id = Number(cmdArgs[0]);
      if (!Number.isInteger(id) || id <= 0) {
        process.stderr.write(`[slipdex] ${command} requires numeric <id>\n`);
        return 2;
      }
      const vault = normalizeVaultName(flags.vault || 'engineering');
      writeOut(store.getSlip(vault, id, ctx), asJson);
      return 0;
    }

    // Proposals
    if (command === 'proposals') {
      const sub = cmdArgs[0] || 'list';
      if (sub === 'list') {
        const list = store.listProposals({
          vault: flags.vault ? normalizeVaultName(String(flags.vault)) : undefined,
          status: flags.status ? String(flags.status) : 'pending',
          ctx,
        });
        writeOut({ proposals: list }, asJson);
        return 0;
      }
      if (sub === 'approve' || sub === 'reject') {
        assertInteractiveHumanCli(`${sub} memory proposals`);
        const proposalId = cmdArgs[1];
        if (!proposalId) {
          process.stderr.write(`[slipdex] proposals ${sub} requires <proposalId>\n`);
          return 2;
        }
        const vault = normalizeVaultName(flags.vault || 'engineering');
        const outcome = sub === 'approve' ? 'accepted' : 'rejected';
        const res = store.decideProposal(vault, proposalId, { outcome }, { ...ctx, actor: 'human' });
        writeOut(res, asJson);
        return 0;
      }
      process.stderr.write(`[slipdex] Unknown proposals subcommand "${sub}" (expected list|approve|reject)\n`);
      return 2;
    }

    // Vaults
    if (command === 'vault') {
      const sub = cmdArgs[0] || 'list';
      if (sub === 'list') {
        const vaults = store.listVaults({
          includeSealed: actor === 'human' && Boolean(flags['include-sealed']),
          sessionContext: ctx,
          onlyOwnProjects: !isInteractiveHumanTerminal(),
        });
        writeOut({ vaults }, asJson);
        return 0;
      }
      if (sub === 'create') {
        if (offTheRecord) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active', {
            status: 403,
            exitCode: 1,
          });
        }
        const name = cmdArgs[1];
        if (!name) {
          process.stderr.write('[slipdex] vault create requires <name>\n');
          return 2;
        }
        const resolvedMode = String(flags.mode || 'on-demand');
        const explicitTier = flags['encryption-tier'] || flags.tier;
        const resolvedTier = explicitTier
          ? String(explicitTier)
          : (resolvedMode === 'on-demand' ? 'gated' : 'open');
        const v = store.ensureVault(
          normalizeVaultName(name),
          {
            mode: resolvedMode,
            encryptionTier: resolvedTier,
          },
          ctx
        );
        writeOut({ vault: v }, asJson);
        return 0;
      }
      if (sub === 'policy') {
        assertInteractiveHumanCli('modify vault security policy');
        if (offTheRecord) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active', {
            status: 403,
            exitCode: 1,
          });
        }
        const name = cmdArgs[1];
        if (!name) {
          process.stderr.write('[slipdex] vault policy requires <name>\n');
          return 2;
        }
        const v = store.setVaultPolicy(
          normalizeVaultName(name),
          {
            mode: flags.mode ? String(flags.mode) : undefined,
            encryptionTier: (flags['encryption-tier'] || flags.tier)
              ? String(flags['encryption-tier'] || flags.tier)
              : undefined,
          },
          ctx
        );
        writeOut({ vault: v }, asJson);
        return 0;
      }
      process.stderr.write(`[slipdex] Unknown vault subcommand "${sub}" (expected list|create|policy)\n`);
      return 2;
    }

    // Personal Identity Card (`profile`)
    if (command === 'profile') {
      const sub = cmdArgs[0] || 'show';
      if (sub === 'show') {
        if (actor === 'human') {
          writeOut(profileStore.getHumanView({ offTheRecord, sessionId: ctx.sessionId }), asJson);
        } else {
          writeOut({
            sharedProfile: profileStore.getAgentProjection({ offTheRecord, sessionId: ctx.sessionId }),
            markdown: profileStore.formatMarkdownProjection({ offTheRecord, sessionId: ctx.sessionId }),
          }, asJson);
        }
        return 0;
      }
      if (sub === 'enable' || sub === 'disable') {
        assertInteractiveHumanCli(`${sub} the personal identity card`);
        const cardResult = profileStore.setCardEnabled(sub === 'enable', { actor: 'human', offTheRecord, sessionId: ctx.sessionId });
        writeOut(cardResult, asJson);
        return reportIdentitySyncWarnings(cardResult);
      }
      if (sub === 'set') {
        assertInteractiveHumanCli('update personal profile fields');
        const field = cmdArgs[1];
        if (!field) {
          process.stderr.write('[slipdex] profile set requires <field> [value|--stdin]\n');
          return 2;
        }
        const cryptoMode = profileStore.getCryptoMode();
        if (flags.stdin && cryptoMode === 'passphrase') {
          throw new SlipdexError(
            'STDIN_PASSPHRASE_CONFLICT',
            'Cannot combine --stdin with a passphrase-locked profile because interactive TTY passphrase entry is required. Pass the value directly or use "slipdex ui".',
            { status: 400, exitCode: 2 }
          );
        }
        let rawVal;
        if (flags['input-json']) {
          rawVal = parseJsonStrict(flags['input-json'], '--input-json');
        } else if (flags.stdin) {
          rawVal = (await readStdinUtf8()).trim();
        } else {
          rawVal = cmdArgs.slice(2).join(' ');
        }
        const parsedValue = parseProfileValue(field, rawVal);
        let passphrase;
        if (cryptoMode === 'passphrase' && process.stdin.isTTY) {
          passphrase = await leaseManager.promptPassphraseInteractive('Profile passphrase: ');
        }
        const mutation = profileStore.setField(field, parsedValue, {
          shareWithAgents: Boolean(flags.share),
          confirmShare: Boolean(flags['confirm-share'] || flags.share),
          passphrase: passphrase || undefined,
          actor: 'human',
          offTheRecord,
          sessionId: ctx.sessionId,
        });
        writeOut(profileStore.getHumanView({ passphrase: passphrase || undefined, offTheRecord, sessionId: ctx.sessionId }), asJson);
        return reportIdentitySyncWarnings(mutation);
      }
      if (sub === 'share') {
        assertInteractiveHumanCli('toggle personal profile sharing');
        const field = cmdArgs[1];
        const toggle = String(cmdArgs[2] ?? 'on').toLowerCase();
        if (!field) {
          process.stderr.write('[slipdex] profile share requires <field> <on|off>\n');
          return 2;
        }
        const shareOn = toggle === 'on' || toggle === 'true' || toggle === '1';
        let passphrase;
        if (shareOn && profileStore.getCryptoMode() === 'passphrase' && process.stdin.isTTY) {
          passphrase = await leaseManager.promptPassphraseInteractive('Profile passphrase: ');
        }
        const mutation = profileStore.setFieldShare(field, shareOn, {
          passphrase: passphrase || undefined,
          actor: 'human',
          offTheRecord,
          sessionId: ctx.sessionId,
        });
        writeOut(profileStore.getHumanView({ passphrase: passphrase || undefined, offTheRecord, sessionId: ctx.sessionId }), asJson);
        return reportIdentitySyncWarnings(mutation);
      }
      if (sub === 'set-passphrase') {
        assertInteractiveHumanCli('set or rotate the personal profile passphrase');
        const currentPw = profileStore.getCryptoMode() === 'passphrase'
          ? await leaseManager.promptPassphraseInteractive('Current profile passphrase: ')
          : '';
        const nextPw = await leaseManager.promptPassphraseInteractive('New profile passphrase: ');
        writeOut(
          profileStore.setProfilePassphrase(nextPw, {
            currentPassphrase: currentPw || undefined,
            actor: 'human',
            offTheRecord,
            sessionId: ctx.sessionId,
          }),
          asJson
        );
        return 0;
      }
      if (sub === 'candidates') {
        assertInteractiveHumanCli('inspect pending profile candidates');
        const passphrase = profileStore.getCryptoMode() === 'passphrase' && process.stdin.isTTY
          ? await leaseManager.promptPassphraseInteractive('Profile passphrase: ')
          : undefined;
        const view = profileStore.getHumanView({ passphrase: passphrase || undefined, offTheRecord, sessionId: ctx.sessionId });
        writeOut({ candidates: view.candidates || [] }, asJson);
        return 0;
      }
      if (sub === 'decide') {
        assertInteractiveHumanCli('decide pending profile candidates');
        const candidateId = cmdArgs[1];
        const rawOutcome = String(flags.outcome || cmdArgs[2] || '').toLowerCase();
        const outcome = rawOutcome.startsWith('approv') ? 'approved' : (rawOutcome.startsWith('reject') ? 'rejected' : '');
        if (!candidateId || !outcome) {
          process.stderr.write('[slipdex] profile decide requires <candidateId> --outcome <approved|rejected>\n');
          return 2;
        }
        let passphrase;
        if (outcome === 'approved' && profileStore.getCryptoMode() === 'passphrase' && process.stdin.isTTY) {
          passphrase = await leaseManager.promptPassphraseInteractive('Profile passphrase: ');
        }
        const mutation = profileStore.decideCandidate(candidateId, {
          outcome,
          shareWithAgents: Boolean(flags.share),
          passphrase: passphrase || undefined,
          actor: 'human',
          offTheRecord,
          sessionId: ctx.sessionId,
        });
        writeOut(profileStore.getHumanView({ passphrase: passphrase || undefined, offTheRecord, sessionId: ctx.sessionId }), asJson);
        return reportIdentitySyncWarnings(mutation);
      }
      process.stderr.write(`[slipdex] Unknown profile subcommand "${sub}"\n`);
      return 2;
    }

    // Sealed Journal (`sealed`)
    if (command === 'sealed') {
      const sub = cmdArgs[0];
      const currentOtr = () =>
        Boolean(flags['off-the-record']) ||
        Boolean(leaseManager.isOffTheRecord(process.env, { ...flags, sessionId: prov.sourceSessionId }));
      if (sub === 'init') {
        assertInteractiveHumanCli('initialize sealed-journal passphrase');
        if (currentOtr()) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active', {
            status: 403,
            exitCode: 1,
          });
        }
        const passphrase = await leaseManager.promptPassphraseInteractive('Set sealed-journal passphrase: ');
        writeOut(sealedStore.initialize(passphrase, { offTheRecord: currentOtr(), sessionId: ctx.sessionId }), asJson);
        return 0;
      }
      if (sub === 'append') {
        if (currentOtr()) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active', {
            status: 403,
            exitCode: 1,
          });
        }
        const text = flags.stdin ? (await readStdinUtf8()).trimEnd() : cmdArgs.slice(1).join(' ');
        writeOut(sealedStore.append(text, { offTheRecord: currentOtr(), sessionId: ctx.sessionId }), asJson);
        return 0;
      }
      if (sub === 'read') {
        assertInteractiveHumanCli('read sealed-journal entries');
        const passphrase = await leaseManager.promptPassphraseInteractive('Sealed-journal passphrase: ');
        const entries = sealedStore.unlockAndRead(passphrase, {
          receipt: flags.receipt ? String(flags.receipt) : undefined,
        });
        writeOut({ entries }, asJson);
        return 0;
      }
      process.stderr.write('[slipdex] sealed requires <init|append|read>\n');
      return 2;
    }

    // Custody, Leases & Off-the-Record Sessions
    if (command === 'unlock') {
      assertInteractiveHumanCli('unlock vaults directly (agents must use "slipdex request-access <vault>")');
      if (offTheRecord) {
        throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Cannot persist new vault leases while off-the-record is active', {
          status: 403,
          exitCode: 1,
        });
      }
      const vault = normalizeVaultName(cmdArgs[0]);
      const vaults = store.listVaults({ sessionContext: { actor: 'human' } });
      const meta = vaults.find((v) => v.name === vault);
      let passphrase = '';
      if (meta && meta.encryptionTier === 'encrypted') {
        passphrase = await leaseManager.promptPassphraseInteractive(`Passphrase for vault "${vault}": `);
      }
      let derivedKeyBuf = null;
      if (passphrase) {
        const { derivePassphraseKey } = await import('../src/crypto.mjs');
        derivedKeyBuf = derivePassphraseKey(passphrase).key;
      }
      const lease = leaseManager.grantLease({
        vault,
        sessionId: flags['session-id'] ? String(flags['session-id']) : '*',
        scope: flags.scope ? String(flags.scope) : 'read',
        allowedTags: normalizeTags([...(flags.tags || []), ...(flags.tag || [])]),
        ttlMs: parseDurationMs(flags.ttl, 1_800_000),
        derivedKeyBuf,
        actor: 'human',
        offTheRecord,
      });
      writeOut(lease, asJson);
      return 0;
    }

    if (command === 'request-access') {
      if (offTheRecord) {
        throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Cannot persist new vault leases while off-the-record is active', {
          status: 403,
          exitCode: 1,
        });
      }
      const vault = normalizeVaultName(cmdArgs[0]);
      const res = await leaseManager.requestOutOfBandAccess({
        vault,
        reason: flags.reason ? String(flags.reason) : 'Agent requested temporary vault access',
        sessionId: prov.sourceSessionId,
        ttlMs: parseDurationMs(flags.ttl, 1_800_000),
        offTheRecord,
      });
      writeOut(res, asJson);
      return res.approved ? 0 : 1;
    }

    if (command === 'lock') {
      writeOut(leaseManager.panicLockAll(), asJson);
      return 0;
    }

    if (command === 'lease') {
      const sub = cmdArgs[0] || 'list';
      if (sub === 'list') {
        const allLeases = leaseManager.listActiveLeases();
        const isPureHumanTty = Boolean(process.stdin.isTTY && process.stdout.isTTY && !isAgentHarnessEnv(process.env));
        const visibleLeases = isPureHumanTty
          ? allLeases
          : allLeases
              .filter((l) => l.sessionId === '*' || l.sessionId === prov.sourceSessionId)
              .map(({ sessionId: rawSid, ...rest }) => ({
                ...rest,
                sessionId: rawSid === '*' ? '*' : '<self>',
              }));
        writeOut({ leases: visibleLeases }, asJson);
        return 0;
      }
      if (sub === 'grant') {
        assertInteractiveHumanCli('grant vault leases directly (agents must use "slipdex request-access <vault>")');
        if (offTheRecord) {
          throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Cannot persist new vault leases while off-the-record is active', {
            status: 403,
            exitCode: 1,
          });
        }
        const vault = normalizeVaultName(cmdArgs[1]);
        const lease = leaseManager.grantLease({
          vault,
          sessionId: flags['session-id'] ? String(flags['session-id']) : '*',
          scope: flags.scope ? String(flags.scope) : 'read',
          allowedTags: normalizeTags([...(flags.tags || []), ...(flags.tag || [])]),
          ttlMs: parseDurationMs(flags.ttl, 1_800_000),
          actor: 'human',
          offTheRecord,
        });
        writeOut(lease, asJson);
        return 0;
      }
      if (sub === 'revoke') {
        assertInteractiveHumanCli('revoke vault leases');
        writeOut({ revoked: leaseManager.revokeLease(cmdArgs[1]) }, asJson);
        return 0;
      }
      process.stderr.write(`[slipdex] Unknown lease subcommand "${sub}"\n`);
      return 2;
    }

    if (command === 'session') {
      const sub = cmdArgs[0] || 'status';
      const explicitSessionId = flags['session-id'] ? String(flags['session-id']) : undefined;
      if (sub === 'start') {
        const res = leaseManager.startOffTheRecordSession({
          sessionId: explicitSessionId,
          ttlMs: parseDurationMs(flags.ttl, 14_400_000),
        });
        writeOut({ offTheRecord: true, ...res }, asJson);
        return 0;
      }
      if (sub === 'stop') {
        assertInteractiveHumanCli('stop an off-the-record session');
        if (typeof leaseManager.stopOffTheRecordSession === 'function') {
          leaseManager.stopOffTheRecordSession({
            sessionId: explicitSessionId,
            clearAll: Boolean(flags.all),
            actor: 'human',
          });
        }
        writeOut({
          offTheRecord: Boolean(
            leaseManager.isOffTheRecord(process.env, explicitSessionId ? { ...flags, sessionId: explicitSessionId } : flags)
          ),
        }, asJson);
        return 0;
      }
      if (sub === 'status') {
        writeOut({
          offTheRecord: Boolean(
            leaseManager.isOffTheRecord(process.env, explicitSessionId ? { ...flags, sessionId: explicitSessionId } : flags)
          ),
          provenance: prov,
          activeLeases: leaseManager.listActiveLeases().length,
        }, asJson);
        return 0;
      }
      process.stderr.write(`[slipdex] Unknown session subcommand "${sub}"\n`);
      return 2;
    }

    // Sessions, Harvesting & Fork Capsules
    async function executeHarvestCli() {
      const {
        applyHarvestAgentPack,
        buildHarvestAgentPack,
        harvestSessions,
      } = await import('../src/harvest.mjs');

      if (flags['apply-pack'] || flags.stdin) {
        const rawJson = flags.stdin ? await readStdinUtf8() : undefined;
        const applyRes = applyHarvestAgentPack({
          store,
          inPath: flags['apply-pack'] ? String(flags['apply-pack']) : undefined,
          rawJson,
          defaultVault: flags.vault ? String(flags.vault) : undefined,
          defaultProject: flags.project ? String(flags.project) : undefined,
          dryRun: Boolean(flags['dry-run']),
          ctx,
        });
        writeOut(
          applyRes,
          asJson,
          (r) => `Applied harvest pack: ${r.insertedCount} inserted, ${r.deduplicatedCount} deduplicated, ${r.skippedAlreadyHarvested} already harvested.`
        );
        return 0;
      }

      if (flags['agent-pack']) {
        const packRes = buildHarvestAgentPack({
          store,
          outPath: String(flags['agent-pack']),
          since: flags.since ? String(flags.since) : undefined,
          limit: flags.limit !== undefined ? Number(flags.limit) : 30,
          harness: flags.harness ? String(flags.harness) : 'all',
          project: flags.project ? String(flags.project) : undefined,
          vault: flags.vault ? String(flags.vault) : undefined,
          customDirs: customSessionDirs,
          ctx,
        });
        writeOut(
          packRes,
          asJson,
          (r) => `Wrote session distillation pack (${r.sessionsIncluded} session(s), ~${r.estimatedTokens} tokens) -> ${r.outPath}`
        );
        return 0;
      }

      const harvestRes = harvestSessions({
        store,
        since: flags.since ? String(flags.since) : undefined,
        limit: flags.limit !== undefined ? Number(flags.limit) : 30,
        harness: flags.harness ? String(flags.harness) : 'all',
        project: flags.project ? String(flags.project) : undefined,
        vault: flags.vault ? String(flags.vault) : undefined,
        customDirs: customSessionDirs,
        dryRun: Boolean(flags['dry-run']),
        ctx,
      });
      writeOut(
        harvestRes,
        asJson,
        (r) =>
          `Harvested ${r.sessionsScanned} session(s): ${r.insertedCount} inserted, ${r.deduplicatedCount} deduplicated, ${r.skippedAlreadyHarvested} already harvested${r.dryRun ? ' (dry-run)' : ''}.`
      );
      return 0;
    }

    if (command === 'harvest') {
      return await executeHarvestCli();
    }

    if (command === 'sessions') {
      const sub = cmdArgs[0] || 'list';
      if (sub === 'harvest') {
        return await executeHarvestCli();
      }
      const { discoverSessions, distillTurnToSlip, readSessionTimeline } = await import('../src/sessions.mjs');
      if (sub === 'list') {
        const sessions = discoverSessions({
          customDirs: customSessionDirs,
          harnessFilter: flags.harness ? String(flags.harness) : undefined,
          limit: flags.limit !== undefined ? Number(flags.limit) : 40,
          store,
          ctx,
        });
        writeOut({ sessions }, asJson);
        return 0;
      }
      if (sub === 'show') {
        const ref = cmdArgs[1];
        if (!ref) {
          process.stderr.write('[slipdex] sessions show requires <sessionRef>\n');
          return 2;
        }
        writeOut(readSessionTimeline(ref, { customDirs: customSessionDirs, store, ctx }), asJson);
        return 0;
      }
      if (sub === 'distill') {
        const ref = cmdArgs[1];
        const turnIdx = flags['turn-index'] !== undefined ? Number(flags['turn-index']) : Number(cmdArgs[2]);
        if (!ref || !Number.isInteger(turnIdx)) {
          process.stderr.write('[slipdex] sessions distill requires <sessionRef> --turn-index <n>\n');
          return 2;
        }
        const res = distillTurnToSlip({
          store,
          sessionRef: ref,
          turnIndex: turnIdx,
          vault: flags.vault ? normalizeVaultName(String(flags.vault)) : 'engineering',
          kind: flags.kind ? String(flags.kind) : 'decision',
          domain: flags.domain ? String(flags.domain) : 'general',
          customTitle: flags.title ? String(flags.title) : undefined,
          customText: flags.text ? String(flags.text) : undefined,
          fix: flags.fix ? String(flags.fix) : undefined,
          rationale: flags.rationale ? String(flags.rationale) : undefined,
          tags: normalizeTags([...(flags.tags || []), ...(flags.tag || [])]),
          customDirs: customSessionDirs,
          ctx,
        });
        writeOut(res, asJson);
        return 0;
      }
      process.stderr.write(`[slipdex] Unknown sessions subcommand "${sub}"\n`);
      return 2;
    }

    if (command === 'fork') {
      const { compileForkCapsule } = await import('../src/sessions.mjs');
      const sessionRef = cmdArgs[0];
      const rawTurn = flags['at-turn'] ?? flags['up-to-turn'];
      if (!sessionRef || rawTurn === undefined) {
        process.stderr.write('[slipdex] fork requires <sessionRef> --at-turn <n>\n');
        return 2;
      }
      const capsule = await compileForkCapsule({
        store,
        sessionRef,
        upToTurn: Number(rawTurn),
        branchGoal: flags.goal ? String(flags.goal) : '',
        vault: flags.vault ? normalizeVaultName(String(flags.vault)) : 'engineering',
        budget: flags.budget !== undefined ? Number(flags.budget) : 1000,
        outPath: flags.out ? String(flags.out) : undefined,
        customDirs: customSessionDirs,
        spawnAntigravity: Boolean(flags['spawn-antigravity']),
        env: process.env,
        ctx,
      });
      writeOut(capsule, asJson, (c) => c.markdown);
      return 0;
    }

    // Interop Import / Export
    if (command === 'interop') {
      if (cmdArgs.length !== 1 || cmdArgs[0] !== 'discover') {
        throw new SlipdexError('INVALID_SUBCOMMAND', 'Expected slipdex interop discover.', { status: 422, exitCode: 2 });
      }
      const { discoverExternalMemorySources } = await import('../src/interop.mjs');
      const report = discoverExternalMemorySources({ store });
      writeOut(report, asJson, (result) => result.sources.length
        ? result.sources.map((source) => `${source.label}: ${source.path} (${source.detail})`).join('\n')
        : 'No external memory sources found.');
      return 0;
    }

    if (command === 'import') {
      if (offTheRecord && !flags['dry-run']) {
        throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Writes are blocked while off-the-record is active', {
          status: 403,
          exitCode: 1,
        });
      }
      const { importExternal } = await import('../src/interop.mjs');
      const sourcePath = cmdArgs[0];
      const format = String(flags.from || flags.format || 'native-jsonl');
      if (!sourcePath) {
        process.stderr.write('[slipdex] import requires <sourcePath>\n');
        return 2;
      }
      const report = importExternal({
        store,
        profileStore,
        sourcePath,
        format,
        vault: flags.vault ? String(flags.vault) : undefined,
        dryRun: Boolean(flags['dry-run']),
        allowSecret: Boolean(flags['allow-secret']),
        ctx: isInteractiveHumanTerminal() ? { ...ctx, actor: 'import' } : ctx,
      });
      writeOut(report, asJson);
      return 0;
    }

    if (command === 'export' || command === 'export-md') {
      if (offTheRecord && !flags['dry-run']) {
        throw new SlipdexError('OFF_THE_RECORD_ACTIVE', 'Exports to disk are blocked while off-the-record is active', {
          status: 403,
          exitCode: 1,
        });
      }
      const { exportExternal } = await import('../src/interop.mjs');
      const targetPath = cmdArgs[0] || (flags.out ? String(flags.out) : '');
      const format = command === 'export-md' ? 'obsidian' : String(flags.format || 'native-jsonl');
      if (!targetPath && format === 'native-jsonl' && !flags['dry-run']) {
        // Without a target the records go to standard output, so that they can be piped.
        const pipeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slipdex-export-'));
        try {
          const file = path.join(pipeDir, 'export.jsonl');
          exportExternal({
            store, profileStore, targetPath: file, format, vault: normalizeVaultName(flags.vault || 'engineering'),
            project: flags.project ? String(flags.project) : undefined,
            includeSharedProfile: Boolean(flags['include-shared-profile']), ctx,
          });
          process.stdout.write(fs.readFileSync(file, 'utf8'));
        } finally {
          fs.rmSync(pipeDir, { recursive: true, force: true });
        }
        return 0;
      }
      if (!targetPath) {
        process.stderr.write(`[slipdex] ${command} requires <targetPath>\n`);
        return 2;
      }
      const report = exportExternal({
        store,
        profileStore,
        targetPath,
        format,
        vault: normalizeVaultName(flags.vault || 'engineering'),
        project: flags.project ? String(flags.project) : undefined,
        includeSharedProfile: Boolean(flags['include-shared-profile']),
        dryRun: Boolean(flags['dry-run']),
        ctx,
      });
      writeOut(report, asJson);
      return 0;
    }

    if ((command === 'compact' || command === 'sync-board') && cmdArgs.length > 0) {
      throw new SlipdexError('INVALID_INPUT', `${command} takes named options only.`, { status: 422, exitCode: 2 });
    }

    if (command === 'compact') {
      const report = store.compactVaultSlips({
        vault: flags.vault,
        domain: flags.domain,
        minClusterSize: flags['min-cluster'] === undefined ? undefined : Number(flags['min-cluster']),
        maxAgeDays: flags['max-age-days'] === undefined ? undefined : Number(flags['max-age-days']),
        dryRun: booleanFlag('dry-run'),
      }, ctx);
      writeOut(report, asJson, (r) => [
        `${r.dryRun ? 'Would archive' : 'Archived'} ${r.archivedCount} slip(s) in ${r.compactedClusters} cluster(s), preserving ${r.skippedProtected} protected slip(s).`,
        ...(r.warnings ?? []),
      ].join('\n'));
      return 0;
    }

    if (command === 'sync-board') {
      const { syncPoolmuxBoardToSlipdex } = await import('../src/radar.mjs');
      const dryRun = booleanFlag('dry-run');
      const report = syncPoolmuxBoardToSlipdex(store, {
        team: flags.team, boardPath: flags.board, project: flags.project, dryRun, ctx,
      });
      writeOut(report, asJson, (r) => [
        `${r.team} → ${r.project}: ${dryRun ? 'would ingest' : 'ingested'} ${r.ingested} slip(s), ${r.deduplicated} duplicate(s), ${r.skippedSecrets} blocked by BRAIN-001; sequence ${r.lastSeq}.`,
        ...(r.warnings ?? []),
      ].join('\n'));
      return 0;
    }

    // Audit & Staleness & Stats & Doctor & Handoffs
    if (command === 'audit') {
      const target = cmdArgs[0] || undefined;
      const strict = Boolean(flags.strict);
      const vault = flags.vault ? normalizeVaultName(String(flags.vault)) : undefined;
      const workspaceRoot = flags['workspace-root'] ? String(flags['workspace-root']) : process.cwd();
      const fix = booleanFlag('fix');
      const prompt = booleanFlag('prompt');
      if ((fix && prompt) || ((fix || prompt) && target)) {
        throw new SlipdexError('INVALID_AUDIT_OPTIONS', 'Use either --fix or --prompt without a positional audit target.', {
          status: 422, exitCode: 2,
        });
      }
      if (fix) {
        assertInteractiveHumanCli('apply hygiene fixes');
        const fixWorkspaceRoot = flags['workspace-root'] ? String(flags['workspace-root']) : undefined;
        const report = store.applyHygieneFix({
          action: 'fix-all-safe', vault, dryRun: booleanFlag('dry-run'), ctx: { ...ctx, workspaceRoot: fixWorkspaceRoot },
        });
        writeOut(report, asJson);
        return 0;
      }
      if (prompt) {
        writeOut(store.buildHygieneAgentPrompt({ vault, ctx }), asJson, (result) => result.prompt);
        return 0;
      }
      const report = store.runAudit({
        target,
        vault,
        workspaceRoot,
        strict,
        ctx,
      });
      writeOut(report, asJson, (r) => [
        ...r.findings.map((f) => `[${f.severity}] ${f.ruleId} ${f.source}: ${f.message}\n  > ${f.snippet}\n  ${f.fix}`),
        `${r.errors} error(s), ${r.warnings} warning(s) in ${r.filesAudited ? `${r.filesAudited.length} file(s)` : `${r.totalSlipsAudited} slip(s)`}. Score ${r.score}/100.`,
      ].join('\n'));
      return report.ok ? 0 : 1;
    }

    if (command === 'clean') {
      if (cmdArgs.length > 0) {
        throw new SlipdexError('INVALID_CLEANUP_SCOPE', 'Pass the cleanup scope using --scope.', { status: 422, exitCode: 2 });
      }
      const report = store.cleanWorkspace({
        scope: flags.scope,
        vault: flags.vault,
        confirmReset: booleanFlag('confirm-reset'),
        createBackup: !booleanFlag('no-backup'),
        dryRun: booleanFlag('dry-run'),
        ctx,
      });
      writeOut(report, asJson);
      return 0;
    }

    if (command === 'audit-stale') {
      const vault = flags.vault
        ? normalizeVaultName(String(flags.vault))
        : (flags.project && flags.project !== 'global' ? store.vaultOfProject(String(flags.project), ctx) : undefined);
      const report = store.runAuditStale({
        vault,
        domain: flags.domain ? String(flags.domain) : undefined,
        ctx,
      });
      writeOut(report, asJson);
      return 0;
    }

    if (command === 'handoff') {
      const sub = cmdArgs[0] || 'show';
      const defaultProj = path.basename(process.cwd());
      if (sub === 'save') {
        let extra = {};
        if (flags['input-json']) extra = parseJsonStrict(flags['input-json'], '--input-json');
        else if (flags.stdin) extra = parseJsonStrict(await readStdinUtf8(), 'stdin');
        const splitItems = (arr) => (arr || [])
          .flatMap((v) => String(v).split(/[;\n]+/))
          .map((s) => s.trim())
          .filter(Boolean);
        const saved = store.handoffSave({
          ...extra,
          project: flags.project ? String(flags.project) : (extra.project || defaultProj),
          goal: flags.goal ? String(flags.goal) : (extra.goal || cmdArgs.slice(1).join(' ').trim()),
          summary: flags.summary ? String(flags.summary) : (extra.summary || ''),
          done: flags.done ? splitItems(flags.done) : (extra.done || []),
          next: flags.next ? splitItems(flags.next) : (extra.next || []),
          blockers: flags.blockers ? splitItems([flags.blockers].flat()) : (extra.blockers || []),
          files: normalizeFiles([...(flags.files || []).flatMap((list) => String(list).split(',')), ...(flags.file || []), ...(extra.files || [])]),
          branch: flags.branch ? String(flags.branch) : extra.branch,
          out: flags.out ? String(flags.out) : extra.out,
        }, ctx);
        writeOut(saved, asJson);
        return 0;
      }
      if (sub === 'show') {
        const proj = String(flags.project || cmdArgs[1] || defaultProj);
        writeOut(store.handoffShow(proj, ctx), asJson, (r) => r.markdown || `No handoff saved for "${r.project}".`);
        return 0;
      }
      if (sub === 'clear') {
        const proj = String(flags.project || cmdArgs[1] || defaultProj);
        writeOut(store.handoffClear(proj, ctx), asJson);
        return 0;
      }
      process.stderr.write(`[slipdex] Unknown handoff subcommand "${sub}"\n`);
      return 2;
    }

    if (command === 'taxonomy') {
      const tax = store.getTaxonomy({
        vault: flags.vault ? normalizeVaultName(String(flags.vault)) : undefined,
        project: flags.project ? String(flags.project) : undefined,
        topTagsLimit: flags.limit !== undefined ? Number(flags.limit) : 15,
        ctx,
      });
      writeOut(
        tax,
        asJson,
        (t) => [
          `Slipdex Taxonomy (${t.totalActive} active slips across ${t.vaults.length} vault(s))`,
          `  Vaults  : ${t.vaults.map((v) => `${v.name}(${v.activeCount})`).join(', ') || 'none'}`,
          `  Domains : ${t.domains.map((d) => `${d.domain}(${d.count})`).join(', ') || 'none'}`,
          `  Projects: ${t.projects.join(', ') || 'none'}`,
          `  Top tags: ${t.topTags.map((x) => `${x.tag}(${x.count})`).join(', ') || 'none'}`,
        ].join('\n')
      );
      return 0;
    }

    if (command === 'packs') {
      const { listMemoryPackIndex, syncMemoryPacks, updateHooklessClientPackIndexes } = await import('../src/packs.mjs');
      const sub = cmdArgs[0] || 'list';
      if (sub === 'sync') {
        const synced = syncMemoryPacks({
          store,
          dataDir: store.paths.dataRoot,
          env: process.env,
          dryRun: Boolean(flags['dry-run']),
          offTheRecord,
        });
        if (!flags['dry-run'] && !offTheRecord) {
          updateHooklessClientPackIndexes({
            packs: synced.packs,
            store,
            dataDir: store.paths.dataRoot,
            homeOverride: flags.home ? String(flags.home) : undefined,
            env: process.env,
          });
        }
        const visible = new Set(store.readableVaultNames({ ctx: isInteractiveHumanTerminal() ? { ...ctx, actor: 'human' } : ctx }));
        writeOut(
          { ...synced, packs: synced.packs.filter(({ label }) => !label.startsWith('project:') || visible.has(label)) },
          asJson,
          (r) =>
            r.skippedOffTheRecord
              ? 'Skipped pack sync (off-the-record active).'
              : `Synced ${r.packs.length} memory pack(s) in ${r.packsDir} (${r.writtenCount} written, ${r.removedCount} pruned)${r.dryRun ? ' (dry-run)' : ''}.`
        );
        return 0;
      }
      if (sub === 'list') {
        const packs = listMemoryPackIndex({
          store,
          maxPacks: flags.limit !== undefined ? Number(flags.limit) : 25,
          ctx,
        });
        const payload = {
          packsDir: store.paths.packsDir.replace(/\\/g, '/'),
          packs,
        };
        writeOut(
          payload,
          asJson,
          (r) =>
            r.packs.length === 0
              ? `No compiled memory packs yet (${r.packsDir}).`
              : r.packs
                  .map(
                    (p) =>
                      `- ${p.label} (${p.filePath}): ${p.count} slip(s)${p.sampleTitles?.length ? ` - ${p.sampleTitles.join('; ')}` : ''}`
                  )
                  .join('\n')
        );
        return 0;
      }
      process.stderr.write(`[slipdex] Unknown packs subcommand "${sub}" (expected sync|list)\n`);
      return 2;
    }

    if (command === 'radar') {
      const { buildMemoryRadar } = await import('../src/radar.mjs');
      const radar = buildMemoryRadar({
        store,
        profileStore,
        cwd: flags.cwd ? String(flags.cwd) : process.cwd(),
        project: flags.project ? String(flags.project) : undefined,
        compact: Boolean(flags.compact),
        ctx,
      });
      writeOut(radar, asJson, (r) => r.markdown);
      return 0;
    }

    if (command === 'stats') {
      writeOut(store.getStats({
        vault: flags.vault ? normalizeVaultName(String(flags.vault)) : undefined,
        ctx,
      }), asJson);
      return 0;
    }

    if (command === 'doctor') {
      const report = store.doctor(isInteractiveHumanTerminal() ? { ...ctx, actor: 'human' } : ctx);
      writeOut(report, asJson);
      return report.ok === false ? 1 : 0;
    }

    return 2;
  } catch (err) {
    if (err instanceof SlipdexError) {
      if (asJson) {
        process.stderr.write(`${JSON.stringify(err.toProblemDetails('cli://slipdex'))}\n`);
      } else {
        process.stderr.write(`[slipdex:${err.code}] ${err.detail || err.message}${err.hint ? ` (${err.hint})` : ''}\n`);
      }
      return err.exitCode || 1;
    }
    process.stderr.write(`[slipdex] ${err?.message || String(err)}\n`);
    return err?.exitCode || 1;
  } finally {
    store.close();
    profileStore.close();
    sealedStore.close();
    if (tempDemoDir) {
      fs.rmSync(tempDemoDir, { recursive: true, force: true });
    }
  }
}

function isCliEntrypoint(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(argv1)).href;
  }
}

const isDirectEntry = isCliEntrypoint(import.meta.url, process.argv[1]);
if (isDirectEntry) {
  runSlipdexCli().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`[slipdex] Fatal error: ${err?.message || String(err)}\n`);
      process.exit(1);
    }
  );
}
