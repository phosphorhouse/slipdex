import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  SlipdexError,
  estimateTokens,
  findSecretFingerprints,
  normalizeMemoryLanguage,
  readSlipdexConfig,
  redactValueDeep,
  resolveDataPaths,
  slugifyProject,
} from './contracts.mjs';
import { classifyIngest } from './classifier.mjs';
import { createLeaseManager } from './leases.mjs';
import { listMemoryPackIndex } from './packs.mjs';
import { createProfileStore } from './profile.mjs';
import { createSealedStore } from './sealed.mjs';
import { createSlipdexStore } from './store.mjs';

const MAX_RADAR_TOKENS = 540;
const MAX_COMPACT_RADAR_TOKENS = 140;
const POOLMUX_TAG_KINDS = new Map([
  ['decision', 'decision'], ['contract', 'decision'], ['approve', 'decision'],
  ['blocker', 'gotcha'], ['finding', 'gotcha'], ['gotcha', 'gotcha'],
  ['milestone', 'fact'], ['done', 'fact'], ['handoff', 'fact'],
]);
const POOLMUX_MARKER_KINDS = new Map([
  ['decision', 'decision'], ['gotcha', 'gotcha'], ['milestone', 'fact'], ['contract', 'decision'],
]);
const MAX_BOARD_LINE_BYTES = 1024 * 1024;
const READONLY_SUBAGENT_TYPES = new Set([
  'research',
  'browser',
  'image-generator',
  'explore',
  'readonly',
  'read-only',
]);
const READONLY_ROLE_TOKENS = [
  'critic',
  'research',
  'readonly',
  'read-only',
  'verifier',
  'auditor',
];
const GENERIC_FOLDER_NAMES = new Set([
  'desktop',
  'documents',
  'downloads',
  'onedrive',
  'users',
  'home',
  'tmp',
  'temp',
  'workspace',
  'projects',
  'repos',
  'src',
]);

/**
 * Detect whether `cwd` lives inside an actual project repository (up to 4 parent levels).
 * Returns `null` for home directories, Desktop roots, or non-project scratch folders.
 *
 * @param {string} [cwd]
 * @returns {{ projectSlug: string | null, repoRoot: string | null }}
 */
export function detectWorkspaceProject(cwd = process.cwd()) {
  if (!cwd || typeof cwd !== 'string') {
    return { projectSlug: null, repoRoot: null };
  }
  let cur;
  try {
    cur = path.resolve(cwd);
  } catch {
    return { projectSlug: null, repoRoot: null };
  }
  const home = path.resolve(os.homedir());
  for (let depth = 0; depth <= 4; depth += 1) {
    if (cur === home || path.dirname(cur) === cur) break;
    const hasGit = fs.existsSync(path.join(cur, '.git'));
    const pkgPath = path.join(cur, 'package.json');
    const hasPkg = fs.existsSync(pkgPath);
    const hasCargo = fs.existsSync(path.join(cur, 'Cargo.toml'));
    const hasGoMod = fs.existsSync(path.join(cur, 'go.mod'));
    const hasPyproject = fs.existsSync(path.join(cur, 'pyproject.toml'));

    if (hasGit || hasPkg || hasCargo || hasGoMod || hasPyproject) {
      let candidateName = path.basename(cur);
      if (hasPkg) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
          if (typeof pkg?.name === 'string' && pkg.name.trim()) {
            candidateName = pkg.name.trim().replace(/^@[^/]+\//, '');
          }
        } catch {
          // intentional: fall back to directory basename on malformed package.json
          candidateName = path.basename(cur);
        }
      }
      const lowerBase = candidateName.toLowerCase();
      if (GENERIC_FOLDER_NAMES.has(lowerBase)) {
        return { projectSlug: null, repoRoot: null };
      }
      try {
        const slug = slugifyProject(candidateName);
        if (slug && slug !== 'global') {
          return { projectSlug: slug, repoRoot: cur };
        }
      } catch {
        return { projectSlug: null, repoRoot: null };
      }
    }
    cur = path.dirname(cur);
  }
  return { projectSlug: null, repoRoot: null };
}

function truncateClean(text, maxChars = 92) {
  const oneLine = String(text || '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function boardError(message) {
  return new SlipdexError('INVALID_POOLMUX_BOARD', message, { status: 422, exitCode: 2 });
}

function localBoardPath(raw) {
  if (typeof raw !== 'string' || !raw.trim() || /^[\\/]{2}/.test(raw.trim())) {
    throw boardError('Poolmux board paths must be local.');
  }
  const resolved = path.resolve(raw);
  if (/^[\\/]{2}/.test(resolved)) throw boardError('Poolmux board paths must be local.');
  return resolved;
}

function withBoardFile(file, fn) {
  const check = () => {
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw boardError('Poolmux team board or roster was not found.');
      }
      throw error;
    }
    if (!stat.isFile() || stat.nlink !== 1 || path.relative(file, fs.realpathSync.native(file)) !== '') {
      throw boardError('Poolmux board files must be regular files outside symlinked paths.');
    }
    return stat;
  };
  check();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const actual = fs.fstatSync(fd);
    const expected = check();
    if (actual.ino !== expected.ino || actual.dev !== expected.dev) throw boardError('Poolmux board changed while opening.');
    return fn(fd, actual.size);
  } finally {
    fs.closeSync(fd);
  }
}

function readBoardRoster(file, team) {
  return withBoardFile(file, (fd, size) => {
    if (size > MAX_BOARD_LINE_BYTES) throw boardError('Poolmux roster is too large.');
    let roster;
    try {
      roster = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw boardError('Poolmux roster is not valid JSON.');
    }
    if (roster?.slug !== team ||
        (roster.boardBytes !== undefined && (!Number.isSafeInteger(roster.boardBytes) || roster.boardBytes < 0))) {
      throw boardError('Poolmux roster does not match the requested team or has an invalid board size.');
    }
    return roster;
  });
}

function* poolmuxBoardEntries(fd, size, cursor, limit, committed) {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let remainder = Buffer.alloc(0);
  let previousSeq = cursor.lastSeq;
  let emitted = 0;
  function parseLine(line) {
    if (line.length > MAX_BOARD_LINE_BYTES) throw boardError('Poolmux board entry is too large.');
    const raw = line.toString('utf8').trim();
    if (!raw) return null;
    let entry;
    try {
      entry = JSON.parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw boardError('Poolmux board contains invalid JSON.');
    }
    if (!Number.isSafeInteger(entry?.seq) || entry.seq <= previousSeq) {
      throw boardError('Poolmux board sequence numbers must be positive and increasing.');
    }
    previousSeq = entry.seq;
    return entry;
  }

  for (let offset = cursor.byteOffset; offset < size;) {
    const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
    if (!count) throw boardError('Poolmux board changed while reading.');
    offset += count;
    const bytes = Buffer.concat([remainder, chunk.subarray(0, count)]);
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      const entry = parseLine(bytes.subarray(start, end));
      start = end + 1;
      if (!entry) continue;
      yield { entry, byteOffset: offset - bytes.length + start };
      if (++emitted === limit) return;
    }
    remainder = bytes.subarray(start);
    if (remainder.length > MAX_BOARD_LINE_BYTES) throw boardError('Poolmux board entry is too large.');
  }
  if (remainder.length) {
    if (committed) throw boardError('Poolmux roster points to an incomplete board entry.');
    const entry = parseLine(remainder);
    if (entry) yield { entry, byteOffset: size };
  }
}

function sharedBoardEntry(entry, vault, domain) {
  const result = { seq: entry.seq };
  const tag = typeof entry.tag === 'string' ? entry.tag.toLowerCase() : '';
  const text = typeof entry.text === 'string' ? entry.text.trim() : '';
  const marker = /\[(decision|gotcha|milestone|contract)\]/i.exec(text)?.[1].toLowerCase();
  const kind = POOLMUX_TAG_KINDS.get(tag) ?? POOLMUX_MARKER_KINDS.get(marker);
  // Direct messages (including subagent-to-parent handoffs) are not shared project memory.
  if (!kind || text.length < 20 || tag === 'join' || (entry.to !== undefined && entry.to !== 'all')) return result;
  if (findSecretFingerprints(text).length) return { ...result, skippedSecret: true };
  const input = {
    kind, domain,
    text: text.replace(/\s+/gu, ' ').slice(0, 16000),
    tags: ['poolmux-board', `poolmux-${POOLMUX_TAG_KINDS.has(tag) ? tag : marker}`],
    skipConflictCheck: true,
  };
  if (classifyIngest({ ...input, targetVault: vault }).action !== 'allow') return result;
  return { ...result, input };
}

export function syncPoolmuxBoardToSlipdex(store, {
  team, boardPath = null, project = null, homeDir = null, dryRun = false, limit = 100, ctx = {},
  env = ctx.env ?? process.env,
} = {}) {
  if (typeof team !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,47}$/.test(team) || team.endsWith('.') ||
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(team)) {
    throw boardError('Poolmux team must be a valid team slug.');
  }
  if (!Number.isSafeInteger(limit) || limit < 1) throw boardError('Poolmux sync limit must be a positive integer.');
  if (findSecretFingerprints(project ?? '').length || findSecretFingerprints(team).length) {
    throw boardError('Poolmux team and project identifiers cannot contain credential material.');
  }
  const projectSlug = slugifyProject(project ?? team);
  const vault = projectSlug === 'global' ? 'engineering' : `project:${projectSlug}`;
  const domain = project && projectSlug !== 'global' ? projectSlug.slice(0, 48) : 'engineering';
  const file = boardPath === null
    ? path.join(localBoardPath(homeDir ?? (env.POOLMUX_HOME || os.homedir())), '.poolmux', 'teams', team, 'board.jsonl')
    : localBoardPath(boardPath);
  const rosterFile = path.join(path.dirname(file), 'roster.json');
  const roster = boardPath === null || (path.basename(file) === 'board.jsonl' && fs.lstatSync(rosterFile, { throwIfNoEntry: false }))
    ? readBoardRoster(rosterFile, team)
    : null;

  const stats = withBoardFile(file, (fd, size) => {
    if (roster?.boardBytes > size) throw boardError('Poolmux board is shorter than its committed size.');
    return store.applyPoolmuxBoardBatch({ team, vault, dryRun }, function* (cursor) {
      for (const { entry, byteOffset } of poolmuxBoardEntries(fd, roster?.boardBytes ?? size, cursor, limit, roster?.boardBytes !== undefined)) {
        yield { ...sharedBoardEntry(entry, vault, domain), byteOffset };
      }
    }, ctx);
  });
  const published = dryRun || !(stats.ingested > 0)
    ? { ok: false, warnings: [] }
    : store.resyncAllOpenPacks(ctx, { forceImmediate: true });
  return {
    ok: true, team, project: projectSlug, ...stats, packUpdated: published.ok,
    ...(published.warnings.length ? { warnings: published.warnings } : {}),
  };
}

function resolveSafeTimeZone(rawTz) {
  const candidate = String(rawTz || '').trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

function formatLocalTime(nowMs, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(new Date(nowMs));
  const map = Object.create(null);
  for (const part of parts) {
    map[part.type] = part.value;
  }
  const weekday = map.weekday || 'Day';
  const year = map.year || '1970';
  const month = map.month || '01';
  const day = map.day || '01';
  const hour = map.hour === '24' ? '00' : (map.hour || '00');
  const minute = map.minute || '00';
  return `${weekday} ${year}-${month}-${day} ${hour}:${minute} (${timeZone})`;
}

function formatElapsedAgo(nowMs, targetMs) {
  const diffMs = Math.max(0, Number(nowMs) - Number(targetMs || nowMs));
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function findRecentOpenPulse({ store, taxonomy, handoff, projectSlug, visibleVaults, nowMs, ctx }) {
  let best = null;

  if (handoff?.goal) {
    const parsedHandoffTs = handoff.updatedAt ? Date.parse(String(handoff.updatedAt)) : NaN;
    best = {
      ts: Number.isFinite(parsedHandoffTs) ? parsedHandoffTs : 0,
      scope: projectSlug || 'global',
      title: truncateClean(handoff.goal, 72),
    };
  }

  if (taxonomy.totalActive > 0 && store?.paths && fs.existsSync(store.paths.catalogPath)) {
    const effectiveCtx = {
      actor: 'agent',
      sessionId: ctx.sessionId,
      harness: ctx.harness,
      offTheRecord: Boolean(ctx.offTheRecord),
    };
    const openVaults = (store.listVaults({ includeSealed: false, sessionContext: effectiveCtx, ctx: effectiveCtx }) || [])
      .filter(
        (v) =>
          v &&
          visibleVaults.includes(v.name) &&
          !v.locked &&
          v.mode === 'read-write' &&
          v.encryptionTier === 'open' &&
          v.name !== 'sealed-journal' &&
          v.name !== 'personal-profile'
      );

    const listOpenItemsSafe = (vaultName) => {
      try {
        const listed = store.listSlips({
          vault: vaultName,
          state: 'active',
          includeExpired: false,
          order: 'recent',
          limit: 1,
          ctx: effectiveCtx,
        });
        return listed.items || [];
      } catch {
        return [];
      }
    };

    for (const v of openVaults) {
      for (const s of listOpenItemsSafe(v.name)) {
        const ts = Number(s.updatedAt || s.createdAt || 0);
        if (!best || ts > best.ts) {
          const scope = v.name.startsWith('project:')
            ? v.name.slice('project:'.length)
            : String(s.domain || 'general');
          best = {
            ts,
            scope,
            title: truncateClean(s.title || s.text || 'Untitled slip', 72),
          };
        }
      }
    }
  }

  if (!best) return null;
  const elapsed = best.ts > 0 ? formatElapsedAgo(nowMs, best.ts) : 'recently';
  return {
    elapsed,
    scope: best.scope,
    title: best.title,
    timestamp: best.ts || null,
    line: `Recent pulse: ${elapsed} in ${best.scope}: "${best.title}"`,
  };
}

/**
 * Compile a compact (<= 380 token), zero-write Ambient Session Radar combining:
 * 1. Local time & timezone
 * 2. Consented Shared Identity (`card_enabled = 1` & `share_with_agents = 1` only)
 * 3. Recent pulse across open vaults & active handoff
 * 4. Top pinned core preferences & active workspace project
 * 5. Compiled `read_file` memory packs & existing domain taxonomy
 */
export function buildMemoryRadar({
  store,
  profileStore,
  cwd = process.cwd(),
  project,
  memoryLanguage: explicitMemoryLanguage,
  now = Date.now(),
  timeZone,
  maxPrefs = 4,
  maxDomains = 12,
  maxTags = 12,
  maxPacks = 10,
  compact = false,
  ctx = {},
} = {}) {
  // Whoever asks, this is the text for an agent that works in this one project.
  ctx = { ...ctx, actor: 'agent', projects: [] };
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const defaultSystemTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const resolvedTimeZone = resolveSafeTimeZone(timeZone || defaultSystemTz);
  const localTime = formatLocalTime(nowMs, resolvedTimeZone);

  const memoryLanguage = explicitMemoryLanguage
    ? normalizeMemoryLanguage(explicitMemoryLanguage)
    : readSlipdexConfig({ dataDir: store?.paths?.dataRoot }).memoryLanguage;
  const detected = project
    ? { projectSlug: slugifyProject(project), repoRoot: cwd ? path.resolve(cwd) : null }
    : detectWorkspaceProject(cwd);
  const projectSlug = detected.projectSlug && detected.projectSlug !== 'global' ? detected.projectSlug : null;

  const sharedProfileRaw = profileStore?.getAgentProjection?.({
    offTheRecord: Boolean(ctx.offTheRecord),
    sessionId: ctx.sessionId,
  }) ?? null;
  const sharedProfile =
    sharedProfileRaw && typeof sharedProfileRaw === 'object' && Object.keys(sharedProfileRaw).length > 0
      ? redactValueDeep(sharedProfileRaw)
      : null;

  const hasCatalog = store?.paths?.catalogPath ? fs.existsSync(store.paths.catalogPath) : true;
  const taxonomy = hasCatalog
    ? store.getTaxonomy({
        project: projectSlug || undefined,
        topTagsLimit: maxTags,
        ctx,
      })
    : {
        totalActive: 0,
        totalRevisions: 0,
        vaults: [],
        domains: [],
        projects: [],
        kinds: [],
        topTags: [],
      };

  // An agent in this project may see these vaults, and nothing of other projects.
  const visibleVaults = hasCatalog ? store.readableVaultNames({ project: projectSlug, ctx }) : [];
  const projectVault = projectSlug && taxonomy.vaults.some((v) => v.name === `project:${projectSlug}`)
    ? `project:${projectSlug}`
    : null;

  // Collect up to `maxPrefs` pinned preferences (read-only, zero disk creation when empty)
  let pinnedPreferences = [];
  if (hasCatalog && taxonomy.totalActive > 0 && maxPrefs > 0) {
    try {
      const listed = store.listSlips({
        vault: 'engineering',
        state: 'active',
        kind: 'preference',
        pinned: true,
        includeExpired: false,
        order: 'recent',
        limit: maxPrefs,
        ctx,
      });
      pinnedPreferences = (listed.items || [])
        .map((s) => ({
          id: s.id,
          domain: s.domain,
          text: truncateClean(s.text, 80),
        }));
    } catch {
      // intentional: engineering vault may be gated by user policy
      pinnedPreferences = [];
    }
  }

  // What this repository pinned, of any kind: a pinned gotcha matters as much here as a preference.
  let pinnedForProject = [];
  if (projectVault) {
    try {
      pinnedForProject = store
        .listSlips({ vault: projectVault, state: 'active', pinned: true, includeExpired: false, order: 'recent', limit: 3, ctx })
        .items.map((s) => ({ id: s.id, kind: s.kind, text: truncateClean(s.text, 80) }));
    } catch {
      // intentional: the project vault may be gated by user policy
      pinnedForProject = [];
    }
  }

  let handoff = null;
  if (projectSlug) {
    try {
      const found = store.handoffShow(projectSlug);
      if (found && found.found !== false && found.handoff) {
        handoff = {
          project: projectSlug,
          updatedAt: found.handoff.updatedAt || null,
          goal: truncateClean(found.handoff.goal || found.handoff.summary || '', 96),
          next: Array.isArray(found.handoff.next) ? found.handoff.next.slice(0, 3) : [],
        };
      }
    } catch {
      handoff = null;
    }
  }

  const recentPulse = compact
    ? null
    : findRecentOpenPulse({
        store,
        taxonomy,
        handoff,
        projectSlug,
        visibleVaults,
        nowMs,
        ctx,
      });

  const packs = listMemoryPackIndex({
    store,
    vaults: visibleVaults,
    maxPacks,
    maxTitlesPerPack: compact ? 1 : 3,
    firstVault: projectVault,
    ctx,
  });

  if (compact) {
    const packsDirLabel = String(store?.paths?.packsDir || '').replace(/\\/g, '/');
    const compactFooter = `Write: \`slipdex prefer|gotcha|decision|remember\` (${projectSlug ? `\`--project ${projectSlug}\`` : 'reuse domain'})`;
    const compactLines = ['[Slipdex Memory Radar (compact)]', `Local time: ${localTime}`];
    if (projectSlug) {
      compactLines.push(`Project: ${projectSlug}`);
    }

    const tokenCountOf = (lines) => estimateTokens(lines.join('\n'));
    const reserveForPacksAndFooter = estimateTokens(compactFooter) + 28;
    const budgetForHeader = Math.max(40, MAX_COMPACT_RADAR_TOKENS - reserveForPacksAndFooter);

    if (sharedProfile) {
      const compactIdentity = truncateClean(JSON.stringify(sharedProfile), 64);
      const candidateLine = `Identity: ${compactIdentity}`;
      if (tokenCountOf([...compactLines, candidateLine]) <= budgetForHeader) {
        compactLines.push(candidateLine);
      }
    }
    if (pinnedPreferences.length > 0) {
      const pinItems = [];
      for (const p of pinnedPreferences.slice(0, 3)) {
        const part = `[${p.domain}] ${truncateClean(p.text, 34)}`;
        const candidateLine = `Pinned: ${[...pinItems, part].join(' | ')}`;
        if (pinItems.length > 0 && tokenCountOf([...compactLines, candidateLine]) > budgetForHeader) break;
        pinItems.push(part);
      }
      if (pinItems.length > 0) {
        compactLines.push(`Pinned: ${pinItems.join(' | ')}`);
      }
    }

    const domainBudget = Math.max(16, MAX_COMPACT_RADAR_TOKENS - estimateTokens(compactFooter) - 22);
    if (taxonomy.domains.length > 0) {
      const domParts = [];
      for (const d of taxonomy.domains.slice(0, 8)) {
        const part = `${d.domain}(${d.count})`;
        const candidateLine = `Domains: ${[...domParts, part].join(', ')}`;
        if (domParts.length > 0 && tokenCountOf([...compactLines, candidateLine]) > domainBudget) break;
        domParts.push(part);
      }
      compactLines.push(`Domains: ${domParts.join(', ')}`);
    } else {
      compactLines.push('Domains: none yet');
    }

    // Factor packsDir once so compact output fits strictly inside MAX_COMPACT_RADAR_TOKENS (140)
    if (packs.length > 0) {
      const prefix = `Packs (read_file in ${packsDirLabel}): `;
      const chosenFiles = [];
      for (const p of packs) {
        const packFile = p.fileName || path.basename(String(p.filePath || ''));
        if (!packFile) continue;
        const nextFiles = [...chosenFiles, packFile];
        const remaining = packs.length - nextFiles.length;
        const suffix = remaining > 0 ? ` (+${remaining})` : '';
        const candidateLine = `${prefix}${nextFiles.join(', ')}${suffix}`;
        if (chosenFiles.length > 0 && tokenCountOf([...compactLines, candidateLine, compactFooter]) > MAX_COMPACT_RADAR_TOKENS) {
          break;
        }
        chosenFiles.push(packFile);
      }
      const remaining = packs.length - chosenFiles.length;
      const suffix = remaining > 0 ? ` (+${remaining})` : '';
      compactLines.push(`${prefix}${chosenFiles.join(', ')}${suffix}`);
    } else {
      compactLines.push(`Packs (read_file): none yet (${packsDirLabel})`);
    }
    compactLines.push(compactFooter);

    // Hard cap safeguard: if an extremely long filesystem path pushed tokens > MAX_COMPACT_RADAR_TOKENS, trim optional Identity line first
    if (tokenCountOf(compactLines) > MAX_COMPACT_RADAR_TOKENS) {
      const idIdx = compactLines.findIndex((l) => l.startsWith('Identity:'));
      if (idIdx >= 0) compactLines.splice(idIdx, 1);
    }

    const compactRaw = compactLines.join('\n').replace(/[\u2013\u2014]/g, '-');
    const compactMarkdown = redactValueDeep(compactRaw);
    return {
      compact: true,
      projectSlug,
      memoryLanguage,
      localTime,
      timeZone: resolvedTimeZone,
      sharedProfile,
      recentPulse: null,
      pinnedPreferences,
      handoff,
      packs,
      taxonomy,
      estimatedTokens: estimateTokens(compactMarkdown),
      markdown: compactMarkdown,
    };
  }

  const headerLines = [
    '[Slipdex Memory Radar]',
    `Local time: ${localTime}`,
  ];
  if (sharedProfile) {
    headerLines.push(`Shared identity: ${JSON.stringify(sharedProfile)}`);
  }
  // The handoff has its own line below.
  if (recentPulse && !(handoff && recentPulse.title === truncateClean(handoff.goal, 72))) {
    headerLines.push(recentPulse.line);
  }
  if (pinnedPreferences.length > 0) {
    headerLines.push(`Pinned preferences: ${pinnedPreferences.map((p) => `[${p.domain}] ${p.text}`).join(' | ')}`);
  }
  if (projectSlug) {
    const projVault = taxonomy.vaults.find((v) => v.name === `project:${projectSlug}`);
    const countLabel = projVault ? `${projVault.activeCount} slips` : 'new repo';
    const nextStep = handoff?.next?.[0] ? ` | Next: ${truncateClean(handoff.next[0], 72)}` : '';
    const handoffPart = handoff?.goal ? ` | Last handoff: "${handoff.goal}"${nextStep}` : '';
    headerLines.push(`Active project: ${projectSlug} (${countLabel})${handoffPart}`);
    if (pinnedForProject.length > 0) {
      headerLines.push(`Pinned for ${projectSlug}: ${pinnedForProject.map((p) => `[${p.kind}] ${p.text}`).join(' | ')}`);
    }
  }

  const domainSummary = taxonomy.domains.length > 0
    ? taxonomy.domains.slice(0, maxDomains).map((d) => `${d.domain}(${d.count})`).join(', ')
    : 'none yet';
  headerLines.push(`Domains: ${domainSummary}`);

  const footerLines = [];
  if (memoryLanguage === 'en') {
    footerLines.push('Memory language: en (English slips/queries; add native alias tags)');
  } else {
    const langDesc = memoryLanguage === 'native' ? 'user chat language' : memoryLanguage;
    footerLines.push(`Memory language: ${memoryLanguage} (store & query in ${langDesc})`);
  }
  footerLines.push(
    `Write: \`slipdex prefer|gotcha|decision|remember\` (reuse domain; ${projectSlug ? `\`--project ${projectSlug}\`` : '`--project <slug>` in repos'}; user routine/role/focus -> \`profile\` candidate)`
  );

  const packLines = [];
  const packsDirLabel = String(store?.paths?.packsDir || '').replace(/\\/g, '/');
  if (packs.length === 0) {
    packLines.push(`Memory packs (read via read_file when relevant): none yet (${packsDirLabel})`);
  } else {
    packLines.push(`Memory packs (read via read_file when relevant) in ${packsDirLabel}/:`);
    const baseTokens = estimateTokens([...headerLines, ...packLines, ...footerLines].join('\n'));
    let tokenBudgetLeft = Math.max(24, MAX_RADAR_TOKENS - baseTokens - 6);
    let includedPacks = 0;

    for (const p of packs) {
      const previewTitles = (p.sampleTitles || [])
        .slice(0, 2)
        .map((t) => truncateClean(t, 38))
        .join('; ');
      const line = `- ${path.posix.basename(p.filePath)}: ${p.count} slip(s)${previewTitles ? ` - ${previewTitles}` : ''}`;
      const lineCost = estimateTokens(line) + 1;
      if (includedPacks > 0 && lineCost > tokenBudgetLeft) {
        break;
      }
      packLines.push(line);
      tokenBudgetLeft -= lineCost;
      includedPacks += 1;
    }

    if (includedPacks < packs.length) {
      packLines.push(`- ...+${packs.length - includedPacks} more pack(s) via \`slipdex packs list\``);
    }
  }

  const rawMarkdown = [...headerLines, ...packLines, ...footerLines]
    .join('\n')
    .replace(/[\u2013\u2014]/g, '-');
  const markdown = redactValueDeep(rawMarkdown);

  return {
    projectSlug,
    memoryLanguage,
    localTime,
    timeZone: resolvedTimeZone,
    sharedProfile,
    recentPulse: recentPulse
      ? { elapsed: recentPulse.elapsed, scope: recentPulse.scope, title: recentPulse.title, timestamp: recentPulse.timestamp }
      : null,
    pinnedPreferences,
    pinnedForProject,
    handoff,
    packs,
    taxonomy,
    estimatedTokens: estimateTokens(markdown),
    markdown,
  };
}

/**
 * Detect read-only subagent invocations so PreInvocation never nudges agents lacking write tools.
 * @param {Record<string, any>} [payload]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function isReadOnlySubagentHook(payload = {}, env = process.env) {
  const subType = String(
    payload?.subagentType || payload?.agentType || env?.ANTIGRAVITY_SUBAGENT_TYPE || ''
  )
    .trim()
    .toLowerCase();
  if (subType && READONLY_SUBAGENT_TYPES.has(subType)) {
    return true;
  }

  const roleText = String(payload?.role || payload?.agentRole || '').toLowerCase();
  if (roleText && READONLY_ROLE_TOKENS.some((tok) => roleText.includes(tok))) {
    return true;
  }

  if (Array.isArray(payload?.availableTools)) {
    const names = new Set(
      payload.availableTools.map((item) =>
        typeof item === 'string' ? item.trim() : String(item?.name || item?.toolName || '').trim()
      )
    );
    if (!names.has('run_command') && !names.has('slipdex_remember')) {
      return true;
    }
  }

  return false;
}

function computePromptHash(payload) {
  const hasPromptField =
    Boolean(payload && typeof payload === 'object') &&
    (Object.hasOwn(payload, 'lastUserInput') || Object.hasOwn(payload, 'prompt'));
  const rawInput =
    typeof payload?.lastUserInput === 'string' && payload.lastUserInput.trim()
      ? payload.lastUserInput.trim()
      : typeof payload?.prompt === 'string' && payload.prompt.trim()
        ? payload.prompt.trim()
        : '';
  return {
    hasPromptField,
    promptHash: rawInput ? crypto.createHash('sha256').update(rawInput, 'utf8').digest('hex') : null,
  };
}

function formatHookSystemInjection(messageText, isClaudeCode, claudeEventName) {
  if (isClaudeCode) {
    return {
      hookSpecificOutput: {
        hookEventName: claudeEventName,
        additionalContext: messageText,
      },
    };
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: messageText,
        },
      },
    ],
  };
}

/**
 * Execute a fast, fail-open lifecycle hook
 * for Antigravity (`hooks.json`) and Claude Code (`settings.json`).
 */
export function runLifecycleHook({
  event,
  stdinText = '',
  harnessOverride,
  project,
  offTheRecord = false,
  dataDir,
  dbPath,
  env = process.env,
} = {}) {
  try {
    let payload = {};
    if (typeof stdinText === 'string' && stdinText.trim()) {
      try {
        const parsed = JSON.parse(stdinText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed;
        }
      } catch {
        // intentional: malformed hook stdin falls back to empty payload
        payload = {};
      }
    }

    const isClaudeCode =
      harnessOverride === 'claude-code' ||
      (harnessOverride !== 'antigravity' && (Object.hasOwn(payload, 'hook_event_name') || Object.hasOwn(payload, 'session_id')));
    const harness = isClaudeCode ? 'claude-code' : 'antigravity';
    const sessionId = String(
      payload.conversationId || payload.session_id || env.ANTIGRAVITY_CONVERSATION_ID || env.CLAUDE_SESSION_ID || 'hook-session'
    ).slice(0, 128);
    const cwd = String(
      payload.cwd || (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) || process.cwd()
    );
    const { hasPromptField, promptHash } = computePromptHash(payload);

    const paths = resolveDataPaths({ dataDir, dbPath, env });
    const leaseManager = createLeaseManager({ dataDir: paths.dataRoot, dbPath, env });
    const isOtr =
      offTheRecord ||
      String(env.SLIPDEX_OFF_THE_RECORD || '') === '1' ||
      Boolean(leaseManager.isOffTheRecord(undefined, { sessionId, env }));
    const hookCtx = { actor: 'agent', sessionId, harness, offTheRecord: isOtr };
    const profileStore = createProfileStore({ dataDir: paths.dataRoot, dbPath, env, leaseManager });
    const sealedStore = createSealedStore({ dataDir: paths.dataRoot, dbPath, env, leaseManager });
    const store = createSlipdexStore({
      dataDir: paths.dataRoot,
      dbPath,
      env,
      leaseManager,
      profileStore,
      sealedStore,
    });

    try {
      const normalizedEvent = String(event || '').trim().toLowerCase();
      const hasCatalog = fs.existsSync(paths.catalogPath);

      if (normalizedEvent === 'project-pulse') {
        if (isOtr || !hasCatalog) return {};
        const requestedProject = project ?? payload.project ?? detectWorkspaceProject(cwd).projectSlug;
        if (typeof requestedProject !== 'string' || !requestedProject) return {};
        const slug = slugifyProject(requestedProject);
        const [index] = listMemoryPackIndex({ store, project: slug, maxPacks: 1, ctx: hookCtx });
        const { activeBlockers = 0, activeDecisions = 0, ...pack } = index ?? {};
        return {
          project: slug,
          activeBlockers,
          activeDecisions,
          pack: index ? pack : null,
        };
      }

      if (normalizedEvent === 'session-start' || normalizedEvent === 'sessionstart') {
        const isPostCompact = String(payload.source || '').trim().toLowerCase() === 'compact';
        const radar = buildMemoryRadar({
          store,
          profileStore,
          cwd,
          compact: isPostCompact,
          ctx: hookCtx,
        });

        if (!isOtr && hasCatalog) {
          leaseManager.upsertHookSessionState(
            sessionId,
            {
              radarInjected: true,
              baselineRevisions: radar.taxonomy.totalRevisions,
              lastNudgedInvocation: 0,
              userTurnCount: promptHash ? 1 : 0,
              lastPromptHash: promptHash,
              updatedAt: Date.now(),
            },
            { sessionId, env, offTheRecord: isOtr }
          );
        }

        return formatHookSystemInjection(radar.markdown, isClaudeCode, 'SessionStart');
      }

      if (
        normalizedEvent === 'pre-compact' ||
        normalizedEvent === 'precompact' ||
        normalizedEvent === 'post-compact' ||
        normalizedEvent === 'postcompact' ||
        normalizedEvent === 'compact'
      ) {
        if (isReadOnlySubagentHook(payload, env)) {
          return {};
        }
        const compactRadar = buildMemoryRadar({
          store,
          profileStore,
          cwd,
          compact: true,
          ctx: hookCtx,
        });
        const hookEventName = normalizedEvent.startsWith('post') ? 'PostCompact' : 'PreCompact';
        return formatHookSystemInjection(compactRadar.markdown, isClaudeCode, hookEventName);
      }

      if (
        normalizedEvent === 'pre-invocation' ||
        normalizedEvent === 'preinvocation' ||
        normalizedEvent === 'user-prompt-submit' ||
        normalizedEvent === 'userpromptsubmit'
      ) {
        if (isOtr) {
          return {};
        }

        const prev = (hasCatalog ? leaseManager.getHookSessionState(sessionId) : null) || {
          radarInjected: false,
          baselineRevisions: null,
          lastNudgedInvocation: 0,
          userTurnCount: 0,
          lastPromptHash: null,
        };

        // Compaction recovery signal inside PreInvocation / UserPromptSubmit -> re-inject compact radar
        const compactedSignal =
          payload.compacted === true ||
          String(payload.source || '').trim().toLowerCase() === 'compact';
        if (compactedSignal) {
          if (isReadOnlySubagentHook(payload, env)) {
            return {};
          }
          const compactRadar = buildMemoryRadar({
            store,
            profileStore,
            cwd,
            compact: true,
            ctx: hookCtx,
          });
          if (hasCatalog && !prev.radarInjected) {
            leaseManager.upsertHookSessionState(
              sessionId,
              {
                radarInjected: true,
                baselineRevisions: compactRadar.taxonomy.totalRevisions,
                lastNudgedInvocation: prev.lastNudgedInvocation || 0,
                userTurnCount: prev.userTurnCount || 0,
                lastPromptHash: promptHash ?? prev.lastPromptHash ?? null,
                updatedAt: Date.now(),
              },
              { sessionId, env, offTheRecord: isOtr }
            );
          }
          return formatHookSystemInjection(compactRadar.markdown, isClaudeCode, 'UserPromptSubmit');
        }

        // Mid-session zero-restart activation: session missed SessionStart -> inject Radar once!
        if (!prev.radarInjected) {
          const radar = buildMemoryRadar({
            store,
            profileStore,
            cwd,
            ctx: hookCtx,
          });
          const initialTurnCount = promptHash
            ? (promptHash !== prev.lastPromptHash ? (prev.userTurnCount || 0) + 1 : Math.max(1, prev.userTurnCount || 0))
            : (prev.userTurnCount || 0);
          if (hasCatalog) {
            leaseManager.upsertHookSessionState(
              sessionId,
              {
                radarInjected: true,
                baselineRevisions: radar.taxonomy.totalRevisions,
                lastNudgedInvocation: prev.lastNudgedInvocation || 0,
                userTurnCount: initialTurnCount,
                lastPromptHash: promptHash ?? prev.lastPromptHash ?? null,
                updatedAt: Date.now(),
              },
              { sessionId, env, offTheRecord: isOtr }
            );
          }
          return formatHookSystemInjection(radar.markdown, isClaudeCode, 'UserPromptSubmit');
        }

        const promptChanged = Boolean(promptHash && promptHash !== prev.lastPromptHash);
        const userTurnCount = promptChanged ? (prev.userTurnCount || 0) + 1 : (prev.userTurnCount || 0);
        const nextPromptHash = promptHash ?? prev.lastPromptHash ?? null;

        if (promptChanged && hasCatalog) {
          leaseManager.upsertHookSessionState(
            sessionId,
            {
              userTurnCount,
              lastPromptHash: nextPromptHash,
              updatedAt: Date.now(),
            },
            { sessionId, env, offTheRecord: isOtr }
          );
        }

        if (isReadOnlySubagentHook(payload, env)) {
          return {};
        }

        const invocationNum = Number(payload.invocationNum ?? payload.invocation_num ?? 0);
        const turnGatePassed =
          (hasPromptField && userTurnCount >= 4 && invocationNum >= 6) ||
          (!hasPromptField && invocationNum >= 6);
        if (!Number.isFinite(invocationNum) || !turnGatePassed) {
          return {};
        }

        if (prev.lastNudgedInvocation > 0 && invocationNum - prev.lastNudgedInvocation < 12) {
          return {};
        }

        const detected = detectWorkspaceProject(cwd);
        const tax = hasCatalog
          ? store.getTaxonomy({
              project: detected.projectSlug || undefined,
              topTagsLimit: 6,
              ctx: hookCtx,
            })
          : {
              totalActive: 0,
              totalRevisions: 0,
              vaults: [],
              domains: [],
              projects: [],
              kinds: [],
              topTags: [],
            };

        const hasSessionCounter = typeof store.countSessionRevisions === 'function';
        if (!hasSessionCounter && prev.baselineRevisions === null) {
          if (hasCatalog) {
            leaseManager.upsertHookSessionState(
              sessionId,
              {
                radarInjected: true,
                baselineRevisions: tax.totalRevisions,
                lastNudgedInvocation: 0,
                userTurnCount,
                lastPromptHash: nextPromptHash,
                updatedAt: Date.now(),
              },
              { sessionId, env, offTheRecord: isOtr }
            );
          }
          return {};
        }

        const sessionRevisions = !hasCatalog
          ? 0
          : hasSessionCounter
            ? Number(store.countSessionRevisions(sessionId, hookCtx) || 0)
            : Math.max(0, tax.totalRevisions - (prev.baselineRevisions ?? tax.totalRevisions));

        if (sessionRevisions > 0) {
          if (hasCatalog && prev.baselineRevisions !== tax.totalRevisions) {
            leaseManager.upsertHookSessionState(
              sessionId,
              {
                radarInjected: true,
                baselineRevisions: tax.totalRevisions,
                lastNudgedInvocation: prev.lastNudgedInvocation,
                userTurnCount,
                lastPromptHash: nextPromptHash,
                updatedAt: Date.now(),
              },
              { sessionId, env, offTheRecord: isOtr }
            );
          }
          return {};
        }

        if (hasCatalog) {
          leaseManager.upsertHookSessionState(
            sessionId,
            {
              radarInjected: true,
              baselineRevisions: tax.totalRevisions,
              lastNudgedInvocation: invocationNum,
              userTurnCount,
              lastPromptHash: nextPromptHash,
              updatedAt: Date.now(),
            },
            { sessionId, env, offTheRecord: isOtr }
          );
        }

        const topDomains = tax.domains.slice(0, 8).map((d) => d.domain).join(', ') || 'engineering, backend, frontend';
        const projHint = detected.projectSlug ? ` (--project ${detected.projectSlug} for repo-specific notes)` : '';
        const checkpointMsg =
          `[Slipdex Checkpoint] Deep session active with 0 slips recorded so far. Before wrapping up, save any verified gotcha (--fix), decision (--rationale), benchmark/hardware fact, setup pattern, or user preference into an existing domain (${topDomains}) or a clean new kebab-case domain${projHint}.`;

        return formatHookSystemInjection(checkpointMsg, isClaudeCode, 'UserPromptSubmit');
      }

      return {};
    } finally {
      store.close();
      profileStore.close();
      sealedStore.close();
    }
  } catch {
    // intentional: lifecycle hooks are best-effort and must fail open
    return {};
  }
}
