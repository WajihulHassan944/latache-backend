import { Module } from '@nestjs/common';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { AuthModule } from '../auth/auth.module';
import { AdminSearchService } from './admin-search.service';
import { SystemAdminController } from './system-admin.controller';
import { SystemAdminService } from './system-admin.service';
import { SystemLogsService } from './system-logs.service';

// PerformanceJobsService comes from the @Global() PerformanceJobsModule.
@Module({
  imports: [AuthModule, AdminAuditModule],
  controllers: [SystemAdminController],
  providers: [SystemAdminService, SystemLogsService, AdminSearchService],
})
export class SystemAdminModule {}
