import { Injectable, Inject, Logger, Optional } from '@nestjs/common';
import { APP_CONFIG, ValidatedEnvironment } from '../../common/config/env.validation';
import { Embedder } from './embedder.interface';
import { LocalDeterministicEmbedder } from './local-deterministic.embedder';

/**
 * Pluggable gateway embedder that calls LiteLLM `/v1/embeddings` when available,
 * gracefully falling back to `LocalDeterministicEmbedder` if the gateway or embedding model is unavailable.
 */
@Injectable()
export class GatewayEmbedder implements Embedder {
  private readonly logger = new Logger(GatewayEmbedder.name);
  readonly name = 'gateway-embeddings-with-local-fallback';
  readonly dimensions = 256;

  constructor(
    @Optional() @Inject(APP_CONFIG) private readonly appConfig?: Partial<ValidatedEnvironment>,
    private readonly fallback = new LocalDeterministicEmbedder(),
  ) {}

  async embed(text: string): Promise<number[]> {
    const gatewayUrl = this.appConfig?.LITELLM_GATEWAY_URL;
    const masterKey = this.appConfig?.LITELLM_MASTER_KEY;
    if (!gatewayUrl || !masterKey) {
      return this.fallback.embed(text);
    }

    try {
      const res = await fetch(`${gatewayUrl.replace(/\/$/, '')}/v1/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${masterKey}`,
        },
        body: JSON.stringify({
          model: 'text-embedding-3-small',
          input: text,
        }),
        signal: AbortSignal.timeout(3000),
      });

      if (!res.ok) {
        return this.fallback.embed(text);
      }

      const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
      const embedding = data?.data?.[0]?.embedding;
      if (Array.isArray(embedding) && embedding.length > 0) {
        return embedding;
      }
    } catch (err) {
      this.logger.debug(
        `Gateway embedding unavailable, using deterministic local embedder: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return this.fallback.embed(text);
  }
}
