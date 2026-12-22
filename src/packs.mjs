import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  SlipdexError,
  foldTurkish,
  redactValueDeep,
  resolveDataPaths,
} from './contracts.mjs';
import { openSqlite, withImmediateTx } from './driver.mjs';
import { createLeaseManager } from './leases.mjs';

export const PROTOCOL_START_MARKER = '<!-- slipdex:protocol:start -->';
export const PROTOCOL_END_MARKER = '<!-- slipdex:protocol:end -->';
export const PACKS_START_MARKER = '<!-- slipdex:packs:start -->';
export const PACKS_END_MARKER = '<!-- slipdex:packs:end -->';

function delimiterLines(text, marker) {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A delimiter must be alone on its line, so markers quoted inside prose or slip titles never count.
  // In multiline mode `$` also matches before `\r`, so CRLF files work unchanged.
  const re = new RegExp(`^[ \\t]*${escaped}[ \\t]*$`, 'gm');
  return [...text.matchAll(re)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

/**
 * Locate the Slipdex-managed block delimited by `startMarker` and `endMarker` inside a
 * user-owned instruction file. Only standalone delimiter lines count; inline or quoted
 * markers are ordinary text.
 *
 * Returns `{ state: 'absent' }` when neither delimiter line exists, `{ state: 'ok', start, end }`
 * (with `end` just past the end delimiter) for exactly one start line followed by exactly one
 * end line, or `{ state: 'malformed' }` for orphaned, reversed, or duplicated delimiters.
 * Callers must not rewrite a malformed block: splicing between ambiguous delimiters can delete
 * user-authored text, and appending a fresh block makes the file grow on every run.
 *
 * @param {string} text
 * @param {string} startMarker
 * @param {string} endMarker
 * @returns {{ state: 'absent' } | { state: 'malformed' } | { state: 'ok', start: number, end: number }}
 */
export function locateManagedFence(text, startMarker, endMarker) {
  const starts = delimiterLines(text, startMarker);
  const ends = delimiterLines(text, endMarker);
  if (starts.length === 0 && ends.length === 0) return { state: 'absent' };
  if (starts.length !== 1 || ends.length !== 1 || ends[0].start < starts[0].end) return { state: 'malformed' };
  return { state: 'ok', start: starts[0].start, end: ends[0].end };
}

/** Neutralize HTML comment delimiters in dynamic text rendered inside a managed block. */
function escapeManagedMarkers(text) {
  return String(text).replaceAll('<!--', '&lt;!--').replaceAll('-->', '--&gt;');
}

const MAX_SLIPS_PER_PACK = 25;
const MAX_SEE_ALSO_LINKS = 6;
const SEE_ALSO_EDGE_KINDS = new Set([
  'relates_to',
  'supersedes',
  'contradicts',
  'derived_from',
  'compacted_from',
]);

function stripDashesAndCollapse(raw, maxChars = 0) {
  const cleaned = String(raw || '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxChars > 0 && cleaned.length > maxChars) {
    return `${cleaned.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
  }
  return cleaned;
}

const WIN_RESERVED_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function safePackSlug(raw) {
  const cleaned = foldTurkish(raw)
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .slice(0, 64)
    .replace(/[^a-z0-9]+$/g, '') || 'general';
  return WIN_RESERVED_STEM_RE.test(cleaned) ? `domain-${cleaned}` : cleaned;
}

function toForwardSlash(filePath) {
  return String(filePath || '').replace(/\\/g, '/');
}

function sortPackSlips(slips) {
  return [...slips].sort(
    (a, b) =>
      Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
      (b.hitCount || 0) - (a.hitCount || 0) ||
      (b.updatedAt || 0) - (a.updatedAt || 0) ||
      (b.id || 0) - (a.id || 0)
  );
}

function isEffectiveOffTheRecord(paths, { env, offTheRecord, sessionId }) {
  return offTheRecord || createLeaseManager({ dataDir: paths.dataRoot, env }).isOffTheRecord(undefined, { sessionId, env });
}

function listOpenVaultsForAgent(store, ctx) {
  const allVaults = store.listVaults({
    includeSealed: false,
    sessionContext: ctx,
    ctx,
  });
  return (allVaults || []).filter(
    (v) =>
      v &&
      !v.locked &&
      v.mode === 'read-write' &&
      v.encryptionTier === 'open' &&
      v.name !== 'sealed-journal' &&
      v.name !== 'personal-profile' &&
      (v.storeKind === undefined || v.storeKind === 'text')
  );
}

function listAllActiveSlipsInOpenVault(store, vaultName, ctx) {
  const items = [];
  let cursor = 0;
  for (let page = 0; page < 50; page += 1) {
    const res = store.listSlips({
      vault: vaultName,
      state: 'active',
      includeExpired: false,
      limit: 200,
      cursor,
      ctx,
    });
    if (Array.isArray(res?.items) && res.items.length > 0) {
      items.push(...res.items);
    }
    if (!res?.nextCursor) break;
    cursor = res.nextCursor;
  }
  return items;
}

function resolvePackTargetForSlip(vaultName, slip) {
  if (vaultName === 'engineering') {
    const domain = slip.domain || 'general';
    const slug = safePackSlug(domain);
    const needsDomainPrefix = slug.startsWith('project--') || slug.startsWith('vault-') || domain.startsWith('domain-');
    const fileStem = needsDomainPrefix ? `domain-${slug}` : slug;
    return {
      packKey: `domain:${domain}`,
      label: domain,
      domain,
      vaultName,
      fileName: `${fileStem}.md`,
      recallFlag: `--domain ${domain}`,
    };
  }
  if (vaultName.startsWith('project:')) {
    const project = vaultName.slice('project:'.length);
    return {
      packKey: vaultName,
      label: vaultName,
      domain: project,
      vaultName,
      fileName: `project--${safePackSlug(project)}.md`,
      recallFlag: `--project ${project}`,
    };
  }
  const vSlug = safePackSlug(vaultName);
  return {
    packKey: `vault:${vaultName}`,
    label: vaultName,
    domain: vSlug,
    vaultName,
    fileName: `vault-${vSlug}.md`,
    recallFlag: `--vault ${vaultName}`,
  };
}

function disambiguatePackFileNames(packMap) {
  const entries = [...packMap.values()].sort((a, b) => a.packKey.localeCompare(b.packKey));
  const reserved = new Set(entries.map(({ fileName }) => fileName));
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.fileName)) {
      const stem = entry.fileName.slice(0, -3);
      const hash = crypto.createHash('sha256').update(entry.packKey).digest('hex').slice(0, 12);
      let candidate = `${stem}-${hash}.md`;
      for (let suffix = 2; reserved.has(candidate); suffix += 1) {
        candidate = `${stem}-${hash}-${suffix}.md`;
      }
      entry.fileName = candidate;
      reserved.add(candidate);
    }
    seen.add(entry.fileName);
  }
}

function renderPackSlipMarkdown(slip) {
  const cleanTitle = stripDashesAndCollapse(redactValueDeep(String(slip.title || 'Untitled slip')), 120);
  const cleanText = String(redactValueDeep(String(slip.text || '')))
    .replace(/[\u2013\u2014]/g, '-')
    .trim();
  const normTitle = cleanTitle.replace(/[.…:]+$/g, '').trim().toLowerCase();
  const startsWithTitle = normTitle.length >= 6 && cleanText.toLowerCase().startsWith(normTitle);
  const body = startsWithTitle ? cleanText : `${cleanTitle}: ${cleanText}`;

  const badges = [`#${slip.id}`, String(slip.kind || 'fact')];
  if (slip.vault && slip.vault.startsWith('project:') && slip.domain) {
    badges.push(String(slip.domain));
  }
  if (slip.pinned) {
    badges.push('pinned');
  }
  if (slip.tentative) {
    badges.push('tentative');
  }
  // A pack is a file, so it has to say when a trial ends. Nothing rewrites it on that day.
  if (slip.expiresAt) {
    badges.push(`until ${new Date(slip.expiresAt).toISOString().slice(0, 10)}`);
  }

  const lines = [`- **[${badges.join(' | ')}]** ${body}`];
  if (slip.fix && String(slip.fix).trim()) {
    lines.push(`  - Fix: ${stripDashesAndCollapse(redactValueDeep(String(slip.fix)))}`);
  }
  if (slip.rationale && String(slip.rationale).trim()) {
    lines.push(`  - Rationale: ${stripDashesAndCollapse(redactValueDeep(String(slip.rationale)))}`);
  }
  if (Array.isArray(slip.tags) && slip.tags.length > 0) {
    lines.push(
      `  - Tags: ${slip.tags.map((t) => `\`${stripDashesAndCollapse(redactValueDeep(String(t)), 48)}\``).join(', ')}`
    );
  }
  if (Array.isArray(slip.files) && slip.files.length > 0) {
    lines.push(
      `  - Files: ${slip.files.map((f) => `\`${stripDashesAndCollapse(redactValueDeep(String(f)), 160)}\``).join(', ')}`
    );
  }
  return lines.join('\n');
}

function renderCompiledPackMarkdown(pack, seeAlsoLinks) {
  const sorted = sortPackSlips(pack.slips);
  const total = sorted.length;
  const visible = sorted.slice(0, MAX_SLIPS_PER_PACK);
  const lines = [
    `# Slipdex Memory Pack: ${stripDashesAndCollapse(pack.label, 80)}`,
    `> Vault: \`${stripDashesAndCollapse(pack.vaultName, 80)}\` | Active slips: ${total}`,
    '',
    '## Active Slips',
    ...visible.map((s) => renderPackSlipMarkdown(s)),
  ];

  if (total > MAX_SLIPS_PER_PACK) {
    lines.push(
      '',
      `> ${total - MAX_SLIPS_PER_PACK} older slips omitted. Run \`slipdex recall "<query>" ${pack.recallFlag}\` to search all ${total} entries.`
    );
  }

  if (Array.isArray(seeAlsoLinks) && seeAlsoLinks.length > 0) {
    lines.push('', '## See Also (Connected Packs)');
    for (const ref of seeAlsoLinks.slice(0, MAX_SEE_ALSO_LINKS)) {
      lines.push(`- [${ref.otherFile}](./${ref.otherFile}): #${ref.otherId} ${ref.otherTitle} (${ref.edgeKind})`);
    }
  }

  return `${redactValueDeep(lines.join('\n'))}\n`;
}

function atomicWriteConfinedFile(realParentDir, fileName, content, mode = 0o600) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,96}$/.test(fileName)) {
    throw new SlipdexError('INVALID_PATH', `Unsafe filename "${fileName}"`, { status: 422, exitCode: 2 });
  }
  const target = path.resolve(realParentDir, fileName);
  const tmp = path.resolve(realParentDir, `.slipdex-pack-${process.pid}-${crypto.randomUUID()}.tmp`);
  if (!target.startsWith(realParentDir + path.sep) || !tmp.startsWith(realParentDir + path.sep)) {
    throw new SlipdexError('INVALID_PATH', 'Pack write escaped directory confinement.', { status: 422, exitCode: 2 });
  }

  let fileMode = mode;
  if (fs.existsSync(target)) {
    const st = fs.lstatSync(target);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new SlipdexError('INVALID_PATH', `Refusing to overwrite non-regular file: ${target}`, {
        status: 422,
        exitCode: 2,
      });
    }
    const realExisting = fs.realpathSync(target);
    if (!realExisting.startsWith(realParentDir + path.sep)) {
      throw new SlipdexError('INVALID_PATH', 'Existing pack file resolved outside confinement.', {
        status: 422,
        exitCode: 2,
      });
    }
    fileMode = st.mode ?? mode;
    const current = fs.readFileSync(realExisting, 'utf8');
    if (current === content) {
      return { written: false, path: target };
    }
  }

  const fd = fs.openSync(tmp, 'wx', fileMode);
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

/**
 * Read-only index of open-vault memory packs sorted by active count descending (zero disk writes).
 */
/** With `project` only that project's pack; otherwise the packs of every vault in `vaults`, or of what the caller sees. */
export function listMemoryPackIndex({
  store,
  vaults = null,
  maxPacks = 14,
  maxTitlesPerPack = 3,
  project = null,
  firstVault = null,
  ctx = {},
} = {}) {
  if (!store || !store.paths) return [];
  if (!fs.existsSync(store.paths.catalogPath)) return [];

  const effectiveCtx = {
    actor: 'agent',
    sessionId: ctx.sessionId,
    harness: ctx.harness,
    offTheRecord: Boolean(ctx.offTheRecord),
  };

  let openVaults;
  try {
    openVaults = listOpenVaultsForAgent(store, effectiveCtx);
  } catch {
    return [];
  }

  const inScope = new Set(project !== null ? [`project:${project}`] : vaults ?? store.readableVaultNames({ ctx }));
  const packMap = new Map();
  // The file names depend on all packs, so they are worked out before the packs out of scope are left out.
  for (const v of openVaults) {
    const activeSlips = listAllActiveSlipsInOpenVault(store, v.name, effectiveCtx);
    for (const slip of activeSlips) {
      const target = resolvePackTargetForSlip(v.name, slip);
      let entry = packMap.get(target.packKey);
      if (!entry) {
        entry = {
          packKey: target.packKey,
          vaultName: target.vaultName,
          label: target.label,
          fileName: target.fileName,
          slips: [],
        };
        packMap.set(target.packKey, entry);
      }
      entry.slips.push(slip);
    }
  }
  disambiguatePackFileNames(packMap);

  const safeMaxPacks = Math.max(1, Math.min(64, Math.trunc(Number(maxPacks) || 14)));
  const safeMaxTitles = Math.max(1, Math.min(8, Math.trunc(Number(maxTitlesPerPack) || 3)));

  return [...packMap.values()]
    .filter((entry) => inScope.has(entry.vaultName))
    .map((entry) => {
      const sorted = sortPackSlips(entry.slips);
      const sampleTitles = sorted
        .slice(0, safeMaxTitles)
        .map((s) => stripDashesAndCollapse(redactValueDeep(String(s.title || s.text || 'Untitled')), 54));
      return {
        packKey: entry.packKey,
        vaultName: entry.vaultName,
        label: entry.label,
        filePath: toForwardSlash(path.join(store.paths.packsDir, entry.fileName)),
        count: sorted.length,
        sampleTitles,
        ...(project === null ? {} : {
          activeBlockers: sorted.filter((slip) => slip.tags.includes('poolmux-blocker')).length,
          activeDecisions: sorted.filter((slip) => slip.kind === 'decision').length,
        }),
      };
    })
    .sort((a, b) =>
      Number(b.vaultName === firstVault) - Number(a.vaultName === firstVault) ||
      b.count - a.count ||
      a.label.localeCompare(b.label))
    .slice(0, safeMaxPacks);
}

function compileMemoryPacks(store, paths, agentCtx) {
  const hasCatalog = fs.existsSync(paths.catalogPath);
  const openVaults = hasCatalog ? listOpenVaultsForAgent(store, agentCtx) : [];

  const packMap = new Map();
  const activeNodeToPack = new Map();

  for (const v of openVaults) {
    const activeSlips = listAllActiveSlipsInOpenVault(store, v.name, agentCtx);
    for (const slip of activeSlips) {
      const target = resolvePackTargetForSlip(v.name, slip);
      let entry = packMap.get(target.packKey);
      if (!entry) {
        entry = {
          ...target,
          slips: [],
          seeAlsoMap: new Map(),
        };
        packMap.set(target.packKey, entry);
      }
      entry.slips.push(slip);
      activeNodeToPack.set(`${v.name}:${slip.id}`, {
        pack: entry,
        slip,
      });
    }
  }
  disambiguatePackFileNames(packMap);

  for (const v of openVaults) {
    const graph = store.getGraph({ vaults: [v.name], vault: v.name, ctx: agentCtx });
    const edges = Array.isArray(graph?.edges) ? graph.edges : [];
    for (const edge of edges) {
      if (!edge || edge.inferred) continue;
      const edgeKind = String(edge.kind || edge.edgeKind || '');
      if (!SEE_ALSO_EDGE_KINDS.has(edgeKind)) continue;

      const srcInfo = activeNodeToPack.get(String(edge.source || ''));
      const dstInfo = activeNodeToPack.get(String(edge.target || ''));
      if (!srcInfo || !dstInfo || srcInfo.pack === dstInfo.pack) continue;

      for (const [from, to] of [[srcInfo, dstInfo], [dstInfo, srcInfo]]) {
        const refKey = `${to.pack.fileName}#${to.slip.id}:${edgeKind}`;
        if (!from.pack.seeAlsoMap.has(refKey)) {
          from.pack.seeAlsoMap.set(refKey, {
            otherFile: to.pack.fileName,
            otherId: to.slip.id,
            otherTitle: stripDashesAndCollapse(redactValueDeep(String(to.slip.title || '')), 72),
            edgeKind,
          });
        }
      }
    }
  }

  return [...packMap.values()]
    .map((entry) => {
      const sorted = sortPackSlips(entry.slips);
      const seeAlsoLinks = [...entry.seeAlsoMap.values()].slice(0, MAX_SEE_ALSO_LINKS);
      const markdown = renderCompiledPackMarkdown(entry, seeAlsoLinks);
      const sampleTitles = sorted
        .slice(0, 3)
        .map((s) => stripDashesAndCollapse(redactValueDeep(String(s.title || s.text || 'Untitled')), 54));
      return {
        packKey: entry.packKey,
        vaultName: entry.vaultName,
        label: entry.label,
        fileName: entry.fileName,
        filePath: toForwardSlash(path.join(paths.packsDir, entry.fileName)),
        count: sorted.length,
        sampleTitles,
        seeAlsoCount: seeAlsoLinks.length,
        markdown,
      };
    })
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.label.localeCompare(b.label)));
}

function withPackPublicationLock(store, catalogPath, fn) {
  if (!fs.existsSync(catalogPath)) return fn(null);
  if (typeof store?.withCatalogPublicationLock === 'function') return store.withCatalogPublicationLock(fn);
  const db = openSqlite(catalogPath, { readOnly: false });
  try {
    return withImmediateTx(db, fn);
  } finally {
    db.close();
  }
}

/**
 * Compile open-vault slips into instant `read_file` Markdown packs with cross-pack `See Also` pointers.
 * Strictly skips `offTheRecord` sessions, `on-demand`/`gated`/`encrypted` vaults, `personal-profile`, and `sealed-journal`.
 */
export function syncMemoryPacks({
  store,
  dataDir,
  dbPath,
  env = process.env,
  dryRun = false,
  offTheRecord = false,
  sessionId,
} = {}) {
  const paths = resolveDataPaths({ dataDir: dataDir || store?.paths?.dataRoot, dbPath, env });
  if (isEffectiveOffTheRecord(paths, { env, offTheRecord, sessionId })) {
    return { synced: false, skippedOffTheRecord: true, packs: [] };
  }
  if (!store) {
    throw new SlipdexError('INVALID_INPUT', 'syncMemoryPacks requires a Slipdex store instance.', {
      status: 422,
      exitCode: 2,
    });
  }

  if (/^[\\/]{2}/.test(paths.dataRoot) || /^[\\/]{2}/.test(paths.packsDir)) {
    throw new SlipdexError('INVALID_PATH', 'Refusing to write memory packs to a network UNC path.', {
      status: 422,
      exitCode: 2,
    });
  }

  const agentCtx = { actor: 'agent', offTheRecord: false, sessionId, env };
  const compiledPacks = compileMemoryPacks(store, paths, agentCtx);
  if (dryRun) {
    return {
      synced: false,
      dryRun: true,
      packsDir: toForwardSlash(paths.packsDir),
      writtenCount: 0,
      removedCount: 0,
      packs: compiledPacks.map(({ markdown: _md, vaultName: _vn, ...meta }) => meta),
    };
  }

  return withPackPublicationLock(store, paths.catalogPath, (catDb) => {
    // A vault can become gated while the snapshot is being compiled.
    const latestOpenSet = catDb
      ? new Set(
          catDb
            .prepare(
              `SELECT name FROM vaults
               WHERE store_kind = 'text'
                 AND mode = 'read-write'
                 AND encryption_tier = 'open'
                 AND name NOT IN ('sealed-journal', 'personal-profile')`
            )
            .all()
            .map((r) => String(r.name))
        )
      : new Set();
    const publishablePacks = compiledPacks.filter((p) => latestOpenSet.has(p.vaultName));

    if (publishablePacks.length === 0 && !fs.existsSync(paths.packsDir)) {
      return {
        synced: true,
        dryRun: false,
        packsDir: toForwardSlash(paths.packsDir),
        writtenCount: 0,
        removedCount: 0,
        packs: [],
      };
    }

    fs.mkdirSync(paths.dataRoot, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.packsDir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(paths.packsDir).isSymbolicLink()) {
      throw new SlipdexError('INVALID_PATH', 'Refusing to write into symlinked packs directory.', {
        status: 422,
        exitCode: 2,
      });
    }
    const realRoot = fs.realpathSync(paths.dataRoot);
    const realPacksDir = fs.realpathSync(paths.packsDir);
    if (!realPacksDir.startsWith(realRoot + path.sep)) {
      throw new SlipdexError('INVALID_PATH', 'packsDir escaped dataRoot confinement.', {
        status: 422,
        exitCode: 2,
      });
    }

    const expectedFileNames = new Set();
    let writtenCount = 0;
    for (const pack of publishablePacks) {
      expectedFileNames.add(pack.fileName);
      const writeRes = atomicWriteConfinedFile(realPacksDir, pack.fileName, pack.markdown, 0o600);
      if (writeRes.written) writtenCount += 1;
      pack.filePath = toForwardSlash(writeRes.path);
    }

    let removedCount = 0;
    for (const dirent of fs.readdirSync(realPacksDir, { withFileTypes: true })) {
      if (!dirent.isFile() || dirent.isSymbolicLink() || !dirent.name.endsWith('.md')) continue;
      if (expectedFileNames.has(dirent.name)) continue;
      const staleCandidate = path.resolve(realPacksDir, dirent.name);
      if (!staleCandidate.startsWith(realPacksDir + path.sep)) continue;
      const realStale = fs.realpathSync(staleCandidate);
      if (realStale.startsWith(realPacksDir + path.sep)) {
        fs.unlinkSync(realStale);
        removedCount += 1;
      }
    }

    return {
      synced: true,
      dryRun: false,
      packsDir: toForwardSlash(realPacksDir),
      writtenCount,
      removedCount,
      packs: publishablePacks.map(({ markdown: _md, ...meta }) => meta),
    };
  });
}

function closeReadOnlyDbSafe(db) {
  if (!db) return false;
  try {
    db.close();
    return true;
  } catch {
    return false;
  }
}

function readConsentedIdentityReadOnly(profileDbPath) {
  if (!profileDbPath || !fs.existsSync(profileDbPath)) return null;
  let db = null;
  try {
    db = openSqlite(profileDbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT f.field, f.shared_json
         FROM profile_fields f
         JOIN profile_settings s ON s.id = 1
         WHERE s.card_enabled = 1 AND f.share_with_agents = 1 AND f.shared_json IS NOT NULL
         ORDER BY f.field ASC`
      )
      .all();
    if (!rows || rows.length === 0) return null;
    const out = {};
    for (const row of rows) {
      try {
        out[String(row.field)] = JSON.parse(String(row.shared_json));
      } catch {
        return null;
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  } finally {
    closeReadOnlyDbSafe(db);
  }
}

function renderIdentityLine(sharedIdentity) {
  if (!sharedIdentity || typeof sharedIdentity !== 'object' || Object.keys(sharedIdentity).length === 0) return null;
  const summary = stripDashesAndCollapse(JSON.stringify(redactValueDeep(sharedIdentity)), 420);
  return `- Consented user identity: ${escapeManagedMarkers(summary)}`;
}

function renderHooklessPacksBlock(packs, packsDir, sharedIdentity = null) {
  const lines = [
    PACKS_START_MARKER,
    '### Compiled Memory Packs (`read_file` directly when relevant)',
  ];
  const identityLine = renderIdentityLine(sharedIdentity);
  if (identityLine) lines.push(identityLine);
  const list = Array.isArray(packs) ? packs.slice(0, 12) : [];
  if (list.length === 0) {
    lines.push(`- None yet (\`${toForwardSlash(packsDir)}\`). Packs compile automatically as open-vault slips are saved.`);
  } else {
    // Names and paths only: counts and titles change on every save, which would rewrite always-loaded files.
    for (const p of list) {
      lines.push(`- \`${escapeManagedMarkers(stripDashesAndCollapse(p.label, 48))}\`: \`${toForwardSlash(p.filePath)}\``);
    }
  }
  lines.push('- The current project: `slipdex packs list` inside its folder');
  lines.push(PACKS_END_MARKER);
  return redactValueDeep(lines.join('\n'));
}

/** These files are loaded in every project, so they must not say what another project works on. */
const isProjectPack = (pack) => String(pack?.vaultName || '').startsWith('project:');

/**
 * Upsert a compact `<!-- slipdex:packs:start --> ... <!-- slipdex:packs:end -->` index block
 * into hookless client instruction files (`~/.cursor/rules/slipdex.mdc`, `~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md`)
 * ONLY when running against the default OS `dataRoot` or an explicit `homeOverride`.
 */
export function updateHooklessClientPackIndexes({
  packs = [],
  store,
  dataDir,
  dbPath,
  env = process.env,
  homeOverride,
  clients,
  dryRun = false,
  offTheRecord = false,
  sessionId,
} = {}) {
  const effectivePaths = resolveDataPaths({ dataDir, dbPath, env });
  if (isEffectiveOffTheRecord(effectivePaths, { env, offTheRecord, sessionId })) {
    return { updated: false, skippedOffTheRecord: true, files: [] };
  }

  const rawHomeOverride = homeOverride || env?.SLIPDEX_HOME_OVERRIDE || '';
  const isolated = Boolean(rawHomeOverride);
  const osDefaultDataRoot = resolveDataPaths({ env: { ...env, SLIPDEX_HOME: '' } }).dataRoot;

  if (!isolated && path.resolve(effectivePaths.dataRoot) !== path.resolve(osDefaultDataRoot)) {
    return { updated: false, skippedNonDefaultDataDir: true, files: [] };
  }

  let home = os.homedir();
  if (isolated) {
    if (/^[\\/]{2}/.test(String(rawHomeOverride).trim())) {
      return { updated: false, files: [] };
    }
    const resolvedHome = path.resolve(rawHomeOverride);
    if (!fs.existsSync(resolvedHome)) {
      return { updated: false, files: [] };
    }
    home = fs.realpathSync(resolvedHome);
  }

  const codexRoot = isolated ? path.join(home, '.codex') : (env?.CODEX_HOME || path.join(home, '.codex'));
  const configHome = isolated ? path.join(home, '.config') : (env?.XDG_CONFIG_HOME || path.join(home, '.config'));
  const allowedClientSet = Array.isArray(clients) && clients.length > 0 ? new Set(clients) : null;

  const targets = [
    { client: 'cursor', filePath: path.join(home, '.cursor', 'rules', 'slipdex.mdc'), maxBytes: 0 },
    { client: 'codex', filePath: path.join(codexRoot, 'AGENTS.md'), maxBytes: 0 },
    { client: 'opencode', filePath: path.join(configHome, 'opencode', 'AGENTS.md'), maxBytes: 0 },
  ].filter((t) => !allowedClientSet || allowedClientSet.has(t.client));

  const runIndexPublish = (catDb) => {
    let filteredPacks = (Array.isArray(packs) ? packs : []).filter((pack) => !isProjectPack(pack));
    if (catDb) {
      const latestOpenSet = new Set(
        catDb
          .prepare(
            `SELECT name FROM vaults
             WHERE store_kind = 'text'
               AND mode = 'read-write'
               AND encryption_tier = 'open'
               AND name NOT IN ('sealed-journal', 'personal-profile')`
          )
          .all()
          .map((r) => String(r.name))
      );
      filteredPacks = filteredPacks.filter((p) => !p?.vaultName || latestOpenSet.has(p.vaultName));
    }

    const sharedIdentity = readConsentedIdentityReadOnly(path.join(effectivePaths.profileDir, 'personal-profile.db'));
    const rawBlock = renderHooklessPacksBlock(filteredPacks, effectivePaths.packsDir, sharedIdentity);
    const updatedFiles = [];

    for (const target of targets) {
      if (/^[\\/]{2}/.test(target.filePath) || !fs.existsSync(target.filePath)) continue;
      const st = fs.lstatSync(target.filePath);
      if (!st.isFile() || st.isSymbolicLink()) continue;

      const parentDir = path.dirname(target.filePath);
      const realParent = fs.realpathSync(parentDir);
      const realFile = fs.realpathSync(target.filePath);
      if (!realFile.startsWith(realParent + path.sep)) continue;

      const existing = fs.readFileSync(realFile, 'utf8');
      // Publish only beside a valid, matched protocol fence; never insert at a quoted or orphaned marker.
      const protocolFence = locateManagedFence(existing, PROTOCOL_START_MARKER, PROTOCOL_END_MARKER);
      if (protocolFence.state === 'absent') continue;

      const nl = existing.includes('\r\n') ? '\r\n' : '\n';
      const normalizedBlock = nl === '\r\n' ? rawBlock.replace(/\n/g, '\r\n') : rawBlock;

      let nextContent;
      const packsFence = locateManagedFence(existing, PACKS_START_MARKER, PACKS_END_MARKER);
      if (protocolFence.state === 'malformed' || packsFence.state === 'malformed') {
        updatedFiles.push({ client: target.client, path: realFile, changed: false, skippedMalformedFence: true });
        continue;
      }
      if (packsFence.state === 'ok') {
        nextContent = existing.slice(0, packsFence.start) + normalizedBlock + existing.slice(packsFence.end);
      } else {
        const afterProto = protocolFence.end;
        const cleanTail = existing.slice(afterProto).replace(/^(?:\r?\n)+/, '');
        nextContent = cleanTail.length > 0
          ? `${existing.slice(0, afterProto)}${nl}${nl}${normalizedBlock}${nl}${nl}${cleanTail}`
          : `${existing.slice(0, afterProto)}${nl}${nl}${normalizedBlock}${nl}`;
      }

      if (target.maxBytes > 0 && Buffer.byteLength(nextContent, 'utf8') > target.maxBytes) {
        continue;
      }

      if (nextContent !== existing) {
        if (!dryRun) {
          atomicWriteConfinedFile(realParent, path.basename(realFile), nextContent, st.mode ?? 0o644);
        }
        updatedFiles.push({ client: target.client, path: realFile, changed: true });
      } else {
        updatedFiles.push({ client: target.client, path: realFile, changed: false });
      }
    }

    return {
      updated: updatedFiles.some((f) => f.changed),
      dryRun: Boolean(dryRun),
      files: updatedFiles,
    };
  };

  return dryRun ? runIndexPublish(null) : withPackPublicationLock(store, effectivePaths.catalogPath, runIndexPublish);
}

/**
 * Refresh ONLY the consented user identity line inside existing `<!-- slipdex:packs:start -->`
 * blocks of hookless client files (`cursor`, `codex`, `opencode`) when profile sharing or card_enabled changes.
 */
export function refreshHooklessIdentityLine({
  dataDir,
  dbPath,
  env = process.env,
  homeOverride,
  offTheRecord = false,
  sessionId,
} = {}) {
  const effectivePaths = resolveDataPaths({ dataDir, dbPath, env });
  if (isEffectiveOffTheRecord(effectivePaths, { env, offTheRecord, sessionId })) {
    return { updated: false, skippedOffTheRecord: true };
  }
  const rawHomeOverride = homeOverride || env?.SLIPDEX_HOME_OVERRIDE || '';
  const isolated = Boolean(rawHomeOverride);
  const osDefaultDataRoot = resolveDataPaths({ env: { ...env, SLIPDEX_HOME: '' } }).dataRoot;
  if (!isolated && path.resolve(effectivePaths.dataRoot) !== path.resolve(osDefaultDataRoot)) {
    return { updated: false, skippedNonDefaultDataDir: true };
  }
  let home = os.homedir();
  if (isolated) {
    if (/^[\\/]{2}/.test(String(rawHomeOverride).trim())) return { updated: false };
    const resolvedHome = path.resolve(rawHomeOverride);
    if (!fs.existsSync(resolvedHome)) return { updated: false };
    home = fs.realpathSync(resolvedHome);
  }

  const codexRoot = isolated ? path.join(home, '.codex') : (env?.CODEX_HOME || path.join(home, '.codex'));
  const configHome = isolated ? path.join(home, '.config') : (env?.XDG_CONFIG_HOME || path.join(home, '.config'));
  const targets = [
    path.join(home, '.cursor', 'rules', 'slipdex.mdc'),
    path.join(codexRoot, 'AGENTS.md'),
    path.join(configHome, 'opencode', 'AGENTS.md'),
  ];

  const sharedIdentity = readConsentedIdentityReadOnly(path.join(effectivePaths.profileDir, 'personal-profile.db'));
  const identityLine = renderIdentityLine(sharedIdentity);

  let anyChanged = false;
  // Files whose identity line could not be refreshed (or revoked); callers must surface these.
  const incomplete = [];
  for (const filePath of targets) {
    if (/^[\\/]{2}/.test(filePath) || !fs.existsSync(filePath)) continue;
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const realParent = fs.realpathSync(path.dirname(filePath));
    const realFile = fs.realpathSync(filePath);
    if (!realFile.startsWith(realParent + path.sep)) continue;

    const existing = fs.readFileSync(realFile, 'utf8');
    const packsFence = locateManagedFence(existing, PACKS_START_MARKER, PACKS_END_MARKER);
    if (packsFence.state !== 'ok') {
      if (packsFence.state === 'malformed' || /^- Consented user identity:/m.test(existing)) incomplete.push(realFile);
      continue;
    }

    const nl = existing.includes('\r\n') ? '\r\n' : '\n';
    const blockLines = existing.slice(packsFence.start, packsFence.end).split(/\r?\n/);
    const filtered = blockLines.filter((line) => !line.startsWith('- Consented user identity:'));
    if (identityLine && filtered.length >= 2) {
      filtered.splice(2, 0, identityLine);
    }
    const nextBlock = redactValueDeep(filtered.join(nl));
    const nextContent = existing.slice(0, packsFence.start) + nextBlock + existing.slice(packsFence.end);
    if (nextContent !== existing) {
      atomicWriteConfinedFile(realParent, path.basename(realFile), nextContent, st.mode ?? 0o644);
      anyChanged = true;
    }
  }
  return { updated: anyChanged, incomplete };
}

/**
 * Inspect compiled `packs/*.md` files read-only to identify slips actively surfaced via
 * `read_file` packs and any OS access-time (`atimeMs`) signals newer than file write time.
 *
 * @param {{ dataDir?: string, dbPath?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ activePackSlipKeys: Map<string, { fileName: string, atimeMs: number, mtimeMs: number, readAfterWrite: boolean }>, packsCount: number }}
 */
export function inspectCompiledPackState({ dataDir, dbPath, env = process.env } = {}) {
  const activePackSlipKeys = new Map();
  let packsCount = 0;
  try {
    const paths = resolveDataPaths({ dataDir, dbPath, env });
    if (!paths?.packsDir || !fs.existsSync(paths.packsDir) || !fs.existsSync(paths.dataRoot)) {
      return { activePackSlipKeys, packsCount };
    }
    const dirStat = fs.lstatSync(paths.packsDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return { activePackSlipKeys, packsCount };
    }
    const realRoot = fs.realpathSync(paths.dataRoot);
    const realPacksDir = fs.realpathSync(paths.packsDir);
    if (!realPacksDir.startsWith(realRoot + path.sep)) {
      return { activePackSlipKeys, packsCount };
    }

    for (const dirent of fs.readdirSync(realPacksDir, { withFileTypes: true })) {
      if (!dirent.isFile() || dirent.isSymbolicLink() || !dirent.name.endsWith('.md')) continue;
      const fullPath = path.resolve(realPacksDir, dirent.name);
      if (!fullPath.startsWith(realPacksDir + path.sep)) continue;
      const st = fs.lstatSync(fullPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const realFile = fs.realpathSync(fullPath);
      if (!realFile.startsWith(realPacksDir + path.sep)) continue;

      const atimeMs = Number.isFinite(st.atimeMs) ? st.atimeMs : 0;
      const mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
      const readAfterWrite = atimeMs > mtimeMs + 1000;

      let content = '';
      if (typeof fs.constants.O_NOATIME === 'number') {
        try {
          const fd = fs.openSync(realFile, fs.constants.O_RDONLY | fs.constants.O_NOATIME);
          try {
            content = fs.readFileSync(fd, 'utf8');
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          content = fs.readFileSync(realFile, 'utf8');
        }
      } else {
        content = fs.readFileSync(realFile, 'utf8');
      }

      if (!content.startsWith('# Slipdex Memory Pack:')) continue;
      const vaultMatch = /^>\s*Vault:\s*`([^`]+)`/m.exec(content);
      if (!vaultMatch) continue;
      const vaultName = vaultMatch[1].trim();
      const activeIdx = content.indexOf('\n## Active Slips\n');
      if (activeIdx < 0) continue;
      const seeAlsoIdx = content.indexOf('\n## See Also\n', activeIdx);
      const activeSection = seeAlsoIdx >= 0 ? content.slice(activeIdx, seeAlsoIdx) : content.slice(activeIdx);

      packsCount += 1;
      for (const match of activeSection.matchAll(/^- \*\*\[#([1-9]\d*)\s*\|/gm)) {
        const slipId = Number(match[1]);
        if (!Number.isSafeInteger(slipId)) continue;
        const key = `${vaultName}:${slipId}`;
        const prev = activePackSlipKeys.get(key);
        if (!prev || atimeMs > prev.atimeMs) {
          activePackSlipKeys.set(key, {
            fileName: dirent.name,
            atimeMs,
            mtimeMs,
            readAfterWrite,
          });
        }
      }
    }
  } catch {
    // intentional: read-only pack telemetry must never fail audit or cleanup
    return { activePackSlipKeys, packsCount };
  }
  return { activePackSlipKeys, packsCount };
}
