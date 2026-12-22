'use strict';

// Bringing memory in from other tools and taking it out again.

let discoveryPending = false;
let discoveryError = '';

async function discoverSources(force = false) {
  if (mode !== 'live' || discoveryPending || (!force && (state.discoveredSources || discoveryError))) return;
  discoveryPending = true;
  discoveryError = '';
  try { state.discoveredSources = (await api('/interop/discover')).sources; }
  catch (error) { discoveryError = error.message; }
  finally {
    discoveryPending = false;
    if (active === 'transfer') renderTransfer();
  }
}

/** One sentence from an import, harvest or export report. */
function reportSentence(report) {
  const number = (...keys) => fmt.format(keys.map((key) => report[key]).find((value) => typeof value === 'number') ?? 0);
  if (report.exportedCount != null) return t(report.dryRun ? 'transfer.wouldExport' : 'transfer.exported', { count: number('exportedCount'), path: report.targetPath || '' });
  return t(report.dryRun ? 'transfer.wouldImport' : 'transfer.imported', {
    count: number('imported', 'insertedCount'), same: number('deduplicated', 'deduplicatedCount'),
  });
}

/** Which vaults the cards go to, unless all of them go to the usual one. */
function reportVaults(report) {
  const counts = new Map();
  for (const { vault } of all(report.preview)) if (vault) counts.set(vault, (counts.get(vault) || 0) + 1);
  return counts.size && [...counts.keys()].some((name) => name !== 'engineering')
    ? t('transfer.vaults', { vaults: [...counts].map(([name, count]) => vaultLabel(name) + ' (' + fmt.format(count) + ')').join(', ') }) : '';
}

const reportBox = (report) => report.error ? text(report.error, 'form-error') : el('div', { className: 'notice', role: 'status' }, [
  text(reportSentence(report)), reportVaults(report) && text(reportVaults(report)), ...all(report.warnings).slice(0, 5).map((warning) => text(warning, 'muted')),
  foldout(t('transfer.details'), [preview(JSON.stringify(report, null, 2), t('transfer.details'))]),
]);

/** An import saves everything or nothing. After an error the owner should know that nothing is half done. */
async function importFile(payload) {
  try {
    return await api('/interop/import', 'POST', payload);
  } catch (error) {
    throw payload.dryRun ? error : new Error(t('transfer.nothingSaved', { reason: error.message }));
  }
}

async function migrateSource(source, dryRun) {
  requireWrite();
  if (mode === 'live') {
    try {
      // Without a vault, each card goes to the one that the file names for it.
      const report = source.format === 'harvest' ? await api('/harvest', 'POST', { since: '30d', dryRun })
        : await importFile({ sourcePath: source.path, format: source.format, dryRun });
      sourceReport = { ...report, dryRun, sourceId: source.id };
    } catch (error) {
      // The message can name the entry that has to be fixed, so it stays on the page.
      sourceReport = { error: error.message, sourceId: source.id };
      if (active === 'transfer') renderTransfer();
      return;
    }
  } else {
    const existing = staticSlips().some((slip) => slip.origin?.externalRef === source.id);
    if (!dryRun && !existing) newStaticSlip({ vault: 'engineering', kind: 'fact', domain: 'interop', actor: 'human',
      title: source.label, text: 'Demo import from ' + source.path, tags: [source.format] },
      { sourceActor: 'import', sourceHarness: source.tool, externalRef: source.id });
    sourceReport = { sourceId: source.id, dryRun, imported: existing ? 0 : 1, deduplicated: existing ? 1 : 0 };
  }
  if (!dryRun) await refreshMemory();
  if (active === 'transfer') renderTransfer();
}

/** Names of the usual places. Folders and projects keep the name they have on the computer. */
function sourceName({ id, tool, label }) {
  const place = /^(?:claude|codex|opencode|antigravity|cursor)-(global|workspace)$/.exec(id)?.[1];
  if (place) return t(place === 'global' ? 'source.rules' : 'source.workspace', { tool: toolName(tool) });
  return id === 'harvest-sessions' ? t('source.sessions') : label;
}

function sourceRow(source) {
  const name = sourceName(source);
  return el('article', { className: 'review-row' }, [
    el('div', {}, [el('h3', { text: name }), source.format !== 'harvest' && text(source.path, 'muted')]),
    source.format === 'legacy-db' ? el('pre', { className: 'command', text: 'slipdex migrate-v1 --source ' + source.path }) : el('div', { className: 'actions' }, [
      action(t('transfer.preview'), () => migrateSource(source, true), { ariaLabel: t('transfer.preview') + ': ' + name }),
      action(t('transfer.import'), () => migrateSource(source, false), { ariaLabel: t('transfer.import') + ': ' + name }),
    ]),
    sourceReport?.sourceId === source.id && reportBox(sourceReport),
  ]);
}

function renderTransfer() {
  const sources = all(state.discoveredSources);
  const searching = mode === 'live' && !state.discoveredSources && !discoveryError;
  const direction = bridgeReport?.direction || 'export';
  const vaultChoice = el('div');
  // Only an import can leave the vault to the file.
  const showVaults = (name, chosen) => vaultChoice.replaceChildren(field(t('card.vault'), select('vault',
    [...(name === 'import' ? [['', t('transfer.ownVault')]] : []), ...vaultNames().map((vault) => [vault, vaultLabel(vault)])], chosen)));
  showVaults(direction, bridgeReport?.vault ?? (direction === 'import' ? '' : 'engineering'));
  $('transfer').replaceChildren(
    heading('transfer', t('nav.transfer'), t('transfer.subtitle')),
    el('div', { className: 'split' }, [
      panel(t('transfer.found'), [
        text(t('transfer.foundHelp'), 'muted'),
        discoveryError && text(discoveryError, 'form-error'),
        ...(sources.length ? firstFew(sources.map(sourceRow), 6) : [empty(t(searching ? 'transfer.searching' : 'transfer.noneFound'))]),
        mode === 'live' && action(t('transfer.searchAgain'), () => discoverSources(true), { className: 'quiet' }),
      ]),
      panel(t('transfer.files'), [
        form([
          field(t('transfer.direction'), select('direction', [['export', t('transfer.out')], ['import', t('transfer.in')]], direction, {
            onchange: (event) => showVaults(event.target.value, event.target.value === 'import' ? '' : 'engineering') })),
          field(t('transfer.format'), select('format', adapters.map((name) => [name, t('format.' + name)]), bridgeReport?.format || 'obsidian')),
          vaultChoice,
          field(t('transfer.path'), input('targetPath', bridgeReport?.path || '~/slipdex-export', { required: true, maxlength: 260, spellcheck: 'false' })),
          el('div', { className: 'span-all' }, check('dryRun', t('transfer.dryRun'), true)),
          el('div', { className: 'span-all' }, check('includeSharedProfile', t('transfer.withProfile'), false)),
        ], async (data) => {
          const [name, format, vault] = ['direction', 'format', 'vault'].map((key) => data.get(key));
          const path = clean(data.get('targetPath'));
          const dryRun = data.has('dryRun');
          if (!dryRun) requireWrite();
          const chosen = all(state.vaults).find((entry) => entry.name === vault);
          const isPrivate = chosen && !(chosen.mode === 'read-write' && chosen.encryptionTier === 'open');
          if (name === 'export' && isPrivate && format !== 'native-jsonl') throw new Error(t('transfer.privateVault', { vault: vaultLabel(vault) }));
          const result = mode !== 'live' ? { dryRun: true, demo: true,
            ...(name === 'export' ? { exportedCount: staticSlips().filter((slip) => vaultOf(slip) === vault && statusOf(slip) === 'active').length, targetPath: path } : { imported: 0 }) }
            : name === 'export' ? await api('/interop/export', 'POST', { targetPath: path, format, vault, includeSharedProfile: data.has('includeSharedProfile'), dryRun })
              : await importFile({ sourcePath: path, format, ...(vault ? { vault } : {}), dryRun });
          bridgeReport = { ...result, direction: name, format, vault, path };
          if (name === 'import' && !dryRun && mode === 'live') await refreshMemory();
          renderTransfer();
        }, t('transfer.run')),
        bridgeReport && reportBox(bridgeReport),
        mode === 'static' && text(t('transfer.demoOnly'), 'muted'),
      ]),
    ]),
  );
}
