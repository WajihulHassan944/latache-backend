import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type User } from '../../../generated/prisma/client';
import { UserRole } from '../../../common/enums/user-role.enum';
import { PrismaService } from '../../../database/prisma.service';
import { AdminAuditService } from '../../admin-audit/admin-audit.service';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  claimAvailabilityRange,
  coveringAvailability,
  LIVE_BOOKING_STATUSES,
} from '../../bookings/booking-availability.util';
import { ConversationsService } from '../../conversations/conversations.service';
import { dateOnlyFromDate } from '../../../common/utils/date.util';
import { parseTimeToMinutes, rangesOverlap } from '../../../common/utils/time.util';
import { PAYMENT_STATUS } from '../../payments/payments.constants';
import { PaymentsService } from '../../payments/payments.service';
import { RealtimeOutboxService } from '../../realtime/realtime-outbox.service';
import { ReferralsService } from '../../referrals/services/referrals.service';
import type { AdminBookingActionDto, AdminBookingsQueryDto, AdminPaginationDto } from '../dto';
import { fullName, money, pagination, workVerificationView } from '../admin-dashboard.utils';
import { ResponseLocalizationService } from '../../localization/response-localization.service';

const ACTIVE_BOOKING_STATUSES = [
  'pending',
  'confirmed',
  'en_route',
  'arrived',
  'in_progress',
  'awaiting_customer_approval',
] as const;
const ACTIVE_DISPUTE_STATUSES = ['open', 'under_investigation', 'escalated'] as const;
const MAX_CSV_ROWS = 10_000;

const startOfUtcMonth = (now = new Date()): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

const parseDateRange = (from?: string, to?: string) => {
  if ((from && !to) || (!from && to)) {
    throw new ConflictException('from and to must be supplied together');
  }
  if (!from || !to) return undefined;
  const start = new Date(`${from}T00:00:00.000Z`);
  const inclusiveEnd = new Date(`${to}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(inclusiveEnd.getTime())) {
    throw new ConflictException('Invalid booking date range');
  }
  if (start > inclusiveEnd) throw new ConflictException('from must be earlier than or equal to to');
  return { gte: start, lt: new Date(inclusiveEnd.getTime() + 86_400_000) };
};

const bookingDisplayId = (id: number): string => `B-${String(id).padStart(4, '0')}`;

const escapeCsv = (value: unknown): string => {
  const stringValue = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(stringValue) ? `"${stringValue.replaceAll('"', '""')}"` : stringValue;
};

@Injectable()
export class AdminBookingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly audit: AdminAuditService,
    private readonly realtime: RealtimeOutboxService,
    private readonly referrals: ReferralsService,
    private readonly payments: PaymentsService,
    private readonly responseLocalization: ResponseLocalizationService,
    private readonly conversations: ConversationsService,
  ) {}

  async list(query: AdminBookingsQueryDto) {
    const { page, limit, skip } = pagination(query.page, query.limit);
    const baseWhere = this.baseWhere(query);
    const where = this.viewWhere(baseWhere, query.view ?? 'all');
    const orderBy = this.orderBy(query.sort);
    const monthStart = startOfUtcMonth();

    const [rows, totalItems, totalVolume, activeTasks, completedMtd, cancelledMtd, disputed] =
      await Promise.all([
        this.prisma.booking.findMany({
          where,
          select: this.listSelect(),
          orderBy,
          skip,
          take: limit,
        }),
        this.prisma.booking.count({ where }),
        this.prisma.booking.count({ where: baseWhere }),
        this.prisma.booking.count({
          where: { ...baseWhere, status: { in: [...ACTIVE_BOOKING_STATUSES] } },
        }),
        this.prisma.booking.count({
          where: {
            ...baseWhere,
            status: 'completed',
            taskCompletedAt: { gte: monthStart },
          },
        }),
        this.prisma.booking.count({
          where: {
            ...baseWhere,
            status: 'cancelled',
            cancelledAt: { gte: monthStart },
          },
        }),
        this.prisma.booking.count({
          where: {
            ...baseWhere,
            complaints: { some: { status: { in: [...ACTIVE_DISPUTE_STATUSES] } } },
          },
        }),
      ]);

    return {
      summary: {
        totalVolume,
        activeTasks,
        completedMtd,
        cancelledMtd,
        disputed,
      },
      view: query.view ?? 'all',
      items: rows.map((booking) => this.listItem(booking)),
      pagination: {
        page,
        limit,
        totalItems,
        totalPages: Math.ceil(totalItems / limit),
      },
    };
  }

  async csv(
    actor: User,
    query: AdminBookingsQueryDto,
    locale: string,
  ): Promise<{ body: string; truncated: boolean }> {
    if (actor.role !== UserRole.SuperAdmin && !actor.permissions.includes('reports.read')) {
      throw new ForbiddenException(
        'CSV booking export requires reports.read in addition to bookings.read',
      );
    }
    const baseWhere = this.baseWhere(query);
    const where = this.viewWhere(baseWhere, query.view ?? 'all');
    const rows = await this.prisma.booking.findMany({
      where,
      select: this.listSelect(),
      orderBy: this.orderBy(query.sort),
      take: MAX_CSV_ROWS + 1,
    });
    const truncated = rows.length > MAX_CSV_ROWS;
    const page = rows.slice(0, MAX_CSV_ROWS);
    const nameMap = await this.responseLocalization.resolveServiceNames(
      page.map((booking) => booking.service.id),
      locale,
    );
    const exported = page.map((booking) => {
      const item = this.listItem(booking);
      return { ...item, service: { ...item.service, name: nameMap.get(booking.service.id) ?? item.service.name } };
    });
    const header = [
      'booking_id',
      'service',
      'date',
      'start_time',
      'completed_at',
      'customer',
      'tasker',
      'status',
      'payment_status',
      'amount',
      'currency',
      'active_disputes',
    ];
    const lines = exported.map((row) =>
      [
        row.bookingId,
        row.service.name ?? '',
        row.date,
        row.startTime,
        row.completedAt ?? '',
        row.customer.name,
        row.tasker.name,
        row.status,
        row.payment.status,
        row.amount.amount,
        row.amount.currency,
        row.activeDisputes,
      ]
        .map(escapeCsv)
        .join(','),
    );
    return { body: [header.join(','), ...lines].join('\n'), truncated };
  }

  async details(id: number) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        customer: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phoneCountryCode: true,
            phoneNumber: true,
            profilePicture: true,
            accountStatus: true,
            customerProfile: { select: { status: true } },
          },
        },
        tasker: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phoneCountryCode: true,
            phoneNumber: true,
            profilePicture: true,
            accountStatus: true,
            taskerProfile: { select: { status: true, rating: true } },
            rating: true,
            isElite: true,
            eliteTier: { select: { code: true, name: true } },
          },
        },
        service: true,
        serviceOption: true,
        availability: true,
        workSession: true,
        workProofs: { orderBy: { createdAt: 'asc' } },
        latestLocation: true,
        complaints: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            category: true,
            status: true,
            priority: true,
            createdAt: true,
            resolvedAt: true,
            resolutionType: true,
            resolutionAmount: true,
            resolutionCurrency: true,
          },
        },
        paymentTransactions: { orderBy: { createdAt: 'desc' } },
        _count: { select: { messages: true, reviews: true } },
      },
    });
    if (!booking) throw new NotFoundException('Booking not found');

    const audit = await this.prisma.adminAuditLog.findMany({
      where: { entityType: 'booking', entityId: String(id) },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { actor: { select: { id: true, firstName: true, lastName: true, email: true } } },
    });

    return {
      id: String(booking.id),
      bookingId: bookingDisplayId(booking.id),
      status: booking.status,
      service: {
        id: String(booking.service.id),
        name: booking.service.name,
        slug: booking.service.slug,
        option: booking.serviceOption
          ? {
              id: String(booking.serviceOption.id),
              name: booking.serviceOption.name,
              slug: booking.serviceOption.slug,
            }
          : null,
      },
      customer: {
        id: String(booking.customer.id),
        name: fullName(booking.customer.firstName, booking.customer.lastName),
        email: booking.customer.email,
        phone: `${booking.customer.phoneCountryCode ?? ''}${booking.customer.phoneNumber ?? ''}`,
        profilePicture: booking.customer.profilePicture ?? '',
        accountStatus: booking.customer.customerProfile?.status ?? booking.customer.accountStatus,
      },
      tasker: {
        id: String(booking.tasker.id),
        name: fullName(booking.tasker.firstName, booking.tasker.lastName),
        email: booking.tasker.email,
        phone: `${booking.tasker.phoneCountryCode ?? ''}${booking.tasker.phoneNumber ?? ''}`,
        profilePicture: booking.tasker.profilePicture ?? '',
        accountStatus: booking.tasker.taskerProfile?.status ?? booking.tasker.accountStatus,
        rating: Number(booking.tasker.taskerProfile?.rating ?? booking.tasker.rating),
        isElite: booking.tasker.isElite,
        eliteTier: booking.tasker.eliteTier,
      },
      schedule: {
        date: booking.bookingDate.toISOString().slice(0, 10),
        startTime: booking.startTime,
        endTime: booking.endTime,
        estimatedDurationMinutes: booking.estimatedDurationMinutes,
        extensionMinutes: booking.extensionMinutes,
      },
      completedAt: booking.taskCompletedAt?.toISOString() ?? null,
      location: {
        label: booking.locationLabel,
        address: booking.venueAddress,
        apartmentSuite: booking.apartmentSuite,
        lat: Number(booking.locationLat),
        lng: Number(booking.locationLng),
        city: booking.locationCity,
        area: booking.locationArea,
      },
      description: booking.description,
      attachments: Array.isArray(booking.attachments) ? booking.attachments : [],
      workVerification: workVerificationView(booking),
      lifecycle: {
        requestedAt: booking.createdAt.toISOString(),
        paidAt: booking.capturedAt?.toISOString() ?? null,
        confirmedAt: booking.confirmedAt?.toISOString() ?? null,
        enRouteAt: booking.enRouteAt?.toISOString() ?? null,
        arrivedAt: booking.arrivedAt?.toISOString() ?? null,
        taskStartedAt: booking.taskStartedAt?.toISOString() ?? null,
        completionSubmittedAt: booking.completionSubmittedAt?.toISOString() ?? null,
        completionApprovalDueAt: booking.completionApprovalDueAt?.toISOString() ?? null,
        completionApprovedAt: booking.completionApprovedAt?.toISOString() ?? null,
        completionApprovedByRole: booking.completionApprovedByRole,
        completionAutoApprovedAt: booking.completionAutoApprovedAt?.toISOString() ?? null,
        taskCompletedAt: booking.taskCompletedAt?.toISOString() ?? null,
        cancelledAt: booking.cancelledAt?.toISOString() ?? null,
        cancelledByRole: booking.cancelledByRole,
        cancellationReason: booking.cancellationReason,
        rescheduledAt: booking.rescheduledAt?.toISOString() ?? null,
      },
      workSession: booking.workSession
        ? {
            status: booking.workSession.status,
            startedAt: booking.workSession.startedAt.toISOString(),
            pausedAt: booking.workSession.pausedAt?.toISOString() ?? null,
            stoppedAt: booking.workSession.stoppedAt?.toISOString() ?? null,
            notes: booking.workSession.notes,
          }
        : null,
      latestTaskerLocation: booking.latestLocation
        ? {
            lat: Number(booking.latestLocation.lat),
            lng: Number(booking.latestLocation.lng),
            capturedAt: booking.latestLocation.capturedAt.toISOString(),
          }
        : null,
      payment: {
        source: booking.paymentSource,
        status: booking.paymentStatus,
        currency: booking.paymentCurrency,
        serviceAmount: booking.serviceAmount === null ? null : money(booking.serviceAmount),
        platformFeeAmount: money(booking.platformFeeAmount),
        commissionRatePercent: money(booking.commissionRatePercent),
        taxAmount: money(booking.taxAmount),
        taxRatePercent: money(booking.taxRatePercent),
        taxInclusive: booking.taxInclusive,
        serviceSurchargeAmount: money(booking.serviceSurchargeAmount),
        tipAmount: money(booking.tipAmount),
        donationAmount: money(booking.donationAmount),
        referralDiscountAmount: money(booking.referralDiscountAmount),
        referralDiscountPercent: money(booking.referralDiscountPercent),
        totalChargedAmount:
          booking.totalChargedAmount === null ? null : money(booking.totalChargedAmount),
        paidAt: booking.paidAt?.toISOString() ?? null,
        stripePaymentIntentId: booking.stripePaymentIntentId,
        failureReason: booking.paymentFailureReason,
        transactions: booking.paymentTransactions.map((transaction) => ({
          id: transaction.id,
          kind: transaction.kind,
          provider: transaction.provider,
          providerReference: transaction.providerReference,
          status: transaction.status,
          amount: money(transaction.amount),
          currency: transaction.currency,
          failureReason: transaction.failureReason,
          createdAt: transaction.createdAt.toISOString(),
        })),
      },
      complaints: booking.complaints.map((complaint) => ({
        id: complaint.id,
        displayId: this.disputeDisplayId(complaint.id),
        category: complaint.category,
        status: complaint.status,
        priority: complaint.priority,
        resolutionType: complaint.resolutionType,
        resolutionAmount:
          complaint.resolutionAmount === null ? null : money(complaint.resolutionAmount),
        resolutionCurrency: complaint.resolutionCurrency,
        createdAt: complaint.createdAt.toISOString(),
        resolvedAt: complaint.resolvedAt?.toISOString() ?? null,
      })),
      counts: { messages: booking._count.messages, reviews: booking._count.reviews },
      audit: audit.map((event) => ({
        id: event.id,
        action: event.action,
        reason: event.reason,
        metadata: event.metadata,
        actor: event.actor
          ? {
              id: String(event.actor.id),
              name: fullName(event.actor.firstName, event.actor.lastName),
              email: event.actor.email,
            }
          : null,
        createdAt: event.createdAt.toISOString(),
      })),
      availableAdminActions: this.availableActions(
        booking.status,
        booking.paymentStatus,
        booking.complaints,
      ),
      createdAt: booking.createdAt.toISOString(),
      updatedAt: booking.updatedAt.toISOString(),
    };
  }

  async messages(id: number, query: AdminPaginationDto) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      select: { id: true, conversationId: true },
    });
    if (!booking) throw new NotFoundException('Booking not found');

    const { page, limit, skip } = pagination(query.page, query.limit);
    const conversation = await this.prisma.conversation.findUniqueOrThrow({
      where: { id: booking.conversationId },
      select: { customerId: true, taskerId: true },
    });

    const [rows, totalItems] = await Promise.all([
      this.prisma.taskMessage.findMany({
        where: { conversationId: booking.conversationId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip,
        take: limit,
        select: { id: true, senderId: true, body: true, readAt: true, createdAt: true },
      }),
      this.prisma.taskMessage.count({ where: { conversationId: booking.conversationId } }),
    ]);

    return {
      conversationId: booking.conversationId,
      bookingId: String(booking.id),
      messages: rows.map((row) => ({
        id: row.id,
        senderId: String(row.senderId),
        senderRole: row.senderId === conversation.customerId ? ('customer' as const) : ('tasker' as const),
        body: row.body ?? '',
        createdAt: row.createdAt.toISOString(),
        readAt: row.readAt?.toISOString() ?? null,
      })),
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
    };
  }

  async action(actor: User, id: number, dto: AdminBookingActionDto) {
    if (dto.action === 'reassign') return this.reassign(actor, id, dto);
    if (dto.action !== 'cancel') throw new ConflictException('Unsupported booking action');
    const reason = (dto.reason ?? '').trim();
    if (reason.length < 5)
      throw new ConflictException('A meaningful cancellation reason is required');

    let refundOutcome = 'none' as 'none' | 'wallet_refunded' | 'card_refund_pending';
    const updated = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${id} FOR UPDATE`;
      const booking = await transaction.booking.findUnique({
        where: { id },
        include: {
          complaints: {
            where: { status: { in: [...ACTIVE_DISPUTE_STATUSES] } },
            select: { id: true },
          },
        },
      });
      if (!booking) throw new NotFoundException('Booking not found');
      if (booking.complaints.length > 0) {
        throw new ConflictException(
          'Resolve active booking disputes before administrative cancellation',
        );
      }
      if (!['pending', 'awaiting_payment', 'confirmed', 'en_route', 'arrived'].includes(booking.status)) {
        throw new ConflictException(
          'Only pending, awaiting-payment, accepted, en-route, or arrived bookings can be administratively cancelled',
        );
      }
      if (
        [PAYMENT_STATUS.Paid, PAYMENT_STATUS.PartiallyRefunded, PAYMENT_STATUS.Refunded].includes(
          booking.paymentStatus as never,
        )
      ) {
        throw new ConflictException(
          'A settled booking must be handled through dispute/refund resolution, not direct cancellation',
        );
      }

      const row = await transaction.booking.update({
        where: { id },
        data: {
          status: 'cancelled',
          cancelledAt: new Date(),
          cancelledByRole: actor.role,
          cancellationReason: reason,
        },
      });
      // Money captured at acceptance is returned in full to the original method.
      refundOutcome = await this.payments.refundAcceptanceCaptureOnCancel(
        id,
        `Administrator cancelled booking: ${reason}`,
        transaction,
      );
      await transaction.userAvailability.updateMany({
        where: { id: booking.availabilityId },
        data: { isBooked: false },
      });
      await this.referrals.releaseCustomerDiscountReservation(
        transaction,
        id,
        `Administrator cancelled booking: ${reason}`,
      );
      await this.audit.record(
        {
          actorId: actor.id,
          action: 'booking_admin_cancelled',
          entityType: 'booking',
          entityId: id,
          reason,
          metadata: { previousStatus: booking.status },
        },
        transaction,
      );
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'booking_cancelled_by_admin',
          title: 'Booking cancelled by Latache',
          body: reason,
          entityType: 'booking',
          entityId: String(id),
        },
        transaction,
      );
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'booking_cancelled_by_admin',
          title: 'Booking cancelled by Latache',
          body: reason,
          entityType: 'booking',
          entityId: String(id),
        },
        transaction,
      );
      await this.realtime.enqueueBooking(
        id,
        'booking:updated',
        {
          bookingId: id,
          status: 'cancelled',
          source: 'admin',
          cancellationReason: reason,
          cancelledAt: row.cancelledAt?.toISOString() ?? null,
        },
        transaction,
      );
      return row;
    });
    if (refundOutcome === 'card_refund_pending') await this.payments.processAcceptanceRefund(updated.id);
    const paymentStatus =
      refundOutcome === 'none'
        ? updated.paymentStatus
        : (await this.prisma.booking.findUniqueOrThrow({ where: { id: updated.id }, select: { paymentStatus: true } })).paymentStatus;

    return {
      bookingId: String(updated.id),
      displayId: bookingDisplayId(updated.id),
      status: updated.status,
      cancelledAt: updated.cancelledAt?.toISOString() ?? null,
      cancellationReason: updated.cancellationReason,
      paymentStatus,
      refund: refundOutcome === 'none' ? null : refundOutcome === 'wallet_refunded' ? 'wallet' : 'card',
    };
  }

  private async reassign(actor: User, id: number, dto: AdminBookingActionDto) {
    if (!dto.newTaskerId) throw new ConflictException('newTaskerId is required to reassign a booking');
    const newTaskerId = dto.newTaskerId;
    const reason = dto.reason?.trim() || 'Administrative reassignment';

    const updated = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${id} FOR UPDATE`;
      const booking = await transaction.booking.findUnique({
        where: { id },
        include: {
          complaints: {
            where: { status: { in: [...ACTIVE_DISPUTE_STATUSES] } },
            select: { id: true },
          },
        },
      });
      if (!booking) throw new NotFoundException('Booking not found');
      if (booking.complaints.length > 0) {
        throw new ConflictException('Resolve active booking disputes before reassigning this booking');
      }
      if (!['pending', 'confirmed', 'en_route', 'arrived'].includes(booking.status)) {
        throw new ConflictException(
          'Only pending, accepted, en-route, or arrived bookings can be reassigned',
        );
      }
      if (
        [PAYMENT_STATUS.Paid, PAYMENT_STATUS.PartiallyRefunded, PAYMENT_STATUS.Refunded].includes(
          booking.paymentStatus as never,
        )
      ) {
        throw new ConflictException(
          'A settled booking must be handled through dispute/refund resolution, not direct reassignment',
        );
      }
      if (newTaskerId === booking.taskerId) {
        throw new ConflictException('newTaskerId must be different from the current tasker');
      }
      if (newTaskerId === booking.customerId) {
        throw new ConflictException('A booking cannot be reassigned to its own customer');
      }
      // Same lock as a new booking, so a customer cannot take this Tasker's time meanwhile.
      await transaction.$queryRaw`SELECT "id" FROM "Users" WHERE "id" = ${newTaskerId} FOR UPDATE`;

      const newTasker = await transaction.user.findFirst({
        where: {
          id: newTaskerId,
          roles: { has: UserRole.Tasker },
          accountStatus: 'active',
          deletedAt: null,
          onboardingStatus: 'approved',
          taskerProfile: { is: { status: 'active' } },
        },
        select: { id: true },
      });
      if (!newTasker) {
        throw new ConflictException('newTaskerId must be an active, approved tasker');
      }
      const offersService = await transaction.userService.findUnique({
        where: { userId_serviceId: { userId: newTaskerId, serviceId: booking.serviceId } },
        select: { id: true },
      });
      if (!offersService) {
        throw new ConflictException({
          code: 'REASSIGN_SERVICE_NOT_OFFERED',
          message: 'This tasker does not offer the booked service. Choose another tasker.',
        });
      }
      const sameDay = await transaction.booking.findMany({
        where: {
          taskerId: newTaskerId,
          bookingDate: booking.bookingDate,
          status: { in: LIVE_BOOKING_STATUSES },
        },
        select: { id: true, startTime: true, endTime: true },
      });
      const clash = sameDay.find((other) => rangesOverlap(other, booking));
      if (clash) {
        throw new ConflictException({
          code: 'REASSIGN_TASKER_BUSY',
          message: `This tasker already has booking ${bookingDisplayId(clash.id)} from ${clash.startTime} to ${clash.endTime} that day. Choose another tasker.`,
          conflictingBookingId: String(clash.id),
        });
      }

      const previousTaskerId = booking.taskerId;
      const slot = await this.claimReassignedSlot(transaction, newTaskerId, booking);
      // The new Tasker gets their own chat; the previous Tasker's messages stay private to that Tasker.
      const conversation = await this.conversations.findOrCreateConversation(
        booking.customerId,
        newTaskerId,
        transaction,
      );

      const row = await transaction.booking.update({
        where: { id },
        data: {
          taskerId: newTaskerId,
          conversationId: conversation.id,
          availabilityId: slot.id,
          isCustomTime: slot.isCustom,
          status: 'pending',
          // The new Tasker gets a full response window.
          pendingSince: new Date(),
          confirmedAt: null,
          enRouteAt: null,
          arrivedAt: null,
        },
      });
      await transaction.userAvailability.updateMany({
        where: { id: booking.availabilityId },
        data: { isBooked: false },
      });
      await this.audit.record(
        {
          actorId: actor.id,
          action: 'booking_admin_reassigned',
          entityType: 'booking',
          entityId: id,
          reason,
          metadata: { previousTaskerId, newTaskerId, previousStatus: booking.status },
        },
        transaction,
      );
      await this.notifications.create(
        previousTaskerId,
        {
          category: 'tasks',
          type: 'booking_reassigned',
          title: 'Booking reassigned',
          body: `This booking has been reassigned to another tasker by Latache. ${reason}`,
          entityType: 'booking',
          entityId: String(id),
        },
        transaction,
      );
      await this.notifications.create(
        newTaskerId,
        {
          category: 'tasks',
          type: 'booking_reassigned',
          title: 'New booking assigned to you',
          body: `Latache assigned you a booking. Please review and confirm it. ${reason}`,
          entityType: 'booking',
          entityId: String(id),
        },
        transaction,
      );
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'booking_reassigned',
          title: 'Your tasker has changed',
          body: `We reassigned your booking to a new tasker. ${reason}`,
          entityType: 'booking',
          entityId: String(id),
        },
        transaction,
      );
      await this.realtime.enqueueBooking(
        id,
        'booking:updated',
        {
          bookingId: id,
          status: 'pending',
          source: 'admin',
          taskerId: newTaskerId,
          previousTaskerId,
          reassignReason: reason,
        },
        transaction,
      );
      return row;
    });

    return {
      bookingId: String(updated.id),
      displayId: bookingDisplayId(updated.id),
      status: updated.status,
      taskerId: String(updated.taskerId),
    };
  }

  /**
   * Reserves the booking's time in the new Tasker's own calendar: out of their open hours
   * when they are listed as available, otherwise on a dedicated custom-time slot (they
   * still have to accept it). The previous Tasker's slot is released by the caller.
   */
  private async claimReassignedSlot(
    transaction: Prisma.TransactionClient,
    taskerId: number,
    booking: { bookingDate: Date; startTime: string; endTime: string },
  ): Promise<{ id: number; isCustom: boolean }> {
    const range = { startTime: booking.startTime, endTime: booking.endTime };
    const start = parseTimeToMinutes(range.startTime);
    const end = parseTimeToMinutes(range.endTime);
    if (start !== null && end !== null && end > start) {
      const open = await transaction.userAvailability.findMany({
        where: { userId: taskerId, date: booking.bookingDate, isBooked: false, isCustom: false },
      });
      const cover = coveringAvailability(open, start, end);
      if (cover?.[0]) {
        const id = await claimAvailabilityRange(
          transaction,
          taskerId,
          dateOnlyFromDate(booking.bookingDate),
          { ...range, cover },
        );
        return { id, isCustom: false };
      }
    }
    const custom = await transaction.userAvailability.create({
      data: { userId: taskerId, date: booking.bookingDate, ...range, isBooked: true, isCustom: true },
    });
    return { id: custom.id, isCustom: true };
  }

  private baseWhere(query: AdminBookingsQueryDto): Prisma.BookingWhereInput {
    const search = query.search?.trim();
    const numericSearch = search
      ? Number.parseInt(search.replace(/^(BKG-|B-)/i, ''), 10)
      : Number.NaN;
    const date = parseDateRange(query.from, query.to);
    return {
      ...(date ? { bookingDate: date } : {}),
      ...(query.serviceId ? { serviceId: query.serviceId } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.taskerId ? { taskerId: query.taskerId } : {}),
      ...(query.paymentStatus && query.paymentStatus !== 'all'
        ? { paymentStatus: query.paymentStatus }
        : {}),
      ...(search
        ? {
            OR: [
              ...(Number.isInteger(numericSearch) && numericSearch > 0
                ? [{ id: numericSearch }]
                : []),
              { service: { name: { contains: search, mode: 'insensitive' } } },
              { customer: { firstName: { contains: search, mode: 'insensitive' } } },
              { customer: { lastName: { contains: search, mode: 'insensitive' } } },
              { customer: { email: { contains: search, mode: 'insensitive' } } },
              { tasker: { firstName: { contains: search, mode: 'insensitive' } } },
              { tasker: { lastName: { contains: search, mode: 'insensitive' } } },
              { tasker: { email: { contains: search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };
  }

  private viewWhere(
    baseWhere: Prisma.BookingWhereInput,
    view: AdminBookingsQueryDto['view'],
  ): Prisma.BookingWhereInput {
    if (!view || view === 'all') return baseWhere;
    if (view === 'pending') return { ...baseWhere, status: 'pending' };
    if (view === 'accepted') return { ...baseWhere, status: 'confirmed' };
    if (view === 'in_progress') {
      return {
        ...baseWhere,
        status: {
          in: ['en_route', 'arrived', 'in_progress', 'awaiting_customer_approval'],
        },
      };
    }
    if (view === 'completed') return { ...baseWhere, status: 'completed' };
    if (view === 'cancelled') return { ...baseWhere, status: 'cancelled' };
    return {
      ...baseWhere,
      complaints: { some: { status: { in: [...ACTIVE_DISPUTE_STATUSES] } } },
    };
  }

  private orderBy(sort: AdminBookingsQueryDto['sort']): Prisma.BookingOrderByWithRelationInput[] {
    if (sort === 'oldest') return [{ createdAt: 'asc' }, { id: 'asc' }];
    if (sort === 'amount_desc') return [{ totalChargedAmount: 'desc' }, { createdAt: 'desc' }];
    if (sort === 'amount_asc') return [{ totalChargedAmount: 'asc' }, { createdAt: 'desc' }];
    if (sort === 'scheduled_date_asc') return [{ bookingDate: 'asc' }, { startTime: 'asc' }];
    if (sort === 'scheduled_date_desc') return [{ bookingDate: 'desc' }, { startTime: 'desc' }];
    if (sort === 'completed_date_asc')
      return [{ taskCompletedAt: { sort: 'asc', nulls: 'last' } }];
    if (sort === 'completed_date_desc')
      return [{ taskCompletedAt: { sort: 'desc', nulls: 'last' } }];
    return [{ createdAt: 'desc' }, { id: 'desc' }];
  }

  private listSelect() {
    return {
      id: true,
      status: true,
      bookingDate: true,
      startTime: true,
      paymentStatus: true,
      paymentCurrency: true,
      hourlyRate: true,
      estimatedDurationMinutes: true,
      serviceAmount: true,
      platformFeeAmount: true,
      paymentEstimate: true,
      commissionRatePercent: true,
      taxAmount: true,
      taxRatePercent: true,
      taxInclusive: true,
      serviceSurchargeAmount: true,
      tipAmount: true,
      donationAmount: true,
      totalChargedAmount: true,
      completionSubmittedAt: true,
      completionApprovalDueAt: true,
      completionApprovedAt: true,
      completionApprovedByRole: true,
      completionAutoApprovedAt: true,
      taskCompletedAt: true,
      createdAt: true,
      service: { select: { id: true, name: true, slug: true } },
      customer: { select: { id: true, firstName: true, lastName: true, email: true } },
      tasker: { select: { id: true, firstName: true, lastName: true, email: true } },
      complaints: {
        where: { status: { in: [...ACTIVE_DISPUTE_STATUSES] } },
        select: { id: true, priority: true },
      },
    } satisfies Prisma.BookingSelect;
  }

  private listItem(
    booking: Prisma.BookingGetPayload<{
      select: ReturnType<AdminBookingsService['listSelect']>;
    }>,
  ) {
    const estimatedServiceAmount =
      booking.serviceAmount === null
        ? money(Number(booking.hourlyRate) * (booking.estimatedDurationMinutes / 60))
        : money(booking.serviceAmount);
    // Unsettled bookings have no stored fee yet: estimate it from the booking commission rate, like the customer sees.
    const estimatedFee =
      Number(booking.platformFeeAmount) > 0
        ? Number(booking.platformFeeAmount)
        : money((estimatedServiceAmount * Number(booking.commissionRatePercent ?? 0)) / 100);
    const estimatedTotal = money(
      estimatedServiceAmount +
        estimatedFee +
        (booking.taxInclusive ? 0 : Number(booking.taxAmount ?? 0)) +
        Number(booking.serviceSurchargeAmount ?? 0) +
        Number(booking.tipAmount) +
        Number(booking.donationAmount),
    );
    // The customer sees the quoted total (service + service fee): use the same stored estimate when nothing was charged.
    const quoted = Number((booking.paymentEstimate as { total?: number } | null)?.total ?? 0);
    const displayEstimate = quoted > 0 ? money(quoted) : estimatedTotal;
    return {
      id: String(booking.id),
      bookingId: bookingDisplayId(booking.id),
      service: booking.service,
      date: booking.bookingDate.toISOString().slice(0, 10),
      startTime: booking.startTime,
      completedAt: booking.taskCompletedAt?.toISOString() ?? null,
      customer: {
        id: String(booking.customer.id),
        name: fullName(booking.customer.firstName, booking.customer.lastName),
        email: booking.customer.email,
      },
      tasker: {
        id: String(booking.tasker.id),
        name: fullName(booking.tasker.firstName, booking.tasker.lastName),
        email: booking.tasker.email,
      },
      status: booking.status,
      // An open dispute outranks the lifecycle status in the list (client doc Dec 07).
      displayStatus:
        booking.complaints.length > 0 ? 'in_dispute' : booking.status === 'confirmed' ? 'accepted' : booking.status,
      activeDisputeId: booking.complaints[0]?.id ?? null,
      completion: {
        submittedAt: booking.completionSubmittedAt?.toISOString() ?? null,
        approvalDueAt: booking.completionApprovalDueAt?.toISOString() ?? null,
        approvedAt: booking.completionApprovedAt?.toISOString() ?? null,
        approvedByRole: booking.completionApprovedByRole,
        autoApprovedAt: booking.completionAutoApprovedAt?.toISOString() ?? null,
      },
      payment: { status: booking.paymentStatus },
      amount: {
        amount:
          booking.totalChargedAmount === null ? displayEstimate : money(booking.totalChargedAmount),
        currency: booking.paymentCurrency,
        settled: booking.totalChargedAmount !== null,
      },
      activeDisputes: booking.complaints.length,
      highestDisputePriority: booking.complaints.some(
        (item: { priority: string }) => item.priority === 'urgent',
      )
        ? 'urgent'
        : booking.complaints.some((item: { priority: string }) => item.priority === 'high')
          ? 'high'
          : booking.complaints.length
            ? 'normal'
            : null,
      createdAt: booking.createdAt.toISOString(),
    };
  }

  private availableActions(
    status: string,
    paymentStatus: string,
    complaints: Array<{ status: string }>,
  ): string[] {
    const hasActiveDispute = complaints.some((complaint) =>
      ACTIVE_DISPUTE_STATUSES.includes(complaint.status as never),
    );
    if (
      ['pending', 'awaiting_payment', 'confirmed', 'en_route', 'arrived'].includes(status) &&
      !hasActiveDispute &&
      ![PAYMENT_STATUS.Paid, PAYMENT_STATUS.PartiallyRefunded, PAYMENT_STATUS.Refunded].includes(
        paymentStatus as never,
      )
    ) {
      return ['cancel'];
    }
    return [];
  }

  private disputeDisplayId(id: string): string {
    return `DSP-${id.slice(-6).toUpperCase()}`;
  }
}
