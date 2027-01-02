import { inspectMessage, isDigitFragment, maskContacts } from './contact-guard.util';

describe('contact guard', () => {
  it.each([
    ['0612345678', 'phone'],
    ['call 06 12 34 56 78', 'phone'],
    ['0-6-1-2-3-4-5-6-7-8', 'phone'],
    ['+212 612-345678', 'phone'],
    ['00212612345678', 'phone'],
    ['٠٦١٢٣٤٥٦٧٨', 'phone'],
    ['0\u200b6\u200b12345678', 'phone'],
    ['zero six one two three four five six seven eight', 'phone'],
    ['zero six 12 34 56 78', 'phone'],
    ['صفر ستة واحد جوج تلاتة ربعة خمسة ستة سبعة تمنية', 'phone'],
    ['cero seis uno dos tres cuatro cinco seis siete ocho', 'phone'],
    ['O6 I2 34 56 78', 'phone'],
    ['me@gmail.com', 'email'],
    ['karim.b at gmail dot com', 'email'],
    ['add me on WhatsApp', 'messaging_app'],
    ['عندك واتساب؟', 'messaging_app'],
    ['whatsaap me', 'messaging_app'],
    ['whtsp', 'messaging_app'],
    ['wsp', 'messaging_app'],
    ['عندك واتصاب', 'messaging_app'],
    ['https://wa.me/212612345678', 'social_or_link'],
    ['see www.my-shop.ma', 'social_or_link'],
    ['my IBAN is MA64 0111', 'bank_details'],
    ['011 780 0000123456789012 34', 'bank_details'],
    ['lets deal outside the app', 'off_platform'],
    ['on peut faire ça hors application', 'off_platform'],
    ['نديرو الخدمة برا التطبيق', 'off_platform'],
    ['trabajemos fuera de la aplicación', 'off_platform'],
    ['págame fuera de la app', 'off_platform'],
    ['we can do it without the app', 'off_platform'],
    ['on fait ça sans application', 'off_platform'],
    ['give me your number', 'off_platform'],
    ['what is your phone number?', 'off_platform'],
    ['I will give you my number tomorrow', 'off_platform'],
    ['donne moi ton numéro', 'off_platform'],
    ['dame tu número', 'off_platform'],
    ['3tini nmrtek', 'off_platform'],
    ['عطيني نمرتك', 'off_platform'],
    ['karim.com', 'social_or_link'],
    ['visit my-site.ma', 'social_or_link'],
    ['fb: karim.b', 'social_or_link'],
    ['find me @karim_b', 'social_or_link'],
    ['zero six douze trente quatre cinquante six soixante dix huit', 'phone'],
    ['zero six quatre vingt douze trente et un vingt deux onze', 'phone'],
    ['oh six twelve thirty four fifty six seventy eight', 'phone'],
    ['06 douze 34 56 78', 'phone'],
    ['pay me directly and avoid the commission', 'off_platform'],
  ])('blocks %s as %s', (text, category) => {
    expect(inspectMessage(text).blocked).toContain(category);
  });

  it.each([
    'I will pay cash when you finish',
    'The job is 300 MAD for 2 hours',
    'Can you come on 2026-12-28 at 10:30?',
    'on 28/12/2026 between 10:00 and 12:30',
    'Address: 24 Rue Tarik, apt 5, Casablanca 20250',
    'The wall is 250 x 300 cm, 4 shelves, 12 screws',
    'I need one or two people and three hours',
    'Prix 1200 dh, 1500 dh ou 1800 dh',
    'Booking 1842 is confirmed',
    'necesito dos personas y tres horas',
    'espero fuera de la casa',
    'I will message you on the app',
    'What is the price?',
    'give me your apartment number please',
    'What is your building number?',
    'donne moi ton adresse',
    'quel est le numéro de la porte',
    'mzyan.ma bghitch ntsenna',
    "D'accord.es-tu disponible demain",
    'twenty five chairs and thirty two plates',
    'vingt cinq personnes, trente deux chaises',
    'entre cent cinquante et deux cents dirhams',
    'My phone is off, write here',
    'I am outside the building',
    'Bring the insulation for the pipes',
    'شكرا، غادي نجي مع العشرة',
    'https://latache.com/en/services',
  ])('allows %s', (text) => {
    expect(inspectMessage(text).blocked).toEqual([]);
  });

  it('sends unclear messages for a second look without blocking them', () => {
    expect(inspectMessage('call me on the way')).toEqual({ blocked: [], suspicious: true });
    expect(inspectMessage('See you tomorrow')).toEqual({ blocked: [], suspicious: false });
  });

  it('recognises pieces of a split number', () => {
    expect(isDigitFragment('0612')).toBe(true);
    expect(isDigitFragment('six seven')).toBe(true);
    expect(isDigitFragment('I need 2 people for the garden')).toBe(false);
  });

  it('masks contacts but keeps ordinary text', () => {
    expect(maskContacts('me@x.com or 06 12 34 56 78')).toBe('[email hidden] or [number hidden]');
    expect(maskContacts('28/12/2026 at 10:00, or 2026-12-28 10:00')).toBe('28/12/2026 at 10:00, or 2026-12-28 10:00');
    expect(maskContacts('On 2026-12-28 for 300 MAD')).toBe('On 2026-12-28 for 300 MAD');
  });
});
