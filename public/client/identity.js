'use strict';

// Personal details that may be shared with agents.

function renderIdentity() {
  const profile = state.profile || {};
  const candidates = pending(profile.candidates);
  $('identity').replaceChildren(
    heading('identity', t('identity.eyebrow'), t('identity.title'), t('identity.subtitle')),
    el('div', { className: 'split' }, [
      panel(localText('Profile card', 'Profil kartı'), [
        check('card', t('identity.enableCard'), Boolean(profile.cardEnabled), { switch: true, change: (event) => applySwitch(event,
          () => updateProfile('/profile/card', 'PATCH', { enabled: event.target.checked }, () => { profile.cardEnabled = event.target.checked; })) }),
        ...(profile.encryptedLocked ? [empty(t('identity.lockedNote'))] : []),
        el('div', { id: 'profile-fields', className: 'stack lined' }, fields.map((key) => {
          const row = profile.fields?.[key] || {};
          const friendly = fieldLabel(key);
          return el('div', { className: 'profile-row' }, [
            el('div', {}, [
              el('h4', { text: friendly }),
              text(row.locked ? t('identity.locked') : displayValue(row.value) || t('identity.notSet')),
            ]),
            check('share-' + key, el('span', { className: 'visually-hidden', text: localText('Share ' + friendly + ' with agents', friendly + ' alanını ajanlarla paylaş') }), Boolean(row.shareWithAgents), {
              switch: true, ariaLabel: localText('Share ' + friendly + ' with agents', friendly + ' alanını ajanlarla paylaş'), disabled: !row.locked && row.value == null,
              change: (event) => {
                const checked = event.target.checked;
                const requirePw = mode === 'live' && (row.locked || (checked && (profile.encryptedLocked || profile.cryptoMode === 'passphrase')));
                if (requirePw) {
                  event.target.checked = !checked;
                  profileShareDialog(key, checked, row.version);
                } else applySwitch(event, () => updateProfile('/profile/fields/' + key + '/share', 'PATCH', { shareWithAgents: checked, expectedVersion: row.version || 1 },
                  () => { row.shareWithAgents = checked; }));
              },
            }),
            button(t('slips.edit'), () => editProfileField(key, row), { ariaLabel: localText('Edit ' + friendly, friendly + ' alanını düzenle') }),
            el('div', { id: 'edit-field-' + key, className: 'span-all field-editor', hidden: true }),
          ]);
        })),
      ], 'identity'),
      el('div', { className: 'stack' }, [
        panel(t('identity.agentPreview'), profile.agentPreviewMarkdown ? [
          ...(state.offTheRecord ? [empty(localText("Off the record: profile edits and candidate capture are blocked; previously consented read-only fields remain visible.", "Kayıt dışı modunda profil düzenleme ve öneri ekleme kapalıdır. Daha önce paylaşılan alanlar okunabilir."))] : []),
          preview(profile.agentPreviewMarkdown, localText("Exact shared profile Markdown", "Paylaşılan profilin Markdown içeriği")),
          action(t('identity.copyPreview'), () => copy(profile.agentPreviewMarkdown), { icon: 'copy' }),
        ] : [empty(state.offTheRecord ? localText("Off the record: profile edits are blocked and no fields are currently shared.", "Kayıt dışı modunda profil düzenleme kapalıdır. Paylaşılan alan yok.") : t('identity.noVisibleFields'))], 'slips'),
        panel(t('identity.pendingCandidates'), candidates.length ? candidates.map((candidate) => el('article', { className: 'stack' }, [
          el('header', {}, [el('h3', { text: candidate.field }), mono(originLabel(candidate))]),
          text(displayValue(candidate.proposedValue ?? candidate.value)),
          el('div', { className: 'actions' }, [
            button(t('identity.reviewCandidate'), () => profileCandidateDialog(candidate), { className: 'primary' }),
            action(t('identity.reject'), () => decideProfileCandidate(candidate, 'rejected', false)),
          ]),
        ])) : [empty(t('identity.noCandidates'))], 'identity'),
      ]),
    ]),
  );
}

async function applySwitch(event, operation) {
  const control = event.currentTarget;
  const checked = control.checked;
  control.disabled = true;
  try {
    await operation();
  } catch (error) {
    control.checked = !checked;
    notify(error.message);
  } finally {
    control.disabled = false;
  }
}

function projectStaticProfile() {
  const profile = state.profile;
  const shared = Object.fromEntries([...fields].sort().filter((name) => profile.fields?.[name]?.shareWithAgents &&
    profile.fields[name].value != null).map((name) => [name, profile.fields[name].value]));
  profile.agentPreviewJson = profile.cardEnabled && Object.keys(shared).length ? shared : null;
  profile.agentPreviewMarkdown = profile.agentPreviewJson ? '## Shared profile\n' + JSON.stringify(shared) : '';
}

async function updateProfile(route, method, payload, updateStatic) {
  requireWrite();
  const focus = document.activeElement?.getAttribute('name');
  if (mode === 'live') state.profile = await api(route, method, payload);
  else {
    updateStatic();
    projectStaticProfile();
  }
  pack = null;
  renderPack();
  if (active === 'identity') {
    renderIdentity();
    if (focus) $('identity').querySelector('[name="' + CSS.escape(focus) + '"]')?.focus({ preventScroll: true });
  }
}

const passphraseField = (required = false) => field(t('sealed.passphrase'), input('passphrase', '', {
  type: 'password', required, maxlength: 256, autocomplete: 'off',
}), true);

function profileShareDialog(key, checked, expectedVersion) {
  modal(localText('Share ', 'Paylaş: ') + key, form([passphraseField(true)], async (data, node) => {
    const passphrase = data.get('passphrase');
    node.elements.passphrase.value = '';
    await updateProfile('/profile/fields/' + key + '/share', 'PATCH', {
      shareWithAgents: checked,
      passphrase,
      expectedVersion: expectedVersion || 1,
    });
    closeModal();
  }, localText('Save sharing', 'Paylaşımı kaydet')));
}

function editProfileField(key, row) {
  const target = $('edit-field-' + key);
  for (const editor of $('profile-fields').querySelectorAll('.field-editor')) {
    editor.hidden = editor !== target;
    editor.replaceChildren();
  }
  const raw = row.value;
  const structured = key === 'handles' || key === 'hardware';
  const multilineNote = key === 'routine' || key === 'focus';
  const controlLabel = structured
    ? localText("Value (JSON object)", "Değer (JSON nesnesi)")
    : key === 'languages'
      ? localText("Language tags (comma separated)", "Dil etiketleri (virgülle ayrılmış)")
      : fieldLabel(key);
  const valueControl = key === 'age' ? [
    field(t('identity.field.age'), input('age', raw?.value, { type: 'number', min: 0, max: 150, required: true })),
    field(localText("As of", "Tarih"), input('asOf', raw?.asOf, { type: 'date', required: true })),
  ] : [field(controlLabel,
    structured ? area('value', raw == null ? '' : JSON.stringify(raw, null, 2), { required: true, maxlength: 8000 }) :
      multilineNote ? area('value', raw ?? '', {
        required: true,
        maxlength: 320,
        rows: 3,
        placeholder: key === 'routine'
          ? 'e.g. 09:00-12:30 deep engineering | Tue/Thu 14:00-16:00 lectures | async reviews after 17:00'
          : localText("e.g. Shipping Slipdex v0.4 lineage studio & SQLite FTS5 benchmarks", "Ör. Slipdex haritası ve SQLite FTS5 ölçümleri üzerinde çalışıyorum"),
      }) :
      input('value', key === 'languages' && Array.isArray(raw) ? raw.join(', ') : raw ?? '', {
        required: true,
        maxlength: key === 'role' ? 320 : 160,
        type: key === 'email' ? 'email' : 'text',
        placeholder: key === 'role' ? localText("e.g. Principal Systems Engineer & MSc Researcher", "Ör. Sistem mühendisi ve yüksek lisans araştırmacısı") : undefined,
      }), true)];
  const editor = form([
    ...valueControl,
    el('p', { className: 'empty span-all', text: localText("A changed value becomes private until you explicitly consent to share it.", "Değiştirdiğiniz değer, paylaşım için onay verene kadar gizli kalır.") }),
    el('div', { className: 'span-all' }, check('confirmShare', localText("Share this value with agents", "Bu değeri ajanlarla paylaş"), false)),
    ...(mode === 'live' && (state.profile?.encryptedLocked || state.profile?.cryptoMode === 'passphrase') ? [passphraseField(true)] : []),
  ], async (data, node) => {
    let value = clean(data.get('value'));
    if (key === 'role' || key === 'routine' || key === 'focus') {
      value = value.replace(/\s*[\r\n\t]+\s*/g, ' | ').replace(/\s{2,}/g, ' ').trim();
      if (!value || value.length > 320) throw new Error(localText("Enter up to 320 characters.", "En fazla 320 karakter girin."));
    }
    if (key === 'age') value = { value: Number(data.get('age')), asOf: data.get('asOf') };
    if (key === 'languages') value = tagsOf(value);
    if (structured) {
      try {
        value = JSON.parse(value, (name, item) => ['__proto__', 'constructor', 'prototype'].includes(name) ? undefined : item);
      } catch {
        throw new Error(localText("Enter a valid JSON object.", "Geçerli bir JSON nesnesi girin."));
      }
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
        throw new Error(localText("Enter a non-empty JSON object.", "Boş olmayan bir JSON nesnesi girin."));
      }
    }
    if (key === 'timezone') {
      try {
        new Intl.DateTimeFormat('en', { timeZone: value });
      } catch {
        throw new Error(localText("Enter a recognized time zone.", "Geçerli bir saat dilimi girin."));
      }
    }
    if (key === 'languages' && (!value.length || value.length > 16 || value.some((item) => !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(item)))) {
      throw new Error(localText("Enter up to 16 valid language tags.", "En fazla 16 geçerli dil etiketi girin."));
    }
    const confirmShare = data.has('confirmShare');
    const passphrase = data.get('passphrase') || undefined;
    if (node.elements.passphrase) node.elements.passphrase.value = '';
    await updateProfile('/profile/fields/' + key, 'PUT', { value, shareWithAgents: confirmShare, confirmShare, passphrase }, () => {
      state.profile.fields ||= {};
      const unchanged = JSON.stringify(state.profile.fields[key]?.value) === JSON.stringify(value);
      const shareWithAgents = confirmShare || (unchanged && Boolean(row.shareWithAgents));
      state.profile.fields[key] = { value, shareWithAgents, locked: false, version: (row.version || 0) + 1, updatedAt: Date.now() };
    });
    notify(t('identity.fieldSaved'));
  }, t('identity.saveField'));
  target.append(editor, button(t('slips.cancel'), () => {
    target.hidden = true;
    target.replaceChildren();
    target.parentElement.querySelector('button').focus();
  }));
  editor.querySelector('input, textarea')?.focus();
}

function profileCandidateDialog(candidate, unlockedPassphrase) {
  const needsPassphrase = mode === 'live' && (state.profile?.encryptedLocked || state.profile?.cryptoMode === 'passphrase');
  if (mode === 'live' && candidate.proposedValue == null && candidate.value == null) {
    modal(localText('Unlock to inspect ', 'İncelemek için kilidi aç: ') + candidate.field, form([
      el('p', { className: 'empty span-all', text: localText("Unlock your profile first to inspect the proposed value before deciding.", "Önerilen değeri incelemek için profilinizin kilidini açın.") }),
      passphraseField(true),
    ], async (data, node) => {
      const passphrase = data.get('passphrase');
      node.elements.passphrase.value = '';
      const unlocked = await api('/profile/unlock', 'POST', { passphrase });
      state.profile = unlocked;
      if (active === 'identity') renderIdentity();
      const id = candidate.candidateId ?? candidate.id;
      const revealed = all(unlocked.candidates).find((item) => (item.candidateId ?? item.id) === id);
      closeModal();
      if (revealed) profileCandidateDialog(revealed, passphrase);
    }, localText("Unlock candidate", "Önerinin kilidini aç")));
    return;
  }
  modal(localText('Review ', 'İncele: ') + candidate.field, form([
    el('div', { className: 'span-all stack' }, [text(displayValue(candidate.proposedValue ?? candidate.value)),
      originLabel(candidate) && mono(originLabel(candidate))]),
    el('div', { className: 'span-all' }, check('share', localText("Share approved value with agents", "Onaylanan değeri ajanlarla paylaş"), false)),
    ...(needsPassphrase && !unlockedPassphrase ? [passphraseField(true)] : []),
  ], async (data, node) => {
    const passphrase = unlockedPassphrase || data.get('passphrase') || undefined;
    if (node.elements.passphrase) node.elements.passphrase.value = '';
    await decideProfileCandidate(candidate, 'approved', data.has('share'), passphrase);
    closeModal();
  }, localText("Approve candidate", "Öneriyi onayla")));
}

async function decideProfileCandidate(candidate, outcome, shareWithAgents, passphrase) {
  const id = candidate.candidateId ?? candidate.id;
  await updateProfile('/profile/candidates/' + pathPart(id) + '/decide', 'POST', { outcome, shareWithAgents, passphrase }, () => {
    const profile = state.profile;
    profile.candidates = all(profile.candidates).filter((item) => (item.candidateId ?? item.id) !== id);
    if (outcome === 'approved' && fields.includes(candidate.field)) {
      profile.fields ||= {};
      profile.fields[candidate.field] = { value: candidate.proposedValue ?? candidate.value, shareWithAgents, locked: false };
    }
  });
  notify(localText('Identity candidate ' + outcome + '.', outcome === 'approved' ? 'Kimlik önerisi onaylandı.' : 'Kimlik önerisi reddedildi.'));
}
