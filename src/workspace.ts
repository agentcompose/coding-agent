// Workspace lifecycle + change capture for the coding worker.
//
// A coding agent runs `bash` and edits a real filesystem, so "where it runs" is the
// load-bearing production concern. This module gives the run a *scoped, disposable,
// diffable* workspace:
//   - explicit `workspace` config  → edit in place, never deleted
//   - otherwise                    → a fresh temp dir per run (cleaned up by default)
//
// Changes are captured with a git snapshot (init + commit at start, diff at end). git
// is tool-agnostic and gives a real unified patch regardless of which tools the agent
// used. When git is unavailable we degrade gracefully to "no diff" rather than failing.

import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FileChange } from "./types.ts";

const exec = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  try {
    const { stdout } = await exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

export interface Workspace {
  /** Absolute path the agent works in. */
  readonly dir: string;
  /** True when this is a disposable temp dir owned by this run. */
  readonly disposable: boolean;
  /** Compute the changes made since `open()` (best-effort; [] when git unavailable). */
  changes(): Promise<{ changes: FileChange[]; patch: string }>;
  /** Release the workspace (removes a disposable temp dir unless kept). */
  dispose(): void;
}

const STATUS: Record<string, FileChange["status"]> = { A: "added", M: "modified", D: "deleted", R: "modified", C: "added" };

/**
 * Open a workspace for a run. Snapshots the starting state with git so changes can be
 * diffed at the end. Safe on a pre-existing repo: we stash the snapshot in a temporary
 * ref-free commit on the index only, never touching the user's branches or history.
 */
export async function openWorkspace(opts: { workspace?: string; keepWorkspace?: boolean }): Promise<Workspace> {
  const disposable = !opts.workspace;
  const dir = opts.workspace ?? mkdtempSync(join(tmpdir(), "agentcompose-coding-"));
  const keep = disposable ? !!opts.keepWorkspace : true;

  // Snapshot: ensure a git repo exists, then record the current tree so we can diff
  // against it later. For a fresh temp dir this is an empty baseline.
  const hadGit = existsSync(join(dir, ".git"));
  let baseline: string | null = null;
  const init = hadGit ? { ok: true } : await git(dir, ["init", "-q"]);
  if (init.ok) {
    await git(dir, ["add", "-A"]);
    // write-tree captures the staged tree without creating a commit or moving HEAD.
    const tree = await git(dir, ["write-tree"]);
    baseline = tree.ok ? tree.stdout.trim() : null;
  }

  return {
    dir,
    disposable,
    async changes() {
      if (baseline == null) return { changes: [], patch: "" };
      await git(dir, ["add", "-A"]);
      const after = await git(dir, ["write-tree"]);
      if (!after.ok) return { changes: [], patch: "" };
      const target = after.stdout.trim();
      const nameStatus = await git(dir, ["diff", "--name-status", baseline, target]);
      const patch = await git(dir, ["diff", baseline, target]);
      const changes: FileChange[] = [];
      for (const line of nameStatus.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [code, ...rest] = line.split(/\t/);
        const path = rest[rest.length - 1] ?? "";
        const status = STATUS[code[0]] ?? "modified";
        const fileDiff = await git(dir, ["diff", baseline, target, "--", path]);
        changes.push({ path, status, diff: fileDiff.stdout });
      }
      return { changes, patch: patch.stdout };
    },
    dispose() {
      if (disposable && !keep && existsSync(dir)) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best-effort cleanup */
        }
      }
    },
  };
}
