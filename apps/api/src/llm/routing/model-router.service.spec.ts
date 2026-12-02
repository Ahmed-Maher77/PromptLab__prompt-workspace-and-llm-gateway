import { ModelRouterService } from './model-router.service';
import { ModelCatalogEntry } from '../../providers/model-catalog.service';

describe('ModelRouterService', () => {
  const catalogEntries = new Map<string, ModelCatalogEntry>([
    [
      'gpt-4o-mini',
      {
        modelId: 'gpt-4o-mini',
        provider: 'openai',
        maxInputTokens: 128000,
        maxOutputTokens: 16384,
        inputCostPerToken: 0.00000015,
        outputCostPerToken: 0.0000006,
      },
    ],
    [
      'gpt-4o',
      {
        modelId: 'gpt-4o',
        provider: 'openai',
        maxInputTokens: 128000,
        maxOutputTokens: 16384,
        inputCostPerToken: 0.0000025,
        outputCostPerToken: 0.00001,
      },
    ],
    [
      'claude-3-5-sonnet',
      {
        modelId: 'claude-3-5-sonnet',
        provider: 'anthropic',
        maxInputTokens: 200000,
        maxOutputTokens: 8192,
        inputCostPerToken: 0.000003,
        outputCostPerToken: 0.000015,
      },
    ],
  ]);

  const mockCatalog = {
    getCatalog: jest.fn().mockResolvedValue(catalogEntries),
  };

  it('picks the cheapest model for simple prompts and the highest-tier model for complex prompts', async () => {
    const router = new ModelRouterService(mockCatalog as any);

    const simple = await router.selectModel({
      messages: [{ role: 'user', content: 'Classify sentiment: I love this!' }],
    });
    expect(simple.tier).toBe('simple');
    expect(simple.selectedModel).toBe('gpt-4o-mini');

    const moderate = await router.selectModel({
      messages: [
        {
          role: 'user',
          content: (
            'Summarize the tradeoffs between vertical and horizontal sharding for an engineering team onboarding guide. '
          ).repeat(10),
        },
      ],
    });
    expect(moderate.tier).toBe('moderate');
    expect(moderate.selectedModel).toBe('gpt-4o');

    const complex = await router.selectModel({
      messages: [
        {
          role: 'user',
          content:
            'Architect a multi-region distributed transaction coordinator, prove deadlock freedom, and audit:\n```ts\nasync function tx() {}\n```',
        },
      ],
    });
    expect(complex.tier).toBe('complex');
    expect(complex.selectedModel).toBe('claude-3-5-sonnet');
  });

  it('falls back safely to preferredModel when the catalog is empty', async () => {
    const emptyCatalog = { getCatalog: jest.fn().mockResolvedValue(new Map()) };
    const router = new ModelRouterService(emptyCatalog as any);

    const res = await router.selectModel({
      messages: [{ role: 'user', content: 'Hello' }],
      preferredModel: 'gpt-4o-mini',
    });
    expect(res.selectedModel).toBe('gpt-4o-mini');
    expect(res.policy).toBe('explicit-fallback');
  });
});
