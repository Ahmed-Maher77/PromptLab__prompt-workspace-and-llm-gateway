-- Additive migration for LLM platform ops:
-- - batch operation enum value
-- - ServiceApiKeyStatus & BatchJobStatus enums
-- - UsageRecord attribution, correlation, egress audit and fallback metadata columns
-- - TraceEvaluation, ServiceApiKey and LlmBatchJob tables

ALTER TYPE "UsageOperation" ADD VALUE IF NOT EXISTS 'batch';

CREATE TYPE "ServiceApiKeyStatus" AS ENUM ('active', 'rotated', 'revoked', 'expired');

CREATE TYPE "BatchJobStatus" AS ENUM ('queued', 'running', 'completed', 'failed', 'cancelled');

ALTER TABLE "usage_records"
  ADD COLUMN IF NOT EXISTS "tenantId" TEXT,
  ADD COLUMN IF NOT EXISTS "feature" TEXT,
  ADD COLUMN IF NOT EXISTS "serviceName" TEXT,
  ADD COLUMN IF NOT EXISTS "serviceKeyId" TEXT,
  ADD COLUMN IF NOT EXISTS "latencyMs" INTEGER,
  ADD COLUMN IF NOT EXISTS "traceId" TEXT,
  ADD COLUMN IF NOT EXISTS "fallbackUsed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "deploymentId" TEXT;

CREATE INDEX IF NOT EXISTS "usage_records_tenantId_createdAt_idx" ON "usage_records"("tenantId", "createdAt");
CREATE INDEX IF NOT EXISTS "usage_records_feature_createdAt_idx" ON "usage_records"("feature", "createdAt");
CREATE INDEX IF NOT EXISTS "usage_records_serviceKeyId_createdAt_idx" ON "usage_records"("serviceKeyId", "createdAt");
CREATE INDEX IF NOT EXISTS "usage_records_traceId_idx" ON "usage_records"("traceId");

CREATE TABLE IF NOT EXISTS "trace_evaluations" (
  "id" TEXT NOT NULL,
  "traceId" TEXT NOT NULL,
  "evaluator" TEXT NOT NULL,
  "judgeModel" TEXT,
  "score" DOUBLE PRECISION NOT NULL,
  "maxScore" DOUBLE PRECISION NOT NULL DEFAULT 5,
  "rubric" TEXT NOT NULL DEFAULT 'overall_quality',
  "reasoning" TEXT,
  "dimensions" JSONB,
  "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "trace_evaluations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "trace_evaluations_traceId_createdAt_idx" ON "trace_evaluations"("traceId", "createdAt");

CREATE TABLE IF NOT EXISTS "service_api_keys" (
  "id" TEXT NOT NULL,
  "serviceName" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL DEFAULT 'default',
  "userId" TEXT NOT NULL,
  "role" "UserRole" NOT NULL DEFAULT 'user',
  "keyPrefix" TEXT NOT NULL,
  "keyHash" TEXT NOT NULL,
  "status" "ServiceApiKeyStatus" NOT NULL DEFAULT 'active',
  "scopes" JSONB NOT NULL DEFAULT '[]',
  "expiresAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "rotatedFromId" TEXT,
  "lastUsedAt" TIMESTAMP(3),
  "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "service_api_keys_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "service_api_keys_keyHash_key" ON "service_api_keys"("keyHash");
CREATE INDEX IF NOT EXISTS "service_api_keys_serviceName_status_idx" ON "service_api_keys"("serviceName", "status");
CREATE INDEX IF NOT EXISTS "service_api_keys_tenantId_idx" ON "service_api_keys"("tenantId");

CREATE TABLE IF NOT EXISTS "llm_batch_jobs" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL DEFAULT 'default',
  "feature" TEXT NOT NULL DEFAULT 'batch_processing',
  "status" "BatchJobStatus" NOT NULL DEFAULT 'queued',
  "totalItems" INTEGER NOT NULL,
  "completedItems" INTEGER NOT NULL DEFAULT 0,
  "failedItems" INTEGER NOT NULL DEFAULT 0,
  "items" JSONB NOT NULL,
  "results" JSONB NOT NULL DEFAULT '[]',
  "errorMessage" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "startedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),

  CONSTRAINT "llm_batch_jobs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "llm_batch_jobs_userId_createdAt_idx" ON "llm_batch_jobs"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "llm_batch_jobs_status_createdAt_idx" ON "llm_batch_jobs"("status", "createdAt");
