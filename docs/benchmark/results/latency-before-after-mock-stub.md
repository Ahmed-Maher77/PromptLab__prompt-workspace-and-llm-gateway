Generated with a deterministic stub model — not real model quality

# Before / After Latency Report (Measured Against Local Mock Gateway)

> **MEASURED AGAINST A LOCAL MOCK GATEWAY.** Every latency number below was measured over
> HTTP against `scripts/benchmark/simulate.mjs` (latencyScale=0.25), not against live
> OpenAI/Anthropic endpoints.

| Optimization | Before p50 | After p50 | p50 Reduction | Before p95 | After p95 | p95 Reduction |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Comparison runs (Sequential vs Promise.all) | 784 ms | 555 ms | 29.2% | 930 ms | 632 ms | 32% |
| Semantic cache (Uncached vs real SemanticCacheService, cosine >= 0.92) | 218 ms | 1 ms | 99.5% | 286 ms | 211 ms | 26.2% |
| Prefix assembly (Dynamic-first vs Stable-prefix) | 267 ms | 162 ms | 39.3% | 313 ms | 272 ms | 13.1% |
| Response delivery (Full JSON wait vs SSE TTFT) | 470 ms | 107 ms | 77.2% | 687 ms | 138 ms | 79.9% |

## Measurement Notes

- Semantic cache hit count: **10/15** queries served from cache.
- Prefix-stable prompt assembly reported **882** cached prefix tokens across 8 calls.
- Streaming SSE measures Time-To-First-Token (TTFT) against full non-streamed completion wait.

## What is baked into these numbers

- Prefix caching: the mock gateway multiplies a request's delay by 0.72 whenever it has already seen the same system prompt (>= 120 chars) for that model (simulate.mjs). The "Stable-prefix" improvement is that coded 28% discount, not a measured provider effect.
- Streaming: the mock emits the first SSE token after 15% of the call's delay (simulate.mjs), so the TTFT-vs-full-wait gain is about 85% by construction.
- Semantic cache: the workload is built with repeats (each of the first five tasks is sent three times: twice identical, once without the trailing period), so most queries are designed to hit; a cache hit costs only a local embedding + lookup, with no network call.
- Parallel comparison: two calls with mock delays are run sequentially vs. concurrently, so the gain is roughly the shorter call's delay by construction.
- All latencies are scaled by latencyScale against invented per-model delay profiles; they say nothing about real providers.
