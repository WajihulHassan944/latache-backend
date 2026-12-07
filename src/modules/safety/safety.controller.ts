import { Body, Controller, Get, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permissions } from '../../common/decorators/permissions.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import type { User } from '../../generated/prisma/client';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreateSafetyReportDto, SafetyReportsQueryDto, UpdateSafetyReportDto } from './safety.dto';
import { SafetyService } from './safety.service';

@ApiTags('06 Bookings & Tasks')
@ApiBearerAuth('bearer')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.Customer, UserRole.Tasker)
@Controller('bookings/:bookingId/safety-reports')
export class SafetyController {
  constructor(private readonly safety: SafetyService) {}

  @Post()
  @Throttle({ default: { limit: 5, ttl: 10 * 60_000 } })
  @ApiParam({ name: 'bookingId', type: Number })
  @ApiOperation({
    summary: 'Report a safety issue (SOS) on a booking',
    description:
      'Customer or Tasker of the booking. Allowed while the job is confirmed/arrived/in progress/awaiting approval, and up to 24 h after completion. Raises a critical admin alert and emails the safety team. Location is optional and only sent when the reporter chose to share it.',
  })
  create(
    @CurrentUser() user: User,
    @Param('bookingId', ParseIntPipe) bookingId: number,
    @Body() dto: CreateSafetyReportDto,
  ) {
    return this.safety.create(user.id, bookingId, dto);
  }

  @Get()
  @ApiParam({ name: 'bookingId', type: Number })
  @ApiOperation({ summary: 'My safety reports on this booking, and whether a new one can be sent now' })
  listMine(@CurrentUser() user: User, @Param('bookingId', ParseIntPipe) bookingId: number) {
    return this.safety.listMine(user.id, bookingId);
  }
}

@ApiTags('69 Safety reports (admin)')
@ApiBearerAuth('bearer')
@UseGuards(AdminAuthGuard, PermissionsGuard)
@Controller('admin/safety-reports')
export class SafetyAdminController {
  constructor(private readonly safety: SafetyService) {}

  @Get()
  @Permissions('safety.read')
  @ApiOperation({ summary: 'Safety reports, newest first, with per-status counts' })
  list(@Query() query: SafetyReportsQueryDto) {
    return this.safety.list(query);
  }

  @Get(':id')
  @Permissions('safety.read')
  @ApiParam({ name: 'id', type: String })
  get(@Param('id') id: string) {
    return this.safety.get(id);
  }

  @Patch(':id')
  @Permissions('safety.manage')
  @ApiParam({ name: 'id', type: String })
  @ApiOperation({ summary: 'Acknowledge / resolve / reopen a report and keep an internal note (audit logged)' })
  update(@CurrentUser() admin: User, @Param('id') id: string, @Body() dto: UpdateSafetyReportDto) {
    return this.safety.update(admin.id, id, dto);
  }
}
