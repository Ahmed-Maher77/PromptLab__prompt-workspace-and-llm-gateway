import { ContextTokenCounter, estimateTokens } from '../conversations/context-policy';

export type CompressionLevel = 'light' | 'moderate' | 'aggressive';

export interface CompressibleMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface PromptCompressionResult {
  messages: CompressibleMessage[];
  originalTokens: number;
  compressedTokens: number;
  tokensSaved: number;
  compressionRatio: number;
  techniquesApplied: string[];
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'by', 'from', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
  'do', 'does', 'did', 'will', 'would', 'could', 'should', 'can', 'this', 'that', 'these',
  'those', 'it', 'its', 'as', 'if', 'then', 'than', 'so', 'such', 'very', 'just', 'really',
]);

function countTokens(text: string, tokenCounter?: ContextTokenCounter): number {
  if (!text) return 0;
  if (!tokenCounter) return estimateTokens(text);
  const res = tokenCounter(text);
  return typeof res === 'number' ? res : res.tokens;
}

/**
 * Normalizes redundant whitespace outside fenced code blocks so code formatting is preserved.
 */
function normalizeWhitespacePreservingCode(text: string): string {
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part; // inside fenced code block
      return part
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/^\s+|\s+$/gm, (m) => (m.includes('\n') ? '\n' : ''))
        .trim();
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Deduplicates identical non-empty lines while preserving order and fenced code blocks. */
function deduplicateLines(text: string): string {
  const seen = new Set<string>();
  const lines = text.split('\n');
  const kept: string[] = [];
  let inCode = false;

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inCode = !inCode;
      kept.push(line);
      continue;
    }
    if (inCode || line.trim().length === 0) {
      kept.push(line);
      continue;
    }
    const key = line.trim().toLowerCase();
    if (key.length >= 16 && seen.has(key)) {
      continue;
    }
    seen.add(key);
    kept.push(line);
  }
  return kept.join('\n').trim();
}

/** Extractive sentence compressor scoring sentences by non-stopword density and query overlap. */
function extractiveCompressText(text: string, queryKeywords: Set<string>, keepRatio: number): string {
  if (text.includes('```')) return text; // preserve structured code snippets verbatim
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length <= 2) return text;

  const targetCount = Math.max(2, Math.ceil(sentences.length * keepRatio));
  if (targetCount >= sentences.length) return text;

  const scored = sentences.map((sentence, idx) => {
    const words = sentence.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    const contentWords = words.filter((w) => !STOPWORDS.has(w));
    const overlap = contentWords.filter((w) => queryKeywords.has(w)).length;
    const density = words.length > 0 ? contentWords.length / words.length : 0;
    const edgeBonus = idx === 0 || idx === sentences.length - 1 ? 0.5 : 0;
    return { idx, sentence, score: overlap * 2 + density + edgeBonus };
  });

  const selected = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, targetCount)
    .sort((a, b) => a.idx - b.idx)
    .map((s) => s.sentence);

  return selected.join(' ');
}

/**
 * Compresses assembled conversation messages prior to gateway injection, extending context compaction.
 * Never alters the pinned system instruction (index 0 when role === 'system') or the latest user message,
 * while compressing checkpoint/retained dialogue turns to fit tighter token budgets.
 */
export function compressPromptMessages(
  messages: CompressibleMessage[],
  options: {
    level?: CompressionLevel;
    targetMaxTokens?: number;
    tokenCounter?: ContextTokenCounter;
  } = {},
): PromptCompressionResult {
  const level: CompressionLevel = options.level ?? 'moderate';
  const counter = options.tokenCounter;
  const techniques = new Set<string>();

  const originalTokens = messages.reduce((sum, m) => sum + countTokens(m.content, counter), 0);

  // Extract keywords from the last user turn to guide extractive retention
  const lastUserIdx = [...messages].reverse().findIndex((m) => m.role === 'user');
  const actualLastUserIdx = lastUserIdx === -1 ? -1 : messages.length - 1 - lastUserIdx;
  const queryText = actualLastUserIdx >= 0 ? messages[actualLastUserIdx].content : '';
  const queryKeywords = new Set(
    queryText
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  );

  const keepRatio = level === 'aggressive' ? 0.45 : level === 'moderate' ? 0.65 : 0.85;

  const compressed: CompressibleMessage[] = messages.map((msg, idx) => {
    const isPinnedSystem = idx === 0 && msg.role === 'system';
    const isCurrentInput = idx === actualLastUserIdx;

    if (isPinnedSystem || isCurrentInput) {
      // Only light whitespace cleanup on pinned messages if needed
      const cleaned = level === 'light' ? msg.content : normalizeWhitespacePreservingCode(msg.content);
      if (cleaned !== msg.content) techniques.add('whitespace_normalization');
      return { ...msg, content: cleaned };
    }

    let next = normalizeWhitespacePreservingCode(msg.content);
    if (next !== msg.content) techniques.add('whitespace_normalization');

    const deduped = deduplicateLines(next);
    if (deduped !== next) techniques.add('line_deduplication');
    next = deduped;

    if (level !== 'light') {
      const extracted = extractiveCompressText(next, queryKeywords, keepRatio);
      if (extracted !== next) techniques.add('extractive_sentence_compression');
      next = extracted;
    }

    return { ...msg, content: next };
  });

  // If a strict targetMaxTokens budget is given and we are still over it, aggressively compress non-pinned turns
  if (options.targetMaxTokens && options.targetMaxTokens > 0) {
    let current = compressed.reduce((sum, m) => sum + countTokens(m.content, counter), 0);
    if (current > options.targetMaxTokens) {
      for (let i = 1; i < compressed.length; i++) {
        if (i === actualLastUserIdx) continue;
        const shrunk = extractiveCompressText(compressed[i].content, queryKeywords, 0.35);
        if (shrunk !== compressed[i].content) {
          compressed[i] = { ...compressed[i], content: shrunk };
          techniques.add('budget_guided_extractive_trim');
          current = compressed.reduce((sum, m) => sum + countTokens(m.content, counter), 0);
          if (current <= options.targetMaxTokens) break;
        }
      }
    }
  }

  const compressedTokens = compressed.reduce((sum, m) => sum + countTokens(m.content, counter), 0);
  const tokensSaved = Math.max(0, originalTokens - compressedTokens);
  const compressionRatio =
    originalTokens > 0 ? Math.round((compressedTokens / originalTokens) * 10000) / 10000 : 1;

  return {
    messages: compressed,
    originalTokens,
    compressedTokens,
    tokensSaved,
    compressionRatio,
    techniquesApplied: Array.from(techniques),
  };
}
