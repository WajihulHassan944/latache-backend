import { InvoicesService } from './invoices.service';

const tasker = { id: 7, firstName: 'Omar', lastName: 'B', email: 'omar@example.test' };
const refunded = { id: 'dep1', taskerId: 7, amount: '500.00', currency: 'MAD', status: 'refunded', paymentMethod: 'stripe', paidAt: new Date('2026-11-01'), refundedAt: new Date('2026-12-05'), tasker };
const receipt = { id: 'inv1', number: 'INV-2026-000010', type: 'tasker_deposit', total: '500.00', currency: 'MAD', paymentMethod: 'stripe', buyer: { id: 7 } };

function build(opts: { deposit?: unknown; existingCn?: unknown; receipt?: unknown }) {
  const created: Array<Record<string, unknown>> = [];
  const prisma = {
    invoice: {
      findUnique: jest.fn(({ where }: { where: { type_taskerDepositId: { type: string } } }) =>
        Promise.resolve(where.type_taskerDepositId.type === 'credit_note' ? opts.existingCn ?? null : opts.receipt ?? null),
      ),
      create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return Promise.resolve({ id: `new${created.length}`, ...data });
      }),
      update: jest.fn(({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Promise.resolve({ id: where.id, ...data })),
    },
    taskerDeposit: { findUnique: jest.fn().mockResolvedValue(opts.deposit ?? null) },
    $queryRaw: jest.fn().mockResolvedValue([{ value: BigInt(42) }]),
  };
  const settings = { view: jest.fn().mockResolvedValue({ general: {} }) };
  const service = new InvoicesService(prisma as never, settings as never, {} as never, { postInvoiceIssued: jest.fn() } as never);
  return { service, prisma, created };
}

describe('credit note for a refunded Tasker deposit', () => {
  it('reverses the deposit receipt in full with a CN number', async () => {
    const { service, created } = build({ deposit: refunded, receipt });
    await service.issueDepositCreditNote('dep1');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      type: 'credit_note',
      taskerDepositId: 'dep1',
      billedToId: 7,
      total: '500.00',
      details: { kind: 'deposit_credit_note', originalInvoiceNumber: 'INV-2026-000010' },
    });
    expect(String(created[0]?.number)).toMatch(/^CN-2026-000042$/);
  });

  it('issues the missing deposit receipt first, then the credit note', async () => {
    const { service, created } = build({ deposit: refunded });
    await service.issueDepositCreditNote('dep1');
    expect(created.map((row) => row.type)).toEqual(['tasker_deposit', 'credit_note']);
  });

  it('is idempotent and skips deposits that are not refunded', async () => {
    const again = build({ deposit: refunded, receipt, existingCn: { id: 'cn1' } });
    await expect(again.service.issueDepositCreditNote('dep1')).resolves.toEqual({ id: 'cn1' });
    expect(again.created).toHaveLength(0);
    const paid = build({ deposit: { ...refunded, status: 'paid' }, receipt });
    await expect(paid.service.issueDepositCreditNote('dep1')).resolves.toBeNull();
    expect(paid.created).toHaveLength(0);
  });
});
