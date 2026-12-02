export type NormalizedProvider = 'openai' | 'anthropic' | 'gemini' | 'gateway';

export interface CanonicalChatMessage {
  role: 'system' | 'user' | 'assistant' | string;
  content: string;
}

export interface CanonicalChatRequest {
  model: string;
  provider?: string;
  messages: CanonicalChatRequestMessage[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: { type: 'json_object' };
  stream?: boolean;
}

export type CanonicalChatRequestMessage = CanonicalChatMessage;

export interface NormalizedProviderPayload {
  provider: NormalizedProvider;
  body: Record<string, unknown>;
  normalizationsApplied: string[];
}

export interface NormalizedProviderResponse {
  content: string;
  model?: string;
  usage: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    cachedTokens?: number;
  };
}

export function resolveProviderFamily(provider: string | undefined, model: string): NormalizedProvider {
  const p = (provider || '').toLowerCase();
  const m = (model || '').toLowerCase();
  if (p.includes('anthropic') || m.includes('claude')) return 'anthropic';
  if (p.includes('gemini') || p.includes('google') || m.includes('gemini')) return 'gemini';
  if (p.includes('openai') || m.startsWith('gpt-') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4')) {
    return 'openai';
  }
  return 'gateway';
}

/**
 * Normalizes a canonical chat completion request across OpenAI, Anthropic, Gemini, and generic OpenAI-compatible gateways.
 * - Hoists and combines multiple system messages at the start (preserving stable prefix ordering).
 * - Clamps temperature to provider-valid bounds ([0, 1] for Anthropic, [0, 2] otherwise).
 * - Merges consecutive same-role dialogue turns for strict-alternation providers (Anthropic / Gemini).
 * - Ensures JSON output instructions when targeting Anthropic without native json_object mode.
 */
export function normalizeProviderRequest(req: CanonicalChatRequest): NormalizedProviderPayload {
  const provider = resolveProviderFamily(req.provider, req.model);
  const normalizationsApplied: string[] = [];

  const systemParts: string[] = [];
  const dialogue: Array<{ role: string; content: string }> = [];

  for (const msg of req.messages) {
    if (msg.role === 'system') {
      if (msg.content.trim()) {
        systemParts.push(msg.content);
      }
    } else {
      dialogue.push({ role: msg.role, content: msg.content });
    }
  }

  if (
    req.responseFormat?.type === 'json_object' &&
    provider === 'anthropic' &&
    !systemParts.some((s) => s.toLowerCase().includes('json'))
  ) {
    systemParts.push('Respond strictly with a valid JSON object.');
    normalizationsApplied.push('anthropic_json_instruction');
  }

  let normalizedDialogue = dialogue;
  if (provider === 'anthropic' || provider === 'gemini') {
    const merged: Array<{ role: string; content: string }> = [];
    for (const msg of dialogue) {
      const prev = merged[merged.length - 1];
      if (prev && prev.role === msg.role) {
        prev.content = `${prev.content}\n\n${msg.content}`;
        normalizationsApplied.push('merged_consecutive_turns');
      } else {
        merged.push({ ...msg });
      }
    }
    normalizedDialogue = merged;
  }

  const normalizedMessages: Array<{ role: string; content: string }> = [];
  if (systemParts.length > 0) {
    if (systemParts.length > 1) {
      normalizationsApplied.push('combined_system_messages');
    }
    normalizedMessages.push({
      role: 'system',
      content: systemParts.join('\n\n'),
    });
  }
  normalizedMessages.push(...normalizedDialogue);

  const rawTemp = req.temperature ?? 0.7;
  const maxTemp = provider === 'anthropic' ? 1.0 : 2.0;
  const clampedTemp = Math.min(maxTemp, Math.max(0, rawTemp));
  if (clampedTemp !== rawTemp) {
    normalizationsApplied.push('clamped_temperature');
  }

  const body: Record<string, unknown> = {
    model: req.model,
    messages: normalizedMessages,
    temperature: clampedTemp,
    max_tokens: req.maxTokens ?? 1024,
  };

  if (req.responseFormat && provider !== 'anthropic') {
    body.response_format = req.responseFormat;
  }

  if (req.stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }

  return {
    provider,
    body,
    normalizationsApplied: Array.from(new Set(normalizationsApplied)),
  };
}

/**
 * Normalizes completion responses across OpenAI, Anthropic-style content blocks, and LiteLLM usage payloads.
 */
export function normalizeProviderResponse(raw: Record<string, unknown>): NormalizedProviderResponse {
  const choices = Array.isArray(raw.choices) ? raw.choices : [];
  const firstChoice = (choices[0] as Record<string, unknown> | undefined) ?? {};
  const message = (firstChoice.message as Record<string, unknown> | undefined) ?? {};
  const rawContent = message.content ?? raw.content;

  let content = '';
  if (typeof rawContent === 'string') {
    content = rawContent;
  } else if (Array.isArray(rawContent)) {
    content = rawContent
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && 'text' in block) {
          return String((block as { text?: unknown }).text ?? '');
        }
        return '';
      })
      .join('');
  }

  const usageObj = (raw.usage as Record<string, unknown> | undefined) ?? {};
  const promptDetails = (usageObj.prompt_tokens_details as Record<string, unknown> | undefined) ?? {};
  const promptTokens =
    typeof usageObj.prompt_tokens === 'number'
      ? usageObj.prompt_tokens
      : typeof usageObj.input_tokens === 'number'
        ? usageObj.input_tokens
        : undefined;
  const completionTokens =
    typeof usageObj.completion_tokens === 'number'
      ? usageObj.completion_tokens
      : typeof usageObj.output_tokens === 'number'
        ? usageObj.output_tokens
        : undefined;
  const totalTokens =
    typeof usageObj.total_tokens === 'number'
      ? usageObj.total_tokens
      : promptTokens !== undefined && completionTokens !== undefined
        ? promptTokens + completionTokens
        : undefined;
  const cachedTokens =
    typeof promptDetails.cached_tokens === 'number'
      ? promptDetails.cached_tokens
      : typeof usageObj.cache_read_input_tokens === 'number'
        ? usageObj.cache_read_input_tokens
        : undefined;

  return {
    content,
    model: typeof raw.model === 'string' ? raw.model : undefined,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
      cachedTokens,
    },
  };
}
