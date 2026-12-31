import { ConnectionError, errorFromResponse, K8shellError } from "./errors.ts";

export type Query = Record<string, string | number | boolean | undefined>;

export interface SendOptions {
  json?: unknown;
  body?: Uint8Array;
  query?: Query;
  headers?: Record<string, string>;
  /** For a whole request, or for a stream the longest time without any data. */
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
}

/** Sends requests to the API with the token. */
export class Transport {
  readonly #base: string;
  readonly #token: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(base: string, token: string, timeoutMs: number, customFetch?: typeof fetch) {
    this.#base = base;
    this.#token = token;
    this.#timeoutMs = timeoutMs;
    this.#fetch = customFetch ?? ((...args) => fetch(...args));
  }

  /** The body of the answer. */
  async bytes(method: string, path: string, options: SendOptions = {}): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    const deadline = AbortSignal.timeout(options.timeoutMs ?? this.#timeoutMs);
    for await (const part of this.#send(method, path, options, deadline, () => {})) {
      parts.push(part);
    }
    return concat(parts);
  }

  /** The answer's JSON, or undefined when it has none. */
  async json<T>(method: string, path: string, options: SendOptions = {}): Promise<T> {
    const body = await this.bytes(method, path, options);
    return (body.length > 0 ? JSON.parse(new TextDecoder().decode(body)) : undefined) as T;
  }

  /** The answer's body as it comes. Ending the iteration closes the connection. */
  async *stream(
    method: string,
    path: string,
    options: SendOptions = {},
  ): AsyncGenerator<Uint8Array, void, undefined> {
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => idle.abort(new DOMException("no data", "TimeoutError")),
        options.timeoutMs ?? this.#timeoutMs,
      );
    };
    touch();
    try {
      yield* this.#send(method, path, options, idle.signal, touch);
    } finally {
      clearTimeout(timer);
    }
  }

  async *#send(
    method: string,
    path: string,
    { json, body, query, headers, signal }: SendOptions,
    timeout: AbortSignal,
    onData: () => void,
  ): AsyncGenerator<Uint8Array, void, undefined> {
    signal?.throwIfAborted();
    const url = new URL(this.#base + (path.startsWith("/") ? path : `/${path}`));
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const closed = new AbortController();
    try {
      const response = await this.#fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.#token}`,
          ...(json === undefined ? {} : { "Content-Type": "application/json" }),
          ...headers,
        },
        body: json === undefined ? ((body as BodyInit | undefined) ?? null) : JSON.stringify(json),
        redirect: method === "GET" ? "follow" : "manual",
        signal: AbortSignal.any([closed.signal, timeout, ...(signal ? [signal] : [])]),
      });
      if (!response.ok) {
        throw errorFromResponse(response.status, await response.text(), response.statusText);
      }
      const reader = response.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) return;
        onData();
        yield value;
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof K8shellError) throw error;
      if (timeout.aborted) {
        throw new ConnectionError(`${method} ${path}: no answer in time`, { cause: error });
      }
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      const why = cause instanceof Error ? cause.message : String(cause);
      throw new ConnectionError(`${method} ${path}: ${why}`, { cause: error });
    } finally {
      closed.abort();
    }
  }
}

export function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return all;
}

/** Waits, or throws the signal's reason when it is aborted. */
export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
