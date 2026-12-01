/**
 * Public trust badges on a Tasker's profile and listing card
 * ("Responds within 1 hour", "4.8 average rating", ...).
 *
 * They are computed from real activity by TrustBadgesService (monthly and on
 * approval) and stored on TaskerProfile.trustBadges. An administrator can
 * replace them with their own selection (TaskerProfile.trustBadgesOverride);
 * an override, even an empty list, always wins over the computed badges.
 * The FE renders each badge's text from its code plus the numeric facts here.
 */
export const TRUST_BADGE_CODES = [
  'fast_response',
  'top_rated',
  'reliable',
  'weekend_availability',
  'experienced',
] as const;

export type TrustBadgeCode = (typeof TRUST_BADGE_CODES)[number];

export interface TrustBadge {
  code: TrustBadgeCode;
  /** fast_response: median minutes to answer a request. */
  responseMinutes?: number;
  /** top_rated: average rating and the review count it comes from. */
  rating?: number;
  reviewsCount?: number;
  /** reliable: share of accepted jobs completed without a Tasker cancellation (0-100). */
  completionRate?: number;
  completedTasks?: number;
  /** experienced: years of experience. */
  years?: number;
}

const CODES = new Set<string>(TRUST_BADGE_CODES);

export function sanitizeTrustBadges(value: unknown): TrustBadge[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const badges: TrustBadge[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as Record<string, unknown>;
    const code = typeof raw.code === 'string' ? raw.code : '';
    if (!CODES.has(code) || seen.has(code)) continue;
    seen.add(code);
    const badge: TrustBadge = { code: code as TrustBadgeCode };
    for (const key of ['responseMinutes', 'rating', 'reviewsCount', 'completionRate', 'completedTasks', 'years'] as const) {
      const number = Number(raw[key]);
      if (raw[key] !== undefined && raw[key] !== null && Number.isFinite(number)) badge[key] = number;
    }
    badges.push(badge);
  }
  return badges;
}

/** The badges customers see: the admin override when one is set, else the computed set. */
export function publicTrustBadges(computed: unknown, override: unknown): TrustBadge[] {
  if (Array.isArray(override)) return sanitizeTrustBadges(override);
  return sanitizeTrustBadges(computed);
}
