---
type: guide
title: "Provider Benchmark, Routing Matrix and Monthly Cost Model"
status: active
date: "2026-12-02"
---

# Provider benchmark, routing matrix and monthly cost model

PromptLab sends every model call through one LiteLLM gateway, so swapping providers is a configuration change. This benchmark answers the question that comes before the swap: **which model should handle which kind of task, and what does that cost per month?**

It runs the same task set against several providers through the gateway, scores every answer automatically, and produces three outputs:

1. **Results by task type:** pass rate, p50/p95 latency, tokens and cost per call for each model.
2. **Routing matrix:** for each task type, the cheapest model that meets the quality bar and the latency budget.
3. **Monthly cost model:** the monthly bill if one model handled everything, compared with the routed setup.

---

## What is compared

| Provider | Model (gateway name) | Why it is in the set |
| :--- | :--- | :--- |
| OpenAI | `gpt-4o-mini` | Cheap general-purpose hosted model |
| OpenAI | `gpt-4o` | Stronger, pricier sibling of the above |
| Anthropic | `claude-3-5-sonnet` | Strong model from a second vendor |
| Groq | `llama-3.1-8b-groq` | Small open-weight model on fast hosted inference |
| Ollama (local) | `gemma3-4b-local` | Open-weight model with no per-call cost |

The list lives in [`infra/litellm/benchmark.config.yaml`](../infra/litellm/benchmark.config.yaml). It is separate from the application's `config.yaml` so benchmark-only models never appear in Prompt Studio or Compare. A model whose key is missing is reported as errors; the rest of the run still completes.

## Task set

Ten tasks across five task types ([`scripts/benchmark/tasks.json`](../scripts/benchmark/tasks.json)). Every task has an automatic check, so no answer is graded by hand or by another model.

| Task type | Tasks | Check | p95 latency budget | Assumed monthly volume |
| :--- | :--- | :--- | :--- | :--- |
| classification | support-ticket intent, review sentiment | exact label | 1,500 ms | 200,000 |
| extraction | invoice fields, meeting details | JSON fields, partial credit per field | 3,000 ms | 50,000 |
| summarization | incident summary, release notes | required facts + word limit | 5,000 ms | 30,000 |
| reasoning | monthly token cost, job scheduling | final number within tolerance | 15,000 ms | 10,000 |
| code-review | SQL injection, off-by-one | multiple-choice letter | 10,000 ms | 5,000 |

The budgets and volumes are planning assumptions for a typical internal assistant, not measured traffic. Change them in `tasks.json` and the routing matrix and cost model update on the next run.

## Method

- Each task runs `--repeats` times per model (default 3) at temperature 0, one call at a time.
- **Latency** is wall-clock time for the HTTP call through the gateway, so it includes gateway overhead.
- **Cost** comes from the gateway's `x-litellm-response-cost` header. If that header is missing, it is computed from the per-token prices in `/model/info` (the same source as [ADR-012](knowledge/decisions/adr-012-model-catalog-and-structural-error-classification.md)). Unknown cost stays unknown rather than being guessed.
- **Retries and fallbacks are off** in the benchmark gateway, so every model is measured as it is.
- Failed calls count against the pass rate but not against latency or cost.

## Routing policy

For each task type the router picks **the cheapest model with a pass rate of at least 90% and a p95 latency within the budget**. If no model qualifies, it picks the highest-quality model and says so in the report. Models with unknown cost only win when no priced model qualifies.

This matches the gateway's existing stance ([ADR-015](knowledge/decisions/adr-015-health-probes-and-gateway-resilience.md)): routing is an explicit, documented choice per task type, never a silent switch to another model.

The policy deliberately does not send everything to the strongest model: small and reasoning-free models are usually good enough for classification and extraction, and a reasoning-heavy model there adds latency and cost without changing the answer.

## How to run

```bash
# 1. Start the benchmark gateway on its own port (provider keys in the environment)
cd infra/litellm && source .venv/bin/activate && cd ../..
export LITELLM_MASTER_KEY=sk-benchmark-local
export OPENAI_API_KEY=... ANTHROPIC_API_KEY=... GROQ_API_KEY=...
ollama pull gemma3:4b            # optional, for the local model
litellm --config infra/litellm/benchmark.config.yaml --port 4001

# 2. In another terminal, run the benchmark
export LITELLM_MASTER_KEY=sk-benchmark-local
npm run benchmark                                # all models on the gateway
npm run benchmark -- --models gpt-4o-mini,llama-3.1-8b-groq --repeats 5
```

Options: `--models`, `--repeats` (default 3), `--temperature` (default 0), `--min-pass` (default 0.9), `--gateway` (default `http://localhost:4001`), `--out` (default `docs/benchmark/results`).

Each run writes `docs/benchmark/results/<timestamp>.md` (the report) and `<timestamp>.json` (every call, for re-analysis).

The scoring, aggregation, routing and cost logic is covered by tests that need no API keys:

```bash
npm run test:benchmark
```

## Results

**Live results:** pending. Real runs need provider API keys and are written to [`docs/benchmark/results/`](benchmark/results/) with a timestamp name.

**Sample report (simulated):** [`SAMPLE-simulated.md`](benchmark/results/SAMPLE-simulated.md) shows the full output format using three invented models (`sim-small`, `sim-medium`, `sim-large`) served by a local fake gateway. **No real provider is called and none of its numbers describe a real model.** It exists to show how the routing rule and the cost model behave: in the sample, routing reaches a 100% pass rate at about 6% of the cost of sending everything to the largest model. Regenerate it with:

```bash
npm run benchmark:sample
```

## Limitations

- Ten tasks show the shape of the trade-off; they are not a substitute for an evaluation set built from real traffic.
- Latency depends on region, time of day and provider load. Compare models from the same run, not across runs.
- Local model latency depends on the machine running Ollama.
- Prices are the gateway's prices at the time of the run.
