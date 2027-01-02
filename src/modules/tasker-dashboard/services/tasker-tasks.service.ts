import { UserRole } from '../../../common/enums/user-role.enum';
import { bookingRef } from '../../../common/utils/booking-ref.util';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { dateOnlyFromDate, dateOnlyToDate, todayDateOnly } from '../../../common/utils/date.util';
import { normalizePagination } from '../../../common/utils/pagination.util';
import { parseTimeToMinutes, rangesOverlap } from '../../../common/utils/time.util';
import { PrismaService } from '../../../database/prisma.service';
import { Prisma } from '../../../generated/prisma/client';
import type {
  NavigationView,
  TaskActionView,
  TaskerTaskListView,
  TaskerTaskView,
  TaskTimerView,
} from '../tasker-dashboard.contracts';
import {
  TASKER_BOOKED_STATUSES,
  TASKER_BOOKING_STATUS,
  TASKER_HISTORY_STATUSES,
  TASKER_ONGOING_STATUSES,
  TASK_TIMER_STATUS,
  TERMINAL_TASK_STATUSES,
} from '../tasker-dashboard.constants';
import type {
  CancelTaskDto,
  ListTaskerTasksQueryDto,
  UpdateTaskerLocationDto,
  UpdateTimerNotesDto,
} from '../dto';
import { estimatedTaskAmount, safeJsonArray, toIso } from '../tasker-dashboard.utils';
import { NotificationsService } from '../../notifications/notifications.service';
import { RealtimeOutboxService } from '../../realtime/realtime-outbox.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { PlatformSettingsService } from '../../platform-settings/platform-settings.service';
import { AdminAuditService } from '../../admin-audit/admin-audit.service';
import { ReferralsService } from '../../referrals/services/referrals.service';
import { NOT_CUSTOMER_NO_SHOW } from '../../bookings/customer-no-show.util';
import { PaymentsService } from '../../payments/payments.service';
import { TaskerFinanceService } from '../../tasker-finance/tasker-finance.service';
import { ResponseLocalizationService } from '../../localization/response-localization.service';

type TaskerBookingWithRelations = Prisma.BookingGetPayload<{
  include: {
    customer: {
      select: {
        id: true;
        firstName: true;
        lastName: true;
        profilePicture: true;
        phoneCountryCode: true;
        phoneNumber: true;
      };
    };
    service: { select: { id: true; name: true; slug: true; icon: true; imageUrl: true } };
    workSession: true;
    extensionRequests: {
      select: { id: true; requestedByRole: true; minutes: true; note: true; status: true; createdAt: true };
    };
  };
}>;

@Injectable()
export class TaskerTasksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeOutboxService,
    private readonly config: ConfigService,
    private readonly redis: RedisService,
    private readonly platformSettings: PlatformSettingsService,
    private readonly audit: AdminAuditService,
    private readonly referrals: ReferralsService,
    private readonly payments: PaymentsService,
    private readonly taskerFinance: TaskerFinanceService,
    private readonly responseLocalization: ResponseLocalizationService,
  ) {}

  async list(
    taskerId: number,
    query: ListTaskerTasksQueryDto,
    locale: string,
  ): Promise<TaskerTaskListView> {
    const bucket = query.bucket ?? 'booked';
    const statuses =
      bucket === 'booked'
        ? [...TASKER_BOOKED_STATUSES]
        : bucket === 'ongoing'
          ? [...TASKER_ONGOING_STATUSES]
          : [...TASKER_HISTORY_STATUSES];
    const { page, limit, offset } = normalizePagination(query.page, query.limit, 20);
    const where: Prisma.BookingWhereInput = {
      taskerId,
      status: { in: statuses },
      ...(query.bookingId ? { id: query.bookingId } : {}),
      ...(query.date ? { bookingDate: new Date(`${query.date}T00:00:00.000Z`) } : {}),
    };
    const direction = query.direction ?? (bucket === 'history' ? 'desc' : 'asc');
    const orderBy: Prisma.BookingOrderByWithRelationInput[] =
      query.sortBy === 'id'
        ? [{ id: direction }]
        : query.sortBy === 'price'
          ? [{ hourlyRate: direction }, { bookingDate: direction }]
          : [{ bookingDate: direction }, { startTime: direction }];
    const [rows, totalItems] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        include: this.includeRelations(),
        orderBy,
        skip: offset,
        take: limit,
      }),
      this.prisma.booking.count({ where }),
    ]);
    const nameMap = await this.responseLocalization.resolveServiceNames(
      rows.map((row) => row.service.id),
      locale,
    );
    return {
      bucket,
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
      items: rows.map((row) =>
        this.serialize(row, nameMap.get(row.service.id) ?? row.service.name ?? ''),
      ),
    };
  }

  async get(taskerId: number, bookingId: number, locale: string): Promise<TaskerTaskView> {
    const booking = await this.findOwnedBooking(taskerId, bookingId);
    if (!booking) throw new NotFoundException('Task not found');
    const serviceName = await this.responseLocalization.resolveServiceName(
      booking.service.id,
      locale,
    );
    return this.serialize(booking, serviceName);
  }

  async next(taskerId: number, locale: string): Promise<TaskerTaskView | null> {
    const booking = await this.prisma.booking.findFirst({
      where: {
        taskerId,
        bookingDate: { gte: dateOnlyToDate(todayDateOnly()) },
        status: { in: [...TASKER_BOOKED_STATUSES, ...TASKER_ONGOING_STATUSES] },
      },
      include: this.includeRelations(),
      orderBy: [{ bookingDate: 'asc' }, { startTime: 'asc' }],
    });
    if (!booking) return null;
    const serviceName = await this.responseLocalization.resolveServiceName(
      booking.service.id,
      locale,
    );
    return this.serialize(booking, serviceName);
  }

  async confirm(taskerId: number, bookingId: number, locale: string): Promise<TaskerTaskView> {
    const updated = await this.prisma.$transaction(async (transaction) => {
      const booking = await this.lockOwnedBooking(taskerId, bookingId, transaction);
      if (booking.status !== TASKER_BOOKING_STATUS.Pending) {
        throw new ConflictException('Only pending tasks can be confirmed');
      }
      // A custom-time booking never went through claimSlot, so make sure accepting it
      // cannot double-book the Tasker against another live booking that day.
      if (booking.isCustomTime) {
        const sameDay = await transaction.booking.findMany({
          where: {
            taskerId,
            bookingDate: booking.bookingDate,
            id: { not: bookingId },
            status: { not: TASKER_BOOKING_STATUS.Cancelled },
          },
          select: { id: true, startTime: true, endTime: true },
        });
        const conflict = sameDay.find((other) => rangesOverlap(other, booking));
        if (conflict) {
          throw new ConflictException({
            code: 'CUSTOM_TIME_SLOT_CONFLICT',
            message: 'This custom time overlaps another booking on the same day. Reject one of them first.',
            conflictingBookingId: String(conflict.id),
          });
        }
      }
      // Cash is settled on site; an online booking already paid at acceptance (e.g.
      // admin-reassigned to this Tasker) must not ask the customer to pay again.
      // The cash restriction is also enforced when accepting, not only when the
      // customer books: a Tasker who crossed the debt limit while this request was
      // pending must settle (POST /tasker-dashboard/wallet/platform-payables/settlements) first.
      if (booking.paymentSource === 'cash') await this.taskerFinance.assertCashBookingAllowed(taskerId);
      const alreadyPaid = booking.capturedAt !== null && booking.capturedAmount !== null;
      const status = booking.paymentSource === 'cash' || alreadyPaid
        ? TASKER_BOOKING_STATUS.Confirmed
        : TASKER_BOOKING_STATUS.AwaitingPayment;
      const paymentDueAt =
        status === TASKER_BOOKING_STATUS.AwaitingPayment
          ? await this.paymentDeadline(booking.bookingDate, booking.startTime, transaction)
          : null;
      // Lock in the amount the customer is asked to pay (complete-payment charges exactly this).
      if (!alreadyPaid) await this.payments.refreshPaymentEstimate(bookingId, transaction);
      const row = await transaction.booking.update({
        where: { id: bookingId },
        data: {
          status,
          ...(status === TASKER_BOOKING_STATUS.Confirmed ? { confirmedAt: new Date() } : {}),
          ...(paymentDueAt ? { paymentDueAt } : {}),
        },
        include: this.includeRelations(),
      });
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: status === TASKER_BOOKING_STATUS.Confirmed ? 'task_confirmed' : 'booking_payment_required',
          title: status === TASKER_BOOKING_STATUS.Confirmed ? 'Task confirmed' : 'Payment required',
          body: status === TASKER_BOOKING_STATUS.Confirmed
            ? 'Your tasker confirmed the booking.'
            : `Your tasker accepted the booking. Complete payment within ${Math.max(1, Math.round(((paymentDueAt?.getTime() ?? Date.now()) - Date.now()) / 60_000))} minutes to confirm it, or it will be cancelled.`,
          entityType: 'booking',
          entityId: String(bookingId),
          ...(paymentDueAt ? { metadata: { paymentDueAt: paymentDueAt.toISOString() } } : {}),
        },
        transaction,
      );
      await this.audit.record(
        {
          actorId: taskerId,
          targetUserId: booking.customerId,
          action: status === TASKER_BOOKING_STATUS.Confirmed ? 'booking_confirmed_by_tasker' : 'booking_accepted_awaiting_payment',
          entityType: 'booking',
          entityId: bookingId,
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, status, status === TASKER_BOOKING_STATUS.Confirmed ? 'tasker_confirmed' : 'tasker_accepted_awaiting_payment', transaction);
      return row;
    });
    const serviceName = await this.responseLocalization.resolveServiceName(
      updated.service.id,
      locale,
    );
    return this.serialize(updated, serviceName);
  }

  /**
   * Payment window after acceptance: the configured minutes, but never past the
   * booking start (UTC-minutes convention, as elsewhere in bookings), and never
   * shorter than 5 minutes so an accepted same-day booking is still payable.
   */
  private async paymentDeadline(
    bookingDate: Date,
    startTime: string,
    transaction: Prisma.TransactionClient,
  ): Promise<Date> {
    const { awaitingPaymentMinutes } =
      await this.platformSettings.bookingAwaitingPaymentPolicy(transaction);
    const now = Date.now();
    let due = now + awaitingPaymentMinutes * 60_000;
    const startMinutes = parseTimeToMinutes(startTime);
    if (startMinutes !== null) due = Math.min(due, bookingDate.getTime() + startMinutes * 60_000);
    return new Date(Math.max(due, now + 5 * 60_000));
  }

  async cancel(
    taskerId: number,
    bookingId: number,
    dto: CancelTaskDto,
    locale: string,
  ): Promise<TaskerTaskView> {
    let refundOutcome = 'none' as 'none' | 'wallet_refunded' | 'card_refund_pending';
    const updated = await this.prisma.$transaction(async (transaction) => {
      const booking = await this.lockOwnedBooking(taskerId, bookingId, transaction);
      if (
        [
          TASKER_BOOKING_STATUS.InProgress,
          TASKER_BOOKING_STATUS.AwaitingCustomerApproval,
          TASKER_BOOKING_STATUS.Completed,
          TASKER_BOOKING_STATUS.Cancelled,
        ].includes(booking.status as never)
      ) {
        throw new ConflictException('This task can no longer be cancelled by the tasker');
      }
      await transaction.userAvailability.updateMany({
        where: { id: booking.availabilityId },
        data: { isBooked: false },
      });
      await this.referrals.releaseCustomerDiscountReservation(
        transaction,
        bookingId,
        `Tasker cancelled booking: ${dto.reason}`,
      );
      const row = await transaction.booking.update({
        where: { id: bookingId },
        data: {
          status: TASKER_BOOKING_STATUS.Cancelled,
          cancelledAt: new Date(),
          cancelledByRole: 'tasker',
          cancellationReason: dto.reason,
        },
        include: this.includeRelations(),
      });
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'task_cancelled_by_tasker',
          title: 'Task cancelled',
          body: 'Your tasker cancelled the booking. Support can assist with the next steps.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.notifications.settleBookingActionNotifications(bookingId, transaction);
      await this.notifications.create(
        booking.taskerId,
        {
          category: 'tasks',
          type: 'task_cancel_confirmed',
          title: 'Task cancelled',
          body: `You cancelled booking ${bookingRef(bookingId)}. The customer has been told.`,
          entityType: 'booking',
          entityId: String(bookingId),
          audienceRole: UserRole.Tasker,
        },
        transaction,
      );
      // A customer who already paid at acceptance is refunded in full.
      refundOutcome = await this.payments.refundAcceptanceCaptureOnCancel(
        bookingId,
        `Tasker cancelled booking: ${dto.reason}`,
        transaction,
      );
      await this.audit.record(
        {
          actorId: taskerId,
          targetUserId: booking.customerId,
          action: 'booking_cancelled_by_tasker',
          entityType: 'booking',
          entityId: bookingId,
          reason: dto.reason,
          metadata: { previousStatus: booking.status },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'cancelled', 'tasker_cancelled', transaction);
      return row;
    });
    if (refundOutcome === 'card_refund_pending') await this.payments.processAcceptanceRefund(bookingId);
    const serviceName = await this.responseLocalization.resolveServiceName(
      updated.service.id,
      locale,
    );
    return this.serialize(updated, serviceName);
  }

  async startNavigation(taskerId: number, bookingId: number): Promise<NavigationView> {
    await this.prisma.$transaction(async (transaction) => {
      const booking = await this.lockOwnedBooking(taskerId, bookingId, transaction);
      if (booking.status !== TASKER_BOOKING_STATUS.Confirmed) {
        throw new ConflictException('Navigation can start only for a confirmed task');
      }
      // A job a week away cannot be "started": heading out opens a window before the booked time.
      const windowHours = Number(process.env.BOOKING_START_WINDOW_HOURS ?? 24);
      if (windowHours > 0) {
        const bookedStart = new Date(`${booking.bookingDate.toISOString().slice(0, 10)}T${booking.startTime}:00+01:00`);
        const opensAt = new Date(bookedStart.getTime() - windowHours * 3_600_000);
        if (!Number.isNaN(bookedStart.getTime()) && Date.now() < opensAt.getTime()) {
          throw new ConflictException({
            code: 'TASK_START_TOO_EARLY',
            message: `This task starts on ${booking.bookingDate.toISOString().slice(0, 10)} at ${booking.startTime}. You can start heading there up to ${windowHours} hours before.`,
            opensAt: opensAt.toISOString(),
          });
        }
      }
      await transaction.booking.update({
        where: { id: bookingId },
        data: { status: TASKER_BOOKING_STATUS.EnRoute, enRouteAt: new Date() },
      });
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'tasker_en_route',
          title: 'Your tasker is on the way',
          body: 'Your tasker started heading to the booking location.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'en_route', 'navigation_started', transaction);
    });
    return this.navigation(taskerId, bookingId);
  }

  async updateLocation(
    taskerId: number,
    bookingId: number,
    dto: UpdateTaskerLocationDto,
  ): Promise<NavigationView> {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, taskerId },
      select: { id: true, status: true },
    });
    if (!booking) throw new NotFoundException('Task not found');
    if (
      ![
        TASKER_BOOKING_STATUS.EnRoute,
        TASKER_BOOKING_STATUS.Arrived,
        TASKER_BOOKING_STATUS.InProgress,
      ].includes(booking.status as never)
    ) {
      throw new ConflictException('Location can be updated only for an active task');
    }
    const redis = this.redis.commandClient();
    if (redis) {
      try {
        const accepted = await redis.set(
          `${this.config.get<string>('cache.prefix', 'latache:v1')}:rate:location-write:${taskerId}:${bookingId}`,
          '1',
          'PX',
          this.config.get<number>('realtime.locationMinWriteIntervalMs', 1_000),
          'NX',
        );
        if (accepted !== 'OK') return this.navigation(taskerId, bookingId);
      } catch {
        // Redis is an optimization only; authoritative location persistence
        // continues when the throttle is unavailable.
      }
    }
    await this.prisma.$transaction(async (transaction) => {
      const location = await transaction.taskerTaskLocation.upsert({
        where: { bookingId },
        create: {
          bookingId,
          taskerId,
          lat: dto.lat,
          lng: dto.lng,
          accuracyM: dto.accuracyM,
          headingDeg: dto.headingDeg,
          capturedAt: new Date(),
        },
        update: {
          lat: dto.lat,
          lng: dto.lng,
          accuracyM: dto.accuracyM ?? null,
          headingDeg: dto.headingDeg ?? null,
          capturedAt: new Date(),
        },
      });
      await this.realtime.enqueueBooking(
        bookingId,
        'booking:location',
        {
          bookingId: String(bookingId),
          lat: Number(location.lat),
          lng: Number(location.lng),
          accuracyM: location.accuracyM === null ? null : Number(location.accuracyM),
          headingDeg: location.headingDeg === null ? null : Number(location.headingDeg),
          capturedAt: location.capturedAt.toISOString(),
        },
        transaction,
      );
    });
    return this.navigation(taskerId, bookingId);
  }

  async arrive(taskerId: number, bookingId: number): Promise<NavigationView> {
    await this.prisma.$transaction(async (transaction) => {
      const booking = await this.lockOwnedBooking(taskerId, bookingId, transaction);
      if (booking.status !== TASKER_BOOKING_STATUS.EnRoute) {
        throw new ConflictException('Arrival can be marked only after starting navigation');
      }
      await transaction.booking.update({
        where: { id: bookingId },
        data: { status: TASKER_BOOKING_STATUS.Arrived, arrivedAt: new Date() },
      });
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'tasker_arrived',
          title: 'Your tasker has arrived',
          body: 'Your tasker is at the booking location.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.audit.record(
        {
          actorId: taskerId,
          targetUserId: booking.customerId,
          action: 'booking_tasker_arrived',
          entityType: 'booking',
          entityId: bookingId,
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'arrived', 'tasker_arrived', transaction);
    });
    return this.navigation(taskerId, bookingId);
  }

  async navigation(taskerId: number, bookingId: number): Promise<NavigationView> {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, taskerId },
      include: {
        customer: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            profilePicture: true,
            phoneCountryCode: true,
            phoneNumber: true,
          },
        },
        latestLocation: true,
        workSession: true,
      },
    });
    if (!booking) throw new NotFoundException('Task not found');
    return {
      bookingId: String(booking.id),
      status: booking.status,
      customer: {
        id: String(booking.customer.id),
        name: `${booking.customer.firstName ?? ''} ${booking.customer.lastName ?? ''}`.trim(),
        avatar: booking.customer.profilePicture ?? '',
        // Kept for response shape; numbers are not shared (in-app chat and calls only).
        phoneCountryCode: '',
        phoneNumber: '',
      },
      destination: {
        label: booking.locationLabel,
        venueAddress: booking.venueAddress,
        apartmentSuite: booking.apartmentSuite,
        lat: Number(booking.locationLat),
        lng: Number(booking.locationLng),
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
        'ETA and route geometry are intentionally not fabricated; calculate them with the client map provider using destination and latestTaskerLocation.',
      actions: this.actions(booking.status, booking.workSession?.status ?? null),
    };
  }

  async timer(taskerId: number, bookingId: number): Promise<TaskTimerView> {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, taskerId },
      include: { workSession: true },
    });
    if (!booking) throw new NotFoundException('Task not found');
    return this.timerView(bookingId, booking.workSession);
  }

  async startTimer(taskerId: number, bookingId: number): Promise<TaskTimerView> {
    const session = await this.prisma.$transaction(async (transaction) => {
      const booking = await this.lockOwnedBooking(taskerId, bookingId, transaction);
      if (booking.status !== TASKER_BOOKING_STATUS.Arrived) {
        throw new ConflictException('The task can start only after arrival is confirmed');
      }
      if (booking.workVerificationRequired) {
        throw new ConflictException('Attach the front-door proof and verify the Customer start OTP through /work/start');
      }
      const existing = await transaction.taskWorkSession.findUnique({
        where: { bookingId },
      });
      if (existing) throw new ConflictException('A timer already exists for this task');
      const now = new Date();
      const created = await transaction.taskWorkSession.create({
        data: {
          bookingId,
          taskerId,
          status: TASK_TIMER_STATUS.Running,
          startedAt: now,
        },
      });
      await transaction.booking.update({
        where: { id: bookingId },
        data: {
          status: TASKER_BOOKING_STATUS.InProgress,
          taskStartedAt: now,
        },
      });
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'task_started',
          title: 'Task started',
          body: 'Your tasker started working on the booking.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.enqueueBookingUpdate(bookingId, 'in_progress', 'timer_started', transaction);
      await this.enqueueTimerUpdate(bookingId, created, transaction);
      return created;
    });
    return this.timerView(bookingId, session);
  }

  async pauseTimer(taskerId: number, bookingId: number): Promise<TaskTimerView> {
    const session = await this.prisma.$transaction(async (transaction) => {
      await this.lockOwnedBooking(taskerId, bookingId, transaction);
      const current = await this.lockSession(bookingId, transaction);
      if (current.status !== TASK_TIMER_STATUS.Running) {
        throw new ConflictException('Only a running timer can be paused');
      }
      const updated = await transaction.taskWorkSession.update({
        where: { bookingId },
        data: { status: TASK_TIMER_STATUS.Paused, pausedAt: new Date() },
      });
      await this.enqueueTimerUpdate(bookingId, updated, transaction);
      return updated;
    });
    return this.timerView(bookingId, session);
  }

  async resumeTimer(taskerId: number, bookingId: number): Promise<TaskTimerView> {
    const session = await this.prisma.$transaction(async (transaction) => {
      await this.lockOwnedBooking(taskerId, bookingId, transaction);
      const current = await this.lockSession(bookingId, transaction);
      if (current.status !== TASK_TIMER_STATUS.Paused || !current.pausedAt) {
        throw new ConflictException('Only a paused timer can be resumed');
      }
      const pausedDelta = Math.max(0, Math.floor((Date.now() - current.pausedAt.getTime()) / 1000));
      const updated = await transaction.taskWorkSession.update({
        where: { bookingId },
        data: {
          status: TASK_TIMER_STATUS.Running,
          pausedAt: null,
          accumulatedPausedSecs: {
            increment: pausedDelta,
          },
        },
      });
      await this.enqueueTimerUpdate(bookingId, updated, transaction);
      return updated;
    });
    return this.timerView(bookingId, session);
  }

  async stopTimer(taskerId: number, bookingId: number): Promise<TaskTimerView> {
    const session = await this.prisma.$transaction(async (transaction) => {
      const booking = await this.lockOwnedBooking(taskerId, bookingId, transaction);
      if (booking.workVerificationRequired) {
        throw new ConflictException('Submit completed-work proof to freeze the timer for this booking');
      }
      const current = await this.lockSession(bookingId, transaction);
      if (
        ![TASK_TIMER_STATUS.Running, TASK_TIMER_STATUS.Paused].includes(current.status as never)
      ) {
        throw new ConflictException('The timer is already stopped');
      }
      const now = new Date();
      const pausedDelta =
        current.status === TASK_TIMER_STATUS.Paused && current.pausedAt
          ? Math.max(0, Math.floor((now.getTime() - current.pausedAt.getTime()) / 1000))
          : 0;
      const updated = await transaction.taskWorkSession.update({
        where: { bookingId },
        data: {
          status: TASK_TIMER_STATUS.Stopped,
          pausedAt: null,
          stoppedAt: now,
          accumulatedPausedSecs: { increment: pausedDelta },
        },
      });
      await this.enqueueTimerUpdate(bookingId, updated, transaction);
      return updated;
    });
    return this.timerView(bookingId, session);
  }

  async updateTimerNotes(
    taskerId: number,
    bookingId: number,
    dto: UpdateTimerNotesDto,
  ): Promise<TaskTimerView> {
    await this.requireOwnedBookingId(taskerId, bookingId);
    const session = await this.prisma.taskWorkSession.findUnique({ where: { bookingId } });
    if (!session) throw new NotFoundException('Task timer has not been started');
    const updated = await this.prisma.$transaction(async (transaction) => {
      const row = await transaction.taskWorkSession.update({
        where: { bookingId },
        data: { notes: dto.notes },
      });
      await this.enqueueTimerUpdate(bookingId, row, transaction);
      return row;
    });
    return this.timerView(bookingId, updated);
  }

  async complete(taskerId: number, bookingId: number, locale: string): Promise<TaskerTaskView> {
    const existing = await this.findOwnedBooking(taskerId, bookingId);
    if (!existing) throw new NotFoundException('Task not found');
    if (existing.workVerificationRequired) {
      throw new ConflictException('Submit completed-work proof and verify the Customer completion OTP through /work/finish');
    }
    if (
      existing.status === TASKER_BOOKING_STATUS.AwaitingCustomerApproval ||
      existing.status === TASKER_BOOKING_STATUS.Completed
    ) {
      const serviceName = await this.responseLocalization.resolveServiceName(
        existing.service.id,
        locale,
      );
      return this.serialize(existing, serviceName);
    }
    const policy = await this.platformSettings.bookingCompletionPolicy();
    const updated = await this.prisma.$transaction(async (transaction) => {
      const booking = await this.lockOwnedBooking(taskerId, bookingId, transaction);
      if (
        booking.status === TASKER_BOOKING_STATUS.AwaitingCustomerApproval ||
        booking.status === TASKER_BOOKING_STATUS.Completed
      ) {
        return transaction.booking.findUniqueOrThrow({
          where: { id: bookingId },
          include: this.includeRelations(),
        });
      }
      if (booking.status !== TASKER_BOOKING_STATUS.InProgress) {
        throw new ConflictException('Only an in-progress task can be completed');
      }
      const session = await transaction.taskWorkSession.findUnique({
        where: { bookingId },
      });
      if (!session || session.status !== TASK_TIMER_STATUS.Stopped) {
        throw new ConflictException('Stop the task timer before completing the task');
      }
      const now = new Date();
      const approvalDueAt = new Date(now.getTime() + policy.approvalHours * 60 * 60 * 1_000);
      const row = await transaction.booking.update({
        where: { id: bookingId },
        data: {
          status: TASKER_BOOKING_STATUS.AwaitingCustomerApproval,
          completionSubmittedAt: now,
          completionApprovalDueAt: approvalDueAt,
        },
        include: this.includeRelations(),
      });
      await this.notifications.create(
        booking.customerId,
        {
          category: 'tasks',
          type: 'task_completion_submitted',
          title: 'Please review the completed task',
          body: `Your tasker submitted completion. Approve it or open a dispute before ${approvalDueAt.toISOString()}.`,
          entityType: 'booking',
          entityId: String(bookingId),
          metadata: {
            approvalDueAt: approvalDueAt.toISOString(),
            approvalHours: policy.approvalHours,
          },
        },
        transaction,
      );
      await this.audit.record(
        {
          actorId: taskerId,
          targetUserId: booking.customerId,
          action: 'booking_completion_submitted',
          entityType: 'booking',
          entityId: bookingId,
          metadata: {
            submittedAt: now.toISOString(),
            approvalDueAt: approvalDueAt.toISOString(),
            approvalHours: policy.approvalHours,
          },
        },
        transaction,
      );
      await this.enqueueBookingUpdate(
        bookingId,
        TASKER_BOOKING_STATUS.AwaitingCustomerApproval,
        'tasker_submitted_completion',
        transaction,
      );
      return row;
    });
    const serviceName = await this.responseLocalization.resolveServiceName(
      updated.service.id,
      locale,
    );
    return this.serialize(updated, serviceName);
  }

  async completionMetrics(taskerId: number): Promise<{
    completedTasks: number;
    cancelledTasks: number;
    pendingTasks: number;
    taskCompletionPercent: number;
  }> {
    const [completed, terminal, pending, cancelledTotal] = await Promise.all([
      this.prisma.booking.count({
        where: { taskerId, status: TASKER_BOOKING_STATUS.Completed },
      }),
      // The completion rate only counts work the Tasker was responsible for: a customer
      // cancelling (or a request expiring) is not a Tasker failure.
      this.prisma.booking.count({
        where: {
          taskerId,
          OR: [
            { status: TASKER_BOOKING_STATUS.Completed },
            { status: TASKER_BOOKING_STATUS.Cancelled, cancelledByRole: 'tasker' },
          ],
          ...NOT_CUSTOMER_NO_SHOW,
        },
      }),
      this.prisma.booking.count({
        where: { taskerId, status: { notIn: [...TASKER_HISTORY_STATUSES] } },
      }),
      this.prisma.booking.count({
        where: { taskerId, status: TASKER_BOOKING_STATUS.Cancelled },
      }),
    ]);
    return {
      completedTasks: completed,
      cancelledTasks: cancelledTotal,
      pendingTasks: pending,
      taskCompletionPercent: terminal === 0 ? 0 : Math.round((completed / terminal) * 100),
    };
  }

  private enqueueBookingUpdate(
    bookingId: number,
    status: string,
    reason: string,
    transaction?: Prisma.TransactionClient,
  ) {
    return this.realtime.enqueueBooking(
      bookingId,
      'booking:updated',
      { bookingId: String(bookingId), status, reason },
      transaction,
    );
  }

  private enqueueTimerUpdate(
    bookingId: number,
    session: {
      status: string;
      startedAt: Date;
      pausedAt: Date | null;
      accumulatedPausedSecs: number;
      stoppedAt: Date | null;
      notes: string | null;
    },
    transaction?: Prisma.TransactionClient,
  ) {
    const view = this.timerView(bookingId, session);
    return this.realtime.enqueueBooking(
      bookingId,
      'booking:timer',
      view as unknown as Prisma.InputJsonValue,
      transaction,
    );
  }

  private includeRelations() {
    return {
      customer: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          profilePicture: true,
          phoneCountryCode: true,
          phoneNumber: true,
        },
      },
      service: { select: { id: true, name: true, slug: true, icon: true, imageUrl: true } },
      workSession: true,
      extensionRequests: {
        where: { status: 'pending' },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { id: true, requestedByRole: true, minutes: true, note: true, status: true, createdAt: true },
      },
    } as const;
  }

  private async findOwnedBooking(
    taskerId: number,
    bookingId: number,
  ): Promise<TaskerBookingWithRelations | null> {
    return this.prisma.booking.findFirst({
      where: { id: bookingId, taskerId },
      include: this.includeRelations(),
    });
  }

  private async requireOwnedBookingId(taskerId: number, bookingId: number): Promise<void> {
    const exists = await this.prisma.booking.count({ where: { id: bookingId, taskerId } });
    if (exists === 0) throw new NotFoundException('Task not found');
  }

  private async lockOwnedBooking(
    taskerId: number,
    bookingId: number,
    transaction: Prisma.TransactionClient,
  ) {
    const rows = await transaction.$queryRaw<Array<{ id: number }>>`
      SELECT "id" FROM "Bookings"
      WHERE "id" = ${bookingId} AND "taskerId" = ${taskerId}
      FOR UPDATE
    `;
    if (rows.length === 0) throw new NotFoundException('Task not found');
    return transaction.booking.findUniqueOrThrow({ where: { id: bookingId } });
  }

  private async lockSession(bookingId: number, transaction: Prisma.TransactionClient) {
    const rows = await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "TaskWorkSessions" WHERE "bookingId" = ${bookingId} FOR UPDATE
    `;
    if (rows.length === 0) throw new NotFoundException('Task timer has not been started');
    return transaction.taskWorkSession.findUniqueOrThrow({ where: { bookingId } });
  }

  private timerView(
    bookingId: number,
    session: {
      status: string;
      startedAt: Date;
      pausedAt: Date | null;
      accumulatedPausedSecs: number;
      stoppedAt: Date | null;
      notes: string | null;
      stopReason?: string | null;
    } | null,
  ): TaskTimerView {
    if (!session) {
      return {
        bookingId: String(bookingId),
        status: 'not_started',
        startedAt: null,
        pausedAt: null,
        stoppedAt: null,
        accumulatedPausedSeconds: 0,
        elapsedSeconds: 0,
        notes: '',
        stopReason: null,
      };
    }
    const endpoint = session.stoppedAt ?? session.pausedAt ?? new Date();
    const elapsed = Math.max(
      0,
      Math.floor((endpoint.getTime() - session.startedAt.getTime()) / 1000) -
        session.accumulatedPausedSecs,
    );
    return {
      bookingId: String(bookingId),
      status: session.status as TaskTimerView['status'],
      startedAt: session.startedAt.toISOString(),
      pausedAt: toIso(session.pausedAt),
      stoppedAt: toIso(session.stoppedAt),
      accumulatedPausedSeconds: session.accumulatedPausedSecs,
      elapsedSeconds: elapsed,
      notes: session.notes ?? '',
      stopReason: session.stopReason ?? null,
    };
  }

  private serialize(
    booking: TaskerBookingWithRelations,
    serviceName: string,
  ): TaskerTaskView {
    const hourly = Number(booking.hourlyRate);
    const estimated = estimatedTaskAmount(hourly, booking.startTime, booking.endTime);
    const currency = booking.paymentCurrency;
    return {
      id: String(booking.id),
      status: booking.status,
      isCustomTime: booking.isCustomTime,
      date: dateOnlyFromDate(booking.bookingDate),
      startTime: booking.startTime,
      endTime: booking.endTime,
      hourlyRate: { amount: hourly, currency },
      estimatedPrice: { amount: estimated, currency },
      service: {
        id: String(booking.service.id),
        slug: booking.service.slug ?? '',
        name: serviceName,
        icon: booking.service.icon ?? '',
        imageUrl: booking.service.imageUrl ?? '',
      },
      customer: {
        id: String(booking.customer.id),
        name: `${booking.customer.firstName ?? ''} ${booking.customer.lastName ?? ''}`.trim(),
        avatar: booking.customer.profilePicture ?? '',
        // Kept for response shape; numbers are not shared (in-app chat and calls only).
        phoneCountryCode: '',
        phoneNumber: '',
      },
      location: {
        label: booking.locationLabel,
        venueAddress: booking.venueAddress,
        apartmentSuite: booking.apartmentSuite,
        lat: Number(booking.locationLat),
        lng: Number(booking.locationLng),
        city: booking.locationCity,
        area: booking.locationArea,
      },
      description: booking.description,
      attachments: safeJsonArray(booking.attachments),
      lifecycle: {
        confirmedAt: toIso(booking.confirmedAt),
        enRouteAt: toIso(booking.enRouteAt),
        arrivedAt: toIso(booking.arrivedAt),
        taskStartedAt: toIso(booking.taskStartedAt),
        completionSubmittedAt: toIso(booking.completionSubmittedAt),
        completionApprovalDueAt: toIso(booking.completionApprovalDueAt),
        completionApprovedAt: toIso(booking.completionApprovedAt),
        completionApprovedByRole: booking.completionApprovedByRole,
        completionAutoApprovedAt: toIso(booking.completionAutoApprovedAt),
        taskCompletedAt: toIso(booking.taskCompletedAt),
        paymentDueAt: booking.status === TASKER_BOOKING_STATUS.AwaitingPayment ? toIso(booking.paymentDueAt) : null,
        cancelledAt: toIso(booking.cancelledAt),
        cancellationReason: booking.cancellationReason,
      },
      pendingExtensionRequest:
        booking.status === TASKER_BOOKING_STATUS.InProgress && booking.extensionRequests[0]
          ? {
              id: booking.extensionRequests[0].id,
              requestedByRole: booking.extensionRequests[0].requestedByRole,
              minutes: booking.extensionRequests[0].minutes,
              note: booking.extensionRequests[0].note,
              status: booking.extensionRequests[0].status,
              createdAt: booking.extensionRequests[0].createdAt.toISOString(),
            }
          : null,
      actions: this.actions(booking.status, booking.workSession?.status ?? null),
    };
  }

  private actions(status: string, timerStatus: string | null): TaskActionView {
    return {
      confirm: status === TASKER_BOOKING_STATUS.Pending,
      cancel:
        !TERMINAL_TASK_STATUSES.has(status) &&
        ![
          TASKER_BOOKING_STATUS.InProgress,
          TASKER_BOOKING_STATUS.AwaitingCustomerApproval,
        ].includes(status as never),
      startNavigation: status === TASKER_BOOKING_STATUS.Confirmed,
      markArrived: status === TASKER_BOOKING_STATUS.EnRoute,
      startTimer: status === TASKER_BOOKING_STATUS.Arrived && timerStatus === null,
      pauseTimer:
        status === TASKER_BOOKING_STATUS.InProgress && timerStatus === TASK_TIMER_STATUS.Running,
      resumeTimer:
        status === TASKER_BOOKING_STATUS.InProgress && timerStatus === TASK_TIMER_STATUS.Paused,
      stopTimer:
        status === TASKER_BOOKING_STATUS.InProgress &&
        [TASK_TIMER_STATUS.Running, TASK_TIMER_STATUS.Paused].includes(timerStatus as never),
      complete:
        status === TASKER_BOOKING_STATUS.InProgress && timerStatus === TASK_TIMER_STATUS.Stopped,
      messageCustomer: status !== TASKER_BOOKING_STATUS.Cancelled,
      reviewCustomer: status === TASKER_BOOKING_STATUS.Completed,
    };
  }
}
