import { purgeJournalEntries, recalculateCounterpartyRatings } from '../account-purge';

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

function journalTx(entries: Array<{ id: string; entryDate: Date }>, booksClosedThrough: string | null) {
  return {
    journalEntry: {
      findMany: jest.fn().mockResolvedValue(entries),
      deleteMany: jest.fn().mockResolvedValue({ count: entries.length }),
    },
    platformSetting: { findUnique: jest.fn().mockResolvedValue({ value: { booksClosedThrough } }) },
  };
}

describe('purgeJournalEntries', () => {
  const entries = [
    { id: 'je_1', entryDate: day('2026-12-05') },
    { id: 'je_2', entryDate: day('2026-12-20') },
  ];

  it('deletes only automatic entries of the purged bookings and records', async () => {
    const tx = journalTx(entries, null);
    await expect(purgeJournalEntries(tx as never, [193], ['dep-paid:a'])).resolves.toEqual({ deleted: 2, kept: 0 });
    expect(tx.journalEntry.findMany.mock.calls[0][0].where).toEqual({
      source: 'auto',
      OR: [{ bookingId: { in: [193] } }, { sourceKey: { in: ['dep-paid:a'] } }],
    });
    expect(tx.journalEntry.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['je_1', 'je_2'] } } });
  });

  it('keeps every entry when one of them is in a closed period', async () => {
    const tx = journalTx(entries, '2026-12-05');
    await expect(purgeJournalEntries(tx as never, [193], [])).resolves.toEqual({ deleted: 0, kept: 2 });
    expect(tx.journalEntry.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes entries dated after the closed period', async () => {
    const tx = journalTx(entries, '2026-12-04');
    await expect(purgeJournalEntries(tx as never, [193], [])).resolves.toEqual({ deleted: 2, kept: 0 });
  });
});

describe('recalculateCounterpartyRatings', () => {
  function ratingTx(roles: string[], remaining: { avg: number | null; count: number }) {
    const profile = { userId: 173, rating: '5.0', reviewsCount: 1 };
    return {
      review: { aggregate: jest.fn().mockResolvedValue({ _avg: { rating: remaining.avg }, _count: { _all: remaining.count } }) },
      customerProfile: { findUnique: jest.fn().mockResolvedValue(profile), update: jest.fn() },
      taskerProfile: { findUnique: jest.fn().mockResolvedValue(profile), update: jest.fn() },
      user: { findUnique: jest.fn().mockResolvedValue({ roles }), update: jest.fn() },
    };
  }

  it('resets only the reviewed role when no review is left', async () => {
    const tx = ratingTx(['customer', 'tasker'], { avg: null, count: 0 });
    await expect(
      recalculateCounterpartyRatings(tx as never, [{ revieweeId: 173, revieweeRole: 'customer' }]),
    ).resolves.toEqual([173]);
    expect(tx.customerProfile.update).toHaveBeenCalledWith({
      where: { userId: 173 },
      data: { rating: '0.0', reviewsCount: 0 },
    });
    expect(tx.taskerProfile.update).not.toHaveBeenCalled();
  });

  it('skips a reviewed person whose profile no longer exists', async () => {
    const tx = ratingTx(['customer'], { avg: 4, count: 1 });
    tx.taskerProfile.findUnique.mockResolvedValue(null);
    await expect(
      recalculateCounterpartyRatings(tx as never, [{ revieweeId: 9, revieweeRole: 'tasker' }]),
    ).resolves.toEqual([]);
    expect(tx.taskerProfile.update).not.toHaveBeenCalled();
  });
});
