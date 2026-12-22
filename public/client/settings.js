'use strict';

// Settings and cleanup.

const installPrompt = 'Install https://github.com/phosphorhouse/slipdex globally with npm install -g git+https://github.com/phosphorhouse/slipdex.git and run slipdex init';
const openVaults = () => all(state.vaults).filter(v => !['personal-profile', 'sealed-journal'].includes(v.name) &&
  v.mode === 'read-write' && v.encryptionTier === 'open' && !v.locked).map(v => v.name);

async function runCleanup(options) {
  requireWrite();
  cleanReport = mode === 'live' ? await api('/maintenance/clean', 'POST', options) : simulateCleanup(options);
  if (!options.dryRun) {
    selectedSlip = slipDetails = pack = null;
    slipTagList = null;
    slipDetailVersion++;
    if (mode === 'live') {
      await hydrate();
      state.graph = normalizeGraph(state.graph);
      await loadIndex();
    } else slipItems = listStaticSlips();
    renderPack();
    rebuildGraph();
  }
  renderSettings();
  notify(options.dryRun ? localText('Cleanup preview ready.', 'Temizlik önizlemesi hazır.') : localText('Cleanup complete.', 'Temizlik tamamlandı.'));
}

function renderSettings() {
  const languages = [['en', 'English'], ['tr', 'Türkçe']];
  const choose = (label, key, options, value, change) => field(t(label), select(key, options, value, {
    onchange: e => change(e.target.value),
  }));
  const toggle = (key, label, value, change) => check(key, t(label), value, { switch: true, change: e => change(e.target.checked) });
  const vaults = openVaults();
  const vault = select('cleanVault', vaults, vaults[0], { disabled: !vaults.length });
  const scope = select('cleanScope', [['cache', localText('Cache', 'Önbellek')], ['stale', localText('Stale entries', 'Eski kayıtlar')]], 'cache');
  const writable = mode === 'live' || mode === 'static';
  const confirmation = input('confirmReset', '', { autocomplete: 'off', spellcheck: 'false' });
  const backup = check('createBackup', t('clean.backupBeforeReset'), true);
  const reset = action(t('clean.fullResetAction'), async () => {
    if (confirmation.value !== 'RESET') return;
    await runCleanup({ scope: 'all', createBackup: backup.querySelector('input').checked, confirmReset: true });
  }, { className: 'danger-button', disabled: true });
  confirmation.addEventListener('input', () => { reset.disabled = !writable || confirmation.value !== 'RESET'; });
  const danger = panel(t('clean.fullResetTitle'), [
    text(localText('Clears all open vaults. Your identity card and sealed journal are preserved.', 'Tüm açık kasaları temizler. Kimlik kartınız ve mühürlü günlüğünüz korunur.')),
    backup, field(t('clean.typeResetConfirm'), confirmation), reset,
  ], 'lock');
  danger.classList.add('danger-zone');
  $('settings').replaceChildren(heading('settings', t('settings.eyebrow'), t('settings.title'), t('settings.subtitle')),
    el('div', { className: 'split settings-layout' }, [
      el('div', { className: 'stack' }, [
        panel(t('settings.languageAppearance'), [
          choose('settings.interfaceLanguage', 'uiLanguage', languages, uiLang, setLanguage),
          choose('settings.theme', 'theme', [['light', t('settings.themeLight')], ['dark', t('settings.themeDark')]], document.documentElement.dataset.theme, toggleTheme),
          toggle('compactSidebar', 'settings.compactSidebar', preferences.compactSidebar, setCompact),
          toggle('reducedMotion', 'settings.reducedMotion', motionReduced(), value => {
            rememberPrefs({ reducedMotion: value }); applyAppearance();
          }),
        ], 'settings'),
        panel(t('settings.agentMemory'), [
          choose('settings.memoryStorageLanguage', 'memoryLanguage', [...languages, ['native', localText('Native language', 'Özgün dil')]], preferences.memoryLanguage, value => rememberPrefs({ memoryLanguage: value }, true)),
          toggle('packAutoSync', 'settings.autoSyncPacks', preferences.packAutoSync !== false, value => rememberPrefs({ packAutoSync: value }, true)),
        ], 'slips'),
        panel(t('settings.shareFriend'), [preview(installPrompt, t('settings.shareFriend')), action(t('settings.copyInstallPrompt'), () => copy(installPrompt), { icon: 'copy' })], 'fork'),
      ]),
      el('div', { className: 'stack' }, [
        panel(t('clean.cacheTitle'), [text(localText('Preview expired cache entries or archive unpinned slips unused for 90 days.', 'Süresi dolan önbelleği önizleyin veya 90 gündür kullanılmayan sabitlenmemiş kayıtları arşivleyin.')),
          field(t('vaults.scope'), scope), el('div', { className: 'actions' }, [
            action(t('clean.previewClean'), () => runCleanup({ scope: scope.value, dryRun: true }), { disabled: !writable }),
            action(t('clean.runClean'), () => runCleanup({ scope: scope.value, dryRun: false }), { disabled: !writable }),
          ])], 'health'),
        panel(t('clean.singleVaultTitle'), [field(t('slips.filterVault'), vault),
          button(t('clean.runClean'), () => {
            const name = vault.value;
            modal(t('clean.singleVaultTitle'), el('div', { className: 'stack' }, [
              text(localText('Archive all active slips in ', 'Tüm etkin kayıtların arşivleneceği kasa: ') + name + '?'),
              el('div', { className: 'actions' }, [button(t('slips.cancel'), closeModal), action(t('clean.runClean'), async () => {
                await runCleanup({ scope: 'vault', vault: name }); closeModal();
              }, { className: 'danger-button' })]),
            ]));
          }, { disabled: !writable || !vaults.length })], 'lock'),
        danger,
        cleanReport && panel(localText('Cleanup report', 'Temizlik raporu'), [
          text(localText(cleanReport.dryRun ? 'Affected slips in preview' : 'Slips affected', 'Etkilenen kayıt sayısı') +
            ': ' + fmt.format(cleanReport.affectedSlips ?? cleanReport.archivedCount ?? 0)),
          cleanReport.backupDir && mono(cleanReport.backupDir),
          el('details', {}, [el('summary', { text: localText('Report details', 'Rapor ayrıntıları') }),
            preview(JSON.stringify(cleanReport, null, 2), t('clean.cacheTitle'))]),
        ]),
      ]),
    ]));
}
