/**
 * Deterministic detection of attempts to move a customer/Tasker relationship off
 * the platform. Pure functions: no I/O, safe to run on every message.
 *
 * Cash is an allowed payment method on Latache, so "cash" alone is never a violation,
 * and addresses are needed to do the job.
 */
export type GuardCategory =
  | 'phone'
  | 'email'
  | 'messaging_app'
  | 'social_or_link'
  | 'bank_details'
  | 'off_platform';

export interface GuardResult {
  /** Certain violations: the message must not be delivered. */
  blocked: GuardCategory[];
  /** Not certain: worth a second look by the model. */
  suspicious: boolean;
}

const ALLOWED_LINK_HOSTS = ['latache.com', 'latâche.com', 'xn--latche-yta.com', 'latache-web.vercel.app'];

const DIGIT_WORDS: Record<string, string> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  un: '1', une: '1', deux: '2', trois: '3', quatre: '4', cinq: '5', sept: '7', huit: '8', neuf: '9',
  cero: '0', uno: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7', ocho: '8', nueve: '9',
  sfer: '0', sifr: '0', wahed: '1', wahd: '1', jouj: '2', juj: '2', zouj: '2', tlata: '3', tleta: '3', rb3a: '4', arb3a: '4',
  khamsa: '5', khmsa: '5', setta: '6', stta: '6', sab3a: '7', seb3a: '7', tmnya: '8', tmenya: '8', ts3oud: '9', tes3oud: '9', tse3ud: '9',
  صفر: '0', زيرو: '0', واحد: '1', جوج: '2', زوج: '2', اثنان: '2', تلاتة: '3', ثلاثة: '3', ربعة: '4', اربعة: '4',
  خمسة: '5', ستة: '6', سبعة: '7', تمنية: '8', ثمانية: '8', تسعود: '9', تسعة: '9',
};

/** Ten and above, as used when a phone number is read out in pairs. */
const NUMBER_WORDS: Record<string, number> = {
  dix: 10, onze: 11, douze: 12, treize: 13, quatorze: 14, quinze: 15, seize: 16, vingt: 20, trente: 30, quarante: 40, cinquante: 50, soixante: 60,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
};

const PHONE_PATTERNS = [
  /(?:\+|00)\d{9,14}/, // international
  /(?<!\d)0[5-8]\d{8}(?!\d)/, // Moroccan national
  /(?<!\d)212[5-8]\d{8}(?!\d)/, // Moroccan without the plus
  /(?<!\d)[67]\d{8}(?!\d)/, // Moroccan mobile without the leading zero
];

const EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/;
const SPELLED_EMAIL_PATTERN =
  /[a-z0-9._-]{2,}\s*(?:\(at\)|\[at\]|\bat\b|arobase|@)\s*(?:gmail|hotmail|outlook|yahoo|icloud|live|proton(?:mail)?)\b/;

// \b does not work on Arabic letters, so those alternatives are matched as plain text.
const APP_PATTERN =
  /\b(?:what'?s?\s?app|wh?ats+a+p+|w(?:h?ts|s)p|watsap+|wats\s?app|whats\s?up\s+(?:number|num|me)|wtsp|wtsap+|telegrame?|viber|signal\s+(?:app|number|me)|snap\s?chat|messenger|instagram|insta|facebook|tik\s?tok|skype)\b|واتساب|واتصاب|واتس\s?اب|واتس|وتساب|(?<![\u0600-\u06ff])وتس(?![\u0600-\u06ff])|تيليغرام|تلغرام|تليجرام|انستغرام|انستا|فيسبوك|ماسنجر|سناب/;

const BANK_PATTERN = /\b(?:iban|swift|bic)\b.{0,40}\d{4}|\bma\d{2}\d{16,24}\b|(?<!\d)\d{24}(?!\d)/;
const CARD_PATTERN = /(?<!\d)\d{15,16}(?!\d)/;

const OFF_PLATFORM_PATTERN = new RegExp(
  [
    String.raw`\b(?:pay|paid|deal|work|book|settle|arrange|transfer)\b.{0,30}\b(?:outside|off|without|avoid)\b.{0,15}\b(?:app|platform|site|website|latache)\b`,
    String.raw`\b(?:outside|off)\s+(?:of\s+)?(?:the\s+)?(?:app|platform|latache)\b`,
    String.raw`\b(?:avoid|skip|save)\b.{0,15}\b(?:commission|platform fee|app fee)\b`,
    String.raw`\bwithout\s+(?:using\s+)?(?:the\s+)?(?:app|platform|latache)\b`,
    String.raw`\bsans\s+(?:l['’\s]?\s?|la\s+)?(?:app|appli|application|plateforme|latache)\b`,
    String.raw`\b(?:hors|sans\s+passer\s+par|en\s+dehors\s+de)\b.{0,12}(?:app(?:lication|li)?|plateforme|site|latache)\b`,
    String.raw`\b(?:fuera\s+de|sin\s+pasar\s+por)\s+(?:la\s+|el\s+)?(?:app|aplicaci[oó]n|plataforma|sitio|web|latache)(?!\p{L})`,
    String.raw`\b(?:bla|blach|berra|bra)\b.{0,12}\b(?:app|application|platform|latache)\b`,
    String.raw`(?:برا|خارج|بلا|بدون)\s.{0,10}(?:التطبيق|ابليكاسيون|الابليكاسيون|المنصة|لاطاش|الموقع)`,
  ].join('|'),
  'u',
);

/** Asking for, or offering, a way to talk elsewhere. "Your" or "my" is required: "give me your apartment number" is fine. */
const CONTACT_REQUEST_PATTERN = new RegExp(
  [
    String.raw`\b(?:give|send|share|text|tell|drop|have|get|want|need|take|save|what(?:'s| is|s))\b.{0,12}\b(?:your|ur|my)\s+(?:(?:phone|mobile|cell|personal|private|tel(?:ephone)?)\s+)?(?:number|phone|contact|contacts|e-?mail)\b(?!\s+(?:of|is\s+off))`,
    String.raw`\b(?:donne|donner|donnez|envoie|envoyer|envoyez|passe|passer|passez|partage\p{L}*|laisse|laisser|laissez|prends|prenez|voici|veux|voudrais|avoir|c'est\s+quoi|quel\s+est)\b.{0,12}\b(?:ton|votre|mon)\s+(?:num[eé]ro|tel|t[eé]l[eé]phone|contact|e-?mail)(?!\p{L}|\s+d['e])`,
    String.raw`\b(?:dame|deme|p[aá]same|env[ií]ame|te\s+(?:doy|paso|mando)|cu[aá]l\s+es)\b.{0,8}\b(?:tu|su|mi)\s+(?:n[uú]mero|tel[eé]fono|contacto|correo|m[oó]vil)(?!\p{L}|\s+de)`,
    String.raw`\b(?:3tini|a3tini|3tik|n3tik|sift|sifet|seft|chhal|chno)\b.{0,10}\b(?:n[ei]?mr|numero|ra9m|rakm|tel)\w*`,
    String.raw`(?:عطيني|اعطيني|اعطني|نعطيك|عطيك|اعطيك|صيفط|ارسل|شنو|ما هو).{0,10}(?:نمر(?:ة|تك|تي)|رقمك|رقمي|رقم\s+(?:هاتفك|هاتفي|الهاتف|التيليفون|التليفون))`,
  ].join('|'),
  'u',
);

const HINT_PATTERN =
  /\b(?:my\s+(?:number|phone|contact)|phone\s+number|call\s+me\s+on|text\s+me|dm\s+me|mon\s+num(?:e|é)ro|num(?:e|é)ro\s+de\s+t(?:e|é)l|appelle[sz]?[- ]moi\s+(?:au|sur)|nmra|nemra|numero|ra9m|rakm)\b|نمرة|نمرتي|رقمي|رقم الهاتف|الرقم ديال/;

const unique = <T>(values: T[]): T[] => [...new Set(values)];

/** Folds look-alikes so the patterns only need to know one spelling. */
export const normalizeForGuard = (text: string): string =>
  text
    .normalize('NFKC')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u00ad]/g, '')
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[أإآ]/g, 'ا')
    .replace(/[\u064b-\u0652\u0640]/g, '')
    .toLowerCase();

/** "06 12-34.56(78)" -> "0612345678". Dates, times and prices are removed first. */
const compactDigits = (normalized: string): string =>
  normalized
    // "O6 I2": letters typed in place of digits.
    .replace(/\bo(?=\d)/g, '0')
    .replace(/\b[il](?=\d\b)/g, '1')
    .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:t[\d:.]+z?)?\b/g, ' date ')
    .replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]20\d{2}\b/g, ' date ')
    .replace(/\b\d{1,2}[:h]\d{2}\b/g, ' time ')
    .replace(/\b\d+(?:[.,]\d+)?\s?(?:mad|dhs?|dirhams?|درهم|usd|eur|€|\$|%|m2|cm|mm|kg|km)(?![a-z])/g, ' amount ')
    .replace(/(?<=\d)[\s().\-_/*,|•·]{1,4}(?=\d)/g, '');

/** Turns runs of spelled numbers ("zero six douze trente quatre") into real digits. */
const spelledDigits = (normalized: string): string => {
  const runs: string[] = [];
  let run = '';
  let words = 0;
  let tens = 0; // "trente", waiting for a possible "quatre"
  let previous = '';
  const settle = (): void => {
    if (tens) run += String(tens);
    tens = 0;
  };
  const flush = (): void => {
    settle();
    // One word is enough inside a long run: "06 douze 34 56 78".
    if (words >= 2 || (words === 1 && run.length >= 9)) runs.push(run);
    run = '';
    words = 0;
  };
  for (const token of normalized.split(/[\s,.\-_/]+/)) {
    const digit = DIGIT_WORDS[token];
    const value = NUMBER_WORDS[token];
    if (digit !== undefined) {
      if (tens && digit !== '0') {
        run += String(tens + Number(digit));
        tens = 0;
      } else {
        settle();
        run += digit;
      }
      words += 1;
    } else if (value !== undefined) {
      if (token === 'vingt' && previous === 'quatre' && run.endsWith('4')) {
        run = run.slice(0, -1);
        tens = 80;
      } else if ((tens === 60 || tens === 80) && value < 20) tens += value;
      else {
        settle();
        tens = value;
      }
      if (tens % 10 !== 0) settle();
      words += 1;
    } else if (/^\d{1,4}$/.test(token)) {
      settle();
      run += token;
    } else if (!(tens && (token === 'et' || token === 'y'))) flush();
    previous = token;
  }
  flush();
  return runs.join(' ');
};

const hasForeignLink = (normalized: string): boolean => {
  const links = normalized.match(
    /(?:https?:\/\/|www\.)[^\s]+|\b(?:wa\.me|t\.me|bit\.ly|m\.me|fb\.com|instagram\.com|facebook\.com)\b[^\s]*/g,
  );
  // "karim.com", "@karim_b", "fb: karim". "ma" is also Darija for "not", so ".ma" counts only at the end of a word group.
  const bare = normalized.match(/(?<![\w@.-])[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:(?:com|net|org|fr|io|info|shop|es)(?![\w-])|ma(?=\/|\s*$))/g);
  if (/(?<![\w.])@[a-z][a-z0-9_.]{2,}/.test(normalized) || /\b(?:fb|ig|tg|insta)\s?[:=]\s?[a-z0-9_.@]{3,}/.test(normalized)) return true;
  return [...(links ?? []), ...(bare ?? [])].some((link) => {
    const host = link.replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0] ?? '';
    return !ALLOWED_LINK_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  });
};

const GOOGLE_HOST = /^(?:www\.|maps\.)?google\.(?:com|co\.ma|co\.uk|fr|es|be|nl|de|it|ca)$/;

/**
 * A position in or around Morocco, as copied from a map: "33.573110, -7.589843".
 * 9 to 12 decimals are left out on purpose: that is where a phone number would fit.
 */
const COORDINATES = /(?<![\d.])(?:2\d|3[0-6])\.(?:\d{4,8}|\d{13,17})\s*[,;،\s]\s*-(?:\d|1[0-7])\.(?:\d{4,8}|\d{13,17})(?![\d.])/g;

/** What a person can read in a Google Maps link, or null for any other link (Google redirects and forms too). */
const readableMapsLink = (link: string): string | null => {
  try {
    const url = new URL(link.startsWith('http') ? link : `https://${link}`);
    const isMap =
      url.hostname === 'maps.app.goo.gl' ||
      (url.hostname === 'goo.gl' && url.pathname.startsWith('/maps/')) ||
      (GOOGLE_HOST.test(url.hostname) &&
        (/^\/maps(?:\/|$)/.test(url.pathname) || (url.hostname.startsWith('maps.') && url.pathname === '/')));
    if (!isMap || url.username || url.port) return null;
    return decodeURIComponent(`${url.pathname} ${url.search} ${url.hash}`.replace(/\+/g, ' '))
      .replace(/\bdata=![^\s/?&]*/g, ' ')
      .replace(/\b0x[0-9a-f]+\b/g, ' ')
      .replace(/\bcid=\d{15,20}\b/g, ' ');
  } catch {
    return null;
  }
};

/** Sharing where the job is, is allowed. Any text inside the link stays, so a number hidden there is still found. */
const withoutLocations = (normalized: string): string =>
  normalized
    .replace(/(?<![\w@.-])(?:https?:\/\/)?[a-z.]*(?:google\.|goo\.gl)[^\s]*/g, (link) => {
      const readable = readableMapsLink(link);
      return readable === null ? link : ` ${readable} `;
    })
    .replace(COORDINATES, ' location ');

/** True when a message is little more than digits, i.e. may be one piece of a split number. */
export const isDigitFragment = (text: string): boolean => {
  const normalized = normalizeForGuard(text);
  const digits = normalized.replace(/\D/g, '').length + spelledDigits(normalized).length;
  const letters = normalized.replace(/[^\p{L}]/gu, '').length;
  return digits >= 2 && normalized.length <= 40 && (letters <= 3 || spelledDigits(normalized).length >= 2);
};

export const inspectMessage = (text: string): GuardResult => {
  const normalized = withoutLocations(normalizeForGuard(text));
  const compact = compactDigits(normalized);
  const spelled = spelledDigits(normalized);
  const blocked: GuardCategory[] = [];

  if (BANK_PATTERN.test(normalized) || BANK_PATTERN.test(compact) || CARD_PATTERN.test(compact)) blocked.push('bank_details');
  else if (PHONE_PATTERNS.some((pattern) => pattern.test(compact)) || spelled.split(' ').some((run) => run.length >= 8)) {
    blocked.push('phone');
  }
  if (EMAIL_PATTERN.test(normalized) || SPELLED_EMAIL_PATTERN.test(normalized)) blocked.push('email');
  if (APP_PATTERN.test(normalized)) blocked.push('messaging_app');
  if (hasForeignLink(normalized)) blocked.push('social_or_link');
  if (OFF_PLATFORM_PATTERN.test(normalized) || CONTACT_REQUEST_PATTERN.test(normalized)) blocked.push('off_platform');

  const scatteredDigits = compact.replace(/\D/g, '').length + spelled.replace(/\s/g, '').length;
  return {
    blocked: unique(blocked),
    suspicious: blocked.length === 0 && (HINT_PATTERN.test(normalized) || scatteredDigits >= 8),
  };
};

/** Removes contact and card/bank numbers before text is stored for review or shown to a user. */
export const maskContacts = (text: string): string =>
  text
    .replace(/[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi, '[email hidden]')
    .replace(/(?:https?:\/\/|www\.|wa\.me|t\.me)[^\s]+/gi, (link) => (hasForeignLink(link.toLowerCase()) ? '[link hidden]' : link))
    .replace(/\+?[\d٠-٩](?:[\s().\-_/]{0,3}[\d٠-٩]){7,}/g, (run) =>
      /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]20\d{2})(?:\s\d{1,2})?$/.test(run) ? run : '[number hidden]',
    );
