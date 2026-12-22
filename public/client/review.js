'use strict';

// Findings and conflicts that need a decision.

function auditFindings(audit) {
  if (Array.isArray(audit.findings)) return audit.findings;
  return [...all(audit.errors), ...all(audit.warnings)].map(f => typeof f === 'string' ? { message: f } : f);
}

function fixPayload(finding) {
  const ref = parseFindingSource(finding.source);
  if (finding.ruleId === 'BRAIN-008' && finding.source?.endsWith(':current_fts')) return { action: 'rebuild-fts', vault: finding.source.slice(0, -':current_fts'.length) };
  if (!ref) return null;
  const base = { vault: ref.vault, slipId: ref.id };
  if (finding.ruleId === 'BRAIN-006') return { ...base, action: 'prune-broken-files' };
  if (finding.ruleId === 'BRAIN-002') return { ...base, action: 'archive-low-signal' };
  if (finding.ruleId === 'BRAIN-005') {
    const related = parseFindingSource(/with ([^ ]+#\d+)/.exec(finding.message)?.[1]);
    if (related?.vault === ref.vault) return { ...base, action: 'supersede-duplicate', duplicateId: related.id };
  }
  return null;
}

async function fixIssues(finding) {
  requireWrite();
  const payload = finding ? fixPayload(finding) : { action: 'fix-all-safe' };
  if (!payload) return;
  if (mode === 'live') doctorReport = await api('/hygiene/fix', 'POST', payload);
  else {
    const audit = state.hygiene.audit;
    const previous = auditFindings(audit);
    const fixed = previous.filter(f => finding ? f === finding : ['BRAIN-008','BRAIN-006','BRAIN-002'].includes(f.ruleId));
    for (const item of fixed) {
      const fix = fixPayload(item);
      if (!fix?.slipId) continue;
      const ref = { id: fix.duplicateId || fix.slipId, vault: fix.vault };
      const slip = staticDetail(ref).slip;
      if (fix.action === 'supersede-duplicate') {
        staticChange(slip, 'edit', { state: 'superseded', supersededBy: fix.slipId, ifRev: revOf(slip) });
        if (!graphData().edges.some(e => e.vault === ref.vault && Number(e.fromId) === fix.slipId &&
            Number(e.toId) === ref.id && e.edgeKind === 'supersedes')) {
          await saveEdge({ vault: ref.vault, fromId: fix.slipId, toId: ref.id, edgeKind: 'supersedes' });
        }
      } else if (fix.action === 'archive-low-signal') {
        staticChange(slip, 'archive', { ifRev: revOf(slip) });
        state.graph.nodes = state.graph.nodes.filter(n => keyOf(n) !== keyOf(slip));
      } else if (fix.action === 'prune-broken-files') {
        staticChange(slip, 'edit', { files: all(slip.files).filter(path => path !== item.snippet), ifRev: revOf(slip) });
      }
    }
    audit.findings = previous.filter(f => !fixed.includes(f));
    audit.errors = audit.findings.filter(f => f.severity === 'error').length;
    audit.warnings = audit.findings.filter(f => f.severity === 'warning').length;
    delete audit.score;
    delete audit.summary;
    doctorReport = { mode: 'static-demo', action: payload.action, fixedCount: fixed.length };
  }
  await refreshMemory();
  renderHygiene();
}

function findingPrompt(items) {
  if (!items.length) return localText('No findings require review.', 'İncelenecek bulgu yok.');
  return [localText('Inspect the current slip and its revision before proposing a correction for each finding.', 'Her bulgu için düzeltme önermeden önce güncel kaydı ve sürümünü inceleyin.'),
    ...items.map(f => [f.ruleId, f.source, f.message, f.fix || f.suggestion].filter(Boolean).join(' / '))].join('\n');
}

function auditScoreOf(audit) {
  if (!audit) return 100;
  if (typeof audit.score === 'number') return clamp(Math.round(audit.score), 0, 100);
  const errs = auditFindings(audit).filter(f => f.severity === 'error').length;
  const warns = auditFindings(audit).filter(f => f.severity === 'warning').length;
  return clamp(100 - errs * 20 - warns * 5, 0, 100);
}

function parseFindingSource(source) {
  const raw = String(source || '').trim();
  const match = raw.match(/^([a-z0-9._:-]+)#(\d+)$/i);
  if (!match) return null;
  return { vault: match[1], id: Number(match[2]) };
}

function renderHygiene() {
  const hygiene = state.hygiene || {};
  const audit = hygiene.audit || {};
  const stale = hygiene.stale || {};
  const doctor = hygiene.doctor || state.doctor || {};
  const score = auditScoreOf(audit);
  const scoreTone = score >= 85 ? 'score-good' : score >= 60 ? 'score-warn' : 'score-bad';
  const meterTone = score >= 85 ? 'meter-decisions' : score >= 60 ? 'meter-lease' : 'meter-gotchas';
  const findings = auditFindings(audit);
  const contradictions = all(stale.contradictionCandidates);
  const codeGates = all(stale.codeGateCandidates);

  $('hygiene').replaceChildren(
    heading('hygiene', t('hygiene.eyebrow'), t('hygiene.title'), t('hygiene.subtitle'),
      mode === 'live' ? action(t('hygiene.rerunAudit'), async () => {
        state.hygiene = await api('/hygiene');
        renderHygiene();
        notify(t('hygiene.refreshed'));
      }) : null),
    el('div', { className: 'split' }, [
      el('div', { className: 'stack' }, [
        panel(t('hygiene.healthDoctor'), [
          el('div', { className: 'actions' }, [
            action(t('hygiene.autoFixSafe'), () => fixIssues(), { disabled: !state.hygiene }),
            action(t('hygiene.copyBatchPrompt'), async () => copy(mode === 'live' ? (await api('/hygiene/prompt')).prompt : findingPrompt(findings))),
          ]),
          doctorReport && preview(JSON.stringify(doctorReport, null, 2), t('hygiene.healthDoctor')),
          el('div', { className: 'score-line' }, [
            el('strong', { className: scoreTone, text: score + '/100' }),
            mono((doctor.sqliteVersion ? 'SQLite ' + doctor.sqliteVersion + ' · ' : '') + (doctor.ok === false ? t('hygiene.advisoryActive') : t('hygiene.ftsVerified'))),
          ]),
          audit.summary ? text(localText(audit.summary, (audit.errors || 0) + ' hata, ' + (audit.warnings || 0) + ' uyarı'), 'technical') : null,
          meter([[score / 100, meterTone]], localText('Hygiene score ', 'Sağlık puanı ') + score + '/100'),
          findings.length ? el('ul', { className: 'report-list stack' }, findings.map((item) => {
            const code = item.ruleId || item.rule || item.code || item.severity || 'finding';
            const ref = parseFindingSource(item.source);
            const detailText = [item.message || item.detail || '', item.snippet ? '"' + item.snippet + '"' : ''].filter(Boolean).join(': ');
            const fixBtn = fixPayload(item) ? action(t('hygiene.fix'), () => fixIssues(item)) :
              ['BRAIN-003','BRAIN-004','BRAIN-007','BRAIN-009'].includes(code) ? action(t('hygiene.copyAgentPrompt'), () => copy(findingPrompt([item]))) : null;
            const openBtn = ref ? button(t('hygiene.openId', { id: ref.id }), () => showSlip(ref).catch((error) => notify(error.message))) : null;
            return el('li', { className: 'report-row' }, [
              badge(code, item.severity === 'error' ? 'accent' : ''),
              item.source ? mono(item.source) : null,
              el('span', { className: 'report-text', text: detailText || JSON.stringify(item) }),
              (fixBtn || openBtn) ? el('span', { className: 'button-row' }, [fixBtn, openBtn]) : null,
            ]);
          })) : text(t('hygiene.zeroIssues')),
        ], 'health'),
        panel(t('hygiene.contradictions'), contradictions.length ? contradictions.map((pair) => {
          const left = pair.a || pair.left || pair.first || {};
          const right = pair.b || pair.right || pair.second || {};
          return el('article', { className: 'stack' }, [
            mono((pair.domain || domainOf(left)) + (pair.reason ? ' · ' + pair.reason : ' · Overlapping domain/tags')),
            el('div', { className: 'split' }, [
              el('div', { className: 'stack' }, [
                badge((left.vault || 'engineering') + '#' + left.id, 'accent'),
                el('strong', { text: titleOf(left) }),
                text(left.text || ''),
                left.id && button(localText('Inspect #', '#') + left.id, () => showSlip({ vault: left.vault || 'engineering', id: left.id })),
              ]),
              el('div', { className: 'stack' }, [
                badge((right.vault || 'engineering') + '#' + right.id, 'accent'),
                el('strong', { text: titleOf(right) }),
                text(right.text || ''),
                right.id && button(localText('Inspect #', '#') + right.id, () => showSlip({ vault: right.vault || 'engineering', id: right.id })),
              ]),
            ]),
          ]);
        }) : [empty(t('hygiene.noContradictions'))], 'health'),
        panel(t('hygiene.codeGates'), codeGates.length ? codeGates.map((item) => el('div', { className: 'row' }, [
          badge('repeat ' + (item.repeatCount ?? item.repeat_count ?? 2) + 'x', 'accent'),
          el('strong', { text: titleOf(item) }),
          item.id && button(t('graph.openSlip'), () => showSlip({ vault: item.vault || 'engineering', id: item.id })),
        ])) : [empty(t('hygiene.noCodeGates'))], 'slips'),
      ]),
      el('div', { className: 'stack' }, [
        migrationPanel(),
        panel(t('hygiene.bridgeTitle'), [
          form([
            field(t('hygiene.direction'), select('direction', [['export', t('hygiene.exportFrom')], ['import', t('hygiene.importInto')]], 'export')),
            field(t('hygiene.adapterFormat'), select('format', adapters, 'obsidian')),
            field(t('slips.filterVault'), select('vault', vaultNames(), 'engineering')),
            field(t('hygiene.localPath'), input('targetPath', './slipdex-obsidian-export', { required: true, maxlength: 260 }), true),
            check('dryRun', t('hygiene.dryRun'), true),
            check('includeSharedProfile', t('hygiene.includeProfile'), false),
          ], async (data) => {
            const direction = data.get('direction');
            const format = data.get('format');
            const vault = data.get('vault');
            const targetPath = clean(data.get('targetPath'));
            const dryRun = data.has('dryRun');
            if (mode === 'live') {
              bridgeReport = direction === 'export'
                ? await api('/interop/export', 'POST', { targetPath, format, vault, includeSharedProfile: data.has('includeSharedProfile'), dryRun })
                : await api('/interop/import', 'POST', { sourcePath: targetPath, format, vault, dryRun });
            } else {
              const count = staticSlips().filter((s) => vaultOf(s) === vault && statusOf(s) === 'active').length;
              bridgeReport = {
                mode: 'static-preview',
                direction,
                format,
                vault,
                path: targetPath,
                dryRun: true,
                eligibleSlips: count,
                note: format === 'obsidian' ? 'Generates <id>.md + INDEX.md + JSON Canvas 1.0 memory-graph.canvas' : 'Validated adapter envelope in static preview.',
              };
            }
            renderHygiene();
            notify(localText((dryRun ? 'Dry-run ' : '') + direction + ' completed', (dryRun ? 'Önizleme' : 'Aktarım') + ' tamamlandı') + ' (' + format + ').');
          }, t('hygiene.runBridge')),
          ...(bridgeReport ? [preview(JSON.stringify(bridgeReport, null, 2), localText("Bridge execution report", "Aktarım raporu"))] : []),
        ], 'atlas'),
      ]),
    ]),
  );
}
