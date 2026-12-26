import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { AccountThrottle, accountTracker, isAccountThrottled } from './account-throttle.decorator';

class Routes {
  @AccountThrottle(3)
  limited(): void {}
  open(): void {}
}
const contextFor = (handler: () => void) => ({ getHandler: () => handler }) as unknown as ExecutionContext;

describe('AccountThrottle', () => {
  it('only applies to decorated routes', () => {
    expect(isAccountThrottled(contextFor(Routes.prototype.limited))).toBe(true);
    expect(isAccountThrottled(contextFor(Routes.prototype.open))).toBe(false);
  });

  it('counts the same email together whatever the IP or letter case', () => {
    expect(accountTracker({ ip: '1.1.1.1', body: { email: ' User@Example.com ' } })).toBe('email:user@example.com');
    expect(accountTracker({ ip: '2.2.2.2', body: { email: 'user@example.com' } })).toBe('email:user@example.com');
  });

  it('falls back to the IP when the body has no usable email', () => {
    expect(accountTracker({ ip: '1.1.1.1', body: { email: { $ne: '' } } })).toBe('ip:1.1.1.1');
    expect(accountTracker({ ip: '1.1.1.1' })).toBe('ip:1.1.1.1');
  });
});
