import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getGitSnapshot } from "./git.js";
import { postDelta, queryMemory } from "./store.js";

export interface LocalSyncReport {
  projectRoot: string;
  detectedClientsActive: Array<{ client: string; lastModifiedAt: string }>;
  gitSummary: string;
  recordedMemoryId?: string;
  skippedReason?: string;
  hookSnippet: string;
}

const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9_-]{12,}/g,
  /ghp_[a-zA-Z0-9]{16,}/g,
  /Bearer\s+[a-zA-Z0-9._-]{16,}/gi,
  /AIza[0-9A-Za-z_-]{20,}/g,
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

function statMtimeIso(targetPath: string): string | null {
  try {
    if (!fs.existsSync(targetPath)) return null;
    return fs.statSync(targetPath).mtime.toISOString();
  } catch {
    return null;
  }
}

export function buildAutoHandoffRuleSnippet(): string {
  return [
    "## agent-mesh Auto-Handoff Rule (paste into AGENTS.md or CLAUDE.md)",
    "- At session start or when resuming work, call `mesh_get_capsule()` first to load the low-token context.",
    "- Before ending a milestone or when switching tools, call `mesh_post_delta()` with 1-2 sentence decisions, rejected options, or updated contracts (~150 tokens, zero chat log dumps).",
    "- If approaching rate limit or hitting 429, call `mesh_handoff(fromAgent, progressSummary, nextStep)` so another agent can continue seamlessly.",
  ].join("\n");
}

/**
 * Zero-token local state synchronizer:
 * Captures current git state (branch, dirty files, diff stat, latest commit) and
 * checks local client activity timestamps without calling any LLM or reading secrets.
 */
export function syncLocalProjectState(projectRoot: string): LocalSyncReport {
  const resolved = path.resolve(projectRoot);
  const home = os.homedir();

  const clientDirs: Array<{ client: string; dir: string }> = [
    { client: "claude", dir: path.join(home, ".claude", "projects") },
    { client: "codex", dir: path.join(home, ".codex") },
    { client: "antigravity", dir: path.join(home, ".gemini", "antigravity", "brain") },
  ];

  const detectedClientsActive: Array<{ client: string; lastModifiedAt: string }> = [];
  for (const c of clientDirs) {
    const mtime = statMtimeIso(c.dir);
    if (mtime) {
      detectedClientsActive.push({ client: c.client, lastModifiedAt: mtime });
    }
  }

  const git = getGitSnapshot(resolved);
  const gitSummary = git.isGitRepo
    ? `branch=${git.branch ?? "HEAD"}@${git.headShort ?? "init"}; dirty=${git.dirtyFiles.length}; latest="${git.recentCommits[0] ?? "none"}"`
    : "non-git workspace";

  const dirtyPaths = git.dirtyFiles
    .map((l) => l.replace(/^[A-Z?]{1,2}\s+/, "").trim())
    .filter(Boolean)
    .slice(0, 8);

  // Avoid duplicate identical sync notes back-to-back
  const recentSyncs = queryMemory(resolved, { tag: "auto-sync", limit: 1 });
  const summaryText = redactSecrets(
    `Auto-synced workspace snapshot (${gitSummary})${dirtyPaths.length ? ` | modified: ${dirtyPaths.join(", ")}` : ""}`,
  ).slice(0, 380);

  if (recentSyncs[0]?.summary === summaryText) {
    return {
      projectRoot: resolved,
      detectedClientsActive,
      gitSummary,
      skippedReason: "Workspace snapshot unchanged since last auto-sync.",
      hookSnippet: buildAutoHandoffRuleSnippet(),
    };
  }

  const entry = postDelta(resolved, {
    kind: "note",
    title: `Workspace Auto-Sync (${git.branch ?? path.basename(resolved)})`,
    summary: summaryText,
    detail: redactSecrets(
      [
        `Git: ${gitSummary}`,
        git.diffStat.length ? `Diff Stat:\n${git.diffStat.join("\n")}` : "",
        detectedClientsActive.length
          ? `Recently active local clients: ${detectedClientsActive.map((c) => `${c.client} (${c.lastModifiedAt})`).join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    ),
    author: "auto-sync",
    tags: ["auto-sync", "zero-token"],
    files: dirtyPaths,
  });

  return {
    projectRoot: resolved,
    detectedClientsActive,
    gitSummary,
    recordedMemoryId: entry.id,
    hookSnippet: buildAutoHandoffRuleSnippet(),
  };
}
