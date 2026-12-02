import { Controller, Get, Post, Body, Param, Query, HttpStatus, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { PromptsService } from './prompts.service';
import { CreatePromptDto } from './dto/create-prompt.dto';
import { CreateVersionDto } from './dto/create-version.dto';
import { PreviewPromptDto, RunPlaygroundDto } from './dto/run-prompt.dto';
import { ListPromptsQueryDto } from './dto/list-prompts-query.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { IdempotencyKey } from '../common/decorators/idempotency-key.decorator';
import { ThrottleUser } from '../common/guards/user-throttler.guard';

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
    @Req() req: Request,
    @Res() res: Response,
    @IdempotencyKey() idempotencyKey?: string,
  ) {
    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    const abortController = new AbortController();
    req.on('close', () => abortController.abort());

    try {
      for await (const event of this.promptsService.runPlaygroundStream(
        dto,
        userId,
        idempotencyKey,
        abortController.signal,
      )) {
        if (abortController.signal.aborted) break;
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      if (!abortController.signal.aborted) {
        res.write('event: end\ndata: [DONE]\n\n');
      }
    } catch (err: any) {
      if (!abortController.signal.aborted) {
        res.write(
          `event: error\ndata: ${JSON.stringify({ message: err?.message || 'Streaming error' })}\n\n`,
        );
      }
    } finally {
      res.end();
    }
  }
}

