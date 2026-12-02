# Provider benchmark results — SAMPLE (simulated)

> **SAMPLE — SIMULATED DATA.** Every number in this report comes from a local fake gateway
> (`scripts/benchmark/simulate.mjs`) serving three invented models, `sim-small`, `sim-medium` and
> `sim-large`, with fixed quality, latency and price profiles. No real provider was called. The report
> shows the output format and how the routing rule and cost model behave; it is not a measurement
> of any real model. Real runs (`npm run benchmark`) are written next to this file with a timestamp name.

Gateway: simulated (local fake) · Models: `sim-small`, `sim-medium`, `sim-large` · Tasks: 10 across 5 types · Repeats: 3 · Temperature: 0

## Results by task type

| Task type | Model | Pass rate | Mean score | p50 ms | p95 ms | Avg in/out tokens | Avg cost / call | Errors |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| classification | sim-large | 100% | 1.00 | 1970 | 2417 | 51 / 180 | $0.002851 | 0/6 |
| classification | sim-medium | 100% | 1.00 | 915 | 1087 | 51 / 60 | $0.000115 | 0/6 |
| classification | sim-small | 100% | 1.00 | 243 | 265 | 51 / 40 | $0.000021 | 0/6 |
| code-review | sim-large | 100% | 1.00 | 2340 | 2489 | 91 / 180 | $0.002972 | 0/6 |
| code-review | sim-medium | 83% | 0.83 | 876 | 1095 | 91 / 60 | $0.000135 | 0/6 |
| code-review | sim-small | 33% | 0.33 | 269 | 299 | 91 / 40 | $0.000025 | 0/6 |
| extraction | sim-large | 100% | 1.00 | 2185 | 2462 | 78 / 180 | $0.002933 | 0/6 |
| extraction | sim-medium | 100% | 1.00 | 903 | 1102 | 78 / 60 | $0.000129 | 0/6 |
| extraction | sim-small | 100% | 1.00 | 225 | 288 | 78 / 40 | $0.000024 | 0/6 |
| reasoning | sim-large | 100% | 1.00 | 2121 | 2266 | 92 / 180 | $0.002976 | 0/6 |
| reasoning | sim-medium | 67% | 0.67 | 947 | 1092 | 92 / 60 | $0.000136 | 0/6 |
| reasoning | sim-small | 33% | 0.33 | 253 | 276 | 92 / 40 | $0.000025 | 0/6 |
| summarization | sim-large | 100% | 1.00 | 2515 | 2685 | 96 / 180 | $0.002988 | 0/6 |
| summarization | sim-medium | 100% | 1.00 | 907 | 1068 | 96 / 60 | $0.000138 | 0/6 |
| summarization | sim-small | 100% | 1.00 | 206 | 288 | 96 / 40 | $0.000026 | 0/6 |

## Routing matrix

| Task type | Latency budget (p95) | Monthly volume | Routed to | Pass rate | p95 ms | Why |
| --- | --- | --- | --- | --- | --- | --- |
| classification | 1500 ms | 200,000 | sim-small | 100% | 265 | cheapest with pass rate >= 90% and p95 <= 1500 ms |
| extraction | 3000 ms | 50,000 | sim-small | 100% | 288 | cheapest with pass rate >= 90% and p95 <= 3000 ms |
| summarization | 5000 ms | 30,000 | sim-small | 100% | 288 | cheapest with pass rate >= 90% and p95 <= 5000 ms |
| reasoning | 15000 ms | 10,000 | sim-large | 100% | 2266 | cheapest with pass rate >= 90% and p95 <= 15000 ms |
| code-review | 10000 ms | 5,000 | sim-large | 100% | 2489 | cheapest with pass rate >= 90% and p95 <= 10000 ms |

## Monthly cost model

Monthly cost = Σ (average cost per call for the chosen model × monthly volume of that task type).

| Strategy | Monthly cost (USD) | Mean pass rate |
| --- | --- | --- |
| all on sim-small | $6.54 | 73% |
| all on sim-medium | $35.66 | 90% |
| routed (matrix) | $50.78 | 100% |
| all on sim-large | $851.18 | 100% |
