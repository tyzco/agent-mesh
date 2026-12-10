import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentProfile,
  BlackboardState,
  DialogueMessage,
  GlobalConfig,
  MemoryEntry,
  MemoryKind,
  MeshTask,
  QuotaEntry,
  TaskStatus,
} from "./types.js";

export function getMeshHome(): string {
  return process.env.AGENT_MESH_HOME
    ? path.resolve(process.env.AGENT_MESH_HOME)
    : path.join(os.homedir(), ".agent-mesh");
}

export function computeProjectId(projectRoot: string): string {
  const normalized = path.resolve(projectRoot);
  const base = path.basename(normalized).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "proj";
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return `${base}-${hash}`;
}

export function getBlackboardPath(projectRoot: string): string {
  const projectId = computeProjectId(projectRoot);
  return path.join(getMeshHome(), "projects", projectId, "blackboard.json");
}

export function getGlobalConfigPath(): string {
  return path.join(getMeshHome(), "config.json");
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms: number): void {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

/**
 * Cross-process POSIX exclusive file lock (O_CREAT | O_EXCL via "wx") with stale-lock recovery.
 * Guarantees zero lost updates when multiple MCP stdio processes and the Web UI server mutate
 * the same blackboard.json or config.json concurrently.
 */
function withFileLock<T>(targetFile: string, fn: () => T, timeoutMs = 4000): T {
  const lockPath = `${targetFile}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;

      // Reclaim stale lock older than 10 seconds (e.g. crashed process)
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 10_000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for cross-process lock on ${path.basename(targetFile)}`);
      }
      sleepSyncMs(8);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

export function getDefaultAgents(): AgentProfile[] {
  return [
    {
      id: "claude",
      displayName: "Claude Code",
      command: "claude",
      capabilities: ["architecture", "backend", "refactor", "code-review", "coding"],
      priority: 10,
      enabled: true,
    },
    {
      id: "codex",
      displayName: "OpenAI Codex",
      command: "codex",
      capabilities: ["coding", "testing", "debugging", "refactor", "backend"],
      priority: 10,
      enabled: true,
    },
    {
      id: "antigravity",
      displayName: "Antigravity",
      command: "agy",
      capabilities: ["frontend", "ui-design", "browser-qa", "research", "coding"],
      priority: 10,
      enabled: true,
    },
    {
      id: "gemini",
      displayName: "Gemini CLI",
      command: "gemini",
      capabilities: ["research", "frontend", "coding", "docs"],
      priority: 10,
      enabled: true,
    },
    {
      id: "opencode",
      displayName: "OpenCode",
      command: "opencode",
      capabilities: ["coding", "refactor", "testing", "automation"],
      priority: 10,
      enabled: true,
    },
  ];
}

export function loadGlobalConfig(): GlobalConfig {
  const cfgPath = getGlobalConfigPath();
  if (!fs.existsSync(cfgPath)) {
    const initial: GlobalConfig = {
      version: 1,
      agents: getDefaultAgents(),
      quota: {},
    };
    atomicWriteJson(cfgPath, initial);
    return initial;
  }
  const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as GlobalConfig;
  if (!Array.isArray(parsed.agents) || parsed.agents.length === 0) {
    parsed.agents = getDefaultAgents();
  } else {
    // Non-destructively append newly supported default agents if missing
    const existingIds = new Set(parsed.agents.map((a) => a.id));
    let added = false;
    for (const def of getDefaultAgents()) {
      if (!existingIds.has(def.id)) {
        parsed.agents.push(def);
        added = true;
      }
    }
    if (added) atomicWriteJson(cfgPath, parsed);
  }
  if (!parsed.quota || typeof parsed.quota !== "object") {
    parsed.quota = {};
  }
  return parsed;
}

export function saveGlobalConfig(config: GlobalConfig): void {
  atomicWriteJson(getGlobalConfigPath(), config);
}

export function getQuotaForAgent(config: GlobalConfig, agentId: string): QuotaEntry {
  const day = todayKey();
  const existing = config.quota[agentId];
  const fiveHoursAgo = Date.now() - 5 * 60 * 60_000;
  const prunedTimestamps = (existing?.recentTimestamps ?? []).filter((ts) => {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) && parsed >= fiveHoursAgo;
  });

  if (!existing || existing.dayKey !== day) {
    const fresh: QuotaEntry = {
      agentId,
      dayKey: day,
      dispatchesToday: 0,
      failuresToday: 0,
      recentTimestamps: prunedTimestamps,
      windowLimit: existing?.windowLimit ?? 25,
      cooldownUntil: existing?.cooldownUntil,
      lastUsedAt: existing?.lastUsedAt,
      lastError: existing?.lastError,
    };
    config.quota[agentId] = fresh;
    return fresh;
  }
  existing.recentTimestamps = prunedTimestamps;
  if (!existing.windowLimit) existing.windowLimit = 25;
  return existing;
}

export function recordDispatchUsage(
  agentId: string,
  outcome: "ok" | "failed" | "rate_limited",
  error?: string,
  cooldownMinutes = 15,
): QuotaEntry {
  return withFileLock(getGlobalConfigPath(), () => {
    const config = loadGlobalConfig();
    const entry = getQuotaForAgent(config, agentId);
    const nowIso = new Date().toISOString();
    entry.dispatchesToday += 1;
    entry.lastUsedAt = nowIso;
    entry.recentTimestamps = [...(entry.recentTimestamps ?? []), nowIso];

    if (outcome === "ok") {
      entry.cooldownUntil = undefined;
      entry.lastError = undefined;
    } else {
      entry.failuresToday += 1;
      entry.lastError = error?.slice(0, 240);
      if (outcome === "rate_limited") {
        entry.cooldownUntil = new Date(Date.now() + cooldownMinutes * 60_000).toISOString();
        const observed = entry.recentTimestamps.length;
        if (observed >= 3 && observed < (entry.windowLimit ?? 25)) {
          entry.windowLimit = observed;
        }
      }
    }

    saveGlobalConfig(config);
    return entry;
  });
}

export function setAgentWindowLimit(agentId: string, windowLimit: number): QuotaEntry {
  return withFileLock(getGlobalConfigPath(), () => {
    const config = loadGlobalConfig();
    const entry = getQuotaForAgent(config, agentId);
    entry.windowLimit = Math.max(1, Math.min(500, Math.round(windowLimit)));
    saveGlobalConfig(config);
    return entry;
  });
}

export function setAgentCooldown(agentId: string, minutes: number, reason?: string): QuotaEntry {
  return withFileLock(getGlobalConfigPath(), () => {
    const config = loadGlobalConfig();
    const entry = getQuotaForAgent(config, agentId);
    if (minutes <= 0) {
      entry.cooldownUntil = undefined;
      entry.lastError = undefined;
    } else {
      entry.cooldownUntil = new Date(Date.now() + minutes * 60_000).toISOString();
      entry.lastError = reason;
    }
    saveGlobalConfig(config);
    return entry;
  });
}

export function updateAgentCapabilities(
  agentId: string,
  capabilities: string[],
  priority?: number,
  enabled?: boolean,
  displayName?: string,
  command?: string,
): AgentProfile {
  return withFileLock(getGlobalConfigPath(), () => {
    const config = loadGlobalConfig();
    let profile = config.agents.find((a) => a.id === agentId);
    if (!profile) {
      profile = {
        id: agentId,
        displayName: displayName || agentId,
        command: command || agentId,
        capabilities,
        priority: priority ?? 10,
        enabled: enabled ?? true,
      };
      config.agents.push(profile);
    } else {
      profile.capabilities = capabilities;
      if (priority !== undefined) profile.priority = priority;
      if (enabled !== undefined) profile.enabled = enabled;
      if (displayName) profile.displayName = displayName;
      if (command) profile.command = command;
    }
    saveGlobalConfig(config);
    return profile;
  });
}

export function loadBlackboard(projectRoot: string): BlackboardState {
  const resolved = path.resolve(projectRoot);
  const bbPath = getBlackboardPath(resolved);
  if (!fs.existsSync(bbPath)) {
    const initial: BlackboardState = {
      version: 1,
      projectId: computeProjectId(resolved),
      projectRoot: resolved,
      updatedAt: new Date().toISOString(),
      goal: "",
      constraints: [],
      memories: [],
      tasks: [],
      messages: [],
    };
    return initial;
  }
  const parsed = JSON.parse(fs.readFileSync(bbPath, "utf8")) as BlackboardState;
  if (!Array.isArray(parsed.messages)) parsed.messages = [];
  if (!Array.isArray(parsed.memories)) parsed.memories = [];
  if (!Array.isArray(parsed.tasks)) parsed.tasks = [];
  if (!Array.isArray(parsed.constraints)) parsed.constraints = [];
  return parsed;
}

export function saveBlackboard(state: BlackboardState): void {
  state.updatedAt = new Date().toISOString();
  atomicWriteJson(getBlackboardPath(state.projectRoot), state);
}

export function updateBlackboard<T>(projectRoot: string, update: (state: BlackboardState) => T): T {
  const root = path.resolve(projectRoot);
  return withFileLock(getBlackboardPath(root), () => {
    const state = loadBlackboard(root);
    const result = update(state);
    saveBlackboard(state);
    return result;
  });
}

export interface PostDeltaInput {
  kind: MemoryKind;
  title: string;
  summary: string;
  detail?: string;
  author: string;
  tags?: string[];
  files?: string[];
  supersedesId?: string;
}

export function postDelta(projectRoot: string, input: PostDeltaInput): MemoryEntry {
  const resolved = path.resolve(projectRoot);
  return withFileLock(getBlackboardPath(resolved), () => {
    const state = loadBlackboard(resolved);
    const now = new Date().toISOString();
    const entry: MemoryEntry = {
      id: shortId("mem"),
      kind: input.kind,
      title: input.title.trim(),
      summary: input.summary.trim(),
      detail: input.detail?.trim() || undefined,
      author: input.author.trim() || "unknown",
      tags: (input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
      files: (input.files ?? []).map((f) => f.trim()).filter(Boolean),
      createdAt: now,
      updatedAt: now,
    };

    if (input.kind === "goal") {
      state.goal = `${entry.title}: ${entry.summary}`.trim();
    } else if (input.kind === "constraint") {
      const line = `${entry.title}: ${entry.summary}`.trim();
      if (!state.constraints.includes(line)) {
        state.constraints.push(line);
      }
    }

    if (input.supersedesId) {
      const prev = state.memories.find((m) => m.id === input.supersedesId);
      if (prev) prev.supersededBy = entry.id;
    }

    state.memories.push(entry);
    saveBlackboard(state);

    // Mirror full contract detail to <projectRoot>/.agent-mesh/CONTRACT.md so MCP-less agents read full schemas
    if (entry.kind === "contract" && entry.detail && fs.existsSync(resolved)) {
      try {
        const contractDir = path.join(resolved, ".agent-mesh");
        fs.mkdirSync(contractDir, { recursive: true });
        const doc = [
          `# ${entry.title}`,
          `- ID: \`${entry.id}\` | Author: \`${entry.author}\` | Updated: ${entry.updatedAt}`,
          entry.files.length > 0 ? `- Files: ${entry.files.map((f) => `\`${f}\``).join(", ")}` : "",
          "",
          `> ${entry.summary}`,
          "",
          entry.detail,
          "",
        ]
          .filter((l) => l !== "")
          .join("\n");
        fs.writeFileSync(path.join(contractDir, "CONTRACT.md"), doc, "utf8");
      } catch {
        // Non-fatal if workspace is read-only
      }
    }

    return entry;
  });
}

export interface QueryMemoryInput {
  id?: string;
  query?: string;
  kind?: MemoryKind;
  tag?: string;
  file?: string;
  includeSuperseded?: boolean;
  limit?: number;
}

export function queryMemory(projectRoot: string, input: QueryMemoryInput): MemoryEntry[] {
  const state = loadBlackboard(projectRoot);
  let items = state.memories.slice();

  if (!input.includeSuperseded) {
    items = items.filter((m) => !m.supersededBy);
  }
  if (input.id) {
    items = items.filter((m) => m.id === input.id);
  }
  if (input.kind) {
    items = items.filter((m) => m.kind === input.kind);
  }
  if (input.tag) {
    const t = input.tag.toLowerCase();
    items = items.filter((m) => m.tags.includes(t));
  }
  if (input.file) {
    const f = input.file.toLowerCase();
    items = items.filter((m) => m.files.some((mf) => mf.toLowerCase().includes(f)));
  }
  if (input.query) {
    const terms = input.query.toLowerCase().split(/\s+/).filter(Boolean);
    items = items.filter((m) => {
      const haystack = `${m.title} ${m.summary} ${m.detail ?? ""} ${m.tags.join(" ")} ${m.files.join(" ")}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return items.slice(0, input.limit ?? 10);
}

export interface UpsertTaskInput {
  id?: string;
  title: string;
  status: TaskStatus;
  owner?: string;
  requestedCapability?: string;
  summary: string;
  acceptance?: string;
  files?: string[];
  outputRef?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  capsuleTokens?: number;
}

export function upsertTask(projectRoot: string, input: UpsertTaskInput): MeshTask {
  const resolved = path.resolve(projectRoot);
  return withFileLock(getBlackboardPath(resolved), () => {
    const state = loadBlackboard(resolved);
    const now = new Date().toISOString();
    const existing = input.id ? state.tasks.find((t) => t.id === input.id) : undefined;

    if (existing) {
      if (existing.collaboration) throw new Error("Use mesh_collaborate to update this task.");
      existing.title = input.title.trim();
      existing.status = input.status;
      if (input.owner !== undefined) existing.owner = input.owner;
      if (input.requestedCapability !== undefined) existing.requestedCapability = input.requestedCapability;
      existing.summary = input.summary.trim();
      if (input.acceptance !== undefined) existing.acceptance = input.acceptance;
      if (input.files !== undefined) existing.files = input.files;
      if (input.outputRef !== undefined) existing.outputRef = input.outputRef;
      if (input.worktreePath !== undefined) existing.worktreePath = input.worktreePath;
      if (input.worktreeBranch !== undefined) existing.worktreeBranch = input.worktreeBranch;
      if (input.capsuleTokens !== undefined) existing.capsuleTokens = input.capsuleTokens;
      existing.updatedAt = now;
      saveBlackboard(state);
      return existing;
    }

    const created: MeshTask = {
      id: input.id ?? shortId("task"),
      title: input.title.trim(),
      status: input.status,
      owner: input.owner,
      requestedCapability: input.requestedCapability,
      summary: input.summary.trim(),
      acceptance: input.acceptance,
      files: input.files ?? [],
      outputRef: input.outputRef,
      worktreePath: input.worktreePath,
      worktreeBranch: input.worktreeBranch,
      capsuleTokens: input.capsuleTokens,
      createdAt: now,
      updatedAt: now,
    };
    state.tasks.push(created);
    saveBlackboard(state);
    return created;
  });
}

export function listTasks(projectRoot: string, status?: TaskStatus): MeshTask[] {
  const state = loadBlackboard(projectRoot);
  const tasks = status ? state.tasks.filter((t) => t.status === status) : state.tasks.slice();
  return tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export interface PostMessageInput {
  from: string;
  to?: string[];
  content: string;
  taskId?: string;
  memoryRefs?: string[];
  capsuleTokens?: number;
}

export function postMessage(projectRoot: string, input: PostMessageInput): DialogueMessage {
  const resolved = path.resolve(projectRoot);
  return withFileLock(getBlackboardPath(resolved), () => {
    const state = loadBlackboard(resolved);
    const recipients = (input.to ?? [])
      .map((r) => r.trim().replace(/^@/, "").toLowerCase())
      .filter(Boolean);
    const msg: DialogueMessage = {
      id: shortId("msg"),
      from: input.from.trim().replace(/^@/, "") || "human",
      to: recipients.length > 0 ? recipients : ["all"],
      content: input.content.trim(),
      taskId: input.taskId,
      memoryRefs: (input.memoryRefs ?? []).map((r) => r.trim()).filter(Boolean),
      capsuleTokens: input.capsuleTokens,
      createdAt: new Date().toISOString(),
    };
    state.messages.push(msg);
    if (state.messages.length > 200) {
      state.messages = state.messages.slice(-200);
    }
    saveBlackboard(state);
    return msg;
  });
}

export function listMessages(
  projectRoot: string,
  options?: { recipient?: string; taskId?: string; limit?: number },
): DialogueMessage[] {
  const state = loadBlackboard(projectRoot);
  let items = state.messages.slice();
  if (options?.recipient) {
    const rec = options.recipient.trim().replace(/^@/, "").toLowerCase();
    items = items.filter((m) => m.to.includes("all") || m.to.includes(rec) || m.from.toLowerCase() === rec);
  }
  if (options?.taskId) {
    items = items.filter((m) => m.taskId === options.taskId);
  }
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return items.slice(0, options?.limit ?? 30);
}

export interface ProjectSummary {
  projectId: string;
  projectRoot: string;
  goal: string;
  updatedAt: string;
  tasksCount: number;
  memoriesCount: number;
  messagesCount: number;
}

export function listKnownProjects(): ProjectSummary[] {
  const projectsDir = path.join(getMeshHome(), "projects");
  if (!fs.existsSync(projectsDir)) return [];
  const entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  const results: ProjectSummary[] = [];

  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    const bbPath = path.join(projectsDir, dirent.name, "blackboard.json");
    if (!fs.existsSync(bbPath)) continue;
    try {
      const state = JSON.parse(fs.readFileSync(bbPath, "utf8")) as BlackboardState;
      results.push({
        projectId: state.projectId,
        projectRoot: state.projectRoot,
        goal: state.goal,
        updatedAt: state.updatedAt,
        tasksCount: Array.isArray(state.tasks) ? state.tasks.length : 0,
        memoriesCount: Array.isArray(state.memories) ? state.memories.length : 0,
        messagesCount: Array.isArray(state.messages) ? state.messages.length : 0,
      });
    } catch {
      // skip corrupted file
    }
  }

  return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
