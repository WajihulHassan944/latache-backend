import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TaskerSort } from '../../common/enums/tasker-sort.enum';
import { UserRole } from '../../common/enums/user-role.enum';
import { dateOnlyFromDate, dateOnlyToDate, zonedNow } from '../../common/utils/date.util';
import { formatLocation } from '../../common/utils/location.util';
import { isWithinMorocco, MOROCCO_POLYGON_LITERAL } from '../../common/utils/morocco.util';
import { normalizePagination } from '../../common/utils/pagination.util';
import { formatMinutesAs24Hour, parseTimeToMinutes, to12Hour, to24Hour } from '../../common/utils/time.util';
import { PrismaService } from '../../database/prisma.service';
import { Prisma, type Service } from '../../generated/prisma/client';
import { ListTaskersQueryDto } from './dto/list-taskers-query.dto';
import { LocaleService } from '../localization/locale.service';
import { publicTrustBadges } from './trust-badges.util';

type Numeric = number | string | { toString(): string };

interface TaskerListRow {
  id: number;
  firstName: string | null;
  lastName: string | null;
  profilePicture: string | null;
  rating: Numeric;
  reviewsCount: number;
  bio: string | null;
  completedTasks: number;
  yearsOfExperience: number | null;
  vehicles: string[] | null;
  workImages: string[] | null;
  isElite: boolean;
  isDocVerified: boolean;
  serviceAreaLat: Numeric | null;
  serviceAreaLng: Numeric | null;
  serviceAreaRadiusKm: Numeric | null;
  serviceAreaCity: string | null;
  serviceAreaArea: string | null;
  submittedAt: Date | null;
  hourlyRate: Numeric;
  serviceSlug: string | null;
  distanceKm: Numeric | null;
  eliteRank: number;
  eliteSearchRank: number;
  eliteTierCode: string | null;
  eliteProfileBadgeVisible: boolean;
  planSearchRank: number;
  planBadge: string | null;
  tagline: string | null;
  coverPhoto: string | null;
  serviceImageUrl: string | null;
  skillSummary: Array<{ slug: string | null; icon: string | null; imageUrl: string | null; name: string | null; yearsOfExperience: number | null }> | null;
  trustBadges: unknown;
  trustBadgesOverride: unknown;
}

interface CountRow {
  total: number;
}

export interface ActiveBadge {
  code: string;
  name: string;
  assetUrl: string | null;
}

interface BadgeWithTier {
  code: string;
  name: string;
  assetUrl: string | null;
  tier: { rank: number } | null;
}

interface ActiveBadgeAssignment {
  taskerId: number;
  badge: BadgeWithTier;
}

export interface AvailabilityResponseSlot {
  id: string;
  startTime: string;
  endTime: string;
  startTimeAMPM: string;
  endTimeAMPM: string;
}

const numberOrNull = (value: Numeric | null): number | null =>
  value === null ? null : Number(value);

@Injectable()
export class TaskersRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly locales: LocaleService,
  ) {}

  findServicesBySlugs(slugs: string[], transaction?: Prisma.TransactionClient): Promise<Service[]> {
    return (transaction ?? this.prisma).service.findMany({
      where: { slug: { in: slugs } },
    });
  }

  async list(query: ListTaskersQueryDto, locale = this.locales.defaultLocale, requireDeposit = false) {
    if ((query.lat === undefined) !== (query.lng === undefined)) {
      throw new Error('LAT_LNG_PAIR_REQUIRED');
    }
    if (
      query.minPrice !== undefined &&
      query.maxPrice !== undefined &&
      query.minPrice > query.maxPrice
    ) {
      throw new Error('INVALID_PRICE_RANGE');
    }
    if (
      query.minRating !== undefined &&
      query.maxRating !== undefined &&
      query.minRating > query.maxRating
    ) {
      throw new Error('INVALID_RATING_RANGE');
    }
    if (query.sort === TaskerSort.Nearest && (query.lat === undefined || query.lng === undefined)) {
      throw new Error('NEAREST_SORT_REQUIRES_LOCATION');
    }

    const { page, limit, offset } = normalizePagination(query.page, query.limit, 9);
    const representativeConditions: Prisma.Sql[] = [];
    const eligibleConditions: Prisma.Sql[] = [
      Prisma.sql`${UserRole.Tasker} = ANY(u."roles")`,
      Prisma.sql`u."accountStatus" = 'active'`,
      Prisma.sql`u."deletedAt" IS NULL`,
      Prisma.sql`u."onboardingStatus" = 'approved'`,
      Prisma.sql`EXISTS (
        SELECT 1 FROM "TaskerProfiles" tp
        WHERE tp."userId" = u."id" AND tp."status" = 'active'
      )`,
      // Latache only operates in Morocco: a Tasker based elsewhere is never listed.
      Prisma.sql`(u."serviceAreaLat" IS NULL OR u."serviceAreaLng" IS NULL OR
        ${MOROCCO_POLYGON_LITERAL}::polygon @> point(u."serviceAreaLng"::float8, u."serviceAreaLat"::float8))`,
    ];
    // Approved Taskers only appear to customers once their security deposit is
    // settled (paid or waived) while the platform requires one.
    if (requireDeposit) {
      eligibleConditions.push(Prisma.sql`NOT EXISTS (
        SELECT 1 FROM "TaskerDeposits" td
        WHERE td."taskerId" = u."id" AND td."status" IN ('pending', 'refunded')
      )`);
    }

    if (query.serviceSlug) {
      representativeConditions.push(Prisma.sql`s."slug" = ${query.serviceSlug}`);
    }
    if (query.minPrice !== undefined) {
      representativeConditions.push(Prisma.sql`us."hourlyRate" >= ${query.minPrice}`);
    }
    if (query.maxPrice !== undefined) {
      representativeConditions.push(Prisma.sql`us."hourlyRate" <= ${query.maxPrice}`);
    }
    if (query.isElite !== undefined) {
      const activeSubscriptionExists = Prisma.sql`EXISTS (
        SELECT 1 FROM "TaskerSubscriptions" elig_ts
        WHERE elig_ts."taskerId" = u."id" AND elig_ts."status" = 'active'
      )`;
      eligibleConditions.push(
        query.isElite
          ? Prisma.sql`(u."isElite" = TRUE OR ${activeSubscriptionExists})`
          : Prisma.sql`(u."isElite" = FALSE AND NOT ${activeSubscriptionExists})`,
      );
    }
    if (query.minRating !== undefined) {
      eligibleConditions.push(Prisma.sql`u."rating" >= ${query.minRating}`);
    }
    if (query.maxRating !== undefined) {
      eligibleConditions.push(Prisma.sql`u."rating" <= ${query.maxRating}`);
    }
    if (query.date) {
      if (query.startTime && query.endTime) {
        eligibleConditions.push(Prisma.sql`EXISTS (
          SELECT 1 FROM "UserAvailabilities" ua
          WHERE ua."userId" = u."id"
            AND ua."date" = ${query.date}::date
            AND ua."isBooked" = FALSE
            AND ua."isCustom" = FALSE
            AND ua."startTime" <= ${query.startTime}
            AND ua."endTime" >= ${query.endTime}
        )`);
      } else if (query.startTime) {
        eligibleConditions.push(Prisma.sql`EXISTS (
          SELECT 1 FROM "UserAvailabilities" ua
          WHERE ua."userId" = u."id"
            AND ua."date" = ${query.date}::date
            AND ua."isBooked" = FALSE
            AND ua."isCustom" = FALSE
            AND ua."startTime" <= ${query.startTime}
            AND ua."endTime" > ${query.startTime}
        )`);
      } else {
        eligibleConditions.push(Prisma.sql`EXISTS (
          SELECT 1 FROM "UserAvailabilities" ua
          WHERE ua."userId" = u."id"
            AND ua."date" = ${query.date}::date
            AND ua."isBooked" = FALSE
            AND ua."isCustom" = FALSE
        )`);
      }
    }
    const search = query.search?.trim();
    if (search) {
      const normalizedSearch = `%${this.locales.normalizeSearchText(search)}%`;
      const rawSearch = `%${search}%`;
      eligibleConditions.push(Prisma.sql`(
        lower(concat_ws(' ', u."firstName", u."lastName")) LIKE lower(${rawSearch})
        OR lower(COALESCE(u."bio", '')) LIKE lower(${rawSearch})
        OR lower(COALESCE(u."serviceAreaLabel", '')) LIKE lower(${rawSearch})
        OR lower(COALESCE(u."serviceAreaCity", '')) LIKE lower(${rawSearch})
        OR EXISTS (
          SELECT 1
          FROM "UserServices" search_us
          INNER JOIN "Services" search_s ON search_s."id" = search_us."serviceId"
          LEFT JOIN "ServiceTranslations" search_st
            ON search_st."serviceId" = search_s."id"
            AND search_st."locale" IN (${locale}, ${this.locales.defaultLocale})
          WHERE search_us."userId" = u."id"
            AND (
              lower(COALESCE(search_s."name", '')) LIKE lower(${rawSearch})
              OR search_st."normalizedName" LIKE ${normalizedSearch}
              OR COALESCE(search_st."normalizedDescription", '') LIKE ${normalizedSearch}
            )
        )
      )`);
    }

    const area = query.area?.trim();
    if (area) {
      const rawArea = `%${area}%`;
      eligibleConditions.push(Prisma.sql`(
        lower(COALESCE(u."serviceAreaLabel", '')) LIKE lower(${rawArea})
        OR lower(COALESCE(u."serviceAreaCity", '')) LIKE lower(${rawArea})
      )`);
    }

    if (query.lat !== undefined && query.lng !== undefined) {
      const distance = this.distanceSql(query.lat, query.lng);
      eligibleConditions.push(Prisma.sql`u."serviceAreaLat" IS NOT NULL`);
      eligibleConditions.push(Prisma.sql`u."serviceAreaLng" IS NOT NULL`);
      eligibleConditions.push(Prisma.sql`u."serviceAreaRadiusKm" IS NOT NULL`);
      eligibleConditions.push(Prisma.sql`${distance} <= ${query.radius ?? 100}`);
      eligibleConditions.push(Prisma.sql`${distance} <= u."serviceAreaRadiusKm"::float8`);
    }

    const representativeWhere = representativeConditions.length
      ? Prisma.sql`WHERE ${Prisma.join(representativeConditions, ' AND ')}`
      : Prisma.sql``;
    const representative = query.serviceSlug
      ? Prisma.sql`
          SELECT us."userId", us."hourlyRate", s."slug" AS "serviceSlug", s."imageUrl" AS "serviceImageUrl"
          FROM "UserServices" us
          INNER JOIN "Services" s ON s."id" = us."serviceId"
          ${representativeWhere}
        `
      : Prisma.sql`
          SELECT DISTINCT ON (us."userId")
            us."userId", us."hourlyRate", s."slug" AS "serviceSlug", s."imageUrl" AS "serviceImageUrl"
          FROM "UserServices" us
          INNER JOIN "Services" s ON s."id" = us."serviceId"
          ${representativeWhere}
          ORDER BY us."userId", us."hourlyRate" ASC, us."id" ASC
        `;

    const distanceExpr =
      query.lat !== undefined && query.lng !== undefined
        ? this.distanceSql(query.lat, query.lng)
        : Prisma.sql`NULL::float8`;

    const cte = Prisma.sql`
      WITH representative AS (${representative}),
      eligible AS (
        SELECT
          u."id", u."firstName", u."lastName", u."profilePicture", u."rating",
          u."reviewsCount", u."bio", u."completedTasks", u."yearsOfExperience", u."vehicles", u."workImages",
          u."isElite", u."serviceAreaLat", u."serviceAreaLng", u."serviceAreaRadiusKm",
          u."serviceAreaCity", u."serviceAreaArea", u."submittedAt",
          u."tagline", u."coverPhoto", u."isDocVerified",
          (
            SELECT COALESCE(json_agg(json_build_object(
              'slug', sk_s."slug",
              'icon', sk_s."icon",
              'imageUrl', sk_s."imageUrl",
              'name', COALESCE(sk_t."name", sk_s."name"),
              'yearsOfExperience', sk_us."yearsOfExperience"
            ) ORDER BY sk_us."yearsOfExperience" DESC NULLS LAST, sk_us."id" ASC), '[]'::json)
            FROM "UserServices" sk_us
            INNER JOIN "Services" sk_s ON sk_s."id" = sk_us."serviceId"
            LEFT JOIN "ServiceTranslations" sk_t ON sk_t."serviceId" = sk_s."id" AND sk_t."locale" = ${locale}
            WHERE sk_us."userId" = u."id"
          ) AS "skillSummary",
          tpb."trustBadges", tpb."trustBadgesOverride",
          representative."hourlyRate", representative."serviceSlug", representative."serviceImageUrl",
          ${distanceExpr} AS "distanceKm",
          COALESCE(et."rank", 0)::int AS "eliteRank",
          CASE WHEN EXISTS (
            SELECT 1 FROM "EliteBenefits" eb
            WHERE eb."tierId" = et."id" AND eb."code" = 'search_priority_boost' AND eb."isActive" = TRUE
          ) THEN COALESCE(et."rank", 0)::int ELSE 0 END AS "eliteSearchRank",
          et."code" AS "eliteTierCode",
          EXISTS (
            SELECT 1 FROM "EliteBenefits" eb
            WHERE eb."tierId" = et."id" AND eb."code" = 'elite_profile_badge' AND eb."isActive" = TRUE
          ) AS "eliteProfileBadgeVisible",
          (CASE ts."planId" WHEN 'diamond' THEN 3 WHEN 'platinum' THEN 2 WHEN 'gold' THEN 1 ELSE 0 END)::int AS "planSearchRank",
          ts."planId" AS "planBadge"
        FROM "Users" u
        INNER JOIN representative ON representative."userId" = u."id"
        LEFT JOIN "TaskerProfiles" tpb ON tpb."userId" = u."id"
        LEFT JOIN "EliteTiers" et ON et."id" = u."eliteTierId" AND et."isActive" = TRUE
        LEFT JOIN "TaskerSubscriptions" ts ON ts."taskerId" = u."id" AND ts."status" = 'active'
        WHERE ${Prisma.join(eligibleConditions, ' AND ')}
      )
    `;

    const orderBy: Record<TaskerSort | 'default', string> = {
      [TaskerSort.PriceAscending]: '"hourlyRate" ASC, "eliteSearchRank" DESC, "planSearchRank" DESC, "rating" DESC, "id" ASC',
      [TaskerSort.PriceDescending]: '"hourlyRate" DESC, "eliteSearchRank" DESC, "planSearchRank" DESC, "rating" DESC, "id" ASC',
      [TaskerSort.RatingDescending]: '"rating" DESC, "eliteSearchRank" DESC, "planSearchRank" DESC, "completedTasks" DESC, "id" ASC',
      [TaskerSort.CompletedDescending]: '"completedTasks" DESC, "eliteSearchRank" DESC, "planSearchRank" DESC, "rating" DESC, "id" ASC',
      [TaskerSort.Nearest]: '"distanceKm" ASC NULLS LAST, "eliteSearchRank" DESC, "planSearchRank" DESC, "rating" DESC, "id" ASC',
      default: '"eliteSearchRank" DESC, "planSearchRank" DESC, "rating" DESC, "completedTasks" DESC, "submittedAt" DESC NULLS LAST, "id" DESC',
    };
    const selectedOrder = query.sort ? orderBy[query.sort] : orderBy.default;

    const [rows, countRows] = await Promise.all([
      this.prisma.$queryRaw<TaskerListRow[]>(
        Prisma.sql`${cte}
          SELECT * FROM eligible
          ORDER BY ${Prisma.raw(selectedOrder)}
          LIMIT ${limit} OFFSET ${offset}
        `,
      ),
      this.prisma.$queryRaw<CountRow[]>(
        Prisma.sql`${cte} SELECT COUNT(*)::int AS total FROM eligible`,
      ),
    ]);
    const totalItems = countRows[0]?.total ?? 0;

    const taskerIds = rows.map((row) => row.id);
    const activeBadgeByTaskerId = taskerIds.length
      ? await this.activeBadgesByTaskerId(taskerIds)
      : new Map<number, ActiveBadge>();
    const nextAvailable = await this.nextAvailableByTaskerId(taskerIds);

    return {
      items: rows.map((row) => ({
        id: row.id.toString(),
        name: `${row.firstName || ''} ${row.lastName || ''}`.trim(),
        avatar: row.profilePicture || '',
        rating: Number(row.rating),
        reviewsCount: row.reviewsCount,
        pricePerHour: Number(row.hourlyRate),
        bio: row.bio || '',
        completedTasks: row.completedTasks,
        yearsOfExperience: row.yearsOfExperience,
        vehicles: row.vehicles || [],
        serviceSlug: row.serviceSlug ?? '',
        serviceImageUrl: row.serviceImageUrl ?? '',
        workImages: row.workImages || [],
        isElite: row.isElite,
        idVerified: Boolean(row.isDocVerified),
        eliteTier: row.eliteTierCode ? { code: row.eliteTierCode, rank: row.eliteRank } : null,
        eliteProfileBadgeVisible: Boolean(row.eliteProfileBadgeVisible),
        planBadge: row.planBadge,
        tagline: row.tagline ?? '',
        coverPhoto: row.coverPhoto ?? '',
        topSkills: (row.skillSummary ?? []).slice(0, 2).map((skill) => ({
          slug: skill.slug ?? '',
          icon: skill.icon ?? '',
          imageUrl: skill.imageUrl ?? '',
          name: skill.name ?? '',
          yearsOfExperience: skill.yearsOfExperience,
        })),
        trustBadges: publicTrustBadges(row.trustBadges, row.trustBadgesOverride),
        nextAvailable: nextAvailable.get(Number(row.id)) ?? null,
        activeBadge: activeBadgeByTaskerId.get(row.id) ?? null,
        distanceKm: row.distanceKm === null ? null : Math.round(Number(row.distanceKm) * 10) / 10,
        location: formatLocation({
          lat: numberOrNull(row.serviceAreaLat),
          lng: numberOrNull(row.serviceAreaLng),
          city: row.serviceAreaCity,
          area: row.serviceAreaArea,
          radiusKm: numberOrNull(row.serviceAreaRadiusKm),
        }),
      })),
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
    };
  }

  async getById(id: number, serviceSlug?: string, locale = this.locales.defaultLocale) {
    const user = await this.prisma.user.findFirst({
      where: { id, roles: { has: UserRole.Tasker }, accountStatus: 'active', deletedAt: null, onboardingStatus: 'approved', taskerProfile: { is: { status: 'active' } } },
      include: {
        taskerProfile: { select: { trustBadges: true, trustBadgesOverride: true } },
        taskerSubscriptions: { where: { status: 'active' }, select: { planId: true }, take: 1 },
        eliteBadges: {
          where: { revokedAt: null, badge: { isActive: true } },
          select: {
            badge: { select: { code: true, name: true, assetUrl: true, tier: { select: { rank: true } } } },
          },
        },
        eliteTier: {
          select: {
            code: true,
            name: true,
            rank: true,
            benefits: {
              where: { isActive: true, code: { in: ['elite_profile_badge', 'search_priority_boost', 'tier_commission_policy'] } },
              select: { code: true },
            },
          },
        },
        userServices: {
          include: {
            service: {
              include: {
                translations: {
                  where: { locale: { in: [locale, this.locales.defaultLocale] } },
                },
              },
            },
          },
        },
      },
    });
    if (!user) return null;
    if (
      user.serviceAreaLat !== null &&
      user.serviceAreaLng !== null &&
      !isWithinMorocco(Number(user.serviceAreaLat), Number(user.serviceAreaLng))
    ) {
      return null;
    }

    const pricedServices = user.userServices.filter((entry) => entry.service.slug !== null);
    if (!pricedServices.length) return null;
    const cheapest = pricedServices.reduce((current, candidate) =>
      Number(candidate.hourlyRate) < Number(current.hourlyRate) ? candidate : current,
    );
    const primary = serviceSlug
      ? (pricedServices.find((entry) => entry.service.slug === serviceSlug) ?? cheapest)
      : cheapest;

    const nextAvailable = await this.nextAvailableByTaskerId([user.id]);

    return {
      id: user.id.toString(),
      name: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
      avatar: user.profilePicture || '',
      rating: Number(user.rating),
      reviewsCount: user.reviewsCount,
      pricePerHour: Number(primary.hourlyRate),
      bio: user.bio || '',
      completedTasks: user.completedTasks,
      yearsOfExperience: user.yearsOfExperience,
      vehicles: user.vehicles,
      idVerified: user.isDocVerified,
      serviceSlug: primary.service.slug ?? '',
      serviceImageUrl: primary.service.imageUrl ?? '',
      nextAvailable: nextAvailable.get(user.id) ?? null,
      services: pricedServices.map((entry) => ({
        id: entry.service.id.toString(),
        name:
          this.locales.selectTranslation(entry.service.translations, locale).translation?.name ??
          entry.service.name ??
          '',
        slug: entry.service.slug ?? '',
        icon: entry.service.icon ?? '',
        imageUrl: entry.service.imageUrl ?? '',
        hourlyRate: Number(entry.hourlyRate),
        yearsOfExperience: entry.yearsOfExperience,
        description: entry.description ?? '',
      })),
      tagline: user.tagline ?? '',
      coverPhoto: user.coverPhoto ?? '',
      trustBadges: publicTrustBadges(
        user.taskerProfile?.trustBadges,
        user.taskerProfile?.trustBadgesOverride,
      ),
      workImages: user.workImages,
      isElite: user.isElite,
      eliteTier: user.eliteTier
        ? { code: user.eliteTier.code, name: user.eliteTier.name, rank: user.eliteTier.rank }
        : null,
      elitePerks: user.eliteTier?.benefits.map((benefit) => benefit.code) ?? [],
      eliteProfileBadgeVisible:
        user.eliteTier?.benefits.some((benefit) => benefit.code === 'elite_profile_badge') ?? false,
      planBadge: user.taskerSubscriptions[0]?.planId ?? null,
      activeBadge: this.pickHighestTierBadge(user.eliteBadges.map((assignment) => assignment.badge)),
      location: formatLocation({
        lat: user.serviceAreaLat === null ? null : Number(user.serviceAreaLat),
        lng: user.serviceAreaLng === null ? null : Number(user.serviceAreaLng),
        city: user.serviceAreaCity,
        area: user.serviceAreaArea,
        radiusKm: user.serviceAreaRadiusKm === null ? null : Number(user.serviceAreaRadiusKm),
      }),
      ...(user.aboutMe ? { aboutMe: user.aboutMe } : {}),
      ...(user.skills.length ? { skills: user.skills } : {}),
    };
  }

  async getAvailability(id: number) {
    const user = await this.prisma.user.findFirst({
      where: { id, roles: { has: UserRole.Tasker }, accountStatus: 'active', deletedAt: null, onboardingStatus: 'approved', taskerProfile: { is: { status: 'active' } } },
      select: { id: true },
    });
    if (!user) return null;

    const slots = await this.prisma.userAvailability.findMany({
      where: {
        userId: id,
        isBooked: false,
        isCustom: false,
        date: { gte: dateOnlyToDate(zonedNow().date) },
      },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
    });
    // Today's windows start no earlier than the next half hour (Moroccan
    // local time), and a window that has already ended is not offered.
    const local = zonedNow();
    const earliestToday = Math.ceil((local.minutes + 1) / 30) * 30;
    const dayMap = new Map<string, AvailabilityResponseSlot[]>();
    for (const slot of slots) {
      const date = dateOnlyFromDate(slot.date);
      let startTime = slot.startTime;
      if (date === local.date) {
        const start = parseTimeToMinutes(slot.startTime);
        const end = parseTimeToMinutes(slot.endTime);
        if (start === null || end === null || end - Math.max(start, earliestToday) < 60) continue;
        if (start < earliestToday) startTime = formatMinutesAs24Hour(earliestToday);
      }
      const daySlots = dayMap.get(date) ?? [];
      daySlots.push({
        id: slot.id.toString(),
        startTime: to24Hour(startTime),
        endTime: to24Hour(slot.endTime),
        startTimeAMPM: to12Hour(startTime),
        endTimeAMPM: to12Hour(slot.endTime),
      });
      dayMap.set(date, daySlots);
    }

    return {
      taskerId: user.id.toString(),
      timezone: this.config.get<string>('app.timezone', 'Africa/Casablanca'),
      minimumDurationMinutes: this.config.get<number>('payments.minimumBillableMinutes', 120),
      days: [...dayMap.entries()].map(([date, slotsForDay]) => ({
        date,
        slots: slotsForDay.sort((left, right) => left.startTime.localeCompare(right.startTime)),
      })),
    };
  }

  /**
   * Batch-fetches each tasker's currently active EliteBadge assignment (one
   * query for the whole page, keyed by taskerId) to avoid N+1 lookups.
   * "Active" mirrors the elite-program dashboard's definition: not revoked
   * and the badge itself still active. When a tasker holds more than one
   * active badge, the highest-tier one wins (by EliteTier.rank).
   */
  /**
   * Earliest bookable start per Tasker (today's windows clipped to the next half
   * hour, Moroccan time) for the "Next available" line on listing cards.
   */
  private async nextAvailableByTaskerId(taskerIds: number[]): Promise<Map<number, { date: string; startTime: string }>> {
    const result = new Map<number, { date: string; startTime: string }>();
    if (!taskerIds.length) return result;
    const local = zonedNow();
    const earliestToday = Math.ceil((local.minutes + 1) / 30) * 30;
    const rows = await this.prisma.userAvailability.findMany({
      where: { userId: { in: taskerIds }, isBooked: false, isCustom: false, date: { gte: dateOnlyToDate(local.date) } },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
      select: { userId: true, date: true, startTime: true, endTime: true },
      take: Math.min(2000, taskerIds.length * 40),
    });
    for (const row of rows) {
      if (result.has(row.userId)) continue;
      const date = dateOnlyFromDate(row.date);
      const start = parseTimeToMinutes(row.startTime);
      const end = parseTimeToMinutes(row.endTime);
      if (start === null || end === null) continue;
      const from = date === local.date ? Math.max(start, earliestToday) : start;
      if (end - from < 60) continue;
      result.set(row.userId, { date, startTime: formatMinutesAs24Hour(from) });
    }
    return result;
  }

  private async activeBadgesByTaskerId(taskerIds: number[]): Promise<Map<number, ActiveBadge>> {
    const assignments: ActiveBadgeAssignment[] = await this.prisma.eliteTaskerBadge.findMany({
      where: { taskerId: { in: taskerIds }, revokedAt: null, badge: { isActive: true } },
      select: {
        taskerId: true,
        badge: { select: { code: true, name: true, assetUrl: true, tier: { select: { rank: true } } } },
      },
    });
    const byTaskerId = new Map<number, ActiveBadgeAssignment[]>();
    for (const assignment of assignments) {
      const list = byTaskerId.get(assignment.taskerId) ?? [];
      list.push(assignment);
      byTaskerId.set(assignment.taskerId, list);
    }
    const result = new Map<number, ActiveBadge>();
    for (const [taskerId, taskerAssignments] of byTaskerId) {
      const badge = this.pickHighestTierBadge(taskerAssignments.map((assignment) => assignment.badge));
      if (badge) result.set(taskerId, badge);
    }
    return result;
  }

  private pickHighestTierBadge(badges: BadgeWithTier[]): ActiveBadge | null {
    if (!badges.length) return null;
    const best = badges.reduce((current, candidate) =>
      (candidate.tier?.rank ?? -1) > (current.tier?.rank ?? -1) ? candidate : current,
    );
    return { code: best.code, name: best.name, assetUrl: best.assetUrl };
  }

  private distanceSql(latitude: number, longitude: number): Prisma.Sql {
    return Prisma.sql`(
      6371 * acos(
        LEAST(1, GREATEST(-1,
          cos(radians(${latitude})) * cos(radians(u."serviceAreaLat"::float8)) *
          cos(radians(u."serviceAreaLng"::float8) - radians(${longitude})) +
          sin(radians(${latitude})) * sin(radians(u."serviceAreaLat"::float8))
        ))
      )
    )`;
  }
}
