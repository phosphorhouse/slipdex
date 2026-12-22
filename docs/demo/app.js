'use strict';

// Start-up, keyboard shortcuts and the command palette. Loaded last.

async function hydrate() {
  const [bootstrap, graph, proposals, sessions] = await Promise.all([
    api('/bootstrap'), api('/graph'), api('/proposals'), api('/sessions'),
  ]);
  state = { ...bootstrap, graph, proposals: proposals.proposals, sessions: sessions.sessions };
  await loadCards();
  // Comparing every pair of cards takes longest in a large memory, so nothing waits for it.
  void loadChecks();
}

async function bootstrap() {
  const search = new URLSearchParams(location.search);
  const hash = new URLSearchParams(location.hash.slice(1));
  const hasCode = search.has('code') || hash.has('code');
  const code = search.get('code') || hash.get('code');
  if (hasCode) {
    search.delete('code');
    hash.delete('code');
    const nextSearch = search.toString();
    const nextHash = hash.toString();
    history.replaceState(
      null,
      '',
      location.pathname + (nextSearch ? '?' + nextSearch : '') + (nextHash ? '#' + nextHash : '')
    );
  }
  try {
    if (hasCode) {
      try {
        const exchange = await api('/session/exchange', 'POST', { code });
        if (typeof exchange.token !== 'string' || !exchange.token) throw new Error(t('shell.badLaunch'));
        sessionToken = exchange.token;
        mode = 'live';
        await hydrate();
      } catch (error) {
        if (location.protocol !== 'http:' && location.protocol !== 'https:') throw error;
        sessionToken = null;
        mode = 'live';
        await hydrate();
      }
    } else {
      const isDataset = (data) => data && typeof data === 'object' && !Array.isArray(data);
      const exported = window.__SLIPDEX_STATIC_DATA__;
      const fallback = new URLSearchParams(location.search).get('demo') === '1' && window.__SLIPDEX_DEMO_FALLBACK__;
      const source = isDataset(exported) ? exported : fallback;
      let resumedLive = false;
      if (!isDataset(source) && location.protocol.startsWith('http')) {
        try {
          mode = 'live';
          await hydrate();
          resumedLive = true;
        } catch {
          mode = 'opening';
        }
      }
      if (!resumedLive) {
      if (!isDataset(source)) throw new Error(t('shell.noSession'));
      state = structuredClone(source);
      if (state.demo && all(state.discoveredSources).some(item => item.id === 'obsidian-demo')) {
        for (const [format, label, path] of [
          ['cursor', 'Cursor', '~/.cursor/rules'], ['opencode', 'OpenCode', '~/.config/opencode/AGENTS.md'],
          ['antigravity', 'Antigravity', '~/.gemini/GEMINI.md'], ['mcp-memory', 'MCP Memory', '~/.mcp/memory.json'],
        ]) {
          if (!state.discoveredSources.some(item => item.format === format)) {
            state.discoveredSources.push({ id: 'demo-' + format, tool: format, format, label, path, recommendedVault: 'engineering' });
          }
        }
      }
      mode = 'static';
      state.profile ||= {};
      state.graph ||= emptyGraph();
      state.slipsByVault ||= {};
      state.detailsByKey ||= {};
      state.proposals = all(state.proposals);
      state.leases = all(state.leases);
      await loadCards();
      if (state.demo && state.sealedStatus?.initialized) {
        staticJournal = all(state.sealedEntries).length ? state.sealedEntries : [await demoJournalEntry()];
        delete state.sealedEntries;
      }
      }
    }
  } catch (error) {
    mode = 'unavailable';
    sessionToken = null;
    $('boot-status').hidden = false;
    $('boot-status').textContent = error.message;
  }
  const config = state.settings || {};
  const effective = mode === 'live' ? { ...preferences, ...config } : { ...config, ...preferences };
  uiLang = effective.uiLanguage === 'tr' ? 'tr' : 'en';
  graphPrefs = normalizedGraphPrefs(effective.graphPrefs);
  preferences.memoryLanguage = effective.memoryLanguage || 'en';
  preferences.packAutoSync = effective.packAutoSync !== false;
  active = viewFromHash() || active;
  if (location.protocol.startsWith('http') && location.hash !== '#' + active) {
    history.replaceState(null, '', location.pathname + location.search + '#' + active);
  }
  if (state.graph) state.graph = normalizeGraph(state.graph);
  translateShell();
  rebuildGraph();
}

function openCommandPalette() {
  const queryInput = input('palette', '', { type: 'search', placeholder: t('palette.placeholder'), autofocus: true, 'aria-label': t('palette.placeholder') });
  const resultsBox = el('div', { className: 'palette-results' });
  const go = (run) => () => {
    closeModal();
    void Promise.resolve(run()).catch((error) => notify(error.message));
  };
  const commands = [
    ...views.map((id) => ({ title: t('nav.' + id), run: go(() => navigate(id, true)) })),
    { title: t('cards.new'), run: () => slipDialog() },
    { title: t('palette.theme'), run: go(toggleTheme) },
    { title: t('map.export'), run: go(canvasExport) },
  ];
  const result = (item) => el('button', { type: 'button', className: 'list-button', onclick: item.run },
    [el('span', { text: item.title }), item.meta && el('span', { className: 'muted', text: item.meta })]);
  let version = 0;
  let timer;

  async function findCards(query) {
    if (mode !== 'live' || !query) {
      return all(graphData().nodes).filter((slip) => !query || fold([titleOf(slip), domainOf(slip), ...tagsOf(slip.tags)].join(' ')).includes(fold(query)));
    }
    return (await api('/cards' + qs({ q: query, limit: 8 }))).items;
  }

  function show(cards) {
    const query = fold(queryInput.value).trim();
    const matching = commands.filter((item) => query && fold(item.title).includes(query));
    const group = (title, items) => items.length ? [el('h3', { text: title }), ...items.map(result)] : [];
    resultsBox.replaceChildren(
      ...group(t('nav.cards'), cards.slice(0, 8).map((slip) => ({ title: titleOf(slip), meta: enumLabel(slip.kind) + ' · ' + vaultLabel(vaultOf(slip)), run: go(() => openCard(slip)) }))),
      ...group(t('palette.commands'), query ? matching : commands),
    );
    if (!resultsBox.children.length) resultsBox.append(empty(t('palette.nothing')));
  }

  async function search() {
    const current = ++version;
    try {
      const cards = await findCards(clean(queryInput.value));
      if (current === version) show(cards);
    } catch (error) {
      if (current === version) resultsBox.replaceChildren(text(error.message, 'form-error'));
    }
  }

  queryInput.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(search, mode === 'live' ? 120 : 0);
  });
  const move = (event) => {
    const items = [queryInput, ...resultsBox.querySelectorAll('.list-button')];
    if (event.key === 'Enter' && event.target === queryInput) {
      event.preventDefault();
      items[1]?.click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      items[(items.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    }
  };
  const palette = el('div', { className: 'stack', 'data-palette': 'true', onkeydown: move }, [queryInput, resultsBox]);
  modal(t('shell.find'), palette);
  queryInput.focus();
  void search();
}

function init() {
  applyAppearance();
  $('rail-toggle').addEventListener('click', () => setCompact(!preferences.compactSidebar));
  $('graph-settings-toggle').replaceChildren(icon('settings', 17));
  $('graph-settings-toggle').addEventListener('click', () => toggleGraphSettings($('graph-settings').hidden));
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('#graph-settings, #graph-settings-toggle')) toggleGraphSettings(false);
  });
  $('graph-search').addEventListener('input', event => { graphQuery = fold(event.target.value.trim()); focusGraph(); });
  reduced.addEventListener('change', applyAppearance);
  darkSystem.addEventListener('change', applyAppearance);
  $('menu-button').addEventListener('click', () => drawer($('rail').dataset.open !== 'true'));
  $('drawer-shade').addEventListener('click', () => drawer(false, true));
  $('home-button').addEventListener('click', () => navigate('cards', true));
  $('theme-button').addEventListener('click', toggleTheme);
  for (const id of ['command-button', 'command-button-small']) $(id).addEventListener('click', openCommandPalette);
  $('dialog-close').addEventListener('click', closeModal);
  $('dialog').addEventListener('click', (event) => {
    if (event.target === $('dialog')) closeModal();
  });
  $('canvas-export').addEventListener('click', canvasExport);
  document.addEventListener('keydown', (event) => {
    if (event.key === '[' && !event.ctrlKey && !event.metaKey && !event.altKey && window.innerWidth >= 900 &&
        !$('dialog').open && !event.target.closest('input, select, textarea, [contenteditable="true"]')) {
      event.preventDefault();
      setCompact(!preferences.compactSidebar);
      return;
    }
    if (event.key === 'Escape' && !$('graph-settings').hidden) {
      toggleGraphSettings(false);
      $('graph-settings-toggle').focus();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      const dialogEl = $('dialog');
      if (dialogEl.open) {
        if (dialogEl.querySelector('[data-palette="true"]')) {
          event.preventDefault();
          closeModal();
        }
        return;
      }
      event.preventDefault();
      openCommandPalette();
    } else if (event.key === 'Escape' && $('rail').dataset.open === 'true' && !$('dialog').open) {
      drawer(false, true);
    }
  });
  window.addEventListener('pagehide', () => { clearTimeout(settingsTimer); void flushSettings(true); });
  window.addEventListener('resize', () => {
    if (window.innerWidth > 899 && $('rail').dataset.open === 'true') drawer(false);
  });
  function sendHeartbeat() {
    if (mode !== 'live' || document.visibilityState !== 'visible') return;
    void api('/api/ping', { method: 'POST', body: '{}' }).catch(() => null);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') sendHeartbeat();
  });
  window.addEventListener('hashchange', () => {
    const target = viewFromHash();
    if (target && target !== active) navigate(target);
  });
  bindGraph();
  navigate(viewFromHash() || active);
  void bootstrap().then(() => {
    if (mode === 'live') setInterval(sendHeartbeat, 45000);
  }).finally(() => $('boot-loader').classList.add('hidden'));
}

init();
