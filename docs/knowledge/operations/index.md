---
type: index
title: "PromptLab Operational Guides & Runbooks"
description: "Runbooks for local development setup, environment configuration, troubleshooting, and verification"
status: active
maintainer: "PromptLab Core Team"
last_updated: "2026-10-20"
---

# PromptLab Operational Guides & Runbooks

This directory contains runbooks and operational procedures for developing, testing, deploying, and troubleshooting PromptLab.

---

## Operational Guides

| Runbook | Purpose | Link |
| :--- | :--- | :--- |
| **Local Development** | Environment setup, database push, LiteLLM gateway, and starting servers | [local-development.md](./local-development.md) |
| **Troubleshooting** | Diagnosing port collisions, LiteLLM proxy readiness, database sync, and CORS errors | [troubleshooting.md](./troubleshooting.md) |
| **Verification Suite** | Exact commands for running API/web tests, TypeScript typechecking, linting, and building | [verification-suite.md](./verification-suite.md) |
| **Tracing On-Call Runbook** | Diagnosing trace correlation, stage latency spikes, cost anomaly alerts, and OTLP/Langfuse export | [tracing-runbook.md](./tracing-runbook.md) |
| **Gateway On-Call Runbook** | Gateway readiness, SLO alerts, same-model fallovers, 429 rate limits, service API keys, and egress auditing | [gateway-runbook.md](./gateway-runbook.md) |
