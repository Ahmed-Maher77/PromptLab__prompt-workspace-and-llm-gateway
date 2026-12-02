export const EMBEDDER_TOKEN = Symbol('EMBEDDER_TOKEN');

export interface Embedder {
  readonly name: string;
  readonly dimensions: number;
  embed(text: string): Promise<number[]>;
}
