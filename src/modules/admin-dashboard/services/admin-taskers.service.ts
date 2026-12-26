import { TaskerDepositsService } from '../../tasker-deposits/tasker-deposits.service';
import type { PermanentDeleteMode } from '../../account-deletion/dto/permanent-delete.dto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type User } from '../../../generated/prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { UserRole } from '../../../common/enums/user-role.enum';
import { accountModerationBody } from '../../notifications/account-moderation-copy';
import { AdminAuditService } from '../../admin-audit/admin-audit.service';
import { AuthSessionsRepository } from '../../auth/repositories/auth-sessions.repository';
import { NotificationsService } from '../../notifications/notifications.service';
import type {
  AdminTaskerProfileUpdateDto,
  AdminUserModerationDto,
  ListAdminTaskersDto,
  TaskerVerificationActionDto,
} from '../dto';
import { fullName, money, pagination, percentage } from '../admin-dashboard.utils';
import { taskerOnboardingProgress } from '../../taskers/onboarding-progress.util';

/** Minimum gap between onboarding reminders to the same Tasker. */
const ONBOARDING_REMINDER_COOLDOWN_HOURS = 24;

/**
 * Tasker sign-ups that never submitted: still unverified
 * ('pending_tasker_verification', no roles yet), or verified (tasker role,
 * onboardingStatus cleared to null). Submitting sets 'pending_review', then
 * review sets 'approved'/'rejected', so null means "not submitted yet".
 */
const UNFINISHED_TASKER_WHERE: Prisma.UserWhereInput = {
  deletedAt: null,
  OR: [
    { onboardingStatus: 'pending_tasker_verification' },
    {
      roles: { has: UserRole.Tasker },
      onboardingStatus: null,
      // Legacy/seeded Taskers can have a null status but a live profile.
      OR: [{ taskerProfile: { is: null } }, { taskerProfile: { is: { status: 'pending_approval' } } }],
    },
  ],
};

/**
 * Any Tasker account, at any stage (unverified sign-up, submitted, approved,
 * rejected, suspended). Used for single-Tasker admin lookups (details,
 * verify, profile edits) — NOT the unfinished filter above, which would 404
 * every submitted application.
 */
const ANY_TASKER_WHERE: Prisma.UserWhereInput = {
  deletedAt: null,
  OR: [{ roles: { has: UserRole.Tasker } }, { onboardingStatus: 'pending_tasker_verification' }],
};
import { AccountDeletionService } from '../../account-deletion/account-deletion.service';
import { NOT_CUSTOMER_NO_SHOW } from '../../bookings/customer-no-show.util';
import { PlatformSettingsService } from '../../platform-settings/platform-settings.service';
import { TrustBadgesService } from '../../taskers/trust-badges.service';
import { sanitizeTrustBadges, type TrustBadge } from '../../taskers/trust-badges.util';

/** Plain-language wording for each approval blocker, shown to the admin
 * instead of the raw check keys (e.g. "signupDepositPaid"). */
/** Shown to the admin but never block approval (Taskers who signed up in the mobile apps had no photo step). */
const ADVISORY_CHECKS = new Set(['profilePhotoPresent']);

const APPROVAL_BLOCKER_LABELS: Record<string, string> = {
  emailVerified: 'their email address is not verified',
  identityDocumentPresent: 'no identity document has been uploaded',
  servicesConfigured: 'no service has been selected',
  availabilityConfigured: 'no availability has been set',
  serviceAreaConfigured: 'no service area has been set',
  profilePhotoPresent: 'no profile photo has been uploaded',
  signupDepositPaid: 'the security deposit has not been paid',
};

@Injectable()
export class AdminTaskersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: AuthSessionsRepository,
    private readonly notifications: NotificationsService,
    private readonly audit: AdminAuditService,
    private readonly accountDeletion: AccountDeletionService,
    private readonly platformSettings: PlatformSettingsService,
    private readonly deposits: TaskerDepositsService,
    private readonly trustBadges: TrustBadgesService,
  ) {}

  permanentlyDelete(actor: User, taskerId: number, reason: string, mode: PermanentDeleteMode = 'safe') {
    return this.accountDeletion.permanentlyDelete(actor, taskerId, UserRole.Tasker, reason, mode);
  }

  async list(actor: User, query: ListAdminTaskersDto) {
    return this.listInternal(actor, query, false);
  }

  /**
   * Taskers who signed up but never submitted the application, with how far
   * they got (the wizard reports each step it opens) and reminder history.
   */
  async incompleteApplications(query: ListAdminTaskersDto) {
    const { page, limit, skip } = pagination(query.page, query.limit);
    const search = query.search?.trim();
    const where: Prisma.UserWhereInput = {
      AND: [UNFINISHED_TASKER_WHERE],
      ...(search
        ? {
            OR: [
              { firstName: { contains: search, mode: 'insensitive' } },
              { lastName: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
              { phoneNumber: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, totalItems] = await Promise.all([
      this.prisma.user.findMany({
        where,
        orderBy: [{ onboardingStepAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        skip,
        take: limit,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phoneCountryCode: true,
          phoneNumber: true,
          profilePicture: true,
          isVerified: true,
          createdAt: true,
          onboardingStep: true,
          onboardingStepAt: true,
          onboardingReminderAt: true,
          onboardingReminderCount: true,
        },
      }),
      this.prisma.user.count({ where }),
    ]);
    return {
      cooldownHours: ONBOARDING_REMINDER_COOLDOWN_HOURS,
      items: rows.map((row) => this.incompleteRow(row)),
      pagination: { page, limit, totalItems, totalPages: Math.ceil(totalItems / limit) },
    };
  }

  /** In-app notification + email listing the steps left, with a link to the next one. */
  async sendOnboardingReminder(actor: User, taskerId: number) {
    const tasker = await this.prisma.user.findFirst({
      where: { id: taskerId, AND: [UNFINISHED_TASKER_WHERE] },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phoneCountryCode: true,
        phoneNumber: true,
        profilePicture: true,
        isVerified: true,
        createdAt: true,
        onboardingStatus: true,
        onboardingStep: true,
        onboardingStepAt: true,
        onboardingReminderAt: true,
        onboardingReminderCount: true,
      },
    });
    if (!tasker) {
      throw new NotFoundException('No unfinished Tasker application found (it may already have been submitted).');
    }
    const nextAllowed = tasker.onboardingReminderAt
      ? new Date(tasker.onboardingReminderAt.getTime() + ONBOARDING_REMINDER_COOLDOWN_HOURS * 3_600_000)
      : null;
    if (nextAllowed && nextAllowed > new Date()) {
      throw new ConflictException(
        `A reminder was already sent recently. You can send another after ${nextAllowed.toISOString()}.`,
      );
    }
    const progress = taskerOnboardingProgress(tasker);
    const sentAt = new Date();
    const updated = await this.prisma.$transaction(async (transaction) => {
      // Re-check inside the transaction so two admins clicking at once send one reminder.
      const claimed = await transaction.user.updateMany({
        where: {
          id: tasker.id,
          OR: [
            { onboardingReminderAt: null },
            { onboardingReminderAt: { lte: new Date(sentAt.getTime() - ONBOARDING_REMINDER_COOLDOWN_HOURS * 3_600_000) } },
          ],
        },
        data: { onboardingReminderAt: sentAt, onboardingReminderCount: { increment: 1 } },
      });
      if (!claimed.count) throw new ConflictException('A reminder was just sent by another admin.');
      await this.notifications.create(
        tasker.id,
        {
          category: 'system',
          type: 'tasker_onboarding_reminder',
          title: 'Finish your Tasker application',
          body: `You're ${progress.completed} of ${progress.total} steps in. Pick up where you left off: ${progress.nextStepLabel} is next.`,
          entityType: 'tasker_onboarding',
          entityId: String(tasker.id),
          metadata: { completed: progress.completed, total: progress.total, nextStep: progress.nextStep },
        },
        transaction,
      );
      await this.audit.record(
        {
          actorId: actor.id,
          targetUserId: tasker.id,
          action: 'tasker_onboarding_reminder_sent',
          entityType: 'tasker',
          entityId: tasker.id,
          metadata: { completed: progress.completed, total: progress.total, nextStep: progress.nextStep },
        },
        transaction,
      );
      return { ...tasker, onboardingReminderAt: sentAt, onboardingReminderCount: tasker.onboardingReminderCount + 1 };
    });
    return this.incompleteRow(updated);
  }

  private incompleteRow(row: {
    id: number;
    firstName: string | null;
    lastName: string | null;
    email: string | null;
    phoneCountryCode: string | null;
    phoneNumber: string | null;
    profilePicture: string | null;
    isVerified: boolean;
    createdAt: Date;
    onboardingStep: string | null;
    onboardingStepAt: Date | null;
    onboardingReminderAt: Date | null;
    onboardingReminderCount: number;
  }) {
    const nextReminderAt = row.onboardingReminderAt
      ? new Date(row.onboardingReminderAt.getTime() + ONBOARDING_REMINDER_COOLDOWN_HOURS * 3_600_000)
      : null;
    return {
      id: String(row.id),
      name: fullName(row.firstName, row.lastName),
      email: row.email,
      phone: `${row.phoneCountryCode ?? ''}${row.phoneNumber ?? ''}`,
      profilePicture: row.profilePicture ?? '',
      emailVerified: row.isVerified,
      joinedAt: row.createdAt.toISOString(),
      lastActivityAt: (row.onboardingStepAt ?? row.createdAt).toISOString(),
      progress: taskerOnboardingProgress(row),
      reminder: {
        lastSentAt: row.onboardingReminderAt?.toISOString() ?? null,
        count: row.onboardingReminderCount,
        nextAllowedAt: nextReminderAt && nextReminderAt > new Date() ? nextReminderAt.toISOString() : null,
      },
    };
  }

  async pendingVerification(actor: User, query: ListAdminTaskersDto) {
    return this.listInternal(actor, query, true);
  }

  private async listInternal(actor: User, query: ListAdminTaskersDto, pendingOnly: boolean) {
    if (
      query.ipAddress &&
      actor.role !== UserRole.SuperAdmin &&
      !actor.permissions.includes('taskers.read_sensitive')
    ) {
      throw new ForbiddenException(
        'taskers.read_sensitive is required to filter Taskers by IP address',
      );
    }
    const { page, limit, skip } = pagination(query.page, query.limit);
    const search = query.search?.trim();
    const where: Prisma.UserWhereInput = {
      roles: { has: UserRole.Tasker },
      deletedAt: null,
      ...(pendingOnly
        ? {
            taskerProfile: { is: { status: 'pending_approval' } },
            onboardingStatus: query.onboardingStatus
              ? query.onboardingStatus
              : { in: ['submitted', 'pending_review'] },
          }
        : {
            ...(query.status ? { taskerProfile: { is: { status: query.status } } } : { taskerProfile: { isNot: null } }),
            ...(query.onboardingStatus
              ? { onboardingStatus: query.onboardingStatus }
              : query.status === 'pending_approval'
                ? // Same rule as the "Awaiting review" count: a profile that was
                  // never submitted is an unfinished sign-up, not an application.
                  { onboardingStatus: { in: ['submitted', 'pending_review'] } }
                : {}),
          }),
      ...(query.isElite === undefined ? {} : { isElite: query.isElite }),
      ...(query.depositStatus === 'unpaid'
        ? { taskerDeposit: { is: { status: 'pending' } } }
        : query.depositStatus === 'settled'
          ? { taskerDeposit: { is: { status: { in: ['paid', 'waived'] } } } }
          : {}),
      ...(query.city ? { serviceAreaCity: { contains: query.city, mode: 'insensitive' } } : {}),
      ...(search
        ? {
            OR: [
              { firstName: { contains: search, mode: 'insensitive' } },
              { lastName: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
              { phoneNumber: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const select = {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phoneCountryCode: true,
      phoneNumber: true,
      profilePicture: true,
      accountStatus: true,
      onboardingStatus: true,
      taskerProfile: {
        select: {
          status: true,
          rating: true,
          reviewsCount: true,
          reapplyCount: true,
          lastRejectedAt: true,
          lastRejectionReason: true,
          lastRejectionReasonCode: true,
          statusReason: true,
          statusReasonCode: true,
          suspendedAt: true,
          deactivatedAt: true,
        },
      },
      isVerified: true,
      isDocVerified: true,
      isElite: true,
      rating: true,
      reviewsCount: true,
      completedTasks: true,
      serviceAreaCity: true,
      serviceAreaArea: true,
      submittedAt: true,
      createdAt: true,
      _count: { select: { userServices: true, bookingsAsTasker: true } },
      taskerDeposit: { select: { status: true, amount: true, currency: true } },
      userServices: { select: { hourlyRate: true, service: { select: { name: true, slug: true } } }, take: 4 },
    } satisfies Prisma.UserSelect;

    let taskers: Array<Prisma.UserGetPayload<{ select: typeof select }>>;
    let totalItems: number;

    if (query.sort === 'completion_rate_desc') {
      const [candidates, candidateTotal] = await Promise.all([
        this.prisma.user.findMany({ where, select: { id: true, createdAt: true } }),
        this.prisma.user.count({ where }),
      ]);
      const rateById = await this.completionRatesFor(candidates.map((candidate) => candidate.id));
      const orderedIds = candidates
        .slice()
        .sort((a, b) => {
          const diff = (rateById.get(b.id) ?? 0) - (rateById.get(a.id) ?? 0);
          return diff !== 0 ? diff : b.createdAt.getTime() - a.createdAt.getTime();
        })
        .map((candidate) => candidate.id)
        .slice(skip, skip + limit);

      const rows = orderedIds.length
        ? await this.prisma.user.findMany({ where: { id: { in: orderedIds } }, select })
        : [];
      const rowById = new Map(rows.map((row) => [row.id, row]));
      taskers = orderedIds
        .map((id) => rowById.get(id))
        .filter((row): row is Prisma.UserGetPayload<{ select: typeof select }> => Boolean(row));
      totalItems = candidateTotal;
    } else {
      const orderBy: Prisma.UserOrderByWithRelationInput[] =
        query.sort === 'oldest'
          ? [{ createdAt: 'asc' }]
          : query.sort === 'rating_desc'
            ? [{ rating: 'desc' }, { createdAt: 'desc' }]
            : query.sort === 'completed_desc'
              ? [{ completedTasks: 'desc' }, { createdAt: 'desc' }]
              : [{ createdAt: 'desc' }];

      [taskers, totalItems] = await Promise.all([
        this.prisma.user.findMany({ where, select, orderBy, skip, take: limit }),
        this.prisma.user.count({ where }),
      ]);
    }

    const ids = taskers.map((tasker) => tasker.id);
    const [earningRows, completionRates, currency, statusCounts] = await Promise.all([
      ids.length
        ? this.prisma.taskerWalletLedgerEntry.groupBy({
            by: ['taskerId'],
            where: { taskerId: { in: ids }, kind: 'earning', status: 'settled' },
            _sum: { amount: true },
          })
        : Promise.resolve([]),
      this.completionRatesFor(ids),
      this.platformSettings.currencyContext(),
      this.statusCounts(),
    ]);
    const earnings = new Map(earningRows.map((row) => [row.taskerId, money(row._sum.amount)]));

    return {
      currency: currency.code,
      items: taskers.map((tasker) => ({
        id: String(tasker.id),
        taskerId: `TSK-${String(tasker.id).padStart(5, '0')}`,
        name: fullName(tasker.firstName, tasker.lastName),
        email: tasker.email,
        phone: `${tasker.phoneCountryCode ?? ''}${tasker.phoneNumber ?? ''}`,
        profilePicture: tasker.profilePicture ?? '',
        accountStatus: tasker.taskerProfile?.status ?? tasker.accountStatus,
        onboardingStatus: tasker.onboardingStatus,
        isVerified: tasker.isVerified,
        isDocVerified: tasker.isDocVerified,
        isElite: tasker.isElite,
        rating: Number(tasker.taskerProfile?.rating ?? tasker.rating),
        reviewsCount: tasker.taskerProfile?.reviewsCount ?? tasker.reviewsCount,
        reapplyCount: tasker.taskerProfile?.reapplyCount ?? 0,
        lastRejectedAt: tasker.taskerProfile?.lastRejectedAt?.toISOString() ?? null,
        lastRejectionReason: tasker.taskerProfile?.lastRejectionReason ?? null,
        lastRejectionReasonCode: tasker.taskerProfile?.lastRejectionReasonCode ?? null,
        statusReason: tasker.taskerProfile?.statusReason ?? null,
        statusReasonCode: tasker.taskerProfile?.statusReasonCode ?? null,
        suspendedAt: tasker.taskerProfile?.suspendedAt?.toISOString() ?? null,
        deactivatedAt: tasker.taskerProfile?.deactivatedAt?.toISOString() ?? null,
        completedTasks: tasker.completedTasks,
        completionRate: completionRates.get(tasker.id) ?? 0,
        bookingsCount: tasker._count.bookingsAsTasker,
        serviceCount: tasker._count.userServices,
        totalSettledEarnings: earnings.get(tasker.id) ?? 0,
        location: [tasker.serviceAreaArea, tasker.serviceAreaCity].filter(Boolean).join(', '),
        submittedAt: tasker.submittedAt?.toISOString() ?? null,
        joinedAt: tasker.createdAt.toISOString(),
        depositStatus: tasker.taskerDeposit?.status ?? null,
        services: (tasker.userServices ?? []).map((row) => ({
          name: row.service.name ?? row.service.slug ?? '',
          slug: row.service.slug,
          hourlyRate: this.platformSettings.convertUsdAmount(Number(row.hourlyRate), currency),
        })),
      })),
      statusCounts,
      pagination: { page, limit, totalItems, totalPages: Math.ceil(totalItems / limit) },
    };
  }

  /** Counts behind the Tasker Management filter cards. */
  private async statusCounts() {
    const base: Prisma.UserWhereInput = { roles: { has: UserRole.Tasker }, deletedAt: null };
    const [awaitingReview, active, depositUnpaid, suspended, banned, rejected, incomplete] = await Promise.all([
      this.prisma.user.count({
        where: { ...base, taskerProfile: { is: { status: 'pending_approval' } }, onboardingStatus: { in: ['submitted', 'pending_review'] } },
      }),
      this.prisma.user.count({ where: { ...base, taskerProfile: { is: { status: 'active' } } } }),
      this.prisma.user.count({ where: { ...base, onboardingStatus: 'approved', taskerDeposit: { is: { status: 'pending' } } } }),
      this.prisma.user.count({ where: { ...base, taskerProfile: { is: { status: 'suspended' } } } }),
      this.prisma.user.count({ where: { ...base, taskerProfile: { is: { status: 'deactivated' } } } }),
      this.prisma.user.count({ where: { ...base, onboardingStatus: 'rejected' } }),
      this.prisma.user.count({ where: UNFINISHED_TASKER_WHERE }),
    ]);
    return { awaitingReview, active, depositUnpaid, suspended, banned, rejected, incomplete };
  }

  private async completionRatesFor(ids: number[]): Promise<Map<number, number>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.booking.groupBy({
      by: ['taskerId', 'status'],
      where: { taskerId: { in: ids }, status: { in: ['completed', 'cancelled'] }, ...NOT_CUSTOMER_NO_SHOW },
      _count: { _all: true },
    });
    const counts = new Map<number, { completed: number; cancelled: number }>();
    for (const row of rows) {
      const entry = counts.get(row.taskerId) ?? { completed: 0, cancelled: 0 };
      if (row.status === 'completed') entry.completed = row._count._all;
      else if (row.status === 'cancelled') entry.cancelled = row._count._all;
      counts.set(row.taskerId, entry);
    }
    return new Map(
      ids.map((id) => {
        const entry = counts.get(id) ?? { completed: 0, cancelled: 0 };
        return [id, percentage(entry.completed, entry.completed + entry.cancelled)];
      }),
    );
  }

  async details(taskerId: number) {
    const tasker = await this.prisma.user.findFirst({
      where: { id: taskerId, AND: [ANY_TASKER_WHERE] },
      include: {
        taskerProfile: true,
        userServices: { include: { service: true }, orderBy: { createdAt: 'asc' } },
        availability: { orderBy: [{ date: 'asc' }, { startTime: 'asc' }], take: 100 },
      },
    });
    if (!tasker) throw new NotFoundException('Tasker not found');

    const currency = await this.platformSettings.currencyContext();
    const [earnings, payouts, bookingStatus, complaints, auditRows] = await Promise.all([
      this.prisma.taskerWalletLedgerEntry.aggregate({
        where: { taskerId, kind: 'earning', status: 'settled' },
        _sum: { amount: true },
      }),
      this.prisma.taskerWithdrawal.aggregate({
        where: { taskerId, status: 'paid' },
        _sum: { amount: true },
      }),
      this.prisma.booking.groupBy({ by: ['status'], where: { taskerId }, _count: { _all: true } }),
      this.prisma.taskComplaint.count({
        where: { booking: { taskerId }, status: { notIn: ['resolved', 'dismissed', 'withdrawn'] } },
      }),
      this.prisma.adminAuditLog.findMany({
        where: { targetUserId: taskerId },
        include: { actor: { select: { id: true, firstName: true, lastName: true, email: true } } },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);

    return {
      tasker: this.mapTaskerRow(tasker),
      identity: {
        idType: tasker.idType,
        document: tasker.identityDocument,
        providerChecks: {
          backgroundCheck: null,
          insuranceVerification: null,
        },
        providerChecksReason:
          'No background-check or insurance-verification provider is integrated, so these values are intentionally null.',
      },
      serviceArea: {
        label: tasker.serviceAreaLabel,
        lat: tasker.serviceAreaLat === null ? null : Number(tasker.serviceAreaLat),
        lng: tasker.serviceAreaLng === null ? null : Number(tasker.serviceAreaLng),
        radiusKm: tasker.serviceAreaRadiusKm === null ? null : Number(tasker.serviceAreaRadiusKm),
        city: tasker.serviceAreaCity,
        area: tasker.serviceAreaArea,
      },
      services: tasker.userServices.map((item) => ({
        id: String(item.service.id),
        name: item.service.name ?? '',
        slug: item.service.slug ?? '',
        // Stored in canonical USD; shown in the platform currency like everywhere else.
        hourlyRate: this.platformSettings.convertUsdAmount(Number(item.hourlyRate), currency),
        yearsOfExperience: item.yearsOfExperience,
        description: item.description ?? '',
      })),
      publicProfile: {
        profilePicture: tasker.profilePicture ?? '',
        coverPhoto: tasker.coverPhoto ?? '',
        tagline: tasker.tagline ?? '',
        aboutMe: tasker.aboutMe ?? '',
        bio: tasker.bio ?? '',
        yearsOfExperience: tasker.yearsOfExperience,
      },
      deposit: await this.depositReviewState(taskerId),
      trustBadges: this.trustBadgesView(tasker.taskerProfile),
      availability: tasker.availability.map((slot) => ({
        id: String(slot.id),
        date: slot.date.toISOString().slice(0, 10),
        startTime: slot.startTime,
        endTime: slot.endTime,
        isBooked: slot.isBooked,
      })),
      verificationChecks: this.verificationChecks(
        tasker,
        tasker.userServices.length,
        tasker.availability.length,
      ),
      metrics: {
        totalSettledEarnings: money(earnings._sum.amount),
        totalPaidWithdrawals: money(payouts._sum.amount),
        activeDisputes: complaints,
        bookingsByStatus: bookingStatus.map((row) => ({
          status: row.status,
          count: row._count._all,
        })),
      },
      moderationHistory: auditRows.map((row) => ({
        id: row.id,
        action: row.action,
        reason: row.reason,
        metadata: row.metadata,
        actor: row.actor
          ? {
              id: String(row.actor.id),
              name: fullName(row.actor.firstName, row.actor.lastName),
              email: row.actor.email,
            }
          : null,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  async verify(actor: User, taskerId: number, dto: TaskerVerificationActionDto) {
    const tasker = await this.prisma.user.findFirst({
      where: { id: taskerId, AND: [ANY_TASKER_WHERE] },
      include: {
        taskerProfile: true,
        _count: { select: { userServices: true, availability: true } },
      },
    });
    if (!tasker) throw new NotFoundException('Tasker not found');

    const isAwaitingVerification =
      tasker.taskerProfile?.status === 'pending_approval' &&
      ['submitted', 'pending_review'].includes(tasker.onboardingStatus ?? '');
    if (!isAwaitingVerification) {
      throw new ConflictException('Tasker is not currently awaiting administrator verification');
    }

    if (dto.action === 'approve') {
      const checks = this.verificationChecks(
        tasker,
        tasker._count.userServices,
        tasker._count.availability,
      );
      const blocking = Object.entries(checks)
        .filter(([key, value]) => value === false && !ADVISORY_CHECKS.has(key))
        .map(([key]) => key);
      // The security deposit is no longer an approval prerequisite: the admin
      // approves first, then the Tasker pays it before taking bookings
      // (TaskerDepositsService.bookingBlocker). Creating the row now makes the
      // "pay your deposit" step visible to the Tasker right after approval.
      await this.deposits.forTasker(taskerId);
      if (blocking.length > 0) {
        const reasons = blocking.map((key) => APPROVAL_BLOCKER_LABELS[key] ?? key);
        throw new ConflictException({
          message:
            reasons.length === 1
              ? `This Tasker can't be approved yet: ${reasons[0]}.`
              : `This Tasker can't be approved yet: ${reasons.slice(0, -1).join(', ')} and ${reasons[reasons.length - 1]}.`,
          code: 'TASKER_APPROVAL_BLOCKED',
          blockers: blocking,
        });
      }
    } else if (!dto.reasonCode || !dto.reason?.trim()) {
      throw new BadRequestException('reasonCode and reason are required when rejecting a tasker');
    }

    const result = await this.prisma.$transaction(async (transaction) => {
      const updated = await transaction.user.update({
        where: { id: taskerId },
        data:
          dto.action === 'approve'
            ? { onboardingStatus: 'approved', isDocVerified: true }
            : { onboardingStatus: 'rejected', isDocVerified: false },
      });
      const profile = await transaction.taskerProfile.update({
        where: { userId: taskerId },
        data:
          dto.action === 'approve'
            ? { status: 'active', approvedAt: new Date(), rejectedAt: null, statusReason: null, statusReasonCode: null }
            : {
                status: 'rejected',
                rejectedAt: new Date(),
                approvedAt: null,
                statusReason: dto.reason?.trim() ?? dto.reasonCode ?? 'rejected',
                statusReasonCode: dto.reasonCode ?? null,
              },
      });

      if (dto.action === 'reject') {
        await this.sessions.revokeRole(taskerId, UserRole.Tasker, transaction);
      }
      await this.audit.record(
        {
          actorId: actor.id,
          targetUserId: taskerId,
          action: dto.action === 'approve' ? 'tasker_approved' : 'tasker_rejected',
          entityType: 'tasker',
          entityId: taskerId,
          reason: dto.reason,
          metadata: {
            reasonCode: dto.reasonCode ?? null,
            previousAccountStatus: tasker.taskerProfile?.status ?? tasker.accountStatus,
            previousOnboardingStatus: tasker.onboardingStatus,
            nextAccountStatus: profile.status,
            nextOnboardingStatus: updated.onboardingStatus,
          },
        },
        transaction,
      );
      await this.notifications.create(
        taskerId,
        {
          category: 'system',
          type:
            dto.action === 'approve'
              ? 'tasker_application_approved'
              : 'tasker_application_rejected',
          title:
            dto.action === 'approve'
              ? 'Tasker application approved'
              : 'Tasker application rejected',
          body:
            dto.action === 'approve'
              ? 'Your Latache tasker profile has been approved and is now active.'
              : (dto.reason?.trim() ?? 'Your Latache tasker application was not approved.'),
          entityType: 'tasker',
          entityId: String(taskerId),
        },
        transaction,
      );
      return { updated, profile };
    });

    if (dto.action === 'approve') {
      // First badge calculation happens at approval; afterwards the monthly job keeps it fresh.
      await this.trustBadges.refresh(taskerId).catch(() => undefined);
    }

    return {
      id: String(result.updated.id),
      accountStatus: result.profile.status,
      onboardingStatus: result.updated.onboardingStatus,
      isDocVerified: result.updated.isDocVerified,
      action: dto.action,
    };
  }

  async moderate(actor: User, taskerId: number, dto: AdminUserModerationDto) {
    const tasker = await this.requireTasker(taskerId);
    if (
      dto.action === 'ban' &&
      actor.role !== UserRole.SuperAdmin &&
      !actor.permissions.includes('taskers.ban')
    ) {
      throw new ForbiddenException('Missing required permission: taskers.ban');
    }
    if (dto.action !== 'reactivate' && !dto.reason?.trim()) {
      throw new BadRequestException('A reason is required when suspending or banning a tasker');
    }
    if (dto.action === 'suspend' && tasker.taskerProfile?.status === 'deactivated') {
      throw new ConflictException('A deactivated/banned tasker cannot be suspended');
    }
    if (dto.action === 'suspend' && tasker.taskerProfile?.status === 'suspended') {
      throw new ConflictException('Tasker is already suspended');
    }
    if (dto.action === 'ban' && tasker.taskerProfile?.status === 'deactivated') {
      throw new ConflictException('Tasker is already deactivated/banned');
    }
    if (dto.action === 'reactivate' && tasker.taskerProfile?.status === 'active') {
      throw new ConflictException('Tasker is already active');
    }
    if (
      dto.action === 'reactivate' &&
      tasker.taskerProfile?.status === 'deactivated' &&
      actor.role !== UserRole.SuperAdmin
    ) {
      throw new ForbiddenException(
        'Only the super administrator may reactivate a deactivated/banned tasker',
      );
    }
    if (dto.action === 'reactivate' && tasker.onboardingStatus !== 'approved') {
      throw new ConflictException(
        'Only an approved tasker can be reactivated; resolve verification first',
      );
    }

    const nextStatus =
      dto.action === 'suspend' ? 'suspended' : dto.action === 'ban' ? 'deactivated' : 'active';

    const updated = await this.prisma.$transaction(async (transaction) => {
      const changed = await transaction.taskerProfile.update({
        where: { userId: taskerId },
        data: {
          status: nextStatus,
          suspendedAt: nextStatus === 'suspended' ? new Date() : null,
          deactivatedAt: nextStatus === 'deactivated' ? new Date() : null,
          statusReason: nextStatus === 'active' ? null : dto.reason?.trim() ?? null,
        },
      });
      if (dto.action !== 'reactivate') {
        await this.sessions.revokeRole(taskerId, UserRole.Tasker, transaction);
      }
      await this.audit.record(
        {
          actorId: actor.id,
          targetUserId: taskerId,
          action: `tasker_${dto.action === 'ban' ? 'banned' : dto.action === 'suspend' ? 'suspended' : 'reactivated'}`,
          entityType: 'tasker',
          entityId: taskerId,
          reason: dto.reason,
          metadata: { previousStatus: tasker.taskerProfile?.status ?? tasker.accountStatus, nextStatus },
        },
        transaction,
      );
      await this.notifications.create(
        taskerId,
        {
          category: 'system',
          type: `account_${nextStatus}`,
          title:
            dto.action === 'reactivate'
              ? 'Tasker account reactivated'
              : dto.action === 'suspend'
                ? 'Tasker account suspended'
                : 'Your Tasker account has been closed',
          body: accountModerationBody(dto.action, dto.reason),
          templateParams: { reason: dto.reason?.trim() ?? '' },
          entityType: 'tasker',
          entityId: String(taskerId),
        },
        transaction,
      );
      return changed;
    });

    return {
      id: String(taskerId),
      accountStatus: updated.status,
      onboardingStatus: tasker.onboardingStatus,
      action: dto.action,
      sessionsRevoked: dto.action !== 'reactivate',
    };
  }

  async updateProfile(actor: User, taskerId: number, dto: AdminTaskerProfileUpdateDto) {
    if (
      dto.firstName === undefined &&
      dto.lastName === undefined &&
      dto.phoneCountryCode === undefined &&
      dto.phoneNumber === undefined
    ) {
      throw new BadRequestException('At least one field must be provided');
    }

    const tasker = await this.prisma.user.findFirst({
      where: { id: taskerId, AND: [ANY_TASKER_WHERE] },
    });
    if (!tasker) throw new NotFoundException('Tasker not found');

    const data: Prisma.UserUpdateInput = {
      ...(dto.firstName === undefined ? {} : { firstName: dto.firstName }),
      ...(dto.lastName === undefined ? {} : { lastName: dto.lastName }),
      ...(dto.phoneCountryCode === undefined ? {} : { phoneCountryCode: dto.phoneCountryCode }),
      ...(dto.phoneNumber === undefined ? {} : { phoneNumber: dto.phoneNumber }),
    };

    const updated = await this.prisma.$transaction(async (transaction) => {
      const changed = await transaction.user.update({
        where: { id: taskerId },
        data,
        include: { taskerProfile: true },
      });
      await this.audit.record(
        {
          actorId: actor.id,
          targetUserId: taskerId,
          action: 'tasker_profile_updated',
          entityType: 'tasker',
          entityId: taskerId,
          metadata: { fields: Object.keys(data) },
        },
        transaction,
      );
      return changed;
    });

    return { user: this.mapTaskerRow(updated) };
  }

  private mapTaskerRow(
    tasker: Prisma.UserGetPayload<{ include: { taskerProfile: true } }>,
  ) {
    return {
      id: String(tasker.id),
      taskerId: `TSK-${String(tasker.id).padStart(5, '0')}`,
      firstName: tasker.firstName ?? '',
      lastName: tasker.lastName ?? '',
      name: fullName(tasker.firstName, tasker.lastName),
      email: tasker.email,
      phoneCountryCode: tasker.phoneCountryCode ?? '',
      phoneNumber: tasker.phoneNumber ?? '',
      profilePicture: tasker.profilePicture ?? '',
      bio: tasker.bio ?? '',
      accountStatus: tasker.taskerProfile?.status ?? tasker.accountStatus,
      onboardingStatus: tasker.onboardingStatus,
      isVerified: tasker.isVerified,
      isDocVerified: tasker.isDocVerified,
      isElite: tasker.isElite,
      rating: Number(tasker.taskerProfile?.rating ?? tasker.rating),
      reviewsCount: tasker.taskerProfile?.reviewsCount ?? tasker.reviewsCount,
      reapplyCount: tasker.taskerProfile?.reapplyCount ?? 0,
      lastRejectedAt: tasker.taskerProfile?.lastRejectedAt?.toISOString() ?? null,
      lastRejectionReason: tasker.taskerProfile?.lastRejectionReason ?? null,
      lastRejectionReasonCode: tasker.taskerProfile?.lastRejectionReasonCode ?? null,
      completedTasks: tasker.completedTasks,
      submittedAt: tasker.submittedAt?.toISOString() ?? null,
      joinedAt: tasker.createdAt.toISOString(),
    };
  }

  /** `required: false` means the deposit is switched off: "paid" would be misleading there. */
  private async depositReviewState(taskerId: number): Promise<{ paid: boolean; required: boolean }> {
    const { required } = await this.deposits.forTasker(taskerId);
    return { paid: (await this.deposits.approvalBlocker(taskerId)) === null, required };
  }

  private trustBadgesView(
    profile: {
      trustBadges: unknown;
      trustBadgesOverride: unknown;
      trustBadgesComputedAt: Date | null;
      responseTimeMinutes: number | null;
    } | null,
  ) {
    return {
      computed: sanitizeTrustBadges(profile?.trustBadges),
      override: Array.isArray(profile?.trustBadgesOverride)
        ? sanitizeTrustBadges(profile?.trustBadgesOverride)
        : null,
      computedAt: profile?.trustBadgesComputedAt?.toISOString() ?? null,
      responseTimeMinutes: profile?.responseTimeMinutes ?? null,
    };
  }

  /** Recalculate now (admin "Refresh" button) and return the admin view. */
  async refreshTrustBadges(taskerId: number) {
    await this.requireTasker(taskerId);
    await this.trustBadges.refresh(taskerId);
    const profile = await this.prisma.taskerProfile.findUnique({ where: { userId: taskerId } });
    return this.trustBadgesView(profile);
  }

  /** null clears the override so the computed badges show again. */
  async setTrustBadgesOverride(actor: User, taskerId: number, override: TrustBadge[] | null) {
    await this.requireTasker(taskerId);
    const clean = override === null ? null : sanitizeTrustBadges(override);
    const profile = await this.prisma.$transaction(async (transaction) => {
      const updated = await transaction.taskerProfile.update({
        where: { userId: taskerId },
        data: { trustBadgesOverride: clean === null ? Prisma.DbNull : (clean as unknown as Prisma.InputJsonValue) },
      });
      await this.audit.record(
        {
          actorId: actor.id,
          targetUserId: taskerId,
          action: 'tasker_trust_badges_updated',
          entityType: 'tasker',
          entityId: taskerId,
          metadata: { override: clean as unknown as Prisma.InputJsonValue },
        },
        transaction,
      );
      return updated;
    });
    return this.trustBadgesView(profile);
  }

  private verificationChecks(
    tasker: {
      isVerified: boolean;
      profilePicture?: string | null;
      identityDocument: unknown;
      idType: string | null;
      serviceAreaLat: Prisma.Decimal | null;
      serviceAreaLng: Prisma.Decimal | null;
      serviceAreaRadiusKm: Prisma.Decimal | null;
    },
    serviceCount: number,
    availabilityCount: number,
  ) {
    return {
      emailVerified: tasker.isVerified,
      profilePhotoPresent: Boolean(tasker.profilePicture?.trim()),
      identityDocumentPresent: Boolean(tasker.idType && tasker.identityDocument),
      servicesConfigured: serviceCount > 0,
      availabilityConfigured: availabilityCount > 0,
      serviceAreaConfigured:
        tasker.serviceAreaLat !== null &&
        tasker.serviceAreaLng !== null &&
        tasker.serviceAreaRadiusKm !== null,
    };
  }

  private async requireTasker(taskerId: number) {
    const tasker = await this.prisma.user.findFirst({
      where: { id: taskerId, roles: { has: UserRole.Tasker }, deletedAt: null, taskerProfile: { isNot: null } },
      include: { taskerProfile: true },
    });
    if (!tasker) throw new NotFoundException('Tasker not found');
    return tasker;
  }
}
