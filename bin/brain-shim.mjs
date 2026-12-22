#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { runSlipdexCli } from './slipdex.mjs';

const LEGACY_BRAIN_COMMANDS = new Set([
  'remember',
  'gotcha',
  'decision',
  'prefer',
  'supersede',
  'recall',
  'context-pack',
  'taxonomy',
  'radar',
  'audit',
  'audit-stale',
  'handoff',
  'stats',
  'forget',
  'export',
  'export-md',
  'import',
  'help',
]);

/**
 * Translate legacy `brain` v1.1 CLI arguments seamlessly into `slipdex` v0.2.0 flags.
 * @param {string[]} rawArgs
 * @returns {string[]}
 */
export function translateLegacyBrainArgs(rawArgs) {
  const out = [];
  let hasDbOrHome = false;
  let hasFromOrFormat = false;
  const cmd = rawArgs[0] || '';

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = String(rawArgs[i]);
    if (arg === '--db' || arg.startsWith('--db=') || arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      hasDbOrHome = true;
    }
    if (arg === '--from' || arg.startsWith('--from=') || arg === '--format' || arg.startsWith('--format=')) {
      hasFromOrFormat = true;
    }
    if (arg === '--immutable') {
      out.push('--human-verified', '--human');
      continue;
    }
    if (arg === '--pin') {
      out.push('--pinned');
      continue;
    }
    if (arg === '--mutable') {
      // Entries that an agent saves are editable already.
      continue;
    }
    if (arg === '--force-human') {
      out.push('--human');
      continue;
    }
    out.push(arg);
  }

  if (!hasDbOrHome && process.env.BRAIN_DB_PATH) {
    out.push('--db', process.env.BRAIN_DB_PATH);
  }
  if (cmd === 'import' && !hasFromOrFormat) {
    out.push('--from', 'native-jsonl');
  }
  if (cmd === 'export' && !hasFromOrFormat) {
    out.push('--format', 'native-jsonl');
  }
  return out;
}

function isQuietShimCall(rawArgs) {
  if (process.env.SLIPDEX_QUIET_SHIM === '1') {
    return true;
  }
  return Array.isArray(rawArgs) && rawArgs.some((arg) => {
    const token = String(arg);
    return (
      token === '--json' ||
      token === '--quiet' ||
      token === '-q' ||
      token.startsWith('--json=') ||
      token.startsWith('--quiet=')
    );
  });
}

export async function runBrainShim(rawArgs = process.argv.slice(2)) {
  if (!isQuietShimCall(rawArgs)) {
    process.stderr.write('[slipdex] Deprecation notice: "brain" is deprecated; migrate to "slipdex" (run "slipdex migrate-v1").\n');
  }
  const first = rawArgs[0] || '';
  if (first && !first.startsWith('-') && !LEGACY_BRAIN_COMMANDS.has(first)) {
    process.stderr.write(`[slipdex] Legacy "brain" shim supports v1.1 commands only; run "slipdex ${first}" directly.\n`);
    return 2;
  }
  const translated = translateLegacyBrainArgs(rawArgs);
  return runSlipdexCli(translated);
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
  runBrainShim().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`[slipdex] Fatal shim error: ${err?.message || String(err)}\n`);
      process.exit(1);
    }
  );
}
