'use strict';

// Vaults, temporary access and the sealed journal.

const ttlOptions = () => [15, 30, 60].map((minutes) => [String(minutes * 60000), t('vaults.minutes', { count: minutes })]);
const expires = (lease) => {
  const value = lease.expiresAt ?? lease.expires_at;
  return typeof value === 'number' ? value : Date.parse(value);
};

function renderVaults() {
  const listed = all(state.vaults).filter((vault) => vault.name !== 'sealed-journal');
  const canWrite = mode === 'live' || mode === 'static';
  const isEncryptedVaultName = (vName) => all(state.vaults).some((v) => v.name === vName && v.encryptionTier === 'encrypted');
  const leasePwWrap = el('div', { className: 'span-all', hidden: !isEncryptedVaultName('engineering') }, [
    field(t('vaults.passphrase'), input('passphrase', '', { type: 'password', maxlength: 256, autocomplete: 'off' }), true),
  ]);
  const leaseVaultSelect = select('vault', vaultNames().map((name) => [name, vaultLabel(name)]), 'engineering', {
    onchange: (event) => {
      const needPw = mode === 'live' && isEncryptedVaultName(event.target.value);
      leasePwWrap.hidden = !needPw;
      const pwInput = leasePwWrap.querySelector('input');
      if (pwInput) {
        pwInput.required = needPw;
        if (!needPw) pwInput.value = '';
      }
    },
  });
  const project = (name) => name.startsWith('project:');
  const others = listed.filter((vault) => vault.name !== 'personal-profile').sort((x, y) => Number(project(x.name)) - Number(project(y.name)) || x.name.localeCompare(y.name));
  $('vaults').replaceChildren(
    heading('vaults', t('nav.vaults'), t('vaults.subtitle'),
      button(t('vaults.newVault'), () => vaultDialog(), { icon: 'add', className: 'primary', disabled: !canWrite })),
    el('div', { className: 'split' }, [
      el('div', { className: 'panels' }, [
        panel(t('vaults.yours'), others.map((vault) => el('div', { className: 'vault-row' }, [
          el('div', {}, [
            el('h3', { text: vaultLabel(vault.name) }),
            text([project(vault.name) && t('vaults.project'), vault.slipCount != null && t('cards.count', { count: fmt.format(vault.slipCount) }),
              t('access.' + (vault.encryptionTier || 'open') + '.' + (vault.mode || 'read-write'))].filter(Boolean).join(' · '), 'muted'),
          ]),
          button(t('vaults.change'), () => vaultDialog(vault), { ariaLabel: t('vaults.change') + ': ' + vaultLabel(vault.name), disabled: !canWrite }),
        ]))),
        renderJournal(),
      ]),
      el('div', { className: 'panels' }, [
        panel(t('vaults.stop'), [
          check('off-record', t('vaults.offRecord'), Boolean(state.offTheRecord), { switch: true, disabled: !canWrite,
            change: (event) => applySwitch(event, () => toggleOffRecord(event.target.checked)) }),
          text(t('vaults.offRecordHelp'), 'muted'),
          action(t('vaults.lockAll'), async () => {
            lockJournal();
            const cleared = all(state.leases).length;
            const result = mode === 'live' ? await api('/leases/panic-lock', 'POST', {}) : { clearedLeases: cleared };
            state.leases = [];
            renderVaults();
            notify(t('vaults.lockedAll', { count: fmt.format(result.clearedLeases) }));
          }, { className: 'danger', icon: 'lock', disabled: !canWrite }),
          text(t('vaults.lockAllHelp'), 'muted'),
        ]),
        panel(t('vaults.access'), [
          el('div', { id: 'lease-table' }),
          foldout(t('vaults.grant'), [text(t('vaults.grantHelp'), 'muted'), form([
            field(t('card.vault'), leaseVaultSelect),
            field(t('vaults.scope'), select('scope', ['read', 'read-write'], 'read')),
            field(t('vaults.session'), input('sessionId', '*', { maxlength: 128, required: true, spellcheck: 'false' })),
            field(t('vaults.duration'), select('ttlMs', ttlOptions(), '1800000')),
            leasePwWrap,
          ], async (data, node) => {
            requireWrite();
            const passphrase = data.get('passphrase') || undefined;
            if (node.elements.passphrase) node.elements.passphrase.value = '';
            const payload = { vault: data.get('vault'), sessionId: clean(data.get('sessionId')) || '*',
              scope: data.get('scope'), ttlMs: Number(data.get('ttlMs')), ...(passphrase ? { passphrase } : {}) };
            if (mode === 'live') await api('/leases', 'POST', payload);
            else {
              const grantedAt = Date.now();
              state.leases = [...all(state.leases), { ...payload, grantedAt, expiresAt: grantedAt + payload.ttlMs, leaseId: localUuid('lease-') }];
            }
            await loadLeases();
            renderLeaseTable();
            notify(t('vaults.granted'));
          }, t('vaults.grantNow'))]),
        ]),
      ]),
    ]),
  );
  renderLeaseTable();
}

function vaultDialog(vault) {
  const editing = Boolean(vault);
  const defaultMode = vault?.mode || 'on-demand';
  const defaultTier = vault?.encryptionTier || (defaultMode === 'on-demand' ? 'gated' : 'open');
  let tierTouched = editing;
  const tierControl = select('tier', tiers.map((name) => [name, t('tier.' + name)]), defaultTier, {
    onchange: () => {
      tierTouched = true;
    },
  });
  const modeControl = select('mode', modes.map((name) => [name, t('mode.' + name)]), defaultMode, {
    onchange: (event) => {
      if (!tierTouched) {
        tierControl.value = event.target.value === 'on-demand' ? 'gated' : 'open';
      }
    },
  });
  modal(editing ? t('vaults.editTitle', { vault: vaultLabel(vault.name) }) : t('vaults.newVault'), form([
    ...(!editing ? [field(t('vaults.vaultName'), input('name', '', { required: true, maxlength: 72, autofocus: true }), true)] : []),
    field(t('vaults.mode'), modeControl),
    field(t('vaults.tier'), tierControl),
  ], async (data) => {
    requireWrite();
    const selectedMode = data.get('mode') || 'on-demand';
    const selectedTier = data.get('tier') || (selectedMode === 'on-demand' ? 'gated' : 'open');
    const payload = { mode: selectedMode, encryptionTier: selectedTier };
    const rawName = editing ? vault.name : fold(data.get('name')).trim();
    const name = editing
      ? rawName
      : rawName.startsWith('project:')
        ? 'project:' + rawName.slice('project:'.length).trim().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
        : rawName.replace(/\s+/g, '-');
    const isValidName =
      (/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name) || /^project:[a-z0-9._-]{2,64}$/.test(name)) &&
      name !== 'sealed-journal' &&
      name !== 'personal-profile';
    if (!isValidName) {
      throw new Error(t('vaults.badName'));
    }
    if (mode === 'live') {
      await api('/vaults' + (editing ? '/' + pathPart(name) : ''), editing ? 'PATCH' : 'POST', editing ? payload : { name, ...payload });
      const response = await api('/vaults');
      state.vaults = response.vaults;
      if (response.sealedInitialized !== undefined) {
        state.sealedStatus = { initialized: Boolean(response.sealedInitialized), bootstrapPending: Boolean(response.sealedBootstrapPending) };
      }
    } else if (editing) Object.assign(vault, payload);
    else {
      if (all(state.vaults).some((item) => item.name === name)) throw new Error(t('vaults.exists'));
      state.vaults = [...all(state.vaults), { name, ...payload }];
    }
    closeModal();
    renderVaults();
    notify(t(editing ? 'vaults.saved' : 'vaults.created'));
  }, t(editing ? 'form.save' : 'vaults.create')));
}

async function loadLeases() {
  if (mode !== 'live') return;
  const result = await api('/leases');
  state.leases = all(result.leases);
  state.offTheRecord = Boolean(result.offTheRecord);
  modeChrome();
}

async function toggleOffRecord(enabled) {
  if (mode === 'live') {
    const result = await api('/session/off-the-record', 'POST', { enabled });
    state.offTheRecord = Boolean(result.offTheRecord);
  } else state.offTheRecord = enabled;
  if (state.offTheRecord) lockJournal(false);
  pack = startSummary = null;
  modeChrome();
  if (active === 'vaults') {
    renderVaults();
    $('vaults').querySelector('[name="off-record"]')?.focus({ preventScroll: true });
  }
}

function renderLeaseTable() {
  const target = $('lease-table');
  if (!target) return;
  clearTimeout(leaseClock);
  leaseTimers = [];
  const leases = all(state.leases).filter((lease) => expires(lease) > Date.now());
  if (!leases.length) {
    target.replaceChildren(empty(t('vaults.noLeases')));
    return;
  }
  target.replaceChildren(el('ul', { className: 'plain-list' }, leases.map((lease) => {
    const gauge = meter([[1, 'meter-lease']], t('vaults.timeLeft'));
    const time = el('time');
    leaseTimers.push({ lease, gauge, time });
    return el('li', { className: 'lease' }, [
      el('div', {}, [
        el('h3', { text: vaultLabel(lease.vault) }),
        text([lease.sessionId === '*' ? t('vaults.anySession') : lease.sessionId, enumLabel(lease.scope)].join(' · '), 'muted'),
      ]),
      time, gauge,
      action(t('vaults.revoke'), async () => {
        const id = lease.leaseId ?? lease.id;
        if (mode === 'live') await api('/leases/' + pathPart(id), 'DELETE');
        state.leases = all(state.leases).filter((item) => (item.leaseId ?? item.id) !== id);
        renderLeaseTable();
        notify(t('vaults.revoked'));
      }, { ariaLabel: t('vaults.revoke') + ': ' + vaultLabel(lease.vault) }),
    ]);
  })));
  if (active === 'vaults') tickLeases();
}

function tickLeases() {
  if (active !== 'vaults') return;
  const now = Date.now();
  if (leaseTimers.some(({ lease }) => expires(lease) <= now)) {
    state.leases = all(state.leases).filter((lease) => expires(lease) > now);
    renderLeaseTable();
    return;
  }
  for (const { lease, gauge, time } of leaseTimers) {
    const end = expires(lease);
    const remaining = Math.max(0, end - now);
    const start = Number(lease.grantedAt ?? lease.createdAt) || end - (lease.ttlMs || 1800000);
    const seconds = Math.ceil(remaining / 1000);
    const label = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    time.textContent = label;
    time.dateTime = 'PT' + seconds + 'S';
    gauge.setAttribute('aria-label', t('vaults.timeLeft') + ': ' + label);
    gauge.lastElementChild.setAttribute('width', clamp(remaining / Math.max(end - start, 1), 0, 1) * 400);
  }
  leaseClock = setTimeout(tickLeases, 1000);
}

function lockJournal(render = true) {
  ++sealedEpoch;
  sealedEntries = null;
  const entries = $('sealed-readout');
  if (entries) {
    entries.replaceChildren();
    entries.hidden = true;
  }
  const control = $('journal-passphrase');
  if (control) control.value = '';
  if (render && active === 'vaults') renderVaults();
}

function renderJournal() {
  const initialized = Boolean(state.sealedStatus?.initialized);
  const bootstrapPending = Boolean(state.sealedStatus?.bootstrapPending) && !initialized;
  const canCapture = mode === 'live' || (mode === 'static' && Boolean(journalKeys));
  const capture = form([field(t('sealed.note'), area('text', '', { rows: 3, required: true, maxlength: 16000 }))], async (data, node) => {
    requireWrite();
    const value = clean(data.get('text'));
    if (!value) throw new Error(t('sealed.emptyNote'));
    let receipt;
    if (mode === 'live') {
      receipt = (await api('/sealed/append', 'POST', { text: value })).receipt;
      if (!state.sealedStatus?.initialized) {
        state.sealedStatus = { initialized: false, bootstrapPending: true };
      }
    } else {
      const entry = await sealStatic(value);
      staticJournal.push(entry);
      receipt = entry.receipt;
    }
    node.reset();
    const receiptNode = $('journal-receipt');
    if (receiptNode) receiptNode.textContent = t('sealed.receipt', { receipt });
  }, t('sealed.save'), { className: 'stack' });
  const reveal = form([field(t('vaults.passphrase'), input('passphrase', '', {
    type: 'password', id: 'journal-passphrase', required: true, maxlength: 256, autocomplete: 'off',
  }))], async (data, node) => {
    const phrase = data.get('passphrase');
    node.reset();
    const epoch = ++sealedEpoch;
    if (initialized) {
      const entries = mode === 'live' ? (await api('/sealed/unlock', 'POST', { passphrase: phrase })).entries : await unlockStatic(phrase);
      if (epoch !== sealedEpoch || active !== 'vaults' || state.offTheRecord) return;
      sealedEntries = all(entries);
    } else {
      requireWrite();
      if (phrase.length < 8) throw new Error(t('sealed.shortPassphrase'));
      if (mode === 'live') await api('/sealed/init', 'POST', { passphrase: phrase });
      else await initStaticJournal(phrase);
      state.sealedStatus = { initialized: true, bootstrapPending: false };
    }
    if (active === 'vaults') renderVaults();
  }, t(initialized ? 'sealed.unlock' : 'sealed.initialize'), { className: 'stack' });
  return panel(t('sealed.title'), [
    text(t(sealedEntries ? 'sealed.isOpen' : bootstrapPending ? 'sealed.needsPassphrase' : 'sealed.help'), 'muted'),
    ...(canCapture ? [capture, el('p', { className: 'muted', id: 'journal-receipt', role: 'status' })] : []),
    ...(mode === 'unavailable' ? [] : sealedEntries ? [button(t('sealed.lock'), () => lockJournal(), { icon: 'lock' })]
      : [foldout(t(initialized ? 'sealed.read' : 'sealed.setUp'), [reveal, state.demo && initialized && text(t('sealed.demoPassphrase', { phrase: demoPassphrase }), 'muted')], { open: !initialized })]),
    el('div', { id: 'sealed-readout', className: 'stack', hidden: !sealedEntries }, sealedEntries ? (
      sealedEntries.length ? sealedEntries.map((entry) => el('article', { className: 'sealed-entry' }, [
        text(when(entry.capturedAt) || t('sealed.receipt', { receipt: entry.receipt }), 'muted'), text(entry.text),
      ])) : [empty(t('sealed.empty'))]) : []),
  ]);
}
