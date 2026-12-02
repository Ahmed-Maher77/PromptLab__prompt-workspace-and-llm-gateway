import { compressPromptMessages } from './prompt-compressor';

describe('compressPromptMessages', () => {
  it('compresses redundant whitespace, duplicate lines, and older turns while keeping system prompt and latest user query intact', () => {
    const messages = [
      { role: 'system' as const, content: 'You are a concise backend architect.' },
      {
        role: 'user' as const,
        content: [
          'We discussed database indexing earlier.   Please note   all queries use Postgres.',
          'We discussed database indexing earlier.   Please note   all queries use Postgres.',
          'The weather today is sunny and pleasant outside the office.',
          'Remember that latency SLO for API reads is 200ms.',
          'Also remember to validate all user input strictly.',
          'Unrelated filler sentence about coffee mugs on the desk.',
        ].join(' '),
      },
      {
        role: 'assistant' as const,
        content:
          'Understood.   We will keep Postgres indexing in mind.\n\n' +
          'Understood.   We will keep Postgres indexing in mind.\n\n' +
          'I noted the 200ms API latency SLO. Additionally there was some extra prose here. Another unrelated note about keyboard switches.',
      },
      { role: 'user' as const, content: 'What Postgres index should we pick for latency SLO?' },
    ];

    const result = compressPromptMessages(messages, { level: 'moderate' });

    expect(result.compressedTokens).toBeLessThan(result.originalTokens);
    expect(result.tokensSaved).toBeGreaterThan(0);
    expect(result.compressionRatio).toBeLessThan(1);
    expect(result.messages[0].content).toBe('You are a concise backend architect.');
    expect(result.messages[3].content).toBe('What Postgres index should we pick for latency SLO?');
    expect(result.techniquesApplied.length).toBeGreaterThan(0);
  });

  it('preserves fenced code blocks verbatim during whitespace normalization', () => {
    const codeMsg = 'Look at this:\n```ts\nconst   x  =  1;\n  return x;\n```\n\n\nThanks!';
    const result = compressPromptMessages(
      [
        { role: 'user', content: codeMsg },
        { role: 'user', content: 'Review it.' },
      ],
      { level: 'light' },
    );

    expect(result.messages[0].content).toContain('const   x  =  1;\n  return x;');
  });
});
