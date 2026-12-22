'use strict';

// Everything that waits for the owner: suggestions, conflicts, expired cards, and things to improve.

let checksVersion = 0;

function auditFindings(audit) {
  return all(audit?.findings);
}

function parseFindingSource(source) {
  const match = clean(source).match(/^([a-z0-9._:-]+)#(\d+)$/i);
  return match && { vault: match[1], id: Number(match[2]) };
}

/** The card a finding is about and, for lookalikes, the other card. */
function findingRefs(finding) {
  const other = finding.ruleId === 'BRAIN-005' ? /with ([^ ]+#\d+)/.exec(finding.message)?.[1] : null;
  return [parseFindingSource(finding.source), other ? parseFindingSource(other) : null];
}

/** The review lists without the same card or pair showing up twice. */
function reviewItems() {
  const { audit, stale } = state.hygiene || {};
  const findings = auditFindings(audit);
  const pairKey = (vault, a, b) => vault + ':' + [Number(a), Number(b)].sort((x, y) => x - y).join('+');
  const conflicts = all(stale?.contradictionCandidates).map((pair) => ({ vault: pair.vault || 'engineering', a: pair.a, b: pair.b, conflict: true }));
  const seen = new Set(conflicts.map((pair) => pairKey(pair.vault, pair.a.id, pair.b.id)));
  for (const finding of findings) {
    const [ref, other] = findingRefs(finding);
    if (!ref || !other || !finding.pair || seen.has(pairKey(ref.vault, ref.id, other.id))) continue;
    seen.add(pairKey(ref.vault, ref.id, other.id));
    conflicts.push({ vault: ref.vault, ...finding.pair, conflict: false });
  }
  const dormant = all(stale?.dormantEntries);
  const expired = dormant.filter((item) => item.expiredTtl);
  const expiredKeys = new Set(expired.map(keyOf));
  const rest = findings.filter((finding) => {
    const [ref, other] = findingRefs(finding);
    return !other && !(finding.ruleId === 'BRAIN-009' && ref && expiredKeys.has(keyOf(ref)));
  });
  return {
    proposals: pending(state.proposals),
    people: pending(state.profile?.candidates),
    conflicts,
    expired,
    problems: rest.filter((finding) => finding.severity === 'error'),
    improvements: rest.filter((finding) => finding.severity !== 'error'),
    unused: dormant.filter((item) => !item.expiredTtl),
    repeated: all(stale?.codeGateCandidates),
  };
}

/** The number next to "Review" in the menu: only what really needs a decision. */
function decisionCount() {
  const { proposals, people, conflicts, expired, problems } = reviewItems();
  return proposals.length + people.length + conflicts.length + expired.length + problems.length;
}

/** Loads the conflicts, expired cards and other findings, and shows them wherever they matter. */
async function loadChecks() {
  const version = ++checksVersion;
  try {
    const hygiene = await api('/hygiene');
    if (version !== checksVersion) return;
    state.hygiene = hygiene;
  } catch (error) {
    if (version === checksVersion) notify(error.message);
    return;
  }
  buildNav();
  if (active === 'review') renderReview();
}

async function applyFix(payload, message) {
  requireWrite();
  if (mode === 'live') await api('/hygiene/fix', 'POST', payload);
  else applyStaticFix(payload);
  await refreshMemory();
  if (active === 'review') renderReview();
  notify(message);
}

/** What the server does for one hygiene action, on the demo data. */
function applyStaticFix({ action: name, vault, slipId, duplicateId }) {
  if (name === 'fix-all-safe') {
    for (const finding of auditFindings(state.hygiene?.audit)) {
      const fix = safeFix(finding);
      if (fix) applyStaticFix(fix);
    }
    return;
  }
  if (name === 'rebuild-fts') {
    state.hygiene.audit.findings = auditFindings(state.hygiene.audit).filter((finding) => finding.source !== vault + ':current_fts');
    return;
  }
  const { slip } = staticDetail({ vault, id: duplicateId || slipId });
  if (name === 'supersede-duplicate') {
    staticChange(slip, 'edit', { state: 'superseded', supersededBy: slipId, ifRev: revOf(slip) });
    saveStaticEdge({ vault, fromId: slipId, toId: duplicateId, edgeKind: 'supersedes' });
  } else if (name === 'archive-low-signal') staticChange(slip, 'archive', { ifRev: revOf(slip) });
  else if (name === 'prune-broken-files') {
    const gone = auditFindings(state.hygiene.audit).filter((finding) => finding.ruleId === 'BRAIN-006' && finding.source === vault + '#' + slipId);
    staticChange(slip, 'edit', { files: all(slip.files).filter((file) => !gone.some((finding) => finding.snippet === file)), ifRev: revOf(slip) });
    state.hygiene.audit.findings = auditFindings(state.hygiene.audit).filter((finding) => !gone.includes(finding));
  }
}

/** Repairs that lose nothing: the search index, dead file references, and empty cards (archived, not deleted). */
function safeFix(finding) {
  if (finding.ruleId === 'BRAIN-008' && finding.source?.endsWith(':current_fts')) return { action: 'rebuild-fts', vault: finding.source.slice(0, -':current_fts'.length) };
  const [ref] = findingRefs(finding);
  const name = { 'BRAIN-006': 'prune-broken-files', 'BRAIN-002': 'archive-low-signal' }[finding.ruleId];
  return ref && name ? { action: name, vault: ref.vault, slipId: ref.id } : null;
}

function findingPrompt(items) {
  return ['Inspect the current slip and its revision before proposing a correction for each finding.',
    ...items.map((item) => [item.ruleId, item.source, item.message, item.fix].filter(Boolean).join(' / '))].join('\n');
}

const openButton = (ref) => action(t('review.open'), () => openCard(ref));

/** The first entries, and the rest behind one click. */
function firstFew(rows, count = 5) {
  return rows.length <= count + 1 ? rows : [...rows.slice(0, count), foldout(t('review.showMore', { count: fmt.format(rows.length - count) }), rows.slice(count))];
}

function reviewGroup(title, help, rows) {
  return rows.length ? el('section', { className: 'review-group' }, [
    el('header', {}, [el('h2', {}, [title, el('span', { className: 'count', text: fmt.format(rows.length) })]), text(help, 'muted')]),
    el('div', { className: 'review-list' }, firstFew(rows)),
  ]) : null;
}

/** Everything a card says below its title, so that an answer is about all of it. */
const cardSays = (item) => el('div', {}, textParts.filter(([key]) => clean(item[key]) && clean(item[key]) !== clean(titleOf(item)))
  .map(([key, label]) => text((label ? t(label) + ': ' : '') + item[key])));

/** Sends an answer about the version on the page. A card that changed since then has to be read again. */
async function answerShown(send) {
  try {
    return await send();
  } catch (error) {
    if (error.status === 409) await refreshMemory();
    throw error;
  }
}

const reviewRow = (title, detail, actions, meta) => el('article', { className: 'review-row' }, [
  el('div', {}, [el('h3', { text: title }), typeof detail === 'string' ? detail && text(detail) : detail, meta && text(meta, 'muted')]), el('div', { className: 'actions' }, actions),
]);

function conflictRow(pair) {
  const side = (item, other) => el('div', { className: 'conflict-side' }, [
    el('h3', { text: titleOf(item) }),
    cardSays(item),
    el('div', { className: 'actions' }, [
      action(t('review.keepThis'), () => answerShown(() => applyFix({ action: 'supersede-duplicate', vault: pair.vault, slipId: Number(item.id), duplicateId: Number(other.id),
        slipRev: item.headRev, duplicateRev: other.headRev }, t('review.keptOne', { title: titleOf(item) }))), { ariaLabel: t('review.keepThis') + ': ' + titleOf(item) }),
      openButton({ vault: pair.vault, id: item.id }),
    ]),
  ]);
  return el('article', { className: 'conflict' }, [
    text(t(pair.conflict ? 'review.disagree' : 'review.alike') + (pair.vault === 'engineering' ? '' : ' (' + vaultLabel(pair.vault) + ')'), 'muted'),
    el('div', { className: 'conflict-sides' }, [side(pair.a, pair.b), side(pair.b, pair.a)]),
    action(t('review.bothRight'), async () => {
      requireWrite();
      if (mode === 'live') await answerShown(() => api('/pairs/settle', 'POST', { vault: pair.vault, aId: Number(pair.a.id), bId: Number(pair.b.id), aRev: pair.a.headRev, bRev: pair.b.headRev }));
      else dropStaticPair(pair);
      await refreshMemory();
      renderReview();
      notify(t('review.settled'));
    }, { className: 'quiet' }),
  ]);
}

function dropStaticPair({ vault, a, b }) {
  const same = (one, two) => [one, two].map(Number).sort().join() === [a.id, b.id].map(Number).sort().join();
  const { stale, audit } = state.hygiene;
  stale.contradictionCandidates = all(stale.contradictionCandidates).filter((pair) => pair.vault !== vault || !same(pair.a.id, pair.b.id));
  audit.findings = auditFindings(audit).filter((finding) => {
    const [ref, other] = findingRefs(finding);
    return !other || ref.vault !== vault || !same(ref.id, other.id);
  });
}

function findingRow(finding) {
  const [ref] = findingRefs(finding);
  const fix = safeFix(finding);
  const key = 'finding.' + finding.ruleId;
  const fixLabel = { 'rebuild-fts': 'review.rebuild', 'prune-broken-files': 'review.dropFile', 'archive-low-signal': 'card.archive' }[fix?.action];
  return reviewRow(ref ? titleByRef(ref.vault, ref.id) : vaultLabel(clean(finding.source).split(':current_fts')[0]),
    hasLabel(key) ? t(key, { detail: finding.snippet || '' }) : finding.message, [
      fix && action(t(fixLabel), () => applyFix(fix, t('review.fixed'))),
      ref && openButton(ref),
    ]);
}

function renderReview() {
  const items = reviewItems();
  const waiting = decisionCount();
  const later = items.improvements.length + items.unused.length + items.repeated.length;
  const safe = [...items.problems, ...items.improvements].filter(safeFix).length;
  const doctor = state.hygiene?.doctor || state.doctor || {};
  const checking = !state.hygiene;
  $('review').replaceChildren(...[
    heading('review', t('nav.review'), waiting ? t('review.waiting', { count: fmt.format(waiting) }) : ''),
    ...(waiting ? [
      reviewGroup(t('review.proposals'), t('review.proposalsHelp'), items.proposals.map((proposal) => {
        const slip = proposalSlip(proposal);
        // The title that the owner knows, not the one that the agent suggests for it.
        const known = !createsCard(proposal) && cardByRef(slip);
        const title = known ? titleOf(known) : proposal.candidate?.title || titleOf(slip);
        return reviewRow(title, t('review.wants.' + proposalEffect(proposal), { who: writerLabel(proposal), vault: vaultLabel(slip.vault) }), [
          action(t('review.compare'), () => createsCard(proposal) ? reviewNewProposal(proposal) : openCard(slip), { className: 'primary' }),
        ]);
      })),
      reviewGroup(t('review.people'), t('review.peopleHelp'), items.people.map((candidate) => reviewRow(fieldLabel(candidate.field),
        profileText(candidate.field, candidate.proposedValue ?? candidate.value) || t('identity.locked'), [
          button(t('review.compare'), () => profileCandidateDialog(candidate), { className: 'primary' }),
          action(t('proposal.reject'), async () => {
            await decideProfileCandidate(candidate, 'rejected', false);
            renderReview();
            buildNav();
          }),
        ]))),
      reviewGroup(t('review.conflicts'), t('review.conflictsHelp'), items.conflicts.map(conflictRow)),
      reviewGroup(t('review.expired'), t('review.expiredHelp'), items.expired.map((item) => {
        const decide = (operation, patch) => async () => {
          const slip = mode === 'live' ? item : staticDetail(item).slip;
          await answerShown(() => changeSlip(slip, operation, { ifRev: item.headRev, ...patch }));
          renderReview();
        };
        return reviewRow(titleOf(item), cardSays(item), [
          action(t('card.keep'), decide('edit', { humanVerified: true, tentative: false, ttl: 'none', actor: 'human' })),
          action(t('card.archive'), decide('archive')), openButton(item),
        ]);
      })),
      reviewGroup(t('review.problems'), t('review.problemsHelp'), items.problems.map(findingRow)),
    ] : checking ? [] : [el('div', { className: 'empty-state' }, [
      el('strong', { text: t('review.nothing') }), text(t('review.nothingHelp')),
    ])]),
    checking && mode === 'live' && empty(t('review.checking')),
    later > 0 && el('section', { className: 'review-later' }, [
      el('h2', { text: t('review.later') }), text(t('review.laterHelp'), 'muted'),
      items.improvements.length > 0 && foldout(t('review.improve'), items.improvements.map(findingRow), { count: items.improvements.length }),
      items.unused.length > 0 && foldout(t('review.unused'), items.unused.map((item) =>
        reviewRow(titleOf(item), t('review.unusedFor', { days: fmt.format(item.daysDormant) }), [openButton(item)])), { count: items.unused.length }),
      items.repeated.length > 0 && foldout(t('review.repeated'), [text(t('review.repeatedHelp'), 'muted'), ...items.repeated.map((item) =>
        reviewRow(titleOf(item), t('review.repeatedTimes', { count: fmt.format(item.repeatCount) }), [openButton(item)]))], { count: items.repeated.length }),
    ]),
    !checking && foldout(t('review.technical'), [
      text(t('review.checked', { cards: fmt.format(state.hygiene?.audit?.totalSlipsAudited ?? 0), score: fmt.format(state.hygiene?.audit?.score ?? 100) })),
      text(t(doctor.ok === false ? 'review.storageBad' : 'review.storageOk') + (doctor.sqliteVersion ? ' SQLite ' + doctor.sqliteVersion + '.' : '')),
      el('div', { className: 'actions' }, [
        mode === 'live' && action(t('review.checkAgain'), async () => {
          state.hygiene = await api('/hygiene');
          buildNav();
          renderReview();
          notify(t('review.checkedAgain'));
        }),
        action(t('review.fixSafe', { count: fmt.format(safe) }), () => applyFix({ action: 'fix-all-safe' }, t('review.fixed')), { disabled: !safe }),
        action(t('review.copyPrompt'), async () => copy(mode === 'live' ? (await api('/hygiene/prompt')).prompt : findingPrompt(auditFindings(state.hygiene?.audit))),
          { disabled: !auditFindings(state.hygiene?.audit).length }),
      ]),
    ]),
  ].filter(Boolean));
}
