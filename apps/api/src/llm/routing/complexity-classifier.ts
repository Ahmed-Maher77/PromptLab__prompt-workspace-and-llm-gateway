export type ComplexityTier = 'simple' | 'moderate' | 'complex';

export interface ComplexityClassification {
  tier: ComplexityTier;
  score: number; // 0..1
  taskType: 'classification' | 'extraction' | 'summarization' | 'reasoning' | 'code-review' | 'general';
  reasons: string[];
}

const COMPLEX_SIGNALS = [
  /\b(architect|architecture|trade-?off|prove|proof|theorem|algorithm|distributed|concurrency|deadlock|refactor|security audit|root cause)\b/i,
  /\b(step by step|multi-step|compare and contrast|design a system)\b/i,
  /```[\s\S]+```/,
];

const SIMPLE_SIGNALS = [
  /\b(classify|sentiment|yes or no|true or false|one word|extract|label|translate)\b/i,
];

/**
 * Classifies prompt complexity into simple / moderate / complex using deterministic structural signals
 * (token/character length, multi-turn depth, code blocks, reasoning keywords, and JSON schema constraints).
 */
export function classifyQueryComplexity(
  messages: Array<{ role: string; content: string }>,
  taskTypeHint?: string,
): ComplexityClassification {
  const combined = messages.map((m) => m.content || '').join('\n');
  const wordCount = combined.trim().split(/\s+/).filter(Boolean).length;
  const reasons: string[] = [];
  let score = 0.25;

  if (wordCount > 350) {
    score += 0.35;
    reasons.push(`long_context(${wordCount}w)`);
  } else if (wordCount > 100) {
    score += 0.15;
    reasons.push(`medium_context(${wordCount}w)`);
  } else {
    reasons.push(`short_context(${wordCount}w)`);
  }

  if (messages.length > 6) {
    score += 0.15;
    reasons.push(`multi_turn(${messages.length})`);
  }

  let matchedComplex = false;
  for (const re of COMPLEX_SIGNALS) {
    if (re.test(combined)) {
      score += 0.25;
      matchedComplex = true;
    }
  }
  if (matchedComplex) reasons.push('complex_reasoning_or_code_signals');

  if (SIMPLE_SIGNALS.some((re) => re.test(combined)) && !matchedComplex && wordCount <= 120) {
    score -= 0.15;
    reasons.push('simple_classification_or_extraction_signal');
  }

  const clamped = Math.max(0, Math.min(1, Math.round(score * 100) / 100));
  const tier: ComplexityTier = clamped >= 0.65 ? 'complex' : clamped >= 0.35 ? 'moderate' : 'simple';

  const inferredTaskType: ComplexityClassification['taskType'] =
    taskTypeHint && ['classification', 'extraction', 'summarization', 'reasoning', 'code-review'].includes(taskTypeHint)
      ? (taskTypeHint as ComplexityClassification['taskType'])
      : /```|\b(bug|code|function|class|refactor)\b/i.test(combined)
        ? 'code-review'
        : /\b(summarize|summary|tldr)\b/i.test(combined)
          ? 'summarization'
          : /\b(extract|json|fields)\b/i.test(combined)
            ? 'extraction'
            : /\b(classify|category|sentiment|label)\b/i.test(combined)
              ? 'classification'
              : matchedComplex
                ? 'reasoning'
                : 'general';

  return {
    tier,
    score: clamped,
    taskType: inferredTaskType,
    reasons,
  };
}
