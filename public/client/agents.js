'use strict';

// What agents receive: the summary at the start of a session, and the cards for a question.

let agentProject = '';
let packQuery = '';
let packBudget = 1200;

const projectNames = () => vaultNames().filter((name) => name.startsWith('project:')).map(vaultLabel);

async function loadStartSummary() {
  startSummary = null;
  try {
    startSummary = mode === 'live' ? await api('/start-summary' + qs({ project: agentProject })) : state.startSummaries?.[agentProject] || { markdown: '' };
  } catch (error) {
    startSummary = { error: error.message };
  }
  if (active === 'agents') updateStartSummary();
}

function updateStartSummary() {
  const target = $('start-summary');
  if (!target) return;
  target.replaceChildren(...(!startSummary ? [empty(t('shell.loading'))] : startSummary.error ? [text(startSummary.error, 'form-error')]
    : !startSummary.markdown ? [empty(t('agents.noSummary'))] : [
      preview(startSummary.markdown, t('agents.startTitle')),
      el('div', { className: 'row' }, [
        text(t('agents.length', { count: fmt.format(startSummary.estimatedTokens || 0) }), 'muted'),
        action(t('agents.copy'), () => copy(startSummary.markdown), { className: 'quiet', icon: 'copy' }),
      ]),
    ]));
}

async function askLikeAgent() {
  const query = clean(packQuery);
  if (!query) return;
  pack = mode === 'live' ? await api('/context-pack', 'POST', { query, budget: packBudget, project: agentProject || undefined })
    : await staticPack(query, packBudget, agentProject);
  updatePack();
}

function updatePack() {
  updatePackedNodes();
  requestGraph();
  const target = $('pack-result');
  if (!target) return;
  if (!pack) {
    target.replaceChildren(empty(t('agents.askHelp')));
    return;
  }
  const groups = [['preferences', 'agents.preferences'], ['gotchas', 'agents.gotchas'], ['decisionsAndPatterns', 'agents.decisions']]
    .map(([key, label]) => [label, all(pack.sections?.[key])]).filter(([, items]) => items.length);
  const found = groups.reduce((sum, [, items]) => sum + items.length, 0);
  target.replaceChildren(
    text(found ? t('agents.result', { cards: fmt.format(found), used: fmt.format(pack.estimatedTokens || 0), limit: fmt.format(pack.budgetTokens || packBudget) }) : t('agents.nothing'), 'muted'),
    ...groups.map(([label, items]) => el('section', {}, [el('h3', { text: t(label) }), el('ul', { className: 'plain-list' }, items.map((item) =>
      el('li', {}, el('button', { type: 'button', className: 'list-button', onclick: () => openCard(item).catch((error) => notify(error.message)) },
        [el('span', { text: titleOf(item) }), el('span', { className: 'muted', text: vaultLabel(vaultOf(item)) })]))))])),
    foldout(t('agents.exact'), [preview(pack.markdown, t('agents.exact')), action(t('agents.copy'), () => copy(pack.markdown), { icon: 'copy' })]),
  );
}

function packedKeys() {
  return new Set(all(pack?.packedIds).map((item) => {
    if (item && typeof item === 'object') return keyOf({ vault: item.vault, id: item.id ?? item.slipId });
    const id = String(item);
    return !id.includes(':') && all(pack.vaultsQueried).length === 1 ? pack.vaultsQueried[0] + ':' + id : id;
  }));
}

function renderAgents() {
  const projects = projectNames();
  if (agentProject && !projects.includes(agentProject)) agentProject = '';
  const budgetOutput = el('output', { for: 'pack-budget', text: fmt.format(packBudget) });
  $('agents').replaceChildren(
    heading('agents', t('agents.title'), t('agents.subtitle'), projects.length > 0 && field(t('agents.project'),
      select('project', [['', t('agents.noProject')], ...projects.map((name) => [name, name])], agentProject, {
        id: 'agent-project', onchange: (event) => {
          agentProject = event.target.value;
          void loadStartSummary();
          updateStartSummary();
          void askLikeAgent().catch((error) => notify(error.message));
        },
      }))),
    el('div', { className: 'split' }, [
      panel(t('agents.askTitle'), [
        form([
          field(t('agents.question'), area('query', packQuery, { rows: 2, required: true, maxlength: 1000, placeholder: t('agents.example'),
            oninput: (event) => { packQuery = event.target.value; } })),
          el('details', { className: 'foldout' }, [el('summary', { text: t('agents.limit') }), el('label', { className: 'field' }, [
            el('span', { className: 'row' }, [t('agents.limitHelp'), budgetOutput]),
            input('budget', packBudget, { id: 'pack-budget', 'aria-label': t('agents.limitHelp'), type: 'range', min: 200, max: 4000, step: 100, oninput: (event) => {
              packBudget = event.target.valueAsNumber;
              budgetOutput.value = fmt.format(packBudget);
            } }),
          ])]),
        ], askLikeAgent, t('agents.ask'), { className: 'stack' }),
        el('div', { id: 'pack-result', className: 'stack' }),
      ]),
      panel(t('agents.startTitle'), [text(t('agents.startHelp'), 'muted'), el('div', { id: 'start-summary', className: 'stack' })]),
    ]),
  );
  updatePack();
  updateStartSummary();
  if (!startSummary && mode !== 'opening') void loadStartSummary();
}
