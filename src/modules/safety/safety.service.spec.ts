import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AdminAlertsService } from '../admin-alerts/admin-alerts.service';
import type { AdminAuditService } from '../admin-audit/admin-audit.service';
import type { MailService } from '../mail/mail.service';
import type { PrismaService } from '../../database/prisma.service';
import { SafetyService, SAFETY_MAX_REPORTS_PER_BOOKING } from './safety.service';

function setup(booking: Record<string, unknown> | null, existingReports = 0) {
  const created: Record<string, unknown>[] = [];
  const prisma = {
    booking: { findUnique: jest.fn().mockResolvedValue(booking) },
    safetyReport: {
      count: jest.fn().mockResolvedValue(existingReports),
      create: jest.fn().mockImplementation(({ data }) => {
        const row = { id: 'sr1', status: 'open', createdAt: new Date('2026-12-07T10:00:00Z'), ...data };
        created.push(row);
        return Promise.resolve(row);
      }),
      // emailSafetyTeam runs in the background; make it a no-op.
      findUnique: jest.fn().mockResolvedValue(null),
    },
    user: { findMany: jest.fn().mockResolvedValue([]) },
  } as unknown as PrismaService;
  const alerts = { raise: jest.fn().mockResolvedValue(undefined) } as unknown as AdminAlertsService;
  const audit = { record: jest.fn() } as unknown as AdminAuditService;
  const mail = { sendRenderedEmail: jest.fn() } as unknown as MailService;
  const service = new SafetyService(prisma, alerts, audit, mail);
  return { service, prisma, alerts, created };
}

const active = { id: 194, status: 'in_progress', customerId: 10, taskerId: 20, taskCompletedAt: null };

describe('SafetyService', () => {
  it('lets the customer report during an active job and raises a critical alert', async () => {
    const { service, alerts, created } = setup(active);
    const result = await service.create(10, 194, { category: 'harassment', message: 'He is shouting', lat: 33.57, lng: -7.59 });
    expect(result.reference).toMatch(/^SR-[A-Z2-9]{5}$/);
    expect(created[0]).toMatchObject({ reporterRole: 'customer', category: 'harassment', bookingStatus: 'in_progress', locationLat: 33.57 });
    expect(alerts.raise).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'safety.report', severity: 'critical', entityType: 'safety_report', link: '/admin/safety?open=sr1' }),
    );
  });

  it('records the Tasker role when the Tasker reports', async () => {
    const { service, created } = setup(active);
    await service.create(20, 194, { category: 'unsafe' });
    expect(created[0]).toMatchObject({ reporterRole: 'tasker', locationLat: null, locationLng: null });
  });

  it('rejects people who are not on the booking', async () => {
    const { service } = setup(active);
    await expect(service.create(99, 194, { category: 'theft' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('404s an unknown booking', async () => {
    const { service } = setup(null);
    await expect(service.create(10, 1, { category: 'theft' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses pending / cancelled bookings and jobs completed more than 24 h ago', async () => {
    for (const booking of [
      { ...active, status: 'pending' },
      { ...active, status: 'cancelled' },
      { ...active, status: 'completed', taskCompletedAt: new Date(Date.now() - 25 * 3600_000) },
    ]) {
      const { service } = setup(booking);
      await expect(service.create(10, 194, { category: 'other' })).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('still accepts a report within 24 h of completion', async () => {
    const { service } = setup({ ...active, status: 'completed', taskCompletedAt: new Date(Date.now() - 2 * 3600_000) });
    await expect(service.create(10, 194, { category: 'property_damage' })).resolves.toBeDefined();
  });

  it('requires both coordinates or neither', async () => {
    const { service } = setup(active);
    await expect(service.create(10, 194, { category: 'unsafe', lat: 33.5 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('caps reports per reporter per booking', async () => {
    const { service } = setup(active, SAFETY_MAX_REPORTS_PER_BOOKING);
    await expect(service.create(10, 194, { category: 'unsafe' })).rejects.toBeInstanceOf(BadRequestException);
  });
});
