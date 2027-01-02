import type { Prisma } from '../../generated/prisma/client';
import { SUPPORT_PRIORITIES, type SupportPriority } from './support.constants';

/** Hours the team has to send the first reply, and to solve the ticket. */
export const SLA_HOURS: Record<SupportPriority, { firstReply: number; solve: number }> = {
  urgent: { firstReply: 1, solve: 24 },
  high: { firstReply: 4, solve: 48 },
  normal: { firstReply: 24, solve: 120 },
  low: { firstReply: 48, solve: 168 },
};
/** The clock stops while we wait for the user; resumeClock() then moves the deadline by that time. */
const RUNNING = ['open', 'in_progress', 'escalated'];
const HOUR = 3_600_000;

export interface TicketSla {
  stage: 'first_reply' | 'solve';
  dueAt: string;
  state: 'on_track' | 'due_soon' | 'overdue';
}

export const ticketSla = (
  ticket: { priority: string; status: string; slaStartAt: Date; firstResponseAt: Date | null },
  now = Date.now(),
): TicketSla | null => {
  const hours = SLA_HOURS[ticket.priority as SupportPriority] as (typeof SLA_HOURS)[SupportPriority] | undefined;
  if (!hours || !RUNNING.includes(ticket.status)) return null;
  const stage = ticket.firstResponseAt ? 'solve' : 'first_reply';
  const allowed = (stage === 'solve' ? hours.solve : hours.firstReply) * HOUR;
  const dueAt = ticket.slaStartAt.getTime() + allowed;
  const left = dueAt - now;
  return { stage, dueAt: new Date(dueAt).toISOString(), state: left < 0 ? 'overdue' : left < allowed / 4 ? 'due_soon' : 'on_track' };
};

/** What to store when a ticket stops waiting for the user: the time it waited does not count. */
export const resumeClock = (ticket: { slaStartAt: Date; waitingSince: Date | null }, now: Date): { waitingSince: null; slaStartAt?: Date } => ({
  waitingSince: null,
  ...(ticket.waitingSince ? { slaStartAt: new Date(ticket.slaStartAt.getTime() + Math.max(0, now.getTime() - ticket.waitingSince.getTime())) } : {}),
});

/** The same rule as ticketSla(), as a database filter. */
export const overdueWhere = (now = Date.now()): Prisma.SupportTicketWhereInput => ({
  status: { in: RUNNING },
  OR: SUPPORT_PRIORITIES.flatMap((priority) => [
    { priority, firstResponseAt: null, slaStartAt: { lt: new Date(now - SLA_HOURS[priority].firstReply * HOUR) } },
    { priority, firstResponseAt: { not: null }, slaStartAt: { lt: new Date(now - SLA_HOURS[priority].solve * HOUR) } },
  ]),
});
