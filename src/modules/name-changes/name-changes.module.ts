import { Module } from '@nestjs/common';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';

import { NameChangesService } from './name-changes.service';

/** Core rule, used by the profile update paths (auth /me, Tasker profile). AdminAlertsModule is global. */
@Module({
  imports: [AdminAuditModule],
  providers: [NameChangesService],
  exports: [NameChangesService],
})
export class NameChangesCoreModule {}
