import { Module } from '@nestjs/common';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { AuthModule } from '../auth/auth.module';
import { SupportModule } from '../support/support.module';
import { AdminAssistantController, AdminAssistantReportController, AssistantController } from './assistant.controller';
import { AssistantService } from './assistant.service';
import { AssistantInsightsService } from './assistant-insights.service';
import { GeminiModule } from './gemini.module';

@Module({
  imports: [AuthModule, AdminAuditModule, GeminiModule, SupportModule],
  controllers: [AssistantController, AdminAssistantController, AdminAssistantReportController],
  providers: [AssistantService, AssistantInsightsService],
})
export class AssistantModule {}
