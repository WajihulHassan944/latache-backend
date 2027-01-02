import { Module } from '@nestjs/common';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { GeminiModule } from '../assistant/gemini.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PlatformSettingsModule } from '../platform-settings/platform-settings.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { UploadsModule } from '../uploads/uploads.module';
import { AdminSupportController } from './admin-support.controller';
import { SupportAppealsController } from './support-appeals.controller';
import { SupportController } from './support.controller';
import { SupportService } from './support.service';
import { AdminSavedRepliesController, AdminTicketAiController } from './admin-support-tools.controller';
import { TicketAiService } from './ticket-ai.service';

@Module({
  imports: [
    AuthModule,
    NotificationsModule,
    AdminAuditModule,
    PlatformSettingsModule,
    RealtimeModule,
    UploadsModule,
    GeminiModule,
  ],
  controllers: [SupportController, AdminSupportController, SupportAppealsController, AdminTicketAiController, AdminSavedRepliesController],
  providers: [SupportService, TicketAiService],
  exports: [SupportService],
})
export class SupportModule {}
