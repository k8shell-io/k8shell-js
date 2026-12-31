// A small k8shell API for the tests, in place of fetch.

import { toBase64 } from "../src/exec.ts";
import { Client } from "../src/index.ts";
import { timing } from "../src/workspace.ts";

Object.assign(timing, { poll: 1, agentRetry: 1 });

export type Event = [name: string, data: Record<string, unknown>];

export function sse(...events: Event[]): string {
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

export function b64(data: string): string {
  return toBase64(new TextEncoder().encode(data));
}

export function execEvents(events: Event[] = [], exitCode = 0): string {
  const end = { exitCode, timedOut: false, durationMs: 1500 };
  return sse(["start", { sessionId: "ex-1" }], ...events, ["exit", end]);
}

/** A body that gives its text, and then breaks or stays open; it knows when it was closed. */
export class Body {
  closed = false;
  readonly text: string;
  readonly end: "close" | "break" | "hang";
  #comments: number;
  readonly #everyMs: number;

  constructor(text: string, end: "close" | "break" | "hang" = "close", comments = 0, everyMs = 0) {
    this.text = text;
    this.end = end;
    this.#comments = comments;
    this.#everyMs = everyMs;
  }

  stream(signal: AbortSignal): ReadableStream<Uint8Array> {
    let sent = false;
    return new ReadableStream({
      start: (controller) => {
        signal.addEventListener("abort", () => {
          this.closed = true;
          try {
            controller.error(signal.reason);
          } catch {
            // it has ended already
          }
        });
      },
      pull: async (controller) => {
        if (this.#comments > 0) {
          this.#comments--;
          await new Promise((r) => setTimeout(r, this.#everyMs));
          if (!signal.aborted) controller.enqueue(new TextEncoder().encode(": keep-alive\n\n"));
        } else if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode(this.text));
        } else if (this.end === "close") controller.close();
        else if (this.end === "break") controller.error(new TypeError("terminated"));
      },
    });
  }
}

export interface Call {
  method: string;
  path: string;
  headers: Headers;
  body: string;
}

type Answer = Body | Error | string | [number, unknown] | Record<string, unknown> | unknown[];

/** Answers by "METHOD path"; answers are used up one by one, the last one stays. */
export class FakeAPI {
  readonly calls: Call[] = [];
  /** A deleted workspace is Terminating. */
  obeys = true;
  /** How long a POST takes. */
  postMs = 0;
  readonly #routes = new Map<string, Answer[]>();

  constructor() {
    this.on("GET /me/profile", { username: "jane" });
    this.on("GET /workspaces", [[]]);
    this.on("POST /workspaces", [202, { workspace: "jane-1", jobId: "j1", monitorUrl: "" }]);
    this.on("GET /jobs/j1", sse(["message", { id: 1, type: "status", status: "Starting" }]));
    this.on("POST /workspaces/jane-1/start", [202, { workspace: "jane-1", jobId: "j2" }]);
    this.on("GET /workspaces/jane-1", { name: "jane-1", status: "Running" });
    this.on("DELETE /workspaces/jane-1", {});
  }

  /** A list in a list is a JSON list; `[status, data]` is an answer with that status. */
  on(route: string, ...answers: Answer[]): void {
    this.#routes.set(route, answers);
  }

  client(): Client {
    return new Client({ url: "https://k8s.test/", token: "k8sh_t", fetch: this.fetch });
  }

  paths(method: string): string[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.path);
  }

  readonly fetch = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const path = url.pathname.replace("/api/v1", "");
    const body = init.body ? await new Response(init.body).text() : "";
    const signal = init.signal as AbortSignal;
    signal.throwIfAborted();
    this.calls.push({ method, path: path + url.search, headers: new Headers(init.headers), body });
    if (method === "DELETE" && this.obeys) {
      this.on("GET /workspaces/jane-1", { name: "jane-1", status: "Terminating" });
    }
    if (method === "POST" && this.postMs) await new Promise((r) => setTimeout(r, this.postMs));
    const answers = this.#routes.get(`${method} ${path}`);
    const answer = answers && answers.length > 1 ? answers.shift() : answers?.[0];
    if (answer === undefined) return Response.json({ msg: `no route ${path}` }, { status: 404 });
    if (answer instanceof Error) throw answer;
    if (answer instanceof Body) return new Response(answer.stream(signal));
    if (typeof answer === "string") return new Response(new Body(answer).stream(signal));
    if (Array.isArray(answer)) {
      if (typeof answer[0] === "number") return Response.json(answer[1], { status: answer[0] });
      return Response.json(answer[0]);
    }
    return Response.json(answer);
  };
}
