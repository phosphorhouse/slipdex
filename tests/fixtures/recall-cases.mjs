/**
 * Recall fixture: a made-up memory with questions a person or an agent would really type.
 *
 * `slips` are stored through the normal write path. `after` describes what happens to an entry later
 * (replaced, archived, expired). Each case names the entry that answers it; `expect: null` means that
 * nothing in this memory answers the question. `set: 'tune'` was used while improving the ranking.
 * `set: 'held'` was written at the same time and is only used for reporting and for the thresholds.
 */
export const slips = [
  { key: 'pg-fk', kind: 'gotcha', domain: 'backend', text: 'PostgreSQL does not create indexes for foreign keys, so joins and cascading deletes scan the whole table.', fix: 'Add an explicit index on every foreign key column.', tags: ['postgres', 'prisma'] },
  { key: 'keyset', kind: 'decision', domain: 'backend', text: 'Public list endpoints use keyset pagination with an opaque cursor.', rationale: 'OFFSET gets slower on every page after 100k rows.', tags: ['api', 'sayfalama'] },
  { key: 'problem-json', kind: 'decision', domain: 'backend', text: 'All API errors are returned as RFC 9457 application/problem+json.', rationale: 'One parser on the client and no stack traces in responses.', tags: ['api', 'errors'] },
  { key: 'idempotency', kind: 'pattern', domain: 'backend', text: 'Payment requests carry an Idempotency-Key header and the server stores the first response for 24 hours.', tags: ['payments', 'odeme'] },
  { key: 'wal-busy', kind: 'gotcha', domain: 'sqlite', text: 'node:sqlite starts with busy_timeout 0, so a second writer fails at once with SQLITE_BUSY.', fix: 'Set PRAGMA busy_timeout = 5000 and use WAL mode.', tags: ['node', 'wal'] },
  { key: 'fts-sync', kind: 'gotcha', domain: 'sqlite', text: 'External content FTS5 tables return wrong rows when the content table changes without a trigger.', fix: 'Rebuild the index or keep insert, update and delete triggers.', tags: ['fts5'] },
  { key: 'backup-where', kind: 'fact', domain: 'operations', text: 'Nightly database backups are written to the D: drive and kept for 30 days.', tags: ['backup', 'yedek'] },
  { key: 'restore-drill', kind: 'pattern', domain: 'operations', text: 'Test a restore on the first Monday of each month by loading the newest dump into a scratch container.', tags: ['restore'] },
  { key: 'deploy-friday', kind: 'preference', domain: 'operations', text: 'Never deploy to production on Friday afternoon.', tags: ['release', 'yayin'] },
  { key: 'rollback', kind: 'pattern', domain: 'operations', text: 'To roll back a release, redeploy the previous image tag and leave the migrations in place.', tags: ['release', 'docker'] },
  { key: 'staging-url', kind: 'fact', domain: 'operations', text: 'The staging server listens on port 8443 and only accepts VPN addresses.', tags: ['staging', 'vpn'] },
  { key: 'log-retention', kind: 'decision', domain: 'operations', text: 'Application logs are deleted after 14 days.', rationale: 'They contain IP addresses.', tags: ['logs', 'privacy'] },
  { key: 'dark-default', kind: 'preference', domain: 'design', text: 'Interfaces follow the system theme and never force dark mode.', tags: ['theme', 'tema'] },
  { key: 'no-purple', kind: 'preference', domain: 'design', text: 'Do not use purple gradients or sparkle icons in any interface.', tags: ['color'] },
  { key: 'tr-uppercase', kind: 'gotcha', domain: 'design', text: 'CSS text-transform: uppercase turns i into I on pages without lang="tr".', fix: 'Set lang="tr" or write the label in capitals.', tags: ['turkish', 'css'] },
  { key: 'font-latin-ext', kind: 'gotcha', domain: 'design', text: 'Web fonts without the latin-ext subset fall back for ğ, ş and ı.', fix: 'Load the latin-ext subset.', tags: ['font', 'turkish'] },
  { key: 'button-verb', kind: 'preference', domain: 'design', text: 'Button labels say what happens, such as "Export invoice" instead of "Submit".', tags: ['copy'] },
  { key: 'motion-short', kind: 'preference', domain: 'design', text: 'Animations stay under 200 ms and respect prefers-reduced-motion.', tags: ['motion'] },
  { key: 'react-effect', kind: 'gotcha', domain: 'frontend', text: 'Fetching inside useEffect without an abort controller shows stale results when the user types quickly.', fix: 'Abort the previous request or use a query library.', tags: ['react'] },
  { key: 'hydration-date', kind: 'gotcha', domain: 'frontend', text: 'Rendering new Date() during server rendering causes a hydration mismatch.', fix: 'Render the time after mount.', tags: ['next.js', 'ssr'] },
  { key: 'state-lib', kind: 'decision', domain: 'frontend', text: 'Shared client state lives in Zustand stores.', rationale: 'Smaller than Redux and works outside components.', tags: ['react', 'state'] },
  { key: 'form-lib', kind: 'decision', domain: 'frontend', text: 'Forms are validated with Zod schemas shared between client and server.', rationale: 'One definition of valid input.', tags: ['forms', 'validation'] },
  { key: 'img-size', kind: 'pattern', domain: 'frontend', text: 'Give every image a width and height so that the page does not jump while loading.', tags: ['performance', 'cls'] },
  { key: 'token-memory', kind: 'decision', domain: 'security', text: 'Access tokens stay in memory and refresh tokens live in an HttpOnly cookie.', rationale: 'Script injection cannot read either of them.', tags: ['auth', 'oturum'] },
  { key: 'pw-hash', kind: 'decision', domain: 'security', text: 'Passwords are hashed with Argon2id, 64 MB and 3 iterations.', rationale: 'bcrypt truncates input at 72 bytes.', tags: ['auth', 'sifre'] },
  { key: 'env-secrets', kind: 'preference', domain: 'security', text: 'Secrets come from environment variables and are never committed.', tags: ['secrets'] },
  { key: 'rate-login', kind: 'pattern', domain: 'security', text: 'Limit sign-in attempts to five per minute for each account and address.', tags: ['auth', 'rate-limit'] },
  { key: 'csp-inline', kind: 'gotcha', domain: 'security', text: 'A strict Content-Security-Policy blocks inline style attributes set from HTML.', fix: 'Use classes or set styles through the DOM API.', tags: ['csp'] },
  { key: 'commit-style', kind: 'preference', domain: 'workflow', text: 'Commit messages are written in English and in the imperative mood.', tags: ['git'] },
  { key: 'small-pr', kind: 'preference', domain: 'workflow', text: 'Keep pull requests under 400 changed lines.', tags: ['git', 'review'] },
  { key: 'test-first', kind: 'preference', domain: 'workflow', text: 'Write a failing test before fixing a bug.', tags: ['testing', 'test'] },
  { key: 'flaky-clock', kind: 'gotcha', domain: 'testing', text: 'Tests that depend on the real clock fail around midnight.', fix: 'Inject a fake clock.', tags: ['flaky'] },
  { key: 'browser-tests', kind: 'decision', domain: 'testing', text: 'End-to-end tests run in Playwright with Chromium only.', rationale: 'Three browsers tripled the run time and found nothing new.', tags: ['e2e'] },
  { key: 'node-version', kind: 'fact', domain: 'tooling', text: 'The project needs Node 22.13 or newer because it uses node:sqlite.', tags: ['node'] },
  { key: 'pkg-manager', kind: 'preference', domain: 'tooling', text: 'Use pnpm for every JavaScript project.', tags: ['npm'] },
  { key: 'win-path', kind: 'gotcha', domain: 'tooling', text: 'Git Bash rewrites arguments that start with a slash into Windows paths.', fix: 'Set MSYS_NO_PATHCONV=1 for that command.', tags: ['windows'] },
  { key: 'ps-quotes', kind: 'gotcha', domain: 'tooling', text: 'PowerShell 5 drops double quotes when it passes JSON to native programs.', fix: 'Send the JSON through a file or standard input.', tags: ['windows', 'powershell'] },
  { key: 'gpu-memory', kind: 'fact', domain: 'hardware', text: 'The workstation has 16 GB of video memory, enough for a 14B model at 4-bit.', tags: ['gpu', 'ekran-karti'] },
  { key: 'whisper-tr', kind: 'fact', domain: 'speech', text: 'Large-v3-turbo transcribed Turkish recordings with a 9 percent word error rate.', tags: ['whisper', 'benchmark'] },
  { key: 'mic-gain', kind: 'gotcha', domain: 'speech', text: 'Recordings clip when Windows microphone boost is on.', fix: 'Turn off boost and set the input level to 70 percent.', tags: ['audio', 'mikrofon'] },
  { key: 'invoice-vat', kind: 'fact', domain: 'finance', text: 'Invoices to customers in the EU show the reverse charge note and no VAT.', tags: ['invoice', 'fatura'] },
  { key: 'currency', kind: 'gotcha', domain: 'finance', text: 'Floating point amounts lose cents when they are added.', fix: 'Store money as integer minor units.', tags: ['money', 'para'] },
  { key: 'meeting-notes', kind: 'preference', domain: 'writing', text: 'Bana gönderilen özetler kısa ve maddeler halinde olsun.', tags: ['summary', 'ozet'] },
  { key: 'tr-tone', kind: 'preference', domain: 'writing', text: 'Müşteri e-postalarında resmi dil kullan, ünlem işareti kullanma.', tags: ['email', 'tone'] },

  // Entries that must stay out of the way.
  { key: 'state-old', kind: 'decision', domain: 'frontend', text: 'Shared client state lives in Redux Toolkit slices.', rationale: 'The team knew Redux.', tags: ['react', 'state'], after: { supersededBy: 'state-lib' } },
  { key: 'pw-old', kind: 'decision', domain: 'security', text: 'Passwords are hashed with bcrypt at cost 12.', rationale: 'It was the framework default.', tags: ['auth', 'sifre'], after: { supersededBy: 'pw-hash' } },
  { key: 'backup-old', kind: 'fact', domain: 'operations', text: 'Database backups are uploaded to the old FTP server every Sunday.', tags: ['backup', 'yedek'], after: { archived: true } },
  { key: 'pkg-trial', kind: 'decision', domain: 'tooling', text: 'Trial: use Bun instead of pnpm for JavaScript projects.', rationale: 'Testing install speed for two weeks.', tags: ['npm'], tentative: true, after: { expired: true } },
  { key: 'staging-trial', kind: 'fact', domain: 'operations', text: 'The staging server is temporarily reachable without VPN on port 9000.', tags: ['staging', 'vpn'], tentative: true, after: { expired: true } },
];

export const cases = [
  // Loosely worded English
  { set: 'tune', q: 'why are my deletes so slow in postgres', expect: 'pg-fk' },
  { set: 'tune', q: 'how do we do paging on list endpoints', expect: 'keyset' },
  { set: 'tune', q: 'where do the database backups go', expect: 'backup-where' },
  { set: 'tune', q: 'which package manager should I use', expect: 'pkg-manager' },
  { set: 'tune', q: 'what do we use for hashing a password', expect: 'pw-hash' },
  { set: 'tune', q: 'can I ship to prod on a friday', expect: 'deploy-friday' },
  { set: 'tune', q: 'database is locked error when two processes write', expect: 'wal-busy' },
  { set: 'tune', q: 'how long are the logs kept', expect: 'log-retention' },
  { set: 'tune', q: 'what should a button say', expect: 'button-verb' },
  { set: 'tune', q: 'undo a bad release', expect: 'rollback' },
  { set: 'held', q: 'what format do api errors have', expect: 'problem-json' },
  { set: 'held', q: 'how do we avoid charging a customer twice', expect: 'idempotency' },
  { set: 'held', q: 'should I force dark theme', expect: 'dark-default' },
  { set: 'held', q: 'where are access tokens stored', expect: 'token-memory' },
  { set: 'held', q: 'how big can a pull request be', expect: 'small-pr' },
  { set: 'held', q: 'page jumps while images load', expect: 'img-size' },
  { set: 'held', q: 'old search results appear when typing fast', expect: 'react-effect' },
  { set: 'held', q: 'how should money amounts be stored', expect: 'currency' },
  { set: 'held', q: 'how much vram do I have', expect: 'gpu-memory' },
  { set: 'held', q: 'which browsers do the e2e tests cover', expect: 'browser-tests' },

  // Turkish questions, with suffixes and with or without Turkish letters
  { set: 'tune', lang: 'tr', q: 'yedekleri nereye alıyoruz', expect: 'backup-where' },
  { set: 'tune', lang: 'tr', q: 'şifreleri nasıl saklıyoruz', expect: 'pw-hash' },
  { set: 'tune', lang: 'tr', q: 'cuma günü yayına çıkabilir miyim', expect: 'deploy-friday' },
  { set: 'tune', lang: 'tr', q: 'hangi paket yöneticisini kullanıyoruz', expect: 'pkg-manager' },
  { set: 'tune', lang: 'tr', q: 'karanlık tema zorunlu mu', expect: 'dark-default' },
  { set: 'tune', lang: 'tr', q: 'müşteriye yazarken nasıl bir dil kullanmalıyım', expect: 'tr-tone' },
  { set: 'tune', lang: 'tr', q: 'mikrofon kaydı neden patlıyor', expect: 'mic-gain' },
  { set: 'tune', lang: 'tr', q: 'commit mesajlarını hangi dilde yazıyoruz', expect: 'commit-style' },
  { set: 'held', lang: 'tr', q: 'faturada kdv gösteriyor muyuz', expect: 'invoice-vat' },
  { set: 'held', lang: 'tr', q: 'ekran kartımın belleği ne kadar', expect: 'gpu-memory' },
  { set: 'held', lang: 'tr', q: 'turkce harfler yazi tipinde bozuk cikiyor', expect: 'font-latin-ext' },
  { set: 'held', lang: 'tr', q: 'sayfalamayı nasıl yapıyoruz', expect: 'keyset' },
  { set: 'held', lang: 'tr', q: 'özetleri nasıl istiyorum', expect: 'meeting-notes' },
  { set: 'held', lang: 'tr', q: 'ödemelerde çift çekimi nasıl önlüyoruz', expect: 'idempotency' },
  { set: 'held', lang: 'tr', q: 'hata düzeltmeden önce test yazmalı mıyım', expect: 'test-first' },
  { set: 'held', lang: 'tr', q: 'animasyonlar ne kadar sürmeli', expect: 'motion-short' },

  // Typing mistakes and identifiers
  { set: 'tune', q: 'pagniation cursor', expect: 'keyset' },
  { set: 'tune', q: 'SQLITE_BUSY', expect: 'wal-busy' },
  { set: 'tune', q: 'MSYS_NO_PATHCONV', expect: 'win-path' },
  { set: 'held', q: 'hydraton mismatch', expect: 'hydration-date' },
  { set: 'held', q: 'playwrigth', expect: 'browser-tests' },
  { set: 'held', q: 'RFC 9457', expect: 'problem-json' },
  { set: 'held', q: 'Next.js ssr date', expect: 'hydration-date' },

  // Replaced, archived and expired entries must not come back
  { set: 'tune', q: 'redux or zustand for shared state', expect: 'state-lib', never: ['state-old'] },
  { set: 'tune', q: 'bun or pnpm', expect: 'pkg-manager', never: ['pkg-trial'] },
  { set: 'held', q: 'bcrypt password cost', expect: 'pw-hash', never: ['pw-old'] },
  { set: 'held', q: 'staging server port vpn', expect: 'staging-url', never: ['staging-trial'] },
  { set: 'held', q: 'backup ftp server sunday', expect: 'backup-where', never: ['backup-old'] },

  // Nothing in this memory answers these
  { set: 'tune', q: 'what is the wifi password at the office', expect: null },
  { set: 'tune', q: 'how do I train a cat', expect: null },
  { set: 'tune', lang: 'tr', q: 'bugün hava nasıl', expect: null },
  { set: 'held', q: 'kubernetes ingress annotations', expect: null },
  { set: 'held', q: 'who won the football match', expect: null },
  { set: 'held', lang: 'tr', q: 'en yakın eczane nerede', expect: null },
];

/** Store the fixture through the public store API and return `key -> slip id`. */
export function seedRecallFixture(store, { now = Date.now() } = {}) {
  const ctx = { actor: 'human', sessionId: 'recall-fixture', harness: 'cli' };
  const ids = new Map();
  for (const { key, after, ...input } of slips) {
    const extra = after?.expired ? { expiresAt: now - 86_400_000 } : {};
    const result = store.rememberSlip({ vault: 'engineering', ...input, ...extra }, ctx);
    if (!result.slip) throw new Error(`Fixture entry ${key} was not stored: ${result.action}`);
    ids.set(key, result.slip.id);
  }
  for (const { key, after } of slips) {
    if (after?.archived) store.archiveSlip('engineering', ids.get(key), { ifRev: 1 }, ctx);
    if (after?.supersededBy) {
      store.editSlip('engineering', ids.get(key), { ifRev: 1, state: 'superseded', supersededBy: ids.get(after.supersededBy) }, ctx);
    }
  }
  return ids;
}

/** Ask every question in `list` and return the totals. */
export function measureRecall(store, ids, list) {
  const keyOf = new Map([...ids].map(([key, id]) => [id, key]));
  const total = { answerable: 0, top1: 0, top3: 0, reciprocal: 0, turkish: 0, turkishTop3: 0, unanswerable: 0, unclaimed: 0, leaks: 0 };
  const misses = [];
  for (const item of list) {
    const { hits } = store.recallSlips(item.q, { limit: 8, noTouch: true });
    const found = hits.map((hit) => keyOf.get(hit.id));
    total.leaks += found.filter((key) => slips.find((slip) => slip.key === key)?.after).length;
    if (item.expect === null) {
      total.unanswerable += 1;
      // A hit that recall itself marks as partial does not claim to be the answer.
      if (hits.every((hit) => hit.match === 'partial')) total.unclaimed += 1;
      else misses.push({ q: item.q, expect: null, found: found.slice(0, 3) });
      continue;
    }
    const rank = found.indexOf(item.expect) + 1;
    total.answerable += 1;
    if (rank === 1) total.top1 += 1;
    if (rank >= 1 && rank <= 3) total.top3 += 1;
    if (rank) total.reciprocal += 1 / rank;
    if (item.lang === 'tr') {
      total.turkish += 1;
      if (rank >= 1 && rank <= 3) total.turkishTop3 += 1;
    }
    if (rank !== 1) misses.push({ q: item.q, expect: item.expect, rank: rank || null, found: found.slice(0, 3) });
  }
  return { ...total, mrr: Number((total.reciprocal / total.answerable).toFixed(3)), misses };
}
