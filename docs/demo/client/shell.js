'use strict';

// Frame around the views: language, theme, navigation and the phone menu.

const darkSystem = matchMedia('(prefers-color-scheme: dark)');
/** `system` until the owner picks a theme. */
const themeChoice = () => ['light', 'dark'].includes(preferences.theme) ? preferences.theme : 'system';

function renderLanguageSwitcher() {
  $('lang-switcher').replaceChildren(...window.__SLIPDEX_I18N__.supported.map((code) => el('button', {
    type: 'button', lang: code, text: code.toUpperCase(), 'data-language': code, 'aria-pressed': String(code === uiLang),
    'aria-label': { en: 'EN English', tr: 'TR Türkçe' }[code],
    onclick: () => {
      if (code === uiLang) return;
      setLanguage(code);
      $('lang-switcher').querySelector('[data-language="' + code + '"]')?.focus();
    },
  })));
}

function applyAppearance() {
  const root = document.documentElement;
  root.lang = uiLang;
  fmt = new Intl.NumberFormat(uiLang);
  const choice = themeChoice();
  root.dataset.theme = choice === 'system' ? (darkSystem.matches ? 'dark' : 'light') : choice;
  root.dataset.reducedMotion = String(reducedMotion());
  const collapsed = Boolean(preferences.compactSidebar);
  document.querySelector('.studio').dataset.collapsed = $('rail').dataset.collapsed = String(collapsed);
  const label = t(collapsed ? 'shell.expand' : 'shell.collapse');
  $('rail-toggle').title = label + ' [';
  $('rail-toggle').setAttribute('aria-label', label);
  $('rail-toggle').setAttribute('aria-expanded', String(!collapsed));
  renderLanguageSwitcher();
  const dark = root.dataset.theme === 'dark';
  const themeLabel = t(dark ? 'shell.switchLight' : 'shell.switchDark');
  $('theme-button').title = themeLabel;
  $('theme-button').setAttribute('aria-label', themeLabel);
  $('theme-button').replaceChildren(icon(dark ? 'sun' : 'moon', 18));
  graphColors = null;
  requestGraph();
}

function translateShell() {
  for (const item of document.querySelectorAll('[data-i18n]')) item.textContent = t(item.dataset.i18n);
  for (const item of document.querySelectorAll('[data-i18n-aria]')) item.setAttribute('aria-label', t(item.dataset.i18nAria));
  for (const item of document.querySelectorAll('[data-i18n-placeholder]')) item.placeholder = t(item.dataset.i18nPlaceholder);
  applyAppearance();
  buildNav();
  modeChrome();
  $('toast').hidden = true;
  renderGraphSettings();
  renderReadout();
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
  const label = t({ opening: 'shell.opening', live: state.demo ? 'shell.liveDemo' : 'shell.live', static: 'shell.staticDemo', unavailable: 'shell.disconnected' }[mode]);
  $('mode-label').textContent = label;
  $('connection').title = label;
  $('mode-signal').dataset.mode = mode;
  $('release').textContent = state.version || '';
  $('privacy-banner').hidden = !state.offTheRecord;
}

function drawer(open, restore = false) {
  const isOpen = Boolean(open && window.innerWidth < 900);
  $('rail').dataset.open = String(isOpen);
  $('drawer-shade').hidden = !isOpen;
  $('main').inert = isOpen;
  $('menu-button').setAttribute('aria-expanded', String(isOpen));
  $('menu-button').setAttribute('aria-label', t(isOpen ? 'shell.closeMenu' : 'shell.openMenu'));
  if (isOpen) $('navigation').querySelector('[aria-current="page"]')?.focus();
  if (restore) $('menu-button').focus();
}

function buildNav() {
  const entry = ([id, symbol]) => {
    const waiting = id === 'review' ? decisionCount() : 0;
    return el('button', {
      type: 'button', className: 'nav-button', 'data-bench': id, title: t('nav.' + id), onclick: () => navigate(id, true),
      'aria-current': id === active ? 'page' : undefined,
    }, [icon(symbol, 18), el('span', { className: 'nav-label', text: t('nav.' + id) }), 
      waiting > 0 && el('span', { className: 'nav-count', title: t('nav.waiting', { count: fmt.format(waiting) }), text: fmt.format(waiting) })]);
  };
  const more = Boolean(preferences.moreOpen) || moreViews.some(([id]) => id === active);
  $('navigation').replaceChildren(
    ...everydayViews.map(entry),
    el('button', {
      type: 'button', className: 'nav-button nav-more', id: 'nav-more', title: t('nav.more'), 'aria-expanded': String(more), 'aria-controls': 'nav-rest',
      onclick: () => {
        rememberPrefs({ moreOpen: !more });
        buildNav();
        $('nav-more').focus();
      }, disabled: moreViews.some(([id]) => id === active),
    }, [icon('more', 18), el('span', { className: 'nav-label', text: t('nav.more') })]),
    el('div', { id: 'nav-rest', className: 'nav-rest', hidden: !more }, moreViews.map(entry)),
  );
}

/** The view named in the address, also when the address uses a former name. */
function viewFromHash() {
  const name = location.hash.replace(/^#/, '').split('&')[0];
  const id = formerViews[name] || name;
  return views.includes(id) ? id : null;
}

function navigate(id, focus = false) {
  if (!views.includes(id)) return;
  if (active === 'vaults' && id !== active) {
    clearTimeout(leaseClock);
    lockJournal(false);
  }
  if (id !== 'map') toggleGraphSettings(false);
  active = id;
  const hasPendingLaunchCode = new URLSearchParams(location.hash.slice(1)).has('code');
  if (location.protocol.startsWith('http') && !hasPendingLaunchCode && location.hash !== '#' + id) {
    history.replaceState(null, '', location.pathname + location.search + '#' + id);
  }
  for (const key of views) $(key).hidden = key !== id;
  document.title = t('nav.' + id) + ' - Slipdex';
  buildNav();
  drawer(false);
  renderActive();
  if (focus) {
    $(id + '-title')?.setAttribute('tabindex', '-1');
    $(id + '-title')?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

function renderActive() {
  if (active === 'cards') renderCards();
  else if (active === 'review') renderReview();
  else if (active === 'agents') renderAgents();
  else if (active === 'map') {
    renderAtlas();
    requestGraph();
  } else if (active === 'identity') renderIdentity();
  else if (active === 'vaults') renderVaults();
  else if (active === 'sessions') renderSessions();
  else if (active === 'transfer') {
    renderTransfer();
    void discoverSources();
  } else if (active === 'settings') renderSettings();
}

function setTheme(theme) {
  rememberPrefs({ theme });
  applyAppearance();
  if (active === 'settings') renderSettings();
}

const toggleTheme = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
