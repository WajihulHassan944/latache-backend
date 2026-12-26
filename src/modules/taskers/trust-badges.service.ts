import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { UserRole } from '../../common/enums/user-role.enum';
import { dateOnlyToDate, todayDateOnly } from '../../common/utils/date.util';
import { NOT_CUSTOMER_NO_SHOW } from '../bookings/customer-no-show.util';
import { type TrustBadge } from './trust-badges.util';

const DAY_MS = 86_400_000;
/** Badges are recalculated once a month (the client asked for monthly updates). */
export const TRUST_BADGES_REFRESH_DAYS = 30;
const RESPONSE_WINDOW_DAYS = 90;

/** Thresholds, kept together so they are easy to tune. */
export const TRUST_BADGE_RULES = {
  fastResponseMaxMinutes: 60,
  fastResponseMinSamples: 3,
  topRatedMinRating: 4.5,
  topRatedMinReviews: 3,
  reliableMinCompleted: 5,
  reliableMinCompletionRate: 90,
  experiencedMinYears: 5,
  weekendLookaheadDays: 28,
} as const;

const ACCEPT_ACTIONS = ['booking_confirmed_by_tasker', 'booking_accepted_awaiting_payment'];

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 ? upper : ((sorted[middle - 1] ?? upper) + upper) / 2;
}

/**
 * Computes a Tasker's public trust badges from their real activity:
 * - fast_response: median time from a booking request to the Tasker accepting it (last 90 days)
 * - top_rated: average rating, once there are enough reviews
 * - reliable: completed jobs vs jobs the Tasker cancelled
 * - weekend_availability: open Saturday/Sunday slots in the next 4 weeks
 * - experienced: years of experience
 * Runs on approval and then monthly (see runDue); an admin override is never touched.
 */
@Injectable()
export class TrustBadgesService {
  private readonly logger = new Logger(TrustBadgesService.name);

  constructor(private readonly prisma: PrismaService) {}

  async compute(taskerId: number, now = new Date()): Promise<{ badges: TrustBadge[]; responseTimeMinutes: number | null }> {
    const rules = TRUST_BADGE_RULES;
    const user = await this.prisma.user.findUnique({
      where: { id: taskerId },
      select: { rating: true, reviewsCount: true, yearsOfExperience: true },
    });
    if (!user) return { badges: [], responseTimeMinutes: null };

    const since = new Date(now.getTime() - RESPONSE_WINDOW_DAYS * DAY_MS);
    const accepted = await this.prisma.adminAuditLog.findMany({
      where: { actorId: taskerId, entityType: 'booking', action: { in: ACCEPT_ACTIONS }, createdAt: { gte: since } },
      select: { entityId: true, createdAt: true },
      take: 500,
    });
    const bookingIds = [...new Set(accepted.map((row) => Number(row.entityId)).filter(Number.isInteger))];
    const requested = bookingIds.length
      ? await this.prisma.booking.findMany({
          where: { id: { in: bookingIds }, taskerId },
          select: { id: true, createdAt: true },
        })
      : [];
    const requestedAt = new Map(requested.map((row) => [row.id, row.createdAt.getTime()]));
    const minutes = accepted
      .map((row) => {
        const created = requestedAt.get(Number(row.entityId));
        return created === undefined ? null : Math.max(0, (row.createdAt.getTime() - created) / 60_000);
      })
      .filter((value): value is number => value !== null);
    const responseMedian = median(minutes);
    const responseTimeMinutes = responseMedian === null ? null : Math.round(responseMedian);

    const [completed, taskerCancelled] = await Promise.all([
      this.prisma.booking.count({ where: { taskerId, status: 'completed' } }),
      this.prisma.booking.count({
        where: { taskerId, status: 'cancelled', cancelledByRole: UserRole.Tasker, ...NOT_CUSTOMER_NO_SHOW },
      }),
    ]);
    const completionRate =
      completed + taskerCancelled > 0 ? Math.round((completed / (completed + taskerCancelled)) * 100) : null;

    const today = dateOnlyToDate(todayDateOnly());
    const horizon = new Date(today.getTime() + rules.weekendLookaheadDays * DAY_MS);
    const openSlots = await this.prisma.userAvailability.findMany({
      where: { userId: taskerId, isBooked: false, isCustom: false, date: { gte: today, lte: horizon } },
      select: { date: true },
    });
    const hasWeekend = openSlots.some((slot) => [0, 6].includes(slot.date.getUTCDay()));

    const rating = Number(user.rating);
    const badges: TrustBadge[] = [];
    if (
      responseTimeMinutes !== null &&
      minutes.length >= rules.fastResponseMinSamples &&
      responseTimeMinutes <= rules.fastResponseMaxMinutes
    ) {
      badges.push({ code: 'fast_response', responseMinutes: responseTimeMinutes });
    }
    if (user.reviewsCount >= rules.topRatedMinReviews && rating >= rules.topRatedMinRating) {
      badges.push({ code: 'top_rated', rating, reviewsCount: user.reviewsCount });
    }
    if (completed >= rules.reliableMinCompleted && completionRate !== null && completionRate >= rules.reliableMinCompletionRate) {
      badges.push({ code: 'reliable', completionRate, completedTasks: completed });
    }
    if (hasWeekend) badges.push({ code: 'weekend_availability' });
    if ((user.yearsOfExperience ?? 0) >= rules.experiencedMinYears) {
      badges.push({ code: 'experienced', years: user.yearsOfExperience ?? 0 });
    }
    return { badges, responseTimeMinutes };
  }

  async refresh(taskerId: number, now = new Date()) {
    const { badges, responseTimeMinutes } = await this.compute(taskerId, now);
    await this.prisma.taskerProfile.updateMany({
      where: { userId: taskerId },
      data: {
        trustBadges: badges as unknown as Prisma.InputJsonValue,
        responseTimeMinutes,
        trustBadgesComputedAt: now,
      },
    });
    return { badges, responseTimeMinutes, computedAt: now.toISOString() };
  }

  /** Monthly refresh: every active Tasker whose badges are older than 30 days (or never computed). */
  async runDue(batchSize = 200, now = new Date()) {
    const cutoff = new Date(now.getTime() - TRUST_BADGES_REFRESH_DAYS * DAY_MS);
    const due = await this.prisma.taskerProfile.findMany({
      where: {
        status: 'active',
        OR: [{ trustBadgesComputedAt: null }, { trustBadgesComputedAt: { lt: cutoff } }],
      },
      select: { userId: true },
      orderBy: { trustBadgesComputedAt: { sort: 'asc', nulls: 'first' } },
      take: batchSize,
    });
    let refreshed = 0;
    for (const row of due) {
      try {
        await this.refresh(row.userId, now);
        refreshed += 1;
      } catch (error) {
        this.logger.warn(`Trust badge refresh failed for tasker ${row.userId}: ${(error as Error).message}`);
      }
    }
    return { examined: due.length, refreshed };
  }
}
