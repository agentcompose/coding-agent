// Build a pi AgentSession for one coding run.
//
// The worker is a thin adapter: it injects our OpenAI-compatible gateway as a pi
// provider, scopes the session to the run's workspace, and exposes the coding tool set.
// Everything is isolated per run — a private temp config dir (so models.json/auth.json
// never leak into the workspace diff), an in-memory session, and compaction off.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuthStorage,
  DefaultResourceLoader,
  ModelRegistry,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import type { ProviderConfig } from "./types.ts";

/** The synthetic provider name our gateway is registered under inside pi. */
export const GATEWAY_PROVIDER = "agentcompose-gateway";

/** Built-in pi tools the coding worker enables by default. */
export const DEFAULT_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"];

const DEFAULT_SYSTEM_PROMPT = (dir: string, extra?: string) =>
  [
    "You are a focused software engineer working autonomously inside a scoped workspace.",
    `Your working directory is ${dir}. All file paths are relative to it.`,
    "Make the requested change directly using your tools (read, write, edit, bash, grep, find, ls).",
    "Keep changes minimal, correct, and self-consistent. Prefer editing existing files over rewriting them.",
    "Do not ask for confirmation; act. When the task is complete, stop and give a concise summary of what you changed and why.",
    extra?.trim() ? `\nAdditional project guidance:\n${extra.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n");

export interface BuiltSession {
  session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  /** The resolved model id (provider/id), for logging. */
  modelId: string;
  /** Release private per-run config dir. */
  dispose(): void;
}

export interface BuildSessionOptions {
  provider: ProviderConfig;
  workspace: string;
  tools?: string[];
  instructions?: string;
}

/** Resolve a pi Model for our gateway via a private, throwaway models.json. */
export async function buildSession(opts: BuildSessionOptions): Promise<BuiltSession> {
  const { provider, workspace } = opts;
  const modelId = provider.model;

  // Private config dir, kept OUT of the workspace so it never appears in the diff.
  const agentDir = mkdtempSync(join(tmpdir(), "agentcompose-coding-cfg-"));
  const modelsPath = join(agentDir, "models.json");
  writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: {
        [GATEWAY_PROVIDER]: {
          baseUrl: provider.baseUrl,
          api: "openai-completions",
          // Real key is injected at runtime (below), never written to disk. This env
          // ref is an intentionally-unresolved placeholder to satisfy the schema.
          apiKey: "$AGENTCOMPOSE_CODING_GATEWAY_KEY",
          authHeader: true,
          compat: {
            supportsDeveloperRole: provider.compat?.supportsDeveloperRole ?? false,
            supportsReasoningEffort: provider.compat?.supportsReasoningEffort ?? false,
          },
          models: [
            {
              id: modelId,
              name: modelId,
              reasoning: false,
              input: ["text"],
              contextWindow: provider.contextWindow ?? 1_000_000,
              maxTokens: provider.maxTokens ?? 8192,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );

  const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
  // Runtime override wins over the models.json placeholder and is not persisted.
  if (provider.apiKey) authStorage.setRuntimeApiKey(GATEWAY_PROVIDER, provider.apiKey);
  const modelRegistry = ModelRegistry.create(authStorage, modelsPath);

  const model = modelRegistry.find(GATEWAY_PROVIDER, modelId);
  if (!model) {
    rmSync(agentDir, { recursive: true, force: true });
    throw new Error(`coding-agent: model '${modelId}' could not be resolved on the gateway provider.`);
  }

  const loader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    systemPromptOverride: () => DEFAULT_SYSTEM_PROMPT(workspace, opts.instructions),
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: workspace,
    agentDir,
    model,
    thinkingLevel: "off",
    tools: opts.tools ?? DEFAULT_TOOLS,
    authStorage,
    modelRegistry,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(workspace),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
  });

  return {
    session,
    modelId: `${model.provider}/${model.id}`,
    dispose() {
      if (existsSync(agentDir)) {
        try {
          rmSync(agentDir, { recursive: true, force: true });
        } catch {
          /* best-effort */
        }
      }
    },
  };
}

/** Whether `git` is available — used by the workspace snapshot. Cached. */
let gitOk: boolean | undefined;
export function hasGit(): boolean {
  if (gitOk === undefined) {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
      gitOk = true;
    } catch {
      gitOk = false;
    }
  }
  return gitOk;
}
