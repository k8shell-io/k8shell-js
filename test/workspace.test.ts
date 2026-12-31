import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConflictError,
  NotFoundError,
  WaitTimeoutError,
  WorkspaceFailedError,
} from "../src/index.ts";
import { Body, FakeAPI, sse } from "./fake.ts";

const GONE: [number, unknown] = [404, { status: 404, msg: "Workspace not found" }];
const DELETED = "/workspaces/jane-1?delete=true";
const status = (name: string, info = {}) => ({ name: "jane-1", status: name, ...info });

test("create and delete", async () => {
  const api = new FakeAPI();
  api.on("GET /workspaces/jane-1", GONE, status("Starting"), status("Running"));
  api.on("GET /jobs/j1", new TypeError("x"), sse(["message", { id: 1, type: "status" }]));
  {
    await using ws = await api.client().workspaces.create({ blueprint: "python" });
    assert.deepEqual([ws.name, ws.status, ws.created], ["jane-1", "Running", true]);
    assert.deepEqual(api.paths("DELETE"), []);
  }
  assert.deepEqual(api.paths("DELETE"), [DELETED]);
  const post = api.calls.find((c) => c.method === "POST");
  assert.deepEqual(JSON.parse(post?.body ?? ""), { username: "jane", blueprint: "python" });
});

test("all fields", async () => {
  const api = new FakeAPI();
  const { workspaces } = api.client();
  await workspaces.create({
    repo: "acme/shop",
    ref: "main",
    cluster: "tc-1",
    username: "joe",
    wait: false,
  });
  await workspaces.create({ namespace: "shop", workload: "db", workloadKind: "sts", wait: false });
  const bodies = api.calls.filter((c) => c.method === "POST").map((c) => JSON.parse(c.body));
  assert.deepEqual(bodies, [
    { username: "joe", repoOwner: "acme", repoName: "shop", repoRef: "main", cluster: "tc-1" },
    { username: "jane", namespace: "shop", workloadName: "db", workloadKind: "sts" },
  ]);
  for (const repo of ["shop", "/shop", "acme/"]) {
    await assert.rejects(workspaces.create({ repo }), /owner\/name/);
  }
});

test("an existing workspace is never deleted", async () => {
  const api = new FakeAPI();
  const { workspaces } = api.client();
  api.on("GET /workspaces", [[status("Stopped")]]);
  {
    await using ws = await workspaces.create({ blueprint: "python" });
    assert.equal(ws.created, false);
    await using _same = await workspaces.get("jane-1");
  }
  api.on("GET /workspaces/jane-1", status("Error"));
  await assert.rejects(workspaces.create({ blueprint: "python" }), WorkspaceFailedError);
  assert.deepEqual(api.paths("DELETE"), []);
});

test("a workspace being deleted is not an existing one", async () => {
  const api = new FakeAPI();
  api.on("GET /workspaces", [[status("Terminating")]]);
  {
    await using ws = await api.client().workspaces.create({ blueprint: "python" });
    assert.equal(ws.created, true);
  }
  assert.deepEqual(api.paths("DELETE"), [DELETED]);
});

test("already running", async () => {
  const api = new FakeAPI();
  api.on("POST /workspaces", [409, { msg: "exists" }]);
  await assert.rejects(api.client().workspaces.create({ blueprint: "python" }), ConflictError);
  assert.deepEqual(api.paths("DELETE"), []);
});

test("failed start", async () => {
  const api = new FakeAPI();
  const { workspaces } = api.client();
  api.on("GET /workspaces/jane-1", status("Failing", { lastFailMessage: "image not found" }));
  await assert.rejects(workspaces.create({ blueprint: "python", keepOnError: true }), {
    message: "workspace jane-1 failed to start: image not found",
    workspace: "jane-1",
    status: "Failing",
  });
  assert.deepEqual(api.paths("DELETE"), []);
  await assert.rejects(workspaces.create({ blueprint: "python" }), WorkspaceFailedError);
  assert.deepEqual(api.paths("DELETE"), [DELETED]);
});

test("failed before there was a pod", async () => {
  const api = new FakeAPI();
  const failed = { id: 2, type: "status", status: "Error", message: "no room" };
  api.on("GET /jobs/j1", sse(["message", failed]));
  api.on("GET /workspaces/jane-1", GONE);
  api.on("DELETE /workspaces/jane-1", GONE);
  await assert.rejects(api.client().workspaces.create({ blueprint: "python" }), /no room/);
});

test("timeout, also of a silent event stream", async () => {
  for (const job of [sse(["message", { id: 1, type: "event" }]), new Body("", "hang")]) {
    const api = new FakeAPI();
    api.on("GET /jobs/j1", job);
    api.on("GET /workspaces/jane-1", status("Starting"));
    await assert.rejects(
      api.client().workspaces.create({ blueprint: "python", timeoutSeconds: 0.03 }),
      WaitTimeoutError,
    );
    assert.deepEqual(api.paths("DELETE"), [DELETED]);
  }
});

test("an aborted create is cleaned up", async () => {
  const waits: [number, string | Body][] = [
    [0, sse(["message", { id: 1, type: "event" }])], // between two looks at the status
    [0, new Body("", "hang")], // while it reads events
    [50, ""], // while the request runs
  ];
  for (const [postMs, job] of waits) {
    const api = new FakeAPI();
    api.postMs = postMs;
    api.on("GET /jobs/j1", job);
    api.on("GET /workspaces/jane-1", status("Starting"));
    const abort = new AbortController();
    setTimeout(() => abort.abort(new Error("enough")), 25);
    await assert.rejects(
      api.client().workspaces.create({ blueprint: "python", signal: abort.signal }),
      /enough/,
    );
    assert.deepEqual(api.paths("POST"), ["/workspaces"]);
    assert.deepEqual(api.paths("DELETE"), [DELETED]);
  }
});

test("delete while starting", async () => {
  const api = new FakeAPI();
  api.obeys = false;
  const ws = await api.client().workspaces.create({ blueprint: "python", wait: false });
  api.on("DELETE /workspaces/jane-1", GONE, {}, {}); // no pod yet, accepted but not done, done
  api.on("GET /workspaces/jane-1", status("Starting"), status("Terminating"));
  await ws.delete();
  assert.deepEqual(api.paths("DELETE"), [DELETED, DELETED, DELETED]);
  api.on("DELETE /workspaces/jane-1", GONE);
  await assert.rejects(ws.delete(), NotFoundError);
  await ws[Symbol.asyncDispose]();
});

test("delete gives up", async () => {
  const api = new FakeAPI();
  api.obeys = false;
  api.on("GET /workspaces/jane-1", status("Starting"));
  const ws = await api.client().workspaces.create({ blueprint: "python", wait: false });
  await assert.rejects(ws.delete({ timeoutSeconds: 0.01 }), /not deleted/);
});

test("events go on after a lost connection", async () => {
  const api = new FakeAPI();
  const first = sse(["message", { id: 1, type: "event" }], ["message", { id: 2, type: "event" }]);
  const last = sse(["message", { id: 3, type: "event" }]);
  api.on("GET /jobs/j1", new Body(first, "break"), [503, {}], last);
  api.on("GET /workspaces/jane-1", status("Starting"), [503, {}], status("Running"));
  const seen: number[] = [];
  await api.client().workspaces.create({ blueprint: "p", onEvent: (e) => void seen.push(e.id) });
  assert.deepEqual(seen, [1, 2, 3]);
  const jobs = api.calls.filter((c) => c.path === "/jobs/j1");
  assert.deepEqual(
    jobs.map((c) => c.headers.get("Last-Event-ID")),
    ["0", "2", "2"],
  );
});

test("refused while waiting", async () => {
  const api = new FakeAPI();
  api.on("GET /workspaces/jane-1", [403, { msg: "no" }]);
  await assert.rejects(api.client().workspaces.create({ blueprint: "python" }), /no \(HTTP 403\)/);
});

test("list, stop, start", async () => {
  const api = new FakeAPI();
  api.obeys = false;
  api.on("GET /workspaces", [[status("Running")]]);
  const [ws] = await api.client().workspaces.list({ all: true, blueprint: "python" });
  assert.deepEqual(api.paths("GET"), ["/workspaces?all=true&blueprint=python"]);
  assert.equal(ws?.status, "Running");
  await ws?.stop();
  assert.deepEqual(api.paths("DELETE"), ["/workspaces/jane-1"]);
  await ws?.start(); // its job has ended already: 404
  assert.deepEqual(api.paths("POST"), ["/workspaces/jane-1/start"]);
});

test("names are quoted", async () => {
  const api = new FakeAPI();
  await assert.rejects(api.client().workspaces.get("a/../b?x"), NotFoundError);
  assert.deepEqual(api.paths("GET"), ["/workspaces/a%2F..%2Fb%3Fx"]);
});
