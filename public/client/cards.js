'use strict';

// The card list and the open card.

async function loadIndex(append = false) {
  const version = ++slipQueryVersion;
  if (mode === 'static') {
    slipItems = listStaticSlips();
    slipCursor = null;
  } else if (mode === 'live') {
    const response = await api('/slips' + qs({ ...slipFilters, cursor: append ? slipCursor : undefined }));
    if (version !== slipQueryVersion) return;
    const items = all(response.items).map((item) => item.slip ? { ...item.slip, vault: item.slip.vault || item.vault } : item)
      .filter((item) => !item.state || item.state === slipFilters.state);
    slipItems = append ? [...slipItems, ...items] : items;
    slipCursor = response.nextCursor;
  } else {
    slipItems = [];
  }
  if (active === 'slips') updateIndexList();
}

function changeSlipFilter(name, value, debounce = false) {
  slipFilters[name] = value;
  if (name === 'vault' || name === 'state') slipTagList = null;
  ++slipQueryVersion;
  clearTimeout(slipSearchTimer);
  const run = () => loadIndex().catch((error) => notify(error.message));
  if (mode === 'live' && debounce) slipSearchTimer = setTimeout(run, 170);
  else run();
}

function renderSlips() {
  const domains = unique([...all(graphData().nodes).map(domainOf), ...slipItems.map(domainOf), slipFilters.domain]).sort();
  const tags = unique([...(slipTagList || []), ...slipItems.flatMap((item) => tagsOf(item.tags)),
    ...all(graphData().nodes).filter((node) => vaultOf(node) === slipFilters.vault).flatMap((node) => tagsOf(node.tags)), slipFilters.tag]).sort();
  slipTagList = tags;
  const filter = (name, label, options) => field(label, select(name, options, slipFilters[name], {
    onchange: (event) => changeSlipFilter(name, event.target.value),
  }));
  const canWrite = mode === 'live' || mode === 'static';
  $('slips').replaceChildren(
    heading('slips', t('slips.eyebrow'), t('slips.title'), t('slips.subtitle'),
      button(t('slips.newSlip'), () => slipDialog(), { className: 'primary', icon: 'add', disabled: !canWrite })),
    el('div', { className: 'split index-split' }, [
      el('div', { className: 'stack' }, [
        panel(t('slips.filtersTitle'), [el('div', { className: 'filter-grid' }, [
          field(t('slips.search'), input('q', slipFilters.q, { id: 'slip-search', type: 'search', placeholder: t('slips.searchPlaceholder'),
            oninput: (event) => changeSlipFilter('q', event.target.value, true) }), true),
          filter('vault', t('slips.filterVault'), vaultNames()),
          filter('state', t('slips.filterState'), ['active', 'superseded', 'archived']),
          filter('kind', t('slips.filterKind'), [['', t('atlas.allKinds')], ...kinds]),
          filter('domain', t('slips.filterDomain'), [['', t('atlas.allDomains')], ...domains]),
          field(t('slips.filterTag'), input('tag', slipFilters.tag, {
            list: 'slip-tags', placeholder: t('slips.anyTag'), onchange: (event) => changeSlipFilter('tag', clean(event.target.value)),
          }), true),
          el('datalist', { id: 'slip-tags' }, tags.map((tag) => el('option', { value: tag }))),
        ])], 'slips'),
        el('section', { className: 'panel' }, [
          el('header', { className: 'panel-heading' }, [el('h2', { text: t('slips.listTitle') }), el('span', { id: 'slip-count', className: 'technical', role: 'status' })]),
          el('div', { id: 'slip-list', className: 'index-list' }),
        ]),
        panel(t('slips.proposalInbox'), [
          ...(pending(state.proposals).length ? pending(state.proposals).map((proposal) => {
            const slip = proposalSlip(proposal);
            return button((proposal.candidate?.title || slip.title || 'Slip #' + slip.id) + ' / ' + slip.vault,
              () => proposal.create ? reviewNewProposal(proposal) : showSlip(slip).catch((error) => notify(error.message)));
          }) : [empty(t('slips.noProposals'))]),
        ]),
      ]),
      el('div', { id: 'slip-inspector' }),
    ]),
  );
  updateIndexList();
  renderInspector();
}

function updateIndexList() {
  const target = $('slip-list');
  if (!target) return;
  $('slip-count').textContent = fmt.format(slipItems.length) + (slipCursor == null ? '' : '+');
  target.replaceChildren(...(slipItems.length ? slipItems.map((slip) => el('button', {
    type: 'button', className: 'index-row',
    'aria-pressed': String(selectedSlip != null && keyOf(selectedSlip) === keyOf(slip)),
    onclick: () => showSlip(slip, false).catch((error) => notify(error.message)),
  }, [mono(vaultOf(slip) + ' #' + slip.id + ' / rev ' + revOf(slip)),
    el('strong', { text: titleOf(slip) }),
    el('div', { className: 'badges' }, [badge(enumLabel(slip.kind)), badge(domainOf(slip)),
      flag(slip, 'humanVerified', 'human_verified') && badge(t('graph.legendVerified'), 'good'),
      slip.pinned && badge(t('slips.pinned'), 'accent')]),
  ])) : [empty(t('slips.noMatches'))]));
  if (slipCursor != null) {
    target.append(el('div', { className: 'panel-body' }, action(t('slips.loadMore'), () => loadIndex(true))));
  }
}

async function showSlip(slip, navigateTo = true) {
  const ref = { ...slip, vault: vaultOf(slip) };
  const version = ++slipDetailVersion;
  selectedSlip = ref;
  slipDetails = null;
  revision = null;
  if (navigateTo) {
    const changed = slipFilters.vault !== ref.vault;
    if (changed) slipFilters = { vault: ref.vault, state: 'active', kind: '', domain: '', tag: '', q: '' };
    navigate('slips', active !== 'slips');
    if (changed) loadIndex().catch((error) => notify(error.message));
  } else {
    markSlipSelection();
    renderInspector();
  }
  try {
    const result = mode === 'live' ? await api(slipPath(ref)) : staticDetail(ref);
    if (version !== slipDetailVersion || keyOf(selectedSlip) !== keyOf(ref)) return;
    slipDetails = result;
    revision = revOf(result.slip);
    if (active === 'slips') renderInspector(true);
  } catch (error) {
    if (version !== slipDetailVersion) return;
    selectedSlip = null;
    if (active === 'slips') {
      markSlipSelection();
      renderInspector();
    }
    throw error;
  }
}

function markSlipSelection() {
  $('slip-list')?.querySelectorAll('.index-row').forEach((row, index) =>
    row.setAttribute('aria-pressed', String(Boolean(selectedSlip && slipItems[index] && keyOf(selectedSlip) === keyOf(slipItems[index])))));
}

function revisionContent(item) {
  return { ...(item?.body || {}), ...(item || {}) };
}

function originLabel(item) {
  const source = item?.origin || item?.provenance || item || {};
  const harness = source.sourceHarness ?? source.harness ?? source.sourceActor;
  const session = source.sourceSessionId ?? source.sessionId;
  const turn = source.sourceTurn ?? source.turnIndex ?? source.turn;
  return [harness, session, turn != null ? localText('turn #', 'tur #') + turn : ''].filter(Boolean).join(' / ');
}

function inspectorText(item) {
  const value = revisionContent(item);
  return [value.text || '', value.fix ? t('slips.fieldFix') + '\n' + value.fix : '',
    value.rationale ? t('slips.fieldRationale') + '\n' + value.rationale : '',
    value.alternatives ? localText('Alternatives', 'Seçenekler') + '\n' + value.alternatives : ''].filter(Boolean).join('\n\n');
}

function renderInspector(moveFocus = false) {
  const target = $('slip-inspector');
  if (!target) return;
  if (!slipDetails) {
    target.replaceChildren(panel(t('slips.inspectorTitle'), [empty(selectedSlip ? t('slips.openingSlip') : t('slips.selectToInspect'))], 'slips'));
    return;
  }
  const { slip, revisions, proposals, edges } = slipDetails;
  const head = revOf(slip);
  const history = new Map(all(revisions).map((item) => [Number(item.rev ?? item.revision), item]));
  history.set(head, slip);
  const available = [...history.keys()].filter(Number.isFinite).sort((a, b) => a - b);
  const selected = history.get(revision) || slip;
  const value = revisionContent(selected);
  const viewingHead = revision === head;
  const distinctTags = (item) => tagsOf(item.tags).filter((tag) => tag !== (item.kind || slip.kind) && tag !== domainOf(item));
  const revCounterNode = mono(t('slips.revCounter', { rev: revision, head }));
  const titleNode = el('h3', { id: 'inspected-title', tabindex: '-1', text: titleOf(value) });
  const badgesNode = el('div', { className: 'badges' });
  const originHost = el('div', {});
  const previewNode = preview(inspectorText(value), localText("Revision text", "Sürüm metni"));
  const actionsNode = el('div', { className: 'actions' });
  let verifiedInput = null;
  const verifiedSwitch = check('verified', t('slips.humanVerified'), flag(value, 'humanVerified', 'human_verified'), {
    switch: true, disabled: !viewingHead, change: async (event) => {
      const control = event.currentTarget;
      const checked = control.checked;
      control.disabled = true;
      try {
        await changeSlip(slip, 'edit', { ifRev: head, humanVerified: checked, actor: 'human' });
      } catch (error) {
        control.checked = !checked;
        notify(error.message);
      } finally {
        control.disabled = revision !== head;
      }
    },
  });
  verifiedInput = verifiedSwitch.querySelector('input');

  function syncRevisionView() {
    const cur = history.get(revision) || slip;
    const curVal = revisionContent(cur);
    const isHead = revision === head;
    revCounterNode.textContent = t('slips.revCounter', { rev: revision, head });
    slider.setAttribute('aria-valuetext', t('slips.revCounter', { rev: revision, head }));
    titleNode.textContent = titleOf(curVal);
    badgesNode.replaceChildren(
      badge(enumLabel(curVal.kind || slip.kind)),
      badge(domainOf(curVal)),
      ...distinctTags(curVal).map((tag) => badge(tag)),
    );
    originHost.replaceChildren(originLabel(curVal) ? mono(originLabel(curVal)) : empty(t('slips.noProvenance')));
    previewNode.textContent = inspectorText(curVal);
    actionsNode.replaceChildren(
      ...(isHead ? [
        button(t('slips.editSlip'), () => slipDialog(slip), { className: 'primary' }),
        button(t('slips.addLink'), () => linkDialog(slip)),
        ...(statusOf(slip) === 'active' ? [button(t('slips.archive'), () => confirmArchive(slip))] : []),
      ] : [action(t('slips.restoreRev', { rev: revision, next: head+1 }), () => changeSlip(slip, 'undo', { toRev: revision, ifRev: head }), { className: 'primary' })]),
    );
    if (verifiedInput) {
      verifiedInput.checked = flag(curVal, 'humanVerified', 'human_verified');
      verifiedInput.disabled = !isHead;
    }
  }

  const slider = el('input', { type: 'range', min: 0, max: available.length - 1, step: 1,
    value: Math.max(0, available.indexOf(revision)), id: 'revision-slider', disabled: available.length <= 1,
    'aria-valuetext': t('slips.revCounter', { rev: revision, head }) });
  slider.addEventListener('input', () => {
    revision = available[Number(slider.value)];
    syncRevisionView();
  });
  syncRevisionView();
  const filteredProposals = pending([...all(proposals), ...pending(state.proposals).filter((item) => keyOf(proposalSlip(item)) === keyOf(slip))]);
  const distinct = [...new Map(filteredProposals.map((item) => [proposalId(item), item])).values()];
  target.replaceChildren(panel(t('slips.inspectorTitle'), [
    el('header', {}, [mono(vaultOf(slip) + ' #' + slip.id + ' / ' + statusOf(slip)),
      titleNode,
      badgesNode,
    ]),
    el('div', { className: 'budget-control' }, [
      el('label', { for: 'revision-slider', text: t('slips.revisionHistory') }),
      revCounterNode, slider,
      el('div', { className: 'range-ends technical' }, [el('span', { text: 'rev ' + available[0] }), el('span', { text: 'rev ' + head })]),
    ]),
    originHost,
    previewNode,
    actionsNode,
    verifiedSwitch,
    ...(all(edges).length ? [el('details', {}, [
      el('summary', { text: t('slips.lineageLinks', { count: edges.length }) }),
      el('ul', { className: 'report-list' }, edges.map((edge) => {
        const other = String(edge.fromId) === String(slip.id) ? edge.toId : edge.fromId;
        return el('li', {}, [action((edge.edgeKind || 'Link') + ' / #' + other, () => showSlip({ vault: vaultOf(slip), id: other }))]);
      })),
    ])] : []),
    ...distinct.map((proposal) => proposalDiff(proposal, history.get(Number(proposal.baseRev)), slip)),
  ], 'slips'));
  if (moveFocus && !target.contains(document.activeElement) && document.activeElement?.closest('#slips')) {
    $('inspected-title').focus({ preventScroll: true });
  }
}
