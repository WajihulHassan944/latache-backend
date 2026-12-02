import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Permissions } from '../../../common/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import type { User } from '../../../generated/prisma/client';
import { AdminAuthGuard } from '../../auth/guards/admin-auth.guard';
import {
  AdminDateRangeQueryDto,
  AdminTaskerProfileUpdateDto,
  AdminUserModerationDto,
  ListAdminTaskersDto,
  TaskerVerificationActionDto,
} from '../dto';
import { AdminAnalyticsService } from '../services/admin-analytics.service';
import { AdminTaskersService } from '../services/admin-taskers.service';
import { PermanentDeleteDto } from '../../account-deletion/dto/permanent-delete.dto';
import { AdminTrustBadgesUpdateDto } from '../dto/admin-trust-badges.dto';
import { TaskerProfileService } from '../../tasker-dashboard/services/tasker-profile.service';
import { AddTaskerAvailabilityDto } from '../../tasker-dashboard/dto/tasker-availability.dto';

@ApiTags('54 Admin - Dashboard Taskers')
@ApiBearerAuth('bearer')
@ApiUnauthorizedResponse({ description: 'A valid active administrator session is required.' })
@ApiForbiddenResponse({ description: 'The administrator lacks the required permission.' })
@UseGuards(AdminAuthGuard, PermissionsGuard)
@Controller('admin/taskers')
export class AdminTaskersController {
  constructor(
    private readonly taskers: AdminTaskersService,
    private readonly analytics: AdminAnalyticsService,
    private readonly taskerProfiles: TaskerProfileService,
  ) {}

  @Get(':id/availability')
  @Permissions('taskers.read')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({ summary: "A Tasker's upcoming availability slots (same view the Tasker sees)" })
  listAvailability(@Param('id', ParseIntPipe) id: number) {
    return this.taskerProfiles.listAvailability(id);
  }

  @Post(':id/availability')
  @Permissions('taskers.manage')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({ summary: "Add availability slots for a Tasker (same rules as the Tasker's own endpoint)" })
  addAvailability(@Param('id', ParseIntPipe) id: number, @Body() dto: AddTaskerAvailabilityDto) {
    return this.taskerProfiles.addAvailability(id, dto);
  }

  @Delete(':id/availability/:slotId')
  @Permissions('taskers.manage')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({ summary: 'Remove an open availability slot of a Tasker (booked slots are refused)' })
  removeAvailability(@Param('id', ParseIntPipe) id: number, @Param('slotId', ParseIntPipe) slotId: number) {
    return this.taskerProfiles.deleteAvailability(id, slotId);
  }

  @Get()
  @Permissions('taskers.read')
  @ApiOperation({ summary: 'List Taskers for Tasker Management' })
  @ApiForbiddenResponse({
    description: 'Missing taskers.read, or missing taskers.read_sensitive when filtering by ipAddress.',
  })
  list(@CurrentUser() actor: User, @Query() query: ListAdminTaskersDto) {
    return this.taskers.list(actor, query);
  }

  @Get('pending-verification')
  @Permissions('taskers.read')
  @ApiOperation({
    summary: 'List Taskers awaiting approval',
    description:
      'The queue is based on real pending-approval/onboarding state. Background-check and insurance provider results are not invented and remain null until such providers are integrated.',
  })
  @ApiForbiddenResponse({
    description: 'Missing taskers.read, or missing taskers.read_sensitive when filtering by ipAddress.',
  })
  pending(@CurrentUser() actor: User, @Query() query: ListAdminTaskersDto) {
    return this.taskers.pendingVerification(actor, query);
  }

  @Get('incomplete-applications')
  @Permissions('taskers.read')
  @ApiOperation({
    summary: 'Taskers who started but never submitted their application',
    description: 'Each row has the furthest wizard step reached, steps left, last activity and reminder history.',
  })
  incompleteApplications(@Query() query: ListAdminTaskersDto) {
    return this.taskers.incompleteApplications(query);
  }

  @Post(':id/onboarding-reminder')
  @Permissions('taskers.manage')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({
    summary: 'Remind a Tasker to finish their application',
    description:
      'Sends an in-app notification and an email listing the remaining steps with a link to the next one. One reminder per Tasker every 24 hours (409 otherwise). Audit logged.',
  })
  sendOnboardingReminder(@CurrentUser() actor: User, @Param('id', ParseIntPipe) id: number) {
    return this.taskers.sendOnboardingReminder(actor, id);
  }

  @Get('performance')
  @Permissions('analytics.read')
  @ApiOperation({ summary: 'Tasker performance monitoring' })
  performance(@Query() query: AdminDateRangeQueryDto) {
    return this.analytics.performance(query);
  }

  @Get('earnings')
  @Permissions('taskers.read', 'finance.read')
  @ApiOperation({
    summary: 'Tasker earnings monitoring',
    description:
      'Uses settled Tasker wallet ledger entries and paid withdrawals. Platform revenue uses actual paid-booking platform fees.',
  })
  earnings(@Query() query: AdminDateRangeQueryDto) {
    return this.analytics.taskerEarnings(query);
  }

  @Get(':id')
  @Permissions('taskers.read')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({ summary: 'Get private Tasker verification/profile details' })
  @ApiNotFoundResponse({ description: 'Tasker not found.' })
  details(@Param('id', ParseIntPipe) id: number) {
    return this.taskers.details(id);
  }

  @Delete(':id')
  @Permissions('taskers.delete')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({
    summary: 'Permanently delete an eligible Tasker and managed assets',
    description:
      'Irreversible hard deletion. Requires the exact confirmation phrase. mode=safe (default) is rejected with 409 ACCOUNT_PURGE_BLOCKED when the Tasker owns bookings, earnings, wallet/platform ledgers, cash receivables, withdrawals, disputes, reviews or other history. mode=purge (needs taskers.purge, Super Admin always allowed) deletes the Tasker AND all of that data in one transaction, rebalancing counterparty wallets; the response lists purged counts. Cloudinary deletion is durable and retryable.',
  })
  @ApiOkResponse({ description: 'Tasker and eligible dependent records permanently deleted.' })
  @ApiConflictResponse({
    description: 'ACCOUNT_PURGE_BLOCKED with the exact protected-resource counts.',
  })
  permanentlyDelete(
    @CurrentUser() actor: User,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PermanentDeleteDto,
  ) {
    return this.taskers.permanentlyDelete(actor, id, dto.reason, dto.mode ?? 'safe');
  }

  @Post(':id/verification')
  @Permissions('taskers.manage')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({
    summary: 'Approve or reject a Tasker application',
    description:
      'Approval is blocked unless email, identity document, services, availability and service-area checks backed by Latache data pass. Rejection requires a reason and revokes active sessions.',
  })
  @ApiConflictResponse({ description: 'Required verification data is incomplete.' })
  verify(
    @CurrentUser() actor: User,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: TaskerVerificationActionDto,
  ) {
    return this.taskers.verify(actor, id, dto);
  }

  @Patch(':id/status')
  @Permissions('taskers.manage')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({
    summary: 'Suspend, reactivate or ban/deactivate a Tasker',
    description:
      'Suspension and ban revoke sessions and are audit logged. Reactivation requires an already-approved Tasker. Reactivating a banned/deactivated Tasker is super-admin-only.',
  })
  @ApiOkResponse({ description: 'Tasker state updated.' })
  moderate(
    @CurrentUser() actor: User,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AdminUserModerationDto,
  ) {
    return this.taskers.moderate(actor, id, dto);
  }

  @Post(':id/trust-badges/refresh')
  @Permissions('taskers.manage')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({ summary: "Recalculate a Tasker's trust badges from their activity now" })
  refreshTrustBadges(@Param('id', ParseIntPipe) id: number) {
    return this.taskers.refreshTrustBadges(id);
  }

  @Patch(':id/trust-badges')
  @Permissions('taskers.manage')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({
    summary: 'Choose which trust badges customers see for this Tasker',
    description: 'override replaces the computed badges until it is cleared with null. Audited.',
  })
  setTrustBadges(
    @CurrentUser() actor: User,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AdminTrustBadgesUpdateDto,
  ) {
    return this.taskers.setTrustBadgesOverride(actor, id, dto.override ?? null);
  }

  @Patch(':id/profile')
  @Permissions('taskers.manage')
  @ApiParam({ name: 'id', required: true, type: Number, description: 'Tasker user ID.', example: 58 })
  @ApiOperation({
    summary: "Correct a Tasker's name/phone",
    description:
      'Partial update of admin-editable profile fields. Email is excluded and never admin-editable here. Not a moderation action — no re-verification and no session changes.',
  })
  @ApiOkResponse({ description: 'Updated Tasker profile fields.' })
  @ApiBadRequestResponse({ description: 'No field provided, or a field failed validation.' })
  @ApiNotFoundResponse({ description: 'Tasker not found.' })
  updateProfile(
    @CurrentUser() actor: User,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AdminTaskerProfileUpdateDto,
  ) {
    return this.taskers.updateProfile(actor, id, dto);
  }
}
