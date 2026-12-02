import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { LlmExecutionService } from '../llm-execution.service';
import { AuthenticatedUser } from '../../common/auth/authenticated-user.interface';

export interface BatchItemInput {
  customId?: string;
  model?: string;
  provider?: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  maxTokens?: number;
  autoRoute?: boolean;
  useSemanticCache?: boolean;
}

export interface BatchItemResult {
  index: number;
  customId?: string;
  success: boolean;
  model: string;
  content?: string;
  cost: number | null;
  cacheHit?: boolean;
  traceId?: string;
  errorMessage?: string;
}

@Injectable()
export class BatchService {
  private readonly logger = new Logger(BatchService.name);
  private readonly cancelledIds = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly llmExecutionService: LlmExecutionService,
  ) {}

  async createBatch(params: {
    user: AuthenticatedUser;
    items: BatchItemInput[];
    feature?: string;
    concurrency?: number;
    processAsync?: boolean;
  }) {
    if (!params.items || params.items.length === 0) {
      throw new BadRequestException('Batch must contain at least 1 item.');
    }
    if (params.items.length > 200) {
      throw new BadRequestException('Batch size cannot exceed 200 items.');
    }

    const job = await this.prisma.llmBatchJob.create({
      data: {
        userId: params.user.id,
        tenantId: params.user.tenantId || 'default',
        feature: params.feature || 'batch_processing',
        status: 'queued',
        totalItems: params.items.length,
        completedItems: 0,
        failedItems: 0,
        items: params.items as any,
        results: [] as any,
      },
    });

    if (params.processAsync !== false) {
      setImmediate(() => {
        void this.processBatch(job.id, params.user, params.concurrency ?? 4);
      });
    }

    return {
      batchId: job.id,
      status: job.status,
      totalItems: job.totalItems,
      feature: job.feature,
      createdAt: job.createdAt,
    };
  }

  async processBatch(batchId: string, user: AuthenticatedUser, concurrency = 4): Promise<void> {
    const job = await this.prisma.llmBatchJob.findUnique({ where: { id: batchId } });
    if (!job || this.cancelledIds.has(batchId) || job.status === 'cancelled') {
      return;
    }

    await this.prisma.llmBatchJob.update({
      where: { id: batchId },
      data: { status: 'running', startedAt: new Date() },
    });

    const items = (job.items as unknown as BatchItemInput[]) || [];
    const results: BatchItemResult[] = new Array(items.length);
    let completed = 0;
    let failed = 0;
    const workerCount = Math.max(1, Math.min(10, concurrency));

    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < items.length) {
        if (this.cancelledIds.has(batchId)) return;
        const idx = nextIndex++;
        const item = items[idx];
        try {
          const exec = await this.llmExecutionService.execute({
            userId: user.id,
            tenantId: user.tenantId || job.tenantId,
            serviceName: user.serviceName,
            serviceKeyId: user.serviceKeyId,
            feature: job.feature,
            operation: 'batch.item',
            model: item.model || 'gpt-4o-mini',
            provider: item.provider,
            messages: item.messages,
            temperature: item.temperature,
            maxTokens: item.maxTokens,
            autoRoute: item.autoRoute,
            useSemanticCache: item.useSemanticCache ?? true,
            idempotencyKey: `batch-${batchId}-${idx}`,
            name: `Batch ${batchId.slice(0, 8)} #${idx}`,
          });

          results[idx] = {
            index: idx,
            customId: item.customId,
            success: exec.success,
            model: exec.model,
            content: exec.content,
            cost: exec.cost,
            cacheHit: exec.cacheHit,
            traceId: exec.traceId,
            errorMessage: exec.errorMessage,
          };
          if (exec.success) completed++;
          else failed++;
        } catch (err) {
          failed++;
          results[idx] = {
            index: idx,
            customId: item.customId,
            success: false,
            model: item.model || 'gpt-4o-mini',
            cost: null,
            errorMessage: err instanceof Error ? err.message : String(err),
          };
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(workerCount, items.length) }, () => worker()));
      const finalStatus = this.cancelledIds.has(batchId)
        ? 'cancelled'
        : completed === 0 && failed > 0
          ? 'failed'
          : 'completed';

      await this.prisma.llmBatchJob.update({
        where: { id: batchId },
        data: {
          status: finalStatus,
          completedItems: completed,
          failedItems: failed,
          results: results.filter(Boolean) as any,
          completedAt: new Date(),
        },
      });
    } catch (err) {
      this.logger.error(
        `Batch ${batchId} crashed: ${err instanceof Error ? err.message : String(err)}`,
      );
      await this.prisma.llmBatchJob.update({
        where: { id: batchId },
        data: {
          status: 'failed',
          errorMessage: err instanceof Error ? err.message : String(err),
          completedAt: new Date(),
        },
      });
    }
  }

  async getBatch(id: string, userId: string) {
    const job = await this.prisma.llmBatchJob.findFirst({
      where: { id, userId },
    });
    if (!job) {
      throw new NotFoundException(`Batch job "${id}" not found.`);
    }
    return job;
  }

  async listBatches(userId: string, limit = 25) {
    return this.prisma.llmBatchJob.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: Math.min(100, Math.max(1, limit)),
      select: {
        id: true,
        feature: true,
        tenantId: true,
        status: true,
        totalItems: true,
        completedItems: true,
        failedItems: true,
        createdAt: true,
        startedAt: true,
        completedAt: true,
      },
    });
  }

  async cancelBatch(id: string, userId: string) {
    const job = await this.getBatch(id, userId);
    this.cancelledIds.add(id);
    if (job.status === 'completed' || job.status === 'failed') {
      return job;
    }
    return this.prisma.llmBatchJob.update({
      where: { id },
      data: { status: 'cancelled', completedAt: new Date() },
    });
  }
}
