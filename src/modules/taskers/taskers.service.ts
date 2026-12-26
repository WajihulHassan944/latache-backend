import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { TASKER_ONBOARDING_STEPS, type TaskerOnboardingStep } from './onboarding-progress.util';
import { UserRole } from '../../common/enums/user-role.enum';
import { hasUserRole } from '../../common/utils/user-role.util';
import { dateOnlyFromDate, dateOnlyToDate, todayDateOnly, zonedNow } from '../../common/utils/date.util';
import { validateAvailabilitySlots } from '../../common/utils/availability.util';
import { parseTimeToMinutes, rangesOverlap } from '../../common/utils/time.util';
import { PrismaService } from '../../database/prisma.service';
import { Prisma, type User } from '../../generated/prisma/client';
import type { SavedLocation } from './discovery-location.util';
import { ListTaskersQueryDto } from './dto/list-taskers-query.dto';
import { PublicTaskerReviewsQueryDto } from './dto/public-tasker-reviews-query.dto';
import { ReviewsService } from '../reviews/reviews.service';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import { UploadsService } from '../uploads/uploads.service';
import { IdentityFileSide, SubmitOnboardingDto } from './dto/submit-onboarding.dto';
import { IdentityType } from '../../common/enums/identity-type.enum';
import { TaskersRepository } from './taskers.repository';
import { AdminAlertsService } from '../admin-alerts/admin-alerts.service';

@Injectable()
export class TaskersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: TaskersRepository,
    private readonly reviews: ReviewsService,
    private readonly platformSettings: PlatformSettingsService,
    private readonly uploads: UploadsService,
    private readonly alerts: AdminAlertsService,
  ) {}

  async submitOnboarding(user: User, dto: SubmitOnboardingDto) {
    const userId = user.id;
    validateAvailabilitySlots(dto.availability);
    const requestedSlugs = dto.services.map((service) => service.slug);
    const duplicates = requestedSlugs.filter(
      (slug, index) => requestedSlugs.indexOf(slug) !== index,
    );
    if (duplicates.length) {
      throw new BadRequestException(
        `Duplicate service(s) in request: ${[...new Set(duplicates)].join(', ')}`,
      );
    }

    // Verified up front (outside the transaction, since it calls out to
    // Cloudinary) so identityDocument always stores the server-confirmed
    // publicId/secureUrl rather than trusting the client's copy verbatim.
    const verifiedDocument = await this.verifyIdentityFiles(user, dto);

    const submittedAt = new Date();
    const submission = await this.prisma.$transaction(async (transaction) => {
      const lockedUsers = await transaction.$queryRaw<Array<{ id: number }>>`
        SELECT "id" FROM "Users" WHERE "id" = ${userId} FOR UPDATE
      `;
      if (lockedUsers.length === 0) throw new NotFoundException('User not found');
      const user = await transaction.user.findUnique({ where: { id: userId } });
      if (!user) throw new NotFoundException('User not found');
      if (!hasUserRole(user, UserRole.Tasker)) {
        throw new ForbiddenException('Only taskers can submit onboarding applications');
      }

      const initialServiceRecords = await this.repository.findServicesBySlugs(
        requestedSlugs,
        transaction,
      );
      const serviceIds = [...new Set(initialServiceRecords.map((service) => service.id))].sort(
        (left, right) => left - right,
      );
      if (serviceIds.length) {
        await transaction.$queryRaw(
          Prisma.sql`SELECT "id" FROM "Services" WHERE "id" IN (${Prisma.join(
            serviceIds,
          )}) ORDER BY "id" FOR SHARE`,
        );
      }
      const serviceRecords = await this.repository.findServicesBySlugs(requestedSlugs, transaction);
      const currency = await this.platformSettings.currencyContext(transaction);
      const serviceBySlug = new Map(
        serviceRecords.filter((service) => service.slug).map((service) => [service.slug as string, service]),
      );
      const canonicalRateBySlug = new Map<string, number>();
      for (const requested of dto.services) {
        const service = serviceBySlug.get(requested.slug);
        if (!service) continue;
        const canonicalRate = this.platformSettings.convertPlatformAmountToUsd(
          requested.hourlyRate,
          currency,
        );
        const minimum = Number(service.minHourlyRateUsd);
        const maximum = Number(service.maxHourlyRateUsd);
        if (canonicalRate < minimum || canonicalRate > maximum) {
          throw new BadRequestException({
            code: 'TASKER_RATE_OUT_OF_SERVICE_RANGE',
            message: `Rate for ${requested.slug} must be between ${currency.symbol}${this.platformSettings.convertUsdAmount(minimum, currency)} and ${currency.symbol}${this.platformSettings.convertUsdAmount(maximum, currency)}.`,
            serviceSlug: requested.slug,
            minimumHourlyRate: this.platformSettings.convertUsdAmount(minimum, currency),
            maximumHourlyRate: this.platformSettings.convertUsdAmount(maximum, currency),
            currency: currency.code,
          });
        }
        canonicalRateBySlug.set(requested.slug, canonicalRate);
      }
      const serviceIdBySlug = new Map<string, number>();
      for (const service of serviceRecords) {
        if (service.slug && !serviceIdBySlug.has(service.slug)) {
          serviceIdBySlug.set(service.slug, service.id);
        }
      }
      const missingSlugs = requestedSlugs.filter((slug) => !serviceIdBySlug.has(slug));
      if (missingSlugs.length) {
        throw new BadRequestException(`Unknown service(s): ${missingSlugs.join(', ')}`);
      }

      await transaction.$queryRaw`
        SELECT "id" FROM "UserAvailabilities" WHERE "userId" = ${userId} FOR UPDATE
      `;
      const existingSlots = await transaction.userAvailability.findMany({
        where: { userId },
      });
      const existingIds = existingSlots.map((slot) => slot.id);
      const referencedBookings = existingIds.length
        ? await transaction.booking.findMany({
            where: { availabilityId: { in: existingIds } },
            select: { availabilityId: true },
          })
        : [];
      const referencedIds = new Set(referencedBookings.map((booking) => booking.availabilityId));
      const today = todayDateOnly();
      const preserved = existingSlots.filter((slot) => {
        const date = dateOnlyFromDate(slot.date);
        return slot.isBooked || referencedIds.has(slot.id) || date <= today;
      });

      const requestedToCreate = dto.availability.filter((requested) => {
        const exactPreserved = preserved.find(
          (slot) =>
            dateOnlyFromDate(slot.date) === requested.date &&
            parseTimeToMinutes(slot.startTime) === parseTimeToMinutes(requested.startTime) &&
            parseTimeToMinutes(slot.endTime) === parseTimeToMinutes(requested.endTime),
        );
        if (exactPreserved) return false;

        const conflicting = preserved.find(
          (slot) =>
            dateOnlyFromDate(slot.date) === requested.date && rangesOverlap(slot, requested),
        );
        if (conflicting) {
          throw new ConflictException(
            `Availability ${requested.date} ${requested.startTime}-${requested.endTime} overlaps an existing booked or historical slot`,
          );
        }
        return true;
      });

      const deletableIds = existingSlots
        .filter((slot) => {
          const date = dateOnlyFromDate(slot.date);
          return date > today && !slot.isBooked && !referencedIds.has(slot.id);
        })
        .map((slot) => slot.id);
      if (deletableIds.length) {
        await transaction.userAvailability.deleteMany({
          where: { id: { in: deletableIds } },
        });
      }
      if (requestedToCreate.length) {
        await transaction.userAvailability.createMany({
          data: requestedToCreate.map((slot) => ({
            userId,
            date: dateOnlyToDate(slot.date),
            startTime: slot.startTime,
            endTime: slot.endTime,
          })),
        });
      }

      await transaction.userService.deleteMany({ where: { userId } });
      await transaction.userService.createMany({
        data: dto.services.map((service) => ({
          userId,
          serviceId: serviceIdBySlug.get(service.slug) as number,
          hourlyRate: (canonicalRateBySlug.get(service.slug) as number).toFixed(6),
          yearsOfExperience: service.yearsOfExperience ?? dto.yearsOfExperience,
          description: service.description?.trim() || null,
        })),
      });

      const existingProfile = await transaction.taskerProfile.findUnique({ where: { userId } });
      const isResubmissionAfterRejection = existingProfile?.status === 'rejected';

      await transaction.taskerProfile.upsert({
        where: { userId },
        create: { userId, status: 'pending_approval' },
        update: {
          status: 'pending_approval',
          rejectedAt: null,
          statusReason: null,
          statusReasonCode: null,
          ...(isResubmissionAfterRejection
            ? {
                lastRejectedAt: existingProfile.rejectedAt,
                lastRejectionReason: existingProfile.statusReason,
                lastRejectionReasonCode: existingProfile.statusReasonCode,
                reapplyCount: { increment: 1 },
              }
            : {}),
        },
      });

      await transaction.user.update({
        where: { id: userId },
        data: {
          yearsOfExperience: dto.yearsOfExperience,
          bio: dto.bio,
          idType: dto.identity.idType,
          identityDocument: verifiedDocument
            ? (verifiedDocument as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
          serviceAreaLabel: dto.serviceArea.label,
          serviceAreaLat: dto.serviceArea.lat,
          serviceAreaLng: dto.serviceArea.lng,
          serviceAreaRadiusKm: dto.serviceArea.radiusKm,
          serviceAreaCity: dto.serviceArea.city ?? null,
          serviceAreaArea: dto.serviceArea.area ?? null,
          ...(dto.profile
            ? {
                profilePicture: dto.profile.profilePhoto,
                coverPhoto: dto.profile.coverPhoto ?? null,
                tagline: dto.profile.tagline.trim(),
                aboutMe: dto.profile.aboutMe.trim(),
              }
            : {}),
          onboardingStatus: 'pending_review',
          submittedAt,
        },
      });

      return {
        isResubmission: isResubmissionAfterRejection,
        reapplyCount: isResubmissionAfterRejection ? (existingProfile.reapplyCount ?? 0) + 1 : 0,
        // A pending Tasker editing an application that is already in the
        // queue is not a new arrival; only first submissions and
        // resubmissions after a rejection raise an alert.
        isNewArrival: existingProfile?.status !== 'pending_approval' || user.onboardingStatus !== 'pending_review',
        name: [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.email || `Tasker #${userId}`,
      };
    });

    if (submission.isResubmission || submission.isNewArrival) {
      await this.alerts.raise({
        type: submission.isResubmission ? 'tasker.application_resubmitted' : 'tasker.application_submitted',
        severity: submission.isResubmission ? 'warning' : 'info',
        title: submission.isResubmission
          ? `Resubmitted after rejection: ${submission.name}`
          : `New Tasker application: ${submission.name}`,
        body: submission.isResubmission
          ? `This Tasker was rejected and has sent an updated application${submission.reapplyCount > 1 ? ` (resubmission #${submission.reapplyCount})` : ''}. Review it again.`
          : 'A new Tasker application is waiting for review.',
        link: `/admin/tasker-management/review/${userId}`,
        entityType: 'tasker',
        entityId: userId.toString(),
      });
    }

    return {
      taskerId: userId.toString(),
      status: 'pending_review',
      submittedAt: submittedAt.toISOString(),
    };
  }

  /**
   * Verifies every uploaded identity page against Cloudinary. The stored JSON
   * keeps the first page's fields at the top level (what older readers and
   * the mobile apps expect) and lists every page under `files`.
   * An ID card, passport or residency permit needs a front and a back side;
   * that rule applies when the client sends `documents` (the web onboarding).
   * Clients that still send a single `document` keep working unchanged.
   */
  private async verifyIdentityFiles(user: User, dto: SubmitOnboardingDto) {
    const files = dto.identity.documents;
    if (!files?.length) {
      return dto.identity.document
        ? this.uploads.verifyTaskerIdentityDocument(user, {
            publicId: dto.identity.document.publicId,
            secureUrl: dto.identity.document.secureUrl,
            mimeType: dto.identity.document.type,
            originalFileName: dto.identity.document.name,
          })
        : null;
    }

    if (dto.identity.idType !== IdentityType.ElectricityBill) {
      const sides = new Set(files.map((file) => file.side));
      if (!sides.has(IdentityFileSide.Front) || !sides.has(IdentityFileSide.Back)) {
        throw new BadRequestException({
          code: 'IDENTITY_FRONT_AND_BACK_REQUIRED',
          message: 'Please upload both the front and the back of your document.',
        });
      }
    }

    const verified = [];
    for (const file of files) {
      const reference = await this.uploads.verifyTaskerIdentityDocument(user, {
        publicId: file.publicId,
        secureUrl: file.secureUrl,
        mimeType: file.type,
        originalFileName: file.name,
      });
      verified.push({ ...reference, side: file.side });
    }
    const order = { front: 0, back: 1, page: 2 } as const;
    verified.sort((left, right) => order[left.side] - order[right.side]);
    return { ...verified[0], files: verified };
  }

  /**
   * The Tasker's own submitted application, shaped like the web onboarding
   * draft, so a rejected (or pending) Tasker can reopen the wizard with every
   * answer filled in and change only what the admin asked for.
   */
  async recordOnboardingProgress(user: User, step: TaskerOnboardingStep): Promise<void> {
    // Only while the application is unsubmitted: verified sign-ups have the
    // tasker role and a null onboardingStatus until they submit.
    const row = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { onboardingStatus: true, onboardingStep: true, roles: true, taskerProfile: { select: { status: true } } },
    });
    if (!row || (row.taskerProfile && row.taskerProfile.status !== 'pending_approval')) return;
    const unfinished =
      row.onboardingStatus === 'pending_tasker_verification' ||
      (row.onboardingStatus === null && row.roles.includes(UserRole.Tasker));
    if (!unfinished) return;
    const current = TASKER_ONBOARDING_STEPS.indexOf(row.onboardingStep as TaskerOnboardingStep);
    const next = TASKER_ONBOARDING_STEPS.indexOf(step);
    await this.prisma.user.update({
      where: { id: user.id },
      // Going back a step still counts as activity, but never lowers progress.
      data: next > current ? { onboardingStep: step, onboardingStepAt: new Date() } : { onboardingStepAt: new Date() },
    });
  }

  async myApplication(userId: number) {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, roles: { has: UserRole.Tasker }, deletedAt: null },
      include: {
        taskerProfile: { select: { status: true, statusReason: true, statusReasonCode: true } },
        userServices: { include: { service: { select: { slug: true } } } },
      },
    });
    if (!user) throw new NotFoundException('Tasker not found');
    const today = zonedNow().date;
    const [availability, currency] = await Promise.all([
      this.prisma.userAvailability.findMany({
        where: { userId, isBooked: false, isCustom: false, date: { gte: dateOnlyToDate(today) } },
        orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
        select: { date: true, startTime: true, endTime: true },
      }),
      this.platformSettings.currencyContext(),
    ]);
    type StoredFile = {
      publicId?: string;
      secureUrl?: string;
      resourceType?: string;
      mimeType?: string;
      originalFileName?: string;
      bytes?: number;
      side?: string;
    };
    const stored = (user.identityDocument ?? null) as (StoredFile & { files?: StoredFile[] }) | null;
    const storedFiles = stored?.files?.length ? stored.files : stored?.publicId ? [{ ...stored, side: 'front' }] : [];
    const isRejected = user.onboardingStatus === 'rejected';
    return {
      onboardingStatus: user.onboardingStatus,
      rejectionReason: isRejected ? (user.taskerProfile?.statusReason ?? null) : null,
      rejectionReasonCode: isRejected ? (user.taskerProfile?.statusReasonCode ?? null) : null,
      yearsOfExperience: user.yearsOfExperience,
      bio: user.bio ?? '',
      aboutMe: user.aboutMe ?? '',
      tagline: user.tagline ?? '',
      profilePhoto: user.profilePicture ?? null,
      coverPhoto: user.coverPhoto ?? null,
      services: user.userServices
        .filter((row) => row.service.slug)
        .map((row) => ({
          slug: row.service.slug as string,
          hourlyRate: this.platformSettings.convertUsdAmount(Number(row.hourlyRate), currency),
          yearsOfExperience: row.yearsOfExperience,
          description: row.description ?? '',
        })),
      serviceArea:
        user.serviceAreaLat !== null && user.serviceAreaLng !== null
          ? {
              label: user.serviceAreaLabel ?? '',
              lat: Number(user.serviceAreaLat),
              lng: Number(user.serviceAreaLng),
              radiusKm: Number(user.serviceAreaRadiusKm ?? 20),
              city: user.serviceAreaCity ?? undefined,
              area: user.serviceAreaArea ?? undefined,
            }
          : null,
      availability: availability.map((slot) => ({
        date: dateOnlyFromDate(slot.date),
        startTime: slot.startTime,
        endTime: slot.endTime,
      })),
      identity: {
        idType: user.idType,
        files: storedFiles
          .filter((file) => file.publicId && file.secureUrl)
          .map((file) => ({
            side: file.side ?? 'front',
            publicId: file.publicId as string,
            secureUrl: file.secureUrl as string,
            name: file.originalFileName ?? 'document',
            size: file.bytes ?? 0,
            type: file.mimeType ?? 'image/jpeg',
            resourceType: file.resourceType ?? null,
          })),
      },
    };
  }

  async list(
    query: ListTaskersQueryDto,
    locale: string,
    savedLocation: SavedLocation | null = null,
  ) {
    try {
      const effectiveQuery = { ...query };
      // Precedence: incoming lat+lng first; otherwise fall back to the
      // caller's saved location. A request with only one of lat/lng is left
      // untouched so the LAT_LNG_PAIR_REQUIRED check below still rejects it
      // with a 400 instead of silently substituting the saved coordinates.
      if (effectiveQuery.lat === undefined && effectiveQuery.lng === undefined && savedLocation) {
        effectiveQuery.lat = savedLocation.lat;
        effectiveQuery.lng = savedLocation.lng;
      }
      if (effectiveQuery.lat !== undefined && effectiveQuery.lng !== undefined) {
        const policy = await this.platformSettings.serviceRadiusPolicy();
        if (policy.enforcementEnabled !== false) {
          const maximum = Number(policy.maximumRadiusKm ?? 500);
          const minimum = Number(policy.minimumRadiusKm ?? 0.1);
          const fallback = Number(policy.defaultRadiusKm ?? 20);
          if (query.radius !== undefined && (query.radius < minimum || query.radius > maximum)) {
            throw new BadRequestException(`radius must be between ${minimum} and ${maximum} km`);
          }
          effectiveQuery.radius = query.radius ?? fallback;
        }
      }
      if ((effectiveQuery.startTime !== undefined || effectiveQuery.endTime !== undefined) && !effectiveQuery.date) {
        throw new BadRequestException('date is required when filtering Taskers by availability time');
      }
      if (effectiveQuery.endTime !== undefined && effectiveQuery.startTime === undefined) {
        throw new BadRequestException('startTime is required when endTime is provided');
      }
      if (effectiveQuery.startTime !== undefined && effectiveQuery.endTime !== undefined) {
        const start = parseTimeToMinutes(effectiveQuery.startTime);
        const end = parseTimeToMinutes(effectiveQuery.endTime);
        if (start === null || end === null || start >= end) {
          throw new BadRequestException('endTime must be after startTime');
        }
      }
      const currency = await this.platformSettings.currencyContext();
      if (effectiveQuery.minPrice !== undefined) {
        effectiveQuery.minPrice = this.platformSettings.convertPlatformAmountToUsd(
          effectiveQuery.minPrice,
          currency,
        );
      }
      if (effectiveQuery.maxPrice !== undefined) {
        effectiveQuery.maxPrice = this.platformSettings.convertPlatformAmountToUsd(
          effectiveQuery.maxPrice,
          currency,
        );
      }
      const financePolicy = await this.platformSettings.taskerFinancePolicy();
      const requireDeposit = financePolicy.signupDepositEnabled && financePolicy.signupDepositAmount > 0;
      const result = await this.repository.list(effectiveQuery, locale, requireDeposit);
      const fees = await this.platformSettings.listedServiceFeePercents(
        result.items.map((item) => Number(item.id)),
      );
      return {
        ...result,
        currency: { code: currency.code, symbol: currency.symbol, market: currency.market },
        items: result.items.map((item) => ({
          ...item,
          pricePerHour: this.platformSettings.convertUsdAmount(item.pricePerHour, currency),
          serviceFeePercent: fees.get(Number(item.id)) ?? null,
        })),
      };
    } catch (error) {
      if (error instanceof Error && error.message === 'LAT_LNG_PAIR_REQUIRED') {
        throw new BadRequestException('lat and lng must be provided together');
      }
      if (error instanceof Error && error.message === 'INVALID_PRICE_RANGE') {
        throw new BadRequestException('minPrice must be less than or equal to maxPrice');
      }
      if (error instanceof Error && error.message === 'INVALID_RATING_RANGE') {
        throw new BadRequestException('minRating must be less than or equal to maxRating');
      }
      if (error instanceof Error && error.message === 'NEAREST_SORT_REQUIRES_LOCATION') {
        throw new BadRequestException('sort=nearest requires both lat and lng');
      }
      throw error;
    }
  }

  async getById(id: number, serviceSlug: string | undefined, locale: string) {
    const [tasker, currency] = await Promise.all([
      this.repository.getById(id, serviceSlug, locale),
      this.platformSettings.currencyContext(),
    ]);
    if (!tasker) throw new NotFoundException('Tasker not found');
    const fees = await this.platformSettings.listedServiceFeePercents([id]);
    return {
      ...tasker,
      serviceFeePercent: fees.get(id) ?? null,
      pricePerHour: this.platformSettings.convertUsdAmount(tasker.pricePerHour, currency),
      services: tasker.services.map((service) => ({
        ...service,
        hourlyRate: this.platformSettings.convertUsdAmount(service.hourlyRate, currency),
      })),
      currency: { code: currency.code, symbol: currency.symbol, market: currency.market },
    };
  }

  async getPublicReviews(id: number, query: PublicTaskerReviewsQueryDto) {
    const tasker = await this.prisma.user.findFirst({
      where: { id, roles: { has: UserRole.Tasker }, deletedAt: null, accountStatus: 'active', onboardingStatus: 'approved', taskerProfile: { is: { status: 'active' } } },
      select: { id: true },
    });
    if (!tasker) throw new NotFoundException('Tasker not found');
    return this.reviews.list(id, UserRole.Tasker, {
      view: 'received',
      rating: query.rating,
      page: query.page,
      limit: query.limit,
    });
  }

  async getAvailability(id: number) {
    const availability = await this.repository.getAvailability(id);
    if (!availability) throw new NotFoundException('Tasker not found');
    return availability;
  }
}
