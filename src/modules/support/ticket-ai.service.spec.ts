import { overdueWhere, ticketSla } from './support-sla.util';
import { parseTriage, TicketAiService } from './ticket-ai.service';

const reply = (over: object = {}) =>
  JSON.stringify({ summary: 'Refund missing.', nextStep: 'Check it.', sentiment: 'upset', language: 'French', category: 'payment', priority: 'high', ...over });

const build = (ticket: object, raw: string | null) => {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const upsert = jest.fn().mockImplementation(({ create }) => Promise.resolve(create));
  const complete = jest.fn().mockResolvedValue(raw);
  const findUnique = jest.fn().mockResolvedValue({
    id: 5, subject: 'S', description: 'D', category: 'other', priority: 'normal', status: 'open', requesterRole: 'customer',
    createdAt: new Date(), user: { firstName: 'Sara' }, booking: null, messages: [{ senderRole: 'customer', body: 'Mon remboursement ?' }], ...ticket,
  });
  const service = new TicketAiService(
    { supportTicket: { findUnique, updateMany }, supportTicketInsights: { upsert } } as never,
    { enabled: true, complete } as never,
    { search: jest.fn().mockResolvedValue([{ articleId: 'a', title: 'Refunds', content: 'x', embedding: [] }]) } as never,
  );
  return { service, updateMany, upsert, complete, findUnique };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('ticket sorting', () => {
  it('fills in the category and raises the priority of a new ticket', async () => {
    const { service, updateMany, upsert } = build({}, reply());
    service.triageInBackground(5);
    await settle();
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[0][0].create.changes).toEqual(['category:payment', 'priority:high']);
  });

  it('never lowers a priority or replaces a chosen category', async () => {
    const { service, updateMany } = build({ category: 'booking', priority: 'urgent' }, reply());
    service.triageInBackground(5);
    await settle();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('changes nothing on the ticket when an agent refreshes the summary', async () => {
    const { service, updateMany } = build({}, reply());
    await service.refresh(5, 'fr');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects unusable output and unknown values', () => {
    expect(parseTriage('nope')).toBeNull();
    expect(parseTriage(reply({ summary: '' }))).toBeNull();
    expect(parseTriage(reply({ category: 'x', priority: 'x', sentiment: 'x' }))).toMatchObject({ category: 'other', priority: 'normal', sentiment: 'calm' });
  });
});

describe('reply drafts', () => {
  it('never reads internal notes, and names the articles used', async () => {
    const { service, findUnique } = build({}, '{"reply":"Bonjour","articles":[1,9]}');
    await expect(service.draftReply(5)).resolves.toEqual({ reply: 'Bonjour', sources: ['Refunds'] });
    expect(findUnique.mock.calls[0][0].select.messages.where).toEqual({ isInternalNote: false });
  });

  it('says so when the AI is off', async () => {
    const { service } = build({}, null);
    await expect(service.draftReply(5)).rejects.toMatchObject({ status: 503 });
  });
});

describe('reply deadlines', () => {
  const now = Date.UTC(2026, 11, 28, 12);
  const at = (hours: number) => new Date(now - hours * 3_600_000);
  const ticket = (over: object) => ({ priority: 'high', status: 'open', slaStartAt: at(1), firstResponseAt: null, ...over });

  it('counts down to the first reply, then to the solution', () => {
    expect(ticketSla(ticket({}), now)).toMatchObject({ stage: 'first_reply', state: 'on_track' });
    expect(ticketSla(ticket({ slaStartAt: at(3.5) }), now)?.state).toBe('due_soon');
    expect(ticketSla(ticket({ slaStartAt: at(5) }), now)?.state).toBe('overdue');
    expect(ticketSla(ticket({ slaStartAt: at(5), firstResponseAt: at(4) }), now)).toMatchObject({ stage: 'solve', state: 'on_track' });
  });

  it('stops while waiting for the user and when finished', () => {
    expect(ticketSla(ticket({ status: 'waiting' }), now)).toBeNull();
    expect(ticketSla(ticket({ status: 'resolved' }), now)).toBeNull();
    expect(overdueWhere(now).status).toEqual({ in: ['open', 'in_progress', 'escalated'] });
  });
});
