import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../database/prisma.service';
import { AdminAlertsService } from '../admin-alerts/admin-alerts.service';
import { maskContacts } from '../chat-guard/contact-guard.util';

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface CompletionOptions {
  maxTokens: number;
  timeoutMs?: number;
  /** A little thinking costs about a second and gives clearly better answers in Darija. */
  thinking?: 'MINIMAL' | 'LOW';
  /** Vertex AI schema (upper-case types) the reply must follow. */
  schema: Record<string, unknown>;
}

interface GenerateResponse {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

interface EmbedResponse {
  predictions?: { embeddings?: { values?: number[]; statistics?: { token_count?: number } } }[];
}

const TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const COOL_DOWN_MS = 15_000;
const EMBEDDING_DIMENSIONS = 768;
const EMBEDDING_PARALLEL = 4;

/**
 * Gemini on Vertex AI, authenticated as the server's own service account (no API key).
 * Every method returns null on failure or once the monthly budget is used up: callers
 * always have a non-AI path, and chat must not depend on Gemini.
 */
@Injectable()
export class GeminiService {
  private readonly logger = new Logger(GeminiService.name);
  private readonly pausedUntil = new Map<string, number>();
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly alerts: AdminAlertsService,
  ) {}

  get enabled(): boolean {
    return this.config.get<boolean>('gemini.enabled', false);
  }

  get embeddingModel(): string {
    return `${this.config.get<string>('gemini.embeddingModel', '')}@${EMBEDDING_DIMENSIONS}`;
  }

  async complete(messages: LlmMessage[], options: CompletionOptions): Promise<string | null> {
    if (!(await this.withinBudget())) return null;
    const system = messages.filter((message) => message.role === 'system').map((message) => message.content);
    // Sent as one user turn: replayed model turns would need Gemini's thought signatures.
    // Contact, card and bank numbers never leave the platform.
    const turns = messages.filter((message) => message.role !== 'system');
    const text = turns
      .map((message, index) => {
        const content = maskContacts(message.content);
        if (turns.length === 1) return content;
        const label = message.role === 'assistant' ? 'Assistant' : 'User';
        return index === turns.length - 1 ? `Reply to this message:\n${label}: ${content}` : `${label}: ${content}`;
      })
      .join('\n\n');
    const response = await this.post<GenerateResponse>(
      this.config.get<string>('gemini.location', 'global'),
      `${this.config.get<string>('gemini.model', '')}:generateContent`,
      {
        systemInstruction: { parts: [{ text: system.join('\n\n') }] },
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: {
          maxOutputTokens: options.maxTokens,
          responseMimeType: 'application/json',
          responseSchema: options.schema,
          thinkingConfig: { thinkingLevel: options.thinking ?? 'MINIMAL' },
        },
      },
      options.timeoutMs ?? this.config.get<number>('gemini.timeoutMs', 20_000),
    );
    if (!response) return null;
    const usage = response.usageMetadata;
    await this.recordUsage(usage?.promptTokenCount ?? 0, (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0));
    const candidate = response.candidates?.[0];
    if (candidate?.finishReason && candidate.finishReason !== 'STOP') return null;
    return (
      candidate?.content?.parts
        ?.filter((part) => !part.thought)
        .map((part) => part.text ?? '')
        .join('')
        .trim() || null
    );
  }

  /** Google documents one text per request for this model, so a few requests run side by side. */
  async embed(texts: string[], purpose: 'question' | 'article'): Promise<number[][] | null> {
    if (texts.length === 0 || !(await this.withinBudget())) return null;
    const vectors: number[][] = [];
    let tokens = 0;
    for (let start = 0; start < texts.length; start += EMBEDDING_PARALLEL) {
      const responses = await Promise.all(
        texts.slice(start, start + EMBEDDING_PARALLEL).map((content) =>
          this.post<EmbedResponse>(
            this.config.get<string>('gemini.embeddingLocation', 'us-central1'),
            `${this.config.get<string>('gemini.embeddingModel', '')}:predict`,
            {
              instances: [{ content: maskContacts(content), task_type: purpose === 'question' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT' }],
              parameters: { autoTruncate: true, outputDimensionality: EMBEDDING_DIMENSIONS },
            },
            5_000,
          ),
        ),
      );
      for (const response of responses) {
        const embedding = response?.predictions?.[0]?.embeddings;
        tokens += embedding?.statistics?.token_count ?? 0;
        if (embedding?.values?.length) vectors.push(embedding.values);
      }
    }
    await this.recordUsage(tokens, 0);
    return vectors.length === texts.length ? vectors : null;
  }

  /** This calendar month (UTC) against the budget, for the admin panel. */
  async usage() {
    const month = this.month();
    const row = await this.prisma.assistantUsage.findUnique({ where: { month } });
    const inputTokens = Number(row?.inputTokens ?? 0);
    const outputTokens = Number(row?.outputTokens ?? 0);
    const budgetUsd = this.budget();
    const estimatedCostUsd = this.cost(inputTokens, outputTokens);
    return {
      enabled: this.enabled,
      month,
      requests: row?.requests ?? 0,
      inputTokens,
      outputTokens,
      estimatedCostUsd: Math.round(estimatedCostUsd * 100) / 100,
      budgetUsd,
      budgetReached: estimatedCostUsd >= budgetUsd,
    };
  }

  private async withinBudget(): Promise<boolean> {
    return this.enabled && !(await this.usage()).budgetReached;
  }

  private async recordUsage(input: number, output: number): Promise<void> {
    const month = this.month();
    const row = await this.prisma.assistantUsage.upsert({
      where: { month },
      create: { month, requests: 1, inputTokens: input, outputTokens: output },
      update: { requests: { increment: 1 }, inputTokens: { increment: input }, outputTokens: { increment: output } },
    });
    const after = this.cost(Number(row.inputTokens), Number(row.outputTokens));
    if (after >= this.budget() && after - this.cost(input, output) < this.budget()) {
      await this.alerts.raise({
        type: 'assistant_budget_reached',
        severity: 'warning',
        title: 'AI assistant budget for this month is used up',
        body: `About $${after.toFixed(2)} of $${this.budget()} was used. New assistant chats go straight to the support team until next month.`,
      });
    }
  }

  private cost(input: number, output: number): number {
    return (
      (input * this.config.get<number>('gemini.inputPricePerMillion', 0.25) +
        output * this.config.get<number>('gemini.outputPricePerMillion', 1.5)) /
      1_000_000
    );
  }

  private budget(): number {
    return this.config.get<number>('gemini.monthlyBudgetUsd', 20);
  }

  private month(): string {
    return new Date().toISOString().slice(0, 7);
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now()) return this.token.value;
    const response = await fetch(TOKEN_URL, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(3_000) });
    if (!response.ok) throw new Error(`service account token: HTTP ${response.status}`);
    const body = (await response.json()) as { access_token: string; expires_in: number };
    this.token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in - 60) * 1_000 };
    return body.access_token;
  }

  private async post<T>(location: string, call: string, body: unknown, timeoutMs: number): Promise<T | null> {
    // After a failure, skip this model briefly so users do not each wait for a timeout.
    if ((this.pausedUntil.get(call) ?? 0) > Date.now()) return null;
    const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
    const project = this.config.get<string>('gemini.projectId', '');
    try {
      const response = await fetch(
        `https://${host}/v1/projects/${project}/locations/${location}/publishers/google/models/${call}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await this.accessToken()}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
      return (await response.json()) as T;
    } catch (error) {
      this.pausedUntil.set(call, Date.now() + COOL_DOWN_MS);
      this.logger.warn(`Gemini request ${call} failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
}
