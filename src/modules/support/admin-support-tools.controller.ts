import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permissions } from '../../common/decorators/permissions.decorator';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { PrismaService } from '../../database/prisma.service';
import type { User } from '../../generated/prisma/client';
import { AdminAuthGuard } from '../auth/guards/admin-auth.guard';
import { AiLanguageDto, DraftReplyDto, SaveReplyDto, SupportMessageParamDto } from './dto/support-tools.dto';
import { SupportTicketParamDto } from './dto/support.dto';
import { TicketAiService } from './ticket-ai.service';

@ApiTags('59 Admin - Support Center')
@ApiBearerAuth('bearer')
@UseGuards(AdminAuthGuard, PermissionsGuard)
@Throttle({ default: { limit: 30, ttl: 60_000 } })
@Controller('admin/support/:id/ai')
export class AdminTicketAiController {
  constructor(private readonly ai: TicketAiService) {}

  @Post('summary')
  @HttpCode(200)
  @Permissions('support.manage')
  @ApiOperation({ summary: 'Summarise the ticket again, in the language of the admin' })
  summary(@Param() params: SupportTicketParamDto, @Body() dto: AiLanguageDto) {
    return this.ai.refresh(params.id, dto.language);
  }

  @Post('draft')
  @HttpCode(200)
  @Permissions('support.manage')
  @ApiOperation({ summary: 'Draft a reply for the agent to check. Nothing is sent.' })
  draft(@Param() params: SupportTicketParamDto, @Body() dto: DraftReplyDto) {
    return this.ai.draftReply(params.id, dto.points);
  }

  @Post('translate/:messageId')
  @HttpCode(200)
  @Permissions('support.read')
  @ApiOperation({ summary: 'Translate one message for the agent' })
  translate(@Param() params: SupportMessageParamDto, @Body() dto: AiLanguageDto) {
    return this.ai.translate(params.id, params.messageId, dto.language);
  }
}

@ApiTags('59 Admin - Support Center')
@ApiBearerAuth('bearer')
@UseGuards(AdminAuthGuard, PermissionsGuard)
@Controller('admin/support-replies')
export class AdminSavedRepliesController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @Permissions('support.read')
  @ApiOperation({ summary: 'Saved replies shared by the support team' })
  list() {
    return this.prisma.supportSavedReply.findMany({ orderBy: { title: 'asc' }, take: 200 });
  }

  @Post()
  @Permissions('support.manage')
  @ApiOperation({ summary: 'Add a saved reply' })
  create(@CurrentUser() actor: User, @Body() dto: SaveReplyDto) {
    return this.prisma.supportSavedReply.create({ data: { title: dto.title, body: dto.body, updatedById: actor.id } });
  }

  @Put(':id')
  @Permissions('support.manage')
  @ApiOperation({ summary: 'Change a saved reply' })
  async update(@CurrentUser() actor: User, @Param('id') id: string, @Body() dto: SaveReplyDto) {
    const { count } = await this.prisma.supportSavedReply.updateMany({ where: { id }, data: { title: dto.title, body: dto.body, updatedById: actor.id } });
    if (count === 0) throw new NotFoundException('Saved reply not found');
    return { id, title: dto.title, body: dto.body };
  }

  @Delete(':id')
  @Permissions('support.manage')
  @ApiOperation({ summary: 'Delete a saved reply' })
  async remove(@Param('id') id: string) {
    const { count } = await this.prisma.supportSavedReply.deleteMany({ where: { id } });
    if (count === 0) throw new NotFoundException('Saved reply not found');
    return { deleted: true };
  }
}
