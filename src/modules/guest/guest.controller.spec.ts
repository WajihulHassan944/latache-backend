import 'reflect-metadata';
import { GuestController } from './guest.controller';
import type { GuestService } from './guest.service';
import type { User } from '../../generated/prisma/client';

const response = () =>
  ({ cookie: jest.fn(), clearCookie: jest.fn() }) as unknown as Parameters<GuestController['createToken']>[2] & {
    cookie: jest.Mock;
    clearCookie: jest.Mock;
  };

describe('GuestController', () => {
  it('creates a token using request IP/User-Agent and the caller-supplied deviceId', async () => {
    const guests = {
      createSession: jest.fn().mockResolvedValue({
        guestId: 'guest_x',
        token: 'a'.repeat(128),
        expiresAt: new Date(),
      }),
    } as unknown as GuestService;
    const controller = new GuestController(guests);

    const request = {
      ip: '203.0.113.7',
      headers: { 'user-agent': 'jest-agent' },
    } as unknown as Parameters<GuestController['createToken']>[1];

    await controller.createToken({ deviceId: 'device-1' }, request, response());

    expect(guests.createSession).toHaveBeenCalledWith(
      { deviceId: 'device-1' },
      { ipAddress: '203.0.113.7', userAgent: 'jest-agent' },
    );
  });

  it('never returns tokenHash from the creation response', async () => {
    const guests = {
      createSession: jest
        .fn()
        .mockResolvedValue({ guestId: 'guest_x', token: 'a'.repeat(128), expiresAt: new Date() }),
    } as unknown as GuestService;
    const controller = new GuestController(guests);
    const request = { ip: '127.0.0.1', headers: {} } as unknown as Parameters<
      GuestController['createToken']
    >[1];

    const result = await controller.createToken({}, request, response());
    expect(result).not.toHaveProperty('tokenHash');
    expect(Object.keys(result).sort()).toEqual(['expiresAt', 'guestId', 'token']);
  });

  it('converts using the authenticated caller id, ignoring any user-supplied id', async () => {
    const guests = {
      convert: jest.fn().mockResolvedValue({ guestId: 'guest_x', linked: true }),
    } as unknown as GuestService;
    const controller = new GuestController(guests);

    const user = { id: 42 } as User;
    const bare = { headers: {} } as unknown as Parameters<GuestController['convert']>[2];
    await controller.convert(user, { guestToken: 'a'.repeat(128) }, bare, response());

    expect(guests.convert).toHaveBeenCalledWith('a'.repeat(128), 42);
  });

  it('puts the token in an HttpOnly cookie, not the body, when the website asks for it', async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const guests = {
      createSession: jest.fn().mockResolvedValue({ guestId: 'guest_x', token: 'b'.repeat(128), expiresAt }),
    } as unknown as GuestService;
    const res = response();
    const request = { ip: '127.0.0.1', headers: {} } as unknown as Parameters<GuestController['createToken']>[1];

    const result = await new GuestController(guests).createToken({ useCookie: true }, request, res);

    expect(result).toEqual({ guestId: 'guest_x', expiresAt });
    expect(res.cookie).toHaveBeenCalledWith(
      'latache_guest',
      'b'.repeat(128),
      expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/api', expires: expiresAt }),
    );
  });

  it('converts from the cookie and clears it', async () => {
    const guests = {
      convert: jest.fn().mockResolvedValue({ guestId: 'guest_x', linked: true }),
    } as unknown as GuestService;
    const res = response();
    const request = {
      headers: { cookie: `NEXT_LOCALE=en; latache_guest=${'c'.repeat(128)}` },
    } as unknown as Parameters<GuestController['convert']>[2];

    await new GuestController(guests).convert({ id: 7 } as User, {}, request, res);

    expect(guests.convert).toHaveBeenCalledWith('c'.repeat(128), 7);
    expect(res.clearCookie).toHaveBeenCalledWith('latache_guest', expect.objectContaining({ path: '/api' }));
  });

  it('rate-limits token creation', () => {
    const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', GuestController.prototype.createToken);
    const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', GuestController.prototype.createToken);
    expect(limit).toBeGreaterThan(0);
    expect(ttl).toBeGreaterThan(0);
  });
});
