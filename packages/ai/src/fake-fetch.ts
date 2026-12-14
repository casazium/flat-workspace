/**
 * Tests only: a `fetch` that answers from a list, recording what was asked, so the real SDKs run against it and no
 * test reaches a provider. Not exported from the package.
 */
export type Answer = Response | ((request: Request) => Response | Promise<Response>);
export type Recorded = { url: string; method: string; headers: Headers; body: unknown };

export function fakeFetch(answers: Answer[]): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const queue = [...answers];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const text = request.method === "GET" ? "" : await request.text();
    calls.push({ url: request.url, method: request.method, headers: request.headers, body: text === "" ? null : JSON.parse(text) });
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    const next = queue.shift();
    if (next === undefined) throw new TypeError("fake fetch: no answer left");
    return typeof next === "function" ? next(request) : next;
  };
  return { fetch: fake as typeof fetch, calls };
}

/** A server-sent event stream from events written as [event name or null, data]. */
export function sse(events: ReadonlyArray<readonly [string | null, unknown]>, options: { cutAfter?: number; signal?: AbortSignal } = {}): Response {
  const encoder = new TextEncoder();
  const lines = events.map(([name, data]) => `${name === null ? "" : `event: ${name}\n`}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const upTo = options.cutAfter ?? lines.length;
      for (const line of lines.slice(0, upTo)) controller.enqueue(encoder.encode(line));
      if (options.cutAfter === undefined) controller.close();
      else controller.error(new TypeError("connection reset"));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-should-retry": "false", ...headers } });
}
