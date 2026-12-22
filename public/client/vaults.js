'use strict';

// Vaults, temporary access and the sealed journal.

const ttlOptions = () => [['900000', localText("15 minutes", "15 dakika")], ['1800000', localText("30 minutes", "30 dakika")], ['3600000', localText("1 hour", "1 saat")]];
const expires = (lease) => {
  const value = lease.expiresAt ?? lease.expires_at;
  return typeof value === 'number' ? value : Date.parse(value);
};

function renderVaults() {
  const listed = all(state.vaults).filter((vault) => vault.name !== 'sealed-journal');
  const sealed = { name: 'sealed-journal', mode: 'write-only', encryptionTier: 'encrypted', locked: !sealedEntries };
  const canWrite = mode === 'live' || mode === 'static';
  const isEncryptedVaultName = (vName) => all(state.vaults).some((v) => v.name === vName && v.encryptionTier === 'encrypted');
  const leasePwWrap = el('div', { className: 'span-all', hidden: !isEncryptedVaultName('engineering') }, [
    field(localText("Vault passphrase", "Kasa parolası"), input('passphrase', '', { type: 'password', maxlength: 256, autocomplete: 'off' }), true),
  ]);
  const leaseVaultSelect = select('vault', vaultNames(), 'engineering', {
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
  $('vaults').replaceChildren(
    heading('vaults', t('vaults.eyebrow'), t('vaults.title'), t('vaults.subtitle'),
      button(t('vaults.newVault'), () => vaultDialog(), { icon: 'add', className: 'primary', disabled: !canWrite })),
    el('div', { className: 'split' }, [
      el('div', { className: 'stack' }, [
        panel(t('vaults.policies'), [el('div', { className: 'stack lined' }, [...listed, sealed].map((vault) => el('div', { className: 'row vault-row' }, [
          el('div', { className: 'stack vault-name' }, [el('h3', { text: vault.name }),
            el('div', { className: 'badges' }, [badge(enumLabel(vault.encryptionTier || 'open'), vault.encryptionTier === 'open' ? 'good' : 'accent'),
              badge(enumLabel(vault.mode || 'read-write')), vault.locked && badge(t('identity.locked'))])]),
          vault.name !== 'sealed-journal' && vault.name !== 'personal-profile' && button(t('vaults.editPolicy'), () => vaultDialog(vault)),
        ])))], 'lock'),
        panel(t('vaults.sessionControls'), [
          check('off-record', t('vaults.offRecord'), Boolean(state.offTheRecord), { switch: true, disabled: !canWrite,
            change: (event) => applySwitch(event, () => toggleOffRecord(event.target.checked)) }),
          action(t('vaults.panicLockAll'), async () => {
            lockJournal();
            if (mode === 'live') {
              const result = await api('/leases/panic-lock', 'POST', {});
              state.leases = [];
              notify(localText('Leases and keys cleared', 'Kaldırılan izin ve anahtar sayısı') + ': ' + result.clearedLeases + ' / ' + result.clearedKeys);
            } else {
              state.leases = [];
              notify(localText("All local leases cleared.", "Tüm yerel izinler kaldırıldı."));
            }
            renderVaults();
          }, { className: 'danger-button', icon: 'lock', disabled: !canWrite }),
        ], 'lock'),
        renderJournal(),
      ]),
      el('div', { className: 'stack' }, [
        panel(t('vaults.grantLease'), [form([
          field(t('slips.filterVault'), leaseVaultSelect),
          field(t('vaults.targetSession'), input('sessionId', '*', { maxlength: 128, required: true })),
          field(t('vaults.scope'), select('scope', ['read', 'read-write'], 'read')),
          field(t('vaults.ttl'), select('ttlMs', ttlOptions(), '1800000')),
          leasePwWrap,
        ], async (data, node) => {
          requireWrite();
          const passphrase = data.get('passphrase') || undefined;
          if (node.elements.passphrase) node.elements.passphrase.value = '';
          const payload = { vault: data.get('vault'), sessionId: clean(data.get('sessionId')) || '*',
            scope: data.get('scope'), ttlMs: Number(data.get('ttlMs')), ...(passphrase ? { passphrase } : {}) };
          if (mode === 'live') await api('/leases', 'POST', payload);
          else if (mode === 'static') {
            const grantedAt = Date.now();
            state.leases = [...all(state.leases), { ...payload, grantedAt, expiresAt: grantedAt + payload.ttlMs, leaseId: localUuid('lease-') }];
          } else throw new Error(localText("Open a workspace to grant a lease.", "İzin vermek için çalışma alanı açın."));
          await loadLeases();
          renderLeaseTable();
          notify(localText("Session lease granted.", "Oturum izni verildi."));
        }, t('vaults.grantLease'))], 'lock'),
        panel(t('vaults.activeLeases'), [el('div', { id: 'lease-table' })], 'health'),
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
  const tierControl = select('tier', tiers, defaultTier, {
    onchange: () => {
      tierTouched = true;
    },
  });
  const modeControl = select('mode', modes, defaultMode, {
    onchange: (event) => {
      if (!tierTouched) {
        tierControl.value = event.target.value === 'on-demand' ? 'gated' : 'open';
      }
    },
  });
  modal(editing ? localText('Edit ' + vault.name + ' policy', vault.name + ' kasa ilkesini düzenle') : t('vaults.newVault'), form([
    ...(!editing ? [field(t('vaults.vaultName'), input('name', '', { required: true, maxlength: 72, autofocus: true }), true)] : []),
    field(t('vaults.accessMode'), modeControl),
    field(t('vaults.privacyTier'), tierControl),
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
      throw new Error(localText("Enter a valid text vault name.", "Geçerli bir metin kasası adı girin."));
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
      if (all(state.vaults).some((item) => item.name === name)) throw new Error(localText("A vault with this name already exists.", "Bu adda bir kasa zaten var."));
      state.vaults = [...all(state.vaults), { name, ...payload }];
    }
    closeModal();
    renderVaults();
    notify(editing ? localText("Vault policy saved.", "Kasa ilkesi kaydedildi.") : localText("Vault created.", "Kasa oluşturuldu."));
  }, editing ? localText("Save policy", "İlkeyi kaydet") : t('vaults.newVault')));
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
  pack = null;
  renderPack();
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
  target.replaceChildren(el('table', { className: 'lease-table', 'aria-label': t('vaults.activeLeases') }, [
    el('thead', {}, el('tr', {}, [localText("Vault / session", "Kasa / oturum"), t('vaults.scope'), localText("Time left", "Kalan süre"), localText("Action", "İşlem")].map((label) => el('th', { scope: 'col', text: label })))),
    el('tbody', {}, leases.map((lease) => {
      const gauge = meter([[1, 'meter-lease']], localText("Lease time remaining", "İznin kalan süresi"));
      const time = el('time', { className: 'technical' });
      const row = el('tr', {}, [
        el('td', {}, [el('strong', { text: lease.vault }), el('p', { className: 'technical', text: lease.sessionId })]),
        el('td', { text: lease.scope }), el('td', {}, [time, gauge]),
        el('td', {}, action(t('vaults.revoke'), async () => {
          const id = lease.leaseId ?? lease.id;
          if (mode === 'live') await api('/leases/' + pathPart(id), 'DELETE');
          state.leases = all(state.leases).filter((item) => (item.leaseId ?? item.id) !== id);
          renderLeaseTable();
          notify(localText("Session lease revoked.", "Oturum izni kaldırıldı."));
        })),
      ]);
      leaseTimers.push({ lease, gauge, time });
      return row;
    })),
  ]));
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
    gauge.setAttribute('aria-label', localText(label + ' remaining', 'Kalan süre ' + label));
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
  const capture = form([field(t('sealed.privateEntry'), area('text', '', { rows: 3, required: true, maxlength: 16000 }))], async (data, node) => {
    requireWrite();
    const value = clean(data.get('text'));
    if (!value) throw new Error(localText("Enter a journal note.", "Günlük notu girin."));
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
  }, t('sealed.sealEntry'), { className: 'stack' });
  const reveal = form([field(t('sealed.passphrase'), input('passphrase', '', {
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
      if (phrase.length < 8) throw new Error(localText("Use at least eight characters for the journal passphrase.", "Günlük parolası için en az sekiz karakter kullanın."));
      if (mode === 'live') await api('/sealed/init', 'POST', { passphrase: phrase });
      else await initStaticJournal(phrase);
      state.sealedStatus = { initialized: true, bootstrapPending: false };
    }
    if (active === 'vaults') renderVaults();
  }, initialized ? t('sealed.unlockJournal') : t('sealed.initJournal'), { className: 'stack' });
  return panel(t('sealed.title'), [
    empty(sealedEntries
      ? localText("Decrypted entries are visible in this tab until you lock or leave the workbench.", "Şifresi çözülen kayıtlar, kilitleyene veya çalışma alanından ayrılana kadar bu sekmede görünür.")
      : bootstrapPending
        ? localText("Bootstrap entries are sealed on disk. Set a journal passphrase below to finish setup and unlock them.", "İlk kayıtlar diskte mühürlü. Kurulumu tamamlamak ve kayıtları açmak için günlük parolası belirleyin.")
        : localText("Entries can be captured while the journal is locked. The receipt identifies your submission.", "Günlük kilitliyken kayıt ekleyebilirsiniz. Makbuz, eklediğiniz kaydı tanımlar.")),
    ...(canCapture ? [capture, el('p', { className: 'technical', id: 'journal-receipt', role: 'status' })] : []),
    ...(mode !== 'unavailable' ? [sealedEntries ? button(t('sealed.lockJournal'), () => lockJournal(), { className: 'danger-button', icon: 'lock' }) : reveal] : []),
    ...(state.demo && initialized && !sealedEntries ? [text(localText('Demo passphrase: ', 'Demo parolası: ') + demoPassphrase, 'technical')] : []),
    el('div', { id: 'sealed-readout', className: 'stack lined', hidden: !sealedEntries }, sealedEntries ? (
      sealedEntries.length ? sealedEntries.map((entry) => el('article', { className: 'stack' }, [
        mono(entry.receipt + (when(entry.capturedAt) ? ' / ' + when(entry.capturedAt) : '')), preview(entry.text, localText("Decrypted journal entry", "Şifresi çözülmüş günlük kaydı")),
      ])) : [empty(t('sealed.empty'))]) : []),
  ], 'lock');
}
