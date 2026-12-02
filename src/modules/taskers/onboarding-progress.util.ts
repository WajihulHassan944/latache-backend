/**
 * Where a Tasker is in the sign-up wizard. The wizard keeps its draft in the
 * browser, so the server only knows the furthest step reached (reported by
 * PUT /taskers/onboarding/progress) plus whether the email is verified. That
 * is enough for admins to see who stalled and to send a reminder that lists
 * exactly what is left.
 */
export const TASKER_ONBOARDING_STEPS = [
  'verify-email',
  'profile',
  'select-area',
  'identity',
  'availability',
  'professional-details',
  'review',
] as const;

export type TaskerOnboardingStep = (typeof TASKER_ONBOARDING_STEPS)[number];

/** Steps the wizard may report (email verification is known server-side). */
export const REPORTABLE_ONBOARDING_STEPS: readonly TaskerOnboardingStep[] = TASKER_ONBOARDING_STEPS.slice(1);

type Locale = 'en' | 'fr' | 'es' | 'ar' | 'ary';

const STEP_LABELS: Record<Locale, Record<TaskerOnboardingStep, string>> = {
  en: {
    'verify-email': 'Verify your email',
    profile: 'Public profile',
    'select-area': 'Service area',
    identity: 'ID verification',
    availability: 'Availability',
    'professional-details': 'Services & rates',
    review: 'Review & submit',
  },
  fr: {
    'verify-email': 'Vérifier votre e-mail',
    profile: 'Profil public',
    'select-area': "Zone d'intervention",
    identity: "Vérification d'identité",
    availability: 'Disponibilités',
    'professional-details': 'Services et tarifs',
    review: 'Vérifier et envoyer',
  },
  es: {
    'verify-email': 'Verifica tu correo',
    profile: 'Perfil público',
    'select-area': 'Zona de servicio',
    identity: 'Verificación de identidad',
    availability: 'Disponibilidad',
    'professional-details': 'Servicios y tarifas',
    review: 'Revisar y enviar',
  },
  ar: {
    'verify-email': 'تأكيد البريد الإلكتروني',
    profile: 'الملف العام',
    'select-area': 'منطقة الخدمة',
    identity: 'التحقق من الهوية',
    availability: 'أوقات التوفر',
    'professional-details': 'الخدمات والأسعار',
    review: 'المراجعة والإرسال',
  },
  ary: {
    'verify-email': 'أكد الإيميل ديالك',
    profile: 'البروفايل',
    'select-area': 'المنطقة ديال الخدمة',
    identity: 'التحقق من الهوية',
    availability: 'الأوقات اللي كتكون فيهم متوفر',
    'professional-details': 'الخدمات والثمن',
    review: 'راجع وصيفط',
  },
};

export function onboardingLocale(value: string | null | undefined): Locale {
  return (['en', 'fr', 'es', 'ar', 'ary'] as const).includes(value as Locale) ? (value as Locale) : 'en';
}

export function onboardingStepLabel(step: TaskerOnboardingStep, locale?: string | null): string {
  return STEP_LABELS[onboardingLocale(locale)][step];
}

export interface TaskerOnboardingProgress {
  /** Steps fully done. */
  completed: number;
  total: number;
  percent: number;
  /** First step not yet done (what the reminder links to). */
  nextStep: TaskerOnboardingStep;
  nextStepLabel: string;
  remaining: Array<{ step: TaskerOnboardingStep; label: string }>;
}

/**
 * Reaching a step means every step before it is done. Unverified email means
 * nothing is done yet; verified with no report means only verification is.
 */
export function taskerOnboardingProgress(
  input: { isVerified: boolean; onboardingStep: string | null },
  locale?: string | null,
): TaskerOnboardingProgress {
  const total = TASKER_ONBOARDING_STEPS.length;
  const reached = TASKER_ONBOARDING_STEPS.indexOf(input.onboardingStep as TaskerOnboardingStep);
  // The wizard is only reachable after verifying, so a reported step implies it.
  const completed = reached > 0 ? reached : input.isVerified ? 1 : 0;
  const remainingSteps = TASKER_ONBOARDING_STEPS.slice(completed);
  return {
    completed,
    total,
    percent: Math.round((completed / total) * 100),
    nextStep: remainingSteps[0] ?? 'review',
    nextStepLabel: onboardingStepLabel(remainingSteps[0] ?? 'review', locale),
    remaining: remainingSteps.map((step) => ({ step, label: onboardingStepLabel(step, locale) })),
  };
}

/** Wizard route for a step; email verification resumes from the login page. */
export function onboardingStepPath(step: TaskerOnboardingStep): string {
  return step === 'verify-email' ? 'tasker/login' : `tasker/onboarding/${step}`;
}
