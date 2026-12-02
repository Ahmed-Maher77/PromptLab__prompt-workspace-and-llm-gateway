import { Injectable } from '@nestjs/common';
import { Embedder } from './embedder.interface';

const DIMENSIONS = 256;

function fnv1a32(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Deterministic, zero-dependency local embedder using signed feature hashing over
 * normalized words, word bigrams, and character trigrams.
 * Ideal for unit tests and offline environments while supporting pluggable replacement.
 */
@Injectable()
export class LocalDeterministicEmbedder implements Embedder {
  readonly name = 'local-deterministic-hash-v1';
  readonly dimensions = DIMENSIONS;

  async embed(text: string): Promise<number[]> {
    const vec = new Array<number>(DIMENSIONS).fill(0);
    const normalized = (text || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!normalized) {
      return vec;
    }

    const words = normalized
      .replace(/[^a-z0-9\s_-]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);

    const addFeature = (token: string, weight: number) => {
      const h = fnv1a32(token);
      const idx = h % DIMENSIONS;
      const sign = (h & 0x80000000) === 0 ? 1 : -1;
      vec[idx] += sign * weight;
    };

    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      addFeature(`w:${w}`, 2.0);
      if (i + 1 < words.length) {
        addFeature(`b:${w}_${words[i + 1]}`, 1.5);
      }
      if (w.length >= 3) {
        for (let j = 0; j <= w.length - 3; j++) {
          addFeature(`c:${w.slice(j, j + 3)}`, 0.5);
        }
      }
    }

    let normSq = 0;
    for (let i = 0; i < DIMENSIONS; i++) {
      normSq += vec[i] * vec[i];
    }
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      for (let i = 0; i < DIMENSIONS; i++) {
        vec[i] = vec[i] / norm;
      }
    }

    return vec;
  }
}
