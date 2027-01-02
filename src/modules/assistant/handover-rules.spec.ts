import { asksForPerson, isUrgent } from './handover-rules';

describe('handover rules', () => {
  it.each([
    'He threatened me', 'the tasker stole my phone', 'he assaulted me', 'I feel unsafe', 'I was robbed', 'he hit me', 'He touched me', 'this is fraud',
    "il m'a volé", "on m'a volé mon téléphone", 'elle a été volée', "il m'a menacé", "il m'a agressé", 'harcèlement', "c'est une arnaque", "il m'a frappé", 'il ma vole',
    'me robó el teléfono', 'me amenazó', 'es una estafa', 'me siento en peligro', 'me golpeó',
    'sre9 liya telephone', 'hddedni', 'nssab', 'drebni', 'khayfa mno', 'khayf mn had tasker',
    'سرق ليا التليفون', 'هددني', 'كيهددني', 'ضربني', 'هذا تهديد', 'نصب عليا', 'هاد المعلم نصاب', 'تعرضت للنصب', 'بغيت نعيط للبوليس',
  ])('treats "%s" as urgent', (message) => expect(isUrgent(message)).toBe(true));

  it.each([
    'talk to a human', 'talk to someone please', 'can I speak with an agent', 'agent please', 'customer service please', 'I want a human', 'connect me to your support team',
    "je veux parler à quelqu'un", 'parler à un conseiller', 'un vrai humain svp', 'support humain',
    'quiero hablar con un agente', 'hablar con una persona', 'hablar con alguien',
    'bghit nhdr m3a chi wahd', 'bghit nhder m3a chi had', 'bghit ntkellem m3a chi 7ed',
    'بغيت نهضر مع شي حد', 'أريد التحدث مع موظف', 'بغيت بنادم', 'خدمة الزبناء',
  ])('sees "%s" as asking for a person', (message) => expect(asksForPerson(message)).toBe(true));

  it.each([
    'How do I become an agent for cleaning?', 'What does the representative do?', 'human resources', 'How many people come?',
    'mon vol arrive à 10h', 'volet roulant à réparer', 'réparer les volets', 'les menuiseries', 'ménage de la maison', 'il a frappé à la porte', 'comment annuler ma réservation',
    'cambiar mi agente de limpieza', '¿cuánto cuesta la ropa?',
    'بغيت نصب مكيف', 'تركيب ونصب الأثاث', 'نصب خزانة', 'واش كاين شي حد ينقي الدار', 'هل يمكنني حجز موظف تنظيف', 'بشرة', 'الدفع مباشرة',
    'fin flousi?', 'wach n9der nlghi booking', 'When will I get my refund?', 'is the booking confirmed',
  ])('leaves "%s" to the assistant', (message) => expect([isUrgent(message), asksForPerson(message)]).toEqual([false, false]));
});
