import path from "node:path";
import { isRateLimitError, runCliCommand } from "./adapters/base.js";
import { getAdapter } from "./adapters/index.js";
import { buildCapsule } from "./capsule.js";
import { createTaskWorktree, getGitSnapshot } from "./git.js";
import {
  getQuotaForAgent,
  loadBlackboard,
  loadGlobalConfig,
  postDelta,
  postMessage,
  recordDispatchUsage,
  upsertTask,
} from "./store.js";
import type {
  AgentProfile,
  AgentScoreBreakdown,
  DispatchRequest,
  DispatchResult,
  GlobalConfig,
} from "./types.js";

export interface RouteDecision {
  agent: AgentProfile;
  reason: string;
  fallbackFrom?: string;
  scoreBreakdown: AgentScoreBreakdown[];
}

export function isInCooldown(cooldownUntil?: string, nowMs = Date.now()): boolean {
  if (!cooldownUntil) return false;
  const ts = Date.parse(cooldownUntil);
  return Number.isFinite(ts) && ts > nowMs;
}

/**
 * Soft-affinity, auto-balancing router (zero hard lock-in):
 * - No agent is hard-locked to a single role; any enabled agent can execute any task.
 * - Balances daily dispatch volume aggressively (-8 per dispatch) across subscriptions
 *   while giving a light soft-affinity tie-breaker (+6) when a capability hint matches.
 * - Automatically fails over when a target or candidate agent is cooling down (429/rate-limit).
 */
export function selectAgent(
  config: GlobalConfig,
  options: {
    targetAgent?: string;
    capability?: string;
    binaryChecker?: (agent: AgentProfile) => boolean;
    nowMs?: number;
  },
): RouteDecision {
  const nowMs = options.nowMs ?? Date.now();
  const checkBin =
    options.binaryChecker ??
    ((agent: AgentProfile) => {
      const adapter = getAdapter(agent.id);
      return Boolean(adapter?.resolveBinary(agent.command));
    });

  const enabled = config.agents.filter((a) => a.enabled);
  if (enabled.length === 0) {
    throw new Error("No enabled agents configured in agent-mesh.");
  }

  const cap = options.capability?.trim().toLowerCase();
  const scoreFor = (agent: AgentProfile): AgentScoreBreakdown => {
    const quota = getQuotaForAgent(config, agent.id);
    const coolingDown = isInCooldown(quota.cooldownUntil, nowMs);
    const capMatch = cap
      ? agent.capabilities.some((c) => c.toLowerCase() === cap)
      : false;
    const binAvailable = checkBin(agent);

    const softAffinityBonus = capMatch ? 6 : 0;
    const availabilityBonus = binAvailable ? 4 : 0;
    const balancePenalty = -(quota.dispatchesToday * 8 + quota.failuresToday * 10);
    const total = agent.priority + softAffinityBonus + availabilityBonus + balancePenalty;

    return {
      agentId: agent.id,
      total,
      balancePenalty,
      softAffinityBonus,
      availabilityBonus,
      dispatchesToday: quota.dispatchesToday,
      coolingDown,
    };
  };

  const allScores = enabled.map((agent) => ({ agent, breakdown: scoreFor(agent) }));

  let fallbackFrom: string | undefined;
  if (options.targetAgent) {
    const exact = allScores.find((s) => s.agent.id === options.targetAgent);
    if (exact) {
      if (!exact.breakdown.coolingDown) {
        return {
          agent: exact.agent,
          reason: `Explicitly requested @${exact.agent.id} (auto-balance bypassed)`,
          scoreBreakdown: allScores.map((s) => s.breakdown),
        };
      }
      fallbackFrom = exact.agent.id;
    }
  }

  const available = allScores.filter((s) => !s.breakdown.coolingDown);
  const pool = available.length > 0 ? available : allScores;

  pool.sort((a, b) => {
    if (b.breakdown.total !== a.breakdown.total) {
      return b.breakdown.total - a.breakdown.total;
    }
    return a.breakdown.dispatchesToday - b.breakdown.dispatchesToday;
  });

  const winner = pool[0];
  const reasons: string[] = [];
  if (fallbackFrom) reasons.push(`failover from cooling-down @${fallbackFrom}`);
  reasons.push(`auto-balanced (today=${winner.breakdown.dispatchesToday}, score=${winner.breakdown.total})`);
  if (cap) {
    reasons.push(
      winner.breakdown.softAffinityBonus > 0
        ? `soft-affinity "${cap}"`
        : `flexible rebalance for "${cap}"`,
    );
  }
  if (winner.breakdown.availabilityBonus === 0) reasons.push("CLI not on PATH");

  return {
    agent: winner.agent,
    reason: reasons.join(", "),
    fallbackFrom,
    scoreBreakdown: pool.map((s) => s.breakdown),
  };
}

export async function dispatchTask(req: DispatchRequest): Promise<DispatchResult> {
  const start = Date.now();
  const projectRoot = path.resolve(req.projectRoot);
  const config = loadGlobalConfig();
  const decision = selectAgent(config, {
    targetAgent: req.targetAgent,
    capability: req.capability,
  });

  const state = loadBlackboard(projectRoot);
  const git = getGitSnapshot(projectRoot);
  const capsule = buildCapsule(state, git, {
    maxTokens: req.maxCapsuleTokens ?? 600,
    focus: `${req.taskTitle} ${req.capability ?? ""}`,
  });

  const task = upsertTask(projectRoot, {
    title: req.taskTitle,
    status: req.dryRun ? "pending" : "in_progress",
    owner: decision.agent.id,
    requestedCapability: req.capability,
    summary: req.prompt.slice(0, 180),
    capsuleTokens: capsule.estimatedTokens,
  });

  const adapter = getAdapter(decision.agent.id);
  const composedPrompt = [
    capsule.text,
    "",
    "---",
    `Assigned Subtask (${task.id}): ${req.taskTitle}`,
    req.prompt,
    "",
    "Keep your response concise. Return key decisions, changed files, and any unresolved blockers.",
  ].join("\n");

  if (req.dryRun) {
    const args = adapter ? adapter.buildArgs("<capsule + task prompt>", projectRoot) : [];
    return {
      taskId: task.id,
      agentId: decision.agent.id,
      routedReason: decision.reason,
      scoreBreakdown: decision.scoreBreakdown,
      status: "dry_run",
      capsuleTokens: capsule.estimatedTokens,
      output: [
        `[DRY RUN] Would invoke: ${decision.agent.command} ${args.join(" ")}`,
        `Routing: ${decision.reason}`,
        `Capsule tokens: ~${capsule.estimatedTokens}`,
        `--- Capsule Preview ---`,
        capsule.text,
      ].join("\n"),
      durationMs: Date.now() - start,
    };
  }

  if (!adapter) {
    const err = `No adapter registered for agent "${decision.agent.id}".`;
    upsertTask(projectRoot, { id: task.id, title: task.title, status: "failed", owner: decision.agent.id, summary: err });
    return {
      taskId: task.id,
      agentId: decision.agent.id,
      routedReason: decision.reason,
      scoreBreakdown: decision.scoreBreakdown,
      status: "failed",
      capsuleTokens: capsule.estimatedTokens,
      output: "",
      error: err,
      durationMs: Date.now() - start,
    };
  }

  const binary = adapter.resolveBinary(decision.agent.command);
  if (!binary) {
    const err = `CLI binary for "${decision.agent.id}" (${decision.agent.command}) not found in PATH.`;
    recordDispatchUsage(decision.agent.id, "failed", err);
    upsertTask(projectRoot, { id: task.id, title: task.title, status: "failed", owner: decision.agent.id, summary: err });
    return {
      taskId: task.id,
      agentId: decision.agent.id,
      routedReason: decision.reason,
      scoreBreakdown: decision.scoreBreakdown,
      status: "failed",
      capsuleTokens: capsule.estimatedTokens,
      output: "",
      error: err,
      durationMs: Date.now() - start,
    };
  }

  let execCwd = projectRoot;
  let worktreePath: string | undefined;
  let worktreeBranch: string | undefined;
  if (req.useWorktree) {
    const wt = createTaskWorktree(projectRoot, task.id);
    worktreePath = wt.worktreePath;
    worktreeBranch = wt.branchName;
    execCwd = worktreePath;
    upsertTask(projectRoot, {
      id: task.id,
      title: task.title,
      status: "in_progress",
      owner: decision.agent.id,
      summary: task.summary,
      worktreePath,
      worktreeBranch,
      capsuleTokens: capsule.estimatedTokens,
    });
  }

  postMessage(projectRoot, {
    from: "router",
    to: [decision.agent.id],
    taskId: task.id,
    capsuleTokens: capsule.estimatedTokens,
    content: `Dispatched "${req.taskTitle}" (${decision.reason}).`,
  });

  const args = adapter.buildArgs(composedPrompt, execCwd);
  const run = await runCliCommand(binary, args, execCwd, req.timeoutMs ?? 180_000);
  const combinedErr = `${run.stderr}\n${run.stdout}`;

  if (run.timedOut) {
    const err = `Subtask timed out after ${req.timeoutMs ?? 180_000}ms`;
    recordDispatchUsage(decision.agent.id, "failed", err);
    upsertTask(projectRoot, {
      id: task.id,
      title: task.title,
      status: "failed",
      owner: decision.agent.id,
      summary: err,
      worktreePath,
      worktreeBranch,
    });
    return {
      taskId: task.id,
      agentId: decision.agent.id,
      routedReason: decision.reason,
      scoreBreakdown: decision.scoreBreakdown,
      status: "failed",
      output: run.stdout,
      worktreePath,
      worktreeBranch,
      capsuleTokens: capsule.estimatedTokens,
      error: err,
      durationMs: Date.now() - start,
    };
  }

  if (run.exitCode !== 0 && isRateLimitError(combinedErr)) {
    const err = `Rate limit detected on @${decision.agent.id}; entered 15m cooldown.`;
    recordDispatchUsage(decision.agent.id, "rate_limited", run.stderr || run.stdout, 15);
    upsertTask(projectRoot, {
      id: task.id,
      title: task.title,
      status: "blocked",
      owner: decision.agent.id,
      summary: err,
      worktreePath,
      worktreeBranch,
    });
    postMessage(projectRoot, {
      from: decision.agent.id,
      to: ["all"],
      taskId: task.id,
      content: `Hit rate limit (429); auto-cooldown 15m enabled so other agents can take over.`,
    });
    return {
      taskId: task.id,
      agentId: decision.agent.id,
      routedReason: decision.reason,
      scoreBreakdown: decision.scoreBreakdown,
      status: "rate_limited",
      output: run.stdout,
      worktreePath,
      worktreeBranch,
      capsuleTokens: capsule.estimatedTokens,
      error: err,
      durationMs: Date.now() - start,
    };
  }

  const parsedOutput = adapter.parseOutput(run.stdout, run.stderr);
  if (run.exitCode !== 0 || !parsedOutput.trim()) {
    const err = run.exitCode === 0 ? "Worker returned no successful result."
      : `Exit code ${run.exitCode}: ${(run.stderr || parsedOutput).slice(0, 240)}`;
    recordDispatchUsage(decision.agent.id, "failed", err);
    upsertTask(projectRoot, {
      id: task.id,
      title: task.title,
      status: "failed",
      owner: decision.agent.id,
      summary: err,
      worktreePath,
      worktreeBranch,
    });
    return {
      taskId: task.id,
      agentId: decision.agent.id,
      routedReason: decision.reason,
      scoreBreakdown: decision.scoreBreakdown,
      status: "failed",
      output: parsedOutput,
      worktreePath,
      worktreeBranch,
      capsuleTokens: capsule.estimatedTokens,
      error: err,
      durationMs: Date.now() - start,
    };
  }

  recordDispatchUsage(decision.agent.id, "ok");
  const mem = postDelta(projectRoot, {
    kind: "note",
    title: `Task ${task.id}: ${req.taskTitle}`,
    summary: parsedOutput.replace(/\s+/g, " ").slice(0, 220),
    detail: parsedOutput,
    author: decision.agent.id,
    tags: [decision.agent.id, ...(req.capability ? [req.capability] : []), "dispatch-output"],
  });

  const finalStatus = worktreePath ? "review" : "done";
  upsertTask(projectRoot, {
    id: task.id,
    title: task.title,
    status: finalStatus,
    owner: decision.agent.id,
    requestedCapability: req.capability,
    summary: mem.summary,
    outputRef: mem.id,
    worktreePath,
    worktreeBranch,
    capsuleTokens: capsule.estimatedTokens,
  });

  postMessage(projectRoot, {
    from: decision.agent.id,
    to: ["all"],
    taskId: task.id,
    memoryRefs: [mem.id],
    content: worktreePath
      ? `Completed in worktree ${worktreeBranch}; ready in Review Gate (${mem.summary.slice(0, 120)}).`
      : `Completed "${req.taskTitle}": ${mem.summary.slice(0, 140)}`,
  });

  return {
    taskId: task.id,
    agentId: decision.agent.id,
    routedReason: decision.reason,
    scoreBreakdown: decision.scoreBreakdown,
    status: finalStatus,
    output: parsedOutput,
    memoryId: mem.id,
    worktreePath,
    worktreeBranch,
    capsuleTokens: capsule.estimatedTokens,
    durationMs: Date.now() - start,
  };
}

export interface BatchSubtaskInput {
  title: string;
  prompt: string;
  capability?: string;
  targetAgent?: string;
}

export interface BatchAssignmentItem {
  taskId: string;
  title: string;
  capability?: string;
  assignedAgent: string;
  routedReason: string;
  capsuleTokens: number;
  status: "dry_run" | "done" | "review" | "failed" | "rate_limited";
  error?: string;
}

export interface BatchDispatchResult {
  totalTasks: number;
  distribution: Record<string, number>;
  assignments: BatchAssignmentItem[];
}

/**
 * Splits a multi-part project across multiple agents with real-time in-flight
 * load balancing so consecutive subtasks spread evenly across subscriptions
 * instead of piling onto a single vendor.
 */
export async function dispatchBalancedBatch(options: {
  projectRoot: string;
  subtasks: BatchSubtaskInput[];
  useWorktree?: boolean;
  dryRun?: boolean;
  maxCapsuleTokens?: number;
}): Promise<BatchDispatchResult> {
  const projectRoot = path.resolve(options.projectRoot);
  const dryRun = options.dryRun ?? true;
  const virtualConfig = structuredClone(loadGlobalConfig());
  const distribution: Record<string, number> = {};
  const assignments: BatchAssignmentItem[] = [];

  for (const sub of options.subtasks) {
    // Route against virtualConfig so each newly assigned task immediately increments
    // in-flight load for the next subtask in the batch!
    const decision = selectAgent(virtualConfig, {
      targetAgent: sub.targetAgent,
      capability: sub.capability,
    });
    const virtualQuota = getQuotaForAgent(virtualConfig, decision.agent.id);
    virtualQuota.dispatchesToday += 1;

    distribution[decision.agent.id] = (distribution[decision.agent.id] ?? 0) + 1;

    const res = await dispatchTask({
      projectRoot,
      taskTitle: sub.title,
      prompt: sub.prompt,
      targetAgent: decision.agent.id,
      capability: sub.capability,
      useWorktree: options.useWorktree,
      maxCapsuleTokens: options.maxCapsuleTokens,
      dryRun,
    });

    assignments.push({
      taskId: res.taskId,
      title: sub.title,
      capability: sub.capability,
      assignedAgent: decision.agent.id,
      routedReason: decision.reason,
      capsuleTokens: res.capsuleTokens ?? 0,
      status: res.status,
      error: res.error,
    });
  }

  postMessage(projectRoot, {
    from: "router",
    to: Object.keys(distribution),
    content: `Balanced ${options.subtasks.length} subtasks (${dryRun ? "dry-run" : "live"}): ${Object.entries(distribution)
      .map(([id, n]) => `@${id}×${n}`)
      .join(", ")}`,
  });

  return {
    totalTasks: options.subtasks.length,
    distribution,
    assignments,
  };
}
