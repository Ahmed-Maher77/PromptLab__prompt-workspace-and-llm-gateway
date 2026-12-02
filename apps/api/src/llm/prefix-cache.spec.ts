import { assemblePrefixStableMessages, measurePrefixStability } from './prefix-cache';

describe('prefix-cache prompt assembly', () => {
  it('places stable system/context/examples first and dynamic user input last to maximize prefix hit ratio', () => {
    const sharedInstructions =
      'You are a support classifier. Categorize every ticket into billing, auth, or outage. '.repeat(12);
    const examples = [
      { input: 'Card declined twice', output: 'billing' },
      { input: 'Cannot reset password', output: 'auth' },
    ];

    const stableBatch = [
      assemblePrefixStableMessages({
        systemPrompt: sharedInstructions,
        fewShotExamples: examples,
        userInput: 'Invoice #104 shows duplicate charge',
      }),
      assemblePrefixStableMessages({
        systemPrompt: sharedInstructions,
        fewShotExamples: examples,
        userInput: 'SSO login redirects back to home',
      }),
    ];

    const dynamicFirstBatch = [
      [{ role: 'user', content: `Ticket: Invoice #104 shows duplicate charge\n${sharedInstructions}` }],
      [{ role: 'user', content: `Ticket: SSO login redirects back to home\n${sharedInstructions}` }],
    ];

    const stableStats = measurePrefixStability(stableBatch);
    const unstableStats = measurePrefixStability(dynamicFirstBatch);

    expect(stableStats.commonPrefixTokens).toBeGreaterThan(150);
    expect(stableStats.prefixCacheHitRatio).toBeGreaterThan(0.8);
    expect(unstableStats.prefixCacheHitRatio).toBeLessThan(0.1);
  });
});
