'use strict';

// Finding and importing memory from other tools.

let discoveryPending = false;
let discoveryError = '';
async function discoverSources(force = false) {
  if (mode !== 'live' || discoveryPending || (!force && (state.discoveredSources || discoveryError))) return;
  discoveryPending = true;
  discoveryError = '';
  try { state.discoveredSources = (await api('/interop/discover')).sources; }
  catch (error) { discoveryError = error.message; }
  finally { discoveryPending = false; if (active === 'hygiene') renderHygiene(); }
}

async function migrateSource(source, dryRun) {
  requireWrite();
  const harvest = source.format === 'harvest';
  const payload = harvest ? { since: '30d', dryRun } : { sourcePath: source.path, format: source.format, vault: source.recommendedVault || 'engineering', dryRun };
  if (mode === 'live') sourceReport = await api(harvest ? '/harvest' : '/interop/import', 'POST', payload);
  else {
    const vault = source.recommendedVault || 'engineering';
    const existing = staticSlips().some(s => s.origin?.externalRef === source.id);
    if (!dryRun && !existing) newStaticSlip({ vault, kind: 'fact', domain: 'interop', actor: 'human',
      title: source.label, text: 'Demo import from ' + source.path, tags: [source.format] },
      { sourceActor: 'import', sourceHarness: source.tool, externalRef: source.id });
    sourceReport = { mode: 'static-demo', source: source.label, dryRun, eligible: existing ? 0 : 1, imported: !dryRun && !existing ? 1 : 0 };
  }
  if (!dryRun) await refreshMemory();
  renderHygiene();
  notify(dryRun ? localText('Import preview ready.', 'Aktarım önizlemesi hazır.') : localText('Import complete.', 'Aktarım tamamlandı.'));
}

function migrationPanel() {
  const items = all(state.discoveredSources);
  return panel(t('hygiene.migrateTitle'), [
    mode === 'live' && action(t('hygiene.scanLocalTools'), () => discoverSources(true)),
    discoveryError && text(discoveryError, 'form-error'),
    sourceReport && preview(JSON.stringify(sourceReport, null, 2), t('hygiene.migrateTitle')),
    ...(items.length ? items.map(source => el('article', { className: 'source-card' }, [
      el('strong', { text: source.label }), mono(source.path), source.detail && text(source.detail, 'technical'),
      source.format === 'legacy-db' ? mono('slipdex migrate-v1 --source <path>') : el('div', { className: 'actions' }, [
        action(t('hygiene.preview'), () => migrateSource(source, true)),
        action(source.format === 'harvest' ? t('hygiene.harvest30d') : localText('1-Click Import', 'Tek tıkla içe aktar'), () => migrateSource(source, false)),
      ]),
    ])) : [empty(mode === 'live' && !state.discoveredSources && !discoveryError ? t('masthead.openingWorkspace') : t('hygiene.noExternalFiles'))]),
  ], 'fork');
}
