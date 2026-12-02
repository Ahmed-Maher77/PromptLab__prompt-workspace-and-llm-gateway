import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthenticatedUser } from '../../common/auth/authenticated-user.interface';
import { SemanticCacheService } from '../semantic-cache/semantic-cache.service';
import { ModelRouterService } from '../routing/model-router.service';
import { LlmExecutionService } from '../llm-execution.service';
import { BatchService } from './batch.service';

class ChatMessageDto {
  @IsString()
  role!: 'system' | 'user' | 'assistant';

  @IsString()
  content!: string;
}

export class RouteQueryDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ChatMessageDto)
  messages!: ChatMessageDto[];

  @IsOptional()
  @IsString()
  preferredModel?: string;

  @IsOptional()
  @IsString()
  taskTypeHint?: string;

  @IsOptional()
  @IsNumber()
  maxCostPer1kTokens?: number;
}

class BatchItemDto {
  @IsOptional()
  @IsString()
  customId?: string;

  @IsOptional()
  @IsString()
  model?: string;

  @IsOptional()
  @IsString()
  provider?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ChatMessageDto)
  messages!: ChatMessageDto[];

  @IsOptional()
  @IsNumber()
  temperature?: number;

  @IsOptional()
  @IsInt()
  maxTokens?: number;

  @IsOptional()
  @IsBoolean()
  autoRoute?: boolean;

  @IsOptional()
  @IsBoolean()
  useSemanticCache?: boolean;
}

export class CreateBatchDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BatchItemDto)
  items!: BatchItemDto[];

  @IsOptional()
  @IsString()
  feature?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10)
  concurrency?: number;
}

/** Upper bound of parallel calls in one fan-out request. */
export const MAX_FANOUT_CALLS = 20;

export class FanoutRequestDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_FANOUT_CALLS)
  @ValidateNested({ each: true })
  @Type(() => BatchItemDto)
  calls!: BatchItemDto[];
}

@Controller('llm')
export class LlmOpsController {
  constructor(
    private readonly modelRouter: ModelRouterService,
    private readonly semanticCache: SemanticCacheService,
    private readonly batchService: BatchService,
    private readonly llmExecutionService: LlmExecutionService,
  ) {}

  @Post('route')
  @HttpCode(HttpStatus.OK)
  routeQuery(@Body() dto: RouteQueryDto) {
    return this.modelRouter.selectModel(dto);
  }

  @Get('cache/stats')
  @Roles('admin')
  getCacheStats() {
    return this.semanticCache.getStats();
  }

  @Post('fanout')
  @HttpCode(HttpStatus.OK)
  async fanout(@Body() dto: FanoutRequestDto, @CurrentUser() user: AuthenticatedUser) {
    // allSettled: one failing call must not discard the results of the others.
    const settled = await this.llmExecutionService.executeManySettled(
      dto.calls.map((c, idx) => ({
        userId: user.id,
        tenantId: user.tenantId,
        serviceName: user.serviceName,
        serviceKeyId: user.serviceKeyId,
        operation: 'gateway.request',
        feature: 'parallel_fanout',
        model: c.model || 'gpt-4o-mini',
        provider: c.provider,
        messages: c.messages,
        temperature: c.temperature,
        maxTokens: c.maxTokens,
        autoRoute: c.autoRoute,
        useSemanticCache: c.useSemanticCache,
        name: `Fanout #${idx + 1}`,
      })),
    );

    return settled.map((outcome, index) =>
      outcome.status === 'fulfilled'
        ? outcome.value
        : {
            success: false,
            index,
            errorType: 'EXECUTION_EXCEPTION',
            errorMessage: outcome.reason?.message || String(outcome.reason),
            statusCode: typeof outcome.reason?.getStatus === 'function' ? outcome.reason.getStatus() : undefined,
          },
    );
  }

  @Post('batches')
  @HttpCode(HttpStatus.ACCEPTED)
  createBatch(@Body() dto: CreateBatchDto, @CurrentUser() user: AuthenticatedUser) {
    return this.batchService.createBatch({
      user,
      items: dto.items,
      feature: dto.feature,
      concurrency: dto.concurrency,
    });
  }

  @Get('batches')
  listBatches(@CurrentUser('id') userId: string, @Query('limit') limit?: string) {
    const parsed = limit ? parseInt(limit, 10) : 25;
    return this.batchService.listBatches(userId, Number.isFinite(parsed) ? parsed : 25);
  }

  @Get('batches/:id')
  getBatch(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.batchService.getBatch(id, userId);
  }

  @Post('batches/:id/cancel')
  @HttpCode(HttpStatus.OK)
  cancelBatch(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.batchService.cancelBatch(id, userId);
  }
}
