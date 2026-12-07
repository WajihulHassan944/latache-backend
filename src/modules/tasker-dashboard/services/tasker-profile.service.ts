import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { UserRole } from '../../../common/enums/user-role.enum';
import { validateAvailabilitySlots } from '../../../common/utils/availability.util';
import { dateOnlyFromDate, dateOnlyToDate, todayDateOnly } from '../../../common/utils/date.util';
import { rangesOverlap, to12Hour, to24Hour } from '../../../common/utils/time.util';
import { AuthSessionsRepository } from '../../auth/repositories/auth-sessions.repository';
import { PrismaService } from '../../../database/prisma.service';
import type { Prisma, Service } from '../../../generated/prisma/client';
import type {
  TaskerAvailabilitySlotView,
  TaskerBusinessProfileView,
  TaskerPersonalProfileView,
  TaskerSkillView,
} from '../tasker-dashboard.contracts';
import { TASKER_BOOKING_STATUS, WITHDRAWAL_STATUS } from '../tasker-dashboard.constants';
import { PlatformSettingsService } from '../../platform-settings/platform-settings.service';
import type { PlatformCurrencyContext } from '../../platform-settings/platform-settings.types';
import { ResponseLocalizationService } from '../../localization/response-localization.service';
import type {
  ActivateTaskerSkillDto,
  AddTaskerAvailabilityDto,
  UpdateTaskerBusinessProfileDto,
  UpdateTaskerPersonalProfileDto,
  UpdateTaskerSkillDto,
} from '../dto';

const ACTIVE_TASK_STATUSES = [
  TASKER_BOOKING_STATUS.Pending,
  TASKER_BOOKING_STATUS.Confirmed,
  TASKER_BOOKING_STATUS.EnRoute,
  TASKER_BOOKING_STATUS.Arrived,
  TASKER_BOOKING_STATUS.InProgress,
  TASKER_BOOKING_STATUS.AwaitingCustomerApproval,
] as const;

import { NameChangesService } from '../../name-changes/name-changes.service';

@Injectable()
export class TaskerProfileService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: AuthSessionsRepository,
    private readonly platformSettings: PlatformSettingsService,
    private readonly responseLocalization: ResponseLocalizationService,
    private readonly nameChanges: NameChangesService,
  ) {}

  async personal(taskerId: number): Promise<TaskerPersonalProfileView> {
    const user = await this.requireTasker(taskerId);
    return { ...this.personalView(user), pendingNameChange: await this.nameChanges.pendingFor(taskerId) };
  }

  async updatePersonal(
    taskerId: number,
    dto: UpdateTaskerPersonalProfileDto,
  ): Promise<TaskerPersonalProfileView> {
    await this.requireTasker(taskerId);
    // Logged; once approved, a new name waits for admin approval (old name stays live).
    const name = await this.nameChanges.intercept(taskerId, { firstName: dto.firstName, lastName: dto.lastName });
    const updated = await this.prisma.user.update({
      where: { id: taskerId },
      data: {
        ...(name.apply.firstName != null ? { firstName: name.apply.firstName } : {}),
        ...(name.apply.lastName != null ? { lastName: name.apply.lastName } : {}),
        ...(dto.phoneCountryCode !== undefined ? { phoneCountryCode: dto.phoneCountryCode } : {}),
        ...(dto.phoneNumber !== undefined ? { phoneNumber: dto.phoneNumber } : {}),
        ...(dto.bio !== undefined ? { bio: dto.bio } : {}),
        ...(dto.profilePicture !== undefined ? { profilePicture: dto.profilePicture } : {}),
        ...(dto.tagline !== undefined ? { tagline: dto.tagline || null } : {}),
        ...(dto.aboutMe !== undefined ? { aboutMe: dto.aboutMe || null } : {}),
        ...(dto.coverPhoto !== undefined ? { coverPhoto: dto.coverPhoto || null } : {}),
      },
    });
    return { ...this.personalView(updated), pendingNameChange: await this.nameChanges.pendingFor(taskerId) };
  }

  async business(taskerId: number, locale: string): Promise<TaskerBusinessProfileView> {
    const user = await this.requireTasker(taskerId);
    const skills = await this.listSkills(taskerId, locale);
    return this.businessView(user, skills);
  }

  async updateBusiness(
    taskerId: number,
    dto: UpdateTaskerBusinessProfileDto,
    locale: string,
  ): Promise<TaskerBusinessProfileView> {
    await this.requireTasker(taskerId);
    const hasLat = dto.serviceAreaLat !== undefined;
    const hasLng = dto.serviceAreaLng !== undefined;
    if (hasLat !== hasLng) {
      throw new BadRequestException('serviceAreaLat and serviceAreaLng must be updated together');
    }

    const updated = await this.prisma.user.update({
      where: { id: taskerId },
      data: {
        ...(dto.yearsOfExperience !== undefined
          ? { yearsOfExperience: dto.yearsOfExperience }
          : {}),
        ...(dto.serviceAreaArea !== undefined ? { serviceAreaArea: dto.serviceAreaArea } : {}),
        ...(dto.serviceAreaCity !== undefined ? { serviceAreaCity: dto.serviceAreaCity } : {}),
        ...(dto.serviceAreaLabel !== undefined ? { serviceAreaLabel: dto.serviceAreaLabel } : {}),
        ...(dto.serviceAreaLat !== undefined ? { serviceAreaLat: dto.serviceAreaLat } : {}),
        ...(dto.serviceAreaLng !== undefined ? { serviceAreaLng: dto.serviceAreaLng } : {}),
        ...(dto.serviceAreaRadiusKm !== undefined
          ? { serviceAreaRadiusKm: dto.serviceAreaRadiusKm }
          : {}),
        ...(dto.isProfilePublic !== undefined ? { isProfilePublic: dto.isProfilePublic } : {}),
        ...(dto.workImages !== undefined ? { workImages: dto.workImages } : {}),
        ...(dto.tagline !== undefined ? { tagline: dto.tagline || null } : {}),
        ...(dto.aboutMe !== undefined ? { aboutMe: dto.aboutMe || null } : {}),
        ...(dto.coverPhoto !== undefined ? { coverPhoto: dto.coverPhoto || null } : {}),
      },
    });
    return this.businessView(updated, await this.listSkills(taskerId, locale));
  }

  async listSkills(taskerId: number, locale: string): Promise<TaskerSkillView[]> {
    await this.requireTasker(taskerId);
    const [catalogue, active, currency] = await Promise.all([
      this.prisma.service.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.userService.findMany({ where: { userId: taskerId } }),
      this.platformSettings.currencyContext(),
    ]);
    const byService = new Map(active.map((row) => [row.serviceId, row]));
    const nameMap = await this.responseLocalization.resolveServiceNames(
      catalogue.map((service) => service.id),
      locale,
    );
    return catalogue.map((service) =>
      this.skillView(
        service,
        byService.get(service.id)?.hourlyRate ?? null,
        currency,
        nameMap.get(service.id) ?? service.name ?? '',
        byService.get(service.id)?.yearsOfExperience ?? null,
        byService.get(service.id)?.description ?? null,
      ),
    );
  }

  async activateSkill(
    taskerId: number,
    dto: ActivateTaskerSkillDto,
    locale: string,
  ): Promise<TaskerSkillView> {
    await this.requireTasker(taskerId);
    const result = await this.prisma.$transaction(async (transaction) => {
      const candidate = await transaction.service.findFirst({
        where: { slug: dto.serviceSlug, isActive: true },
        select: { id: true },
      });
      if (!candidate) throw new NotFoundException('Service not found');

      await transaction.$queryRaw`
        SELECT "id" FROM "Services" WHERE "id" = ${candidate.id} FOR SHARE
      `;
      const service = await transaction.service.findFirst({
        where: { id: candidate.id, isActive: true },
      });
      if (!service) throw new NotFoundException('Service not found');

      const currency = await this.platformSettings.currencyContext(transaction);
      const canonicalRate = this.canonicalTaskerRate(dto.hourlyRate, service, currency);
      const selected = await transaction.userService.upsert({
        where: {
          userId_serviceId: { userId: taskerId, serviceId: service.id },
        },
        create: {
          userId: taskerId,
          serviceId: service.id,
          hourlyRate: canonicalRate.toFixed(6),
          yearsOfExperience: dto.yearsOfExperience ?? null,
          description: dto.description?.trim() || null,
        },
        update: {
          hourlyRate: canonicalRate.toFixed(6),
          ...(dto.yearsOfExperience !== undefined
            ? { yearsOfExperience: dto.yearsOfExperience }
            : {}),
          ...(dto.description !== undefined ? { description: dto.description.trim() || null } : {}),
        },
      });
      await this.syncTaskerSkillSnapshot(taskerId, transaction);
      return { selected, service, currency };
    });

    const serviceName = await this.responseLocalization.resolveServiceName(
      result.service.id,
      locale,
    );
    return this.skillView(
      result.service,
      result.selected.hourlyRate,
      result.currency,
      serviceName,
      result.selected.yearsOfExperience,
      result.selected.description,
    );
  }

  async updateSkill(
    taskerId: number,
    serviceId: number,
    dto: UpdateTaskerSkillDto,
    locale: string,
  ): Promise<TaskerSkillView> {
    await this.requireTasker(taskerId);
    const result = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT "id" FROM "Services" WHERE "id" = ${serviceId} FOR SHARE
      `;
      const existing = await transaction.userService.findUnique({
        where: { userId_serviceId: { userId: taskerId, serviceId } },
        include: { service: true },
      });
      if (!existing || !existing.service.isActive) {
        throw new NotFoundException('Active skill not found');
      }
      const currency = await this.platformSettings.currencyContext(transaction);
      const canonicalRate = this.canonicalTaskerRate(dto.hourlyRate, existing.service, currency);
      const updated = await transaction.userService.update({
        where: { userId_serviceId: { userId: taskerId, serviceId } },
        data: {
          hourlyRate: canonicalRate.toFixed(6),
          ...(dto.yearsOfExperience !== undefined
            ? { yearsOfExperience: dto.yearsOfExperience }
            : {}),
          ...(dto.description !== undefined ? { description: dto.description.trim() || null } : {}),
        },
      });
      await this.syncTaskerSkillSnapshot(taskerId, transaction);
      return { existing, updated, currency };
    });
    const serviceName = await this.responseLocalization.resolveServiceName(
      result.existing.service.id,
      locale,
    );
    return this.skillView(
      result.existing.service,
      result.updated.hourlyRate,
      result.currency,
      serviceName,
      result.updated.yearsOfExperience,
      result.updated.description,
    );
  }

  async deleteSkill(
    taskerId: number,
    serviceId: number,
  ): Promise<{ deleted: true; serviceId: string }> {
    await this.requireTasker(taskerId);
    const existing = await this.prisma.userService.findUnique({
      where: { userId_serviceId: { userId: taskerId, serviceId } },
    });
    if (!existing) throw new NotFoundException('Active skill not found');
    const activeBookings = await this.prisma.booking.count({
      where: {
        taskerId,
        serviceId,
        status: { in: [...ACTIVE_TASK_STATUSES] },
      },
    });
    if (activeBookings > 0) {
      throw new ConflictException('This skill cannot be deleted while active bookings use it');
    }
    await this.prisma.$transaction(async (transaction) => {
      await transaction.userService.delete({
        where: { userId_serviceId: { userId: taskerId, serviceId } },
      });
      await this.syncTaskerSkillSnapshot(taskerId, transaction);
    });
    return { deleted: true, serviceId: String(serviceId) };
  }

  async listAvailability(taskerId: number): Promise<TaskerAvailabilitySlotView[]> {
    await this.requireTasker(taskerId);
    const slots = await this.prisma.userAvailability.findMany({
      where: {
        userId: taskerId,
        date: { gte: dateOnlyToDate(todayDateOnly()) },
        // A released custom-time slot is not real availability; hide it.
        OR: [{ isCustom: false }, { isBooked: true }],
      },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
      include: {
        bookings: {
          where: { status: { not: 'cancelled' } },
          select: { status: true },
          take: 1,
        },
      },
    });
    // A custom slot only reaches here via the isBooked=true branch of the OR above; once
    // its booking is cancelled it has no active booking left and is not real availability
    // (see comment on the query) — drop it instead of exposing it as an editable "Open" slot.
    return slots
      .filter((slot) => !slot.isCustom || slot.bookings.length > 0)
      .map((slot) => this.availabilityView(slot));
  }

  async addAvailability(
    taskerId: number,
    dto: AddTaskerAvailabilityDto,
  ): Promise<TaskerAvailabilitySlotView[]> {
    await this.requireTasker(taskerId);
    validateAvailabilitySlots(dto.availability);

    await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT "id" FROM "UserAvailabilities" WHERE "userId" = ${taskerId} FOR UPDATE
      `;
      const existingSlots = await transaction.userAvailability.findMany({
        where: { userId: taskerId, OR: [{ isCustom: false }, { isBooked: true }] },
      });
      for (const requested of dto.availability) {
        const conflicting = existingSlots.find(
          (slot) => dateOnlyFromDate(slot.date) === requested.date && rangesOverlap(slot, requested),
        );
        if (conflicting) {
          throw new ConflictException(
            `Availability ${requested.date} ${requested.startTime}-${requested.endTime} overlaps an existing slot`,
          );
        }
      }
      await transaction.userAvailability.createMany({
        data: dto.availability.map((slot) => ({
          userId: taskerId,
          date: dateOnlyToDate(slot.date),
          startTime: slot.startTime,
          endTime: slot.endTime,
        })),
      });
    });

    return this.listAvailability(taskerId);
  }

  async deleteAvailability(taskerId: number, slotId: number): Promise<{ deleted: true; id: string }> {
    await this.requireTasker(taskerId);
    const slot = await this.prisma.userAvailability.findFirst({
      where: { id: slotId, userId: taskerId },
      include: {
        bookings: {
          where: { status: { not: 'cancelled' } },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (!slot) throw new NotFoundException('Availability slot not found');
    // Same derivation as availabilityView(): a regular slot is booked only while it still
    // has an active (non-cancelled) booking, not whatever the stored column says — otherwise
    // a slot the GET endpoint already reports as "Open" still rejects deletion here.
    const isBooked = slot.isCustom ? slot.isBooked : slot.bookings.length > 0;
    if (isBooked) {
      throw new ConflictException('This slot has a booking and cannot be removed');
    }
    const referenced = await this.prisma.booking.findFirst({ where: { availabilityId: slotId } });
    if (referenced) {
      throw new ConflictException('This slot has booking history and cannot be removed');
    }
    await this.prisma.userAvailability.delete({ where: { id: slotId } });
    return { deleted: true, id: String(slotId) };
  }

  async deactivateAccount(taskerId: number): Promise<{ deactivated: true }> {
    await this.requireTasker(taskerId);
    const [activeBookings, wallet, activeWithdrawals] = await Promise.all([
      this.prisma.booking.count({
        where: { taskerId, status: { in: [...ACTIVE_TASK_STATUSES] } },
      }),
      this.prisma.taskerWallet.findUnique({ where: { taskerId } }),
      this.prisma.taskerWithdrawal.count({
        where: {
          taskerId,
          status: {
            in: [WITHDRAWAL_STATUS.PendingReview, WITHDRAWAL_STATUS.Processing],
          },
        },
      }),
    ]);
    if (activeBookings > 0) {
      throw new ConflictException(
        'Finish or cancel active bookings before deactivating the account',
      );
    }
    if (wallet && (Number(wallet.availableBalance) > 0 || Number(wallet.pendingBalance) > 0)) {
      throw new ConflictException(
        'Withdraw or settle the remaining wallet balance before deactivating the account',
      );
    }
    if (activeWithdrawals > 0) {
      throw new ConflictException('Resolve pending withdrawals before deactivating the account');
    }

    await this.prisma.$transaction(async (transaction) => {
      await transaction.taskerProfile.update({
        where: { userId: taskerId },
        data: {
          status: 'deactivated',
          deactivatedAt: new Date(),
          statusReason: 'Tasker self-deactivated',
        },
      });
      await transaction.user.update({
        where: { id: taskerId },
        data: { isProfilePublic: false },
      });
      await this.sessions.revokeRole(taskerId, UserRole.Tasker, transaction);
    });
    return { deactivated: true };
  }

  async acknowledgeApproval(taskerId: number): Promise<{ acknowledgedAt: string }> {
    await this.requireTasker(taskerId);
    const profile = await this.prisma.taskerProfile.findUnique({
      where: { userId: taskerId },
      select: { approvalAcknowledgedAt: true },
    });
    if (!profile) throw new NotFoundException('Tasker profile not found');
    if (profile.approvalAcknowledgedAt) {
      return { acknowledgedAt: profile.approvalAcknowledgedAt.toISOString() };
    }
    const updated = await this.prisma.taskerProfile.update({
      where: { userId: taskerId },
      data: { approvalAcknowledgedAt: new Date() },
      select: { approvalAcknowledgedAt: true },
    });
    return { acknowledgedAt: updated.approvalAcknowledgedAt!.toISOString() };
  }

  private canonicalTaskerRate(
    platformRate: number,
    service: Service,
    currency: PlatformCurrencyContext,
  ): number {
    const canonical = this.platformSettings.convertPlatformAmountToUsd(platformRate, currency);
    const minimum = Number(service.minHourlyRateUsd);
    const maximum = Number(service.maxHourlyRateUsd);
    if (canonical < minimum || canonical > maximum) {
      throw new BadRequestException({
        code: 'TASKER_RATE_OUT_OF_SERVICE_RANGE',
        message: `Hourly rate must be between ${currency.symbol}${this.platformSettings.convertUsdAmount(minimum, currency)} and ${currency.symbol}${this.platformSettings.convertUsdAmount(maximum, currency)}.`,
        minimumHourlyRate: this.platformSettings.convertUsdAmount(minimum, currency),
        maximumHourlyRate: this.platformSettings.convertUsdAmount(maximum, currency),
        currency: currency.code,
        symbol: currency.symbol,
      });
    }
    return canonical;
  }

  private skillView(
    service: Service,
    canonicalRate: Prisma.Decimal | string | number | null,
    currency: PlatformCurrencyContext,
    serviceName: string,
    yearsOfExperience: number | null = null,
    taskerDescription: string | null = null,
  ): TaskerSkillView {
    return {
      serviceId: String(service.id),
      slug: service.slug ?? '',
      name: serviceName,
      description: service.description ?? '',
      icon: service.icon ?? '',
      active: canonicalRate !== null,
      hourlyRate:
        canonicalRate === null
          ? null
          : this.platformSettings.convertUsdAmount(Number(canonicalRate), currency),
      yearsOfExperience,
      taskerDescription: taskerDescription ?? '',
      rateLimits: {
        minimumHourlyRate: this.platformSettings.convertUsdAmount(
          Number(service.minHourlyRateUsd),
          currency,
        ),
        maximumHourlyRate: this.platformSettings.convertUsdAmount(
          Number(service.maxHourlyRateUsd),
          currency,
        ),
      },
      currency: currency.code,
      currencySymbol: currency.symbol,
    };
  }

  private availabilityView(slot: {
    id: number;
    date: Date;
    startTime: string;
    endTime: string;
    isCustom: boolean;
    isBooked: boolean;
    bookings?: { status: string }[];
  }): TaskerAvailabilitySlotView {
    // isBooked is derived from the same cancelled-filtered bookings relation as
    // bookingStatus, not trusted from the stored column, so a cancellation that doesn't
    // reset the column can never leave a regular slot stuck "booked" with no actions
    // (self-correcting at read time, no data migration needed for already-stale rows).
    // Custom slots are excluded from this derivation: listAvailability only lets a custom
    // slot through when it still has an active booking, so its stored isBooked stays true
    // there; a custom slot with no active booking is dropped before reaching this method.
    const isBooked = slot.isCustom ? slot.isBooked : (slot.bookings?.length ?? 0) > 0;
    return {
      id: slot.id.toString(),
      date: dateOnlyFromDate(slot.date),
      startTime: to24Hour(slot.startTime),
      endTime: to24Hour(slot.endTime),
      startTimeAMPM: to12Hour(slot.startTime),
      endTimeAMPM: to12Hour(slot.endTime),
      isBooked,
      bookingStatus: isBooked ? (slot.bookings?.[0]?.status ?? null) : null,
    };
  }

  private async requireTasker(taskerId: number) {
    const user = await this.prisma.user.findFirst({
      where: { id: taskerId, roles: { has: UserRole.Tasker }, deletedAt: null, taskerProfile: { isNot: null } },
    });
    if (!user) throw new NotFoundException('Tasker account not found');
    return user;
  }

  private personalView(user: {
    firstName: string | null;
    lastName: string | null;
    email: string;
    phoneCountryCode: string | null;
    phoneNumber: string | null;
    bio: string | null;
    profilePicture: string | null;
    tagline?: string | null;
    aboutMe?: string | null;
    coverPhoto?: string | null;
  }): TaskerPersonalProfileView {
    return {
      firstName: user.firstName ?? '',
      lastName: user.lastName ?? '',
      email: user.email,
      phoneCountryCode: user.phoneCountryCode ?? '',
      phoneNumber: user.phoneNumber ?? '',
      bio: user.bio ?? '',
      profilePicture: user.profilePicture ?? '',
      tagline: user.tagline ?? '',
      aboutMe: user.aboutMe ?? '',
      coverPhoto: user.coverPhoto ?? '',
    };
  }

  private businessView(
    user: {
      yearsOfExperience: number | null;
      isProfilePublic: boolean;
      serviceAreaLabel: string | null;
      serviceAreaLat: unknown;
      serviceAreaLng: unknown;
      serviceAreaRadiusKm: unknown;
      serviceAreaCity: string | null;
      serviceAreaArea: string | null;
      workImages: string[] | null;
      tagline?: string | null;
      aboutMe?: string | null;
      coverPhoto?: string | null;
    },
    skills: TaskerSkillView[],
  ): TaskerBusinessProfileView {
    return {
      yearsOfExperience: user.yearsOfExperience,
      isProfilePublic: user.isProfilePublic,
      serviceArea: {
        label: user.serviceAreaLabel,
        lat: user.serviceAreaLat === null ? null : Number(user.serviceAreaLat),
        lng: user.serviceAreaLng === null ? null : Number(user.serviceAreaLng),
        radiusKm: user.serviceAreaRadiusKm === null ? null : Number(user.serviceAreaRadiusKm),
        city: user.serviceAreaCity,
        area: user.serviceAreaArea,
      },
      skills,
      workImages: user.workImages ?? [],
      tagline: user.tagline ?? '',
      aboutMe: user.aboutMe ?? '',
      coverPhoto: user.coverPhoto ?? '',
    };
  }

  private async syncTaskerSkillSnapshot(
    taskerId: number,
    transaction: Prisma.TransactionClient,
  ): Promise<void> {
    const selected = await transaction.userService.findMany({
      where: { userId: taskerId },
      include: { service: { select: { slug: true } } },
      orderBy: { hourlyRate: 'asc' },
    });
    const totalYearsOfExperience = selected.reduce(
      (sum, row) => sum + (row.yearsOfExperience ?? 0),
      0,
    );
    await transaction.user.update({
      where: { id: taskerId },
      data: {
        skills: selected
          .map((row) => row.service.slug)
          .filter((slug): slug is string => Boolean(slug)),
        hourlyRate: selected[0]?.hourlyRate ?? null,
        yearsOfExperience: selected.length ? totalYearsOfExperience : null,
      },
    });
  }
}
