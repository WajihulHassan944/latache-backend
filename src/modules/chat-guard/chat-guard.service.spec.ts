import { ChatGuardService } from './chat-guard.service';

const build = (options: { strikes?: number[]; jobUnderWay?: boolean; recent?: string[]; model?: string | null } = {}) => {
  const strikes = [...(options.strikes ?? [0, 1])];
  const create = jest.fn().mockResolvedValue({});
  const prisma = {
    chatGuardEvent: { count: jest.fn().mockImplementation(() => Promise.resolve(strikes.shift() ?? 0)), create },
    booking: { findFirst: jest.fn().mockResolvedValue(options.jobUnderWay ? { id: 1 } : null) },
    taskMessage: { findMany: jest.fn().mockResolvedValue((options.recent ?? []).map((body) => ({ body }))) },
  };
  const raise = jest.fn().mockResolvedValue(undefined);
  const complete = jest.fn().mockResolvedValue(options.model ?? null);
  const guard = new ChatGuardService(
    prisma as never,
    { get: (_key: string, fallback: unknown) => fallback } as never,
    { complete } as never,
    { raise } as never,
    { record: jest.fn() } as never,
  );
  const send = (body: string | null) => guard.assertAllowed({ id: 7, role: 'customer' }, 'conv', body);
  return { send, create, raise, complete };
};

describe('ChatGuardService', () => {
  it('delivers ordinary messages without calling the model', async () => {
    const { send, create, complete } = build();
    await expect(send('See you at 10:30, I will pay cash')).resolves.toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it('blocks a phone number, stores it masked and says how many attempts are left', async () => {
    const { send, create } = build();
    await expect(send('call 0612345678')).rejects.toMatchObject({
      response: { code: 'CHAT_CONTACT_SHARING_BLOCKED', categories: ['phone'], attemptsLeft: 2 },
    });
    expect(create.mock.calls[0][0].data.excerpt).toBe('call [number hidden]');
  });

  it('joins a number split over several messages', async () => {
    const { send } = build({ recent: ['3456', '0612'] });
    await expect(send('78')).rejects.toMatchObject({ response: { categories: ['phone'] } });
  });

  it('alerts admins once when the limit is reached', async () => {
    const { send, raise } = build({ strikes: [2, 3] });
    await expect(send('me@gmail.com')).rejects.toMatchObject({ response: { attemptsLeft: 0 } });
    expect(raise).toHaveBeenCalledTimes(1);
  });

  it('pauses sending after the limit, except while a job is under way', async () => {
    await expect(build({ strikes: [3] }).send('hello')).rejects.toMatchObject({ response: { code: 'CHAT_RESTRICTED' } });
    await expect(build({ strikes: [3], jobUnderWay: true }).send('hello')).resolves.toBeUndefined();
  });

  it('delivers an unclear message and only flags it when the model agrees', async () => {
    const flagged = build({ model: '{"violation":true}' });
    await flagged.send('call me on the way');
    await new Promise(setImmediate);
    expect(flagged.create.mock.calls[0][0].data).toMatchObject({ action: 'flagged', source: 'model' });

    const broken = build({ model: 'not json' });
    await broken.send('call me on the way');
    await new Promise(setImmediate);
    expect(broken.create).not.toHaveBeenCalled();
  });
});
