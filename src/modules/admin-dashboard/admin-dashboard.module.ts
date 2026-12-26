import { Module } from '@nestjs/common';
import { TaskerDashboardModule } from '../tasker-dashboard/tasker-dashboard.module';
import { TaskerDepositsModule } from '../tasker-deposits/tasker-deposits.module';
import { TrustBadgesModule } from '../taskers/trust-badges.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AdminAuditModule } from '../admin-audit/admin-audit.module';
import { PaymentsModule } from '../payments/payments.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { AdminAnalyticsController } from './controllers/admin-analytics.controller';
import { AdminCustomersController } from './controllers/admin-customers.controller';
import { AdminTaskersController } from './controllers/admin-taskers.controller';
import { AdminBookingsController } from './controllers/admin-bookings.controller';
import { AdminDisputesController } from './controllers/admin-disputes.controller';
import { AdminReviewsController } from './controllers/admin-reviews.controller';
import { AdminProfile360Controller } from './controllers/admin-profile-360.controller';
import { AdminProfile360Service } from './services/admin-profile-360.service';
import { AdminAnalyticsService } from './services/admin-analytics.service';
import { AdminCustomersService } from './services/admin-customers.service';
import { AdminTaskersService } from './services/admin-taskers.service';
import { AdminBookingsService } from './services/admin-bookings.service';
import { AdminDisputesService } from './services/admin-disputes.service';
import { AdminReviewsService } from './services/admin-reviews.service';
import { AdminAnalyticsCacheInterceptor } from './admin-analytics-cache.interceptor';
import { AccountDeletionModule } from '../account-deletion/account-deletion.module';
import { ConversationsModule } from '../conversations/conversations.module';
import { DisputesModule } from '../disputes/disputes.module';
import { ReferralsModule } from '../referrals/referrals.module';
import { PlatformSettingsModule } from '../platform-settings/platform-settings.module';

@Module({
  imports: [
    TaskerDashboardModule,
    TaskerDepositsModule,
    TrustBadgesModule,
    AuthModule,
    NotificationsModule,
    AdminAuditModule,
    PaymentsModule,
    RealtimeModule,
    AccountDeletionModule,
    DisputesModule,
    ConversationsModule,
    ReferralsModule,
    PlatformSettingsModule,
  ],
  controllers: [
    AdminAnalyticsController,
    AdminCustomersController,
    AdminTaskersController,
    AdminBookingsController,
    AdminDisputesController,
    AdminReviewsController,
    AdminProfile360Controller,
  ],
  providers: [
    AdminAnalyticsService,
    AdminCustomersService,
    AdminTaskersService,
    AdminBookingsService,
    AdminDisputesService,
    AdminReviewsService,
    AdminProfile360Service,
    AdminAnalyticsCacheInterceptor,
  ],
  exports: [AdminCustomersService],
})
export class AdminDashboardModule {}
