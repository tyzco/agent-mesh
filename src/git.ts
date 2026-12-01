import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GitSnapshot, WorktreeDiffInfo } from "./types.js";

function runGit(cwd: string, args: string[], timeoutMs = 4000): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: timeoutMs,
    }).trim();
  } catch {
    return null;
  }
}

const gitSnapshotCache = new Map<string, { value: GitSnapshot; expiresAt: number }>();
const GIT_SNAPSHOT_TTL_MS = 3_000;

export function clearGitSnapshotCache(projectRoot?: string): void {
  if (projectRoot) {
    gitSnapshotCache.delete(path.resolve(projectRoot));
  } else {
    gitSnapshotCache.clear();
  }
}

/**
 * Zero-token extraction of repository state so handoffs carry exact file/diff
 * anchors instead of dumping raw chat history into prompts.
 * Uses a short 3s TTL cache so high-concurrency dashboard reads never stall the event loop.
 */
export function getGitSnapshot(projectRoot: string, bypassCache = false): GitSnapshot {
  const cacheKey = path.resolve(projectRoot);
  const now = Date.now();
  if (!bypassCache) {
    const cached = gitSnapshotCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
  }

  const inside = runGit(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  const toplevel = inside === "true" ? runGit(projectRoot, ["rev-parse", "--show-toplevel"]) : null;
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedHome = path.resolve(os.homedir());
  // Guard against a stray ~/.git repo hijacking non-git project folders under home!
  const isHijackedByHomeGit =
    Boolean(toplevel) &&
    path.resolve(toplevel!) === resolvedHome &&
    resolvedRoot !== resolvedHome;

  if (inside !== "true" || isHijackedByHomeGit) {
    const snap: GitSnapshot = {
      isGitRepo: false,
      dirtyFiles: [],
      diffStat: [],
      recentCommits: [],
    };
    gitSnapshotCache.set(cacheKey, { value: snap, expiresAt: now + GIT_SNAPSHOT_TTL_MS });
    return snap;
  }

  const branch = runGit(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? undefined;
  const headShort = runGit(projectRoot, ["rev-parse", "--short", "HEAD"]) ?? undefined;

  const statusOut = runGit(projectRoot, ["status", "--short", "--untracked-files=normal", "--", "."]) ?? "";
  const dirtyFiles = statusOut
    ? statusOut
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 20)
    : [];

  const diffOut = runGit(projectRoot, ["diff", "--stat", "--no-color", "--", "."]) ?? "";
  const diffStat = diffOut
    ? diffOut
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 12)
    : [];

  const logOut = runGit(projectRoot, ["log", "-n", "5", "--oneline", "--", "."]) ?? "";
  const recentCommits = logOut
    ? logOut
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
    : [];

  const snap: GitSnapshot = {
    isGitRepo: true,
    branch,
    headShort,
    dirtyFiles,
    diffStat,
    recentCommits,
  };
  gitSnapshotCache.set(cacheKey, { value: snap, expiresAt: now + GIT_SNAPSHOT_TTL_MS });
  return snap;
}

export function createTaskWorktree(projectRoot: string, taskId: string): { worktreePath: string; branchName: string } {
  const inside = runGit(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside !== "true") {
    throw new Error(`Cannot create git worktree: ${projectRoot} is not a git repository.`);
  }
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, "");
  const worktreeBase = path.join(projectRoot, ".agent-mesh-worktrees");
  fs.mkdirSync(worktreeBase, { recursive: true });
  const worktreePath = path.join(worktreeBase, safeId);
  const branchName = `mesh/${safeId}`;

  execFileSync("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], {
    cwd: projectRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
  });

  return { worktreePath, branchName };
}

export function getWorktreeDiff(worktreePath: string, maxPatchChars = 16_000): WorktreeDiffInfo {
  if (!fs.existsSync(worktreePath)) {
    throw new Error(`Worktree path does not exist: ${worktreePath}`);
  }
  const branch = runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? undefined;
  const statusOut = runGit(worktreePath, ["status", "--short"]) ?? "";
  const changedFiles = statusOut
    ? statusOut.split("\n").map((l) => l.trim()).filter(Boolean)
    : [];

  const diffStat = runGit(worktreePath, ["diff", "--stat", "--no-color", "HEAD"]) ?? "";
  const rawPatch = runGit(worktreePath, ["diff", "--no-color", "HEAD"]) ?? "";
  const diffPatch =
    rawPatch.length > maxPatchChars
      ? `${rawPatch.slice(0, maxPatchChars)}\n... [truncated ${rawPatch.length - maxPatchChars} chars]`
      : rawPatch;

  return {
    worktreePath,
    branch,
    changedFiles,
    diffStat,
    diffPatch: diffPatch || (changedFiles.length > 0 ? "(Untracked files present; inspect status list above)" : "(No uncommitted diff in worktree)"),
  };
}

export function mergeWorktreeBranch(
  projectRoot: string,
  worktreePath: string,
  branchName?: string,
  commitMessage?: string,
): { mergedBranch: string; cleanedUp: boolean } {
  const branch = branchName || runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch) {
    throw new Error("Could not determine worktree branch name.");
  }

  // Stage and commit uncommitted worktree changes so merge is clean
  const wtStatus = runGit(worktreePath, ["status", "--porcelain"]) ?? "";
  if (wtStatus.length > 0) {
    execFileSync("git", ["add", "-A"], { cwd: worktreePath, stdio: "ignore", timeout: 10000 });
    execFileSync(
      "git",
      ["commit", "-m", commitMessage || `agent-mesh: merge ${branch}`],
      { cwd: worktreePath, stdio: "ignore", timeout: 10000 },
    );
  }

  execFileSync("git", ["merge", "--no-ff", branch, "-m", commitMessage || `Merge ${branch}`], {
    cwd: projectRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
  });

  let cleanedUp = false;
  try {
    execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: projectRoot,
      stdio: "ignore",
      timeout: 10000,
    });
    execFileSync("git", ["branch", "-d", branch], {
      cwd: projectRoot,
      stdio: "ignore",
      timeout: 5000,
    });
    cleanedUp = true;
  } catch {
    cleanedUp = false;
  }

  return { mergedBranch: branch, cleanedUp };
}

export function discardWorktree(projectRoot: string, worktreePath: string, branchName?: string): void {
  const branch = branchName || runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]) || undefined;
  if (fs.existsSync(worktreePath)) {
    execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: projectRoot,
      stdio: "ignore",
      timeout: 10000,
    });
  }
  if (branch) {
    try {
      execFileSync("git", ["branch", "-D", branch], {
        cwd: projectRoot,
        stdio: "ignore",
        timeout: 5000,
      });
    } catch {
      // branch already deleted
    }
  }
}
