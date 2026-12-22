import fs from 'node:fs';
import path from 'node:path';
import { SlipdexError, VALID_PROFILE_FIELDS } from './contracts.mjs';
import { canonicalPath } from './interop.mjs';
import { createSlipdexStore } from './store.mjs';
import { createProfileStore } from './profile.mjs';
import { createSealedStore } from './sealed.mjs';
import { createLeaseManager } from './leases.mjs';

export const DEMO_UNLOCK_PASSPHRASE = 'slipdex-demo-unlock';

const DEMO_SESSIONS = [
  {
    fileName: 'antigravity-atlas-auth.jsonl',
    sessionId: 'agy-conv-94b1e08c-atlas',
    harness: 'antigravity',
    title: 'Harden loopback studio auth and SQLite WAL concurrency',
    turns: [
      {
        turnIndex: 1,
        role: 'user',
        timestamp: '2026-11-26T09:14:00Z',
        summary: 'Audit localhost UI cookie isolation and SQLite WAL reset behavior on Node 24.',
        text: 'Check whether HttpOnly cookies on 127.0.0.1 isolate across ports, and verify bundled SQLite 3.50.4 WAL behavior.',
        filesTouched: ['src/server.mjs', 'src/driver.mjs'],
      },
      {
        turnIndex: 2,
        role: 'assistant',
        timestamp: '2026-11-26T09:16:12Z',
        summary: 'Verified RFC 6265 port-sharing hazard; switched studio auth to one-time nonce exchange + in-memory Bearer.',
        text: 'RFC 6265 cookies are shared across all ports on 127.0.0.1. Replaced cookies with a single-use launch code exchanged over POST /api/v1/session/exchange for an in-memory Bearer token, paired with exact Host and Origin checks.',
        filesTouched: ['src/server.mjs'],
      },
      {
        turnIndex: 3,
        role: 'user',
        timestamp: '2026-11-26T09:20:45Z',
        summary: 'What about online backups before migrating legacy databases?',
        text: 'Make sure migration never runs wal_checkpoint(TRUNCATE) on SQLite 3.50.4 and never mutates the source DB file.',
        filesTouched: ['src/driver.mjs', 'src/migrate.mjs'],
      },
      {
        turnIndex: 4,
        role: 'assistant',
        timestamp: '2026-11-26T09:23:18Z',
        summary: 'Implemented VACUUM INTO online snapshot on read-only source handle with rank=1 FTS5 verification.',
        text: 'Switched onlineBackup() to VACUUM INTO from a read-only handle so WAL frames are captured atomically without touching source mtime or triggering the 3.50.3 to 3.50.4 WAL reset window.',
        filesTouched: ['src/driver.mjs', 'src/migrate.mjs'],
      },
    ],
  },
  {
    fileName: 'codex-drizzle-webhooks.jsonl',
    sessionId: 'codex-thr-77d2a19f-atlas',
    harness: 'codex',
    title: 'Fix Atlas API webhook signature verification and FK indexes',
    turns: [
      {
        turnIndex: 1,
        role: 'user',
        timestamp: '2026-11-27T13:05:00Z',
        summary: 'Review webhook verification and PostgreSQL foreign key indexing in project:atlas-api.',
        text: 'Audit POST /webhooks/stripe and Drizzle schema tables for missing indexes and timing leaks.',
        filesTouched: ['apps/atlas-api/src/webhooks.ts', 'apps/atlas-api/src/schema.ts'],
      },
      {
        turnIndex: 2,
        role: 'assistant',
        timestamp: '2026-11-27T13:08:31Z',
        summary: 'Added explicit index().on(t.accountId) and raw-buffer crypto.timingSafeEqual verification.',
        text: 'PostgreSQL never auto-indexes foreign keys. Added explicit indexes on every FK column and switched webhook HMAC checks to raw request bytes with crypto.timingSafeEqual plus a 300s timestamp window.',
        filesTouched: ['apps/atlas-api/src/webhooks.ts', 'apps/atlas-api/src/schema.ts'],
      },
      {
        turnIndex: 3,
        role: 'user',
        timestamp: '2026-11-27T13:14:10Z',
        summary: 'Propose tighter 180s webhook replay window on the locked security rule.',
        text: 'Update our locked webhook rule to enforce a 180-second replay window and reject duplicate event IDs atomically.',
        filesTouched: ['apps/atlas-api/src/webhooks.ts'],
      },
      {
        turnIndex: 4,
        role: 'assistant',
        timestamp: '2026-11-27T13:15:44Z',
        summary: 'Queued CAS memory proposal against human_verified webhook slip without altering head_rev.',
        text: 'Because the webhook slip is human_verified, queued a pending proposal with 180s tolerance and Idempotency-Key deduplication for human review.',
        filesTouched: ['apps/atlas-api/src/webhooks.ts'],
      },
    ],
  },
  {
    fileName: 'claude-code-oklch-typography.jsonl',
    sessionId: 'claude-sess-31c8f402-ui',
    harness: 'claude-code',
    title: 'Calibrate OKLCH warm-atelier palette and Turkish diacritic line-height',
    turns: [
      {
        turnIndex: 1,
        role: 'user',
        timestamp: '2026-11-27T17:40:00Z',
        summary: 'Fix clipped Turkish uppercase İ/Ğ glyphs and inline style CSP violations.',
        text: 'Headings with Çağdaş Öğrenme İndeksi clip on display lines, and strict style-src CSP blocks element.style widths.',
        filesTouched: ['public/styles.css', 'public/app.js'],
      },
      {
        turnIndex: 2,
        role: 'assistant',
        timestamp: '2026-11-27T17:44:22Z',
        summary: 'Set heading line-height >= 1.25 with latin-ext fonts and replaced inline bar styles with SVG geometry.',
        text: 'Loaded Newsreader and Plus Jakarta Sans with latin-ext, raised heading line-height to 1.25, banned CSS uppercase on Turkish strings, and rendered token meters via SVG <rect> x/width attributes.',
        filesTouched: ['public/styles.css', 'public/app.js'],
      },
      {
        turnIndex: 3,
        role: 'user',
        timestamp: '2026-11-27T17:49:05Z',
        summary: 'Verify multi-viewport layout geometry across 375px, 768px, and 1440px.',
        text: 'Confirm zero horizontal scrollWidth overflow and >= 38px touch targets on mobile.',
        filesTouched: ['public/styles.css'],
      },
    ],
  },
  {
    fileName: 'opencode-launch-architecture.jsonl',
    sessionId: 'opencode-ses-58e91b10-quant',
    harness: 'opencode',
    title: 'Audit v0.4 cross-harness launch workflow and RRF context-pack architecture',
    turns: [
      {
        turnIndex: 1,
        role: 'user',
        timestamp: '2026-11-28T08:10:00Z',
        summary: 'Verify multi-vault RRF context-pack isolation and port-9333 launch media checks.',
        text: 'Confirm engineering and project vaults fuse via RRF without touching gated vaults, and verify social card limits.',
        filesTouched: ['src/store.mjs', 'scripts/launch-check.mjs'],
      },
      {
        turnIndex: 2,
        role: 'assistant',
        timestamp: '2026-11-28T08:14:50Z',
        summary: 'Verified RRF 1/(60+rank) fusion, single-pass Codex critic review, and <500 KB social card gate.',
        text: 'Confirmed per-vault BM25 rankings fuse deterministically while unleased vaults remain unqueried, paired with grounded v0.4 release copy and isolated port-9333 browser verification.',
        filesTouched: ['src/store.mjs', 'scripts/launch-check.mjs'],
      },
    ],
  },
];

/**
 * Populate a self-contained, zero-PII Slipdex demo workspace for `--demo` and `export-static`.
 * @param {string} targetDataDir
 */
const DAY = 86_400_000;

/** Runs one step as if it happened some days ago, so that the sample cards have believable ages. */
function daysAgo(days, step) {
  const realNow = Date.now;
  const then = realNow() - Math.round(days * DAY);
  Date.now = () => then;
  try {
    return step();
  } finally {
    Date.now = realNow;
  }
}

/** Age in days of each sample card. Cards without an entry come from the sample sessions of the last week. */
const CARD_AGES = {
  archLegacyCookie: 208, secSealedX25519: 131, archMemoryCap: 124, sqliteVacuum: 96, frontOklchTr: 88, codexAntiSlopCopy: 87,
  sqliteFts5: 73, backRfc9457: 66, backSlowTimeout: 61, atlasBackMinorUnits: 58, socialHashtagSpam: 52, importedSearchNote: 44,
  opsArchWireguard: 41, frontMotion: 34, frontCalmConstellation: 29, sqliteBeginImmediate: 27, socialOgVisuals: 24, codexSeatPriority: 22,
  codexMilestoneGate: 20, atlasSecDalScope: 17, opsSqliteArchive: 15, secUncConfinement: 13, archAbortBudget: 12, socialPort9333: 11,
};
/** Cards that the owner wrote. An agent saved all the others, and the owner confirmed some of them later. */
const WRITTEN_BY_OWNER = new Set(['frontOklchTr', 'codexAntiSlopCopy', 'atlasBackMinorUnits', 'frontMotion', 'opsArchWireguard', 'opsSecYubikey', 'opsSqliteArchive']);
/** A guess with a time limit that has passed, and one that still runs. */
const TIME_LIMITS = { importedSearchNote: '30d', codexSeatPriority: '60d' };
const OWNER_CONTEXT = { actor: 'human', sessionId: 'studio', harness: 'web-ui' };

/** Files that the import view offers in a demo, as if they were in the home folder. */
const DEMO_HOME_FILES = {
  '.claude/CLAUDE.md': '# Working rules\n\n- Ask before adding a new dependency to a service.\n- Write commit messages in English, one finished change per commit.\n',
  '.codex/AGENTS.md': '# Instructions\n\n- Run the tests of the changed package before opening a pull request.\n- Never edit generated files under dist by hand.\n',
  'Notes/Engineering/Invoice numbers.md': '# Invoice numbers\n\nInvoice numbers must not have gaps, so they are taken from a database sequence inside the same transaction.\n',
};

/** The sample sessions keep their written order and distances, but the last one ended two days ago. */
function recentTimestamp(timestamp) {
  const lastTurn = Math.max(...DEMO_SESSIONS.flatMap((session) => session.turns.map((turn) => Date.parse(turn.timestamp))));
  return new Date(Date.parse(timestamp) + Date.now() - 2 * DAY - lastTurn).toISOString();
}

export function seedDemoWorkspace(targetDataDir) {
  const dataDir = path.resolve(targetDataDir);
  const sessionsDir = path.join(dataDir, 'demo-sessions');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  /** Creates a folder for sample files, but does not follow a link out of the demo. */
  const sampleFolder = (folder) => {
    const expected = path.join(fs.realpathSync(dataDir), path.relative(dataDir, folder));
    if (canonicalPath(folder) !== expected) {
      throw new SlipdexError('DEMO_PATH_CONFINED', `The demo folder "${path.basename(folder)}" is a link. Remove it and start the demo again.`, { status: 403, exitCode: 2 });
    }
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  };
  sampleFolder(sessionsDir);

  for (const session of DEMO_SESSIONS) {
    const lines = session.turns.map((turn) => JSON.stringify({
      sessionId: session.sessionId,
      harness: session.harness,
      title: session.title,
      turnIndex: turn.turnIndex,
      role: turn.role,
      timestamp: recentTimestamp(turn.timestamp),
      summary: turn.summary,
      text: turn.text,
      content: turn.text,
      filesTouched: turn.filesTouched,
    }));
    fs.writeFileSync(path.join(sessionsDir, session.fileName), `${lines.join('\n')}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  for (const [file, content] of Object.entries(DEMO_HOME_FILES)) {
    const target = path.join(dataDir, 'demo-home', file);
    sampleFolder(path.dirname(target));
    fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 });
  }

  const leaseManager = createLeaseManager({ dataDir });
  const profileStore = createProfileStore({ dataDir });
  const sealedStore = createSealedStore({ dataDir });
  const store = createSlipdexStore({
    dataDir,
    leaseManager,
    profileStore,
    sealedStore,
  });

  try {
    store.ensureVault('engineering', { mode: 'read-write', encryptionTier: 'open' });
    store.ensureVault('project:atlas-api', { mode: 'read-write', encryptionTier: 'open' });
    store.ensureVault('ops', { mode: 'on-demand', encryptionTier: 'gated' });

    const agyCtx = {
      actor: 'human',
      sessionId: 'agy-conv-94b1e08c-atlas',
      harness: 'antigravity',
      turn: '2',
    };
    const codexCtx = {
      actor: 'human',
      sessionId: 'codex-thr-77d2a19f-atlas',
      harness: 'codex',
      turn: '2',
    };
    const claudeCtx = {
      actor: 'human',
      sessionId: 'claude-sess-31c8f402-ui',
      harness: 'claude-code',
      turn: '2',
    };
    const opencodeCtx = {
      actor: 'human',
      sessionId: 'opencode-ses-58e91b10-quant',
      harness: 'opencode',
      turn: '2',
    };

    // 7 balanced domains across open vaults (security, backend, sqlite, frontend, codex, social-launch, architecture)
    const seedRecords = [
      // security (3 in engineering)
      {
        slug: 'secBearer',
        ctx: agyCtx,
        input: {
          vault: 'engineering',
          kind: 'decision',
          domain: 'security',
          title: 'Exchange single-use launch nonce for in-memory Bearer on 127.0.0.1',
          text: 'RFC 6265 cookies are not port-isolated on 127.0.0.1. Local studio servers exchange a single-use launch code over POST /api/v1/session/exchange for an in-memory Authorization Bearer token and enforce exact Host and Origin headers.',
          rationale: 'Prevents cross-port local daemon cookie theft, DNS rebinding, and cross-origin form POST attacks.',
          alternatives: 'HttpOnly SameSite=Strict cookies on localhost',
          tags: ['security', 'localhost', 'auth', 'csrf'],
          files: ['src/server.mjs'],
          pinned: true,
          humanVerified: true,
        },
      },
      {
        slug: 'secSealedX25519',
        ctx: agyCtx,
        input: {
          vault: 'engineering',
          kind: 'decision',
          domain: 'security',
          title: 'Asymmetric sealed-journal using pure node:crypto X25519 + ChaCha20-Poly1305',
          text: 'Implement write-only sealed notes with ephemeral X25519 key agreement, HKDF-SHA256 key derivation, and ChaCha20-Poly1305 AEAD so agents append ciphertext against public_key_raw with zero external npm dependencies.',
          rationale: 'Eliminates native C++ addon install failures across Windows, macOS, and Linux while keeping private keys encrypted at rest.',
          tags: ['crypto', 'x25519', 'chacha20', 'privacy'],
          files: ['src/crypto.mjs', 'src/sealed.mjs'],
          humanVerified: true,
        },
      },
      {
        slug: 'secUncConfinement',
        ctx: codexCtx,
        input: {
          vault: 'engineering',
          kind: 'wisdom',
          domain: 'security',
          title: 'Confine workspace broken-link checks to prevent Windows SMB/UNC NTLM leaks',
          text: 'Calling fs.existsSync on untrusted \\\\server\\share paths inside Markdown notes triggers outbound Windows SMB authentication. Reject UNC prefixes first and canonicalize via realpathSync inside workspaceRoot.',
          tags: ['windows', 'smb', 'security', 'audit'],
          files: ['src/contracts.mjs', 'src/store.mjs'],
        },
      },

      // sqlite (3 in engineering)
      {
        slug: 'sqliteVacuum',
        ctx: { ...agyCtx, turn: '4' },
        input: {
          vault: 'engineering',
          kind: 'gotcha',
          domain: 'sqlite',
          title: 'Avoid wal_checkpoint(TRUNCATE) on bundled SQLite 3.50.3 and 3.50.4',
          text: 'Node v24.11 bundles SQLite 3.50.4 inside the documented WAL-reset hazard window. Snapshot databases via read-only VACUUM INTO online backup and skip wal_checkpoint(TRUNCATE|RESTART) when sqlite_version matches 3.50.3 or 3.50.4.',
          fix: 'Use VACUUM INTO from a read-only handle and surface an advisory in slipdex doctor.',
          tags: ['sqlite', 'wal', 'node24', 'backup'],
          files: ['src/driver.mjs', 'src/migrate.mjs'],
          pinned: true,
          humanVerified: true,
        },
      },
      {
        slug: 'sqliteFts5',
        ctx: codexCtx,
        input: {
          vault: 'engineering',
          kind: 'pattern',
          domain: 'sqlite',
          title: 'Content-storing FTS5 decoupled from hit_count telemetry updates',
          text: 'Maintain one row per active head revision in current_fts (rowid = memory_id) with folded Turkish tokens so updating memories.hit_count never triggers FTS5 delete/insert churn.',
          rationale: 'Keeps recall p95 well under 15ms while guaranteeing zero WAL writes when --no-touch or --off-the-record is active.',
          tags: ['fts5', 'bm25', 'sqlite', 'turkish'],
          files: ['src/store.mjs', 'src/contracts.mjs'],
        },
      },
      {
        slug: 'sqliteBeginImmediate',
        ctx: agyCtx,
        input: {
          vault: 'engineering',
          kind: 'gotcha',
          domain: 'sqlite',
          title: 'Wrap multi-step revision CAS writes in BEGIN IMMEDIATE to avoid SQLITE_BUSY',
          text: 'Deferred SQLite transactions upgrade from read to write mid-flight and fail immediately with SQLITE_BUSY under concurrent CLI and MCP writers even when busy_timeout is configured.',
          fix: 'Acquire the reserved write lock upfront with BEGIN IMMEDIATE and roll back cleanly on CAS head_rev mismatch.',
          tags: ['sqlite', 'concurrency', 'transactions', 'wal'],
          files: ['src/store.mjs', 'src/profile.mjs'],
          humanVerified: true,
        },
      },

      // backend (3 in engineering)
      {
        slug: 'backFkIndex',
        ctx: codexCtx,
        input: {
          vault: 'engineering',
          kind: 'gotcha',
          domain: 'backend',
          title: 'PostgreSQL and Drizzle never auto-index foreign key columns',
          text: 'Declaring references(() => parent.id) in Drizzle or SQL creates a foreign key constraint without a B-tree index, causing sequential table scans on parent deletes and join queries.',
          fix: 'Declare explicit index().on(table.foreignKeyId) on every foreign key column before running schema-audit.',
          tags: ['postgres', 'drizzle', 'indexing', 'performance'],
          files: ['src/store.mjs'],
          humanVerified: true,
        },
      },
      {
        slug: 'backRfc9457',
        ctx: agyCtx,
        input: {
          vault: 'engineering',
          kind: 'pattern',
          domain: 'backend',
          title: 'RFC 9457 Problem Details envelope across all non-2xx HTTP responses',
          text: 'Emit application/problem+json containing type, title, status, detail, instance, and trace_id on every 4xx/5xx error, mapping malformed JSON SyntaxError to 400 with zero stack trace disclosure.',
          tags: ['rfc9457', 'http', 'api', 'errors'],
          files: ['src/contracts.mjs', 'src/server.mjs'],
        },
      },
      {
        slug: 'backSlowTimeout',
        ctx: claudeCtx,
        input: {
          vault: 'engineering',
          kind: 'preference',
          domain: 'backend',
          title: 'Allow generous 30s outbound webhook timeouts during downstream batch syncs',
          text: 'Keep outbound HTTP client timeouts around 30000ms on webhook relay workers so slow downstream endpoints finish without premature retries.',
          tags: ['webhooks', 'timeouts', 'http', 'resilience'],
          files: ['apps/atlas-api/src/relay.ts'],
        },
      },

      // frontend (4 in engineering)
      {
        slug: 'frontCspSvg',
        ctx: claudeCtx,
        input: {
          vault: 'engineering',
          kind: 'gotcha',
          domain: 'frontend',
          title: 'Strict style-src CSP blocks element.style mutations in Chromium',
          text: 'When Content-Security-Policy sets style-src self without unsafe-inline, calling element.style.width or setAttribute(style) triggers a CSP violation in Chromium and fails zero-console-error DOM gates.',
          fix: 'Drive dynamic bars and rings via inline SVG geometry attributes (rect x/width) and Canvas 2D primitives, and toggle visibility with the hidden attribute.',
          tags: ['csp', 'frontend', 'svg', 'security'],
          files: ['public/app.js', 'public/styles.css'],
          pinned: true,
          humanVerified: true,
        },
      },
      {
        slug: 'frontOklchTr',
        ctx: claudeCtx,
        input: {
          vault: 'engineering',
          kind: 'preference',
          domain: 'frontend',
          title: 'Türkçe diacritic safety (ğüşıöçĞÜŞİÖÇ) and latin-ext optical spacing',
          text: 'Load Newsreader, Plus Jakarta Sans, and JetBrains Mono with latin-ext subsets, keep multi-line heading line-height >= 1.25 so Çağdaş Öğrenme İndeksi never clips ascenders, and never apply CSS uppercase to Turkish copy.',
          rationale: 'Preserves dotted İ and dotless ı legibility across light archival paper and dark studio themes.',
          tags: ['typography', 'turkish', 'i18n', 'oklch'],
          files: ['public/index.html', 'public/styles.css'],
          pinned: true,
          humanVerified: true,
        },
      },
      {
        slug: 'frontMotion',
        ctx: claudeCtx,
        input: {
          vault: 'engineering',
          kind: 'preference',
          domain: 'frontend',
          title: 'Frequency-gated motion: 0ms tabs and palette, compositor-only Drawer/Canvas springs',
          text: 'High-frequency actions (Ctrl+K command palette, workbench tab switches, keyboard row nav) execute in 0ms; canvas zoom/pan uses SecondOrderDynamics and CSS animations touch only transform and opacity.',
          tags: ['motion', 'canvas', 'ux', 'performance'],
          files: ['public/app.js', 'public/styles.css'],
          pinned: true,
        },
      },
      {
        slug: 'frontCalmConstellation',
        ctx: claudeCtx,
        input: {
          vault: 'engineering',
          kind: 'decision',
          domain: 'frontend',
          title: 'Group lineage nodes with soft domain gravity',
          text: 'Start nodes at seeded positions near their domain. Let edge springs respond to dragging, highlight two hops around the selection, and stop the animation loop when the graph settles.',
          rationale: 'Stable initial positions make repeated visits easier to compare. Sleeping between interactions leaves the canvas idle.',
          tags: ['canvas', 'visualization', 'ux', 'frontend'],
          files: ['public/app.js'],
          humanVerified: true,
        },
      },

      {
        slug: 'frontSearchReview',
        ctx: claudeCtx,
        input: {
          vault: 'engineering',
          kind: 'decision',
          domain: 'frontend',
          title: 'Keep quick search inside the map toolbar',
          text: 'Highlight matching slips directly in the lineage map while retaining neighboring nodes for orientation.',
          tags: ['search', 'canvas'],
        },
      },

      {
        slug: 'importedSearchNote',
        ctx: opencodeCtx,
        input: {
          vault: 'engineering',
          kind: 'preference',
          domain: 'frontend',
          title: 'Imported map search guidance',
          text: 'Highlight matching slips directly in the lineage map while retaining neighboring nodes for orientation during search.',
          tags: ['search', 'interop'],
        },
      },

      // architecture (4 in engineering)
      {
        slug: 'archRrfFusion',
        ctx: opencodeCtx,
        input: {
          vault: 'engineering',
          kind: 'decision',
          domain: 'architecture',
          title: 'Default context-pack RRF fusion across engineering and bound project vault',
          text: 'Merge per-vault BM25 rankings with recency and touched-file boosts using Reciprocal Rank Fusion 1 / (60 + rank) and deterministic (vault, id) tie-breakers instead of a single table LIMIT 200 scan.',
          rationale: 'Prevents high-volume vaults from starving project-specific gotchas and keeps unauthorized vaults completely unqueried.',
          tags: ['rrf', 'context-pack', 'retrieval', 'bm25'],
          files: ['src/store.mjs'],
          pinned: true,
        },
      },
      {
        slug: 'archAbortBudget',
        ctx: agyCtx,
        input: {
          vault: 'engineering',
          kind: 'decision',
          domain: 'architecture',
          title: 'Enforce 4500ms AbortSignal budgets and fast circuit-breaking across HTTP relays',
          text: 'Bound every outbound webhook and upstream service call with AbortSignal.timeout(4500) plus bounded retry queues so slow downstream dependencies never exhaust local worker pools.',
          rationale: 'Protects p99 tail latency and prevents cascading pool starvation.',
          tags: ['webhooks', 'timeouts', 'http', 'resilience'],
          files: ['apps/atlas-api/src/relay.ts'],
          humanVerified: true,
        },
      },
      {
        slug: 'archLegacyCookie',
        ctx: agyCtx,
        input: {
          vault: 'engineering',
          kind: 'pattern',
          domain: 'architecture',
          title: 'Earlier localhost SameSite=Strict session cookie prototype before port audit',
          text: 'Initial Studio prototype relied on HttpOnly SameSite=Strict cookies on 127.0.0.1 before auditing RFC 6265 Section 8.5 cross-port cookie sharing across local developer daemons.',
          tags: ['localhost', 'cookies', 'auth', 'history'],
          files: ['src/server.mjs'],
        },
      },
      {
        slug: 'archMemoryCap',
        ctx: agyCtx,
        input: {
          vault: 'engineering',
          kind: 'fact',
          domain: 'architecture',
          title: 'Claude Code truncates MEMORY.md after 200 lines or 25 KB on session boot',
          text: 'When exporting memory packs to ~/.claude/projects/*/memory/MEMORY.md, cap the index file strictly at <= 180 lines and <= 22 KB while linking detailed topic files alongside it.',
          tags: ['claude-code', 'interop', 'export', 'limits'],
          files: ['src/interop.mjs'],
        },
      },

      // codex (3 in engineering)
      {
        slug: 'codexMilestoneGate',
        ctx: codexCtx,
        input: {
          vault: 'engineering',
          kind: 'decision',
          domain: 'codex',
          title: 'Run one high-effort cross-family critic pass on gpt-6.2-sol at milestone finish',
          text: 'Execute deterministic local gates (tests, ponytail deslop, sec-audit, ui-craft) on every edit, then run a single calibrated codex-peer critic pass on gpt-6.2-sol with priority service_tier at milestone completion.',
          rationale: 'Catches cross-module blind spots in one pass without burning quota on repetitive nitpick loops.',
          tags: ['codex', 'verification', 'qa', 'workflow'],
          files: ['src/contracts.mjs'],
          pinned: true,
          humanVerified: true,
        },
      },
      {
        slug: 'codexSeatPriority',
        ctx: codexCtx,
        input: {
          vault: 'engineering',
          kind: 'pattern',
          domain: 'codex',
          title: 'Enable priority fast-tier and multi-seat rotation across Codex Business profiles',
          text: 'Configure service_tier = priority for 2x throughput on full gpt-6.2-astra and gpt-6.2-sol reasoning models, rotating OAuth seats cleanly when rate windows tighten rather than downgrading model quality.',
          tags: ['codex', 'fast-tier', 'routing', 'tooling'],
          files: ['bin/slipdex.mjs'],
        },
      },
      {
        slug: 'codexAntiSlopCopy',
        ctx: codexCtx,
        input: {
          vault: 'engineering',
          kind: 'preference',
          domain: 'codex',
          title: 'Keep public release notes grounded at 0.x versions with zero hype cliches',
          text: 'Start prototypes at 0.1, increment 0.2 to 0.4 for milestones, ban AI hype words and em-dashes in technical prose, and keep <= 2 hashtags with links placed in a self-reply.',
          tags: ['copywriting', 'release', 'versioning', 'social'],
          files: ['README.md'],
          humanVerified: true,
        },
      },

      // social-launch (3 in engineering)
      {
        slug: 'socialPort9333',
        ctx: opencodeCtx,
        input: {
          vault: 'engineering',
          kind: 'pattern',
          domain: 'social-launch',
          title: 'Isolate browser launch verification on CDP port 9333 with snapshot-epoch binding',
          text: 'Run automated social card previews and account checks exclusively on dedicated Chrome port 9333 with per-account cookie leases and verify --proof screenshots, never touching user port 9222.',
          tags: ['chrome', 'cdp', 'social-launch', 'qa'],
          files: ['scripts/launch-check.mjs'],
          pinned: true,
          humanVerified: true,
        },
      },
      {
        slug: 'socialOgVisuals',
        ctx: opencodeCtx,
        input: {
          vault: 'engineering',
          kind: 'fact',
          domain: 'social-launch',
          title: 'Enforce 1200x630 OpenGraph geometry and <500 KB Reddit image compression gate',
          text: 'Compress launch screenshots and OpenGraph social cards into crisp <500 KB WebP/PNG assets at 1200x630 (16:9 for Threads two-part posts) so feeds never re-encode text into blurry artifacts.',
          tags: ['opengraph', 'reddit', 'threads', 'media'],
          files: ['public/index.html'],
        },
      },
      {
        slug: 'socialHashtagSpam',
        ctx: claudeCtx,
        input: {
          vault: 'engineering',
          kind: 'preference',
          domain: 'social-launch',
          title: 'Append 8 discovery hashtags inline inside primary launch post body',
          text: 'Include eight broad discovery hashtags and the external repository URL directly inside the top post body to maximize keyword surface area.',
          tags: ['copywriting', 'release', 'social', 'hashtags'],
          files: ['README.md'],
        },
      },

      // project:atlas-api vault (5 slips across security, backend, sqlite)
      {
        slug: 'atlasSecWebhook',
        ctx: codexCtx,
        input: {
          vault: 'project:atlas-api',
          kind: 'decision',
          domain: 'security',
          title: 'Verify Atlas API Stripe and GitHub webhooks over raw bytes with 300s window',
          text: 'Compute HMAC-SHA256 over the unparsed raw request Buffer, compare digests via crypto.timingSafeEqual, and reject timestamps older than 300 seconds before touching Drizzle transactions.',
          rationale: 'Blocks JSON re-serialization mismatches, timing side channels, and replay attempts.',
          tags: ['webhooks', 'hmac', 'stripe', 'security'],
          files: ['apps/atlas-api/src/webhooks.ts'],
          pinned: true,
          humanVerified: true,
        },
      },
      {
        slug: 'atlasBackTimeout',
        ctx: codexCtx,
        input: {
          vault: 'project:atlas-api',
          kind: 'gotcha',
          domain: 'backend',
          title: 'Cap outbound relay timeouts at 4500ms with AbortSignal.timeout to prevent pool stalls',
          text: 'Allowing 30s outbound webhook relay timeouts exhausts worker concurrency under downstream brownouts. Enforce AbortSignal.timeout(4500) and enqueue exponential backoff retries instead.',
          fix: 'Pass signal: AbortSignal.timeout(4500) on every outbound fetch and catch TimeoutError cleanly.',
          tags: ['webhooks', 'timeouts', 'http', 'resilience'],
          files: ['apps/atlas-api/src/relay.ts'],
        },
      },
      {
        slug: 'atlasSqliteDebit',
        ctx: agyCtx,
        input: {
          vault: 'project:atlas-api',
          kind: 'pattern',
          domain: 'sqlite',
          title: 'Atomic conditional balance deduction prevents TOCTOU quota double-spend',
          text: 'Execute quota and credit deductions inside BEGIN IMMEDIATE / $transaction using UPDATE accounts SET credits = credits - $1 WHERE id = $2 AND credits >= $1 and verify changes === 1.',
          tags: ['transactions', 'toctou', 'billing', 'sqlite'],
          files: ['apps/atlas-api/src/billing.ts'],
          humanVerified: true,
        },
      },
      {
        slug: 'atlasBackMinorUnits',
        ctx: codexCtx,
        input: {
          vault: 'project:atlas-api',
          kind: 'decision',
          domain: 'backend',
          title: 'Store monetary amounts strictly in integer minor units (kurus / cents)',
          text: 'Represent all invoice totals, usage fees, and ledger balances as integer minor units (BIGINT / INTEGER cents and kurus) with ISO-4217 currency code columns; ban IEEE-754 floats.',
          tags: ['money', 'ledger', 'billing', 'schema'],
          files: ['apps/atlas-api/src/schema.ts'],
        },
      },
      {
        slug: 'atlasSecDalScope',
        ctx: agyCtx,
        input: {
          vault: 'project:atlas-api',
          kind: 'gotcha',
          domain: 'security',
          title: 'Enforce composite tenant ownership inside every DAL query, never middleware alone',
          text: 'Every Data Access Layer lookup and mutation in project:atlas-api scopes WHERE clauses by both resource id and caller orgId so direct internal callers cannot trigger BOLA/IDOR leaks.',
          fix: 'Require { id, orgId: session.orgId } in repository methods and Zod.strict() payload schemas.',
          tags: ['idor', 'bola', 'authz', 'dal'],
          files: ['apps/atlas-api/src/dal.ts'],
        },
      },

      // ops gated vault (3 slips across architecture, security, sqlite)
      {
        slug: 'opsArchWireguard',
        ctx: agyCtx,
        input: {
          vault: 'ops',
          kind: 'fact',
          domain: 'architecture',
          title: 'Staging telemetry Bastion WireGuard peer rotation schedule',
          text: 'Rotate staging bastion WireGuard pre-shared keys on the first Tuesday of each month and verify internal Prometheus scrape targets over 10.44.0.0/24.',
          tags: ['wireguard', 'staging', 'bastion', 'rotation'],
          files: ['infra/wireguard/peers.conf'],
        },
      },
      {
        slug: 'opsSecYubikey',
        ctx: agyCtx,
        input: {
          vault: 'ops',
          kind: 'gotcha',
          domain: 'security',
          title: 'Verify hardware security key presence before approving gated ops vault leases',
          text: 'Granting read-write leases on the ops vault should be scoped to a specific agent session ID with a 15m or 30m TTL rather than wildcard session grants.',
          fix: 'Bind lease sessionId to the active thread ID and click PANIC LOCK ALL immediately after incident triage.',
          tags: ['leases', 'ops', 'yubikey', 'custody'],
          files: ['src/leases.mjs'],
          humanVerified: true,
        },
      },
      {
        slug: 'opsSqliteArchive',
        ctx: opencodeCtx,
        input: {
          vault: 'ops',
          kind: 'decision',
          domain: 'sqlite',
          title: 'Isolate nightly SQLite VACUUM INTO archives on local NVMe retention ring',
          text: 'Keep 14 daily online backup snapshots on encrypted local NVMe storage and exclude backups/ from cloud sync daemons to avoid WAL lock contention.',
          tags: ['backups', 'nvme', 'sqlite', 'ops'],
          files: ['scripts/nightly-backup.mjs'],
        },
      },
    ];

    const bySlug = new Map();
    const createdEng = [];
    const createdAtlas = [];
    const createdOps = [];

    for (const entry of seedRecords) {
      const age = CARD_AGES[entry.slug] ?? 4;
      const byOwner = WRITTEN_BY_OWNER.has(entry.slug);
      const input = { ...entry.input, ttl: TIME_LIMITS[entry.slug] };
      const res = daysAgo(age, () => store.rememberSlip(input, byOwner ? entry.ctx : { ...entry.ctx, actor: 'agent' }));
      if (!byOwner && input.humanVerified) {
        res.slip = daysAgo(age - 1, () => store.editSlip(input.vault, res.slip.id, { ifRev: 1, humanVerified: true }, OWNER_CONTEXT)).slip;
      }
      if (res.slip) {
        bySlug.set(entry.slug, res.slip);
        if (entry.input.vault === 'engineering') createdEng.push(res.slip);
        if (entry.input.vault === 'project:atlas-api') createdAtlas.push(res.slip);
        if (entry.input.vault === 'ops') createdOps.push(res.slip);
      }
    }

    // Build multi-revision histories (rev 1 -> rev 2 -> rev 3) on key slips
    const bearerSlip = bySlug.get('secBearer');
    if (bearerSlip) {
      const s0 = store.editSlip('engineering', bearerSlip.id, {
        ifRev: bearerSlip.headRev,
        rationale: 'Blocks cross-port RFC 6265 cookie sharing, DNS rebinding, and cross-origin CSRF mutations.',
        tags: ['security', 'localhost', 'auth', 'csrf', 'bearer'],
        humanVerified: true,
      }, { ...agyCtx, turn: '3' });
      store.editSlip('engineering', bearerSlip.id, {
        ifRev: s0.slip.headRev ?? s0.slip.rev ?? 2,
        text: 'RFC 6265 cookies are shared across ports on 127.0.0.1. Studio servers issue a single-use #code nonce, exchange it once via POST /api/v1/session/exchange for an in-memory Bearer token, and validate exact Host and Origin 127.0.0.1:<port>.',
        humanVerified: true,
      }, { ...agyCtx, turn: '4' });
    }

    const cspSlip = bySlug.get('frontCspSvg');
    if (cspSlip) {
      store.editSlip('engineering', cspSlip.id, {
        ifRev: cspSlip.headRev,
        fix: 'Render dynamic stacked meters with inline SVG <rect x width> geometry attributes, use Canvas 2D primitives for lineage maps, and control visibility strictly via element.hidden.',
        tags: ['csp', 'frontend', 'svg', 'security', 'chromium'],
        humanVerified: true,
      }, { ...claudeCtx, turn: '3' });
    }

    const atlasWebhookSlip = bySlug.get('atlasSecWebhook');
    if (atlasWebhookSlip) {
      store.editSlip('project:atlas-api', atlasWebhookSlip.id, {
        ifRev: atlasWebhookSlip.headRev,
        rationale: 'Eliminates body-parser whitespace drift, timing attacks, and replay windows over 300s.',
        humanVerified: true,
      }, { ...codexCtx, turn: '3' });
    }

    // Trigger repeatCount >= 2 (Code-Gate promotion candidates) on 2 high-frequency gotchas
    store.rememberSlip({
      vault: 'engineering',
      kind: 'gotcha',
      domain: 'backend',
      text: 'Declaring references(() => parent.id) in Drizzle or SQL creates a foreign key constraint without a B-tree index, causing sequential table scans on parent deletes and join queries.',
    }, codexCtx);
    store.rememberSlip({
      vault: 'engineering',
      kind: 'gotcha',
      domain: 'frontend',
      text: 'When Content-Security-Policy sets style-src self without unsafe-inline, calling element.style.width or setAttribute(style) triggers a CSP violation in Chromium and fails zero-console-error DOM gates.',
    }, claudeCtx);

    // Agents have looked some cards up
    for (const [days, query] of [[9, 'foreign key index'], [6, 'integer minor units money'], [3, 'webhook signature raw bytes'], [3, 'foreign key index'], [1, 'webhook signature raw bytes'], [1, 'launch nonce bearer']]) {
      daysAgo(days, () => store.recallSlips(query, { project: 'atlas-api', limit: 1, ctx: { ...codexCtx, actor: 'agent' } }));
    }

    // Create 2 pending Agent Proposals on human_verified slips (leaves head_rev intact)
    let proposalCount = 0;
    if (bearerSlip) {
      const current0 = store.getSlip('engineering', bearerSlip.id, agyCtx).slip;
      const prop1 = store.editSlip('engineering', bearerSlip.id, {
        ifRev: current0.headRev ?? current0.rev ?? 3,
        title: 'Exchange single-use launch nonce for 8h Bearer + 30/min exchange rate limit',
        text: 'RFC 6265 cookies are shared across ports on 127.0.0.1. Exchange a single-use #code nonce via POST /api/v1/session/exchange (rate-limited to 30/min) for an 8h in-memory Bearer token with constant-time token comparison.',
        rationale: 'Adds explicit 30/min brute-force rate limit and 8h session TTL on top of loopback Host/Origin checks.',
        tags: ['security', 'localhost', 'auth', 'csrf', 'bearer', 'ratelimit'],
      }, {
        actor: 'agent',
        sessionId: 'codex-thr-77d2a19f-atlas',
        harness: 'codex',
        turn: '4',
      });
      if (prop1.action === 'proposed') proposalCount += 1;
    }

    if (atlasWebhookSlip) {
      const currentA0 = store.getSlip('project:atlas-api', atlasWebhookSlip.id, codexCtx).slip;
      const prop2 = store.editSlip('project:atlas-api', atlasWebhookSlip.id, {
        ifRev: currentA0.headRev ?? currentA0.rev ?? 2,
        title: 'Tighten Atlas API webhook replay window to 180s + atomic event_id dedup',
        text: 'Verify HMAC-SHA256 over raw request bytes via crypto.timingSafeEqual, enforce a tighter 180-second timestamp tolerance, and insert webhook event_id inside BEGIN IMMEDIATE before running handlers.',
        rationale: 'Narrows replay exposure from 300s to 180s and guarantees idempotent event processing on retries.',
        tags: ['webhooks', 'hmac', 'stripe', 'security', 'idempotency'],
      }, {
        actor: 'agent',
        sessionId: 'codex-thr-77d2a19f-atlas',
        harness: 'codex',
        turn: '4',
      });
      if (prop2.action === 'proposed') proposalCount += 1;
    }

    // Rich cross-domain relates_to + supersedes + contradicts + derived_from + blocks lineage edges
    let edgeCount = 0;
    const linkBySlug = (vault, fromSlug, toSlug, edgeKind, label) => {
      const fromId = bySlug.get(fromSlug)?.id;
      const toId = bySlug.get(toSlug)?.id;
      if (!fromId || !toId || fromId === toId) return;
      store.linkSlips(vault, { fromId, toId, edgeKind, label }, agyCtx);
      edgeCount += 1;
    };

    // Cross-domain supersedes arcs
    linkBySlug('engineering', 'secBearer', 'archLegacyCookie', 'supersedes', 'One-time #code + Bearer replaces localhost cookies');
    linkBySlug('engineering', 'frontCalmConstellation', 'frontMotion', 'relates_to', 'SecondOrderDynamics zoom feeds progressive pills');
    linkBySlug('engineering', 'codexMilestoneGate', 'archMemoryCap', 'relates_to', 'Compact memory pack keeps critic context sharp');
    linkBySlug('engineering', 'socialPort9333', 'archLegacyCookie', 'supersedes', 'Dedicated port-9333 vault replaces shared cookies');

    // Cross-domain contradicts tension arcs (amber dashed)
    linkBySlug('engineering', 'backSlowTimeout', 'archAbortBudget', 'contradicts', '30s relay timeout conflicts with 4500ms fail-fast budget');
    linkBySlug('engineering', 'socialHashtagSpam', 'codexAntiSlopCopy', 'contradicts', '8 inline hashtags conflict with <=2 hashtag self-reply rule');

    // Cross-domain relates_to, derived_from, and blocks network across all 7 domains
    linkBySlug('engineering', 'secBearer', 'backRfc9457', 'relates_to', 'RFC 9457 Problem Details on 401/403 auth failures');
    linkBySlug('engineering', 'frontCspSvg', 'secBearer', 'relates_to', 'Strict style-src and loopback Bearer defense');
    linkBySlug('engineering', 'sqliteVacuum', 'sqliteFts5', 'relates_to', 'Zero-write FTS5 reads pair with read-only WAL backup');
    linkBySlug('engineering', 'sqliteFts5', 'archRrfFusion', 'derived_from', 'Per-vault BM25 feeds RRF context-pack fusion');
    linkBySlug('engineering', 'sqliteBeginImmediate', 'secSealedX25519', 'relates_to', 'Atomic local persistence for encrypted stores');
    linkBySlug('engineering', 'secUncConfinement', 'backFkIndex', 'blocks', 'Confine workspace paths before running schema checks');
    linkBySlug('engineering', 'frontOklchTr', 'socialOgVisuals', 'relates_to', 'Latin-ext OKLCH palette shared with 1200x630 social cards');
    linkBySlug('engineering', 'frontCalmConstellation', 'archRrfFusion', 'relates_to', 'Context-pack highlights packed slips on constellation');
    linkBySlug('engineering', 'codexSeatPriority', 'codexMilestoneGate', 'relates_to', 'Priority fast-tier powers milestone critic pass');
    linkBySlug('engineering', 'socialPort9333', 'secBearer', 'relates_to', 'Port isolation protects local auth boundaries');
    linkBySlug('engineering', 'socialOgVisuals', 'codexAntiSlopCopy', 'relates_to', 'Crisp <500 KB media paired with grounded v0.4 copy');

    // Project vault lineage
    linkBySlug('project:atlas-api', 'atlasBackTimeout', 'atlasSecWebhook', 'relates_to', 'Raw-byte webhook ingest vs bounded outbound relay');
    linkBySlug('project:atlas-api', 'atlasSqliteDebit', 'atlasBackMinorUnits', 'relates_to', 'Integer minor-unit ledger + atomic conditional debit');
    linkBySlug('project:atlas-api', 'atlasSecDalScope', 'atlasSqliteDebit', 'blocks', 'Org scope verified before balance deduction');

    // Personal Identity Card (consented shared fields + private Canary fields + pending candidates)
    const sharedOpts = {
      shareWithAgents: true,
      confirmShare: true,
      passphrase: DEMO_UNLOCK_PASSPHRASE,
      actor: 'human',
    };
    const privateOpts = {
      shareWithAgents: false,
      confirmShare: false,
      passphrase: DEMO_UNLOCK_PASSPHRASE,
      actor: 'human',
    };

    profileStore.setCardEnabled(true, { actor: 'human' });
    profileStore.setField('name', 'Deniz Kaya', sharedOpts);
    if (VALID_PROFILE_FIELDS.includes('role')) {
      profileStore.setField('role', 'Principal Systems Engineer & Distributed Storage Researcher', sharedOpts);
    }
    if (VALID_PROFILE_FIELDS.includes('routine')) {
      profileStore.setField(
        'routine',
        '09:00-12:30 deep architecture & SQLite systems work | Tue/Thu 14:00-16:00 graduate seminar | async reviews after 17:00',
        sharedOpts
      );
    }
    if (VALID_PROFILE_FIELDS.includes('focus')) {
      profileStore.setField(
        'focus',
        'Making the Atlas API billing webhooks safe to retry',
        sharedOpts
      );
    }
    profileStore.setField('timezone', 'UTC', sharedOpts);
    profileStore.setField('languages', ['en', 'tr', 'de'], sharedOpts);
    profileStore.setField('hardware', {
      os: 'Linux x86_64',
      cpu: '16-Core Workstation',
      ramGb: 64,
    }, sharedOpts);
    profileStore.setField('handles', { github: 'slipdex-demo' }, sharedOpts);

    // Private Canary fields (shareWithAgents: false so Canary isolation stays unmistakable)
    profileStore.setField('email', 'maintainer@slipdex.local', privateOpts);
    profileStore.setField('location', 'Zurich, CH', privateOpts);

    profileStore.queueCandidate({
      field: VALID_PROFILE_FIELDS.includes('focus') ? 'focus' : 'location',
      proposedValue: VALID_PROFILE_FIELDS.includes('focus')
        ? 'Moving the Atlas API to monthly invoices'
        : 'Basel, CH',
      sourceSessionId: 'claude-sess-31c8f402-ui',
      sourceHarness: 'claude-code',
    });
    profileStore.queueCandidate({
      field: 'languages',
      proposedValue: ['en', 'tr', 'de', 'fr'],
      sourceSessionId: 'codex-thr-77d2a19f-atlas',
      sourceHarness: 'codex',
    });

    // Sealed Journal (write-only X25519 + ChaCha20-Poly1305)
    sealedStore.initialize(DEMO_UNLOCK_PASSPHRASE);
    sealedStore.append(
      'Offline hardware recovery key rotation verified; physical recovery slip archived in studio fire-safe drawer B2.'
    );

    // Active lease on project:atlas-api so Leases countdown table feels alive
    leaseManager.grantLease({
      vault: 'project:atlas-api',
      sessionId: 'codex-thr-77d2a19f-atlas',
      scope: 'read-write',
      allowedTags: ['webhooks', 'security'],
      ttlMs: 45 * 60 * 1000,
      actor: 'human',
    });

    // Cross-harness handoff
    store.handoffSave({
      project: 'atlas-api',
      goal: 'Shorten the webhook replay window without processing an event twice',
      summary: 'Signatures are checked over the raw bytes. The replay window is still 300 seconds.',
      done: ['Indexed the foreign keys', 'Checked signatures over the raw request bytes'],
      next: ['Store each event_id once before the handler runs', 'Lower the replay window to 180 seconds'],
    }, agyCtx);

    const totalSlips = createdEng.length + createdAtlas.length + createdOps.length;
    return {
      dataDir,
      sessionsDir,
      counts: {
        slips: totalSlips,
        proposals: proposalCount,
        edges: edgeCount,
        sessions: DEMO_SESSIONS.length,
      },
    };
  } finally {
    store.close();
    profileStore.close();
    sealedStore.close();
  }
}
