/**
 * Drains `source` in a background task and re-exposes it as an async generator.
 *
 * Every event is passed through `handle` (e.g. to persist the final result) as soon
 * as the source produces it, independent of whether anyone is reading the returned
 * generator. A consumer that stops early (client disconnect) therefore cannot
 * prevent side effects such as persistence; cancellation of the upstream work is the
 * responsibility of the AbortSignal the source was created with.
 *
 * Failures of the source or of `handle` are converted to a single terminal event via
 * `toErrorEvent` instead of being thrown into the void.
 */
export function detachedStream<TIn, TOut>(
  source: AsyncIterable<TIn>,
  handle: (event: TIn) => Promise<TOut>,
  toErrorEvent: (err: any) => TOut,
): AsyncGenerator<TOut> {
  const queue: TOut[] = [];
  let finished = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    const w = wake;
    wake = undefined;
    w?.();
  };

  void (async () => {
    try {
      for await (const event of source) {
        queue.push(await handle(event));
        notify();
      }
    } catch (err) {
      queue.push(toErrorEvent(err));
    } finally {
      finished = true;
      notify();
    }
  })();

  async function* consume(): AsyncGenerator<TOut> {
    while (true) {
      if (queue.length > 0) {
        yield queue.shift() as TOut;
        continue;
      }
      if (finished) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }

  return consume();
}
