import { escapeHtml } from '../../common/utils/html.util';

// PNG, not SVG: Gmail and Outlook do not render SVG images. Served by the web app's /public.
export const LATACHE_EMAIL_LOGO_URL = process.env.EMAIL_LOGO_URL ?? 'https://xn--latche-yta.com/images/logo-email.png';

export const LATACHE_EMAIL_ASSETS = {
  header: {
    url: 'https://res.cloudinary.com/daflot6fo/image/upload/v1786533881/latache-email-header_hcqhvb.png',
  },
  shield: {
    url: 'https://res.cloudinary.com/daflot6fo/image/upload/v1786533881/latache-security-shield_oioyd1.png',
  },
  footer: {
    url: 'https://res.cloudinary.com/daflot6fo/image/upload/v1786533881/latache-email-footer_abofsj.png',
  },
} as const;

export type EmailLocale = 'en' | 'ar' | 'ary' | 'fr' | 'es';

export const normalizeEmailLocale = (locale?: string): EmailLocale => {
  const normalized = locale?.trim().toLowerCase().replace('_', '-');
  if (normalized === 'ar' || normalized?.startsWith('ar-')) return 'ar';
  if (normalized === 'ary' || normalized?.startsWith('ary-')) return 'ary';
  if (normalized === 'fr' || normalized?.startsWith('fr-')) return 'fr';
  if (normalized === 'es' || normalized?.startsWith('es-')) return 'es';
  return 'en';
};

/** Only Arabic and Moroccan Darija render right-to-left; French/Spanish stay LTR like English. */
export const isRtlEmailLocale = (locale: EmailLocale): boolean => locale === 'ar' || locale === 'ary';

interface EmailLayoutCopy {
  securityTitle: string;
  securityBody: string;
  rights: string;
  footerTagline: string;
}

const LAYOUT_COPY: Record<EmailLocale, EmailLayoutCopy> = {
  en: {
    securityTitle: 'Your security is our priority.',
    securityBody: 'Never share this code or your password with anyone.',
    rights: 'All rights reserved.',
    footerTagline: 'Connecting you with trusted professionals.',
  },
  ar: {
    securityTitle: 'أمانك هو أولويتنا.',
    securityBody: 'لا تشارك هذا الرمز أو كلمة المرور مع أي شخص.',
    rights: 'جميع الحقوق محفوظة.',
    footerTagline: 'نصلك بمهنيين موثوقين.',
  },
  ary: {
    securityTitle: 'الحماية ديالك هي الأولوية ديالنا.',
    securityBody: 'ماتشاركش هاد الكود ولا الموط باس ديالك مع حتى واحد.',
    rights: 'الحقوق كلها محفوظة.',
    footerTagline: 'كنربطوك بمهنيين ثقة.',
  },
  fr: {
    securityTitle: 'Votre sécurité est notre priorité.',
    securityBody: 'Ne partagez jamais ce code ou votre mot de passe avec qui que ce soit.',
    rights: 'Tous droits réservés.',
    footerTagline: 'Nous vous mettons en relation avec des professionnels de confiance.',
  },
  es: {
    securityTitle: 'Tu seguridad es nuestra prioridad.',
    securityBody: 'Nunca compartas este código ni tu contraseña con nadie.',
    rights: 'Todos los derechos reservados.',
    footerTagline: 'Te conectamos con profesionales de confianza.',
  },
};

export interface LatacheEmailLayoutParams {
  documentTitle: string;
  preheader: string;
  locale?: string;
  content: string;
  /**
   * Security emphasis (shield artwork + "never share this code" panel). Only for
   * emails that carry a secret: account OTPs and credential emails. Omit it for
   * booking/dispute/finance emails, where a code/password warning is irrelevant.
   * Pass {} for the default OTP wording, or a custom title/body.
   */
  securityNotice?: { title?: string; body?: string };
}

export const latacheEmailLayout = (params: LatacheEmailLayoutParams): string => {
  const locale = normalizeEmailLocale(params.locale);
  const copy = LAYOUT_COPY[locale];
  const rtl = isRtlEmailLocale(locale);
  const year = new Date().getUTCFullYear();
  const direction = rtl ? 'rtl' : 'ltr';
  const textAlign = rtl ? 'right' : 'left';
  const notice = params.securityNotice;
  const securityPanel = notice
    ? `<tr>
            <td class="email-pad" style="padding:0 48px 36px;background:#ffffff">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-top:1px solid #efe6da">
                <tr>
                  <td style="padding:18px 0 0;color:#7a6457;font-size:13px;line-height:20px;text-align:${textAlign}">
                    <strong style="color:#3d1d10">${escapeHtml(notice.title ?? copy.securityTitle)}</strong> ${escapeHtml(notice.body ?? copy.securityBody)}
                  </td>
                </tr>
              </table>
            </td>
          </tr>`
    : `<tr><td style="padding:0 0 32px;background:#ffffff;font-size:0;line-height:0">&nbsp;</td></tr>`;

  return `<!doctype html>
<html lang="${locale}" dir="${direction}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light only">
  <meta name="supported-color-schemes" content="light">
  <title>${escapeHtml(params.documentTitle)}</title>
  <style>
    @media only screen and (max-width: 640px) {
      .email-frame { width: 100% !important; border-radius: 0 !important; }
      .email-pad { padding-left: 24px !important; padding-right: 24px !important; }
      .email-title { font-size: 28px !important; line-height: 34px !important; }
      .header-logo { width: 150px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:#f5efe7;color:#3d1d10;font-family:'Helvetica Neue',Arial,sans-serif;direction:${direction};text-align:${textAlign}">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escapeHtml(params.preheader)}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background:#f5efe7">
    <tr>
      <td align="center" style="padding:32px 12px">
        <table data-latache-email-shell="v2" role="presentation" class="email-frame" width="600" cellspacing="0" cellpadding="0" border="0" style="width:600px;max-width:600px;background:#ffffff;border:1px solid #ece2d5;border-radius:18px;overflow:hidden">
          <tr>
            <td align="center" style="padding:28px 24px 24px;background:#fbf6ef;border-bottom:3px solid #9c3f1d;text-align:center;direction:ltr">
              <img class="header-logo" src="${LATACHE_EMAIL_LOGO_URL}" width="170" alt="Latache" style="display:inline-block;width:170px;max-width:60%;height:auto;border:0">
            </td>
          </tr>
          <tr>
            <td class="email-pad" style="padding:40px 48px 12px;background:#ffffff;text-align:center">
              ${params.content}
            </td>
          </tr>
          ${securityPanel}
        </table>
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" class="email-frame" style="width:600px;max-width:600px">
          <tr>
            <td style="padding:22px 24px 6px;text-align:center;direction:ltr">
              <a href="https://www.facebook.com/latache" style="margin:0 8px;color:#9c3f1d;font-size:12px;text-decoration:none">Facebook</a>
              <a href="https://www.instagram.com/latache" style="margin:0 8px;color:#9c3f1d;font-size:12px;text-decoration:none">Instagram</a>
              <a href="https://www.linkedin.com/company/latache" style="margin:0 8px;color:#9c3f1d;font-size:12px;text-decoration:none">LinkedIn</a>
            </td>
          </tr>
          <tr>
            <td style="padding:6px 24px 0;color:#9a8678;font-size:12px;line-height:19px;text-align:center">
              &copy; ${year} Latache. ${copy.rights}<br>${copy.footerTagline}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
};
