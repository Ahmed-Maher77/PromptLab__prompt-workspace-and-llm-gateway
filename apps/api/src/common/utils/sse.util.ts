import { HttpStatus } from '@nestjs/common';
import type { Response } from 'express';

/**
 * Creates an AbortController that fires when the client goes away before the
 * response finished. `res.on('close')` is used (not `req.on('close')`, which also
 * fires once the request body has been consumed on newer Node versions), and the
 * `writableEnded` check ignores the normal close after we called `res.end()`.
 */
export function abortOnClientDisconnect(res: Response): AbortController {
  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abortController.abort();
  });
  return abortController;
}

/**
 * Writes an event stream as Server-Sent Events.
 *
 * Call this only AFTER every validation / budget check has passed: headers are
 * flushed here, so earlier failures can still be answered with a real 4xx status
 * by the exception filter. Failures after this point are sent as an
 * `event: error` frame (with `type: 'error'`) followed by `event: end`.
 */
export async function writeSseStream(
  res: Response,
  events: AsyncIterable<{ type: string }>,
  signal: AbortSignal,
): Promise<void> {
  res.status(HttpStatus.OK);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof (res as any).flushHeaders === 'function') {
    (res as any).flushHeaders();
  }

  try {
    for await (const event of events) {
      if (signal.aborted) break;
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
  } catch (err: any) {
    if (!signal.aborted) {
      res.write(
        `event: error\ndata: ${JSON.stringify({
          type: 'error',
          error: { code: err?.response?.code || 'STREAM_ERROR', message: err?.message || 'Streaming error' },
        })}\n\n`,
      );
    }
  } finally {
    if (!signal.aborted) {
      res.write('event: end\ndata: [DONE]\n\n');
    }
    res.end();
  }
}
