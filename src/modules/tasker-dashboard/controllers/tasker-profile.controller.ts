import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Roles, AllowPendingProfile } from '../../../common/decorators/roles.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';
import { RolesGuard } from '../../../common/guards/roles.guard';
import type { User } from '../../../generated/prisma/client';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RequestLocale } from '../../localization/request-locale.decorator';
import type {
  TaskerAvailabilitySlotView,
  TaskerBusinessProfileView,
  TaskerSkillView,
} from '../tasker-dashboard.contracts';
import {
  ActivateTaskerSkillDto,
  AddTaskerAvailabilityDto,
  NumericIdParamDto,
  UpdateTaskerBusinessProfileDto,
  UpdateTaskerSkillDto,
} from '../dto';
import { TaskerProfileService } from '../services/tasker-profile.service';

@ApiTags('12 Tasker Profile & Skills')
@ApiBearerAuth('bearer')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.Tasker)
// A Tasker waiting for approval must see and edit what they entered during
// onboarding (client request, Dec 2026): without this every read came back
// 403 (empty Settings) and Save failed with "Tasker profile is pending
// approval". Suspended/deactivated accounts are still stopped by the identity
// guard, and nothing here makes the Tasker bookable.
@AllowPendingProfile()
@Controller('tasker-dashboard/profile')
export class TaskerProfileController {
  constructor(private readonly profile: TaskerProfileService) {}

  // Common personal fields are intentionally served by GET/PATCH /api/auth/me for every role.

  @Get('business')
  @ApiOperation({ summary: 'Get tasker business/profile visibility information' })
  business(
    @CurrentUser() user: User,
    @RequestLocale() locale: string,
  ): Promise<TaskerBusinessProfileView> {
    return this.profile.business(user.id, locale);
  }

  @Patch('business')
  @ApiOperation({ summary: 'Update tasker business/profile visibility information' })
  updateBusiness(
    @CurrentUser() user: User,
    @Body() dto: UpdateTaskerBusinessProfileDto,
    @RequestLocale() locale: string,
  ): Promise<TaskerBusinessProfileView> {
    return this.profile.updateBusiness(user.id, dto, locale);
  }

  @Get('skills')
  @ApiOperation({
    summary: 'Get the complete service catalogue with tasker skill activation state',
  })
  skills(@CurrentUser() user: User, @RequestLocale() locale: string): Promise<TaskerSkillView[]> {
    return this.profile.listSkills(user.id, locale);
  }

  @Post('skills')
  @ApiOperation({ summary: 'Activate a service skill and set its hourly rate' })
  activateSkill(
    @CurrentUser() user: User,
    @Body() dto: ActivateTaskerSkillDto,
    @RequestLocale() locale: string,
  ): Promise<TaskerSkillView> {
    return this.profile.activateSkill(user.id, dto, locale);
  }

  @Patch('skills/:id')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Service ID of the activated skill.' })
  @ApiOperation({ summary: 'Update an active skill hourly rate' })
  updateSkill(
    @CurrentUser() user: User,
    @Param() params: NumericIdParamDto,
    @Body() dto: UpdateTaskerSkillDto,
    @RequestLocale() locale: string,
  ): Promise<TaskerSkillView> {
    return this.profile.updateSkill(user.id, params.id, dto, locale);
  }

  @Delete('skills/:id')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Service ID of the activated skill.' })
  @ApiOperation({ summary: 'Permanently remove a Tasker skill assignment' })
  @ApiConflictResponse({ description: 'Active bookings still depend on this skill.' })
  deleteSkill(
    @CurrentUser() user: User,
    @Param() params: NumericIdParamDto,
  ): Promise<{ deleted: true; serviceId: string }> {
    return this.profile.deleteSkill(user.id, params.id);
  }

  @Get('availability')
  @ApiOperation({
    summary: "Get the tasker's own upcoming availability calendar",
    description:
      'Returns every future slot on this tasker\'s own calendar, including already-booked ones (isBooked), unlike the public GET /taskers/:id/availability which only exposes open slots.',
  })
  availability(@CurrentUser() user: User): Promise<TaskerAvailabilitySlotView[]> {
    return this.profile.listAvailability(user.id);
  }

  @Post('availability')
  @ApiOperation({
    summary: 'Add new open availability slots to the calendar',
    description:
      'Adds slots without touching onboarding/approval status or any existing slot - unlike POST /taskers/onboarding, this does not put the tasker back into pending_review. Use this to open up new hours once already approved and active.',
  })
  @ApiConflictResponse({ description: 'A requested slot overlaps an existing slot on the same date.' })
  addAvailability(
    @CurrentUser() user: User,
    @Body() dto: AddTaskerAvailabilityDto,
  ): Promise<TaskerAvailabilitySlotView[]> {
    return this.profile.addAvailability(user.id, dto);
  }

  @Delete('availability/:id')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Availability slot ID.' })
  @ApiOperation({ summary: 'Remove an open (unbooked) availability slot' })
  @ApiNotFoundResponse({ description: 'Slot does not exist or does not belong to this tasker.' })
  @ApiConflictResponse({ description: 'This slot is booked or has booking history and cannot be removed.' })
  deleteAvailability(
    @CurrentUser() user: User,
    @Param() params: NumericIdParamDto,
  ): Promise<{ deleted: true; id: string }> {
    return this.profile.deleteAvailability(user.id, params.id);
  }

  @Patch('approval-ack')
  @ApiOperation({
    summary: 'Acknowledge the approval-celebration modal',
    description:
      'Idempotent: once acknowledged, repeat calls return the original timestamp unchanged.',
  })
  acknowledgeApproval(@CurrentUser() user: User): Promise<{ acknowledgedAt: string }> {
    return this.profile.acknowledgeApproval(user.id);
  }

  @Delete()
  @ApiOperation({
    summary: 'Deactivate the tasker account safely',
    description:
      'This is a Tasker-profile lifecycle action, not identity deletion: it deactivates only the Tasker role and revokes Tasker sessions without affecting an enabled Customer profile or erasing financial history. Administrators use the explicit permanent-delete control for eligible accounts.',
  })
  @ApiOkResponse({ description: 'Tasker account deactivated.' })
  @ApiConflictResponse({ description: 'Operational or financial obligations remain.' })
  deactivateAccount(@CurrentUser() user: User): Promise<{ deactivated: true }> {
    return this.profile.deactivateAccount(user.id);
  }
}
