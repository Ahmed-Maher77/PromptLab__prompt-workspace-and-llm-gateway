import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AuthenticatedUser } from '../common/auth/authenticated-user.interface';
import { IssueServiceKeyDto, RotateServiceKeyDto } from './dto/api-keys.dto';

export const SERVICE_API_KEY_PREFIX = 'plk_';

export interface ServiceKeyMetadata {
  id: string;
  serviceName: string;
  tenantId: string;
  userId: string;
  role: string;
  keyPrefix: string;
  status: string;
  scopes: string[];
  expiresAt: Date | null;
  revokedAt: Date | null;
  rotatedFromId: string | null;
  lastUsedAt: Date | null;
  createdBy: string;
  createdAt: Date;
}

export interface IssuedServiceKeyResponse {
  key: ServiceKeyMetadata;
  /** Plaintext key is returned once at issuance/rotation and never stored unhashed. */
  plaintextKey: string;
}

@Injectable()
export class ApiKeysService {
  private readonly logger = new Logger(ApiKeysService.name);

  constructor(private readonly prisma: PrismaService) {}

  hashKey(plaintextKey: string): string {
    return crypto.createHash('sha256').update(plaintextKey).digest('hex');
  }

  private generatePlaintextKey(): { plaintextKey: string; keyPrefix: string; keyHash: string } {
    const raw = crypto.randomBytes(32).toString('base64url');
    const plaintextKey = `${SERVICE_API_KEY_PREFIX}${raw}`;
    const keyPrefix = plaintextKey.slice(0, 12);
    const keyHash = this.hashKey(plaintextKey);
    return { plaintextKey, keyPrefix, keyHash };
  }

  private computeExpiry(expiresInDays?: number): Date | null {
    if (expiresInDays === undefined) {
      return new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
    }
    return new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);
  }

  private toMetadata(row: any): ServiceKeyMetadata {
    return {
      id: row.id,
      serviceName: row.serviceName,
      tenantId: row.tenantId,
      userId: row.userId,
      role: row.role,
      keyPrefix: row.keyPrefix,
      status: row.status,
      scopes: Array.isArray(row.scopes) ? (row.scopes as string[]) : [],
      expiresAt: row.expiresAt ?? null,
      revokedAt: row.revokedAt ?? null,
      rotatedFromId: row.rotatedFromId ?? null,
      lastUsedAt: row.lastUsedAt ?? null,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
    };
  }

  async issueKey(dto: IssueServiceKeyDto, adminUserId: string): Promise<IssuedServiceKeyResponse> {
    const serviceName = dto.serviceName.trim();
    if (!serviceName) {
      throw new BadRequestException('serviceName is required.');
    }

    const { plaintextKey, keyPrefix, keyHash } = this.generatePlaintextKey();
    const tenantId = dto.tenantId?.trim() || 'default';
    const userId = dto.userId?.trim() || `svc-${serviceName.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`;
    const role = dto.role === 'admin' ? 'admin' : 'user';
    const expiresAt = this.computeExpiry(dto.expiresInDays);

    const created = await this.prisma.serviceApiKey.create({
      data: {
        serviceName,
        tenantId,
        userId,
        role,
        keyPrefix,
        keyHash,
        status: 'active',
        scopes: (dto.scopes ?? ['llm:execute']) as any,
        expiresAt,
        createdBy: adminUserId,
      },
    });

    this.logger.log(`Issued service API key ${created.id} (${keyPrefix}...) for service "${serviceName}"`);
    return {
      key: this.toMetadata(created),
      plaintextKey,
    };
  }

  async listKeys(serviceName?: string): Promise<ServiceKeyMetadata[]> {
    const rows = await this.prisma.serviceApiKey.findMany({
      where: serviceName ? { serviceName } : undefined,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => this.toMetadata(r));
  }

  async rotateKey(id: string, dto: RotateServiceKeyDto, adminUserId: string): Promise<IssuedServiceKeyResponse> {
    const existing = await this.prisma.serviceApiKey.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Service API key "${id}" not found.`);
    }
    if (existing.status === 'revoked') {
      throw new BadRequestException('Cannot rotate a revoked API key.');
    }

    const { plaintextKey, keyPrefix, keyHash } = this.generatePlaintextKey();
    const expiresAt = this.computeExpiry(dto.expiresInDays);

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.serviceApiKey.update({
        where: { id: existing.id },
        data: {
          status: 'rotated',
          revokedAt: new Date(),
        },
      });

      return tx.serviceApiKey.create({
        data: {
          serviceName: existing.serviceName,
          tenantId: existing.tenantId,
          userId: existing.userId,
          role: existing.role,
          keyPrefix,
          keyHash,
          status: 'active',
          scopes: existing.scopes as any,
          expiresAt,
          rotatedFromId: existing.id,
          createdBy: adminUserId,
        },
      });
    });

    this.logger.log(`Rotated service API key ${existing.id} -> ${created.id} (${keyPrefix}...)`);
    return {
      key: this.toMetadata(created),
      plaintextKey,
    };
  }

  async revokeKey(id: string): Promise<ServiceKeyMetadata> {
    const existing = await this.prisma.serviceApiKey.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Service API key "${id}" not found.`);
    }

    const updated = await this.prisma.serviceApiKey.update({
      where: { id },
      data: {
        status: 'revoked',
        revokedAt: new Date(),
      },
    });

    this.logger.warn(`Revoked service API key ${id} for service "${updated.serviceName}"`);
    return this.toMetadata(updated);
  }

  /**
   * Validates a candidate service key (`plk_...`) against SHA-256 hashed keys in PostgreSQL.
   * Rejects rotated, revoked, or expired keys using timing-safe hash comparison.
   */
  async validateKey(rawKey: string): Promise<AuthenticatedUser | null> {
    if (!rawKey || !rawKey.startsWith(SERVICE_API_KEY_PREFIX)) {
      return null;
    }

    const candidateHash = this.hashKey(rawKey);
    const record = await this.prisma.serviceApiKey.findUnique({
      where: { keyHash: candidateHash },
    });
    if (!record) {
      return null;
    }

    const expectedBuf = Buffer.from(record.keyHash, 'hex');
    const actualBuf = Buffer.from(candidateHash, 'hex');
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      return null;
    }

    if (record.status !== 'active') {
      return null;
    }

    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
      await this.prisma.serviceApiKey
        .update({
          where: { id: record.id },
          data: { status: 'expired' },
        })
        .catch(() => undefined);
      return null;
    }

    await this.prisma.serviceApiKey
      .update({
        where: { id: record.id },
        data: { lastUsedAt: new Date() },
      })
      .catch(() => undefined);

    return {
      id: record.userId,
      email: `${record.userId}@service.promptlab.local`,
      displayName: `${record.serviceName} (Service)`,
      role: record.role,
      tenantId: record.tenantId,
      serviceName: record.serviceName,
      serviceKeyId: record.id,
    };
  }
}
