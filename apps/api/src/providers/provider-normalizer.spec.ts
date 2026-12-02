import { normalizeProviderRequest, normalizeProviderResponse } from './provider-normalizer';

describe('provider-normalizer', () => {
  it('clamps temperature to [0, 1], merges consecutive turns, and adds JSON instruction for Anthropic', () => {
    const normalized = normalizeProviderRequest({
      model: 'claude-3-5-sonnet',
      provider: 'anthropic',
      temperature: 1.8,
      responseFormat: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Be helpful.' },
        { role: 'user', content: 'First' },
        { role: 'user', content: 'Second' },
      ],
    });

    expect(normalized.provider).toBe('anthropic');
    expect(normalized.body.temperature).toBe(1);
    expect(normalized.body).not.toHaveProperty('response_format');
    expect(normalized.normalizationsApplied).toEqual(
      expect.arrayContaining([
        'anthropic_json_instruction',
        'merged_consecutive_turns',
        'combined_system_messages',
        'clamped_temperature',
      ]),
    );
    expect(normalized.body.messages).toEqual([
      { role: 'system', content: 'Be helpful.\n\nRespond strictly with a valid JSON object.' },
      { role: 'user', content: 'First\n\nSecond' },
    ]);
  });

  it('preserves response_format and stream_options for OpenAI-compatible requests', () => {
    const normalized = normalizeProviderRequest({
      model: 'gpt-4o-mini',
      provider: 'openai',
      temperature: 0.4,
      responseFormat: { type: 'json_object' },
      stream: true,
      messages: [{ role: 'user', content: 'Hello' }],
    });

    expect(normalized.body.response_format).toEqual({ type: 'json_object' });
    expect(normalized.body.stream).toBe(true);
    expect(normalized.body.stream_options).toEqual({ include_usage: true });
  });

  it('normalizes Anthropic-style content blocks and cached token usage details', () => {
    const res = normalizeProviderResponse({
      model: 'claude-3-5-sonnet',
      content: [{ type: 'text', text: 'Part 1 ' }, { type: 'text', text: 'Part 2' }],
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        cache_read_input_tokens: 90,
      },
    });

    expect(res.content).toBe('Part 1 Part 2');
    expect(res.usage).toEqual({
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
      cachedTokens: 90,
    });
  });
});
