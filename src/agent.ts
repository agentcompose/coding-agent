// The AgentCompose surface for the coding worker. This is the thin adapter layer: it
// declares the public configuration surface (descriptor + configSchema), opens a scoped
// workspace, drives a pi coding session against the configured gateway, and maps the
// run onto the task lifecycle (goal in → streamed progress/deltas → summary + diffs out).
// Authored with the SDK only — no engine dependency — so this worker is an independent,
// swappable component. pi is wrapped behind an injectable session factory, which is also
// the seam tests stub.
import { defineAgent, AgentError, ErrorCodes, JsonRpcCodes } from "@agentcompose/sdk";
import type { AgentDefinition, Part } from "@agentcompose/sdk";
import { openWorkspace } from "./workspace.ts";
import { buildSession, hasGit, DEFAULT_TOOLS, type BuiltSession } from "./session.ts";
import { runCoding } from "./run.ts";
import type { CodingResult, ProviderConfig } from "./types.ts";

/** The seam pi sits behind. Default builds a real pi session; tests inject a stub. */
export type SessionFactory = (args: {
  provider: ProviderConfig;
  workspace: string;
  tools?: string[];
  instructions?: string;
}) => Promise<BuiltSession>;

export interface CodingAgentOptions {
  /** Defaults baked into the configSchema (the gateway the worker calls by default). */
  defaults?: {
    baseUrl?: string;
    model?: string;
    tools?: string[];
    maxTurns?: number;
  };
  /**
   * Override how the underlying coding session is built. Production wiring leaves this
   * unset (a pi session is built from config); tests/embedding inject a stub session.
   */
  sessionFactory?: SessionFactory;
}

function toText(parts: Part[]): string {
  return parts
    .map((p) => (p.kind === "text" ? p.text : p.kind === "json" ? JSON.stringify(p.json) : ""))
    .join("\n")
    .trim();
}

const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

/** The optional tracing surface (a subset of the SDK's TraceApi), accessed defensively so
 *  the worker neither hard-depends on ctx.trace nor breaks on an SDK that lacks it. */
interface OptionalSpan {
  attr(k: string, v: string | number | boolean): unknown;
  event(n: string, a?: Record<string, string | number | boolean>): unknown;
  end(opts?: { status?: "ok" | "error" | "unset" }): void;
}
interface OptionalTrace {
  startSpan(opts: { name: string; kind?: string; attributes?: Record<string, string | number | boolean> }): OptionalSpan;
  span<T>(opts: { name: string; kind?: string; attributes?: Record<string, string | number | boolean> }, fn: () => Promise<T>): Promise<T>;
}

/** Build the coding worker. Pass your gateway defaults; secrets resolve from env via SecretRef. */
export function makeCodingAgent(opts: CodingAgentOptions = {}): AgentDefinition {
  const d = opts.defaults ?? {};
  const factory: SessionFactory = opts.sessionFactory ?? ((a) => buildSession(a));

  // The config surface is conditional on injection. A baked SecretRef is resolved
  // eagerly (and throws if unset), so we only advertise the model `provider` when the
  // worker must source its own session from config. With an injected sessionFactory
  // (tests/embedding) the provider — and its secret — is omitted entirely.
  const properties: Record<string, unknown> = {
    workspace: {
      type: "string",
      description:
        "Directory the agent edits in place. When omitted, a fresh disposable temp workspace is created per run.",
    },
    keepWorkspace: {
      type: "boolean",
      default: false,
      description: "Keep a temp workspace after the run (for inspection). Ignored when 'workspace' is set.",
    },
    tools: {
      type: "array",
      items: { type: "string" },
      default: d.tools ?? DEFAULT_TOOLS,
      description: "Built-in tools the agent may use (read, write, edit, bash, grep, find, ls).",
    },
    maxTurns: {
      type: "number",
      minimum: 1,
      maximum: 100,
      default: d.maxTurns ?? 30,
      description: "Stop the agent after this many turns (one model response + its tool calls).",
    },
    instructions: {
      type: "string",
      description: "Extra project guidance appended to the coding system prompt.",
    },
  };
  if (!opts.sessionFactory) {
    properties.provider = {
      type: "object",
      description: "BYO-model: the OpenAI-compatible gateway the coding loop drives.",
      default: {
        kind: "openai",
        baseUrl: d.baseUrl ?? "https://api.openai.com/v1",
        model: d.model ?? "gpt-4o-mini",
        apiKey: { secretRef: "OPENAI_API_KEY" },
      },
    };
  }

  return defineAgent({
    descriptor: {
      id: "dev.agentcompose.coding",
      name: "Coding",
      version: "0.1.0",
      description:
        "Performs a coding task autonomously in a scoped, disposable workspace (read/edit/write/bash), returning a summary and the diffs it made.",
      capabilities: [
        {
          id: "code",
          description:
            "Implement a coding task — create or modify files, run commands — in a workspace, and report the resulting changes as diffs.",
        },
      ],
      configSchema: {
        type: "object",
        additionalProperties: true,
        properties,
      },
    },
    async handle(goal, ctx) {
      const task = toText(goal);
      if (!task) throw new AgentError(ErrorCodes.InvalidGoal, "No coding task was provided.");

      const cfg = ctx.config as Record<string, unknown>;
      const p = (cfg.provider ?? {}) as Partial<ProviderConfig>;
      const provider: ProviderConfig = {
        kind: "openai",
        baseUrl: p.baseUrl ?? "https://api.openai.com/v1",
        model: p.model ?? "gpt-4o-mini",
        apiKey: typeof p.apiKey === "string" ? p.apiKey : undefined,
        contextWindow: p.contextWindow,
        maxTokens: p.maxTokens,
        compat: p.compat,
      };

      const ws = await openWorkspace({ workspace: str(cfg.workspace), keepWorkspace: cfg.keepWorkspace === true });
      ctx.progress(2, `working in ${ws.dir}`);

      let built: BuiltSession | undefined;
      const trace = (ctx as unknown as { trace?: OptionalTrace }).trace;
      try {
        built = await factory({
          provider,
          workspace: ws.dir,
          tools: Array.isArray(cfg.tools) ? cfg.tools.map(String) : undefined,
          instructions: str(cfg.instructions),
        });

        const emit = {
          progress: (percent: number, message: string) => ctx.progress(percent, message),
          delta: (text: string) => ctx.message({ kind: "text", text }),
          startSpan: trace ? (o: { name: string; kind?: string }) => trace.startSpan(o) : undefined,
        };
        const drive = () => runCoding(built!.session, task, { emit, signal: ctx.signal, maxTurns: num(cfg.maxTurns, 30) });
        // A domain span wraps the whole model-driven run; per-tool spans nest under it.
        const outcome = trace
          ? await trace.span({ name: "coding.run", kind: "code", attributes: { model: built.modelId } }, drive)
          : await drive();

        const { changes, patch } = hasGit() ? await ws.changes() : { changes: [], patch: "" };

        // A model error with no resulting change is a real failure; surface it. If the
        // agent still produced changes, we prefer to return them with the summary.
        if (outcome.error && changes.length === 0 && !outcome.summary) {
          throw new AgentError(JsonRpcCodes.InternalError, `coding run failed: ${outcome.error}`);
        }

        const result: CodingResult = {
          summary: outcome.summary || (changes.length ? "Applied the requested changes." : "No changes were made."),
          changes,
          patch,
          toolsUsed: outcome.toolsUsed,
          workspace: ws.dir,
        };

        if (patch) ctx.artifact([{ kind: "text", text: patch }], "changes.patch");

        const fileList = changes.length
          ? "\n\nChanged files:\n" + changes.map((c) => `- ${c.status}: ${c.path}`).join("\n")
          : "";
        return [
          { kind: "text", text: result.summary + fileList },
          { kind: "json", json: result as unknown as Record<string, unknown> },
        ];
      } finally {
        built?.dispose();
        ws.dispose();
      }
    },
  });
}
