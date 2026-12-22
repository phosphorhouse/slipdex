'use strict';

// Settings and cleanup.

const installPrompt = 'Install https://github.com/phosphorhouse/slipdex globally with npm install -g git+https://github.com/phosphorhouse/slipdex.git and run slipdex init';
const openVaults = () => all(state.vaults).filter((vault) => !['personal-profile', 'sealed-journal'].includes(vault.name) &&
  vault.mode === 'read-write' && vault.encryptionTier === 'open' && !vault.locked).map((vault) => vault.name);

async function runCleanup(options) {
  requireWrite();
  cleanReport = mode === 'live' ? await api('/maintenance/clean', 'POST', options) : simulateCleanup(options);
  if (!options.dryRun) {
    selectedCard = cardDetails = null;
    cardDetailVersion++;
    if (mode === 'live') state.leases = all((await api('/leases')).leases);
    await refreshMemory();
  }
  renderSettings();
  $('clean-report')?.focus();
}

function cleanupPanel() {
  const writable = mode === 'live' || mode === 'static';
  const vaults = openVaults();
  const vault = select('cleanVault', vaults.map((name) => [name, vaultLabel(name)]), vaults[0], { disabled: !vaults.length });
  const scope = select('cleanScope', [['cache', t('clean.cache')], ['stale', t('clean.stale')]], 'cache');
  const confirmation = input('confirmReset', '', { autocomplete: 'off', spellcheck: 'false' });
  const backup = check('createBackup', t('clean.backup'), true);
  const reset = action(t('clean.reset'), async () => {
    if (confirmation.value === 'RESET') await runCleanup({ scope: 'all', createBackup: backup.querySelector('input').checked, confirmReset: true });
  }, { className: 'danger', disabled: true });
  confirmation.addEventListener('input', () => { reset.disabled = !writable || confirmation.value !== 'RESET'; });
  const count = cleanReport?.affectedSlips ?? cleanReport?.archivedCount ?? 0;
  return panel(t('clean.title'), [
    cleanReport && el('div', { className: 'notice', id: 'clean-report', role: 'status', tabindex: '-1' }, [
      text(t(cleanReport.dryRun ? 'clean.wouldChange' : 'clean.changed', { count: fmt.format(count) })),
      cleanReport.backupDir && text(t('clean.backupAt', { path: cleanReport.backupDir }), 'muted'),
      foldout(t('transfer.details'), [preview(JSON.stringify(cleanReport, null, 2), t('transfer.details'))]),
    ]),
    foldout(t('clean.tidy'), [
      text(t('clean.tidyHelp'), 'muted'), field(t('clean.what'), scope),
      el('div', { className: 'actions' }, [
        action(t('clean.preview'), () => runCleanup({ scope: scope.value, dryRun: true }), { disabled: !writable }),
        action(t('clean.run'), () => runCleanup({ scope: scope.value, dryRun: false }), { disabled: !writable }),
      ]),
    ], { open: true }),
    foldout(t('clean.oneVault'), [
      text(t('clean.oneVaultHelp'), 'muted'), field(t('card.vault'), vault),
      button(t('clean.archiveAll'), () => {
        const name = vault.value;
        modal(t('clean.oneVault'), el('div', { className: 'stack' }, [
          text(t('clean.archiveAllAsk', { vault: vaultLabel(name) })),
          el('div', { className: 'actions' }, [action(t('clean.archiveAll'), async () => {
            await runCleanup({ scope: 'vault', vault: name });
            closeModal();
          }, { className: 'danger' }), button(t('form.cancel'), closeModal)]),
        ]));
      }, { disabled: !writable || !vaults.length }),
    ]),
    foldout(t('clean.everything'), [text(t('clean.everythingHelp'), 'muted'), backup, field(t('clean.typeReset'), confirmation), reset]),
  ]);
}

function renderSettings() {
  const languages = [['en', 'English'], ['tr', 'Türkçe']];
  const choose = (label, key, options, value, change) => field(t(label), select(key, options, value, { onchange: (event) => change(event.target.value) }));
  const toggle = (key, label, value, change) => check(key, t(label), value, { switch: true, change: (event) => change(event.target.checked) });
  $('settings').replaceChildren(
    heading('settings', t('nav.settings'), t('settings.subtitle')),
    el('div', { className: 'split' }, [
      el('div', { className: 'panels' }, [
        panel(t('settings.look'), [
          choose('settings.interfaceLanguage', 'uiLanguage', languages, uiLang, setLanguage),
          choose('settings.theme', 'theme', ['system', 'light', 'dark'].map((name) => [name, t('settings.theme.' + name)]), themeChoice(), setTheme),
          toggle('compactSidebar', 'settings.compactSidebar', preferences.compactSidebar, setCompact),
          toggle('reducedMotion', 'settings.reducedMotion', reducedMotion(), (value) => {
            rememberPrefs({ reducedMotion: value });
            applyAppearance();
          }),
        ]),
        panel(t('settings.memory'), [
          choose('settings.memoryLanguage', 'memoryLanguage', [...languages, ['native', t('settings.nativeLanguage')]], preferences.memoryLanguage,
            (value) => rememberPrefs({ memoryLanguage: value }, true)),
          text(t('settings.memoryLanguageHelp'), 'muted'),
          toggle('packAutoSync', 'settings.packs', preferences.packAutoSync !== false, (value) => rememberPrefs({ packAutoSync: value }, true)),
          text(t('settings.packsHelp'), 'muted'),
        ]),
        panel(t('settings.share'), [
          text(t('settings.shareHelp'), 'muted'), preview(installPrompt, t('settings.share')),
          action(t('agents.copy'), () => copy(installPrompt), { icon: 'copy' }),
        ]),
      ]),
      cleanupPanel(),
    ]),
  );
}
