'use strict';

// Past agent sessions.

let sessionsError = '';

/** Looks for past sessions and shows them wherever they matter. Until then `state.sessions` is not set. */
async function loadSessions() {
  try {
    const found = await api('/sessions');
    state.sessions = all(found.sessions);
    sessionsError = '';
  } catch (error) {
    sessionsError = error.message;
  }
  if (active === 'sessions') renderSessions();
  // An open card links to the session it came from. Leave the card alone while somebody uses it.
  else if (active === 'cards' && cardDetails && !$('open-card')?.contains(document.activeElement)) renderOpenCard();
}

function noSessions() {
  if (sessionsError) return empty(sessionsError);
  if (mode === 'live' && !state.sessions) return empty(t('sessions.loading'));
  return el('div', { className: 'empty-state' }, [el('strong', { text: t('sessions.none') }), text(t('sessions.noneHelp'))]);
}

function filteredSessions() {
  return all(state.sessions).filter((item) => !sessionFilter || item.harness === sessionFilter);
}

async function selectSession(sessionRef) {
  const version = ++timelineVersion;
  if (mode === 'live') {
    const loaded = await api('/sessions/' + pathPart(sessionRef)).catch((error) => { if (version === timelineVersion) throw error; });
    if (version !== timelineVersion) return;
    timeline = loaded;
  } else {
    const staticMap = state.sessionTimelines || {};
    const found = staticMap[sessionRef] || all(state.sessions).find((item) => item.sessionId === sessionRef);
    if (!found) throw new Error(t('error.notInDemo'));
    timeline = found.turns ? found : { ...found, turns: [] };
  }
  if (active !== 'sessions') return;
  renderSessions();
  $('session-title')?.focus({ preventScroll: !twoPanes() });
  if (!twoPanes()) window.scrollTo(0, 0);
}

function distillDialog(sessionData, turn) {
  const defaultText = clean(turn.textPreview || turn.summary || '');
  modal(t('sessions.toCard'), form([
    el('p', { className: 'muted span-all', text: (toolName(sessionData.harness) || sessionData.harness) + ', ' + t('card.turn', { n: turn.turnIndex }) }),
    field(t('card.title'), input('title', titleRepeatsText(turn.summary, defaultText) ? '' : clean(turn.summary), { maxlength: 96, placeholder: t('form.titleHelp') }), true),
    field(t('card.text'), area('text', defaultText, { autofocus: true, rows: 4, required: true, minlength: 3, maxlength: 8000 }), true),
    field(t('card.vault'), select('vault', vaultNames().map((name) => [name, vaultLabel(name)]), 'engineering')),
    field(t('card.kind'), select('kind', kinds, 'decision')),
    field(t('card.subject'), input('domain', 'general', { maxlength: 64, required: true })),
    field(t('card.tags'), input('tags', sessionData.harness, { placeholder: t('form.commas') })),
    field(t('form.fix'), input('fix', '', { maxlength: 2000 }), true),
    field(t('form.why'), input('rationale', '', { maxlength: 2000 }), true),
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
    notify(t('saved.card'));
    if (created) await openCard({ ...created, vault: payload.vault });
  }, t('form.create')));
}

function forkDialog(sessionData, turnIndex) {
  const resultHost = el('div', { className: 'stack span-all', hidden: true });
  const f = form([
    el('p', { className: 'muted span-all', text: t('sessions.continueHelp') }),
    field(t('sessions.goal'), input('branchGoal', '', { maxlength: 240, required: true, autofocus: true, placeholder: t('sessions.goalExample') }), true),
    field(t('card.vault'), select('vault', vaultNames().map((name) => [name, vaultLabel(name)]), 'engineering')),
    field(t('sessions.length'), input('budget', '1000', { type: 'number', min: 200, max: 4000, required: true })),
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
      preview(capsule.markdown, t('sessions.result')),
      el('div', { className: 'actions' }, [
        action(t('agents.copy'), () => copy(capsule.markdown), { className: 'primary', icon: 'copy' }),
        action(t('sessions.copyStarter'), () => copy(capsule.starterPrompt), { icon: 'copy' }),
        button(t('sessions.downloadMd'), () => download('fork-' + sessionData.sessionId + '-turn-' + upToTurn + '.md', capsule.markdown, 'text/markdown'), { icon: 'download' }),
      ]),
    );
  }, t('sessions.write'));
  modal(t('sessions.continueFrom', { n: turnIndex }), el('div', { className: 'stack' }, [f, resultHost]));
}

function renderSessions() {
  const list = filteredSessions();
  const present = unique(all(state.sessions).map((session) => session.harness)).sort();
  const known = timeline && list.some((session) => session.sessionId === timeline.sessionId);
  $('sessions').replaceChildren(
    heading('sessions', t('nav.sessions'), t('sessions.subtitle'), present.length > 1 && field(t('sessions.tool'),
      select('harness', [['', t('sessions.allTools')], ...present.map((name) => [name, toolName(name) || name])], sessionFilter, {
        onchange: (event) => {
          sessionFilter = event.target.value;
          renderSessions();
          $('sessions').querySelector('[name="harness"]').focus();
        },
      }))),
    mode === 'unavailable' ? '' : !list.length ? noSessions() :
      el('div', { className: 'split session-split', 'data-reading': String(Boolean(known)) }, [
        el('div', { className: 'card-list session-list' }, list.map((session) => el('button', {
          type: 'button', className: 'card-row', 'data-key': session.sessionId, 'aria-pressed': String(timeline?.sessionId === session.sessionId),
          onclick: () => selectSession(session.sessionId).catch((error) => notify(error.message)),
        }, [
          el('span', { className: 'row-title' }, el('strong', { text: session.title || session.sessionId })),
          el('span', { className: 'row-meta', text: [toolName(session.harness) || session.harness,
            t('sessions.turns', { count: fmt.format(session.turnCount ?? all(session.turns).length) }), session.updatedAt && dayOf(session.updatedAt)].filter(Boolean).join(' · ') }),
        ]))),
        el('div', { className: 'session-turns' }, known ? sessionTurns(timeline) : [empty(t('sessions.pick'))]),
      ]),
  );
}

function closeSession() {
  const key = timeline.sessionId;
  timeline = null;
  ++timelineVersion;
  renderSessions();
  $('sessions').querySelector('[data-key="' + CSS.escape(key) + '"]')?.focus();
}

function sessionTurns(session) {
  return [
    button(t('sessions.back'), closeSession, { className: 'back-button', icon: 'back' }),
    el('h2', { id: 'session-title', tabindex: '-1', text: session.title || session.sessionId }),
    ...(all(session.turns).length ? all(session.turns).map((turn) => {
      const body = clean(turn.textPreview || turn.text);
      return el('article', { className: 'turn', 'data-role': turn.role }, [
        text([t(turn.role === 'user' ? 'sessions.you' : 'sessions.agent'), t('card.turn', { n: turn.turnIndex }), turn.timestamp && when(turn.timestamp)].filter(Boolean).join(' · '), 'muted'),
        turn.summary && !titleRepeatsText(turn.summary, body) && el('h3', { text: turn.summary }),
        body && text(body, 'turn-text'),
        all(turn.filesTouched).length > 0 && text(t('sessions.files', { files: all(turn.filesTouched).join(', ') }), 'muted'),
        el('div', { className: 'actions' }, [
          button(t('sessions.toCard'), () => distillDialog(session, turn)),
          button(t('sessions.continueHere'), () => forkDialog(session, turn.turnIndex), { className: 'quiet' }),
          ...all(turn.linkedSlips).map((linked) => action(t('sessions.openCard', { title: linked.title || titleByRef(vaultOf(linked), linked.id) }),
            () => openCard({ vault: vaultOf(linked), id: linked.id }), { className: 'quiet' })),
        ]),
      ]);
    }) : [empty(t('sessions.noTurns'))]),
  ];
}
