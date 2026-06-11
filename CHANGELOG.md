# Changelog

All notable changes to `@agentcompose/coding-agent` are documented here. This project adheres
to [Semantic Versioning](https://semver.org/).

## 0.1.0 — 2026-06-11

First release. A configurable, spec-compliant coding worker.

### Added
- `makeCodingAgent(opts)` — builds a spec-compliant agent advertising the **`code`** capability,
  wrapping the pi coding-agent loop (read/edit/write/bash) in-process.
- **BYO-model** via an OpenAI-compatible gateway (`provider` config; API key from a `secretRef`,
  injected at runtime and never written to disk).
- **Scoped, disposable, diffable workspace**: explicit `workspace` (in-place) or a per-run temp
  dir; changes captured with a git `write-tree` snapshot that never touches branches/HEAD, with
  graceful degradation when `git` is absent.
- Structured `CodingResult` (summary, per-file changes with diffs, combined `patch`, tools used,
  workspace path) plus a `changes.patch` artifact; streamed progress and assistant text.
- Injectable `sessionFactory` seam so pi is swappable behind the unchanged descriptor (and the
  worker is testable offline).
- **Optional tracing**: opens a `coding.run` domain span with a child span per tool execution
  (`tool:<name>`, ended ok/error) when the host SDK provides `ctx.trace`; degrades to a no-op
  on SDKs without tracing, so the worker runs identically either way.
- Config: `workspace`, `keepWorkspace`, `tools`, `maxTurns`, `instructions`, `provider`.
