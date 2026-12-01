import { Global, Module } from '@nestjs/common';
import { RealtimeModule } from '../../modules/realtime/realtime.module';
import { TaskerFinanceModule } from '../../modules/tasker-finance/tasker-finance.module';
import { PerformanceJobsService } from './performance-jobs.service';
import { AccountDeletionModule } from '../../modules/account-deletion/account-deletion.module';
import { BookingsModule } from '../../modules/bookings/bookings.module';
import { ReferralsModule } from '../../modules/referrals/referrals.module';
import { DisputesModule } from '../../modules/disputes/disputes.module';
import { EliteProgramModule } from '../../modules/elite-program/elite-program.module';
import { TaskerPlansModule } from '../../modules/tasker-plans/tasker-plans.module';
import { PaymentsModule } from '../../modules/payments/payments.module';
import { NotificationsModule } from '../../modules/notifications/notifications.module';
import { FcmModule } from '../../modules/fcm/fcm.module';
import { GuestModule } from '../../modules/guest/guest.module';
import { AdminDashboardModule } from '../../modules/admin-dashboard/admin-dashboard.module';
import { SupportModule } from '../../modules/support/support.module';
import { AccountingModule } from '../../modules/accounting/accounting.module';
import { TrustBadgesModule } from '../../modules/taskers/trust-badges.module';
import { InvoicesModule } from '../../modules/invoices/invoices.module';

@Global()
@Module({
  imports: [
    TaskerFinanceModule,
    RealtimeModule,
    AccountDeletionModule,
    BookingsModule,
    ReferralsModule,
    DisputesModule,
    EliteProgramModule,
    TaskerPlansModule,
    PaymentsModule,
    NotificationsModule,
    FcmModule,
    GuestModule,
    AdminDashboardModule,
    InvoicesModule,
    AccountingModule,
    SupportModule,
    TrustBadgesModule,
  ],
  providers: [PerformanceJobsService],
  exports: [PerformanceJobsService],
})
export class PerformanceJobsModule {}
