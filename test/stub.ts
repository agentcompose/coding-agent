// Test double for the pi session. We stub pi at the worker's session-factory seam —
// the same boundary production uses — so the worker's real logic (workspace snapshot,
// event mapping, result assembly) is exercised end-to-end without a model or network.
//
// The stub performs *real* filesystem operations in the run's workspace (so the git
// snapshot picks up genuine changes) and emits pi-shaped events to the subscriber.

import { writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { SessionFactory } from "../src/agent.ts";

export interface ScriptedFileOp {
  /** Tool name to report (e.g. "write", "edit"). */
  tool: string;
  path: string;
  /** New contents to write, or null to delete the file. */
  contents: string | null;
}

export interface ScriptOptions {
  ops: ScriptedFileOp[];
  /** The closing summary the "model" emits. */
  summary: string;
  /** When set, the stub reports this as a run error (state.errorMessage). */
  error?: string;
  /** When true, never resolve prompt() until aborted (to test cancellation). */
  hang?: boolean;
}

/** Build a SessionFactory that replays `script` against the real workspace. */
export function stubSessionFactory(script: ScriptOptions): SessionFactory {
  return async ({ workspace }) => {
    let listener: ((ev: any) => void) | undefined;
    const state: { errorMessage?: string } = {};
    let abortResolve: (() => void) | undefined;

    const session = {
      subscribe(l: (ev: any) => void) {
        listener = l;
        return () => {
          if (listener === l) listener = undefined;
        };
      },
      async abort() {
        abortResolve?.();
      },
      async prompt(_goal: string) {
        const emit = (ev: any) => listener?.(ev);
        emit({ type: "agent_start" });
        for (const op of script.ops) {
          emit({ type: "tool_execution_start", toolName: op.tool });
          const abs = join(workspace, op.path);
          if (op.contents === null) {
            if (existsSync(abs)) rmSync(abs);
          } else {
            writeFileSync(abs, op.contents);
          }
          emit({ type: "tool_execution_end", toolName: op.tool, isError: false });
        }
        // A turn carries the assistant's closing text in pi's message shape. Real pi
        // also streams it as text deltas first, so emit that for fidelity.
        if (script.summary) {
          emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: script.summary } });
        }
        emit({
          type: "turn_end",
          message: { role: "assistant", content: [{ type: "text", text: script.summary }] },
          toolResults: [],
        });
        if (script.error) state.errorMessage = script.error;
        if (script.hang) {
          await new Promise<void>((resolve) => {
            abortResolve = resolve;
          });
        }
        emit({ type: "agent_end", messages: [] });
      },
      agent: { state },
    };

    return { session: session as any, modelId: "stub/stub", dispose() {} };
  };
}
