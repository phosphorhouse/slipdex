import { foldTurkish } from './contracts.mjs';

/**
 * Query understanding for recall, without a model or a dependency.
 *
 * A question such as "yedekleri nereye alıyoruz" becomes a list of concepts. Every concept carries the
 * terms that may stand for it in a stored entry (the word itself, its stem, and equivalents from a small
 * developer glossary in English and Turkish), each with a weight. The store finds candidates with FTS5 and
 * scores them with `matchConcepts`. All text here is already folded by `foldTurkish` (lowercase ASCII for
 * Turkish letters).
 */

const ENGLISH_FILLERS = [
  'a', 'about', 'after', 'again', 'all', 'also', 'always', 'am', 'an', 'and', 'any', 'anything', 'are', 'as', 'at',
  'avoid', 'ban', 'be', 'been', 'before', 'being', 'both', 'but', 'by', 'can', 'could', 'did', 'do', 'does', 'doing', 'done', 'dont',
  'each', 'every', 'for', 'from', 'get', 'got', 'had', 'has', 'have', 'he', 'her', 'here', 'his', 'how', 'i', 'if', 'in', 'into',
  'is', 'it', 'its', 'just', 'less', 'let', 'like', 'made', 'make', 'many', 'may', 'me', 'more', 'much', 'must', 'my', 'need',
  'never', 'no', 'not', 'of', 'on', 'once', 'only', 'or', 'our', 'out', 'over', 'per', 'please', 'prefer', 'she', 'should', 'so', 'some', 'such',
  'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'to', 'too', 'under', 'us', 'use',
  'used', 'using', 'very', 'via', 'want', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'whose', 'why',
  'will', 'with', 'would', 'you', 'your',
];
const TURKISH_FILLERS = [
  'acaba', 'ama', 'ben', 'bir', 'biz', 'bu', 'bunu', 'cok', 'da', 'daha', 'de', 'diye', 'en', 'gibi', 'hangi',
  'hangisi', 'icin', 'ile', 'ise', 'kac', 'kadar', 'ki', 'kim', 'mi', 'misin', 'miyim', 'miyiz', 'mu', 'muyum',
  'muyuz', 'nasil', 'ne', 'neden', 'nerede', 'nereden', 'nereye', 'neydi', 'nicin', 'niye', 'olan', 'olarak', 'sen',
  'siz', 'su', 'var', 've', 'veya', 'ya', 'yok', 'yoksa', 'gerek', 'gerekir', 'lazim', 'kullaniyoruz', 'kullaniyorduk',
  'kullanmaliyim', 'kullanalim', 'kullanayim', 'yapiyoruz', 'yapmaliyim', 'yapalim', 'yapayim', 'ediyoruz', 'etmeliyim',
  'bugun', 'simdi', 'olsun', 'olmali', 'istiyorum', 'istiyorduk', 'bunun', 'buna', 'bunlar', 'bunlari', 'sunu', 'burada', 'nedir', 'hangisini', 'sonra',
];
export const QUERY_FILLERS = new Set([...ENGLISH_FILLERS, ...TURKISH_FILLERS]);
// Turkish verbs that only carry the grammar of a question ("yaparız", "kullanılacak", "veriyor"), in any person or tense.
const TURKISH_LIGHT_VERB = /^(?:yap|ed|et|ol|kullan|ver)(?:[iu]l[iu]r$|[ae]r$|[aeu]r[iu]z$|[iu]r$|[iu]r[iu][mz]$|(?:[iu]l)?(?:m?[iu]yor|acag|eceg|acak|ecek|mali|meli|sak|sek|abil|ebil))/;
// Real words that name no subject. They count a little next to other words, but a question made only of them has no answer.
const VAGUE_WORDS = new Set([
  'work', 'one', 'thing', 'something', 'everything', 'way', 'happen', 'next', 'help', 'tell', 'know', 'think', 'mean', 'look', 'see', 'say',
  'going', 'try', 'time', 'now', 'first', 'last', 'best', 'better', 'good', 'right', 'ok', 'okay', 'sure', 'other', 'else', 'same', 'possible',
  'start', 'begin', 'keep', 'put',
  'zaman', 'sey', 'seyi', 'seyler', 'sebep', 'yardim', 'dogru', 'iyi', 'baska', 'ayni', 'tamam', 'mumkun', 'yer', 'basla', 'tut',
  'calis', 'calisir', 'secmeliyim', 'secmeliyiz', 'secelim', 'oldu', 'olmus', 'anlat', 'soyle',
]);
// Shorter fillers and these three are also English words or parts of names, apart from the question particle and a few more.
const TURKISH_CUES = new Set([
  'mi', 'mu', 'ne', 'bu', 've', ...TURKISH_FILLERS.filter((word) => word.length > 2 && !['ben', 'var', 'sen'].includes(word)),
]);

/**
 * Words that mean the same thing in a developer's notes. One group per line; a two-word item is a phrase.
 * Keep entries general. A term that only helps one stored entry belongs in the tags of that entry.
 *
 * A group holds one meaning. A word with two meanings goes into two groups ("islem" is a process or a
 * transaction, and those two are not the same). A question mark says that developers often mean something
 * else by the word ("image" may be a Docker image), so a link from or to it is only a hint.
 */
const GLOSSARY = [
  ['backup', 'yedek', 'yedekleme', 'snapshot?', 'dump'],
  ['restore', 'recovery', 'geri yukleme', 'kurtarma'],
  ['database', 'db', 'veritabani', 'veritaban', 'veri tabani'],
  ['password', 'passphrase', 'sifre', 'parola'],
  ['secret', 'credential', 'gizli?', 'gizli anahtar', 'api key', 'api anahtar'],
  ['login', 'signin', 'sign in', 'giris', 'oturum?', 'oturum ac'],
  ['session', 'oturum'],
  ['auth', 'authentication', 'kimlik dogrulama', 'oturum?'],
  ['token', 'jeton', 'belirtec'],
  ['encrypt', 'encryption', 'sifreleme'],
  ['security', 'guvenlik'],
  ['permission', 'yetki', 'izin?'],
  ['deploy', 'release', 'ship', 'publish', 'yayin', 'dagitim'],
  ['release', 'surum'],
  ['production', 'prod', 'canli?', 'yayin'],
  ['rollback', 'roll back', 'undo', 'revert', 'geri al'],
  ['staging', 'test sunucusu'],
  ['server', 'sunucu'],
  ['log', 'gunluk?', 'kayit?'],
  ['delete', 'remove', 'sil', 'silme', 'kaldir'],
  ['error', 'exception', 'failure', 'fail', 'hata'],
  ['bug', 'defect', 'hata', 'sorun'],
  ['fix', 'solution', 'cozum', 'duzelt'],
  ['test', 'sinama'],
  ['slow', 'performance', 'perf', 'yavas', 'performans'],
  ['fast', 'quick', 'hizli', 'cabuk'],
  ['lock', 'busy?', 'kilit'],
  ['index', 'dizin', 'indeks'],
  ['query', 'sorgu'],
  ['table', 'tablo'],
  ['pagination', 'paging', 'paginate', 'page through', 'sayfalama'],
  ['page', 'sayfa'],
  ['endpoint', 'route', 'uc nokta'],
  ['request', 'istek'],
  ['response', 'yanit', 'cevap'],
  ['payment', 'charge?', 'checkout?', 'odeme', 'tahsilat', 'cekim?'],
  ['invoice', 'bill', 'fatura'],
  ['vat', 'tax', 'kdv', 'vergi'],
  ['money', 'currency', 'para', 'tutar'],
  ['price', 'fee', 'tutar', 'ucret', 'fiyat'],
  ['customer', 'client?', 'musteri'],
  ['user', 'kullanici'],
  ['font', 'typeface', 'typography', 'yazi tipi', 'tipografi'],
  ['color', 'colour', 'renk'],
  ['purple', 'violet', 'mor'],
  ['dark', 'koyu', 'karanlik'],
  ['light', 'acik?'],
  ['theme', 'tema'],
  ['button', 'cta', 'dugme', 'buton'],
  ['label', 'etiket'],
  ['icon', 'ikon', 'simge'],
  ['image?', 'picture', 'photo', 'resim', 'gorsel', 'fotograf'],
  ['animation', 'motion', 'transition?', 'animasyon', 'hareket?'],
  ['interface?', 'ui', 'arayuz'],
  ['screen', 'ekran'],
  ['form', 'input?'],
  ['validation', 'validate', 'dogrulama'],
  ['state', 'store?', 'durum'],
  ['cache', 'onbellek'],
  ['memory', 'ram', 'bellek', 'hafiza'],
  ['gpu', 'graphics card', 'video card', 'ekran karti'],
  ['vram', 'video memory', 'ekran karti'],
  ['microphone', 'mic', 'mikrofon'],
  ['recording', 'ses kaydi', 'kayit', 'kaydi'],
  ['audio', 'sound', 'voice', 'ses'],
  ['speech', 'transcribe', 'transcription', 'dictation', 'stt', 'konusma', 'yaziya dok', 'dikte'],
  ['clip?', 'distort', 'patla?', 'cizirti'],
  ['turkish', 'turkce'],
  ['english', 'ingilizce'],
  ['language', 'dil', 'lang'],
  ['letter?', 'character', 'glyph', 'harf', 'karakter'],
  ['uppercase', 'capital?', 'buyuk harf'],
  ['email', 'mail', 'eposta', 'e posta'],
  ['message', 'mesaj', 'ileti'],
  ['summary', 'summarize', 'recap', 'ozet'],
  ['short', 'brief', 'concise', 'kisa'],
  ['formal', 'resmi'],
  ['tone', 'uslup', 'dil?'],
  ['write', 'yaz', 'yazma'],
  ['commit', 'kaydet?'],
  ['pull request', 'pr', 'merge request', 'cekme istegi'],
  ['review', 'inceleme', 'gozden gecir'],
  ['branch', 'dal'],
  ['package', 'dependency', 'library', 'paket', 'bagimlilik', 'kutuphane'],
  ['repository', 'repo'], ['administrator', 'admin'], ['documentation', 'docs'], ['specification', 'spec'],
  ['package manager', 'npm', 'pnpm', 'yarn', 'paket yoneticisi'],
  ['version', 'surum'],
  ['install', 'setup', 'kur', 'kurulum'],
  ['shell', 'terminal', 'console', 'kabuk', 'konsol'],
  ['path', 'yol?'],
  ['file', 'dosya'],
  ['folder', 'directory', 'klasor', 'dizin'],
  ['quote', 'tirnak'],
  ['browser', 'tarayici'],
  ['e2e', 'end to end', 'uctan uca'],
  ['flaky', 'intermittent', 'randomly', 'kararsiz', 'arada bir'],
  ['clock', 'saat'],
  ['time', 'saat', 'zaman'],
  ['date', 'tarih'],
  ['midnight', 'gece yarisi'],
  ['friday', 'cuma'], ['monday', 'pazartesi'], ['tuesday', 'sali'], ['wednesday', 'carsamba'],
  ['thursday', 'persembe'], ['saturday', 'cumartesi'], ['sunday', 'pazar'],
  ['day', 'gun'], ['week', 'hafta'], ['month', 'ay'], ['year', 'yil'],
  ['first', 'ilk', 'birinci'], ['second?', 'ikinci'],
  ['immediately', 'at once', 'right away', 'hemen', 'aninda'],
  ['keep', 'retain', 'sakla'],
  ['process', 'islem'], ['transaction', 'islem'],
  ['schedule', 'calendar', 'takvim'],
  ['meeting', 'toplanti'],
  ['duplicate', 'twice', 'double', 'cift', 'iki kez', 'iki kere', 'tekrar', 'idempotent', 'idempotency'],
  ['retry', 'try again', 'repeat', 'yeniden dene', 'tekrar', 'idempotent', 'idempotency'],
  ['limit', 'quota', 'throttle', 'sinir', 'kota'],
  ['port', 'baglanti noktasi'],
  ['decision', 'karar'],
  ['preference', 'tercih'],
];

const IRREGULAR = new Map(Object.entries({
  kept: 'keep', sent: 'send', wrote: 'write', written: 'write', ran: 'run', lost: 'lose', built: 'build', chose: 'choose',
  chosen: 'choose', broke: 'break', broken: 'break', froze: 'freeze', frozen: 'freeze', hid: 'hide', hidden: 'hide',
  paid: 'pay', spent: 'spend', stuck: 'stick', took: 'take', taken: 'take', thrown: 'throw', threw: 'throw',
}));

const ENGLISH_ENDINGS = [
  ['ations', 'ate'], ['ation', 'ate'], ['ings', ''], ['ing', ''], ['ies', 'y'], ['ied', 'y'], ['sses', 'ss'], ['ches', 'ch'],
  ['shes', 'sh'], ['xes', 'x'], ['ed', ''], ['es', 'e'], ['s', ''], ['ly', ''],
];

const TURKISH_ENDINGS = [
  'iyorsunuz', 'uyorsunuz', 'iyoruz', 'uyoruz', 'iyorum', 'uyorum', 'iyorlar', 'uyorlar', 'iyordu', 'uyordu', 'iyor', 'uyor',
  'maliyim', 'meliyim', 'maliyiz', 'meliyiz', 'mali', 'meli', 'abilir', 'ebilir', 'acagiz', 'ecegiz', 'acak', 'ecek',
  'larimizin', 'lerimizin', 'larimizi', 'lerimizi', 'larimiz', 'lerimiz', 'larindan', 'lerinden', 'larinda', 'lerinde',
  'larini', 'lerini', 'larina', 'lerine', 'larin', 'lerin', 'lardan', 'lerden', 'larda', 'lerde', 'lari', 'leri', 'lara', 'lere', 'lar', 'ler',
  'imizin', 'umuzun', 'imizi', 'umuzu', 'imiz', 'umuz', 'sinin', 'sunun', 'sinda', 'sunda', 'sindan', 'sundan',
  'sini', 'sunu', 'sina', 'suna', 'inin', 'unun', 'inda', 'unda', 'indan', 'undan', 'imin', 'umun', 'imi', 'umu', 'ini', 'unu', 'ina', 'una',
  'mesi', 'masi', 'meyi', 'mayi', 'mek', 'mak', 'ken',
  'daki', 'deki', 'taki', 'teki', 'mizi', 'miz', 'min', 'mun', 'nin', 'nun', 'dan', 'den', 'tan', 'ten', 'lik', 'luk', 'im', 'um', 'in', 'un', 'da', 'de', 'ta', 'te', 'si', 'su', 'yi', 'yu',
  'ya', 'ye', 'na', 'ne', 'ma', 'me', 'li', 'lu', 'la', 'le', 'mi', 'mu', 'an', 'en', 'i', 'u', 'a', 'e',
];
const TURKISH_VERB_ENDING = /yor|[ae]ca[gk]|[ae]ce[gk]|m[ae]l[iu]|bil/;
// Shorter stems are too often a different word ("bugün" is not "bug"), except for these.
const SHORT_TURKISH_STEMS = new Set(['dil', 'mor', 'sil', 'kur', 'yol', 'dal', 'ses', 'yaz', 'kdv', 'tut']);
const TURKISH_HARDENING = new Map([['g', 'k'], ['b', 'p'], ['d', 't']]);
const TURKISH_SOFTENING = new Map([...TURKISH_HARDENING].map(([soft, hard]) => [hard, soft]));

/** Base forms of an English word: "charging" gives "charg" and "charge". */
function englishStems(word) {
  if (IRREGULAR.has(word)) return [IRREGULAR.get(word)];
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return [];
  for (const [ending, replacement] of ENGLISH_ENDINGS) {
    if (!word.endsWith(ending)) continue;
    let stem = word.slice(0, -ending.length);
    if (stem.length < 3 || (ending === 's' && stem.endsWith('s'))) continue;
    if (replacement) return [stem + replacement];
    if (/([bdgmnprt])\1$/.test(stem)) return [stem.slice(0, -1)];
    return ending === 'ing' || ending === 'ings' || ending === 'ed' ? [stem, `${stem}e`] : [stem];
  }
  return [];
}

/** The form of a Turkish noun before a vowel: "yedek" is "yedeg" in "yedeği". Null when the last letter stays. */
function softenedStem(stem) {
  if (stem.length < 4 || !/(?:[aeiou][kpt]|nk)$/.test(stem)) return null;
  return stem.slice(0, -1) + TURKISH_SOFTENING.get(stem.at(-1));
}

/** Successively shorter Turkish stems: "yedeklerimizi" gives "yedek", "kartimin" gives "kart". */
function turkishStems(word) {
  const stems = [];
  let current = word;
  // One vowel may be the whole ending: "çekimi" is "çekim" and not "çek".
  if (word.length >= 6 && /[aeiu]$/.test(word)) stems.push(word.slice(0, -1));
  for (let round = 0; round < 3; round += 1) {
    const ending = TURKISH_ENDINGS.find((item) => current.endsWith(item) && current.length - item.length >= 3);
    if (!ending) break;
    current = current.slice(0, -ending.length);
    stems.push(current);
    const hard = TURKISH_HARDENING.get(current.at(-1));
    if (hard) stems.push(current.slice(0, -1) + hard);
    // The vowel may belong to the noun: "sunucunun" is "sunucu" with "nun", not "sunuc" with "unun".
    if (/^[iu][mn]/.test(ending)) stems.push(current + ending[0]);
    // "patla" loses its last vowel in "patlıyor".
    if (/^[iu]yor/.test(ending)) stems.push(`${current}a`, `${current}e`);
    // The passive adds one more ending to the verb: "saklanıyor" is "sakla", "siliniyor" is "sil".
    if (TURKISH_VERB_ENDING.test(ending)) stems.push(current.replace(/(?:[iu][ln]|(?<=[ae])n)$/, ''));
  }
  // The plural ending is long enough to trust a short stem: "loglar" is "log".
  const plural = /^(.{3})l[ae]r/.exec(word)?.[1];
  return [...new Set(stems)].filter((stem) => stem.length >= 4 || stem === plural || SHORT_TURKISH_STEMS.has(stem));
}

// A hint is too weak for a full match, unless the entry also shares another word with the question.
const HINT_WEIGHT = 0.2;
const GLOSSARY_WORDS = new Map();
const GLOSSARY_PHRASES = [];
for (const group of GLOSSARY) {
  const items = group.map((item) => ({ term: item.replace('?', ''), hint: item.endsWith('?') }));
  for (const { term, hint } of items) {
    const others = items.filter((other) => other.term !== term).map((other) => ({ term: other.term, hint: hint || other.hint }));
    if (term.includes(' ')) GLOSSARY_PHRASES.push({ words: term.split(' '), group: others });
    else GLOSSARY_WORDS.set(term, [...(GLOSSARY_WORDS.get(term) || []), ...others]);
  }
}
GLOSSARY_PHRASES.sort((a, b) => b.words.length - a.words.length);

function wordForms(word) {
  return new Set([word, ...englishStems(word), ...turkishStems(word)]);
}

function isFiller(word) {
  return QUERY_FILLERS.has(word) || TURKISH_LIGHT_VERB.test(word);
}

function phraseAt(tokens, start) {
  return GLOSSARY_PHRASES.find(({ words }) =>
    start + words.length <= tokens.length && words.every((word, offset) => {
      const token = tokens[start + offset];
      if (token === word) return true;
      if (englishStems(token).includes(word)) return true;
      if (word.length < 4 || token.length < 4) return false;
      if (token.startsWith(word) && token.length - word.length <= 6) return true;
      const forms = wordForms(word);
      return [...wordForms(token)].some((form) => forms.has(form));
    }));
}

/**
 * @typedef {{ word: string, terms: Array<{ term: string, weight: number, exact?: boolean, typed?: boolean, softened?: boolean }>, code: boolean, vague?: boolean }} QueryConcept
 * @param {string[]} tokens folded query words, in order
 * @param {{ exactTerms?: Set<string> }} [options] terms such as `cpp` that must never match as a prefix
 * @returns {QueryConcept[]} empty when the question names no subject
 */
export function queryConcepts(tokens, { exactTerms = new Set() } = {}) {
  const looksTurkish = tokens.some((token) => TURKISH_CUES.has(token) || /(?:iyor|uyor|mali|meli)/.test(token));
  const concepts = [];
  const seen = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const phrase = phraseAt(tokens, i);
    const word = tokens[i];
    if (!phrase && (isFiller(word) || seen.has(word))) continue;
    seen.add(word);
    const weights = new Map();
    const add = (term, weight, exact = false) => {
      const known = weights.get(term);
      if (term.length < 2 && term !== word) return;
      if (!known || known.weight < weight) weights.set(term, { term, weight, exact });
      const softened = !exact && (looksTurkish || GLOSSARY_WORDS.has(term)) && softenedStem(term);
      if (softened && !weights.has(softened)) weights.set(softened, { term: softened, weight, softened: true });
    };
    if (phrase) {
      const span = tokens.slice(i, i + phrase.words.length);
      add(phrase.words.join(' '), 0.95);
      for (const { term, hint } of phrase.group) add(term, hint ? HINT_WEIGHT : 0.8);
      // The literal words still count, but one of them alone is weak evidence for the phrase.
      for (const part of span) if (!isFiller(part)) add(part, 0.5);
      concepts.push({ word: span.join(' '), terms: [...weights.values()], code: false });
      i += phrase.words.length - 1;
      continue;
    }
    const code = exactTerms.has(word) || /\d/.test(word);
    add(word, 1, exactTerms.has(word));
    if (tokens.length === 1) weights.get(word).typed = true;
    if (!code) {
      const english = englishStems(word);
      for (const stem of english) add(stem, 0.95);
      const stems = turkishStems(word);
      // A stem that the glossary knows is a real word, also when nothing else in the question looks Turkish.
      stems.forEach((stem, index) => {
        if (looksTurkish || GLOSSARY_WORDS.has(stem)) add(stem, Math.max(0.6, 0.9 - index * 0.1));
      });
      for (const form of [word, ...english, ...stems]) {
        for (const { term, hint } of GLOSSARY_WORDS.get(form) || []) {
          add(term, hint ? HINT_WEIGHT : form === word || english.includes(form) ? 0.8 : 0.75);
        }
      }
    }
    const vague = tokens.length > 1 && [...wordForms(word)].some((form) => VAGUE_WORDS.has(form));
    concepts.push({ word, terms: [...weights.values()], code, vague });
  }
  // "How does it work" asks about nothing in particular. A single word is a keyword and not a question.
  if (concepts.every(({ vague }) => vague)) return [];
  return concepts;
}

// A number at the end is a version: "fts5" and "python3".
const ENGLISH_TAIL = /^(?:\d+|e?s|e?d|ings?|e?rs?|ors?|ly)$/;
// Plural, owner, case and "-ki" or "-dir", in the only order that Turkish allows: "-larimizdaki", but not "-line" or "-name".
const TURKISH_NOUN_TAIL = /^(?:l[iu]$|l[iu][kg]|s[iu]z)?(?:l[ae]r)?(?:[iu]?[mn](?:[iu]z)?|s?[iu])?(?:n?[iu]n|[yn]?[iu]|[yn]?[ae]|n?[dt][ae]n?|(?:y|(?<![iu]))l[ae])?(?:ki|[dt][iu]r)?$/;
// Passive, negation, tense and person: "-lanmiyor", "-ildi", "-meliyiz", "-diginda".
const TURKISH_VERB_TAIL = /^(?:l[ae])?(?:[iu]?[ln]|[dt][iu]r|t)?(?:m[ae]?)?(?:[iu]?yor|m[iu]s|m[ae]z|[aeiu]?r|m[ae]l[iu]|s[ae]|[dt][iu]|y?[iu]p|y?[ae]bil[iu]r)(?:y?[iu][mz]|[mnk]|s[iu]n(?:[iu]z)?|l[ae]r|d[iu])?$/;
const TURKISH_VERBAL_NOUN = /^(?:l[ae])?(?:[iu]?[ln]|[dt][iu]r|t)?(?:m[ae])?(?:m[ae]k?|y?[ae]n|[dt][iu][kg]|y?[ae]c[ae][kg])/;

/** True when `word` is `term` with a grammatical ending, so "tests" and "testleri" for "test" but not "testere". */
function isInflected(term, word) {
  const tail = word.slice(term.length);
  // "Committed" doubles the last letter of "commit".
  if (ENGLISH_TAIL.test(tail) || (tail[0] === term.at(-1) && ENGLISH_TAIL.test(tail.slice(1)))) return true;
  return TURKISH_NOUN_TAIL.test(tail) || TURKISH_VERB_TAIL.test(tail) || TURKISH_NOUN_TAIL.test(tail.replace(TURKISH_VERBAL_NOUN, ''));
}

/** How well one stored word stands for a query term: 1 for the same word, less for a longer word. */
function termFit({ term, typed, exact, softened }, word) {
  if (word === term) return softened ? 0 : 1;
  if (exact || term.length < 3 || !word.startsWith(term)) return 0;
  if (softened && !/[aeiu]/.test(word[term.length])) return 0;
  const extra = word.length - term.length;
  if (term.length === 3 && extra > 2 && !/^l[ae]r/.test(word.slice(3))) return 0;
  // "Login" is not a form of "log", and "bugün" (today) is not a form of "bug".
  const ownMeaning = term.length < 5 && (GLOSSARY_WORDS.has(word) || QUERY_FILLERS.has(word));
  if (!ownMeaning && isInflected(term, word)) return term.length >= 5 ? 0.92 : term.length === 4 ? 0.88 : 0.75;
  // Six equal letters are rarely a coincidence ("config" and "configuration"), four often are ("soft" and "software").
  // Someone who types a single word may not have finished it.
  if (term.length >= 6 || (typed && term.length >= 4)) return 0.8;
  return term.length === 5 ? HINT_WEIGHT : 0;
}

/** Best weight of a concept in an entry, from 0 (absent) to 1 (the exact word). */
export function conceptWeight(concept, words) {
  let best = 0;
  let text = null;
  for (const candidate of concept.terms) {
    const { term, weight } = candidate;
    if (weight <= best) continue;
    if (term.includes(' ')) {
      text ??= ` ${words.join(' ')} `;
      if (text.includes(` ${term}`)) best = weight;
      continue;
    }
    for (const word of words) {
      const fit = termFit(candidate, word) * weight;
      if (fit > best) best = fit;
      if (best >= weight) break;
    }
  }
  return best;
}

/** FTS5 expression that finds every entry in which at least one concept may be present. */
export function conceptMatchExpression(concepts) {
  const parts = new Set();
  for (const { terms } of concepts) {
    for (const { term, exact } of terms) {
      if (term.includes('"')) continue;
      parts.add(!exact && term.length >= 3 ? `"${term}"*` : `"${term}"`);
    }
  }
  return [...parts].slice(0, 160).join(' OR ');
}

function withinEdits(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return false;
  let previous2 = [];
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    let smallest = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, previous2[j - 2] + 1);
      row.push(value);
      if (value < smallest) smallest = value;
    }
    if (smallest > limit) return false;
    previous2 = previous;
    previous = row;
  }
  return previous[b.length] <= limit;
}

/** Stored words that look like a mistyped query word ("pagniation" finds "pagination"). */
export function similarWords(word, vocabulary) {
  if (word.length < 6 || !/^[a-z]+$/.test(word)) return [];
  const limit = word.length >= 9 ? 2 : 1;
  return vocabulary.filter((known) => known.length >= 5 && known[0] === word[0] && withinEdits(word, known, limit)).slice(0, 6);
}

export function searchWords(text) {
  return foldTurkish(text).match(/[\p{L}\p{N}]+/gu) || [];
}
