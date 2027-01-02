/** Messages that go straight to a person, whatever the model would say. `\b` only knows a-z, so word edges are written out. */
const words = (alternatives: string[]): RegExp => new RegExp(`(?<!\\p{L})(?:${alternatives.join('|')})(?!\\p{L})`, 'iu');

const HUMAN = words([
  String.raw`real person|human being|(?:a|real|actual) human(?! resource)|human (?:agent|support|help)|customer (?:service|support|care)`,
  // "agent" or "person" alone may be about a job or a booking: only next to a verb that asks for one.
  String.raw`(?:talk|speak|chat|connect|transfer|put)\p{L}*(?: me)? (?:to|with|through to) (?:a |an |the |your |some )?(?:\p{L}+ )?(?:human|person|agent|representative|someone|somebody|support|team|staff)`,
  String.raw`(?:human|agent|representative)(?: please| pls)?[\s.!?]*$`,
  String.raw`(?:parler|discuter|échanger|echanger) (?:à|a|avec) (?:quelqu|un|une|le|la|votre)(?!\p{L})(?:['’ ]\p{L}+)?`,
  String.raw`(?:un |vrai |support |service )humain|service client|(?:un|une) conseill(?:er|ère|ere)`,
  String.raw`hablar con (?:una? |el |la |su )?(?:persona|humano|agente|alguien|soporte|asesor\p{L}*|representante)|persona real|atención al cliente|atencion al cliente`,
  String.raw`(?:n|t)?(?:hd|hed|tkel|tkal|dwi|dwe)\p{L}* m[3a]+ (?:chi )?(?:w[a7h]+d|7ed|7ad|had|bnadem|insan|mowadaf|muwadaf|support)`,
  String.raw`[وبل]?(?:ال)?(?:بشر|بشري|انسان|إنسان|بنادم)`,
  String.raw`(?:نهضر|نهدر|نتكلم|نتواصل|ندوي|اتحدث|أتحدث|التحدث|اتكلم|أتكلم|التكلم|التواصل|اتواصل|أتواصل) (?:مع|معا) (?:شي )?\p{L}+`,
  String.raw`خدمة (?:العملاء|الزبناء|الزبائن)`,
]);

const URGENT = words([
  String.raw`unsafe|danger|threat\p{L}*|assault\p{L}*|harass\p{L}*|police|stole|stolen|theft|robbed|scam\p{L}*|fraud\p{L}*|blackmail\p{L}*|rape\p{L}*`,
  String.raw`(?:hit|beat|attacked|touched|grabbed|hurt|followed) me`,
  String.raw`agress\p{L}*|menac(?:e|é|er|ée|és|ées|ent|ait|ant)(?: de)?|harc[eèé]l\p{L}*|vol[ée]e?s?|arnaqu\p{L}*|escroqu\p{L}*|m['’ ]?(?:a|ont) (?:frapp|touch|tap)[ée]e?|en danger`,
  String.raw`amenaz\p{L}*|agredi\p{L}*|rob(?:o|ó|aron|ado|ada)|estaf\p{L}*|acos(?:o|ó|ar|ado|ada|ando)|(?:me|nos) (?:golpe|peg|toc)(?:o|ó|aron)|peligro|polic[ií]a`,
  String.raw`(?:t)?(?:sr|ser)[e]?(?:9|q)\p{L}*|(?:ka[iy])?h(?:e)?dded\p{L}*|n[e]?ssab\p{L}*|nseb 3li\p{L}*|(?:d|t)(?:e)?r[ea]?bni|kha[iy]fa? m[ie]?n\p{L}*|t7er[e]?ch\p{L}*|boulis|bolis`,
  String.raw`(?:[وبف]?(?:ال|لل)|[وبلف])?(?:خطر|خطير|تهديد|سرقة|شرطة|بوليس|تحرش|احتيال|ابتزاز|اعتداء)|[وك]?(?:ي|ت)?هدد\p{L}*|(?:ت)?سرق\p{L}*|تحرش\p{L}*|(?:ت)?ضربني|اعتدى|خايفة? من\p{L}*`,
  // نصب also means "install": only the forms that mean a scam.
  String.raw`نصاب\p{L}*|نصب\p{L}{0,2} علي\p{L}*|(?:عملية|للنصب|ضحية|تعرضت ل?ل?)\s?(?:ال)?نصب|للنصب|النصب والاحتيال|نصب واحتيال`,
]);

const clean = (message: string): string => message.normalize('NFC').replace(/[\u064b-\u0652\u0640]/g, '').replace(/\s+/g, ' ').trim();

/** Safety, theft or fraud: a person must look at it now. */
export const isUrgent = (message: string): boolean => URGENT.test(clean(message));
export const asksForPerson = (message: string): boolean => HUMAN.test(clean(message));
