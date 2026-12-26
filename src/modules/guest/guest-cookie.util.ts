import type { CookieOptions, Request, Response } from 'express';
import { extractBearerToken } from '../../common/utils/token.util';

/**
 * The website keeps its guest token in this HttpOnly cookie so page scripts can
 * never read it. The mobile apps keep sending `Authorization: Bearer <token>`.
 */
export const GUEST_COOKIE = 'latache_guest';

const cookieOptions = (): CookieOptions => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/api',
});

export const readGuestCookie = (request: Pick<Request, 'headers'>): string | null => {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0 && part.slice(0, separator).trim() === GUEST_COOKIE) {
      return part.slice(separator + 1).trim() || null;
    }
  }
  return null;
};

/** An Authorization header always wins; the cookie is only read when none was sent. */
export const extractGuestAwareToken = (request: Pick<Request, 'headers'>): string | null =>
  request.headers.authorization
    ? extractBearerToken(request.headers.authorization)
    : readGuestCookie(request);

export const setGuestCookie = (response: Response, token: string, expiresAt: Date): void => {
  response.cookie(GUEST_COOKIE, token, { ...cookieOptions(), expires: expiresAt });
};

export const clearGuestCookie = (response: Response): void => {
  response.clearCookie(GUEST_COOKIE, cookieOptions());
};
