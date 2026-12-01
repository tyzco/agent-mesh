import type { BlackboardState, CapsuleResult, GitSnapshot, MemoryEntry } from "./types.js";

/**
 * Conservative token estimator supporting mixed CJK and Latin text.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.3 + other / 4);
}

function relevanceScore(entry: MemoryEntry, focusTerms: string[]): number {
  const kindWeight: Record<MemoryEntry["kind"], number> = {
    contract: 5,
    decision: 4,
    rejected: 4,
    pitfall: 3,
    goal: 2,
    constraint: 2,
    note: 1,
  };
  let score = kindWeight[entry.kind] ?? 1;
  if (focusTerms.length > 0) {
    const hay = `${entry.title} ${entry.summary} ${entry.tags.join(" ")} ${entry.files.join(" ")}`.toLowerCase();
    for (const term of focusTerms) {
      if (hay.includes(term)) score += 6;
    }
  }
  return score;
}

/**
 * Builds a strictly token-bounded Context Capsule (pass-by-reference) so agents
 * resume work with minimal token overhead and lazy-pull details only when needed.
 */
export function buildCapsule(
  state: BlackboardState,
  git: GitSnapshot,
  options?: { maxTokens?: number; focus?: string },
): CapsuleResult {
  const maxTokens = Math.max(200, options?.maxTokens ?? 700);
  const focusTerms = (options?.focus ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const lines: string[] = [];
  let usedTokens = 0;

  const tryPush = (line: string): boolean => {
    const cost = estimateTokens(line + "\n");
    if (usedTokens + cost > maxTokens - 35) return false;
    lines.push(line);
    usedTokens += cost;
    return true;
  };

  tryPush(`# Agent-Mesh Capsule (${state.projectId})`);
  tryPush(`Root: ${state.projectRoot}`);
  if (state.goal) {
    tryPush(`Goal: ${state.goal}`);
  }
  if (state.constraints.length > 0) {
    tryPush(`Constraints:`);
    for (const c of state.constraints.slice(-5)) {
      if (!tryPush(`- ${c}`)) break;
    }
  }

  // Active tasks first
  const activeTasks = state.tasks
    .filter(
      (t) =>
        t.status === "in_progress" ||
        t.status === "review" ||
        t.status === "pending" ||
        t.status === "blocked",
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  if (activeTasks.length > 0) {
    tryPush(`## Active Tasks`);
    for (const t of activeTasks.slice(0, 6)) {
      const ownerTag = t.owner ? `@${t.owner}` : t.requestedCapability ? `cap:${t.requestedCapability}` : "unassigned";
      const fileHint = t.files.length > 0 ? ` [${t.files.slice(0, 3).join(", ")}]` : "";
      if (!tryPush(`- [${t.status}] ${t.id} (${ownerTag}): ${t.title} — ${t.summary}${fileHint}`)) break;
    }
  }

  // Zero-token Git working tree anchors
  if (git.isGitRepo) {
    const header = `## Git Anchor (${git.branch ?? "detached"} @ ${git.headShort ?? "none"})`;
    if (tryPush(header)) {
      if (git.dirtyFiles.length > 0) {
        tryPush(`Dirty: ${git.dirtyFiles.slice(0, 8).join("; ")}`);
      }
      if (git.diffStat.length > 0) {
        tryPush(`Diff: ${git.diffStat.slice(0, 4).join(" | ")}`);
      }
    }
  }

  // Decisions, rejected options, contracts, pitfalls (pass-by-reference with memory IDs)
  const activeMemories = state.memories
    .filter((m) => !m.supersededBy && m.kind !== "goal" && m.kind !== "constraint")
    .sort((a, b) => {
      const diff = relevanceScore(b, focusTerms) - relevanceScore(a, focusTerms);
      if (diff !== 0) return diff;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  const includedMemoryIds: string[] = [];
  if (activeMemories.length > 0 && tryPush(`## Key Memory Pointers`)) {
    for (const m of activeMemories) {
      const fileRef = m.files.length > 0 ? ` (${m.files.slice(0, 2).join(", ")})` : "";
      const hasDetail = m.detail
        ? m.kind === "contract"
          ? " [+detail] [full: .agent-mesh/CONTRACT.md]"
          : " [+detail]"
        : "";
      const line = `- [${m.kind}:${m.id}] ${m.title}: ${m.summary}${fileRef}${hasDetail}`;
      if (!tryPush(line)) break;
      includedMemoryIds.push(m.id);
    }
  }

  // Latest cross-agent dialogue signals (compact, max 2)
  const recentMsgs = (state.messages ?? []).slice(-2);
  if (recentMsgs.length > 0 && tryPush(`## Recent Cross-Agent Dialogue`)) {
    for (const msg of recentMsgs) {
      const target = msg.to.map((r) => `@${r}`).join(",");
      const refs = msg.memoryRefs.length ? ` [${msg.memoryRefs.join(",")}]` : "";
      if (!tryPush(`- @${msg.from} -> ${target}: ${msg.content.slice(0, 120)}${refs}`)) break;
    }
  }

  const omittedMemoryCount = Math.max(0, activeMemories.length - includedMemoryIds.length);
  lines.push(
    `-- Lazy Pull: ${omittedMemoryCount} more memory items available via mesh_query_memory(id|query).`,
  );

  const text = lines.join("\n");
  return {
    text,
    estimatedTokens: estimateTokens(text),
    includedMemoryIds,
    omittedMemoryCount,
  };
}
