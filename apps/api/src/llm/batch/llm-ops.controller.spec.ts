import { Test, TestingModule } from '@nestjs/testing';
import { LlmOpsController } from './llm-ops.controller';
import { ModelRouterService } from '../routing/model-router.service';
import { SemanticCacheService } from '../semantic-cache/semantic-cache.service';
import { BatchService } from './batch.service';
import { LlmExecutionService } from '../llm-execution.service';

describe('LlmOpsController', () => {
  let controller: LlmOpsController;
  const mockRouter = { selectModel: jest.fn().mockResolvedValue({ selectedModel: 'gpt-4o-mini', tier: 'simple' }) };
  const mockCache = { getStats: jest.fn().mockReturnValue({ hits: 3, misses: 1, hitRate: 0.75 }) };
  const mockBatch = {
    createBatch: jest.fn().mockResolvedValue({ batchId: 'b-1', status: 'queued', totalItems: 2 }),
    listBatches: jest.fn().mockResolvedValue([]),
    getBatch: jest.fn().mockResolvedValue({ id: 'b-1', status: 'completed' }),
    cancelBatch: jest.fn().mockResolvedValue({ id: 'b-1', status: 'cancelled' }),
  };
  const mockExec = {
    executeMany: jest.fn().mockResolvedValue([{ success: true, content: 'A' }, { success: true, content: 'B' }]),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [LlmOpsController],
      providers: [
        { provide: ModelRouterService, useValue: mockRouter },
        { provide: SemanticCacheService, useValue: mockCache },
        { provide: BatchService, useValue: mockBatch },
        { provide: LlmExecutionService, useValue: mockExec },
      ],
    }).compile();

    controller = module.get<LlmOpsController>(LlmOpsController);
  });

  it('delegates routing, cache stats, fanout, and batch lifecycle endpoints', async () => {
    const user = { id: 'u-1', email: 'u@b', displayName: 'U', role: 'user' };
    expect(await controller.routeQuery({ messages: [{ role: 'user', content: 'hi' }] })).toMatchObject({
      selectedModel: 'gpt-4o-mini',
    });
    expect(controller.getCacheStats()).toMatchObject({ hits: 3 });

    const fanoutRes = await controller.fanout(
      { calls: [{ messages: [{ role: 'user', content: 'A' }] }, { messages: [{ role: 'user', content: 'B' }] }] },
      user,
    );
    expect(fanoutRes).toHaveLength(2);
    expect(mockExec.executeMany).toHaveBeenCalled();

    const batch = await controller.createBatch(
      { items: [{ messages: [{ role: 'user', content: 'x' }] }] },
      user,
    );
    expect(batch.status).toBe('queued');
    expect(await controller.getBatch('b-1', 'u-1')).toMatchObject({ status: 'completed' });
    expect(await controller.cancelBatch('b-1', 'u-1')).toMatchObject({ status: 'cancelled' });
  });
});
