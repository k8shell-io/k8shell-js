// A run against a real installation; it creates a workspace of K8SHELL_BLUEPRINT.
// Set K8SHELL_URL and K8SHELL_TOKEN too, and run npm run test:live.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, NotFoundError, type Workspace } from "../src/index.ts";

test("sandbox", async () => {
  const blueprint = process.env.K8SHELL_BLUEPRINT;
  assert.ok(blueprint, "set K8SHELL_BLUEPRINT");
  let kept: Workspace;
  {
    await using ws = await new Client().workspaces.create({ blueprint });
    kept = ws;
    assert.ok(ws.created, "the user has a workspace of this blueprint already");
    const data = Uint8Array.from({ length: 25_600 }, (_, i) => i % 256);
    await ws.files.write("sdk.bin", data);
    assert.deepEqual(await ws.files.read("sdk.bin"), data);
    assert.deepEqual((await ws.exec("cat sdk.bin", { text: false })).stdout, data);
    const cat = await ws.exec("cat; exit 3", { stdin: "ž" });
    assert.deepEqual([cat.stdout, cat.exitCode], ["ž", 3]);
    assert.ok((await ws.exec("sleep 20", { timeoutSeconds: 1 })).timedOut);
    for await (const part of ws.execStream("echo a; sleep 20")) {
      assert.equal(part.data, "a\n");
      break;
    }
    await assert.rejects(ws.files.read("no-such-file"), NotFoundError);
  }
  await kept.refresh().then(
    ({ status }) => assert.equal(status, "Terminating"),
    (error) => assert.ok(error instanceof NotFoundError),
  );
});
