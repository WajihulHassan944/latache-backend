import { hasBookedStartPassed } from './customer-no-show.util';

describe('hasBookedStartPassed', () => {
  const day = new Date('2026-12-26T00:00:00Z');

  it('uses Moroccan local time (UTC+1)', () => {
    expect(hasBookedStartPassed(day, '10:00', new Date('2026-12-26T08:59:00Z'))).toBe(false);
    expect(hasBookedStartPassed(day, '10:00', new Date('2026-12-26T09:00:00Z'))).toBe(true);
  });

  it('follows the Ramadan clock change (UTC+0)', () => {
    const ramadan = new Date('2026-03-01T00:00:00Z');
    expect(hasBookedStartPassed(ramadan, '10:00', new Date('2026-03-01T09:30:00Z'))).toBe(false);
    expect(hasBookedStartPassed(ramadan, '10:00', new Date('2026-03-01T10:00:00Z'))).toBe(true);
  });

  it('compares whole days first', () => {
    expect(hasBookedStartPassed(day, '09:00', new Date('2026-12-25T20:00:00Z'))).toBe(false);
    expect(hasBookedStartPassed(day, '23:00', new Date('2026-12-27T05:00:00Z'))).toBe(true);
  });
});
