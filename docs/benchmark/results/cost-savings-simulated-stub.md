Generated with a deterministic stub model — not real model quality

# Simulated Cost Savings Report (SIMULATED)

> **SIMULATED REPORT.** Computed programmatically from `docs/benchmark/results/SAMPLE-simulated.json`
> (invented models `sim-small`, `sim-medium`, `sim-large` on `scripts/benchmark/simulate.mjs`),
> plus semantic-cache (real `SemanticCacheService`) and prompt-compression measurements. No live provider was called.

## 1. Complexity / Task-Type Routing Savings

| Strategy | Monthly Cost (USD) | Mean Pass Rate |
| :--- | :--- | :--- |
| All on sim-large (unrouted baseline) | $851.18 | 100% |
| All on sim-medium | $35.66 | 90% |
| Complexity-routed matrix | $50.78 | 100% |

- **Routing savings vs all-large baseline:** **$800.40 / month (94.03%)** at identical 100% pass rate.

## 2. Semantic Cache Savings (real SemanticCacheService, shipped default threshold 0.92)

- Implementation: the compiled API `SemanticCacheService` with embedder `local-deterministic-hash-v1` at its shipped default cosine threshold **0.92**. Only the last user turn is compared; the system prompt is part of the exact-match partition key.
- Workload size: 30 queries (10 unique + 20 built-in repeats/paraphrases; maximum possible hit rate 66.67%)
- Measured cache hits: 18 / 30 (**60.00%** hit rate)
- Post-cache routed monthly spend: **$20.31** (additional **$30.47** saved)

## 3. Prompt Compression Token Reduction

- Raw transcript tokens: 1458
- Compressed transcript tokens: 828
- Token reduction: **630 tokens (43.21%)**

## 4. Combined Monthly Cost Impact (SIMULATED)

- Baseline (all on `sim-large`): **$851.18**
- Routed + Semantic Cache: **$20.31**
- Total simulated monthly savings: **$830.87 (97.61%)**

## 5. What is baked into these numbers

- All prices, latencies and accuracies come from invented profiles in scripts/benchmark/simulate.mjs; nothing was measured on a real provider.
- The cache workload is built with repeats: each base query is followed by two near-duplicates, so at most 66.67% of queries can hit. The measured hit rate reflects that construction and the local hashing embedder, not production traffic.
- The post-cache monthly cost multiplies the routed cost by (1 - hit rate), i.e. it assumes production traffic repeats as often as this workload.
- The embedder is the local deterministic feature-hashing embedder, not a semantic model: similarity here is mostly lexical overlap.
- Prompt compression is measured on a synthetic transcript that deliberately contains duplicated lines, so the reduction is an upper-bound illustration.
