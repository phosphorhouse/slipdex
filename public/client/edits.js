'use strict';

// Writing, correcting, linking and approving cards.

function diffColumn(label, item, other, modifier) {
  const value = inspectorText(item);
  const lines = value.split('\n');
  const compared = new Set(inspectorText(other).split('\n'));
  return el('section', {}, [el('h4', { text: label }), item ? [
    mono(item.title || item.label || ''), mono([item.kind, item.domain, tagsOf(item.tags).join(', '), item.state].filter(Boolean).join(' / ')),
    el('pre', { className: 'preview', tabindex: '0', role: 'region', 'aria-label': label + ' text' },
      lines.map((line, index) => el('span', { className: line && !compared.has(line) ? modifier : '',
        text: line + (index === lines.length - 1 ? '' : '\n') }))),
  ] : [empty(localText("No revision recorded.", "Sürüm kaydedilmemiş."))]]);
}

function proposalDiff(proposal, base, head) {
  const candidate = proposal.candidate ?? proposal.patch ?? proposal.proposed ?? {};
  const baseline = base || (proposal.create ? null : head);
  const proposed = { ...revisionContent(baseline), ...(candidate.body || {}), ...candidate };
  const stale = !proposal.create && (Number(proposal.baseRev) !== revOf(head) || Boolean(proposal.stale));
  const defEdges = all(proposal.deferredEdges);
  return el('section', { className: 'stack proposal' }, [
    el('header', {}, [el('h3', { text: t('slips.agentProposal') }),
      mono([originLabel(proposal), stale ? localText("Head changed since the proposal", "Öneriden sonra kayıt değişti") : 'Base rev ' + (proposal.baseRev ?? 0)].filter(Boolean).join(' / '))]),
    el('div', { className: 'three-way' }, [
      diffColumn(localText("Base", "Temel sürüm"), base, proposed, 'diff-remove'),
      diffColumn(localText("Current Head", "Güncel sürüm"), head, base, 'diff-add'),
      diffColumn(localText("Agent Proposal", "Ajan önerisi"), proposed, baseline, 'diff-add'),
    ]),
    ...(defEdges.length ? [el('div', { className: 'stack' }, [
      el('h4', { text: localText('Deferred links on approval (', 'Onay bekleyen bağlantılar (') + defEdges.length + ')' }),
      el('ul', { className: 'report-list' }, defEdges.map((edge) =>
        el('li', {}, [mono('#' + edge.fromId + ' -> #' + edge.toId + ' (' + (edge.edgeKind || 'relates_to') + (edge.label ? ': ' + edge.label : '') + (edge.requiresCompanionApproval ? ', waits for companion approval' : '') + ')')]))),
    ])] : []),
    el('div', { className: 'actions' }, [
      action(t('identity.approve'), () => decideProposal(proposal, 'accepted'), { className: 'primary', disabled: stale }),
      action(t('identity.reject'), () => decideProposal(proposal, 'rejected')),
    ]),
  ]);
}

function reviewNewProposal(proposal) {
  modal(t('slips.reviewNew'), proposalDiff(proposal, null, null));
}

function requireWrite() {
  if (state.offTheRecord) throw new Error(localText("Turn off the off-the-record latch to change stored memory.", "Kayıtları değiştirmek için kayıt dışı modunu kapatın."));
  if (mode !== 'live' && mode !== 'static') throw new Error(localText("Open a workspace to make changes.", "Değişiklik yapmak için bir çalışma alanı açın."));
}

async function refreshMemory() {
  if (mode === 'live') {
    const [graph, proposals, hygiene] = await Promise.all([api('/graph'), api('/proposals'), api('/hygiene')]);
    state.graph = normalizeGraph(graph);
    state.proposals = all(proposals.proposals);
    state.hygiene = hygiene;
  }
  if (pack) {
    pack = null;
    renderPack();
  }
  renderAtlas();
  rebuildGraph();
  await loadIndex();
}

async function refreshInspector(ref, follow = true) {
  if (active === 'slips') {
    renderSlips();
    if (follow && ref && (!selectedSlip || keyOf(selectedSlip) === keyOf(ref))) await showSlip(ref, false);
  }
}

async function changeSlip(slip, operation, payload) {
  requireWrite();
  const route = slipPath(slip) + (operation === 'edit' ? '' : '/' + operation);
  const result = mode === 'live' ? await api(route, operation === 'edit' ? 'PATCH' : 'POST', payload) : staticChange(slip, operation, payload);
  await refreshMemory();
  await refreshInspector(result.slip || slip);
  notify(result.action === 'proposed' ? localText("Proposal queued for review.", "Öneri inceleme sırasına alındı.") : localText('Slip ' + result.action + '.', 'Kayıt güncellendi.'));
  return result;
}

function confirmArchive(slip) {
  modal(t('slips.archiveTitle'), el('div', { className: 'stack' }, [
    text(titleOf(slip)),
    action(t('slips.archiveTitle'), async () => {
      await changeSlip(slip, 'archive', { ifRev: revOf(slip) });
      closeModal();
    }, { className: 'danger-button' }),
  ]));
}

function slipDialog(slip) {
  const editing = Boolean(slip);
  const current = slip || {};
  modal(editing ? t('slips.editSlip') : t('slips.newSlip'), form([
    ...(editing ? [el('p', { className: 'technical span-all', text: vaultOf(slip) + ' #' + slip.id + ' / --if-rev ' + revOf(slip) })] : []),
    field(t('slips.fieldTitle'), input('title', current.title, { maxlength: 96, required: editing, autofocus: true }), true),
    field(t('slips.fieldText'), area('text', current.text, { required: true, minlength: 3, maxlength: 8000, rows: 5 }), true),
    ...(!editing ? [field(t('slips.filterVault'), select('vault', vaultNames(), slipFilters.vault))] : []),
    field(t('slips.filterKind'), select('kind', kinds, current.kind || 'fact')),
    field(t('slips.filterDomain'), input('domain', current.domain || 'general', { maxlength: 96, required: true })),
    field(t('slips.fieldTags'), input('tags', tagsOf(current.tags).join(', '), { placeholder: localText("Comma-separated tags", "Virgülle ayrılmış etiketler") })),
    field(localText("Actor", "Yazar"), select('actor', [['human', localText("Human", "İnsan")], ['agent', localText("Agent (simulate)", "Ajan (benzetim)")]], 'human')),
    field(t('slips.fieldFix'), area('fix', current.fix, { maxlength: 8000 }), true),
    field(t('slips.fieldRationale'), area('rationale', current.rationale, { maxlength: 8000 }), true),
    check('humanVerified', t('slips.humanVerified'), flag(current, 'humanVerified', 'human_verified')),
    check('pinned', t('slips.pinned'), Boolean(current.pinned)),
  ], async (data) => {
    requireWrite();
    const payload = {
      title: clean(data.get('title')), text: clean(data.get('text')), kind: data.get('kind'), domain: clean(data.get('domain')),
      tags: tagsOf(data.get('tags')), fix: clean(data.get('fix')), rationale: clean(data.get('rationale')), actor: data.get('actor'),
      pinned: data.has('pinned'),
    };
    if (payload.text.length < 3) throw new Error(localText("Enter at least three characters of slip text.", "Kayıt için en az üç karakter girin."));
    if (payload.actor === 'human') payload.humanVerified = data.has('humanVerified');
    if (editing) await changeSlip(slip, 'edit', { ...payload, ifRev: revOf(slip) });
    else {
      const values = { ...payload, vault: data.get('vault') };
      const result = mode === 'live' ? await api('/slips', 'POST', values) : newStaticSlip(values);
      await refreshMemory();
      if (result.slip) await showSlip(result.slip);
      else {
        if (result.candidate && mode === 'live') state.profile = await api('/profile');
        navigate(result.candidate ? 'identity' : 'slips');
      }
      notify(result.proposal ? localText("Proposal queued for review.", "Öneri inceleme sırasına alındı.") : result.candidate ? localText("Identity candidate queued.", "Kimlik önerisi sıraya alındı.") : t('slips.savedToast'));
    }
    closeModal();
  }, editing ? t('slips.saveRevision') : t('slips.createSlip')));
}

async function decideProposal(proposal, outcome) {
  requireWrite();
  const ref = proposalSlip(proposal);
  if (mode === 'live') {
    const payload = proposal.reviewFingerprint
      ? { outcome, ifReviewFingerprint: proposal.reviewFingerprint }
      : { outcome };
    await api('/proposals/' + pathPart(ref.vault) + '/' + pathPart(proposalId(proposal)) + '/decide', 'POST', payload);
  } else {
    if (!pending(state.proposals).some((item) => proposalId(item) === proposalId(proposal)) &&
        !pending(state.detailsByKey[keyOf(ref)]?.proposals).some((item) => proposalId(item) === proposalId(proposal))) {
      throw new Error(localText("This proposal has already been decided.", "Bu öneri için zaten karar verilmiş."));
    }
    if (outcome === 'accepted') {
      const draft = revisionContent(proposal.candidate);
      if (proposal.create) staticStoreSlip({ ...draft, humanVerified: false });
      else {
        const detail = staticDetail(ref);
        const head = detail.slip;
        if (Number(proposal.baseRev) !== revOf(head)) throw new Error(localText("The head changed after this proposal was written.", "Öneri yazıldıktan sonra kayıt değişti."));
        const next = revOf(head) + 1;
        staticStoreSlip({ ...head, ...draft, vault: vaultOf(head), id: head.id, rev: next, headRev: next,
          humanVerified: head.humanVerified, legacyLocked: head.legacyLocked, origin: proposal.origin || head.origin }, detail);
      }
    }
    state.proposals = all(state.proposals).filter((item) => proposalId(item) !== proposalId(proposal));
    const detail = state.detailsByKey[keyOf(ref)];
    if (detail) detail.proposals = all(detail.proposals).map((item) => proposalId(item) === proposalId(proposal) ? { ...item, status: outcome } : item);
  }
  await refreshMemory();
  if (proposal.create) {
    closeModal();
    if (outcome === 'accepted') await showSlip(ref);
    else renderSlips();
  } else await refreshInspector(ref);
  notify(localText('Proposal ' + outcome + '.', outcome === 'accepted' ? 'Öneri kabul edildi.' : 'Öneri reddedildi.'));
}

function linkDialog(source) {
  const choices = all(graphData().nodes).filter((target) => vaultOf(target) === vaultOf(source) && String(target.id) !== String(source.id));
  modal(localText("Add lineage link", "Soy bağlantısı ekle"), choices.length ? form([
    field(localText("Target slip", "Hedef kayıt"), select('to', choices.map((item) => [String(item.id), titleOf(item)]), String(choices[0].id)), true),
    field(localText("Relationship", "İlişki"), select('kind', edgeKinds, 'relates_to')),
    field(localText("Label", "Etiket"), input('label', '', { maxlength: 160 })),
  ], async (data) => {
    requireWrite();
    await saveEdge({ vault: vaultOf(source), fromId: Number(source.id), toId: Number(data.get('to')), edgeKind: data.get('kind'), label: clean(data.get('label')) });
    await refreshInspector(source);
    closeModal();
    notify(localText("Lineage link added.", "Soy bağlantısı eklendi."));
  }, t('slips.addLink')) : empty(localText("This vault has no other slips to link.", "Kasada bağlantı kurulacak başka kayıt yok.")));
}

async function saveEdge(payload) {
  if (mode === 'live') await api('/edges', 'POST', payload);
  else {
    const edge = { ...payload, edgeId: localUuid('edge-') };
    const graph = graphData();
    if (all(graph.edges).some((item) => item.vault === edge.vault && Number(item.fromId) === edge.fromId &&
        Number(item.toId) === edge.toId && item.edgeKind === edge.edgeKind)) {
      throw new Error(localText("This lineage link already exists.", "Bu soy bağlantısı zaten var."));
    }
    state.graph = { ...graph, edges: [...all(graph.edges), edge] };
    for (const id of [edge.fromId, edge.toId]) {
      const ref = { id, vault: edge.vault };
      const detail = staticDetail(ref);
      state.detailsByKey[keyOf(ref)] = { ...detail, edges: [...all(detail.edges), edge] };
    }
  }
  await refreshMemory();
}
