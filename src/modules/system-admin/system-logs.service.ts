import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { normalizePagination } from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import type { Prisma } from '../../generated/prisma/client';

export interface SystemLogQuery {
  q?: string;
  level?: string;
  category?: string;
  event?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Brevo transactional event names, mapped to a plain-English outcome. */
const BREVO_EVENT_LABEL: Record<string, { label: string; tone: 'ok' | 'warn' | 'bad' | 'info' }> = {
  requests: { label: 'Sent to Brevo', tone: 'info' },
  delivered: { label: 'Delivered to inbox server', tone: 'ok' },
  opened: { label: 'Opened', tone: 'ok' },
  uniqueOpened: { label: 'Opened', tone: 'ok' },
  clicks: { label: 'Link clicked', tone: 'ok' },
  deferred: { label: 'Delayed by receiving server', tone: 'warn' },
  softBounces: { label: 'Soft bounce (temporary)', tone: 'warn' },
  hardBounces: { label: 'Hard bounce (address rejected)', tone: 'bad' },
  blocked: { label: 'Blocked by Brevo', tone: 'bad' },
  invalid: { label: 'Invalid address', tone: 'bad' },
  spam: { label: 'Marked as spam', tone: 'bad' },
  unsubscribed: { label: 'Unsubscribed', tone: 'warn' },
  error: { label: 'Error', tone: 'bad' },
  loadedByProxy: { label: 'Loaded by mail proxy', tone: 'info' },
};

@Injectable()
export class SystemLogsService {
  private readonly logger = new Logger(SystemLogsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async list(query: SystemLogQuery) {
    const { page, limit, offset } = normalizePagination(query.page, query.limit, 50);
    const q = query.q?.trim();
    const where: Prisma.SystemLogWhereInput = {
      ...(query.level ? { level: query.level } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.event ? { event: query.event } : {}),
      ...(query.from || query.to
        ? { createdAt: { ...(query.from ? { gte: new Date(query.from) } : {}), ...(query.to ? { lte: new Date(query.to) } : {}) } }
        : {}),
      ...(q
        ? EMAIL_RE.test(q)
          ? { email: q.toLowerCase() }
          : {
              OR: [
                { email: { contains: q.toLowerCase() } },
                { message: { contains: q, mode: 'insensitive' } },
                { event: { contains: q, mode: 'insensitive' } },
                { path: { contains: q, mode: 'insensitive' } },
                { requestId: q },
                ...(/^\d+$/.test(q) ? [{ userId: Number(q) }] : []),
              ],
            }
        : {}),
    };
    const since24h = new Date(Date.now() - 86_400_000);
    const [rows, totalItems, last24h] = await Promise.all([
      this.prisma.systemLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: offset, take: limit }),
      this.prisma.systemLog.count({ where }),
      this.prisma.systemLog.groupBy({ by: ['level'], where: { createdAt: { gte: since24h } }, _count: { _all: true } }),
    ]);
    const count = (level: string) => last24h.find((row) => row.level === level)?._count._all ?? 0;
    return {
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
      summary24h: { info: count('info'), warn: count('warn'), error: count('error') },
      items: rows,
    };
  }

  /**
   * One-stop answer to "this person says they never got our email": the
   * account, every send we attempted to that address, the in-app notification
   * email queue, and what Brevo says happened after it accepted the message.
   */
  async emailCheck(rawEmail: string) {
    const email = rawEmail.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new BadRequestException('Enter a full email address');

    const user = await this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        accountStatus: true,
        isVerified: true,
        createdAt: true,
        lastLoginAt: true,
        deletedAt: true,
      },
    });

    const [sends, notificationEmails, brevo] = await Promise.all([
      this.prisma.systemLog.findMany({
        where: { email, category: { in: ['email', 'auth'] } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      user
        ? this.prisma.emailNotificationDelivery.findMany({
            where: { userId: user.id },
            orderBy: { createdAt: 'desc' },
            take: 20,
            select: {
              id: true,
              status: true,
              attempts: true,
              lastError: true,
              sentAt: true,
              createdAt: true,
              notification: { select: { type: true, title: true } },
            },
          })
        : Promise.resolve([]),
      this.brevoEvents(email),
    ]);

    return {
      email,
      account: user
        ? {
            id: user.id,
            name: `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || null,
            role: user.role,
            status: user.deletedAt ? 'deleted' : user.accountStatus,
            emailVerified: user.isVerified,
            createdAt: user.createdAt,
            lastLoginAt: user.lastLoginAt,
          }
        : null,
      sends,
      notificationEmails: notificationEmails.map((row) => ({
        id: row.id,
        status: row.status,
        attempts: row.attempts,
        lastError: row.lastError,
        sentAt: row.sentAt,
        createdAt: row.createdAt,
        type: row.notification.type,
        title: row.notification.title,
      })),
      provider: brevo,
      diagnosis: diagnose({ hasAccount: Boolean(user), sends, brevo }),
    };
  }

  async brevoUnblock(rawEmail: string) {
    const email = rawEmail.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new BadRequestException('Enter a full email address');
    const apiKey = this.config.get<string>('mail.brevoApiKey');
    if (!apiKey) throw new ServiceUnavailableException('Brevo is not configured');
    const response = await fetch(`https://api.brevo.com/v3/smtp/blockedContacts/${encodeURIComponent(email)}`, {
      method: 'DELETE',
      headers: { 'api-key': apiKey, Accept: 'application/json' },
    });
    if (response.status === 404) return { unblocked: false, reason: 'Not on the Brevo block list' };
    if (!response.ok) throw new ServiceUnavailableException(`Brevo refused (${response.status})`);
    return { unblocked: true };
  }

  private async brevoEvents(email: string) {
    const apiKey = this.config.get<string>('mail.brevoApiKey');
    if (!apiKey) return { configured: false as const, events: [] as BrevoEvent[], blocked: false };
    try {
      const params = new URLSearchParams({ email, limit: '50', sort: 'desc', days: '30' });
      const response = await fetch(`https://api.brevo.com/v3/smtp/statistics/events?${params.toString()}`, {
        headers: { 'api-key': apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        return { configured: true as const, events: [] as BrevoEvent[], blocked: false, error: `Brevo returned ${response.status}` };
      }
      const payload = (await response.json()) as { events?: Array<Record<string, unknown>> };
      const events: BrevoEvent[] = (payload.events ?? []).map((event) => {
        const name = String(event.event ?? '');
        const meta = BREVO_EVENT_LABEL[name] ?? { label: name, tone: 'info' as const };
        return {
          at: String(event.date ?? ''),
          event: name,
          label: meta.label,
          tone: meta.tone,
          subject: typeof event.subject === 'string' ? event.subject : null,
          reason: typeof event.reason === 'string' ? event.reason : null,
          messageId: typeof event.messageId === 'string' ? event.messageId : null,
        };
      });
      return { configured: true as const, events, blocked: events.some((event) => event.event === 'blocked' || event.event === 'hardBounces') };
    } catch (error) {
      this.logger.warn(`Brevo events lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return { configured: true as const, events: [] as BrevoEvent[], blocked: false, error: 'Brevo could not be reached' };
    }
  }
}

export interface BrevoEvent {
  at: string;
  event: string;
  label: string;
  tone: 'ok' | 'warn' | 'bad' | 'info';
  subject: string | null;
  reason: string | null;
  messageId: string | null;
}

function diagnose(input: {
  hasAccount: boolean;
  sends: Array<{ event: string; createdAt: Date }>;
  brevo: { configured: boolean; events: BrevoEvent[]; error?: string };
}): { tone: 'ok' | 'warn' | 'bad' | 'info'; text: string } {
  const latest = input.brevo.events[0];
  if (latest && (latest.event === 'blocked' || latest.event === 'hardBounces' || latest.event === 'invalid')) {
    return { tone: 'bad', text: `Brevo is not delivering to this address: ${latest.label}${latest.reason ? ` (${latest.reason})` : ''}. Unblock it below if the address is correct.` };
  }
  if (latest && latest.event === 'spam') return { tone: 'bad', text: 'This person marked one of our emails as spam, so their provider may hide new ones. Ask them to check spam and mark Latache as safe.' };
  const failed = input.sends.find((send) => send.event === 'email_failed');
  if (failed && input.sends[0]?.event === 'email_failed') return { tone: 'bad', text: 'Our last send to this address failed before reaching Brevo. See the error in the log below.' };
  if (latest && (latest.event === 'delivered' || latest.event === 'opened' || latest.event === 'uniqueOpened' || latest.event === 'clicks')) {
    return { tone: 'ok', text: 'Brevo delivered our latest email to their mail server. If they still cannot see it, it is in their spam or promotions folder.' };
  }
  if (latest && (latest.event === 'deferred' || latest.event === 'softBounces')) return { tone: 'warn', text: 'Their mail server is temporarily refusing our emails. Brevo retries automatically; a full inbox is a common cause.' };
  if (!input.sends.length && !input.brevo.events.length) {
    return { tone: 'info', text: input.hasAccount ? 'No email has been sent to this address since logging started.' : 'No account and no emails for this address. Check the spelling.' };
  }
  return { tone: 'info', text: 'Sent from our side; waiting for Brevo to report the outcome.' };
}
