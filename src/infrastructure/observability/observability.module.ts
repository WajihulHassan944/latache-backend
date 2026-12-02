import { Global, Module } from '@nestjs/common';
import { PerformanceMetricsService } from './performance-metrics.service';
import { RequestLoggingInterceptor } from './request-logging.interceptor';
import { SystemLogService } from './system-log.service';

@Global()
@Module({
  providers: [PerformanceMetricsService, RequestLoggingInterceptor, SystemLogService],
  exports: [PerformanceMetricsService, RequestLoggingInterceptor, SystemLogService],
})
export class ObservabilityModule {}
