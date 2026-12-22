'use strict';

// What agents receive for a question.

const packParts = [
  ['pack.legendSharedProfile', 'meter-profile', 'sharedProfile'],
  ['pack.legendPreferences', 'meter-preferences', 'preferences'],
  ['pack.legendGotchas', 'meter-gotchas', 'gotchas'],
  ['pack.legendDecisions', 'meter-decisions', 'decisionsAndPatterns'],
];

function renderBudget() {
  $('pack-budget-value').value = fmt.format(Number($('pack-budget').value));
}

function sectionWeight(section) {
  if (section == null) return 0;
  if (typeof section === 'string') return tokenEstimate(section);
  if (Array.isArray(section)) return section.reduce((sum, item) => sum + sectionWeight(item), 0);
  return Number(section.estimatedTokens ?? section.tokens) || tokenEstimate(section.markdown ||
    [section.title, section.text, section.fix, section.rationale].filter(Boolean).join(' ') || JSON.stringify(section));
}

function renderPack() {
  const limit = Number(pack?.budgetTokens) || Number($('pack-budget').value);
  const used = Number(pack?.estimatedTokens) || 0;
  const markdown = pack?.markdown || '';
  const weights = packParts.map(([, , key]) => sectionWeight(key === 'sharedProfile' ? pack?.sharedProfile : pack?.sections?.[key]));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const segments = packParts.map(([, type], index) => [total ? weights[index] / total * used / limit : 0, type]);
  $('pack-result').replaceChildren(
    el('div', { className: 'pack-totals' }, [el('strong', { text: fmt.format(used) + ' / ' + fmt.format(limit) }), mono(t('pack.tokensUnit'))]),
    meter(segments, used + ' of ' + limit + ' tokens'),
    el('ul', { className: 'pack-key' }, packParts.map(([label, type]) => el('li', {}, [
      el('i', { className: 'swatch ' + type, 'aria-hidden': 'true' }), t(label),
    ]))),
    ...(markdown ? [preview(markdown, localText("Exact context-pack Markdown", "Bağlam paketinin Markdown içeriği")), action(t('pack.copyMarkdown'), () => copy(markdown), { icon: 'copy' })] : []),
  );
  updatePackedNodes();
  requestGraph();
}

function packedKeys() {
  const direct = all(pack?.packedIds);
  const items = Object.values(pack?.sections || {}).flatMap((section) => all(section));
  return new Set([...direct, ...items].map((item) => {
    if (item && typeof item === 'object') {
      const slip = item.slip || item;
      const id = slip.id ?? slip.slipId;
      return id == null ? null : slip.vault ? keyOf({ ...slip, id }) :
        all(pack?.vaultsQueried).length === 1 ? pack.vaultsQueried[0] + ':' + id : String(id);
    }
    const id = String(item);
    return !id.includes(':') && all(pack?.vaultsQueried).length === 1 ? pack.vaultsQueried[0] + ':' + id : id;
  }).filter(Boolean));
}
