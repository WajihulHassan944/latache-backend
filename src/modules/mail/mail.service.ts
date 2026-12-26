import { invoiceEmailTemplate } from './invoice-email.template';

import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SystemLogService } from '../../infrastructure/observability/system-log.service';
import { ConfigService } from '@nestjs/config';
import { MAIL_TRANSPORTER } from './mail.constants';
import type { MailRecipientAddress, MailTransporter } from './mail.types';
import {
  adminWelcomeTemplate,
  bookingLifecycleEmailTemplate,
  disputeLifecycleEmailTemplate,
  emailPlainText,
  emailSubject,
  passwordResetOtpTemplate,
  payoutPinResetOtpTemplate,
  verificationEmailTemplate,
} from './email-templates';

export interface MailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}


@Injectable()
export class MailService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MailService.name);

  constructor(
    @Inject(MAIL_TRANSPORTER) private readonly transporter: MailTransporter,
    private readonly config: ConfigService,
    @Optional() private readonly systemLog?: SystemLogService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.isResendEnabled() || this.isBrevoEnabled()) return;
    if (!this.config.get<boolean>('mail.verifyOnBootstrap', false)) return;
    try {
      await this.transporter.verify();
      this.logger.log('SMTP transport verified');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`SMTP verification failed: ${message}`);
      if (this.config.get<boolean>('mail.verifyOnBootstrapFatal', false)) {
        throw new Error('SMTP configuration could not be verified');
      }
      this.logger.warn(
        'Continuing startup because SMTP_VERIFY_ON_BOOTSTRAP_FATAL is disabled; email sends will fail with a controlled 503 until SMTP connectivity recovers',
      );
    }
  }

  onModuleDestroy(): void {
    this.transporter.close();
  }

  async sendVerificationEmail(params: {
    to: string;
    name: string;
    otp: number;
    device?: string;
    locale?: string;
  }): Promise<void> {
    const expiryMinutes = this.config.get<number>('auth.otpExpiresInMinutes', 5);
    await this.send({
      to: params.to,
      subject: emailSubject('verification', params.locale),
      html: verificationEmailTemplate({ ...params, expiryMinutes }),
      text: emailPlainText('verification', {
        locale: params.locale,
        otp: params.otp,
        expiryMinutes,
      }),
    });
  }

  async sendPasswordResetOtp(params: {
    to: string;
    name: string;
    otp: number;
    locale?: string;
  }): Promise<void> {
    const expiryMinutes = this.config.get<number>('auth.passwordResetOtpExpiresInMinutes', 15);
    await this.send({
      to: params.to,
      subject: emailSubject('password-reset', params.locale),
      html: passwordResetOtpTemplate({ ...params, expiryMinutes }),
      text: emailPlainText('password-reset', {
        locale: params.locale,
        otp: params.otp,
        expiryMinutes,
      }),
    });
  }

  async sendPayoutPinResetOtp(params: {
    to: string;
    name: string;
    otp: number;
    locale?: string;
  }): Promise<void> {
    const expiryMinutes = this.config.get<number>('auth.passwordResetOtpExpiresInMinutes', 15);
    await this.send({
      to: params.to,
      subject: emailSubject('payout-pin-reset', params.locale),
      html: payoutPinResetOtpTemplate({ ...params, expiryMinutes }),
      text: emailPlainText('payout-pin-reset', {
        locale: params.locale,
        otp: params.otp,
        expiryMinutes,
      }),
    });
  }

  async sendAdminWelcomeEmail(params: {
    to: string;
    name: string;
    temporaryPassword: string;
    adminRole: string;
    locale?: string;
  }): Promise<void> {
    await this.send({
      to: params.to,
      subject: emailSubject('admin-welcome', params.locale),
      html: adminWelcomeTemplate({
        name: params.name,
        email: params.to,
        temporaryPassword: params.temporaryPassword,
        adminRole: params.adminRole,
        locale: params.locale,
      }),
      text: emailPlainText('admin-welcome', {
        locale: params.locale,
        email: params.to,
        temporaryPassword: params.temporaryPassword,
      }),
    });
  }

  async sendDisputeLifecycleEmail(params: {
    to: string;
    name: string;
    disputeId: string;
    eventType: string;
    detail: string;
    locale?: string;
  }): Promise<void> {
    const rendered = disputeLifecycleEmailTemplate(params);
    await this.send({
      to: params.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
  }

  async sendBookingLifecycleEmail(params: {
    to: string;
    name: string;
    entityType?: string | null;
    entityId?: string | null;
    title: string;
    body: string;
    locale?: string;
    details?: Array<{ label: string; value: string }>;
    actionUrl?: string;
    actionLabel?: string;
  }): Promise<void> {
    const rendered = bookingLifecycleEmailTemplate(params);
    await this.send({
      to: params.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
  }

  /** Pre-rendered branded email (Careers confirmations, candidate templates, ...). */
  async sendRenderedEmail(params: { to: string; subject: string; html: string; text: string }): Promise<void> {
    await this.send(params);
  }

  async sendInvoiceEmail(params: {
    to: string;
    name: string;
    number: string;
    kind: 'booking' | 'tasker_deposit' | 'late_cancellation' | 'no_show';
    bookingId: string | null;
    total: string;
    locale?: string;
    pdf: Buffer;
  }): Promise<void> {
    const rendered = invoiceEmailTemplate(params);
    await this.send({
      to: params.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      attachments: [{ filename: `${params.number}.pdf`, content: params.pdf, contentType: 'application/pdf' }],
    });
  }

  private async send(params: {
    to: string;
    subject: string;
    html: string;
    text: string;
    attachments?: MailAttachment[];
  }): Promise<void> {
    const provider = this.isResendEnabled() ? 'resend' : this.isBrevoEnabled() ? 'brevo' : 'smtp';
    try {
      let messageId: string | undefined;
      if (provider === 'resend') {
        messageId = await this.sendWithResend(params);
      } else if (provider === 'brevo') {
        messageId = await this.sendWithBrevo(params);
      } else {
        const delivery = await this.transporter.sendMail({
          from: this.config.getOrThrow<string>('mail.from'),
          ...(this.replyTo() ? { replyTo: this.replyTo() } : {}),
          ...params,
        });
        const requestedRecipient = this.normalizeRecipient(params.to);
        const acceptedRecipients = delivery.accepted.map((recipient) =>
          this.normalizeRecipient(recipient),
        );
        if (!acceptedRecipients.includes(requestedRecipient)) {
          throw new Error('SMTP_RECIPIENT_NOT_ACCEPTED');
        }

        const responseCode = /^\d{3}/.exec(delivery.response ?? '')?.[0] ?? 'unknown';
        messageId = delivery.messageId || undefined;
        this.logger.log(
          JSON.stringify({
            event: 'smtp_delivery_accepted',
            provider: 'smtp',
            recipientDomain: requestedRecipient.split('@')[1] ?? 'unknown',
            messageId: delivery.messageId || 'unknown',
            responseCode,
          }),
        );
      }
      this.systemLog?.record({
        level: 'info',
        category: 'email',
        event: 'email_sent',
        message: `Accepted by ${provider}: "${params.subject}"`,
        email: params.to,
        context: { provider, subject: params.subject, messageId: messageId ?? null, attachments: params.attachments?.length ?? 0 },
      });
    } catch (error) {
      const message = this.safeErrorMessage(error);
      this.logger.error(`Email delivery failed: ${message}`);
      this.systemLog?.record({
        level: 'error',
        category: 'email',
        event: 'email_failed',
        message: `${provider} rejected "${params.subject}": ${message}`,
        email: params.to,
        context: { provider, subject: params.subject },
      });
      throw new ServiceUnavailableException('Email delivery is temporarily unavailable');
    }
  }

  private isResendEnabled(): boolean {
    return (
      this.config.get<string>('mail.provider', 'smtp') === 'resend' &&
      Boolean(this.config.get<string>('mail.resendApiKey'))
    );
  }

  private async sendWithResend(params: {
    to: string;
    subject: string;
    html: string;
    text: string;
    attachments?: MailAttachment[];
  }): Promise<string | undefined> {
    const apiKey = this.config.getOrThrow<string>('mail.resendApiKey');
    const from = this.config.get<string>('mail.resendFrom') ?? this.config.getOrThrow<string>('mail.from');
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Latache-Backend/3.33.0',
      },
      body: JSON.stringify({
        from,
        ...(this.replyTo() ? { reply_to: this.replyTo() } : {}),
        to: [params.to],
        subject: params.subject,
        html: params.html,
        text: params.text,
        ...(params.attachments?.length
          ? { attachments: params.attachments.map((file) => ({ filename: file.filename, content: file.content.toString('base64') })) }
          : {}),
      }),
    });

    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`RESEND_EMAIL_FAILED_${response.status}:${detail.slice(0, 500)}`);
    }

    const payload = (await response.json()) as { id?: string };
    const requestedRecipient = this.normalizeRecipient(params.to);
    this.logger.log(
      JSON.stringify({
        event: 'email_delivery_accepted',
        provider: 'resend',
        recipientDomain: requestedRecipient.split('@')[1] ?? 'unknown',
        messageId: payload.id ?? 'unknown',
      }),
    );
    return payload.id;
  }

  private isBrevoEnabled(): boolean {
    return (
      this.config.get<string>('mail.provider', 'smtp') === 'brevo' &&
      Boolean(this.config.get<string>('mail.brevoApiKey'))
    );
  }

  private async sendWithBrevo(params: {
    to: string;
    subject: string;
    html: string;
    text: string;
    attachments?: MailAttachment[];
  }): Promise<string | undefined> {
    const apiKey = this.config.getOrThrow<string>('mail.brevoApiKey');
    const from = this.config.get<string>('mail.brevoFrom') ?? this.config.getOrThrow<string>('mail.from');
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'Latache-Backend/3.33.0',
      },
      body: JSON.stringify({
        sender: this.parseMailbox(from),
        ...(this.replyTo() ? { replyTo: this.parseMailbox(this.replyTo() as string) } : {}),
        to: [{ email: params.to }],
        subject: params.subject,
        htmlContent: params.html,
        textContent: params.text,
        ...(params.attachments?.length
          ? { attachment: params.attachments.map((file) => ({ name: file.filename, content: file.content.toString('base64') })) }
          : {}),
      }),
    });

    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`BREVO_EMAIL_FAILED_${response.status}:${detail.slice(0, 500)}`);
    }

    const payload = (await response.json()) as { messageId?: string };
    const requestedRecipient = this.normalizeRecipient(params.to);
    this.logger.log(
      JSON.stringify({
        event: 'email_delivery_accepted',
        provider: 'brevo',
        recipientDomain: requestedRecipient.split('@')[1] ?? 'unknown',
        messageId: payload.messageId ?? 'unknown',
      }),
    );
    return payload.messageId;
  }

  private replyTo(): string | undefined {
    return this.config.get<string>('mail.replyTo') || undefined;
  }

  private parseMailbox(value: string): { name?: string; email: string } {
    const match = /^(.*)<([^<>]+)>\s*$/.exec(value.trim());
    if (!match) return { email: value.trim() };
    const name = (match[1] ?? '').trim().replace(/^"|"$/g, '');
    const email = (match[2] ?? '').trim();
    return name ? { name, email } : { email };
  }

  private normalizeRecipient(recipient: string | MailRecipientAddress): string {
    return (typeof recipient === 'string' ? recipient : recipient.address).trim().toLowerCase();
  }

  private safeErrorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+\.[A-Za-z]{2,}/g, '<redacted-email>');
  }
}
