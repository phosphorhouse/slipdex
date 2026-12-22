'use strict';

// Frame around the views: language, theme, navigation and the phone menu.

function renderLanguageSwitcher() {
  const langBox = $('lang-switcher');
  if (!langBox) return;
  const supported = Array.isArray(window.__SLIPDEX_I18N__?.supported) && window.__SLIPDEX_I18N__.supported.length
    ? window.__SLIPDEX_I18N__.supported
    : ['en', 'tr'];
  const activeCode = supported.includes(uiLang) ? uiLang : supported[0];
  const others = supported.filter((code) => code !== activeCode);
  const makeBtn = (code, isCurrent) => el('button', {
    type: 'button',
    className: isCurrent ? 'lang-current' : '',
    lang: code,
    text: code.toUpperCase(),
    'data-language': code,
    'aria-pressed': String(isCurrent),
    onclick: (event) => {
      event.stopPropagation();
      const isOpen = langBox.dataset.open === 'true';
      if (isCurrent && !isOpen) {
        delete langBox.dataset.picked;
        langBox.dataset.open = 'true';
        return;
      }
      if (!isCurrent) setLanguage(code);
      langBox.dataset.open = 'false';
      langBox.dataset.picked = 'true';
      event.currentTarget.blur();
    },
  });
  langBox.replaceChildren(
    makeBtn(activeCode, true),
    el('span', { className: 'lang-tray' }, [
      el('span', { className: 'lang-tray-inner' }, others.map((code) => makeBtn(code, false))),
    ]),
  );
}

function applyAppearance() {
  const root = document.documentElement;
  root.lang = uiLang;
  fmt = new Intl.NumberFormat(uiLang);
  root.dataset.theme = preferences.theme === 'dark' ? 'dark' : 'light';
  root.dataset.reducedMotion = String(motionReduced());
  const collapsed = Boolean(preferences.compactSidebar);
  document.querySelector('.studio').dataset.collapsed = $('rail').dataset.collapsed = String(collapsed);
  const label = t(collapsed ? 'masthead.expandSidebar' : 'masthead.collapseSidebar');
  $('rail-toggle').title = label + ' [';
  $('rail-toggle').setAttribute('aria-label', label);
  $('rail-toggle').setAttribute('aria-expanded', String(!collapsed));
  renderLanguageSwitcher();
  const dark = root.dataset.theme === 'dark';
  $('theme-button').setAttribute('aria-label', t(dark ? 'masthead.switchLight' : 'masthead.switchDark'));
  $('theme-button').setAttribute('aria-pressed', String(dark));
  $('theme-button').replaceChildren(icon(dark ? 'sun' : 'moon', 18));
  graphColors = null;
  requestGraph();
}

function translateShell() {
  document.title = localText(
    'Slipdex Studio | Local Agent Memory & Lineage Atlas',
    'Slipdex Stüdyo | Yerel Ajan Belleği ve Soy Ağacı Atlası'
  );
  for (const item of document.querySelectorAll('[data-i18n]')) item.textContent = t(item.dataset.i18n);
  for (const item of document.querySelectorAll('[data-i18n-aria]')) item.setAttribute('aria-label', t(item.dataset.i18nAria));
  for (const item of document.querySelectorAll('[data-i18n-placeholder]')) item.placeholder = t(item.dataset.i18nPlaceholder);
  applyAppearance();
  buildNav();
  renderBudget();
  modeChrome();
  $('toast').hidden = true;
  renderGraphSettings();
  renderPack();
  renderReadout();
  for (const [selector, en, tr] of [
    ['#rail','Studio sidebar','Stüdyo kenar çubuğu'], ['#navigation','Studio workbenches','Stüdyo çalışma alanları'],
    ['#atlas-stats','Lineage totals','Harita toplamları'], ['#graph-filters','Graph filters','Harita filtreleri'],
    ['.graph-tools','Map controls','Harita denetimleri'], ['#graph-readout','Selected slip','Seçili kayıt'],
    ['.edge-key','Lineage legend','Bağlantı türleri'],
    ['#lineage','Interactive lineage map. Arrow keys select slips, Enter opens a slip, plus and minus zoom.',
      'Etkileşimli harita. Ok tuşlarıyla kayıt seçin, Enter ile açın, artı ve eksiyle yakınlaştırın.'],
  ]) document.querySelector(selector).setAttribute('aria-label', localText(en, tr));
  navigate(active);
}

function setLanguage(lang) {
  uiLang = lang === 'tr' ? 'tr' : 'en';
  rememberPrefs({ uiLanguage: uiLang }, true);
  translateShell();
}

function setCompact(value) {
  rememberPrefs({ compactSidebar: value });
  applyAppearance();
  if (active === 'settings') renderSettings();
}

function modeChrome() {
  const labels = { opening: t('masthead.openingWorkspace'), live: t('masthead.localSession'), static: t('masthead.staticDemo'), unavailable: t('masthead.disconnected') };
  $('mode-label').textContent = labels[mode];
  $('mode-signal').parentElement.title = labels[mode];
  $('mode-signal').dataset.mode = mode;
  $('release').textContent = 'v' + (state.version || '0.4.4');
  $('rail-format').textContent = state.storeFormat ? 'Store ' + state.storeFormat : 'Studio';
  $('privacy-banner').hidden = !state.offTheRecord;
}

function drawer(open, restore = false) {
  const mobile = window.innerWidth <= 899;
  const isOpen = Boolean(open && mobile);
  $('rail').dataset.open = String(isOpen);
  $('drawer-shade').hidden = !isOpen;
  const mainEl = document.querySelector('main');
  if (mainEl) mainEl.inert = isOpen;
  $('menu-button').setAttribute('aria-expanded', String(isOpen));
  $('menu-button').setAttribute('aria-label', isOpen ? t('masthead.closeNav') : t('masthead.openNav'));
  if (isOpen) $('navigation').querySelector('[aria-current="page"]')?.focus();
  if (restore) $('menu-button').focus();
}

function buildNav() {
  $('navigation').replaceChildren(...workbenches.map(([id, symbol]) => el('button', {
    title: t('nav.' + id), 'aria-label': t('nav.' + id), className: 'nav-button', type: 'button', 'data-bench': id, onclick: () => navigate(id, true),
  }, [icon(symbol, 16), el('span', { className: 'nav-label', text: t('nav.' + id) })])));
}

function navigate(id, focus = false) {
  if (!workbenches.some(([bench]) => bench === id)) return;
  if (active === 'vaults' && id !== active) {
    clearTimeout(leaseClock);
    lockJournal(false);
  }
  if (id !== 'constellation') toggleGraphSettings(false);
  active = id;
  const hasPendingLaunchCode = new URLSearchParams(location.hash.slice(1)).has('code');
  if (location.protocol.startsWith('http') && !hasPendingLaunchCode && location.hash !== '#' + id) {
    history.replaceState(null, '', location.pathname + location.search + '#' + id);
  }
  for (const [key] of workbenches) {
    $(key).hidden = key !== id;
    const nav = $('navigation').querySelector('[data-bench="' + key + '"]');
    if (key === id) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
  }
  drawer(false);
  renderActive();
  if (focus) {
    $(id + '-title')?.setAttribute('tabindex', '-1');
    $(id + '-title')?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

function renderActive() {
  if (active === 'constellation') {
    renderAtlas();
    requestGraph();
  } else if (active === 'slips') renderSlips();
  else if (active === 'identity') renderIdentity();
  else if (active === 'vaults') renderVaults();
  else if (active === 'sessions') renderSessions();
  else if (active === 'hygiene') { renderHygiene(); void discoverSources(); }
  else if (active === 'settings') renderSettings();
}

function toggleTheme() {
  rememberPrefs({ theme: document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark' });
  applyAppearance();
  if (active === 'settings') renderSettings();
}
