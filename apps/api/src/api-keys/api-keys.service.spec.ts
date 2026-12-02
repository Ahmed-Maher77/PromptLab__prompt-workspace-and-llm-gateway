import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ApiKeysService } from './api-keys.service';

describe('ApiKeysService', () => {
  let service: ApiKeysService;
  let stored: Map<string, any>;
  let mockPrisma: any;

  beforeEach(() => {
    stored = new Map();
    let seq = 1;
    mockPrisma = {
      serviceApiKey: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `key-${seq++}`, createdAt: new Date(), lastUsedAt: null, revokedAt: null, rotatedFromId: null, ...data };
          stored.set(row.id, row);
          return row;
        }),
        findMany: jest.fn(async () => Array.from(stored.values())),
        findUnique: jest.fn(async ({ where }: any) => {
          if (where.id) return stored.get(where.id) ?? null;
          if (where.keyHash) {
            return Array.from(stored.values()).find((r) => r.keyHash === where.keyHash) ?? null;
          }
          return null;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const existing = stored.get(where.id);
          const updated = { ...existing, ...data };
          stored.set(where.id, updated);
          return updated;
        }),
      },
      $transaction: jest.fn(async (cb: (tx: any) => Promise<any>) => cb(mockPrisma)),
    };

    service = new ApiKeysService(mockPrisma);
  });

  it('issues SHA-256 hashed keys, validates active keys, and never stores plaintext', async () => {
    const issued = await service.issueKey(
      { serviceName: 'billing-worker', tenantId: 'acme', role: 'user', expiresInDays: 30 },
      'admin-1',
    );

    expect(issued.plaintextKey.startsWith('plk_')).toBe(true);
    expect(issued.key.keyPrefix).toBe(issued.plaintextKey.slice(0, 12));
    expect((issued.key as any).keyHash).toBeUndefined();

    const storedRow = stored.get(issued.key.id);
    expect(storedRow.keyHash).toBe(service.hashKey(issued.plaintextKey));
    expect(storedRow.keyHash).not.toBe(issued.plaintextKey);

    const authUser = await service.validateKey(issued.plaintextKey);
    expect(authUser).toMatchObject({
      serviceName: 'billing-worker',
      tenantId: 'acme',
      serviceKeyId: issued.key.id,
      role: 'user',
    });
  });

  it('rotates keys atomically so the old key is invalidated and the new key works', async () => {
    const first = await service.issueKey({ serviceName: 'etl-job' }, 'admin-1');
    const rotated = await service.rotateKey(first.key.id, { expiresInDays: 60 }, 'admin-1');

    expect(rotated.key.rotatedFromId).toBe(first.key.id);
    expect(await service.validateKey(first.plaintextKey)).toBeNull();
    expect(await service.validateKey(rotated.plaintextKey)).not.toBeNull();
  });

  it('revokes keys immediately and rejects rotation of revoked keys', async () => {
    const issued = await service.issueKey({ serviceName: 'notifier' }, 'admin-1');
    await service.revokeKey(issued.key.id);

    expect(await service.validateKey(issued.plaintextKey)).toBeNull();
    await expect(service.rotateKey(issued.key.id, {}, 'admin-1')).rejects.toThrow(BadRequestException);
    await expect(service.revokeKey('missing-id')).rejects.toThrow(NotFoundException);
  });

  it('rejects expired keys and transitions their status to expired', async () => {
    const issued = await service.issueKey({ serviceName: 'cron-sync', expiresInDays: 1 }, 'admin-1');
    const row = stored.get(issued.key.id);
    row.expiresAt = new Date(Date.now() - 10_000);

    expect(await service.validateKey(issued.plaintextKey)).toBeNull();
    expect(stored.get(issued.key.id).status).toBe('expired');
  });
});
