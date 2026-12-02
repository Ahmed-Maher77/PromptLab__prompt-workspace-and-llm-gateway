import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { UsageService } from './usage.service';
import { PrismaService } from '../prisma/prisma.service';
import { BadRequestException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { APP_CONFIG } from '../common/config/env.validation';
import { ModelCatalogService } from '../providers/model-catalog.service';

describe('UsageService', () => {
  let service: UsageService;
  let mockPrisma: any;
  let mockModelCatalog: any;

  beforeEach(async () => {
    mockModelCatalog = {
      calculateCost: jest.fn().mockImplementation((model: string, inputTokens: number, outputTokens: number) =>
        Promise.resolve({ cost: (inputTokens + outputTokens) * 0.000001, costSource: 'catalog-estimate' }),
      ),
    };

    mockPrisma = {
      user: {
        findFirst: jest.fn().mockResolvedValue({ id: 'dev-user-001', email: 'developer@promptlab.local' }),
        findUnique: jest.fn(),
        create: jest.fn(),
      },
      quotaPolicy: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        upsert: jest.fn().mockImplementation(async (args) => {
          const existing = await mockPrisma.quotaPolicy.findUnique();
          return existing || { id: 'qp-mock', ...args.create };
        }),
      },
      quotaPeriod: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        upsert: jest.fn().mockImplementation(async (args) => {
          const existing = await mockPrisma.quotaPeriod.findUnique();
          return existing || { id: 'period-mock', ...args.create };
        }),
      },
      usageRecord: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn(),
        aggregate: jest.fn().mockResolvedValue({ _sum: { estimatedCost: 0.042 } }),
      },
      $queryRaw: jest.fn().mockImplementation(async (query: any) => {
        const sql = Array.isArray(query)
          ? query.join(' ')
          : query?.strings
          ? query.strings.join(' ')
          : String(query);
        if (sql.includes('SELECT "id", "userId"') && sql.includes('FROM "usage_records"')) {
          return [];
        }
        if (sql.includes('UPDATE "quota_periods"')) {
          return [
            {
              id: 'period-1',
              tokenLimit: 100_000,
              reservedTokens: 2_000,
              actualTokens: 10_000,
              periodEnd: new Date('2026-11-01T00:00:00.000Z'),
            },
          ];
        }
        if (sql.includes('SELECT "id", "tokenLimit"') || sql.includes('FROM "quota_periods"')) {
          return [
            {
              id: 'period-1',
              tokenLimit: 100_000,
              reservedTokens: 2_000,
              actualTokens: 10_000,
              periodEnd: new Date('2026-11-01T00:00:00.000Z'),
            },
          ];
        }
        return [
          {
            id: 'rec-1',
            requestId: 'req-1',
            userId: 'dev-user-001',
            reservedTokens: 2_000,
            status: 'reserved',
            createdAt: new Date(),
          },
        ];
      }),
      $transaction: jest.fn().mockImplementation(async (callback) => {
        return callback(mockPrisma);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsageService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: APP_CONFIG, useValue: { LLM_REQUEST_TIMEOUT_MS: 30000, QUOTA_TIMEOUT_CHARGE_RATIO: 0.5 } },
        { provide: ModelCatalogService, useValue: mockModelCatalog },
      ],
    }).compile();

    service = module.get<UsageService>(UsageService);
  });

  describe('getPolicy & updatePolicy', () => {
    it('should create default policy with 1,000,000 monthly tokens and 60 req/min if none exists', async () => {
      mockPrisma.quotaPolicy.findUnique.mockResolvedValueOnce(null);
      mockPrisma.quotaPolicy.create.mockResolvedValueOnce({
        id: 'qp-1',
        scope: 'user',
        scopeId: 'dev-user-001',
        monthlyTokenLimit: 1_000_000,
        requestRateLimit: 60,
      });

      const policy = await service.getPolicy('dev-user-001');

      expect(policy.monthlyTokenLimit).toBe(1_000_000);
      expect(policy.requestRateLimit).toBe(60);
      expect(mockPrisma.quotaPolicy.upsert).toHaveBeenCalled();
    });

    it('should update quota policy and active quota period limit', async () => {
      mockPrisma.quotaPolicy.findUnique.mockResolvedValueOnce({
        id: 'qp-1',
        scope: 'user',
        scopeId: 'dev-user-001',
        monthlyTokenLimit: 1_000_000,
        requestRateLimit: 60,
      });

      mockPrisma.quotaPolicy.update.mockResolvedValueOnce({
        id: 'qp-1',
        monthlyTokenLimit: 500_000,
        requestRateLimit: 30,
      });

      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce({
        id: 'period-1',
        userId: 'dev-user-001',
        tokenLimit: 1_000_000,
        status: 'active',
      });

      const updated = await service.updatePolicy(
        { monthlyTokenLimit: 500_000, requestRateLimit: 30 },
        'dev-user-001',
      );

      expect(updated.monthlyTokenLimit).toBe(500_000);
      expect(mockPrisma.quotaPeriod.update).toHaveBeenCalled();
      const updateCall = mockPrisma.quotaPeriod.update.mock.calls[0][0];
      expect(updateCall.where.id).toBe('period-1');
      expect(updateCall.data.tokenLimit).toBe(500_000);
    });

    it('should throw NotFoundException if target user does not exist', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce(null);

      await expect(
        service.updatePolicyForTargetUser(
          { monthlyTokenLimit: 500_000 },
          'non-existent-user',
        ),
      ).rejects.toThrow(NotFoundException);
      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'non-existent-user' },
      });
    });

    it('should update quota policy for existing target user', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: 'target-user-002',
        email: 'user2@promptlab.local',
      });
      mockPrisma.quotaPolicy.findUnique.mockResolvedValueOnce({
        id: 'qp-target',
        scope: 'user',
        scopeId: 'target-user-002',
        monthlyTokenLimit: 1_000_000,
        requestRateLimit: 60,
      });
      mockPrisma.quotaPolicy.update.mockResolvedValueOnce({
        id: 'qp-target',
        monthlyTokenLimit: 750_000,
        requestRateLimit: 60,
      });
      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce({
        id: 'period-target',
        userId: 'target-user-002',
        tokenLimit: 1_000_000,
        status: 'active',
      });

      const updated = await service.updatePolicyForTargetUser(
        { monthlyTokenLimit: 750_000 },
        'target-user-002',
      );

      expect(updated.monthlyTokenLimit).toBe(750_000);
      expect(mockPrisma.quotaPolicy.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'qp-target' },
          data: expect.objectContaining({ monthlyTokenLimit: 750_000 }),
        }),
      );
    });
  });

  describe('getUtcMonthBounds & getStatus', () => {
    it('should calculate accurate UTC month boundaries', () => {
      const fixedDate = new Date('2026-10-19T14:30:00.000Z');
      const bounds = service.getUtcMonthBounds(fixedDate);

      expect(bounds.periodStart.toISOString()).toBe('2026-10-01T00:00:00.000Z');
      expect(bounds.periodEnd.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    });

    it('should return honest distinct values for used, reserved, remaining, and limit', async () => {
      mockPrisma.quotaPolicy.findUnique.mockResolvedValue({
        id: 'qp-1',
        scope: 'user',
        scopeId: 'dev-user-001',
        monthlyTokenLimit: 100_000,
        requestRateLimit: 60,
      });

      mockPrisma.quotaPeriod.findUnique.mockResolvedValue({
        id: 'period-1',
        userId: 'dev-user-001',
        periodStart: new Date('2026-10-01T00:00:00.000Z'),
        periodEnd: new Date('2026-11-01T00:00:00.000Z'),
        tokenLimit: 100_000,
        actualTokens: 25_000,
        reservedTokens: 5_000,
        status: 'active',
      });

      const status = await service.getStatus('dev-user-001');

      expect(status.tokenLimit).toBe(100_000);
      expect(status.actualTokens).toBe(25_000);
      expect(status.reservedTokens).toBe(5_000);
      expect(status.remainingTokens).toBe(70_000);
      expect(status.percentUsed).toBe(25);
      expect(status.percentReserved).toBe(5);
      expect(status.resetDate).toBe('2026-11-01T00:00:00.000Z');
      expect(status.estimatedTotalCost).toBe(0.042);
    });
  });

  describe('reserveUsage', () => {
    it('should reserve estimated tokens and return remaining tokens within quota', async () => {
      mockPrisma.quotaPolicy.findUnique.mockResolvedValue({
        id: 'qp-1',
        monthlyTokenLimit: 100_000,
        requestRateLimit: 60,
      });

      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce(null);

      mockPrisma.quotaPeriod.findUnique.mockResolvedValue({
        id: 'period-1',
        userId: 'dev-user-001',
        periodStart: new Date('2026-10-01T00:00:00.000Z'),
        periodEnd: new Date('2026-11-01T00:00:00.000Z'),
        tokenLimit: 100_000,
        actualTokens: 10_000,
        reservedTokens: 0,
      });

      mockPrisma.quotaPeriod.update.mockResolvedValueOnce({
        id: 'period-1',
        tokenLimit: 100_000,
        actualTokens: 10_000,
        reservedTokens: 2_000,
      });

      const res = await service.reserveUsage({
        requestId: 'req-1',
        userId: 'dev-user-001',
        model: 'gpt-4o-mini',
        provider: 'openai',
        estimatedTokens: 2_000,
      });

      expect(res.success).toBe(true);
      expect(res.reservedTokens).toBe(2_000);
      expect(res.remainingTokens).toBe(88_000);

      expect(mockPrisma.$queryRaw).toHaveBeenCalled();
    });

    it('should reject reservation with 429 QUOTA_EXCEEDED when quota is exhausted', async () => {
      mockPrisma.quotaPolicy.findUnique.mockResolvedValue({
        id: 'qp-1',
        monthlyTokenLimit: 50_000,
        requestRateLimit: 60,
      });

      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce(null);

      mockPrisma.quotaPeriod.findUnique.mockResolvedValue({
        id: 'period-1',
        userId: 'dev-user-001',
        periodStart: new Date('2026-10-01T00:00:00.000Z'),
        periodEnd: new Date('2026-11-01T00:00:00.000Z'),
        tokenLimit: 50_000,
        actualTokens: 48_000,
        reservedTokens: 1_000,
      });

      mockPrisma.$queryRaw.mockImplementation(async (query: any) => {
        const sql = Array.isArray(query)
          ? query.join(' ')
          : query?.strings
          ? query.strings.join(' ')
          : String(query);
        if (sql.includes('UPDATE "quota_periods"')) {
          return []; // Zero rows updated: quota condition violated
        }
        if (sql.includes('SELECT "id", "tokenLimit"') || sql.includes('FROM "quota_periods"')) {
          return [
            {
              id: 'period-1',
              tokenLimit: 50_000,
              actualTokens: 49_000,
              reservedTokens: 1_000,
              periodEnd: new Date('2026-11-01T00:00:00.000Z'),
            },
          ];
        }
        return [
          {
            id: 'rec-overflow',
            requestId: 'req-overflow',
            userId: 'dev-user-001',
            reservedTokens: 2_000,
            status: 'reserved',
          },
        ];
      });

      let thrownError: any = null;
      try {
        await service.reserveUsage({
          requestId: 'req-overflow',
          userId: 'dev-user-001',
          model: 'gpt-4o-mini',
          provider: 'openai',
          estimatedTokens: 2_000,
        });
      } catch (err) {
        thrownError = err;
      }

      expect(thrownError).toBeDefined();
      expect(thrownError instanceof HttpException).toBe(true);
      expect(thrownError.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      const resp = thrownError.getResponse();
      expect(resp.error).toBe('QUOTA_EXCEEDED');
      expect(resp.tokenLimit).toBe(50_000);
      expect(resp.actualTokens).toBe(49_000);
      expect(resp.reservedTokens).toBe(1_000);
      expect(resp.remainingTokens).toBe(0);
    });

    it('should be idempotent for duplicate reservation requests with the same requestId', async () => {
      mockPrisma.quotaPolicy.findUnique.mockResolvedValue({
        id: 'qp-1',
        monthlyTokenLimit: 100_000,
        requestRateLimit: 60,
      });

      mockPrisma.$queryRaw.mockResolvedValueOnce([]);
      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce({
        requestId: 'req-duplicate',
        userId: 'dev-user-001',
        reservedTokens: 1500,
        status: 'reserved',
      });

      mockPrisma.quotaPeriod.findUnique.mockResolvedValue({
        id: 'period-1',
        tokenLimit: 100_000,
        actualTokens: 20_000,
        reservedTokens: 1500,
      });

      const res = await service.reserveUsage({
        requestId: 'req-duplicate',
        userId: 'dev-user-001',
        model: 'gpt-4o-mini',
        provider: 'openai',
        estimatedTokens: 1500,
      });

      expect(res.success).toBe(true);
      expect(res.created).toBe(false);
      expect(res.requestId).toBe('req-duplicate');
      expect(res.reservedTokens).toBe(1500);
      // Ensure no quota reservation increment for duplicate key
      expect(mockPrisma.quotaPeriod.update).not.toHaveBeenCalled();
    });

    it('should reject second concurrent request when parallel reservations would collectively exceed quota', async () => {
      mockPrisma.quotaPolicy.findUnique.mockResolvedValue({
        id: 'qp-1',
        monthlyTokenLimit: 10_000,
        requestRateLimit: 60,
      });

      mockPrisma.usageRecord.findUnique.mockResolvedValue(null);

      const currentPeriodState = {
        id: 'period-concurrency',
        userId: 'dev-user-001',
        periodStart: new Date('2026-10-01T00:00:00.000Z'),
        periodEnd: new Date('2026-11-01T00:00:00.000Z'),
        tokenLimit: 10_000,
        actualTokens: 4_000,
        reservedTokens: 0,
      };

      mockPrisma.quotaPeriod.findUnique.mockImplementation(async () => ({ ...currentPeriodState }));

      mockPrisma.$queryRaw.mockImplementation(async (query: any) => {
        const sql = Array.isArray(query)
          ? query.join(' ')
          : query?.strings
          ? query.strings.join(' ')
          : String(query);
        if (sql.includes('UPDATE "quota_periods"')) {
          if (
            currentPeriodState.actualTokens +
              currentPeriodState.reservedTokens +
              4_000 <=
            currentPeriodState.tokenLimit
          ) {
            currentPeriodState.reservedTokens += 4_000;
            return [
              {
                id: currentPeriodState.id,
                tokenLimit: currentPeriodState.tokenLimit,
                reservedTokens: currentPeriodState.reservedTokens,
                actualTokens: currentPeriodState.actualTokens,
                periodEnd: currentPeriodState.periodEnd,
              },
            ];
          }
          return []; // Conditional check fails on 2nd concurrent request
        }
        if (sql.includes('SELECT "id", "tokenLimit"') || sql.includes('FROM "quota_periods"')) {
          return [
            {
              id: currentPeriodState.id,
              tokenLimit: currentPeriodState.tokenLimit,
              reservedTokens: currentPeriodState.reservedTokens,
              actualTokens: currentPeriodState.actualTokens,
              periodEnd: currentPeriodState.periodEnd,
            },
          ];
        }
        return [
          {
            id: 'rec-conc',
            requestId: 'req-conc',
            userId: 'dev-user-001',
            reservedTokens: 4_000,
            status: 'reserved',
          },
        ];
      });

      // Request 1: requests 4,000 tokens (4,000 actual + 0 reserved + 4,000 req = 8,000 <= 10,000) -> SUCCEEDS
      const req1 = await service.reserveUsage({
        requestId: 'req-conc-1',
        userId: 'dev-user-001',
        model: 'gpt-4o-mini',
        provider: 'openai',
        estimatedTokens: 4_000,
      });
      expect(req1.success).toBe(true);
      expect(currentPeriodState.reservedTokens).toBe(4_000);

      // Request 2: concurrently attempts 4,000 tokens (4,000 actual + 4,000 reserved + 4,000 req = 12,000 > 10,000) -> REJECTED
      let req2Error: any = null;
      try {
        await service.reserveUsage({
          requestId: 'req-conc-2',
          userId: 'dev-user-001',
          model: 'gpt-4o-mini',
          provider: 'openai',
          estimatedTokens: 4_000,
        });
      } catch (err) {
        req2Error = err;
      }

      expect(req2Error).toBeDefined();
      expect(req2Error.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(req2Error.getResponse().error).toBe('QUOTA_EXCEEDED');
      // Verify quota was not breached
      expect(currentPeriodState.actualTokens + currentPeriodState.reservedTokens).toBeLessThanOrEqual(10_000);
    });
  });

  describe('reconcileUsage', () => {
    it('should reconcile successful response by updating actualTokens, releasing reservation, and computing cost', async () => {
      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-1',
        requestId: 'req-success',
        userId: 'dev-user-001',
        model: 'gpt-4o-mini',
        provider: 'openai',
        reservedTokens: 1_500,
        status: 'reserved',
        createdAt: new Date(),
      });

      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce({
        id: 'period-1',
        userId: 'dev-user-001',
        reservedTokens: 1_500,
        actualTokens: 10_000,
      });

      mockPrisma.usageRecord.update.mockResolvedValueOnce({
        id: 'rec-1',
        status: 'reconciled',
        inputTokens: 800,
        outputTokens: 400,
        tokenUsageSource: 'provider-reported',
      });

      const res = await service.reconcileUsage({
        requestId: 'req-success',
        userId: 'dev-user-001',
        success: true,
        usage: {
          promptTokens: 800,
          completionTokens: 400,
          totalTokens: 1200,
          source: 'provider-reported',
        },
      });

      expect(res.success).toBe(true);

      const periodUpdate = mockPrisma.quotaPeriod.update.mock.calls[0][0];
      expect(periodUpdate.where.id).toBe('period-1');
      expect(periodUpdate.data.reservedTokens).toEqual({ decrement: 1_500 });
      expect(periodUpdate.data.actualTokens).toEqual({ increment: 1200 });

      const recordUpdate = mockPrisma.usageRecord.update.mock.calls[0][0];
      expect(recordUpdate.data.status).toBe('reconciled');
      expect(recordUpdate.data.inputTokens).toBe(800);
      expect(recordUpdate.data.outputTokens).toBe(400);
      expect(recordUpdate.data.tokenUsageSource).toBe('provider_reported');
    });

    it('should safely release reservation on failed or timed-out requests without charging actualTokens', async () => {
      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-failed',
        requestId: 'req-fail',
        userId: 'dev-user-001',
        model: 'gpt-4o-mini',
        reservedTokens: 2_000,
        status: 'reserved',
        createdAt: new Date(),
      });

      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce({
        id: 'period-1',
        userId: 'dev-user-001',
        reservedTokens: 2_000,
        actualTokens: 10_000,
      });

      const res = await service.reconcileUsage({
        requestId: 'req-fail',
        userId: 'dev-user-001',
        success: false,
        error: 'Missing API key: provider authentication error',
      });

      expect(res.success).toBe(true);

      const periodUpdate = mockPrisma.quotaPeriod.update.mock.calls[0][0];
      expect(periodUpdate.where.id).toBe('period-1');
      expect(periodUpdate.data.reservedTokens).toEqual({ decrement: 2_000 }); // 100% reservation released atomically!
      expect(periodUpdate.data.actualTokens).toBeUndefined(); // Zero tokens deducted!

      const recordUpdate = mockPrisma.usageRecord.update.mock.calls[0][0];
      expect(recordUpdate.data.status).toBe('failed');
    });

    it('should charge configured ratio on typed errorType="TIMEOUT" with no string parsing', async () => {
      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-timeout',
        requestId: 'req-timeout-1',
        userId: 'dev-user-001',
        model: 'gpt-4o-mini',
        reservedTokens: 2_000,
        status: 'reserved',
        createdAt: new Date(),
      });

      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce({
        id: 'period-1',
        userId: 'dev-user-001',
        reservedTokens: 2_000,
        actualTokens: 10_000,
      });

      const res = await service.reconcileUsage({
        requestId: 'req-timeout-1',
        userId: 'dev-user-001',
        success: false,
        error: 'Generic upstream connection failure', // No "timeout" in error string!
        errorType: 'TIMEOUT',
      });

      expect(res.success).toBe(true);

      const periodUpdate = mockPrisma.quotaPeriod.update.mock.calls[0][0];
      expect(periodUpdate.where.id).toBe('period-1');
      expect(periodUpdate.data.reservedTokens).toEqual({ decrement: 2_000 });
      // Charged 50% default ratio (1,000 tokens)
      expect(periodUpdate.data.actualTokens).toEqual({ increment: 1_000 });

      const recordUpdate = mockPrisma.usageRecord.update.mock.calls[0][0];
      expect(recordUpdate.data.status).toBe('timeout_ambiguous');
      expect(recordUpdate.data.tokenUsageSource).toBe('estimated_timeout');
      expect(recordUpdate.data.inputTokens).toBe(1_000);
      expect(Number(recordUpdate.data.estimatedCost)).toBeGreaterThan(0);
    });

    it('should NOT treat an error containing "timed out" as a timeout when errorType is non-timeout', async () => {
      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-nontimeout',
        requestId: 'req-nontimeout-1',
        userId: 'dev-user-001',
        model: 'gpt-4o-mini',
        reservedTokens: 2_000,
        status: 'reserved',
        createdAt: new Date(),
      });

      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce({
        id: 'period-1',
        userId: 'dev-user-001',
        reservedTokens: 2_000,
        actualTokens: 10_000,
      });

      const res = await service.reconcileUsage({
        requestId: 'req-nontimeout-1',
        userId: 'dev-user-001',
        success: false,
        error: 'The local socket timed out while resolving gateway address', // Contains "timed out"
        errorType: 'PROVIDER_ERROR', // But errorType is NOT timeout!
      });

      expect(res.success).toBe(true);

      const periodUpdate = mockPrisma.quotaPeriod.update.mock.calls[0][0];
      expect(periodUpdate.where.id).toBe('period-1');
      expect(periodUpdate.data.reservedTokens).toEqual({ decrement: 2_000 });
      // Zero actual tokens charged!
      expect(periodUpdate.data.actualTokens).toBeUndefined();

      const recordUpdate = mockPrisma.usageRecord.update.mock.calls[0][0];
      expect(recordUpdate.data.status).toBe('failed');
    });

    it('should charge ratio configured in QUOTA_TIMEOUT_CHARGE_RATIO', async () => {
      (service as any).appConfig.QUOTA_TIMEOUT_CHARGE_RATIO = 0.25;

      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-custom-ratio',
        requestId: 'req-custom-ratio',
        userId: 'dev-user-001',
        model: 'gpt-4o-mini',
        reservedTokens: 2_000,
        status: 'reserved',
        createdAt: new Date(),
      });

      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce({
        id: 'period-1',
        userId: 'dev-user-001',
        reservedTokens: 2_000,
        actualTokens: 10_000,
      });

      const res = await service.reconcileUsage({
        requestId: 'req-custom-ratio',
        userId: 'dev-user-001',
        success: false,
        errorType: 'TIMEOUT',
      });

      expect(res.success).toBe(true);

      const periodUpdate = mockPrisma.quotaPeriod.update.mock.calls[0][0];
      // 25% of 2,000 = 500 tokens charged
      expect(periodUpdate.data.actualTokens).toEqual({ increment: 500 });
      expect(periodUpdate.data.reservedTokens).toEqual({ decrement: 2_000 });

      // Reset back to 0.5
      (service as any).appConfig.QUOTA_TIMEOUT_CHARGE_RATIO = 0.5;
    });

    it('should charge 0 tokens when QUOTA_TIMEOUT_CHARGE_RATIO is 0', async () => {
      (service as any).appConfig.QUOTA_TIMEOUT_CHARGE_RATIO = 0;

      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-zero-ratio',
        requestId: 'req-zero-ratio',
        userId: 'dev-user-001',
        model: 'gpt-4o-mini',
        reservedTokens: 2_000,
        status: 'reserved',
        createdAt: new Date(),
      });

      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce({
        id: 'period-1',
        userId: 'dev-user-001',
        reservedTokens: 2_000,
        actualTokens: 10_000,
      });

      const res = await service.reconcileUsage({
        requestId: 'req-zero-ratio',
        userId: 'dev-user-001',
        success: false,
        errorType: 'TIMEOUT',
      });

      expect(res.success).toBe(true);

      const periodUpdate = mockPrisma.quotaPeriod.update.mock.calls[0][0];
      expect(periodUpdate.data.reservedTokens).toEqual({ decrement: 2_000 });
      expect(periodUpdate.data.actualTokens).toBeUndefined(); // 0 tokens charged

      const recordUpdate = mockPrisma.usageRecord.update.mock.calls[0][0];
      expect(recordUpdate.data.status).toBe('timeout_ambiguous');
      expect(recordUpdate.data.inputTokens).toBe(0);

      (service as any).appConfig.QUOTA_TIMEOUT_CHARGE_RATIO = 0.5;
    });

    it('should be idempotent and not double-reconcile already completed records', async () => {
      mockPrisma.usageRecord.updateMany.mockResolvedValueOnce({ count: 0 });
      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-already',
        requestId: 'req-already',
        userId: 'dev-user-001',
        status: 'reconciled',
      });

      const res = await service.reconcileUsage({
        requestId: 'req-already',
        userId: 'dev-user-001',
        success: true,
      });

      expect(res.success).toBe(true);
      expect(mockPrisma.quotaPeriod.update).not.toHaveBeenCalled();
    });

    it('should log a warning if quota period row is missing during reconcile', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn');
      mockPrisma.usageRecord.updateMany.mockResolvedValueOnce({ count: 1 });
      mockPrisma.usageRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-missing-period',
        requestId: 'req-missing-period',
        userId: 'dev-user-001',
        model: 'gpt-4o-mini',
        reservedTokens: 1_000,
        status: 'reserved',
        createdAt: new Date(),
      });
      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce(null);

      const res = await service.reconcileUsage({
        requestId: 'req-missing-period',
        userId: 'dev-user-001',
        success: true,
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, source: 'provider-reported' },
      });

      expect(res.success).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Quota period row missing at reconcile'),
      );
    });
  });

  describe('sweepExpiredReservations', () => {
    it('should return sweptCount: 0 when no stale reservations exist', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([]); // no stale records

      const result = await service.sweepExpiredReservations(60_000);
      expect(result.sweptCount).toBe(0);
    });

    it('should sweep stale reserved records, mark them expired, and release tokens', async () => {
      const staleRecord = {
        id: 'rec-stale-1',
        userId: 'dev-user-001',
        requestId: 'req-stale-1',
        reservedTokens: 500,
        createdAt: new Date(Date.now() - 120_000),
      };

      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce({
        id: 'period-1',
        userId: 'dev-user-001',
        reservedTokens: 500,
      });

      mockPrisma.$queryRaw.mockImplementation(async (query: any) => {
        const sql = Array.isArray(query) ? query.join(' ') : query?.strings ? query.strings.join(' ') : String(query);
        if (sql.includes('SELECT "id", "userId"') && sql.includes('FROM "usage_records"')) {
          return [staleRecord];
        }
        if (sql.includes('UPDATE "quota_periods"')) {
          return [{ id: 'period-1' }];
        }
        return [];
      });

      const result = await service.sweepExpiredReservations(60_000);
      expect(result.sweptCount).toBe(1);

      expect(mockPrisma.usageRecord.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'rec-stale-1' },
          data: expect.objectContaining({
            status: 'expired',
          }),
        }),
      );
    });

    it('should log a warning if quota period row is missing during token release in sweeper', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn');
      const staleRecord = {
        id: 'rec-stale-2',
        userId: 'user-no-period',
        requestId: 'req-stale-2',
        reservedTokens: 500,
        createdAt: new Date(Date.now() - 120_000),
      };

      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce(null);

      mockPrisma.$queryRaw.mockImplementation(async (query: any) => {
        const sql = Array.isArray(query) ? query.join(' ') : query?.strings ? query.strings.join(' ') : String(query);
        if (sql.includes('SELECT "id", "userId"') && sql.includes('FROM "usage_records"')) {
          return [staleRecord];
        }
        return [];
      });

      const result = await service.sweepExpiredReservations(60_000);
      expect(result.sweptCount).toBe(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Quota period row missing when releasing expired reservation'),
      );
    });
  });

  describe('resetPeriodForDemo', () => {
    it('should reset active period actualTokens and reservedTokens to 0', async () => {
      mockPrisma.quotaPeriod.findUnique.mockResolvedValue({
        id: 'period-reset',
        userId: 'dev-user-001',
        periodStart: new Date('2026-10-01T00:00:00.000Z'),
        periodEnd: new Date('2026-11-01T00:00:00.000Z'),
        tokenLimit: 1_000_000,
        actualTokens: 50_000,
        reservedTokens: 5_000,
      });
      mockPrisma.quotaPolicy.findUnique.mockResolvedValue({
        monthlyTokenLimit: 1_000_000,
        requestRateLimit: 60,
      });

      const reset = await service.resetPeriodForDemo('dev-user-001');

      expect(reset.success).toBe(true);
      const updateCall = mockPrisma.quotaPeriod.update.mock.calls[0][0];
      expect(updateCall.where.id).toBe('period-reset');
      expect(updateCall.data.actualTokens).toBe(0);
      expect(updateCall.data.reservedTokens).toBe(0);
    });
  });

  describe('getStatus (read-only)', () => {
    it('should return active status and perform zero database writes (no update, updateMany, upsert, or create)', async () => {
      mockPrisma.quotaPeriod.update.mockClear();
      mockPrisma.quotaPeriod.updateMany.mockClear();
      mockPrisma.quotaPeriod.upsert.mockClear();
      mockPrisma.quotaPeriod.create.mockClear();
      mockPrisma.quotaPolicy.update.mockClear();
      mockPrisma.quotaPolicy.upsert.mockClear();
      mockPrisma.quotaPolicy.create.mockClear();
      mockPrisma.usageRecord.update.mockClear();
      mockPrisma.usageRecord.updateMany.mockClear();
      mockPrisma.usageRecord.create.mockClear();

      mockPrisma.quotaPolicy.findUnique.mockResolvedValueOnce({
        id: 'qp-test',
        scope: 'user',
        scopeId: 'dev-user-001',
        monthlyTokenLimit: 500_000,
        requestRateLimit: 45,
      });

      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce({
        id: 'period-test',
        userId: 'dev-user-001',
        periodStart: new Date('2026-10-01T00:00:00.000Z'),
        periodEnd: new Date('2026-11-01T00:00:00.000Z'),
        tokenLimit: 500_000,
        actualTokens: 25_000,
        reservedTokens: 5_000,
        status: 'active',
      });

      mockPrisma.usageRecord.aggregate.mockResolvedValueOnce({
        _sum: { estimatedCost: new Prisma.Decimal('0.125') },
      });

      const status = await service.getStatus('dev-user-001');

      // Assert zero database write calls were made
      expect(mockPrisma.quotaPeriod.update).not.toHaveBeenCalled();
      expect(mockPrisma.quotaPeriod.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.quotaPeriod.upsert).not.toHaveBeenCalled();
      expect(mockPrisma.quotaPeriod.create).not.toHaveBeenCalled();
      expect(mockPrisma.quotaPolicy.update).not.toHaveBeenCalled();
      expect(mockPrisma.quotaPolicy.upsert).not.toHaveBeenCalled();
      expect(mockPrisma.quotaPolicy.create).not.toHaveBeenCalled();
      expect(mockPrisma.usageRecord.update).not.toHaveBeenCalled();
      expect(mockPrisma.usageRecord.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.usageRecord.create).not.toHaveBeenCalled();

      // Assert correct returned data
      expect(status.userId).toBe('dev-user-001');
      expect(status.tokenLimit).toBe(500_000);
      expect(status.actualTokens).toBe(25_000);
      expect(status.reservedTokens).toBe(5_000);
      expect(status.remainingTokens).toBe(470_000);
      expect(status.rateLimit.limitPerMinute).toBe(45);
      expect(status.estimatedTotalCost).toBe(0.125);
    });

    it('should gracefully handle missing policy and period without performing database writes', async () => {
      mockPrisma.quotaPeriod.update.mockClear();
      mockPrisma.quotaPeriod.updateMany.mockClear();
      mockPrisma.quotaPeriod.upsert.mockClear();
      mockPrisma.quotaPeriod.create.mockClear();

      mockPrisma.quotaPolicy.findUnique.mockResolvedValueOnce(null);
      mockPrisma.quotaPeriod.findUnique.mockResolvedValueOnce(null);
      mockPrisma.usageRecord.aggregate.mockResolvedValueOnce({
        _sum: { estimatedCost: null },
      });

      const status = await service.getStatus('user-fresh-no-data');

      // Must issue zero writes
      expect(mockPrisma.quotaPeriod.update).not.toHaveBeenCalled();
      expect(mockPrisma.quotaPeriod.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.quotaPeriod.upsert).not.toHaveBeenCalled();
      expect(mockPrisma.quotaPeriod.create).not.toHaveBeenCalled();

      expect(status.userId).toBe('user-fresh-no-data');
      expect(status.tokenLimit).toBe(1_000_000);
      expect(status.actualTokens).toBe(0);
      expect(status.reservedTokens).toBe(0);
      expect(status.remainingTokens).toBe(1_000_000);
      expect(status.status).toBe('active');
      expect(status.rateLimit.limitPerMinute).toBe(60);
      expect(status.estimatedTotalCost).toBe(0);
    });
  });

  describe('getUsageLedger', () => {
    it('should expose hyphenated API values, numeric cost and the operation', async () => {
      mockPrisma.usageRecord.findMany.mockResolvedValueOnce([
        {
          id: 'u-1',
          requestId: 'req-1',
          userId: 'dev-user-001',
          conversationId: null,
          provider: 'openai',
          model: 'gpt-4o-mini',
          inputTokens: 10,
          outputTokens: 0,
          tokenUsageSource: 'estimated_timeout',
          reservedTokens: 20,
          estimatedCost: new Prisma.Decimal('0.000123'),
          status: 'timeout_ambiguous',
          operation: 'comparison',
          createdAt: new Date('2026-10-27T00:00:00.000Z'),
          reconciledAt: null,
        },
        {
          id: 'u-2',
          requestId: 'req-2',
          userId: 'dev-user-001',
          conversationId: null,
          provider: 'openai',
          model: 'gpt-4o-mini',
          inputTokens: 0,
          outputTokens: 0,
          tokenUsageSource: 'estimated',
          reservedTokens: 20,
          estimatedCost: null,
          status: 'reserved',
          operation: null,
          createdAt: new Date('2026-10-27T00:00:00.000Z'),
          reconciledAt: null,
        },
      ]);

      const [first, second] = await service.getUsageLedger('dev-user-001');

      expect(first.status).toBe('timeout-ambiguous');
      expect(first.tokenUsageSource).toBe('estimated-timeout');
      expect(first.estimatedCost).toBe(0.000123);
      expect(typeof first.estimatedCost).toBe('number');
      expect(first.operation).toBe('comparison');
      expect(second.estimatedCost).toBeNull();
      expect(second.operation).toBeNull();
    });
  });

  describe('getCostAttribution & getEgressAudit', () => {
    it('aggregates per-tenant, per-feature, and per-model cost attribution', async () => {
      mockPrisma.usageRecord.findMany.mockResolvedValueOnce([
        {
          id: 'u-1',
          requestId: 'req-1',
          userId: 'user-1',
          tenantId: 'acme',
          feature: 'prompt_studio',
          provider: 'openai',
          model: 'gpt-4o-mini',
          inputTokens: 100,
          outputTokens: 50,
          estimatedCost: new Prisma.Decimal('0.001'),
          operation: 'playground',
        },
        {
          id: 'u-2',
          requestId: 'req-2',
          userId: 'user-2',
          tenantId: 'globex',
          feature: 'conversations',
          provider: 'anthropic',
          model: 'claude-3-5-sonnet',
          inputTokens: 200,
          outputTokens: 100,
          estimatedCost: new Prisma.Decimal('0.005'),
          operation: 'conversation',
        },
      ]);

      const report = await service.getCostAttribution({
        callerUserId: 'admin-1',
        callerRole: 'admin',
      });

      expect(report.totals).toEqual({
        requests: 2,
        inputTokens: 300,
        outputTokens: 150,
        totalTokens: 450,
        estimatedCostUsd: 0.006,
      });
      expect(report.byTenant[0]).toMatchObject({ tenantId: 'globex', estimatedCostUsd: 0.005 });
      expect(report.byFeature[0]).toMatchObject({ feature: 'conversations', totalTokens: 300 });
      expect(report.truncated).toBe(false);
    });

    it('rejects invalid or inverted from/to dates with 400', async () => {
      await expect(
        service.getCostAttribution({ callerUserId: 'a', callerRole: 'admin', from: 'not-a-date' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.getCostAttribution({ callerUserId: 'a', callerRole: 'admin', to: '2026-13-45' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.getCostAttribution({
          callerUserId: 'a',
          callerRole: 'admin',
          from: '2026-12-02',
          to: '2026-12-01',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(mockPrisma.usageRecord.findMany).not.toHaveBeenCalled();
    });

    it('signals truncation when more than the record limit matched and aggregates only the limit', async () => {
      const row = (i: number) => ({
        id: `u-${i}`,
        requestId: `req-${i}`,
        userId: 'user-1',
        tenantId: 'acme',
        feature: 'f',
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 1,
        outputTokens: 1,
        estimatedCost: new Prisma.Decimal('0'),
        operation: 'op',
      });
      mockPrisma.usageRecord.findMany.mockResolvedValueOnce(Array.from({ length: 5001 }, (_, i) => row(i)));

      const report = await service.getCostAttribution({ callerUserId: 'a', callerRole: 'admin' });

      expect(report.truncated).toBe(true);
      expect(report.recordLimit).toBe(5000);
      expect(report.totals.requests).toBe(5000);
      expect(mockPrisma.usageRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 5001 }));
    });

    it('returns egress audit entries with service, model, tokens, latency, requestId and fallback flag', async () => {
      mockPrisma.usageRecord.findMany.mockResolvedValueOnce([
        {
          id: 'u-egress-1',
          requestId: 'req-eg-1',
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
          userId: 'svc-billing',
          tenantId: 'acme',
          serviceName: 'billing-worker',
          serviceKeyId: 'key-1',
          feature: 'batch_processing',
          provider: 'openai',
          model: 'gpt-4o-mini',
          inputTokens: 40,
          outputTokens: 20,
          estimatedCost: new Prisma.Decimal('0.0002'),
          latencyMs: 145,
          status: 'reconciled',
          fallbackUsed: true,
          deploymentId: 'http://fallback-gw:4000',
          createdAt: new Date('2026-12-02T00:00:00Z'),
          reconciledAt: new Date('2026-12-02T00:00:01Z'),
        },
      ]);

      const audit = await service.getEgressAudit({ serviceName: 'billing-worker' });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        serviceName: 'billing-worker',
        model: 'gpt-4o-mini',
        totalTokens: 60,
        latencyMs: 145,
        requestId: 'req-eg-1',
        fallbackUsed: true,
        deploymentId: 'http://fallback-gw:4000',
      });
    });
  });
});
