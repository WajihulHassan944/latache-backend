import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomInt } from 'crypto';
import { Prisma } from '../../generated/prisma/client';
import { normalizePagination } from '../../common/utils/pagination.util';
import { bookingRef } from '../../common/utils/booking-ref.util';
import { escapeHtml } from '../../common/utils/html.util';
import { PrismaService } from '../../database/prisma.service';
import { AdminAlertsService } from '../admin-alerts/admin-alerts.service';
import { AdminAuditService } from '../admin-audit/admin-audit.service';
import { MailService } from '../mail/mail.service';
import { latacheEmailLayout } from '../mail/email-layout';
import type { CreateSafetyReportDto, SafetyReportsQueryDto, UpdateSafetyReportDto } from './safety.dto';

/** Booking states in which a job is under way (or about to be). */
export const SAFETY_ACTIVE_STATUSES = ['confirmed', 'arrived', 'in_progress', 'awaiting_customer_approval'] as const;
/** A report can still be filed this long after the job was completed. */
export const SAFETY_AFTER_COMPLETION_MS = 24 * 60 * 60 * 1000;
/** Cap per reporter per booking, so a stuck button cannot flood the safety team. */
export const SAFETY_MAX_REPORTS_PER_BOOKING = 5;

const CATEGORY_LABELS: Record<string, string> = {
  unsafe: 'Feels unsafe',
  harassment: 'Harassment or threats',
  injury: 'Injury or accident',
  property_damage: 'Property damage',
  theft: 'Theft',
  other: 'Other',
};

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

type ReportWithRelations = Prisma.SafetyReportGetPayload<{
  include: {
    reporter: { select: { id: true; firstName: true; lastName: true; email: true; phoneCountryCode: true; phoneNumber: true } };
    booking: {
      select: {
        id: true;
        status: true;
        bookingDate: true;
        startTime: true;
        venueAddress: true;
        customerId: true;
        taskerId: true;
        customer: { select: { id: true; firstName: true; lastName: true; phoneCountryCode: true; phoneNumber: true } };
        tasker: { select: { id: true; firstName: true; lastName: true; phoneCountryCode: true; phoneNumber: true } };
      };
    };
  };
}>;

const REPORT_INCLUDE = {
  reporter: { select: { id: true, firstName: true, lastName: true, email: true, phoneCountryCode: true, phoneNumber: true } },
  booking: {
    select: {
      id: true,
      status: true,
      bookingDate: true,
      startTime: true,
      venueAddress: true,
      customerId: true,
      taskerId: true,
      customer: { select: { id: true, firstName: true, lastName: true, phoneCountryCode: true, phoneNumber: true } },
      tasker: { select: { id: true, firstName: true, lastName: true, phoneCountryCode: true, phoneNumber: true } },
    },
  },
} as const;

const fullName = (u: { firstName: string | null; lastName: string | null } | null | undefined) =>
  `${u?.firstName ?? ''} ${u?.lastName ?? ''}`.trim();
const phoneOf = (u: { phoneCountryCode: string | null; phoneNumber: string | null } | null | undefined) =>
  `${u?.phoneCountryCode ?? ''}${u?.phoneNumber ?? ''}`.trim() || null;

@Injectable()
export class SafetyService {
  private readonly logger = new Logger(SafetyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly alerts: AdminAlertsService,
    private readonly audit: AdminAuditService,
    private readonly mail: MailService,
  ) {}

  // ───────── reporter side ─────────

  async create(userId: number, bookingId: number, dto: CreateSafetyReportDto) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: { id: true, status: true, customerId: true, taskerId: true, taskCompletedAt: true },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    const reporterRole = booking.customerId === userId ? 'customer' : booking.taskerId === userId ? 'tasker' : null;
    if (!reporterRole) throw new ForbiddenException('You are not part of this booking');

    if (!this.canReport(booking)) {
      throw new BadRequestException(
        'Safety reports can be sent while a job is booked or under way, and up to 24 hours after it is completed. For anything else, contact support.',
      );
    }
    if ((dto.lat === undefined) !== (dto.lng === undefined)) {
      throw new BadRequestException('Send both lat and lng, or neither');
    }

    const already = await this.prisma.safetyReport.count({ where: { bookingId, reporterId: userId } });
    if (already >= SAFETY_MAX_REPORTS_PER_BOOKING) {
      throw new BadRequestException('You already sent several reports for this booking. Our safety team is on it; if you are in danger call 19.');
    }

    const report = await this.createWithUniqueReference({
      bookingId,
      reporterId: userId,
      reporterRole,
      category: dto.category,
      message: dto.message || null,
      locationLat: dto.lat ?? null,
      locationLng: dto.lng ?? null,
      bookingStatus: booking.status,
    });

    const ref = bookingRef(bookingId);
    await this.alerts.raise({
      type: 'safety.report',
      severity: 'critical',
      title: `SOS ${report.reference}: ${CATEGORY_LABELS[dto.category] ?? dto.category} (${ref})`,
      body: `${reporterRole === 'customer' ? 'Customer' : 'Tasker'} report${dto.message ? ` · ${dto.message.slice(0, 200)}` : ''}`,
      link: `/admin/safety?open=${report.id}`,
      entityType: 'safety_report',
      entityId: report.id,
    });

    // Never block or fail the reporter's request on email delivery.
    void this.emailSafetyTeam(report.id).catch((error) =>
      this.logger.warn(`Safety ${report.reference}: team email failed: ${error instanceof Error ? error.message : String(error)}`),
    );

    return this.serializeForReporter(report);
  }

  async listMine(userId: number, bookingId: number) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: { id: true, status: true, customerId: true, taskerId: true, taskCompletedAt: true },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.customerId !== userId && booking.taskerId !== userId) {
      throw new ForbiddenException('You are not part of this booking');
    }
    const reports = await this.prisma.safetyReport.findMany({
      where: { bookingId, reporterId: userId },
      orderBy: { createdAt: 'desc' },
    });
    return { canReport: this.canReport(booking), items: reports.map((r) => this.serializeForReporter(r)) };
  }

  canReport(booking: { status: string; taskCompletedAt: Date | null }, now = new Date()): boolean {
    if ((SAFETY_ACTIVE_STATUSES as readonly string[]).includes(booking.status)) return true;
    if (booking.status === 'completed' && booking.taskCompletedAt) {
      return now.getTime() - booking.taskCompletedAt.getTime() <= SAFETY_AFTER_COMPLETION_MS;
    }
    return false;
  }

  // ───────── admin side ─────────

  async list(query: SafetyReportsQueryDto) {
    const { page, limit, offset } = normalizePagination(query.page, query.limit, 30);
    const where: Prisma.SafetyReportWhereInput = query.status ? { status: query.status } : {};
    const [rows, totalItems, grouped] = await Promise.all([
      this.prisma.safetyReport.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
        include: REPORT_INCLUDE,
      }),
      this.prisma.safetyReport.count({ where }),
      this.prisma.safetyReport.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    const counts = { open: 0, acknowledged: 0, resolved: 0 } as Record<string, number>;
    for (const g of grouped) counts[g.status] = g._count._all;
    return {
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
      counts,
      items: rows.map((r) => this.serializeForAdmin(r)),
    };
  }

  async get(id: string) {
    const row = await this.prisma.safetyReport.findUnique({ where: { id }, include: REPORT_INCLUDE });
    if (!row) throw new NotFoundException('Safety report not found');
    return this.serializeForAdmin(row);
  }

  async update(adminId: number, id: string, dto: UpdateSafetyReportDto) {
    const row = await this.prisma.safetyReport.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Safety report not found');
    if (dto.status === undefined && dto.adminNote === undefined) {
      throw new BadRequestException('Nothing to update');
    }
    const now = new Date();
    const data: Prisma.SafetyReportUpdateInput = {};
    if (dto.adminNote !== undefined) data.adminNote = dto.adminNote || null;
    if (dto.status && dto.status !== row.status) {
      data.status = dto.status;
      if (dto.status === 'acknowledged' || (dto.status === 'resolved' && !row.acknowledgedAt)) {
        data.acknowledgedAt = row.acknowledgedAt ?? now;
        data.acknowledgedById = row.acknowledgedById ?? adminId;
      }
      if (dto.status === 'resolved') {
        data.resolvedAt = now;
        data.resolvedById = adminId;
      } else {
        data.resolvedAt = null;
        data.resolvedById = null;
      }
      if (dto.status === 'open') {
        data.acknowledgedAt = null;
        data.acknowledgedById = null;
      }
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.safetyReport.update({ where: { id }, data });
      await this.audit.record(
        {
          actorId: adminId,
          targetUserId: row.reporterId,
          action: 'safety_report.update',
          entityType: 'safety_report',
          entityId: id,
          metadata: { from: row.status, to: dto.status ?? row.status, noteChanged: dto.adminNote !== undefined },
        },
        tx,
      );
    });
    return this.get(id);
  }

  // ───────── helpers ─────────

  private async createWithUniqueReference(data: Omit<Prisma.SafetyReportUncheckedCreateInput, 'reference'>) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const reference = `SR-${Array.from({ length: 5 }, () => REF_ALPHABET[randomInt(REF_ALPHABET.length)]).join('')}`;
      try {
        return await this.prisma.safetyReport.create({ data: { ...data, reference } });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') continue;
        throw error;
      }
    }
    throw new Error('Could not allocate a safety report reference');
  }

  private serializeForReporter(r: { id: string; reference: string; category: string; status: string; createdAt: Date }) {
    return {
      id: r.id,
      reference: r.reference,
      category: r.category,
      // The reporter only needs to know it was received and whether someone picked it up.
      status: r.status,
      createdAt: r.createdAt.toISOString(),
    };
  }

  private serializeForAdmin(r: ReportWithRelations) {
    const b = r.booking;
    const reporterIsCustomer = r.reporterRole === 'customer';
    const other = reporterIsCustomer ? b.tasker : b.customer;
    return {
      id: r.id,
      reference: r.reference,
      status: r.status,
      category: r.category,
      categoryLabel: CATEGORY_LABELS[r.category] ?? r.category,
      message: r.message,
      location:
        r.locationLat !== null && r.locationLng !== null
          ? { lat: Number(r.locationLat), lng: Number(r.locationLng) }
          : null,
      adminNote: r.adminNote,
      createdAt: r.createdAt.toISOString(),
      acknowledgedAt: r.acknowledgedAt?.toISOString() ?? null,
      resolvedAt: r.resolvedAt?.toISOString() ?? null,
      reporter: {
        id: r.reporter.id,
        role: r.reporterRole,
        name: fullName(r.reporter),
        email: r.reporter.email,
        phone: phoneOf(r.reporter),
      },
      otherParty: other
        ? { id: other.id, role: reporterIsCustomer ? 'tasker' : 'customer', name: fullName(other), phone: phoneOf(other) }
        : null,
      booking: {
        id: String(b.id),
        ref: bookingRef(b.id),
        status: b.status,
        statusWhenReported: r.bookingStatus,
        date: b.bookingDate.toISOString().slice(0, 10),
        startTime: b.startTime,
        address: b.venueAddress,
      },
    };
  }

  /** Emails every active admin who can see safety reports (and super admins). */
  private async emailSafetyTeam(reportId: string) {
    const report = await this.get(reportId);
    const admins = await this.prisma.user.findMany({
      where: {
        deletedAt: null,
        OR: [{ role: 'super_admin' }, { role: 'admin', permissions: { has: 'safety.read' } }],
      },
      select: { email: true },
    });
    const recipients = [...new Set(admins.map((a) => a.email).filter(Boolean))];
    if (!recipients.length) return;

    const base = (process.env.WEB_APP_URL ?? 'https://xn--latche-yta.com').replace(/\/+$/, '');
    const link = `${base}/admin/safety?open=${report.id}`;
    const rows: Array<[string, string]> = [
      ['Reference', report.reference],
      ['Category', report.categoryLabel],
      ['Booking', `${report.booking.ref} (${report.booking.statusWhenReported})`],
      ['Reported by', `${report.reporter.name || '-'} (${report.reporter.role}) ${report.reporter.phone ?? ''}`.trim()],
      ['Other party', report.otherParty ? `${report.otherParty.name || '-'} (${report.otherParty.role}) ${report.otherParty.phone ?? ''}`.trim() : '-'],
      ['Address', report.booking.address || '-'],
      ['Shared location', report.location ? `https://maps.google.com/?q=${report.location.lat},${report.location.lng}` : 'Not shared'],
      ['Message', report.message || '-'],
    ];
    const subject = `[SOS] ${report.reference} ${report.categoryLabel} on ${report.booking.ref}`;
    const html = latacheEmailLayout({
      documentTitle: subject,
      preheader: `Safety report ${report.reference} needs attention now.`,
      content: `
        <h1 style="margin:0 0 12px;font-size:22px;color:#b42318;">Safety report: act now</h1>
        <p style="margin:0 0 16px;">A ${escapeHtml(report.reporter.role)} sent an SOS from booking ${escapeHtml(report.booking.ref)}. Contact them as soon as possible.</p>
        <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:14px;">
          ${rows
            .map(
              ([k, v]) =>
                `<tr><td style="padding:6px 12px 6px 0;color:#6b5b53;white-space:nowrap;vertical-align:top;">${escapeHtml(k)}</td><td style="padding:6px 0;">${escapeHtml(v)}</td></tr>`,
            )
            .join('')}
        </table>
        <p style="margin:20px 0 0;"><a href="${escapeHtml(link)}" style="display:inline-block;background:#b42318;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:700;">Open the report</a></p>`,
    });
    const text = [`SAFETY REPORT ${report.reference}`, ...rows.map(([k, v]) => `${k}: ${v}`), `Open: ${link}`].join('\n');
    for (const to of recipients) {
      try {
        await this.mail.sendRenderedEmail({ to, subject, html, text });
      } catch (error) {
        this.logger.warn(`Safety ${report.reference}: email to an admin failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
