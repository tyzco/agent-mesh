import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getAdapter } from "./adapters/index.js";
import { buildCapsule } from "./capsule.js";
import { collaborate } from "./collaboration.js";
import { getGitSnapshot } from "./git.js";
import { executeSeamlessHandoff } from "./handoff.js";
import { readHandoffArchiveTurn } from "./portable-handoff.js";
import { computeWindowPredictions } from "./quota-window.js";
import { dispatchBalancedBatch, dispatchTask, isInCooldown } from "./router.js";
import { discoverCodexSessions, extractCodexSession, importSessionToBlackboard } from "./session-bridge.js";
import { syncLocalProjectState } from "./transcript-sync.js";
import {
  getQuotaForAgent,
  listMessages,
  listTasks,
  loadBlackboard,
  loadGlobalConfig,
  postDelta,
  postMessage,
  queryMemory,
  setAgentCooldown,
  updateAgentCapabilities,
  upsertTask,
} from "./store.js";

const MEMORY_KINDS = [
  "goal",
  "constraint",
  "decision",
  "rejected",
  "contract",
  "pitfall",
  "note",
] as const;

const TASK_STATUSES = [
  "pending",
  "in_progress",
  "review",
  "done",
  "blocked",
  "failed",
] as const;

export function createMeshMcpServer(defaultProjectRoot?: string, safeDemo = false): McpServer {
  const resolveRoot = (projectRoot?: string): string =>
    path.resolve(projectRoot || defaultProjectRoot || process.cwd());

  const server = new McpServer({
    name: "agent-mesh",
    version: "0.1.0",
  });

  server.tool(
    "mesh_collaborate",
    "Create and hand off a durable task. open: key, title, brief, acceptance, optional dependsOn[]. " +
      "get: taskId. claim/run: taskId, agent, requestId; run additionally accepts isolate and timeoutMs. " +
      "report: taskId, attemptId, kind (checkpoint/blocked/review), summary, optional next/evidence[]. " +
      "accept: taskId, attemptId, evidence. request_changes: taskId, attemptId, feedback.",
    { projectRoot: z.string().optional(), command: z.record(z.unknown()) },
    async ({ projectRoot, command }) => {
      if (safeDemo && command.action !== "get") throw new Error("Collaboration changes are disabled in safe demo.");
      const result = await collaborate(resolveRoot(projectRoot), command);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "mesh_get_capsule",
    "Get a strictly token-bounded Context Capsule for the current project (goal, constraints, active tasks, git diff anchors, and memory pointers). Call this first when resuming work from another agent.",
    {
      projectRoot: z.string().optional().describe("Absolute path to the project root (defaults to cwd)."),
      focus: z.string().optional().describe("Optional topic/module to prioritize in the capsule."),
      maxTokens: z.number().int().min(200).max(2000).optional().describe("Hard token budget (default 700)."),
    },
    async ({ projectRoot, focus, maxTokens }) => {
      const root = resolveRoot(projectRoot);
      const state = loadBlackboard(root);
      const git = getGitSnapshot(root);
      const capsule = buildCapsule(state, git, { focus, maxTokens });
      return {
        content: [
          {
            type: "text",
            text: capsule.text,
          },
        ],
      };
    },
  );

  server.tool(
    "mesh_query_memory",
    "Lazy-pull detailed memory entries (decisions, rejected options, interface contracts, pitfalls, or prior task outputs) by ID, keyword, kind, tag, or file.",
    {
      projectRoot: z.string().optional(),
      id: z.string().optional().describe("Exact memory ID from a capsule pointer."),
      query: z.string().optional().describe("Space-separated search terms."),
      kind: z.enum(MEMORY_KINDS).optional(),
      tag: z.string().optional(),
      file: z.string().optional(),
      limit: z.number().int().min(1).max(30).optional(),
    },
    async ({ projectRoot, id, query, kind, tag, file, limit }) => {
      const root = resolveRoot(projectRoot);
      const entries = queryMemory(root, { id, query, kind, tag, file, limit });
      return {
        content: [
          {
            type: "text",
            text: entries.length === 0
              ? "No matching memory entries found."
              : JSON.stringify(entries, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "mesh_post_delta",
    "Record a concise incremental update to the shared blackboard (goal, constraint, architectural decision, rejected alternative, interface contract, pitfall, or note) so other agents stay aligned without reading full chat logs.",
    {
      projectRoot: z.string().optional(),
      kind: z.enum(MEMORY_KINDS),
      title: z.string().min(1).max(160),
      summary: z.string().min(1).max(400).describe("1-2 sentence concise summary shown inside capsules."),
      detail: z.string().optional().describe("Optional longer detail/schema fetched only via mesh_query_memory."),
      author: z.string().default("agent").describe("Agent identifier, e.g. claude, codex, antigravity."),
      tags: z.array(z.string()).optional(),
      files: z.array(z.string()).optional().describe("Relevant file paths or file:line anchors."),
      supersedesId: z.string().optional().describe("Optional previous memory ID replaced by this update."),
    },
    async ({ projectRoot, kind, title, summary, detail, author, tags, files, supersedesId }) => {
      const root = resolveRoot(projectRoot);
      const entry = postDelta(root, {
        kind,
        title,
        summary,
        detail,
        author,
        tags,
        files,
        supersedesId,
      });
      return {
        content: [
          {
            type: "text",
            text: `Recorded [${entry.kind}:${entry.id}] ${entry.title}`,
          },
        ],
      };
    },
  );

  server.tool(
    "mesh_task_upsert",
    "Create or update a shared task on the project blackboard.",
    {
      projectRoot: z.string().optional(),
      id: z.string().optional().describe("Existing task ID to update; omit to create a new task."),
      title: z.string().min(1).max(160),
      status: z.enum(TASK_STATUSES),
      owner: z.string().optional().describe("Assigned agent id (claude, codex, antigravity, etc.)."),
      requestedCapability: z.string().optional().describe("Skill tag such as frontend, backend, testing, ui-design."),
      summary: z.string().min(1).max(400),
      acceptance: z.string().optional(),
      files: z.array(z.string()).optional(),
      outputRef: z.string().optional(),
    },
    async ({ projectRoot, ...input }) => {
      const root = resolveRoot(projectRoot);
      const task = upsertTask(root, input);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(task, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "mesh_list_tasks",
    "List shared tasks for the current project across all agents.",
    {
      projectRoot: z.string().optional(),
      status: z.enum(TASK_STATUSES).optional(),
    },
    async ({ projectRoot, status }) => {
      const root = resolveRoot(projectRoot);
      const tasks = listTasks(root, status);
      return {
        content: [
          {
            type: "text",
            text: tasks.length === 0 ? "No tasks found." : JSON.stringify(tasks, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "mesh_dispatch_task",
    "Route and dispatch a subtask to the best-fit external coding agent CLI (by capability + subscription quota balance, or explicit targetAgent), automatically injecting a minimal Context Capsule and storing the output back on the blackboard.",
    {
      projectRoot: z.string().optional(),
      taskTitle: z.string().min(1).max(160),
      prompt: z.string().min(1).describe("Focused subtask instructions."),
      targetAgent: z.string().optional().describe("Explicit agent ID (claude, codex, antigravity)."),
      capability: z.string().optional().describe("Desired capability tag, e.g. frontend, backend, testing, architecture."),
      useWorktree: z.boolean().optional().describe("Run the dispatched agent in an isolated git worktree."),
      maxCapsuleTokens: z.number().int().min(200).max(1500).optional(),
      timeoutMs: z.number().int().min(5000).max(600000).optional(),
      dryRun: z.boolean().optional().describe("Preview routing decision and capsule without executing the external CLI."),
    },
    async ({ projectRoot, ...req }) => {
      const root = resolveRoot(projectRoot);
      const result = await dispatchTask({ ...req, projectRoot: root });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "mesh_quota_status",
    "Inspect configured agents, their capability tags, local CLI availability, daily dispatch counts, and rate-limit cooldowns. Optionally adjust an agent's cooldown or capability tags.",
    {
      action: z.enum(["status", "set_cooldown", "set_capabilities"]).default("status"),
      agentId: z.string().optional(),
      cooldownMinutes: z.number().int().min(0).max(1440).optional(),
      reason: z.string().optional(),
      capabilities: z.array(z.string()).optional(),
      priority: z.number().int().min(0).max(100).optional(),
      enabled: z.boolean().optional(),
    },
    async ({ action, agentId, cooldownMinutes, reason, capabilities, priority, enabled }) => {
      if (action === "set_cooldown" && agentId) {
        const updated = setAgentCooldown(agentId, cooldownMinutes ?? 15, reason);
        return { content: [{ type: "text", text: JSON.stringify(updated, null, 2) }] };
      }
      if (action === "set_capabilities" && agentId && capabilities) {
        const updated = updateAgentCapabilities(agentId, capabilities, priority, enabled);
        return { content: [{ type: "text", text: JSON.stringify(updated, null, 2) }] };
      }

      const config = loadGlobalConfig();
      const predMap = new Map(computeWindowPredictions(config).map((p) => [p.agentId, p]));
      const report = config.agents.map((agent) => {
        const quota = getQuotaForAgent(config, agent.id);
        const adapter = getAdapter(agent.id);
        const binary = adapter?.resolveBinary(agent.command) ?? null;
        return {
          id: agent.id,
          displayName: agent.displayName,
          enabled: agent.enabled,
          priority: agent.priority,
          capabilities: agent.capabilities,
          binaryDetected: binary,
          dispatchesToday: quota.dispatchesToday,
          failuresToday: quota.failuresToday,
          windowPrediction: predMap.get(agent.id),
          coolingDown: isInCooldown(quota.cooldownUntil),
          cooldownUntil: quota.cooldownUntil,
          lastError: quota.lastError,
        };
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(report, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "mesh_post_message",
    "Post a concise cross-agent dialogue message or @mention handoff note to the shared dialogue bus without pasting chat logs.",
    {
      projectRoot: z.string().optional(),
      from: z.string().min(1).describe("Sender agent ID (e.g. claude, codex, antigravity, human)."),
      to: z.array(z.string()).optional().describe("Target agent IDs or ['all']."),
      content: z.string().min(1).max(600),
      taskId: z.string().optional(),
      memoryRefs: z.array(z.string()).optional().describe("Referenced memory IDs (e.g. mem_xxxx)."),
    },
    async ({ projectRoot, from, to, content, taskId, memoryRefs }) => {
      const root = resolveRoot(projectRoot);
      const msg = postMessage(root, { from, to, content, taskId, memoryRefs });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(msg, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "mesh_read_messages",
    "Read recent cross-agent dialogue messages (optionally filtered by recipient agent ID or task ID).",
    {
      projectRoot: z.string().optional(),
      recipient: z.string().optional().describe("Filter messages addressed to this agent ID or 'all'."),
      taskId: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    async ({ projectRoot, recipient, taskId, limit }) => {
      const root = resolveRoot(projectRoot);
      const messages = listMessages(root, { recipient, taskId, limit });
      return {
        content: [
          {
            type: "text",
            text: messages.length === 0 ? "No dialogue messages yet." : JSON.stringify(messages, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "mesh_handoff",
    "Seamlessly hand off an in-progress task from an agent whose quota is nearly exhausted (e.g. codex) to the best auto-balanced replacement agent (e.g. antigravity), applying cooldown, recording structured delta, and returning a low-token capsule + 1-line resume prompt.",
    {
      projectRoot: z.string().optional(),
      fromAgent: z.string().min(1).describe("Outgoing agent ID (e.g. codex, claude)."),
      toAgent: z.string().optional().describe("Optional explicit incoming agent ID; omit to auto-balance."),
      reason: z.string().optional().describe("e.g. Codex subscription quota at 95%"),
      currentTaskTitle: z.string().optional(),
      progressSummary: z.string().min(1).describe("Concise summary of what has already been finished."),
      nextStep: z.string().min(1).describe("Exact immediate next step for the incoming agent."),
      cooldownMinutes: z.number().int().min(0).max(1440).optional(),
    },
    async ({ projectRoot, ...req }) => {
      const root = resolveRoot(projectRoot);
      const res = executeSeamlessHandoff({ ...req, projectRoot: root });
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  server.tool(
    "mesh_batch_balance",
    "Distribute multiple subtasks of a project across enabled agents using real-time auto-balancing (no hard role lock-in) so subscription quotas are consumed evenly.",
    {
      projectRoot: z.string().optional(),
      subtasks: z
        .array(
          z.object({
            title: z.string().min(1),
            prompt: z.string().min(1),
            capability: z.string().optional(),
            targetAgent: z.string().optional(),
          }),
        )
        .min(1)
        .max(12),
      useWorktree: z.boolean().optional(),
      dryRun: z.boolean().default(true),
    },
    async ({ projectRoot, subtasks, useWorktree, dryRun }) => {
      const root = resolveRoot(projectRoot);
      const res = await dispatchBalancedBatch({ projectRoot: root, subtasks, useWorktree, dryRun });
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  server.tool(
    "mesh_sync_local",
    "Zero-token workspace state sync: captures current git branch, dirty files, diff stat, and local client activity timestamps into the shared blackboard without calling any LLM.",
    {
      projectRoot: z.string().optional(),
    },
    async ({ projectRoot }) => {
      const root = resolveRoot(projectRoot);
      const report = syncLocalProjectState(root);
      return {
        content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
      };
    },
  );

  server.tool(
    "mesh_rescue_session",
    "Zero-token Dead-Quota Rescue: discover or import an exhausted local Codex session JSONL into the shared blackboard so Antigravity/Claude can seamlessly resume where Codex stopped, and later hand completed work back to Codex.",
    {
      action: z.enum(["list", "import"]).default("import"),
      projectRoot: z.string().optional().describe("Optional project root filter."),
      sessionFile: z.string().optional().describe("Explicit Codex .jsonl path; defaults to the most recent matching session."),
      toAgent: z.string().default("antigravity").describe("Incoming agent taking over (e.g. antigravity, claude)."),
      writeHandoffPointer: z.boolean().default(false),
      dryRun: z.boolean().default(false),
    },
    async ({ action, projectRoot, sessionFile, toAgent, writeHandoffPointer, dryRun }) => {
      if (action === "list") {
        const list = discoverCodexSessions({ projectRoot, limit: 10 });
        return { content: [{ type: "text", text: JSON.stringify(list, null, 2) }] };
      }
      let targetFile = sessionFile;
      if (!targetFile) {
        const matches = discoverCodexSessions({ projectRoot, limit: 1 });
        if (matches.length === 0) {
          return { content: [{ type: "text", text: "No local Codex sessions found." }] };
        }
        targetFile = matches[0].filePath;
      }
      const extracted = extractCodexSession(targetFile, { includeThreadSiblings: true });
      const res = importSessionToBlackboard(extracted, {
        fromAgent: "codex",
        toAgent,
        writeHandoffPointer,
        dryRun,
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    },
  );

  server.tool(
    "mesh_read_handoff_turn",
    "T3-Code-style lazy recall: retrieve specific omitted historical turns (#T1..#Tn) from a saved Portable Handoff Packet archive on demand, keeping default handoffs tiny while never losing full conversation details.",
    {
      packetId: z.string().describe("Portable Handoff Packet ID (e.g. pkt_a1b2c3d4e5)."),
      turnIndices: z.array(z.number().int().positive()).optional().describe("Specific turn numbers to retrieve; omit to fetch the last 5 archived turns."),
      projectRoot: z.string().optional(),
    },
    async ({ packetId, turnIndices, projectRoot }) => {
      const root = resolveRoot(projectRoot);
      const res = readHandoffArchiveTurn(root, packetId, turnIndices ?? []);
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    },
  );

  return server;
}

export async function startStdioMcpServer(defaultProjectRoot?: string): Promise<void> {
  const server = createMeshMcpServer(defaultProjectRoot);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
