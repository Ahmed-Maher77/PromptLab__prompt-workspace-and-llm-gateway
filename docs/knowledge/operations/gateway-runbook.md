---
type: runbook
title: "LLM Gateway On-Call Runbook"
description: "Operational procedures for gateway availability, latency SLOs, same-model failovers, 429 throttling, service API keys, and egress auditing"
status: active
maintainer: "PromptLab Core Team"
last_updated: "2026-12-02"
---

# LLM Gateway On-Call Runbook

This runbook covers incidents and alerts for PromptLab's gateway layer (`ProvidersService`, LiteLLM Proxy, per-service API keys, rate limits, and egress auditing).

---

## 1. Service Level Objectives (SLOs)

| Metric | Target | Alert Rule |
| :--- | :--- | :--- |
| Availability (non-rate-limited requests) | `>= 99.5%` | `PromptLabGatewayAvailabilitySloBreach` |
| End-to-end p50 latency | `<= 1500 ms` | `PromptLabGatewayP50LatencySloBreach` |
| End-to-end p95 latency | `<= 4000 ms` | `PromptLabGatewayP95LatencySloBreach` |
| Same-model fallback rate | `< 0.1 req/s` | `PromptLabSameModelFallbackSpike` |

Machine-readable Prometheus alert definitions live in `infra/monitoring/gateway-slo-alerts.yaml`, and live SLO compliance is served by `GET /api/observability/slos`.

---

## 2. Incident Procedures

### A. Readiness Failure (`GET /api/health/ready` returns 503)
1. Inspect the RFC 9457 body from `GET /api/health/ready` or `GET /api/health`.
2. If `gateway.status == "down"`:
   - Verify LiteLLM process / container (`docker compose ps litellm` or `npm run start:gateway`).
   - Confirm `LITELLM_GATEWAY_URL` and `LITELLM_MASTER_KEY` match `infra/litellm/config.yaml`.
   - Check whether fallback deployments in `LITELLM_FALLBACK_GATEWAY_URLS` are healthy.

### B. Same-Model Fallback Spike
Per [ADR-020](../decisions/adr-020-same-model-deployment-fallback.md), PromptLab fails over **only within the same model** on `gateway_unreachable`, `provider_error` (5xx), or `provider_rate_limited` (429).
1. Inspect `GET /api/usage/egress-audit` for rows with `fallbackUsed: true` and note `deploymentId`.
2. Check logs for `[ProvidersService] Same-model failover` warnings to see `primaryErrorType`.
3. If the primary deployment is in LiteLLM cooldown (`allowed_fails: 3`, `cooldown_time: 30`), verify upstream provider status and fallback API key quota (`OPENAI_FALLBACK_API_KEY` / `ANTHROPIC_FALLBACK_API_KEY`).

### C. Elevated HTTP 429 Rate Limits
1. Distinguish between:
   - **PromptLab token-bucket rate limit (`RATE_LIMIT_EXCEEDED`)**: check `Retry-After` header and `QuotaPolicy.requestRateLimit` (`GET /api/usage/policy`).
   - **Monthly token quota (`QUOTA_EXCEEDED`)**: check `GET /api/usage/status`.
   - **Upstream provider 429 (`provider_rate_limited`)**: check LiteLLM logs and fallback deployment capacity.
2. Never disable `IpThrottlerGuard` or `UserThrottlerGuard` in production; adjust per-user `requestRateLimit` via `PUT /api/usage/policy/:userId` if a legitimate tenant needs higher burst capacity.

### D. Compromised or Expired Service API Key (`plk_...`)
1. List keys to identify `keyPrefix` and `serviceName`:
   ```bash
   curl -s -H "x-api-key: $ADMIN_KEY" http://localhost:3100/api/api-keys
   ```
2. Revoke immediately (`POST /api/api-keys/:id/revoke`) or rotate atomically (`POST /api/api-keys/:id/rotate`).
3. Audit recent egress calls for that service:
   ```bash
   curl -s -H "x-api-key: $ADMIN_KEY" "http://localhost:3100/api/usage/egress-audit?serviceName=<name>"
   ```

### E. Egress & Cost Audit Investigation
- Query `GET /api/usage/egress-audit` (filterable by `serviceName`, `model`, `tenantId`) for per-call `serviceName`, `model`, `inputTokens`, `outputTokens`, `latencyMs`, `requestId`, `traceId`, `fallbackUsed`, and `deploymentId`.
- Query `GET /api/usage/attribution` for per-tenant and per-feature cost rollups.
