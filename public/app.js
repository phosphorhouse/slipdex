'use strict';

// Start-up, keyboard shortcuts and the command palette. Loaded last.

async function hydrate() {
  const [bootstrap, graph, slips, proposals, sessions, hygiene, initialPack] = await Promise.all([
    api('/bootstrap'),
    api('/graph'),
    api('/slips?vault=engineering'),
    api('/proposals'),
    api('/sessions'),
    api('/hygiene'),
    api('/context-pack?query=SQLite+WAL+security+OKLCH&budget=1200').catch(() => null),
  ]);
  state = { ...bootstrap, graph, proposals: proposals.proposals, sessions: sessions.sessions, hygiene };
  slipItems = all(slips.items);
  slipCursor = slips.nextCursor;
  if (initialPack && !pack) {
    pack = initialPack;
    if (!$('pack-query').value) $('pack-query').value = 'SQLite WAL security OKLCH';
  }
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
        if (typeof exchange.token !== 'string' || !exchange.token) throw new Error(localText("The launch code did not establish a session.", "Başlatma koduyla oturum açılamadı."));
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
      if (!isDataset(source)) throw new Error(localText("Open Studio from a fresh Slipdex launch link or load a static export.", "Studio’yu yeni bir Slipdex başlatma bağlantısıyla açın veya statik dışa aktarımı yükleyin."));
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
      slipItems = listStaticSlips();
      pack = state.sampleContextPack || null;
      if (pack?.query) $('pack-query').value = pack.query;
      if (pack?.budgetTokens >= 200 && pack.budgetTokens <= 4000) $('pack-budget').value = pack.budgetTokens;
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
  const initialBench = location.hash.replace(/^#/, '').split('&')[0];
  if (workbenches.some(([bench]) => bench === initialBench)) active = initialBench;
  if (location.protocol.startsWith('http') && location.hash !== '#' + active) {
    history.replaceState(null, '', location.pathname + location.search + '#' + active);
  }
  if (state.graph) state.graph = normalizeGraph(state.graph);
  translateShell();
  rebuildGraph();
}

function openCommandPalette() {
  const queryInput = input('palette', '', {
    type: 'search',
    placeholder: t('masthead.palettePlaceholder'),
    autofocus: true,
    'aria-label': localText("Command palette search", "Komut paletinde ara"),
  });
  const resultsBox = el('div', { className: 'stack', role: 'group', 'aria-label': localText("Matching commands and slips", "Eşleşen komutlar ve kayıtlar") });

  const baseCommands = [
    ...workbenches.map(([id]) => ({
      title: t('masthead.goTo', { label: t('nav.' + id) }),
      meta: localText("Workbench", "Çalışma alanı"),
      run: () => { closeModal(); navigate(id, true); },
    })),
    { title: localText("Create new slip", "Yeni kayıt oluştur"), meta: localText("Action", "İşlem"), run: () => slipDialog() },
    { title: localText("Switch light / dark theme", "Açık / koyu temayı değiştir"), meta: localText("Appearance", "Görünüm"), run: () => { closeModal(); toggleTheme(); } },
    { title: localText("Export Obsidian .canvas lineage map", "Obsidian .canvas haritasını dışa aktar"), meta: localText("Export", "Dışa aktar"), run: () => { closeModal(); canvasExport(); } },
  ];

  function updateResults() {
    const q = fold(queryInput.value).trim();
    const slipMatches = all(graphData().nodes)
      .filter((s) => !q || fold(titleOf(s) + ' ' + domainOf(s) + ' ' + tagsOf(s.tags).join(' ')).includes(q))
      .slice(0, 8)
      .map((s) => ({
        title: titleOf(s),
        meta: vaultOf(s) + '#' + s.id + ' · ' + s.kind,
        run: () => { closeModal(); showSlip(s).catch((error) => notify(error.message)); },
      }));
    const cmdMatches = baseCommands.filter((c) => !q || fold(c.title + ' ' + c.meta).includes(q));
    const combined = [...cmdMatches, ...slipMatches].slice(0, 12);
    resultsBox.replaceChildren(...(combined.length ? combined.map((item) => el('button', {
      type: 'button',
      className: 'result-button',
      onclick: item.run,
    }, [el('span', { text: item.title }), mono(item.meta)])) : [empty(t('masthead.paletteEmpty'))]));
  }

  queryInput.addEventListener('input', updateResults);
  queryInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      const first = resultsBox.querySelector('.result-button');
      if (first) {
        event.preventDefault();
        first.click();
      }
    } else if (event.key === 'ArrowDown') {
      const first = resultsBox.querySelector('.result-button');
      if (first) {
        event.preventDefault();
        first.focus();
      }
    }
  });
  resultsBox.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = [...resultsBox.querySelectorAll('.result-button')];
    const idx = buttons.indexOf(document.activeElement);
    if (idx === -1) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && idx === 0) queryInput.focus();
    else buttons[(idx + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
  });
  updateResults();
  modal(t('masthead.paletteTitle'), el('div', { className: 'stack', 'data-palette': 'true' }, [queryInput, resultsBox]));
  queryInput.focus();
}

function init() {
  $('boot-loader').firstElementChild.textContent = t('masthead.loading');
  applyAppearance();
  buildNav();
  const langBox = $('lang-switcher');
  if (langBox) {
    renderLanguageSwitcher();
    langBox.addEventListener('pointerleave', () => {
      delete langBox.dataset.picked;
      langBox.dataset.open = 'false';
    });
    document.addEventListener('pointerdown', (event) => {
      if (!event.target.closest('#lang-switcher')) {
        langBox.dataset.open = 'false';
        delete langBox.dataset.picked;
      }
    });
  }
  $('rail-toggle').addEventListener('click', () => setCompact(!preferences.compactSidebar));
  $('graph-settings-toggle').replaceChildren(icon('settings', 17));
  $('graph-settings-toggle').addEventListener('click', () => toggleGraphSettings($('graph-settings').hidden));
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('#graph-settings, #graph-settings-toggle')) toggleGraphSettings(false);
  });
  $('graph-search').addEventListener('input', event => { graphQuery = fold(event.target.value.trim()); focusGraph(); });
  reduced.addEventListener('change', applyAppearance);
  $('menu-button').addEventListener('click', () => drawer($('rail').dataset.open !== 'true'));
  $('drawer-shade').addEventListener('click', () => drawer(false, true));
  $('home-button').addEventListener('click', () => navigate('constellation', true));
  $('theme-button').addEventListener('click', toggleTheme);
  $('command-button').addEventListener('click', openCommandPalette);
  $('dialog-close').addEventListener('click', closeModal);
  $('dialog').addEventListener('click', (event) => {
    if (event.target === $('dialog')) closeModal();
  });
  $('canvas-export').addEventListener('click', canvasExport);
  $('pack-budget').addEventListener('input', renderBudget);
  $('pack-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const query = clean($('pack-query').value);
    const budget = clamp(Number($('pack-budget').value) || 1200, 200, 4000);
    const runBtn = $('pack-run');
    runBtn.disabled = true;
    try {
      pack = mode === 'live'
        ? await api('/context-pack', 'POST', { query, budget, domain: graphFilter.domain || undefined })
        : await staticPack(query, budget, graphFilter.domain || '');
      renderPack();
    } catch (error) {
      notify(error.message);
    } finally {
      runBtn.disabled = false;
    }
  });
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
    const targetBench = location.hash.replace(/^#/, '').split('&')[0];
    if (targetBench && targetBench !== active && workbenches.some(([b]) => b === targetBench)) {
      navigate(targetBench, false);
    }
  });
  bindGraph();
  const initialBench = location.hash.replace(/^#/, '').split('&')[0];
  navigate(workbenches.some(([b]) => b === initialBench) ? initialBench : 'constellation', false);
  void bootstrap().then(() => {
    if (mode === 'live') setInterval(sendHeartbeat, 45000);
  }).finally(() => $('boot-loader').classList.add('hidden'));
}

init();
