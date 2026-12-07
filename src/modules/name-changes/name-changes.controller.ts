import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permissions } from '../../common/decorators/permissions.decorator';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import type { User } from '../../generated/prisma/client';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminNameChangesService } from './admin-name-changes.service';
import { NameChangesService } from './name-changes.service';

export class NameChangeListQueryDto {
  @ApiPropertyOptional({ enum: ['pending', 'approved', 'rejected', 'cancelled', 'superseded'] })
  @IsOptional()
  @IsIn(['pending', 'approved', 'rejected', 'cancelled', 'superseded'])
  status?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  userId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;
}

export class NameChangeDecisionDto {
  @ApiPropertyOptional({ maxLength: 1000, description: 'Shown to the Tasker when rejecting.' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  note?: string;
}

@ApiTags('Name changes')
@ApiBearerAuth('bearer')
@UseGuards(JwtAuthGuard)
@Controller('me/name-change')
export class NameChangesController {
  constructor(private readonly nameChanges: NameChangesService) {}

  @Get()
  @ApiOperation({ summary: 'My pending name change request (approved Taskers), or null' })
  async pending(@CurrentUser() user: User) {
    return { pending: await this.nameChanges.pendingFor(user.id) };
  }

  @Delete()
  @ApiOperation({ summary: 'Withdraw my pending name change request' })
  async cancel(@CurrentUser() user: User) {
    await this.nameChanges.cancelPending(user.id);
    return { pending: null };
  }
}

@ApiTags('Admin - Name changes')
@ApiBearerAuth('bearer')
@UseGuards(AdminAuthGuard, PermissionsGuard)
@Controller('admin/name-change-requests')
export class AdminNameChangesController {
  constructor(private readonly admin: AdminNameChangesService) {}

  @Get()
  @Permissions('taskers.read')
  @ApiOperation({ summary: 'Tasker name change requests (filter by status / user)' })
  list(@Query() query: NameChangeListQueryDto) {
    return this.admin.list(query);
  }

  @Post(':id/approve')
  @Permissions('taskers.manage')
  @ApiOperation({ summary: 'Approve: the new name goes live and the Tasker is notified' })
  approve(@CurrentUser() actor: User, @Param('id') id: string, @Body() dto: NameChangeDecisionDto) {
    return this.admin.decide(actor, id, 'approve', dto.note);
  }

  @Post(':id/reject')
  @Permissions('taskers.manage')
  @ApiOperation({ summary: 'Reject: the old name stays; the Tasker is told why' })
  reject(@CurrentUser() actor: User, @Param('id') id: string, @Body() dto: NameChangeDecisionDto) {
    return this.admin.decide(actor, id, 'reject', dto.note);
  }
}
