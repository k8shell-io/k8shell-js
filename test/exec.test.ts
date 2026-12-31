import assert from "node:assert/strict";
import { test } from "node:test";
import { fromBase64, toBase64 } from "../src/exec.ts";
import { type CommandError, ConnectionLostError, type ExecOutput } from "../src/index.ts";
import { decodeEvents } from "../src/sse.ts";
import { timing } from "../src/workspace.ts";
import { Body, b64, type Event, execEvents, FakeAPI, sse } from "./fake.ts";

const EXEC = "POST /workspaces/jane-1/exec";
const FILES = "/workspaces/jane-1/files";

async function setup() {
  const api = new FakeAPI();
  const ws = await api.client().workspaces.get("jane-1");
  return { api, ws, last: () => api.calls[api.calls.length - 1] };
}

test("result", async () => {
  const { api, ws, last } = await setup();
  api.on(EXEC, execEvents([["stdout", { data: b64("hi\n") }]], 3));
  const options = { env: { A: "1" }, cwd: "/x", stdin: "in", timeoutSeconds: 1.2 };
  assert.deepEqual(await ws.exec("run", options), {
    ok: false,
    exitCode: 3,
    stdout: "hi\n",
    stderr: "",
    timedOut: false,
    durationMs: 1500,
    sessionId: "ex-1",
  });
  assert.deepEqual(JSON.parse(last()?.body ?? ""), {
    command: "run",
    env: { A: "1" },
    workingDir: "/x",
    stdin: b64("in"),
    timeoutSeconds: 2,
    encoding: "base64",
  });
  assert.equal(last()?.headers.get("Accept"), "text/event-stream");
});

test("a list is quoted", async () => {
  const { api, ws, last } = await setup();
  api.on(EXEC, execEvents());
  await ws.exec(["echo", "it's", "$HOME", "", "a-b/c.d", "x\ny"]);
  const { command } = JSON.parse(last()?.body ?? "");
  assert.equal(command, `echo 'it'"'"'s' '$HOME' '' a-b/c.d 'x\ny'`);
});

test("a character split between events", async () => {
  const { api, ws } = await setup();
  const raw = new TextEncoder().encode("\ufeffž\u2028");
  const parts = [...raw].map((b): Event => ["stdout", { data: toBase64(Uint8Array.of(b)) }]);
  api.on(EXEC, execEvents(parts), execEvents(parts), execEvents(parts.slice(0, 1)));
  const seen: string[] = [];
  const result = await ws.exec("x", { onStdout: (s) => void seen.push(s) });
  assert.equal(result.stdout, "\ufeffž\u2028");
  assert.deepEqual(seen, ["\ufeff", "ž", "\u2028"]);
  assert.deepEqual((await ws.exec("x", { text: false })).stdout, raw);
  assert.equal((await ws.exec("x")).stdout, "\ufffd");
});

test("check", async () => {
  const { api, ws } = await setup();
  api.on(EXEC, execEvents([["stderr", { data: b64("bad") }]], 1));
  await assert.rejects(ws.exec("x", { check: true }), (error: CommandError) => {
    assert.equal(error.message, "command exited with 1: x");
    assert.equal(error.result.stderr, "bad");
    return true;
  });
  api.on(EXEC, sse(["exit", { exitCode: null, timedOut: true, durationMs: 1000 }]));
  await assert.rejects(ws.exec("x", { check: true }), /timed out: x/);
});

test("lost connection", async () => {
  const start: Event = ["start", { sessionId: "e" }];
  const bodies = [
    new Body(sse(start)),
    new Body(sse(start), "break"),
    new Body(sse(start, ["error", { msg: "lost" }]), "hang"),
  ];
  for (const body of bodies) {
    const { api, ws } = await setup();
    api.on(EXEC, body);
    await assert.rejects(ws.exec("x"), ConnectionLostError);
    assert.ok(body.closed);
  }
  const { api, ws } = await setup();
  const { execIdle } = timing;
  timing.execIdle = 20;
  api.on(EXEC, new Body(sse(start), "hang"));
  await assert.rejects(ws.exec("x"), /no answer in time/);
  timing.execIdle = execIdle;
});

test("a long command without output, kept alive", async () => {
  const { api, ws } = await setup();
  const { execIdle } = timing;
  timing.execIdle = 100;
  api.on(EXEC, new Body(execEvents(), "close", 8, 25)); // 200 ms in all
  assert.ok((await ws.exec("x")).ok);
  timing.execIdle = execIdle;
});

test("refused", async () => {
  const { api, ws } = await setup();
  api.on(EXEC, [400, { msg: "command is required" }]);
  await assert.rejects(ws.exec(""), /command is required/);
});

test("an agent that is still starting", async () => {
  const api = new FakeAPI();
  const refused: [number, unknown] = [503, { msg: "dial tcp 10.0.0.1:2822: connection refused" }];
  const ws = await api.client().workspaces.create({ blueprint: "python" });
  api.on(EXEC, refused, refused, execEvents());
  assert.ok((await ws.exec("x")).ok);
  api.on(`PUT ${FILES}`, [500, { msg: "failed to create sftp client" }], {});
  await ws.files.write("a", "b");
  api.on(EXEC, [503, { msg: "connection reset" }], execEvents());
  await assert.rejects(ws.exec("x"), /reset/); // it may have run
  const { agentStart } = timing;
  timing.agentStart = 0;
  await ws.wait();
  timing.agentStart = agentStart;
  api.on(EXEC, refused, execEvents());
  await assert.rejects(ws.exec("x"), /refused/);
});

test("stream", async () => {
  const { api, ws } = await setup();
  const out: Event[] = [
    ["stdout", { data: b64("a") }],
    ["stderr", { data: b64("b") }],
  ];
  const body = new Body(sse(...out), "hang");
  api.on(EXEC, body, execEvents(out));
  const first = ws.execStream("x");
  for await (const part of first) {
    assert.deepEqual(part, { stream: "stdout", data: "a" });
    break;
  }
  assert.ok(body.closed);
  assert.throws(() => first.result, /not ended/);
  await assert.rejects(first[Symbol.asyncIterator]().next(), /started already/);
  const second = ws.execStream("x");
  const parts: ExecOutput[] = [];
  for await (const part of second) parts.push(part);
  assert.deepEqual(parts, [
    { stream: "stdout", data: "a" },
    { stream: "stderr", data: "b" },
  ]);
  assert.equal(second.result.stdout, "a");
});

test("an aborted command", async () => {
  const { api, ws } = await setup();
  const body = new Body(sse(["start", { sessionId: "e" }]), "hang");
  api.on(EXEC, body);
  const abort = new AbortController();
  setTimeout(() => abort.abort(new Error("enough")), 10);
  await assert.rejects(ws.exec("x", { signal: abort.signal }), /^Error: enough$/);
  assert.ok(body.closed);
});

test("files", async () => {
  const { api, ws, last } = await setup();
  api.on(`PUT ${FILES}`, { path: "a b", bytesWritten: 2 });
  await ws.files.write("a b&c", "ž");
  assert.equal(last()?.path, `${FILES}?path=a+b%26c`);
  assert.equal(last()?.body, "ž");
  api.on(`GET ${FILES}`, "ž");
  assert.deepEqual(await ws.files.read("a"), new TextEncoder().encode("ž"));
  assert.equal(await ws.files.readText("a"), "ž");
});

test("base64 of all bytes, in long texts too", () => {
  const data = Uint8Array.from({ length: 100_000 }, (_, i) => i % 256);
  assert.deepEqual(fromBase64(toBase64(data)), data);
});

test("server-sent events in single bytes", async () => {
  const text = ": keep-alive\n\nevent: x\r\ndata: a\r\ndata:b\r\n\r\ndata: \u2028\n\nevent: y\n\n";
  async function* bytes() {
    for (const byte of new TextEncoder().encode(text)) yield Uint8Array.of(byte);
  }
  const events = [];
  for await (const event of decodeEvents(bytes())) events.push(event);
  assert.deepEqual(events, [
    { event: "x", data: "a\nb" },
    { event: "message", data: "\u2028" },
  ]);
});
