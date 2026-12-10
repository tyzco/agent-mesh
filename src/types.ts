export type MemoryKind =
  | "goal"
  | "constraint"
  | "decision"
  | "rejected"
  | "contract"
  | "pitfall"
  | "note";

export interface MemoryEntry {
  id: string;
  kind: MemoryKind;
  title: string;
  summary: string;
  detail?: string;
  author: string;
  tags: string[];
  files: string[];
  createdAt: string;
  updatedAt: string;
  supersededBy?: string;
}

export type TaskStatus =
  | "pending"
  | "in_progress"
  | "review"
  | "done"
  | "blocked"
  | "failed";

export interface CollaborationReceipt {
  kind: "checkpoint" | "blocked" | "review";
  summary: string;
  next?: string;
  evidence: string[];
}

export interface CollaborationAttempt {
  id: string;
  agent: string;
  requestId: string;
  startedAt: string;
  worktree?: { worktreePath: string; branchName: string };
  checkpoint?: CollaborationReceipt;
  receipt?: CollaborationReceipt;
  reviewFeedback?: string;
  finishedAt?: string;
}

export interface CollaborationTask {
  key: string;
  dependsOn: string[];
  attempts: CollaborationAttempt[];
  approval?: { attemptId: string; evidence: string; acceptedAt: string };
}

export interface MeshTask {
  id: string;
  title: string;
  status: TaskStatus;
  owner?: string;
  requestedCapability?: string;
  summary: string;
  acceptance?: string;
  files: string[];
  outputRef?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  capsuleTokens?: number;
  collaboration?: CollaborationTask;
  createdAt: string;
  updatedAt: string;
}

export interface DialogueMessage {
  id: string;
  from: string;
  to: string[];
  content: string;
  taskId?: string;
  memoryRefs: string[];
  capsuleTokens?: number;
  createdAt: string;
}

export interface BlackboardState {
  version: 1;
  projectId: string;
  projectRoot: string;
  updatedAt: string;
  goal: string;
  constraints: string[];
  memories: MemoryEntry[];
  tasks: MeshTask[];
  messages: DialogueMessage[];
}

export interface AgentProfile {
  id: string;
  displayName: string;
  command: string;
  /** Soft specialty hints used only as a light tie-breaker; never hard-locks an agent. */
  capabilities: string[];
  priority: number;
  enabled: boolean;
}

export interface QuotaEntry {
  agentId: string;
  dayKey: string;
  dispatchesToday: number;
  failuresToday: number;
  /** ISO timestamps of recent dispatches used for 5-hour sliding window quota prediction. */
  recentTimestamps?: string[];
  /** Learned or user-configured 5-hour window soft cap (default 25; auto-calibrates on 429). */
  windowLimit?: number;
  lastUsedAt?: string;
  cooldownUntil?: string;
  lastError?: string;
}

export interface WindowPrediction {
  agentId: string;
  windowCount: number;
  windowLimit: number;
  usagePct: number;
  status: "ok" | "approaching" | "exhausted";
  recommendedFallback?: string;
}

export interface GlobalConfig {
  version: 1;
  agents: AgentProfile[];
  quota: Record<string, QuotaEntry>;
}

export interface GitSnapshot {
  isGitRepo: boolean;
  branch?: string;
  headShort?: string;
  dirtyFiles: string[];
  diffStat: string[];
  recentCommits: string[];
}

export interface WorktreeDiffInfo {
  worktreePath: string;
  branch?: string;
  changedFiles: string[];
  diffStat: string;
  diffPatch: string;
}

export interface CapsuleResult {
  text: string;
  estimatedTokens: number;
  includedMemoryIds: string[];
  omittedMemoryCount: number;
}

export interface DispatchRequest {
  projectRoot: string;
  taskTitle: string;
  prompt: string;
  targetAgent?: string;
  capability?: string;
  useWorktree?: boolean;
  maxCapsuleTokens?: number;
  timeoutMs?: number;
  dryRun?: boolean;
}

export interface AgentScoreBreakdown {
  agentId: string;
  total: number;
  balancePenalty: number;
  softAffinityBonus: number;
  availabilityBonus: number;
  dispatchesToday: number;
  coolingDown: boolean;
}

export interface DispatchResult {
  taskId: string;
  agentId: string;
  routedReason: string;
  scoreBreakdown?: AgentScoreBreakdown[];
  status: "done" | "review" | "failed" | "rate_limited" | "dry_run";
  output: string;
  memoryId?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  capsuleTokens?: number;
  durationMs: number;
  error?: string;
}
