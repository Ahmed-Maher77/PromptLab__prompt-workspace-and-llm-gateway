import { classifyQueryComplexity } from './complexity-classifier';

describe('classifyQueryComplexity', () => {
  it('classifies short classification/extraction prompts as simple', () => {
    const res = classifyQueryComplexity([
      { role: 'user', content: 'Classify sentiment as positive or negative: Great service!' },
    ]);
    expect(res.tier).toBe('simple');
    expect(res.taskType).toBe('classification');
  });

  it('classifies multi-step architecture and code prompts as complex', () => {
    const res = classifyQueryComplexity([
      {
        role: 'user',
        content:
          'Design a distributed rate-limiter architecture, analyze concurrency deadlock trade-offs, and review this code:\n```ts\nfunction lock() {}\n```',
      },
    ]);
    expect(res.tier).toBe('complex');
    expect(res.score).toBeGreaterThanOrEqual(0.65);
  });
});
