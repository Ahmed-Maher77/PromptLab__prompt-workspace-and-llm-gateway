import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Body,
  Query,
  HttpCode,
  HttpStatus,
  Req,
  Res,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { ConversationsService } from './conversations.service';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { SendMessageDto } from './dto/send-message.dto';
import {
  PreviewCompactionDto,
  ApplyCompactionDto,
} from './dto/compact-conversation.dto';
import { PaginationQueryDto } from '../common/dto/pagination.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { IdempotencyKey } from '../common/decorators/idempotency-key.decorator';
import { ThrottleUser } from '../common/guards/user-throttler.guard';

@Controller('conversations')
export class ConversationsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  @Post()
  async create(
    @Body() dto: CreateConversationDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.conversationsService.create(dto, userId);
  }

  @Get()
  async findAll(
    @CurrentUser('id') userId: string,
    @Query() pagination: PaginationQueryDto,
  ) {
    return this.conversationsService.findAll(userId, pagination);
  }

  @Get(':id')
  async findOne(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.conversationsService.findOne(id, userId);
  }

  @Delete(':id')
  async delete(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.conversationsService.delete(id, userId);
  }

  @Get(':id/context')
  async inspectContext(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @Query('proposedInput') proposedInput?: string,
  ) {
    return this.conversationsService.inspectContext(id, proposedInput, userId);
  }

  @Post(':id/messages')
  @ThrottleUser()
  async sendMessage(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @Body() dto: SendMessageDto,
    @IdempotencyKey() idempotencyKey?: string,
  ) {
    return this.conversationsService.sendMessage(id, dto, userId, idempotencyKey);
  }

  @Post(':id/messages/stream')
  @ThrottleUser()
  async sendMessageStream(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @Body() dto: SendMessageDto,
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
      for await (const event of this.conversationsService.sendMessageStream(
        id,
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

  @Post(':id/compact/preview')
  @ThrottleUser()
  async previewCompaction(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @Body() dto?: PreviewCompactionDto,
    @IdempotencyKey() idempotencyKey?: string,
  ) {
    return this.conversationsService.previewCompaction(id, dto, userId, idempotencyKey);
  }

  @Post(':id/compress/preview')
  @HttpCode(HttpStatus.OK)
  async previewPromptCompression(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @Body('proposedInput') proposedInput?: string,
    @Body('level') level?: 'light' | 'moderate' | 'aggressive',
  ) {
    return this.conversationsService.previewPromptCompression(id, userId, proposedInput, level);
  }

  @Post(':id/compact/apply')
  async applyCompaction(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @Body() dto: ApplyCompactionDto,
  ) {
    return this.conversationsService.applyCompaction(id, dto, userId);
  }

  @Post(':id/resume')
  @HttpCode(HttpStatus.OK)
  async resume(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @Query('checkpointId') queryCheckpointId?: string,
    @Body('checkpointId') bodyCheckpointId?: string,
  ) {
    const checkpointId = queryCheckpointId || bodyCheckpointId;
    return this.conversationsService.resume(id, checkpointId, userId);
  }
}

