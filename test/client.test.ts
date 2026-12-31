import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APIError,
  AuthenticationError,
  Client,
  ConflictError,
  ConnectionError,
  NotFoundError,
  PermissionDeniedError,
} from "../src/index.ts";
import { Body, FakeAPI } from "./fake.ts";

test("settings", async () => {
  const { K8SHELL_URL, K8SHELL_TOKEN } = process.env;
  try {
    delete process.env.K8SHELL_URL;
    delete process.env.K8SHELL_TOKEN;
    assert.throws(() => new Client(), /K8SHELL_URL/);
    process.env.K8SHELL_URL = "https://env.test/api/v1/";
    assert.throws(() => new Client(), /K8SHELL_TOKEN/);
    process.env.K8SHELL_TOKEN = "k8sh_env\n";
    let seen: unknown[] = [];
    const fake = async (url: unknown, init?: RequestInit) => {
      seen = [String(url), new Headers(init?.headers).get("Authorization")];
      return Response.json({});
    };
    await new Client({ fetch: fake as typeof fetch }).request("GET", "x");
    assert.deepEqual(seen, ["https://env.test/api/v1/x", "Bearer k8sh_env"]);
    assert.throws(() => new Client({ url: "env.test" }), /https:/);
  } finally {
    delete process.env.K8SHELL_URL;
    delete process.env.K8SHELL_TOKEN;
    Object.assign(process.env, K8SHELL_URL && { K8SHELL_URL }, K8SHELL_TOKEN && { K8SHELL_TOKEN });
  }
});

test("request", async () => {
  const api = new FakeAPI();
  api.on("POST /things", { id: 1 });
  const answer = await api
    .client()
    .request("POST", "/things", { json: { a: 1 }, query: { q: "x y&", none: undefined } });
  assert.deepEqual(answer, { id: 1 });
  assert.equal(api.calls[0]?.path, "/things?q=x+y%26");
  assert.equal(api.calls[0]?.body, '{"a":1}');
  assert.equal(api.calls[0]?.headers.get("Authorization"), "Bearer k8sh_t");
  assert.equal(api.calls[0]?.headers.get("Content-Type"), "application/json");
});

test("errors", async () => {
  const kinds: [number, typeof APIError][] = [
    [400, APIError],
    [401, AuthenticationError],
    [403, PermissionDeniedError],
    [404, NotFoundError],
    [409, ConflictError],
    [500, APIError],
  ];
  for (const [status, kind] of kinds) {
    const api = new FakeAPI();
    api.on("GET /x", [status, { status, msg: "no", code: "limit_reached" }]);
    await assert.rejects(api.client().request("GET", "/x"), (error: APIError) => {
      assert.equal(error.constructor, kind);
      assert.equal(error.name, kind.name);
      assert.equal(error.message, `no (HTTP ${status})`);
      assert.deepEqual([error.status, error.detail, error.code], [status, "no", "limit_reached"]);
      return true;
    });
  }
});

test("an error page that is not JSON", async () => {
  const fake = async () => new Response("<html>", { status: 502, statusText: "Bad Gateway" });
  const client = new Client({ url: "https://k8s.test", token: "t", fetch: fake });
  await assert.rejects(client.request("GET", "/x"), /Bad Gateway \(HTTP 502\)/);
});

test("no connection, no answer, aborted", async () => {
  const api = new FakeAPI();
  api.on("GET /x", new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }));
  await assert.rejects(api.client().request("GET", "/x"), (error: Error) => {
    assert.ok(error instanceof ConnectionError);
    assert.match(error.message, /GET \/x: ECONNREFUSED/);
    return true;
  });
  api.on("GET /x", new Body("{", "hang"));
  const options = { url: "https://k8s.test", token: "t", fetch: api.fetch };
  const slow = new Client({ ...options, timeoutSeconds: 0.02 });
  // the timers of AbortSignal.timeout don't keep the process alive
  const alive = setInterval(() => {}, 1000);
  await assert.rejects(slow.request("GET", "/x"), /no answer in time/);
  const signal = AbortSignal.timeout(20);
  await assert.rejects(api.client().request("GET", "/x", { signal }), { name: "TimeoutError" });
  clearInterval(alive);
});

test("the username is read once", async () => {
  const api = new FakeAPI();
  const client = api.client();
  assert.equal(await client.username(), "jane");
  assert.equal(await client.username(), "jane");
  assert.equal(api.calls.length, 1);
});
