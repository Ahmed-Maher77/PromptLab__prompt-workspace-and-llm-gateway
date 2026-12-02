Generated with a deterministic stub model — not real model quality

# Before / After Latency Report (Measured Against Local Mock Gateway)

> **MEASURED AGAINST A LOCAL MOCK GATEWAY.** Every latency number below was measured over
> HTTP against `scripts/benchmark/simulate.mjs` (latencyScale=0.25), not against live
> OpenAI/Anthropic endpoints.

| Optimization | Before p50 | After p50 | p50 Reduction | Before p95 | After p95 | p95 Reduction |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Comparison runs (Sequential vs Promise.all) | 840 ms | 556 ms | 33.8% | 1004 ms | 636 ms | 36.7% |
| Semantic cache (Uncached vs Cosine >= 0.88) | 211 ms | 1 ms | 99.5% | 280 ms | 211 ms | 24.6% |
| Prefix assembly (Dynamic-first vs Stable-prefix) | 252 ms | 185 ms | 26.6% | 395 ms | 236 ms | 40.3% |
| Response delivery (Full JSON wait vs SSE TTFT) | 469 ms | 109 ms | 76.8% | 748 ms | 209 ms | 72.1% |

## Measurement Notes

- Semantic cache hit count: **10/15** queries served from cache.
- Prefix-stable prompt assembly reported **882** cached prefix tokens across 8 calls.
- Streaming SSE measures Time-To-First-Token (TTFT) against full non-streamed completion wait.
