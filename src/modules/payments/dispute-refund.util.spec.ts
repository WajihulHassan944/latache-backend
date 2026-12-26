import { chargedAmount, hasRefundableCharge, planRefundParts, refundParts } from './dispute-refund.util';

const prepaid = {
  totalChargedAmount: null,
  capturedAt: new Date(),
  capturedAmount: '400.00',
  paymentSource: 'stripe',
  paymentStatus: 'on_hold_dispute',
};

describe('what a dispute can refund', () => {
  it('counts the acceptance prepayment until the job is settled, then the final charge', () => {
    expect(chargedAmount(prepaid)).toBe(400);
    expect(chargedAmount({ ...prepaid, totalChargedAmount: '300.00' })).toBe(300);
    expect(chargedAmount({ totalChargedAmount: null, capturedAt: null, capturedAmount: null })).toBe(0);
  });

  it.each([
    ['prepaid and on hold for a dispute (no-show, job in progress)', {}, true],
    ['settled', { totalChargedAmount: '400.00', paymentStatus: 'paid' }, true],
    ['partly refunded', { paymentStatus: 'partially_refunded' }, true],
    ['already refunded', { paymentStatus: 'refunded' }, false],
    ['cancellation refund on its way', { paymentStatus: 'refund_pending' }, false],
    ['never paid', { capturedAt: null, capturedAmount: null }, false],
    ['cash', { paymentSource: 'cash', totalChargedAmount: '400.00', paymentStatus: 'paid' }, false],
  ])('%s', (_label, overrides, expected) => {
    expect(hasRefundableCharge({ ...prepaid, ...overrides })).toBe(expected);
  });
});

describe('planRefundParts', () => {
  const acceptance = { reference: 'pi_acceptance', left: 400 };
  const overtime = { reference: 'pi_overtime', left: 100 };

  it('uses a single charge when one covers the amount', () => {
    expect(planRefundParts([acceptance, overtime], 0, 400)).toMatchObject([{ reference: 'pi_acceptance', amount: 400 }]);
  });

  it('splits a full refund over the prepayment and the overtime charge', () => {
    expect(planRefundParts([acceptance, overtime], 0, 500)).toMatchObject([
      { reference: 'pi_acceptance', amount: 400 },
      { reference: 'pi_overtime', amount: 100 },
    ]);
  });

  it('returns the wallet share to the wallet when only overtime was paid by card', () => {
    expect(planRefundParts([overtime], 400, 500)).toMatchObject([
      { provider: 'stripe', amount: 100 },
      { provider: 'internal_wallet', amount: 400 },
    ]);
  });

  it('refuses to plan more than was paid', () => {
    expect(planRefundParts([acceptance], 0, 401)).toBeNull();
  });

  it('reads no parts from refunds made before splitting existed', () => {
    expect(refundParts(null)).toEqual([]);
    expect(refundParts({ complaintId: 'x' })).toEqual([]);
  });
});
