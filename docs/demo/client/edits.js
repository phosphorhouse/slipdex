'use strict';

// Writing, correcting, linking and approving cards.

/** A suggestion for a card that does not exist yet. Every other suggestion is about a card that is there. */
const createsCard = (proposal) => Boolean(proposal.create);

/** What saying yes does: `new`, `replace`, `restore`, `archive` or `change`. An edit can carry the state "archived" too. */
function proposalEffect(proposal, head = cardByRef(proposalSlip(proposal))) {
  const { action: name, replacement, state: next } = proposal.candidate ?? {};
  if (createsCard(proposal)) return 'new';
  if (name === 'supersede' && replacement) return 'replace';
  if (name === 'undo') return 'restore';
  return name === 'archive' || (next === 'archived' && head && statusOf(head) !== 'archived') ? 'archive' : 'change';
}

const textParts = [['text', ''], ['fix', 'card.fix'], ['rationale', 'card.why'], ['alternatives', 'card.alternatives']];
const yesNo = (value) => t(value ? 'value.yes' : 'value.no');
const joined = (values) => all(values).join(', ') || t('value.none');
const stateLabels = { active: 'cards.show.use', superseded: 'status.superseded', archived: 'status.archived' };

/** Everything besides the text that a change can touch: its name, its value in words, and what a missing value stands for. */
const cardFacts = {
  kind: ['card.kind', (value) => enumLabel(value || 'fact'), 'fact'],
  domain: ['card.subject', (value) => value || 'general', 'general'],
  tags: ['card.tags', joined, []],
  files: ['card.files', joined, []],
  pinned: ['card.pinned', yesNo, false],
  tentative: ['card.tentative', yesNo, false],
  expiresAt: ['form.limit', (value) => value ? when(value) : t('form.noLimit'), null],
  confidence: ['card.confidence', (value) => new Intl.NumberFormat(uiLang, { style: 'percent', maximumFractionDigits: 2 }).format(value ?? 0.9), 0.9],
  state: ['card.state', (value = 'active') => stateLabels[value] ? t(stateLabels[value]) : value, 'active'],
};

const without = (item, known) => Object.entries(item || {}).filter(([key]) => !known.includes(key));

/** The card as it would be after saying yes, and what the suggestion carries that this page cannot name. */
function suggestedCard({ candidate = {} }, effect, before) {
  const source = effect === 'replace' ? candidate.replacement : candidate;
  return {
    after: { ...(source.body || before), title: source.title || before?.title, state: effect === 'replace' ? before?.state : source.state },
    unknown: [
      ...without(source.body, [...textParts.map(([key]) => key), ...Object.keys(cardFacts).filter((key) => key !== 'state')]),
      ...without(candidate.replacement, ['title', 'body']),
      ...without(candidate, ['action', 'title', 'body', 'state', 'replacement', 'toRev', 'deferredEdges', 'incomingHistoryFingerprint', 'incomingRevFingerprints',
        candidate.conflict === 'divergent-history' && 'conflict']),
    ],
  };
}

/** For each line, whether it is missing from the longest run of lines that both sides share. */
function changedLines(lines, other) {
  let start = 0;
  let end = 0;
  const shortest = Math.min(lines.length, other.length);
  while (start < shortest && lines[start] === other[start]) start++;
  while (end < shortest - start && lines.at(-1 - end) === other.at(-1 - end)) end++;
  const mine = lines.slice(start, lines.length - end);
  const theirs = other.slice(start, other.length - end);
  const changed = mine.map(() => true);
  if (mine.length * theirs.length <= 250000) {
    const shared = Array.from({ length: mine.length + 1 }, () => new Uint16Array(theirs.length + 1));
    for (let i = mine.length - 1; i >= 0; i--) {
      for (let j = theirs.length - 1; j >= 0; j--) {
        shared[i][j] = mine[i] === theirs[j] ? shared[i + 1][j + 1] + 1 : Math.max(shared[i + 1][j], shared[i][j + 1]);
      }
    }
    for (let i = 0, j = 0; i < mine.length && j < theirs.length;) {
      if (mine[i] === theirs[j]) {
        changed[i++] = false;
        j++;
      } else if (shared[i + 1][j] >= shared[i][j + 1]) i++;
      else j++;
    }
  }
  return lines.map((_, index) => index >= start && index < lines.length - end && changed[index - start]);
}

/** One version of the text. With another version next to it, everything that differs is marked. */
function diffColumn(label, item, other, modifier) {
  if (!item) return el('section', {}, [el('h3', { text: label }), empty(t('proposal.noVersion'))]);
  const parts = textParts.filter(([key]) => clean(item[key])).flatMap(([key, heading]) => {
    const lines = String(item[key]).split('\n');
    const changed = other ? changedLines(lines, String(other[key] ?? '').split('\n')) : [];
    const added = other && !clean(other[key]);
    return [heading && el('h4', { className: added ? modifier : '', text: t(heading) }),
      ...lines.map((line, index) => el('p', { className: changed[index] ? modifier : '', text: line }))];
  });
  return el('section', {}, [el('h3', { text: label }),
    text(titleOf(item), 'diff-title' + (other && titleOf(item) !== titleOf(other) ? ' ' + modifier : '')),
    el('div', { className: 'diff-text', tabindex: '0', role: 'region', 'aria-label': label }, parts)]);
}

function proposalDiff(proposal, base, head) {
  const candidate = proposal.candidate ?? {};
  const effect = proposalEffect(proposal, head);
  const isNew = effect === 'new';
  const stale = !isNew && (Number(proposal.baseRev) !== revOf(head) || Boolean(proposal.stale));
  const before = isNew ? null : revisionContent(base || head);
  const { after, unknown } = suggestedCard(proposal, effect, before);
  const textChanges = isNew || ['title', ...textParts.map(([key]) => key)].some((key) => (before[key] || '') !== (after[key] || ''));
  const archives = effect === 'archive' || (!isNew && after.state === 'archived' && statusOf(before) !== 'archived');
  const retires = !isNew && after.state === 'superseded' && statusOf(before) !== 'superseded';
  const facts = Object.entries(cardFacts).map(([key, [label, say, missing]]) => {
    let [old, next] = [before && say(before[key]), say(after[key])];
    // Two values can read the same, such as two times in one minute. Then the page shows exactly what is stored.
    const stored = (item) => typeof missing === 'number' ? item?.[key] ?? missing : item?.[key] || missing;
    const [oldValue, newValue] = [before, after].map((item) => JSON.stringify(key === 'expiresAt' && item?.[key] ? new Date(item[key]) : stored(item)));
    if (!isNew && old === next && oldValue !== newValue) [old, next] = [oldValue, newValue];
    const shown = isNew ? ['kind', 'domain'].includes(key) || next !== say(undefined) : old !== next && !(key === 'state' && (archives || retires));
    return shown && [t(label), old, next];
  }).filter(Boolean);
  // Nothing may slip through only because this page has no name for it.
  facts.push(...unknown.map(([key, value]) => [t('proposal.unknownField', { name: key }), before && t('value.none'), displayValue(value) || t('value.none')]));
  const links = all(proposal.deferredEdges);
  const onlyArchives = archives && !textChanges && !facts.length && effect === 'archive';
  return el('section', { className: 'panel stack proposal' }, [
    el('h2', { text: t(isNew ? 'proposal.newTitle' : 'proposal.title') }),
    text(t('proposal.from', { who: originLabel(proposal) }), 'muted'),
    ...[
      stale && t('proposal.stale'),
      candidate.conflict === 'divergent-history' && t('proposal.diverged'),
      effect === 'replace' && t('proposal.willReplace'),
      effect === 'restore' && t('proposal.willRestore', { rev: candidate.toRev }),
      archives && t('proposal.willArchive'),
      retires && t('proposal.willRetire'),
      !isNew && candidate.action && !['edit', 'archive', 'supersede', 'undo'].includes(candidate.action) && t('proposal.unknownAction', { name: candidate.action }),
    ].filter(Boolean).map((sentence) => text(sentence, 'notice')),
    textChanges ? el('div', { className: 'diff-columns' }, [
      // The version the agent worked from only matters once the card has moved on.
      stale && diffColumn(t('proposal.base'), base && before, after, 'diff-remove'),
      !isNew && diffColumn(t('proposal.current'), revisionContent(head), after, 'diff-remove'),
      diffColumn(effect === 'replace' ? t('proposal.newCard') : effect === 'restore' ? t('card.version', { rev: candidate.toRev }) : t('proposal.suggested'), after, before, 'diff-add'),
    ]) : !onlyArchives && text(t('proposal.sameText')),
    ...(facts.length ? [el('h3', { text: t(isNew ? 'card.details' : 'proposal.facts') }), el('dl', { className: 'facts' }, facts.flatMap(([label, old, next]) => [
      el('dt', { text: label }),
      el('dd', {}, isNew ? next : [el('del', { className: 'diff-remove', text: old }), ' → ', el('ins', { className: 'diff-add', text: next })]),
    ]))] : [text(t('proposal.nothingElse'))]),
    ...(links.length ? [el('h3', { text: t('proposal.links') }), el('ul', { className: 'plain-list' }, links.map((edge) => el('li', {}, [
      text(titleByRef(vaultOf(proposal), edge.fromId) + ' → ' + titleByRef(vaultOf(proposal), edge.toId) + ' (' + linkLabel(edge.edgeKind || 'relates_to') + ')'),
      (edge.validFrom || edge.validUntil) && text(t('proposal.linkDates', { from: when(edge.validFrom) || t('value.none'), until: when(edge.validUntil) || t('form.noLimit') })),
      linkNote(edge) && text(t('proposal.linkNote', { note: linkNote(edge) })),
      edge.requiresCompanionApproval && text(t('proposal.linkWaits'), 'muted'),
    ])))] : []),
    el('div', { className: 'actions' }, [
      action(t(effect === 'replace' ? 'proposal.replace' : effect === 'restore' ? 'card.restore' : onlyArchives ? 'card.archive' : 'proposal.accept'),
        () => decideProposal(proposal, 'accepted'), { className: 'primary', disabled: stale }),
      action(t('proposal.reject'), () => decideProposal(proposal, 'rejected')),
    ]),
  ]);
}

function reviewNewProposal(proposal) {
  modal(t('proposal.newTitle'), proposalDiff(proposal, null, null));
}

function requireWrite() {
  if (state.offTheRecord) throw new Error(t('error.offRecord'));
  if (mode !== 'live' && mode !== 'static') throw new Error(t('error.noWorkspace'));
}

async function refreshMemory() {
  if (mode === 'live') {
    const [graph, proposals, vaults] = await Promise.all([api('/graph'), api('/proposals'), api('/vaults')]);
    state.graph = normalizeGraph(graph);
    state.proposals = all(proposals.proposals);
    state.vaults = all(vaults.vaults);
  }
  forgetAnswers();
  renderAtlas();
  rebuildGraph();
  buildNav();
  await loadCards();
  if (mode !== 'live') return;
  // In Review the change should be gone from the list right away. Elsewhere only the number in the menu depends on it.
  if (active === 'review') await loadChecks();
  else void loadChecks();
}

/** Shows the changed card again when the cards view is open. */
async function refreshOpenCard(ref) {
  if (active !== 'cards') return;
  if ($('cards-title')) $('cards').querySelector('.subtitle')?.replaceChildren(cardTotals());
  if (selectedCard && keyOf(selectedCard) === keyOf(ref)) await openCard(ref, { fromList: true });
}

async function changeSlip(slip, operation, payload) {
  requireWrite();
  const route = slipPath(slip) + (operation === 'edit' ? '' : '/' + operation);
  const result = mode === 'live' ? await api(route, operation === 'edit' ? 'PATCH' : 'POST', payload) : staticChange(slip, operation, payload);
  await refreshMemory();
  await refreshOpenCard(slip);
  notify(result.action === 'proposed' ? t('saved.proposed') : t({ archive: 'saved.archived', undo: 'saved.restored' }[operation] || 'saved.card'));
  return result;
}

/** One form for a new card, a correction, and a new card that takes the place of an old one. */
function slipDialog(slip, { replace = false } = {}) {
  const editing = Boolean(slip) && !replace;
  const current = slip || {};
  const limits = [['', t('form.noLimit')], ['7d', t('form.week')], ['30d', t('form.month')], ['90d', t('form.quarter')]];
  // Left empty, the title is made from the text again, so that it cannot go on saying what the text no longer says.
  const ownTitle = titleRepeatsText(current.title, current.text) ? '' : current.title;
  // A new card that starts out expired would never reach an agent.
  const canKeepLimit = Boolean(current.expiresAt) && !(replace && isExpired(current));
  const title = replace ? t('form.replaceTitle') : editing ? t('form.editTitle') : t('cards.new');
  modal(title, form([
    replace && el('p', { className: 'muted span-all', text: t('form.replaceHelp', { title: titleOf(slip) }) }),
    field(t('card.text'), area('text', current.text, { required: true, minlength: 3, maxlength: 8000, rows: 5, autofocus: true }), true),
    field(t('card.title'), input('title', ownTitle, { maxlength: 96, placeholder: t('form.titleHelp') }), true),
    field(t('form.fix'), area('fix', current.fix, { maxlength: 4000, rows: 2 }), true),
    field(t('form.why'), area('rationale', current.rationale, { maxlength: 4000, rows: 2 }), true),
    field(t('card.kind'), select('kind', kinds, current.kind || 'fact')),
    field(t('card.subject'), input('domain', current.domain || cardFilters.domain || 'general', { maxlength: 96, required: true })),
    field(t('card.tags'), input('tags', tagsOf(current.tags).join(', '), { placeholder: t('form.commas') })),
    !slip && field(t('card.vault'), select('vault', vaultNames().map((name) => [name, vaultLabel(name)]), cardFilters.vault || 'engineering')),
    el('div', { className: 'span-all' }, check('humanVerified', t('form.checked'), true)),
    el('div', { className: 'span-all' }, check('pinned', t('form.pinned'), Boolean(current.pinned))),
    el('details', { className: 'foldout span-all' }, [el('summary', { text: t('form.more') }), el('div', { className: 'form-grid' }, [
      field(t('form.limit'), select('ttl', canKeepLimit ? [['keep', t('form.keepLimit', { date: dayOf(current.expiresAt) })], ...limits] : limits, canKeepLimit ? 'keep' : '')),
      field(t('form.writer'), select('actor', [['human', t('form.asYou')], ['agent', t('form.asAgent')]], 'human')),
    ])]),
  ], async (data) => {
    requireWrite();
    const ttl = data.get('ttl');
    const payload = {
      title: clean(data.get('title')), text: clean(data.get('text')), kind: data.get('kind'), domain: clean(data.get('domain')),
      tags: tagsOf(data.get('tags')), fix: clean(data.get('fix')), rationale: clean(data.get('rationale')), actor: data.get('actor'), pinned: data.has('pinned'),
    };
    if (payload.actor === 'human') payload.humanVerified = data.has('humanVerified');
    if (payload.text.length < 3) throw new Error(t('error.tooShort'));
    // What the request does not name stays as it was, so "no limit" has to clear a limit that is already there.
    if (ttl && ttl !== 'keep') Object.assign(payload, { ttl, tentative: true });
    else if (!ttl && current.expiresAt) Object.assign(payload, { ttl: 'none', tentative: false });
    let result;
    if (replace) {
      const values = { ...payload, ifRev: revOf(slip) };
      result = mode === 'live' ? await api(slipPath(slip) + '/supersede', 'POST', values) : staticReplace(slip, values);
      result = { ...result, slip: result.newSlip || result.slip };
    } else {
      if (editing) {
        await changeSlip(slip, 'edit', { ...payload, ifRev: revOf(slip) });
        closeModal();
        return;
      }
      const values = { ...payload, vault: data.get('vault') };
      result = mode === 'live' ? await api('/slips', 'POST', values) : newStaticSlip(values);
    }
    closeModal();
    if (result.candidate && mode === 'live') state.profile = await api('/profile');
    await refreshMemory();
    if (result.slip) await openCard(result.slip);
    else navigate('review');
    notify(t(result.proposal ? 'saved.proposed' : result.candidate ? 'saved.candidate' : 'saved.card'));
  }, replace ? t('form.replaceSave') : editing ? t('form.save') : t('form.create')));
}

async function decideProposal(proposal, outcome) {
  requireWrite();
  const ref = proposalSlip(proposal);
  if (mode === 'live') {
    await api('/proposals/' + pathPart(ref.vault) + '/' + pathPart(proposalId(proposal)) + '/decide', 'POST',
      { outcome, ...(proposal.reviewFingerprint ? { ifReviewFingerprint: proposal.reviewFingerprint } : {}) });
  } else decideStaticProposal(proposal, ref, outcome);
  closeModal();
  await refreshMemory();
  if (active === 'cards') {
    if (createsCard(proposal) && outcome === 'accepted') await openCard(ref);
    else await refreshOpenCard(ref);
  } else renderActive();
  notify(t(outcome === 'accepted' ? 'saved.accepted' : 'saved.rejected'));
}

function linkDialog(source) {
  const choices = all(graphData().nodes).filter((target) => vaultOf(target) === vaultOf(source) && String(target.id) !== String(source.id))
    .sort((a, b) => titleOf(a).localeCompare(titleOf(b), uiLang));
  modal(t('card.link'), choices.length ? form([
    field(t('link.kind'), select('kind', edgeKinds.map((kind) => [kind, t('link.' + kind)]), 'relates_to'), true),
    field(t('link.other'), select('to', choices.map((item) => [String(item.id), titleOf(item)]), String(choices[0].id)), true),
    field(t('link.note'), input('label', '', { maxlength: 160 }), true),
  ], async (data) => {
    requireWrite();
    await saveEdge({ vault: vaultOf(source), fromId: Number(source.id), toId: Number(data.get('to')), edgeKind: data.get('kind'), label: clean(data.get('label')) });
    await refreshOpenCard(source);
    closeModal();
    notify(t('saved.link'));
  }, t('link.save')) : empty(t('link.none')));
}

async function saveEdge(payload) {
  if (mode === 'live') await api('/edges', 'POST', payload);
  else saveStaticEdge(payload);
  await refreshMemory();
}
