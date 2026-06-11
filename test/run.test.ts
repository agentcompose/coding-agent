import { test } from "node:test";
import assert from "node:assert/strict";
import { runCoding } from "../src/run.ts";

/** Minimal pi-shaped session that replays a fixed event script on prompt(). */
function fakeSession(events: any[], opts: { error?: string; hang?: boolean } = {}) {
  let listener: ((ev: any) => void) | undefined;
  let release: (() => void) | undefined;
  let aborted = false;
  return {
    state: { errorMessage: opts.error },
    subscribe(l: (ev: any) => void) {
      listener = l;
      return () => {};
    },
    async abort() {
      aborted = true;
      release?.();
    },
    async prompt() {
      for (const ev of events) listener?.(ev);
      if (opts.hang && !aborted) await new Promise<void>((r) => (release = r));
    },
    agent: { state: { errorMessage: opts.error } },
  };
}

test("runCoding maps tool starts to toolsUsed and turn_end to the summary", async () => {
  const session = fakeSession([
    { type: "tool_execution_start", toolName: "read" },
    { type: "tool_execution_start", toolName: "write" },
    { type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
  ]);
  const deltas: string[] = [];
  const out = await runCoding(session as any, "go", {
    emit: { progress: () => {}, delta: (t) => deltas.push(t) },
  });
  assert.deepEqual(out.toolsUsed, ["read", "write"]);
  assert.equal(out.summary, "Done.");
});

test("runCoding streams text deltas to the emitter", async () => {
  const session = fakeSession([
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello " } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "world" } },
    { type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "Hello world" }] } },
  ]);
  const deltas: string[] = [];
  await runCoding(session as any, "go", { emit: { progress: () => {}, delta: (t) => deltas.push(t) } });
  assert.equal(deltas.join(""), "Hello world");
});

test("runCoding opens and closes a span per tool execution when tracing is available", async () => {
  const session = fakeSession([
    { type: "tool_execution_start", toolName: "read" },
    { type: "tool_execution_end", toolName: "read", isError: false },
    { type: "tool_execution_start", toolName: "write" },
    { type: "tool_execution_end", toolName: "write", isError: true },
    { type: "turn_end", message: { content: [{ type: "text", text: "done" }] } },
  ]);
  const spans: { name: string; status?: string }[] = [];
  const emit = {
    progress: () => {},
    delta: () => {},
    startSpan: (o: { name: string }) => {
      const rec: { name: string; status?: string } = { name: o.name };
      spans.push(rec);
      return { attr: () => undefined, event: () => undefined, end: (e?: { status?: string }) => (rec.status = e?.status ?? "ok") };
    },
  };
  await runCoding(session as any, "go", { emit });
  assert.deepEqual(spans.map((s) => s.name), ["tool:read", "tool:write"]);
  assert.equal(spans[0].status, "ok");
  assert.equal(spans[1].status, "error", "a failed tool ends its span with error status");
});

test("runCoding surfaces a pre-aborted signal and stops", async () => {
  const session = fakeSession([{ type: "turn_end", message: { content: [{ type: "text", text: "x" }] } }], {
    hang: true,
  });
  const ac = new AbortController();
  ac.abort();
  // With an already-aborted signal the run calls abort() immediately; prompt resolves.
  const out = await runCoding(session as any, "go", { signal: ac.signal });
  assert.ok(out, "resolved without hanging");
});
