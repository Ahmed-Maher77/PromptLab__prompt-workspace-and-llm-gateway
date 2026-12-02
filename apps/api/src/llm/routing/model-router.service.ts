import { Injectable } from '@nestjs/common';
import { ModelCatalogService, ModelCatalogEntry } from '../../providers/model-catalog.service';
import { classifyQueryComplexity, ComplexityTier } from './complexity-classifier';

export interface RoutingDecision {
  selectedModel: string;
  provider: string;
  tier: ComplexityTier;
  score: number;
  taskType: string;
  reasons: string[];
  blendedCostPer1kTokens: number | null;
  candidateCount: number;
  policy: 'cost-aware-complexity-routing' | 'explicit-fallback';
}

@Injectable()
export class ModelRouterService {
  constructor(private readonly modelCatalog: ModelCatalogService) {}

  /**
   * Classifies query complexity and chooses the most cost-appropriate model from the live
   * gateway catalog (`ModelCatalogService`) while respecting optional `preferredModel` / `maxCostPer1kTokens`.
   */
  async selectModel(params: {
    messages: Array<{ role: string; content: string }>;
    preferredModel?: string;
    taskTypeHint?: string;
    maxCostPer1kTokens?: number;
  }): Promise<RoutingDecision> {
    const classification = classifyQueryComplexity(params.messages, params.taskTypeHint);
    const catalog = await this.modelCatalog.getCatalog();
    const entries = Array.from(catalog.values()).filter((e) => !e.isUnknownDefault);

    if (entries.length === 0) {
      const fallbackModel = params.preferredModel || 'gpt-4o-mini';
      return {
        selectedModel: fallbackModel,
        provider: 'gateway',
        tier: classification.tier,
        score: classification.score,
        taskType: classification.taskType,
        reasons: [...classification.reasons, 'catalog_empty_fallback'],
        blendedCostPer1kTokens: null,
        candidateCount: 0,
        policy: 'explicit-fallback',
      };
    }

    const blendedCost = (e: ModelCatalogEntry): number | null => {
      if (e.inputCostPerToken === null || e.outputCostPerToken === null) return null;
      return Math.round(((e.inputCostPerToken * 0.7 + e.outputCostPerToken * 0.3) * 1000) * 1_000_000) / 1_000_000;
    };

    const priced = entries
      .map((entry) => ({ entry, cost1k: blendedCost(entry) }))
      .filter((item) =>
        params.maxCostPer1kTokens !== undefined && item.cost1k !== null
          ? item.cost1k <= params.maxCostPer1kTokens
          : true,
      )
      .sort((a, b) => {
        const ac = a.cost1k ?? Number.POSITIVE_INFINITY;
        const bc = b.cost1k ?? Number.POSITIVE_INFINITY;
        return ac - bc || a.entry.modelId.localeCompare(b.entry.modelId);
      });

    const pool = priced.length > 0 ? priced : entries.map((entry) => ({ entry, cost1k: blendedCost(entry) }));

    let chosen = pool[0];
    if (classification.tier === 'moderate') {
      chosen = pool[Math.floor((pool.length - 1) / 2)];
    } else if (classification.tier === 'complex') {
      const finite = pool.filter((p) => p.cost1k !== null);
      chosen = finite.length > 0 ? finite[finite.length - 1] : pool[pool.length - 1];
    }

    return {
      selectedModel: chosen.entry.modelId,
      provider: chosen.entry.provider,
      tier: classification.tier,
      score: classification.score,
      taskType: classification.taskType,
      reasons: [...classification.reasons, `selected_${classification.tier}_tier`],
      blendedCostPer1kTokens: chosen.cost1k,
      candidateCount: entries.length,
      policy: 'cost-aware-complexity-routing',
    };
  }
}
