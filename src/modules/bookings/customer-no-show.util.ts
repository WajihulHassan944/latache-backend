import { dateOnlyFromDate, zonedNow } from '../../common/utils/date.util';
import { parseTimeToMinutes } from '../../common/utils/time.util';
import type { Prisma } from '../../generated/prisma/client';
import { NO_SHOW_CATEGORY } from '../payments/dispute-refund.util';

/** True once the booked start time has been reached, in Moroccan local time. */
export const hasBookedStartPassed = (bookingDate: Date, startTime: string, now = new Date()): boolean => {
  const start = parseTimeToMinutes(startTime);
  if (start === null) return true;
  const local = zonedNow(now);
  const date = dateOnlyFromDate(bookingDate);
  return date === local.date ? local.minutes >= start : date < local.date;
};

/**
 * Booking filter for completion rates. Reporting a customer no-show cancels the booking in the
 * Tasker's name, so it is left out unless the report was dismissed or withdrawn.
 */
export const NOT_CUSTOMER_NO_SHOW = {
  complaints: {
    none: { category: NO_SHOW_CATEGORY, status: { notIn: ['dismissed', 'withdrawn'] } },
  },
} satisfies Prisma.BookingWhereInput;
