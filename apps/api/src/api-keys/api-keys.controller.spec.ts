import { Test, TestingModule } from '@nestjs/testing';
import { ApiKeysController } from './api-keys.controller';
import { ApiKeysService } from './api-keys.service';

describe('ApiKeysController', () => {
  let controller: ApiKeysController;
  let mockService: Record<string, jest.Mock>;

  beforeEach(async () => {
    mockService = {
      issueKey: jest.fn().mockResolvedValue({ key: { id: 'k-1' }, plaintextKey: 'plk_test' }),
      listKeys: jest.fn().mockResolvedValue([{ id: 'k-1' }]),
      rotateKey: jest.fn().mockResolvedValue({ key: { id: 'k-2' }, plaintextKey: 'plk_new' }),
      revokeKey: jest.fn().mockResolvedValue({ id: 'k-1', status: 'revoked' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ApiKeysController],
      providers: [{ provide: ApiKeysService, useValue: mockService }],
    }).compile();

    controller = module.get<ApiKeysController>(ApiKeysController);
  });

  it('delegates issue, list, rotate and revoke to ApiKeysService', async () => {
    const issued = await controller.issueKey({ serviceName: 'svc-a' }, 'admin-1');
    expect(issued.plaintextKey).toBe('plk_test');
    expect(mockService.issueKey).toHaveBeenCalledWith({ serviceName: 'svc-a' }, 'admin-1');

    expect(await controller.listKeys('svc-a')).toEqual([{ id: 'k-1' }]);
    expect(await controller.rotateKey('k-1', { expiresInDays: 30 }, 'admin-1')).toMatchObject({
      plaintextKey: 'plk_new',
    });
    expect(await controller.revokeKey('k-1')).toEqual({ id: 'k-1', status: 'revoked' });
  });
});
