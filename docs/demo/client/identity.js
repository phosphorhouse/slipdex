'use strict';

// Personal details that may be shared with agents.

/** Details with several named parts are written as "name: value" lines. */
const isPlainParts = (value) => value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every((part) => part === null || typeof part !== 'object');
const partsToLines = (value) => Object.entries(value).map(([name, part]) => name + ': ' + (part ?? '')).join('\n');

function profileText(key, value) {
  if (value == null) return '';
  if (key === 'age' && typeof value === 'object') return t('identity.ageOn', { age: value.value, date: value.asOf });
  if (Array.isArray(value)) return value.join(', ');
  return isPlainParts(value) ? partsToLines(value).replaceAll('\n', ', ') : displayValue(value);
}

function linesToParts(value) {
  if (value.startsWith('{')) {
    try { return JSON.parse(value, (name, item) => ['__proto__', 'constructor', 'prototype'].includes(name) ? undefined : item); }
    catch { throw new Error(t('identity.partsError')); }
  }
  const parts = {};
  for (const line of value.split('\n').map(clean).filter(Boolean)) {
    const at = line.indexOf(':');
    const name = clean(line.slice(0, at));
    const part = clean(line.slice(at + 1));
    if (at < 1 || !name || !part || ['__proto__', 'constructor', 'prototype'].includes(name)) throw new Error(t('identity.partsError'));
    parts[name] = /^-?\d+(\.\d+)?$/.test(part) ? Number(part) : part;
  }
  if (!Object.keys(parts).length) throw new Error(t('identity.partsError'));
  return parts;
}

function profileRow(profile, key) {
  const row = profile.fields?.[key] || {};
  const name = fieldLabel(key);
  const label = t('identity.shareField', { field: name });
  return el('div', { className: 'profile-row' }, [
    el('div', {}, [el('h3', { text: name }), text(row.locked ? t('identity.locked') : profileText(key, row.value) || t('identity.notSet'), row.value == null ? 'muted' : '')]),
    check('share-' + key, el('span', { text: t('identity.shared') }), Boolean(row.shareWithAgents), {
      switch: true, ariaLabel: label, disabled: !row.locked && row.value == null,
      change: (event) => {
        const checked = event.target.checked;
        if (mode === 'live' && (row.locked || (checked && (profile.encryptedLocked || profile.cryptoMode === 'passphrase')))) {
          event.target.checked = !checked;
          profileShareDialog(key, checked, row.version);
        } else applySwitch(event, () => updateProfile('/profile/fields/' + key + '/share', 'PATCH', { shareWithAgents: checked, expectedVersion: row.version || 1 },
          () => { row.shareWithAgents = checked; }));
      },
    }),
    button(t('identity.edit'), () => editProfileField(key, row), { ariaLabel: t('identity.edit') + ': ' + name }),
    el('div', { id: 'edit-field-' + key, className: 'field-editor', hidden: true }),
  ]);
}

function renderIdentity() {
  const profile = state.profile || {};
  const candidates = pending(profile.candidates);
  $('identity').replaceChildren(
    heading('identity', t('nav.identity'), t('identity.subtitle')),
    el('div', { className: 'split' }, [
      panel(t('identity.details'), [
        check('card', t('identity.enable'), Boolean(profile.cardEnabled), { switch: true, change: (event) => applySwitch(event,
          () => updateProfile('/profile/card', 'PATCH', { enabled: event.target.checked }, () => { profile.cardEnabled = event.target.checked; })) }),
        profile.encryptedLocked && text(t('identity.lockedNote'), 'muted'),
        el('div', { id: 'profile-fields' }, fields.map((key) => profileRow(profile, key))),
      ]),
      el('div', { className: 'panels' }, [
        panel(t('identity.preview'), [
          state.offTheRecord && text(t('identity.offRecord'), 'muted'),
          ...(profile.agentPreviewMarkdown ? [preview(profile.agentPreviewMarkdown, t('identity.preview')),
            action(t('agents.copy'), () => copy(profile.agentPreviewMarkdown), { icon: 'copy' })] : [empty(t('identity.noneShared'))]),
        ]),
        candidates.length > 0 && panel(t('review.proposals'), candidates.map((candidate) => reviewRow(fieldLabel(candidate.field),
          profileText(candidate.field, candidate.proposedValue ?? candidate.value) || t('identity.locked'), [
            button(t('review.compare'), () => profileCandidateDialog(candidate), { className: 'primary' }),
            action(t('proposal.reject'), () => decideProfileCandidate(candidate, 'rejected', false)),
          ], originLabel(candidate)))),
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
  pack = startSummary = null;
  buildNav();
  if (active === 'identity') {
    renderIdentity();
    if (focus) $('identity').querySelector('[name="' + CSS.escape(focus) + '"]')?.focus({ preventScroll: true });
  }
}

const passphraseField = (required = false) => field(t('vaults.passphrase'), input('passphrase', '', {
  type: 'password', required, maxlength: 256, autocomplete: 'off',
}), true);

function profileShareDialog(key, checked, expectedVersion) {
  modal(t('identity.shareField', { field: fieldLabel(key) }), form([passphraseField(true)], async (data, node) => {
    const passphrase = data.get('passphrase');
    node.elements.passphrase.value = '';
    await updateProfile('/profile/fields/' + key + '/share', 'PATCH', { shareWithAgents: checked, passphrase, expectedVersion: expectedVersion || 1 });
    closeModal();
  }, t('identity.saveSharing')));
}

function profileControls(key, raw) {
  if (key === 'age') return [
    field(fieldLabel(key), input('age', raw?.value, { type: 'number', min: 0, max: 150, required: true })),
    field(t('identity.asOf'), input('asOf', raw?.asOf || new Date().toISOString().slice(0, 10), { type: 'date', required: true })),
  ];
  if (key === 'handles' || key === 'hardware') return [field(t('identity.parts'), area('value', raw == null ? '' : isPlainParts(raw) ? partsToLines(raw) : JSON.stringify(raw, null, 2), {
    required: true, maxlength: 8000, placeholder: key === 'handles' ? 'github: ada' : 'os: Windows 11\nramGb: 32',
  }), true)];
  if (key === 'routine' || key === 'focus') return [field(fieldLabel(key), area('value', raw ?? '', {
    required: true, maxlength: 320, rows: 3, placeholder: t('identity.example.' + key),
  }), true)];
  return [field(key === 'languages' ? t('identity.languageTags') : fieldLabel(key), input('value', Array.isArray(raw) ? raw.join(', ') : raw ?? '', {
    required: true, maxlength: key === 'role' ? 320 : 160, type: key === 'email' ? 'email' : 'text',
    placeholder: { role: t('identity.example.role'), timezone: 'Europe/Istanbul', languages: 'tr, en' }[key],
  }), true)];
}

/** Turns the form into the stored value, or explains what is wrong with it. */
function readProfileValue(key, data) {
  if (key === 'age') return { value: Number(data.get('age')), asOf: data.get('asOf') };
  const value = clean(data.get('value')).replace(/\r\n/g, '\n');
  if (key === 'handles' || key === 'hardware') return linesToParts(value);
  if (key === 'role' || key === 'routine' || key === 'focus') {
    const line = value.replace(/\s*[\n\t]+\s*/g, ' | ').replace(/\s{2,}/g, ' ').trim();
    if (!line || line.length > 320) throw new Error(t('identity.tooLong'));
    return line;
  }
  if (key === 'timezone') {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); }
    catch { throw new Error(t('identity.badTimezone')); }
  }
  if (key === 'languages') {
    const tags = tagsOf(value);
    if (!tags.length || tags.length > 16 || tags.some((item) => !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(item))) throw new Error(t('identity.badLanguages'));
    return tags;
  }
  return value;
}

function editProfileField(key, row) {
  const target = $('edit-field-' + key);
  for (const editor of $('profile-fields').querySelectorAll('.field-editor')) {
    editor.hidden = editor !== target;
    editor.replaceChildren();
  }
  const editor = form([
    ...profileControls(key, row.value),
    el('div', { className: 'span-all' }, check('confirmShare', t('identity.shareValue'), false)),
    row.shareWithAgents && el('p', { className: 'muted span-all', text: t('identity.privateUntil') }),
    mode === 'live' && (state.profile?.encryptedLocked || state.profile?.cryptoMode === 'passphrase') && passphraseField(true),
  ], async (data, node) => {
    const value = readProfileValue(key, data);
    const confirmShare = data.has('confirmShare');
    const passphrase = data.get('passphrase') || undefined;
    if (node.elements.passphrase) node.elements.passphrase.value = '';
    await updateProfile('/profile/fields/' + key, 'PUT', { value, shareWithAgents: confirmShare, confirmShare, passphrase }, () => {
      state.profile.fields ||= {};
      state.profile.fields[key] = { value, shareWithAgents: confirmShare, locked: false, version: (row.version || 0) + 1, updatedAt: Date.now() };
    });
    notify(t('saved.detail'));
  }, t('identity.save'));
  const cancel = button(t('form.cancel'), () => {
    target.hidden = true;
    target.replaceChildren();
    target.parentElement.querySelector('button').focus();
  });
  const submit = editor.querySelector('[type="submit"]');
  const actions = el('div', { className: 'actions span-all' });
  submit.replaceWith(actions);
  actions.append(submit, cancel);
  target.append(editor);
  editor.querySelector('input, textarea')?.focus();
}

function profileCandidateDialog(candidate, unlockedPassphrase) {
  const needsPassphrase = mode === 'live' && (state.profile?.encryptedLocked || state.profile?.cryptoMode === 'passphrase');
  const title = t('identity.suggestion', { field: fieldLabel(candidate.field) });
  const proposed = candidate.proposedValue ?? candidate.value;
  if (mode === 'live' && proposed == null) {
    modal(title, form([el('p', { className: 'muted span-all', text: t('identity.unlockFirst') }), passphraseField(true)], async (data, node) => {
      const passphrase = data.get('passphrase');
      node.elements.passphrase.value = '';
      state.profile = await api('/profile/unlock', 'POST', { passphrase });
      renderActive();
      const id = candidate.candidateId ?? candidate.id;
      const revealed = all(state.profile.candidates).find((item) => (item.candidateId ?? item.id) === id);
      closeModal();
      if (revealed) profileCandidateDialog(revealed, passphrase);
    }, t('identity.unlock')));
    return;
  }
  const current = state.profile?.fields?.[candidate.field]?.value;
  modal(title, form([
    el('div', { className: 'span-all stack' }, [
      text(profileText(candidate.field, proposed)),
      current != null && text(t('identity.now', { value: profileText(candidate.field, current) }), 'muted'),
      text(t('proposal.from', { who: originLabel(candidate) }), 'muted'),
    ]),
    el('div', { className: 'span-all' }, check('share', t('identity.shareValue'), false)),
    needsPassphrase && !unlockedPassphrase && passphraseField(true),
  ], async (data, node) => {
    const passphrase = unlockedPassphrase || data.get('passphrase') || undefined;
    if (node.elements.passphrase) node.elements.passphrase.value = '';
    await decideProfileCandidate(candidate, 'approved', data.has('share'), passphrase);
    closeModal();
    if (active === 'review') renderReview();
  }, t('proposal.accept')));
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
  notify(t(outcome === 'approved' ? 'saved.accepted' : 'saved.rejected'));
}
