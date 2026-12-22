'use strict';

// Past agent sessions.

function filteredSessions() {
  return all(state.sessions).filter((item) => !sessionFilter || item.harness === sessionFilter);
}

async function selectSession(sessionRef) {
  const version = ++timelineVersion;
  if (mode === 'live') {
    const loaded = await api('/sessions/' + pathPart(sessionRef));
    if (version !== timelineVersion) return;
    timeline = loaded;
  } else {
    const staticMap = state.sessionTimelines || {};
    const found = staticMap[sessionRef] || all(state.sessions).find((item) => item.sessionId === sessionRef);
    if (!found) throw new Error(localText("Session timeline is unavailable in this workspace.", "Bu çalışma alanında oturum zaman çizelgesi yok."));
    timeline = found.turns ? found : { ...found, turns: [] };
  }
  if (active === 'sessions') renderSessions();
}

function distillDialog(sessionData, turn) {
  const defaultText = clean(turn.textPreview || turn.summary || '');
  modal(localText('Distill Turn #' + turn.turnIndex + ' to slip', 'Tur #' + turn.turnIndex + ' kaydını oluştur'), form([
    el('p', { className: 'technical span-all', text: sessionData.harness + ' / ' + sessionData.sessionId + ' / turn #' + turn.turnIndex }),
    field(t('slips.fieldTitle'), input('title', clean(turn.summary).slice(0, 96), { maxlength: 96, required: true, autofocus: true }), true),
    field(t('slips.fieldText'), area('text', defaultText.length >= 15 ? defaultText : defaultText + ' (distilled session insight)', { rows: 4, required: true, minlength: 3, maxlength: 8000 }), true),
    field(t('slips.filterVault'), select('vault', vaultNames(), 'engineering')),
    field(t('slips.filterKind'), select('kind', kinds, 'decision')),
    field(t('slips.filterDomain'), input('domain', 'general', { maxlength: 64, required: true })),
    field(t('slips.fieldTags'), input('tags', sessionData.harness, { placeholder: localText("Comma-separated tags", "Virgülle ayrılmış etiketler") })),
    field(localText("Fix (optional)", "Çözüm (isteğe bağlı)"), input('fix', '', { maxlength: 2000 }), true),
    field(localText("Rationale (optional)", "Gerekçe (isteğe bağlı)"), input('rationale', '', { maxlength: 2000 }), true),
  ], async (data) => {
    requireWrite();
    const payload = {
      turnIndex: Number(turn.turnIndex),
      vault: data.get('vault'),
      kind: data.get('kind'),
      domain: clean(data.get('domain')) || 'general',
      customTitle: clean(data.get('title')),
      customText: clean(data.get('text')),
      fix: clean(data.get('fix')) || undefined,
      rationale: clean(data.get('rationale')) || undefined,
      tags: tagsOf(data.get('tags')),
    };
    let created;
    if (mode === 'live') {
      const res = await api('/sessions/' + pathPart(sessionData.sessionId) + '/distill', 'POST', payload);
      created = res.slip;
    } else {
      const origin = {
        sourceActor: 'human',
        sourceSessionId: sessionData.sessionId,
        sourceHarness: sessionData.harness,
        sourceTurn: String(turn.turnIndex),
      };
      created = newStaticSlip({
        vault: payload.vault,
        title: payload.customTitle,
        text: payload.customText,
        kind: payload.kind,
        domain: payload.domain,
        fix: payload.fix,
        rationale: payload.rationale,
        tags: payload.tags,
        actor: 'human',
      }, origin, true).slip;
      turn.linkedSlips = [...all(turn.linkedSlips), { id: created.id, vault: payload.vault, title: created.title }];
    }
    await refreshMemory();
    closeModal();
    notify(localText('Distilled turn #' + turn.turnIndex + ' to slip.', 'Tur #' + turn.turnIndex + ' kayda dönüştürüldü.'));
    if (created) await showSlip({ ...created, vault: payload.vault });
  }, localText("Save distilled slip", "Kaydı kaydet")));
}

function forkDialog(sessionData, turnIndex) {
  const resultHost = el('div', { className: 'stack span-all', hidden: true });
  const f = form([
    el('p', { className: 'technical span-all', text: sessionData.harness + ' / ' + sessionData.sessionId + ' / ' + t('sessions.forkFromTurn', { n: turnIndex }) }),
    field(t('sessions.branchGoal'), input('branchGoal', localText("Explore alternative design without context bloat", "Bağlamı büyütmeden başka bir tasarımı incele"), { maxlength: 240, required: true, autofocus: true }), true),
    field(localText("Vault context", "Kasa bağlamı"), select('vault', vaultNames(), 'engineering')),
    field(localText("Context budget (tokens)", "Bağlam bütçesi (token)"), input('budget', '1000', { type: 'number', min: 200, max: 4000, required: true })),
  ], async (data) => {
    const upToTurn = Number(turnIndex);
    const branchGoal = clean(data.get('branchGoal'));
    const vault = data.get('vault');
    const budget = clamp(Number(data.get('budget')) || 1000, 200, 4000);
    const capsule = mode === 'live'
      ? await api('/sessions/' + pathPart(sessionData.sessionId) + '/fork', 'POST', { upToTurn, branchGoal, vault, budget })
      : buildStaticForkCapsule(sessionData, upToTurn, branchGoal, vault, budget);
    resultHost.hidden = false;
    resultHost.replaceChildren(
      el('h3', { text: t('sessions.compiledTitle') }),
      preview(capsule.markdown, localText("Fork capsule Markdown", "Dallanma kapsülünün Markdown içeriği")),
      el('div', { className: 'actions' }, [
        action(t('sessions.copyCapsule'), () => copy(capsule.markdown), { className: 'primary', icon: 'copy' }),
        action(t('sessions.copyStarter'), () => copy(capsule.starterPrompt), { icon: 'copy' }),
        button(t('sessions.downloadMd'), () => download('fork-' + sessionData.sessionId + '-turn-' + upToTurn + '.md', capsule.markdown, 'text/markdown'), { icon: 'download' }),
      ]),
    );
  }, t('sessions.compileCapsule'));
  modal(t('sessions.forkFromTurn', { n: turnIndex }), el('div', { className: 'stack' }, [f, resultHost]));
}

function renderSessions() {
  const list = filteredSessions();
  if (!timeline && list.length && mode === 'static') {
    const firstId = list[0].sessionId;
    timeline = state.sessionTimelines?.[firstId] || null;
  }
  $('sessions').replaceChildren(
    heading('sessions', t('sessions.eyebrow'), t('sessions.title'), t('sessions.subtitle')),
    el('div', { className: 'bench-toolbar' }, [
      el('div', { className: 'filter-strip', 'aria-label': localText("Harness filter", "Araç filtresi") },
        [['', t('sessions.allHarnesses')], ...harnesses.map((h) => [h, h])].map(([val, label]) => el('button', {
          type: 'button',
          className: 'chip',
          'aria-pressed': String(sessionFilter === val),
          onclick: () => {
            sessionFilter = val;
            renderSessions();
          },
        }, [label]))),
    ]),
    el('div', { className: 'split timeline-split' }, [
      panel(t('sessions.discovered'), list.length ? [
        el('div', { className: 'index-list' }, list.map((session) => el('button', {
          type: 'button',
          className: 'index-row',
          'aria-pressed': String(timeline?.sessionId === session.sessionId),
          onclick: () => selectSession(session.sessionId).catch((error) => notify(error.message)),
        }, [
          mono(session.harness + ' / ' + (session.turnCount ?? all(session.turns).length) + ' turns'),
          el('strong', { text: session.title || session.sessionId }),
          mono(session.sessionId),
        ]))),
      ] : [empty(t('sessions.noSessions'))], 'fork'),
      panel(t('sessions.streamTitle'), timeline ? [
        el('header', {}, [
          mono(timeline.harness + ' / ' + timeline.sessionId),
          el('h3', { text: timeline.title || timeline.sessionId }),
        ]),
        all(timeline.turns).length ? el('div', { className: 'stack lined turn-stream' }, all(timeline.turns).map((turn) => el('article', { className: 'stack turn' }, [
          el('div', { className: 'row' }, [
            badge(localText('Turn #', 'Tur #') + turn.turnIndex, 'accent'),
            badge(turn.role || 'turn'),
            turn.timestamp && mono(when(turn.timestamp)),
          ]),
          turn.summary && el('strong', { text: turn.summary }),
          (turn.textPreview || turn.text) && preview(turn.textPreview || turn.text, 'Turn #' + turn.turnIndex + ' preview'),
          ...(all(turn.filesTouched).length ? [el('div', { className: 'badges' }, all(turn.filesTouched).map((f) => badge(f)))] : []),
          ...(all(turn.linkedSlips).length ? [el('div', { className: 'actions' }, all(turn.linkedSlips).map((linked) =>
            button(localText('Linked ', 'Bağlı kayıt ') + (linked.vault || 'engineering') + '#' + linked.id, () => showSlip({ vault: linked.vault || 'engineering', id: linked.id }))))] : []),
          el('div', { className: 'actions' }, [
            button(t('sessions.distill'), () => distillDialog(timeline, turn), { className: 'primary' }),
            button(t('sessions.forkFromTurn', { n: turn.turnIndex }), () => forkDialog(timeline, turn.turnIndex), { icon: 'fork' }),
          ]),
        ]))) : empty(localText("No turns parsed in this transcript.", "Bu dökümde tur bulunamadı.")),
      ] : [empty(list.length ? t('sessions.selectPrompt') : localText("No sessions loaded.", "Yüklenmiş oturum yok."))], 'fork'),
    ]),
  );
}
