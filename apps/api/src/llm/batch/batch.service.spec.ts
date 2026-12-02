import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BatchService } from './batch.service';

describe('BatchService', () => {
  let service: BatchService;
  let jobs: Map<string, any>;
  let mockPrisma: any;
  let mockExec: any;

  beforeEach(() => {
    jobs = new Map();
    let seq = 1;
    mockPrisma = {
      llmBatchJob: {
        create: jest.fn(async ({ data }: any) => {
          const row = {
            id: `batch-${seq++}`,
            createdAt: new Date(),
            startedAt: null,
            completedAt: null,
            errorMessage: null,
            ...data,
          };
          jobs.set(row.id, row);
          return row;
        }),
        findUnique: jest.fn(async ({ where }: any) => jobs.get(where.id) ?? null),
        findFirst: jest.fn(async ({ where }: any) => {
          const j = jobs.get(where.id);
          return j && j.userId === where.userId ? j : null;
        }),
        findMany: jest.fn(async () => Array.from(jobs.values())),
        update: jest.fn(async ({ where, data }: any) => {
          const updated = { ...jobs.get(where.id), ...data };
          jobs.set(where.id, updated);
          return updated;
        }),
      },
    };

    mockExec = {
      execute: jest.fn().mockImplementation(async (params: any) => ({
        success: true,
        model: params.model,
        content: `Done: ${params.messages[0].content}`,
        cost: 0.0001,
        cacheHit: false,
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      })),
    };

    service = new BatchService(mockPrisma, mockExec);
  });

  it('queues a batch job and processes items asynchronously with bounded concurrency', async () => {
    const user = { id: 'u-1', email: 'u@b', displayName: 'U', role: 'user', tenantId: 'acme' };
    const queued = await service.createBatch({
      user,
      processAsync: false,
      items: [
        { customId: 'c1', model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Item 1' }] },
        { customId: 'c2', model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Item 2' }] },
      ],
    });

    expect(queued.status).toBe('queued');
    expect(queued.totalItems).toBe(2);

    await service.processBatch(queued.batchId, user, 2);

    const done = await service.getBatch(queued.batchId, 'u-1');
    expect(done.status).toBe('completed');
    expect(done.completedItems).toBe(2);
    expect(done.failedItems).toBe(0);
    expect(done.results).toHaveLength(2);
    expect(mockExec.execute).toHaveBeenCalledTimes(2);
  });

  it('rejects empty batches and missing jobs', async () => {
    const user = { id: 'u-1', email: 'u@b', displayName: 'U', role: 'user' };
    await expect(service.createBatch({ user, items: [] })).rejects.toThrow(BadRequestException);
    await expect(service.getBatch('missing', 'u-1')).rejects.toThrow(NotFoundException);
  });
  it('leaves useSemanticCache undefined unless the item sets it, so SEMANTIC_CACHE_ENABLED decides', async () => {
    const user = { id: 'u-1', email: 'u@b', displayName: 'U', role: 'user', tenantId: 'acme' };
    const queued = await service.createBatch({
      user,
      processAsync: false,
      items: [
        { customId: 'c1', model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Item 1' }] },
        {
          customId: 'c2',
          model: 'gpt-4o-mini',
          useSemanticCache: false,
          messages: [{ role: 'user', content: 'Item 2' }],
        },
      ],
    });
    await service.processBatch(queued.batchId, user, 2);

    const calls = mockExec.execute.mock.calls.map(([params]: any[]) => params);
    expect(calls.find((c: any) => c.messages[0].content === 'Item 1').useSemanticCache).toBeUndefined();
    expect(calls.find((c: any) => c.messages[0].content === 'Item 2').useSemanticCache).toBe(false);
  });
});
