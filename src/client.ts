import { K8shellError } from "./errors.ts";
import { type Query, Transport } from "./transport.ts";
import type { UserProfile } from "./types.ts";
import { Workspaces } from "./workspace.ts";

const API_PREFIX = "/api/v1";

export interface ClientOptions {
  /** The installation's address; `K8SHELL_URL` by default. */
  url?: string;
  /** An access token; `K8SHELL_TOKEN` by default. */
  token?: string;
  /** The user whose workspaces are created; the token's own user by default. */
  username?: string;
  /** The timeout of single requests, in seconds: 60 by default. */
  timeoutSeconds?: number;
  /** Your own `fetch`, for example for a proxy or certificates. */
  fetch?: typeof fetch;
}

export interface RequestOptions {
  /** The body, sent as JSON. */
  json?: unknown;
  /** Query parameters; undefined ones are left out. */
  query?: Query;
  signal?: AbortSignal;
}

/** A connection to a k8shell installation. */
export class Client {
  readonly workspaces: Workspaces;
  readonly #transport: Transport;
  #username: string | undefined;

  constructor(options: ClientOptions = {}) {
    const url = options.url || env("K8SHELL_URL");
    const token = options.token || env("K8SHELL_TOKEN");
    if (!url) throw new K8shellError("no URL: pass url or set K8SHELL_URL");
    if (!token) throw new K8shellError("no token: pass token or set K8SHELL_TOKEN");
    if (!/^https?:\/\//.test(url)) {
      throw new K8shellError(`the URL must start with https:// or http://: ${url}`);
    }
    let base = url;
    while (base.endsWith("/")) base = base.slice(0, -1);
    if (!base.endsWith(API_PREFIX)) base += API_PREFIX;
    const timeoutMs = (options.timeoutSeconds ?? 60) * 1000;
    this.#transport = new Transport(base, token.trim(), timeoutMs, options.fetch);
    this.#username = options.username;
    this.workspaces = new Workspaces(this.#transport, () => this.username());
  }

  /** The user the client creates workspaces for. */
  async username(): Promise<string> {
    this.#username ??= (await this.request<UserProfile>("GET", "/me/profile")).username;
    return this.#username;
  }

  /**
   * Calls any endpoint of the API and returns its JSON.
   *
   * `path` is relative to `/api/v1`, for example `/blueprints`. The package exports the types
   * of the objects.
   */
  async request<T = unknown>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    return this.#transport.json<T>(method, path, options);
  }
}

function env(name: string): string | undefined {
  // not in every runtime
  const { process } = globalThis as { process?: { env?: Record<string, string | undefined> } };
  return process?.env?.[name];
}
