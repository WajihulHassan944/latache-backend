import { Module } from '@nestjs/common';
import { TrustBadgesService } from './trust-badges.service';

/** Standalone so the admin module and the job runner can use it without importing all of TaskersModule. */
@Module({
  providers: [TrustBadgesService],
  exports: [TrustBadgesService],
})
export class TrustBadgesModule {}
