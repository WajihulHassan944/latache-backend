import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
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
import { AssistantInsightsService } from './assistant-insights.service';
import { AssistantFeedbackDto, AssistantInsightsQueryDto, AssistantMessageDto, SaveArticleDto } from './assistant.dto';
import { AssistantService } from './assistant.service';
import { GeminiService } from './gemini.service';
import { KnowledgeService } from './knowledge.service';

@ApiTags('17 Support')
@ApiBearerAuth('bearer')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.Customer, UserRole.Tasker)
@Controller('support/assistant')
export class AssistantController {
  constructor(private readonly assistant: AssistantService) {}

  @Get('capabilities')
  @ApiOperation({ summary: 'Whether the AI support assistant is switched on' })
  capabilities() {
    return this.assistant.capabilities();
  }

  @Post('sessions')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Start a chat with the AI support assistant' })
  start(@CurrentUser() user: User) {
    return this.assistant.start(user);
  }

  @Get('sessions/:sessionId')
  @ApiOperation({ summary: 'Messages of my assistant chat (AI messages carry isAi=true)' })
  history(@CurrentUser() user: User, @Param('sessionId') sessionId: string) {
    return this.assistant.history(user, sessionId);
  }

  @Post('sessions/:sessionId/messages')
  @HttpCode(200)
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Ask the assistant',
    description:
      'Returns the answer, or status=handed_over with a ticketId when a person takes over (user asked for one, safety matter, or the model is unavailable).',
  })
  send(@CurrentUser() user: User, @Param('sessionId') sessionId: string, @Body() dto: AssistantMessageDto) {
    return this.assistant.send(user, sessionId, dto.message);
  }

  @Post('sessions/:sessionId/human')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Hand this chat over to the support team as a ticket' })
  human(@CurrentUser() user: User, @Param('sessionId') sessionId: string) {
    return this.assistant.requestHuman(user, sessionId);
  }

  @Post('sessions/:sessionId/messages/:messageId/feedback')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Say whether an answer helped' })
  feedback(
    @CurrentUser() user: User,
    @Param('sessionId') sessionId: string,
    @Param('messageId') messageId: string,
    @Body() dto: AssistantFeedbackDto,
  ) {
    return this.assistant.feedback(user, sessionId, messageId, dto.helpful);
  }
}

@ApiTags('59 Admin - Support Center')
@ApiBearerAuth('bearer')
@UseGuards(AdminAuthGuard, PermissionsGuard)
@Controller('admin/assistant/articles')
export class AdminAssistantController {
  constructor(private readonly knowledge: KnowledgeService) {}

  @Get()
  @Permissions('content.read')
  @ApiOperation({ summary: 'Knowledge base articles the assistant answers from' })
  list() {
    return this.knowledge.list();
  }

  @Post()
  @Permissions('content.manage')
  @ApiOperation({ summary: 'Add an article' })
  create(@CurrentUser() actor: User, @Body() dto: SaveArticleDto) {
    return this.knowledge.save(actor, dto);
  }

  @Post('reindex')
  @HttpCode(200)
  @Permissions('content.manage')
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  @ApiOperation({ summary: 'Rebuild the search index (after switching on or changing the embedding model)' })
  reindex() {
    return this.knowledge.reindex();
  }

  @Put(':id')
  @Permissions('content.manage')
  @ApiOperation({ summary: 'Replace an article' })
  update(@CurrentUser() actor: User, @Param('id') id: string, @Body() dto: SaveArticleDto) {
    return this.knowledge.save(actor, dto, id);
  }

  @Delete(':id')
  @Permissions('content.manage')
  @ApiOperation({ summary: 'Delete an article' })
  remove(@CurrentUser() actor: User, @Param('id') id: string) {
    return this.knowledge.remove(actor, id);
  }
}

@ApiTags('59 Admin - Support Center')
@ApiBearerAuth('bearer')
@UseGuards(AdminAuthGuard, PermissionsGuard)
@Controller('admin/assistant')
export class AdminAssistantReportController {
  constructor(
    private readonly gemini: GeminiService,
    private readonly insights: AssistantInsightsService,
  ) {}

  @Get('usage')
  @Permissions('support.read')
  @ApiOperation({ summary: "This month's AI usage, estimated cost and budget" })
  usage() {
    return this.gemini.usage();
  }

  @Get('insights')
  @Permissions('support.read')
  @ApiOperation({ summary: 'How the assistant performs, and the questions it could not answer' })
  report(@Query() query: AssistantInsightsQueryDto) {
    return this.insights.report(query.days ?? 30);
  }
}
