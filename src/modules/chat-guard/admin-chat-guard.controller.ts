import { Body, Controller, Get, Param, Patch, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permissions } from '../../common/decorators/permissions.decorator';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import type { User } from '../../generated/prisma/client';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { ChatGuardEventsQueryDto, ReviewChatGuardEventDto } from './chat-guard.dto';
import { ChatGuardService } from './chat-guard.service';

@ApiTags('59 Admin - Conversations')
@ApiBearerAuth('bearer')
@UseGuards(AdminAuthGuard, PermissionsGuard)
@Controller('admin/chat-guard/events')
export class AdminChatGuardController {
  constructor(private readonly guard: ChatGuardService) {}

  @Get()
  @Permissions('conversations.read')
  @ApiOperation({ summary: 'Chat messages blocked or flagged for contact sharing (contacts are masked)' })
  list(@Query() query: ChatGuardEventsQueryDto) {
    return this.guard.list(query);
  }

  @Patch(':id')
  @Permissions('conversations.read', 'support.manage')
  @ApiOperation({ summary: 'Confirm an event, or mark it as a mistake so it stops counting against the user' })
  review(@CurrentUser() actor: User, @Param('id') id: string, @Body() dto: ReviewChatGuardEventDto) {
    return this.guard.review(actor, id, dto.upheld);
  }
}
