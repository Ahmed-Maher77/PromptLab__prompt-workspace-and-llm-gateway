import { EventEmitter } from 'events';

/** Minimal express Response stand-in for unit-testing SSE handlers. */
export class FakeSseResponse extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  headersFlushed = false;
  writableEnded = false;

  status(code: number) {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  flushHeaders() {
    this.headersFlushed = true;
  }

  write(chunk: string) {
    this.chunks.push(chunk);
    return true;
  }

  end() {
    this.writableEnded = true;
    this.emit('close');
  }

  /** Simulates the client disconnecting before the response finished. */
  disconnect() {
    this.emit('close');
  }

  get body(): string {
    return this.chunks.join('');
  }

  /** Event names of every SSE frame written, in order. */
  get frameNames(): string[] {
    return this.chunks
      .map((c) => /^event: (\w+)/.exec(c)?.[1])
      .filter((n): n is string => Boolean(n));
  }

  asResponse(): any {
    return this;
  }
}

export async function* eventsOf<T>(...events: T[]): AsyncGenerator<T> {
  for (const e of events) yield e;
}
