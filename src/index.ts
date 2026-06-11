// @agentcompose/coding-agent — a configurable, spec-compliant coding worker.
//
// Primary entry: build the agent and register it with any AgentCompose host.
//   import { makeCodingAgent } from "@agentcompose/coding-agent";
//   const coding = makeCodingAgent({ defaults: { baseUrl, model } });
//
// The worker wraps the pi coding-agent loop (read/edit/write/bash) in-process, behind
// the capability "code". pi sits behind an injectable session factory, so the internals
// are swappable (a different coding engine, a sandboxed subprocess) without changing the
// worker's spec descriptor. The building blocks are exported too for embedding/testing.
export { makeCodingAgent } from "./agent.ts";
export type { CodingAgentOptions, SessionFactory } from "./agent.ts";

export { buildSession, GATEWAY_PROVIDER, DEFAULT_TOOLS, hasGit } from "./session.ts";
export type { BuiltSession, BuildSessionOptions } from "./session.ts";

export { runCoding } from "./run.ts";
export type { RunOptions, RunOutcome } from "./run.ts";

export { openWorkspace } from "./workspace.ts";
export type { Workspace } from "./workspace.ts";

export type {
  ProviderConfig,
  CodingConfig,
  CodingResult,
  FileChange,
  CodingEmitter,
} from "./types.ts";
