import { TaskerFinanceService } from './tasker-finance.service';
import type { PrismaService } from '../../database/prisma.service';
import type { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { RealtimeOutboxService } from '../realtime/realtime-outbox.service';

const HOUR = 3_600_000;

function build(completedHoursAgo: number, filingWindowHours: number) {
  const now = new Date('2026-12-02T12:00:00Z');
  const earning = {
    id: 'earning-1',
    bookingId: 42,
    taskerId: 9,
    status: 'pending',
    isBlocked: false,
    releasedAt: null,
    clearsAt: new Date(now.getTime() - HOUR),
    holdExtendedUntil: null,
  };
  const transaction = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'earning-1' }]),
    taskerEarning: {
      findUnique: jest.fn().mockResolvedValue({ bookingId: 42 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue(earning),
      update: jest.fn(),
    },
    booking: {
      findUnique: jest.fn().mockResolvedValue({
        taskCompletedAt: new Date(now.getTime() - completedHoursAgo * HOUR),
        completionApprovedAt: null,
        completionSubmittedAt: null,
      }),
    },
    taskComplaint: { count: jest.fn().mockResolvedValue(0) },
    stripeChargeback: { count: jest.fn().mockResolvedValue(0) },
  };
  const prisma = {
    $transaction: jest.fn((callback: (tx: typeof transaction) => unknown) => callback(transaction)),
  } as unknown as PrismaService;
  const settings = {
    taskerFinancePolicy: jest.fn().mockResolvedValue({ earningClearanceDays: 1 }),
    disputePolicy: jest.fn().mockResolvedValue({ filingWindowHours }),
  } as unknown as PlatformSettingsService;
  const service = new TaskerFinanceService(
    prisma,
    settings,
    {} as NotificationsService,
    {} as RealtimeOutboxService,
  );
  return { service, transaction, now };
}

describe('TaskerFinanceService.releaseMatureEarning escrow vs dispute window', () => {
  it('keeps the earning in escrow until the dispute filing window closes', async () => {
    // Cleared after 1 day, but the window is 72 h and the job finished 30 h ago.
    const { service, transaction, now } = build(30, 72);
    await expect(service.releaseMatureEarning('earning-1', now)).resolves.toBe(false);
    expect(transaction.taskerEarning.update).toHaveBeenCalledWith({
      where: { id: 'earning-1' },
      data: { holdExtendedUntil: new Date(now.getTime() + 42 * HOUR) },
    });
    expect(transaction.taskComplaint.count).not.toHaveBeenCalled();
  });

  it('moves on to the normal release checks once the window has closed', async () => {
    const { service, transaction, now } = build(80, 72);
    await service.releaseMatureEarning('earning-1', now).catch(() => undefined);
    expect(transaction.taskComplaint.count).toHaveBeenCalled();
    expect(transaction.taskerEarning.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ holdExtendedUntil: expect.any(Date) }) }),
    );
  });
});
