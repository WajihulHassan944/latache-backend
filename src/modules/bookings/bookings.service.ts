import {
  GoneException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '../../common/enums/user-role.enum';
import { bookingRef } from '../../common/utils/booking-ref.util';
import {
  dateOnlyFromDate,
  dateOnlyToDate,
  isTodayOrFutureDate,
  todayDateOnly,
  zonedNow,
} from '../../common/utils/date.util';
import { formatLocation } from '../../common/utils/location.util';
import { normalizePagination } from '../../common/utils/pagination.util';
import { formatMinutesAs24Hour, parseTimeToMinutes, rangesOverlap } from '../../common/utils/time.util';
import { hasUserRole } from '../../common/utils/user-role.util';
import { hasPrismaErrorCode } from '../../database/prisma-error.util';
import { PrismaService } from '../../database/prisma.service';
import { Prisma, type RescheduleProposal, type User } from '../../generated/prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { PAYMENT_SOURCE, PAYMENT_STATUS } from '../payments/payments.constants';
import { PaymentsService } from '../payments/payments.service';
import type { DurationReviewQuote, PaymentEstimate } from '../payments/payments.types';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import { RealtimeOutboxService } from '../realtime/realtime-outbox.service';
import { TaskerFinanceService } from '../tasker-finance/tasker-finance.service';
import { AdminAuditService } from '../admin-audit/admin-audit.service';
import { DisputeLifecycleService } from '../disputes/dispute-lifecycle.service';
import { ReferralsService } from '../referrals/services/referrals.service';
import { AppCacheService, CacheNamespace } from '../../infrastructure/redis/app-cache.service';
import { ConversationsService } from '../conversations/conversations.service';
import { ResponseLocalizationService } from '../localization/response-localization.service';
import type { AddComplaintEvidenceDto, FileComplaintDto } from './dto/file-complaint.dto';
import type {
  ListParticipantDisputesQueryDto,
  ParticipantDisputeActionDto,
  SubmitDisputeSatisfactionDto,
} from './dto/participant-disputes.dto';
import { BookingsRepository } from './bookings.repository';
import { CustomTimeRequestsService } from './custom-time-requests.service';
import {
  BookingQuoteDto,
  CancelBookingDto,
  ExtendBookingDto,
  ListUnifiedBookingsQueryDto,
  RescheduleBookingDto,
  RespondExtensionRequestDto,
  UpdateBookingBillingDto,
} from './dto/booking-actions.dto';
import { BookTaskerDto } from './dto/book-tasker.dto';
import {
  CreateRescheduleProposalDto,
  RespondRescheduleProposalDto,
} from './dto/reschedule-proposal.dto';

const BOOKED = ['pending', 'awaiting_payment', 'confirmed'];
const ONGOING = ['en_route', 'arrived', 'in_progress', 'awaiting_customer_approval'];
const HISTORY = ['completed', 'cancelled'];
const ACTIVE = [...BOOKED, ...ONGOING];
/** Accepted bookings that can still expire as "never started" (see expireDueNotStartedBookings). */
const NOT_STARTED_EXPIRABLE_STATUSES = ['confirmed', 'en_route', 'arrived'] as const;
/** A booking under an open dispute is left for dispute resolution, never auto-expired. */
const ACTIVE_COMPLAINT_STATUSES = ['open', 'under_investigation', 'escalated'] as const;
const CUSTOMER_REMINDER_ALLOWED_STATUSES =new Set(['pending', 'confirmed', 'en_route', 'arrived']);
const CUSTOMER_REMINDER_COOLDOWN_MS = 15 * 60 * 1000;
const money = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const uniqueEvidenceByPublicId = <T extends { publicId: string }>(items: T[]): T[] => {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.publicId)) return false;
    seen.add(item.publicId);
    return true;
  });
};

const BOOKING_INCLUDE = {
  service: true,
  serviceOption: true,
  customer: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      profilePicture: true,
      phoneCountryCode: true,
      phoneNumber: true,
      rating: true,
    },
  },
  tasker: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      profilePicture: true,
      phoneCountryCode: true,
      phoneNumber: true,
      rating: true,
      reviewsCount: true,
      completedTasks: true,
      isElite: true,
    },
  },
  workSession: true,
  latestLocation: true,
  rescheduleProposals: {
    where: { status: 'pending' },
    take: 1,
    select: { id: true, proposedByRole: true, proposedDate: true, proposedTime: true, note: true, createdAt: true },
  },
  extensionRequests: {
    where: { status: 'pending' },
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { id: true, requestedByRole: true, minutes: true, note: true, status: true, createdAt: true },
  },
  // The open dispute, if any, so the apps can offer "View dispute" instead of
  // a second "File a dispute" (only one active dispute per booking).
  complaints: {
    where: { status: { in: [...ACTIVE_COMPLAINT_STATUSES] as string[] } },
    orderBy: { createdAt: 'asc' },
    take: 1,
    select: { id: true, status: true },
  },
  _count: { select: { messages: true, complaints: true, reviews: true } },
} as const;

type UnifiedBookingWithRelations = Prisma.BookingGetPayload<{ include: typeof BOOKING_INCLUDE }>;

const PARTICIPANT_DISPUTE_RESOLUTION_STATUSES: string[] = [
  'applied',
  'proposed',
  'accepted',
  'rejected',
];

const PARTICIPANT_DISPUTE_INCLUDE = {
  booking: {
    select: {
      id: true,
      customerId: true,
      taskerId: true,
      status: true,
      paymentStatus: true,
      bookingDate: true,
      startTime: true,
      endTime: true,
      service: { select: { id: true, name: true, slug: true, icon: true, imageUrl: true } },
    },
  },
  evidenceRequests: { orderBy: { createdAt: 'desc' as const } },
  evidences: { orderBy: { createdAt: 'desc' as const } },
  resolutions: {
    where: { status: { in: PARTICIPANT_DISPUTE_RESOLUTION_STATUSES } },
    orderBy: { createdAt: 'desc' as const },
  },
  participantActions: { orderBy: { createdAt: 'desc' as const } },
  comments: {
    orderBy: { createdAt: 'asc' as const },
    include: { author: { select: { id: true, role: true, firstName: true, lastName: true } } },
  },
  satisfactionSurveys: true,
} as const;

type ParticipantDisputeRow = Prisma.TaskComplaintGetPayload<{
  include: typeof PARTICIPANT_DISPUTE_INCLUDE;
}>;

@Injectable()
export class BookingsService {
  private readonly logger = new Logger(BookingsService.name);
  private readonly minimumBillableMinutes: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: BookingsRepository,
    private readonly payments: PaymentsService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
    private readonly platformSettings: PlatformSettingsService,
    private readonly realtime: RealtimeOutboxService,
    private readonly taskerFinance: TaskerFinanceService,
    private readonly audit: AdminAuditService,
    private readonly disputes: DisputeLifecycleService,
    private readonly referrals: ReferralsService,
    private readonly cache: AppCacheService,
    private readonly conversations: ConversationsService,
    private readonly customTimeRequests: CustomTimeRequestsService,
    private readonly responseLocalization: ResponseLocalizationService,
  ) {
    this.minimumBillableMinutes = config.get<number>('payments.minimumBillableMinutes', 120);
  }

  async quote(dto: BookingQuoteDto, locale: string, requesterId?: number) {
    if (!isTodayOrFutureDate(dto.date))
      throw new BadRequestException('date must be today or later');
    if (dto.customTimeRequestId && !requesterId) {
      throw new UnauthorizedException(
        'Sign in as the requesting customer to quote with customTimeRequestId',
      );
    }
    const context = await this.loadQuoteContext(
      dto.taskerId,
      dto.serviceSlug,
      dto.serviceOptionId,
      dto.date,
      dto.time,
      undefined,
      dto.customTimeRequestId && requesterId
        ? { requestId: dto.customTimeRequestId, customerId: requesterId }
        : undefined,
      dto.customTime !== false,
      dto.durationMinutes,
    );
    const currency = await this.platformSettings.currencyContext();
    const view = await this.quoteView(
      this.platformSettings.convertUsdAmount(Number(context.taskerService.hourlyRate), currency),
      context.slot.startTime,
      context.slot.endTime,
      dto.tipAmount ?? 0,
      dto.donationAmount ?? 0,
      context.service,
      context.option,
      context.tasker,
      dateOnlyToDate(dto.date),
      currency.code,
      locale,
    );
    return { ...view, isCustomTime: context.isCustomTime };
  }

  async sendCustomerReminder(customerId: number, bookingId: number) {
    return this.prisma.$transaction(async (transaction) => {
      // Serialize reminder attempts on the booking itself, including attempts from
      // separate API replicas, before checking the persisted cooldown.
      await transaction.$queryRaw(Prisma.sql`
        SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE
      `);
      const booking = await transaction.booking.findFirst({
        where: { id: bookingId, customerId },
        select: { id: true, taskerId: true, status: true, customerReminderSentAt: true },
      });
      // Deliberately collapse a missing ID and another customer's booking.
      if (!booking) throw new NotFoundException('Booking not found');
      if (!CUSTOMER_REMINDER_ALLOWED_STATUSES.has(booking.status)) {
        throw new ConflictException('A reminder cannot be sent for this booking status');
      }

      const now = new Date();
      const nextAllowedAt = booking.customerReminderSentAt
        ? new Date(booking.customerReminderSentAt.getTime() + CUSTOMER_REMINDER_COOLDOWN_MS)
        : now;
      if (nextAllowedAt > now) {
        throw new HttpException({
          code: 'BOOKING_REMINDER_COOLDOWN',
          message: 'A reminder was already sent recently',
          retryAfter: Math.ceil((nextAllowedAt.getTime() - now.getTime()) / 1000),
          nextAllowedAt: nextAllowedAt.toISOString(),
        }, HttpStatus.TOO_MANY_REQUESTS);
      }

      const notification = await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'booking_customer_reminder',
          title: 'Customer reminder',
          body: 'Your customer sent a reminder about an upcoming task.',
          entityType: 'booking',
          entityId: String(booking.id),
          metadata: { bookingId: String(booking.id) },
          audienceRole: UserRole.Tasker,
        },
        transaction,
      );
      const queuedAt = notification.createdAt;
      const allowedAt = new Date(queuedAt.getTime() + CUSTOMER_REMINDER_COOLDOWN_MS);
      await transaction.booking.update({
        where: { id: booking.id },
        data: { customerReminderSentAt: queuedAt },
      });
      return {
        bookingId: String(booking.id),
        notificationId: notification.id,
        queuedAt: queuedAt.toISOString(),
        nextAllowedAt: allowedAt.toISOString(),
      };
    });
  }

  async book(customerId: number, dto: BookTaskerDto, locale: string) {
    if (customerId === dto.taskerId) {
      throw new ForbiddenException({ code: 'SELF_BOOKING_FORBIDDEN', message: 'A user cannot book their own Tasker profile' });
    }
    if (!isTodayOrFutureDate(dto.date))
      throw new BadRequestException('date must be today or later');
    // Enforce configured booking-policy limits even when a client skips the quote endpoint.
    // Availability is re-read and locked again inside the booking transaction.
    const customTime = dto.customTimeRequestId
      ? { requestId: dto.customTimeRequestId, customerId }
      : undefined;
    const preflight = await this.loadQuoteContext(
      dto.taskerId,
      dto.serviceSlug,
      dto.serviceOptionId,
      dto.date,
      dto.time,
      undefined,
      customTime,
      dto.customTime !== false,
      dto.durationMinutes,
    );
    const preflightStart = parseTimeToMinutes(preflight.slot.startTime) ?? 0;
    const preflightEnd = parseTimeToMinutes(preflight.slot.endTime) ?? preflightStart;
    await this.platformSettings.assertBookingRules({
      bookingDate: dateOnlyToDate(dto.date),
      startTime: preflight.slot.startTime,
      slotMinutes: Math.max(1, preflightEnd - preflightStart),
    });
    // Payment is chosen after the Tasker accepts (POST /bookings/:id/complete-payment),
    // so a booking may be created with no method at all (null = not chosen yet).
    // Nothing payment-related is validated here: the cash restriction is enforced
    // when the Tasker accepts / the customer picks cash, and card ownership when
    // the customer actually pays.
    const paymentSource = dto.paymentSource ?? null;
    const stripePaymentMethodId =
      paymentSource === PAYMENT_SOURCE.Stripe ? (dto.stripePaymentMethodId ?? null) : null;
    // Read outside the transaction: only used for the notification's respondBy.
    const { pendingMinutes } = await this.platformSettings.bookingPendingExpiryPolicy();

    try {
      const booking = await this.prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw`
          SELECT "id" FROM "Users"
          WHERE "id" IN (${customerId}, ${dto.taskerId})
          ORDER BY "id" FOR UPDATE
        `;
        const customer = await transaction.user.findUnique({ where: { id: customerId } });
        if (!customer) throw new NotFoundException('User not found');
        if (!hasUserRole(customer, UserRole.Customer))
          throw new ForbiddenException('Only customers can create bookings');
        const customerProfile = await transaction.customerProfile.findUnique({ where: { userId: customerId } });
        if (!customerProfile || customerProfile.status !== 'active' || customer.accountStatus !== 'active')
          throw new ForbiddenException('Customer profile is not active');

        // Re-validated under lock: a custom-time request can expire or be
        // consumed between the quote and this call.
        const context = await this.loadQuoteContext(
          dto.taskerId,
          dto.serviceSlug,
          dto.serviceOptionId,
          dto.date,
          dto.time,
          transaction,
          customTime,
          dto.customTime !== false,
          dto.durationMinutes,
        );
        const currency = await this.platformSettings.currencyContext(transaction);
        const bookingHourlyRate = this.platformSettings.convertUsdAmount(
          Number(context.taskerService.hourlyRate),
          currency,
        );
        let availabilityId: number;
        if (context.slot.id === null) {
          // Custom-time booking (no open listed slot at this time, or a legacy accepted
          // CustomTimeRequest): carried on a dedicated, already-booked slot that is never
          // offered as open availability (isCustom). It skips claimSlot, so confirm()
          // re-checks for overlapping bookings (CUSTOM_TIME_SLOT_CONFLICT).
          const customSlot = await transaction.userAvailability.create({
            data: {
              userId: context.tasker.id,
              date: dateOnlyToDate(dto.date),
              startTime: context.slot.startTime,
              endTime: context.slot.endTime,
              isBooked: true,
              isCustom: true,
            },
          });
          availabilityId = customSlot.id;
        } else if (context.slot.cover) {
          availabilityId = await this.claimAvailabilityRange(transaction, context.tasker.id, dto.date, {
            startTime: context.slot.startTime,
            endTime: context.slot.endTime,
            cover: context.slot.cover,
          });
        } else {
          if (!(await this.repository.claimSlot(context.slot.id, transaction))) {
            throw new ConflictException('Requested slot has already been booked');
          }
          availabilityId = context.slot.id;
        }
        const start = parseTimeToMinutes(context.slot.startTime) ?? 0;
        const end = parseTimeToMinutes(context.slot.endTime) ?? start;
        const estimatedDurationMinutes = Math.max(1, end - start);
        const conversation = await this.conversations.findOrCreateConversation(
          customerId,
          context.tasker.id,
          transaction,
        );
        const created = await transaction.booking.create({
          data: {
            customerId,
            taskerId: context.tasker.id,
            conversationId: conversation.id,
            serviceId: context.service.id,
            serviceOptionId: context.option?.id ?? null,
            availabilityId,
            hourlyRate: bookingHourlyRate.toFixed(2),
            bookingDate: dateOnlyToDate(dto.date),
            startTime: context.slot.startTime,
            endTime: context.slot.endTime,
            venueAddress: dto.bookingDetails.venueAddress,
            apartmentSuite: dto.bookingDetails.apartmentSuite || null,
            description: dto.bookingDetails.description,
            attachments: dto.bookingDetails.attachments?.length
              ? (dto.bookingDetails.attachments as unknown as Prisma.InputJsonValue)
              : Prisma.DbNull,
            locationLabel: dto.location.label,
            locationLat: dto.location.lat,
            locationLng: dto.location.lng,
            locationCity: dto.location.city ?? null,
            locationArea: dto.location.area ?? null,
            status: 'pending',
            estimatedDurationMinutes,
            isCustomTime: context.isCustomTime,
            paymentSource,
            paymentStatus: paymentSource ? PAYMENT_STATUS.Ready : PAYMENT_STATUS.PaymentMethodRequired,
            paymentCurrency: currency.code,
            workVerificationRequired: true,
            stripePaymentMethodId,
            tipAmount: money(dto.tipAmount ?? 0).toFixed(2),
            donationAmount: money(dto.donationAmount ?? 0).toFixed(2),
            donationDropoffRequested: dto.donationDropoffRequested ?? false,
          },
          include: BOOKING_INCLUDE,
        });
        if (dto.customTimeRequestId) {
          await this.customTimeRequests.markFulfilled(dto.customTimeRequestId, created.id, transaction);
        }
        // The deadline travels with the notification (and its push data) so the
        // Tasker app can show the "Respond in …" countdown without another request.
        const respondBy = new Date(created.createdAt.getTime() + pendingMinutes * 60_000).toISOString();
        await this.notifications.create(
          context.tasker.id,
          {
            category: 'tasks',
            type: 'booking_requested',
            title: context.isCustomTime ? 'New custom time request' : 'New booking request',
            body: context.isCustomTime
              ? `A customer requested ${context.service.name ?? 'a service'} for ${dto.date} at ${context.slot.startTime}, outside your listed availability.`
              : `A customer requested ${context.service.name ?? 'a service'} for ${dto.date} at ${context.slot.startTime}.`,
            entityType: 'booking',
            entityId: String(created.id),
            metadata: { bookingId: String(created.id), respondBy, isCustomTime: context.isCustomTime },
          },
          transaction,
        );
        await this.audit.record(
          {
            actorId: customerId,
            targetUserId: context.tasker.id,
            action: 'booking_created',
            entityType: 'booking',
            entityId: created.id,
            metadata: {
              paymentSource,
              serviceId: context.service.id,
              date: dto.date,
              time: context.slot.startTime,
              isCustomTime: context.isCustomTime,
              ...(dto.customTimeRequestId ? { customTimeRequestId: dto.customTimeRequestId } : {}),
            },
          },
          transaction,
        );
        await this.enqueueBookingUpdate(created.id, 'pending', 'booking_created', transaction);
        const estimate = await this.payments.refreshPaymentEstimate(created.id, transaction);
        return { ...created, paymentEstimate: estimate as unknown as Prisma.JsonValue };
      });
      const serviceName = await this.responseLocalization.resolveServiceName(
        booking.service.id,
        locale,
      );
      return this.serialize(booking, customerId, serviceName);
    } catch (error) {
      if (hasPrismaErrorCode(error, 'P2002') || hasPrismaErrorCode(error, 'P2034')) {
        throw new ConflictException('Requested slot has already been booked');
      }
      throw error;
    }
  }

  /**
   * Exact per-tab totals for the dashboards' Task Management tabs (the lists
   * themselves are paginated, so their lengths can't be used as counts).
   * Same buckets as list(): requests = pending, upcoming = awaiting_payment +
   * confirmed, inProgress = ONGOING, history = HISTORY.
   */
  async counts(user: User) {
    this.assertDashboardRole(user);
    const grouped = await this.prisma.booking.groupBy({
      by: ['status'],
      where: user.role === UserRole.Customer ? { customerId: user.id } : { taskerId: user.id },
      _count: { _all: true },
    });
    const of = (statuses: readonly string[]) =>
      grouped.filter((g) => statuses.includes(g.status)).reduce((sum, g) => sum + g._count._all, 0);
    return {
      requests: of(['pending']),
      upcoming: of(['awaiting_payment', 'confirmed']),
      inProgress: of(ONGOING),
      history: of(HISTORY),
    };
  }

  async list(user: User, query: ListUnifiedBookingsQueryDto, locale: string) {
    this.assertDashboardRole(user);
    const bucket = query.bucket ?? 'booked';
    const statuses = bucket === 'booked' ? BOOKED : bucket === 'ongoing' ? ONGOING : HISTORY;
    const { page, limit, offset } = normalizePagination(query.page, query.limit, 20);
    const where: Prisma.BookingWhereInput = {
      ...(user.role === UserRole.Customer ? { customerId: user.id } : { taskerId: user.id }),
      status: { in: statuses },
    };
    const [rows, totalItems] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        include: BOOKING_INCLUDE,
        orderBy: this.unifiedBookingsOrderBy(bucket, query.sort),
        skip: offset,
        take: limit,
      }),
      this.prisma.booking.count({ where }),
    ]);
    const nameMap = await this.responseLocalization.resolveServiceNames(
      rows.map((row) => row.service.id),
      locale,
    );
    // Which of these bookings the viewer has already reviewed (the apps hide "Leave a review" for those).
    const reviewed = rows.length
      ? new Set(
          (
            await this.prisma.review.findMany({
              where: { bookingId: { in: rows.map((row) => row.id) }, reviewerId: user.id },
              select: { bookingId: true },
            })
          ).map((review) => review.bookingId),
        )
      : new Set<number>();
    // A pending request expires automatically after the configured window;
    // the Tasker's new-request pop-up shows the time left.
    const pendingMinutes = rows.some((row) => row.status === 'pending')
      ? (await this.platformSettings.bookingPendingExpiryPolicy()).pendingMinutes
      : 0;
    const disputePolicy = await this.disputes.policy();
    return {
      bucket,
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
      items: rows.map((row) => ({
        ...this.serialize(row, user.id, nameMap.get(row.service.id) ?? row.service.name ?? ''),
        reviewedByMe: reviewed.has(row.id),
        disputeFiling: this.disputeFilingState(row, disputePolicy.filingWindowHours),
        requestedAt: row.createdAt.toISOString(),
        respondBy:
          row.status === 'pending'
            ? new Date(row.createdAt.getTime() + pendingMinutes * 60_000).toISOString()
            : null,
      })),
    };
  }

  async get(user: User, bookingId: number, locale: string) {
    this.assertDashboardRole(user);
    const booking = await this.findParticipantBooking(user, bookingId);
    const serviceName = await this.responseLocalization.resolveServiceName(
      booking.service.id,
      locale,
    );
    const disputePolicy = await this.disputes.policy();
    // Same deadline as the list, so a request opened on its own (e.g. from a push)
    // can still show the "Respond in …" countdown.
    const pendingMinutes =
      booking.status === 'pending'
        ? (await this.platformSettings.bookingPendingExpiryPolicy()).pendingMinutes
        : 0;
    return {
      ...this.serialize(booking, user.id, serviceName),
      disputeFiling: this.disputeFilingState(booking, disputePolicy.filingWindowHours),
      requestedAt: booking.createdAt.toISOString(),
      respondBy:
        booking.status === 'pending'
          ? new Date(booking.createdAt.getTime() + pendingMinutes * 60_000).toISOString()
          : null,
    };
  }

  /**
   * Whether the viewer can open a dispute on this booking right now, mirroring
   * the rules fileComplaint enforces: never on a cancelled booking, only one
   * active dispute at a time, and otherwise while work is in progress or until
   * the post-service filing window (counted from completion) closes. The
   * Tasker-only customer no-show report has its own flow and is not covered.
   */
  private disputeFilingState(
    booking: Pick<
      UnifiedBookingWithRelations,
      'status' | 'taskCompletedAt' | 'completionApprovedAt' | 'completionSubmittedAt' | 'complaints' | '_count'
    >,
    filingWindowHours: number,
    now = new Date(),
  ) {
    const active = booking.complaints[0] ?? null;
    const anchor = booking.taskCompletedAt ?? booking.completionApprovedAt ?? booking.completionSubmittedAt;
    const closesAt = anchor ? new Date(anchor.getTime() + filingWindowHours * 3_600_000) : null;
    const reason =
      booking.status === 'cancelled'
        ? 'cancelled'
        : active
          ? 'active_dispute'
          : booking.status === 'in_progress' || (closesAt && closesAt > now)
            ? null
            : closesAt
              ? 'window_closed'
              : 'not_started';
    return {
      canFile: reason === null,
      reason,
      filingClosesAt: closesAt?.toISOString() ?? null,
      activeDisputeId: active?.id ?? null,
      activeDisputeStatus: active?.status ?? null,
      /** Resolved/dismissed reports, so the booking can say one was already handled. */
      closedDisputes: Math.max(0, booking._count.complaints - (active ? 1 : 0)),
    };
  }

  async next(user: User, locale: string) {
    this.assertDashboardRole(user);
    const today = new Date();
    const booking = await this.prisma.booking.findFirst({
      where: {
        ...(user.role === UserRole.Customer ? { customerId: user.id } : { taskerId: user.id }),
        status: { in: ACTIVE },
        bookingDate: {
          gte: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())),
        },
      },
      include: BOOKING_INCLUDE,
      orderBy: [{ bookingDate: 'asc' }, { startTime: 'asc' }],
    });
    if (!booking) return null;
    const serviceName = await this.responseLocalization.resolveServiceName(
      booking.service.id,
      locale,
    );
    return this.serialize(booking, user.id, serviceName);
  }

  async cancelCustomer(
    customerId: number,
    bookingId: number,
    dto: CancelBookingDto,
    locale: string,
  ) {
    let refundOutcome = 'none' as 'none' | 'wallet_refunded' | 'card_refund_pending';
    const updated = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findFirst({ where: { id: bookingId, customerId } });
      if (!booking) throw new NotFoundException('Booking not found');
      if (
        ['in_progress', 'awaiting_customer_approval', 'completed', 'cancelled'].includes(
          booking.status,
        )
      ) {
        throw new ConflictException('This booking can no longer be cancelled by the customer');
      }
      await transaction.userAvailability.updateMany({
        where: { id: booking.availabilityId },
        data: { isBooked: false },
      });
      await this.referrals.releaseCustomerDiscountReservation(
        transaction,
        bookingId,
        `Customer cancelled booking: ${dto.reason}`,
      );
      const row = await transaction.booking.update({
        where: { id: bookingId },
        data: {
          status: 'cancelled',
          cancelledAt: new Date(),
          cancelledByRole: 'customer',
          cancellationReason: dto.reason,
        },
        include: BOOKING_INCLUDE,
      });
      // Money already captured at acceptance goes back to the customer, minus a
      // late-cancellation fee when cancelling inside the policy window.
      const quote = await this.cancellationQuoteFor(booking, transaction);
      refundOutcome = await this.payments.refundAcceptanceCaptureOnCancel(
        bookingId,
        `Customer cancelled booking: ${dto.reason}`,
        transaction,
        { cancellationFee: quote.fee },
      );
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'booking_cancelled_by_customer',
          title: 'Booking cancelled',
          body: `The customer cancelled booking ${bookingRef(bookingId)} (${booking.bookingDate.toISOString().slice(0, 10)} at ${booking.startTime}). Reason: ${dto.reason}`,
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.notifications.settleBookingActionNotifications(bookingId, transaction);
      // Confirmation to the customer who cancelled (also emailed), so they have a record.
      await this.notifications.create(
        customerId,
        {
          category: 'tasks',
          type: 'booking_cancel_confirmed',
          title: 'Booking cancelled',
          body: booking.capturedAt
            ? `You cancelled booking ${bookingRef(bookingId)}. Your refund is being processed and you will get a separate message when it is sent.`
            : `You cancelled booking ${bookingRef(bookingId)}. No payment had been taken, so you have not been charged.`,
          entityType: 'booking',
          entityId: String(bookingId),
          audienceRole: UserRole.Customer,
        },
        transaction,
      );
      await this.audit.record(
        {
          actorId: customerId,
          targetUserId: booking.taskerId,
          action: 'booking_cancelled_by_customer',
          entityType: 'booking',
          entityId: bookingId,
          reason: dto.reason,
          metadata: { previousStatus: booking.status },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'cancelled', 'customer_cancelled', transaction);
      return row;
    });
    return this.serializeAfterCancellationRefund(updated, customerId, refundOutcome, locale);
  }

  /** What the customer would get back if they cancelled now (for the confirm dialog). */
  async cancellationQuote(customerId: number, bookingId: number) {
    const booking = await this.prisma.booking.findFirst({ where: { id: bookingId, customerId } });
    if (!booking) throw new NotFoundException('Booking not found');
    const quote = await this.cancellationQuoteFor(booking);
    return {
      bookingId: String(bookingId),
      cancellable: !['in_progress', 'awaiting_customer_approval', 'completed', 'cancelled'].includes(booking.status),
      currency: booking.paymentCurrency,
      paid: quote.paid,
      lateCancellationFee: quote.fee,
      refund: Math.round((quote.paid - quote.fee) * 100) / 100,
      feeApplies: quote.fee > 0,
      policy: quote.policy,
      startsAt: quote.startsAt.toISOString(),
      freeCancellationUntil: quote.freeUntil?.toISOString() ?? null,
    };
  }

  private async cancellationQuoteFor(
    booking: { bookingDate: Date; startTime: string; capturedAt: Date | null; capturedAmount: Prisma.Decimal | null },
    transaction?: Prisma.TransactionClient,
  ) {
    const policy = await this.platformSettings.lateCancellationPolicy(transaction);
    const [hours, minutes] = booking.startTime.split(':').map(Number);
    // Same UTC slot convention as the rest of the booking engine (isPastSlotStart).
    const startsAt = new Date(booking.bookingDate.getTime() + ((hours || 0) * 60 + (minutes || 0)) * 60_000);
    const paid = booking.capturedAt && booking.capturedAmount !== null ? Number(booking.capturedAmount) : 0;
    const freeUntil = policy.enabled ? new Date(startsAt.getTime() - policy.windowHours * 3_600_000) : null;
    const late = Boolean(freeUntil && Date.now() >= freeUntil.getTime());
    const fee = late && paid > 0 ? Math.round(paid * policy.feePercent) / 100 : 0;
    return { paid, fee: Math.min(fee, paid), policy, startsAt, freeUntil };
  }

  /**
   * After a cancellation commits: run the Stripe refund for a card-paid booking
   * (the sweep retries if Stripe is unavailable) and return the fresh row so the
   * response shows the refund state rather than the pre-refund snapshot.
   */
  private async serializeAfterCancellationRefund(
    row: UnifiedBookingWithRelations,
    viewerId: number,
    outcome: 'none' | 'wallet_refunded' | 'card_refund_pending',
    locale: string,
  ) {
    const serviceName = await this.responseLocalization.resolveServiceName(row.service.id, locale);
    if (outcome === 'none') return this.serialize(row, viewerId, serviceName);
    if (outcome === 'card_refund_pending') await this.payments.processAcceptanceRefund(row.id);
    const fresh = await this.prisma.booking.findUniqueOrThrow({ where: { id: row.id }, include: BOOKING_INCLUDE });
    return this.serialize(fresh, viewerId, serviceName);
  }

  async reschedule(
    customerId: number,
    bookingId: number,
    dto: RescheduleBookingDto,
    locale: string,
  ) {
    if (!isTodayOrFutureDate(dto.date))
      throw new BadRequestException('date must be today or later');
    const updated = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findFirst({ where: { id: bookingId, customerId } });
      if (!booking) throw new NotFoundException('Booking not found');
      if (!['pending', 'confirmed'].includes(booking.status)) {
        throw new ConflictException('Only pending or confirmed bookings can be rescheduled');
      }
      const slot = await this.claimRescheduleRange(transaction, booking, dto.date, dto.time, 'Requested');
      const row = await transaction.booking.update({
        where: { id: bookingId },
        data: {
          availabilityId: slot.id,
          bookingDate: dateOnlyToDate(dto.date),
          startTime: slot.startTime,
          endTime: slot.endTime,
          estimatedDurationMinutes: slot.durationMinutes,
          rescheduledAt: new Date(),
          // Rescheduling always lands on an open listed slot.
          isCustomTime: false,
          status: 'pending',
          confirmedAt: null,
        },
        include: BOOKING_INCLUDE,
      });
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'booking_rescheduled',
          title: 'Booking rescheduled',
          body: `The customer requested ${dto.date} at ${slot.startTime}. Please confirm the new time.`,
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'pending', 'customer_rescheduled', transaction);
      const estimate = await this.payments.refreshPaymentEstimate(bookingId, transaction);
      return { ...row, paymentEstimate: estimate as unknown as Prisma.JsonValue };
    });
    const serviceName = await this.responseLocalization.resolveServiceName(
      updated.service.id,
      locale,
    );
    return this.serialize(updated, customerId, serviceName);
  }

  async createRescheduleProposal(
    taskerId: number,
    bookingId: number,
    dto: CreateRescheduleProposalDto,
  ) {
    if (!isTodayOrFutureDate(dto.date))
      throw new BadRequestException('date must be today or later');
    const proposal = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findFirst({ where: { id: bookingId, taskerId } });
      if (!booking) throw new NotFoundException('Booking not found');
      if (!['pending', 'confirmed'].includes(booking.status)) {
        throw new ConflictException('Only pending or confirmed bookings can be rescheduled');
      }
      const outstanding = await transaction.rescheduleProposal.findFirst({
        where: { bookingId, status: 'pending' },
      });
      if (outstanding) {
        throw new ConflictException('A pending reschedule proposal already exists for this booking');
      }
      const slots = await this.repository.findOpenSlotsForDate(taskerId, dto.date, transaction);
      const requested = parseTimeToMinutes(dto.time);
      const slot = slots.find((item) => parseTimeToMinutes(item.startTime) === requested);
      if (!slot || requested === null)
        throw new ConflictException('Requested date/time is unavailable');
      if (this.isPastSlotStart(dto.date, slot.startTime))
        throw new ConflictException('Requested date/time is unavailable');

      const row = await transaction.rescheduleProposal.create({
        data: {
          bookingId,
          proposedById: taskerId,
          proposedByRole: UserRole.Tasker,
          proposedDate: dateOnlyToDate(dto.date),
          proposedTime: slot.startTime,
          note: dto.note ?? null,
          status: 'pending',
        },
      });
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'reschedule_proposal_created',
          title: 'New reschedule proposal',
          body: `Your Tasker proposed moving this booking to ${dto.date} at ${slot.startTime}. Review and respond.`,
          entityType: 'reschedule_proposal',
          entityId: row.id,
          metadata: { bookingId: String(bookingId), proposedDate: dto.date, proposedTime: slot.startTime },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, booking.status, 'reschedule_proposed', transaction, {
        proposalId: row.id,
      });
      return row;
    });
    return this.serializeRescheduleProposal(proposal);
  }

  async getRescheduleProposal(user: User, bookingId: number, proposalId: string) {
    const proposal = await this.prisma.rescheduleProposal.findFirst({
      where: {
        id: proposalId,
        bookingId,
        booking: { OR: [{ customerId: user.id }, { taskerId: user.id }] },
      },
    });
    if (!proposal) throw new NotFoundException('Reschedule proposal not found');
    return this.serializeRescheduleProposal(proposal);
  }

  async respondRescheduleProposal(
    customerId: number,
    bookingId: number,
    proposalId: string,
    dto: RespondRescheduleProposalDto,
  ) {
    const proposal = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findFirst({ where: { id: bookingId, customerId } });
      if (!booking) throw new NotFoundException('Booking not found');
      const existing = await transaction.rescheduleProposal.findFirst({
        where: { id: proposalId, bookingId },
      });
      if (!existing) throw new NotFoundException('Reschedule proposal not found');
      if (existing.status !== 'pending') {
        throw new ConflictException('This reschedule proposal has already been responded to');
      }
      if (!['pending', 'confirmed'].includes(booking.status)) {
        throw new ConflictException('Only pending or confirmed bookings can be rescheduled');
      }

      if (!dto.accept) {
        const rejected = await transaction.rescheduleProposal.update({
          where: { id: existing.id },
          data: { status: 'rejected', respondedAt: new Date() },
        });
        await this.notifications.create(
          booking.taskerId,
          {
            category: 'tasks',
            type: 'reschedule_proposal_rejected',
            title: 'Reschedule proposal declined',
            body: 'The customer declined your proposed reschedule.',
            entityType: 'reschedule_proposal',
            entityId: rejected.id,
            metadata: { bookingId: String(bookingId) },
          },
          transaction,
        );
        await this.enqueueBookingUpdate(bookingId, booking.status, 'reschedule_proposal_rejected', transaction, {
          proposalId: rejected.id,
        });
        return rejected;
      }

      const proposedDate = dateOnlyFromDate(existing.proposedDate);
      const slot = await this.claimRescheduleRange(
        transaction,
        booking,
        proposedDate,
        existing.proposedTime,
        'Proposed',
      );
      await transaction.booking.update({
        where: { id: bookingId },
        data: {
          availabilityId: slot.id,
          bookingDate: dateOnlyToDate(proposedDate),
          startTime: slot.startTime,
          endTime: slot.endTime,
          estimatedDurationMinutes: slot.durationMinutes,
          rescheduledAt: new Date(),
          // Rescheduling always lands on an open listed slot.
          isCustomTime: false,
          status: 'pending',
          confirmedAt: null,
        },
      });
      await this.payments.refreshPaymentEstimate(bookingId, transaction);
      const accepted = await transaction.rescheduleProposal.update({
        where: { id: existing.id },
        data: { status: 'accepted', respondedAt: new Date() },
      });
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'reschedule_proposal_accepted',
          title: 'Reschedule proposal accepted',
          body: `The customer accepted your proposed time of ${proposedDate} at ${slot.startTime}. Please confirm.`,
          entityType: 'reschedule_proposal',
          entityId: accepted.id,
          metadata: { bookingId: String(bookingId) },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'pending', 'reschedule_proposal_accepted', transaction, {
        proposalId: accepted.id,
      });
      return accepted;
    });
    return this.serializeRescheduleProposal(proposal);
  }

  private serializeRescheduleProposal(proposal: RescheduleProposal) {
    return {
      id: proposal.id,
      bookingId: String(proposal.bookingId),
      proposedByRole: proposal.proposedByRole,
      proposedDate: dateOnlyFromDate(proposal.proposedDate),
      proposedTime: proposal.proposedTime,
      note: proposal.note,
      status: proposal.status,
      createdAt: proposal.createdAt.toISOString(),
    };
  }

  /** Mid-job time extension is disabled for both roles (410 MID_JOB_EXTENSION_DISABLED). */
  extend(_user: User, _bookingId: number, _dto: ExtendBookingDto): never {
    // Product decision (2026-11-06): no mid-job extra-time flow. The Tasker simply keeps the
    // timer running past the booked time; the overtime is visible live (GET :id/timer
    // extraTimeMinutes) and the customer approves it once, at the end, through the mandatory
    // duration review (POST :id/duration-review/approve). Never turn this back into a
    // Tasker self-extend: that would raise the authorized ceiling and skip customer consent.
    throw new GoneException({
      code: 'MID_JOB_EXTENSION_DISABLED',
      message:
        'Adding time during the task is no longer supported. Keep working past the booked time; ' +
        'the customer approves the extra time at the end of the job.',
    });
  }

  /** Customer approves (minutes are added) or declines a Tasker's pending extra-time request. */
  async respondExtensionRequest(
    customerId: number,
    bookingId: number,
    requestId: string,
    dto: RespondExtensionRequestDto,
    locale: string,
  ) {
    const outcome = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findFirst({ where: { id: bookingId, customerId } });
      if (!booking) throw new NotFoundException('Booking not found');
      const request = await transaction.bookingExtensionRequest.findFirst({
        where: { id: requestId, bookingId },
      });
      if (!request) throw new NotFoundException('Extra-time request not found');
      if (request.status !== 'pending') {
        throw new ConflictException('This extra-time request has already been responded to');
      }
      const now = new Date();
      if (booking.status !== 'in_progress') {
        // The task moved on (completed/cancelled); the request can no longer apply.
        await transaction.bookingExtensionRequest.update({
          where: { id: request.id },
          data: { status: 'expired', respondedAt: now },
        });
        return { expired: true as const };
      }

      const status = dto.approve ? 'approved' : 'rejected';
      await transaction.bookingExtensionRequest.update({
        where: { id: request.id },
        data: { status, respondedAt: now },
      });
      const updated = dto.approve
        ? await transaction.booking.update({
            where: { id: bookingId },
            data: { extensionMinutes: { increment: request.minutes } },
          })
        : booking;
      // Approved minutes raise the authorized time, so the estimate goes up with them.
      const estimate = dto.approve
        ? await this.payments.refreshPaymentEstimate(bookingId, transaction)
        : null;
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: dto.approve ? 'task_time_extension_approved' : 'task_time_extension_rejected',
          title: dto.approve ? 'Extra time approved' : 'Extra time declined',
          body: dto.approve
            ? `The customer approved ${request.minutes} more minutes.`
            : `The customer declined your request for ${request.minutes} more minutes.`,
          entityType: 'booking',
          entityId: String(bookingId),
          metadata: {
            extensionRequestId: request.id,
            requestedMinutes: request.minutes,
            extensionMinutes: updated.extensionMinutes,
          },
        },
        transaction,
      );
      await this.audit.record(
        {
          actorId: customerId,
          targetUserId: booking.taskerId,
          action: dto.approve ? 'booking_duration_extended' : 'booking_extension_rejected',
          entityType: 'booking',
          entityId: bookingId,
          metadata: {
            actorRole: 'customer',
            extensionRequestId: request.id,
            addedMinutes: dto.approve ? request.minutes : 0,
            extensionMinutes: updated.extensionMinutes,
          },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(
        bookingId,
        booking.status,
        dto.approve ? 'duration_extended' : 'extension_rejected',
        transaction,
        {
          extensionRequestId: request.id,
          extensionMinutes: updated.extensionMinutes,
          ...(estimate ? { estimateTotal: estimate.total } : {}),
        },
      );
      return { expired: false as const };
    });
    if (outcome.expired) {
      throw new ConflictException('Extra time can be approved only while the task is in progress');
    }
    const refreshed = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: BOOKING_INCLUDE,
    });
    const serviceName = await this.responseLocalization.resolveServiceName(
      refreshed.service.id,
      locale,
    );
    return this.serialize(refreshed, customerId, serviceName);
  }

  /** The Tasker withdraws their own pending extra-time request. */
  async cancelExtensionRequest(
    taskerId: number,
    bookingId: number,
    requestId: string,
    locale: string,
  ) {
    await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findFirst({ where: { id: bookingId, taskerId } });
      if (!booking) throw new NotFoundException('Booking not found');
      const request = await transaction.bookingExtensionRequest.findFirst({
        where: { id: requestId, bookingId },
      });
      if (!request) throw new NotFoundException('Extra-time request not found');
      if (request.status !== 'pending') {
        throw new ConflictException('This extra-time request has already been responded to');
      }
      await transaction.bookingExtensionRequest.update({
        where: { id: request.id },
        data: { status: 'cancelled', respondedAt: new Date() },
      });
      await this.enqueueBookingUpdate(bookingId, booking.status, 'extension_request_cancelled', transaction, {
        extensionRequestId: request.id,
      });
    });
    const refreshed = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: BOOKING_INCLUDE,
    });
    const serviceName = await this.responseLocalization.resolveServiceName(
      refreshed.service.id,
      locale,
    );
    return this.serialize(refreshed, taskerId, serviceName);
  }

  private serializeExtensionRequest(request: {
    id: string; requestedByRole: string; minutes: number; note: string | null; status: string; createdAt: Date;
  }) {
    return {
      id: request.id,
      requestedByRole: request.requestedByRole,
      minutes: request.minutes,
      note: request.note,
      status: request.status,
      createdAt: request.createdAt.toISOString(),
    };
  }

  /**
   * Approves the extra task time that pushed a booking past its authorized
   * duration. finalizeCompletedBooking() refuses to charge while paymentStatus
   * is review_required_duration_exceeded; this raises extensionMinutes to
   * cover the actually-worked time (server-computed from the persisted timer,
   * never client input) and clears the hold so a subsequent finalize attempt
   * can proceed. The customer can instead file a dispute through the existing
   * booking-dispute endpoint, which independently holds payment.
   */
  async approveDurationReview(customerId: number, bookingId: number, locale: string) {
    const updated = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findFirst({ where: { id: bookingId, customerId } });
      if (!booking) throw new NotFoundException('Booking not found');
      if (booking.status !== 'completed') {
        throw new ConflictException('Duration review is available only for a completed booking');
      }
      if (booking.paymentStatus !== PAYMENT_STATUS.ReviewRequiredDurationExceeded) {
        throw new ConflictException('This booking does not have a pending duration review');
      }
      const session = await transaction.taskWorkSession.findUnique({ where: { bookingId } });
      if (!session?.stoppedAt) {
        throw new ConflictException('A stopped task timer is required to review duration');
      }
      const elapsedSeconds = Math.max(
        0,
        Math.floor((session.stoppedAt.getTime() - session.startedAt.getTime()) / 1000) -
          session.accumulatedPausedSecs,
      );
      const actualMinutes = Math.max(1, Math.ceil(elapsedSeconds / 60));
      const authorizedMinutesBefore = booking.estimatedDurationMinutes + booking.extensionMinutes;
      const requiredExtensionMinutes = Math.max(0, actualMinutes - booking.estimatedDurationMinutes);
      const extensionMinutes = Math.max(booking.extensionMinutes, requiredExtensionMinutes);

      const row = await transaction.booking.update({
        where: { id: bookingId },
        data: {
          extensionMinutes,
          paymentStatus: PAYMENT_STATUS.Ready,
          paymentFailureReason: null,
        },
      });
      // Authorized time now covers the worked time; the estimate matches the approved total.
      await this.payments.refreshPaymentEstimate(bookingId, transaction);
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'payments',
          type: 'duration_review_approved',
          title: 'Extra task time approved',
          body: 'The customer approved the additional task time. Final payment processing can now continue.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.audit.record(
        {
          actorId: customerId,
          targetUserId: booking.taskerId,
          action: 'booking_duration_review_approved',
          entityType: 'booking',
          entityId: bookingId,
          metadata: {
            actualMinutes,
            authorizedMinutesBefore,
            authorizedMinutesAfter: booking.estimatedDurationMinutes + extensionMinutes,
          },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, row.status, 'duration_review_approved', transaction, {
        extensionMinutes,
      });
      return row;
    });
    const refreshed = await this.prisma.booking.findUniqueOrThrow({
      where: { id: updated.id },
      include: BOOKING_INCLUDE,
    });
    const serviceName = await this.responseLocalization.resolveServiceName(
      refreshed.service.id,
      locale,
    );
    return this.serialize(refreshed, customerId, serviceName);
  }

  /**
   * A pending booking that no Tasker confirms or rejects must not remain
   * pending forever. Nothing is ever charged for a pending booking (book()
   * never creates a Stripe/wallet charge), so expiring one is a plain
   * system-initiated cancellation - no refund/charge reversal is ever needed.
   * Mirrors autoCompleteDueBookings(): a locked per-row transaction re-checks
   * status so a Tasker confirming at the same moment always wins the race.
   */
  async expireDuePendingBookings(): Promise<{ examined: number; expired: number }> {
    const { pendingMinutes } = await this.platformSettings.bookingPendingExpiryPolicy();
    const batchSize = this.config.get<number>('bookingExpiration.batchSize', 100);
    const cutoff = new Date(Date.now() - pendingMinutes * 60_000);
    const candidates = await this.prisma.booking.findMany({
      where: { status: 'pending', createdAt: { lte: cutoff } },
      select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: batchSize,
    });

    let expired = 0;
    for (const candidate of candidates) {
      if (await this.expireOnePendingBooking(candidate.id, pendingMinutes)) expired += 1;
    }
    return { examined: candidates.length, expired };
  }

  private async expireOnePendingBooking(bookingId: number, pendingMinutes: number): Promise<boolean> {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUnique({ where: { id: bookingId } });
      // Already confirmed/cancelled by the Tasker or Customer in the same
      // instant the sweep picked it up - the row lock above serializes with
      // TaskerTasksService.confirm()/cancel() so this read is authoritative.
      if (!booking || booking.status !== 'pending') return false;

      await transaction.userAvailability.updateMany({
        where: { id: booking.availabilityId },
        data: { isBooked: false },
      });
      await this.referrals.releaseCustomerDiscountReservation(
        transaction,
        bookingId,
        'Booking automatically expired: no Tasker response within the configured window',
      );
      await transaction.booking.update({
        where: { id: bookingId },
        data: {
          status: 'cancelled',
          cancelledAt: new Date(),
          cancelledByRole: 'system',
          cancellationReason: `Automatically expired after ${pendingMinutes} minutes without a Tasker response`,
        },
      });
      // Normally nothing was charged yet; a reassigned booking may already have
      // been paid at acceptance, and that money goes back (card refunds are
      // completed by the payments.process-acceptance-refunds sweep).
      const refund = await this.payments.refundAcceptanceCaptureOnCancel(
        bookingId,
        'Booking automatically expired: no Tasker response',
        transaction,
      );
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'booking_expired_no_response',
          title: 'Booking request expired',
          body:
            refund === 'none'
              ? 'No Tasker responded to your booking request in time, so it was automatically cancelled. You were not charged.'
              : 'No Tasker responded to your booking request in time, so it was automatically cancelled. Your payment is being refunded in full.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'booking_expired_no_response',
          title: 'Booking request expired',
          body: 'A pending booking request expired because it was not confirmed in time.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.audit.record(
        {
          targetUserId: booking.taskerId,
          action: 'booking_expired_no_response',
          entityType: 'booking',
          entityId: bookingId,
          reason: 'Configured pending-response window elapsed without Tasker confirmation',
          metadata: { customerId: booking.customerId, pendingMinutes },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'cancelled', 'booking_expired_no_response', transaction);
      return true;
    });
  }

  /**
   * An accepted (confirmed / en_route / arrived) booking whose work never
   * started must not stay "live" forever once its scheduled start is long gone
   * (it would keep showing as the conversation's activeBooking and keep the
   * chat/call affordances open). After the configured grace window past
   * bookingDate + startTime (UTC, same convention as assertBookingRules) it is
   * cancelled by the system with a distinct reason/audit action, the slot is
   * released and any acceptance prepayment is refunded in full.
   *
   * Reuses status 'cancelled' (cancelledByRole 'system') rather than a new
   * status so every existing history/stats/filter list keeps working; the
   * no-show is distinguishable via cancellationReason and the
   * booking_expired_not_started audit action.
   */
  async expireDueNotStartedBookings(): Promise<{ examined: number; expired: number }> {
    const { graceHours } = await this.platformSettings.bookingNotStartedExpiryPolicy();
    const batchSize = this.config.get<number>('bookingExpiration.batchSize', 100);
    const cutoff = new Date(Date.now() - graceHours * 3_600_000);
    // Coarse date prefilter in SQL; the exact start-time comparison is done per row.
    const candidates = await this.prisma.booking.findMany({
      where: {
        status: { in: [...NOT_STARTED_EXPIRABLE_STATUSES] },
        taskStartedAt: null,
        workSession: { is: null },
        complaints: { none: { status: { in: [...ACTIVE_COMPLAINT_STATUSES] } } },
        bookingDate: { lte:new Date(`${dateOnlyFromDate(cutoff)}T00:00:00.000Z`) },
      },
      select: { id: true, bookingDate: true, startTime: true },
      orderBy: [{ bookingDate: 'asc' }, { id: 'asc' }],
      take: batchSize,
    });

    let expired = 0;
    for (const candidate of candidates) {
      if (this.scheduledStart(candidate.bookingDate, candidate.startTime) > cutoff) continue;
      try {
        const outcome = await this.expireOneNotStartedBooking(candidate.id, graceHours);
        if (outcome === false) continue;
        expired += 1;
        if (outcome === 'card_refund_pending') await this.payments.processAcceptanceRefund(candidate.id);
      } catch (error) {
        this.logger.error(
          `Failed to expire not-started booking ${candidate.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { examined: candidates.length, expired };
  }

  /** bookingDate (UTC date) + startTime; an unparseable time counts as end of that day. */
  private scheduledStart(bookingDate: Date, startTime: string): Date {
    const minutes = parseTimeToMinutes(startTime) ?? 24 * 60 - 1;
    const start = new Date(`${dateOnlyFromDate(bookingDate)}T00:00:00.000Z`);
    return new Date(start.getTime() + minutes * 60_000);
  }

  private async expireOneNotStartedBooking(
    bookingId: number,
    graceHours: number,
  ): Promise<false | 'none' | 'wallet_refunded' | 'card_refund_pending'> {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUnique({
        where: { id: bookingId },
        include: {
          workSession: { select: { id: true } },
          complaints: {
            where: { status: { in: [...ACTIVE_COMPLAINT_STATUSES] } },
            select: { id: true },
          },
        },
      });
      // Re-checked under the row lock: a Tasker starting work (or anyone
      // cancelling/rescheduling) at the same instant always wins the race.
      if (
        !booking ||
        !NOT_STARTED_EXPIRABLE_STATUSES.includes(booking.status as never) ||
        booking.taskStartedAt ||
        booking.workSession ||
        booking.complaints.length > 0
      ) {
        return false;
      }
      const scheduledStart = this.scheduledStart(booking.bookingDate, booking.startTime);
      if (scheduledStart.getTime() > Date.now() - graceHours * 3_600_000) return false;

      const reason = 'Automatically expired: booking was never started';
      await transaction.userAvailability.updateMany({
        where: { id: booking.availabilityId },
        data: { isBooked: false },
      });
      await this.referrals.releaseCustomerDiscountReservation(transaction, bookingId, reason);
      await transaction.booking.update({
        where: { id: bookingId },
        data: {
          status: 'cancelled',
          cancelledAt: new Date(),
          cancelledByRole: 'system',
          cancellationReason: reason,
        },
      });
      const refund = await this.payments.refundAcceptanceCaptureOnCancel(bookingId, reason, transaction);
      const when = `${dateOnlyFromDate(booking.bookingDate)} at ${booking.startTime}`;
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'booking_expired_not_started',
          title: 'Booking expired',
          body:
            refund === 'none'
              ? `Your booking for ${when} was never started, so it was automatically cancelled.`
              : `Your booking for ${when} was never started, so it was automatically cancelled. Your payment is being refunded in full.`,
          entityType: 'booking',
          entityId: String(bookingId),
          audienceRole: UserRole.Customer,
        },
        transaction,
      );
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'booking_expired_not_started',
          title: 'Booking expired',
          body: `The booking for ${when} was never started, so it was automatically cancelled.`,
          entityType: 'booking',
          entityId: String(bookingId),
          audienceRole: UserRole.Tasker,
        },
        transaction,
      );
      await this.audit.record(
        {
          targetUserId: booking.taskerId,
          action: 'booking_expired_not_started',
          entityType: 'booking',
          entityId: bookingId,
          reason: 'Scheduled start plus the configured grace window elapsed without the task being started',
          metadata: {
            customerId: booking.customerId,
            previousStatus: booking.status,
            scheduledStart: scheduledStart.toISOString(),
            graceHours,
            refund,
          },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'cancelled', 'booking_expired_not_started', transaction);
      return refund;
    });
  }

  /**
   * Cancels accepted online-paid bookings the customer never paid for by
   * `paymentDueAt`, releasing the Tasker's slot. A Stripe attempt that actually
   * succeeded is reconciled (booking confirmed) instead of cancelled.
   */
  async expireDueAwaitingPaymentBookings(): Promise<{
    examined: number;
    expired: number;
    reconciled: number;
    deferred: number;
  }> {
    const batchSize = this.config.get<number>('bookingExpiration.batchSize', 100);
    const candidates = await this.prisma.booking.findMany({
      where: { status: 'awaiting_payment', paymentDueAt: { lte: new Date() } },
      select: { id: true, paymentSource: true },
      orderBy: [{ paymentDueAt: 'asc' }, { id: 'asc' }],
      take: batchSize,
    });
    let expired = 0;
    let reconciled = 0;
    let deferred = 0;
    for (const candidate of candidates) {
      try {
        if (candidate.paymentSource === PAYMENT_SOURCE.Stripe) {
          const settlement = await this.payments.settleAcceptancePaymentBeforeExpiry(candidate.id);
          if (settlement === 'captured') {
            reconciled += 1;
            continue;
          }
          if (settlement === 'in_flight') {
            deferred += 1;
            continue;
          }
        }
        if (await this.expireOneAwaitingPaymentBooking(candidate.id)) expired += 1;
      } catch (error) {
        deferred += 1;
        this.logger.error(
          `Failed to expire awaiting-payment booking ${candidate.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { examined: candidates.length, expired, reconciled, deferred };
  }

  private async expireOneAwaitingPaymentBooking(bookingId: number): Promise<boolean> {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUnique({ where: { id: bookingId } });
      // Serialized with the wallet capture / markAcceptanceCaptured row lock: a
      // payment that won the race leaves the booking confirmed and we stop here.
      if (
        !booking ||
        booking.status !== 'awaiting_payment' ||
        booking.capturedAt ||
        !booking.paymentDueAt ||
        booking.paymentDueAt > new Date()
      ) {
        return false;
      }
      await transaction.userAvailability.updateMany({
        where: { id: booking.availabilityId },
        data: { isBooked: false },
      });
      await this.referrals.releaseCustomerDiscountReservation(
        transaction,
        bookingId,
        'Booking automatically cancelled: payment not completed before the deadline',
      );
      await transaction.booking.update({
        where: { id: bookingId },
        data: {
          status: 'cancelled',
          cancelledAt: new Date(),
          cancelledByRole: 'system',
          cancellationReason: 'Automatically cancelled: payment was not completed before the deadline',
        },
      });
      const when = `${dateOnlyFromDate(booking.bookingDate)} at ${booking.startTime}`;
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'booking_payment_expired',
          title: 'Booking cancelled - payment not completed',
          body: `Your booking for ${when} was cancelled because payment was not completed in time. You were not charged.`,
          entityType: 'booking',
          entityId: String(bookingId),
          audienceRole: UserRole.Customer,
        },
        transaction,
      );
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'booking_payment_expired',
          title: 'Booking cancelled - customer did not pay',
          body: `The booking for ${when} was cancelled because the customer did not pay in time. That time is open again.`,
          entityType: 'booking',
          entityId: String(bookingId),
          templateKey: 'booking_payment_expired_tasker',
          audienceRole: UserRole.Tasker,
        },
        transaction,
      );
      await this.audit.record(
        {
          targetUserId: booking.customerId,
          action: 'booking_payment_expired',
          entityType: 'booking',
          entityId: bookingId,
          reason: 'Payment deadline elapsed after Tasker acceptance',
          metadata: {
            taskerId: booking.taskerId,
            paymentSource: booking.paymentSource,
            paymentDueAt: booking.paymentDueAt.toISOString(),
          },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'cancelled', 'booking_payment_expired', transaction);
      return true;
    });
  }

  async completeByCustomer(customerId: number, bookingId: number): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<Array<{ id: number }>>`
        SELECT "id" FROM "Bookings"
        WHERE "id" = ${bookingId} AND "customerId" = ${customerId}
        FOR UPDATE
      `;
      if (rows.length === 0) throw new NotFoundException('Booking not found');

      const booking = await transaction.booking.findUniqueOrThrow({
        where: { id: bookingId },
      });
      if (booking.status === 'completed') return;
      if (!['in_progress', 'awaiting_customer_approval'].includes(booking.status)) {
        throw new ConflictException(
          'Only an in-progress task or submitted completion can be approved',
        );
      }
      if (booking.workVerificationRequired && !booking.completionProofAt) {
        throw new ConflictException('The Tasker must attach completed-work proof before the Customer can finish the task');
      }

      const session = await transaction.taskWorkSession.findUnique({
        where: { bookingId },
      });
      if (!session || session.status !== 'stopped') {
        throw new ConflictException('The task timer must be stopped before completion');
      }

      const activeDispute = await transaction.taskComplaint.count({
        where: {
          bookingId,
          status: { in: ['open', 'under_investigation', 'escalated'] },
        },
      });
      if (activeDispute > 0) {
        throw new ConflictException('Resolve or dismiss the active dispute before approval');
      }

      const now = new Date();
      await transaction.booking.update({
        where: { id: bookingId },
        data: {
          status: 'completed',
          completionSubmittedAt:
            booking.completionSubmittedAt ?? booking.completionProofAt ?? now,
          completionApprovalDueAt: booking.completionApprovalDueAt,
          completionApprovedAt: now,
          completionApprovedByRole: 'customer',
          completionVerifiedAt: booking.workVerificationRequired ? now : booking.completionVerifiedAt,
          completionVerifiedByRole: booking.workVerificationRequired
            ? 'customer_fallback'
            : booking.completionVerifiedByRole,
          taskCompletedAt: now,
        },
      });
      await transaction.user.update({
        where: { id: booking.taskerId },
        data: { completedTasks: { increment: 1 } },
      });
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'task_completed_by_customer',
          title: 'Task completed',
          body: 'The customer confirmed that the task is complete.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.audit.record(
        {
          actorId: customerId,
          targetUserId: booking.taskerId,
          action: 'booking_completion_approved',
          entityType: 'booking',
          entityId: bookingId,
          metadata: { approvedByRole: 'customer', approvedAt: now.toISOString() },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'completed', 'customer_completed', transaction);
    });
    await this.cache.invalidate(CacheNamespace.ManagedContent);
  }

  async autoCompleteDueBookings(): Promise<{
    examined: number;
    completed: number;
    paymentFinalized: number;
    blockedByDispute: number;
  }> {
    const now = new Date();
    const batchSize = this.config.get<number>('bookingCompletion.batchSize', 100);
    const candidates = await this.prisma.booking.findMany({
      where: {
        workVerificationRequired: false,
        OR: [
          {
            status: 'awaiting_customer_approval',
            completionApprovalDueAt: { lte: now },
          },
          {
            status: 'completed',
            completionAutoApprovedAt: { not: null },
            paidAt: null,
            paymentStatus: { in: [PAYMENT_STATUS.Ready, PAYMENT_STATUS.Processing] },
          },
        ],
      },
      select: { id: true },
      orderBy: [{ completionApprovalDueAt: 'asc' }, { id: 'asc' }],
      take: batchSize,
    });

    let completed = 0;
    let paymentFinalized = 0;
    let blockedByDispute = 0;
    let firstFailure: unknown;

    for (const candidate of candidates) {
      const outcome = await this.autoApproveOne(candidate.id, now);
      if (outcome.blockedByDispute) {
        blockedByDispute += 1;
        continue;
      }
      if (!outcome.finalizePayment) continue;
      if (outcome.completed) completed += 1;
      try {
        await this.payments.finalizeCompletedBooking(candidate.id);
        paymentFinalized += 1;
      } catch (error) {
        firstFailure ??= error;
        this.logger.error(
          JSON.stringify({
            event: 'auto_completion_payment_failed',
            bookingId: candidate.id,
            error: error instanceof Error ? error.message.slice(0, 500) : String(error),
          }),
        );
      }
    }

    if (firstFailure) throw firstFailure;
    return { examined: candidates.length, completed, paymentFinalized, blockedByDispute };
  }

  private async autoApproveOne(
    bookingId: number,
    now: Date,
  ): Promise<{ completed: boolean; finalizePayment: boolean; blockedByDispute: boolean }> {
    const result = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUnique({
        where: { id: bookingId },
        include: {
          complaints: {
            where: { status: { in: ['open', 'under_investigation', 'escalated'] } },
            select: { id: true },
            take: 1,
          },
        },
      });
      if (!booking) {
        return { completed: false, finalizePayment: false, blockedByDispute: false };
      }
      if (booking.workVerificationRequired) {
        return { completed: false, finalizePayment: false, blockedByDispute: false };
      }
      if (booking.complaints.length > 0 || booking.paymentStatus === PAYMENT_STATUS.OnHoldDispute) {
        return { completed: false, finalizePayment: false, blockedByDispute: true };
      }
      if (
        booking.status === 'completed' &&
        booking.completionAutoApprovedAt &&
        !booking.paidAt &&
        (booking.paymentStatus === PAYMENT_STATUS.Ready ||
          booking.paymentStatus === PAYMENT_STATUS.Processing)
      ) {
        return { completed: false, finalizePayment: true, blockedByDispute: false };
      }
      if (
        booking.status !== 'awaiting_customer_approval' ||
        !booking.completionApprovalDueAt ||
        booking.completionApprovalDueAt > now
      ) {
        return { completed: false, finalizePayment: false, blockedByDispute: false };
      }
      const approvalDueAt = booking.completionApprovalDueAt;

      await transaction.booking.update({
        where: { id: bookingId },
        data: {
          status: 'completed',
          completionApprovedAt: now,
          completionApprovedByRole: 'system',
          completionAutoApprovedAt: now,
          taskCompletedAt: now,
        },
      });
      await transaction.user.update({
        where: { id: booking.taskerId },
        data: { completedTasks: { increment: 1 } },
      });
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'task_completion_auto_approved',
          title: 'Task completion approved',
          body: 'The customer review window elapsed without a dispute, so the task was approved.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'task_completion_auto_approved',
          title: 'Task automatically completed',
          body: 'The review window elapsed without a dispute, so payment finalization has started.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.audit.record(
        {
          targetUserId: booking.taskerId,
          action: 'booking_completion_auto_approved',
          entityType: 'booking',
          entityId: bookingId,
          reason: 'Configured customer review window elapsed without an active dispute',
          metadata: {
            submittedAt: booking.completionSubmittedAt?.toISOString() ?? null,
            approvalDueAt: approvalDueAt.toISOString(),
            approvedAt: now.toISOString(),
          },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(
        bookingId,
        'completed',
        'completion_auto_approved',
        transaction,
        {
          approvedAt: now.toISOString(),
          approvedByRole: 'system',
        },
      );
      return { completed: true, finalizePayment: true, blockedByDispute: false };
    });
    if (result.completed) await this.cache.invalidate(CacheNamespace.ManagedContent);
    return result;
  }

  /** Absolute UTC start instant for a booking, mirroring isPastSlotStart's UTC-minutes convention. */
  private bookingStartAt(bookingDate: Date, startTime: string): Date | null {
    const minutes = parseTimeToMinutes(startTime);
    if (minutes === null) return null;
    return new Date(bookingDate.getTime() + minutes * 60_000);
  }

  /**
   * Sweeps confirmed bookings for upcoming-appointment reminders (24h-out and
   * 1h-out), the automated nudge that push/in-app + email previously had no
   * equivalent of. Idempotent via reminder24hSentAt/reminder1hSentAt.
   */
  async sendDueBookingReminders(): Promise<{ examined: number; sent24h: number; sent1h: number }> {
    const now = new Date();
    const rangeStart = dateOnlyToDate(todayDateOnly(now));
    const rangeEnd = dateOnlyToDate(dateOnlyFromDate(new Date(now.getTime() + 2 * 86_400_000)));
    const batchSize = this.config.get<number>('bookingReminders.batchSize', 200);
    const candidates = await this.prisma.booking.findMany({
      where: {
        status: 'confirmed',
        bookingDate: { gte: rangeStart, lte: rangeEnd },
        OR: [{ reminder24hSentAt: null }, { reminder1hSentAt: null }],
      },
      select: {
        id: true,
        bookingDate: true,
        startTime: true,
        reminder24hSentAt: true,
        reminder1hSentAt: true,
      },
      take: batchSize,
    });

    let sent24h = 0;
    let sent1h = 0;
    for (const candidate of candidates) {
      const startAt = this.bookingStartAt(candidate.bookingDate, candidate.startTime);
      if (!startAt) continue;
      const msUntilStart = startAt.getTime() - now.getTime();
      if (msUntilStart <= 0) continue;
      const due24h = !candidate.reminder24hSentAt && msUntilStart <= 24 * 60 * 60_000;
      const due1h = !candidate.reminder1hSentAt && msUntilStart <= 60 * 60_000;
      if (!due24h && !due1h) continue;
      const outcome = await this.sendBookingReminderOne(candidate.id, due24h, due1h);
      if (outcome.sent24h) sent24h += 1;
      if (outcome.sent1h) sent1h += 1;
    }
    return { examined: candidates.length, sent24h, sent1h };
  }

  private async sendBookingReminderOne(
    bookingId: number,
    due24h: boolean,
    due1h: boolean,
  ): Promise<{ sent24h: boolean; sent1h: boolean }> {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUnique({
        where: { id: bookingId },
        select: {
          id: true,
          status: true,
          customerId: true,
          taskerId: true,
          reminder24hSentAt: true,
          reminder1hSentAt: true,
        },
      });
      if (!booking || booking.status !== 'confirmed') return { sent24h: false, sent1h: false };

      const now = new Date();
      let sent24h = false;
      let sent1h = false;

      if (due24h && !booking.reminder24hSentAt) {
        await this.notifyBothParties(
          transaction,
          booking,
          'booking_reminder_24h',
          'Booking tomorrow',
          'You have a booking scheduled within the next 24 hours.',
        );
        await transaction.booking.update({
          where: { id: bookingId },
          data: { reminder24hSentAt: now },
        });
        sent24h = true;
      }
      if (due1h && !booking.reminder1hSentAt) {
        await this.notifyBothParties(
          transaction,
          booking,
          'booking_reminder_1h',
          'Booking starting soon',
          'Your booking starts in about an hour.',
        );
        await transaction.booking.update({
          where: { id: bookingId },
          data: { reminder1hSentAt: now },
        });
        sent1h = true;
      }
      return { sent24h, sent1h };
    });
  }

  private async notifyBothParties(
    transaction: Prisma.TransactionClient,
    booking: { id: number; customerId: number; taskerId: number },
    type: string,
    title: string,
    body: string,
  ): Promise<void> {
    await this.notifications.create(
      booking.customerId,
      {
        category: 'tasks',
        type,
        title,
        body,
        entityType: 'booking',
        entityId: String(booking.id),
        audienceRole: UserRole.Customer,
      },
      transaction,
    );
    await this.notifications.create(
      booking.taskerId,
      {
        category: 'tasks',
        type,
        title,
        body,
        entityType: 'booking',
        entityId: String(booking.id),
        audienceRole: UserRole.Tasker,
      },
      transaction,
    );
  }

  /**
   * Sweeps recently completed bookings for a one-time "leave a review" nudge to
   * the customer once no review exists yet, a small delay after completion.
   */
  async sendDueReviewRequests(): Promise<{ examined: number; sent: number }> {
    const now = new Date();
    const delayMs = this.config.get<number>('bookingReviewRequests.delayMs', 2 * 60 * 60_000);
    const threshold = new Date(now.getTime() - delayMs);
    const batchSize = this.config.get<number>('bookingReviewRequests.batchSize', 200);
    const candidates = await this.prisma.booking.findMany({
      where: { status: 'completed', reviewRequestSentAt: null, taskCompletedAt: { lte: threshold } },
      select: { id: true },
      take: batchSize,
    });
    let sent = 0;
    for (const candidate of candidates) {
      if (await this.sendReviewRequestOne(candidate.id)) sent += 1;
    }
    return { examined: candidates.length, sent };
  }

  private async sendReviewRequestOne(bookingId: number): Promise<boolean> {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUnique({
        where: { id: bookingId },
        select: { id: true, status: true, customerId: true, reviewRequestSentAt: true },
      });
      if (!booking || booking.status !== 'completed' || booking.reviewRequestSentAt) return false;
      const existingReview = await transaction.review.findFirst({
        where: { bookingId, reviewerId: booking.customerId },
        select: { id: true },
      });
      if (existingReview) {
        await transaction.booking.update({
          where: { id: bookingId },
          data: { reviewRequestSentAt: new Date() },
        });
        return false;
      }
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'review_request',
          title: 'Share your feedback',
          body: 'Your task is complete. Take a moment to rate your experience.',
          entityType: 'booking',
          entityId: String(bookingId),
          audienceRole: UserRole.Customer,
        },
        transaction,
      );
      await transaction.booking.update({
        where: { id: bookingId },
        data: { reviewRequestSentAt: new Date() },
      });
      return true;
    });
  }

  async updateBilling(customerId: number, bookingId: number, dto: UpdateBookingBillingDto) {
    if (
      dto.tipAmount === undefined &&
      dto.donationAmount === undefined &&
      dto.donationDropoffRequested === undefined
    ) {
      throw new BadRequestException(
        'Provide tipAmount, donationAmount, or donationDropoffRequested',
      );
    }
    const updated = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findFirst({ where: { id: bookingId, customerId } });
      if (!booking) throw new NotFoundException('Booking not found');
      if (
        [PAYMENT_STATUS.Paid, PAYMENT_STATUS.CashConfirmed].includes(booking.paymentStatus as never)
      ) {
        throw new ConflictException('A paid booking can no longer change tip or donation');
      }
      const row = await transaction.booking.update({
        where: { id: bookingId },
        data: {
          ...(dto.tipAmount !== undefined ? { tipAmount: money(dto.tipAmount).toFixed(2) } : {}),
          ...(dto.donationAmount !== undefined
            ? { donationAmount: money(dto.donationAmount).toFixed(2) }
            : {}),
          ...(dto.donationDropoffRequested !== undefined
            ? { donationDropoffRequested: dto.donationDropoffRequested }
            : {}),
        },
      });
      // Tip/donation are part of the acceptance amount until it has been paid.
      if (row.capturedAt === null) await this.payments.refreshPaymentEstimate(bookingId, transaction);
      await this.enqueueBookingUpdate(bookingId, row.status, 'billing_updated', transaction, {
        tipAmount: Number(row.tipAmount),
        donationAmount: Number(row.donationAmount),
        donationDropoffRequested: row.donationDropoffRequested,
      });
      return row;
    });
    return {
      bookingId: String(bookingId),
      tipAmount: Number(updated.tipAmount),
      donationAmount: Number(updated.donationAmount),
      donationDropoffRequested: updated.donationDropoffRequested,
      currency: updated.paymentCurrency,
      paymentStatus: updated.paymentStatus,
    };
  }

  async navigation(user: User, bookingId: number) {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, ...this.participantBookingScope(user) },
      include: { latestLocation: true, customer: true, tasker: true },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    return {
      bookingId: String(bookingId),
      status: booking.status,
      destination: {
        label: booking.locationLabel,
        lat: Number(booking.locationLat),
        lng: Number(booking.locationLng),
        venueAddress: booking.venueAddress,
      },
      latestTaskerLocation: booking.latestLocation
        ? {
            lat: Number(booking.latestLocation.lat),
            lng: Number(booking.latestLocation.lng),
            accuracyM:
              booking.latestLocation.accuracyM === null
                ? null
                : Number(booking.latestLocation.accuracyM),
            headingDeg:
              booking.latestLocation.headingDeg === null
                ? null
                : Number(booking.latestLocation.headingDeg),
            capturedAt: booking.latestLocation.capturedAt.toISOString(),
          }
        : null,
      routeMetrics: null,
      routeMetricsReason:
        'Distance, ETA and route geometry require a real maps/routing provider and are intentionally not fabricated.',
    };
  }

  async timer(user: User, bookingId: number) {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, ...this.participantBookingScope(user) },
      include: { workSession: true },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    const session = booking.workSession;
    const authorizedDurationMinutes = booking.estimatedDurationMinutes + booking.extensionMinutes;
    if (!session)
      return {
        bookingId: String(bookingId),
        status: 'not_started',
        elapsedSeconds: 0,
        authorizedDurationMinutes,
        extraTimeMinutes: 0,
        startedAt: null,
        pausedAt: null,
        stoppedAt: null,
        notes: '',
      };
    const endpoint = session.stoppedAt ?? session.pausedAt ?? new Date();
    const elapsedSeconds = Math.max(
      0,
      Math.floor((endpoint.getTime() - session.startedAt.getTime()) / 1000) -
        session.accumulatedPausedSecs,
    );
    return {
      bookingId: String(bookingId),
      status: session.status,
      elapsedSeconds,
      startedAt: session.startedAt.toISOString(),
      pausedAt: session.pausedAt?.toISOString() ?? null,
      stoppedAt: session.stoppedAt?.toISOString() ?? null,
      notes: session.notes ?? '',
      authorizedDurationMinutes,
      /** Billable minutes beyond the booked time so far (same ceil rounding as the final review). */
      extraTimeMinutes: Math.max(0, Math.ceil(elapsedSeconds / 60) - authorizedDurationMinutes),
    };
  }

  /**
   * Filing a dispute (by either party) freezes the billable work timer at the
   * filing moment. The session is stopped with stopReason=dispute_filed, so it
   * can never be resumed (only a paused timer can resume) and billing is
   * computed up to now. Returns true when a running/paused timer was stopped.
   */
  private async stopWorkTimerForDispute(
    bookingId: number,
    now: Date,
    transaction: Prisma.TransactionClient,
  ): Promise<boolean> {
    const session = await transaction.taskWorkSession.findUnique({ where: { bookingId } });
    if (!session || !['running', 'paused'].includes(session.status)) return false;
    const pausedDelta =
      session.status === 'paused' && session.pausedAt
        ? Math.max(0, Math.floor((now.getTime() - session.pausedAt.getTime()) / 1000))
        : 0;
    const stopped = await transaction.taskWorkSession.update({
      where: { bookingId },
      data: {
        status: 'stopped',
        pausedAt: null,
        stoppedAt: now,
        stopReason: 'dispute_filed',
        accumulatedPausedSecs: { increment: pausedDelta },
      },
    });
    await this.realtime.enqueueBooking(
      bookingId,
      'booking:timer',
      {
        bookingId: String(bookingId),
        status: stopped.status,
        startedAt: stopped.startedAt.toISOString(),
        pausedAt: null,
        stoppedAt: now.toISOString(),
        accumulatedPausedSecs: stopped.accumulatedPausedSecs,
        stopReason: 'dispute_filed',
      },
      transaction,
    );
    return true;
  }

  async listUserDisputes(user: User, query: ListParticipantDisputesQueryDto, locale: string) {
    const { page, limit, offset } = normalizePagination(query.page, query.limit, 30);
    const where: Prisma.TaskComplaintWhereInput = {
      booking: this.participantBookingScope(user),
      ...(query.bookingId ? { bookingId: query.bookingId } : {}),
      ...(query.status && query.status !== 'all' ? { status: query.status } : {}),
    };
    const [rows, totalItems] = await Promise.all([
      this.prisma.taskComplaint.findMany({
        where,
        include: PARTICIPANT_DISPUTE_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
      }),
      this.prisma.taskComplaint.count({ where }),
    ]);
    const nameMap = await this.responseLocalization.resolveServiceNames(
      rows.map((row) => row.booking.service.id),
      locale,
    );
    return {
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
      items: rows.map((row) =>
        this.participantDisputeView(
          row,
          user.id,
          nameMap.get(row.booking.service.id) ?? row.booking.service.name ?? '',
        ),
      ),
    };
  }

  async getUserDispute(user: User, disputeId: string, locale: string) {
    const row = await this.prisma.taskComplaint.findFirst({
      where: {
        id: disputeId,
        booking: this.participantBookingScope(user),
      },
      include: PARTICIPANT_DISPUTE_INCLUDE,
    });
    if (!row) throw new NotFoundException('Dispute not found');
    const serviceName = await this.responseLocalization.resolveServiceName(
      row.booking.service.id,
      locale,
    );
    return this.participantDisputeView(row, user.id, serviceName);
  }

  async addUserDisputeEvidence(
    user: User,
    disputeId: string,
    dto: AddComplaintEvidenceDto,
    locale: string,
  ) {
    const complaint = await this.prisma.taskComplaint.findFirst({
      where: {
        id: disputeId,
        booking: this.participantBookingScope(user),
      },
      select: { bookingId: true },
    });
    if (!complaint) throw new NotFoundException('Dispute not found');
    return this.addComplaintEvidence(user, complaint.bookingId, disputeId, dto, locale);
  }

  async listComplaints(user: User, bookingId: number) {
    const participant = await this.prisma.booking.findFirst({
      where: { id: bookingId, ...this.participantBookingScope(user) },
      select: { id: true, customerId: true, taskerId: true },
    });
    if (!participant) throw new NotFoundException('Booking not found');
    const participantRole = user.role as 'customer' | 'tasker';

    const complaints = await this.prisma.taskComplaint.findMany({
      where: { bookingId },
      orderBy: { createdAt: 'desc' },
      include: {
        evidenceRequests: {
          where: { requestedFrom: { in: [participantRole, 'both'] } },
          orderBy: { createdAt: 'desc' },
        },
        evidences: {
          where: { uploadedById: user.id },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    return complaints.map((complaint) => ({
      id: complaint.id,
      bookingId: String(bookingId),
      category: complaint.category,
      description: complaint.description,
      status: complaint.status,
      priority: complaint.priority,
      filedByCurrentUser: complaint.filedById === user.id,
      initialAttachments:
        complaint.filedById === user.id &&
        !complaint.evidences.some((evidence) => evidence.source === 'initial_complaint') &&
        Array.isArray(complaint.attachments)
          ? complaint.attachments
          : [],
      evidenceReview: {
        status: complaint.evidenceReviewStatus,
        awaitingResponseFrom: complaint.awaitingResponseFrom,
        responseDueAt: complaint.responseDueAt?.toISOString() ?? null,
      },
      evidenceRequests: complaint.evidenceRequests.map((request) => ({
        id: request.id,
        message: request.message,
        requestedFrom: request.requestedFrom,
        status: request.status,
        dueAt: request.dueAt?.toISOString() ?? null,
        fulfilledAt: request.fulfilledAt?.toISOString() ?? null,
        createdAt: request.createdAt.toISOString(),
      })),
      myEvidence: complaint.evidences.map((evidence) => ({
        id: evidence.id,
        name: evidence.name,
        publicId: evidence.publicId,
        secureUrl: evidence.secureUrl,
        resourceType: evidence.resourceType,
        bytes: evidence.bytes,
        mimeType: evidence.mimeType,
        source: evidence.source,
        reviewedAt: evidence.reviewedAt?.toISOString() ?? null,
        createdAt: evidence.createdAt.toISOString(),
      })),
      createdAt: complaint.createdAt.toISOString(),
      updatedAt: complaint.updatedAt.toISOString(),
    }));
  }

  async fileComplaint(
    user: User,
    bookingId: number,
    dto: FileComplaintDto,
    idempotencyKey?: string,
  ) {
    const verifiedAttachments = uniqueEvidenceByPublicId(
      await this.disputes.verifyEvidence(user, dto.attachments ?? []),
    );
    await this.disputes.assertIncomingEvidenceCapacity(verifiedAttachments);
    const normalizedKey = this.disputeRequestKey(idempotencyKey);

    try {
      const result = await this.prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
        const booking = await transaction.booking.findFirst({
          where: { id: bookingId, ...this.participantBookingScope(user) },
          select: {
            id: true,
            customerId: true,
            taskerId: true,
            availabilityId: true,
            status: true,
            paymentStatus: true,
            cancelledByRole: true,
            cancellationReason: true,
            completionSubmittedAt: true,
            completionApprovedAt: true,
            taskCompletedAt: true,
          },
        });
        if (!booking) throw new NotFoundException('Booking not found');

        // Checked before the cancelled-booking guard below: a customer_no_show
        // dispute cancels the booking as a side effect of its own successful
        // filing, so a retry of that same request (same Idempotency-Key) must
        // still replay the cached result instead of being rejected for the
        // very state its first attempt created.
        const replay = normalizedKey
          ? await transaction.taskComplaint.findFirst({
              where: { filedById: user.id, clientRequestKey: normalizedKey },
            })
          : null;
        if (replay) {
          if (replay.bookingId !== bookingId) {
            throw new ConflictException({
              code: 'DISPUTE_IDEMPOTENCY_KEY_REUSED',
              message: 'This idempotency key has already been used for another dispute request.',
            });
          }
          return {
            complaint: replay,
            replay: true,
            cancelledBooking:
              replay.category === 'customer_no_show'
                ? {
                    status: booking.status,
                    cancelledByRole: booking.cancelledByRole,
                    cancellationReason: booking.cancellationReason,
                  }
                : null,
          };
        }

        if (booking.status === 'cancelled') {
          throw new ConflictException({
            code: 'DISPUTE_BOOKING_CANCELLED',
            message: 'A dispute cannot be filed for an inaccessible cancelled booking.',
          });
        }

        const isNoShowDispute = dto.category === 'customer_no_show';
        if (isNoShowDispute) {
          if (user.role !== UserRole.Tasker) {
            throw new ForbiddenException({
              code: 'NO_SHOW_TASKER_ONLY',
              message: 'Only the Tasker can file a customer no-show dispute.',
            });
          }
          if (booking.status !== 'arrived') {
            throw new ConflictException({
              code: 'NO_SHOW_NOT_ELIGIBLE',
              message:
                'A customer no-show dispute can only be filed while the booking is at the arrived stage, before work has started.',
            });
          }
        }

        const policy = await this.disputes.policy(transaction);
        let filingDeadlineAt: Date | null = null;
        if (!isNoShowDispute) {
          const completionAnchor =
            booking.taskCompletedAt ?? booking.completionApprovedAt ?? booking.completionSubmittedAt;
          // Either party may also dispute while the job is still being worked on;
          // filing then freezes the billable timer (see stopWorkTimerForDispute).
          const workInProgress = booking.status === 'in_progress';
          if (!completionAnchor && !workInProgress) {
            throw new ConflictException({
              code: 'DISPUTE_NOT_YET_FILEABLE',
              message:
                'A booking dispute can be filed only while work is in progress or after service completion has been recorded.',
            });
          }
          filingDeadlineAt = completionAnchor ? this.disputes.filingDeadline(completionAnchor, policy) : null;
          if (filingDeadlineAt && filingDeadlineAt.getTime() < Date.now()) {
            throw new ConflictException({
              code: 'DISPUTE_FILING_WINDOW_CLOSED',
              message: 'The configured post-service dispute filing window has closed.',
              filingDeadlineAt: filingDeadlineAt.toISOString(),
            });
          }
        }

        const active = await transaction.taskComplaint.findFirst({
          where: {
            bookingId,
            status: { in: ['open', 'under_investigation', 'escalated'] },
          },
          select: { id: true, status: true, filedById: true },
          orderBy: { createdAt: 'asc' },
        });
        if (active) {
          throw new ConflictException({
            code: 'ACTIVE_DISPUTE_EXISTS',
            message: 'An active dispute already exists for this booking.',
            disputeId: active.id,
            status: active.status,
          });
        }

        const participantRole = user.role as 'customer' | 'tasker';
        const priority =
          dto.category === 'safety'
            ? 'urgent'
            : ['missed_appointment', 'overcharged', 'payment', 'customer_no_show'].includes(dto.category)
              ? 'high'
              : 'normal';
        const assignedAdminId = await this.disputes.selectAssignee(transaction);
        const now = new Date();
        const attachmentRows = verifiedAttachments.map((attachment) => ({
          ...attachment,
          name:
            dto.attachments?.find((input) => input.publicId === attachment.publicId)?.originalFileName?.trim() ||
            attachment.originalFileName ||
            attachment.publicId.split('/').filter(Boolean).pop() ||
            'Complaint attachment',
        }));

        const complaint = await transaction.taskComplaint.create({
          data: {
            bookingId,
            filedById: user.id,
            filedByRole: participantRole,
            category: dto.category,
            description: dto.description,
            priority,
            clientRequestKey: normalizedKey,
            activeBookingKey: `booking:${bookingId}`,
            filingDeadlineAt,
            slaDueAt: this.disputes.slaDeadline(now, policy),
            assignedAdminId,
            evidenceReviewStatus: attachmentRows.length ? 'pending' : 'not_required',
            attachments: attachmentRows.length
              ? (attachmentRows as unknown as Prisma.InputJsonValue)
              : Prisma.DbNull,
          },
        });

        if (attachmentRows.length) {
          await transaction.disputeEvidence.createMany({
            data: attachmentRows.map((attachment) => ({
              complaintId: complaint.id,
              uploadedById: user.id,
              uploadedByRole: participantRole,
              source: 'initial_complaint',
              name: attachment.name,
              publicId: attachment.publicId,
              secureUrl: attachment.secureUrl,
              resourceType: attachment.resourceType ?? null,
              bytes: attachment.bytes ?? null,
              mimeType: attachment.mimeType ?? null,
            })),
          });
        }

        const timerStopped = await this.stopWorkTimerForDispute(bookingId, now, transaction);

        let cancelledBooking: {
          status: string;
          cancelledByRole: string | null;
          cancellationReason: string | null;
        } | null = null;
        if (isNoShowDispute) {
          await transaction.userAvailability.updateMany({
            where: { id: booking.availabilityId },
            data: { isBooked: false },
          });
          cancelledBooking = await transaction.booking.update({
            where: { id: bookingId },
            data: {
              status: 'cancelled',
              cancelledAt: now,
              cancelledByRole: 'tasker',
              cancellationReason: dto.description,
            },
            select: { status: true, cancelledByRole: true, cancellationReason: true },
          });
        }

        if (
          ![
            PAYMENT_STATUS.Paid,
            PAYMENT_STATUS.CashConfirmed,
            PAYMENT_STATUS.PartiallyRefunded,
            PAYMENT_STATUS.Refunded,
            PAYMENT_STATUS.Failed,
          ].includes(booking.paymentStatus as never)
        ) {
          await transaction.booking.update({
            where: { id: bookingId },
            data: { paymentStatus: PAYMENT_STATUS.OnHoldDispute },
          });
        }
        await this.payments.blockTaskerFinanceForDispute(
          bookingId,
          `Booking dispute ${complaint.id} is active`,
          transaction,
        );
        await this.disputes.notifyParticipants(transaction, complaint.id, booking, {
          eventType: 'booking_dispute_opened',
          title: 'A booking dispute was opened',
          body: 'A dispute was submitted for this booking and the case is now under review.',
          eventKey: 'opened',
          metadata: { bookingId, priority, assignedAdminId },
        });
        if (assignedAdminId) {
          await this.disputes.notifyUser(transaction, complaint.id, assignedAdminId, {
            eventType: 'dispute_assignment_updated',
            title: 'New dispute assigned',
            body: 'A newly opened booking dispute was automatically assigned to you.',
            eventKey: 'auto-assigned',
            metadata: { bookingId, priority },
          });
        }
        await this.audit.record(
          {
            actorId: user.id,
            action: 'dispute_opened',
            entityType: 'dispute',
            entityId: complaint.id,
            metadata: {
              bookingId,
              priority,
              assignedAdminId,
              clientRequestKey: normalizedKey,
              filingDeadlineAt: filingDeadlineAt?.toISOString() ?? null,
              workTimerStopped: timerStopped,
            },
          },
          transaction,
        );
        await this.enqueueBookingUpdate(
          bookingId,
          cancelledBooking?.status ?? booking.status,
          isNoShowDispute ? 'tasker_no_show_cancelled' : 'dispute_opened',
          transaction,
          { disputeId: complaint.id, priority, workTimerStopped: timerStopped },
        );
        return { complaint, replay: false, cancelledBooking };
      });
      return this.openedDisputeView(
        result.complaint,
        bookingId,
        result.replay,
        result.cancelledBooking,
      );
    } catch (error) {
      if (hasPrismaErrorCode(error, 'P2002')) {
        const replay = normalizedKey
          ? await this.prisma.taskComplaint.findFirst({
              where: { filedById: user.id, clientRequestKey: normalizedKey },
            })
          : null;
        if (replay?.bookingId === bookingId) {
          const cancelledBooking =
            replay.category === 'customer_no_show'
              ? await this.prisma.booking.findUnique({
                  where: { id: bookingId },
                  select: { status: true, cancelledByRole: true, cancellationReason: true },
                })
              : null;
          return this.openedDisputeView(replay, bookingId, true, cancelledBooking);
        }
        const active = await this.prisma.taskComplaint.findFirst({
          where: { bookingId, status: { in: ['open', 'under_investigation', 'escalated'] } },
          orderBy: { createdAt: 'asc' },
        });
        if (active) {
          throw new ConflictException({
            code: 'ACTIVE_DISPUTE_EXISTS',
            message: 'An active dispute already exists for this booking.',
            disputeId: active.id,
          });
        }
      }
      throw error;
    }
  }

  async addComplaintEvidence(
    user: User,
    bookingId: number,
    complaintId: string,
    dto: AddComplaintEvidenceDto,
    locale: string,
  ) {
    if (!dto.evidence.length) {
      throw new BadRequestException('At least one evidence item is required');
    }
    const verified = uniqueEvidenceByPublicId(await this.disputes.verifyEvidence(user, dto.evidence));
    const evidenceItems = verified.map((evidence) => ({
      ...evidence,
      name:
        dto.evidence.find((item) => item.publicId === evidence.publicId)?.name?.trim() ||
        evidence.originalFileName ||
        'Dispute evidence',
    }));

    const result = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findFirst({
        where: { id: bookingId, ...this.participantBookingScope(user) },
        select: { id: true, customerId: true, taskerId: true, status: true },
      });
      if (!booking) throw new NotFoundException('Booking not found');
      const participantRole = user.role as 'customer' | 'tasker';

      await transaction.$queryRaw`
        SELECT "id" FROM "TaskComplaints"
        WHERE "id" = ${complaintId} AND "bookingId" = ${bookingId}
        FOR UPDATE
      `;
      const complaint = await transaction.taskComplaint.findFirst({
        where: { id: complaintId, bookingId },
      });
      if (!complaint) throw new NotFoundException('Dispute not found');
      if (!this.disputes.isActive(complaint.status)) {
        throw new ConflictException('Evidence cannot be added to a closed dispute');
      }
      const existingEvidence = await transaction.disputeEvidence.findMany({
        where: {
          complaintId,
          publicId: { in: evidenceItems.map((item) => item.publicId) },
        },
        select: { publicId: true },
      });
      const existingPublicIds = new Set(
        existingEvidence.map((item) => item.publicId).filter((value): value is string => Boolean(value)),
      );
      const newEvidenceItems = evidenceItems.filter((item) => !existingPublicIds.has(item.publicId));
      if (newEvidenceItems.length > 0) {
        await this.disputes.assertEvidenceCapacity(complaintId, newEvidenceItems, transaction);
        await transaction.disputeEvidence.createMany({
          data: newEvidenceItems.map((evidence) => ({
            complaintId,
            uploadedById: user.id,
            uploadedByRole: participantRole,
            source: 'requested_evidence',
            name: evidence.name,
            publicId: evidence.publicId,
            secureUrl: evidence.secureUrl,
            resourceType: evidence.resourceType ?? null,
            bytes: evidence.bytes ?? null,
            mimeType: evidence.mimeType ?? null,
          })),
        });
      }

      const now = new Date();
      if (newEvidenceItems.length > 0) {
        await transaction.disputeEvidenceRequest.updateMany({
          where: {
            complaintId,
            status: 'pending',
            requestedFrom: participantRole,
          },
          data: { status: 'fulfilled', fulfilledAt: now },
        });
        await transaction.disputeEvidenceRequest.updateMany({
          where: {
            complaintId,
            status: 'overdue',
            requestedFrom: participantRole,
          },
          data: { status: 'fulfilled_late', fulfilledAt: now },
        });

        // Compatibility for legacy pre-normalized "both" requests.
        const otherRole = participantRole === 'customer' ? 'tasker' : 'customer';
        await transaction.disputeEvidenceRequest.updateMany({
          where: { complaintId, status: { in: ['pending', 'overdue'] }, requestedFrom: 'both' },
          data: { requestedFrom: otherRole },
        });
      }

      const pendingRows = await transaction.disputeEvidenceRequest.findMany({
        where: { complaintId, status: { in: ['pending', 'overdue'] } },
        select: { requestedFrom: true, dueAt: true },
        orderBy: { createdAt: 'asc' },
      });
      const pendingRoles = new Set(pendingRows.map((request) => request.requestedFrom));
      const awaitingResponseFrom =
        pendingRoles.has('customer') && pendingRoles.has('tasker')
          ? 'both'
          : pendingRoles.has('customer')
            ? 'customer'
            : pendingRoles.has('tasker')
              ? 'tasker'
              : null;
      const responseDueAt =
        pendingRows
          .map((request) => request.dueAt)
          .filter((value): value is Date => value !== null)
          .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;

      if (newEvidenceItems.length > 0) {
        await transaction.taskComplaint.update({
          where: { id: complaintId },
          data: {
            evidenceReviewStatus: pendingRows.length ? 'needs_more_evidence' : 'pending',
            awaitingResponseFrom,
            responseDueAt,
          },
        });
      }

      if (complaint.assignedAdminId && newEvidenceItems.length > 0) {
        await this.notifications.create(
          complaint.assignedAdminId,
          {
            category: 'tasks',
            type: 'dispute_evidence_received',
            title: 'Dispute evidence received',
            body: `${participantRole === 'customer' ? 'Customer' : 'Tasker'} submitted additional evidence.`,
            entityType: 'dispute',
            entityId: complaintId,
            metadata: { bookingId, evidenceCount: newEvidenceItems.length },
          },
          transaction,
        );
      }
      if (newEvidenceItems.length > 0) {
        await this.enqueueBookingUpdate(
          bookingId,
          booking.status,
          'dispute_evidence_submitted',
          transaction,
          {
            disputeId: complaintId,
            submittedByRole: participantRole,
            submittedCount: newEvidenceItems.length,
          },
        );
      }
      return { participantRole, pendingRequests: pendingRows.length, submittedCount: newEvidenceItems.length };
    });

    return {
      disputeId: complaintId,
      bookingId: String(bookingId),
      submittedByRole: result.participantRole,
      submittedCount: result.submittedCount,
      duplicateEvidenceIgnored: evidenceItems.length - result.submittedCount,
      pendingEvidenceRequests: result.pendingRequests,
      dispute: await this.getUserDispute(user, complaintId, locale),
    };
  }


  async participantDisputeAction(
    user: User,
    disputeId: string,
    dto: ParticipantDisputeActionDto,
    locale: string,
  ) {
    if (dto.action === 'comment') {
      const message = dto.message?.trim();
      if (!message) throw new BadRequestException('message is required for a dispute comment');
      await this.prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw`SELECT "id" FROM "TaskComplaints" WHERE "id" = ${disputeId} FOR UPDATE`;
        const complaint = await transaction.taskComplaint.findUnique({
          where: { id: disputeId },
          include: { booking: true },
        });
        if (!complaint || !this.isParticipantInActiveRole(user, complaint.booking)) {
          throw new NotFoundException('Dispute not found');
        }
        const comment = await transaction.disputeComment.create({
          data: {
            complaintId: disputeId,
            authorId: user.id,
            authorRole: user.role,
            body: message,
          },
        });
        await transaction.disputeParticipantAction.create({
          data: { complaintId: disputeId, userId: user.id, userRole: user.role, action: 'comment', message },
        });
        const otherId = user.role === UserRole.Customer
          ? complaint.booking.taskerId
          : complaint.booking.customerId;
        await this.disputes.notifyUser(transaction, disputeId, otherId, {
          eventType: 'dispute_comment_added',
          title: 'New dispute comment',
          body: 'The other booking participant added a comment to the dispute.',
          eventKey: `comment:${comment.id}`,
        });
        if (complaint.assignedAdminId) {
          await this.disputes.notifyUser(transaction, disputeId, complaint.assignedAdminId, {
            eventType: 'dispute_comment_added',
            title: 'New participant dispute comment',
            body: 'A booking participant added a comment to an assigned dispute.',
            eventKey: `admin-comment:${comment.id}`,
          });
        }
      });
      return this.getUserDispute(user, disputeId, locale);
    }

    if (dto.action === 'withdraw') {
      const result = await this.prisma.$transaction(async (transaction) => {
        const complaintRef = await transaction.taskComplaint.findUnique({
          where: { id: disputeId },
          select: { bookingId: true },
        });
        if (!complaintRef) throw new NotFoundException('Dispute not found');
        await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${complaintRef.bookingId} FOR UPDATE`;
        await transaction.$queryRaw`SELECT "id" FROM "TaskComplaints" WHERE "id" = ${disputeId} FOR UPDATE`;
        const complaint = await transaction.taskComplaint.findUnique({
          where: { id: disputeId },
          include: { booking: true },
        });
        if (!complaint || !this.isParticipantInActiveRole(user, complaint.booking)) {
          throw new NotFoundException('Dispute not found');
        }
        if (complaint.filedById !== user.id) {
          throw new ForbiddenException('Only the participant who opened the dispute can withdraw it');
        }
        if (!this.disputes.isActive(complaint.status)) {
          throw new ConflictException('Only an active dispute can be withdrawn');
        }
        const financialResolutionInProgress = await transaction.disputeResolution.findFirst({
          where: {
            complaintId: disputeId,
            status: { in: ['processing', 'processing_manual_transfer'] },
          },
          select: { id: true },
        });
        if (financialResolutionInProgress) {
          throw new ConflictException(
            'This dispute cannot be withdrawn while an approved financial resolution is processing',
          );
        }
        const now = new Date();
        await transaction.taskComplaint.update({
          where: { id: disputeId },
          data: {
            status: 'withdrawn',
            activeBookingKey: null,
            withdrawnAt: now,
            withdrawnById: user.id,
            resolvedAt: now,
            resolutionType: 'withdrawn_by_participant',
            resolutionSummary: dto.message?.trim() || 'Withdrawn by the filing participant.',
            awaitingResponseFrom: null,
            responseDueAt: null,
          },
        });
        await transaction.disputeEvidenceRequest.updateMany({
          where: { complaintId: disputeId, status: { in: ['pending', 'overdue'] } },
          data: { status: 'cancelled' },
        });
        await transaction.disputeResolution.updateMany({
          where: { complaintId: disputeId, status: 'proposed' },
          data: { status: 'cancelled' },
        });
        await transaction.disputeParticipantAction.create({
          data: {
            complaintId: disputeId,
            userId: user.id,
            userRole: user.role,
            action: 'withdraw',
            message: dto.message?.trim() || null,
          },
        });
        await this.disputes.notifyParticipants(transaction, disputeId, complaint.booking, {
          eventType: 'dispute_withdrawn',
          title: 'Booking dispute withdrawn',
          body: 'The filing participant withdrew the booking dispute.',
          eventKey: `withdraw:${now.toISOString()}`,
        });
        await this.audit.record(
          {
            actorId: user.id,
            action: 'dispute_withdrawn',
            entityType: 'dispute',
            entityId: disputeId,
            reason: dto.message?.trim(),
          },
          transaction,
        );
        return complaint.bookingId;
      });
      await this.payments.releaseDisputeHold(result);
      return this.getUserDispute(user, disputeId, locale);
    }

    if (dto.action === 'appeal') {
      try {
        await this.prisma.$transaction(async (transaction) => {
          const complaintRef = await transaction.taskComplaint.findUnique({
            where: { id: disputeId },
            select: { bookingId: true },
          });
          if (!complaintRef) throw new NotFoundException('Dispute not found');
          await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${complaintRef.bookingId} FOR UPDATE`;
          await transaction.$queryRaw`SELECT "id" FROM "TaskComplaints" WHERE "id" = ${disputeId} FOR UPDATE`;
          const complaint = await transaction.taskComplaint.findUnique({
            where: { id: disputeId },
            include: { booking: true },
          });
          if (!complaint || !this.isParticipantInActiveRole(user, complaint.booking)) {
            throw new NotFoundException('Dispute not found');
          }
          if (!['resolved', 'dismissed'].includes(complaint.status)) {
            throw new ConflictException('Only a resolved or dismissed dispute can be appealed');
          }
          const alreadyAppealed = await transaction.disputeParticipantAction.findFirst({
            where: { complaintId: disputeId, userId: user.id, action: 'appeal' },
            select: { id: true },
          });
          if (alreadyAppealed) throw new ConflictException('You have already appealed this dispute');
          const policy = await this.disputes.policy(transaction);
          const closedAt = complaint.withdrawnAt ?? complaint.resolvedAt ?? complaint.updatedAt;
          const appealDeadline = this.disputes.appealDeadline(closedAt, policy);
          if (appealDeadline.getTime() < Date.now()) {
            throw new ConflictException({
              code: 'DISPUTE_APPEAL_WINDOW_CLOSED',
              message: 'The configured dispute appeal window has closed.',
              appealDeadlineAt: appealDeadline.toISOString(),
            });
          }
          const otherActive = await transaction.taskComplaint.findFirst({
            where: {
              bookingId: complaint.bookingId,
              id: { not: disputeId },
              status: { in: ['open', 'under_investigation', 'escalated'] },
            },
            select: { id: true },
          });
          if (otherActive) {
            throw new ConflictException({
              code: 'ACTIVE_DISPUTE_EXISTS',
              message: 'Another active dispute already exists for this booking.',
              disputeId: otherActive.id,
            });
          }
          const now = new Date();
          await transaction.taskComplaint.update({
            where: { id: disputeId },
            data: {
              status: 'under_investigation',
              activeBookingKey: `booking:${complaint.bookingId}`,
              appealCount: { increment: 1 },
              assignedAdminId: complaint.assignedAdminId ?? (await this.disputes.selectAssignee(transaction)),
              slaDueAt: this.disputes.slaDeadline(now, policy),
              slaBreachedAt: null,
              resolvedAt: null,
              resolvedById: null,
              withdrawnAt: null,
              withdrawnById: null,
              resolutionType: null,
              resolutionSummary: null,
              resolutionAmount: null,
              resolutionCurrency: null,
            },
          });
          if (
            ![
              PAYMENT_STATUS.Paid,
              PAYMENT_STATUS.CashConfirmed,
              PAYMENT_STATUS.PartiallyRefunded,
              PAYMENT_STATUS.Refunded,
              PAYMENT_STATUS.Failed,
            ].includes(complaint.booking.paymentStatus as never)
          ) {
            await transaction.booking.update({
              where: { id: complaint.bookingId },
              data: { paymentStatus: PAYMENT_STATUS.OnHoldDispute },
            });
          }
          await this.payments.blockTaskerFinanceForDispute(
            complaint.bookingId,
            `Dispute ${disputeId} was appealed`,
            transaction,
          );
          await transaction.disputeParticipantAction.create({
            data: {
              complaintId: disputeId,
              userId: user.id,
              userRole: user.role,
              action: 'appeal',
              message: dto.message?.trim() || null,
            },
          });
          await this.disputes.notifyParticipants(transaction, disputeId, complaint.booking, {
            eventType: 'dispute_appealed',
            title: 'Booking dispute appealed',
            body: 'A participant appealed the closed dispute and the case is under investigation again.',
            eventKey: `appeal:${user.id}`,
          });
          await this.audit.record(
            {
              actorId: user.id,
              action: 'dispute_appealed',
              entityType: 'dispute',
              entityId: disputeId,
              reason: dto.message?.trim(),
            },
            transaction,
          );
        });
      } catch (error) {
        if (hasPrismaErrorCode(error, 'P2002')) {
          throw new ConflictException({
            code: 'ACTIVE_DISPUTE_EXISTS',
            message: 'An active dispute already exists for this booking.',
          });
        }
        throw error;
      }
      return this.getUserDispute(user, disputeId, locale);
    }

    if (dto.action === 'accept_proposal' || dto.action === 'reject_proposal') {
      if (!dto.resolutionId) throw new BadRequestException('resolutionId is required');
      await this.prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw`SELECT "id" FROM "TaskComplaints" WHERE "id" = ${disputeId} FOR UPDATE`;
        const complaint = await transaction.taskComplaint.findUnique({
          where: { id: disputeId },
          include: { booking: true },
        });
        if (!complaint || !this.isParticipantInActiveRole(user, complaint.booking)) {
          throw new NotFoundException('Dispute not found');
        }
        if (!this.disputes.isActive(complaint.status)) {
          throw new ConflictException('Settlement responses require an active dispute');
        }
        const resolution = await transaction.disputeResolution.findFirst({
          where: { id: dto.resolutionId, complaintId: disputeId, status: 'proposed' },
        });
        if (!resolution) throw new NotFoundException('Active settlement proposal not found');
        if (resolution.proposalResponseDueAt && resolution.proposalResponseDueAt < new Date()) {
          throw new ConflictException('The settlement response deadline has passed');
        }
        const prior = await transaction.disputeParticipantAction.findFirst({
          where: {
            complaintId: disputeId,
            resolutionId: resolution.id,
            userId: user.id,
            action: { in: ['accept_proposal', 'reject_proposal'] },
          },
        });
        if (prior) throw new ConflictException('You already responded to this settlement proposal');
        await transaction.disputeParticipantAction.create({
          data: {
            complaintId: disputeId,
            resolutionId: resolution.id,
            userId: user.id,
            userRole: user.role,
            action: dto.action,
            message: dto.message?.trim() || null,
          },
        });
        if (dto.action === 'reject_proposal') {
          await transaction.disputeResolution.update({
            where: { id: resolution.id },
            data: { status: 'rejected' },
          });
        } else {
          const acceptedByOthers = await transaction.disputeParticipantAction.count({
            where: {
              complaintId: disputeId,
              resolutionId: resolution.id,
              action: 'accept_proposal',
              userId: { not: user.id },
            },
          });
          if (acceptedByOthers >= 1) {
            await transaction.disputeResolution.update({
              where: { id: resolution.id },
              data: { status: 'accepted' },
            });
          }
        }
        await this.disputes.notifyParticipants(transaction, disputeId, complaint.booking, {
          eventType: 'dispute_settlement_response',
          title: 'Settlement response recorded',
          body:
            dto.action === 'accept_proposal'
              ? 'A participant accepted the proposed dispute settlement.'
              : 'A participant rejected the proposed dispute settlement.',
          eventKey: `${resolution.id}:${user.id}:${dto.action}`,
          metadata: { resolutionId: resolution.id, action: dto.action },
        });
        if (complaint.assignedAdminId) {
          await this.disputes.notifyUser(transaction, disputeId, complaint.assignedAdminId, {
            eventType: 'dispute_settlement_response',
            title: 'Participant settlement response',
            body: `A participant ${dto.action === 'accept_proposal' ? 'accepted' : 'rejected'} the proposed settlement.`,
            eventKey: `admin:${resolution.id}:${user.id}:${dto.action}`,
          });
        }
      });
      return this.getUserDispute(user, disputeId, locale);
    }

    throw new BadRequestException('Unsupported participant dispute action');
  }

  async submitDisputeSatisfaction(
    user: User,
    disputeId: string,
    dto: SubmitDisputeSatisfactionDto,
  ) {
    const complaint = await this.prisma.taskComplaint.findFirst({
      where: {
        id: disputeId,
        booking: this.participantBookingScope(user),
      },
      select: { id: true, status: true },
    });
    if (!complaint) throw new NotFoundException('Dispute not found');
    if (!this.disputes.isClosed(complaint.status)) {
      throw new ConflictException('Satisfaction can be submitted only after the dispute is closed');
    }
    const survey = await this.prisma.disputeSatisfactionSurvey.upsert({
      where: { complaintId_userId: { complaintId: disputeId, userId: user.id } },
      create: {
        complaintId: disputeId,
        userId: user.id,
        userRole: user.role,
        rating: dto.rating,
        comment: dto.comment?.trim() || null,
      },
      update: { userRole: user.role, rating: dto.rating, comment: dto.comment?.trim() || null },
    });
    return {
      disputeId,
      rating: survey.rating,
      comment: survey.comment,
      updatedAt: survey.updatedAt.toISOString(),
    };
  }

  private participantDisputeView(row: ParticipantDisputeRow, userId: number, serviceName: string) {
    const participantRole = row.booking.customerId === userId ? 'customer' : 'tasker';
    const myEvidence = row.evidences.filter((evidence) => evidence.uploadedById === userId);
    const visibleRequests = row.evidenceRequests.filter(
      (request) => request.requestedFrom === participantRole || request.requestedFrom === 'both',
    );
    const appliedResolution = row.resolutions.find((resolution) => resolution.status === 'applied') ?? null;
    const proposal =
      row.resolutions.find((resolution) => ['proposed', 'accepted'].includes(resolution.status)) ?? null;
    const mySurvey = row.satisfactionSurveys.find((survey) => survey.userId === userId) ?? null;
    const myProposalResponse = proposal
      ? row.participantActions.find(
          (action) =>
            action.userId === userId &&
            action.resolutionId === proposal.id &&
            ['accept_proposal', 'reject_proposal'].includes(action.action),
        ) ?? null
      : null;
    const isClosed = this.disputes.isClosed(row.status);
    const hasAppealed = row.participantActions.some(
      (action) => action.userId === userId && action.action === 'appeal',
    );
    const isAppealable = ['resolved', 'dismissed'].includes(row.status) && !hasAppealed;
    return {
      id: row.id,
      booking: {
        id: String(row.booking.id),
        status: row.booking.status,
        paymentStatus: row.booking.paymentStatus,
        bookingDate: row.booking.bookingDate.toISOString().slice(0, 10),
        startTime: row.booking.startTime,
        endTime: row.booking.endTime,
        service: {
          id: String(row.booking.service.id),
          name: serviceName,
          slug: row.booking.service.slug,
          icon: row.booking.service.icon ?? '',
          imageUrl: row.booking.service.imageUrl ?? '',
        },
      },
      category: row.category,
      description: row.description,
      status: row.status,
      priority: row.priority,
      filedByCurrentUser: row.filedById === userId,
      filingDeadlineAt: row.filingDeadlineAt?.toISOString() ?? null,
      slaDueAt: row.slaDueAt?.toISOString() ?? null,
      slaBreachedAt: row.slaBreachedAt?.toISOString() ?? null,
      appealCount: row.appealCount,
      evidenceReview: {
        status: row.evidenceReviewStatus,
        awaitingResponseFrom: row.awaitingResponseFrom,
        responseDueAt: row.responseDueAt?.toISOString() ?? null,
      },
      evidenceRequests: visibleRequests.map((request) => ({
        id: request.id,
        message: request.message,
        requestedFrom: request.requestedFrom,
        status: request.status,
        dueAt: request.dueAt?.toISOString() ?? null,
        reminderSentAt: request.reminderSentAt?.toISOString() ?? null,
        overdueAt: request.overdueAt?.toISOString() ?? null,
        expiredAt: request.expiredAt?.toISOString() ?? null,
        fulfilledAt: request.fulfilledAt?.toISOString() ?? null,
        createdAt: request.createdAt.toISOString(),
      })),
      myEvidence: myEvidence.map((evidence) => ({
        id: evidence.id,
        name: evidence.name,
        publicId: evidence.publicId,
        secureUrl: evidence.secureUrl,
        resourceType: evidence.resourceType,
        bytes: evidence.bytes,
        mimeType: evidence.mimeType,
        source: evidence.source,
        reviewedAt: evidence.reviewedAt?.toISOString() ?? null,
        createdAt: evidence.createdAt.toISOString(),
      })),
      comments: row.comments.map((comment) => ({
        id: comment.id,
        body: comment.body,
        author: {
          id: String(comment.author.id),
          role: comment.author.role,
          name: [comment.author.firstName, comment.author.lastName].filter(Boolean).join(' '),
          isCurrentUser: comment.author.id === userId,
        },
        createdAt: comment.createdAt.toISOString(),
      })),
      settlementProposal: proposal
        ? {
            id: proposal.id,
            status: proposal.status,
            type: proposal.actionType,
            refundAmount: proposal.refundAmount === null ? null : money(Number(proposal.refundAmount)),
            currency: proposal.currency,
            warningTarget: proposal.warningTarget,
            summary: proposal.summary,
            proposedAt: proposal.proposedAt?.toISOString() ?? null,
            responseDueAt: proposal.proposalResponseDueAt?.toISOString() ?? null,
            myResponse: myProposalResponse?.action ?? null,
          }
        : null,
      finalResolution:
        isClosed && appliedResolution
          ? {
              type: appliedResolution.actionType,
              refundAmount:
                appliedResolution.refundAmount === null
                  ? null
                  : money(Number(appliedResolution.refundAmount)),
              currency: appliedResolution.currency,
              warningTarget: appliedResolution.warningTarget,
              summary: appliedResolution.summary,
              providerRefundStatus: appliedResolution.providerRefundStatus,
              appliedAt: appliedResolution.appliedAt?.toISOString() ?? null,
            }
          : null,
      satisfaction: isClosed && mySurvey
        ? {
            rating: mySurvey.rating,
            comment: mySurvey.comment,
            updatedAt: mySurvey.updatedAt.toISOString(),
          }
        : null,
      availableParticipantActions: [
        'comment',
        ...(this.disputes.isActive(row.status) && row.filedById === userId ? ['withdraw'] : []),
        ...(proposal?.status === 'proposed' && !myProposalResponse
          ? ['accept_proposal', 'reject_proposal']
          : []),
        ...(isAppealable ? ['appeal'] : []),
      ],
      canSubmitSatisfaction: isClosed,
      withdrawnAt: row.withdrawnAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
    };
  }

  private disputeRequestKey(supplied?: string): string | null {
    const normalized = supplied?.trim();
    if (!normalized) return null;
    if (normalized.length < 8 || normalized.length > 120) {
      throw new BadRequestException('Idempotency-Key must contain between 8 and 120 characters');
    }
    return `client:${normalized}`;
  }

  private openedDisputeView(
    complaint: {
      id: string;
      category: string;
      description: string;
      attachments: Prisma.JsonValue | null;
      status: string;
      priority: string;
      filingDeadlineAt: Date | null;
      slaDueAt: Date | null;
      assignedAdminId: number | null;
      createdAt: Date;
    },
    bookingId: number,
    idempotentReplay: boolean,
    cancelledBooking?: {
      status: string;
      cancelledByRole: string | null;
      cancellationReason: string | null;
    } | null,
  ) {
    return {
      id: complaint.id,
      bookingId: String(bookingId),
      category: complaint.category,
      description: complaint.description,
      attachments: Array.isArray(complaint.attachments) ? complaint.attachments : [],
      status: complaint.status,
      priority: complaint.priority,
      filingDeadlineAt: complaint.filingDeadlineAt?.toISOString() ?? null,
      slaDueAt: complaint.slaDueAt?.toISOString() ?? null,
      assignedAdminId: complaint.assignedAdminId,
      idempotentReplay,
      createdAt: complaint.createdAt.toISOString(),
      ...(cancelledBooking
        ? {
            booking: {
              status: cancelledBooking.status,
              cancelledByRole: cancelledBooking.cancelledByRole,
              cancellationReason: cancelledBooking.cancellationReason,
            },
          }
        : {}),
    };
  }

  private enqueueBookingUpdate(
    bookingId: number,
    status: string,
    reason: string,
    transaction?: Prisma.TransactionClient,
    extra: Record<string, Prisma.InputJsonValue> = {},
  ) {
    return this.realtime.enqueueBooking(
      bookingId,
      'booking:updated',
      { bookingId: String(bookingId), status, reason, ...extra },
      transaction,
    );
  }

  private async loadQuoteContext(
    taskerId: number,
    serviceSlug: string,
    serviceOptionId: number | undefined,
    date: string,
    time: string,
    transaction?: Prisma.TransactionClient,
    customTime?: { requestId: string; customerId: number },
    allowCustomTime = true,
    durationMinutes?: number,
  ) {
    const db = (transaction ?? this.prisma) as Prisma.TransactionClient;
    const tasker = await db.user.findFirst({
      where: {
        id: taskerId,
        roles: { has: UserRole.Tasker },
        onboardingStatus: 'approved',
        accountStatus: 'active',
        deletedAt: null,
        taskerProfile: { is: { status: 'active' } },
      },
      select: { id: true, firstName: true, lastName: true, profilePicture: true, rating: true },
    });
    if (!tasker) throw new NotFoundException('Tasker not found');
    if (await this.depositOutstanding(db, taskerId)) {
      throw new ConflictException({
        code: 'TASKER_DEPOSIT_OUTSTANDING',
        message: 'This Tasker is not taking bookings yet',
      });
    }
    const service = await db.service.findFirst({ where: { slug: serviceSlug, isActive: true } });
    if (!service) throw new BadRequestException(`Unknown service: ${serviceSlug}`);
    const option = serviceOptionId
      ? await db.serviceOption.findFirst({
          where: { id: serviceOptionId, serviceId: service.id, isActive: true },
        })
      : null;
    if (serviceOptionId && !option)
      throw new BadRequestException('Selected service option is unavailable');
    const taskerService = await db.userService.findUnique({
      where: { userId_serviceId: { userId: taskerId, serviceId: service.id } },
    });
    if (!taskerService) throw new BadRequestException('Tasker does not offer this service');
    const requestedMinutes = parseTimeToMinutes(time);
    if (requestedMinutes === null) throw new ConflictException('Requested date/time is unavailable');

    // slot.id === null = custom time: book() carries it on a dedicated, never-offered
    // isCustom slot, and the Tasker accepts/rejects it like any pending booking.
    const wantedMinutes = durationMinutes ?? this.minimumBillableMinutes;
    const customSlot = () => ({
      id: null,
      startTime: formatMinutesAs24Hour(requestedMinutes),
      endTime: formatMinutesAs24Hour(Math.min(requestedMinutes + wantedMinutes, 23 * 60 + 59)),
    });
    let slot: { id: number | null; startTime: string; endTime: string; cover?: AvailabilityRow[] };
    if (customTime) {
      // Legacy two-phase flow: an accepted custom-time request for this exact booking.
      await this.customTimeRequests.assertUsableForBooking(
        { ...customTime, taskerId, serviceSlug, date, time },
        transaction,
      );
      slot = customSlot();
    } else {
      const availability = await db.userAvailability.findMany({
        where: { userId: taskerId, date: dateOnlyToDate(date), isBooked: false, isCustom: false },
      });
      if (durationMinutes) {
        // A start time anywhere inside the Tasker's open hours, for the
        // customer's estimated duration. Only that part of the window is
        // booked; the rest stays open for other customers.
        const end = requestedMinutes + durationMinutes;
        const cover = end <= 24 * 60 ? coveringAvailability(availability, requestedMinutes, end) : null;
        if (cover?.[0]) {
          slot = {
            id: cover[0].id,
            startTime: formatMinutesAs24Hour(requestedMinutes),
            endTime: formatMinutesAs24Hour(Math.min(end, 23 * 60 + 59)),
            cover,
          };
        } else if (allowCustomTime) slot = customSlot();
        else throw new ConflictException('Requested date/time is unavailable');
      } else {
        const match = availability.find(
          (item) => parseTimeToMinutes(item.startTime) === requestedMinutes,
        );
        if (match) slot = match;
        else if (allowCustomTime) slot = customSlot();
        else throw new ConflictException('Requested date/time is unavailable');
      }
    }
    if (this.isPastSlotStart(date, slot.startTime))
      throw new ConflictException('Requested date/time is unavailable');
    await this.assertTaskerTimeFree(db, taskerId, date, slot);
    return { tasker, service, option, taskerService, slot, isCustomTime: slot.id === null };
  }

  /**
   * Moves a booking to `date`/`time` for the SAME length it was booked for:
   * only that range is carved out of the Tasker's open hours (like book()),
   * never the whole availability window, which would silently multiply the
   * price (a 2 h job rescheduled into a 9:00-17:00 window became 8 h).
   * The old slot is released first so a same-day move can reuse its time.
   */
  private async claimRescheduleRange(
    transaction: Prisma.TransactionClient,
    booking: { id: number; taskerId: number; availabilityId: number; startTime: string; endTime: string; estimatedDurationMinutes: number },
    date: string,
    time: string,
    label: 'Requested' | 'Proposed',
  ): Promise<{ id: number; startTime: string; endTime: string; durationMinutes: number }> {
    const unavailable = () => new ConflictException(`${label} date/time is no longer available`);
    const start = parseTimeToMinutes(time);
    if (start === null) throw unavailable();
    const booked =
      (parseTimeToMinutes(booking.endTime) ?? 0) - (parseTimeToMinutes(booking.startTime) ?? 0);
    const durationMinutes = Math.max(this.minimumBillableMinutes, booking.estimatedDurationMinutes || booked || 0);
    const end = start + durationMinutes;
    const range = { startTime: formatMinutesAs24Hour(start), endTime: formatMinutesAs24Hour(Math.min(end, 23 * 60 + 59)) };
    if (end > 24 * 60 || this.isPastSlotStart(date, range.startTime)) throw unavailable();

    const clash = await transaction.booking.findMany({
      where: { taskerId: booking.taskerId, bookingDate: dateOnlyToDate(date), status: { in: ACTIVE }, id: { not: booking.id } },
      select: { startTime: true, endTime: true },
    });
    if (clash.some((other) => rangesOverlap(other, range))) throw unavailable();

    await transaction.userAvailability.updateMany({ where: { id: booking.availabilityId }, data: { isBooked: false } });
    const availability = await transaction.userAvailability.findMany({
      where: { userId: booking.taskerId, date: dateOnlyToDate(date), isBooked: false, isCustom: false },
    });
    const cover = coveringAvailability(availability, start, end);
    if (!cover?.[0]) throw unavailable();
    const id = await this.claimAvailabilityRange(transaction, booking.taskerId, date, { ...range, cover });
    return { id, ...range, durationMinutes };
  }

  /**
   * Listed slots and custom-time bookings can overlap in wall-clock time, so an
   * open slot alone does not prove the Tasker is free at that time.
   */
  private async assertTaskerTimeFree(
    db: Prisma.TransactionClient,
    taskerId: number,
    date: string,
    range: { startTime: string; endTime: string },
  ): Promise<void> {
    const active = await db.booking.findMany({
      where: { taskerId, bookingDate: dateOnlyToDate(date), status: { in: ACTIVE } },
      select: { startTime: true, endTime: true },
    });
    if (active.some((booking) => rangesOverlap(booking, range))) {
      throw new ConflictException('Requested date/time is unavailable');
    }
  }

  /** Same-day bookings are allowed, but a slot whose start time already elapsed today cannot be booked. */
  private isPastSlotStart(date: string, startTime: string, now = new Date()): boolean {
    // Slot times are Moroccan local time.
    const local = zonedNow(now);
    if (date > local.date) return false;
    if (date < local.date) return true;
    const slotMinutes = parseTimeToMinutes(startTime);
    return slotMinutes === null || slotMinutes <= local.minutes;
  }

  /** True while the platform requires a security deposit this Tasker has not settled yet. */
  private async depositOutstanding(db: Prisma.TransactionClient, taskerId: number): Promise<boolean> {
    const policy = await this.platformSettings.taskerFinancePolicy(db);
    if (!policy.signupDepositEnabled || policy.signupDepositAmount <= 0) return false;
    const deposit = await db.taskerDeposit.findUnique({ where: { taskerId }, select: { status: true } });
    return deposit !== null && !['paid', 'waived'].includes(deposit.status);
  }

  /**
   * Books [slot.startTime, slot.endTime] out of the open window rows that cover
   * it: the first row becomes the booked range, any time left before or after
   * is re-opened as its own row, and fully swallowed rows are removed (or hidden
   * when an old booking still references them).
   */
  private async claimAvailabilityRange(
    transaction: Prisma.TransactionClient,
    taskerId: number,
    date: string,
    slot: { startTime: string; endTime: string; cover: AvailabilityRow[] },
  ): Promise<number> {
    const start = parseTimeToMinutes(slot.startTime) ?? 0;
    const end = parseTimeToMinutes(slot.endTime) ?? start;
    for (const row of slot.cover) {
      if (!(await this.repository.claimSlot(row.id, transaction))) {
        throw new ConflictException('Requested slot has already been booked');
      }
    }
    const first = slot.cover[0];
    const last = slot.cover[slot.cover.length - 1];
    if (!first || !last) throw new ConflictException('Requested date/time is unavailable');
    const firstStart = parseTimeToMinutes(first.startTime) ?? start;
    const lastEnd = parseTimeToMinutes(last.endTime) ?? end;
    const reopen: Array<{ startTime: string; endTime: string }> = [];
    if (firstStart < start) reopen.push({ startTime: formatMinutesAs24Hour(firstStart), endTime: slot.startTime });
    if (lastEnd > end) reopen.push({ startTime: slot.endTime, endTime: formatMinutesAs24Hour(lastEnd) });
    for (const range of reopen) {
      await transaction.userAvailability.create({
        data: { userId: taskerId, date: dateOnlyToDate(date), ...range, isBooked: false, isCustom: false },
      });
    }
    await transaction.userAvailability.update({
      where: { id: first.id },
      data: { startTime: slot.startTime, endTime: slot.endTime },
    });
    for (const row of slot.cover.slice(1)) {
      const referenced = await transaction.booking.count({ where: { availabilityId: row.id } });
      if (referenced === 0) await transaction.userAvailability.delete({ where: { id: row.id } });
      else await transaction.userAvailability.update({ where: { id: row.id }, data: { isCustom: true } });
    }
    return first.id;
  }

  private async quoteView(
    hourlyRate: number,
    startTime: string,
    endTime: string,
    tipAmount: number,
    donationAmount: number,
    service: { id: number; name: string | null; slug: string | null },
    option: { id: number; name: string; slug: string } | null,
    tasker: {
      id: number;
      firstName: string | null;
      lastName: string | null;
      profilePicture: string | null;
      rating: Prisma.Decimal;
    },
    bookingDate: Date,
    currency: string,
    locale: string,
  ) {
    const start = parseTimeToMinutes(startTime) ?? 0;
    const end = parseTimeToMinutes(endTime) ?? start;
    const slotMinutes = Math.max(1, end - start);
    await this.platformSettings.assertBookingRules({ bookingDate, startTime, slotMinutes });
    const billableMinutes = Math.max(this.minimumBillableMinutes, slotMinutes);
    const rawServiceAmount = money(hourlyRate * (billableMinutes / 60));
    const pricing = await this.platformSettings.calculatePricingCharges({
      serviceAmount: rawServiceAmount,
      taskerId: tasker.id,
      serviceId: service.id,
      bookingDate,
      bookingCreatedAt: new Date(),
    });
    const serviceAmount = pricing.serviceAmount;
    const tip = money(tipAmount);
    const donation = money(donationAmount);
    const estimatedTotal = money(
      serviceAmount +
        pricing.platformFeeAmount +
        pricing.serviceSurchargeAmount +
        tip +
        donation +
        (pricing.taxInclusive ? 0 : pricing.taxAmount),
    );
    return {
      currency,
      tasker: {
        id: String(tasker.id),
        name: `${tasker.firstName ?? ''} ${tasker.lastName ?? ''}`.trim(),
        profilePicture: tasker.profilePicture ?? '',
        rating: Number(tasker.rating),
      },
      service: {
        id: String(service.id),
        name: await this.responseLocalization.resolveServiceName(service.id, locale),
        slug: service.slug,
      },
      serviceOption: option
        ? { id: String(option.id), name: option.name, slug: option.slug }
        : null,
      hourlyRate,
      selectedSlotMinutes: slotMinutes,
      minimumBillableMinutes: this.minimumBillableMinutes,
      estimatedBillableMinutes: billableMinutes,
      amounts: {
        service: serviceAmount,
        platformFee: pricing.platformFeeAmount,
        serviceSurcharge: pricing.serviceSurchargeAmount,
        tax: pricing.taxAmount,
        tip,
        donation,
        estimatedTotal,
      },
      pricingPolicy: {
        taskerTierCode: pricing.taskerTierCode,
        eliteCommissionPerkApplied: pricing.eliteCommissionPerkApplied,
        rawServiceAmount: pricing.rawServiceAmount,
        minimumTaskPrice: pricing.minimumTaskPrice,
        minimumTaskPriceApplied: pricing.minimumTaskPriceApplied,
        commissionRatePercent: pricing.commissionRatePercent,
        paidPlanId: pricing.paidPlanId,
        paidPlanFeeApplied: pricing.paidPlanFeeApplied,
        taxRatePercent: pricing.taxRatePercent,
        taxInclusive: pricing.taxInclusive,
      },
      chargeTiming: 'after_customer_approval_or_undisputed_auto_completion',
    };
  }

  private async findParticipantBooking(user: Pick<User, 'id' | 'role'>, bookingId: number) {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, ...this.participantBookingScope(user) },
      include: BOOKING_INCLUDE,
    });
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }

  private participantBookingScope(user: Pick<User, 'id' | 'role'>): Prisma.BookingWhereInput {
    if (user.role === UserRole.Customer) return { customerId: user.id };
    if (user.role === UserRole.Tasker) return { taskerId: user.id };
    return { id: -1 };
  }

  private isParticipantInActiveRole(
    user: Pick<User, 'id' | 'role'>,
    booking: { customerId: number; taskerId: number },
  ): boolean {
    return (
      (user.role === UserRole.Customer && booking.customerId === user.id) ||
      (user.role === UserRole.Tasker && booking.taskerId === user.id)
    );
  }

  private unifiedBookingsOrderBy(
    bucket: 'booked' | 'ongoing' | 'history',
    sort: ListUnifiedBookingsQueryDto['sort'],
  ): Prisma.BookingOrderByWithRelationInput[] {
    if (sort === 'scheduled_date_asc') return [{ bookingDate: 'asc' }, { startTime: 'asc' }];
    if (sort === 'scheduled_date_desc') return [{ bookingDate: 'desc' }, { startTime: 'desc' }];
    if (sort === 'completed_date_asc')
      return [{ taskCompletedAt: { sort: 'asc', nulls: 'last' } }];
    if (sort === 'completed_date_desc')
      return [{ taskCompletedAt: { sort: 'desc', nulls: 'last' } }];
    return bucket === 'history'
      ? [{ bookingDate: 'desc' }, { startTime: 'desc' }]
      : [{ bookingDate: 'asc' }, { startTime: 'asc' }];
  }

  private serialize(booking: UnifiedBookingWithRelations, viewerId: number, serviceName: string) {
    const viewerRole = booking.customerId === viewerId ? 'customer' : 'tasker';
    const estimate = booking.paymentEstimate as unknown as PaymentEstimate | null;

    const counterparty =
      viewerRole === 'customer'
        ? {
            id: String(booking.tasker.id),
            name: `${booking.tasker.firstName ?? ''} ${booking.tasker.lastName ?? ''}`.trim(),
            profilePicture: booking.tasker.profilePicture ?? '',
            phone: `${booking.tasker.phoneCountryCode ?? ''}${booking.tasker.phoneNumber ?? ''}`,
            rating: Number(booking.tasker.rating),
            reviewsCount: booking.tasker.reviewsCount,
            completedTasks: booking.tasker.completedTasks,
            isElite: booking.tasker.isElite,
          }
        : {
            id: String(booking.customer.id),
            name: `${booking.customer.firstName ?? ''} ${booking.customer.lastName ?? ''}`.trim(),
            profilePicture: booking.customer.profilePicture ?? '',
            phone: `${booking.customer.phoneCountryCode ?? ''}${booking.customer.phoneNumber ?? ''}`,
            rating: Number(booking.customer.rating),
          };

    return {
      id: String(booking.id),
      status: booking.status,
      viewerRole,
      isCustomTime: booking.isCustomTime,
      service: {
        id: String(booking.service.id),
        name: serviceName,
        slug: booking.service.slug,
        icon: booking.service.icon ?? '',
        imageUrl: booking.service.imageUrl ?? '',
      },
      serviceOption: booking.serviceOption
        ? {
            id: String(booking.serviceOption.id),
            name: booking.serviceOption.name,
            slug: booking.serviceOption.slug,
          }
        : null,
      counterparty,
      hourlyRate: { amount: Number(booking.hourlyRate), currency: booking.paymentCurrency },
      date: dateOnlyFromDate(booking.bookingDate),
      startTime: booking.startTime,
      endTime: booking.endTime,
      completedAt: booking.taskCompletedAt?.toISOString() ?? null,
      location: formatLocation({
        label: booking.locationLabel,
        lat: Number(booking.locationLat),
        lng: Number(booking.locationLng),
        city: booking.locationCity,
        area: booking.locationArea,
      }),
      bookingDetails: {
        venueAddress: booking.venueAddress,
        apartmentSuite: booking.apartmentSuite,
        description: booking.description,
        attachments: Array.isArray(booking.attachments) ? booking.attachments : [],
      },
      workVerification: {
        required: booking.workVerificationRequired,
        frontDoorVerifiedAt: booking.frontDoorVerifiedAt?.toISOString() ?? null,
        startWorkVerifiedAt: booking.startWorkVerifiedAt?.toISOString() ?? null,
        completionProofAt: booking.completionProofAt?.toISOString() ?? null,
        completionVerifiedAt: booking.completionVerifiedAt?.toISOString() ?? null,
        completionVerifiedByRole: booking.completionVerifiedByRole,
        stateEndpoint: `/api/bookings/${booking.id}/work-verification`,
      },
      timing: {
        estimatedDurationMinutes: booking.estimatedDurationMinutes,
        extensionMinutes: booking.extensionMinutes,
        authorizedDurationMinutes: booking.estimatedDurationMinutes + booking.extensionMinutes,
        timerStatus: booking.workSession?.status ?? 'not_started',
        completionSubmittedAt: booking.completionSubmittedAt?.toISOString() ?? null,
        completionApprovalDueAt: booking.completionApprovalDueAt?.toISOString() ?? null,
        completionApprovedAt: booking.completionApprovedAt?.toISOString() ?? null,
        completionApprovedByRole: booking.completionApprovedByRole,
        completionAutoApprovedAt: booking.completionAutoApprovedAt?.toISOString() ?? null,
      },
      payment: {
        source: booking.paymentSource,
        status: booking.paymentStatus,
        currency: booking.paymentCurrency,
        serviceAmount: booking.serviceAmount === null ? null : Number(booking.serviceAmount),
        platformFeeAmount: Number(booking.platformFeeAmount),
        commissionRatePercent: Number(booking.commissionRatePercent),
        taxAmount: Number(booking.taxAmount),
        taxRatePercent: Number(booking.taxRatePercent),
        taxInclusive: booking.taxInclusive,
        serviceSurchargeAmount: Number(booking.serviceSurchargeAmount),
        tipAmount: Number(booking.tipAmount),
        donationAmount: Number(booking.donationAmount),
        donationDropoffRequested: booking.donationDropoffRequested,
        referralDiscountAmount: Number(booking.referralDiscountAmount),
        referralDiscountPercent: Number(booking.referralDiscountPercent),
        totalChargedAmount:
          booking.totalChargedAmount === null ? null : Number(booking.totalChargedAmount),
        // Quote-formula breakdown; estimate.total is what card/wallet pays at acceptance.
        estimate,
        // What POST /bookings/:id/complete-payment charges right now (null when nothing is due now).
        amountDue:
          estimate && booking.status === 'awaiting_payment' && booking.capturedAt === null &&
          booking.paymentSource !== PAYMENT_SOURCE.Cash
            ? estimate.total
            : null,
        // Overtime approval figures (current / proposed / additional), only while in review.
        durationReview:
          booking.paymentStatus === PAYMENT_STATUS.ReviewRequiredDurationExceeded
            ? (booking.durationReview as unknown as DurationReviewQuote | null)
            : null,
      },
      counts: {
        messages: booking._count.messages,
        complaints: booking._count.complaints,
        reviews: booking._count.reviews,
      },
      // Every step's timestamp, for the customer/Tasker booking timeline
      // (same shape as the admin booking detail's lifecycle).
      lifecycle: {
        requestedAt: booking.createdAt.toISOString(),
        confirmedAt: booking.confirmedAt?.toISOString() ?? null,
        paidAt: booking.capturedAt?.toISOString() ?? null,
        enRouteAt: booking.enRouteAt?.toISOString() ?? null,
        arrivedAt: booking.arrivedAt?.toISOString() ?? null,
        taskStartedAt: booking.taskStartedAt?.toISOString() ?? null,
        completionSubmittedAt: booking.completionSubmittedAt?.toISOString() ?? null,
        completionApprovedAt: booking.completionApprovedAt?.toISOString() ?? null,
        completionApprovedByRole: booking.completionApprovedByRole,
        completionAutoApprovedAt: booking.completionAutoApprovedAt?.toISOString() ?? null,
        taskCompletedAt: booking.taskCompletedAt?.toISOString() ?? null,
        rescheduledAt: booking.rescheduledAt?.toISOString() ?? null,
        cancelledAt: booking.cancelledAt?.toISOString() ?? null,
        cancelledByRole: booking.cancelledByRole,
        cancellationReason: booking.cancellationReason,
      },
      paymentDueAt:
        booking.status === 'awaiting_payment' ? (booking.paymentDueAt?.toISOString() ?? null) : null,
      cancelledByRole: booking.status === 'cancelled' ? booking.cancelledByRole : null,
      cancellationReason: booking.status === 'cancelled' ? booking.cancellationReason : null,
      cancelledAt:
        booking.status === 'cancelled' ? (booking.cancelledAt?.toISOString() ?? null) : null,
      pendingRescheduleProposal: booking.rescheduleProposals[0]
        ? {
            id: booking.rescheduleProposals[0].id,
            proposedByRole: booking.rescheduleProposals[0].proposedByRole,
            proposedDate: dateOnlyFromDate(booking.rescheduleProposals[0].proposedDate),
            proposedTime: booking.rescheduleProposals[0].proposedTime,
            note: booking.rescheduleProposals[0].note,
            status: 'pending' as const,
            createdAt: booking.rescheduleProposals[0].createdAt.toISOString(),
          }
        : null,
      pendingExtensionRequest:
        booking.status === 'in_progress' && booking.extensionRequests[0]
          ? this.serializeExtensionRequest(booking.extensionRequests[0])
          : null,
      createdAt: booking.createdAt.toISOString(),
      updatedAt: booking.updatedAt.toISOString(),
    };
  }

  private assertDashboardRole(user: User): void {
    if (user.role !== UserRole.Customer && user.role !== UserRole.Tasker)
      throw new ForbiddenException('Bookings dashboard is available to customers and taskers');
  }
}

type AvailabilityRow = { id: number; startTime: string; endTime: string };

/**
 * The chain of open window rows that together cover [start, end) without a gap,
 * or null when the Tasker is not free for the whole range.
 */
export function coveringAvailability<T extends AvailabilityRow>(rows: T[], start: number, end: number): T[] | null {
  const sorted = [...rows].sort((a, b) => (parseTimeToMinutes(a.startTime) ?? 0) - (parseTimeToMinutes(b.startTime) ?? 0));
  const chain: T[] = [];
  let cursor = start;
  for (const row of sorted) {
    const rowStart = parseTimeToMinutes(row.startTime);
    const rowEnd = parseTimeToMinutes(row.endTime);
    if (rowStart === null || rowEnd === null || rowEnd <= cursor) continue;
    if (rowStart > cursor) break;
    chain.push(row);
    cursor = rowEnd;
    if (cursor >= end) return chain;
  }
  return null;
}
