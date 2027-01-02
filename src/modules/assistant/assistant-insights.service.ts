import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { maskContacts } from '../chat-guard/contact-guard.util';

const MAX_GAPS = 15;

/** How the chatbot is doing, and what to write next in the knowledge base. */
@Injectable()
export class AssistantInsightsService {
  constructor(private readonly prisma: PrismaService) {}

  async report(days: number) {
    const createdAt = { gte: new Date(Date.now() - days * 86_400_000) };
    const [chats, handedOver, answers, helpful, notHelpful, gaps] = await Promise.all([
      this.prisma.assistantSession.count({ where: { createdAt, messages: { some: {} } } }),
      this.prisma.assistantSession.count({ where: { createdAt, status: 'handed_over', messages: { some: {} } } }),
      this.prisma.assistantMessage.aggregate({ where: { createdAt, role: 'assistant' }, _count: { _all: true }, _avg: { latencyMs: true } }),
      this.prisma.assistantMessage.count({ where: { createdAt, helpful: true } }),
      this.prisma.assistantMessage.count({ where: { createdAt, helpful: false } }),
      // Either no article covered the question, or the user said the answer did not help.
      this.prisma.assistantMessage.findMany({
        where: { createdAt, role: 'assistant', OR: [{ helpful: false }, { needsHuman: true, articleIds: { isEmpty: true } }] },
        orderBy: { createdAt: 'desc' },
        take: 60,
        select: { sessionId: true, content: true, helpful: true, createdAt: true, session: { select: { userRole: true } } },
      }),
    ]);
    const questions = await this.prisma.assistantMessage.findMany({
      where: { role: 'user', sessionId: { in: [...new Set(gaps.map((gap) => gap.sessionId))] } },
      orderBy: { createdAt: 'desc' },
      select: { sessionId: true, content: true, createdAt: true },
    });
    const unanswered = new Map<string, { question: string; answer: string; reason: string; role: string; askedAt: string; times: number }>();
    for (const gap of gaps) {
      const question = questions.find((item) => item.sessionId === gap.sessionId && item.createdAt <= gap.createdAt)?.content.trim();
      if (!question) continue;
      const key = question.toLowerCase();
      const known = unanswered.get(key);
      if (known) known.times += 1;
      else {
        unanswered.set(key, {
          question: maskContacts(question).slice(0, 300),
          answer: gap.content.slice(0, 300),
          reason: gap.helpful === false ? 'not_helpful' : 'no_article',
          role: gap.session.userRole,
          askedAt: gap.createdAt.toISOString(),
          times: 1,
        });
      }
    }
    return {
      days,
      chats,
      handedOver,
      withoutPersonPercent: chats ? Math.round(((chats - handedOver) / chats) * 100) : null,
      answers: answers._count._all,
      averageSeconds: answers._avg.latencyMs === null ? null : Math.round(answers._avg.latencyMs / 100) / 10,
      helpful,
      notHelpful,
      unanswered: [...unanswered.values()].slice(0, MAX_GAPS),
    };
  }
}
