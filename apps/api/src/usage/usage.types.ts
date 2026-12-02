import {
  ApiTokenUsageSource,
  ApiUsageOperation,
  ApiUsageStatus,
} from '../common/enums/usage.enums';

export interface QuotaPeriodStatus {
  userId: string;
  periodId: string;
  periodStart: string;
  periodEnd: string;
  resetDate: string;
  tokenLimit: number;
  actualTokens: number;
  reservedTokens: number;
  remainingTokens: number;
  percentUsed: number;
  percentReserved: number;
  status: string;
  rateLimit: {
    limitPerMinute: number;
  };
  estimatedTotalCost: number;
}

export interface UsageRecordItem {
  id: string;
  requestId: string;
  userId: string;
  conversationId: string | null;
  tenantId?: string | null;
  feature?: string | null;
  serviceName?: string | null;
  serviceKeyId?: string | null;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokenUsageSource: ApiTokenUsageSource;
  reservedTokens: number;
  estimatedCost: number | null;
  latencyMs?: number | null;
  traceId?: string | null;
  fallbackUsed?: boolean;
  deploymentId?: string | null;
  status: ApiUsageStatus;
  operation: ApiUsageOperation | null;
  createdAt: Date;
  reconciledAt: Date | null;
}

export interface CostAttributionBreakdown {
  scope: {
    tenantId?: string;
    feature?: string;
    from?: string;
    to?: string;
  };
  totals: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
  };
  /** True when more than `recordLimit` records matched, so totals cover only the most recent ones. */
  truncated: boolean;
  recordLimit: number;
  byTenant: Array<{
    tenantId: string;
    requests: number;
    totalTokens: number;
    estimatedCostUsd: number;
  }>;
  byFeature: Array<{
    feature: string;
    requests: number;
    totalTokens: number;
    estimatedCostUsd: number;
  }>;
  byModel: Array<{
    model: string;
    requests: number;
    totalTokens: number;
    estimatedCostUsd: number;
  }>;
}

export interface EgressAuditItem {
  id: string;
  requestId: string;
  traceId: string | null;
  userId: string;
  tenantId: string | null;
  serviceName: string | null;
  serviceKeyId: string | null;
  feature: string | null;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCost: number | null;
  latencyMs: number | null;
  status: ApiUsageStatus;
  fallbackUsed: boolean;
  deploymentId: string | null;
  createdAt: Date;
  reconciledAt: Date | null;
}

import { UsageRecord } from '@prisma/client';

export interface StoredLlmResponse {
  success: boolean;
  content?: string;
  model: string;
  latencyMs: number;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    source: 'provider-reported' | 'estimated';
  };
  cost?: number | null;
  costSource?: 'provider-reported' | 'catalog-estimate';
  upstreamStatus?: number;
  traceId?: string;
  requestId?: string;
  error?: string;
  errorType?: string;
}

export interface ReservationResult {
  success: boolean;
  requestId: string;
  reservedTokens: number;
  remainingTokens: number;
  periodId: string;
  created: boolean;
  record: UsageRecord | null;
}

