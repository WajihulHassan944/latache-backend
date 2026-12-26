import type { Prisma } from '../../generated/prisma/client';
import { PAYMENT_SOURCE, PAYMENT_STATUS } from './payments.constants';

const roundMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
type Money = Prisma.Decimal | number | string | null;

/** Refunds that only return unused prepaid time: totalChargedAmount is already net of them. */
export const UNUSED_PREPAYMENT_REFUND_PREFIX = 'acceptance-underuse-refund:';
export const DISPUTE_REFUND_PREFIX = 'dispute-refund:';
/** Prisma filter: the refunds that count against a booking's totalChargedAmount. */
export const COUNTS_AGAINST_CHARGE = {
  NOT: { idempotencyKey: { startsWith: UNUSED_PREPAYMENT_REFUND_PREFIX } },
};

interface ChargedBooking {
  totalChargedAmount: Money;
  capturedAt?: Date | null;
  capturedAmount?: Money;
}

/** What the customer has paid: the final charge, or the acceptance prepayment until the job is settled. */
export const chargedAmount = (booking: ChargedBooking): number => {
  if (booking.totalChargedAmount !== null) return roundMoney(Number(booking.totalChargedAmount));
  return booking.capturedAt ? roundMoney(Number(booking.capturedAmount ?? 0)) : 0;
};

/** True when Latache holds an online/wallet payment that a dispute can still refund. */
export const hasRefundableCharge = (
  booking: ChargedBooking & { paymentStatus: string; paymentSource: string | null },
): boolean => {
  if (booking.paymentSource === PAYMENT_SOURCE.Cash || chargedAmount(booking) <= 0) return false;
  if (
    booking.paymentStatus === PAYMENT_STATUS.Paid ||
    booking.paymentStatus === PAYMENT_STATUS.PartiallyRefunded
  ) {
    return true;
  }
  return (
    Boolean(booking.capturedAt) &&
    booking.paymentStatus !== PAYMENT_STATUS.Refunded &&
    booking.paymentStatus !== PAYMENT_STATUS.RefundPending
  );
};

/**
 * One slice of a dispute refund. A prepaid booking with overtime was paid by two
 * separate charges, so refunding it in full needs one refund per charge.
 */
export interface RefundPart {
  provider: 'stripe' | 'internal_wallet';
  /** Stripe PaymentIntent the slice is refunded from ('' for the wallet). */
  reference: string;
  amount: number;
  status: 'pending' | 'processing' | 'succeeded' | 'failed';
  refundId: string | null;
}

export const refundParts = (metadata: unknown): RefundPart[] => {
  const parts = (metadata as { refundParts?: unknown } | null)?.refundParts;
  return Array.isArray(parts) ? (parts as RefundPart[]).map((part) => ({ ...part })) : [];
};

/**
 * Splits `amount` over the charges that still have money on them: one refund when a
 * single charge covers it, otherwise card charges in payment order, then the wallet.
 * Returns null when the charges cannot cover the amount.
 */
export const planRefundParts = (
  charges: Array<{ reference: string; left: number }>,
  walletLeft: number,
  amount: number,
): RefundPart[] | null => {
  const part = (provider: RefundPart['provider'], reference: string, value: number): RefundPart => ({
    provider,
    reference,
    amount: roundMoney(value),
    status: 'pending',
    refundId: null,
  });
  const single = charges.find((charge) => charge.left + 0.0001 >= amount);
  if (single) return [part('stripe', single.reference, amount)];
  const parts: RefundPart[] = [];
  let remaining = amount;
  for (const charge of charges) {
    const slice = roundMoney(Math.min(charge.left, remaining));
    if (slice <= 0) continue;
    parts.push(part('stripe', charge.reference, slice));
    remaining = roundMoney(remaining - slice);
  }
  if (remaining > 0 && walletLeft + 0.0001 >= remaining) {
    parts.push(part('internal_wallet', '', remaining));
    remaining = 0;
  }
  return remaining > 0 || !parts.some((item) => item.provider === 'stripe') ? null : parts;
};

/** Category of the dispute a Tasker files when nobody is there; filing it cancels the booking. */
export const NO_SHOW_CATEGORY = 'customer_no_show';

export interface NoShowCharges {
  serviceAmount: number;
  platformFeeAmount: number;
  serviceSurchargeAmount: number;
  taxAmount: number;
  taxInclusive: boolean;
  tipAmount: number;
  donationAmount: number;
}

/**
 * The prepayment of a no-show booking split as for a completed job, so the Tasker gets
 * their normal share. Scaled when the price terms changed since the customer paid.
 */
export const noShowCharges = (terms: NoShowCharges & { total: number }, captured: number): NoShowCharges => {
  const ratio = terms.total > 0 ? captured / terms.total : 0;
  const scale = (value: number) => roundMoney(value * ratio);
  const charges = {
    serviceAmount: 0,
    platformFeeAmount: scale(terms.platformFeeAmount),
    serviceSurchargeAmount: scale(terms.serviceSurchargeAmount),
    taxAmount: scale(terms.taxAmount),
    taxInclusive: terms.taxInclusive,
    tipAmount: scale(terms.tipAmount),
    donationAmount: scale(terms.donationAmount),
  };
  // The service amount absorbs the rounding, so the parts always add up to what was paid.
  charges.serviceAmount = Math.max(
    0,
    roundMoney(
      captured - charges.platformFeeAmount - charges.serviceSurchargeAmount - charges.tipAmount -
        charges.donationAmount - (charges.taxInclusive ? 0 : charges.taxAmount),
    ),
  );
  return charges;
};

/** What Latache itself keeps of a no-show payment once refunds, the Tasker, tax and donations are taken out. */
export const noShowPlatformShare = (input: {
  charged: number;
  refunded: number;
  taskerKeeps: number;
  taxAmount: number;
  donationAmount: number;
}): number => {
  const kept = Math.max(0, input.charged - input.refunded);
  const ratio = input.charged > 0 ? kept / input.charged : 0;
  return Math.max(0, roundMoney(kept - input.taskerKeeps - (input.taxAmount + input.donationAmount) * ratio));
};
