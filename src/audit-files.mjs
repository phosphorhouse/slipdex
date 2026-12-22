import fs from 'node:fs';
import path from 'node:path';
import { SlipdexError, estimateTokens, findSecretFingerprints, foldTurkish, redactSecrets } from './contracts.mjs';

/**
 * The hygiene rules for files that agents read as memory: AGENTS.md, CLAUDE.md, GEMINI.md, other Markdown
 * notes and JSONL exports. Every list item or JSONL row counts as one entry. Nothing is written.
 */

const MEMORY_FILE = /^(?:agents|claude|gemini|memory|wisdom)\.md$|\.jsonl$/i;
const SKIPPED_FOLDERS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'coverage']);
const PLACEHOLDER = /^(?:remember this|test|todo|tbd|fixme|notes?|asdf|hello|wip|placeholder)$/i;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function memoryFiles(target) {
  const resolved = path.resolve(target);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat) throw new SlipdexError('AUDIT_TARGET_NOT_FOUND', `Audit target not found: ${target}`, { status: 404, exitCode: 2 });
  if (stat.isFile()) return [resolved];
  const found = [];
  const pending = [resolved];
  while (pending.length > 0) {
    const folder = pending.pop();
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) pending.push(path.join(folder, entry.name));
      else if (entry.isFile() && MEMORY_FILE.test(entry.name)) found.push(path.join(folder, entry.name));
    }
  }
  return found.sort();
}

function markdownEntries(raw) {
  const entries = [];
  let fenced = false;
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    const item = fenced ? null : /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    const prose = fenced ? '' : line.replace(/`[^`]*`/g, ' ');
    const links = [...prose.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)].map((match) => match[1]);
    entries.push({ line: index + 1, raw: line, text: item ? item[1].trim() : null, links });
  }
  return entries;
}

function jsonEntries(raw) {
  const entries = [];
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      entries.push({ line: index + 1, raw: line, text: null, links: [], invalid: true });
      continue;
    }
    const slip = record?.slip ?? record;
    const text = typeof slip?.text === 'string' ? slip.text.trim() : null;
    const inactive = (slip?.state && slip.state !== 'active') || slip?.supersededBy != null;
    entries.push({ line: index + 1, raw: line, text: inactive ? null : text, slip, links: [] });
  }
  return entries;
}

function words(text) {
  return new Set(foldTurkish(text).match(/[a-z0-9]{3,}/g) || []);
}

function overlap(a, b) {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared || 1);
}

function isMissingLink(link, folder) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith('#') || /[*<>]/.test(link)) return false;
  let target = link.split('#')[0];
  try {
    target = decodeURIComponent(target);
  } catch {
    // intentional: a stray percent sign is part of the file name
  }
  return Boolean(target) && !fs.existsSync(path.resolve(folder, target));
}

/**
 * @param {string} target file or folder
 * @param {{ strict?: boolean }} [options]
 */
export function auditMemoryFiles(target, { strict = false } = {}) {
  const findings = [];
  const files = memoryFiles(target);
  let entriesAudited = 0;
  for (const file of files) {
    const add = (ruleId, severity, line, message, snippet, fix) => findings.push({
      ruleId, severity, source: `${file.replace(/\\/g, '/')}:${line}`, message, snippet: redactSecrets(String(snippet)).slice(0, 140), fix,
    });
    if (fs.statSync(file).size > MAX_FILE_BYTES) {
      add('BRAIN-007', 'warning', 1, 'File is larger than 4 MB and was not read.', path.basename(file), 'Split or shorten this file.');
      continue;
    }
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const seen = [];
    for (const entry of /\.jsonl$/i.test(file) ? jsonEntries(raw) : markdownEntries(raw)) {
      const secrets = findSecretFingerprints(entry.raw);
      if (secrets.length > 0) {
        add('BRAIN-001', 'error', entry.line, `Secret pattern detected (${secrets.map((hit) => `${hit.rule}:sha256=${hit.sha256Prefix}`).join(', ')})`,
          entry.raw, 'Remove the secret from this file and replace the credential.');
      }
      if (entry.invalid) add('BRAIN-002', 'error', entry.line, 'Line is not valid JSON', entry.raw, 'Repair or remove this line.');
      for (const link of entry.links) {
        if (isMissingLink(link, path.dirname(file))) {
          add('BRAIN-006', 'warning', entry.line, `Linked file does not exist: ${link}`, entry.raw.trim(), 'Update or remove the link.');
        }
      }
      if (entry.text === null) continue;
      entriesAudited += 1;
      const isLink = entry.links.length > 0;
      if (!isLink && (PLACEHOLDER.test(entry.text) || entry.text.length < 3)) {
        add('BRAIN-002', 'error', entry.line, 'Placeholder instead of a rule', entry.text, 'Write the rule or remove the line.');
        continue;
      }
      if (entry.slip?.kind === 'gotcha' && !String(entry.slip.fix || '').trim()) {
        add('BRAIN-003', 'warning', entry.line, 'Gotcha without a fix', entry.text, 'Add the verified fix.');
      }
      if (entry.slip?.kind === 'decision' && !String(entry.slip.rationale || '').trim()) {
        add('BRAIN-004', 'warning', entry.line, 'Decision without a reason', entry.text, 'Add the rationale.');
      }
      if (estimateTokens(entry.text) > 500) {
        add('BRAIN-007', 'warning', entry.line, `Long entry (~${estimateTokens(entry.text)} tokens)`, entry.text, 'Split it into separate rules.');
      }
      const own = words(entry.text);
      const twin = own.size >= 4 ? seen.find((other) => overlap(own, other.words) >= 0.85) : null;
      if (twin) add('BRAIN-005', 'warning', entry.line, `Nearly the same as line ${twin.line}`, entry.text, 'Keep one of the two.');
      seen.push({ line: entry.line, words: own });
    }
  }
  const errors = findings.filter((finding) => finding.severity === 'error').length;
  const warnings = findings.length - errors;
  return {
    ok: errors === 0 && (!strict || warnings === 0),
    score: Math.max(0, 100 - errors * 20 - warnings * 4),
    errors,
    warnings,
    target: path.resolve(target).replace(/\\/g, '/'),
    filesAudited: files.map((file) => file.replace(/\\/g, '/')),
    entriesAudited,
    findings,
  };
}
