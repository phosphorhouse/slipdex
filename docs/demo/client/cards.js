'use strict';

// The card list and the open card.

/** What "show" means for the server: a state, and whether expired cards count. */
const showOptions = {
  use: { state: 'active', expired: 'hide' },
  expired: { state: 'active', expired: 'only' },
  superseded: { state: 'superseded' },
  archived: { state: 'archived' },
};
const twoPanes = () => window.innerWidth >= 1000;

async function loadCards(append = false) {
  const version = ++cardQueryVersion;
  if (mode === 'live') {
    const { show, checked, ...filters } = cardFilters;
    const page = await api('/cards' + qs({ ...filters, ...showOptions[show], verified: checked, limit: 50, cursor: append ? cardCursor : undefined }))
      .catch((error) => { if (version === cardQueryVersion) throw error; });
    if (version !== cardQueryVersion) return;
    cardItems = append ? [...cardItems, ...all(page.items)] : all(page.items);
    cardCursor = page.nextCursor;
  } else {
    cardItems = mode === 'static' ? staticCards() : [];
    cardCursor = null;
  }
  if (active === 'cards') updateCardList();
}

function changeCardFilter(name, value, wait = 0) {
  cardFilters = { ...cardFilters, [name]: value };
  ++cardQueryVersion;
  clearTimeout(cardSearchTimer);
  const run = () => loadCards().catch((error) => notify(error.message));
  if (mode === 'live' && wait) cardSearchTimer = setTimeout(run, wait);
  else void run();
  updateFilterButtons();
}

/** Filters behind the button. The search box and the vault are always visible, so they do not count. */
const activeFilterCount = () => ['show', 'checked', 'kind', 'domain', 'tag'].filter((name) => cardFilters[name] !== noCardFilters[name]).length;

function updateFilterButtons() {
  const count = activeFilterCount();
  $('filter-toggle')?.replaceChildren(icon('filter', 16), t('cards.filters') + (count ? ' (' + count + ')' : ''));
  if ($('filter-clear')) $('filter-clear').disabled = !count;
}

function clearCardFilters() {
  cardFilters = { ...noCardFilters };
  renderCards();
  void loadCards().catch((error) => notify(error.message));
}

function filterPanel() {
  const nodes = [...all(graphData().nodes), ...cardItems];
  const known = (values, current) => unique([...values, current]).sort((a, b) => a.localeCompare(b, uiLang));
  const tags = known(nodes.flatMap((node) => tagsOf(node.tags)), cardFilters.tag);
  const choice = (name, label, options) => field(label, select(name, options, cardFilters[name], {
    onchange: (event) => changeCardFilter(name, event.target.value),
  }));
  return el('div', { id: 'card-filters', className: 'filter-panel', hidden: !filtersOpen }, [
    choice('show', t('cards.show'), Object.keys(showOptions).map((key) => [key, t('cards.show.' + key)])),
    choice('checked', t('cards.checkedFilter'), [['', t('cards.any')], ['no', t('cards.unchecked')], ['yes', t('cards.checked')]]),
    choice('kind', t('card.kind'), [['', t('cards.any')], ...kinds.map((kind) => [kind, enumLabel(kind)])]),
    choice('domain', t('card.subject'), [['', t('cards.any')], ...known(nodes.map(domainOf), cardFilters.domain).map((name) => [name, name])]),
    field(t('card.tag'), input('tag', cardFilters.tag, {
      list: 'card-tags', placeholder: t('cards.any'), onchange: (event) => changeCardFilter('tag', clean(event.target.value)),
    })),
    el('datalist', { id: 'card-tags' }, tags.map((tag) => el('option', { value: tag }))),
    button(t('cards.clearFilters'), clearCardFilters, { id: 'filter-clear', className: 'quiet', disabled: !activeFilterCount() }),
  ]);
}

function renderCards() {
  const canWrite = mode === 'live' || mode === 'static';
  const vaults = vaultNames();
  $('cards').replaceChildren(
    heading('cards', t('cards.title'), cardTotals(),
      button(t('cards.new'), () => slipDialog(), { className: 'primary', icon: 'add', disabled: !canWrite })),
    el('div', { className: 'card-browser', id: 'card-browser' }, [
      el('div', { className: 'card-drawer' }, [
        el('div', { className: 'card-toolbar' }, [
          input('q', cardFilters.q, { id: 'card-search', type: 'search', placeholder: t('cards.search'), 'aria-label': t('cards.search'),
            oninput: (event) => changeCardFilter('q', event.target.value, 170) }),
          select('vault', [['', t('cards.allVaults')], ...vaults.map((name) => [name, vaultLabel(name)])], cardFilters.vault, {
            'aria-label': t('card.vault'), onchange: (event) => changeCardFilter('vault', event.target.value),
          }),
          button('', () => {
            filtersOpen = !filtersOpen;
            $('card-filters').hidden = !filtersOpen;
            $('filter-toggle').setAttribute('aria-expanded', String(filtersOpen));
          }, { id: 'filter-toggle', controls: 'card-filters', expanded: filtersOpen }),
        ]),
        filterPanel(),
        el('p', { id: 'card-count', className: 'list-note', role: 'status' }),
        el('div', { id: 'card-list', className: 'card-list' }),
      ]),
      el('div', { id: 'open-card', className: 'open-card' }),
    ]),
  );
  updateFilterButtons();
  updateCardList();
  renderOpenCard();
}

function cardTotals() {
  const vaults = all(state.vaults).filter((vault) => vaultNames().includes(vault.name) && !vault.locked);
  const total = mode === 'static' ? staticSlips().filter((slip) => statusOf(slip) === 'active').length
    : vaults.reduce((sum, vault) => sum + (Number(vault.slipCount) || 0), 0);
  return total ? t('cards.totals', { cards: fmt.format(total), vaults: fmt.format(vaults.length) }) : '';
}

/** What needs attention about a card, most urgent first. A plain, checked card has one quiet mark. */
function cardMark(slip) {
  if (statusOf(slip) === 'archived') return badge(t('status.archived'));
  if (statusOf(slip) === 'superseded') return badge(t('status.superseded'));
  if (isExpired(slip)) return badge(t('status.expired'), 'warn', 'clock');
  if (slip.expiresAt) return badge(t('status.expires', { when: ago(slip.expiresAt) }), 'warn', 'clock');
  if (isChecked(slip)) return badge(t('status.checked'), 'good', 'check');
  return null;
}

/** Cards from a search are ranked, so only the plain list gets date headings. */
function listHeading(slip) {
  const age = Math.floor((new Date().setHours(24, 0, 0, 0) - (slip.updatedAt || slip.createdAt || Date.now())) / DAY);
  if (age < 1) return t('cards.today');
  if (age < 7) return t('cards.thisWeek');
  if (age < 31) return t('cards.thisMonth');
  return new Intl.DateTimeFormat(uiLang, { month: 'long', year: 'numeric' }).format(new Date(slip.updatedAt || slip.createdAt));
}

function cardRow(slip) {
  return el('button', {
    type: 'button', className: 'card-row', 'data-key': keyOf(slip), 'aria-pressed': String(selectedCard != null && keyOf(selectedCard) === keyOf(slip)),
    onclick: () => openCard(slip, { fromList: true }).catch((error) => notify(error.message)),
  }, [
    el('span', { className: 'row-title' }, [slip.pinned && icon('pin', 14), el('strong', { text: titleOf(slip) })]),
    // Short cards have their whole text as the title.
    clean(slip.text) !== clean(titleOf(slip)) && el('span', { className: 'row-text', text: slip.text || '' }),
    el('span', { className: 'row-meta' }, [
      el('span', { text: [enumLabel(slip.kind), vaultLabel(vaultOf(slip)), writerLabel(slip) + ' ' + ago(slip.updatedAt || slip.createdAt || Date.now())].join(' · ') }),
      cardMark(slip),
    ]),
  ]);
}

function updateCardList() {
  const list = $('card-list');
  if (!list) return;
  const searching = Boolean(clean(cardFilters.q));
  const filtered = searching || cardFilters.vault || activeFilterCount() > 0;
  const partial = searching && cardItems[0]?.match === 'partial';
  $('card-count').textContent = !cardItems.length ? '' : partial ? t('cards.onlyPartial')
    : searching ? t('cards.found', { count: fmt.format(cardItems.length) }) : filtered ? t('cards.count', { count: fmt.format(cardItems.length) + (cardCursor ? '+' : '') }) : '';
  if (mode === 'unavailable') {
    list.replaceChildren();
    return;
  }
  const rows = [];
  let last = '';
  for (const slip of cardItems) {
    const title = searching ? '' : listHeading(slip);
    if (title !== last) rows.push(el('h2', { className: 'list-heading', text: title }));
    last = title;
    rows.push(cardRow(slip));
  }
  if (!cardItems.length) rows.push(mode === 'opening' ? empty(t('shell.loading')) : filtered ? noMatches() : firstCard());
  if (cardCursor) rows.push(action(t('cards.loadMore'), () => loadCards(true), { className: 'load-more' }));
  list.replaceChildren(...rows);
  if (twoPanes() && !selectedCard && cardItems.length && mode !== 'opening') {
    openCard(cardItems[0], { fromList: true }).catch((error) => notify(error.message));
  }
}

const noMatches = () => el('div', { className: 'empty-state' }, [
  el('strong', { text: t('cards.noMatch') }), text(t('cards.noMatchHelp')), button(t('cards.clearAll'), clearCardFilters),
]);

const firstCard = () => el('div', { className: 'empty-state' }, [
  el('strong', { text: t('cards.none') }), text(t('cards.noneHelp')), el('pre', { className: 'command', text: 'slipdex init' }),
  el('div', { className: 'actions' }, [
    button(t('cards.new'), () => slipDialog(), { className: 'primary' }), button(t('cards.importOther'), () => navigate('transfer', true)),
  ]),
]);

function markSelectedRow() {
  $('card-list')?.querySelectorAll('.card-row').forEach((row) =>
    row.setAttribute('aria-pressed', String(selectedCard != null && row.dataset.key === keyOf(selectedCard))));
}

/** Opens a card. From the list the reading position stays; from other views the cards view comes up first. */
async function openCard(slip, { fromList = false } = {}) {
  const ref = { ...slip, vault: vaultOf(slip) };
  const version = ++cardDetailVersion;
  selectedCard = ref;
  cardDetails = null;
  revision = null;
  if (fromList) {
    markSelectedRow();
    renderOpenCard();
  } else navigate('cards', active !== 'cards');
  try {
    const details = mode === 'live' ? await api(slipPath(ref)) : staticDetail(ref);
    if (version !== cardDetailVersion) return;
    cardDetails = details;
    revision = revOf(details.slip);
    if (active === 'cards') renderOpenCard(!fromList || !twoPanes());
  } catch (error) {
    if (version !== cardDetailVersion) return;
    closeCard();
    throw error;
  }
}

function closeCard() {
  const key = selectedCard && keyOf(selectedCard);
  selectedCard = cardDetails = null;
  if (active !== 'cards') return;
  markSelectedRow();
  renderOpenCard();
  if (key) $('card-list')?.querySelector('[data-key="' + CSS.escape(key) + '"]')?.focus();
}

function revisionContent(item) {
  return { ...(item?.body || {}), ...(item || {}) };
}

function originLabel(item) {
  const source = item?.origin || item?.provenance || item || {};
  const session = source.sourceSessionId ?? source.sessionId;
  const turn = source.sourceTurn ?? source.turnIndex ?? source.turn;
  return [writerLabel(item), session, turn != null ? t('card.turn', { n: turn }) : ''].filter(Boolean).join(', ');
}

function renderOpenCard(moveFocus = false) {
  const target = $('open-card');
  if (!target) return;
  $('card-browser').dataset.reading = String(Boolean(selectedCard));
  if (!cardDetails) {
    target.replaceChildren(selectedCard ? empty(t('card.opening')) : cardItems.length ? empty(t('card.pick')) : '');
    return;
  }
  const { slip } = cardDetails;
  const head = revOf(slip);
  const history = new Map(all(cardDetails.revisions).map((item) => [Number(item.rev ?? item.revision), item]));
  history.set(head, { ...history.get(head), ...slip });
  const shown = history.get(revision) || slip;
  const value = revisionContent(shown);
  const old = revision !== head;
  const waiting = [...new Map(pending([...all(cardDetails.proposals), ...pending(state.proposals).filter((item) => keyOf(proposalSlip(item)) === keyOf(slip))])
    .map((item) => [proposalId(item), item])).values()];
  target.replaceChildren(
    button(t('card.back'), closeCard, { className: 'back-button', icon: 'back' }),
    ...(waiting.length && !old ? [el('div', { className: 'notice notice-action' }, [
      el('strong', { text: t('card.suggestion', { who: writerLabel(waiting[0]) }) }),
      button(t('card.reviewSuggestion'), () => $('suggestion').scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' })),
    ])] : []),
    el('article', { className: 'index-card', 'data-dim': old || statusOf(slip) !== 'active' || isExpired(slip) }, [
      el('p', { className: 'card-tab', text: [enumLabel(value.kind || slip.kind), vaultLabel(vaultOf(slip)), domainOf(value)].filter((part, index) => index < 2 || part !== 'general').join(' · ') }),
      el('h2', { id: 'open-card-title', tabindex: '-1', text: titleOf(value) }),
      clean(value.text) !== clean(titleOf(value)) && text(value.text, 'ruled'),
      ...[['fix', 'card.fix'], ['rationale', 'card.why'], ['alternatives', 'card.alternatives']].filter(([key]) => clean(value[key]))
        .map(([key, label]) => el('div', { className: 'card-part' }, [el('h3', { text: t(label) }), text(value[key], 'ruled')])),
    ]),
    old ? oldVersionBar(slip, shown, head) : cardAnswers(slip, history),
    ...waiting.map((proposal) => el('div', { id: proposal === waiting[0] ? 'suggestion' : null }, proposalDiff(proposal, history.get(Number(proposal.baseRev)), slip))),
    ...(all(cardDetails.edges).length ? [linkList(slip, cardDetails.edges)] : []),
    versionList(slip, history, head),
  );
  if (moveFocus) {
    $('open-card-title').focus({ preventScroll: true });
    if (!twoPanes()) window.scrollTo(0, 0);
  }
}

function oldVersionBar(slip, shown, head) {
  return el('div', { className: 'notice notice-action' }, [
    el('strong', { text: t('card.oldVersion', { rev: revision, head, date: dayOf(changedAt(shown)) }) }),
    el('div', { className: 'actions' }, [
      action(t('card.restore'), () => changeSlip(slip, 'undo', { toRev: revision, ifRev: head }), { className: 'primary' }),
      button(t('card.toCurrent'), () => { revision = head; renderOpenCard(true); }),
    ]),
  ]);
}

const changedAt = (item) => item?.recordedAt ?? item?.origin?.recordedAt ?? item?.createdAt;

/** When the owner confirmed the card: the start of the unbroken run of checked versions. */
function checkedSince(history) {
  let since = null;
  for (const [, item] of [...history].sort((a, b) => b[0] - a[0])) {
    if (!isChecked(item)) break;
    since = changedAt(item);
  }
  return since;
}

/** The three questions an owner has about a card: is it true, where is it from, is it used. */
function cardAnswers(slip, history) {
  const head = revOf(slip);
  const edit = (patch) => changeSlip(slip, 'edit', { ifRev: head, actor: 'human', ...patch });
  const keepForGood = () => edit({ humanVerified: true, tentative: false, ttl: 'none' });
  const archive = action(t('card.archive'), () => changeSlip(slip, 'archive', { ifRev: head }));
  const status = statusOf(slip);
  let verdict;
  let tone = '';
  let answers;
  if (status === 'archived') {
    const lastUsed = [...history.keys()].filter((rev) => rev < head && statusOf(history.get(rev)) === 'active').sort((a, b) => b - a)[0];
    verdict = t('truth.archived');
    answers = lastUsed ? [action(t('card.putBack'), () => changeSlip(slip, 'undo', { toRev: lastUsed, ifRev: head }), { className: 'primary' })] : [];
  } else if (status === 'superseded') {
    verdict = t('truth.superseded');
    answers = slip.supersededBy ? [action(t('card.openNewer'), () => openCard({ vault: vaultOf(slip), id: slip.supersededBy }), { className: 'primary' })] : [];
  } else if (isExpired(slip)) {
    tone = 'warn';
    verdict = t('truth.expired', { date: dayOf(slip.expiresAt) });
    answers = [action(t('card.keep'), keepForGood, { className: 'primary' }), archive];
  } else if (slip.expiresAt) {
    tone = 'warn';
    verdict = t('truth.temporary', { date: dayOf(slip.expiresAt) });
    answers = [action(t('card.keep'), keepForGood, { className: 'primary' }), archive];
  } else if (isChecked(slip)) {
    tone = 'good';
    verdict = t('truth.checked', { date: dayOf(checkedSince(history)) });
    answers = [archive, action(t('card.uncheck'), () => edit({ humanVerified: false }), { className: 'quiet' })];
  } else {
    verdict = t(slip.pinned || slip.locked ? 'truth.uncheckedLocked' : 'truth.unchecked');
    answers = [action(t('card.confirm'), () => edit({ humanVerified: true }), { className: 'primary', icon: 'check' }), archive];
  }
  const first = history.get(Math.min(...history.keys()));
  const { who, tool } = writerOf(first);
  const date = dayOf(slip.createdAt ?? changedAt(first));
  const source = who === 'you' ? (tool ? t('source.youWith', { date, tool }) : t('source.you', { date }))
    : who === 'import' ? t('source.import', { date }) : t('source.agent', { date, tool: tool || t('writer.agentSubject') });
  const changed = head > 1 ? t('source.changed', { who: writerLabel(slip), date: dayOf(slip.updatedAt) }) : '';
  // The session that the card came from, not the last window in which somebody confirmed it.
  const session = first?.origin?.sourceSessionId ?? first?.sourceSessionId;
  const known = all(state.sessions).find((item) => item.sessionId === session);
  const uses = Number(slip.hitCount) || 0;
  return el('div', { className: 'card-answers' }, [
    el('section', { className: 'truth', 'data-tone': tone }, [
      el('h3', { text: t('card.isTrue') }), text(verdict), el('div', { className: 'actions' }, answers),
    ]),
    el('section', {}, [
      el('h3', { text: t('card.whereFrom') }), text([source, changed].filter(Boolean).join(' ')),
      known && button(t('card.openSession'), () => {
        selectSession(session).catch((error) => notify(error.message));
        navigate('sessions', true);
      }, { className: 'quiet' }),
    ]),
    el('section', {}, [
      el('h3', { text: t('card.isUsed') }),
      text(uses ? t('used.times', { count: fmt.format(uses), date: dayOf(slip.lastAccessedAt) }) : t('used.never')),
    ]),
    el('div', { className: 'actions card-actions' }, [
      ...(status === 'active' ? [
        button(t('card.correct'), () => slipDialog(slip)),
        button(t('card.replace'), () => slipDialog(slip, { replace: true })),
        action(t(slip.pinned ? 'card.unpin' : 'card.pin'), () => edit({ pinned: !slip.pinned })),
      ] : []),
      button(t('card.link'), () => linkDialog(slip)),
    ]),
    foldout(t('card.details'), [el('dl', { className: 'facts' }, [
      [t('card.number'), vaultOf(slip) + ' #' + slip.id],
      [t('card.tags'), tagsOf(slip.tags).join(', ')],
      [t('card.files'), all(slip.files).join(', ')],
      [t('card.session'), originLabel(first)],
    ].filter(([, fact]) => fact).flatMap(([label, fact]) => [el('dt', { text: label }), el('dd', { text: fact })]))]),
  ]);
}

function versionList(slip, history, head) {
  const versions = [...history].sort((a, b) => b[0] - a[0]);
  if (versions.length < 2) return el('div', { hidden: true });
  return foldout(t('card.versions'), [el('ol', { className: 'plain-list', reversed: true }, versions.map(([rev, item]) =>
    el('li', {}, el('button', {
      type: 'button', className: 'list-button', 'aria-pressed': String(rev === revision),
      onclick: () => {
        revision = rev;
        renderOpenCard(true);
      },
    }, [
      el('span', { text: rev === head ? t('card.versionNow', { rev }) : t('card.version', { rev }) }),
      el('span', { className: 'muted', text: [writerLabel(item), dayOf(rev === head ? slip.updatedAt : changedAt(item))].filter(Boolean).join(', ') }),
    ]))))], { count: versions.length, open: revision !== head });
}

/** How a link reads. A kind that this page does not know is shown as it is. */
function linkLabel(kind, incoming = false) {
  const key = 'link.' + kind + (incoming ? '.in' : '');
  return hasLabel(key) ? t(key) : kind;
}

/** What somebody wrote on a link. The labels that Slipdex puts there itself only repeat the kind of link. */
function linkNote({ edgeKind, label }) {
  if (label === 'both are right') return t('review.bothRight');
  return [edgeKind, 'auto:shared-context', 'Compacted from'].includes(label) ? '' : clean(label);
}

function linkList(slip, edges) {
  return foldout(t('card.links'), [el('ul', { className: 'plain-list' }, all(edges).map((edge) => {
    const outgoing = String(edge.fromId) === String(slip.id);
    const other = outgoing ? edge.toId : edge.fromId;
    const kind = edge.edgeKind || 'relates_to';
    const note = linkNote(edge);
    return el('li', {}, [el('button', {
      type: 'button', className: 'list-button', onclick: () => openCard({ vault: vaultOf(slip), id: other }).catch((error) => notify(error.message)),
    }, [el('span', { text: titleByRef(vaultOf(slip), other) }), el('span', { className: 'muted', text: linkLabel(kind, !outgoing) })]),
    note && text(note, 'muted link-note')]);
  }))], { count: all(edges).length });
}
