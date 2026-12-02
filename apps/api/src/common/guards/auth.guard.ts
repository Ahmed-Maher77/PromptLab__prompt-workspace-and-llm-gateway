import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
  ForbiddenException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import * as crypto from 'crypto';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { AuthenticatedUser } from '../auth/authenticated-user.interface';
import {
  AUTH_CONFIG,
  ValidatedEnvironment,
} from '../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';
import { ApiKeysService } from '../../api-keys/api-keys.service';
import { getTraceContext } from '../../observability/trace-context';
import { isRequestAllowedByScopes } from '../auth/api-key-scopes';
import { SERVICE_PRINCIPAL_PREFIX } from '../../api-keys/api-keys.service';

/**
 * Production-grade, secure-by-default authentication guard.
 *
 * Guarantees:
 *  - Single source of truth: reads pre-validated config via AUTH_CONFIG.
 *  - JwtService is mandatory (not optional).
 *  - Dev tokens only allowed when IS_DEV_OR_TEST is true AND AUTH_DEV_TOKENS_ENABLED is true.
 *  - No literal dev token fallbacks; tokens must be explicitly defined.
 *  - Timing-safe comparison using SHA-256 digests.
 *  - JWTs verified cryptographically with pinned HS256 algorithm.
 *  - JWTs require 'exp' claim and enforce maximum lifetime (exp - iat <= maxLifetime).
 *  - Checks issuer and audience when configured.
 *  - Upserts authenticated user into DB with bounded TTL cache; rejects email conflicts with 409.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger(AuthGuard.name);
  // Bounded TTL cache (up to 10k users, 5 min TTL) to allow role re-syncing without unbounded memory growth
  private readonly ensuredUsers = new Map<string, number>();
  private static readonly ENSURED_USER_TTL_MS = 5 * 60 * 1000;
  private static readonly MAX_ENSURED_USERS = 10_000;

  private devAdminDigest?: Buffer;
  private devUserDigest?: Buffer;

  constructor(
    private readonly reflector: Reflector,
    @Inject(AUTH_CONFIG) private readonly authConfig: ValidatedEnvironment,
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    @Optional() private readonly apiKeysService?: ApiKeysService,
  ) {
    this.initDevDigests();
  }

  private initDevDigests(): void {
    if (
      this.authConfig.AUTH_DEV_TOKENS_ENABLED &&
      this.authConfig.IS_DEV_OR_TEST
    ) {
      if (this.authConfig.AUTH_DEV_ADMIN_TOKEN) {
        this.devAdminDigest = crypto
          .createHash('sha256')
          .update(this.authConfig.AUTH_DEV_ADMIN_TOKEN)
          .digest();
      }
      if (this.authConfig.AUTH_DEV_USER_TOKEN) {
        this.devUserDigest = crypto
          .createHash('sha256')
          .update(this.authConfig.AUTH_DEV_USER_TOKEN)
          .digest();
      }
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const request = context.switchToHttp().getRequest();
    const token = this.extractToken(request);

    if (isPublic) {
      // Public routes never reject, but a valid credential still identifies the caller so
      // handlers can tailor their response. Invalid or missing credentials are ignored.
      if (token) {
        try {
          const user = await this.resolveUserFromToken(token);
          if (user) {
            request.user = user;
          }
        } catch {
          // Treated the same as an anonymous caller.
        }
      }
      return true;
    }

    if (!token) {
      throw new UnauthorizedException('Authentication required');
    }

    const user = await this.resolveUserFromToken(token);
    if (!user) {
      throw new UnauthorizedException('Invalid authentication credentials');
    }
    this.assertNamespaceIsRespected(user);

    // Service API keys are limited to the routes their scopes allow.
    if (
      user.serviceKeyId &&
      !isRequestAllowedByScopes(user.scopes ?? [], request.method, request.originalUrl ?? request.url ?? '')
    ) {
      throw new ForbiddenException('API key scope does not permit this request.');
    }

    request.user = user;
    const traceCtx = getTraceContext();
    if (traceCtx) {
      if (user.tenantId) traceCtx.tenantId = user.tenantId;
      if (user.serviceName) traceCtx.serviceName = user.serviceName;
      if (user.serviceKeyId) traceCtx.serviceKeyId = user.serviceKeyId;
    }
    await this.ensureUserPersisted(user);
    return true;
  }

  /** Only service API keys may use ids in the `svc-` namespace; humans can't claim a service identity. */
  private assertNamespaceIsRespected(user: AuthenticatedUser): void {
    if (!user.serviceKeyId && user.id.startsWith(SERVICE_PRINCIPAL_PREFIX)) {
      throw new UnauthorizedException('Invalid authentication credentials');
    }
  }

  private extractToken(request: {
    headers: Record<string, string | string[] | undefined>;
  }): string | undefined {
    const authHeader = request.headers['authorization'];
    const apiKeyHeader = request.headers['x-api-key'];

    let token: string | undefined;
    if (
      authHeader &&
      typeof authHeader === 'string' &&
      authHeader.startsWith('Bearer ')
    ) {
      token = authHeader.substring(7).trim();
    } else if (apiKeyHeader && typeof apiKeyHeader === 'string') {
      token = apiKeyHeader.trim();
    }
    return token || undefined;
  }

  private async ensureUserPersisted(user: AuthenticatedUser): Promise<void> {
    const now = Date.now();
    const lastEnsured = this.ensuredUsers.get(user.id);
    if (lastEnsured && now - lastEnsured < AuthGuard.ENSURED_USER_TTL_MS) {
      return;
    }
    const email = user.email || `${user.id}@promptlab.local`;
    const displayName = user.displayName || user.id;
    const role: UserRole = user.role === 'admin' ? 'admin' : 'user';
    const isServicePrincipal = Boolean(user.serviceKeyId);

    try {
      await this.prisma.user.upsert({
        where: { id: user.id },
        // A service key must never rewrite an existing account's role/displayName.
        update: isServicePrincipal ? {} : { role, displayName },
        create: {
          id: user.id,
          email,
          displayName,
          role,
        },
      });

      // Maintain bounded cache size (LRU eviction of oldest key if limit reached)
      if (this.ensuredUsers.size >= AuthGuard.MAX_ENSURED_USERS) {
        const oldestKey = this.ensuredUsers.keys().next().value;
        if (oldestKey) {
          this.ensuredUsers.delete(oldestKey);
        }
      }
      this.ensuredUsers.set(user.id, now);
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException(
          `User email "${email}" is already associated with another account`,
        );
      }
      this.logger.warn(
        `Failed to upsert authenticated user ${user.id}: ${(err as Error).message}`,
      );
    }
  }

  private async resolveUserFromToken(
    token: string,
  ): Promise<AuthenticatedUser | null> {
    const candidateDigest = crypto.createHash('sha256').update(token).digest();

    // 1. Dev / test tokens: strictly allowed only when IS_DEV_OR_TEST is true AND AUTH_DEV_TOKENS_ENABLED is true
    if (
      this.authConfig.AUTH_DEV_TOKENS_ENABLED &&
      this.authConfig.IS_DEV_OR_TEST
    ) {
      if (
        this.devAdminDigest &&
        crypto.timingSafeEqual(candidateDigest, this.devAdminDigest)
      ) {
        return {
          id: 'dev-user-001',
          email: 'dev@promptlab.local',
          displayName: 'Developer Admin',
          role: 'admin',
        };
      }
      if (
        this.devUserDigest &&
        crypto.timingSafeEqual(candidateDigest, this.devUserDigest)
      ) {
        return {
          id: 'user-002',
          email: 'user2@promptlab.local',
          displayName: 'Test User',
          role: 'user',
        };
      }
    }

    // 2. Configured API keys (AUTH_API_KEYS) compared with timingSafeEqual on SHA-256 digests
    if (this.authConfig.AUTH_API_KEYS.length > 0) {
      for (const apiKey of this.authConfig.AUTH_API_KEYS) {
        if (crypto.timingSafeEqual(candidateDigest, apiKey.digest)) {
          return apiKey.user;
        }
      }
    }

    // 2.5 Per-service DB-backed hashed API keys (plk_...)
    if (this.apiKeysService && token.startsWith('plk_')) {
      const serviceUser = await this.apiKeysService.validateKey(token);
      if (serviceUser) {
        return serviceUser;
      }
      return null;
    }

    // 3. Cryptographically verified JWTs via @nestjs/jwt with pinned HS256 algorithm and claims validation
    if (
      this.authConfig.AUTH_JWT_SECRET &&
      this.authConfig.AUTH_JWT_SECRET.length >= 32
    ) {
      try {
        const verifyOptions: Record<string, unknown> = {
          secret: this.authConfig.AUTH_JWT_SECRET,
          algorithms: ['HS256'],
        };

        if (this.authConfig.AUTH_JWT_ISSUER) {
          verifyOptions.issuer = this.authConfig.AUTH_JWT_ISSUER;
        }
        if (this.authConfig.AUTH_JWT_AUDIENCE) {
          verifyOptions.audience = this.authConfig.AUTH_JWT_AUDIENCE;
        }

        const payload = await this.jwtService.verifyAsync<
          Record<string, unknown>
        >(token, verifyOptions);

        // Require both exp and iat claims
        if (
          !payload ||
          typeof payload.exp !== 'number' ||
          typeof payload.iat !== 'number'
        ) {
          return null;
        }

        const now = Math.floor(Date.now() / 1000);
        if (payload.exp <= now) {
          return null;
        }

        // Reject if iat is in the future beyond 60s clock skew
        if (payload.iat > now + 60) {
          return null;
        }

        // Enforce max token lifetime (exp - iat)
        const lifetime = payload.exp - payload.iat;
        if (
          lifetime > this.authConfig.AUTH_JWT_MAX_LIFETIME_SECONDS ||
          lifetime <= 0
        ) {
          return null;
        }

        if (payload.sub || payload.id) {
          return {
            id: String(payload.sub || payload.id),
            email:
              typeof payload.email === 'string'
                ? payload.email
                : `${payload.sub || payload.id}@promptlab.local`,
            displayName:
              typeof payload.name === 'string'
                ? payload.name
                : typeof payload.displayName === 'string'
                  ? payload.displayName
                  : 'User',
            role: payload.role === 'admin' ? 'admin' : 'user',
          };
        }
      } catch {
        // Verification failed (invalid signature, expired, alg: none, wrong secret, wrong iss/aud)
      }
    }

    return null;
  }
}
