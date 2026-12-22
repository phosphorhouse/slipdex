/**
 * One stored entry, one question, and how sure recall may be: 'full' must find the entry, 'none' must
 * return nothing, 'partial' may return it only as a partial match.
 */
export const reportedCases = [
  { memory: 'An operating system process', q: 'Which transaction?', match: 'none' },
  { memory: 'A software testing pipeline', q: 'What about soft drinks?', match: 'none' },
  { memory: 'Sunucuları yeniden başlat', q: 'Sunucudan mı?', match: 'full' },
];

/** Written before the change that they check, by someone who knew the search code. Their results were seen while the rules were adjusted. */
export const unseenMeaningCases = [
  { memory: 'The HTTP client gives up after five seconds.', q: 'Who is our biggest customer?', match: 'none' },
  { memory: 'Git checkout needs a clean working tree.', q: 'Which payment provider did we pick?', match: 'none' },
  { memory: 'Docker images are rebuilt every night.', q: 'Where are the holiday photos?', match: 'none' },
  { memory: 'The portfolio shows six projects.', q: 'Which port is open?', match: 'none' },
  { memory: 'Format numbers with a thin space.', q: 'Does the form need a captcha?', match: 'none' },
  { memory: 'Every TypeScript interface starts with a capital.', q: 'How bright is the screen?', match: 'none' },
  { memory: 'JavaScript files use two spaces.', q: 'Is Java installed?', match: 'none' },
  { memory: 'The program prints its version.', q: 'What is on the schedule?', match: 'none' },
  { memory: 'A tablet shows two columns.', q: 'Which table is the largest?', match: 'none' },
  { memory: 'Passwords are hashed with Argon2id.', q: 'what is the alarm password for the garage', match: 'partial' },
  { memory: 'Logs are deleted after 14 days.', q: 'how many sick days did I take', match: 'partial' },
  { memory: 'Committed files are formatted first.', q: 'When do we commit?', match: 'full' },
  { memory: 'Deployments run from the main branch.', q: 'How do we deploy?', match: 'full' },
  { memory: 'Every transaction is written to the ledger.', q: 'İşlemler nerede tutuluyor?', match: 'full' },
  { memory: 'Background processes stop after an hour.', q: 'işlemler ne kadar sürüyor', match: 'full' },
  { memory: 'The server restarts at night.', q: 'Sunucunun saati kaç?', match: 'full' },
  { memory: 'Testere atölyede duruyor.', q: 'Test nasıl yapılıyor?', match: 'none' },
  { memory: 'Kartal logosu mavi olacak.', q: 'Kart nerede?', match: 'none' },
  { memory: 'Programın adı kısa olmalı.', q: 'Takvimde ne var?', match: 'none' },
  { memory: 'Yolcu listesi her sabah gelir.', q: 'Dosya yolu nedir?', match: 'none' },
  { memory: 'Sunucu şifresi kasada duruyor.', q: 'evdeki modemin şifresi ne', match: 'partial' },
  { memory: 'Kitabın ikinci baskısı mayısta çıkıyor.', q: 'Kitaplar nerede?', match: 'full' },
  { memory: 'Müşterinin rengi lacivert.', q: 'Hangi renkler var?', match: 'full' },
  { memory: 'Yedeği dış diske al.', q: 'Yedekler nerede?', match: 'full' },
  { memory: 'Kapının kilidi değişti.', q: 'Kilitler nerede?', match: 'full' },
  { memory: 'Raporları cuma günü gönder.', q: 'Rapordan mı?', match: 'full' },
  { memory: 'Takvimi her pazartesi güncelle.', q: 'Takvimde mi?', match: 'full' },
  { memory: 'Veritabanındaki adlar küçük harfle yazılır.', q: 'Veritabanlarında mı?', match: 'full' },
  { memory: 'Depolardaki dosyaları temizle.', q: 'Depodaki mi?', match: 'full' },
];

/** Ask each question about its own entry, in a vault that holds nothing else, and return the ones that went wrong. */
export function meaningMisses(store, list) {
  const ctx = { actor: 'human', sessionId: 'recall-meaning', harness: 'cli' };
  return list.flatMap(({ memory, q, match }, index) => {
    const vault = `project:meaning-${index}`;
    store.rememberSlip({ vault, kind: 'fact', domain: 'notes', text: memory }, ctx);
    const found = store.recallSlips(q, { vault, noTouch: true }).hits[0]?.match || 'none';
    const right = found === match || (match === 'partial' && found === 'none');
    return right ? [] : [{ memory, q, expected: match, found }];
  });
}
