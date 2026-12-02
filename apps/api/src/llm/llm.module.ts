import { Module } from '@nestjs/common';
import { LlmExecutionService } from './llm-execution.service';
import { ProvidersModule } from '../providers/providers.module';
import { UsageModule } from '../usage/usage.module';
import { ObservabilityModule } from '../observability/observability.module';
import { TokensModule } from '../tokens/tokens.module';
import { EMBEDDER_TOKEN } from './semantic-cache/embedder.interface';
import { LocalDeterministicEmbedder } from './semantic-cache/local-deterministic.embedder';
import { SemanticCacheService } from './semantic-cache/semantic-cache.service';
import { ModelRouterService } from './routing/model-router.service';
import { BatchService } from './batch/batch.service';
import { LlmOpsController } from './batch/llm-ops.controller';

@Module({
  imports: [ProvidersModule, UsageModule, ObservabilityModule, TokensModule],
  controllers: [LlmOpsController],
  providers: [
    LlmExecutionService,
    LocalDeterministicEmbedder,
    {
      provide: EMBEDDER_TOKEN,
      useExisting: LocalDeterministicEmbedder,
    },
    SemanticCacheService,
    ModelRouterService,
    BatchService,
  ],
  exports: [
    LlmExecutionService,
    SemanticCacheService,
    ModelRouterService,
    BatchService,
  ],
})
export class LlmModule {}
