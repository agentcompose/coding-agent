import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inProcess } from "@agentcompose/sdk";
import type { TaskEvent } from "@agentcompose/sdk";
import { makeCodingAgent } from "../src/agent.ts";
import { hasGit } from "../src/session.ts";
import { stubSessionFactory } from "./stub.ts";

function runToEnd(client: ReturnType<typeof inProcess>, id: string) {
  return (async () => {
    const events: TaskEvent[] = [];
    for await (const ev of client.events(id)) {
      events.push(ev);
      if (ev.type === "result" || ev.type === "error") break;
    }
    return events;
  })();
}

test("descriptor advertises capability 'code' and a BYO-model provider", () => {
  const a = makeCodingAgent({ defaults: { baseUrl: "http://gw/v1", model: "m" } });
  assert.equal(a.descriptor.id, "dev.agentcompose.coding");
  assert.ok(a.descriptor.capabilities.some((c) => c.id === "code"));
  const props = (a.descriptor.configSchema as { properties: Record<string, any> }).properties;
  assert.ok("provider" in props && "workspace" in props && "tools" in props && "maxTurns" in props);
});

test("end-to-end: writes a new file, streams events, returns summary + diff", async () => {
  const agent = makeCodingAgent({
    sessionFactory: stubSessionFactory({
      ops: [{ tool: "write", path: "hello.txt", contents: "hi from coding agent\n" }],
      summary: "Created hello.txt with a greeting.",
    }),
  });
  const client = inProcess(agent);
  const task = await client.submit([{ kind: "text", text: "create hello.txt" }]);
  const events = await runToEnd(client, task.id);

  const final = await client.get(task.id);
  assert.equal(final.state, "completed");
  assert.ok(events.some((e) => e.type === "progress"), "emitted progress");
  assert.ok(events.some((e) => e.type === "message"), "streamed a message delta (the summary)");

  const parts = final.result?.parts ?? [];
  const jsonPart = parts.find((p) => p.kind === "json") as { kind: "json"; json: any } | undefined;
  assert.ok(jsonPart, "structured CodingResult present");
  const r = jsonPart!.json;
  assert.equal(r.summary, "Created hello.txt with a greeting.");
  assert.deepEqual(r.toolsUsed, ["write"]);

  if (hasGit()) {
    assert.equal(r.changes.length, 1, "one changed file");
    assert.equal(r.changes[0].path, "hello.txt");
    assert.equal(r.changes[0].status, "added");
    assert.match(r.patch, /hi from coding agent/, "diff includes the new content");
    assert.ok(events.some((e) => e.type === "artifact"), "emitted a changes.patch artifact");
  }
  await client.close();
});

test("modifies an existing file in an explicit (in-place) workspace", async () => {
  if (!hasGit()) return; // diff capture requires git
  const ws = mkdtempSync(join(tmpdir(), "coding-test-ws-"));
  writeFileSync(join(ws, "config.txt"), "version=1\n");
  try {
    const agent = makeCodingAgent({
      sessionFactory: stubSessionFactory({
        ops: [{ tool: "edit", path: "config.txt", contents: "version=2\n" }],
        summary: "Bumped version to 2.",
      }),
    });
    const client = inProcess(agent);
    await client.configure({ workspace: ws });
    const task = await client.submit([{ kind: "text", text: "bump the version" }]);
    await runToEnd(client, task.id);

    const final = await client.get(task.id);
    assert.equal(final.state, "completed");
    const jsonPart = (final.result?.parts ?? []).find((p) => p.kind === "json") as { json: any };
    assert.equal(jsonPart.json.changes[0].status, "modified");
    assert.match(jsonPart.json.patch, /-version=1/);
    assert.match(jsonPart.json.patch, /\+version=2/);
    assert.equal(jsonPart.json.workspace, ws);
    await client.close();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("an empty goal fails with InvalidGoal", async () => {
  const client = inProcess(makeCodingAgent({ sessionFactory: stubSessionFactory({ ops: [], summary: "" }) }));
  const task = await client.submit([{ kind: "text", text: "   " }]);
  await runToEnd(client, task.id);
  const final = await client.get(task.id);
  assert.equal(final.state, "failed");
  await client.close();
});

test("a model error with no changes surfaces as a failed task", async () => {
  const client = inProcess(
    makeCodingAgent({ sessionFactory: stubSessionFactory({ ops: [], summary: "", error: "gateway exploded" }) }),
  );
  const task = await client.submit([{ kind: "text", text: "do something" }]);
  await runToEnd(client, task.id);
  const final = await client.get(task.id);
  assert.equal(final.state, "failed");
  assert.match(final.error?.message ?? "", /gateway exploded/);
  await client.close();
});
