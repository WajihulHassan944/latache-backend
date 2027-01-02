import { Module } from '@nestjs/common';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { GeminiModule } from '../assistant/gemini.module';
import { AuthModule } from '../auth/auth.module';
import { AdminChatGuardController } from './admin-chat-guard.controller';
import { ChatGuardService } from './chat-guard.service';

/** AdminAlertsModule is global. */
@Module({
  imports: [AuthModule, AdminAuditModule, GeminiModule],
  controllers: [AdminChatGuardController],
  providers: [ChatGuardService],
  exports: [ChatGuardService],
})
export class ChatGuardModule {}
