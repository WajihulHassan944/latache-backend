import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { User } from '../../generated/prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { normalizePagination } from '../../common/utils/pagination.util';
import { AdminAuditService } from '../admin-audit/admin-audit.service';
import { NotificationsService } from '../notifications/notifications.service';

type RequestRow = {
  id: string;
  userId: number;
  oldFirstName: string;
  oldLastName: string;
  newFirstName: string;
  newLastName: string;
  status: string;
  reviewedById: number | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  createdAt: Date;
  user?: { email: string; profilePicture: string | null } | null;
};

/** Admin review of Taskers' name change requests. */
@Injectable()
export class AdminNameChangesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(query: { status?: string; userId?: number; page?: number; limit?: number }) {
    const { page, limit, offset } = normalizePagination(query.page, query.limit, 30);
    const where = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.userId ? { userId: query.userId } : {}),
    };
    const [rows, totalItems] = await Promise.all([
      this.prisma.nameChangeRequest.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
        include: { user: { select: { email: true, profilePicture: true } } },
      }),
      this.prisma.nameChangeRequest.count({ where }),
    ]);
    return { page, limit, totalItems, totalPages: Math.ceil(totalItems / limit), items: rows.map((row) => this.view(row)) };
  }

  async decide(actor: User, requestId: string, action: 'approve' | 'reject', note?: string) {
    const request = await this.prisma.nameChangeRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundException('Name change request not found');
    if (request.status !== 'pending') throw new ConflictException('This request was already handled');
    const updated = await this.prisma.$transaction(async (transaction) => {
      const row = await transaction.nameChangeRequest.update({
        where: { id: requestId },
        data: {
          status: action === 'approve' ? 'approved' : 'rejected',
          reviewedById: actor.id,
          reviewedAt: new Date(),
          reviewNote: note?.trim() || null,
        },
      });
      if (action === 'approve') {
        await transaction.user.update({
          where: { id: request.userId },
          data: { firstName: request.newFirstName, lastName: request.newLastName },
        });
      }
      await this.audit.record(
        {
          actorId: actor.id,
          targetUserId: request.userId,
          action: action === 'approve' ? 'name_change_approved' : 'name_change_rejected',
          entityType: 'user',
          entityId: request.userId,
          reason: note ?? null,
          metadata: {
            requestId,
            from: `${request.oldFirstName} ${request.oldLastName}`.trim(),
            to: `${request.newFirstName} ${request.newLastName}`.trim(),
          },
        },
        transaction,
      );
      const newName = `${request.newFirstName} ${request.newLastName}`.trim();
      await this.notifications.create(
        request.userId,
        {
          category: 'system',
          type: action === 'approve' ? 'tasker_name_change_approved' : 'tasker_name_change_rejected',
          title: action === 'approve' ? 'Name change approved' : 'Name change not approved',
          body:
            action === 'approve'
              ? `Your profile now shows the name ${newName}.`
              : note?.trim() || `Your request to change your name to ${newName} was not approved.`,
          entityType: 'tasker',
          entityId: String(request.userId),
        },
        transaction,
      );
      return row;
    });
    return this.view(updated);
  }

  private view(row: RequestRow) {
    return {
      id: row.id,
      userId: String(row.userId),
      email: row.user?.email ?? null,
      profilePicture: row.user?.profilePicture ?? null,
      oldName: `${row.oldFirstName} ${row.oldLastName}`.trim(),
      newName: `${row.newFirstName} ${row.newLastName}`.trim(),
      newFirstName: row.newFirstName,
      newLastName: row.newLastName,
      status: row.status,
      reviewedById: row.reviewedById !== null ? String(row.reviewedById) : null,
      reviewedAt: row.reviewedAt?.toISOString() ?? null,
      reviewNote: row.reviewNote,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
