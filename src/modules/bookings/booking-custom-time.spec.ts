import { ConflictException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../database/prisma.service';
import { BookingsService } from './bookings.service';

type SlotContext = { slot: { id: number | null; startTime: string; endTime: string }; isCustomTime: boolean };
type LoadQuoteContext = (
  taskerId: number,
  serviceSlug: string,
  serviceOptionId: number | undefined,
  date: string,
  time: string,
  transaction?: unknown,
  customTime?: unknown,
  allowCustomTime?: boolean,
  durationMinutes?: number,
) => Promise<SlotContext>;

const setup = (
  activeBookings: Array<{ startTime: string; endTime: string }> = [],
  deposit: { status: string } | null = null,
  windows = [{ id: 5, startTime: '09:00', endTime: '11:00' }],
) => {
  const prisma = {
    taskerDeposit: { findUnique: jest.fn().mockResolvedValue(deposit) },
    user: { findFirst: jest.fn().mockResolvedValue({ id: 31 }) },
    service: { findFirst: jest.fn().mockResolvedValue({ id: 8, slug: 'cleaning' }) },
    serviceOption: { findFirst: jest.fn() },
    userService: { findUnique: jest.fn().mockResolvedValue({ hourlyRate: 20 }) },
    userAvailability: {
      findMany: jest.fn().mockResolvedValue(windows),
    },
    booking: { findMany: jest.fn().mockResolvedValue(activeBookings) },
  } as unknown as PrismaService;
  const config = { get: (_key: string, fallback: unknown) => fallback } as unknown as ConfigService;
  const platformSettings = {
    taskerFinancePolicy: jest.fn().mockResolvedValue({ signupDepositEnabled: true, signupDepositAmount: 100 }),
  };
  const service = new BookingsService(
    prisma, {} as never, {} as never, {} as never, config, platformSettings as never, {} as never,
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    {} as never,
  );
  const load = (time: string, allowCustomTime?: boolean, durationMinutes?: number) =>
    (service as unknown as { loadQuoteContext: LoadQuoteContext }).loadQuoteContext(
      31, 'cleaning', undefined, '2099-01-10', time, undefined, undefined, allowCustomTime, durationMinutes,
    );
  return { load };
};

describe('BookingsService custom-time inference', () => {
  it('books the listed slot when the time matches an open slot', async () => {
    const context = await setup().load('09:00');
    expect(context.isCustomTime).toBe(false);
    expect(context.slot).toMatchObject({ id: 5, startTime: '09:00', endTime: '11:00' });
  });

  it('turns a time outside listed availability into a custom-time booking', async () => {
    const context = await setup().load('19:30');
    expect(context.isCustomTime).toBe(true);
    // Dedicated slot spans the minimum billable time (120 min default).
    expect(context.slot).toEqual({ id: null, startTime: '19:30', endTime: '21:30' });
  });

  it('customTime=false keeps the strict open-slot requirement', async () => {
    await expect(setup().load('19:30', false)).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses a custom time that overlaps an active booking', async () => {
    const { load } = setup([{ startTime: '20:00', endTime: '22:00' }]);
    await expect(load('19:30')).rejects.toBeInstanceOf(ConflictException);
  });

  it('books part of an open window when a duration is sent', async () => {
    const { load } = setup([], null, [{ id: 7, startTime: '09:00', endTime: '17:00' }]);
    const context = await load('11:30', true, 180);
    expect(context.isCustomTime).toBe(false);
    expect(context.slot).toMatchObject({ id: 7, startTime: '11:30', endTime: '14:30' });
  });

  it('sends a job longer than the open window as a custom-time request', async () => {
    const { load } = setup([], null, [{ id: 7, startTime: '09:00', endTime: '17:00' }]);
    const context = await load('15:00', true, 240);
    expect(context.isCustomTime).toBe(true);
    expect(context.slot).toEqual({ id: null, startTime: '15:00', endTime: '19:00' });
  });

  it('covers a range across back-to-back windows', async () => {
    const { load } = setup([], null, [
      { id: 7, startTime: '09:00', endTime: '12:00' },
      { id: 8, startTime: '12:00', endTime: '17:00' },
    ]);
    const context = await load('11:00', true, 120);
    expect(context.isCustomTime).toBe(false);
    expect(context.slot).toMatchObject({ id: 7, startTime: '11:00', endTime: '13:00' });
  });

  it('refuses bookings while the Tasker has not paid the security deposit', async () => {
    const { load } = setup([], { status: 'pending' });
    await expect(load('09:00')).rejects.toBeInstanceOf(ConflictException);
  });
});
