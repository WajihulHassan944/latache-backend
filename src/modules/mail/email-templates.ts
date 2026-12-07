import { escapeHtml } from '../../common/utils/html.util';
import { isRtlEmailLocale, latacheEmailLayout, normalizeEmailLocale, type EmailLocale } from './email-layout';
import { bookingRef } from '../../common/utils/booking-ref.util';

interface SecurityEmailCopy {
  documentTitle: string;
  title: string;
  greeting: (name: string) => string;
  intro: string;
  expiry: (minutes: number, device?: string) => string;
  preheader: (otp: number) => string;
}

const verificationCopy: Record<EmailLocale, SecurityEmailCopy> = {
  en: {
    documentTitle: 'Verify your Latache email',
    title: 'Verify your email',
    greeting: (name) => `Hello ${name || 'there'},`,
    intro: 'Use the verification code to complete your Latache account setup:',
    expiry: (minutes, device) =>
      `This code expires in ${minutes} minutes${device ? ` and was requested from ${device}` : ''}.`,
    preheader: (otp) => `Your Latache verification code is ${otp}.`,
  },
  ar: {
    documentTitle: 'تأكيد بريدك الإلكتروني في Latache',
    title: 'تأكيد بريدك الإلكتروني',
    greeting: (name) => `مرحباً ${name || 'بك'}،`,
    intro: 'استخدم رمز التحقق لإكمال إعداد حسابك في Latache:',
    expiry: (minutes, device) =>
      `تنتهي صلاحية هذا الرمز خلال ${minutes} دقائق${device ? `، وقد طُلب من ${device}` : ''}.`,
    preheader: (otp) => `رمز التحقق الخاص بك في Latache هو ${otp}.`,
  },
  ary: {
    documentTitle: 'أكّد الإيميل ديالك فـ Latache',
    title: 'أكّد الإيميل ديالك',
    greeting: (name) => `سلام ${name || 'عليك'}،`,
    intro: 'دخل كود التأكيد هادا باش تكمّل إعداد الحساب ديالك فـ Latache:',
    expiry: (minutes, device) =>
      `هاد الكود غادي تسالي الصلاحية ديالو من بعد ${minutes} دقايق${device ? `، وتطلب من ${device}` : ''}.`,
    preheader: (otp) => `كود التأكيد ديالك فـ Latache هو ${otp}.`,
  },
  fr: {
    documentTitle: 'Vérifiez votre e-mail Latache',
    title: 'Vérifiez votre e-mail',
    greeting: (name) => `Bonjour ${name || ''},`,
    intro: 'Utilisez ce code de vérification pour finaliser la création de votre compte Latache :',
    expiry: (minutes, device) =>
      `Ce code expire dans ${minutes} minutes${device ? ` et a été demandé depuis ${device}` : ''}.`,
    preheader: (otp) => `Votre code de vérification Latache est ${otp}.`,
  },
  es: {
    documentTitle: 'Verifica tu correo de Latache',
    title: 'Verifica tu correo',
    greeting: (name) => `Hola ${name || ''},`,
    intro: 'Usa este código de verificación para completar la configuración de tu cuenta de Latache:',
    expiry: (minutes, device) =>
      `Este código vence en ${minutes} minutos${device ? ` y fue solicitado desde ${device}` : ''}.`,
    preheader: (otp) => `Tu código de verificación de Latache es ${otp}.`,
  },
};

const otpBlock = (otp: number): string => {
  const digits = String(otp)
    .split('')
    .map(
      (digit) =>
        `<td style="padding:0 4px"><div style="width:46px;height:58px;border:1px solid #e6d3bd;border-radius:12px;background:#fbf6ef;color:#3d1d10;font-family:'Courier New',monospace;font-size:30px;font-weight:700;line-height:58px;text-align:center">${escapeHtml(digit)}</div></td>`,
    )
    .join('');
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center" dir="ltr" style="margin:28px auto 24px"><tr>${digits}</tr></table>`;
};

const expiryBlock = (text: string, rtl: boolean): string =>
  `<p style="margin:0 0 8px;color:#7a6457;font-size:14px;line-height:21px;text-align:${rtl ? 'right' : 'center'}">${escapeHtml(text)}</p>`;

export const verificationEmailTemplate = (params: {
  name: string;
  otp: number;
  expiryMinutes: number;
  device?: string;
  locale?: string;
}): string => {
  const locale = normalizeEmailLocale(params.locale);
  const copy = verificationCopy[locale];
  const name = escapeHtml(params.name);
  const device = params.device;
  return latacheEmailLayout({
    documentTitle: copy.documentTitle,
    preheader: copy.preheader(params.otp),
    locale,
    securityNotice: {},
    content: `<h1 class="email-title" style="margin:0;color:#60230c;font-family:Georgia,'Times New Roman',serif;font-size:32px;line-height:40px;text-align:center">${copy.title}</h1>
      <p style="margin:18px 0 8px;color:#3d1d10;font-size:16px;line-height:24px;text-align:center">${copy.greeting(name)}</p>
      <p style="margin:0;color:#563226;font-size:16px;line-height:25px;text-align:center">${copy.intro}</p>
      ${otpBlock(params.otp)}
      ${expiryBlock(copy.expiry(params.expiryMinutes, device), isRtlEmailLocale(locale))}`,
  });
};

const passwordResetCopy: Record<EmailLocale, SecurityEmailCopy> = {
  en: {
    documentTitle: 'Reset your Latache password',
    title: 'Reset your password',
    greeting: (name) => `Hello ${name || 'there'},`,
    intro: 'Use this one-time code to securely reset your Latache password:',
    expiry: (minutes) =>
      `This code expires in ${minutes} minutes. Ignore this email if you did not request a password reset.`,
    preheader: (otp) => `Your Latache password reset code is ${otp}.`,
  },
  ar: {
    documentTitle: 'إعادة تعيين كلمة مرور Latache',
    title: 'إعادة تعيين كلمة المرور',
    greeting: (name) => `مرحباً ${name || 'بك'}،`,
    intro: 'استخدم هذا الرمز لمرة واحدة لإعادة تعيين كلمة مرور Latache بأمان:',
    expiry: (minutes) =>
      `تنتهي صلاحية هذا الرمز خلال ${minutes} دقائق. تجاهل الرسالة إذا لم تطلب إعادة تعيين كلمة المرور.`,
    preheader: (otp) => `رمز إعادة تعيين كلمة مرور Latache هو ${otp}.`,
  },
  ary: {
    documentTitle: 'بدّل الموط باس ديالك فـ Latache',
    title: 'بدّل الموط باس ديالك',
    greeting: (name) => `سلام ${name || 'عليك'}،`,
    intro: 'استعمل هاد الكود مرة وحدة باش تبدّل الموط باس ديالك بأمان:',
    expiry: (minutes) =>
      `هاد الكود غادي تسالي الصلاحية ديالو من بعد ${minutes} دقايق. إلا ماطلبتيش تبدّل الموط باس، تجاهل هاد الإيميل.`,
    preheader: (otp) => `كود تبديل الموط باس ديالك فـ Latache هو ${otp}.`,
  },
  fr: {
    documentTitle: 'Réinitialisez votre mot de passe Latache',
    title: 'Réinitialisez votre mot de passe',
    greeting: (name) => `Bonjour ${name || ''},`,
    intro: 'Utilisez ce code à usage unique pour réinitialiser votre mot de passe Latache en toute sécurité :',
    expiry: (minutes) =>
      `Ce code expire dans ${minutes} minutes. Ignorez cet e-mail si vous n'avez pas demandé de réinitialisation.`,
    preheader: (otp) => `Votre code de réinitialisation Latache est ${otp}.`,
  },
  es: {
    documentTitle: 'Restablece tu contraseña de Latache',
    title: 'Restablece tu contraseña',
    greeting: (name) => `Hola ${name || ''},`,
    intro: 'Usa este código de un solo uso para restablecer tu contraseña de Latache de forma segura:',
    expiry: (minutes) =>
      `Este código vence en ${minutes} minutos. Ignora este correo si no solicitaste restablecer tu contraseña.`,
    preheader: (otp) => `Tu código para restablecer la contraseña de Latache es ${otp}.`,
  },
};

export const passwordResetOtpTemplate = (params: {
  name: string;
  otp: number;
  expiryMinutes: number;
  locale?: string;
}): string => {
  const locale = normalizeEmailLocale(params.locale);
  const copy = passwordResetCopy[locale];
  const name = escapeHtml(params.name);
  return latacheEmailLayout({
    documentTitle: copy.documentTitle,
    preheader: copy.preheader(params.otp),
    locale,
    securityNotice: {},
    content: `<h1 class="email-title" style="margin:0;color:#60230c;font-family:Georgia,'Times New Roman',serif;font-size:32px;line-height:40px;text-align:center">${copy.title}</h1>
      <p style="margin:18px 0 8px;color:#3d1d10;font-size:16px;line-height:24px;text-align:center">${copy.greeting(name)}</p>
      <p style="margin:0;color:#563226;font-size:16px;line-height:25px;text-align:center">${copy.intro}</p>
      ${otpBlock(params.otp)}
      ${expiryBlock(copy.expiry(params.expiryMinutes), isRtlEmailLocale(locale))}`,
  });
};

const payoutPinResetCopy: Record<EmailLocale, SecurityEmailCopy> = {
  en: {
    documentTitle: 'Reset your Latache payout PIN',
    title: 'Reset your payout PIN',
    greeting: (name) => `Hello ${name || 'there'},`,
    intro: 'Use this one-time code to securely reset your Latache payout PIN:',
    expiry: (minutes) =>
      `This code expires in ${minutes} minutes. Ignore this email if you did not request a payout PIN reset.`,
    preheader: (otp) => `Your Latache payout PIN reset code is ${otp}.`,
  },
  ar: {
    documentTitle: 'إعادة تعيين رمز السحب الخاص بك في Latache',
    title: 'إعادة تعيين رمز السحب',
    greeting: (name) => `مرحباً ${name || 'بك'}،`,
    intro: 'استخدم هذا الرمز لمرة واحدة لإعادة تعيين رمز السحب (PIN) في Latache بأمان:',
    expiry: (minutes) =>
      `تنتهي صلاحية هذا الرمز خلال ${minutes} دقائق. تجاهل الرسالة إذا لم تطلب إعادة تعيين رمز السحب.`,
    preheader: (otp) => `رمز إعادة تعيين رمز السحب في Latache هو ${otp}.`,
  },
  ary: {
    documentTitle: 'بدّل رمز السحب ديالك فـ Latache',
    title: 'بدّل رمز السحب',
    greeting: (name) => `سلام ${name || 'عليك'}،`,
    intro: 'استعمل هاد الكود مرة وحدة باش تبدّل رمز السحب (PIN) ديالك فـ Latache بأمان:',
    expiry: (minutes) =>
      `هاد الكود غادي تسالي الصلاحية ديالو من بعد ${minutes} دقايق. إلا ماطلبتيش تبدّل رمز السحب، تجاهل هاد الإيميل.`,
    preheader: (otp) => `كود بدّل رمز السحب ديالك فـ Latache هو ${otp}.`,
  },
  fr: {
    documentTitle: 'Réinitialisez votre code PIN de paiement Latache',
    title: 'Réinitialisez votre code PIN de paiement',
    greeting: (name) => `Bonjour ${name || ''},`,
    intro: 'Utilisez ce code à usage unique pour réinitialiser votre code PIN de paiement Latache en toute sécurité :',
    expiry: (minutes) =>
      `Ce code expire dans ${minutes} minutes. Ignorez cet e-mail si vous n'avez pas demandé de réinitialisation.`,
    preheader: (otp) => `Votre code de réinitialisation du PIN Latache est ${otp}.`,
  },
  es: {
    documentTitle: 'Restablece tu PIN de pago de Latache',
    title: 'Restablece tu PIN de pago',
    greeting: (name) => `Hola ${name || ''},`,
    intro: 'Usa este código de un solo uso para restablecer tu PIN de pago de Latache de forma segura:',
    expiry: (minutes) =>
      `Este código vence en ${minutes} minutos. Ignora este correo si no solicitaste restablecer tu PIN.`,
    preheader: (otp) => `Tu código para restablecer el PIN de Latache es ${otp}.`,
  },
};

export const payoutPinResetOtpTemplate = (params: {
  name: string;
  otp: number;
  expiryMinutes: number;
  locale?: string;
}): string => {
  const locale = normalizeEmailLocale(params.locale);
  const copy = payoutPinResetCopy[locale];
  const name = escapeHtml(params.name);
  return latacheEmailLayout({
    documentTitle: copy.documentTitle,
    preheader: copy.preheader(params.otp),
    locale,
    securityNotice: {},
    content: `<h1 class="email-title" style="margin:0;color:#60230c;font-family:Georgia,'Times New Roman',serif;font-size:32px;line-height:40px;text-align:center">${copy.title}</h1>
      <p style="margin:18px 0 8px;color:#3d1d10;font-size:16px;line-height:24px;text-align:center">${copy.greeting(name)}</p>
      <p style="margin:0;color:#563226;font-size:16px;line-height:25px;text-align:center">${copy.intro}</p>
      ${otpBlock(params.otp)}
      ${expiryBlock(copy.expiry(params.expiryMinutes), isRtlEmailLocale(locale))}`,
  });
};

interface AdminWelcomeCopy {
  documentTitle: string;
  title: string;
  greeting: (name: string) => string;
  intro: string;
  email: string;
  password: string;
  role: string;
  instruction: string;
  signIn: string;
  preheader: string;
  securityTitle: string;
  securityBody: string;
}

const adminWelcomeCopy: Record<EmailLocale, AdminWelcomeCopy> = {
  en: {
    documentTitle: 'Your Latache administrator account',
    title: 'Administrator account created',
    greeting: (name) => `Hello ${name || 'there'},`,
    intro: 'A Latache administrator account has been created for you.',
    email: 'Email',
    password: 'Temporary password',
    role: 'Role',
    instruction: 'Sign in and change the temporary password immediately.',
    signIn: 'Sign in to the admin panel',
    preheader: 'Your Latache administrator account is ready.',
    securityTitle: 'Protect your administrator account.',
    securityBody: 'Change the temporary password after first sign-in and never share it.',
  },
  ar: {
    documentTitle: 'حساب مسؤول Latache الخاص بك',
    title: 'تم إنشاء حساب المسؤول',
    greeting: (name) => `مرحباً ${name || 'بك'}،`,
    intro: 'تم إنشاء حساب مسؤول في Latache لك.',
    email: 'البريد الإلكتروني',
    password: 'كلمة المرور المؤقتة',
    role: 'الدور',
    instruction: 'سجّل الدخول وغيّر كلمة المرور المؤقتة فوراً.',
    signIn: 'الدخول إلى لوحة الإدارة',
    preheader: 'حساب مسؤول Latache الخاص بك جاهز.',
    securityTitle: 'احمِ حساب المسؤول الخاص بك.',
    securityBody: 'غيّر كلمة المرور المؤقتة بعد أول تسجيل دخول ولا تشاركها.',
  },
  ary: {
    documentTitle: 'حساب الأدمن ديالك فـ Latache',
    title: 'تخلق حساب الأدمن ديالك',
    greeting: (name) => `سلام ${name || 'عليك'}،`,
    intro: 'تخلق ليك حساب أدمن فـ Latache.',
    email: 'الإيميل',
    password: 'الموط باس المؤقت',
    role: 'الدور',
    instruction: 'دخل للحساب وبدّل الموط باس المؤقت دغيا.',
    signIn: 'دخل للوحة الإدارة',
    preheader: 'حساب الأدمن ديالك فـ Latache واجد.',
    securityTitle: 'حافظ على حساب الأدمن ديالك.',
    securityBody: 'بدّل الموط باس المؤقت من بعد أول دخول وماتشاركو مع حتى واحد.',
  },
  fr: {
    documentTitle: 'Votre compte administrateur Latache',
    title: 'Compte administrateur créé',
    greeting: (name) => `Bonjour ${name || ''},`,
    intro: 'Un compte administrateur Latache a été créé pour vous.',
    email: 'E-mail',
    password: 'Mot de passe temporaire',
    role: 'Rôle',
    instruction: 'Connectez-vous et changez immédiatement le mot de passe temporaire.',
    signIn: "Se connecter à l'espace admin",
    preheader: 'Votre compte administrateur Latache est prêt.',
    securityTitle: 'Protégez votre compte administrateur.',
    securityBody: 'Changez le mot de passe temporaire dès la première connexion et ne le partagez jamais.',
  },
  es: {
    documentTitle: 'Tu cuenta de administrador de Latache',
    title: 'Cuenta de administrador creada',
    greeting: (name) => `Hola ${name || ''},`,
    intro: 'Se creó una cuenta de administrador de Latache para ti.',
    email: 'Correo electrónico',
    password: 'Contraseña temporal',
    role: 'Rol',
    instruction: 'Inicia sesión y cambia la contraseña temporal de inmediato.',
    signIn: 'Entrar al panel de administración',
    preheader: 'Tu cuenta de administrador de Latache está lista.',
    securityTitle: 'Protege tu cuenta de administrador.',
    securityBody: 'Cambia la contraseña temporal después de tu primer inicio de sesión y nunca la compartas.',
  },
};

/** "support_admin" -> "Support Admin" (role codes are lower_snake_case). */
const adminRoleLabel = (code: string): string =>
  code
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');

export const adminWelcomeTemplate = (params: {
  name: string;
  email: string;
  temporaryPassword: string;
  adminRole: string;
  locale?: string;
}): string => {
  const locale = normalizeEmailLocale(params.locale);
  const copy = adminWelcomeCopy[locale];
  const base = (process.env.WEB_APP_URL ?? 'https://xn--latche-yta.com').replace(/\/+$/, '');
  const loginUrl = `${base}/${locale}/admin/login`;
  const credentialRow = (label: string, value: string): string =>
    `<tr><td style="padding:9px 12px;color:#8c551f;font-weight:bold">${label}</td><td dir="ltr" style="padding:9px 12px;color:#4b2112;text-align:left;word-break:break-word">${escapeHtml(value)}</td></tr>`;
  return latacheEmailLayout({
    documentTitle: copy.documentTitle,
    preheader: copy.preheader,
    locale,
    securityNotice: { title: copy.securityTitle, body: copy.securityBody },
    content: `<h1 class="email-title" style="margin:0;color:#60230c;font-family:Georgia,'Times New Roman',serif;font-size:42px;line-height:50px;text-align:center">${copy.title}</h1>
      <p style="margin:20px 0 12px;color:#a66229;font-size:21px;line-height:29px;text-align:center">${copy.greeting(escapeHtml(params.name))}</p>
      <p style="margin:0 0 18px;color:#563226;font-size:16px;line-height:25px;text-align:center">${copy.intro}</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:18px 0;border:1px solid #efd7ad;border-radius:16px;background:#fff5e4;font-size:14px">
        ${credentialRow(copy.email, params.email)}
        ${credentialRow(copy.password, params.temporaryPassword)}
        ${credentialRow(copy.role, adminRoleLabel(params.adminRole))}
      </table>
      <table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center" style="margin:6px auto 18px"><tr><td style="border-radius:12px;background:#7a2e14"><a href="${escapeHtml(loginUrl)}" style="display:inline-block;padding:13px 28px;color:#ffffff;font-weight:bold;font-size:15px;text-decoration:none;border-radius:12px">${copy.signIn}</a></td></tr></table>
      <p style="margin:0 0 8px;color:#563226;font-size:15px;line-height:24px;text-align:center">${copy.instruction}</p>`,
  });
};

export const emailSubject = (
  type: 'verification' | 'password-reset' | 'payout-pin-reset' | 'admin-welcome',
  locale?: string,
): string => {
  const resolved = normalizeEmailLocale(locale);
  if (type === 'verification') return verificationCopy[resolved].documentTitle;
  if (type === 'password-reset') return passwordResetCopy[resolved].documentTitle;
  if (type === 'payout-pin-reset') return payoutPinResetCopy[resolved].documentTitle;
  return adminWelcomeCopy[resolved].documentTitle;
};

export const emailPlainText = (
  type: 'verification' | 'password-reset' | 'payout-pin-reset' | 'admin-welcome',
  params: {
    locale?: string;
    otp?: number;
    expiryMinutes?: number;
    email?: string;
    temporaryPassword?: string;
  },
): string => {
  const locale = normalizeEmailLocale(params.locale);
  if (type === 'verification') {
    if (locale === 'ar')
      return `رمز التحقق الخاص بك في Latache هو ${params.otp}. تنتهي صلاحيته خلال ${params.expiryMinutes} دقائق. لا تشارك هذا الرمز مع أي شخص.`;
    if (locale === 'ary')
      return `كود التأكيد ديالك فـ Latache هو ${params.otp}. غادي تسالي الصلاحية ديالو من بعد ${params.expiryMinutes} دقايق. ماتشاركش هاد الكود مع حتى واحد.`;
    if (locale === 'fr')
      return `Votre code de vérification Latache est ${params.otp}. Il expire dans ${params.expiryMinutes} minutes. Ne partagez jamais ce code.`;
    if (locale === 'es')
      return `Tu código de verificación de Latache es ${params.otp}. Vence en ${params.expiryMinutes} minutos. Nunca compartas este código.`;
    return `Your Latache verification code is ${params.otp}. It expires in ${params.expiryMinutes} minutes. Never share this code with anyone.`;
  }
  if (type === 'password-reset') {
    if (locale === 'ar')
      return `رمز إعادة تعيين كلمة مرور Latache هو ${params.otp}. تنتهي صلاحيته خلال ${params.expiryMinutes} دقائق. لا تشارك هذا الرمز مع أي شخص، وتجاهل الرسالة إذا لم تطلبه.`;
    if (locale === 'ary')
      return `كود تبديل الموط باس ديالك فـ Latache هو ${params.otp}. غادي تسالي الصلاحية ديالو من بعد ${params.expiryMinutes} دقايق. ماتشاركش هاد الكود، وإلا ماطلبتيهش تجاهل هاد الإيميل.`;
    if (locale === 'fr')
      return `Votre code de réinitialisation Latache est ${params.otp}. Il expire dans ${params.expiryMinutes} minutes. Ne le partagez jamais ; ignorez cet e-mail si vous ne l'avez pas demandé.`;
    if (locale === 'es')
      return `Tu código para restablecer la contraseña de Latache es ${params.otp}. Vence en ${params.expiryMinutes} minutos. Nunca lo compartas; ignora este correo si no lo solicitaste.`;
    return `Your Latache password reset code is ${params.otp}. It expires in ${params.expiryMinutes} minutes. Never share this code; ignore this email if you did not request it.`;
  }
  if (type === 'payout-pin-reset') {
    if (locale === 'ar')
      return `رمز إعادة تعيين رمز السحب في Latache هو ${params.otp}. تنتهي صلاحيته خلال ${params.expiryMinutes} دقائق. لا تشارك هذا الرمز مع أي شخص، وتجاهل الرسالة إذا لم تطلبه.`;
    if (locale === 'ary')
      return `كود بدّل رمز السحب ديالك فـ Latache هو ${params.otp}. غادي تسالي الصلاحية ديالو من بعد ${params.expiryMinutes} دقايق. ماتشاركش هاد الكود، وإلا ماطلبتيهش تجاهل هاد الإيميل.`;
    if (locale === 'fr')
      return `Votre code de réinitialisation du PIN de paiement Latache est ${params.otp}. Il expire dans ${params.expiryMinutes} minutes. Ne le partagez jamais ; ignorez cet e-mail si vous ne l'avez pas demandé.`;
    if (locale === 'es')
      return `Tu código para restablecer el PIN de pago de Latache es ${params.otp}. Vence en ${params.expiryMinutes} minutos. Nunca lo compartas; ignora este correo si no lo solicitaste.`;
    return `Your Latache payout PIN reset code is ${params.otp}. It expires in ${params.expiryMinutes} minutes. Never share this code; ignore this email if you did not request it.`;
  }
  const adminLogin = `${(process.env.WEB_APP_URL ?? 'https://xn--latche-yta.com').replace(/\/+$/, '')}/${locale}/admin/login`;
  if (locale === 'ar')
    return `حساب مسؤول Latache جاهز. البريد الإلكتروني: ${params.email}. كلمة المرور المؤقتة: ${params.temporaryPassword}. غيّرها بعد تسجيل الدخول. ${adminLogin}`;
  if (locale === 'ary')
    return `حساب الأدمن ديالك فـ Latache واجد. الإيميل: ${params.email}. الموط باس المؤقت: ${params.temporaryPassword}. بدّلو من بعد ماتدخل. ${adminLogin}`;
  if (locale === 'fr')
    return `Votre compte administrateur Latache est prêt. E-mail : ${params.email}. Mot de passe temporaire : ${params.temporaryPassword}. Changez-le après connexion. ${adminLogin}`;
  if (locale === 'es')
    return `Tu cuenta de administrador de Latache está lista. Correo electrónico: ${params.email}. Contraseña temporal: ${params.temporaryPassword}. Cámbiala después de iniciar sesión. ${adminLogin}`;
  return `Your Latache administrator account is ready. Email: ${params.email}. Temporary password: ${params.temporaryPassword}. Change it after login. ${adminLogin}`;
};

interface DisputeLifecycleCopy {
  subject: string;
  title: string;
  intro: string;
  caseLabel: string;
  actionLabel: string;
  cta: string;
}

/** Same short reference the admin and participant dispute screens show. */
export const disputeReference = (id: string): string => `DSP-${id.slice(-6).toUpperCase()}`;

const disputeLifecycleCopy: Record<EmailLocale, DisputeLifecycleCopy> = {
  en: {
    subject: 'Update on your Latache dispute',
    title: 'Dispute update',
    intro: 'There is an update on a booking dispute linked to your Latache account.',
    caseLabel: 'Dispute',
    actionLabel: 'Update',
    cta: 'Open the Latache app to view the dispute and respond if needed.',
  },
  ar: {
    subject: 'تحديث بشأن نزاعك في Latache',
    title: 'تحديث النزاع',
    intro: 'يوجد تحديث على نزاع حجز مرتبط بحسابك في Latache.',
    caseLabel: 'النزاع',
    actionLabel: 'التحديث',
    cta: 'افتح تطبيق Latache للاطلاع على النزاع والرد إذا لزم الأمر.',
  },
  ary: {
    subject: 'تحديث على النزاع ديالك فـ Latache',
    title: 'تحديث النزاع',
    intro: 'كاين تحديث على نزاع ديال حجز مربوط بالحساب ديالك فـ Latache.',
    caseLabel: 'النزاع',
    actionLabel: 'التحديث',
    cta: 'حل تطبيق Latache باش تشوف النزاع وتجاوب إلا كان خاصك.',
  },
  fr: {
    subject: 'Mise à jour de votre litige Latache',
    title: 'Mise à jour du litige',
    intro: 'Il y a une mise à jour sur un litige de réservation lié à votre compte Latache.',
    caseLabel: 'Litige',
    actionLabel: 'Mise à jour',
    cta: "Ouvrez l'application Latache pour consulter le litige et répondre si nécessaire.",
  },
  es: {
    subject: 'Actualización sobre tu disputa en Latache',
    title: 'Actualización de la disputa',
    intro: 'Hay una actualización sobre una disputa de reserva vinculada a tu cuenta de Latache.',
    caseLabel: 'Disputa',
    actionLabel: 'Actualización',
    cta: 'Abre la app de Latache para ver la disputa y responder si es necesario.',
  },
};

interface DisputeLifecycleEventCopy {
  label: string;
  body?: string;
}

const disputeLifecycleEventCopy: Partial<
  Record<string, Record<EmailLocale, DisputeLifecycleEventCopy>>
> = {
  booking_dispute_opened: {
    en: { label: 'Dispute opened', body: 'A dispute was submitted for this booking and is now under review.' },
    ar: { label: 'تم فتح النزاع', body: 'تم تقديم نزاع بشأن هذا الحجز وهو الآن قيد المراجعة.' },
    ary: { label: 'تحلّ النزاع', body: 'تقدّم نزاع على هاد الحجز ودابا راه كيتراجع.' },
    fr: { label: 'Litige ouvert', body: 'Un litige a été soumis pour cette réservation et est maintenant en cours d\'examen.' },
    es: { label: 'Disputa abierta', body: 'Se presentó una disputa para esta reserva y ahora está en revisión.' },
  },
  dispute_investigation_started: {
    en: { label: 'Investigation started', body: 'Latache has started reviewing the booking dispute.' },
    ar: { label: 'بدأ التحقيق', body: 'بدأ فريق Latache مراجعة نزاع الحجز.' },
    ary: { label: 'بدات المراجعة', body: 'فريق Latache بدا كيراجع نزاع الحجز.' },
    fr: { label: 'Enquête commencée', body: "Latache a commencé à examiner le litige de réservation." },
    es: { label: 'Investigación iniciada', body: 'Latache comenzó a revisar la disputa de la reserva.' },
  },
  dispute_assignment_updated: {
    en: { label: 'Assignment updated', body: 'The administrator assigned to the dispute was updated.' },
    ar: { label: 'تم تحديث المسؤول', body: 'تم تحديث المسؤول المكلّف بمتابعة النزاع.' },
    ary: { label: 'تبدّل الأدمن المكلّف', body: 'تحدّث الأدمن اللي مكلّف بمتابعة النزاع.' },
    fr: { label: 'Responsable mis à jour', body: "L'administrateur assigné au litige a été mis à jour." },
    es: { label: 'Responsable actualizado', body: 'Se actualizó el administrador asignado a la disputa.' },
  },
  dispute_priority_updated: {
    en: { label: 'Priority updated', body: 'The review priority for the dispute was updated.' },
    ar: { label: 'تم تحديث الأولوية', body: 'تم تحديث أولوية مراجعة النزاع.' },
    ary: { label: 'تبدّلات الأولوية', body: 'تحدّثات أولوية مراجعة النزاع.' },
    fr: { label: 'Priorité mise à jour', body: "La priorité d'examen du litige a été mise à jour." },
    es: { label: 'Prioridad actualizada', body: 'Se actualizó la prioridad de revisión de la disputa.' },
  },
  dispute_escalated: {
    en: { label: 'Dispute escalated', body: 'The dispute was escalated for additional review.' },
    ar: { label: 'تم تصعيد النزاع', body: 'تم تصعيد النزاع لمراجعة إضافية.' },
    ary: { label: 'تصعّد النزاع', body: 'تصعّد النزاع باش يتراجع بشكل إضافي.' },
    fr: { label: 'Litige escaladé', body: 'Le litige a été escaladé pour un examen supplémentaire.' },
    es: { label: 'Disputa escalada', body: 'La disputa fue escalada para una revisión adicional.' },
  },
  dispute_reopened: {
    en: { label: 'Dispute reopened', body: 'The dispute was reopened and its financial hold was reapplied.' },
    ar: { label: 'أعيد فتح النزاع', body: 'أعيد فتح النزاع وتمت إعادة تطبيق الحجز المالي المرتبط به.' },
    ary: { label: 'تعاود تحلّ النزاع', body: 'تعاود تحلّ النزاع وتعاود تطبّق الحجز المالي ديالو.' },
    fr: { label: 'Litige rouvert', body: 'Le litige a été rouvert et son blocage financier a été réappliqué.' },
    es: { label: 'Disputa reabierta', body: 'La disputa se reabrió y se volvió a aplicar su retención financiera.' },
  },
  dispute_withdrawn: {
    en: { label: 'Dispute withdrawn', body: 'The participant who filed the dispute withdrew it.' },
    ar: { label: 'تم سحب النزاع', body: 'قام المشارك الذي فتح النزاع بسحبه.' },
    ary: { label: 'تسحب النزاع', body: 'المشارك اللي حلّ النزاع سحبو.' },
    fr: { label: 'Litige retiré', body: "La personne à l'origine du litige l'a retiré." },
    es: { label: 'Disputa retirada', body: 'La persona que presentó la disputa la retiró.' },
  },
  dispute_comment_added: {
    en: { label: 'New dispute comment', body: 'A participant added a comment to the dispute thread.' },
    ar: { label: 'تعليق جديد على النزاع', body: 'أضاف أحد المشاركين تعليقاً إلى محادثة النزاع.' },
    ary: { label: 'تعليق جديد فالنزاع', body: 'واحد المشارك زاد تعليق فخيط النزاع.' },
    fr: { label: 'Nouveau commentaire sur le litige', body: 'Un participant a ajouté un commentaire au fil du litige.' },
    es: { label: 'Nuevo comentario en la disputa', body: 'Un participante añadió un comentario al hilo de la disputa.' },
  },
  dispute_settlement_proposed: {
    en: { label: 'Settlement proposed', body: 'Latache proposed a settlement. Review it before the response deadline.' },
    ar: { label: 'تم اقتراح تسوية', body: 'اقترحت Latache تسوية. راجعها قبل انتهاء مهلة الرد.' },
    ary: { label: 'تقترحات تسوية', body: 'Latache اقترحات تسوية. راجعها قبل ما تسالي مهلة الجواب.' },
    fr: { label: 'Règlement proposé', body: 'Latache a proposé un règlement. Examinez-le avant la fin du délai de réponse.' },
    es: { label: 'Acuerdo propuesto', body: 'Latache propuso un acuerdo. Revísalo antes de que termine el plazo de respuesta.' },
  },
  dispute_settlement_response: {
    en: { label: 'Settlement response', body: 'A participant responded to the proposed dispute settlement.' },
    ar: { label: 'رد على التسوية', body: 'رد أحد المشاركين على التسوية المقترحة للنزاع.' },
    ary: { label: 'جواب على التسوية', body: 'واحد المشارك جاوب على التسوية المقترحة ديال النزاع.' },
    fr: { label: 'Réponse au règlement', body: 'Un participant a répondu au règlement de litige proposé.' },
    es: { label: 'Respuesta al acuerdo', body: 'Un participante respondió al acuerdo de disputa propuesto.' },
  },
  dispute_appealed: {
    en: { label: 'Dispute appealed', body: 'A participant appealed the closed dispute and the case is under review again.' },
    ar: { label: 'تم استئناف النزاع', body: 'استأنف أحد المشاركين النزاع المغلق وأصبحت القضية قيد المراجعة من جديد.' },
    ary: { label: 'تدار استئناف للنزاع', body: 'واحد المشارك استأنف النزاع المسدود والقضية رجعات للمراجعة.' },
    fr: { label: "Litige fait l'objet d'un appel", body: "Un participant a fait appel du litige clos et le dossier est de nouveau en cours d'examen." },
    es: { label: 'Disputa apelada', body: 'Un participante apeló la disputa cerrada y el caso está en revisión de nuevo.' },
  },
  dispute_evidence_reminder: {
    en: { label: 'Evidence reminder', body: 'The deadline for requested dispute evidence is approaching.' },
    ar: { label: 'تذكير بالأدلة', body: 'اقترب الموعد النهائي لتقديم الأدلة المطلوبة في النزاع.' },
    ary: { label: 'تذكير بالدليل', body: 'قرب الموعد النهائي باش يتقدّم الدليل المطلوب فالنزاع.' },
    fr: { label: 'Rappel de preuve', body: 'Le délai pour fournir la preuve demandée dans le litige approche.' },
    es: { label: 'Recordatorio de evidencia', body: 'Se acerca el plazo para presentar la evidencia solicitada en la disputa.' },
  },
  dispute_evidence_overdue: {
    en: { label: 'Evidence overdue', body: 'The requested evidence deadline has passed.' },
    ar: { label: 'تأخر تقديم الأدلة', body: 'انتهت مهلة تقديم الأدلة المطلوبة.' },
    ary: { label: 'تأخر الدليل', body: 'سالَات مهلة تقديم الدليل المطلوب.' },
    fr: { label: 'Preuve en retard', body: 'Le délai pour fournir la preuve demandée est dépassé.' },
    es: { label: 'Evidencia atrasada', body: 'Venció el plazo para presentar la evidencia solicitada.' },
  },
  dispute_evidence_expired: {
    en: { label: 'Evidence request expired', body: 'An evidence request expired and the dispute was escalated for review.' },
    ar: { label: 'انتهت مهلة طلب الأدلة', body: 'انتهت مهلة طلب الأدلة وتم تصعيد النزاع للمراجعة.' },
    ary: { label: 'سالَات مهلة طلب الدليل', body: 'سالَات مهلة طلب الدليل وتصعّد النزاع للمراجعة.' },
    fr: { label: 'Délai de preuve expiré', body: 'Une demande de preuve a expiré et le litige a été escaladé pour examen.' },
    es: { label: 'Plazo de evidencia vencido', body: 'Venció una solicitud de evidencia y la disputa fue escalada para revisión.' },
  },
  dispute_evidence_received: {
    en: { label: 'Evidence received', body: 'Verified evidence was added to the dispute record.' },
    ar: { label: 'تم استلام الأدلة', body: 'تمت إضافة أدلة متحقق منها إلى سجل النزاع.' },
    ary: { label: 'توصلنا بالدليل', body: 'تزاد دليل متحقق منو لسجل النزاع.' },
    fr: { label: 'Preuve reçue', body: 'Une preuve vérifiée a été ajoutée au dossier du litige.' },
    es: { label: 'Evidencia recibida', body: 'Se añadió evidencia verificada al expediente de la disputa.' },
  },
  dispute_evidence_reviewed: {
    en: { label: 'Evidence reviewed', body: 'Latache reviewed the evidence currently attached to the dispute.' },
    ar: { label: 'تمت مراجعة الأدلة', body: 'راجعت Latache الأدلة المرفقة حالياً بالنزاع.' },
    ary: { label: 'تراجع الدليل', body: 'Latache راجعات الدليل المرفق دابا بالنزاع.' },
    fr: { label: 'Preuve examinée', body: 'Latache a examiné les preuves actuellement jointes au litige.' },
    es: { label: 'Evidencia revisada', body: 'Latache revisó la evidencia actualmente adjunta a la disputa.' },
  },
  dispute_sla_breached: {
    en: { label: 'Review SLA exceeded', body: 'The dispute exceeded its review SLA and was escalated for priority handling.' },
    ar: { label: 'تم تجاوز مهلة المراجعة', body: 'تجاوز النزاع مهلة المراجعة وتم تصعيده للمعالجة ذات الأولوية.' },
    ary: { label: 'تفاتت مهلة المراجعة', body: 'النزاع فات مهلة المراجعة وتصعّد باش يتعالج بالأولوية.' },
    fr: { label: "Délai d'examen dépassé", body: "Le litige a dépassé son délai d'examen et a été escaladé pour un traitement prioritaire." },
    es: { label: 'Plazo de revisión superado', body: 'La disputa superó su plazo de revisión y fue escalada para atención prioritaria.' },
  },
  dispute_cash_refund_pending: {
    en: { label: 'Cash refund pending confirmation', body: 'A cash refund requires an auditable manual transfer. It will not be marked complete until an authorized administrator confirms the transfer reference.' },
    ar: { label: 'استرداد نقدي بانتظار التأكيد', body: 'يتطلب الاسترداد النقدي تحويلاً يدوياً قابلاً للتدقيق، ولن يُعتبر مكتملاً حتى يؤكد مسؤول مخوّل مرجع التحويل.' },
    ary: { label: 'الترجيع ديال الكاش كيتسنى التأكيد', body: 'الترجيع ديال الكاش خاصو تحويل يدوي قابل للتدقيق، وما غاديش يتحسب سالا حتى يأكد أدمن مخوّل مرجع التحويل.' },
    fr: { label: 'Remboursement en espèces en attente de confirmation', body: "Un remboursement en espèces nécessite un virement manuel vérifiable. Il ne sera marqué comme terminé qu'après confirmation de la référence du virement par un administrateur autorisé." },
    es: { label: 'Reembolso en efectivo pendiente de confirmación', body: 'Un reembolso en efectivo requiere una transferencia manual auditable. No se marcará como completado hasta que un administrador autorizado confirme la referencia de la transferencia.' },
  },
  dispute_cash_refund_confirmed: {
    en: { label: 'Cash refund confirmed', body: 'The recorded manual cash refund transfer was confirmed by an authorized administrator.' },
    ar: { label: 'تم تأكيد الاسترداد النقدي', body: 'أكد مسؤول مخوّل التحويل اليدوي المسجل للاسترداد النقدي.' },
    ary: { label: 'تأكد الترجيع ديال الكاش', body: 'أدمن مخوّل أكد التحويل اليدوي المسجل ديال الترجيع.' },
    fr: { label: 'Remboursement en espèces confirmé', body: 'Le virement manuel de remboursement en espèces enregistré a été confirmé par un administrateur autorisé.' },
    es: { label: 'Reembolso en efectivo confirmado', body: 'Un administrador autorizado confirmó la transferencia manual registrada del reembolso en efectivo.' },
  },
};

const localizedDisputeLifecycleEvent = (
  eventType: string,
  locale: EmailLocale,
  originalDetail: string,
): DisputeLifecycleEventCopy => {
  const configured = disputeLifecycleEventCopy[eventType]?.[locale];
  if (configured) return configured;
  const readable = eventType.replaceAll('_', ' ');
  return {
    label: readable.charAt(0).toUpperCase() + readable.slice(1),
    // Admin/user-authored evidence requests and resolution summaries remain in their original language.
    body: originalDetail,
  };
};

export const disputeLifecycleEmailTemplate = (params: {
  name: string;
  disputeId: string;
  eventType: string;
  detail: string;
  locale?: string;
}): { subject: string; html: string; text: string } => {
  const locale = normalizeEmailLocale(params.locale);
  const copy = disputeLifecycleCopy[locale];
  const name = escapeHtml(params.name);
  const event = localizedDisputeLifecycleEvent(params.eventType, locale, params.detail);
  const detail = escapeHtml(event.body ?? params.detail);
  const reference = disputeReference(params.disputeId);
  const disputeId = escapeHtml(reference);
  const eventType = escapeHtml(event.label);
  const greeting =
    locale === 'ar'
      ? `مرحباً ${name || 'بك'}،`
      : locale === 'ary'
        ? `سلام ${name || 'عليك'}،`
        : locale === 'fr'
          ? `Bonjour ${name || ''},`
          : locale === 'es'
            ? `Hola ${name || ''},`
            : `Hello ${name || 'there'},`;
  const html = latacheEmailLayout({
    documentTitle: copy.subject,
    preheader: copy.intro,
    locale,
    content: `<h1 class="email-title" style="margin:0;color:#60230c;font-family:Georgia,'Times New Roman',serif;font-size:42px;line-height:50px;text-align:center">${copy.title}</h1>
      <p style="margin:20px 0 12px;color:#a66229;font-size:21px;line-height:29px;text-align:center">${greeting}</p>
      <p style="margin:0 0 18px;color:#563226;font-size:16px;line-height:25px;text-align:center">${copy.intro}</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:18px 0;border:1px solid #efd7ad;border-radius:16px;background:#fff5e4;font-size:14px">
        <tr><td style="padding:10px 12px;color:#8c551f;font-weight:bold">${copy.caseLabel}</td><td dir="ltr" style="padding:10px 12px;color:#4b2112;text-align:left">${disputeId}</td></tr>
        <tr><td style="padding:10px 12px;color:#8c551f;font-weight:bold">${copy.actionLabel}</td><td style="padding:10px 12px;color:#4b2112">${eventType}</td></tr>
      </table>
      <p style="margin:0 0 16px;color:#563226;font-size:15px;line-height:24px;text-align:${isRtlEmailLocale(locale) ? 'right' : 'left'}">${detail}</p>
      <p style="margin:0;color:#a66229;font-size:13px;line-height:20px;text-align:center">${escapeHtml(copy.cta)}</p>`,
  });
  return {
    subject: copy.subject,
    html,
    text: `${copy.subject}\n${copy.caseLabel}: ${reference}\n${copy.actionLabel}: ${event.label}\n${event.body ?? params.detail}\n\n${copy.cta}`,
  };
};

interface BookingLifecycleCopy {
  bookingLabel: string;
  greeting: (name: string) => string;
  cta: string;
  /** Label on the button that opens the booking in the web app. */
  openLabel: string;
}

const bookingLifecycleCopy: Record<EmailLocale, BookingLifecycleCopy> = {
  en: {
    bookingLabel: 'Booking',
    greeting: (name) => `Hello ${name || 'there'},`,
    cta: 'Open the Latache app to see the full details and respond if needed.',
    openLabel: "Open booking",
  },
  ar: {
    bookingLabel: 'الحجز',
    greeting: (name) => `مرحباً ${name || 'بك'}،`,
    cta: 'افتح تطبيق Latache للاطلاع على كامل التفاصيل والرد إذا لزم الأمر.',
    openLabel: "افتح الحجز",
  },
  ary: {
    bookingLabel: 'الحجز',
    greeting: (name) => `سلام ${name || 'عليك'}،`,
    cta: 'حل تطبيق Latache باش تشوف التفاصيل كاملة وتجاوب إلا كان خاصك.',
    openLabel: "حل الحجز",
  },
  fr: {
    bookingLabel: 'Réservation',
    greeting: (name) => `Bonjour ${name || ''},`,
    cta: "Ouvrez l'application Latache pour voir tous les détails et répondre si nécessaire.",
    openLabel: "Ouvrir la réservation",
  },
  es: {
    bookingLabel: 'Reserva',
    greeting: (name) => `Hola ${name || ''},`,
    cta: 'Abre la app de Latache para ver todos los detalles y responder si es necesario.',
    openLabel: "Abrir la reserva",
  },
};

/**
 * Booking lifecycle emails deliberately reuse the same rendered title/body that
 * NotificationTemplateService already produces for the push + in-app channel for
 * this event, so the wording stays identical across channels and every booking
 * event type is covered without a second copy dictionary to keep in sync.
 */
export const bookingLifecycleEmailTemplate = (params: {
  name: string;
  /** Notification entity. The "Booking #id" reference is shown only for entityType 'booking'. */
  entityType?: string | null;
  entityId?: string | null;
  title: string;
  body: string;
  locale?: string;
  /** Facts about the booking (service, when, where, who, price) shown as a card. Values arrive pre-formatted. */
  details?: Array<{ label: string; value: string }>;
  /** Absolute link to the booking in the web app; rendered as a button. */
  actionUrl?: string;
  /** Button text when the link is not a booking (defaults to "Open booking"). */
  actionLabel?: string;
}): { subject: string; html: string; text: string } => {
  const locale = normalizeEmailLocale(params.locale);
  const copy = bookingLifecycleCopy[locale];
  const detailsRows = (params.details ?? [])
    .filter((row) => row.value)
    .map(
      (row) =>
        `<tr><td style="padding:8px 12px;color:#8c551f;font-weight:bold;vertical-align:top;font-size:14px">${escapeHtml(row.label)}</td><td style="padding:8px 12px;color:#4b2112;font-size:14px">${escapeHtml(row.value)}</td></tr>`,
    )
    .join('');
  const detailsCard = detailsRows
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 18px;border:1px solid #efd7ad;border-radius:16px;background:#fffaf0">${detailsRows}</table>`
    : '';
  const button = params.actionUrl
    ? `<table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center" style="margin:6px auto 18px"><tr><td style="border-radius:12px;background:#7a2e14"><a href="${escapeHtml(params.actionUrl)}" style="display:inline-block;padding:13px 28px;color:#ffffff;font-weight:bold;font-size:15px;text-decoration:none;border-radius:12px">${escapeHtml(params.actionLabel ?? copy.openLabel)}</a></td></tr></table>`
    : '';
  const name = escapeHtml(params.name);
  const title = escapeHtml(params.title);
  const body = escapeHtml(params.body);
  // Custom-time requests, paid plans and payable settlements reuse this template;
  // their ids are internal cuids, and labelling them "Booking" was misleading.
  const bookingId = params.entityType === 'booking' && params.entityId ? escapeHtml(params.entityId) : null;
  const reference = bookingId
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:18px 0;border:1px solid #efd7ad;border-radius:16px;background:#fff5e4;font-size:14px">
        <tr><td style="padding:10px 12px;color:#8c551f;font-weight:bold">${copy.bookingLabel}</td><td dir="ltr" style="padding:10px 12px;color:#4b2112;text-align:left">${bookingRef(bookingId)}</td></tr>
      </table>`
    : '<div style="height:6px;line-height:6px;font-size:0">&nbsp;</div>';
  const html = latacheEmailLayout({
    documentTitle: params.title,
    preheader: params.body,
    locale,
    content: `<h1 class="email-title" style="margin:0;color:#60230c;font-family:Georgia,'Times New Roman',serif;font-size:40px;line-height:48px;text-align:center">${title}</h1>
      <p style="margin:20px 0 12px;color:#a66229;font-size:21px;line-height:29px;text-align:center">${copy.greeting(name)}</p>
      ${reference}
      <p style="margin:0 0 16px;color:#563226;font-size:16px;line-height:25px;text-align:${isRtlEmailLocale(locale) ? 'right' : 'left'}">${body}</p>
      ${detailsCard}${button}
      <p style="margin:0;color:#a66229;font-size:13px;line-height:20px;text-align:center">${escapeHtml(copy.cta)}</p>`,
  });
  return {
    subject: params.title,
    html,
    text: [params.title, bookingId ? `${copy.bookingLabel}: ${bookingRef(params.entityId)}` : null, params.body, ...(params.details ?? []).filter((row) => row.value).map((row) => `${row.label}: ${row.value}`), params.actionUrl ? `${params.actionLabel ?? copy.openLabel}: ${params.actionUrl}` : null, '', copy.cta]
      .filter((line) => line !== null)
      .join('\n'),
  };
};
