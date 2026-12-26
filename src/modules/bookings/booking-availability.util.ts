import { ConflictException } from '@nestjs/common';
import { dateOnlyToDate } from '../../common/utils/date.util';
import { formatMinutesAs24Hour, parseTimeToMinutes } from '../../common/utils/time.util';
import type { Prisma } from '../../generated/prisma/client';

export type AvailabilityRow = { id: number; startTime: string; endTime: string };

/** Statuses in which a booking occupies its Tasker's time. */
export const LIVE_BOOKING_STATUSES = [
  'pending',
  'awaiting_payment',
  'confirmed',
  'en_route',
  'arrived',
  'in_progress',
  'awaiting_customer_approval',
];

/** When an unanswered booking request started waiting for its current Tasker. */
export const pendingSince = (booking: { createdAt: Date; pendingSince: Date | null }): Date =>
  booking.pendingSince ?? booking.createdAt;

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

/**
 * Books [slot.startTime, slot.endTime] out of the open window rows that cover
 * it: the first row becomes the booked range, any time left before or after
 * is re-opened as its own row, and fully swallowed rows are removed (or hidden
 * when an old booking still references them).
 */
export async function claimAvailabilityRange(
  transaction: Prisma.TransactionClient,
  taskerId: number,
  date: string,
  slot: { startTime: string; endTime: string; cover: AvailabilityRow[] },
): Promise<number> {
  const start = parseTimeToMinutes(slot.startTime) ?? 0;
  const end = parseTimeToMinutes(slot.endTime) ?? start;
  for (const row of slot.cover) {
    const claimed = await transaction.userAvailability.updateMany({
      where: { id: row.id, isBooked: false },
      data: { isBooked: true },
    });
    if (claimed.count !== 1) {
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
