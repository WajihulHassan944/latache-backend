import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequestLocale } from '../localization/request-locale.decorator';
import type { User } from '../../generated/prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { PaymentsService } from '../payments/payments.service';
import { CompleteBookingPaymentDto } from '../payments/payments.dto';
import { UpdateTaskerLocationDto, UpdateTimerNotesDto } from '../tasker-dashboard/dto';
import { TaskerTasksService } from '../tasker-dashboard/services/tasker-tasks.service';
import { BookingsService } from './bookings.service';
import { BookingWorkVerificationService } from './booking-work-verification.service';
import {
  BookingParamDto,
  BookingQuoteDto,
  CancelBookingDto,
  ExtendBookingDto,
  ExtensionRequestParamDto,
  ListUnifiedBookingsQueryDto,
  RescheduleBookingDto,
  RespondExtensionRequestDto,
  UpdateBookingBillingDto,
} from './dto/booking-actions.dto';
import { BookTaskerDto } from './dto/book-tasker.dto';
import {
  CreateRescheduleProposalDto,
  RescheduleProposalParamDto,
  RespondRescheduleProposalDto,
} from './dto/reschedule-proposal.dto';
import { ConfirmCashCollectionDto } from '../tasker-finance/dto/tasker-finance.dto';
import { WorkOtpDto, WorkProofDto } from './dto/work-verification.dto';

@ApiTags('06 Bookings & Tasks')
@Controller('bookings')
export class BookingDiscoveryController {
  constructor(private readonly bookings: BookingsService) {}

  @Post('quote')
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Get a live booking estimate for an available tasker slot',
    description:
      'Public/guest-safe. Uses persisted Tasker rates, real availability, and the active platform commission/tax policy. No payment is created by this quote. When customTimeRequestId is sent, a bearer token for the requesting customer is required and the open-slot match is skipped.',
  })
  quote(
    @Body() dto: BookingQuoteDto,
    @RequestLocale() locale: string,
    @CurrentUser() user?: User,
  ) {
    return this.bookings.quote(dto, locale, user?.id);
  }
}

@ApiTags('06 Bookings & Tasks')
@ApiBearerAuth('bearer')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.Customer, UserRole.Tasker)
@Controller('bookings')
export class BookingsController {
  constructor(
    private readonly bookings: BookingsService,
    private readonly taskerTasks: TaskerTasksService,
    private readonly payments: PaymentsService,
    private readonly workVerification: BookingWorkVerificationService,
  ) {}

  @Post()
  @Roles(UserRole.Customer)
  @ApiOperation({
    summary: 'Create a booking',
    description:
      'Reserves a real Tasker availability slot. A Stripe card is optional at booking creation and online payment is captured only after tasker acceptance. Cash is paid directly to the Tasker, is subject to the configured platform-payable threshold, and never enters the Latache wallet.',
  })
  create(@CurrentUser() user: User, @Body() dto: BookTaskerDto, @RequestLocale() locale: string) {
    return this.bookings.book(user.id, dto, locale);
  }

  @Get()
  @ApiOperation({
    summary: 'List current user bookings/tasks by booked, ongoing, or history bucket',
  })
  list(
    @CurrentUser() user: User,
    @Query() query: ListUnifiedBookingsQueryDto,
    @RequestLocale() locale: string,
  ) {
    return this.bookings.list(user, query, locale);
  }

  @Get('counts')
  @ApiOperation({ summary: 'Per-tab booking totals: requests, upcoming, inProgress, history' })
  counts(@CurrentUser() user: User) {
    return this.bookings.counts(user);
  }

  @Get('next')
  @ApiOperation({ summary: 'Get the next active booking for the current customer or tasker' })
  next(@CurrentUser() user: User, @RequestLocale() locale: string) {
    return this.bookings.next(user, locale);
  }

  @Get(':bookingId')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @ApiOperation({ summary: 'Get one booking as either participant' })
  get(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @RequestLocale() locale: string,
  ) {
    return this.bookings.get(user, params.bookingId, locale);
  }

  @Post(':bookingId/reminder')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Customer)
  @ApiOperation({
    summary: 'Send the assigned Tasker a reminder about an active booking',
    description:
      'Creates a persisted task notification and queues Socket.IO/FCM delivery. The queued timestamp does not guarantee device delivery. One reminder is allowed per booking every 15 minutes.',
  })
  sendReminder(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.bookings.sendCustomerReminder(user.id, params.bookingId);
  }

  @Post(':bookingId/confirm')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  @ApiOperation({ summary: 'Tasker confirms a pending booking' })
  confirm(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @RequestLocale() locale: string,
  ) {
    return this.taskerTasks.confirm(user.id, params.bookingId, locale);
  }

  @Post(':bookingId/complete-payment')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Customer)
  @ApiOperation({
    summary: 'Capture the acceptance-time online payment',
    description:
      'Only the booking customer may pay an awaiting_payment booking. Stripe may return requiresAction/clientSecret; wallet insufficiency never falls back to Stripe.',
  })
  completePayment(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: CompleteBookingPaymentDto,
  ) {
    return this.payments.completeAcceptancePayment(user.id, params.bookingId, dto);
  }

  @Get(':bookingId/cancellation-quote')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Customer)
  @ApiOperation({
    summary: 'What the customer gets back if they cancel now',
    description:
      'Show before confirming a cancellation. feeApplies=true when cancelling inside the late-cancellation window (bookingRules.cancellationWindowHours / lateCancellationFeePercent); refund = paid - lateCancellationFee. Cash and unpaid bookings never carry a fee.',
  })
  cancellationQuote(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.bookings.cancellationQuote(user.id, params.bookingId);
  }

  @Post(':bookingId/cancel')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @ApiOperation({ summary: 'Cancel a booking using the current participant role' })
  cancel(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: CancelBookingDto,
    @RequestLocale() locale: string,
  ) {
    return user.role === UserRole.Tasker
      ? this.taskerTasks.cancel(user.id, params.bookingId, dto, locale)
      : this.bookings.cancelCustomer(user.id, params.bookingId, dto, locale);
  }

  @Post(':bookingId/reschedule')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Customer)
  @ApiOperation({ summary: 'Customer moves a pending/confirmed booking to another real open slot' })
  reschedule(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: RescheduleBookingDto,
    @RequestLocale() locale: string,
  ) {
    return this.bookings.reschedule(user.id, params.bookingId, dto, locale);
  }

  @Post(':bookingId/reschedule-proposals')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  @ApiOperation({
    summary: 'Tasker proposes moving a pending/confirmed booking to another real open slot',
    description:
      'Unlike the direct customer reschedule endpoint, this does not change the booking immediately — the ' +
      'customer must accept via POST :bookingId/reschedule-proposals/:proposalId/respond before anything ' +
      'about the booking changes. Only one pending proposal may be outstanding per booking at a time.',
  })
  createRescheduleProposal(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: CreateRescheduleProposalDto,
  ) {
    return this.bookings.createRescheduleProposal(user.id, params.bookingId, dto);
  }

  @Get(':bookingId/reschedule-proposals/:proposalId')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @ApiParam({ name: 'proposalId', required: true, type: String, description: 'Reschedule proposal ID.' })
  @ApiOperation({ summary: 'Get one reschedule proposal as either booking participant' })
  getRescheduleProposal(@CurrentUser() user: User, @Param() params: RescheduleProposalParamDto) {
    return this.bookings.getRescheduleProposal(user, params.bookingId, params.proposalId);
  }

  @Post(':bookingId/reschedule-proposals/:proposalId/respond')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @ApiParam({ name: 'proposalId', required: true, type: String, description: 'Reschedule proposal ID.' })
  @Roles(UserRole.Customer)
  @ApiOperation({
    summary: 'Customer accepts or rejects a Tasker-proposed reschedule',
    description:
      'Accepting re-validates the proposed slot is still open and applies the same slot-claim/date-time-update ' +
      "logic as the direct reschedule endpoint, resetting the booking to pending for the Tasker's re-confirmation. " +
      'Rejecting leaves the booking unchanged.',
  })
  respondRescheduleProposal(
    @CurrentUser() user: User,
    @Param() params: RescheduleProposalParamDto,
    @Body() dto: RespondRescheduleProposalDto,
  ) {
    return this.bookings.respondRescheduleProposal(
      user.id,
      params.bookingId,
      params.proposalId,
      dto,
    );
  }

  @Post(':bookingId/extend')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Customer, UserRole.Tasker)
  @ApiOperation({
    summary: 'DISABLED (410): mid-job time extension is no longer supported',
    deprecated: true,
    description:
      'Always returns 410 MID_JOB_EXTENSION_DISABLED for both roles. Extra time is handled at the end of the job: ' +
      'the Tasker keeps the timer running past the booked time, GET :bookingId/timer shows extraTimeMinutes live, ' +
      'and the customer approves the overtime via POST :bookingId/duration-review/approve (or disputes it).',
  })
  extend(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: ExtendBookingDto,
  ) {
    return this.bookings.extend(user, params.bookingId, dto);
  }

  @Post(':bookingId/extension-requests/:requestId/respond')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @ApiParam({ name: 'requestId', required: true, type: String, description: 'Extension request ID.' })
  @Roles(UserRole.Customer)
  @ApiOperation({
    summary: 'LEGACY: customer approves or declines a pre-existing Tasker extra-time request',
    deprecated: true,
    description:
      'approve=true adds the requested minutes to timing.extensionMinutes; approve=false leaves timing unchanged. ' +
      'Returns the updated booking.',
  })
  respondExtensionRequest(
    @CurrentUser() user: User,
    @Param() params: ExtensionRequestParamDto,
    @Body() dto: RespondExtensionRequestDto,
    @RequestLocale() locale: string,
  ) {
    return this.bookings.respondExtensionRequest(
      user.id,
      params.bookingId,
      params.requestId,
      dto,
      locale,
    );
  }

  @Post(':bookingId/extension-requests/:requestId/cancel')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @ApiParam({ name: 'requestId', required: true, type: String, description: 'Extension request ID.' })
  @Roles(UserRole.Tasker)
  @ApiOperation({ summary: 'LEGACY: Tasker withdraws a pre-existing pending extra-time request', deprecated: true })
  cancelExtensionRequest(
    @CurrentUser() user: User,
    @Param() params: ExtensionRequestParamDto,
    @RequestLocale() locale: string,
  ) {
    return this.bookings.cancelExtensionRequest(
      user.id,
      params.bookingId,
      params.requestId,
      locale,
    );
  }

  @Post(':bookingId/duration-review/approve')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Customer)
  @ApiOperation({
    summary: 'Customer approves extra task time before a duration-exceeded payment is charged',
    description:
      'Only usable while payment.status is review_required_duration_exceeded. Raises the authorized ' +
      'duration to cover the server-computed actual worked time and re-attempts final payment. To reject ' +
      'the extra time instead, open a booking dispute through POST /bookings/:bookingId/disputes, which ' +
      'independently holds payment.',
  })
  async approveDurationReview(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @RequestLocale() locale: string,
  ) {
    await this.bookings.approveDurationReview(user.id, params.bookingId, locale);
    const payment = await this.payments.finalizeCompletedBooking(params.bookingId);
    const booking = await this.bookings.get(user, params.bookingId, locale);
    return { booking, payment };
  }

  @Patch(':bookingId/billing')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Customer)
  @ApiOperation({ summary: 'Update tip/donation before final payment succeeds' })
  updateBilling(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: UpdateBookingBillingDto,
  ) {
    return this.bookings.updateBilling(user.id, params.bookingId, dto);
  }

  @Post(':bookingId/navigation/start')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  @ApiOperation({ summary: 'Tasker starts travel to the customer location' })
  startNavigation(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.taskerTasks.startNavigation(user.id, params.bookingId);
  }

  @Get(':bookingId/navigation')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @ApiOperation({
    summary: 'Get shared live-location/navigation state',
    description:
      'Customer and Tasker use the same endpoint. ETA/distance remain null until a real routing provider is integrated.',
  })
  navigation(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.bookings.navigation(user, params.bookingId);
  }

  @Put(':bookingId/location')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  @ApiOperation({
    summary: 'Tasker updates current coordinates for an active booking',
    description:
      'Business-important latest location remains persisted and emitted through the transactional outbox. When Redis is healthy, writes above REALTIME_LOCATION_MIN_WRITE_INTERVAL_MS are coalesced across API replicas; Redis failure falls back to normal PostgreSQL persistence.',
  })
  location(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: UpdateTaskerLocationDto,
  ) {
    return this.taskerTasks.updateLocation(user.id, params.bookingId, dto);
  }

  @Post(':bookingId/arrival')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  @ApiOperation({ summary: 'Tasker confirms arrival' })
  arrival(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.taskerTasks.arrive(user.id, params.bookingId);
  }

  @Get(':bookingId/work-verification')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @ApiOperation({ summary: 'Get verified on-site work proof and OTP state for a booking' })
  workVerificationState(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.workVerification.state(user, params.bookingId);
  }

  @Post(':bookingId/work/proofs/front-door')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  @ApiOperation({ summary: 'Tasker attaches immutable front-door proof after arrival' })
  frontDoorProof(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: WorkProofDto,
  ) {
    return this.workVerification.attachFrontDoor(user, params.bookingId, dto);
  }

  @Post(':bookingId/work/start-code')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Customer)
  @ApiOperation({ summary: 'Customer generates the six-digit work-start OTP' })
  startCode(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.workVerification.issueStartCode(user.id, params.bookingId);
  }

  @Post(':bookingId/work/start')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  @ApiOperation({ summary: 'Tasker verifies Customer OTP and starts the billable timer' })
  startVerifiedWork(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: WorkOtpDto,
  ) {
    return this.workVerification.startWork(user.id, params.bookingId, dto);
  }

  @Post(':bookingId/work/proofs/completion')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  @ApiOperation({ summary: 'Tasker attaches immutable completed-work proof and freezes the timer' })
  completionProof(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: WorkProofDto,
  ) {
    return this.workVerification.attachCompletion(user, params.bookingId, dto);
  }

  @Post(':bookingId/work/completion-code')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Customer)
  @ApiOperation({ summary: 'Customer generates the six-digit completion OTP after checking proof' })
  completionCode(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.workVerification.issueCompletionCode(user.id, params.bookingId);
  }

  @Post(':bookingId/work/finish')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  @ApiOperation({ summary: 'Tasker verifies completion OTP, completes booking, and unlocks final payment' })
  async finishVerifiedWork(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: WorkOtpDto,
    @RequestLocale() locale: string,
  ) {
    await this.workVerification.finishWork(user.id, params.bookingId, dto);
    const payment = await this.payments.finalizeCompletedBooking(params.bookingId);
    const booking = await this.bookings.get(user, params.bookingId, locale);
    return { booking, payment };
  }

  @Get(':bookingId/timer')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @ApiOperation({ summary: 'Get the shared persisted task timer state' })
  timer(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.bookings.timer(user, params.bookingId);
  }

  @Post(':bookingId/timer/start')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  startTimer(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.taskerTasks.startTimer(user.id, params.bookingId);
  }

  @Post(':bookingId/timer/pause')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  pauseTimer(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.taskerTasks.pauseTimer(user.id, params.bookingId);
  }

  @Post(':bookingId/timer/resume')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  resumeTimer(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.taskerTasks.resumeTimer(user.id, params.bookingId);
  }

  @Post(':bookingId/timer/stop')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  stopTimer(@CurrentUser() user: User, @Param() params: BookingParamDto) {
    return this.taskerTasks.stopTimer(user.id, params.bookingId);
  }

  @Patch(':bookingId/timer/notes')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  notes(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Body() dto: UpdateTimerNotesDto,
  ) {
    return this.taskerTasks.updateTimerNotes(user.id, params.bookingId, dto);
  }

  @Post(':bookingId/complete')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @ApiOperation({
    summary: 'Submit or approve completion of a stopped task',
    description:
      'Tasker submission enters awaiting_customer_approval and does not charge the customer. Customer approval completes the booking and starts genuine final-payment orchestration. If no active dispute is opened, a database-locked worker auto-approves after the configured review window. Online settlement creates a pending Tasker earning; cash requires physical collection confirmation and never creates fake wallet funds.',
  })
  async complete(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @RequestLocale() locale: string,
  ) {
    if (user.role === UserRole.Tasker) {
      await this.taskerTasks.complete(user.id, params.bookingId, locale);
      const booking = await this.bookings.get(user, params.bookingId, locale);
      return {
        booking,
        payment: {
          bookingId: params.bookingId,
          status:
            booking.status === 'awaiting_customer_approval'
              ? 'awaiting_customer_approval'
              : booking.payment.status,
          approvalDueAt: booking.timing.completionApprovalDueAt,
        },
      };
    } else {
      await this.bookings.completeByCustomer(user.id, params.bookingId);
    }
    const payment = await this.payments.finalizeCompletedBooking(params.bookingId);
    const booking = await this.bookings.get(user, params.bookingId, locale);
    return { booking, payment };
  }

  @Post(':bookingId/cash-payment/confirm')
  @ApiParam({ name: 'bookingId', required: true, type: Number, description: 'Booking ID.' })
  @Roles(UserRole.Tasker)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    example: 'cash-booking-481-confirm-v1',
    description:
      'Stable client key. A duplicate request returns the same receivable and cannot duplicate platform debt.',
  })
  @ApiOperation({
    summary: 'Tasker confirms physical cash collection for a completed cash booking',
    description:
      'Records cash as physically held by the Tasker, creates an auditable platform payable for non-Tasker components, and never credits fake wallet funds. The amount must match the final immutable booking calculation.',
  })
  confirmCashPayment(
    @CurrentUser() user: User,
    @Param() params: BookingParamDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() dto: ConfirmCashCollectionDto,
  ) {
    return this.payments.confirmCashCollection({
      taskerId: user.id,
      bookingId: params.bookingId,
      collectedAmount: dto.collectedAmount,
      idempotencyKey: idempotencyKey ?? '',
    });
  }
}
