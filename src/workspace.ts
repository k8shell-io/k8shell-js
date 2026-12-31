import {
  agentUnreachable,
  CommandError,
  ConnectionError,
  ConnectionLostError,
  isTemporary,
  NotFoundError,
  WaitTimeoutError,
  WorkspaceFailedError,
} from "./errors.ts";
import {
  commandLine,
  ExecDecoder,
  type ExecOptions,
  type ExecOutput,
  type ExecResult,
  type ExecStreamOptions,
  execBody,
} from "./exec.ts";
import { decodeEvents } from "./sse.ts";
import { type SendOptions, sleep, type Transport } from "./transport.ts";
import type {
  ExecRequest,
  UserStrFields,
  WorkspaceDetails,
  WorkspaceListItem,
  WorkspaceStreamEvent,
} from "./types.ts";

/**
 * Times in milliseconds; the tests make them shorter.
 * @internal
 */
export const timing = {
  poll: 1000,
  agentStart: 15_000,
  agentRetry: 200,
  // the server sends a comment every 15 seconds while a command has no output
  execIdle: 60_000,
};

/** Statuses that a workspace doesn't leave by itself once its start has ended. */
const FAILED = new Set(["Error", "Failing", "Stopped", "Stopping", "Terminating"]);

export interface WaitOptions {
  /** How long to wait until the workspace runs, in seconds: 600 by default. */
  timeoutSeconds?: number;
  /** Called with each event of the start, to show its progress. */
  onEvent?: (event: WorkspaceStreamEvent) => void;
  /** Stops waiting when it is aborted. */
  signal?: AbortSignal;
}

export interface StartOptions extends WaitOptions {
  /** Whether to wait until the workspace runs: true by default. */
  wait?: boolean;
}

export interface CreateOptions extends StartOptions {
  /** The blueprint to create the workspace from. */
  blueprint?: string;
  /** A repository, as `owner/name`, that sets up the workspace. */
  repo?: string;
  /** The repository's branch or tag. */
  ref?: string;
  /** One of your clusters to create the workspace in. */
  cluster?: string;
  /** With `workload`: adds the workspace to a workload that already runs. */
  namespace?: string;
  workload?: string;
  workloadKind?: string;
  pod?: string;
  /** The workspace's user: the client's by default. */
  username?: string;
  /** Keeps a new workspace that doesn't start, instead of deleting it. */
  keepOnError?: boolean;
}

export interface ListOptions {
  /** Every workspace you may see, not only your own. */
  all?: boolean;
  username?: string;
  organization?: string;
  blueprint?: string;
}

/** The workspaces of an installation: `client.workspaces`. */
export class Workspaces {
  readonly #transport: Transport;
  readonly #username: () => Promise<string>;

  /** @internal */
  constructor(transport: Transport, username: () => Promise<string>) {
    this.#transport = transport;
    this.#username = username;
  }

  /**
   * Creates a workspace and waits until it runs.
   *
   * A user has one workspace for each blueprint, or repository and ref. Creating it again
   * throws a `ConflictError` when it runs, and starts it when it is stopped.
   *
   * With `await using`, the workspace is deleted at the end of the block. It is also deleted
   * when it doesn't start within `timeoutSeconds` or `signal` is aborted, unless `keepOnError`
   * is set. Neither happens to a workspace that existed before.
   */
  async create(options: CreateOptions): Promise<Workspace> {
    const { signal, timeoutSeconds = 600, wait = true, keepOnError = false } = options;
    const fields = await this.#fields(options);
    const listed = await this.list({ username: fields.username ?? "" });
    const existing = new Set(listed.filter((w) => w.status !== "Terminating").map((w) => w.name));
    signal?.throwIfAborted();

    const deadline = performance.now() + timeoutSeconds * 1000;
    // Not aborted by the signal: the workspace may have been created by then, and its name
    // is only in the answer. The server first waits for one of the same name being deleted.
    const job = await this.#transport.json<{ workspace: string; jobId: string }>(
      "POST",
      "/workspaces",
      { json: fields, timeoutMs: timeoutSeconds * 1000 },
    );
    const workspace = new Workspace(this.#transport, job.workspace, {
      jobId: job.jobId,
      created: !existing.has(job.workspace),
    });
    try {
      signal?.throwIfAborted();
      if (wait) {
        const left = (deadline - performance.now()) / 1000;
        await workspace.wait({ ...options, timeoutSeconds: left });
      }
    } catch (error) {
      if (!keepOnError) await workspace[Symbol.asyncDispose]();
      throw error;
    }
    return workspace;
  }

  async #fields(options: CreateOptions): Promise<UserStrFields> {
    const slash = options.repo?.lastIndexOf("/") ?? -1;
    const repoOwner = options.repo?.slice(0, slash);
    const repoName = options.repo?.slice(slash + 1);
    if (options.repo !== undefined && (slash < 1 || !repoName)) {
      throw new TypeError(`repo must be owner/name: ${options.repo}`);
    }
    const fields = {
      username: options.username ?? (await this.#username()),
      blueprint: options.blueprint,
      repoOwner,
      repoName,
      repoRef: options.ref,
      cluster: options.cluster,
      namespace: options.namespace,
      workloadName: options.workload,
      workloadKind: options.workloadKind,
      pod: options.pod,
    };
    return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  }

  /** The workspace with this name. */
  async get(name: string): Promise<Workspace> {
    const workspace = new Workspace(this.#transport, name);
    await workspace.refresh();
    return workspace;
  }

  /** Your own workspaces, or with `all` every one you may see. */
  async list({ all, ...filters }: ListOptions = {}): Promise<Workspace[]> {
    const items = await this.#transport.json<WorkspaceListItem[] | null>("GET", "/workspaces", {
      query: { all: all || undefined, ...filters },
    });
    return (items ?? []).map((info) => new Workspace(this.#transport, info.name, { info }));
  }
}

/** A workspace: run commands with `exec`, move files with `files`. */
export class Workspace implements AsyncDisposable {
  readonly name: string;
  /** Whether `create` made it; `await using` deletes only such a workspace. */
  readonly created: boolean;
  /** The workspace's files. */
  readonly files: Files;
  /** The workspace's details when they were last read; see `refresh`. */
  info: WorkspaceDetails | undefined;

  readonly #transport: Transport;
  readonly #path: string;
  readonly #agent: Agent;
  #jobId: string | undefined;

  /** @internal */
  constructor(
    transport: Transport,
    name: string,
    options: { info?: WorkspaceDetails; jobId?: string; created?: boolean } = {},
  ) {
    this.name = name;
    this.info = options.info;
    this.created = options.created ?? false;
    this.#jobId = options.jobId;
    this.#transport = transport;
    this.#path = `/workspaces/${encodeURIComponent(name)}`;
    this.#agent = new Agent(transport);
    this.files = new Files(this.#agent, this.#path);
  }

  /** The status when it was last read, for example `Running`. */
  get status(): WorkspaceDetails["status"] {
    return this.info?.status ?? "Unknown";
  }

  /** Reads the workspace's details again. */
  async refresh(): Promise<WorkspaceDetails> {
    this.info = await this.#transport.json<WorkspaceDetails>("GET", this.#path);
    return this.info;
  }

  /** Waits until the workspace runs. */
  async wait({ timeoutSeconds = 600, onEvent, signal }: WaitOptions = {}): Promise<void> {
    const deadline = performance.now() + timeoutSeconds * 1000;
    let message = "";
    let lastEvent = 0;
    while (true) {
      if (this.#jobId !== undefined) {
        try {
          for await (const event of this.#events(this.#jobId, lastEvent, deadline, signal)) {
            lastEvent = event.id;
            if (event.status && FAILED.has(event.status)) message = event.message || message;
            onEvent?.(event);
          }
          this.#jobId = undefined;
        } catch (error) {
          if (error instanceof NotFoundError) {
            this.#jobId = undefined; // it has ended a while ago; the status tells the rest
          } else if (!isTemporary(error)) {
            throw error;
          }
        }
      }
      signal?.throwIfAborted();
      try {
        await this.refresh();
        if (this.status === "Running") {
          this.#jobId = undefined;
          this.#agent.started();
          return;
        }
        if (FAILED.has(this.status) && this.#jobId === undefined) {
          const why = this.info?.lastFailMessage || this.info?.message || message;
          throw new WorkspaceFailedError(this.name, this.status, why);
        }
      } catch (error) {
        if (error instanceof NotFoundError) {
          if (this.#jobId === undefined) {
            throw new WorkspaceFailedError(this.name, "NotFound", message || "it doesn't exist");
          }
        } else if (!isTemporary(error) || performance.now() >= deadline) {
          throw error;
        }
      }
      const left = deadline - performance.now();
      if (left <= 0) {
        throw new WaitTimeoutError(
          `workspace ${this.name} doesn't run after ${Math.round(timeoutSeconds)} seconds (${this.status})`,
        );
      }
      await sleep(Math.min(timing.poll, left), signal);
    }
  }

  /** The events of a start after the given one, until it has ended or the deadline. */
  async *#events(
    jobId: string,
    after: number,
    deadline: number,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<WorkspaceStreamEvent, void, undefined> {
    const chunks = this.#transport.stream("GET", `/jobs/${encodeURIComponent(jobId)}`, {
      headers: { Accept: "text/event-stream", "Last-Event-ID": String(after) },
      timeoutMs: Math.max(deadline - performance.now(), 100),
      signal,
    });
    for await (const { data } of decodeEvents(chunks)) {
      yield JSON.parse(data);
      if (performance.now() >= deadline) throw new ConnectionError("the deadline has passed");
    }
  }

  /** Starts the stopped workspace and waits until it runs. */
  async start({ wait = true, ...options }: StartOptions = {}): Promise<void> {
    const job = await this.#transport.json<{ jobId: string }>("POST", `${this.#path}/start`);
    this.#jobId = job.jobId;
    if (wait) await this.wait(options);
  }

  /** Stops the workspace. `start` starts it again. */
  async stop(): Promise<void> {
    await this.#transport.json("DELETE", this.#path);
  }

  /**
   * Deletes the workspace.
   *
   * One that is still starting can't be deleted right away; `timeoutSeconds` (60 by default)
   * is how long to keep trying.
   */
  async delete({ timeoutSeconds = 60 }: { timeoutSeconds?: number } = {}): Promise<void> {
    const deadline = performance.now() + timeoutSeconds * 1000;
    let found = false;
    while (true) {
      try {
        await this.#transport.json("DELETE", this.#path, { query: { delete: true } });
        if (this.#jobId === undefined) return;
        // while the start runs, the server may accept the request and not follow it
        found = true;
        if ((await this.refresh()).status === "Terminating") break;
      } catch (error) {
        if (!(error instanceof NotFoundError) || this.#jobId === undefined) throw error;
        if (found) break;
      }
      if (performance.now() >= deadline) {
        throw new WaitTimeoutError(`workspace ${this.name} is still starting: not deleted`);
      }
      await sleep(timing.poll);
    }
    this.#jobId = undefined;
  }

  /** Deletes the workspace when `create` made it, for `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (!this.created) return;
    try {
      await this.delete();
    } catch (error) {
      if (error instanceof WaitTimeoutError) console.warn(`k8shell: ${error.message}`);
      else if (!(error instanceof NotFoundError)) throw error;
    }
  }

  /**
   * Runs a command as the workspace's user and returns its result.
   *
   * A string is run by the user's shell; a list is one program with its arguments, which the
   * shell leaves as they are. `text: false` returns the output as bytes.
   */
  exec(
    command: string | readonly string[],
    options?: ExecOptions & { text?: true },
  ): Promise<ExecResult>;
  exec(
    command: string | readonly string[],
    options: ExecOptions<Uint8Array> & { text: false },
  ): Promise<ExecResult<Uint8Array>>;
  async exec(
    command: string | readonly string[],
    options: (ExecOptions & { text?: true }) | (ExecOptions<Uint8Array> & { text: false }) = {},
  ): Promise<ExecResult | ExecResult<Uint8Array>> {
    const stream = new ExecStream<string | Uint8Array>(
      this.#agent,
      this.#path,
      execBody(command, options),
      options.text ?? true,
      options.signal,
    );
    for await (const output of stream) {
      const callback = output.stream === "stdout" ? options.onStdout : options.onStderr;
      (callback as ((data: string | Uint8Array) => void) | undefined)?.(output.data);
    }
    const result = stream.result as ExecResult | ExecResult<Uint8Array>;
    if (options.check && !result.ok) throw new CommandError(commandLine(command), result);
    return result;
  }

  /**
   * Runs a command and gives its output while it runs, with `for await`.
   *
   * The command starts with the iteration. Leaving the loop stops it; `result` is set when it
   * has ended.
   */
  execStream(
    command: string | readonly string[],
    options?: ExecStreamOptions & { text?: true },
  ): ExecStream;
  execStream(
    command: string | readonly string[],
    options: ExecStreamOptions & { text: false },
  ): ExecStream<Uint8Array>;
  execStream(
    command: string | readonly string[],
    options: ExecStreamOptions & { text?: boolean } = {},
  ): ExecStream | ExecStream<Uint8Array> {
    return new ExecStream<string>(
      this.#agent,
      this.#path,
      execBody(command, options),
      options.text ?? true,
      options.signal,
    );
  }
}

/** The output of a running command; see `execStream`. */
export class ExecStream<T extends string | Uint8Array = string>
  implements AsyncIterable<ExecOutput<T>>
{
  readonly #agent: Agent;
  readonly #path: string;
  readonly #body: ExecRequest;
  readonly #decoder: ExecDecoder<T>;
  readonly #signal: AbortSignal | undefined;
  #started = false;

  /** @internal */
  constructor(
    agent: Agent,
    path: string,
    body: ExecRequest,
    text: boolean,
    signal: AbortSignal | undefined,
  ) {
    this.#agent = agent;
    this.#path = path;
    this.#body = body;
    this.#decoder = new ExecDecoder(text);
    this.#signal = signal;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<ExecOutput<T>, void, undefined> {
    if (this.#started) throw new Error("the command has been started already");
    this.#started = true;
    const chunks = this.#agent.stream("POST", `${this.#path}/exec`, {
      json: this.#body,
      headers: { Accept: "text/event-stream" },
      timeoutMs: timing.execIdle,
      signal: this.#signal,
    });
    try {
      for await (const event of decodeEvents(chunks)) yield* this.#decoder.feed(event);
    } catch (error) {
      if (!(error instanceof ConnectionError) || error instanceof ConnectionLostError) throw error;
      throw new ConnectionLostError(`the connection was lost: ${error.message}`, { cause: error });
    }
    if (!this.#decoder.result) {
      throw new ConnectionLostError("the connection ended before the command");
    }
  }

  /** The command's result, with all of its output, once it has ended. */
  get result(): ExecResult<T> {
    if (!this.#decoder.result) {
      throw new Error("the command has not ended: read its output to the end first");
    }
    return this.#decoder.result;
  }
}

/** The files of a workspace: `workspace.files`. Relative paths start at the home directory. */
export class Files {
  readonly #agent: Agent;
  readonly #path: string;

  /** @internal */
  constructor(agent: Agent, path: string) {
    this.#agent = agent;
    this.#path = `${path}/files`;
  }

  /** The content of a file. */
  async read(path: string): Promise<Uint8Array> {
    return this.#agent.bytes("GET", this.#path, { query: { path } });
  }

  /** The content of a UTF-8 file. */
  async readText(path: string): Promise<string> {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return decoder.decode(await this.read(path));
  }

  /** Writes a file of up to 20 MB, replacing what it had. */
  async write(path: string, data: string | Uint8Array): Promise<void> {
    await this.#agent.bytes("PUT", this.#path, {
      query: { path },
      body: typeof data === "string" ? new TextEncoder().encode(data) : data,
      headers: { "Content-Type": "application/octet-stream" },
    });
  }
}

/**
 * Requests to the agent in a workspace, for commands and files.
 *
 * A workspace that has just started can be `Running` a moment before its agent takes
 * connections, so requests that didn't reach it are repeated for a while.
 */
class Agent {
  readonly #transport: Transport;
  #startingUntil = 0;

  constructor(transport: Transport) {
    this.#transport = transport;
  }

  started(): void {
    this.#startingUntil = performance.now() + timing.agentStart;
  }

  async bytes(method: string, path: string, options: SendOptions): Promise<Uint8Array> {
    while (true) {
      try {
        return await this.#transport.bytes(method, path, options);
      } catch (error) {
        await this.#retry(error, options.signal);
      }
    }
  }

  async *stream(
    method: string,
    path: string,
    options: SendOptions,
  ): AsyncGenerator<Uint8Array, void, undefined> {
    while (true) {
      try {
        // a refusal comes before any data, so nothing is given twice
        return yield* this.#transport.stream(method, path, options);
      } catch (error) {
        await this.#retry(error, options.signal);
      }
    }
  }

  async #retry(error: unknown, signal: AbortSignal | undefined): Promise<void> {
    if (performance.now() >= this.#startingUntil || !agentUnreachable(error)) throw error;
    await sleep(timing.agentRetry, signal);
  }
}
