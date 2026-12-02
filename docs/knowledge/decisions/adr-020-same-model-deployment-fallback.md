---
type: decision
id: ADR-020
title: "Same-Model Deployment Fallback (No Cross-Model Substitution)"
status: accepted
date: "2026-12-02"
deciders: ["PromptLab Core Team"]
---

# ADR-020 — Same-Model Deployment Fallback (No Cross-Model Substitution)

## Context
[ADR-015](./adr-015-health-probes-and-gateway-resilience.md) explicitly forbids silent cross-model fallbacks because switching from one model to another (e.g. `gpt-4o` to `gpt-4o-mini`) changes pricing, output behaviour, and token accounting without the caller's consent — which is especially harmful for side-by-side Comparison runs and quota reconciliation.

However, a single upstream provider deployment or gateway endpoint can suffer transient `429` rate limits, `5xx` errors, or connection failures (`gateway_unreachable`). We need high-availability failover without violating ADR-015's model-fidelity guarantee.

## Decision
We implement **explicit same-model deployment fallback**:

1. **Same Model Only:** `ProvidersService.executeChatCompletion()` may fail over only to secondary deployments serving the **exact same logical model** (configured via `LITELLM_FALLBACK_GATEWAY_URLS` or per-call `fallbackDeployments`, and secondary same-model entries in `infra/litellm/config.yaml`). It **never** substitutes a different model ID.
2. **Retryable Error Classes Only:** Failover triggers strictly on `gateway_unreachable`, `provider_error` (HTTP 5xx), or `provider_rate_limited` (HTTP 429). It **never** fails over on `invalid_request` (400/422), `provider_auth_error` (401/403), `provider_quota_error`, or `timeout` (so total elapsed time stays inside `LLM_REQUEST_TIMEOUT_MS`).
3. **Full Observability & Response Visibility:** Every failover:
   - Emits a structured `WARN` log identifying the model, primary deployment, fallback deployment, error type, `requestId`, and `traceId`.
   - Records `fallback: { used, primaryDeployment, activeDeployment, attempts, primaryErrorType }` on `CompletionResult` and `LlmExecutionResult`.
   - Propagates `fallbackUsed` and `deploymentId` into OpenTelemetry span attributes and `usage_records`.

## Consequences
- **Positive:** Preserves model behaviour, pricing contracts, and Comparison experiment validity while surviving single-deployment or single-region outages.
- **Negative:** Requires secondary gateway deployments or provider credentials (`OPENAI_FALLBACK_API_KEY`, `ANTHROPIC_FALLBACK_API_KEY`) to be provisioned when used in production.
- **Verification:** Covered by `providers.service.spec.ts` (same-model failover on 503/unreachable, no failover on 400/401/timeout, model never changed) and `gateway-config.spec.ts`.
