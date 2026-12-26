import { AdminBookingsService } from '../src/modules/admin-dashboard/services/admin-bookings.service';
import { BookingsService } from '../src/modules/bookings/bookings.service';
import { PaymentsService } from '../src/modules/payments/payments.service';

type Row = Record<string, unknown>;

describe('overtime payment retried with a new card', () => {
  const build = (paymentRow: Row | null) => {
    const transaction = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      booking: {
        // The booking lost its reference: older retries cleared it before re-confirming.
        findUnique: jest.fn().mockResolvedValue({ id: 7, customerId: 3, taskerId: 9, status: 'completed', stripePaymentIntentId: null, capturedAt: new Date(), capturedAmount: '400.00', serviceAmount: '400.00', tipAmount: '0', paymentCurrency: 'MAD' }),
        update: jest.fn(),
      },
      paymentTransaction: { findFirst: jest.fn().mockResolvedValue(paymentRow), update: jest.fn() },
      taskerEarning: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = Object.create(PaymentsService.prototype) as PaymentsService;
    const creditTaskerWallet = jest.fn();
    Object.assign(service, { creditTaskerWallet, notifications: { create: jest.fn() }, referrals: { qualifyPaidBooking: jest.fn() }, enqueuePaymentUpdate: jest.fn() });
    const run = () =>
      (service as unknown as { handleBookingIntent: (t: unknown, i: Row, e: string) => Promise<void> }).handleBookingIntent(
        transaction, { id: 'pi_1', amount_received: 10_000, metadata: { latacheBookingId: '7' } }, 'payment_intent.succeeded',
      );
    return { run, transaction, creditTaskerWallet };
  };

  it('records the charge, re-links it and pays the Tasker', async () => {
    const { run, transaction, creditTaskerWallet } = build({ id: 'row' });
    await run();
    expect(transaction.booking.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: expect.objectContaining({ paymentStatus: 'paid', stripePaymentIntentId: 'pi_1', totalChargedAmount: '500.00' }),
    });
    expect(creditTaskerWallet).toHaveBeenCalledTimes(1);
  });

  it('still rejects a payment that does not belong to the booking', async () => {
    const { run, transaction } = build(null);
    await expect(run()).rejects.toThrow('Booking payment record not found');
    expect(transaction.booking.update).not.toHaveBeenCalled();
  });
});

describe('Tasker response window', () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  const expire = (booking: Row) => {
    const update = jest.fn();
    const transaction = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      booking: { findUnique: jest.fn().mockResolvedValue({ id: 5, status: 'pending', availabilityId: 1, ...booking }), update },
      userAvailability: { updateMany: jest.fn() },
    };
    const service = Object.create(BookingsService.prototype) as BookingsService;
    Object.assign(service, {
      prisma: { $transaction: (fn: (t: unknown) => unknown) => fn(transaction) },
      referrals: { releaseCustomerDiscountReservation: jest.fn() },
      payments: { refundAcceptanceCaptureOnCancel: jest.fn().mockResolvedValue('none') },
      notifications: { create: jest.fn() },
      audit: { record: jest.fn() },
      enqueueBookingUpdate: jest.fn(),
    });
    return (service as unknown as { expireOnePendingBooking: (id: number, m: number) => Promise<boolean> }).expireOnePendingBooking(5, 1440);
  };

  it('restarts when a booking is rescheduled or reassigned', async () => {
    await expect(expire({ createdAt: hoursAgo(72), pendingSince: hoursAgo(1) })).resolves.toBe(false);
  });
  it('still expires an unanswered request', async () => {
    await expect(expire({ createdAt: hoursAgo(25), pendingSince: null })).resolves.toBe(true);
    await expect(expire({ createdAt: hoursAgo(72), pendingSince: hoursAgo(25) })).resolves.toBe(true);
  });
});

describe('admin reassignment checks the new Tasker', () => {
  const reassign = (options: { offers?: boolean; sameDay?: Row[]; open?: Row[] }) => {
    const transaction = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      booking: {
        findUnique: jest.fn().mockResolvedValue({ id: 5, customerId: 3, taskerId: 9, serviceId: 2, availabilityId: 11, status: 'confirmed', paymentStatus: 'ready', bookingDate: new Date('2027-03-01'), startTime: '09:00', endTime: '11:00', complaints: [] }),
        findMany: jest.fn().mockResolvedValue(options.sameDay ?? []),
        update: jest.fn().mockResolvedValue({ id: 5, status: 'pending', taskerId: 10 }),
      },
      user: { findFirst: jest.fn().mockResolvedValue({ id: 10 }) },
      userService: { findUnique: jest.fn().mockResolvedValue(options.offers === false ? null : { id: 1 }) },
      userAvailability: {
        findMany: jest.fn().mockResolvedValue(options.open ?? []),
        create: jest.fn().mockResolvedValue({ id: 77 }),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const service = Object.create(AdminBookingsService.prototype) as AdminBookingsService;
    Object.assign(service, {
      prisma: { $transaction: (fn: (t: unknown) => unknown) => fn(transaction) },
      audit: { record: jest.fn() }, notifications: { create: jest.fn() }, realtime: { enqueueBooking: jest.fn() },
      conversations: { findOrCreateConversation: jest.fn().mockResolvedValue({ id: 'chat-3-10' }) },
    });
    return { transaction, result: service.action({ id: 1 } as never, 5, { action: 'reassign', newTaskerId: 10 } as never) };
  };

  it('refuses a Tasker who does not offer the service', async () => {
    const { transaction, result } = reassign({ offers: false });
    await expect(result).rejects.toMatchObject({ response: { code: 'REASSIGN_SERVICE_NOT_OFFERED' } });
    expect(transaction.booking.update).not.toHaveBeenCalled();
  });
  it('refuses a Tasker who is busy at that time', async () => {
    const { transaction, result } = reassign({ sameDay: [{ id: 8, startTime: '10:00', endTime: '12:00' }] });
    await expect(result).rejects.toMatchObject({ response: { code: 'REASSIGN_TASKER_BUSY' } });
    expect(transaction.booking.update).not.toHaveBeenCalled();
  });
  it('reserves the time in the new Tasker calendar and restarts the response window', async () => {
    const { transaction, result } = reassign({ open: [{ id: 40, startTime: '09:00', endTime: '11:00' }] });
    await result;
    expect(transaction.booking.update.mock.calls[0][0].data).toMatchObject({ taskerId: 10, availabilityId: 40, isCustomTime: false, status: 'pending', pendingSince: expect.any(Date) });
  });
  it('moves the booking to the chat between the customer and the new Tasker', async () => {
    const { transaction, result } = reassign({});
    await result;
    expect(transaction.booking.update.mock.calls[0][0].data).toMatchObject({ taskerId: 10, conversationId: 'chat-3-10' });
  });
  it('uses a custom-time slot outside the listed hours', async () => {
    const { transaction, result } = reassign({});
    await result;
    expect(transaction.booking.update.mock.calls[0][0].data).toMatchObject({ availabilityId: 77, isCustomTime: true });
  });
});
