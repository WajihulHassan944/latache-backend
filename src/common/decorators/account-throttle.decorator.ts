import { applyDecorators, SetMetadata, type ExecutionContext } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

const ACCOUNT_THROTTLED = 'latache:account-throttled';
const ONE_HOUR_MS = 3_600_000;

/** Name of the throttler registered in AppModule that counts per email instead of per IP. */
export const ACCOUNT_THROTTLER = 'account';

/**
 * Caps how often a route may be used for one email address, whatever IP the
 * requests come from. The per-IP limit alone does not stop one-time codes
 * being requested or guessed from many addresses at once.
 */
export const AccountThrottle = (limit: number, ttl = ONE_HOUR_MS): MethodDecorator =>
  applyDecorators(SetMetadata(ACCOUNT_THROTTLED, true), Throttle({ [ACCOUNT_THROTTLER]: { limit, ttl } }));

export const isAccountThrottled = (context: ExecutionContext): boolean =>
  Reflect.getMetadata(ACCOUNT_THROTTLED, context.getHandler()) === true;

/** Guards run before validation, so the body is still raw here. */
export const accountTracker = (request: Record<string, unknown>): string => {
  const email = (request.body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' && email.trim()
    ? `email:${email.trim().toLowerCase().slice(0, 320)}`
    : `ip:${String(request.ip)}`;
};
