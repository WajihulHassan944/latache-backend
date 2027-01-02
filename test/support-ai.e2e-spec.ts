import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { UserRole } from '../src/common/enums/user-role.enum';
import { bookingRef } from '../src/common/utils/booking-ref.util';
import { PrismaService } from '../src/database/prisma.service';
import type { Prisma, User } from '../src/generated/prisma/client';
import { GeminiService } from '../src/modules/assistant/gemini.service';
import { SupportService } from '../src/modules/support/support.service';

/**
 * Assistant, tickets, ticket AI and chat guard through the real HTTP API and a real, migrated
 * PostgreSQL database. Only Gemini is replaced, by a stand-in at the network edge.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are checked by the assertions
type Json = Record<string, any>;
const HOUR = 3_600_000;
const unique = `${Date.now()}${Math.random().toString(16).slice(2, 8)}`;

describe('Support, assistant and chat guard (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let support: SupportService;
  let customer: User, other: User, tasker: User, admin: User, reader: User;
  const tokens = new Map<number, string>();
  let bookingId: number;
  let conversationId: string;

  // The Gemini stand-in.
  const realFetch = global.fetch;
  let prompts: { system: string; user: string }[] = [];
  let gemini: (system: string, user: string) => unknown;
  const answer = (value: Json = {}) => ({ answer: 'Hello', needsHuman: false, category: 'other', articles: [], bookings: [], followUps: [], ...value });
  const triage = (value: Json = {}) => ({ summary: 'S', nextStep: 'N', sentiment: 'calm', language: 'English', category: 'other', priority: 'normal', ...value });
  const isTriage = (system: string) => system.includes('Write summary and nextStep in');
  const reply = (body: unknown, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

  const call = (user: User, method: 'get' | 'post' | 'put' | 'delete', path: string, body?: Json) => {
    const pending = request(app.getHttpServer())[method](`/api/${path}`).set('Authorization', `Bearer ${tokens.get(user.id)}`);
    return body ? pending.send(body) : pending;
  };
  /** Success bodies may be wrapped by the app's response interceptor. */
  const data = (response: request.Response): Json => (response.body?.data ?? response.body) as Json;

  const makeUser = async (name: string, role: UserRole, extra: Partial<Prisma.UserUncheckedCreateInput> = {}) => {
    const user = await prisma.user.create({
      data: { email: `${name}-${unique}@example.com`, firstName: name, lastName: 'Test', role, roles: [role], authType: '', isVerified: true, ...extra },
    });
    if (role === UserRole.Customer) await prisma.customerProfile.create({ data: { userId: user.id } });
    if (role === UserRole.Tasker) await prisma.taskerProfile.create({ data: { userId: user.id } });
    const session = await prisma.refreshToken.create({
      data: { userId: user.id, tokenHash: `${name}-${unique}`, lastUsedAt: new Date(), expiresAt: new Date(Date.now() + HOUR) },
    });
    const isAdmin = role === UserRole.Admin;
    tokens.set(user.id, await app.get(JwtService).signAsync(
      { sub: user.id, id: user.id, isVerified: true, isAdmin, role, roles: [role], permissions: [], sessionId: session.id },
      { secret: isAdmin ? process.env.JWT_SECRET_ADMIN : process.env.JWT_SECRET, expiresIn: '1h' },
    ));
    return user;
  };
  const startChat = async (user = customer) => data(await call(user, 'post', 'support/assistant/sessions').expect(201)).sessionId as string;
  const ask = (sessionId: string, message: string, user = customer) => call(user, 'post', `support/assistant/sessions/${sessionId}/messages`, { message });
  const openTicket = async (extra: Json = {}, user = customer) =>
    data(await call(user, 'post', 'support/tickets', { subject: 'Problem', category: 'booking', description: 'Something is wrong', ...extra }).expect(201));
  const act = (id: string | number, action: string, extra: Json = {}, user = admin) => call(user, 'post', `admin/support/${id}/actions`, { action, ...extra });
  const row = (id: string | number) => prisma.supportTicket.findUniqueOrThrow({ where: { id: Number(id) }, include: { insights: true, messages: { orderBy: { createdAt: 'asc' } } } });
  const until = async (check: () => Promise<boolean>) => {
    for (let index = 0; index < 60; index += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('Timed out waiting');
  };

  beforeAll(async () => {
    if (!process.env.DATABASE_URL || !process.env.JWT_SECRET || !process.env.JWT_SECRET_ADMIN) {
      throw new Error('This test requires a migrated PostgreSQL test database, JWT_SECRET and JWT_SECRET_ADMIN');
    }
    process.env.GEMINI_ENABLED = 'true';
    process.env.GEMINI_PROJECT_ID = 'test-project';
    process.env.ASSISTANT_DAILY_MESSAGE_LIMIT = '30';
    global.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('metadata.google.internal')) return reply({ access_token: 't', expires_in: 3600 });
      if (!url.includes('googleapis.com')) return realFetch(input, init);
      const body = JSON.parse(String(init?.body)) as Json;
      if (url.includes(':predict')) return reply({ predictions: [{ embeddings: { values: [1, 0], statistics: { token_count: 5 } } }] });
      const system = body.systemInstruction.parts[0].text as string;
      const user = body.contents[0].parts[0].text as string;
      prompts.push({ system, user });
      const result = await gemini(system, user);
      if (result instanceof Response) return result;
      return reply({
        candidates: [{ content: { parts: [{ text: typeof result === 'string' ? result : JSON.stringify(result) }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
      });
    }) as typeof fetch;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ThrottlerStorage)
      .useValue({ increment: async () => ({ totalHits: 1, timeToExpire: 1, isBlocked: false, timeToBlockExpire: 0 }) })
      .compile();
    app = moduleRef.createNestApplication({ logger: ['error'] });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    // One private port: a new random port per request can hit another program on the same machine.
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    support = app.get(SupportService);

    customer = await makeUser('Customer', UserRole.Customer);
    other = await makeUser('Other', UserRole.Customer);
    tasker = await makeUser('Tasker', UserRole.Tasker, { onboardingStatus: 'approved' });
    admin = await makeUser('Agent', UserRole.Admin, { permissions: ['support.read', 'support.manage', 'content.read', 'content.manage'] });
    reader = await makeUser('Reader', UserRole.Admin, { permissions: ['support.read'] });

    const service = await prisma.service.create({ data: { name: `Cleaning ${unique}`, description: 'x', slug: `cleaning-${unique}`, icon: 'x', createdAt: new Date(), updatedAt: new Date() } });
    const date = new Date(`${new Date(Date.now() + 48 * HOUR).toISOString().slice(0, 10)}T00:00:00.000Z`);
    const slot = await prisma.userAvailability.create({ data: { userId: tasker.id, date, startTime: '10:00', endTime: '12:00' } });
    const conversation = await prisma.conversation.create({ data: { customerId: customer.id, taskerId: tasker.id } });
    conversationId = conversation.id;
    const booking = await prisma.booking.create({
      data: {
        customerId: customer.id, taskerId: tasker.id, serviceId: service.id, availabilityId: slot.id, conversationId, hourlyRate: '100', bookingDate: date,
        startTime: '10:00', endTime: '12:00', venueAddress: 'a', description: 'd', locationLabel: 'l', locationLat: '33.5', locationLng: '-7.6', status: 'confirmed',
      },
    });
    bookingId = booking.id;
  }, 120_000);

  afterAll(async () => {
    global.fetch = realFetch;
    if (app) await app.close();
  });

  beforeEach(async () => {
    prompts = [];
    gemini = (system) => (isTriage(system) ? triage() : answer());
    (app.get(GeminiService) as unknown as { pausedUntil: Map<string, number> }).pausedUntil.clear();
    await prisma.assistantUsage.deleteMany();
    await prisma.assistantSession.deleteMany();
    await prisma.chatGuardEvent.deleteMany();
  });

  describe('assistant', () => {
    it('answers with the real booking and drops invented references', async () => {
      gemini = () => answer({ answer: 'Tomorrow', bookings: [bookingRef(bookingId), 'B-999999'], followUps: ['Can I cancel?'] });
      const sessionId = await startChat();
      const body = data(await ask(sessionId, 'When is my cleaning?').expect(200));
      expect(body).toMatchObject({ status: 'active', suggestHuman: false, message: { content: 'Tomorrow' }, followUps: ['Can I cancel?'] });
      expect(body.message.bookings.map((item: Json) => item.id)).toEqual([String(bookingId)]);
      expect(prompts[0]?.system).toContain(bookingRef(bookingId));
      const history = data(await call(customer, 'get', `support/assistant/sessions/${sessionId}`).expect(200));
      expect(history.messages.map((item: Json) => item.role)).toEqual(['user', 'assistant']);
    });

    it("never puts another user's booking in the prompt, and hides the chat from others", async () => {
      const sessionId = await startChat(other);
      await ask(sessionId, `Tell me about ${bookingRef(bookingId)}`, other).expect(200);
      expect(prompts[0]?.system).not.toContain(`Booking ${bookingRef(bookingId)}`);
      await call(customer, 'get', `support/assistant/sessions/${sessionId}`).expect(404);
      await ask(sessionId, 'hi', customer).expect(404);
      await call(customer, 'post', `support/assistant/sessions/${sessionId}/human`).expect(404);
      await call(admin, 'post', 'support/assistant/sessions').expect(403);
      await request(app.getHttpServer()).post('/api/support/assistant/sessions').expect(401);
    });

    it('keeps contact details away from the model and out of its answers', async () => {
      gemini = () => answer({ answer: 'Call 0612345678 or me@x.com' });
      const body = data(await ask(await startChat(), 'my number is 06 12 34 56 78').expect(200));
      expect(prompts[0]?.user).not.toMatch(/06 ?12/);
      expect(body.message.content).toBe('Call [number hidden] or [email hidden]');
    });

    it('sends only published articles for this kind of user', async () => {
      const save = (title: string, audience: string, isPublished: boolean) =>
        call(admin, 'post', 'admin/assistant/articles', { title: `${title} ${unique}`, body: `${title} body text`, audience, isPublished }).expect(201);
      await save('ForCustomers', 'customer', true);
      await save('ForTaskers', 'tasker', true);
      await save('Unpublished', 'all', false);
      gemini = () => answer({ articles: [1, 99] });
      const body = data(await ask(await startChat(), 'question').expect(200));
      expect(prompts[0]?.system).toContain('ForCustomers');
      expect(prompts[0]?.system).not.toMatch(/ForTaskers|Unpublished/);
      expect(body.message.sources).toHaveLength(1);
      await call(reader, 'post', 'admin/assistant/articles', { title: 'abc', body: 'long enough body', audience: 'all', isPublished: true }).expect(403);
    });

    it.each([
      ['an HTTP error', () => reply('down', 503)],
      ['text that is not JSON', () => 'Sure! Here is the answer'],
      ['an answer cut off by the length limit', () => reply({ candidates: [{ content: { parts: [{ text: '{"answer":"Hal' }] }, finishReason: 'MAX_TOKENS' }] })],
      ['a blocked answer', () => reply({ candidates: [{ finishReason: 'SAFETY' }] })],
      ['no candidates', () => reply({})],
      ['a wrong shape', () => ({ answer: 5 })],
      ['a network failure', () => { throw new TypeError('fetch failed'); }],
    ])('hands over to a person after %s', async (_name, result) => {
      gemini = result;
      const body = data(await ask(await startChat(), 'Where is my order?').expect(200));
      expect(body.status).toBe('handed_over');
      const ticket = await row(body.ticketId);
      expect(ticket).toMatchObject({ userId: customer.id, status: 'open', priority: 'normal', subject: 'Assistant: Where is my order?' });
      expect(ticket.description).toContain('User: Where is my order?');
    });

    it('stops calling the model once the monthly budget is used, and alerts once', async () => {
      const month = new Date().toISOString().slice(0, 7);
      await prisma.assistantUsage.create({ data: { month, requests: 1, inputTokens: 79_999_990, outputTokens: 0 } });
      const alerts = () => prisma.adminAlert.count({ where: { type: 'assistant_budget_reached' } });
      const before = await alerts();
      const sessionId = await startChat();
      expect(data(await ask(sessionId, 'one').expect(200)).status).toBe('active');
      expect(await alerts()).toBe(before + 1);
      prompts = [];
      expect(data(await ask(sessionId, 'two').expect(200)).status).toBe('handed_over');
      expect(prompts).toEqual([]);
    });

    it('enforces the daily limit but still lets the user reach a person', async () => {
      const sessionId = await startChat();
      await prisma.assistantMessage.createMany({ data: Array.from({ length: 30 }, () => ({ sessionId, role: 'user', content: 'x' })) });
      const response = await ask(sessionId, 'one more').expect(429);
      expect(JSON.stringify(response.body)).toContain('ASSISTANT_DAILY_LIMIT');
      expect(data(await call(customer, 'post', `support/assistant/sessions/${sessionId}/human`).expect(200)).status).toBe('handed_over');
    });

    it('still takes a safety report after the daily limit', async () => {
      const sessionId = await startChat();
      await prisma.assistantMessage.createMany({ data: Array.from({ length: 30 }, () => ({ sessionId, role: 'user', content: 'x' })) });
      const body = data(await ask(sessionId, 'He threatened me').expect(200));
      expect((await row(body.ticketId)).priority).toBe('urgent');
    });

    it('cannot pass the daily limit by sending at the same time', async () => {
      const sessionId = await startChat();
      await prisma.assistantMessage.createMany({ data: Array.from({ length: 29 }, () => ({ sessionId, role: 'user', content: 'x' })) });
      const statuses = (await Promise.all(Array.from({ length: 6 }, () => ask(sessionId, 'now').then((r) => r.status)))).sort();
      expect(statuses).toEqual([200, 429, 429, 429, 429, 429]);
    });

    it('opens one ticket when several messages hand over at the same time', async () => {
      const sessionId = await startChat();
      const results = await Promise.all([
        ask(sessionId, 'I want a human'), ask(sessionId, 'He threatened me'), call(customer, 'post', `support/assistant/sessions/${sessionId}/human`), ask(sessionId, 'talk to someone'),
      ]);
      const tickets = await prisma.supportTicket.findMany({ where: { clientRequestId: `assistant-${sessionId}` } });
      expect(tickets).toHaveLength(1);
      // Every caller learns the ticket number, directly or in the "already handed over" answer.
      for (const result of results) {
        expect([200, 409]).toContain(result.status);
        expect(JSON.stringify(result.body)).toContain(String(tickets[0]?.id));
        if (result.status === 409) expect(JSON.stringify(result.body)).toContain('ASSISTANT_HANDED_OVER');
      }
      // The threat is on the ticket and made it urgent, whichever message came first.
      if (results[1]?.status === 200) {
        const ticket = await row(tickets[0]?.id ?? 0);
        expect(ticket.priority).toBe('urgent');
        expect(ticket.messages.map((item) => item.body).join()).toContain('He threatened me');
      }
    });

    it('finishes a handover that was interrupted after the ticket was created', async () => {
      const sessionId = await startChat();
      const first = data(await ask(sessionId, 'I want a human').expect(200));
      await prisma.assistantSession.update({ where: { id: sessionId }, data: { status: 'active', ticketId: null } });
      const again = data(await ask(sessionId, 'hello? a human please').expect(200));
      expect(again).toMatchObject({ status: 'handed_over', ticketId: first.ticketId });
      expect((await row(first.ticketId)).messages.at(-1)?.body).toBe('hello? a human please');
    });

    it('does not answer after a person took over while the model was thinking', async () => {
      let release = () => undefined as void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      gemini = async (system) => { if (isTriage(system)) return triage(); await gate; return answer(); };
      const sessionId = await startChat();
      const pending = ask(sessionId, 'slow question').then((response) => response);
      await until(async () => prompts.length === 1);
      const { ticketId } = data(await call(customer, 'post', `support/assistant/sessions/${sessionId}/human`).expect(200));
      release();
      expect(data(await pending)).toMatchObject({ status: 'handed_over', ticketId, message: null });
      expect(await prisma.assistantMessage.count({ where: { sessionId, role: 'assistant' } })).toBe(0);
    });

    it('stops answering after the handover', async () => {
      const sessionId = await startChat();
      const { ticketId } = data(await ask(sessionId, 'talk to someone').expect(200));
      const response = await ask(sessionId, 'hello?').expect(409);
      expect(JSON.stringify(response.body)).toContain(String(ticketId));
      expect(data(await call(customer, 'post', `support/assistant/sessions/${sessionId}/human`).expect(200)).ticketId).toBe(ticketId);
    });

    it('keeps the header and the last question when the chat is long, and links the booking', async () => {
      gemini = (system) => (isTriage(system) ? triage() : answer({ answer: 'word '.repeat(300), bookings: [bookingRef(bookingId)] }));
      const sessionId = await startChat();
      for (let index = 0; index < 4; index += 1) await ask(sessionId, `question ${index} ${'y'.repeat(900)}`).expect(200);
      const { ticketId } = data(await ask(sessionId, 'last thing: I want a human').expect(200));
      const ticket = await row(ticketId);
      expect(ticket.bookingId).toBe(bookingId);
      expect(ticket.description).toMatch(/^Conversation with the AI assistant:\n\n(?:User|AI assistant): /);
      expect(ticket.description).toMatch(/User: last thing: I want a human$/);
      expect(ticket.description?.length).toBeLessThanOrEqual(5_000);
      // The user can never write a longer message than the agent's screen accepts.
      expect(ticket.messages[0]?.body).toBe(ticket.description);
    });

    it('records feedback on answers only', async () => {
      const sessionId = await startChat();
      const { message } = data(await ask(sessionId, 'hi there').expect(200));
      const path = `support/assistant/sessions/${sessionId}/messages`;
      await call(customer, 'post', `${path}/${message.id}/feedback`, { helpful: false }).expect(200);
      const question = await prisma.assistantMessage.findFirstOrThrow({ where: { sessionId, role: 'user' } });
      await call(customer, 'post', `${path}/${question.id}/feedback`, { helpful: true }).expect(404);
      await ask(sessionId, '   ').expect(400);
      await ask(sessionId, 'x'.repeat(2_001)).expect(400);
    });
  });

  describe('tickets', () => {
    it('follows a ticket from opening to rating, reopening and closing', async () => {
      const { id } = await openTicket();
      const say = (body: string) => call(customer, 'post', `support/tickets/${id}/messages`, { body });
      await act(id, 'close').expect(409);
      await act(id, 'reopen').expect(409);
      await call(customer, 'post', `support/tickets/${id}/feedback`, { score: 5 }).expect(409);
      await call(admin, 'post', `admin/support/${id}/messages`, { body: 'On it' }).expect(201);
      expect(await row(id)).toMatchObject({ status: 'in_progress', assignedAdminId: admin.id, firstResponseAt: expect.any(Date) });
      await act(id, 'wait').expect((r) => expect([200, 201]).toContain(r.status));
      expect((await row(id)).status).toBe('waiting');
      await say('Here you go').expect(201);
      expect(await row(id)).toMatchObject({ status: 'in_progress', waitingSince: null });
      await act(id, 'resolve').expect(400);
      await act(id, 'escalate').expect(400);
      await act(id, 'set_priority').expect(400);
      await act(id, 'escalate', { reason: 'Finance' });
      expect(await row(id)).toMatchObject({ status: 'escalated', priority: 'urgent' });
      await act(id, 'resolve', { resolutionSummary: 'Fixed' });
      expect((await row(id)).status).toBe('resolved');
      await say('thanks').expect(409);
      await act(id, 'start').expect(409);
      await call(admin, 'post', `admin/support/${id}/messages`, { body: 'bye' }).expect(409);
      await call(customer, 'post', `support/tickets/${id}/feedback`, { score: 6 }).expect(400);
      await call(customer, 'post', `support/tickets/${id}/feedback`, { score: 4 }).expect((r) => expect([200, 201]).toContain(r.status));
      await call(customer, 'post', `support/tickets/${id}/feedback`, { score: 1 }).expect(409);
      await call(customer, 'post', `support/tickets/${id}/actions`, { action: 'reopen' });
      expect(await row(id)).toMatchObject({ status: 'open', reopenedCount: 1, resolvedAt: null, satisfactionScore: 4 });
      await act(id, 'resolve', { resolutionSummary: 'Fixed again' });
      await act(id, 'close');
      expect((await row(id)).status).toBe('closed');
    });

    it('does not leave a finished ticket half-changed by assigning, unassigning or a priority', async () => {
      const { id } = await openTicket();
      await act(id, 'resolve', { resolutionSummary: 'Done' });
      await act(id, 'assign', { assignedAdminId: admin.id });
      await act(id, 'unassign');
      expect((await row(id)).status).toBe('resolved');
    });

    it('protects tickets from other users and from admins without the permission', async () => {
      const { id } = await openTicket();
      await call(other, 'get', `support/tickets/${id}`).expect(404);
      await call(other, 'post', `support/tickets/${id}/messages`, { body: 'hi' }).expect(404);
      await call(other, 'post', `support/tickets/${id}/actions`, { action: 'close' }).expect(404);
      await call(customer, 'get', `admin/support/${id}`).expect(403);
      await call(reader, 'get', `admin/support/${id}`).expect(200);
      await act(id, 'assign', {}, reader).expect(403);
      await call(reader, 'post', `admin/support/${id}/ai/draft`, {}).expect(403);
      await act(id, 'assign', { assignedAdminId: reader.id }).expect(400);
      await call(other, 'post', 'support/tickets', { subject: 'Not mine', category: 'booking', description: 'text', bookingId }).expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));
    });

    it('never shows an internal note to the user, or counts it as the first reply', async () => {
      const { id } = await openTicket();
      await call(admin, 'post', `admin/support/${id}/messages`, { body: 'SECRET-NOTE', internalNote: true }).expect(201);
      expect((await row(id)).firstResponseAt).toBeNull();
      for (const path of [`support/tickets/${id}`, `support/tickets/${id}/messages`, 'support/tickets']) {
        expect(JSON.stringify((await call(customer, 'get', path).expect(200)).body)).not.toContain('SECRET-NOTE');
      }
      expect(data(await call(customer, 'get', `support/tickets/${id}`)).messageCount).toBe(1);
      expect(data(await call(customer, 'get', 'support/tickets/unread-count')).unreadCount).toBe(
        await prisma.supportTicketMessage.count({ where: { ticket: { userId: customer.id }, senderRole: 'admin', isInternalNote: false, readAt: null } }),
      );
    });

    it('creates one ticket and one message when a request is repeated', async () => {
      const clientRequestId = `retry-${unique}`;
      const results = await Promise.all(Array.from({ length: 5 }, () => openTicket({ clientRequestId })));
      expect(new Set(results.map((item) => item.id)).size).toBe(1);
      const send = () => call(customer, 'post', `support/tickets/${results[0]?.id}/messages`, { body: 'once', clientMessageId: `msg-${unique}` });
      expect((await Promise.all([send(), send(), send()])).map((r) => r.status)).toEqual([201, 201, 201]);
      expect((await row(results[0]?.id)).messages.filter((item) => item.body === 'once')).toHaveLength(1);
      await call(customer, 'post', 'support/tickets', { subject: 'Different', category: 'booking', description: 'Else', clientRequestId }).expect(409);
    });

    it('lists urgent tickets first and only overdue ones in the overdue view', async () => {
      const low = await openTicket({ priority: 'low', subject: `Sort ${unique} low` });
      const urgent = await openTicket({ priority: 'urgent', subject: `Sort ${unique} urgent` });
      const high = await openTicket({ priority: 'high', subject: `Sort ${unique} high` });
      await prisma.supportTicket.update({ where: { id: Number(high.id) }, data: { createdAt: new Date(Date.now() - 5 * HOUR), slaStartAt: new Date(Date.now() - 5 * HOUR) } });
      const list = async (query: string) => data(await call(admin, 'get', `admin/support?search=${encodeURIComponent(`Sort ${unique}`)}${query}`).expect(200)).items.map((item: Json) => String(item.id));
      expect(await list('')).toEqual([urgent.id, high.id, low.id].map(String));
      expect([...(await list('&limit=1&page=1')), ...(await list('&limit=1&page=2')), ...(await list('&limit=1&page=3'))]).toEqual([urgent.id, high.id, low.id].map(String));
      expect(await list('&view=overdue')).toEqual([String(high.id)]);
    });
  });

  describe('deadlines and queue upkeep', () => {
    const age = (id: string | number, hours: number, extra: Prisma.SupportTicketUncheckedUpdateInput = {}) =>
      prisma.supportTicket.update({ where: { id: Number(id) }, data: { createdAt: new Date(Date.now() - hours * HOUR), slaStartAt: new Date(Date.now() - hours * HOUR), ...extra } });
    const sla = async (id: string | number) => {
      const body = data(await call(admin, 'get', `admin/support?search=TKT-${id}`).expect(200));
      return body.items[0]?.sla as Json | null;
    };

    it('does not count the time spent waiting for the user', async () => {
      const { id } = await openTicket({ priority: 'high' });
      await call(admin, 'post', `admin/support/${id}/messages`, { body: 'Can you send a photo?' }).expect(201);
      await act(id, 'wait');
      await age(id, 72, { firstResponseAt: new Date(Date.now() - 71 * HOUR), waitingSince: new Date(Date.now() - 70 * HOUR) });
      expect(await sla(id)).toBeNull();
      await call(customer, 'post', `support/tickets/${id}/messages`, { body: 'Here' }).expect(201);
      expect(await sla(id)).toMatchObject({ stage: 'solve', state: 'on_track' });
      // Pressing "wait" twice must not lose the first hours of waiting.
      const start = (await row(id)).slaStartAt;
      await act(id, 'wait');
      await prisma.supportTicket.update({ where: { id: Number(id) }, data: { waitingSince: new Date(Date.now() - 10 * HOUR) } });
      await act(id, 'wait');
      await act(id, 'start');
      expect(((await row(id)).slaStartAt.getTime() - start.getTime()) / HOUR).toBeCloseTo(10, 1);
    });

    it('gives a reopened ticket a new deadline', async () => {
      const { id } = await openTicket();
      await call(admin, 'post', `admin/support/${id}/messages`, { body: 'Done' }).expect(201);
      await act(id, 'resolve', { resolutionSummary: 'Done' });
      await age(id, 24 * 30, { resolvedAt: new Date(Date.now() - 24 * 29 * HOUR) });
      await call(customer, 'post', `support/tickets/${id}/actions`, { action: 'reopen' });
      expect((await sla(id))?.state).toBe('on_track');
    });

    it('assigns forgotten tickets, raises old ones, and alerts once', async () => {
      await prisma.supportTicket.updateMany({ where: { status: { in: ['open', 'in_progress'] } }, data: { status: 'closed' } });
      const [old, urgent, fresh] = [await openTicket(), await openTicket({ priority: 'urgent' }), await openTicket()];
      await until(async () => (await row(urgent.id)).insights !== null);
      await age(old.id, 25);
      await age(urgent.id, 2);
      const notified = (id: string) => prisma.taskNotification.count({ where: { entityType: 'support_ticket', entityId: String(id), title: { contains: 'overdue' }, userId: admin.id } });
      await support.runQueueMaintenance();
      expect(await row(old.id)).toMatchObject({ priority: 'high', status: 'in_progress', assignedAdminId: expect.any(Number) });
      expect((await row(fresh.id)).assignedAdminId).toBeNull();
      expect([await notified(old.id), await notified(urgent.id)]).toEqual([1, 1]);
      await support.runQueueMaintenance();
      expect([await notified(old.id), await notified(urgent.id)]).toEqual([1, 1]);
    });
  });

  describe('ticket AI', () => {
    it('sorts a new ticket, but never lowers a priority', async () => {
      gemini = () => triage({ category: 'payment', priority: 'high', sentiment: 'upset' });
      const a = await openTicket({ category: 'other' });
      await until(async () => (await row(a.id)).insights !== null);
      expect(await row(a.id)).toMatchObject({ category: 'payment', priority: 'high', insights: { sentiment: 'upset', changes: ['category:payment', 'priority:high'] } });
      gemini = () => triage({ category: 'payment', priority: 'low' });
      const b = await openTicket({ category: 'technical', priority: 'urgent' });
      await until(async () => (await row(b.id)).insights !== null);
      expect(await row(b.id)).toMatchObject({ category: 'technical', priority: 'urgent' });
    });

    it('does not override a person who picked the ticket up first', async () => {
      let release = () => undefined as void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      gemini = async () => { await gate; return triage({ priority: 'urgent' }); };
      const { id } = await openTicket();
      await act(id, 'assign');
      release();
      await until(async () => (await row(id)).insights !== null);
      expect((await row(id)).priority).toBe('normal');
    });

    it('drafts without internal notes, translates, and says so when it is unavailable', async () => {
      const { id } = await openTicket();
      await until(async () => (await row(id)).insights !== null);
      await call(admin, 'post', `admin/support/${id}/messages`, { body: 'SECRET-NOTE', internalNote: true }).expect(201);
      prompts = [];
      gemini = () => ({ reply: 'Hello, call 0612345678', articles: [], translation: 'Bonjour' });
      expect(data(await call(admin, 'post', `admin/support/${id}/ai/draft`, { points: 'refund approved' }).expect(200)).reply).toBe('Hello, call [number hidden]');
      expect(JSON.stringify(prompts)).not.toContain('SECRET-NOTE');
      expect(prompts[0]?.user).toContain('refund approved');
      expect((await row(id)).messages).toHaveLength(2);
      const message = (await row(id)).messages[0];
      expect(data(await call(reader, 'post', `admin/support/${id}/ai/translate/${message?.id}`, { language: 'fr' }).expect(200)).translation).toBe('Bonjour');
      const elsewhere = await openTicket();
      await call(admin, 'post', `admin/support/${elsewhere.id}/ai/translate/${message?.id}`, { language: 'fr' }).expect(404);
      await call(admin, 'post', `admin/support/${id}/ai/summary`, { language: 'xx' }).expect(400);
      gemini = () => 'broken';
      await call(admin, 'post', `admin/support/${id}/ai/draft`, {}).expect(503);
      await call(admin, 'post', `admin/support/${id}/messages`, { body: 'Still works' }).expect(201);
    });
  });

  describe('chat guard', () => {
    const chat = (user: User, body: string) => call(user, 'post', `conversations/${conversationId}/messages`, { body });

    it('delivers ordinary messages and blocks contact details', async () => {
      await chat(customer, 'See you tomorrow at 10:00').expect(201);
      const response = await chat(customer, 'call 06 12 34 56 78').expect(422);
      expect(JSON.stringify(response.body)).toContain('CHAT_CONTACT_SHARING_BLOCKED');
      expect(await prisma.taskMessage.count({ where: { conversationId, body: { contains: '06 12' } } })).toBe(0);
      expect((await prisma.chatGuardEvent.findFirstOrThrow()).excerpt).toBe('call [number hidden]');
      await chat(other, 'hi').expect((r) => expect([403, 404]).toContain(r.status));
    });

    it('catches a number sent in pieces', async () => {
      await chat(tasker, '0612').expect(201);
      await chat(tasker, '3456').expect(201);
      await chat(tasker, '78').expect(422);
    });

    it('pauses after three strikes, except during a job, and a cleared strike counts no more', async () => {
      for (let index = 0; index < 3; index += 1) await chat(customer, 'add me on whatsapp').expect(422);
      await chat(customer, 'hello').expect(403);
      await prisma.booking.update({ where: { id: bookingId }, data: { status: 'en_route' } });
      await chat(customer, 'I am at the door').expect(201);
      await prisma.booking.update({ where: { id: bookingId }, data: { status: 'confirmed' } });
      await chat(customer, 'hello').expect(403);
      const event = await prisma.chatGuardEvent.findFirstOrThrow();
      await prisma.chatGuardEvent.update({ where: { id: event.id }, data: { upheld: false, reviewedAt: new Date() } });
      await chat(customer, 'hello').expect(201);
    });

    it('delivers unclear messages at once and only flags them', async () => {
      gemini = () => ({ violation: true });
      await chat(customer, 'give me your number').expect(422);
      await chat(customer, 'call me on the way').expect(201);
      await until(async () => (await prisma.chatGuardEvent.count({ where: { action: 'flagged' } })) === 1);
      await chat(customer, 'fine').expect(201);
    });
  });
});
