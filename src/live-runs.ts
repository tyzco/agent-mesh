import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { isRateLimitError } from "./adapters/base.js";
import { getAdapter } from "./adapters/index.js";
import { buildCapsule } from "./capsule.js";
import { createTaskWorktree, getGitSnapshot } from "./git.js";
import { selectAgent } from "./router.js";
import {
  loadBlackboard,
  loadGlobalConfig,
  postDelta,
  postMessage,
  recordDispatchUsage,
  upsertTask,
} from "./store.js";

export type LiveRunStatus =
  | "running"
  | "done"
  | "review"
  | "failed"
  | "rate_limited"
  | "cancelled";

export interface LiveLogLine {
  ts: string;
  stream: "stdout" | "stderr" | "system";
  text: string;
}

export interface LiveRunRecord {
  runId: string;
  taskId: string;
  projectRoot: string;
  title: string;
  agentId: string;
  routedReason: string;
  status: LiveRunStatus;
  worktreePath?: string;
  worktreeBranch?: string;
  capsuleTokens: number;
  startedAt: string;
  finishedAt?: string;
  simulated: boolean;
  logs: LiveLogLine[];
}

export interface LiveRunEvent {
  type: "run_started" | "run_log" | "run_finished";
  runId: string;
  run: LiveRunRecord;
  line?: LiveLogLine;
}

export const liveRunBus = new EventEmitter();
liveRunBus.setMaxListeners(100);

const runs = new Map<string, LiveRunRecord>();
const activeChildren = new Map<string, ChildProcess>();
const activeTimers = new Map<string, NodeJS.Timeout[]>();

function trimHistory(): void {
  if (runs.size <= 30) return;
  const oldest = Array.from(runs.keys()).slice(0, runs.size - 30);
  for (const id of oldest) {
    if (!activeChildren.has(id) && !activeTimers.has(id)) {
      runs.delete(id);
    }
  }
}

function appendLog(run: LiveRunRecord, stream: LiveLogLine["stream"], text: string): void {
  const cleaned = text.replace(/\r/g, "");
  for (const segment of cleaned.split("\n")) {
    if (!segment.trim()) continue;
    const line: LiveLogLine = {
      ts: new Date().toISOString(),
      stream,
      text: segment.slice(0, 800),
    };
    run.logs.push(line);
    if (run.logs.length > 200) run.logs.shift();
    liveRunBus.emit("event", { type: "run_log", runId: run.runId, run, line } satisfies LiveRunEvent);
  }
}

function finishRun(run: LiveRunRecord, status: LiveRunStatus): void {
  run.status = status;
  run.finishedAt = new Date().toISOString();
  activeChildren.delete(run.runId);
  const timers = activeTimers.get(run.runId);
  if (timers) {
    timers.forEach((t) => clearTimeout(t));
    activeTimers.delete(run.runId);
  }
  liveRunBus.emit("event", { type: "run_finished", runId: run.runId, run } satisfies LiveRunEvent);
  trimHistory();
}

export function listLiveRuns(projectRoot?: string): LiveRunRecord[] {
  const target = projectRoot ? path.resolve(projectRoot) : undefined;
  return Array.from(runs.values())
    .filter((r) => (!target ? true : r.projectRoot === target))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export function cancelLiveRun(runId: string): LiveRunRecord | null {
  const run = runs.get(runId);
  if (!run) return null;
  if (run.status !== "running") return run;

  const child = activeChildren.get(runId);
  if (child) {
    child.kill("SIGTERM");
  }
  appendLog(run, "system", "Run cancelled by operator.");
  finishRun(run, "cancelled");
  upsertTask(run.projectRoot, {
    id: run.taskId,
    title: run.title,
    status: "blocked",
    owner: run.agentId,
    summary: "Cancelled from live terminal stream.",
    worktreePath: run.worktreePath,
    worktreeBranch: run.worktreeBranch,
  });
  return run;
}

export interface StartLiveRunOptions {
  projectRoot: string;
  taskTitle: string;
  prompt: string;
  targetAgent?: string;
  capability?: string;
  useWorktree?: boolean;
  simulate?: boolean;
  maxCapsuleTokens?: number;
  timeoutMs?: number;
}

export function startLiveRun(options: StartLiveRunOptions): LiveRunRecord {
  const projectRoot = path.resolve(options.projectRoot);
  const config = loadGlobalConfig();
  const decision = selectAgent(config, {
    targetAgent: options.targetAgent,
    capability: options.capability,
  });

  const state = loadBlackboard(projectRoot);
  const git = getGitSnapshot(projectRoot);
  const capsule = buildCapsule(state, git, {
    maxTokens: options.maxCapsuleTokens ?? 600,
    focus: `${options.taskTitle} ${options.capability ?? ""}`,
  });

  const task = upsertTask(projectRoot, {
    title: options.taskTitle,
    status: "in_progress",
    owner: decision.agent.id,
    requestedCapability: options.capability,
    summary: options.prompt.slice(0, 180),
    capsuleTokens: capsule.estimatedTokens,
  });

  const runId = `run_${crypto.randomBytes(4).toString("hex")}`;
  const run: LiveRunRecord = {
    runId,
    taskId: task.id,
    projectRoot,
    title: options.taskTitle,
    agentId: decision.agent.id,
    routedReason: decision.reason,
    status: "running",
    capsuleTokens: capsule.estimatedTokens,
    startedAt: new Date().toISOString(),
    simulated: Boolean(options.simulate),
    logs: [],
  };

  runs.set(runId, run);
  liveRunBus.emit("event", { type: "run_started", runId, run } satisfies LiveRunEvent);
  appendLog(
    run,
    "system",
    `Routed to @${decision.agent.id} (${decision.reason}) · capsule=${capsule.estimatedTokens} tok`,
  );

  // Safe simulated streaming mode (works anywhere, including --safe-demo cloud deployments)
  if (options.simulate) {
    const steps: Array<{ delayMs: number; stream: LiveLogLine["stream"]; text: string }> = [
      { delayMs: 250, stream: "stdout", text: `[@${decision.agent.id}] Loaded Context Capsule (${capsule.estimatedTokens} tokens, 0 chat-log bloat)` },
      { delayMs: 700, stream: "stdout", text: `[@${decision.agent.id}] Inspecting git anchors & interface contracts...` },
      { delayMs: 1200, stream: "stdout", text: `[@${decision.agent.id}] Implementing "${options.taskTitle}" in isolated branch mesh/${task.id}` },
      { delayMs: 1700, stream: "stdout", text: `[@${decision.agent.id}] Running verification checks: all assertions green` },
      { delayMs: 2100, stream: "system", text: `Completed simulated stream; posting delta to Blackboard & moving to Review Gate.` },
    ];
    const timers: NodeJS.Timeout[] = [];
    for (const step of steps) {
      timers.push(
        setTimeout(() => {
          if (run.status !== "running") return;
          appendLog(run, step.stream, step.text);
        }, step.delayMs),
      );
    }
    timers.push(
      setTimeout(() => {
        if (run.status !== "running") return;
        recordDispatchUsage(decision.agent.id, "ok");
        const mem = postDelta(projectRoot, {
          kind: "note",
          title: `Live Run ${runId}: ${options.taskTitle}`,
          summary: `Simulated stream completed on @${decision.agent.id} (${capsule.estimatedTokens} tok capsule).`,
          author: decision.agent.id,
          tags: [decision.agent.id, "live-stream"],
        });
        upsertTask(projectRoot, {
          id: task.id,
          title: task.title,
          status: "review",
          owner: decision.agent.id,
          requestedCapability: options.capability,
          summary: mem.summary,
          outputRef: mem.id,
          worktreeBranch: `mesh/${task.id}`,
          capsuleTokens: capsule.estimatedTokens,
        });
        postMessage(projectRoot, {
          from: decision.agent.id,
          to: ["all"],
          taskId: task.id,
          memoryRefs: [mem.id],
          capsuleTokens: capsule.estimatedTokens,
          content: `Finished live streamed run (${runId}) for "${options.taskTitle}" — ready in Review Gate.`,
        });
        finishRun(run, "review");
      }, 2250),
    );
    activeTimers.set(runId, timers);
    return run;
  }

  // Real background CLI execution with live stdout/stderr streaming
  const adapter = getAdapter(decision.agent.id);
  const binary = adapter?.resolveBinary(decision.agent.command) ?? null;
  if (!adapter || !binary) {
    const err = `CLI binary for @${decision.agent.id} (${decision.agent.command}) not found on PATH.`;
    appendLog(run, "stderr", err);
    recordDispatchUsage(decision.agent.id, "failed", err);
    upsertTask(projectRoot, { id: task.id, title: task.title, status: "failed", owner: decision.agent.id, summary: err });
    finishRun(run, "failed");
    return run;
  }

  let execCwd = projectRoot;
  if (options.useWorktree) {
    try {
      const wt = createTaskWorktree(projectRoot, task.id);
      run.worktreePath = wt.worktreePath;
      run.worktreeBranch = wt.branchName;
      execCwd = wt.worktreePath;
      upsertTask(projectRoot, {
        id: task.id,
        title: task.title,
        status: "in_progress",
        owner: decision.agent.id,
        summary: task.summary,
        worktreePath: wt.worktreePath,
        worktreeBranch: wt.branchName,
        capsuleTokens: capsule.estimatedTokens,
      });
      appendLog(run, "system", `Created isolated git worktree ${wt.branchName}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog(run, "stderr", msg);
      finishRun(run, "failed");
      return run;
    }
  }

  const composedPrompt = [
    capsule.text,
    "",
    "---",
    `Assigned Subtask (${task.id}): ${options.taskTitle}`,
    options.prompt,
    "",
    "Return concise summary of decisions, modified files, and blockers.",
  ].join("\n");

  const args = adapter.buildArgs(composedPrompt, execCwd);
  const child = spawn(binary, args, {
    cwd: execCwd,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  activeChildren.set(runId, child);

  let fullStdout = "";
  let fullStderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    if (fullStdout.length < 256 * 1024) fullStdout += text;
    appendLog(run, "stdout", text);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    if (fullStderr.length < 256 * 1024) fullStderr += text;
    appendLog(run, "stderr", text);
  });

  const timeout = setTimeout(() => {
    if (run.status === "running") {
      appendLog(run, "stderr", `Run timed out after ${options.timeoutMs ?? 180_000}ms`);
      child.kill("SIGTERM");
    }
  }, options.timeoutMs ?? 180_000);
  activeTimers.set(runId, [timeout]);

  child.on("close", (code) => {
    if (run.status !== "running") return;
    const combined = `${fullStderr}\n${fullStdout}`;
    if (code !== 0 && isRateLimitError(combined)) {
      recordDispatchUsage(decision.agent.id, "rate_limited", fullStderr || fullStdout, 15);
      upsertTask(projectRoot, {
        id: task.id,
        title: task.title,
        status: "blocked",
        owner: decision.agent.id,
        summary: `Rate limited (429) on @${decision.agent.id}; entered 15m cooldown.`,
        worktreePath: run.worktreePath,
        worktreeBranch: run.worktreeBranch,
      });
      appendLog(run, "system", `Detected 429 rate limit — @${decision.agent.id} entered 15m cooldown.`);
      finishRun(run, "rate_limited");
      return;
    }

    const parsed = adapter.parseOutput(fullStdout.trim(), fullStderr.trim());
    if (code !== 0 || !parsed.trim()) {
      const err = code === 0 ? "Worker returned no successful result." : `Exited with code ${code}`;
      recordDispatchUsage(decision.agent.id, "failed", err);
      upsertTask(projectRoot, {
        id: task.id,
        title: task.title,
        status: "failed",
        owner: decision.agent.id,
        summary: err,
        worktreePath: run.worktreePath,
        worktreeBranch: run.worktreeBranch,
      });
      finishRun(run, "failed");
      return;
    }

    recordDispatchUsage(decision.agent.id, "ok");
    const mem = postDelta(projectRoot, {
      kind: "note",
      title: `Task ${task.id}: ${options.taskTitle}`,
      summary: parsed.replace(/\s+/g, " ").slice(0, 220) || "Completed live run.",
      detail: parsed,
      author: decision.agent.id,
      tags: [decision.agent.id, "live-stream"],
    });
    const finalStatus: LiveRunStatus = run.worktreePath ? "review" : "done";
    upsertTask(projectRoot, {
      id: task.id,
      title: task.title,
      status: finalStatus,
      owner: decision.agent.id,
      requestedCapability: options.capability,
      summary: mem.summary,
      outputRef: mem.id,
      worktreePath: run.worktreePath,
      worktreeBranch: run.worktreeBranch,
      capsuleTokens: capsule.estimatedTokens,
    });
    postMessage(projectRoot, {
      from: decision.agent.id,
      to: ["all"],
      taskId: task.id,
      memoryRefs: [mem.id],
      content: `Completed live run ${runId} (${finalStatus}): ${mem.summary.slice(0, 140)}`,
    });
    finishRun(run, finalStatus);
  });

  child.on("error", (err) => {
    if (run.status !== "running") return;
    appendLog(run, "stderr", err.message);
    recordDispatchUsage(decision.agent.id, "failed", err.message);
    finishRun(run, "failed");
  });

  return run;
}
