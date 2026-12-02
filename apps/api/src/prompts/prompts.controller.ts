import { Controller, Get, Post, Body, Param, Query, Res } from '@nestjs/common';
import { Response } from 'express';
import { PromptsService } from './prompts.service';
import { CreatePromptDto } from './dto/create-prompt.dto';
import { CreateVersionDto } from './dto/create-version.dto';
import { PreviewPromptDto, RunPlaygroundDto } from './dto/run-prompt.dto';
import { ListPromptsQueryDto } from './dto/list-prompts-query.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { IdempotencyKey } from '../common/decorators/idempotency-key.decorator';
import { ThrottleUser } from '../common/guards/user-throttler.guard';
import { abortOnClientDisconnect, writeSseStream } from '../common/utils/sse.util';

@Controller('prompts')
export class PromptsController {
  constructor(private readonly promptsService: PromptsService) {}

  @Get()
  async findAll(
    @CurrentUser('id') userId: string,
    @Query() query: ListPromptsQueryDto,
  ) {
    return this.promptsService.findAll(userId, {
      search: query.search,
      technique: query.technique,
      limit: query.limit,
      offset: query.offset,
    });
  }

  @Get(':id')
  async findById(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.promptsService.findById(id, userId);
  }

  @Post()
  async create(
    @Body() dto: CreatePromptDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.promptsService.create(dto, userId);
  }

  @Post(':id/versions')
  async createVersion(
    @Param('id') id: string,
    @Body() dto: CreateVersionDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.promptsService.createVersion(id, dto, userId);
  }

  @Post('preview')
  preview(@Body() dto: PreviewPromptDto) {
    return this.promptsService.resolveTemplate(dto);
  }

  @Post('run')
  @ThrottleUser()
  async runPlayground(
    @Body() dto: RunPlaygroundDto,
    @CurrentUser('id') userId: string,
    @IdempotencyKey() idempotencyKey?: string,
  ) {
    return this.promptsService.runPlayground(dto, userId, idempotencyKey);
  }

  @Post('run/stream')
  @ThrottleUser()
  async runPlaygroundStream(
    @Body() dto: RunPlaygroundDto,
    @CurrentUser('id') userId: string,
    @Res() res: Response,
    @IdempotencyKey() idempotencyKey?: string,
  ) {
    // Validation (missing variables etc.) runs inside runPlaygroundStream() BEFORE any
    // header is flushed, so errors reach the client as real 4xx responses.
    const abortController = abortOnClientDisconnect(res);
    const events = await this.promptsService.runPlaygroundStream(
      dto,
      userId,
      idempotencyKey,
      abortController.signal,
    );
    await writeSseStream(res, events, abortController.signal);
  }
}
