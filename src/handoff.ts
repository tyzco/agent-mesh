import path from "node:path";
import { buildCapsule } from "./capsule.js";
import { getGitSnapshot } from "./git.js";
import { selectAgent } from "./router.js";
import {
  loadBlackboard,
  loadGlobalConfig,
  postDelta,
  postMessage,
  setAgentCooldown,
  upsertTask,
} from "./store.js";
import type { AgentScoreBreakdown } from "./types.js";

export interface SeamlessHandoffRequest {
  projectRoot: string;
  fromAgent: string;
  toAgent?: string;
  reason?: string;
  currentTaskTitle?: string;
  progressSummary: string;
  nextStep: string;
  cooldownMinutes?: number;
  maxCapsuleTokens?: number;
}

export interface SeamlessHandoffResult {
  handoffId: string;
  fromAgent: string;
  toAgent: string;
  routedReason: string;
  scoreBreakdown: AgentScoreBreakdown[];
  taskId: string;
  memoryId: string;
  capsuleTokens: number;
  capsuleText: string;
  oneLineResumePrompt: string;
  cooldownAppliedMinutes: number;
}

/**
 * Seamless quota-exhaustion handoff:
 * 1. Marks the outgoing agent as cooling down (e.g. Codex quota nearly exhausted).
 * 2. Records a compact structured handoff delta (progress + exact next step) with zero transcript bloat.
 * 3. Auto-selects the best balanced replacement agent (or honors explicit toAgent, e.g. antigravity).
 * 4. Posts a cross-agent dialogue handoff message + compiles a low-token Context Capsule
 *    and a 1-line resume prompt usable immediately in any MCP client.
 */
export function executeSeamlessHandoff(req: SeamlessHandoffRequest): SeamlessHandoffResult {
  const projectRoot = path.resolve(req.projectRoot);
  const fromId = req.fromAgent.trim().replace(/^@/, "").toLowerCase();
  const cooldownMinutes = req.cooldownMinutes ?? 30;

  // 1. Place outgoing agent in cooldown so auto-balancer steers away from it
  if (cooldownMinutes > 0) {
    setAgentCooldown(
      fromId,
      cooldownMinutes,
      req.reason || `Quota nearly exhausted; handed off to next agent`,
    );
  }

  // 2. If caller explicitly names an incoming agent (e.g. handing work BACK to @codex once quota resets),
  // clear any stale cooldown on that explicit target so the return handoff always lands on it.
  const explicitToId = req.toAgent?.trim().replace(/^@/, "").toLowerCase() || undefined;
  if (explicitToId) {
    setAgentCooldown(explicitToId, 0);
  }

  // 3. Pick target agent via soft-affinity auto-balancer (respecting explicit toAgent)
  const config = loadGlobalConfig();
  const decision = selectAgent(config, {
    targetAgent: explicitToId,
  });

  // 3. Extract zero-token git anchors
  const git = getGitSnapshot(projectRoot);
  const dirtyFiles = git.dirtyFiles
    .map((line) => line.replace(/^[A-Z?]{1,2}\s+/, "").trim())
    .filter(Boolean)
    .slice(0, 8);

  // 4. Record structured handoff delta on shared blackboard
  const mem = postDelta(projectRoot, {
    kind: "decision",
    title: `Handoff: @${fromId} -> @${decision.agent.id}${req.currentTaskTitle ? ` (${req.currentTaskTitle})` : ""}`,
    summary: `Done: ${req.progressSummary.trim()} | Next: ${req.nextStep.trim()}`.slice(0, 380),
    detail: [
      `Outgoing Agent: @${fromId} (cooldown ${cooldownMinutes}m — ${req.reason || "quota limit"})`,
      `Incoming Agent: @${decision.agent.id} (${decision.reason})`,
      `Progress So Far: ${req.progressSummary.trim()}`,
      `Immediate Next Step: ${req.nextStep.trim()}`,
      git.isGitRepo ? `Git Anchor: ${git.branch ?? "HEAD"} @ ${git.headShort ?? "init"}` : "",
      dirtyFiles.length ? `Dirty Files: ${dirtyFiles.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    author: fromId,
    tags: ["handoff", fromId, decision.agent.id],
    files: dirtyFiles,
  });

  // 5. Upsert active task reassigned to the incoming agent
  const task = upsertTask(projectRoot, {
    title: req.currentTaskTitle?.trim() || `Continue work from @${fromId}`,
    status: "in_progress",
    owner: decision.agent.id,
    summary: `Next: ${req.nextStep.trim()} (handed off from @${fromId})`.slice(0, 380),
    files: dirtyFiles,
    outputRef: mem.id,
  });

  // 6. Compile compact Context Capsule
  const state = loadBlackboard(projectRoot);
  const capsule = buildCapsule(state, git, {
    maxTokens: req.maxCapsuleTokens ?? 600,
    focus: `${req.currentTaskTitle ?? ""} ${req.nextStep} handoff`,
  });

  // 7. Post cross-agent handoff message on the Dialogue Bus
  const msg = postMessage(projectRoot, {
    from: fromId,
    to: [decision.agent.id],
    taskId: task.id,
    memoryRefs: [mem.id],
    capsuleTokens: capsule.estimatedTokens,
    content: `Quota handoff (${req.reason || "quota low"}): completed "${req.progressSummary.trim().slice(0, 120)}". Please continue: ${req.nextStep.trim().slice(0, 160)}`,
  });

  const oneLineResumePrompt = `调用 agent-mesh 的 mesh_get_capsule(projectRoot="${projectRoot}", focus="${(req.currentTaskTitle || "handoff").replace(/"/g, "'")}") 与 mesh_query_memory(id="${mem.id}")，无缝接续 @${fromId} 交接的任务 ${task.id}：${req.nextStep.trim()}`;

  return {
    handoffId: msg.id,
    fromAgent: fromId,
    toAgent: decision.agent.id,
    routedReason: decision.reason,
    scoreBreakdown: decision.scoreBreakdown,
    taskId: task.id,
    memoryId: mem.id,
    capsuleTokens: capsule.estimatedTokens,
    capsuleText: capsule.text,
    oneLineResumePrompt,
    cooldownAppliedMinutes: cooldownMinutes,
  };
}
