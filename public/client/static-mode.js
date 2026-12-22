'use strict';

// The same operations as the server, in memory, for the static demo and static exports.

function staticSlips() {
  return Object.entries(state.slipsByVault || {}).flatMap(([vault, items]) => all(items).map((slip) => ({ ...slip, vault })));
}

function rrf(items, query) {
  const terms = words(query);
  const signals = items.map((slip) => {
    const title = words(titleOf(slip) + ' ' + domainOf(slip) + ' ' + tagsOf(slip.tags).join(' '));
    const body = words(slip.text + ' ' + (slip.fix || '') + ' ' + (slip.rationale || ''));
    return { slip, title: terms.reduce((sum, term) => sum + Number(title.includes(term)), 0),
      body: terms.reduce((sum, term) => sum + Number(body.includes(term)), 0) };
  }).filter((hit) => !terms.length || hit.title || hit.body);
  const scores = new Map();
  for (const channel of ['title', 'body', 'usage']) {
    const score = (hit) => channel === 'usage' ? (hit.slip.hitCount || 0) + 3 * Number(hit.slip.pinned) : hit[channel];
    signals.filter((hit) => channel === 'usage' || score(hit) > 0)
      .sort((a, b) => score(b) - score(a) || keyOf(a.slip).localeCompare(keyOf(b.slip)))
      .forEach(({ slip }, index) => scores.set(slip, (scores.get(slip) || 0) + 1 / (60 + index + 1)));
  }
  return [...scores].sort((a, b) => b[1] - a[1]).map(([slip]) => slip);
}

async function staticPack(query, budget, domain, vault = 'engineering') {
  const sections = { preferences: [], gotchas: [], decisionsAndPatterns: [] };
  const profile = state.offTheRecord ? {} : state.profile || {};
  const sharedProfile = profile.agentPreviewJson || null;
  const profileText = sharedProfile ? profile.agentPreviewMarkdown || '## Shared profile\n' + JSON.stringify(sharedProfile) : '';
  const headings = { preferences: t('pack.legendPreferences'), gotchas: t('pack.legendGotchas'), decisionsAndPatterns: 'Decisions & patterns' };
  const vaultPolicy = all(state.vaults).find((item) => item.name === vault);
  const canRead = !state.offTheRecord && (!vaultPolicy || (vaultPolicy.mode !== 'write-only' && vaultPolicy.encryptionTier === 'open'));
  const options = canRead ? staticSlips().filter((slip) => (slip.state || 'active') === 'active' &&
    vaultOf(slip) === vault && (!domain || domainOf(slip) === domain)) : [];
  const line = (slip) => '- **' + titleOf(slip) + '** (' + keyOf(slip) + '): ' + (slip.text || '') +
    (slip.fix ? '\n  Fix: ' + slip.fix : '') + (slip.rationale ? '\n  Rationale: ' + slip.rationale : '');
  const assemble = (includeProfile) => ['# Context pack', includeProfile && profileText,
    ...Object.entries(sections).map(([key, list]) => list.length ? '## ' + headings[key] + '\n' + list.map(line).join('\n') : ''),
  ].filter(Boolean).join('\n\n');
  const includeProfile = tokenEstimate(assemble(true)) <= budget;
  const packedIds = [];
  for (const slip of rrf(options, query)) {
    const list = sections[sectionOf(slip)];
    list.push(slip);
    if (tokenEstimate(assemble(includeProfile)) > budget) list.pop();
    else packedIds.push(keyOf(slip));
  }
  const markdown = assemble(includeProfile);
  return { query, budgetTokens: budget, estimatedTokens: tokenEstimate(markdown), sha256: await digest(markdown),
    sections, sharedProfile: includeProfile ? sharedProfile : null, markdown, packedIds, vaultsQueried: canRead ? [vault] : [] };
}

function listStaticSlips() {
  const { vault, state: status, kind, domain, tag, q } = slipFilters;
  const policy = all(state.vaults).find((item) => item.name === vault);
  if (policy?.locked || policy?.mode === 'write-only') return [];
  const matched = staticSlips().filter((slip) => vaultOf(slip) === vault && (slip.state || 'active') === status &&
    (!kind || slip.kind === kind) && (!domain || domainOf(slip) === domain) && (!tag || tagsOf(slip.tags).some((item) => fold(item) === fold(tag))));
  return q ? rrf(matched, q) : matched.sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.id - b.id);
}

function staticDetail(slip) {
  const key = keyOf(slip);
  const existing = state.detailsByKey[key];
  if (existing) return existing;
  const item = staticSlips().find((candidate) => keyOf(candidate) === key);
  if (!item) throw new Error(localText('This slip is unavailable in the static workspace.', 'Bu kayıt statik çalışma alanında yok.'));
  return { slip: item, revisions: [item], proposals: [], edges: [] };
}

function staticStoreSlip(slip, previous) {
  const vault = vaultOf(slip);
  const key = keyOf(slip);
  const items = all(Object.hasOwn(state.slipsByVault, vault) ? state.slipsByVault[vault] : []);
  state.slipsByVault[vault] = [...items.filter((item) => String(item.id) !== String(slip.id)), slip];
  const before = previous || state.detailsByKey[key];
  const revisions = all(before?.revisions).filter((item) => Number(item.rev) !== revOf(slip));
  const edges = all(before?.edges);
  state.detailsByKey[key] = { slip, revisions: [...revisions, slip], edges, proposals: all(before?.proposals) };
  state.graph = { ...graphData(), nodes: [...all(graphData().nodes).filter((node) => keyOf(node) !== key), slip] };
  return slip;
}

const localUuid = (prefix) => prefix + (typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : String(++localId));

function newStaticSlip(payload, origin = null, forceCreate = false) {
  const vault = payload.vault;
  const id = Math.max(0, ...staticSlips().filter((item) => vaultOf(item) === vault).map((item) => Number(item.id) || 0),
    ...all(state.proposals).filter((item) => vaultOf(item) === vault).map((item) => Number(item.memoryId) || 0)) + 1;
  const draft = { ...payload, id, title: payload.title || payload.text.slice(0, 96), headRev: 1, rev: 1, state: 'active',
    repeatCount: 1, hitCount: 0, createdAt: Date.now(), origin: origin || { sourceActor: payload.actor, sourceHarness: 'studio' } };
  if (payload.actor === 'agent' && !forceCreate) {
    const proposal = { proposalId: localUuid('proposal-'), vault, memoryId: id, baseRev: 0, create: true,
      candidate: draft, status: 'pending', origin: draft.origin };
    state.proposals = [proposal, ...all(state.proposals)];
    return { action: 'proposed', proposal };
  }
  return { action: 'inserted', slip: staticStoreSlip(draft) };
}

function staticChange(slip, operation, payload) {
  const detail = staticDetail(slip);
  const head = detail.slip;
  if (revOf(head) !== payload.ifRev) throw new Error(localText("The slip head changed. Reopen the inspector and review the current revision.", "Kayıt değişti. İnceleyiciyi açıp güncel sürümü kontrol edin."));
  const nextRev = revOf(head) + 1;
  const source = operation === 'undo' ? all(detail.revisions).find((item) => Number(item.rev) === payload.toRev) : payload;
  if (!source) throw new Error(localText("The requested revision is unavailable.", "İstenen sürüm bulunamadı."));
  const changes = operation === 'archive' ? { state: 'archived' } : revisionContent(source);
  const draft = { ...head, ...changes, id: head.id, vault: vaultOf(head), rev: nextRev, headRev: nextRev,
    humanVerified: operation === 'undo' ? flag(head, 'humanVerified', 'human_verified') : changes.humanVerified ?? head.humanVerified,
    legacyLocked: head.legacyLocked, origin: { sourceActor: payload.actor || 'human', sourceHarness: 'studio' }, updatedAt: Date.now() };
  if (payload.actor === 'agent' && (flag(head, 'humanVerified', 'human_verified') || flag(head, 'legacyLocked', 'legacy_locked'))) {
    const proposal = { proposalId: localUuid('proposal-'), vault: vaultOf(head), memoryId: head.id, baseRev: revOf(head),
      currentHeadRev: revOf(head), candidate: draft, status: 'pending', origin: draft.origin };
    state.proposals = [proposal, ...all(state.proposals)];
    return { action: 'proposed', slip: head, proposal };
  }
  return { action: operation === 'undo' ? 'restored' : operation === 'archive' ? 'archived' : 'updated', slip: staticStoreSlip(draft, detail) };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const demoPassphrase = 'slipdex-demo-unlock';
const journalKeyAlgorithm = { name: 'RSA-OAEP', hash: 'SHA-256' };
let journalKeys = null;

function randomBytes(size) {
  return crypto.getRandomValues(new Uint8Array(size));
}

async function phraseKey(phrase, salt, usage) {
  const seed = await crypto.subtle.importKey('raw', encoder.encode(phrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 210000, hash: 'SHA-256' },
    seed, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

async function initStaticJournal(phrase) {
  const pair = await crypto.subtle.generateKey({ ...journalKeyAlgorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true, ['encrypt', 'decrypt']);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await phraseKey(phrase, salt, 'encrypt');
  const privateBytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  try {
    const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, privateBytes);
    journalKeys = { publicKey: pair.publicKey, salt, iv, wrapped, keyId: localUuid('local-key-') };
  } finally {
    privateBytes.fill(0);
  }
}

async function sealStatic(textValue, receipt = localUuid('sealed-'), capturedAt = Date.now()) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  const iv = randomBytes(12);
  try {
    const [encryptedKey, encryptedText] = await Promise.all([
      crypto.subtle.encrypt({ name: 'RSA-OAEP' }, journalKeys.publicKey, rawKey),
      crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(textValue)),
    ]);
    return { receipt, capturedAt, keyId: journalKeys.keyId, iv, encryptedKey, encryptedText };
  } finally {
    rawKey.fill(0);
  }
}

async function demoJournalEntry() {
  await initStaticJournal(demoPassphrase);
  return sealStatic('A sealed journal can take a new entry while its contents are locked. This demonstration note opens only with the demo passphrase.', 'sealed-demo-note');
}

async function unlockStatic(phrase) {
  if (!journalKeys) throw new Error(localText("Initialize the sealed journal first.", "Önce mühürlü günlüğü başlatın."));
  const key = await phraseKey(phrase, journalKeys.salt, 'decrypt');
  let unpacked;
  try {
    unpacked = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: journalKeys.iv }, key, journalKeys.wrapped));
  } catch {
    throw new Error(localText("The passphrase did not unlock the journal.", "Günlük bu parolayla açılamadı."));
  }
  try {
    const privateKey = await crypto.subtle.importKey('pkcs8', unpacked, journalKeyAlgorithm, false, ['decrypt']);
    return await Promise.all(staticJournal.map(async (entry) => {
      const bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, entry.encryptedKey));
      try {
        const contentKey = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt']);
        const textBytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: entry.iv }, contentKey, entry.encryptedText));
        try {
          return { receipt: entry.receipt, keyId: entry.keyId, capturedAt: entry.capturedAt, text: decoder.decode(textBytes) };
        } finally {
          textBytes.fill(0);
        }
      } finally {
        bytes.fill(0);
      }
    }));
  } finally {
    unpacked.fill(0);
  }
}

function buildStaticForkCapsule(sessionData, upToTurn, branchGoal, vault, budget) {
  const turns = all(sessionData.turns).filter((item) => Number(item.turnIndex) <= upToTurn);
  const touched = unique(turns.flatMap((item) => all(item.filesTouched)));
  const related = rrf(staticSlips().filter((slip) => vaultOf(slip) === vault && statusOf(slip) === 'active'),
    [branchGoal, sessionData.title, ...turns.map((t) => t.summary || t.textPreview || '')].join(' ')).slice(0, 5);
  const agyLink = sessionData.harness === 'antigravity' ? '\n- Source Link: conversation://' + sessionData.sessionId : '';
  const turnLines = turns.map((t) => '- **Turn #' + t.turnIndex + ' (' + t.role + '):** ' + (t.summary || t.textPreview || '')).join('\n');
  const slipLines = related.length
    ? related.map((s) => '- `' + keyOf(s) + '` **' + titleOf(s) + '**: ' + (s.text || '')).join('\n')
    : '- No active vault slips matched.';
  const starterPrompt = [
    'Continue from ' + sessionData.harness + ' session ' + sessionData.sessionId + ' at Turn #' + upToTurn + '.',
    branchGoal ? 'Branch Goal: ' + branchGoal : 'Branch Goal: Explore clean alternative implementation path.',
    touched.length ? 'Files in scope: ' + touched.join(', ') : '',
    'Preserve verified constraints from the attached Slipdex Fork Capsule.',
  ].filter(Boolean).join('\n');
  const markdown = [
    '# Session Fork Capsule',
    '- Source Session: `' + sessionData.sessionId + '` (`' + sessionData.harness + '`, up to Turn `#' + upToTurn + '`, budget `' + budget + '` tokens)' + agyLink,
    branchGoal ? '- Branch Goal: ' + branchGoal : '',
    '## Condensed Timeline (Turns 1..' + upToTurn + ')',
    turnLines || '- No turns recorded.',
    '## Touched Files',
    touched.length ? touched.map((f) => '- `' + f + '`').join('\n') : '- None recorded.',
    '## Relevant Slipdex Context Pack',
    slipLines,
    '## Ready-to-Paste Starter Prompt',
    '```text\n' + starterPrompt + '\n```',
  ].filter(Boolean).join('\n\n');
  return {
    sessionId: sessionData.sessionId,
    harness: sessionData.harness,
    upToTurn,
    markdown,
    starterPrompt,
  };
}

function simulateCleanup(options) {
  const { scope, vault, dryRun } = options;
  const eligible = new Set(scope === 'vault' ? [vault].filter(v => openVaults().includes(v)) : openVaults());
  const cutoff = Date.now() - 90 * 86400000;
  const targets = staticSlips().filter(s => eligible.has(vaultOf(s)) && scope !== 'cache' &&
    (scope === 'all' || (statusOf(s) === 'active' && (scope !== 'stale' || (!s.pinned &&
      Math.max(s.updatedAt || s.createdAt || 0, s.lastAccessedAt || 0) < cutoff)))));
  const keys = new Set(targets.map(keyOf));
  if (!dryRun) {
    if (scope === 'all') {
      for (const name of eligible) state.slipsByVault[name] = [];
      for (const key of keys) delete state.detailsByKey[key];
      state.proposals = all(state.proposals).filter(p => !eligible.has(vaultOf(p)));
      state.leases = [];
    } else {
      for (const slip of targets) staticChange(slip, 'archive', { ifRev: revOf(slip) });
    }
    state.graph.nodes = state.graph.nodes.filter(n => !keys.has(keyOf(n)));
    state.graph.edges = state.graph.edges.filter(e => !keys.has((e.fromVault || e.vault || 'engineering') + ':' + e.fromId) &&
      !keys.has((e.toVault || e.vault || 'engineering') + ':' + e.toId));
    const stale = state.hygiene?.stale;
    if (stale && keys.size) {
      stale.codeGateCandidates = all(stale.codeGateCandidates).filter(s => !keys.has(keyOf(s)));
      stale.contradictionCandidates = all(stale.contradictionCandidates).filter(pair =>
        ![pair.a || pair.left || pair.first, pair.b || pair.right || pair.second].some(s => s && keys.has(keyOf(s))));
    }
    if (scope === 'all') {
      for (const session of Object.values(state.sessionTimelines || {})) {
        for (const turn of all(session?.turns)) turn.linkedSlips = all(turn.linkedSlips).filter(s => !eligible.has(vaultOf(s)));
      }
      sourceReport = doctorReport = bridgeReport = null;
    }
    const audit = state.hygiene?.audit;
    if (audit && keys.size) {
      audit.findings = auditFindings(audit).filter(f => {
        const ref = parseFindingSource(f.source);
        return !ref || !keys.has(keyOf(ref));
      });
      delete audit.score;
      delete audit.summary;
      audit.errors = audit.findings.filter(f => f.severity === 'error').length;
      audit.warnings = audit.findings.filter(f => f.severity === 'warning').length;
    }
  }
  return { mode: 'static-demo', scope, dryRun: Boolean(dryRun), affectedSlips: targets.length,
    ...(scope === 'all' ? { backup: options.createBackup ? 'simulated' : 'disabled' } : {}) };
}
