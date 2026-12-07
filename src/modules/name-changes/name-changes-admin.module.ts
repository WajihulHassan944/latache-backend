import { Module } from '@nestjs/common';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AdminNameChangesService } from './admin-name-changes.service';
import { AdminNameChangesController, NameChangesController } from './name-changes.controller';
import { NameChangesCoreModule } from './name-changes.module';

@Module({
  imports: [AuthModule, AdminAuditModule, NotificationsModule, NameChangesCoreModule],
  controllers: [NameChangesController, AdminNameChangesController],
  providers: [AdminNameChangesService],
})
export class NameChangesModule {}
