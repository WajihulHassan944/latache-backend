import { maskBankAccount } from '../../common/utils/bank-account.util';
import { PayoutDataSecurityService } from '../tasker-dashboard/services/payout-data-security.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { normalizePagination } from '../../common/utils/pagination.util';
import { UserRole } from '../../common/enums/user-role.enum';
import { hasPrismaErrorCode } from '../../database/prisma-error.util';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeOutboxService } from '../realtime/realtime-outbox.service';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import { WALLET_ENTRY_KIND } from '../tasker-dashboard/tasker-dashboard.constants';
import {
  PlatformPayableSettlementsService,
  SETTLEMENT_INTENT_KIND,
} from '../tasker-finance/platform-payable-settlements.service';
import { TaskerFinanceService } from '../tasker-finance/tasker-finance.service';
import { ReferralsService } from '../referrals/services/referrals.service';
import { DisputeLifecycleService } from '../disputes/dispute-lifecycle.service';
import type { ConfirmCashCollectionInput } from '../tasker-finance/tasker-finance.types';
import {
  CUSTOMER_WALLET_ENTRY_KIND,
  CUSTOMER_WITHDRAWAL_STATUS,
  PAYMENT_SOURCE,
  PAYMENT_STATUS,
  PAYMENT_TRANSACTION_KIND,
  WALLET_WITHDRAWAL_EXECUTION_MODE,
} from './payments.constants';
import { CompleteBookingPaymentDto, ListPaymentTransactionsQueryDto, RetryBookingPaymentDto } from './payments.dto';
import type {
  BookingPaymentStatusView,
  DurationReviewQuote,
  PaymentEstimate,
  PriceBreakdown,
  BookingRefundRequest,
  BookingRefundResult,
  ConfirmManualCashDisputeRefundInput,
  CustomerWithdrawalView,
  ManualCashDisputeRefundResult,
  PaymentOrchestrationResult,
  PaymentTransactionListView,
  PaymentTransactionView,
  SavedPaymentMethodView,
  SetupIntentView,
  WalletTopupIntentView,
  WalletView,
} from './payments.types';
import { StripeService } from './stripe.service';
import {
  chargedAmount,
  COUNTS_AGAINST_CHARGE,
  DISPUTE_REFUND_PREFIX,
  hasRefundableCharge,
  NO_SHOW_CATEGORY,
  noShowCharges,
  noShowPlatformShare,
  planRefundParts,
  refundParts,
  type RefundPart,
} from './dispute-refund.util';
import { bookingRef } from '../../common/utils/booking-ref.util';

const roundMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const moneyString = (value: number): string => roundMoney(value).toFixed(2);
const toMinorUnits = (value: number): number => Math.round(roundMoney(value) * 100);
/** Booking fields that determine its price. */
type PricingInput = {
  hourlyRate: Prisma.Decimal | number | string;
  taskerId: number;
  serviceId: number;
  bookingDate: Date;
  createdAt: Date;
  tipAmount: Prisma.Decimal | number | string;
  donationAmount: Prisma.Decimal | number | string;
};
const withoutRates = (priced: PriceBreakdown): PriceBreakdown => ({
  billableMinutes: priced.billableMinutes,
  serviceAmount: priced.serviceAmount,
  platformFeeAmount: priced.platformFeeAmount,
  serviceSurchargeAmount: priced.serviceSurchargeAmount,
  taxAmount: priced.taxAmount,
  taxInclusive: priced.taxInclusive,
  tipAmount: priced.tipAmount,
  donationAmount: priced.donationAmount,
  total: priced.total,
});
/** Stripe metadata.kind for the post-acceptance capture PaymentIntent (completeAcceptancePayment). */
const ACCEPTANCE_CAPTURE_INTENT_KIND = 'booking_acceptance_capture';

type StripeDisputeWithPaymentIntent = Stripe.Dispute & {
  payment_intent?: string | Stripe.PaymentIntent | null;
  charge?: string | Stripe.Charge | null;
  balance_transactions?: Array<string | { id: string }>;
  evidence_details?: { due_by?: number | null };
  is_charge_refundable?: boolean;
};


/** Roles that may keep saved cards: customers (bookings) and Taskers (plan checkout). */
export type CardHolderRole = 'customer' | 'tasker';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly minimumBillableMinutes: number;
  private readonly minimumWalletTopup: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeProvider: StripeService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
    private readonly platformSettings: PlatformSettingsService,
    private readonly taskerFinance: TaskerFinanceService,
    private readonly referrals: ReferralsService,
    private readonly disputes: DisputeLifecycleService,
    private readonly realtime: RealtimeOutboxService,
    private readonly platformSettlements: PlatformPayableSettlementsService,
    private readonly payoutSecurity: PayoutDataSecurityService,
  ) {
    this.minimumBillableMinutes = config.get<number>('payments.minimumBillableMinutes', 120);
    this.minimumWalletTopup = config.get<number>('payments.minimumWalletTopup', 5);
  }

  /**
   * Payment status changes never alter booking.status (finalization only ever
   * runs once a booking is already 'completed'), so callers pass the booking's
   * current lifecycle status straight through. Mirrors BookingsService's
   * enqueueBookingUpdate so the frontend handles both with the same listener.
   */
  private enqueuePaymentUpdate(
    bookingId: number,
    status: string,
    reason: string,
    transaction?: Prisma.TransactionClient,
    extra: Record<string, Prisma.InputJsonValue> = {},
  ) {
    return this.realtime.enqueueBooking(
      bookingId,
      'booking:updated',
      { bookingId: String(bookingId), status, reason, ...extra },
      transaction,
    );
  }

  isStripeEnabled(): boolean {
    return this.stripeProvider.isEnabled();
  }

  async createSetupIntent(customerId: number, role: CardHolderRole = 'customer'): Promise<SetupIntentView> {
    const stripeCustomerId = await this.ensureStripeCustomer(customerId, role);
    const intent = await this.stripeProvider.client().setupIntents.create(
      {
        customer: stripeCustomerId,
        usage: 'off_session',
        payment_method_types: ['card'],
        metadata: {
          latacheCustomerId: String(customerId),
          purpose: role === 'tasker' ? 'future_tasker_plan_payment' : 'future_booking_payment',
        },
      },
      { idempotencyKey: `latache:setup:${customerId}:${Date.now()}` },
    );
    if (!intent.client_secret) {
      throw new ServiceUnavailableException('Stripe did not return a SetupIntent client secret');
    }
    return {
      id: intent.id,
      clientSecret: intent.client_secret,
      customerId: stripeCustomerId,
    };
  }

  async listPaymentMethods(customerId: number, role: CardHolderRole = 'customer'): Promise<SavedPaymentMethodView[]> {
    const stripeCustomerId = await this.ensureStripeCustomer(customerId, role);
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: customerId },
      select: { defaultStripePaymentMethodId: true },
    });
    const methods = await this.stripeProvider.client().paymentMethods.list({
      customer: stripeCustomerId,
      type: 'card',
      limit: 100,
    });
    return methods.data.map((method) => ({
      id: method.id,
      type: method.type,
      brand: method.card?.brand ?? null,
      last4: method.card?.last4 ?? null,
      expMonth: method.card?.exp_month ?? null,
      expYear: method.card?.exp_year ?? null,
      isDefault: user.defaultStripePaymentMethodId === method.id,
    }));
  }

  async setDefaultPaymentMethod(
    customerId: number,
    paymentMethodId: string,
    role: CardHolderRole = 'customer',
  ): Promise<SavedPaymentMethodView> {
    const stripeCustomerId = await this.ensureStripeCustomer(customerId, role);
    const method = await this.assertStripePaymentMethodOwnership(stripeCustomerId, paymentMethodId);
    await this.stripeProvider.client().customers.update(stripeCustomerId, {
      invoice_settings: { default_payment_method: paymentMethodId },
    });
    await this.prisma.user.update({
      where: { id: customerId },
      data: { defaultStripePaymentMethodId: paymentMethodId },
    });
    return {
      id: method.id,
      type: method.type,
      brand: method.card?.brand ?? null,
      last4: method.card?.last4 ?? null,
      expMonth: method.card?.exp_month ?? null,
      expYear: method.card?.exp_year ?? null,
      isDefault: true,
    };
  }

  async detachPaymentMethod(
    customerId: number,
    paymentMethodId: string,
    role: CardHolderRole = 'customer',
  ): Promise<{ deleted: true; id: string }> {
    const stripeCustomerId = await this.ensureStripeCustomer(customerId, role);
    await this.assertStripePaymentMethodOwnership(stripeCustomerId, paymentMethodId);

    const inUse = await this.prisma.booking.count({
      where: {
        customerId,
        stripePaymentMethodId: paymentMethodId,
        paymentStatus: {
          in: [PAYMENT_STATUS.Ready, PAYMENT_STATUS.Processing, PAYMENT_STATUS.RequiresAction],
        },
        status: { notIn: ['completed', 'cancelled'] },
      },
    });
    if (inUse > 0) {
      throw new ConflictException(
        'This payment method is attached to an active booking and cannot be removed',
      );
    }

    await this.stripeProvider.client().paymentMethods.detach(paymentMethodId);
    await this.prisma.user.updateMany({
      where: { id: customerId, defaultStripePaymentMethodId: paymentMethodId },
      data: { defaultStripePaymentMethodId: null },
    });
    return { deleted: true, id: paymentMethodId };
  }

  async assertPaymentMethodOwnedByCustomer(
    customerId: number,
    paymentMethodId: string,
  ): Promise<void> {
    const stripeCustomerId = await this.ensureStripeCustomer(customerId);
    await this.assertStripePaymentMethodOwnership(stripeCustomerId, paymentMethodId);
  }

  async defaultPaymentMethod(customerId: number): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: { defaultStripePaymentMethodId: true },
    });
    return user?.defaultStripePaymentMethodId ?? null;
  }

  async wallet(customerId: number): Promise<WalletView> {
    const wallet = await this.ensureCustomerWallet(customerId);
    const platformCurrency = await this.platformSettings.currencyContext();
    const [movements, escrow, savedCards] = await Promise.all([
      // Spend and refunds per currency, so legacy-currency rows can be folded into the platform currency.
      this.prisma.paymentTransaction.groupBy({
        by: ['kind', 'currency'],
        where: {
          customerId,
          kind: {
            in: [
              PAYMENT_TRANSACTION_KIND.Refund,
              PAYMENT_TRANSACTION_KIND.BookingCharge,
              PAYMENT_TRANSACTION_KIND.CashCollection,
            ],
          },
          status: 'succeeded',
        },
        _sum: { amount: true },
      }),
      // Accepted and in progress: payment captured at acceptance but not yet
      // released to the Tasker (same booking-status scoping used elsewhere in
      // this service, e.g. detachPaymentMethod's active-booking guard).
      this.prisma.booking.aggregate({
        where: {
          customerId,
          capturedAt: { not: null },
          status: { notIn: ['completed', 'cancelled'] },
        },
        _sum: { capturedAmount: true },
      }),
      this.isStripeEnabled() ? this.listPaymentMethods(customerId) : Promise.resolve([]),
    ]);
    const defaultCard = savedCards.find((card) => card.isDefault) ?? null;
    const inPlatformCurrency = (kinds: string[]) =>
      movements
        .filter((row) => kinds.includes(row.kind))
        .reduce(
          (sum, row) =>
            sum + this.platformSettings.convertCurrencyAmount(row._sum.amount ?? 0, row.currency, platformCurrency),
          0,
        );
    const refundsTotal = inPlatformCurrency([PAYMENT_TRANSACTION_KIND.Refund]);
    // Net spend: what was paid (card, wallet or cash handed to the Tasker) minus what came back.
    const spentTotal = Math.max(
      0,
      inPlatformCurrency([PAYMENT_TRANSACTION_KIND.BookingCharge, PAYMENT_TRANSACTION_KIND.CashCollection]) - refundsTotal,
    );
    return {
      availableBalance: { amount: Number(wallet.availableBalance), currency: wallet.currency },
      refunds: { amount: Math.round(refundsTotal * 100) / 100, currency: wallet.currency },
      totalSpent: { amount: Math.round(spentTotal * 100) / 100, currency: wallet.currency },
      heldInEscrow: { amount: Number(escrow._sum.capturedAmount ?? 0), currency: wallet.currency },
      hasSavedCard: savedCards.length > 0,
      defaultCardId: defaultCard?.id ?? null,
      savedCards,
      attachCardEndpoint: '/api/payments/setup-intent',
    };
  }

  async walletLedger(customerId: number, page = 1, limit = 30) {
    const normalizedPage = Math.max(1, page);
    const normalizedLimit = Math.min(100, Math.max(1, limit));
    const skip = (normalizedPage - 1) * normalizedLimit;
    const [rows, totalItems] = await Promise.all([
      this.prisma.customerWalletLedgerEntry.findMany({
        where: { customerId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: normalizedLimit,
      }),
      this.prisma.customerWalletLedgerEntry.count({ where: { customerId } }),
    ]);
    return {
      page: normalizedPage,
      limit: normalizedLimit,
      totalItems,
      totalPages: Math.ceil(totalItems / normalizedLimit),
      items: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        status: row.status,
        amount: { amount: Number(row.amount), currency: row.currency },
        balanceDelta: Number(row.balanceDelta),
        bookingId: row.bookingId ? String(row.bookingId) : null,
        description: row.description,
        providerReference: row.providerReference,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  async createWalletTopup(
    customerId: number,
    amountInput: number,
    idempotencyKey: string,
    stripePaymentMethodId?: string,
  ): Promise<WalletTopupIntentView> {
    const amount = roundMoney(amountInput);
    const currency = await this.platformSettings.currencyContext();
    const minimumWalletTopup = this.platformSettings.convertUsdAmount(
      this.minimumWalletTopup,
      currency,
    );
    if (!idempotencyKey.trim()) {
      throw new BadRequestException('Idempotency-Key header is required');
    }
    if (amount < minimumWalletTopup) {
      throw new BadRequestException(
        `Wallet top-up amount must be at least ${currency.code} ${minimumWalletTopup.toFixed(2)}`,
      );
    }

    const scopedKey = `wallet-topup:${customerId}:${idempotencyKey.trim()}`;
    const existing = await this.prisma.paymentTransaction.findUnique({
      where: { idempotencyKey: scopedKey },
    });
    if (existing) {
      if (
        Number(existing.amount) !== amount ||
        existing.kind !== PAYMENT_TRANSACTION_KIND.WalletTopup
      ) {
        throw new ConflictException(
          'Idempotency-Key was already used with different top-up parameters',
        );
      }
      if (!existing.providerReference) {
        throw new ConflictException('Existing top-up is missing its Stripe reference');
      }
      const intent = await this.stripeProvider
        .client()
        .paymentIntents.retrieve(existing.providerReference);
      if (!intent.client_secret) {
        throw new ServiceUnavailableException('Stripe top-up client secret is unavailable');
      }
      return {
        transactionId: existing.id,
        paymentIntentId: intent.id,
        clientSecret: intent.client_secret,
        amount: { amount: Number(existing.amount), currency: existing.currency },
        status: intent.status,
      };
    }

    const stripeCustomerId = await this.ensureStripeCustomer(customerId);
    if (stripePaymentMethodId) {
      await this.assertStripePaymentMethodOwnership(stripeCustomerId, stripePaymentMethodId);
    }
    const intent = await this.stripeProvider.client().paymentIntents.create(
      {
        amount: toMinorUnits(amount),
        currency: currency.code.toLowerCase(),
        customer: stripeCustomerId,
        ...(stripePaymentMethodId
          ? { payment_method: stripePaymentMethodId }
          : { automatic_payment_methods: { enabled: true } }),
        metadata: {
          kind: PAYMENT_TRANSACTION_KIND.WalletTopup,
          latacheCustomerId: String(customerId),
          idempotencyKey: scopedKey,
        },
      },
      { idempotencyKey: scopedKey },
    );
    if (!intent.client_secret) {
      throw new ServiceUnavailableException('Stripe top-up client secret is unavailable');
    }

    const transaction = await this.prisma.paymentTransaction.create({
      data: {
        customerId,
        kind: PAYMENT_TRANSACTION_KIND.WalletTopup,
        provider: 'stripe',
        providerReference: intent.id,
        status: intent.status,
        amount: moneyString(amount),
        currency: currency.code,
        idempotencyKey: scopedKey,
        metadata: {
          stripeCustomerId,
        },
      },
    });

    return {
      transactionId: transaction.id,
      paymentIntentId: intent.id,
      clientSecret: intent.client_secret,
      amount: { amount, currency: currency.code },
      status: intent.status,
    };
  }

  /**
   * Reserves wallet balance for a customer withdrawal request. This project has
   * no configured customer payout provider/destination - Stripe only ever
   * charges customers, it never pays them out - so unless
   * CUSTOMER_WALLET_WITHDRAWAL_EXECUTION_MODE=manual is explicitly
   * set, requests are rejected up front and no balance is touched. When
   * enabled, this only creates the auditable pending_review request and
   * ledger hold; actual payout execution/review remains an operational
   * process outside this API, mirroring the existing Tasker withdrawal flow.
   */
  async requestWalletWithdrawal(
    customerId: number,
    amountInput: number,
    idempotencyKey: string,
    destination?: { accountHolderName: string; iban: string; bankName?: string },
  ): Promise<CustomerWithdrawalView> {
    if (this.walletWithdrawalExecutionMode() !== WALLET_WITHDRAWAL_EXECUTION_MODE.Manual) {
      throw new ServiceUnavailableException({
        code: 'WALLET_WITHDRAWAL_EXECUTION_NOT_CONFIGURED',
        message:
          'Wallet withdrawals are disabled until a real payout process is configured. No funds were reserved.',
      });
    }
    if (!idempotencyKey.trim()) {
      throw new BadRequestException('Idempotency-Key header is required');
    }

    const currency = await this.platformSettings.currencyContext();
    const minimumUsd = this.config.get<number>('payments.minimumWalletWithdrawal', 5);
    const minimum = this.platformSettings.convertUsdAmount(minimumUsd, currency);
    const amount = roundMoney(amountInput);
    if (amount < minimum) {
      throw new BadRequestException(
        `Minimum withdrawal amount is ${currency.code} ${minimum.toFixed(2)}`,
      );
    }
    const scopedKey = idempotencyKey.trim();
    if (!destination) {
      throw new BadRequestException('Bank details (accountHolderName, iban) are required to withdraw');
    }
    const encryptedDestination = this.payoutSecurity.encrypt({
      type: 'bank_transfer',
      accountHolderName: destination.accountHolderName,
      iban: destination.iban,
      ...(destination.bankName ? { bankName: destination.bankName } : {}),
    });

    const withdrawal = await this.prisma.$transaction(async (transaction) => {
      const wallet = await this.ensureCustomerWallet(customerId, transaction);
      // Serialize withdrawal requests per wallet before the idempotency lookup, matching
      // settleBookingFromCustomerWallet's locking order so concurrent retries with the
      // same key observe the first committed row instead of racing into the unique constraint.
      await transaction.$queryRaw`
        SELECT "customerId" FROM "CustomerWallets" WHERE "customerId" = ${customerId} FOR UPDATE
      `;

      const existing = await transaction.customerWithdrawal.findFirst({
        where: { customerId, idempotencyKey: scopedKey },
      });
      if (existing) {
        if (Number(existing.amount) !== amount) {
          throw new ConflictException(
            'Idempotency-Key was already used with different withdrawal parameters',
          );
        }
        return existing;
      }

      if (Number(wallet.availableBalance) < amount) {
        throw new BadRequestException('Insufficient available wallet balance');
      }

      const created = await transaction.customerWithdrawal.create({
        data: {
          customerId,
          amount: moneyString(amount),
          currency: wallet.currency,
          status: CUSTOMER_WITHDRAWAL_STATUS.PendingReview,
          idempotencyKey: scopedKey,
          destinationType: 'bank_transfer',
          destinationMasked: `${destination.bankName ? `${destination.bankName} ` : ''}${maskBankAccount(destination.iban)}`,
          destinationHolder: destination.accountHolderName,
          encryptedDestination,
        },
      });
      await transaction.customerWallet.update({
        where: { customerId },
        data: { availableBalance: { decrement: moneyString(amount) } },
      });
      await transaction.customerWalletLedgerEntry.create({
        data: {
          customerId,
          withdrawalId: created.id,
          kind: CUSTOMER_WALLET_ENTRY_KIND.WithdrawalHold,
          status: 'reserved',
          amount: moneyString(amount),
          balanceDelta: moneyString(-amount),
          currency: wallet.currency,
          description: 'Withdrawal reserved pending review',
          idempotencyKey: `withdrawal:${created.id}:hold`,
        },
      });
      await this.notifications.create(
        customerId,
        {
          category: 'wallet',
          type: 'withdrawal_requested',
          title: 'Withdrawal requested',
          body: `Your ${wallet.currency} ${amount.toFixed(2)} withdrawal is pending review.`,
          entityType: 'withdrawal',
          entityId: created.id,
          // 'withdrawal' entityType otherwise resolves to Tasker for every other caller
          // (tasker payout withdrawals); this is the one customer-wallet withdrawal path,
          // so it must pin its own audience role explicitly for a dual-role recipient.
          audienceRole: UserRole.Customer,
        },
        transaction,
      );
      return created;
    });
    return this.serializeWithdrawal(withdrawal);
  }

  async listWalletWithdrawals(customerId: number, page = 1, limit = 20) {
    const take = Math.min(100, Math.max(1, limit));
    const skip = (Math.max(1, page) - 1) * take;
    const [rows, totalItems] = await Promise.all([
      this.prisma.customerWithdrawal.findMany({ where: { customerId }, orderBy: { requestedAt: 'desc' }, skip, take }),
      this.prisma.customerWithdrawal.count({ where: { customerId } }),
    ]);
    return {
      page: Math.max(1, page),
      limit: take,
      totalItems,
      totalPages: Math.ceil(totalItems / take),
      items: rows.map((row) => ({ ...this.serializeWithdrawal(row), destination: row.destinationMasked })),
    };
  }

  // ---------- Admin: customer withdrawal queue (manual bank transfers) ----------

  async adminListCustomerWithdrawals(query: { status?: string; page?: number; limit?: number }) {
    const take = Math.min(100, Math.max(1, query.limit ?? 30));
    const page = Math.max(1, query.page ?? 1);
    const where: Prisma.CustomerWithdrawalWhereInput = query.status ? { status: query.status } : {};
    const [rows, totalItems, pending] = await Promise.all([
      this.prisma.customerWithdrawal.findMany({
        where,
        include: { customer: { select: { id: true, firstName: true, lastName: true, email: true } } },
        orderBy: { requestedAt: 'asc' },
        skip: (page - 1) * take,
        take,
      }),
      this.prisma.customerWithdrawal.count({ where }),
      this.prisma.customerWithdrawal.groupBy({
        by: ['status', 'currency'],
        where: { status: { in: [CUSTOMER_WITHDRAWAL_STATUS.PendingReview, CUSTOMER_WITHDRAWAL_STATUS.Processing] } },
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ]);
    return {
      page,
      limit: take,
      totalItems,
      totalPages: Math.ceil(totalItems / take),
      queue: pending.map((row) => ({ status: row.status, currency: row.currency, count: row._count._all, amount: Number(row._sum.amount ?? 0) })),
      items: rows.map((row) => ({
        ...this.serializeWithdrawal(row),
        customer: { id: String(row.customer.id), name: `${row.customer.firstName ?? ''} ${row.customer.lastName ?? ''}`.trim(), email: row.customer.email },
        destination: row.destinationMasked,
        accountHolderName: row.destinationHolder,
        providerReference: row.providerReference,
        adminNote: row.adminNote,
        reviewedAt: row.reviewedAt?.toISOString() ?? null,
      })),
    };
  }

  /** Full bank details for executing the transfer. Every reveal is audited by the caller. */
  async adminRevealCustomerWithdrawalDestination(id: string) {
    const row = await this.prisma.customerWithdrawal.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Withdrawal not found');
    if (!row.encryptedDestination) throw new ConflictException('This withdrawal has no stored bank details');
    return { id, customerId: String(row.customerId), amount: Number(row.amount), currency: row.currency, destination: this.payoutSecurity.decrypt(row.encryptedDestination) };
  }

  /**
   * approve: pending_review -> processing (ops will transfer).
   * mark_paid: processing -> paid (reference required); the hold becomes a final debit.
   * reject / mark_failed: the reserved amount goes back to the wallet.
   */
  async adminCustomerWithdrawalAction(
    actorId: number,
    id: string,
    dto: { action: 'approve' | 'mark_paid' | 'reject' | 'mark_failed'; providerReference?: string; note?: string },
  ) {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "CustomerWithdrawals" WHERE "id" = ${id} FOR UPDATE`;
      const row = await transaction.customerWithdrawal.findUnique({ where: { id } });
      if (!row) throw new NotFoundException('Withdrawal not found');
      const amount = roundMoney(Number(row.amount));
      const now = new Date();
      const notify = (type: string, title: string, body: string) =>
        this.notifications.create(row.customerId, { category: 'wallet', type, title, body, entityType: 'withdrawal', entityId: id, audienceRole: UserRole.Customer }, transaction);

      if (dto.action === 'approve') {
        if (row.status !== CUSTOMER_WITHDRAWAL_STATUS.PendingReview) throw new ConflictException('Only pending-review withdrawals can be approved');
        const updated = await transaction.customerWithdrawal.update({
          where: { id },
          data: { status: CUSTOMER_WITHDRAWAL_STATUS.Processing, reviewedById: actorId, reviewedAt: now, adminNote: dto.note ?? null },
        });
        await notify('withdrawal_approved', 'Withdrawal approved', `Your ${row.currency} ${amount.toFixed(2)} withdrawal is approved and the bank transfer is being sent.`);
        return this.serializeWithdrawal(updated);
      }
      if (dto.action === 'mark_paid') {
        if (row.status !== CUSTOMER_WITHDRAWAL_STATUS.Processing) throw new ConflictException('Approve the withdrawal before marking it paid');
        if (!dto.providerReference?.trim()) throw new BadRequestException('providerReference (bank transfer reference) is required');
        const updated = await transaction.customerWithdrawal.update({
          where: { id },
          data: { status: CUSTOMER_WITHDRAWAL_STATUS.Paid, providerReference: dto.providerReference.trim(), processedAt: now },
        });
        await transaction.customerWalletLedgerEntry.updateMany({
          where: { withdrawalId: id, kind: CUSTOMER_WALLET_ENTRY_KIND.WithdrawalHold },
          data: { status: 'settled', providerReference: dto.providerReference.trim() },
        });
        await notify('withdrawal_paid', 'Withdrawal sent', `${row.currency} ${amount.toFixed(2)} was transferred to your bank account (ref ${dto.providerReference.trim()}).`);
        return this.serializeWithdrawal(updated);
      }
      // reject / mark_failed: give the money back to the wallet
      const allowed: string[] =
        dto.action === 'reject'
          ? [CUSTOMER_WITHDRAWAL_STATUS.PendingReview, CUSTOMER_WITHDRAWAL_STATUS.Processing]
          : [CUSTOMER_WITHDRAWAL_STATUS.Processing];
      if (!allowed.includes(row.status)) throw new ConflictException(`Cannot ${dto.action} a ${row.status} withdrawal`);
      if (!dto.note?.trim()) throw new BadRequestException('note is required to explain the outcome to the customer');
      await transaction.$queryRaw`SELECT "customerId" FROM "CustomerWallets" WHERE "customerId" = ${row.customerId} FOR UPDATE`;
      await transaction.customerWallet.update({ where: { customerId: row.customerId }, data: { availableBalance: { increment: moneyString(amount) } } });
      await transaction.customerWalletLedgerEntry.updateMany({
        where: { withdrawalId: id, kind: CUSTOMER_WALLET_ENTRY_KIND.WithdrawalHold },
        data: { status: 'released' },
      });
      await transaction.customerWalletLedgerEntry.create({
        data: {
          customerId: row.customerId,
          withdrawalId: id,
          kind: CUSTOMER_WALLET_ENTRY_KIND.WithdrawalRelease,
          status: 'settled',
          amount: moneyString(amount),
          balanceDelta: moneyString(amount),
          currency: row.currency,
          description: dto.action === 'reject' ? 'Withdrawal rejected - funds returned' : 'Withdrawal failed - funds returned',
          idempotencyKey: `withdrawal:${id}:release`,
        },
      });
      const updated = await transaction.customerWithdrawal.update({
        where: { id },
        data: {
          status: dto.action === 'reject' ? CUSTOMER_WITHDRAWAL_STATUS.Rejected : CUSTOMER_WITHDRAWAL_STATUS.Failed,
          failureReason: dto.note.trim().slice(0, 500),
          reviewedById: actorId,
          reviewedAt: now,
          processedAt: now,
        },
      });
      await notify(
        dto.action === 'reject' ? 'withdrawal_rejected' : 'withdrawal_failed',
        dto.action === 'reject' ? 'Withdrawal rejected' : 'Withdrawal failed',
        `Your ${row.currency} ${amount.toFixed(2)} withdrawal was ${dto.action === 'reject' ? 'rejected' : 'not completed'} and the money is back in your wallet. ${dto.note.trim()}`,
      );
      return this.serializeWithdrawal(updated);
    });
  }

  private walletWithdrawalExecutionMode(): string {
    return this.config.get<string>(
      'payments.walletWithdrawalExecutionMode',
      WALLET_WITHDRAWAL_EXECUTION_MODE.Disabled,
    );
  }

  private serializeWithdrawal(withdrawal: {
    id: string;
    amount: Prisma.Decimal;
    currency: string;
    status: string;
    failureReason: string | null;
    requestedAt: Date;
    processedAt: Date | null;
    cancelledAt: Date | null;
  }): CustomerWithdrawalView {
    return {
      id: withdrawal.id,
      amount: { amount: Number(withdrawal.amount), currency: withdrawal.currency },
      status: withdrawal.status,
      failureReason: withdrawal.failureReason,
      requestedAt: withdrawal.requestedAt.toISOString(),
      processedAt: withdrawal.processedAt?.toISOString() ?? null,
      cancelledAt: withdrawal.cancelledAt?.toISOString() ?? null,
    };
  }

  async listTransactions(
    customerId: number,
    query: ListPaymentTransactionsQueryDto,
  ): Promise<PaymentTransactionListView> {
    const { page, limit, offset } = normalizePagination(query.page, query.limit, 30);
    const where: Prisma.PaymentTransactionWhereInput = {
      customerId,
      ...(query.kind && query.kind !== 'all' ? { kind: query.kind } : {}),
    };
    const [rows, totalItems] = await Promise.all([
      this.prisma.paymentTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
      }),
      this.prisma.paymentTransaction.count({ where }),
    ]);
    return {
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
      items: rows.map((row) => this.serializeTransaction(row)),
    };
  }

  async bookingStatus(customerId: number, bookingId: number): Promise<BookingPaymentStatusView> {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, customerId },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    return this.serializeBookingPayment(booking);
  }

  /**
   * After the Tasker accepts, the customer pays (or picks cash). Card/wallet prepay the
   * full quoted estimate; the final settlement charges or refunds the difference.
   */
  async completeAcceptancePayment(
    customerId: number,
    bookingId: number,
    dto: CompleteBookingPaymentDto,
  ): Promise<
    | { bookingId: number; status: 'confirmed'; capturedAmount: number; capturedAt: string }
    | { bookingId: number; status: 'confirmed'; paymentSource: 'cash'; capturedAmount: number; capturedAt: null }
    | { requiresAction: true; clientSecret: string }
  > {
    const booking = await this.prisma.booking.findFirst({ where: { id: bookingId, customerId } });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.status === 'confirmed' && booking.capturedAt && booking.capturedAmount !== null) {
      return { bookingId, status: 'confirmed', capturedAmount: Number(booking.capturedAmount), capturedAt: booking.capturedAt.toISOString() };
    }
    if (booking.status !== 'awaiting_payment') {
      throw new ConflictException('Payment can only be completed after tasker acceptance');
    }
    if (booking.paymentSource !== dto.source) {
      // The method is chosen now (it may have been left unset, or the customer
      // changed their mind). Switching is refused only while a card attempt for
      // this booking is genuinely in flight, so money can't move on two rails.
      const attempt = await this.prisma.paymentTransaction.findUnique({
        where: { idempotencyKey: `acceptance-capture:${bookingId}` },
      });
      if (attempt && !['requires_payment_method', 'canceled', 'failed'].includes(attempt.status)) {
        throw new ConflictException('A card payment for this booking is already in progress');
      }
      await this.prisma.booking.update({
        where: { id: bookingId },
        data: { paymentSource: dto.source, paymentStatus: PAYMENT_STATUS.Ready },
      });
    }
    if (dto.source === PAYMENT_SOURCE.Cash) {
      if (booking.paymentDueAt !== null && booking.paymentDueAt <= new Date()) throw this.paymentWindowClosed();
      return this.confirmAcceptedCashBooking(bookingId, customerId);
    }
    // Charge exactly what the booking shows as amountDue (locked in at acceptance).
    const stored = booking.paymentEstimate as unknown as PaymentEstimate | null;
    // (An awaiting_payment booking has no final charge, so the refresh always estimates.)
    const amount = stored && typeof stored.total === 'number'
      ? stored.total
      : ((await this.refreshPaymentEstimate(bookingId)) ?? (await this.bookingEstimate(booking))).total;
    // Past the deadline only an already-succeeded Stripe attempt may still land;
    // anything new is refused (the expiry sweep cancels the booking shortly).
    const paymentWindowClosed = booking.paymentDueAt !== null && booking.paymentDueAt <= new Date();
    if (dto.source === PAYMENT_SOURCE.Wallet) {
      if (paymentWindowClosed) throw this.paymentWindowClosed();
      return this.captureAcceptanceFromWallet(bookingId, customerId, amount);
    }
    const paymentMethodId = dto.paymentMethodId ?? booking.stripePaymentMethodId ?? await this.defaultPaymentMethod(customerId);
    if (!paymentMethodId) {
      throw new ConflictException('A Stripe payment method is required to complete payment');
    }
    await this.assertPaymentMethodOwnedByCustomer(customerId, paymentMethodId);
    if (booking.stripePaymentMethodId !== paymentMethodId) {
      await this.prisma.booking.update({ where: { id: bookingId }, data: { stripePaymentMethodId: paymentMethodId } });
    }
    const transactionKey = `acceptance-capture:${bookingId}`;
    const stripe = this.stripeProvider.client();
    const existing = await this.prisma.paymentTransaction.findUnique({ where: { idempotencyKey: transactionKey } });
    let intent: Stripe.PaymentIntent | null = existing?.providerReference
      ? await stripe.paymentIntents.retrieve(existing.providerReference)
      : null;
    if (intent?.status === 'succeeded') return this.markAcceptanceCaptured(bookingId, amount, intent.id, transactionKey);
    if (paymentWindowClosed) throw this.paymentWindowClosed();
    if (intent?.status === 'processing') {
      throw new ConflictException({ code: 'PAYMENT_PROCESSING', message: 'Your payment is still being processed by the card network' });
    }
    // Same card mid-3DS: hand the challenge back instead of starting over.
    const intentCardId = typeof intent?.payment_method === 'string' ? intent.payment_method : intent?.payment_method?.id;
    if (intent?.status === 'requires_action' && intent.client_secret && intentCardId === paymentMethodId) {
      return { requiresAction: true, clientSecret: intent.client_secret };
    }
    // One PaymentIntent per booking: a retry (possibly with another card) re-confirms
    // it. Keys change per recorded attempt, so a double-click is still idempotent
    // but a genuine retry is never answered with the cached decline.
    const attemptKey = `${transactionKey}:${paymentMethodId}:${existing?.updatedAt.getTime() ?? 0}`;
    const record = (row: Stripe.PaymentIntent) =>
      this.prisma.paymentTransaction.upsert({
        where: { idempotencyKey: transactionKey },
        create: { customerId, bookingId, kind: PAYMENT_TRANSACTION_KIND.BookingCharge, provider: 'stripe', providerReference: row.id, status: row.status, amount: moneyString(amount), currency: booking.paymentCurrency, idempotencyKey: transactionKey, failureReason: row.last_payment_error?.message ?? null },
        update: { providerReference: row.id, status: row.status, failureReason: row.last_payment_error?.message ?? null },
      });
    try {
      if (intent && ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(intent.status)) {
        intent = await stripe.paymentIntents.confirm(intent.id, { payment_method: paymentMethodId }, { idempotencyKey: `${attemptKey}:confirm` });
      } else {
        const customer = await this.ensureStripeCustomer(customerId);
        intent = await stripe.paymentIntents.create({
          amount: toMinorUnits(amount), currency: booking.paymentCurrency.toLowerCase(), customer,
          payment_method: paymentMethodId, payment_method_types: ['card'], confirm: true,
          // The customer is in the app paying right now: on-session, so a card that
          // needs 3DS returns requires_action instead of being declined outright.
          off_session: false,
          description: `Latache booking ${bookingRef(bookingId)} acceptance payment`,
          metadata: { kind: ACCEPTANCE_CAPTURE_INTENT_KIND, latacheBookingId: String(bookingId), latacheCustomerId: String(customerId) },
        }, { idempotencyKey: intent ? `${attemptKey}:create` : transactionKey });
      }
      await record(intent);
      if (intent.status === 'succeeded') return this.markAcceptanceCaptured(bookingId, amount, intent.id, transactionKey);
      if (intent.status === 'requires_action' && intent.client_secret) return { requiresAction: true, clientSecret: intent.client_secret };
      throw this.paymentRequired(intent.last_payment_error?.message ?? 'Stripe declined the payment');
    } catch (error) {
      const failed = this.paymentIntentFromStripeError(error);
      // Keep the PaymentIntent so the next attempt re-confirms it rather than creating another.
      if (failed) await record(failed);
      if (failed?.status === 'requires_action' && failed.client_secret) {
        return { requiresAction: true, clientSecret: failed.client_secret };
      }
      if (this.isStripeCardFailure(error)) {
        throw this.paymentRequired(this.stripeErrorMessage(error));
      }
      throw error;
    }
  }

  private async captureAcceptanceFromWallet(bookingId: number, customerId: number, amount: number) {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUniqueOrThrow({ where: { id: bookingId } });
      if (booking.capturedAt && booking.capturedAmount !== null) {
        return { bookingId, status: 'confirmed' as const, capturedAmount: Number(booking.capturedAmount), capturedAt: booking.capturedAt.toISOString() };
      }
      if (booking.status !== 'awaiting_payment' || booking.paymentSource !== PAYMENT_SOURCE.Wallet) {
        throw new ConflictException('Payment can only be completed for an awaiting wallet booking');
      }
      await this.ensureCustomerWallet(customerId, transaction);
      await transaction.$queryRaw`SELECT "customerId" FROM "CustomerWallets" WHERE "customerId" = ${customerId} FOR UPDATE`;
      const wallet = await transaction.customerWallet.findUniqueOrThrow({ where: { customerId } });
      if (Number(wallet.availableBalance) < amount) {
        throw this.paymentRequired('Customer wallet balance is insufficient');
      }
      const key = `wallet:acceptance:${bookingId}:debit`;
      await transaction.customerWallet.update({ where: { customerId }, data: { availableBalance: { decrement: moneyString(amount) } } });
      await transaction.customerWalletLedgerEntry.create({ data: { customerId, bookingId, kind: CUSTOMER_WALLET_ENTRY_KIND.BookingDebit, status: 'settled', amount: moneyString(amount), balanceDelta: moneyString(-amount), currency: booking.paymentCurrency, description: `Acceptance payment for booking ${bookingRef(bookingId)}`, providerReference: `wallet:acceptance:${bookingId}`, idempotencyKey: key } });
      await transaction.paymentTransaction.create({ data: { customerId, bookingId, kind: PAYMENT_TRANSACTION_KIND.BookingCharge, provider: 'internal_wallet', providerReference: `wallet:acceptance:${bookingId}`, status: 'succeeded', amount: moneyString(amount), currency: booking.paymentCurrency, idempotencyKey: `acceptance-capture:${bookingId}` } });
      return this.markAcceptanceCaptured(bookingId, amount, `wallet:acceptance:${bookingId}`, `acceptance-capture:${bookingId}`, transaction);
    });
  }

  private async markAcceptanceCaptured(bookingId: number, amount: number, reference: string, transactionKey: string, transaction?: Prisma.TransactionClient) {
    const client = transaction ?? this.prisma;
    const now = new Date();
    const claimed = await client.booking.updateMany({
      where: { id: bookingId, status: 'awaiting_payment', capturedAt: null, capturedAmount: null },
      data: { status: 'confirmed', confirmedAt: now, capturedAmount: moneyString(amount), capturedAt: now, paymentStatus: PAYMENT_STATUS.Ready, paymentFailureReason: null },
    });
    await client.paymentTransaction.update({ where: { idempotencyKey: transactionKey }, data: { providerReference: reference, status: 'succeeded', failureReason: null } });
    if (claimed.count === 0) {
      const existing = await client.booking.findUniqueOrThrow({ where: { id: bookingId } });
      if (existing.status === 'confirmed' && existing.capturedAt && existing.capturedAmount !== null) {
        return { bookingId, status: 'confirmed' as const, capturedAmount: Number(existing.capturedAmount), capturedAt: existing.capturedAt.toISOString() };
      }
      throw new ConflictException('Booking payment state changed while payment was being completed');
    }
    const booking = await client.booking.findUniqueOrThrow({ where: { id: bookingId } });
    await this.notifications.create(booking.customerId, { category: 'payments', type: 'booking_payment_captured', title: 'Booking confirmed', body: `${booking.paymentCurrency} ${amount.toFixed(2)} was captured and your booking is confirmed.`, entityType: 'booking', entityId: String(bookingId), audienceRole: UserRole.Customer }, transaction);
    // The Tasker's lists/home card/bell refresh on this notification; without it
    // they only saw the payment if that booking happened to be open.
    await this.notifications.create(booking.taskerId, { category: 'tasks', type: 'booking_payment_captured', title: 'Customer paid - task confirmed', body: `The customer paid for booking ${bookingRef(bookingId)}. The task is confirmed for ${booking.bookingDate.toISOString().slice(0, 10)} at ${booking.startTime}.`, entityType: 'booking', entityId: String(bookingId), templateKey: 'booking_payment_captured_tasker', audienceRole: UserRole.Tasker }, transaction);
    await this.enqueuePaymentUpdate(bookingId, 'confirmed', 'acceptance_payment_captured', transaction, { paymentStatus: PAYMENT_STATUS.Ready });
    return { bookingId, status: 'confirmed' as const, capturedAmount: amount, capturedAt: now.toISOString() };
  }

  private paymentWindowClosed(): ConflictException {
    return new ConflictException({
      code: 'BOOKING_PAYMENT_WINDOW_EXPIRED',
      message: 'The payment window for this booking has closed and it is being cancelled',
    });
  }

  /**
   * Stripe webhook for the acceptance-capture PaymentIntent. Covers a 3DS
   * confirmation the app never reported back via complete-payment. A payment
   * that lands after the booking was already cancelled (expired) is refunded.
   */
  private async handleAcceptanceIntent(
    transaction: Prisma.TransactionClient,
    intent: Stripe.PaymentIntent,
    eventType: string,
  ): Promise<void> {
    const bookingId = Number(intent.metadata.latacheBookingId);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      throw new BadRequestException('Stripe booking metadata is invalid');
    }
    const transactionKey = `acceptance-capture:${bookingId}`;
    await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
    const booking = await transaction.booking.findUnique({ where: { id: bookingId } });
    if (!booking) throw new NotFoundException('Booking payment record not found');
    const amount = roundMoney((intent.amount_received || intent.amount) / 100);
    await transaction.paymentTransaction.upsert({
      where: { idempotencyKey: transactionKey },
      create: { customerId: booking.customerId, bookingId, kind: PAYMENT_TRANSACTION_KIND.BookingCharge, provider: 'stripe', providerReference: intent.id, status: intent.status, amount: moneyString(amount), currency: booking.paymentCurrency, idempotencyKey: transactionKey, failureReason: intent.last_payment_error?.message ?? null },
      update: { providerReference: intent.id, status: intent.status, failureReason: intent.last_payment_error?.message ?? null },
    });
    if (eventType !== 'payment_intent.succeeded') return;
    if (booking.status === 'awaiting_payment') {
      await this.markAcceptanceCaptured(bookingId, amount, intent.id, transactionKey, transaction);
      return;
    }
    if (booking.status === 'cancelled' && !booking.capturedAt) {
      const refund = await this.stripeProvider.client().refunds.create(
        { payment_intent: intent.id, metadata: { kind: 'booking_acceptance_late_refund', latacheBookingId: String(bookingId) } },
        { idempotencyKey: `latache:acceptance-late-refund:${bookingId}` },
      );
      await transaction.paymentTransaction.update({
        where: { idempotencyKey: transactionKey },
        data: { status: 'refunded', failureReason: `Paid after booking was cancelled; refund ${refund.id}` },
      });
      await this.notifications.create(booking.customerId, { category: 'payments', type: 'booking_payment_refunded', title: 'Payment refunded', body: `Your payment for booking ${bookingRef(bookingId)} arrived after the booking was cancelled, so ${booking.paymentCurrency} ${amount.toFixed(2)} is being refunded to your card.`, entityType: 'booking', entityId: String(bookingId), audienceRole: UserRole.Customer }, transaction);
    }
  }

  /**
   * Every cancellation path (customer, Tasker, admin) calls this inside its
   * cancellation transaction, after the booking row is locked. If the customer
   * already paid at acceptance, the full captured amount goes back to the
   * original method (no cancellation fee policy exists yet):
   * - wallet: credited in this same transaction;
   * - card: marked refund_pending here, then refunded via Stripe by
   *   processAcceptanceRefund() after commit (and retried by the sweep).
   */
  async refundAcceptanceCaptureOnCancel(
    bookingId: number,
    reason: string,
    transaction: Prisma.TransactionClient,
    options: { cancellationFee?: number } = {},
  ): Promise<'none' | 'wallet_refunded' | 'card_refund_pending'> {
    const booking = await transaction.booking.findUniqueOrThrow({ where: { id: bookingId } });
    if (!booking.capturedAt || booking.capturedAmount === null) return 'none';
    if (
      booking.paymentStatus === PAYMENT_STATUS.Refunded ||
      booking.paymentStatus === PAYMENT_STATUS.RefundPending ||
      booking.paymentStatus === PAYMENT_STATUS.PartiallyRefunded
    ) {
      return 'none';
    }
    const captured = roundMoney(Number(booking.capturedAmount));
    // A late-cancellation fee (customer cancellations only) is kept; the rest goes back.
    const fee = roundMoney(Math.min(captured, Math.max(0, options.cancellationFee ?? 0)));
    if (fee > 0) {
      await transaction.booking.update({ where: { id: bookingId }, data: { cancellationFeeAmount: moneyString(fee) } });
    }
    const amount = roundMoney(captured - fee);
    if (amount <= 0) {
      if (fee > 0) {
        await transaction.booking.update({ where: { id: bookingId }, data: { paymentStatus: PAYMENT_STATUS.Paid } });
      }
      return 'none';
    }
    const refundedStatus = fee > 0 ? PAYMENT_STATUS.PartiallyRefunded : PAYMENT_STATUS.Refunded;
    const feeNote = fee > 0 ? ` (a late-cancellation fee of ${booking.paymentCurrency} ${fee.toFixed(2)} was kept)` : '';
    if (booking.paymentSource === PAYMENT_SOURCE.Wallet) {
      const key = `acceptance-refund:${bookingId}`;
      if (await transaction.customerWalletLedgerEntry.findUnique({ where: { idempotencyKey: key } })) return 'none';
      await this.ensureCustomerWallet(booking.customerId, transaction);
      await transaction.$queryRaw`SELECT "customerId" FROM "CustomerWallets" WHERE "customerId" = ${booking.customerId} FOR UPDATE`;
      await transaction.customerWallet.update({
        where: { customerId: booking.customerId },
        data: { availableBalance: { increment: moneyString(amount) } },
      });
      await transaction.customerWalletLedgerEntry.create({
        data: { customerId: booking.customerId, bookingId, kind: CUSTOMER_WALLET_ENTRY_KIND.Refund, status: 'settled', amount: moneyString(amount), balanceDelta: moneyString(amount), currency: booking.paymentCurrency, description: `Refund for cancelled booking ${bookingRef(bookingId)}`, providerReference: `wallet:acceptance-refund:${bookingId}`, idempotencyKey: key },
      });
      await transaction.paymentTransaction.create({
        data: { customerId: booking.customerId, bookingId, kind: PAYMENT_TRANSACTION_KIND.Refund, provider: 'internal_wallet', providerReference: `wallet:acceptance-refund:${bookingId}`, status: 'succeeded', amount: moneyString(amount), currency: booking.paymentCurrency, idempotencyKey: key, failureReason: reason.slice(0, 500) },
      });
      await transaction.booking.update({ where: { id: bookingId }, data: { paymentStatus: refundedStatus } });
      await this.notifications.create(booking.customerId, { category: 'payments', type: 'booking_payment_refunded', title: 'Payment refunded', body: `${booking.paymentCurrency} ${amount.toFixed(2)} for cancelled booking ${bookingRef(bookingId)} was returned to your Latache wallet${feeNote}.`, entityType: 'booking', entityId: String(bookingId), audienceRole: UserRole.Customer }, transaction);
      return 'wallet_refunded';
    }
    await transaction.booking.update({ where: { id: bookingId }, data: { paymentStatus: PAYMENT_STATUS.RefundPending } });
    return 'card_refund_pending';
  }

  /** Stripe refund for a cancelled, card-paid booking left refund_pending. Idempotent; safe to retry. */
  async processAcceptanceRefund(bookingId: number): Promise<'refunded' | 'skipped' | 'failed'> {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking || booking.paymentStatus !== PAYMENT_STATUS.RefundPending || booking.capturedAmount === null) return 'skipped';
    const capture = await this.prisma.paymentTransaction.findUnique({ where: { idempotencyKey: `acceptance-capture:${bookingId}` } });
    if (!capture?.providerReference || capture.provider !== 'stripe') {
      this.logger.error(`Booking ${bookingId} is refund_pending but has no Stripe acceptance charge`);
      return 'failed';
    }
    const fee = roundMoney(Number(booking.cancellationFeeAmount ?? 0));
    const amount = roundMoney(Number(booking.capturedAmount) - fee);
    const refundedStatus = fee > 0 ? PAYMENT_STATUS.PartiallyRefunded : PAYMENT_STATUS.Refunded;
    if (amount <= 0) return 'skipped';
    try {
      const refund = await this.stripeProvider.client().refunds.create(
        { payment_intent: capture.providerReference, amount: toMinorUnits(amount), metadata: { kind: 'booking_acceptance_cancel_refund', latacheBookingId: String(bookingId) } },
        { idempotencyKey: `latache:acceptance-refund:${bookingId}` },
      );
      await this.prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
        await transaction.paymentTransaction.upsert({
          where: { idempotencyKey: `acceptance-refund:${bookingId}` },
          create: { customerId: booking.customerId, bookingId, kind: PAYMENT_TRANSACTION_KIND.Refund, provider: 'stripe', providerReference: refund.id, status: this.mapRefundStatus(String(refund.status)), amount: moneyString(amount), currency: booking.paymentCurrency, idempotencyKey: `acceptance-refund:${bookingId}` },
          update: { providerReference: refund.id, status: this.mapRefundStatus(String(refund.status)) },
        });
        const claimed = await transaction.booking.updateMany({
          where: { id: bookingId, paymentStatus: PAYMENT_STATUS.RefundPending },
          data: { paymentStatus: refundedStatus },
        });
        if (claimed.count === 1) {
          await this.notifications.create(booking.customerId, { category: 'payments', type: 'booking_payment_refunded', title: 'Payment refunded', body: `${booking.paymentCurrency} ${amount.toFixed(2)} for cancelled booking ${bookingRef(bookingId)} is being refunded to your card.`, entityType: 'booking', entityId: String(bookingId), audienceRole: UserRole.Customer }, transaction);
        }
      });
      return 'refunded';
    } catch (error) {
      this.logger.error(`Acceptance refund for booking ${bookingId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return 'failed';
    }
  }

  /** Sweep: retries card refunds for cancelled bookings still refund_pending. */
  async processPendingAcceptanceRefunds(): Promise<{ refunded: number; failed: number; reconciled: number }> {
    const rows = await this.prisma.booking.findMany({
      where: { status: 'cancelled', paymentStatus: PAYMENT_STATUS.RefundPending },
      select: { id: true },
      take: 50,
    });
    let refunded = 0;
    let failed = 0;
    for (const row of rows) {
      const result = await this.processAcceptanceRefund(row.id);
      if (result === 'refunded') refunded += 1;
      if (result === 'failed') failed += 1;
    }
    const pendingUnused = await this.prisma.paymentTransaction.findMany({
      where: { kind: PAYMENT_TRANSACTION_KIND.Refund, provider: 'stripe', status: 'pending', idempotencyKey: { startsWith: 'acceptance-underuse-refund:' } },
      select: { bookingId: true },
      take: 50,
    });
    for (const row of pendingUnused) {
      if (!row.bookingId) continue;
      const result = await this.processUnusedPrepaymentRefund(row.bookingId);
      if (result === 'refunded') refunded += 1;
      if (result === 'failed') failed += 1;
    }
    const { refunded: reconciled } = await this.reconcileOverCapturedBookings();
    await this.backfillPaymentEstimates();
    return { refunded, failed, reconciled };
  }

  /**
   * Called by the awaiting-payment expiry sweep before it cancels a booking.
   * Makes sure a Stripe acceptance payment is not silently in flight:
   * 'captured' - it had succeeded, the booking is now confirmed (do not cancel);
   * 'in_flight' - Stripe is still processing (retry later);
   * 'none' - nothing will be charged (any open intent was cancelled), safe to cancel.
   */
  async settleAcceptancePaymentBeforeExpiry(bookingId: number): Promise<'captured' | 'in_flight' | 'none'> {
    const row = await this.prisma.paymentTransaction.findUnique({ where: { idempotencyKey: `acceptance-capture:${bookingId}` } });
    if (!row?.providerReference || row.provider !== 'stripe') return 'none';
    const stripe = this.stripeProvider.client();
    let intent = await stripe.paymentIntents.retrieve(row.providerReference);
    if (['requires_action', 'requires_confirmation', 'requires_payment_method', 'requires_capture'].includes(intent.status)) {
      try {
        intent = await stripe.paymentIntents.cancel(intent.id, { cancellation_reason: 'abandoned' });
      } catch {
        // It may have completed between retrieve and cancel - look again.
        intent = await stripe.paymentIntents.retrieve(intent.id);
      }
    }
    if (intent.status === 'succeeded') {
      await this.prisma.$transaction((transaction) =>
        this.handleAcceptanceIntent(transaction, intent, 'payment_intent.succeeded'),
      );
      return 'captured';
    }
    if (intent.status === 'processing') return 'in_flight';
    await this.prisma.paymentTransaction.update({ where: { id: row.id }, data: { status: intent.status } });
    return intent.status === 'canceled' ? 'none' : 'in_flight';
  }

  private paymentRequired(message: string): HttpException {
    return new HttpException({ statusCode: HttpStatus.PAYMENT_REQUIRED, code: 'PAYMENT_REQUIRED', message }, HttpStatus.PAYMENT_REQUIRED);
  }

  private isStripeCardFailure(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false;
    // stripe-node sets `type` to the class name (StripeCardError) and keeps the API's
    // own type ('card_error') in `rawType`; accept either so declines map to 402.
    const { type, rawType } = error as { type?: string; rawType?: string };
    return [type, rawType].some((value) =>
      ['card_error', 'invalid_request_error', 'StripeCardError', 'StripeInvalidRequestError'].includes(value ?? ''),
    );
  }

  private stripeErrorMessage(error: unknown): string {
    return typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : 'Stripe declined the payment';
  }

  async finalizeCompletedBooking(bookingId: number): Promise<PaymentOrchestrationResult> {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        workSession: true,
        complaints: {
          where: { status: { in: ['open', 'under_investigation', 'escalated'] } },
          take: 1,
        },
      },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.status !== 'completed') {
      throw new ConflictException('Only a completed booking can be charged');
    }
    if (booking.workVerificationRequired && !booking.completionVerifiedAt) {
      throw new ConflictException('Verified work completion is required before final payment can be processed');
    }
    if (
      [PAYMENT_STATUS.Paid, PAYMENT_STATUS.CashConfirmed].includes(booking.paymentStatus as never)
    ) {
      return { bookingId, status: booking.paymentStatus };
    }
    // Refunded in full by a dispute, or settled first and partly refunded later: nothing left to charge.
    // (A prepaid booking partly refunded before completion still has to be settled below.)
    if (this.isClosedByRefund(booking)) return { bookingId, status: booking.paymentStatus };
    if (booking.complaints.length > 0) {
      await this.prisma.booking.update({
        where: { id: bookingId },
        data: { paymentStatus: PAYMENT_STATUS.OnHoldDispute },
      });
      await this.enqueuePaymentUpdate(bookingId, booking.status, 'payment_on_hold_dispute', undefined, {
        paymentStatus: PAYMENT_STATUS.OnHoldDispute,
      });
      return { bookingId, status: PAYMENT_STATUS.OnHoldDispute };
    }
    if (!booking.workSession?.stoppedAt) {
      throw new ConflictException('A stopped task timer is required before final billing');
    }

    const elapsedSeconds = Math.max(
      0,
      Math.floor(
        (booking.workSession.stoppedAt.getTime() - booking.workSession.startedAt.getTime()) / 1000,
      ) - booking.workSession.accumulatedPausedSecs,
    );
    const actualMinutes = Math.max(1, Math.ceil(elapsedSeconds / 60));
    const authorizedMinutes = booking.estimatedDurationMinutes + booking.extensionMinutes;
    if (actualMinutes > authorizedMinutes) {
      // Structured figures for the approval screen; failureReason stays explanatory text.
      const durationReview = await this.buildDurationReviewQuote(booking, authorizedMinutes, actualMinutes);
      await this.prisma.booking.update({
        where: { id: bookingId },
        data: {
          paymentStatus: PAYMENT_STATUS.ReviewRequiredDurationExceeded,
          paymentFailureReason:
            `Actual task duration (${actualMinutes} minutes) exceeds the customer-authorized ` +
            `duration (${authorizedMinutes} minutes).`,
          durationReview: durationReview as unknown as Prisma.InputJsonValue,
        },
      });
      await this.notifications.create(booking.customerId, {
        category: 'payments',
        type: 'duration_approval_required',
        title: 'Additional task time needs approval',
        body: 'Review the extra task time before Latache attempts the final payment.',
        entityType: 'booking',
        entityId: String(bookingId),
      });
      await this.enqueuePaymentUpdate(bookingId, booking.status, 'duration_review_required', undefined, {
        paymentStatus: PAYMENT_STATUS.ReviewRequiredDurationExceeded,
        durationReview: durationReview as unknown as Prisma.InputJsonValue,
      });
      return {
        bookingId,
        status: PAYMENT_STATUS.ReviewRequiredDurationExceeded,
        durationReview,
      };
    }

    // An approved overtime review charges exactly the figures the customer approved,
    // as long as the worked time and tip/donation are unchanged since the quote.
    const review = booking.durationReview as unknown as DurationReviewQuote | null;
    const lockedReview =
      review &&
      review.actualMinutes === actualMinutes &&
      review.proposed.tipAmount === roundMoney(Number(booking.tipAmount)) &&
      review.proposed.donationAmount === roundMoney(Number(booking.donationAmount))
        ? review
        : null;
    const pricingCharges = lockedReview
      ? {
          ...lockedReview.proposed,
          commissionRatePercent: lockedReview.commissionRatePercent,
          taxRatePercent: lockedReview.taxRatePercent,
        }
      : await this.priceBillableMinutes(booking, Math.max(this.minimumBillableMinutes, actualMinutes));
    const serviceAmount = pricingCharges.serviceAmount;
    const platformFeeAmount = pricingCharges.platformFeeAmount;
    const taxAmount = pricingCharges.taxAmount;
    const serviceSurchargeAmount = pricingCharges.serviceSurchargeAmount;
    const tipAmount = pricingCharges.tipAmount;
    const totalBeforeDiscount = pricingCharges.total;
    const referralDiscount =
      booking.paymentSource === PAYMENT_SOURCE.Cash || booking.capturedAt
        ? { amount: 0, percent: 0 }
        : await this.referrals.reserveCustomerDiscount({
            bookingId,
            customerId: booking.customerId,
            serviceAmount,
            totalBeforeDiscount,
            currency: booking.paymentCurrency,
          });
    // A prepaid (acceptance-captured) booking owes exactly what a cash customer
    // would pay for the real work: the difference to the prepayment is charged
    // if positive, refunded to the original method if negative.
    const totalAmount = booking.capturedAt
      ? roundMoney(totalBeforeDiscount - Number(booking.capturedAmount))
      : roundMoney(totalBeforeDiscount - referralDiscount.amount);

    await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        serviceAmount: moneyString(serviceAmount),
        platformFeeAmount: moneyString(platformFeeAmount),
        commissionRatePercent: pricingCharges.commissionRatePercent.toFixed(4),
        taxAmount: moneyString(taxAmount),
        taxRatePercent: pricingCharges.taxRatePercent.toFixed(4),
        taxInclusive: pricingCharges.taxInclusive,
        serviceSurchargeAmount: moneyString(serviceSurchargeAmount),
        paymentFailureReason: null,
      },
    });

    if (booking.paymentSource === PAYMENT_SOURCE.Cash) {
      await this.prisma.booking.update({
        where: { id: bookingId },
        data: {
          paymentStatus: PAYMENT_STATUS.CashConfirmationRequired,
          totalChargedAmount: moneyString(totalAmount),
          paymentFailureReason: null,
        },
      });
      await this.enqueuePaymentUpdate(bookingId, booking.status, 'cash_confirmation_required', undefined, {
        paymentStatus: PAYMENT_STATUS.CashConfirmationRequired,
      });
      return { bookingId, status: PAYMENT_STATUS.CashConfirmationRequired };
    }

    // Prepayment covers the work: settle, and refund any unused part.
    if (booking.capturedAt && totalAmount <= 0.005) {
      return this.settleCapturedBooking(bookingId, totalBeforeDiscount, roundMoney(-totalAmount));
    }

    if (booking.paymentSource === PAYMENT_SOURCE.Wallet) {
      return this.settleBookingFromCustomerWallet(
        bookingId,
        totalAmount,
        serviceAmount + tipAmount,
      );
    }

    return this.createStripeBookingCharge(bookingId, totalAmount, serviceAmount + tipAmount);
  }

  private isClosedByRefund(booking: { paymentStatus: string; totalChargedAmount: Prisma.Decimal | null }): boolean {
    return (
      booking.paymentStatus === PAYMENT_STATUS.Refunded ||
      (booking.paymentStatus === PAYMENT_STATUS.PartiallyRefunded && booking.totalChargedAmount !== null)
    );
  }

  /**
   * Settles a booking whose acceptance prepayment covers the real total.
   * `finalTotal` is what the customer actually owes (same formula as a cash
   * booking); `unusedAmount` = prepaid - finalTotal goes back to the original
   * method. The Tasker's earning is computed from the booking's final service
   * amount either way, so it never depends on how much was prepaid.
   */
  private async settleCapturedBooking(
    bookingId: number,
    finalTotal: number,
    unusedAmount: number,
  ): Promise<PaymentOrchestrationResult> {
    const result = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUniqueOrThrow({ where: { id: bookingId } });
      if (!booking.capturedAt || booking.capturedAmount === null) {
        throw new ConflictException('This booking has no acceptance-time capture');
      }
      if (booking.paymentStatus === PAYMENT_STATUS.Paid || this.isClosedByRefund(booking)) {
        return { bookingId, status: booking.paymentStatus, cardRefundPending: false };
      }
      // A dispute may already have returned part of the prepayment; never send back more than is left.
      const disputeRefunds = await transaction.paymentTransaction.aggregate({
        where: {
          bookingId,
          kind: PAYMENT_TRANSACTION_KIND.Refund,
          status: { in: ['processing', 'pending', 'succeeded'] },
          idempotencyKey: { startsWith: DISPUTE_REFUND_PREFIX },
        },
        _sum: { amount: true },
      });
      const unused = Math.min(
        unusedAmount,
        roundMoney(Number(booking.capturedAmount) - Number(disputeRefunds._sum.amount ?? 0)),
      );
      await transaction.booking.update({
        where: { id: bookingId },
        data: { paymentStatus: PAYMENT_STATUS.Paid, totalChargedAmount: moneyString(finalTotal), paidAt: new Date(), paymentFailureReason: null },
      });
      await this.creditTaskerWallet(
        transaction, booking.taskerId, booking.id, finalTotal,
        booking.paymentCurrency, `acceptance-capture:${bookingId}`,
      );
      await this.referrals.qualifyPaidBooking(transaction, booking.id);
      const refund = unused > 0.005
        ? await this.refundUnusedPrepayment(transaction, booking, unused)
        : 'none';
      await this.enqueuePaymentUpdate(bookingId, booking.status, unused > 0.005 ? 'unused_prepayment_refunded' : 'no_overtime_payment_due', transaction, { paymentStatus: PAYMENT_STATUS.Paid });
      return { bookingId, status: PAYMENT_STATUS.Paid, cardRefundPending: refund === 'card_refund_pending' };
    });
    if (result.cardRefundPending) await this.processUnusedPrepaymentRefund(bookingId);
    return { bookingId: result.bookingId, status: result.status };
  }

  /**
   * Returns prepaid money the booking did not use. Wallet: credited in this
   * transaction. Card: a pending refund row is written here and the Stripe
   * partial refund runs after commit (processUnusedPrepaymentRefund), retried by
   * the acceptance-refund sweep until it succeeds. Idempotent per booking.
   */
  private async refundUnusedPrepayment(
    transaction: Prisma.TransactionClient,
    booking: { id: number; customerId: number; paymentSource: string | null; paymentCurrency: string },
    amount: number,
  ): Promise<'wallet_refunded' | 'card_refund_pending' | 'none'> {
    const key = `acceptance-underuse-refund:${booking.id}`;
    if (await transaction.paymentTransaction.findUnique({ where: { idempotencyKey: key } })) return 'none';
    const value = roundMoney(amount);
    if (booking.paymentSource === PAYMENT_SOURCE.Wallet) {
      await this.ensureCustomerWallet(booking.customerId, transaction);
      await transaction.$queryRaw`SELECT "customerId" FROM "CustomerWallets" WHERE "customerId" = ${booking.customerId} FOR UPDATE`;
      await transaction.customerWallet.update({
        where: { customerId: booking.customerId },
        data: { availableBalance: { increment: moneyString(value) } },
      });
      await transaction.customerWalletLedgerEntry.create({
        data: { customerId: booking.customerId, bookingId: booking.id, kind: CUSTOMER_WALLET_ENTRY_KIND.Refund, status: 'settled', amount: moneyString(value), balanceDelta: moneyString(value), currency: booking.paymentCurrency, description: `Unused prepaid time refunded for booking ${bookingRef(booking.id)}`, providerReference: `wallet:${key}`, idempotencyKey: key },
      });
      await transaction.paymentTransaction.create({
        data: { customerId: booking.customerId, bookingId: booking.id, kind: PAYMENT_TRANSACTION_KIND.Refund, provider: 'internal_wallet', providerReference: `wallet:${key}`, status: 'succeeded', amount: moneyString(value), currency: booking.paymentCurrency, idempotencyKey: key },
      });
      await this.notifications.create(booking.customerId, { category: 'payments', type: 'booking_payment_refunded', title: 'Unused prepaid time refunded', body: `Your task took less than the time you prepaid, so ${booking.paymentCurrency} ${value.toFixed(2)} was returned to your Latache wallet.`, entityType: 'booking', entityId: String(booking.id), templateKey: 'booking_unused_prepayment_refunded', audienceRole: UserRole.Customer }, transaction);
      return 'wallet_refunded';
    }
    await transaction.paymentTransaction.create({
      data: { customerId: booking.customerId, bookingId: booking.id, kind: PAYMENT_TRANSACTION_KIND.Refund, provider: 'stripe', status: 'pending', amount: moneyString(value), currency: booking.paymentCurrency, idempotencyKey: key },
    });
    return 'card_refund_pending';
  }

  /** Runs the Stripe partial refund for a pending unused-prepayment refund row. Idempotent. */
  async processUnusedPrepaymentRefund(bookingId: number): Promise<'refunded' | 'skipped' | 'failed'> {
    const key = `acceptance-underuse-refund:${bookingId}`;
    const row = await this.prisma.paymentTransaction.findUnique({ where: { idempotencyKey: key } });
    if (!row || row.status !== 'pending' || row.provider !== 'stripe') return 'skipped';
    const capture = await this.prisma.paymentTransaction.findUnique({ where: { idempotencyKey: `acceptance-capture:${bookingId}` } });
    if (!capture?.providerReference || capture.provider !== 'stripe') {
      this.logger.error(`Unused-prepayment refund for booking ${bookingId} has no Stripe acceptance charge`);
      return 'failed';
    }
    const amount = roundMoney(Number(row.amount));
    try {
      const refund = await this.stripeProvider.client().refunds.create(
        { payment_intent: capture.providerReference, amount: toMinorUnits(amount), metadata: { kind: 'booking_unused_prepayment_refund', latacheBookingId: String(bookingId) } },
        { idempotencyKey: `latache:${key}` },
      );
      await this.prisma.$transaction(async (transaction) => {
        const claimed = await transaction.paymentTransaction.updateMany({
          where: { id: row.id, status: 'pending' },
          data: { providerReference: refund.id, status: this.mapRefundStatus(String(refund.status)) },
        });
        if (claimed.count === 1) {
          await this.notifications.create(row.customerId, { category: 'payments', type: 'booking_payment_refunded', title: 'Unused prepaid time refunded', body: `Your task took less than the time you prepaid, so ${row.currency} ${amount.toFixed(2)} is being refunded to your card.`, entityType: 'booking', entityId: String(bookingId), templateKey: 'booking_unused_prepayment_refunded', audienceRole: UserRole.Customer }, transaction);
        }
      });
      return 'refunded';
    } catch (error) {
      this.logger.error(`Unused-prepayment refund for booking ${bookingId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return 'failed';
    }
  }

  /**
   * Self-healing reconciliation for bookings settled before the prepayment was
   * reconciled against the real total (they kept the whole prepayment). For a
   * completed, paid, prepaid booking whose charged total exceeds what the work
   * actually cost, refund the difference once and correct the charged total.
   */
  async reconcileOverCapturedBookings(): Promise<{ refunded: number }> {
    const candidates = await this.prisma.booking.findMany({
      where: { status: 'completed', paymentStatus: PAYMENT_STATUS.Paid, capturedAt: { not: null }, capturedAmount: { not: null } },
      select: { id: true },
      take: 100,
    });
    let refunded = 0;
    for (const { id } of candidates) {
      const outcome = await this.prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${id} FOR UPDATE`;
        const booking = await transaction.booking.findUniqueOrThrow({ where: { id } });
        if (booking.serviceAmount === null || booking.totalChargedAmount === null) return 'none' as const;
        const fair = roundMoney(
          Number(booking.serviceAmount) + Number(booking.platformFeeAmount) + Number(booking.serviceSurchargeAmount) +
          Number(booking.tipAmount) + Number(booking.donationAmount) + (booking.taxInclusive ? 0 : Number(booking.taxAmount)),
        );
        const excess = roundMoney(Number(booking.totalChargedAmount) - fair);
        if (excess <= 0.005) return 'none' as const;
        const result = await this.refundUnusedPrepayment(transaction, booking, excess);
        if (result === 'none') return 'none' as const;
        await transaction.booking.update({ where: { id }, data: { totalChargedAmount: moneyString(fair) } });
        await transaction.taskerEarning.updateMany({ where: { bookingId: id }, data: { grossCustomerAmount: moneyString(fair) } });
        return result;
      });
      if (outcome === 'card_refund_pending') await this.processUnusedPrepaymentRefund(id);
      if (outcome !== 'none') refunded += 1;
    }
    return { refunded };
  }

  /**
   * The customer chose cash after the Tasker accepted: nothing is charged now
   * (cash is collected on site and settled through the platform payable), the
   * booking is simply confirmed. Subject to the Tasker's cash restriction.
   */
  private async confirmAcceptedCashBooking(bookingId: number, customerId: number) {
    const booking = await this.prisma.booking.findFirstOrThrow({ where: { id: bookingId, customerId } });
    await this.taskerFinance.assertCashBookingAllowed(booking.taskerId);
    const now = new Date();
    await this.prisma.$transaction(async (transaction) => {
      const claimed = await transaction.booking.updateMany({
        where: { id: bookingId, status: 'awaiting_payment' },
        data: { status: 'confirmed', confirmedAt: now, paymentSource: PAYMENT_SOURCE.Cash, paymentStatus: PAYMENT_STATUS.Ready, paymentFailureReason: null },
      });
      if (claimed.count === 0) throw new ConflictException('Booking payment state changed; reload and try again');
      await this.notifications.create(booking.customerId, { category: 'tasks', type: 'task_confirmed', title: 'Booking confirmed', body: 'Your booking is confirmed. You will pay the Tasker in cash when the task is done.', entityType: 'booking', entityId: String(bookingId), audienceRole: UserRole.Customer }, transaction);
      await this.notifications.create(booking.taskerId, { category: 'tasks', type: 'booking_payment_captured', title: 'Task confirmed - cash payment', body: `The customer chose to pay cash for booking ${bookingRef(bookingId)}. Collect it on site when the task is done.`, entityType: 'booking', entityId: String(bookingId), templateKey: 'booking_cash_selected_tasker', audienceRole: UserRole.Tasker }, transaction);
      await this.enqueuePaymentUpdate(bookingId, 'confirmed', 'cash_payment_selected', transaction, { paymentStatus: PAYMENT_STATUS.Ready });
    });
    return { bookingId, status: 'confirmed' as const, paymentSource: PAYMENT_SOURCE.Cash, capturedAmount: 0, capturedAt: null };
  }

  /**
   * What the customer pays at acceptance: the same estimate the quote shows
   * (billable time x rate, plus platform fee, surcharge, tax, tip and donation).
   * The final settlement then charges or refunds the difference to the real total.
   */
  /**
   * Prices `billableMinutes` of this booking exactly as the final settlement does
   * (rate x time, platform fee, surcharge, tax, tip, donation). Shared by the estimate,
   * the overtime quote and finalizeCompletedBooking so all three always agree.
   */
  private async priceBillableMinutes(
    booking: PricingInput,
    billableMinutes: number,
  ): Promise<PriceBreakdown & { commissionRatePercent: number; taxRatePercent: number }> {
    const pricing = await this.platformSettings.calculatePricingCharges({
      serviceAmount: roundMoney(Number(booking.hourlyRate) * (billableMinutes / 60)),
      taskerId: booking.taskerId,
      serviceId: booking.serviceId,
      bookingDate: booking.bookingDate,
      bookingCreatedAt: booking.createdAt,
    });
    const tipAmount = roundMoney(Number(booking.tipAmount));
    const donationAmount = roundMoney(Number(booking.donationAmount));
    return {
      billableMinutes,
      serviceAmount: pricing.serviceAmount,
      platformFeeAmount: pricing.platformFeeAmount,
      serviceSurchargeAmount: pricing.serviceSurchargeAmount,
      taxAmount: pricing.taxAmount,
      taxInclusive: pricing.taxInclusive,
      tipAmount,
      donationAmount,
      total: roundMoney(
        pricing.serviceAmount + pricing.platformFeeAmount + pricing.serviceSurchargeAmount +
        tipAmount + donationAmount + (pricing.taxInclusive ? 0 : pricing.taxAmount),
      ),
      commissionRatePercent: pricing.commissionRatePercent,
      taxRatePercent: pricing.taxRatePercent,
    };
  }

  /**
   * The quote formula for the booking's authorized time: booked slot plus approved
   * extra minutes, never less than the minimum billable time. At acceptance (no
   * extensions yet) this is exactly what card/wallet prepays.
   */
  async bookingEstimate(booking: PricingInput & { estimatedDurationMinutes: number; extensionMinutes: number }): Promise<PaymentEstimate> {
    const billableMinutes = Math.max(
      this.minimumBillableMinutes,
      booking.estimatedDurationMinutes + booking.extensionMinutes,
    );
    const priced = withoutRates(await this.priceBillableMinutes(booking, billableMinutes));
    return { ...priced, calculatedAt: new Date().toISOString() };
  }

  /**
   * Recomputes and stores Booking.paymentEstimate from the booking's current terms.
   * A booking with a final charge (totalChargedAmount set) keeps its stored estimate:
   * the charge is authoritative and is never re-estimated.
   */
  async refreshPaymentEstimate(bookingId: number, transaction?: Prisma.TransactionClient): Promise<PaymentEstimate | null> {
    const db = transaction ?? this.prisma;
    const booking = await db.booking.findUniqueOrThrow({ where: { id: bookingId } });
    if (booking.totalChargedAmount !== null) {
      return booking.paymentEstimate as unknown as PaymentEstimate | null;
    }
    const estimate = await this.bookingEstimate(booking);
    await db.booking.update({ where: { id: bookingId }, data: { paymentEstimate: estimate as unknown as Prisma.InputJsonValue } });
    return estimate;
  }

  /**
   * Self-healing: every booking still without a final charge gets an estimate,
   * including ones already under way or completed when estimates were introduced.
   */
  async backfillPaymentEstimates(): Promise<number> {
    const rows = await this.prisma.booking.findMany({
      where: {
        status: { in: ['pending', 'awaiting_payment', 'confirmed', 'en_route', 'arrived', 'in_progress', 'awaiting_customer_approval', 'completed'] },
        totalChargedAmount: null,
        paymentEstimate: { equals: Prisma.DbNull },
      },
      select: { id: true },
      take: 100,
    });
    for (const row of rows) await this.refreshPaymentEstimate(row.id);
    return rows.length;
  }

  /**
   * Overtime approval figures: price of the authorized time vs the actually worked
   * time, with the same pricing as the final settlement.
   */
  private async buildDurationReviewQuote(
    booking: PricingInput & { capturedAmount: Prisma.Decimal | null; paymentCurrency: string },
    authorizedMinutes: number,
    actualMinutes: number,
  ): Promise<DurationReviewQuote> {
    const current = withoutRates(
      await this.priceBillableMinutes(booking, Math.max(this.minimumBillableMinutes, authorizedMinutes)),
    );
    const { commissionRatePercent, taxRatePercent, ...proposed } = await this.priceBillableMinutes(
      booking,
      Math.max(this.minimumBillableMinutes, actualMinutes),
    );
    const alreadyPaid = booking.capturedAmount === null ? 0 : roundMoney(Number(booking.capturedAmount));
    return {
      actualMinutes,
      authorizedMinutes,
      additionalMinutes: actualMinutes - authorizedMinutes,
      current,
      proposed,
      additionalAmount: roundMoney(proposed.total - current.total),
      currentTotal: current.total,
      proposedTotal: proposed.total,
      alreadyPaid,
      remainingAmount: roundMoney(Math.max(0, proposed.total - alreadyPaid)),
      currency: booking.paymentCurrency,
      commissionRatePercent,
      taxRatePercent,
      calculatedAt: new Date().toISOString(),
    };
  }

  confirmCashCollection(input: ConfirmCashCollectionInput) {
    return this.taskerFinance.confirmCashCollection(input);
  }

  blockTaskerFinanceForDispute(
    bookingId: number,
    reason: string,
    transaction: Prisma.TransactionClient,
  ): Promise<void> {
    return this.taskerFinance.blockForDispute(bookingId, reason, transaction);
  }

  async retryBookingPayment(
    customerId: number,
    bookingId: number,
    dto: RetryBookingPaymentDto,
  ): Promise<PaymentOrchestrationResult> {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, customerId },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.status !== 'completed') {
      throw new ConflictException('Payment retry is available only after task completion');
    }
    if (
      booking.paymentStatus === PAYMENT_STATUS.Paid ||
      booking.paymentStatus === PAYMENT_STATUS.CashConfirmed ||
      this.isClosedByRefund(booking)
    ) {
      return { bookingId, status: booking.paymentStatus };
    }
    if (dto.paymentMethodId) {
      await this.assertPaymentMethodOwnedByCustomer(customerId, dto.paymentMethodId);
      await this.prisma.booking.update({
        where: { id: bookingId },
        data: {
          stripePaymentMethodId: dto.paymentMethodId,
          paymentSource: PAYMENT_SOURCE.Stripe,
          paymentStatus: PAYMENT_STATUS.Ready,
          // stripePaymentIntentId is kept: the new card re-confirms that same PaymentIntent.
          paymentFailureReason: null,
        },
      });
      await this.enqueuePaymentUpdate(bookingId, booking.status, 'payment_retry_requested', undefined, {
        paymentStatus: PAYMENT_STATUS.Ready,
      });
    } else if (booking.stripePaymentIntentId) {
      const intent = await this.stripeProvider
        .client()
        .paymentIntents.retrieve(booking.stripePaymentIntentId);
      if (
        (intent.status === 'requires_action' ||
          intent.status === 'requires_confirmation' ||
          intent.status === 'requires_payment_method') &&
        intent.client_secret
      ) {
        return {
          bookingId,
          status:
            intent.status === 'requires_action'
              ? PAYMENT_STATUS.RequiresAction
              : PAYMENT_STATUS.Failed,
          paymentIntentId: intent.id,
          clientSecret: intent.client_secret,
        };
      }
    }
    return this.finalizeCompletedBooking(bookingId);
  }

  async issueDisputeRefund(input: BookingRefundRequest): Promise<BookingRefundResult> {
    const requestedAmount = roundMoney(input.amount);
    if (requestedAmount <= 0)
      throw new BadRequestException('Refund amount must be greater than zero');

    const prepared = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${input.bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUnique({ where: { id: input.bookingId } });
      if (!booking) throw new NotFoundException('Booking not found');
      // Prepaid bookings are refundable from the moment they are paid, not only once settled.
      const charged = chargedAmount(booking);
      if (charged <= 0) {
        throw new ConflictException('This booking has no settled charge that can be refunded');
      }
      if (!hasRefundableCharge(booking)) {
        throw new ConflictException('Only paid or partially refunded bookings can be refunded');
      }

      const priorRefunds = await transaction.paymentTransaction.aggregate({
        where: {
          bookingId: booking.id,
          kind: PAYMENT_TRANSACTION_KIND.Refund,
          status: { in: ['processing', 'pending', 'succeeded'] },
          ...COUNTS_AGAINST_CHARGE,
        },
        _sum: { amount: true },
      });
      const refundable = roundMoney(
        charged - Number(priorRefunds._sum.amount ?? 0),
      );
      if (requestedAmount > refundable + 0.0001) {
        throw new ConflictException(
          `Refund exceeds the remaining refundable amount of ${booking.paymentCurrency} ${refundable.toFixed(2)}`,
        );
      }

      const resolution = await transaction.disputeResolution.findFirst({
        where: { id: input.resolutionId, complaintId: input.complaintId },
      });
      if (!resolution) throw new NotFoundException('Dispute resolution not found');

      // The money can sit on several charges: the acceptance prepayment, the overtime
      // charge, or (older bookings) only the PaymentIntent saved on the booking.
      const charges = await transaction.paymentTransaction.findMany({
        where: { bookingId: booking.id, kind: PAYMENT_TRANSACTION_KIND.BookingCharge, status: 'succeeded' },
        select: { provider: true, providerReference: true, amount: true },
        orderBy: { createdAt: 'asc' },
      });
      const stripeReferences = new Set(
        charges.flatMap((row) => (row.provider === 'stripe' && row.providerReference ? [row.providerReference] : [])),
      );
      if (booking.totalChargedAmount !== null && booking.stripePaymentIntentId) {
        stripeReferences.add(booking.stripePaymentIntentId);
      }
      const walletCharged = roundMoney(
        charges.reduce((sum, row) => sum + (row.provider === 'internal_wallet' ? Number(row.amount) : 0), 0),
      );
      const fromWallet =
        stripeReferences.size === 0 && (walletCharged > 0 || booking.paymentSource === PAYMENT_SOURCE.Wallet);

      const idempotencyKey = `${DISPUTE_REFUND_PREFIX}${input.resolutionId}`;
      let payment = await transaction.paymentTransaction.findUnique({
        where: { idempotencyKey },
      });
      if (!payment) {
        payment = await transaction.paymentTransaction.create({
          data: {
            customerId: booking.customerId,
            bookingId: booking.id,
            kind: PAYMENT_TRANSACTION_KIND.Refund,
            provider: fromWallet ? 'internal_wallet' : 'stripe',
            status: 'processing',
            amount: moneyString(requestedAmount),
            currency: booking.paymentCurrency,
            idempotencyKey,
            metadata: {
              complaintId: input.complaintId,
              resolutionId: input.resolutionId,
              actorId: input.actorId,
              summary: input.summary,
            },
          },
        });
        await transaction.disputeResolution.update({
          where: { id: resolution.id },
          data: {
            status: 'processing',
            refundTransactionId: payment.id,
            refundAmount: moneyString(requestedAmount),
            currency: booking.paymentCurrency,
            failureReason: null,
          },
        });
      }
      return { booking, payment, idempotencyKey, fromWallet, stripeReferences: [...stripeReferences], walletCharged };
    });

    if (prepared.payment.status === 'succeeded') {
      return this.refundResult(prepared.payment, input.resolutionId);
    }

    if (prepared.fromWallet) {
      const settled = await this.settleWalletDisputeRefund(prepared.payment.id, input.resolutionId);
      await this.settleAfterDisputeRefund(input.bookingId);
      return this.refundResult(settled, input.resolutionId);
    }

    if (prepared.stripeReferences.length === 0) {
      await this.failDisputeRefund(
        prepared.payment.id,
        input.resolutionId,
        'The settled booking has no Stripe PaymentIntent reference',
      );
      throw new ConflictException(
        'Stripe refund cannot be created because the payment reference is missing',
      );
    }

    let updated = prepared.payment;
    let submitted = 0;
    let parts: RefundPart[];
    try {
      parts = await this.prepareStripeRefundParts(
        prepared.payment,
        prepared.stripeReferences,
        prepared.walletCharged,
        requestedAmount,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Stripe refund request failed';
      await this.failDisputeRefund(prepared.payment.id, input.resolutionId, message);
      throw error;
    }
    for (const [index, part] of parts.entries()) {
      if (part.provider !== 'stripe') continue;
      let refund: Stripe.Refund;
      try {
        refund = part.refundId
          ? await this.stripeProvider.client().refunds.retrieve(part.refundId)
          : await this.stripeProvider.client().refunds.create(
              {
                payment_intent: part.reference,
                amount: toMinorUnits(part.amount),
                metadata: {
                  latacheBookingId: String(prepared.booking.id),
                  latacheComplaintId: input.complaintId,
                  latacheResolutionId: input.resolutionId,
                  latachePaymentTransactionId: prepared.payment.id,
                  latacheRefundPart: String(index),
                },
              },
              { idempotencyKey: index === 0 ? prepared.idempotencyKey : `${prepared.idempotencyKey}:${index}` },
            );
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Stripe refund request failed';
        if (submitted === 0) {
          await this.failDisputeRefund(prepared.payment.id, input.resolutionId, message);
          throw error;
        }
        // An earlier slice already went back to the customer: record what really happened.
        updated = await this.prisma.$transaction((transaction) =>
          this.applyRefundOutcome(transaction, prepared.payment.id, { index, refundId: null, providerStatus: 'failed', reason: message }),
        );
        continue;
      }
      submitted += 1;
      // The provider refund now exists. Do not mark it failed if our local synchronization
      // encounters a transient database error; the Stripe webhook can safely reconcile it.
      updated = await this.syncStripeRefundState(refund, prepared.payment.id);
    }
    await this.settleAfterDisputeRefund(input.bookingId);
    return this.refundResult(updated, input.resolutionId);
  }

  /** Decides which charge(s) a dispute refund comes from and stores the plan before any money moves. */
  private async prepareStripeRefundParts(
    payment: { id: string; providerReference: string | null; metadata: Prisma.JsonValue | null },
    stripeReferences: string[],
    walletCharged: number,
    amount: number,
  ): Promise<RefundPart[]> {
    const stored = refundParts(payment.metadata);
    if (stored.length > 0) return stored;
    if (payment.providerReference) {
      return [{ provider: 'stripe', reference: '', amount, status: 'processing', refundId: payment.providerReference }];
    }
    const stripe = this.stripeProvider.client();
    // Stripe knows exactly how much of each charge is left (cancellation, unused-time and earlier refunds).
    const charges = await Promise.all(
      stripeReferences.map(async (reference) => {
        const intent = await stripe.paymentIntents.retrieve(reference, { expand: ['latest_charge'] });
        const charge = intent.latest_charge && typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
        const refunded = charge?.amount_refunded ?? 0;
        return { reference, left: roundMoney(Math.max(0, intent.amount_received - refunded) / 100) };
      }),
    );
    const parts = planRefundParts(charges, walletCharged, amount);
    if (!parts) {
      throw new ConflictException('The card payment for this booking does not have enough left to refund this amount');
    }
    await this.prisma.paymentTransaction.update({
      where: { id: payment.id },
      data: {
        metadata: {
          ...((payment.metadata as Prisma.JsonObject | null) ?? {}),
          refundParts: parts as unknown as Prisma.InputJsonValue,
        },
      },
    });
    return parts;
  }

  /**
   * A completed prepaid booking whose dispute ended in a partial refund still has to be
   * settled so the Tasker is paid for the rest. The refund itself is already done, so a
   * failure here is logged and never reported as a failed refund.
   */
  private async settleAfterDisputeRefund(bookingId: number): Promise<void> {
    try {
      const booking = await this.prisma.booking.findUnique({ where: { id: bookingId } });
      if (
        booking?.status !== 'completed' ||
        !booking.capturedAt ||
        booking.totalChargedAmount !== null ||
        booking.paymentStatus !== PAYMENT_STATUS.PartiallyRefunded
      ) {
        return;
      }
      await this.finalizeCompletedBooking(bookingId);
    } catch (error) {
      this.logger.error(
        `Settlement after the dispute refund of booking ${bookingId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async confirmManualCashDisputeRefund(
    input: ConfirmManualCashDisputeRefundInput,
  ): Promise<ManualCashDisputeRefundResult> {
    return this.prisma.$transaction(async (transaction) => {
      const complaintRef = await transaction.taskComplaint.findUnique({
        where: { id: input.complaintId },
        select: { bookingId: true },
      });
      if (!complaintRef) throw new NotFoundException('Dispute not found');
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${complaintRef.bookingId} FOR UPDATE`;
      await transaction.$queryRaw`SELECT "id" FROM "TaskComplaints" WHERE "id" = ${input.complaintId} FOR UPDATE`;
      const complaint = await transaction.taskComplaint.findUniqueOrThrow({
        where: { id: input.complaintId },
      });
      if (!['open', 'under_investigation', 'escalated'].includes(complaint.status)) {
        const alreadyConfirmed = await transaction.disputeCashRefund.findFirst({
          where: {
            complaintId: input.complaintId,
            ...(input.resolutionId ? { resolutionId: input.resolutionId } : {}),
            status: 'confirmed',
          },
          include: { resolution: true },
          orderBy: { confirmedAt: 'desc' },
        });
        if (!alreadyConfirmed) throw new ConflictException('This dispute is already closed');
        const existingPayment = await transaction.paymentTransaction.findUnique({
          where: { idempotencyKey: `cash-dispute-refund:${alreadyConfirmed.resolutionId}` },
        });
        if (!existingPayment) {
          throw new ConflictException('Confirmed cash refund accounting transaction is missing');
        }
        const [reversalLedger, reimbursementLedger] = await Promise.all([
          transaction.taskerPlatformLedgerEntry.findUnique({
            where: {
              idempotencyKey: `cash-refund:${alreadyConfirmed.id}:receivable-reversal`,
            },
          }),
          transaction.taskerWalletLedgerEntry.findUnique({
            where: {
              idempotencyKey: `cash-refund:${alreadyConfirmed.id}:commission-reimbursement`,
            },
          }),
        ]);
        return {
          bookingId: complaint.bookingId,
          complaintId: complaint.id,
          resolutionId: alreadyConfirmed.resolutionId,
          cashRefundId: alreadyConfirmed.id,
          transactionId: existingPayment.id,
          status: alreadyConfirmed.status,
          amount: {
            amount: Number(alreadyConfirmed.amount),
            currency: alreadyConfirmed.currency,
          },
          manualTransferReference: alreadyConfirmed.manualTransferReference ?? '',
          platformReceivableReversalAmount: Number(reversalLedger?.amount ?? 0),
          platformCommissionReimbursementAmount: Number(reimbursementLedger?.amount ?? 0),
        };
      }

      const booking = await transaction.booking.findUniqueOrThrow({
        where: { id: complaint.bookingId },
      });
      if (booking.paymentSource !== PAYMENT_SOURCE.Cash) {
        throw new ConflictException('Manual cash refund confirmation is only valid for cash bookings');
      }
      const cashRefund = await transaction.disputeCashRefund.findFirst({
        where: {
          complaintId: input.complaintId,
          ...(input.resolutionId ? { resolutionId: input.resolutionId } : {}),
          status: 'pending_manual_transfer',
        },
        include: { resolution: true },
        orderBy: { createdAt: 'desc' },
      });
      if (!cashRefund) {
        throw new NotFoundException('Pending manual cash refund was not found');
      }
      const amount = roundMoney(Number(cashRefund.amount));
      const idempotencyKey = `cash-dispute-refund:${cashRefund.resolutionId}`;
      let payment = await transaction.paymentTransaction.findUnique({ where: { idempotencyKey } });
      if (!payment) {
        payment = await transaction.paymentTransaction.create({
          data: {
            customerId: booking.customerId,
            bookingId: booking.id,
            kind: PAYMENT_TRANSACTION_KIND.Refund,
            provider: 'cash_manual',
            providerReference: input.manualTransferReference,
            status: 'succeeded',
            amount: moneyString(amount),
            currency: booking.paymentCurrency,
            idempotencyKey,
            metadata: {
              complaintId: complaint.id,
              resolutionId: cashRefund.resolutionId,
              actorId: input.actorId,
              confirmationNotes: input.confirmationNotes,
              physicalCashMovement: 'confirmed_external_manual_transfer',
            },
          },
        });
      }

      const receivableReversal = await this.taskerFinance.applyConfirmedCashRefundReceivableReversal(
        transaction,
        booking.id,
        cashRefund.id,
        amount,
      );
      const now = new Date();
      await transaction.disputeCashRefund.update({
        where: { id: cashRefund.id },
        data: {
          status: 'confirmed',
          manualTransferReference: input.manualTransferReference,
          confirmationNotes: input.confirmationNotes,
          confirmedById: input.actorId,
          confirmedAt: now,
        },
      });
      await this.updateBookingRefundStatus(transaction, booking.id);
      await this.referrals.handleBookingRefund(transaction, booking.id);
      await transaction.disputeResolution.update({
        where: { id: cashRefund.resolutionId },
        data: {
          status: 'applied',
          refundTransactionId: payment.id,
          providerRefundId: null,
          providerRefundStatus: 'manual_transfer_confirmed',
          failureReason: null,
          appliedAt: now,
        },
      });
      await transaction.taskComplaint.update({
        where: { id: complaint.id },
        data: {
          status: 'resolved',
          activeBookingKey: null,
          resolvedAt: now,
          resolvedById: input.actorId,
          resolutionType: cashRefund.resolution.actionType,
          resolutionSummary: cashRefund.resolution.summary,
          resolutionAmount: cashRefund.amount,
          resolutionCurrency: cashRefund.currency,
          awaitingResponseFrom: null,
          responseDueAt: null,
        },
      });
      await transaction.disputeEvidenceRequest.updateMany({
        where: { complaintId: complaint.id, status: { in: ['pending', 'overdue'] } },
        data: { status: 'cancelled' },
      });
      if (cashRefund.resolution.actionType.includes('warning') && cashRefund.resolution.warningTarget) {
        const targets: Array<{
          id: number;
          role: UserRole.Customer | UserRole.Tasker;
        }> =
          cashRefund.resolution.warningTarget === 'both'
            ? [{ id: booking.customerId, role: UserRole.Customer }, { id: booking.taskerId, role: UserRole.Tasker }]
            : cashRefund.resolution.warningTarget === 'customer'
              ? [{ id: booking.customerId, role: UserRole.Customer }]
              : [{ id: booking.taskerId, role: UserRole.Tasker }];
        for (const target of targets) {
          await this.disputes.applyWarningStrike({
            transaction,
            actorId: input.actorId,
            complaintId: complaint.id,
            resolutionId: cashRefund.resolutionId,
            targetUserId: target.id,
            targetRole: target.role,
            reason: cashRefund.resolution.summary,
          });
        }
      }
      await transaction.adminAuditLog.create({
        data: {
          actorId: input.actorId,
          action: 'dispute_cash_refund_confirmed',
          entityType: 'dispute',
          entityId: complaint.id,
          reason: input.confirmationNotes,
          metadata: {
            bookingId: booking.id,
            resolutionId: cashRefund.resolutionId,
            cashRefundId: cashRefund.id,
            transactionId: payment.id,
            manualTransferReference: input.manualTransferReference,
            amount,
            currency: booking.paymentCurrency,
            platformReceivableReversalAmount: receivableReversal.reversalAmount,
            platformCommissionReimbursementAmount: receivableReversal.reimbursementAmount,
          },
        },
      });
      await this.disputes.notifyParticipants(transaction, complaint.id, booking, {
        eventType: 'dispute_cash_refund_confirmed',
        title: 'Cash dispute refund confirmed',
        body: `${booking.paymentCurrency} ${amount.toFixed(2)} was confirmed as returned through the recorded manual transfer.`,
        eventKey: cashRefund.id,
        metadata: {
          resolutionId: cashRefund.resolutionId,
          manualTransferReference: input.manualTransferReference,
        },
      });
      await this.taskerFinance.unblockAfterDispute(booking.id, transaction);
      return {
        bookingId: booking.id,
        complaintId: complaint.id,
        resolutionId: cashRefund.resolutionId,
        cashRefundId: cashRefund.id,
        transactionId: payment.id,
        status: 'confirmed',
        amount: { amount, currency: booking.paymentCurrency },
        manualTransferReference: input.manualTransferReference,
        platformReceivableReversalAmount: receivableReversal.reversalAmount,
        platformCommissionReimbursementAmount: receivableReversal.reimbursementAmount,
      };
    });
  }

  async releaseDisputeHold(bookingId: number): Promise<PaymentOrchestrationResult> {
    const release = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUnique({ where: { id: bookingId } });
      if (!booking) throw new NotFoundException('Booking not found');
      if (booking.paymentStatus !== PAYMENT_STATUS.OnHoldDispute) {
        const [activeDisputes, providerDisputes] = await Promise.all([
          transaction.taskComplaint.count({
            where: {
              bookingId,
              status: { in: ['open', 'under_investigation', 'escalated'] },
            },
          }),
          transaction.stripeChargeback.count({
            where: {
              bookingId,
              status: {
                in: [
                  'warning_needs_response',
                  'warning_under_review',
                  'needs_response',
                  'under_review',
                  'lost',
                ],
              },
            },
          }),
        ]);
        if (activeDisputes === 0 && providerDisputes === 0) {
          await this.taskerFinance.unblockAfterDispute(bookingId, transaction);
          await this.settleNoShow(transaction, bookingId);
        }
        return { bookingId, shouldFinalize: false, status: booking.paymentStatus, noShow: 'none' as const };
      }
      const [activeDisputes, providerDisputes] = await Promise.all([
        transaction.taskComplaint.count({
          where: {
            bookingId,
            status: { in: ['open', 'under_investigation', 'escalated'] },
          },
        }),
        transaction.stripeChargeback.count({
          where: {
            bookingId,
            status: {
              in: [
                'warning_needs_response',
                'warning_under_review',
                'needs_response',
                'under_review',
                'lost',
              ],
            },
          },
        }),
      ]);
      if (activeDisputes > 0 || providerDisputes > 0) {
        return { bookingId, shouldFinalize: false, status: PAYMENT_STATUS.OnHoldDispute, noShow: 'none' as const };
      }
      await transaction.booking.update({
        where: { id: bookingId },
        data: { paymentStatus: PAYMENT_STATUS.Ready, paymentFailureReason: null },
      });
      await this.taskerFinance.unblockAfterDispute(bookingId, transaction);
      const noShow = await this.settleNoShow(transaction, bookingId);
      return {
        bookingId,
        shouldFinalize: booking.status === 'completed',
        status: PAYMENT_STATUS.Ready,
        noShow,
      };
    });

    if (release.noShow !== 'none') {
      // The sweep retries the card refund if Stripe is unavailable.
      if (release.noShow === 'card_refund_pending') await this.processAcceptanceRefund(bookingId);
      const settled = await this.prisma.booking.findUniqueOrThrow({
        where: { id: bookingId },
        select: { paymentStatus: true },
      });
      return { bookingId, status: settled.paymentStatus };
    }
    return release.shouldFinalize
      ? this.finalizeCompletedBooking(bookingId)
      : { bookingId, status: release.status };
  }

  /**
   * Decides the prepayment of a booking that a customer no-show dispute cancelled, once that
   * dispute is closed:
   * - upheld: whatever was not refunded is shared like a completed job. The Tasker gets their
   *   normal earning on it and Latache keeps its normal fee.
   * - dismissed or withdrawn: there was no no-show, so it is a Tasker cancellation and the
   *   customer gets everything back.
   * Safe to call again: a later refund only updates the share Latache keeps.
   */
  private async settleNoShow(
    transaction: Prisma.TransactionClient,
    bookingId: number,
  ): Promise<'none' | 'paid' | 'wallet_refunded' | 'card_refund_pending'> {
    const booking = await transaction.booking.findUniqueOrThrow({ where: { id: bookingId } });
    if (booking.status !== 'cancelled' || !booking.capturedAt || booking.capturedAmount === null) return 'none';
    if (booking.totalChargedAmount !== null) {
      await this.refreshNoShowPlatformShare(transaction, bookingId);
      return 'none';
    }
    if (
      booking.paymentStatus === PAYMENT_STATUS.Refunded ||
      booking.paymentStatus === PAYMENT_STATUS.RefundPending
    ) {
      return 'none';
    }
    const [noShow, activeDisputes, cardDisputes] = await Promise.all([
      transaction.taskComplaint.findFirst({
        where: { bookingId, category: NO_SHOW_CATEGORY },
        select: { status: true },
        orderBy: { createdAt: 'desc' },
      }),
      transaction.taskComplaint.count({
        where: { bookingId, status: { in: ['open', 'under_investigation', 'escalated'] } },
      }),
      transaction.stripeChargeback.count({
        where: {
          bookingId,
          status: { in: ['warning_needs_response', 'warning_under_review', 'needs_response', 'under_review', 'lost'] },
        },
      }),
    ]);
    if (!noShow || activeDisputes > 0 || cardDisputes > 0) return 'none';

    if (noShow.status === 'dismissed' || noShow.status === 'withdrawn') {
      return this.refundAcceptanceCaptureOnCancel(
        bookingId,
        `Customer no-show dispute ${noShow.status}`,
        transaction,
      );
    }

    const captured = roundMoney(Number(booking.capturedAmount));
    const stored = booking.paymentEstimate as unknown as PaymentEstimate | null;
    const terms =
      stored && typeof stored.serviceAmount === 'number' && stored.total > 0
        ? stored
        : await this.bookingEstimate(booking);
    const charges = noShowCharges(terms, captured);
    await transaction.booking.update({
      where: { id: bookingId },
      data: {
        serviceAmount: moneyString(charges.serviceAmount),
        platformFeeAmount: moneyString(charges.platformFeeAmount),
        serviceSurchargeAmount: moneyString(charges.serviceSurchargeAmount),
        taxAmount: moneyString(charges.taxAmount),
        taxInclusive: charges.taxInclusive,
        tipAmount: moneyString(charges.tipAmount),
        donationAmount: moneyString(charges.donationAmount),
        totalChargedAmount: moneyString(captured),
        paymentStatus: PAYMENT_STATUS.Paid,
        paidAt: new Date(),
        paymentFailureReason: null,
      },
    });
    // Also takes the Tasker's part of any dispute refund back out of the earning.
    await this.creditTaskerWallet(
      transaction, booking.taskerId, bookingId, captured,
      booking.paymentCurrency, `acceptance-capture:${bookingId}`,
    );
    await this.refreshNoShowPlatformShare(transaction, bookingId);
    await this.enqueuePaymentUpdate(bookingId, booking.status, 'no_show_settled', transaction, {
      paymentStatus: PAYMENT_STATUS.Paid,
    });
    return 'paid';
  }

  /** Keeps cancellationFeeAmount (what finance reports count as revenue) at Latache's own share of a no-show. */
  private async refreshNoShowPlatformShare(transaction: Prisma.TransactionClient, bookingId: number): Promise<void> {
    const [booking, earning, refunds] = await Promise.all([
      transaction.booking.findUniqueOrThrow({ where: { id: bookingId } }),
      transaction.taskerEarning.findUnique({ where: { bookingId } }),
      transaction.paymentTransaction.aggregate({
        where: { bookingId, kind: PAYMENT_TRANSACTION_KIND.Refund, status: 'succeeded', ...COUNTS_AGAINST_CHARGE },
        _sum: { amount: true },
      }),
    ]);
    if (!earning) return;
    const share = noShowPlatformShare({
      charged: Number(booking.totalChargedAmount ?? 0),
      refunded: Number(refunds._sum.amount ?? 0),
      taskerKeeps: Number(earning.taskerNetAmount) - Number(earning.reversedAmount),
      taxAmount: Number(booking.taxAmount),
      donationAmount: Number(booking.donationAmount),
    });
    await transaction.booking.update({
      where: { id: bookingId },
      data: { cancellationFeeAmount: moneyString(share) },
    });
  }

  private async settleWalletDisputeRefund(paymentTransactionId: string, resolutionId: string) {
    return this.prisma.$transaction(async (transaction) => {
      const payment = await transaction.paymentTransaction.findUnique({
        where: { id: paymentTransactionId },
      });
      if (!payment?.bookingId) throw new NotFoundException('Refund transaction not found');
      if (payment.status === 'succeeded') return payment;

      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${payment.bookingId} FOR UPDATE`;
      const booking = await transaction.booking.findUniqueOrThrow({
        where: { id: payment.bookingId },
      });
      await this.creditRefundToWallet(transaction, payment, Number(payment.amount));

      const updatedPayment = await transaction.paymentTransaction.update({
        where: { id: payment.id },
        data: {
          status: 'succeeded',
          providerReference: `wallet-refund:${resolutionId}`,
          failureReason: null,
        },
      });
      await this.applyTaskerRefundClawback(transaction, booking, updatedPayment);
      await this.updateBookingRefundStatus(transaction, booking.id);
      await this.referrals.handleBookingRefund(transaction, booking.id);
      await this.finalizeRefundResolution(
        transaction,
        resolutionId,
        updatedPayment,
        updatedPayment.providerReference,
        'succeeded',
      );
      await this.settleNoShow(transaction, booking.id);
      return updatedPayment;
    });
  }

  private syncStripeRefundState(refund: Stripe.Refund, paymentTransactionId: string) {
    return this.prisma.$transaction((transaction) =>
      this.applyRefundOutcome(transaction, paymentTransactionId, this.refundOutcome(refund)),
    );
  }

  private refundOutcome(refund: Stripe.Refund) {
    return {
      index: Number(refund.metadata?.latacheRefundPart ?? 0),
      refundId: refund.id,
      providerStatus: String(refund.status),
    };
  }

  /** Returns the booking the refund belongs to, so the caller can settle it after commit. */
  private async handleRefundEvent(
    transaction: Prisma.TransactionClient,
    refund: Stripe.Refund,
  ): Promise<number | null> {
    let payment = await transaction.paymentTransaction.findFirst({
      where: {
        kind: PAYMENT_TRANSACTION_KIND.Refund,
        provider: 'stripe',
        providerReference: refund.id,
      },
    });
    if (!payment) {
      const paymentTransactionId = refund.metadata?.latachePaymentTransactionId;
      if (paymentTransactionId) {
        payment = await transaction.paymentTransaction.findUnique({
          where: { id: paymentTransactionId },
        });
      }
    }
    if (!payment) return null;
    await this.applyRefundOutcome(transaction, payment.id, this.refundOutcome(refund));
    return payment.bookingId;
  }

  /**
   * Records the provider's answer for one refund (or one slice of a split refund) and,
   * once every slice has an answer, applies the result to the dispute, the booking and
   * the Tasker's earning. Safe to run again for the same answer (API call and webhook).
   */
  private async applyRefundOutcome(
    transaction: Prisma.TransactionClient,
    paymentTransactionId: string,
    outcome: { index: number; refundId: string | null; providerStatus: string; reason?: string },
  ) {
    const found = await transaction.paymentTransaction.findUnique({
      where: { id: paymentTransactionId },
    });
    if (!found) throw new NotFoundException('Refund transaction not found');
    if (found.bookingId) {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${found.bookingId} FOR UPDATE`;
    }
    const payment = await transaction.paymentTransaction.findUniqueOrThrow({
      where: { id: paymentTransactionId },
    });

    const parts = refundParts(payment.metadata);
    const split = parts.length > 1;
    const mapped = this.mapRefundStatus(outcome.providerStatus);
    const previous = split ? parts[outcome.index]?.status : payment.status;
    // Webhooks can arrive late or out of order: a finished refund never goes back to processing.
    if (previous === 'succeeded' && mapped === 'processing') return payment;

    let status = mapped;
    let amount = Number(payment.amount);
    let reference = outcome.refundId ?? payment.providerReference;
    let failureReason =
      mapped === 'failed' ? (outcome.reason ?? `Stripe refund status: ${outcome.providerStatus}`) : null;
    let shortfall = 0;
    if (split) {
      const part = parts[outcome.index];
      if (part) {
        part.status = mapped;
        part.refundId = outcome.refundId ?? part.refundId;
      }
      const card = parts.filter((item) => item.provider === 'stripe');
      const refundedParts = card.filter((item) => item.status === 'succeeded');
      status = card.some((item) => item.status === 'pending' || item.status === 'processing')
        ? 'processing'
        : refundedParts.length > 0
          ? 'succeeded'
          : 'failed';
      if (status === 'succeeded') {
        for (const item of parts) {
          if (item.provider !== 'internal_wallet') continue;
          await this.creditRefundToWallet(transaction, payment, item.amount);
          item.status = 'succeeded';
        }
        const requested = roundMoney(parts.reduce((sum, item) => sum + item.amount, 0));
        amount = roundMoney(parts.reduce((sum, item) => sum + (item.status === 'succeeded' ? item.amount : 0), 0));
        shortfall = roundMoney(requested - amount);
        if (shortfall <= 0) failureReason = null;
      } else if (status === 'processing') {
        failureReason = null;
      }
      reference = card.find((item) => item.refundId)?.refundId ?? null;
    }

    const updatedPayment = await transaction.paymentTransaction.update({
      where: { id: payment.id },
      data: {
        providerReference: reference,
        status,
        failureReason: failureReason?.slice(0, 1000) ?? null,
        ...(split
          ? {
              amount: moneyString(amount),
              metadata: {
                ...((payment.metadata as Prisma.JsonObject | null) ?? {}),
                refundParts: parts as unknown as Prisma.InputJsonValue,
              },
            }
          : {}),
      },
    });
    const resolution = await transaction.disputeResolution.findFirst({
      where: { refundTransactionId: payment.id },
    });
    // Already applied by the other of the two callers (API call or webhook).
    if (!resolution || (resolution.status === 'applied' && status !== 'failed')) return updatedPayment;

    await transaction.disputeResolution.update({
      where: { id: resolution.id },
      data: {
        providerRefundId: reference,
        providerRefundStatus: outcome.providerStatus,
        status: status === 'failed' ? 'failed' : 'processing',
        failureReason: status === 'failed' ? (failureReason?.slice(0, 1000) ?? null) : null,
      },
    });

    if (status === 'succeeded' && updatedPayment.bookingId) {
      const booking = await transaction.booking.findUniqueOrThrow({
        where: { id: updatedPayment.bookingId },
      });
      await this.applyTaskerRefundClawback(transaction, booking, updatedPayment);
      await this.updateBookingRefundStatus(transaction, booking.id);
      await this.referrals.handleBookingRefund(transaction, booking.id);
      await this.finalizeRefundResolution(transaction, resolution.id, updatedPayment, reference, 'succeeded');
      await this.settleNoShow(transaction, booking.id);
      if (shortfall > 0) {
        await this.notifications.create(
          resolution.actorId,
          {
            category: 'system',
            type: 'dispute_refund_failed',
            title: 'Dispute refund incomplete',
            body: `${payment.currency} ${amount.toFixed(2)} was refunded, but ${payment.currency} ${shortfall.toFixed(2)} could not be. ${failureReason ?? ''}`.trim().slice(0, 500),
            entityType: 'dispute',
            entityId: resolution.complaintId,
          },
          transaction,
        );
      }
    } else if (status === 'failed') {
      await this.failRefundResolutionInTransaction(
        transaction,
        resolution.id,
        failureReason ?? `Stripe refund status: ${outcome.providerStatus}`,
      );
    }
    return updatedPayment;
  }

  /** Credits a refund to the customer's Latache wallet, once per refund transaction. */
  private async creditRefundToWallet(
    transaction: Prisma.TransactionClient,
    payment: { customerId: number; bookingId: number | null; idempotencyKey: string; currency: string },
    amount: number,
  ): Promise<void> {
    if (!payment.bookingId) return;
    await this.ensureCustomerWallet(payment.customerId, transaction);
    await transaction.$queryRaw`
      SELECT "customerId" FROM "CustomerWallets"
      WHERE "customerId" = ${payment.customerId}
      FOR UPDATE
    `;
    const idempotencyKey = `${payment.idempotencyKey}:customer`;
    if (await transaction.customerWalletLedgerEntry.findUnique({ where: { idempotencyKey } })) return;
    await transaction.customerWallet.update({
      where: { customerId: payment.customerId },
      data: { availableBalance: { increment: moneyString(amount) } },
    });
    await transaction.customerWalletLedgerEntry.create({
      data: {
        customerId: payment.customerId,
        bookingId: payment.bookingId,
        kind: CUSTOMER_WALLET_ENTRY_KIND.Refund,
        status: 'settled',
        amount: moneyString(amount),
        balanceDelta: moneyString(amount),
        currency: payment.currency,
        description: `Dispute refund for booking ${bookingRef(payment.bookingId)}`,
        providerReference: `wallet-refund:${payment.idempotencyKey.slice(DISPUTE_REFUND_PREFIX.length)}`,
        idempotencyKey,
      },
    });
  }

  private async applyTaskerRefundClawback(
    transaction: Prisma.TransactionClient,
    booking: {
      id: number;
      taskerId: number;
      serviceAmount: Prisma.Decimal | null;
      tipAmount: Prisma.Decimal;
      totalChargedAmount: Prisma.Decimal | null;
      paymentCurrency: string;
    },
    refundPayment: { id: string; amount: Prisma.Decimal },
  ): Promise<void> {
    if (await this.taskerFinance.applyRefundAdjustment(transaction, booking, refundPayment)) {
      return;
    }
    // Refunded before the job was settled: the Tasker has no earning to take back yet.
    // creditTaskerWallet() applies this refund when the earning is created.
    if (booking.totalChargedAmount === null) return;
    const earningTotal = roundMoney(Number(booking.serviceAmount ?? 0) + Number(booking.tipAmount));
    if (earningTotal <= 0) return;

    const existing = await transaction.taskerWalletLedgerEntry.findUnique({
      where: { idempotencyKey: `booking:${booking.id}:refund-clawback:${refundPayment.id}` },
    });
    if (existing) return;

    const priorClawbacks = await transaction.taskerWalletLedgerEntry.aggregate({
      where: {
        bookingId: booking.id,
        kind: WALLET_ENTRY_KIND.Refund,
        status: 'settled',
      },
      _sum: { amount: true },
    });
    const remainingTaskerEarning = Math.max(
      0,
      roundMoney(earningTotal - Number(priorClawbacks._sum.amount ?? 0)),
    );
    const totalCharged = roundMoney(Number(booking.totalChargedAmount ?? 0));
    const settledRefunds = await transaction.paymentTransaction.aggregate({
      where: {
        bookingId: booking.id,
        kind: PAYMENT_TRANSACTION_KIND.Refund,
        status: 'succeeded',
        ...COUNTS_AGAINST_CHARGE,
      },
      _sum: { amount: true },
    });
    const cumulativeRefunded = roundMoney(Number(settledRefunds._sum.amount ?? 0));
    const isFullyRefunded = totalCharged > 0 && cumulativeRefunded >= totalCharged - 0.005;
    const proportionalClawback =
      totalCharged > 0
        ? roundMoney((Number(refundPayment.amount) / totalCharged) * earningTotal)
        : roundMoney(Number(refundPayment.amount));
    const clawback = Math.min(
      isFullyRefunded ? remainingTaskerEarning : proportionalClawback,
      remainingTaskerEarning,
    );
    if (clawback <= 0) return;

    await transaction.taskerWallet.upsert({
      where: { taskerId: booking.taskerId },
      create: { taskerId: booking.taskerId, currency: booking.paymentCurrency },
      update: {},
    });
    await transaction.$queryRaw`
      SELECT "taskerId" FROM "TaskerWallets"
      WHERE "taskerId" = ${booking.taskerId}
      FOR UPDATE
    `;
    await transaction.taskerWallet.update({
      where: { taskerId: booking.taskerId },
      data: { availableBalance: { decrement: moneyString(clawback) } },
    });
    await transaction.taskerWalletLedgerEntry.create({
      data: {
        taskerId: booking.taskerId,
        bookingId: booking.id,
        kind: WALLET_ENTRY_KIND.Refund,
        status: 'settled',
        amount: moneyString(clawback),
        availableDelta: moneyString(-clawback),
        pendingDelta: '0.00',
        currency: booking.paymentCurrency,
        description: `Proportional refund adjustment for booking ${bookingRef(booking.id)}`,
        externalReference: refundPayment.id,
        idempotencyKey: `booking:${booking.id}:refund-clawback:${refundPayment.id}`,
      },
    });
    await this.notifications.create(
      booking.taskerId,
      {
        category: 'wallet',
        type: 'booking_refund_adjustment',
        title: 'Booking refund adjustment',
        body: `${booking.paymentCurrency} ${clawback.toFixed(2)} was adjusted from your earnings because a booking refund settled.`,
        entityType: 'booking',
        entityId: String(booking.id),
      },
      transaction,
    );
  }

  private async updateBookingRefundStatus(
    transaction: Prisma.TransactionClient,
    bookingId: number,
  ): Promise<void> {
    const booking = await transaction.booking.findUniqueOrThrow({ where: { id: bookingId } });
    const refunds = await transaction.paymentTransaction.aggregate({
      where: {
        bookingId,
        kind: PAYMENT_TRANSACTION_KIND.Refund,
        status: 'succeeded',
        ...COUNTS_AGAINST_CHARGE,
      },
      _sum: { amount: true },
    });
    const totalRefunded = roundMoney(Number(refunds._sum.amount ?? 0));
    const totalCharged = chargedAmount(booking);
    await transaction.booking.update({
      where: { id: bookingId },
      data: {
        paymentStatus:
          totalCharged > 0 && totalRefunded >= totalCharged - 0.005
            ? PAYMENT_STATUS.Refunded
            : PAYMENT_STATUS.PartiallyRefunded,
      },
    });
  }

  private async finalizeRefundResolution(
    transaction: Prisma.TransactionClient,
    resolutionId: string,
    payment: { id: string; amount: Prisma.Decimal; currency: string },
    providerRefundId: string | null,
    providerRefundStatus: string,
  ): Promise<void> {
    const resolution = await transaction.disputeResolution.findUnique({
      where: { id: resolutionId },
      include: {
        complaint: { include: { booking: true } },
      },
    });
    if (!resolution || resolution.status === 'applied') return;
    const now = new Date();
    await transaction.disputeResolution.update({
      where: { id: resolution.id },
      data: {
        status: 'applied',
        refundTransactionId: payment.id,
        providerRefundId,
        providerRefundStatus,
        failureReason: null,
        appliedAt: now,
      },
    });
    await transaction.taskComplaint.update({
      where: { id: resolution.complaintId },
      data: {
        status: 'resolved',
        activeBookingKey: null,
        resolvedAt: now,
        resolvedById: resolution.actorId,
        resolutionType: resolution.actionType,
        resolutionSummary: resolution.summary,
        resolutionAmount: payment.amount,
        resolutionCurrency: payment.currency,
        awaitingResponseFrom: null,
        responseDueAt: null,
      },
    });
    await transaction.disputeEvidenceRequest.updateMany({
      where: {
        complaintId: resolution.complaintId,
        status: { in: ['pending', 'overdue'] },
      },
      data: { status: 'cancelled' },
    });
    await this.taskerFinance.unblockAfterDispute(resolution.complaint.bookingId, transaction);
    await transaction.adminAuditLog.create({
      data: {
        actorId: resolution.actorId,
        targetUserId: null,
        action: 'dispute_refund_resolved',
        entityType: 'dispute',
        entityId: resolution.complaintId,
        reason: resolution.summary,
        metadata: {
          bookingId: resolution.complaint.bookingId,
          actionType: resolution.actionType,
          refundAmount: Number(payment.amount),
          currency: payment.currency,
          providerRefundId,
          providerRefundStatus,
        },
      },
    });
    await this.applyDisputeWarningStrikes(transaction, resolution, resolution.complaint.booking);
    await this.disputes.notifyParticipants(
      transaction,
      resolution.complaintId,
      resolution.complaint.booking,
      {
        eventType: 'booking_dispute_resolved',
        title: 'Booking dispute resolved',
        body: resolution.summary.slice(0, 500),
        eventKey: resolution.id,
        metadata: { resolutionId: resolution.id, actionType: resolution.actionType },
      },
    );
  }

  private async applyDisputeWarningStrikes(
    transaction: Prisma.TransactionClient,
    resolution: {
      id: string;
      actorId: number;
      actionType: string;
      warningTarget: string | null;
      complaintId: string;
      summary: string;
    },
    booking: { customerId: number; taskerId: number },
  ): Promise<void> {
    if (!resolution.actionType.includes('warning') || !resolution.warningTarget) return;
    const targets: Array<{
      id: number;
      role: UserRole.Customer | UserRole.Tasker;
    }> =
      resolution.warningTarget === 'both'
        ? [{ id: booking.customerId, role: UserRole.Customer }, { id: booking.taskerId, role: UserRole.Tasker }]
        : resolution.warningTarget === 'customer'
          ? [{ id: booking.customerId, role: UserRole.Customer }]
          : [{ id: booking.taskerId, role: UserRole.Tasker }];
    for (const target of targets) {
      await this.disputes.applyWarningStrike({
        transaction,
        actorId: resolution.actorId,
        complaintId: resolution.complaintId,
        resolutionId: resolution.id,
        targetUserId: target.id,
        targetRole: target.role,
        reason: resolution.summary,
      });
    }
  }

  private async failDisputeRefund(
    paymentTransactionId: string,
    resolutionId: string,
    reason: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      await transaction.paymentTransaction.updateMany({
        where: { id: paymentTransactionId, status: { not: 'succeeded' } },
        data: { status: 'failed', failureReason: reason.slice(0, 1000) },
      });
      await this.failRefundResolutionInTransaction(transaction, resolutionId, reason);
    });
  }

  private async failRefundResolutionInTransaction(
    transaction: Prisma.TransactionClient,
    resolutionId: string,
    reason: string,
  ): Promise<void> {
    const resolution = await transaction.disputeResolution.findUnique({
      where: { id: resolutionId },
      include: { complaint: true },
    });
    if (!resolution || resolution.status === 'applied') return;
    await transaction.disputeResolution.update({
      where: { id: resolution.id },
      data: { status: 'failed', failureReason: reason.slice(0, 1000) },
    });
    if (resolution.complaint.status === 'resolved') {
      await transaction.taskComplaint.update({
        where: { id: resolution.complaintId },
        data: {
          status: 'under_investigation',
          resolvedAt: null,
          resolvedById: null,
          resolutionType: null,
          resolutionSummary: null,
          resolutionAmount: null,
          resolutionCurrency: null,
        },
      });
    }
    await this.notifications.create(
      resolution.actorId,
      {
        category: 'system',
        type: 'dispute_refund_failed',
        title: 'Dispute refund failed',
        body: reason.slice(0, 500),
        entityType: 'dispute',
        entityId: resolution.complaintId,
      },
      transaction,
    );
  }

  private mapRefundStatus(status: string): 'succeeded' | 'processing' | 'failed' {
    if (status === 'succeeded') return 'succeeded';
    if (status === 'failed' || status === 'canceled') return 'failed';
    return 'processing';
  }

  private refundResult(
    payment: {
      id: string;
      provider: string;
      providerReference: string | null;
      status: string;
      amount: Prisma.Decimal;
      currency: string;
      bookingId: number | null;
    },
    resolutionId: string,
  ): BookingRefundResult {
    if (!payment.bookingId)
      throw new ConflictException('Refund transaction is not linked to a booking');
    return {
      bookingId: payment.bookingId,
      resolutionId,
      transactionId: payment.id,
      provider: payment.provider,
      providerReference: payment.providerReference,
      status: payment.status,
      amount: { amount: Number(payment.amount), currency: payment.currency },
    };
  }

  async handleStripeEvent(event: Stripe.Event): Promise<{ received: true; duplicate: boolean }> {
    let refundedBookingId: number | null = null;
    try {
      const result = await this.prisma.$transaction(async (transaction) => {
        await transaction.stripeWebhookEvent.create({
          data: { id: event.id, type: event.type },
        });

        if (
          event.type === 'payment_intent.succeeded' ||
          event.type === 'payment_intent.payment_failed'
        ) {
          const intent = event.data.object as Stripe.PaymentIntent;
          const kind = intent.metadata.kind;
          if (kind === PAYMENT_TRANSACTION_KIND.WalletTopup) {
            await this.handleTopupIntent(transaction, intent, event.type);
          } else if (kind === PAYMENT_TRANSACTION_KIND.BookingCharge) {
            await this.handleBookingIntent(transaction, intent, event.type);
          } else if (kind === ACCEPTANCE_CAPTURE_INTENT_KIND) {
            await this.handleAcceptanceIntent(transaction, intent, event.type);
          } else if (kind === SETTLEMENT_INTENT_KIND) {
            await this.platformSettlements.handleIntent(transaction, intent, event.type);
          }
        } else if (
          event.type === 'refund.created' ||
          event.type === 'refund.updated' ||
          event.type === 'refund.failed'
        ) {
          refundedBookingId = await this.handleRefundEvent(transaction, event.data.object as Stripe.Refund);
        } else if (
          event.type === 'charge.dispute.created' ||
          event.type === 'charge.dispute.updated' ||
          event.type === 'charge.dispute.closed'
        ) {
          await this.handleStripeChargebackEvent(
            transaction,
            event.type,
            event.data.object as Stripe.Dispute,
          );
        }

        return { received: true as const, duplicate: false };
      });
      if (refundedBookingId !== null) await this.settleAfterDisputeRefund(refundedBookingId);
      return result;
    } catch (error) {
      if (hasPrismaErrorCode(error, 'P2002')) {
        return { received: true, duplicate: true };
      }
      throw error;
    }
  }

  private async handleStripeChargebackEvent(
    transaction: Prisma.TransactionClient,
    eventType: string,
    stripeDispute: Stripe.Dispute,
  ): Promise<void> {
    const dispute = stripeDispute as StripeDisputeWithPaymentIntent;
    const objectId = (value: string | { id: string } | null | undefined): string | null =>
      typeof value === 'string' ? value : value?.id ?? null;
    const paymentIntentId = objectId(dispute.payment_intent);
    const chargeId = objectId(dispute.charge);
    let booking = paymentIntentId
      ? await transaction.booking.findFirst({ where: { stripePaymentIntentId: paymentIntentId } })
      : null;
    // Acceptance prepayments are only recorded in PaymentTransactions, not on the booking.
    const references = [paymentIntentId, chargeId].filter((value): value is string => value !== null);
    if (!booking && references.length > 0) {
      const chargeTransaction = await transaction.paymentTransaction.findFirst({
        where: { provider: 'stripe', providerReference: { in: references }, bookingId: { not: null } },
        select: { bookingId: true },
      });
      if (chargeTransaction?.bookingId) {
        booking = await transaction.booking.findUnique({ where: { id: chargeTransaction.bookingId } });
      }
    }
    if (booking) {
      await transaction.$queryRaw`SELECT "id" FROM "Bookings" WHERE "id" = ${booking.id} FOR UPDATE`;
      booking = await transaction.booking.findUniqueOrThrow({ where: { id: booking.id } });
    }

    const status = String(dispute.status);
    const closed = ['won', 'lost', 'warning_closed'].includes(status);
    const evidenceDueBy = dispute.evidence_details?.due_by
      ? new Date(dispute.evidence_details.due_by * 1000)
      : null;
    const balanceTransactionId = dispute.balance_transactions?.length
      ? objectId(dispute.balance_transactions[0])
      : null;
    const chargeback = await transaction.stripeChargeback.upsert({
      where: { id: dispute.id },
      create: {
        id: dispute.id,
        bookingId: booking?.id ?? null,
        chargeId,
        paymentIntentId,
        status,
        reason: dispute.reason ? String(dispute.reason).slice(0, 120) : null,
        amount: moneyString(roundMoney(dispute.amount / 100)),
        currency: String(dispute.currency).toUpperCase(),
        evidenceDueBy,
        isChargeRefundable: dispute.is_charge_refundable ?? null,
        balanceTransactionId,
        latestStripeEventType: eventType,
        openedAt: new Date(dispute.created * 1000),
        closedAt: closed ? new Date() : null,
      },
      update: {
        bookingId: booking?.id ?? undefined,
        chargeId,
        paymentIntentId,
        status,
        reason: dispute.reason ? String(dispute.reason).slice(0, 120) : null,
        amount: moneyString(roundMoney(dispute.amount / 100)),
        currency: String(dispute.currency).toUpperCase(),
        evidenceDueBy,
        isChargeRefundable: dispute.is_charge_refundable ?? null,
        balanceTransactionId,
        latestStripeEventType: eventType,
        closedAt: closed ? new Date() : null,
      },
    });
    if (!booking) return;

    const active = ['warning_needs_response', 'warning_under_review', 'needs_response', 'under_review'].includes(
      status,
    );
    if (active || status === 'lost') {
      await this.taskerFinance.blockForDispute(
        booking.id,
        status === 'lost'
          ? `Stripe chargeback ${dispute.id} was lost and requires financial review`
          : `Stripe chargeback ${dispute.id} is active`,
        transaction,
      );
    }
    await this.referrals.handleBookingChargeback(transaction, booking.id, status);

    if (status === 'lost') {
      await transaction.paymentTransaction.upsert({
        where: { idempotencyKey: `stripe-chargeback:${dispute.id}` },
        create: {
          customerId: booking.customerId,
          bookingId: booking.id,
          kind: PAYMENT_TRANSACTION_KIND.Chargeback,
          provider: 'stripe',
          providerReference: dispute.id,
          status: 'succeeded',
          amount: chargeback.amount,
          currency: chargeback.currency,
          idempotencyKey: `stripe-chargeback:${dispute.id}`,
          metadata: {
            stripeStatus: status,
            stripeReason: chargeback.reason,
            chargeId,
            paymentIntentId,
            requiresManualFinancialReview: true,
          },
        },
        update: {
          status: 'succeeded',
          metadata: {
            stripeStatus: status,
            stripeReason: chargeback.reason,
            chargeId,
            paymentIntentId,
            requiresManualFinancialReview: true,
          },
        },
      });
    } else if (status === 'won' || status === 'warning_closed') {
      await this.taskerFinance.unblockAfterDispute(booking.id, transaction);
      // A no-show decided while the card dispute was open could not be settled until now.
      await this.settleNoShow(transaction, booking.id);
    }

    const eventNotificationType = eventType === 'charge.dispute.created'
      ? 'stripe_chargeback_opened'
      : closed
        ? 'stripe_chargeback_closed'
        : 'stripe_chargeback_updated';
    const title = status === 'lost'
      ? 'Card dispute lost — financial review required'
      : closed
        ? 'Card dispute closed'
        : 'Card dispute update';
    const body = status === 'lost'
      ? 'Stripe closed a cardholder dispute against this booking as lost. Tasker financial release remains blocked pending internal financial review.'
      : `Stripe card dispute status is now ${status.replaceAll('_', ' ')}.`;
    for (const userId of [booking.customerId, booking.taskerId]) {
      await this.notifications.create(
        userId,
        {
          category: 'payments',
          type: eventNotificationType,
          title,
          body,
          entityType: 'stripe_chargeback',
          entityId: dispute.id,
          metadata: { bookingId: booking.id, status, evidenceDueBy: evidenceDueBy?.toISOString() ?? null },
        },
        transaction,
      );
    }
    const admins = await transaction.user.findMany({
      where: {
        role: { in: ['admin', 'super_admin'] },
        accountStatus: 'active',
        deletedAt: null,
      },
      select: {
        id: true,
        role: true,
        permissions: true,
        inheritsRolePermissions: true,
        rbacRole: { select: { permissions: true, isActive: true, deletedAt: true } },
      },
      take: 100,
    });
    for (const admin of admins) {
      const inheritedFinance =
        admin.inheritsRolePermissions &&
        admin.rbacRole?.isActive === true &&
        admin.rbacRole.deletedAt === null &&
        admin.rbacRole.permissions.includes('finance.manage');
      if (admin.role !== 'super_admin' && !admin.permissions.includes('finance.manage') && !inheritedFinance) continue;
      await this.notifications.create(
        admin.id,
        {
          category: 'payments',
          type: eventNotificationType,
          title,
          body,
          entityType: 'stripe_chargeback',
          entityId: dispute.id,
          metadata: { bookingId: booking.id, status, amount: Number(chargeback.amount), currency: chargeback.currency },
        },
        transaction,
      );
    }
  }

  private async handleTopupIntent(
    transaction: Prisma.TransactionClient,
    intent: Stripe.PaymentIntent,
    eventType: string,
  ): Promise<void> {
    const customerId = Number(intent.metadata.latacheCustomerId);
    if (!Number.isInteger(customerId) || customerId <= 0) {
      throw new BadRequestException('Stripe wallet top-up metadata is invalid');
    }
    const row = await transaction.paymentTransaction.findFirst({
      where: {
        customerId,
        providerReference: intent.id,
        kind: PAYMENT_TRANSACTION_KIND.WalletTopup,
      },
    });
    if (!row) {
      throw new NotFoundException('Wallet top-up transaction not found');
    }

    if (eventType === 'payment_intent.payment_failed') {
      await transaction.paymentTransaction.update({
        where: { id: row.id },
        data: {
          status: 'failed',
          failureReason: intent.last_payment_error?.message ?? 'Stripe payment failed',
        },
      });
      await this.notifications.create(
        customerId,
        {
          category: 'payments',
          type: 'wallet_topup_failed',
          title: 'Wallet top-up failed',
          body: 'Stripe could not complete the wallet top-up.',
          entityType: 'payment_transaction',
          entityId: row.id,
        },
        transaction,
      );
      return;
    }

    await this.ensureCustomerWallet(customerId, transaction);
    await transaction.$queryRaw`
      SELECT "customerId" FROM "CustomerWallets"
      WHERE "customerId" = ${customerId}
      FOR UPDATE
    `;
    const ledgerKey = `stripe:wallet-topup:${intent.id}`;
    const existingLedger = await transaction.customerWalletLedgerEntry.findUnique({
      where: { idempotencyKey: ledgerKey },
    });
    if (!existingLedger) {
      await transaction.customerWallet.update({
        where: { customerId },
        data: { availableBalance: { increment: row.amount } },
      });
      await transaction.customerWalletLedgerEntry.create({
        data: {
          customerId,
          kind: CUSTOMER_WALLET_ENTRY_KIND.Topup,
          status: 'settled',
          amount: row.amount,
          balanceDelta: row.amount,
          currency: row.currency,
          description: 'Stripe wallet top-up',
          providerReference: intent.id,
          idempotencyKey: ledgerKey,
        },
      });
    }
    await transaction.paymentTransaction.update({
      where: { id: row.id },
      data: { status: 'succeeded', failureReason: null },
    });
    await this.notifications.create(
      customerId,
      {
        category: 'wallet',
        type: 'wallet_topup_succeeded',
        title: 'Wallet balance updated',
        body: `${row.currency} ${Number(row.amount).toFixed(2)} was added to your Latache wallet.`,
        entityType: 'payment_transaction',
        entityId: row.id,
      },
      transaction,
    );
  }

  private async handleBookingIntent(
    transaction: Prisma.TransactionClient,
    intent: Stripe.PaymentIntent,
    eventType: string,
  ): Promise<void> {
    const bookingId = Number(intent.metadata.latacheBookingId);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      throw new BadRequestException('Stripe booking metadata is invalid');
    }
    await transaction.$queryRaw`
      SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE
    `;
    const booking = await transaction.booking.findUnique({ where: { id: bookingId } });
    const paymentRow = await transaction.paymentTransaction.findFirst({
      where: { bookingId, providerReference: intent.id },
    });
    // The charge record proves the intent belongs to this booking even if the booking lost
    // its own reference (older retries cleared it before charging the same intent again).
    if (!booking || (booking.stripePaymentIntentId !== intent.id && !paymentRow)) {
      throw new NotFoundException('Booking payment record not found');
    }
    const existingEarning = await transaction.taskerEarning.findUnique({
      where: { bookingId },
      select: { id: true },
    });

    if (eventType === 'payment_intent.payment_failed') {
      await transaction.booking.update({
        where: { id: bookingId },
        data: {
          paymentStatus: PAYMENT_STATUS.Failed,
          paymentFailureReason: intent.last_payment_error?.message ?? 'Stripe payment failed',
        },
      });
      if (paymentRow) {
        await transaction.paymentTransaction.update({
          where: { id: paymentRow.id },
          data: {
            status: 'failed',
            failureReason: intent.last_payment_error?.message ?? 'Stripe payment failed',
          },
        });
      }
      await this.notifications.create(
        booking.customerId,
        {
          category: 'payments',
          type: 'booking_payment_failed',
          title: 'Payment needs attention',
          body: 'The final task payment could not be completed. Update the payment method and retry.',
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.enqueuePaymentUpdate(bookingId, booking.status, 'stripe_payment_failed', transaction, {
        paymentStatus: PAYMENT_STATUS.Failed,
      });
      return;
    }

    const amountReceived = roundMoney(intent.amount_received / 100);
    const totalChargedAmount = booking.capturedAt && booking.capturedAmount !== null
      ? roundMoney(Number(booking.capturedAmount) + amountReceived)
      : amountReceived;
    await transaction.booking.update({
      where: { id: bookingId },
      data: {
        paymentStatus: PAYMENT_STATUS.Paid,
        stripePaymentIntentId: intent.id,
        totalChargedAmount: moneyString(totalChargedAmount),
        paidAt: new Date(),
        paymentFailureReason: null,
      },
    });
    if (paymentRow) {
      await transaction.paymentTransaction.update({
        where: { id: paymentRow.id },
        data: { status: 'succeeded', failureReason: null },
      });
    }

    await this.creditTaskerWallet(
      transaction,
      booking.taskerId,
      booking.id,
      Number(booking.serviceAmount ?? 0) + Number(booking.tipAmount),
      booking.paymentCurrency,
      intent.id,
    );
    await this.referrals.qualifyPaidBooking(transaction, booking.id);
    if (!existingEarning) {
      await this.notifications.create(
        booking.customerId,
        {
          category: 'payments',
          type: 'booking_payment_succeeded',
          title: 'Task payment completed',
          body: `${booking.paymentCurrency} ${amountReceived.toFixed(2)} was charged for your completed task.`,
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
    }
    await this.enqueuePaymentUpdate(bookingId, booking.status, 'stripe_payment_succeeded', transaction, {
      paymentStatus: PAYMENT_STATUS.Paid,
    });
  }

  private async createStripeBookingCharge(
    bookingId: number,
    totalAmount: number,
    taskerEarning: number,
  ): Promise<PaymentOrchestrationResult> {
    const booking = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: { customer: true },
    });
    if (!booking.stripePaymentMethodId) {
      await this.prisma.booking.update({
        where: { id: bookingId },
        data: { paymentStatus: PAYMENT_STATUS.PaymentMethodRequired },
      });
      await this.enqueuePaymentUpdate(bookingId, booking.status, 'payment_method_required', undefined, {
        paymentStatus: PAYMENT_STATUS.PaymentMethodRequired,
      });
      return { bookingId, status: PAYMENT_STATUS.PaymentMethodRequired };
    }
    await this.assertPaymentMethodOwnedByCustomer(
      booking.customerId,
      booking.stripePaymentMethodId,
    );
    const stripeCustomerId = await this.ensureStripeCustomer(booking.customerId);
    const idempotencyKey = `booking-charge:${bookingId}:v1`;

    const existingTransaction = await this.prisma.paymentTransaction.findUnique({
      where: { idempotencyKey },
    });
    if (existingTransaction?.providerReference) {
      const intent = await this.stripeProvider
        .client()
        .paymentIntents.retrieve(existingTransaction.providerReference);
      if (intent.status === 'succeeded') {
        await this.prisma.$transaction((transaction) =>
          this.handleBookingIntent(transaction, intent, 'payment_intent.succeeded'),
        );
        return { bookingId, status: PAYMENT_STATUS.Paid, paymentIntentId: intent.id };
      }
      if (['processing', 'requires_action', 'requires_capture', 'requires_confirmation'].includes(intent.status)) {
        // A prior attempt is still in flight on this same PaymentIntent - poll it, never fork a second charge attempt.
        return {
          bookingId,
          status: this.mapStripeIntentStatus(intent.status),
          paymentIntentId: intent.id,
          clientSecret: intent.status === 'requires_action' ? intent.client_secret : undefined,
        };
      }
      // The prior attempt reached a dead end (e.g. a declined card). Re-confirming the SAME
      // PaymentIntent - rather than creating a new one - is Stripe's documented retry pattern and
      // is what actually lets retryBookingPayment()'s new payment method (or a resolved decline
      // reason on the same card) get charged; Stripe's PaymentIntent confirmation is itself a
      // single-attempt-at-a-time state machine, so a concurrent duplicate confirm call cannot
      // produce a second charge even though the idempotency key below is attempt-scoped, not fixed.
      if (intent.status === 'requires_payment_method') {
        return this.confirmExistingBookingIntent(bookingId, intent.id);
      }
      // 'canceled' (nothing in this codebase cancels a booking PaymentIntent today) or any other
      // status Stripe adds later: report it rather than risk Stripe replaying a stale cached
      // response for a brand-new PaymentIntent.create() under the same fixed idempotency key.
      return {
        bookingId,
        status: this.mapStripeIntentStatus(intent.status),
        paymentIntentId: intent.id,
      };
    }

    try {
      const intent = await this.stripeProvider.client().paymentIntents.create(
        {
          amount: toMinorUnits(totalAmount),
          currency: booking.paymentCurrency.toLowerCase(),
          customer: stripeCustomerId,
          payment_method: booking.stripePaymentMethodId,
          confirm: true,
          off_session: true,
          description: `Latache booking ${bookingRef(bookingId)}`,
          metadata: {
            kind: PAYMENT_TRANSACTION_KIND.BookingCharge,
            latacheBookingId: String(bookingId),
            latacheCustomerId: String(booking.customerId),
            latacheTaskerId: String(booking.taskerId),
            taskerEarning: moneyString(taskerEarning),
          },
        },
        { idempotencyKey },
      );

      await this.prisma.$transaction(async (transaction) => {
        await transaction.booking.update({
          where: { id: bookingId },
          data: {
            stripePaymentIntentId: intent.id,
            paymentStatus: this.mapStripeIntentStatus(intent.status),
            totalChargedAmount: intent.status === 'succeeded' ? moneyString(totalAmount) : null,
          },
        });
        await transaction.paymentTransaction.upsert({
          where: { idempotencyKey },
          create: {
            customerId: booking.customerId,
            bookingId,
            kind: PAYMENT_TRANSACTION_KIND.BookingCharge,
            provider: 'stripe',
            providerReference: intent.id,
            status: intent.status,
            amount: moneyString(totalAmount),
            currency: booking.paymentCurrency,
            idempotencyKey,
            metadata: {
              taskerEarning: moneyString(taskerEarning),
            },
          },
          update: {
            providerReference: intent.id,
            status: intent.status,
            amount: moneyString(totalAmount),
          },
        });
        if (intent.status === 'succeeded') {
          await this.handleBookingIntent(transaction, intent, 'payment_intent.succeeded');
        } else {
          await this.enqueuePaymentUpdate(bookingId, booking.status, 'stripe_charge_created', transaction, {
            paymentStatus: this.mapStripeIntentStatus(intent.status),
          });
        }
      });

      return {
        bookingId,
        status: intent.status === 'succeeded' ? PAYMENT_STATUS.Paid : this.mapStripeIntentStatus(intent.status),
        paymentIntentId: intent.id,
        clientSecret:
          intent.status === 'requires_action' || intent.status === 'requires_payment_method'
            ? intent.client_secret
            : undefined,
      };
    } catch (error) {
      const intent = this.paymentIntentFromStripeError(error);
      if (intent) {
        await this.prisma.$transaction(async (transaction) => {
          await transaction.booking.update({
            where: { id: bookingId },
            data: {
              stripePaymentIntentId: intent.id,
              paymentStatus: this.mapStripeIntentStatus(intent.status),
              paymentFailureReason:
                intent.last_payment_error?.message ?? 'Stripe requires payment action',
            },
          });
          await this.enqueuePaymentUpdate(bookingId, booking.status, 'stripe_charge_requires_action', transaction, {
            paymentStatus: this.mapStripeIntentStatus(intent.status),
          });
          await transaction.paymentTransaction.upsert({
            where: { idempotencyKey },
            create: {
              customerId: booking.customerId,
              bookingId,
              kind: PAYMENT_TRANSACTION_KIND.BookingCharge,
              provider: 'stripe',
              providerReference: intent.id,
              status: intent.status,
              amount: moneyString(totalAmount),
              currency: booking.paymentCurrency,
              failureReason: intent.last_payment_error?.message ?? null,
              idempotencyKey,
            },
            update: {
              providerReference: intent.id,
              status: intent.status,
              failureReason: intent.last_payment_error?.message ?? null,
            },
          });
        });
        return {
          bookingId,
          status: this.mapStripeIntentStatus(intent.status),
          paymentIntentId: intent.id,
          clientSecret: intent.client_secret,
        };
      }
      throw error;
    }
  }

  /**
   * Retries a booking charge that previously died in requires_payment_method by re-confirming the
   * SAME PaymentIntent (Stripe's documented recovery pattern) instead of creating a second one.
   * booking.stripePaymentMethodId is re-read fresh so retryBookingPayment()'s new card is actually
   * used. The idempotency key is intentionally attempt-scoped (not the fixed per-booking key) so a
   * genuinely new retry is not served a stale cached decline response; a concurrent duplicate call
   * still cannot double-charge because Stripe only lets one confirmation succeed per PaymentIntent.
   */
  private async confirmExistingBookingIntent(
    bookingId: number,
    paymentIntentId: string,
  ): Promise<PaymentOrchestrationResult> {
    const booking = await this.prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
    if (!booking.stripePaymentMethodId) {
      await this.prisma.booking.update({
        where: { id: bookingId },
        data: { paymentStatus: PAYMENT_STATUS.PaymentMethodRequired },
      });
      await this.enqueuePaymentUpdate(bookingId, booking.status, 'payment_method_required', undefined, {
        paymentStatus: PAYMENT_STATUS.PaymentMethodRequired,
      });
      return { bookingId, status: PAYMENT_STATUS.PaymentMethodRequired };
    }
    await this.assertPaymentMethodOwnedByCustomer(booking.customerId, booking.stripePaymentMethodId);
    const idempotencyKey = `booking-charge:${bookingId}:confirm:${randomUUID()}`;

    try {
      const intent = await this.stripeProvider.client().paymentIntents.confirm(
        paymentIntentId,
        { payment_method: booking.stripePaymentMethodId, off_session: true },
        { idempotencyKey },
      );
      await this.prisma.$transaction(async (transaction) => {
        await transaction.booking.update({
          where: { id: bookingId },
          data: {
            stripePaymentIntentId: intent.id,
            paymentStatus: this.mapStripeIntentStatus(intent.status),
            paymentFailureReason: null,
          },
        });
        await transaction.paymentTransaction.update({
          where: { idempotencyKey: `booking-charge:${bookingId}:v1` },
          data: { status: intent.status },
        });
        if (intent.status === 'succeeded') {
          await this.handleBookingIntent(transaction, intent, 'payment_intent.succeeded');
        } else {
          await this.enqueuePaymentUpdate(bookingId, booking.status, 'stripe_charge_reconfirmed', transaction, {
            paymentStatus: this.mapStripeIntentStatus(intent.status),
          });
        }
      });
      return {
        bookingId,
        status: intent.status === 'succeeded' ? PAYMENT_STATUS.Paid : this.mapStripeIntentStatus(intent.status),
        paymentIntentId: intent.id,
        clientSecret: intent.status === 'requires_action' ? intent.client_secret : undefined,
      };
    } catch (error) {
      const intent = this.paymentIntentFromStripeError(error);
      if (intent) {
        const failureReason = intent.last_payment_error?.message ?? 'Stripe requires payment action';
        await this.prisma.$transaction(async (transaction) => {
          await transaction.booking.update({
            where: { id: bookingId },
            data: {
              stripePaymentIntentId: intent.id,
              paymentStatus: this.mapStripeIntentStatus(intent.status),
              paymentFailureReason: failureReason,
            },
          });
          await this.enqueuePaymentUpdate(bookingId, booking.status, 'stripe_charge_requires_action', transaction, {
            paymentStatus: this.mapStripeIntentStatus(intent.status),
          });
          await transaction.paymentTransaction.update({
            where: { idempotencyKey: `booking-charge:${bookingId}:v1` },
            data: { status: intent.status, failureReason },
          });
        });
        return {
          bookingId,
          status: this.mapStripeIntentStatus(intent.status),
          paymentIntentId: intent.id,
          clientSecret: intent.client_secret,
        };
      }
      throw error;
    }
  }

  private async settleBookingFromCustomerWallet(
    bookingId: number,
    totalAmount: number,
    taskerEarning: number,
  ): Promise<PaymentOrchestrationResult> {
    return this.prisma.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<Array<{ id: number }>>`
        SELECT "id" FROM "Bookings" WHERE "id" = ${bookingId} FOR UPDATE
      `;
      if (rows.length === 0) throw new NotFoundException('Booking not found');
      const booking = await transaction.booking.findUniqueOrThrow({ where: { id: bookingId } });
      if (booking.paymentStatus === PAYMENT_STATUS.Paid || this.isClosedByRefund(booking)) {
        return { bookingId, status: booking.paymentStatus };
      }

      await this.ensureCustomerWallet(booking.customerId, transaction);
      await transaction.$queryRaw`
        SELECT "customerId" FROM "CustomerWallets"
        WHERE "customerId" = ${booking.customerId}
        FOR UPDATE
      `;
      const wallet = await transaction.customerWallet.findUniqueOrThrow({
        where: { customerId: booking.customerId },
      });
      if (Number(wallet.availableBalance) < totalAmount) {
        await transaction.booking.update({
          where: { id: bookingId },
          data: {
            paymentStatus: PAYMENT_STATUS.PaymentMethodRequired,
            paymentFailureReason: 'Customer wallet balance is insufficient',
          },
        });
        await this.enqueuePaymentUpdate(bookingId, booking.status, 'wallet_balance_insufficient', transaction, {
          paymentStatus: PAYMENT_STATUS.PaymentMethodRequired,
        });
        return { bookingId, status: PAYMENT_STATUS.PaymentMethodRequired };
      }

      const idempotencyKey = `wallet:booking:${bookingId}:debit`;
      const existing = await transaction.customerWalletLedgerEntry.findUnique({
        where: { idempotencyKey },
      });
      if (!existing) {
        await transaction.customerWallet.update({
          where: { customerId: booking.customerId },
          data: { availableBalance: { decrement: moneyString(totalAmount) } },
        });
        await transaction.customerWalletLedgerEntry.create({
          data: {
            customerId: booking.customerId,
            bookingId,
            kind: CUSTOMER_WALLET_ENTRY_KIND.BookingDebit,
            status: 'settled',
            amount: moneyString(totalAmount),
            balanceDelta: moneyString(-totalAmount),
            currency: booking.paymentCurrency,
            description: `Payment for booking ${bookingRef(bookingId)}`,
            providerReference: `wallet:${bookingId}`,
            idempotencyKey,
          },
        });
        await transaction.paymentTransaction.create({
          data: {
            customerId: booking.customerId,
            bookingId,
            kind: PAYMENT_TRANSACTION_KIND.BookingCharge,
            provider: 'internal_wallet',
            providerReference: `wallet:${bookingId}`,
            status: 'succeeded',
            amount: moneyString(totalAmount),
            currency: booking.paymentCurrency,
            idempotencyKey: `payment:${idempotencyKey}`,
          },
        });
      }

      await transaction.booking.update({
        where: { id: bookingId },
        data: {
          paymentStatus: PAYMENT_STATUS.Paid,
          totalChargedAmount: moneyString(
            booking.capturedAt && booking.capturedAmount !== null
              ? Number(booking.capturedAmount) + totalAmount
              : totalAmount,
          ),
          paidAt: new Date(),
          paymentFailureReason: null,
        },
      });
      await this.creditTaskerWallet(
        transaction,
        booking.taskerId,
        booking.id,
        taskerEarning,
        booking.paymentCurrency,
        `wallet:${bookingId}`,
      );
      await this.referrals.qualifyPaidBooking(transaction, booking.id);
      await this.notifications.create(
        booking.customerId,
        {
          category: 'payments',
          type: 'booking_wallet_payment_succeeded',
          title: 'Task payment completed',
          body: `${booking.paymentCurrency} ${totalAmount.toFixed(2)} was paid from your Latache wallet.`,
          entityType: 'booking',
          entityId: String(bookingId),
        },
        transaction,
      );
      await this.enqueuePaymentUpdate(bookingId, booking.status, 'wallet_payment_succeeded', transaction, {
        paymentStatus: PAYMENT_STATUS.Paid,
      });
      return { bookingId, status: PAYMENT_STATUS.Paid };
    });
  }

  private async creditTaskerWallet(
    transaction: Prisma.TransactionClient,
    taskerId: number,
    bookingId: number,
    amountInput: number,
    currencyInput: string,
    externalReference: string,
  ): Promise<void> {
    void taskerId;
    void currencyInput;
    const booking = await transaction.booking.findUniqueOrThrow({
      where: { id: bookingId },
    });
    await this.taskerFinance.createPendingEarning({
      booking,
      grossCustomerAmount: roundMoney(Number(booking.totalChargedAmount ?? amountInput)),
      providerSettlementReference: externalReference,
      settledAt: new Date(),
      transaction,
    });

    // A card dispute opened before this earning existed must still hold it.
    const chargeback = await transaction.stripeChargeback.findFirst({
      where: {
        bookingId,
        status: { in: ['warning_needs_response', 'warning_under_review', 'needs_response', 'under_review', 'lost'] },
      },
      select: { id: true },
    });
    if (chargeback) {
      await this.taskerFinance.blockForDispute(bookingId, `Stripe chargeback ${chargeback.id} is active`, transaction);
    }

    // Dispute refunds paid out of the prepayment before the job was settled now reduce the earning.
    const earlierRefunds = await transaction.paymentTransaction.findMany({
      where: {
        bookingId,
        kind: PAYMENT_TRANSACTION_KIND.Refund,
        status: 'succeeded',
        idempotencyKey: { startsWith: DISPUTE_REFUND_PREFIX },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (earlierRefunds.length === 0) return;
    for (const refund of earlierRefunds) {
      await this.applyTaskerRefundClawback(transaction, booking, refund);
    }
    await this.updateBookingRefundStatus(transaction, bookingId);
  }

  /**
   * Off-session charge of a card the user already saved (any role - a Tasker
   * paying a platform fee uses the cards saved on their shared User identity).
   * Never falls back to another method. Declines and cards that would need 3DS
   * (impossible off-session) surface as 402.
   */
  async chargeSavedCardOffSession(input: {
    userId: number;
    paymentMethodId: string | null;
    amount: number;
    currency: string;
    description: string;
    idempotencyKey: string;
    metadata: Record<string, string>;
  }): Promise<{ paymentIntentId: string; paymentMethodId: string }> {
    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { stripeCustomerId: true, defaultStripePaymentMethodId: true },
    });
    const paymentMethodId = input.paymentMethodId ?? user?.defaultStripePaymentMethodId ?? null;
    if (!user?.stripeCustomerId || !paymentMethodId) {
      throw new ConflictException({
        code: 'NO_SAVED_CARD',
        message: 'No saved card is available for this account',
      });
    }
    await this.assertStripePaymentMethodOwnership(user.stripeCustomerId, paymentMethodId);
    try {
      const intent = await this.stripeProvider.client().paymentIntents.create(
        {
          amount: toMinorUnits(input.amount),
          currency: input.currency.toLowerCase(),
          customer: user.stripeCustomerId,
          payment_method: paymentMethodId,
          confirm: true,
          off_session: true,
          description: input.description,
          metadata: input.metadata,
        },
        { idempotencyKey: input.idempotencyKey },
      );
      if (intent.status !== 'succeeded') {
        throw this.paymentRequired(
          intent.last_payment_error?.message ?? 'The card could not be charged',
        );
      }
      return { paymentIntentId: intent.id, paymentMethodId };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (this.isStripeCardFailure(error) || this.paymentIntentFromStripeError(error)) {
        throw this.paymentRequired(this.stripeErrorMessage(error));
      }
      throw error;
    }
  }

  /** Full refund of a PaymentIntent charged by chargeSavedCardOffSession. */
  async refundPaymentIntent(
    paymentIntentId: string,
    idempotencyKey: string,
    metadata: Record<string, string>,
  ): Promise<string> {
    const refund = await this.stripeProvider
      .client()
      .refunds.create({ payment_intent: paymentIntentId, metadata }, { idempotencyKey });
    return refund.id;
  }

  /**
   * One Stripe Customer per User, shared by both roles (a dual-role user sees the same
   * saved cards). Taskers use it for plan checkout. The caller's active role must be
   * enabled and its profile active.
   */
  private async ensureStripeCustomer(customerId: number, role: CardHolderRole = 'customer'): Promise<string> {
    const user = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        role: true,
        roles: true,
        customerProfile: { select: { status: true } },
        taskerProfile: { select: { status: true } },
        email: true,
        firstName: true,
        lastName: true,
        phoneCountryCode: true,
        phoneNumber: true,
        stripeCustomerId: true,
      },
    });
    const profileStatus = role === 'tasker' ? user?.taskerProfile?.status : user?.customerProfile?.status;
    if (!user || !user.roles.includes(role) || profileStatus !== 'active') {
      throw new ForbiddenException({
        code: role === 'tasker' ? 'TASKER_PROFILE_NOT_ACTIVE' : 'CUSTOMER_PROFILE_NOT_ACTIVE',
        message:
          role === 'tasker'
            ? 'Your Tasker account is still under review and cannot be used for payments yet.'
            : 'Your Customer account is not active.',
      });
    }
    if (user.stripeCustomerId) return user.stripeCustomerId;

    const stripe = this.stripeProvider.client();
    const created = await stripe.customers.create(
      {
        email: user.email,
        name: `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || undefined,
        phone: `${user.phoneCountryCode ?? ''}${user.phoneNumber ?? ''}` || undefined,
        metadata: { latacheCustomerId: String(user.id) },
      },
      { idempotencyKey: `latache:stripe-customer:${user.id}` },
    );
    await this.prisma.user.update({
      where: { id: user.id },
      data: { stripeCustomerId: created.id },
    });
    return created.id;
  }

  private async assertStripePaymentMethodOwnership(
    stripeCustomerId: string,
    paymentMethodId: string,
  ): Promise<Stripe.PaymentMethod> {
    const method = await this.stripeProvider.client().paymentMethods.retrieve(paymentMethodId);
    const owner =
      typeof method.customer === 'string' ? method.customer : (method.customer?.id ?? null);
    if (owner !== stripeCustomerId) {
      throw new BadRequestException(
        'Stripe PaymentMethod does not belong to the authenticated customer',
      );
    }
    if (method.type !== 'card') {
      throw new BadRequestException('Only Stripe card payment methods are supported currently');
    }
    return method;
  }

  private async ensureCustomerWallet(customerId: number, transaction?: Prisma.TransactionClient) {
    const client = transaction ?? this.prisma;
    const currency = await this.platformSettings.currencyContext(transaction);
    return client.customerWallet.upsert({
      where: { customerId },
      create: { customerId, currency: currency.code },
      update: {},
    });
  }

  private mapStripeIntentStatus(status: Stripe.PaymentIntent.Status): string {
    if (status === 'succeeded') return PAYMENT_STATUS.Processing;
    if (status === 'processing') return PAYMENT_STATUS.Processing;
    if (status === 'requires_action') return PAYMENT_STATUS.RequiresAction;
    if (status === 'requires_payment_method') return PAYMENT_STATUS.Failed;
    return status;
  }

  private paymentIntentFromStripeError(error: unknown): Stripe.PaymentIntent | null {
    const raw = error as {
      payment_intent?: Stripe.PaymentIntent;
      raw?: { payment_intent?: Stripe.PaymentIntent };
    };
    return raw.payment_intent ?? raw.raw?.payment_intent ?? null;
  }

  private serializeTransaction(row: {
    id: string;
    kind: string;
    provider: string;
    providerReference: string | null;
    bookingId: number | null;
    status: string;
    amount: Prisma.Decimal;
    currency: string;
    failureReason: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): PaymentTransactionView {
    return {
      id: row.id,
      kind: row.kind,
      provider: row.provider,
      providerReference: row.providerReference,
      bookingId: row.bookingId ? String(row.bookingId) : null,
      status: row.status,
      amount: { amount: Number(row.amount), currency: row.currency },
      failureReason: row.failureReason,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private serializeBookingPayment(booking: {
    id: number;
    status: string;
    capturedAt: Date | null;
    paymentEstimate: Prisma.JsonValue | null;
    durationReview: Prisma.JsonValue | null;
    paymentSource: string | null;
    paymentStatus: string;
    paymentCurrency: string;
    stripePaymentMethodId: string | null;
    stripePaymentIntentId: string | null;
    serviceAmount: Prisma.Decimal | null;
    platformFeeAmount: Prisma.Decimal;
    commissionRatePercent: Prisma.Decimal;
    taxAmount: Prisma.Decimal;
    taxRatePercent: Prisma.Decimal;
    taxInclusive: boolean;
    serviceSurchargeAmount: Prisma.Decimal;
    tipAmount: Prisma.Decimal;
    donationAmount: Prisma.Decimal;
    referralDiscountAmount: Prisma.Decimal;
    referralDiscountPercent: Prisma.Decimal;
    totalChargedAmount: Prisma.Decimal | null;
    paymentFailureReason: string | null;
    paidAt: Date | null;
  }): BookingPaymentStatusView {
    const estimate = booking.paymentEstimate as unknown as PaymentEstimate | null;
    return {
      bookingId: String(booking.id),
      source: booking.paymentSource,
      status: booking.paymentStatus,
      currency: booking.paymentCurrency,
      paymentMethodId: booking.stripePaymentMethodId,
      paymentIntentId: booking.stripePaymentIntentId,
      serviceAmount: booking.serviceAmount === null ? null : Number(booking.serviceAmount),
      platformFeeAmount: Number(booking.platformFeeAmount),
      commissionRatePercent: Number(booking.commissionRatePercent),
      taxAmount: Number(booking.taxAmount),
      taxRatePercent: Number(booking.taxRatePercent),
      taxInclusive: booking.taxInclusive,
      serviceSurchargeAmount: Number(booking.serviceSurchargeAmount),
      tipAmount: Number(booking.tipAmount),
      donationAmount: Number(booking.donationAmount),
      referralDiscountAmount: Number(booking.referralDiscountAmount),
      referralDiscountPercent: Number(booking.referralDiscountPercent),
      totalChargedAmount:
        booking.totalChargedAmount === null ? null : Number(booking.totalChargedAmount),
      failureReason: booking.paymentFailureReason,
      paidAt: booking.paidAt?.toISOString() ?? null,
      estimate,
      amountDue:
        estimate && booking.status === 'awaiting_payment' && booking.capturedAt === null &&
        booking.paymentSource !== PAYMENT_SOURCE.Cash
          ? estimate.total
          : null,
      durationReview:
        booking.paymentStatus === PAYMENT_STATUS.ReviewRequiredDurationExceeded
          ? (booking.durationReview as unknown as DurationReviewQuote | null)
          : null,
    };
  }
}
