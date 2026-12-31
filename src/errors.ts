import type { ExecResult } from "./exec.ts";

/** The base of every error the SDK raises itself. */
export class K8shellError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The API refused a request, or failed. */
export class APIError extends K8shellError {
  /** The HTTP status. */
  readonly status: number;
  /** The server's message. */
  readonly detail: string;
  /** A machine-readable reason, such as `limit_reached`, when the server gives one. */
  readonly code: string | undefined;

  constructor(status: number, detail: string, code?: string) {
    super(`${detail} (HTTP ${status})`);
    this.status = status;
    this.detail = detail;
    this.code = code;
  }
}

/** The token is missing, wrong or expired (401). */
export class AuthenticationError extends APIError {}

/** A policy or the token's scopes don't allow the request (403). */
export class PermissionDeniedError extends APIError {}

/** What the request names doesn't exist (404). */
export class NotFoundError extends APIError {}

/** The workspace exists already, or doesn't fit into a quota or limit (409). */
export class ConflictError extends APIError {}

/** The API could not be reached, didn't answer in time, or the connection broke. */
export class ConnectionError extends K8shellError {}

/** The connection broke while a command ran. The command may still have had effects. */
export class ConnectionLostError extends ConnectionError {}

/** The workspace could not be started. */
export class WorkspaceFailedError extends K8shellError {
  /** The workspace's name. */
  readonly workspace: string;
  /** Its last status. */
  readonly status: string;

  constructor(workspace: string, status: string, message: string) {
    super(`workspace ${workspace} failed to start: ${message || status}`);
    this.workspace = workspace;
    this.status = status;
  }
}

/** The workspace didn't reach the expected state in time. */
export class WaitTimeoutError extends K8shellError {}

/** A command run with `check` failed; `result` has its output. */
export class CommandError extends K8shellError {
  readonly command: string;
  readonly result: ExecResult<string> | ExecResult<Uint8Array>;

  constructor(command: string, result: ExecResult<string> | ExecResult<Uint8Array>) {
    super(
      `command ${result.timedOut ? "timed out" : `exited with ${result.exitCode}`}: ${command}`,
    );
    this.command = command;
    this.result = result;
  }
}

/** @internal */
export function errorFromResponse(status: number, body: string, statusText: string): APIError {
  let data: { msg?: unknown; code?: unknown } | null = null;
  try {
    data = JSON.parse(body);
  } catch {
    // not from the API itself, for example a proxy's page
  }
  const message = String(data?.msg || statusText || "request failed");
  const code = typeof data?.code === "string" ? data.code : undefined;
  switch (status) {
    case 401:
      return new AuthenticationError(status, message, code);
    case 403:
      return new PermissionDeniedError(status, message, code);
    case 404:
      return new NotFoundError(status, message, code);
    case 409:
      return new ConflictError(status, message, code);
    default:
      return new APIError(status, message, code);
  }
}

/**
 * Whether the same request may work a moment later: no connection, or a server error.
 * @internal
 */
export function isTemporary(error: unknown): boolean {
  return error instanceof ConnectionError || (error instanceof APIError && error.status >= 500);
}

/**
 * Whether the API server could not connect to the workspace, so that nothing has run.
 * @internal
 */
export function agentUnreachable(error: unknown): boolean {
  if (!(error instanceof APIError)) return false;
  return (
    (error.status === 503 && error.detail.includes("connection refused")) ||
    (error.status === 500 && error.detail === "failed to create sftp client")
  );
}
