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

  it.each([
    'https://maps.app.goo.gl/AbCdEf12345GhiJk6',
    'Here is my house: https://maps.app.goo.gl/AbCdEf12345GhiJk6?g_st=iw thanks',
    'https://goo.gl/maps/AbCdEf12345',
    'https://www.google.com/maps?q=33.5731,-7.5898',
    'https://maps.google.com/?q=33.573110,-7.589843',
    'https://maps.google.com/maps?q=33.573110%2C-7.589843&z=17&hl=fr',
    'https://www.google.com/maps/place/Rue+Ibn+Batouta,+Casablanca/@33.5731104,-7.5898434,17z/data=!3m1!4b1!4m6!3m5!1s0xda7d282e4bd6ef3:0x1b2c3d4e5f607182!8m2!3d33.5731104!4d-7.5898434!16s%2Fg%2F11c5?entry=ttu',
    'https://www.google.co.ma/maps/dir//33.5731104,-7.5898434',
    'https://maps.google.com/maps?cid=1234567890123456789',
    '33.573110, -7.589843',
    '33.57311023456789, -7.58984312345678',
    'my place is 31.6295,-7.9811 second floor',
    `33°34'23.2"N 7°35'23.4"W`,
  ])('allows a shared location: %s', (text) => {
    expect(inspectMessage(text).blocked).toEqual([]);
  });

  it.each([
    ['https://www.google.com/maps/search/0612345678', 'phone'],
    ['https://www.google.com/maps?q=06+12+34+56+78', 'phone'],
    ['https://www.google.com/maps/place/06%2012%2034%2056%2078', 'phone'],
    ['https://maps.app.goo.gl/0612345678', 'phone'],
    ['https://maps.app.goo.gl/AbCdEf#0612345678', 'phone'],
    ['https://www.google.com/maps/search/whatsapp+me', 'messaging_app'],
    ['https://www.google.com/maps/search/karim@gmail.com', 'email'],
    ['https://maps.app.goo.gl/AbCdEf123 call 0612345678', 'phone'],
    ['33.573110, -7.589843 call 0612345678', 'phone'],
    ['06.1234, 56.78', 'phone'],
    ['https://www.google.com/url?q=https://wa.me/212612345678', 'social_or_link'],
    ['https://docs.google.com/forms/d/abc', 'social_or_link'],
    ['https://google.com/maps.evil', 'social_or_link'],
    ['https://google.com.evil.com/maps', 'social_or_link'],
    ['https://mygoogle.com/maps', 'social_or_link'],
    ['https://google.com@evil.com/maps', 'social_or_link'],
    ['https://evil.com/?u=https://maps.app.goo.gl/AbCdEf', 'social_or_link'],
    ['https://goo.gl/AbCdEf', 'social_or_link'],
  ])('a location is no way around the rules: %s', (text, category) => {
    expect(inspectMessage(text).blocked).toContain(category);
  });

  it('does not take a number written as a position for a real one', () => {
    expect(inspectMessage('33.0612345678, -7.5898').suspicious).toBe(true);
    expect(inspectMessage('33.573110, -7.589843')).toEqual({ blocked: [], suspicious: false });
  });
});
