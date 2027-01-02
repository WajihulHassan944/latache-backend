import { GeminiService } from './gemini.service';

const build = (options: { enabled?: boolean; used?: { inputTokens: number; outputTokens: number }; reply?: object; status?: number } = {}) => {
  let row = { requests: 1, inputTokens: BigInt(options.used?.inputTokens ?? 0), outputTokens: BigInt(options.used?.outputTokens ?? 0) };
  const prisma = {
    assistantUsage: {
      findUnique: jest.fn().mockImplementation(() => Promise.resolve(row)),
      upsert: jest.fn().mockImplementation(({ create }) => {
        row = { requests: row.requests + 1, inputTokens: row.inputTokens + BigInt(create.inputTokens), outputTokens: row.outputTokens + BigInt(create.outputTokens) };
        return Promise.resolve(row);
      }),
    },
  };
  const raise = jest.fn();
  const values: Record<string, unknown> = { 'gemini.enabled': options.enabled ?? true, 'gemini.projectId': 'p', 'gemini.model': 'm', 'gemini.embeddingModel': 'e' };
  const service = new GeminiService(
    { get: (key: string, fallback: unknown) => values[key] ?? fallback } as never,
    prisma as never,
    { raise } as never,
  );
  const fetchMock = jest.spyOn(global, 'fetch').mockImplementation((url) =>
    Promise.resolve(
      String(url).includes('metadata.google.internal')
        ? Response.json({ access_token: 'tok', expires_in: 3600 })
        : Response.json(options.reply ?? { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"a":1}' }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 5 } }, { status: options.status ?? 200 }),
    ),
  );
  return { service, prisma, raise, fetchMock };
};
const ask = (service: GeminiService) =>
  service.complete([{ role: 'system', content: 'rules' }, { role: 'user', content: 'hi 0612345678' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'refund?' }], { maxTokens: 50, schema: { type: 'OBJECT' } });

describe('GeminiService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('calls Vertex AI as the service account, without contact details, and counts tokens', async () => {
    const { service, fetchMock, prisma } = build();
    await expect(ask(service)).resolves.toBe('{"a":1}');
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/m:generateContent');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(init.body).not.toContain('0612345678');
    expect(JSON.parse(init.body as string).contents).toHaveLength(1);
    expect(prisma.assistantUsage.upsert.mock.calls[0][0].create).toMatchObject({ inputTokens: 100, outputTokens: 15 });
  });

  it('reuses the access token', async () => {
    const { service, fetchMock } = build();
    await ask(service);
    await ask(service);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('metadata'))).toHaveLength(1);
  });

  it('makes no request when switched off or over budget', async () => {
    for (const options of [{ enabled: false }, { used: { inputTokens: 80_000_000, outputTokens: 0 } }]) {
      const { service, fetchMock } = build(options);
      fetchMock.mockClear();
      await expect(ask(service)).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it('alerts admins once, when the budget is crossed', async () => {
    const { service, raise } = build({ used: { inputTokens: 79_999_950, outputTokens: 0 } });
    await ask(service);
    await ask(service);
    expect(raise).toHaveBeenCalledTimes(1);
  });

  it('returns null on an error, then pauses instead of calling again', async () => {
    const { service, fetchMock } = build({ status: 500 });
    await expect(ask(service)).resolves.toBeNull();
    const calls = fetchMock.mock.calls.length;
    await expect(ask(service)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it('ignores a reply that was cut off or blocked', async () => {
    const { service } = build({ reply: { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"a"' }] } }] } });
    await expect(ask(service)).resolves.toBeNull();
  });
});
