// Drive one coding prompt through a pi session and map pi's event stream onto the
// worker's emitter + a structured result. This is the adapter's "translation layer":
// pi events → AgentCompose progress/message, and pi's final narration → our summary.

import type { CodingEmitter, CodingSpan } from "./types.ts";

/** Pull the text blocks out of a pi assistant message. */
function messageText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => (b as { type?: string })?.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

export interface RunOptions {
  emit?: CodingEmitter;
  signal?: AbortSignal;
  /** Stop the agent after this many turns (one model response + its tool calls). */
  maxTurns?: number;
}

export interface RunOutcome {
  summary: string;
  toolsUsed: string[];
  /** Set when the model run ended in an error pi surfaced. */
  error?: string;
}

/**
 * Send `goal` to the session and resolve once the run finishes. Streams progress and
 * text via `emit`, records the tools used, and returns the agent's closing summary.
 */
export async function runCoding(
  session: {
    prompt(text: string): Promise<void>;
    abort(): Promise<void>;
    subscribe(listener: (event: any) => void): () => void;
    agent: { state: { errorMessage?: string } };
  },
  goal: string,
  opts: RunOptions = {},
): Promise<RunOutcome> {
  const { emit, signal, maxTurns } = opts;
  const toolsUsed: string[] = [];
  // Open spans awaiting their matching tool_execution_end. pi runs tools sequentially per
  // turn, so a LIFO stack pairs start↔end correctly without a tool-call id.
  const openSpans: CodingSpan[] = [];
  let lastText = "";
  let turns = 0;
  let aborted = false;

  const onAbort = () => {
    aborted = true;
    void session.abort();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  const unsubscribe = session.subscribe((ev: any) => {
    switch (ev?.type) {
      case "message_update":
        if (ev.assistantMessageEvent?.type === "text_delta") emit?.delta(ev.assistantMessageEvent.delta ?? "");
        break;
      case "tool_execution_start":
        toolsUsed.push(ev.toolName);
        emit?.progress(Math.min(95, 5 + toolsUsed.length * 7), `running ${ev.toolName}`);
        if (emit?.startSpan) openSpans.push(emit.startSpan({ name: `tool:${ev.toolName}`, kind: "tool" }));
        break;
      case "tool_execution_end": {
        const span = openSpans.pop();
        if (span) span.end(ev.isError ? { status: "error" } : { status: "ok" });
        break;
      }
      case "turn_end": {
        turns += 1;
        const t = messageText(ev.message);
        if (t) lastText = t;
        if (maxTurns && turns >= maxTurns && !aborted) {
          aborted = true;
          void session.abort();
        }
        break;
      }
    }
  });

  try {
    await session.prompt(goal);
  } finally {
    unsubscribe();
    // Close any spans whose end event never arrived (e.g. an aborted run).
    while (openSpans.length) openSpans.pop()!.end({ status: "unset" });
    if (signal) signal.removeEventListener("abort", onAbort);
  }

  const error = session.agent.state.errorMessage;
  return { summary: lastText, toolsUsed, error: error || undefined };
}
