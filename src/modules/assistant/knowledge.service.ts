import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import type { User } from '../../generated/prisma/client';
import { AdminAuditService } from '../admin-audit/admin-audit.service';
import type { SaveArticleDto } from './assistant.dto';
import { chunkText, rankChunks, type KnowledgeChunk } from './knowledge.util';
import { GeminiService } from './gemini.service';

const CACHE_MS = 60_000;
/**
 * Up to this many characters (about 8k tokens) the model gets every article. Search can miss
 * Darija written in Latin letters, so it is only used once the articles no longer fit.
 */
const SEND_ALL_BELOW = 32_000;
type CachedChunk = KnowledgeChunk & { audience: string; embeddingModel: string | null };

/** The assistant's knowledge base (RAG): admin-written articles, split and embedded for search. */
@Injectable()
export class KnowledgeService {
  private cache: { at: number; chunks: CachedChunk[] } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: GeminiService,
    private readonly audit: AdminAuditService,
  ) {}

  async search(question: string, role: string): Promise<KnowledgeChunk[]> {
    const visible = (await this.chunks()).filter((chunk) => chunk.audience === 'all' || chunk.audience === role);
    if (visible.reduce((total, chunk) => total + chunk.content.length, 0) <= SEND_ALL_BELOW) return visible;
    const vectors = await this.llm.embed([question], 'question');
    // Vectors from another model are not comparable; those chunks still match on words.
    const comparable = visible.map((chunk) => (chunk.embeddingModel === this.llm.embeddingModel ? chunk : { ...chunk, embedding: [] }));
    return rankChunks(question, vectors?.[0] ?? null, comparable);
  }

  async list() {
    const articles = await this.prisma.assistantArticle.findMany({
      orderBy: { updatedAt: 'desc' },
      include: { chunks: { select: { embeddingModel: true } } },
    });
    return articles.map(({ chunks, ...article }) => ({
      ...article,
      chunkCount: chunks.length,
      semanticSearchReady: chunks.length > 0 && chunks.every((chunk) => chunk.embeddingModel === this.llm.embeddingModel),
    }));
  }

  async save(actor: Pick<User, 'id'>, dto: SaveArticleDto, id?: string) {
    if (id && !(await this.prisma.assistantArticle.findUnique({ where: { id }, select: { id: true } }))) {
      throw new NotFoundException('Article not found');
    }
    const rows = await this.buildChunks(dto.title, dto.body);
    const data = { title: dto.title, body: dto.body, audience: dto.audience, isPublished: dto.isPublished, updatedById: actor.id };
    const article = await this.prisma.$transaction(async (transaction) => {
      const saved = id
        ? await transaction.assistantArticle.update({ where: { id }, data })
        : await transaction.assistantArticle.create({ data });
      await transaction.assistantChunk.deleteMany({ where: { articleId: saved.id } });
      await transaction.assistantChunk.createMany({ data: rows.map((row) => ({ ...row, articleId: saved.id })) });
      await this.audit.record(
        { actorId: actor.id, action: 'assistant_article_saved', entityType: 'assistant_article', entityId: saved.id, metadata: { isPublished: dto.isPublished } },
        transaction,
      );
      return saved;
    });
    this.cache = null;
    return article;
  }

  async remove(actor: Pick<User, 'id'>, id: string) {
    const { count } = await this.prisma.assistantArticle.deleteMany({ where: { id } });
    if (count === 0) throw new NotFoundException('Article not found');
    await this.audit.record({ actorId: actor.id, action: 'assistant_article_deleted', entityType: 'assistant_article', entityId: id });
    this.cache = null;
    return { deleted: true };
  }

  /** Needed once after Gemini is first switched on, or its model changes. */
  async reindex() {
    const articles = await this.prisma.assistantArticle.findMany({ select: { id: true, title: true, body: true } });
    let embedded = 0;
    for (const article of articles) {
      const rows = await this.buildChunks(article.title, article.body);
      await this.prisma.$transaction([
        this.prisma.assistantChunk.deleteMany({ where: { articleId: article.id } }),
        this.prisma.assistantChunk.createMany({ data: rows.map((row) => ({ ...row, articleId: article.id })) }),
      ]);
      if (rows.length > 0 && rows.every((row) => row.embeddingModel)) embedded += 1;
    }
    this.cache = null;
    return { articles: articles.length, embedded };
  }

  private async buildChunks(title: string, body: string) {
    const contents = chunkText(body);
    const vectors = await this.llm.embed(contents.map((content) => `${title}\n${content}`), 'article');
    return contents.map((content, position) => ({
      position,
      content,
      embedding: vectors?.[position] ?? [],
      embeddingModel: vectors ? this.llm.embeddingModel : null,
    }));
  }

  private async chunks(): Promise<CachedChunk[]> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.chunks;
    const rows = await this.prisma.assistantChunk.findMany({
      where: { article: { isPublished: true } },
      include: { article: { select: { title: true, audience: true } } },
      orderBy: [{ articleId: 'asc' }, { position: 'asc' }],
    });
    const chunks = rows.map((row) => ({
      articleId: row.articleId,
      title: row.article.title,
      audience: row.article.audience,
      content: row.content,
      embedding: row.embedding,
      embeddingModel: row.embeddingModel,
    }));
    this.cache = { at: Date.now(), chunks };
    return chunks;
  }
}
