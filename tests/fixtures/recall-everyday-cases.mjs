/**
 * Everyday questions about the entries of `recall-cases.mjs`, written before the ranking changes that
 * they check, by someone who knew the search code. The questions about API keys and vacation days have been
 * used for tuning since then.
 */
export const everydayCases = [
  { q: 'where do we keep api keys', expect: 'env-secrets' },
  { q: 'is there a limit on how many times someone can try to sign in', expect: 'rate-login' },
  { q: 'why does the list show outdated results while typing', expect: 'react-effect' },
  { q: 'do we add tax on invoices for german customers', expect: 'invoice-vat' },
  { q: 'json gets mangled when I call a program from powershell', expect: 'ps-quotes' },
  { q: 'how accurate is the turkish transcription', expect: 'whisper-tr' },
  { lang: 'tr', q: 'animasyon süresi en fazla ne kadar olmalı', expect: 'motion-short' },
  { lang: 'tr', q: 'resimler yüklenirken sayfa zıplıyor', expect: 'img-size' },
  { lang: 'tr', q: 'erişim tokenlarını nerede saklıyoruz', expect: 'token-memory' },
  { lang: 'tr', q: 'geri yükleme testini ne zaman yapıyoruz', expect: 'restore-drill' },
  { lang: 'tr', q: 'testler gece yarısı patlıyor', expect: 'flaky-clock' },
  { lang: 'tr', q: 'staging sunucusuna vpn olmadan girilir mi', expect: 'staging-url' },
  { q: 'how many vacation days do I have left', expect: null },
  { q: 'which email provider sends our newsletters', expect: null },
  { q: 'where is the logo file for the landing page', expect: null },
  { lang: 'tr', q: 'ofisin adresi ne', expect: null },
  { lang: 'tr', q: 'müşteri destek hattı kaçta açılıyor', expect: null },
  { lang: 'tr', q: 'yazıcıya nasıl bağlanıyorum', expect: null },
];

/** Questions without a subject. No entry can be the answer, so recall must not name one. The word lists were tuned on these. */
export const subjectlessQuestions = [
  'what should we use', 'why', 'how does it work', 'what do we do here', 'which one', 'what is this', 'how do I do that', 'and then what',
  'can you help me with this', 'what happens next', 'is it ok', 'tell me more',
  'ne yapmalıyım', 'bunu nasıl yaparız', 'neden', 'hangisi', 'bu nasıl çalışıyor', 'burada ne yapıyoruz', 'ne kullanmalıyız', 'nasıl olacak',
  'şimdi ne yapacağız', 'bunun sebebi ne', 'hangisini seçmeliyim', 'ne zaman',
];

/** One shared word in a longer question is not an answer. Written before the rule for that; the word lists were adjusted on them afterwards. */
export const confidenceCases = [
  { q: 'what is the guest password for the projector', expect: null },
  { q: 'how many parking days are included', expect: null },
  { q: 'where should we begin', expect: null },
  { q: 'when do we start the marketing campaign', expect: null },
  { q: 'which airline do we fly with on friday', expect: null },
  { lang: 'tr', q: 'kiler şifresi kaç haneli', expect: null },
  { lang: 'tr', q: 'nereden başlıyoruz', expect: null },
  { q: 'where do we keep our secrets', expect: 'env-secrets' },
  { q: 'how do we keep credentials out of git', expect: 'env-secrets' },
  { q: 'how long do we keep backups', expect: 'backup-where' },
  { q: 'how do I start the browser tests', expect: 'browser-tests' },
  { lang: 'tr', q: 'API anahtarlarını nerede tutuyoruz', expect: 'env-secrets' },
  { lang: 'tr', q: 'gizli anahtarı nereye koyuyoruz', expect: 'env-secrets' },
];
