import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import type { Prisma } from '../../generated/prisma/client';

export type SystemLogLevel = 'info' | 'warn' | 'error';
export type SystemLogCategory = 'email' | 'http' | 'auth' | 'payment' | 'job' | 'system';

export interface SystemLogEntry {
  level: SystemLogLevel;
  category: SystemLogCategory;
  event: string;
  message: string;
  email?: string | null;
  userId?: number | null;
  requestId?: string | null;
  method?: string | null;
  path?: string | null;
  statusCode?: number | null;
  context?: Record<string, unknown> | null;
}

const DAY_MS = 86_400_000;
/** Secrets must never land in the log table, even inside an error message. */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/(xkeysib|xsmtpsib|re|sk|pk|rk)_[A-Za-z0-9-]{12,}/g, '<redacted-key>'],
  [/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer <redacted>'],
  [/("?(password|token|otp|code|pin|secret|apiKey|api-key)"?\s*[:=]\s*)"?[^",\s}]+"?/gi, '$1<redacted>'],
];

/**
 * Writes the admin-searchable technical log (SystemLogs table). Every call is
 * fire-and-forget: a logging failure must never break the request or email
 * send that triggered it, so errors are swallowed to the console.
 */
@Injectable()
export class SystemLogService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SystemLogService.name);
  private purgeTimer: NodeJS.Timeout | null = null;
  private readonly retentionDays = Math.max(7, Number(process.env.SYSTEM_LOG_RETENTION_DAYS ?? 60) || 60);

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    // First purge a minute after boot, then daily.
    this.purgeTimer = setTimeout(() => {
      void this.purge();
      this.purgeTimer = setInterval(() => void this.purge(), DAY_MS);
      this.purgeTimer.unref?.();
    }, 60_000);
    this.purgeTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.purgeTimer) clearTimeout(this.purgeTimer);
  }

  record(entry: SystemLogEntry): void {
    if (process.env.NODE_ENV === 'test') return;
    const data: Prisma.SystemLogCreateInput = {
      level: entry.level,
      category: entry.category,
      event: entry.event.slice(0, 64),
      message: scrub(entry.message).slice(0, 1000),
      email: entry.email ? entry.email.trim().toLowerCase().slice(0, 254) : null,
      userId: entry.userId ?? null,
      requestId: entry.requestId?.slice(0, 64) ?? null,
      method: entry.method?.slice(0, 8) ?? null,
      path: entry.path?.slice(0, 300) ?? null,
      statusCode: entry.statusCode ?? null,
      context: entry.context ? safeContext(entry.context) : undefined,
    };
    this.prisma.systemLog.create({ data }).catch((error: unknown) => {
      this.logger.warn(`Could not write system log: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private async purge(): Promise<void> {
    try {
      const cutoff = new Date(Date.now() - this.retentionDays * DAY_MS);
      const { count } = await this.prisma.systemLog.deleteMany({ where: { createdAt: { lt: cutoff } } });
      if (count) this.logger.log(`Purged ${count} system log entries older than ${this.retentionDays} days`);
    } catch (error) {
      this.logger.warn(`System log purge failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function scrub(value: string): string {
  return SECRET_PATTERNS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), value);
}

function safeContext(context: Record<string, unknown>): Prisma.InputJsonValue {
  try {
    const text = scrub(JSON.stringify(context));
    return text.length <= 8000 ? (JSON.parse(text) as Prisma.InputJsonValue) : { truncated: text.slice(0, 8000) };
  } catch {
    return { unserializable: true };
  }
}
