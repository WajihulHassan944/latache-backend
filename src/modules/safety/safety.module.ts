import { Module } from '@nestjs/common';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { AuthModule } from '../auth/auth.module';
import { MailModule } from '../mail/mail.module';
import { SafetyAdminController, SafetyController } from './safety.controller';
import { SafetyService } from './safety.service';

/** "Report a safety issue" (SOS) during a job. AdminAlertsModule is global. */
@Module({
  imports: [AuthModule, AdminAuditModule, MailModule],
  controllers: [SafetyController, SafetyAdminController],
  providers: [SafetyService],
})
export class SafetyModule {}
