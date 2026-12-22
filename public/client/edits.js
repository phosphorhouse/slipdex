'use strict';

// Writing, correcting, linking and approving cards.

function diffColumn(label, item, other, modifier) {
  const lines = cardText(item).split('\n');
  const compared = new Set(cardText(other).split('\n'));
  return el('section', {}, [el('h3', { text: label }), ...(item ? [
    text(titleOf(item), 'diff-title'),
    text([enumLabel(item.kind), item.domain, tagsOf(item.tags).join(', ')].filter(Boolean).join(' · '), 'muted'),
    el('div', { className: 'diff-text', tabindex: '0', role: 'region', 'aria-label': label }, lines.map((line) =>
      el('p', { className: line && !compared.has(line) ? modifier : '', text: line }))),
  ] : [empty(t('proposal.noVersion'))])]);
}

function proposalDiff(proposal, base, head) {
  const candidate = proposal.candidate ?? proposal.patch ?? proposal.proposed ?? {};
  const baseline = base || (proposal.create ? null : head);
  const proposed = { ...revisionContent(baseline), ...(candidate.body || {}), ...candidate };
  const stale = !proposal.create && (Number(proposal.baseRev) !== revOf(head) || Boolean(proposal.stale));
  const links = all(proposal.deferredEdges);
  return el('section', { className: 'panel stack proposal' }, [
    el('h2', { text: proposal.create ? t('proposal.newTitle') : t('proposal.title') }),
    text(t('proposal.from', { who: originLabel(proposal) }), 'muted'),
    stale && text(t('proposal.stale'), 'notice'),
    el('div', { className: 'diff-columns' }, [
      // The version the agent worked from only matters once the card has moved on.
      stale && diffColumn(t('proposal.base'), base, proposed, 'diff-remove'),
      !proposal.create && diffColumn(t('proposal.current'), head, proposed, 'diff-remove'),
      diffColumn(t('proposal.suggested'), proposed, baseline, proposal.create ? '' : 'diff-add'),
    ]),
    ...(links.length ? [el('h3', { text: t('proposal.links') }), el('ul', { className: 'plain-list' }, links.map((edge) => el('li', {
      text: titleByRef(vaultOf(proposal), edge.fromId) + ' → ' + titleByRef(vaultOf(proposal), edge.toId) + ' (' + t('link.' + (edge.edgeKind || 'relates_to')) + ')' +
        (edge.requiresCompanionApproval ? '. ' + t('proposal.linkWaits') : ''),
    })))] : []),
    el('div', { className: 'actions' }, [
      action(t('proposal.accept'), () => decideProposal(proposal, 'accepted'), { className: 'primary', disabled: stale }),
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
  pack = startSummary = null;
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
  const title = replace ? t('form.replaceTitle') : editing ? t('form.editTitle') : t('cards.new');
  modal(title, form([
    replace && el('p', { className: 'muted span-all', text: t('form.replaceHelp', { title: titleOf(slip) }) }),
    field(t('card.text'), area('text', current.text, { required: true, minlength: 3, maxlength: 8000, rows: 5, autofocus: true }), true),
    field(t('card.title'), input('title', ownTitle, { maxlength: 96, placeholder: t('form.titleHelp') }), true),
    field(t('form.fix'), area('fix', current.fix, { maxlength: 8000, rows: 2 }), true),
    field(t('form.why'), area('rationale', current.rationale, { maxlength: 8000, rows: 2 }), true),
    field(t('card.kind'), select('kind', kinds, current.kind || 'fact')),
    field(t('card.subject'), input('domain', current.domain || cardFilters.domain || 'general', { maxlength: 96, required: true })),
    field(t('card.tags'), input('tags', tagsOf(current.tags).join(', '), { placeholder: t('form.commas') })),
    !slip && field(t('card.vault'), select('vault', vaultNames().map((name) => [name, vaultLabel(name)]), cardFilters.vault || 'engineering')),
    el('div', { className: 'span-all' }, check('humanVerified', t('form.checked'), true)),
    el('div', { className: 'span-all' }, check('pinned', t('form.pinned'), Boolean(current.pinned))),
    el('details', { className: 'foldout span-all' }, [el('summary', { text: t('form.more') }), el('div', { className: 'form-grid' }, [
      field(t('form.limit'), select('ttl', current.expiresAt ? [['keep', t('form.keepLimit', { date: dayOf(current.expiresAt) })], ...limits] : limits, current.expiresAt ? 'keep' : '')),
      field(t('form.writer'), select('actor', [['human', t('form.asYou')], ['agent', t('form.asAgent')]], 'human')),
    ])]),
  ], async (data) => {
    requireWrite();
    const ttl = data.get('ttl');
    const payload = {
      title: clean(data.get('title')), text: clean(data.get('text')), kind: data.get('kind'), domain: clean(data.get('domain')),
      tags: tagsOf(data.get('tags')), fix: clean(data.get('fix')), rationale: clean(data.get('rationale')), actor: data.get('actor'),
    };
    if (payload.text.length < 3) throw new Error(t('error.tooShort'));
    // "No limit" has to clear a limit that is already there.
    if (ttl && ttl !== 'keep') Object.assign(payload, { ttl, tentative: true });
    else if (!ttl && current.expiresAt && !replace) Object.assign(payload, { ttl: 'none', tentative: false });
    let result;
    if (replace) {
      result = mode === 'live' ? await api(slipPath(slip) + '/supersede', 'POST', payload) : staticReplace(slip, payload);
      result = { ...result, slip: result.newSlip || result.slip };
      // The replacement form has the same two switches, which the replace request itself does not take.
      if (result.slip && payload.actor === 'human' && (data.has('humanVerified') || data.has('pinned'))) {
        const marks = { ifRev: revOf(result.slip), humanVerified: data.has('humanVerified'), pinned: data.has('pinned'), actor: 'human' };
        result = mode === 'live' ? await api(slipPath(result.slip), 'PATCH', marks) : staticChange(result.slip, 'edit', marks);
      }
    } else {
      payload.pinned = data.has('pinned');
      if (payload.actor === 'human') payload.humanVerified = data.has('humanVerified');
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
    if (proposal.create && outcome === 'accepted') await openCard(ref);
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
