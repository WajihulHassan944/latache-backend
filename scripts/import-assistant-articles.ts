/**
 * Copies the website's published FAQ into the support assistant's help articles.
 *
 *   DATABASE_URL=... npx tsx scripts/import-assistant-articles.ts
 *
 * Safe to run again: an article with the same title is updated, others are left alone.
 * Afterwards call POST /admin/assistant/articles/reindex so the assistant can search them.
 */
import 'dotenv/config';
import { join } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

interface FaqCategory {
  title: string;
  articles: { question: string; answer: string }[];
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

const faqData = join(__dirname, '../frontend/apps/web/features/public-faq/data');

async function run(): Promise<void> {
  const groups = [
    { file: 'faq-categories.data.ts', name: 'faqCategories', audience: 'all', prefix: 'FAQ' },
    { file: 'tasker-faq-categories.data.ts', name: 'TASKER_LITERAL_CATEGORIES', audience: 'tasker', prefix: 'Tasker FAQ' },
  ];
  let count = 0;
  for (const group of groups) {
    const data = (await import(join(faqData, group.file))) as Record<string, FaqCategory[] | undefined>;
    const categories = data[group.name];
    if (!categories) throw new Error(`${group.name} not found in ${group.file}`);
    for (const category of categories) {
      const title = `${group.prefix}: ${category.title}`;
      const body = category.articles
        .map((item) => `${item.question}\n${item.answer}`)
        .join('\n\n');
      const values = { title, body, audience: group.audience, isPublished: true };
      const existing = await prisma.assistantArticle.findFirst({ where: { title }, select: { id: true } });
      if (existing) await prisma.assistantArticle.update({ where: { id: existing.id }, data: values });
      else await prisma.assistantArticle.create({ data: values });
      count += 1;
    }
  }
  console.info(`${count} articles saved. Now run the reindex endpoint.`);
}

run()
  .finally(() => prisma.$disconnect())
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
