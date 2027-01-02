import { Module } from '@nestjs/common';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { GeminiService } from './gemini.service';
import { KnowledgeService } from './knowledge.service';

/** Shared by the chatbot, the ticket desk and the chat guard. PrismaService and AdminAlertsService come from global modules. */
@Module({ imports: [AdminAuditModule], providers: [GeminiService, KnowledgeService], exports: [GeminiService, KnowledgeService] })
export class GeminiModule {}
