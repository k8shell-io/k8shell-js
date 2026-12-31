import { ConnectionLostError } from "./errors.ts";
import type { ServerSentEvent } from "./sse.ts";
import { concat } from "./transport.ts";
import type { ExecRequest } from "./types.ts";

/** A part of a running command's output. */
export interface ExecOutput<T extends string | Uint8Array = string> {
  stream: "stdout" | "stderr";
  data: T;
}

/** A command that has ended. */
export interface ExecResult<T extends string | Uint8Array = string> {
  /** Whether the command exited with 0. */
  ok: boolean;
  /** `null` when the command was stopped, for example by its timeout. */
  exitCode: number | null;
  stdout: T;
  stderr: T;
  timedOut: boolean;
  durationMs: number;
  /** The command's session in k8shell, under which it may be recorded. */
  sessionId: string;
}

export interface ExecStreamOptions {
  /** Environment variables to add. */
  env?: Record<string, string>;
  /** The working directory; the user's home directory by default. */
  cwd?: string;
  /** What the command reads from its standard input. */
  stdin?: string | Uint8Array;
  /** Stops the command after this many seconds: 60 by default, at most 3600. */
  timeoutSeconds?: number;
  /** Stops the command when it is aborted. */
  signal?: AbortSignal;
}

export interface ExecOptions<T extends string | Uint8Array = string> extends ExecStreamOptions {
  /** Throws a `CommandError` when the command fails or times out. */
  check?: boolean;
  /** Called with the output while the command runs. */
  onStdout?: (data: T) => void;
  /** Called with the error output while the command runs. */
  onStderr?: (data: T) => void;
}

/** The shell command line: a string as it is, a list with each argument quoted. */
export function commandLine(command: string | readonly string[]): string {
  if (typeof command === "string") return command;
  return command
    .map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'"'"'`)}'`))
    .join(" ");
}

export function execBody(
  command: string | readonly string[],
  { env, cwd, stdin, timeoutSeconds = 60 }: ExecStreamOptions,
): ExecRequest {
  return {
    command: commandLine(command),
    timeoutSeconds: Math.ceil(timeoutSeconds),
    // any bytes arrive unchanged; text is decoded here
    encoding: "base64",
    ...(env ? { env } : {}),
    ...(cwd ? { workingDir: cwd } : {}),
    ...(stdin?.length
      ? { stdin: toBase64(typeof stdin === "string" ? new TextEncoder().encode(stdin) : stdin) }
      : {}),
  };
}

/** Collects one output of a command, as text or as bytes. */
class Output<T extends string | Uint8Array> {
  readonly #decoder: TextDecoder | undefined;
  readonly #parts: T[] = [];

  constructor(text: boolean) {
    this.#decoder = text ? new TextDecoder("utf-8", { ignoreBOM: true }) : undefined;
  }

  add(raw: Uint8Array, stream: boolean): T | undefined {
    const data = (this.#decoder ? this.#decoder.decode(raw, { stream }) : raw) as T;
    if (data.length === 0) return undefined;
    this.#parts.push(data);
    return data;
  }

  all(): T {
    return (this.#decoder ? this.#parts.join("") : concat(this.#parts as Uint8Array[])) as T;
  }
}

/** Turns the events of a command into output and, at the end, its result. */
export class ExecDecoder<T extends string | Uint8Array> {
  readonly #outputs: Record<"stdout" | "stderr", Output<T>>;
  #sessionId = "";
  result: ExecResult<T> | undefined;

  constructor(text: boolean) {
    this.#outputs = { stdout: new Output(text), stderr: new Output(text) };
  }

  *feed({ event, data: json }: ServerSentEvent): Generator<ExecOutput<T>, void, undefined> {
    const data = JSON.parse(json);
    switch (event) {
      case "start":
        this.#sessionId = data.sessionId ?? "";
        break;
      case "stdout":
      case "stderr":
        yield* this.#output(event, fromBase64(data.data), true);
        break;
      case "error":
        throw new ConnectionLostError(data.msg || "the connection to the workspace was lost");
      case "exit":
        yield* this.#output("stdout", new Uint8Array(), false);
        yield* this.#output("stderr", new Uint8Array(), false);
        this.result = {
          ok: data.exitCode === 0,
          exitCode: data.exitCode ?? null,
          stdout: this.#outputs.stdout.all(),
          stderr: this.#outputs.stderr.all(),
          timedOut: Boolean(data.timedOut),
          durationMs: data.durationMs ?? 0,
          sessionId: this.#sessionId,
        };
        break;
    }
  }

  *#output(
    stream: "stdout" | "stderr",
    raw: Uint8Array,
    more: boolean,
  ): Generator<ExecOutput<T>, void, undefined> {
    const data = this.#outputs[stream].add(raw, more);
    if (data !== undefined) yield { stream, data };
  }
}

export function toBase64(data: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000) {
    binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}
