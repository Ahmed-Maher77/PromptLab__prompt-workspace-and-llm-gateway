import { Test, TestingModule } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LlmOpsController, FanoutRequestDto, MAX_FANOUT_CALLS } from './llm-ops.controller';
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
    executeManySettled: jest.fn().mockResolvedValue([
      { status: 'fulfilled', value: { success: true, content: 'A' } },
      { status: 'fulfilled', value: { success: true, content: 'B' } },
    ]),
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
    expect(mockExec.executeManySettled).toHaveBeenCalled();

    const batch = await controller.createBatch(
      { items: [{ messages: [{ role: 'user', content: 'x' }] }] },
      user,
    );
    expect(batch.status).toBe('queued');
    expect(await controller.getBatch('b-1', 'u-1')).toMatchObject({ status: 'completed' });
    expect(await controller.cancelBatch('b-1', 'u-1')).toMatchObject({ status: 'cancelled' });
  });
  it('returns per-call results when some fan-out calls fail instead of failing the whole request', async () => {
    mockExec.executeManySettled.mockResolvedValueOnce([
      { status: 'fulfilled', value: { success: true, content: 'A' } },
      { status: 'rejected', reason: new Error('quota exceeded') },
    ]);
    const user = { id: 'u-1', email: 'u@b', displayName: 'U', role: 'user' };

    const res = (await controller.fanout(
      { calls: [{ messages: [{ role: 'user', content: 'A' }] }, { messages: [{ role: 'user', content: 'B' }] }] },
      user,
    )) as any[];

    expect(res[0]).toMatchObject({ success: true, content: 'A' });
    expect(res[1]).toMatchObject({ success: false, index: 1, errorMessage: 'quota exceeded' });
  });

  it('bounds fan-out size and restricts cache stats to admins', async () => {
    const dto = plainToInstance(FanoutRequestDto, {
      calls: Array.from({ length: MAX_FANOUT_CALLS + 1 }, () => ({
        messages: [{ role: 'user', content: 'x' }],
      })),
    });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'calls')).toBe(true);

    const okDto = plainToInstance(FanoutRequestDto, {
      calls: [{ messages: [{ role: 'user', content: 'x' }] }],
    });
    expect(await validate(okDto)).toHaveLength(0);

    const roles = Reflect.getMetadata('roles', LlmOpsController.prototype.getCacheStats);
    expect(roles).toEqual(['admin']);
  });
});
