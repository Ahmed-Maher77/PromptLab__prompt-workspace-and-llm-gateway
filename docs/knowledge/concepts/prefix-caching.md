---
type: concept
title: "Prefix-Stable Prompt Assembly & KV Cache Reuse"
description: "How PromptLab orders stable instructions, shared context, and few-shot examples before dynamic user input to maximize provider prefix-cache hits"
status: active
last_updated: "2026-12-02"
---

# Prefix-Stable Prompt Assembly & KV Cache Reuse

Upstream LLM providers (OpenAI Prompt Caching, Anthropic Prompt Caching, Gemini Context Caching) cache the KV-state of identical **leading token prefixes** across requests. Any dynamic text placed before static instructions invalidates the entire prefix cache.

## Ordering Contract
`assemblePrefixStableMessages()` (`apps/api/src/llm/prefix-cache.ts`) strictly orders every prompt as:

1. **System instruction** (immutable per template/conversation)
2. **Shared static context** (`sharedContext`)
3. **Few-shot examples** (`### Examples` block, moved into the leading system message when calling chat completions with `examples`)
4. **Active checkpoint summary** (stable across turns between compactions)
5. **Retained conversation turns** (append-only window)
6. **Current dynamic user input** (always last)

## Measuring Prefix Stability
- `measurePrefixStability(messageBatches)` calculates `commonPrefixChars`, `commonPrefixTokens`, and `prefixCacheHitRatio` across a request batch.
- `normalizeProviderResponse()` extracts upstream `usage.prompt_tokens_details.cached_tokens` / `cache_read_input_tokens` into `CompletionResult.cachedTokens`.
- `scripts/benchmark/latency-before-after.mjs` measures prefix-cache token hit rate and simulated latency savings against the local mock gateway (`docs/benchmark/results/latency-before-after-mock-stub.md`).
