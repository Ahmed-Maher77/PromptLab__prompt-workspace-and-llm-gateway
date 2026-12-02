---
type: runbook
title: "Tracing & Observability On-Call Runbook"
description: "Operational procedures for diagnosing OTel/Langfuse export failures, missing traces, cost anomaly alerts, and latency SLO breaches"
status: active
maintainer: "PromptLab Core Team"
last_updated: "2026-12-02"
---

# Tracing & Observability On-Call Runbook

This runbook covers alerts and incidents for PromptLab's distributed tracing, stage latency metrics, LLM-as-judge evaluations, and cost anomaly detector (`ObservabilityModule`).

---

## 1. Alert & Symptom Matrix

| Symptom / Alert | Severity | Primary Source | Immediate Action |
| :--- | :--- | :--- | :--- |
| `ObservabilityStatus.otelConfigured == false` or collector drop | Warning | `GET /api/observability/status` | Check `OTEL_EXPORTER_OTLP_ENDPOINT` and collector `/v1/traces` reachability. |
| Cost Anomaly Alert (`tokens` or `cost_usd` spike) | Warning / Critical | `GET /api/observability/alerts` | Inspect offending `traceId`, `feature`, `userId`, and `model` in `/observability`. |
| Latency SLO Breach (`latency_p50` / `latency_p95`) | Warning / Critical | `GET /api/observability/slos` & `GET /api/observability/metrics` | Compare per-stage p50/p95 (`quota_reserve`, `retrieval`, `compaction`, `gateway_call`) to isolate bottleneck. |
| Availability SLO Breach (`< 99.5%`) | Critical | `GET /api/observability/slos` | Inspect traces with `status=error` (excludes `rate_limited` per ADR-015) and check [Gateway Runbook](./gateway-runbook.md). |
| Missing/Broken Trace Correlation | Warning | Response `X-Trace-Id` vs `/api/observability/traces?traceId=<X-Trace-Id>` (a request can produce several trace records sharing that id; each record has its own unique `id`) | Verify `requestIdHandler` is mounted before routes and clients do not strip `X-Trace-Id` / `traceparent`. |

---

## 2. Triage Procedures

### A. Verifying End-to-End Trace Correlation
Every HTTP request receives a W3C 32-hex `traceId` in `requestIdHandler`, echoed on:
- Response header `X-Trace-Id`
- Error responses (`application/problem+json` `traceId` field)
- Execution responses (`traceId`) and `usage_records.traceId`
- Upstream gateway requests (`traceparent: 00-{traceId}-{spanId}-01`, `x-litellm-trace-id`)

```bash
curl -s -D - -H "x-api-key: $ADMIN_KEY" http://localhost:3100/api/observability/metrics | head -n 20
```

If `X-Trace-Id` differs from the trace ID stored in `GET /api/observability/traces`:
1. Confirm `traceparent` sent by the client is non-zero 32-hex (`00-<32hex>-<16hex>-01`). All-zero IDs are rejected per W3C Trace Context and regenerated.
2. Check that async work uses `LlmExecutionService.execute()` inside the request's `AsyncLocalStorage` context or passes `traceId` explicitly.

### B. Investigating Cost Anomaly Alerts
1. Query active alerts:
   ```bash
   curl -s -H "x-api-key: $ADMIN_KEY" http://localhost:3100/api/observability/alerts
   ```
2. Look up the flagged trace record (the alert's `traceId` field holds the unique trace record id):
   ```bash
   curl -s -H "x-api-key: $ADMIN_KEY" http://localhost:3100/api/observability/traces/<recordId>
   ```
3. Inspect the trace's spans and attributes:
   - Check `compaction.*` or `prompt.compress` spans: did an uncompacted conversation or missing prompt compression inflate `inputTokens`?
   - Check `router.classify` span: was `complex` routing unexpectedly triggered on bulk traffic?
   - Check `usage/attribution` (`GET /api/usage/attribution`) to verify whether a single `tenantId` or `feature` drove the spike.
4. Mitigate runaway spend if needed:
   - Lower the user's `monthlyTokenLimit` or `requestRateLimit` via `PUT /api/usage/policy/:userId`.
   - Enable `SEMANTIC_CACHE_ENABLED=true` or lower `SEMANTIC_CACHE_THRESHOLD` slightly (e.g. `0.90`) for repetitive workloads.

### C. Diagnosing Per-Stage Latency Spikes
Query stage p50/p95 breakdown:
```bash
curl -s -H "x-api-key: $ADMIN_KEY" http://localhost:3100/api/observability/metrics
```
- **`quota_reserve` / `quota_reconcile` p95 > 150ms**: PostgreSQL lock contention on `quota_periods` or `usage_records`. Check `pg_stat_activity` for long-running transactions.
- **`retrieval` p95 > 200ms**: Large uncompacted conversation history loaded in `loadContextState`. Prompt the user/workflow to compact older turns.
- **`gateway_call` p95 > 3500ms**: Upstream provider latency or retry backoff. Cross-reference with [Gateway Runbook](./gateway-runbook.md).
- **`semantic_cache` p95 > 50ms**: Gateway embedder latency; switch to local deterministic embedder or check `/v1/embeddings` health.

### D. OTLP / Langfuse Export Failures
- Telemetry export runs off the request path in `BatchSpanProcessor` (queue size 2,048, batch 256, 5 s export timeout).
- An unreachable collector logs `Telemetry export failed` warnings and drops oldest spans when the queue fills — **it never fails user requests**.
- Verify `OTEL_EXPORTER_OTLP_ENDPOINT` (e.g. `http://localhost:4318`) and `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` / `LANGFUSE_HOST`.
- Remember: `ENABLE_TELEMETRY=false` disables both OTLP export and the in-memory ring buffer.

### E. LLM-as-Judge Quality Regressions
If judge scores (`GET /api/observability/traces/:traceId/evaluations`) drop unexpectedly:
1. Check whether `evaluator` is `llm-judge` or `heuristic-fallback` (fallback activates if the judge model gateway call failed).
2. Compare `promptVersionId` / `model` across recent traces and review `reasoning` + `dimensions`.
