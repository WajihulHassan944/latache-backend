import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AdminAuditService } from '../admin-audit/admin-audit.service';
import { AdminAlertsService } from '../admin-alerts/admin-alerts.service';

export interface NameInput {
  firstName?: string | null;
  lastName?: string | null;
}

export interface PendingNameChangeView {
  id: string;
  firstName: string;
  lastName: string;
  requestedAt: string;
}

const clean = (value: string | null | undefined) => (value ?? '').trim();

/**
 * Name changes by customers and Taskers (client doc, Dec 07):
 * - every change is written to the activity log against that person, so it
 *   shows in the global log and on their 360 profile;
 * - a Tasker who has ever been approved cannot switch their public name on
 *   their own: the new name becomes a pending request an admin approves, and
 *   the old name stays live (and they keep working) meanwhile.
 */
@Injectable()
export class NameChangesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
    private readonly alerts: AdminAlertsService,
  ) {}

  /**
   * Call before saving a profile update. Returns the name fields that may be
   * written now (empty when the change was turned into a request, or when the
   * name did not change) and records the log entry.
   */
  async intercept(userId: number, input: NameInput): Promise<{ apply: NameInput; requested: boolean }> {
    if (input.firstName === undefined && input.lastName === undefined) return { apply: {}, requested: false };
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true, taskerProfile: { select: { approvedAt: true } } },
    });
    if (!user) return { apply: input, requested: false };
    const oldFirst = clean(user.firstName);
    const oldLast = clean(user.lastName);
    const newFirst = input.firstName === undefined ? oldFirst : clean(input.firstName);
    const newLast = input.lastName === undefined ? oldLast : clean(input.lastName);
    if (newFirst === oldFirst && newLast === oldLast) return { apply: {}, requested: false };

    if (user.taskerProfile?.approvedAt) {
      await this.prisma.$transaction(async (transaction) => {
        await transaction.nameChangeRequest.updateMany({
          where: { userId, status: 'pending' },
          data: { status: 'superseded', reviewedAt: new Date() },
        });
        const request = await transaction.nameChangeRequest.create({
          data: { userId, oldFirstName: oldFirst, oldLastName: oldLast, newFirstName: newFirst, newLastName: newLast },
        });
        await this.audit.record(
          {
            actorId: userId,
            targetUserId: userId,
            action: 'name_change_requested',
            entityType: 'user',
            entityId: userId,
            metadata: { requestId: request.id, from: `${oldFirst} ${oldLast}`.trim(), to: `${newFirst} ${newLast}`.trim() },
          },
          transaction,
        );
      });
      await this.alerts.raise({
        type: 'tasker.name_change_requested',
        severity: 'warning',
        title: `Name change request: ${`${oldFirst} ${oldLast}`.trim()} → ${`${newFirst} ${newLast}`.trim()}`,
        body: 'An approved Tasker asked to change their public name. Approve or reject it on their profile.',
        link: `/admin/profile/tasker/${userId}`,
        entityType: 'user',
        entityId: userId,
      });
      return { apply: {}, requested: true };
    }

    await this.audit.record({
      actorId: userId,
      targetUserId: userId,
      action: 'profile_name_changed',
      entityType: 'user',
      entityId: userId,
      metadata: { from: `${oldFirst} ${oldLast}`.trim(), to: `${newFirst} ${newLast}`.trim() },
    });
    return { apply: { firstName: newFirst, lastName: newLast }, requested: false };
  }

  async pendingFor(userId: number): Promise<PendingNameChangeView | null> {
    const row = await this.prisma.nameChangeRequest.findFirst({
      where: { userId, status: 'pending' },
      orderBy: { createdAt: 'desc' },
    });
    return row
      ? { id: row.id, firstName: row.newFirstName, lastName: row.newLastName, requestedAt: row.createdAt.toISOString() }
      : null;
  }

  /** The Tasker withdraws their own pending request. */
  async cancelPending(userId: number): Promise<void> {
    const { count } = await this.prisma.nameChangeRequest.updateMany({
      where: { userId, status: 'pending' },
      data: { status: 'cancelled', reviewedAt: new Date() },
    });
    if (count > 0) {
      await this.audit.record({ actorId: userId, targetUserId: userId, action: 'name_change_cancelled', entityType: 'user', entityId: userId });
    }
  }
}
