import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ApiKeysService } from './api-keys.service';

describe('ApiKeysService', () => {
  let service: ApiKeysService;
  let stored: Map<string, any>;
  let mockPrisma: any;
  let users: Map<string, any>;

  beforeEach(() => {
    stored = new Map();
    users = new Map();
    let seq = 1;
    mockPrisma = {
      serviceApiKey: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `key-${seq++}`, createdAt: new Date(), lastUsedAt: null, revokedAt: null, rotatedFromId: null, ...data };
          stored.set(row.id, row);
          return row;
        }),
        findMany: jest.fn(async () => Array.from(stored.values())),
        findFirst: jest.fn(async ({ where }: any) =>
          Array.from(stored.values()).find((r) => r.userId === where.userId) ?? null,
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const existing = stored.get(where.id);
          if (!existing || (where.status && existing.status !== where.status)) return { count: 0 };
          stored.set(where.id, { ...existing, ...data });
          return { count: 1 };
        }),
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
      user: { findUnique: jest.fn(async ({ where }: any) => users.get(where.id) ?? null) },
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
  it('forces service principal ids into the svc- namespace', async () => {
    const generated = await service.issueKey({ serviceName: 'Billing Worker' }, 'admin-1');
    expect(generated.key.userId).toBe('svc-billing-worker');

    const custom = await service.issueKey({ serviceName: 'etl', userId: 'dev-user-001' }, 'admin-1');
    expect(custom.key.userId).toBe('svc-dev-user-001');

    const already = await service.issueKey({ serviceName: 'etl2', userId: 'svc-etl-2' }, 'admin-1');
    expect(already.key.userId).toBe('svc-etl-2');
  });

  it('rejects a principal id that collides with a non-service user but allows re-issuing for a service principal', async () => {
    users.set('svc-ghost', { id: 'svc-ghost', role: 'user' });
    await expect(service.issueKey({ serviceName: 'ghost' }, 'admin-1')).rejects.toThrow(ConflictException);

    const first = await service.issueKey({ serviceName: 'reporter' }, 'admin-1');
    users.set(first.key.userId, { id: first.key.userId, role: 'user' });
    await expect(service.issueKey({ serviceName: 'reporter' }, 'admin-1')).resolves.toBeDefined();
  });

  it('presents legacy un-namespaced principal ids in the svc- namespace and exposes scopes', async () => {
    const issued = await service.issueKey({ serviceName: 'legacy', scopes: ['usage:read'] }, 'admin-1');
    stored.get(issued.key.id).userId = 'dev-user-001';

    const principal = await service.validateKey(issued.plaintextKey);
    expect(principal?.id).toBe('svc-dev-user-001');
    expect(principal?.scopes).toEqual(['usage:read']);
  });

  it('rotates only active keys: rotated, expired and revoked keys are rejected', async () => {
    const issued = await service.issueKey({ serviceName: 'once-only' }, 'admin-1');
    await service.rotateKey(issued.key.id, {}, 'admin-1');

    await expect(service.rotateKey(issued.key.id, {}, 'admin-1')).rejects.toThrow(BadRequestException);

    stored.get(issued.key.id).status = 'expired';
    await expect(service.rotateKey(issued.key.id, {}, 'admin-1')).rejects.toThrow(BadRequestException);
  });

  it('makes concurrent rotations atomic so only one wins and no second active key is created', async () => {
    const issued = await service.issueKey({ serviceName: 'racy' }, 'admin-1');

    const results = await Promise.allSettled([
      service.rotateKey(issued.key.id, {}, 'admin-1'),
      service.rotateKey(issued.key.id, {}, 'admin-1'),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictException);
    const active = Array.from(stored.values()).filter((r) => r.serviceName === 'racy' && r.status === 'active');
    expect(active).toHaveLength(1);
  });
});
