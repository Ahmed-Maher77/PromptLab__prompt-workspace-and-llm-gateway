import { estimateTokens } from '../conversations/context-policy';

export interface PrefixAssemblyInput {
  systemPrompt?: string;
  sharedContext?: string;
  fewShotExamples?: Array<{ input: string; output: string }>;
  checkpointSummary?: string;
  history?: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
  userInput: string;
}

export interface PrefixStabilityReport {
  requestCount: number;
  commonPrefixChars: number;
  commonPrefixTokens: number;
  averageTotalTokens: number;
  prefixCacheHitRatio: number;
}

/**
 * Assembles chat messages with stable, reusable context FIRST (system prompt, shared context,
 * few-shot examples, checkpoint summary) and dynamic per-turn history / user input LAST.
 * This maximizes upstream provider KV/prompt prefix-cache hits (OpenAI/Anthropic/Gemini).
 */
export function assemblePrefixStableMessages(
  input: PrefixAssemblyInput,
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];

  const stableSystemSections: string[] = [];
  if (input.systemPrompt?.trim()) {
    stableSystemSections.push(input.systemPrompt.trim());
  }
  if (input.sharedContext?.trim()) {
    stableSystemSections.push(`### Shared Context\n${input.sharedContext.trim()}`);
  }
  if (input.fewShotExamples && input.fewShotExamples.length > 0) {
    const formatted = input.fewShotExamples
      .map((ex, i) => `Example ${i + 1}:\nInput: ${ex.input}\nOutput: ${ex.output}`)
      .join('\n\n');
    stableSystemSections.push(`### Examples\n${formatted}`);
  }

  if (stableSystemSections.length > 0) {
    messages.push({
      role: 'system',
      content: stableSystemSections.join('\n\n'),
    });
  }

  if (input.checkpointSummary?.trim()) {
    messages.push({
      role: 'system',
      content: input.checkpointSummary.trim(),
    });
  }

  if (input.history && input.history.length > 0) {
    for (const turn of input.history) {
      messages.push({ role: turn.role, content: turn.content });
    }
  }

  messages.push({
    role: 'user',
    content: input.userInput.trim(),
  });

  return messages;
}

/**
 * Measures the longest shared byte/token prefix across a batch of serialized prompt payloads.
 */
export function measurePrefixStability(
  messageBatches: Array<Array<{ role: string; content: string }>>,
  countFn: (text: string) => number = estimateTokens,
): PrefixStabilityReport {
  if (messageBatches.length === 0) {
    return {
      requestCount: 0,
      commonPrefixChars: 0,
      commonPrefixTokens: 0,
      averageTotalTokens: 0,
      prefixCacheHitRatio: 0,
    };
  }

  const serialized = messageBatches.map((batch) =>
    batch.map((m) => `[${m.role}] ${m.content}`).join('\n'),
  );

  let commonPrefix = serialized[0];
  for (let i = 1; i < serialized.length; i++) {
    const other = serialized[i];
    let j = 0;
    const limit = Math.min(commonPrefix.length, other.length);
    while (j < limit && commonPrefix[j] === other[j]) {
      j++;
    }
    commonPrefix = commonPrefix.slice(0, j);
  }

  const commonPrefixTokens = commonPrefix.length > 0 ? countFn(commonPrefix) : 0;
  const totalTokensList = serialized.map((s) => Math.max(1, countFn(s)));
  const averageTotalTokens =
    Math.round((totalTokensList.reduce((a, b) => a + b, 0) / totalTokensList.length) * 100) / 100;
  const prefixCacheHitRatio =
    averageTotalTokens > 0
      ? Math.min(1, Math.round((commonPrefixTokens / averageTotalTokens) * 10000) / 10000)
      : 0;

  return {
    requestCount: messageBatches.length,
    commonPrefixChars: commonPrefix.length,
    commonPrefixTokens,
    averageTotalTokens,
    prefixCacheHitRatio,
  };
}
