// Domain types for the coding worker. These describe the worker's configuration
// surface and its run result — kept separate from the AgentCompose wire types, which
// the agent surface (agent.ts) maps to.

/** BYO-model: an OpenAI-compatible chat gateway the pi loop drives. */
export interface ProviderConfig {
  /** Provider kind. Only "openai" (Chat Completions compatible) is supported today. */
  kind?: "openai";
  /** Gateway base URL, e.g. https://api.openai.com/v1 or a LiteLLM/proxy endpoint. */
  baseUrl: string;
  /** Model id passed through to the gateway. */
  model: string;
  /** Resolved API key (a string). When omitted, the gateway is assumed keyless. */
  apiKey?: string;
  /** Token context window hint (defaults to a large value). */
  contextWindow?: number;
  /** Max output tokens (defaults to a sane value). */
  maxTokens?: number;
  /**
   * OpenAI-compat quirks for partial gateways. Defaults are tuned for proxies
   * (LiteLLM, Ollama, vLLM) that reject the `developer` role and `reasoning_effort`.
   */
  compat?: {
    supportsDeveloperRole?: boolean;
    supportsReasoningEffort?: boolean;
  };
}

/** Tunable behaviour of the coding worker (mirrors the agent's configSchema). */
export interface CodingConfig {
  /**
   * Where the agent works. When set, the agent edits this directory in place and
   * does NOT delete it. When omitted, a fresh disposable temp workspace is created
   * per run (and cleaned up afterwards unless `keepWorkspace` is set).
   */
  workspace?: string;
  /** Keep a temp workspace after the run (for inspection). Ignored when `workspace` is set. */
  keepWorkspace?: boolean;
  /** Built-in pi tools the agent may use. Defaults to the full coding set. */
  tools?: string[];
  /** Max agent turns (one model response + its tool calls) before stopping. */
  maxTurns?: number;
  /** Extra guidance appended to the coding system prompt. */
  instructions?: string;
}

/** A single file the run changed, as a unified diff. */
export interface FileChange {
  path: string;
  /** "added" | "modified" | "deleted" — best-effort from the workspace snapshot. */
  status: "added" | "modified" | "deleted";
  /** Unified diff for this file (empty when the snapshot backend is unavailable). */
  diff: string;
}

/** What a coding run produces. */
export interface CodingResult {
  /** The agent's closing summary text. */
  summary: string;
  /** Files changed during the run. */
  changes: FileChange[];
  /** A single combined unified diff across all changes (when available). */
  patch: string;
  /** Tools the agent invoked, in order (for observability). */
  toolsUsed: string[];
  /** The workspace the run used (absolute path). */
  workspace: string;
}

/** A minimal manual span surface, a structural subset of the SDK's SpanHandle.
 *  Declared locally so the run loop need not import the SDK to be traced. */
export interface CodingSpan {
  attr(key: string, value: string | number | boolean): unknown;
  event(name: string, attributes?: Record<string, string | number | boolean>): unknown;
  end(opts?: { status?: "ok" | "error" | "unset"; error?: { code: number; message: string } }): void;
}

/** Side-channel for streamed progress + incremental assistant text. */
export interface CodingEmitter {
  progress(percent: number, message: string): void;
  delta(text: string): void;
  /** Open a manually-ended span (one per tool execution). Optional: absent in offline
   *  tests or on an SDK without tracing, in which case the run proceeds untraced. */
  startSpan?(opts: { name: string; kind?: string; attributes?: Record<string, string | number | boolean> }): CodingSpan;
}
