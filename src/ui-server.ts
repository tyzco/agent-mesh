import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getAdapter } from "./adapters/index.js";
import { buildCapsule } from "./capsule.js";
import {
  discardWorktree,
  getGitSnapshot,
  getWorktreeDiff,
  mergeWorktreeBranch,
} from "./git.js";
import { executeSeamlessHandoff } from "./handoff.js";
import { compilePortableHandoff, deliverPortableHandoff, extractNormalizedSessionTurns, openSessionInTarget, readHandoffArchiveTurn } from "./portable-handoff.js";
import { buildTieredMemorySnapshot, verifyHydrationReceipt } from "./memory-hydrator.js";
import { orchestrateThread } from "./orchestrate.js";
import { bindThread, loadThreads } from "./threads.js";
import { installMcpClients, runDoctor, type ClientTarget } from "./installer.js";
import { cancelLiveRun, listLiveRuns, liveRunBus, startLiveRun, type LiveRunEvent } from "./live-runs.js";
import { createMeshMcpServer } from "./mcp-server.js";
import { computeWindowPredictions } from "./quota-window.js";
import {
  dispatchBalancedBatch,
  dispatchTask,
  isInCooldown,
  type BatchSubtaskInput,
} from "./router.js";
import {
  discoverAllLocalSessions,
  discoverCodexSessions,
  extractCodexSession,
  importSessionToBlackboard,
  mirrorSessionToAntigravity,
} from "./session-bridge.js";
import {
  getQuotaForAgent,
  listKnownProjects,
  listMessages,
  loadBlackboard,
  loadGlobalConfig,
  postDelta,
  postMessage,
  setAgentCooldown,
  setAgentWindowLimit,
  updateAgentCapabilities,
  upsertTask,
} from "./store.js";
import { buildAutoHandoffRuleSnippet, syncLocalProjectState } from "./transcript-sync.js";
import type { MemoryKind, TaskStatus } from "./types.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const handoffCompileCache = new Map<string, { mtimeMs: number; payload: Record<string, unknown> }>();
const liveTurnsCache = new Map<string, { mtimeMs: number; norm: ReturnType<typeof extractNormalizedSessionTurns> }>();

function getSessionMtimeMs(filePath: string, fallbackIso: string): number {
  if (filePath && !filePath.startsWith("conversation://") && fs.existsSync(filePath)) {
    try {
      return fs.statSync(filePath).mtimeMs;
    } catch {
      return Date.parse(fallbackIso) || 0;
    }
  }
  return Date.parse(fallbackIso) || 0;
}

const AUTH_COOKIE_NAME = "agent_mesh_auth";
const MAX_BODY_BYTES = 1024 * 1024;

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface LoginRateBucket {
  fails: number[];
  lockedUntil?: number;
}
const loginRateMap = new Map<string, LoginRateBucket>();

function getClientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress || "unknown";
}

function checkLoginRateLimit(ip: string, now = Date.now()): { blocked: boolean; retryAfterSec?: number } {
  const bucket = loginRateMap.get(ip);
  if (!bucket) return { blocked: false };
  if (bucket.lockedUntil && bucket.lockedUntil > now) {
    return { blocked: true, retryAfterSec: Math.ceil((bucket.lockedUntil - now) / 1000) };
  }
  bucket.fails = bucket.fails.filter((ts) => now - ts <= 60_000);
  return { blocked: false };
}

function recordLoginFailure(ip: string, now = Date.now()): boolean {
  const bucket = loginRateMap.get(ip) ?? { fails: [] };
  bucket.fails = bucket.fails.filter((ts) => now - ts <= 60_000);
  bucket.fails.push(now);
  if (bucket.fails.length >= 5) {
    bucket.lockedUntil = now + 5 * 60_000;
    loginRateMap.set(ip, bucket);
    return true;
  }
  loginRateMap.set(ip, bucket);
  return false;
}

function clearLoginFailures(ip: string): void {
  loginRateMap.delete(ip);
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const acceptEnc = String(req.headers["accept-encoding"] ?? "");
  if (raw.length > 1024 && acceptEnc.includes("gzip")) {
    const gz = zlib.gzipSync(raw, { level: 6 });
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Encoding": "gzip",
      "Vary": "Accept-Encoding",
      "Cache-Control": "no-store",
      ...extraHeaders,
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(raw);
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const contentLengthHeader = Number(req.headers["content-length"] ?? "0");
  if (Number.isFinite(contentLengthHeader) && contentLengthHeader > MAX_BODY_BYTES) {
    // Drain gracefully so client receives clean HTTP 413 instead of TCP ECONNRESET
    for await (const _chunk of req) {
      // discard
    }
    throw new HttpError(413, "Request body exceeds 1MB limit.");
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let exceeded = false;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      exceeded = true;
      continue;
    }
    if (!exceeded) chunks.push(buf);
  }
  if (exceeded) {
    throw new HttpError(413, "Request body exceeds 1MB limit.");
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON request body.");
  }
}

function resolveUiDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "../ui");
  if (fs.existsSync(candidate)) return candidate;
  return path.resolve(process.cwd(), "ui");
}

function resolveCliEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const distCli = path.resolve(here, "cli.js");
  if (fs.existsSync(distCli)) return distCli;
  return path.resolve(process.cwd(), "dist/cli.js");
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isRequestAuthenticated(req: IncomingMessage, expectedToken?: string): boolean {
  if (!expectedToken) return true;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const candidate = authHeader.slice("Bearer ".length).trim();
    if (safeTokenEquals(candidate, expectedToken)) return true;
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieVal = cookies[AUTH_COOKIE_NAME];
  if (cookieVal && safeTokenEquals(cookieVal, expectedToken)) return true;
  return false;
}

export interface UiServerOptions {
  port?: number;
  host?: string;
  defaultProjectRoot?: string;
  token?: string;
  safeDemo?: boolean;
}

export interface RunningUiServer {
  server: http.Server;
  url: string;
  port: number;
  authToken?: string;
  safeDemo: boolean;
  close: () => Promise<void>;
}

export function startUiServer(options: UiServerOptions = {}): Promise<RunningUiServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 4310;
  const defaultProject = path.resolve(options.defaultProjectRoot ?? process.cwd());
  const uiDir = resolveUiDir();
  const safeDemo = options.safeDemo ?? process.env.AGENT_MESH_SAFE_DEMO === "1";

  // Fail-safe security: non-loopback bindings ALWAYS enforce a token.
  let authToken = options.token || process.env.AGENT_MESH_TOKEN || undefined;
  if (!isLoopbackHost(host) && !authToken) {
    authToken = crypto.randomBytes(24).toString("hex");
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? "/", `http://${host}:${requestedPort}`);
      const pathname = urlObj.pathname;
      const method = req.method ?? "GET";

      // Auth status & login endpoints (always reachable)
      if (pathname === "/api/auth/status" && method === "GET") {
        return sendJson(req, res, 200, {
          authRequired: Boolean(authToken),
          authenticated: isRequestAuthenticated(req, authToken),
          safeDemo,
        });
      }

      if (pathname === "/api/auth/login" && method === "POST") {
        if (!authToken) {
          return sendJson(req, res, 200, { ok: true, authRequired: false });
        }
        const ip = getClientIp(req);
        const limit = checkLoginRateLimit(ip);
        if (limit.blocked) {
          return sendJson(
            req,
            res,
            429,
            { error: `Too many failed attempts. Retry in ${limit.retryAfterSec}s.` },
            { "Retry-After": String(limit.retryAfterSec ?? 300) },
          );
        }
        const body = await readJsonBody<{ token?: string }>(req);
        if (!body.token || !safeTokenEquals(body.token.trim(), authToken)) {
          const lockedNow = recordLoginFailure(ip);
          if (lockedNow) {
            return sendJson(
              req,
              res,
              429,
              { error: "Too many failed login attempts. Temporarily locked for 5 minutes." },
              { "Retry-After": "300" },
            );
          }
          return sendJson(req, res, 401, { error: "Invalid access token." });
        }
        clearLoginFailures(ip);
        return sendJson(
          req,
          res,
          200,
          { ok: true },
          {
            "Set-Cookie": `${AUTH_COOKIE_NAME}=${encodeURIComponent(authToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`,
          },
        );
      }

      if (pathname === "/api/auth/logout" && method === "POST") {
        return sendJson(
          req,
          res,
          200,
          { ok: true },
          {
            "Set-Cookie": `${AUTH_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
          },
        );
      }

      // Remote Streamable HTTP MCP endpoint (/mcp) — protected by the same Bearer token when enabled
      if (pathname === "/mcp") {
        if (!isRequestAuthenticated(req, authToken)) {
          return sendJson(req, res, 401, { error: "Bearer token required for remote /mcp endpoint." });
        }
        const projectOverride = urlObj.searchParams.get("project") || defaultProject;
        const mcpServer = createMeshMcpServer(path.resolve(projectOverride), safeDemo);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          transport.close().catch(() => {});
          mcpServer.close().catch(() => {});
        });
        await mcpServer.connect(transport);
        const parsedBody = method === "POST" ? await readJsonBody<unknown>(req) : undefined;
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      // Enforce token auth on all other /api/* routes
      if (pathname.startsWith("/api/") && !isRequestAuthenticated(req, authToken)) {
        return sendJson(req, res, 401, { error: "Authentication required.", authRequired: true });
      }

      // Live SSE stream for real-time concurrent agent logs
      if (pathname === "/api/runs/stream" && method === "GET") {
        const projectParam = urlObj.searchParams.get("project");
        const targetProject = projectParam ? path.resolve(projectParam) : undefined;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });

        const sendEvent = (event: string, data: unknown) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        sendEvent("snapshot", { runs: listLiveRuns(targetProject) });

        const onEvent = (ev: LiveRunEvent) => {
          if (targetProject && ev.run.projectRoot !== targetProject) return;
          sendEvent(ev.type, ev);
        };
        liveRunBus.on("event", onEvent);
        const heartbeat = setInterval(() => res.write(": keepalive\n\n"), 20_000);

        req.on("close", () => {
          clearInterval(heartbeat);
          liveRunBus.off("event", onEvent);
        });
        return;
      }

      if (pathname === "/api/runs" && method === "GET") {
        const projectParam = urlObj.searchParams.get("project");
        return sendJson(req, res, 200, { runs: listLiveRuns(projectParam || undefined) });
      }

      if (pathname === "/api/runs/start" && method === "POST") {
        const body = await readJsonBody<{
          projectRoot?: string;
          taskTitle: string;
          prompt: string;
          targetAgent?: string;
          capability?: string;
          useWorktree?: boolean;
          simulate?: boolean;
        }>(req);

        if (!body.taskTitle?.trim() || !body.prompt?.trim()) {
          return sendJson(req, res, 400, { error: "taskTitle and prompt are required." });
        }
        const simulate = Boolean(body.simulate);
        if (safeDemo && !simulate) {
          return sendJson(req, res, 403, {
            error: "Safe Demo Mode only permits Simulated Live Stream runs. Use Simulate Live Stream or disable --safe-demo.",
          });
        }
        const run = startLiveRun({
          projectRoot: path.resolve(body.projectRoot || defaultProject),
          taskTitle: body.taskTitle,
          prompt: body.prompt,
          targetAgent: body.targetAgent || undefined,
          capability: body.capability || undefined,
          useWorktree: Boolean(body.useWorktree),
          simulate,
        });
        return sendJson(req, res, 202, { run });
      }

      if (pathname === "/api/runs/cancel" && method === "POST") {
        const body = await readJsonBody<{ runId: string }>(req);
        if (!body.runId) return sendJson(req, res, 400, { error: "runId is required." });
        const run = cancelLiveRun(body.runId);
        if (!run) return sendJson(req, res, 404, { error: "Run not found." });
        return sendJson(req, res, 200, { run });
      }

      if (pathname === "/api/projects" && method === "GET") {
        loadBlackboard(defaultProject);
        const projects = listKnownProjects();
        return sendJson(req, res, 200, { defaultProject, projects });
      }

      if (pathname === "/api/state" && method === "GET") {
        const projectRoot = path.resolve(urlObj.searchParams.get("project") || defaultProject);
        const focus = urlObj.searchParams.get("focus") || undefined;
        const maxTokensParam = Number(urlObj.searchParams.get("maxTokens") || "700");
        const maxTokens = Number.isFinite(maxTokensParam)
          ? Math.max(200, Math.min(2000, maxTokensParam))
          : 700;

        const blackboard = loadBlackboard(projectRoot);
        const git = getGitSnapshot(projectRoot);
        const capsule = buildCapsule(blackboard, git, { focus, maxTokens });
        const config = loadGlobalConfig();
        const doctor = runDoctor();
        const predictions = computeWindowPredictions(config);
        const predMap = new Map(predictions.map((p) => [p.agentId, p]));

        const agents = config.agents.map((agent) => {
          const quota = getQuotaForAgent(config, agent.id);
          const adapter = getAdapter(agent.id);
          const binary = adapter?.resolveBinary(agent.command) ?? null;
          return {
            ...agent,
            binaryDetected: binary,
            dispatchesToday: quota.dispatchesToday,
            failuresToday: quota.failuresToday,
            windowPrediction: predMap.get(agent.id),
            lastUsedAt: quota.lastUsedAt,
            coolingDown: isInCooldown(quota.cooldownUntil),
            cooldownUntil: quota.cooldownUntil,
            lastError: quota.lastError,
          };
        });

        const includeDetails = urlObj.searchParams.get("includeDetails") === "1";
        const memoryLimit = Math.max(10, Math.min(200, Number(urlObj.searchParams.get("memoryLimit") || "60")));
        const projectedMemories = blackboard.memories
          .slice()
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, memoryLimit)
          .map((m) =>
            includeDetails
              ? m
              : {
                  ...m,
                  hasDetail: Boolean(m.detail),
                  detail: undefined,
                },
          );

        return sendJson(req, res, 200, {
          projectRoot,
          safeDemo,
          authRequired: Boolean(authToken),
          blackboard: {
            ...blackboard,
            totalMemories: blackboard.memories.length,
            memories: projectedMemories,
          },
          git,
          capsule,
          maxTokens,
          agents,
          predictions,
          autoHandoffRule: buildAutoHandoffRuleSnippet(),
          doctor,
          projects: listKnownProjects(),
        });
      }

      if (pathname === "/api/memory" && method === "GET") {
        const projectRoot = path.resolve(urlObj.searchParams.get("project") || defaultProject);
        const id = urlObj.searchParams.get("id");
        const state = loadBlackboard(projectRoot);
        if (id) {
          const entry = state.memories.find((m) => m.id === id);
          if (!entry) return sendJson(req, res, 404, { error: "Memory entry not found." });
          return sendJson(req, res, 200, { entry });
        }
        return sendJson(req, res, 200, {
          total: state.memories.length,
          memories: state.memories.slice(-50),
        });
      }

      if (pathname === "/api/memory" && method === "POST") {
        const body = await readJsonBody<{
          projectRoot?: string;
          kind: MemoryKind;
          title: string;
          summary: string;
          detail?: string;
          author?: string;
          tags?: string[];
          files?: string[];
        }>(req);

        if (!body.title?.trim() || !body.summary?.trim()) {
          return sendJson(req, res, 400, { error: "Title and summary are required." });
        }

        const entry = postDelta(path.resolve(body.projectRoot || defaultProject), {
          kind: body.kind ?? "note",
          title: body.title,
          summary: body.summary,
          detail: body.detail,
          author: body.author || "human",
          tags: body.tags ?? [],
          files: body.files ?? [],
        });
        return sendJson(req, res, 201, { entry });
      }

      if (pathname === "/api/tasks" && method === "POST") {
        const body = await readJsonBody<{
          projectRoot?: string;
          id?: string;
          title: string;
          status: TaskStatus;
          owner?: string;
          requestedCapability?: string;
          summary: string;
          files?: string[];
        }>(req);

        if (!body.title?.trim() || !body.summary?.trim()) {
          return sendJson(req, res, 400, { error: "Task title and summary are required." });
        }

        const task = upsertTask(path.resolve(body.projectRoot || defaultProject), {
          id: body.id,
          title: body.title,
          status: body.status ?? "pending",
          owner: body.owner || undefined,
          requestedCapability: body.requestedCapability || undefined,
          summary: body.summary,
          files: body.files ?? [],
        });
        return sendJson(req, res, 201, { task });
      }

      if (pathname === "/api/dispatch" && method === "POST") {
        const body = await readJsonBody<{
          projectRoot?: string;
          taskTitle: string;
          prompt: string;
          targetAgent?: string;
          capability?: string;
          useWorktree?: boolean;
          maxCapsuleTokens?: number;
          dryRun?: boolean;
        }>(req);

        if (!body.taskTitle?.trim() || !body.prompt?.trim()) {
          return sendJson(req, res, 400, { error: "taskTitle and prompt are required." });
        }

        const dryRun = body.dryRun ?? true;
        if (safeDemo && !dryRun) {
          return sendJson(req, res, 403, {
            error: "Safe Demo Mode blocks live CLI execution. Use Preview Route (Dry Run) or run locally without --safe-demo.",
          });
        }

        const result = await dispatchTask({
          projectRoot: path.resolve(body.projectRoot || defaultProject),
          taskTitle: body.taskTitle,
          prompt: body.prompt,
          targetAgent: body.targetAgent || undefined,
          capability: body.capability || undefined,
          useWorktree: Boolean(body.useWorktree),
          maxCapsuleTokens: body.maxCapsuleTokens,
          dryRun,
        });
        return sendJson(req, res, 200, { result });
      }

      if (pathname === "/api/dispatch/batch" && method === "POST") {
        const body = await readJsonBody<{
          projectRoot?: string;
          subtasks: BatchSubtaskInput[];
          useWorktree?: boolean;
          dryRun?: boolean;
          maxCapsuleTokens?: number;
        }>(req);

        if (!Array.isArray(body.subtasks) || body.subtasks.length === 0) {
          return sendJson(req, res, 400, { error: "Provide at least 1 subtask for balanced batch dispatch." });
        }

        const dryRun = body.dryRun ?? true;
        if (safeDemo && !dryRun) {
          return sendJson(req, res, 403, {
            error: "Safe Demo Mode only permits Dry-Run batch balancing. Remove --safe-demo to execute CLIs live.",
          });
        }

        const batch = await dispatchBalancedBatch({
          projectRoot: path.resolve(body.projectRoot || defaultProject),
          subtasks: body.subtasks.slice(0, 12),
          useWorktree: Boolean(body.useWorktree),
          dryRun,
          maxCapsuleTokens: body.maxCapsuleTokens,
        });
        return sendJson(req, res, 200, { batch });
      }

      if (pathname === "/api/handoff" && method === "POST") {
        const body = await readJsonBody<{
          projectRoot?: string;
          fromAgent: string;
          toAgent?: string;
          reason?: string;
          currentTaskTitle?: string;
          progressSummary: string;
          nextStep: string;
          cooldownMinutes?: number;
        }>(req);

        if (!body.fromAgent?.trim() || !body.progressSummary?.trim() || !body.nextStep?.trim()) {
          return sendJson(req, res, 400, {
            error: "fromAgent, progressSummary, and nextStep are required for seamless handoff.",
          });
        }

        const handoff = executeSeamlessHandoff({
          projectRoot: path.resolve(body.projectRoot || defaultProject),
          fromAgent: body.fromAgent,
          toAgent: body.toAgent || undefined,
          reason: body.reason,
          currentTaskTitle: body.currentTaskTitle,
          progressSummary: body.progressSummary,
          nextStep: body.nextStep,
          cooldownMinutes: body.cooldownMinutes ?? 30,
        });
        return sendJson(req, res, 200, { handoff });
      }

      if (pathname === "/api/dialogue" && method === "GET") {
        const projectRoot = path.resolve(urlObj.searchParams.get("project") || defaultProject);
        const recipient = urlObj.searchParams.get("recipient") || undefined;
        const taskId = urlObj.searchParams.get("taskId") || undefined;
        const messages = listMessages(projectRoot, { recipient, taskId, limit: 60 });
        return sendJson(req, res, 200, { messages });
      }

      if (pathname === "/api/dialogue" && method === "POST") {
        const body = await readJsonBody<{
          projectRoot?: string;
          from?: string;
          to?: string[];
          content: string;
          taskId?: string;
          memoryRefs?: string[];
        }>(req);

        if (!body.content?.trim()) {
          return sendJson(req, res, 400, { error: "Message content is required." });
        }

        const extractedMentions = Array.from(body.content.matchAll(/@([a-zA-Z0-9_-]+)/g)).map(
          (m) => m[1].toLowerCase(),
        );
        const extractedMems = Array.from(body.content.matchAll(/\b(mem_[a-f0-9]+)\b/g)).map((m) => m[1]);

        const msg = postMessage(path.resolve(body.projectRoot || defaultProject), {
          from: body.from || "human",
          to: body.to && body.to.length > 0 ? body.to : extractedMentions,
          content: body.content,
          taskId: body.taskId,
          memoryRefs: body.memoryRefs && body.memoryRefs.length > 0 ? body.memoryRefs : extractedMems,
        });
        return sendJson(req, res, 201, { message: msg });
      }

      if (pathname === "/api/worktree/diff" && method === "GET") {
        const projectRoot = path.resolve(urlObj.searchParams.get("project") || defaultProject);
        const taskId = urlObj.searchParams.get("taskId");
        const state = loadBlackboard(projectRoot);
        const task = state.tasks.find((t) => t.id === taskId);
        if (!task?.worktreePath) {
          return sendJson(req, res, 404, { error: "Task does not have an active worktree." });
        }
        const diff = getWorktreeDiff(task.worktreePath);
        return sendJson(req, res, 200, { task, diff });
      }

      if (pathname === "/api/worktree/merge" && method === "POST") {
        if (safeDemo) {
          return sendJson(req, res, 403, { error: "Safe Demo Mode blocks git branch merges." });
        }
        const body = await readJsonBody<{ projectRoot?: string; taskId: string }>(req);
        const projectRoot = path.resolve(body.projectRoot || defaultProject);
        const state = loadBlackboard(projectRoot);
        const task = state.tasks.find((t) => t.id === body.taskId);
        if (!task?.worktreePath) {
          return sendJson(req, res, 404, { error: "Task does not have an active worktree." });
        }
        const merged = mergeWorktreeBranch(
          projectRoot,
          task.worktreePath,
          task.worktreeBranch,
          `agent-mesh: merge ${task.title} (${task.id})`,
        );
        const updated = upsertTask(projectRoot, {
          id: task.id,
          title: task.title,
          status: "done",
          owner: task.owner,
          summary: `${task.summary} [merged ${merged.mergedBranch}]`,
          worktreePath: "",
          worktreeBranch: "",
        });
        postMessage(projectRoot, {
          from: "human",
          to: ["all"],
          taskId: task.id,
          content: `Approved & merged worktree branch ${merged.mergedBranch} into main.`,
        });
        return sendJson(req, res, 200, { merged, task: updated });
      }

      if (pathname === "/api/worktree/discard" && method === "POST") {
        const body = await readJsonBody<{ projectRoot?: string; taskId: string; reason?: string }>(req);
        const projectRoot = path.resolve(body.projectRoot || defaultProject);
        const state = loadBlackboard(projectRoot);
        const task = state.tasks.find((t) => t.id === body.taskId);
        if (!task) {
          return sendJson(req, res, 404, { error: "Task not found." });
        }
        if (task.worktreePath && !safeDemo) {
          discardWorktree(projectRoot, task.worktreePath, task.worktreeBranch);
        }
        const updated = upsertTask(projectRoot, {
          id: task.id,
          title: task.title,
          status: "pending",
          owner: undefined,
          summary: body.reason ? `[Rejected] ${body.reason}` : task.summary,
          worktreePath: "",
          worktreeBranch: "",
        });
        postMessage(projectRoot, {
          from: "human",
          to: ["all"],
          taskId: task.id,
          content: `Rejected Review Gate for "${task.title}"${body.reason ? `: ${body.reason}` : ""}. Returned to Backlog for auto-balanced reassignment.`,
        });
        return sendJson(req, res, 200, { task: updated });
      }

      if (pathname === "/api/agents/update" && method === "POST") {
        const body = await readJsonBody<{
          agentId: string;
          capabilities: string[];
          priority?: number;
          enabled?: boolean;
          displayName?: string;
          command?: string;
        }>(req);

        if (!body.agentId) {
          return sendJson(req, res, 400, { error: "agentId is required." });
        }
        const profile = updateAgentCapabilities(
          body.agentId,
          body.capabilities ?? [],
          body.priority,
          body.enabled,
          body.displayName,
          body.command,
        );
        return sendJson(req, res, 200, { profile });
      }

      if (pathname === "/api/agents/cooldown" && method === "POST") {
        const body = await readJsonBody<{
          agentId: string;
          minutes: number;
          reason?: string;
        }>(req);

        if (!body.agentId) {
          return sendJson(req, res, 400, { error: "agentId is required." });
        }
        const quota = setAgentCooldown(body.agentId, Number(body.minutes ?? 0), body.reason);
        return sendJson(req, res, 200, { quota });
      }

      if (pathname === "/api/agents/window-limit" && method === "POST") {
        const body = await readJsonBody<{ agentId: string; windowLimit: number }>(req);
        if (!body.agentId) {
          return sendJson(req, res, 400, { error: "agentId is required." });
        }
        const quota = setAgentWindowLimit(body.agentId, Number(body.windowLimit ?? 25));
        return sendJson(req, res, 200, { quota });
      }

      if (pathname === "/api/sync" && method === "POST") {
        const body = await readJsonBody<{ projectRoot?: string }>(req);
        const report = syncLocalProjectState(path.resolve(body.projectRoot || defaultProject));
        return sendJson(req, res, 200, { report });
      }

      if (pathname === "/api/sessions" && method === "GET") {
        const projectFilter = urlObj.searchParams.get("project") || undefined;
        const sessions = discoverCodexSessions({ projectRoot: projectFilter, limit: 12 });
        return sendJson(req, res, 200, { sessions });
      }

      if (pathname === "/api/sessions/all" && method === "GET") {
        const limit = Math.max(5, Math.min(50, Number(urlObj.searchParams.get("limit") || "20")));
        const bypassCache = urlObj.searchParams.get("fresh") === "1";
        const discovered = await discoverAllLocalSessions(limit, { bypassCache });
        const threads = loadThreads();
        const config = loadGlobalConfig();
        const preds = new Map(computeWindowPredictions(config).map((p) => [p.agentId, p]));
        const coolingSet = new Set(
          (["codex", "antigravity", "claude"] as const).filter((id) =>
            isInCooldown(getQuotaForAgent(config, id).cooldownUntil),
          ),
        );

        const recommendFor = (source: "codex" | "antigravity" | "claude", text: string) => {
          const candidates = (["antigravity", "claude", "codex"] as const).filter((p) => p !== source);
          const isUi = /前端|页面|界面|ui|视觉|设计|样式|图|星图|地球|css|html|react/i.test(text);
          const isBackend = /后端|接口|api|数据库|限流|算法|量化|服务|脚本|bug|测试/i.test(text);
          const scored = candidates.map((p) => {
            const pred = preds.get(p);
            const usage = pred?.usagePct ?? 0;
            const remaining = Math.max(0, 100 - usage);
            let score = remaining;
            let specialty = "综合均衡";
            if (coolingSet.has(p)) score -= 80;
            if (isUi && p === "antigravity") { score += 18; specialty = "擅长视觉与前端交互"; }
            else if (isBackend && p === "claude") { score += 18; specialty = "擅长后端架构与排错"; }
            else if (isBackend && p === "codex") { score += 14; specialty = "擅长代码重构与测试"; }
            return { target: p, score, remaining, specialty, cooling: coolingSet.has(p) };
          }).sort((a, b) => b.score - a.score);
          const best = scored[0];
          return {
            target: best.target,
            reason: `${best.specialty} · 5h 余量 ${best.remaining}%`,
          };
        };

        const boundTargetIds = new Set<string>();
        for (const t of threads) {
          for (const b of t.bindings) {
            if (b.sessionId && b.sessionId !== t.threadKey) boundTargetIds.add(b.sessionId);
          }
        }
        const sessions = discovered.sessions
          .filter((s) => !boundTargetIds.has(s.sessionId))
          .map((s) => {
            const th = threads.find((t) => t.threadKey === s.sessionId);
            const platforms = th ? Array.from(new Set([s.platform, ...th.bindings.map((b) => b.platform)])) : [s.platform];
            const recommendation = recommendFor(s.platform, `${s.threadTitle || ""} ${s.preview || ""}`);
            return { ...s, platforms, orchestrated: Boolean(th?.orchestrated), recommendation };
          });
        return sendJson(req, res, 200, { ...discovered, sessions });
      }

      if (pathname === "/api/mirror" && method === "POST") {
        const body = await readJsonBody<{
          sessionFile?: string;
          projectRoot?: string;
          titleOverride?: string;
          model?: string;
          dryRun?: boolean;
        }>(req);

        let targetFile = body.sessionFile;
        if (!targetFile) {
          const list = discoverCodexSessions({ projectRoot: body.projectRoot, limit: 1 });
          if (list.length === 0) {
            return sendJson(req, res, 404, { error: "No local Codex sessions found to mirror." });
          }
          targetFile = list[0].filePath;
        }

        const extracted = extractCodexSession(targetFile, { includeThreadSiblings: true });
        const rescue = importSessionToBlackboard(extracted, {
          fromAgent: "codex",
          toAgent: "antigravity",
          writeHandoffPointer: !Boolean(body.dryRun) && !safeDemo,
          dryRun: Boolean(body.dryRun),
        });

        if (body.dryRun || safeDemo) {
          return sendJson(req, res, 200, {
            mode: body.dryRun ? "preview" : "safe_demo",
            mirrored: null,
            rescue,
          });
        }

        if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
          const mirrored = await mirrorSessionToAntigravity(rescue, {
            titleOverride: body.titleOverride,
            model: body.model || "pro",
            pin: true,
          });
          return sendJson(req, res, 200, { mode: "mirrored", mirrored, rescue });
        }

        return sendJson(req, res, 200, { mode: "rescued_only", mirrored: null, rescue });
      }

      if (pathname === "/api/rescue" && method === "POST") {
        const body = await readJsonBody<{
          sessionFile?: string;
          projectRoot?: string;
          toAgent?: string;
          writeHandoffPointer?: boolean;
          dryRun?: boolean;
        }>(req);

        let targetFile = body.sessionFile;
        if (!targetFile) {
          const list = discoverCodexSessions({ projectRoot: body.projectRoot, limit: 1 });
          if (list.length === 0) {
            return sendJson(req, res, 404, { error: "No local Codex sessions found." });
          }
          targetFile = list[0].filePath;
        }
        const extracted = extractCodexSession(targetFile, { includeThreadSiblings: true });
        const result = importSessionToBlackboard(extracted, {
          fromAgent: "codex",
          toAgent: body.toAgent || "antigravity",
          writeHandoffPointer: Boolean(body.writeHandoffPointer) && !safeDemo,
          dryRun: Boolean(body.dryRun),
        });
        return sendJson(req, res, 200, { result });
      }

      if (pathname === "/api/install" && method === "POST") {
        const body = await readJsonBody<{
          clients?: ClientTarget[];
          dryRun?: boolean;
        }>(req);

        const dryRun = Boolean(body.dryRun);
        if (safeDemo && !dryRun) {
          return sendJson(req, res, 403, {
            error: "Safe Demo Mode only permits MCP config previews (dryRun).",
          });
        }

        const valid: ClientTarget[] = ["claude", "codex", "antigravity"];
        const clients = (body.clients ?? valid).filter((c): c is ClientTarget => valid.includes(c));
        const results = installMcpClients({
          clients,
          cliEntryPath: resolveCliEntry(),
          dryRun,
        });
        return sendJson(req, res, 200, { results });
      }

      if (pathname === "/api/entities" && method === "GET") {
        const projectRoot = path.resolve(urlObj.searchParams.get("project") || defaultProject);
        const handoffPath = path.join(projectRoot, ".agent-mesh", "HANDOFF_LATEST.md");
        const agentsMdPath = path.join(projectRoot, "AGENTS.md");
        const claudeMdPath = path.join(projectRoot, "CLAUDE.md");
        const blackboard = loadBlackboard(projectRoot);
        const git = getGitSnapshot(projectRoot);
        const capsule = buildCapsule(blackboard, git, { maxTokens: 700 });

        let handoffContent = "";
        let handoffUpdatedAt: string | null = null;
        let handoffExists = false;
        if (fs.existsSync(handoffPath)) {
          try {
            handoffExists = true;
            handoffContent = fs.readFileSync(handoffPath, "utf8");
            handoffUpdatedAt = fs.statSync(handoffPath).mtime.toISOString();
          } catch {
            handoffContent = "";
          }
        }
        if (!handoffContent) {
          handoffContent = capsule.text;
        }

        const hasAutoRule = (filePath: string): boolean => {
          if (!fs.existsSync(filePath)) return false;
          try {
            const raw = fs.readFileSync(filePath, "utf8");
            return raw.includes("HANDOFF_LATEST.md") || raw.includes("mesh_get_capsule");
          } catch {
            return false;
          }
        };

        return sendJson(req, res, 200, {
          projectRoot,
          handoffDoc: {
            path: handoffPath,
            exists: handoffExists,
            updatedAt: handoffUpdatedAt || blackboard.updatedAt,
            content: handoffContent,
            capsuleTokens: capsule.estimatedTokens,
            agentsMdWired: hasAutoRule(agentsMdPath),
            claudeMdWired: hasAutoRule(claudeMdPath),
          },
          git,
        });
      }

      if (pathname === "/api/entities/handoff" && method === "POST") {
        const body = await readJsonBody<{
          projectRoot?: string;
          action?: "save_note" | "wire_rules";
          note?: string;
          content?: string;
        }>(req);

        if (safeDemo) {
          return sendJson(req, res, 403, {
            error: "云端演示模式下不修改服务器本地文件，请在本机运行使用实盘写入。",
          });
        }

        const projectRoot = path.resolve(body.projectRoot || defaultProject);
        const action = body.action || "save_note";

        if (action === "wire_rules") {
          const snippet = `\n\n<!-- agent-mesh auto-handoff -->\n${buildAutoHandoffRuleSnippet()}\n`;
          const updated: string[] = [];
          for (const fname of ["AGENTS.md", "CLAUDE.md"]) {
            const target = path.join(projectRoot, fname);
            const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
            if (!existing.includes("HANDOFF_LATEST.md") && !existing.includes("mesh_get_capsule")) {
              fs.writeFileSync(target, existing.trimEnd() + snippet, "utf8");
              updated.push(fname);
            }
          }
          return sendJson(req, res, 200, { ok: true, updated });
        }

        const handoffDir = path.join(projectRoot, ".agent-mesh");
        const handoffPath = path.join(handoffDir, "HANDOFF_LATEST.md");
        fs.mkdirSync(handoffDir, { recursive: true });

        let finalContent = body.content?.trim();
        if (!finalContent) {
          const blackboard = loadBlackboard(projectRoot);
          const git = getGitSnapshot(projectRoot);
          const capsule = buildCapsule(blackboard, git, { maxTokens: 700 });
          const noteLine = body.note?.trim() ? `\n\n## 人工交接备忘\n${body.note.trim()}\n` : "";
          finalContent = `${capsule.text}${noteLine}`;
        }
        fs.writeFileSync(handoffPath, finalContent, "utf8");

        if (body.note?.trim()) {
          postDelta(projectRoot, {
            kind: "note",
            title: "交接单人工备注",
            summary: body.note.trim().slice(0, 280),
            author: "user",
            tags: ["handoff", "entity"],
            files: [".agent-mesh/HANDOFF_LATEST.md"],
          });
        }

        return sendJson(req, res, 200, {
          ok: true,
          path: handoffPath,
          updatedAt: new Date().toISOString(),
          content: finalContent,
        });
      }

      if (pathname === "/api/handoff/compile" && method === "POST") {
        const body = await readJsonBody<{
          sessionId?: string;
          targetPlatform?: "codex" | "antigravity" | "claude";
          tokenBudget?: number;
          mode?: "budgeted" | "llm_digest";
          projectRoot?: string;
        }>(req);

        const discovered = await discoverAllLocalSessions(18);
        const session =
          (body.sessionId && discovered.sessions.find((s) => s.sessionId === body.sessionId)) ||
          discovered.sessions[0];
        if (!session) {
          return sendJson(req, res, 404, { error: "未找到可提取的本地跨平台会话。" });
        }

        const targetPlatform =
          body.targetPlatform || (session.platform === "codex" ? "antigravity" : "codex");
        const budget = body.tokenBudget ?? 1200;
        const projOverride = body.projectRoot ? path.resolve(body.projectRoot) : undefined;
        const mtimeMs = getSessionMtimeMs(session.filePath, session.updatedAt);
        const cacheKey = `${session.sessionId}|${targetPlatform}|${budget}|${projOverride ?? ""}|${safeDemo}`;
        const cachedCompile = handoffCompileCache.get(cacheKey);
        if (cachedCompile && cachedCompile.mtimeMs === mtimeMs) {
          return sendJson(req, res, 200, cachedCompile.payload);
        }

        const packet = compilePortableHandoff({
          session,
          targetPlatform,
          tokenBudget: budget,
          mode: body.mode ?? "budgeted",
          projectRootOverride: projOverride,
          persistArchive: !safeDemo,
        });
        const tiered = buildTieredMemorySnapshot({
          session,
          targetPlatform,
          recentVerbatimTurns: 8,
          distantSummaryBudget: body.tokenBudget ?? 1000,
          projectRootOverride: projOverride,
          persistFiles: !safeDemo,
        });
        const receipt = verifyHydrationReceipt({
          snapshot: tiered,
          mode: "preview_only",
          nativeTarget: targetPlatform,
        });
        const payload = {
          packet,
          receipt,
          tiered: {
            l0Tokens: tiered.l0Tokens,
            l1VerbatimCount: tiered.l1VerbatimTurns.length,
            l1Tokens: tiered.l1Tokens,
            l2DistantCount: tiered.l2DistantTurnCount,
            l2Tokens: tiered.l2Tokens,
            totalTurns: tiered.totalTurns,
            compressionPct: tiered.compressionPct,
          },
        };
        if (handoffCompileCache.size >= 32) {
          const oldest = handoffCompileCache.keys().next().value;
          if (oldest) handoffCompileCache.delete(oldest);
        }
        handoffCompileCache.set(cacheKey, { mtimeMs, payload });
        return sendJson(req, res, 200, payload);
      }

      if (pathname === "/api/handoff/recall" && method === "POST") {
        const body = await readJsonBody<{
          packetId?: string;
          sessionId?: string;
          turnIndices?: number[];
          projectRoot?: string;
        }>(req);
        if (!body.packetId && !body.sessionId) {
          return sendJson(req, res, 400, { error: "packetId or sessionId is required." });
        }
        const root = path.resolve(body.projectRoot || defaultProject);
        let recalled = body.packetId
          ? readHandoffArchiveTurn(root, body.packetId, body.turnIndices ?? [])
          : { found: false, turns: [] as Array<{ index: number; role: string; text: string }> };

        // Fallback for safe-demo / preview_only when L3 archive was not persisted to disk:
        // read directly from the source session (with mtime cache) so spot-check works fast under load.
        if ((!recalled.found || recalled.turns.length === 0) && body.sessionId) {
          const discovered = await discoverAllLocalSessions(30);
          const session = discovered.sessions.find((s) => s.sessionId === body.sessionId);
          if (session) {
            const mtimeMs = getSessionMtimeMs(session.filePath, session.updatedAt);
            let cached = liveTurnsCache.get(session.sessionId);
            if (!cached || cached.mtimeMs !== mtimeMs) {
              if (liveTurnsCache.size >= 16) {
                const oldest = liveTurnsCache.keys().next().value;
                if (oldest) liveTurnsCache.delete(oldest);
              }
              cached = { mtimeMs, norm: extractNormalizedSessionTurns(session) };
              liveTurnsCache.set(session.sessionId, cached);
            }
            const norm = cached.norm;
            const wanted = new Set(body.turnIndices && body.turnIndices.length > 0 ? body.turnIndices : [1]);
            const matched = norm.turns.filter((t) => wanted.has(t.index));
            if (matched.length > 0) {
              recalled = {
                found: true,
                packetId: body.packetId || "live-preview",
                title: norm.title,
                totalTurns: norm.turns.length,
                turns: matched,
                source: "live_session_read",
              } as typeof recalled;
            }
          }
        }
        return sendJson(req, res, 200, { recalled });
      }

      if (pathname === "/api/handoff/deliver" && method === "POST") {
        const body = await readJsonBody<{
          sessionId?: string;
          targetPlatform?: "codex" | "antigravity" | "claude";
          tokenBudget?: number;
          mode?: "budgeted" | "llm_digest";
          projectRoot?: string;
          editedMarkdown?: string;
        }>(req);

        const discovered = await discoverAllLocalSessions(18);
        const session =
          (body.sessionId && discovered.sessions.find((s) => s.sessionId === body.sessionId)) ||
          discovered.sessions[0];
        if (!session) {
          return sendJson(req, res, 404, { error: "未找到可导入的源会话。" });
        }

        const targetPlatform =
          body.targetPlatform || (session.platform === "codex" ? "antigravity" : "codex");

        const packet = compilePortableHandoff({
          session,
          targetPlatform,
          tokenBudget: body.tokenBudget ?? 1200,
          mode: body.mode ?? "budgeted",
          projectRootOverride: body.projectRoot ? path.resolve(body.projectRoot) : undefined,
          persistArchive: !safeDemo,
        });
        if (body.editedMarkdown?.trim()) {
          packet.markdown = body.editedMarkdown.trim();
        }

        const delivery = await deliverPortableHandoff(packet, { safeDemo });
        return sendJson(req, res, 200, { packet, delivery });
      }

      if (pathname === "/api/sessions/open" && method === "POST") {
        const body = await readJsonBody<{
          sessionId?: string;
          target?: "codex" | "antigravity" | "claude";
          tokenBudget?: number;
          editedMarkdown?: string;
          dryRun?: boolean;
        }>(req);

        if (!body.sessionId || !body.target || !["codex", "antigravity", "claude"].includes(body.target)) {
          return sendJson(req, res, 400, { error: "sessionId 和 target (codex|antigravity|claude) 为必填项。" });
        }

        const discovered = await discoverAllLocalSessions(30);
        const session = discovered.sessions.find((s) => s.sessionId === body.sessionId);
        if (!session) {
          return sendJson(req, res, 404, { error: "未找到对应会话，请刷新会话列表重试。" });
        }

        const result = await openSessionInTarget({
          session,
          targetPlatform: body.target,
          tokenBudget: body.tokenBudget ?? 1200,
          editedMarkdown: body.editedMarkdown,
          safeDemo,
          dryRun: Boolean(body.dryRun),
        });
        if (!safeDemo && !body.dryRun && !result.samePlatform) {
          bindThread(
            {
              sessionId: session.sessionId,
              platform: session.platform,
              title: session.threadTitle || path.basename(session.projectRoot),
              projectRoot: session.projectRoot,
            },
            [
              {
                platform: body.target,
                sessionId: result.hydratedSessionId || result.antigravityConversationId,
                lastSyncedTurnCount: result.totalTurns,
                lastPacketId: result.packetId,
              },
            ],
          );
        }
        return sendJson(req, res, 200, { result });
      }

      if (pathname === "/api/orchestrate" && method === "POST") {
        const body = await readJsonBody<{
          sessionId?: string;
          query?: string;
          participants?: Array<"codex" | "antigravity" | "claude">;
          dryRun?: boolean;
        }>(req);
        const query = (body.query ?? "").trim();
        if (!body.sessionId || !query) {
          return sendJson(req, res, 400, { error: "sessionId 与 query 为必填项。" });
        }
        const discovered = await discoverAllLocalSessions(30);
        const session = discovered.sessions.find((s) => s.sessionId === body.sessionId);
        if (!session) return sendJson(req, res, 404, { error: "未找到对应会话，请刷新后重试。" });
        const result = await orchestrateThread({
          origin: {
            sessionId: session.sessionId,
            platform: session.platform,
            title: session.threadTitle || path.basename(session.projectRoot),
            projectRoot: session.projectRoot,
          },
          query,
          participants: body.participants,
          dryRun: Boolean(body.dryRun),
          safeDemo,
        });
        return sendJson(req, res, 200, { result });
      }

      if (pathname === "/api/lanes" && method === "GET") {
        const projectRoot = path.resolve(urlObj.searchParams.get("project") || defaultProject);
        const lanes = loadBlackboard(projectRoot)
          .tasks.filter((t) => t.title.startsWith("[协同]"))
          .map((t) => ({ id: t.id, title: t.title, status: t.status, owner: t.owner, branch: t.worktreeBranch }));
        return sendJson(req, res, 200, { lanes });
      }

      if (pathname === "/api/smart-route" && method === "POST") {
        const body = await readJsonBody<{ query?: string; sessionId?: string; projectRoot?: string }>(req);
        const query = (body.query ?? "").trim();
        const discovered = await discoverAllLocalSessions(25);
        const config = loadGlobalConfig();
        const preds = new Map(computeWindowPredictions(config).map((p) => [p.agentId, p]));
        const isHotOrCool = (id: string) =>
          isInCooldown(getQuotaForAgent(config, id).cooldownUntil) || (preds.get(id)?.usagePct ?? 0) >= 85;

        const qLower = query.toLowerCase();
        const matchedSession =
          (body.sessionId && discovered.sessions.find((s) => s.sessionId === body.sessionId)) ||
          discovered.sessions.find((s) => {
            const title = (s.threadTitle || "").toLowerCase();
            return title.length >= 2 && (qLower.includes(title) || title.includes(qLower.replace(/把|帮我|继续|打开|转到|交给|做/g, "").trim()));
          }) ||
          discovered.sessions[0];

        const hasBackend = /后端|接口|api|数据库|限流|服务端|逻辑|量化|脚本|爬虫|算法/i.test(query);
        const hasFrontend = /前端|页面|界面|ui|样式|视觉|设计|组件|星图|交互|动画/i.test(query);
        const hasVerify = /测试|压测|验收|联调|审查|review/i.test(query);
        const explicitMulti = /协同|分工|并行|一起|同时|三个|多端|拆分|架构/i.test(query);
        const domainCount = (hasBackend ? 1 : 0) + (hasFrontend ? 1 : 0) + (hasVerify ? 1 : 0);

        // Natural transition: multi-domain or explicit split -> propose orchestrated lanes (1 click to launch!)
        if (explicitMulti || domainCount >= 2) {
          const roles: Array<{ role: string; label: string; platform: "claude" | "codex" | "antigravity" }> = [];
          const used = new Set<string>();
          const assign = (pref: "claude" | "codex" | "antigravity") => {
            if (!used.has(pref) && !isHotOrCool(pref)) { used.add(pref); return pref; }
            const alt = (["antigravity", "claude", "codex"] as const).find((p) => !used.has(p) && !isHotOrCool(p)) || pref;
            used.add(alt);
            return alt;
          };
          if (hasBackend || explicitMulti) roles.push({ role: "backend", label: "后端 / 核心逻辑", platform: assign("claude") });
          if (hasFrontend || explicitMulti) roles.push({ role: "frontend", label: "前端 / 视觉交互", platform: assign("antigravity") });
          roles.push({ role: "verify", label: "代码审查 / 验收", platform: assign("codex") });

          const laneLines = roles.map((r) => `- **${r.platform}** · ${r.label}（5h 余量 ${Math.max(0, 100 - (preds.get(r.platform)?.usagePct ?? 0))}%）`);
          return sendJson(req, res, 200, {
            routeType: "multi_orchestrate",
            highlightPlatforms: roles.map((r) => r.platform),
            sessionId: matchedSession?.sessionId,
            lanes: roles,
            answer: `识别为**跨领域复杂任务**，为你自动规划了 **${roles.length} 条并行泳道**（开工前先写共享接口契约，各走独立 Git 分支互不覆盖）：\n\n${laneLines.join("\n")}\n\n点下方按钮即可一步拉起开工，无需手动拖入交集。`,
            choices: [
              {
                label: `⚡ 一键启动 ${roles.length} 端并行协同`,
                action: "exec_orchestrate",
                sessionId: matchedSession?.sessionId,
                query,
              },
              { label: "改为单平台处理", prompt: `只交给最空闲的单个平台来做：${query}` },
            ],
          });
        }

        // Single-domain smart routing: choose the #1 healthiest + best-fit platform
        const candidates = (["antigravity", "claude", "codex"] as const).map((p) => {
          const remaining = Math.max(0, 100 - (preds.get(p)?.usagePct ?? 0));
          let score = remaining;
          let reason = "综合余量宽裕";
          if (isHotOrCool(p)) score -= 80;
          if (hasFrontend && p === "antigravity") { score += 22; reason = "视觉与前端交互最佳"; }
          else if (hasBackend && p === "claude") { score += 22; reason = "后端与复杂逻辑最佳"; }
          else if (hasVerify && p === "codex") { score += 20; reason = "测试与代码审查最佳"; }
          if (matchedSession && matchedSession.platform === p && /换|切|接|转|额度/i.test(query)) score -= 40;
          return { platform: p, score, remaining, reason };
        }).sort((a, b) => b.score - a.score);

        const best = candidates[0];
        const title = matchedSession?.threadTitle || "当前项目";
        return sendJson(req, res, 200, {
          routeType: "single_handoff",
          highlightPlatforms: [best.platform],
          targetPlatform: best.platform,
          sessionId: matchedSession?.sessionId,
          answer: `智能路由推荐交给 **${best.platform}**（${best.reason} · 5h 余量 ${best.remaining}%）。\n\n将自动从「${title}」提炼高密度增量摘要（0 Token 去噪去重），点下方按钮直接打开开工：`,
          choices: [
            ...(matchedSession
              ? [
                  {
                    label: `⚡ 立即用 ${best.platform} 打开「${title.slice(0, 14)}」`,
                    action: "exec_open",
                    sessionId: matchedSession.sessionId,
                    target: best.platform,
                  },
                ]
              : []),
            {
              label: "升级为三端并行协同",
              action: "exec_orchestrate",
              sessionId: matchedSession?.sessionId,
              query: `协同拆分：${query}`,
            },
            { label: "收起看星图", action: "dismiss_chat" },
          ],
        });
      }

      if (pathname === "/api/ask" && method === "POST") {
        const body = await readJsonBody<{
          query?: string;
          projectRoot?: string;
          execute?: boolean;
        }>(req);

        const rawQuery = (body.query ?? "").trim();
        const projectRoot = path.resolve(body.projectRoot || defaultProject);
        const blackboard = loadBlackboard(projectRoot);
        const config = loadGlobalConfig();
        const predictions = computeWindowPredictions(config);
        const doctor = runDoctor();
        const discovered = await discoverAllLocalSessions(12);
        const allSessions = discovered.sessions;

        const sessionTitle = (s: (typeof allSessions)[number]): string =>
          s.threadTitle || path.basename(s.projectRoot) || s.sessionId.slice(0, 8);

        const cleanSnippet = (text: string, maxLen = 140): string => {
          const stripped = text
            .replace(/```[\s\S]*?```/g, " ")
            .replace(/`([^`]+)`/g, "$1")
            .replace(/\*\*([^*]+)\*\*/g, "$1")
            .replace(/^#+\s+/gm, "")
            .replace(/\s+/g, " ")
            .trim();
          return stripped.length > maxLen ? `${stripped.slice(0, maxLen)}…` : stripped;
        };

        if (!rawQuery) {
          const codexCount = allSessions.filter((s) => s.platform === "codex").length;
          const agyCount = allSessions.filter((s) => s.platform === "antigravity").length;
          return sendJson(req, res, 200, {
            answer: `当前项目已扫描到 **${allSessions.length}** 个跨平台会话（Codex ${codexCount} 个 · Antigravity ${agyCount} 个）和 **${blackboard.memories.length}** 条共享记忆。直接告诉我你想接手哪个会话、搜什么上下文，或点击下方快捷操作。`,
            wallMode: "all",
            wallTitle: `全部画布 · ${allSessions.length} 个会话与 ${blackboard.tasks.length} 项任务`,
            choices: [
              { label: "把 Codex 用尽会话接到 Antigravity", prompt: "帮我把刚才 Codex 的会话接到 Antigravity 接着聊" },
              { label: "打包当前成果还回 Codex", prompt: "打包当前成果还回 Codex" },
              { label: "看看哪个平台额度最宽裕", prompt: "看看现在哪个平台额度还够用" },
              { label: "看看当前协作任务", prompt: "帮我看看当前任务进度" },
            ],
          });
        }

        const qLower = rawQuery.toLowerCase();

        // 1. Return handoff back to Codex / Claude / Antigravity
        if (/还回|还给|打包.{0,6}(?:交接|成果|进度|还)|交接给|回传口令|\bhandoff\b/i.test(rawQuery)) {
          const toAgent = /claude/i.test(rawQuery)
            ? "claude"
            : /antigravity|agy/i.test(rawQuery)
              ? "antigravity"
              : /gemini/i.test(rawQuery)
                ? "gemini"
                : "codex";
          const fromAgent = toAgent === "codex" ? "antigravity" : "codex";

          if (safeDemo) {
            const capsule = buildCapsule(blackboard, getGitSnapshot(projectRoot), { maxTokens: 650 });
            return sendJson(req, res, 200, {
              answer: `已为 **${toAgent}** 预演交接摘要（安全演示模式下不改写服务器文件），当前上下文约 **${capsule.estimatedTokens} tokens**。本机运行即可一键写入 \`HANDOFF_LATEST.md\` 并生成回传口令。`,
              wallMode: "memories",
              wallTitle: `共享记忆 · ${blackboard.memories.length} 条可交接上下文`,
              copyText: `请通过 agent-mesh 读取项目 ${projectRoot} 的最新交接上下文并继续完成剩余工作。`,
              choices: [
                { label: "返回全部画布", prompt: "展示全部画布" },
                { label: "查看各平台额度", prompt: "看看现在哪个平台额度还够用" },
              ],
            });
          }

          const handoff = executeSeamlessHandoff({
            projectRoot,
            fromAgent,
            toAgent,
            reason: `通过居中问答打包成果交接给 ${toAgent}`,
            progressSummary: `已从 ${fromAgent} 整理最新进展与改动，无缝交接给 ${toAgent} 继续。`,
            nextStep: "核对最新改动并继续推进剩余事项",
            cooldownMinutes: 0,
            maxCapsuleTokens: 700,
          });
          return sendJson(req, res, 200, {
            answer: `已把当前进展打包沉淀进共享记忆（仅 **${handoff.capsuleTokens} tokens**），并更新了交接锚点。\n\n切回 **${handoff.toAgent}** 时，直接贴下面这句即可无缝接上：`,
            copyText: handoff.oneLineResumePrompt,
            wallMode: "memories",
            wallTitle: `已为 ${handoff.toAgent} 打包最新交接记忆`,
            refreshState: true,
            choices: [
              { label: "查看所有跨平台会话", prompt: "显示所有跨平台会话" },
              { label: "看看各平台额度", prompt: "看看现在哪个平台额度还够用" },
            ],
          });
        }

        // 2. Rescue / Mirror Codex session to Antigravity
        if (/接手|接力|镜像|(?:接到|换到|转到)\s*antigravity|继续.{0,6}codex|codex.{0,8}(?:额度|用完|用尽|停住)/i.test(rawQuery)) {
          const codexSessions = allSessions.filter((s) => s.platform === "codex");
          if (codexSessions.length === 0) {
            return sendJson(req, res, 200, {
              answer: "本机暂未扫描到 Codex 历史会话记录。你可以直接点开背景墙里的其他会话，或先在 Codex 里跑一段任务后再来接力。",
              wallMode: "sessions",
              wallTitle: `跨平台会话 · 共 ${allSessions.length} 个`,
              choices: [
                { label: "查看平台接入状态", prompt: "检查本机三个客户端的接入状态" },
                { label: "展示全部画布", prompt: "展示全部画布" },
              ],
            });
          }

          const tokens = rawQuery
            .replace(/把|刚才|那个|的|会话|接到|换到|转到|接手|接力|镜像|立即|直接|一键|马上|确认|继续|codex|antigravity|额度|用完|用尽|接着聊/gi, " ")
            .trim()
            .split(/\s+/)
            .filter((t) => t.length >= 2);
          const best =
            codexSessions.find((s) =>
              tokens.some((tok) =>
                `${sessionTitle(s)} ${s.projectRoot} ${s.preview ?? ""}`.toLowerCase().includes(tok.toLowerCase()),
              ),
            ) || codexSessions[0];

          const bestTitle = sessionTitle(best);
          const extracted = extractCodexSession(best.filePath, { includeThreadSiblings: true });
          const freezeNote = cleanSnippet(extracted.freezePoint || best.preview || "已定位到停机断点");

          if (body.execute || /立即|直接|一键|马上|确认执行/i.test(rawQuery)) {
            const rescue = importSessionToBlackboard(extracted, {
              fromAgent: "codex",
              toAgent: "antigravity",
              writeHandoffPointer: !safeDemo,
              dryRun: safeDemo,
            });
            if (!safeDemo && process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
              const mirrored = await mirrorSessionToAntigravity(rescue, { model: "pro", pin: true });
              return sendJson(req, res, 200, {
                answer: `已完成镜像接力！已在 Antigravity 侧栏置顶创建同名会话 **「${mirrored.title}」**。\n\n原始记录 **${Math.max(1, Math.round(rescue.rawBytesTotal / 1024))} KB** → 浓缩为 **${rescue.capsuleTokens} tokens**（节省 **${rescue.compressionPct}%**）。你现在直接切到 Antigravity 就能无缝接着聊。`,
                wallMode: "sessions",
                wallTitle: `已接力 · ${mirrored.title}`,
                matchedSessionIds: [best.sessionId],
                refreshState: true,
                choices: [
                  { label: "后续打包还回 Codex", prompt: "打包当前成果还回 Codex" },
                  { label: "返回全部画布", prompt: "展示全部画布" },
                ],
              });
            }
            return sendJson(req, res, 200, {
              answer: `已把 **「${bestTitle}」** 的断点上下文浓缩为 **${rescue.capsuleTokens} tokens**（压缩率 **${rescue.compressionPct}%**）并写入共享记忆。${safeDemo ? "（当前为云端演示模式，本机运行可直连 Antigravity 自动创建同名置顶会话）" : ""}`,
              copyText: rescue.resumePromptForTarget,
              wallMode: "sessions",
              wallTitle: `已提取断点 · ${bestTitle}`,
              matchedSessionIds: [best.sessionId],
              refreshState: true,
              choices: [
                { label: "查看全部会话", prompt: "显示所有跨平台会话" },
              ],
            });
          }

          return sendJson(req, res, 200, {
            answer: `定位到 Codex 会话 **「${bestTitle}」**（关联 ${extracted.sourceFiles.length} 个分片，约 ${Math.max(1, Math.round(extracted.rawBytesTotal / 1024))} KB）。\n\n停机断点：${freezeNote}\n\n背景墙已为你标出它，点下方按钮即可 0 Token 损耗镜像到 Antigravity 并保持完全相同的侧栏标题。`,
            wallMode: "sessions",
            wallTitle: `待接力会话 · ${bestTitle}`,
            matchedSessionIds: [best.sessionId],
            choices: [
              { label: "立即镜像到 Antigravity 接着聊", prompt: `立即把 ${bestTitle} 接到 Antigravity`, execute: true },
              { label: "列出全部 Codex 会话", prompt: "只看 Codex 的会话" },
              { label: "查看各平台额度", prompt: "看看现在哪个平台额度还够用" },
            ],
          });
        }

        // 3. Quota & Platform Health / MCP Install status
        if (/额度|余量|健康|体检|冷却|接入|安装|配置|哪个平台|还剩|\bmcp\b/i.test(rawQuery)) {
          const sorted = [...predictions].sort((a, b) => a.usagePct - b.usagePct);
          const best = sorted[0];
          const hot = predictions.filter((p) => p.status !== "ok");
          const regs = doctor.mcpRegistrations;
          const connectedCount = regs.filter((d) => d.configured).length;
          const bestRemaining = best ? Math.max(0, best.windowLimit - best.windowCount) : 0;
          const lines = [
            best
              ? `目前最宽裕的平台是 **${best.agentId}**（5 小时窗口已用 ${best.usagePct}%，剩余约 ${bestRemaining} 次派发）。`
              : "当前所有平台额度均处于健康区间。",
            hot.length
              ? `需要留意：${hot.map((h) => `${h.agentId}（${h.usagePct}%）`).join("、")} 接近窗口上限，建议切换接力。`
              : "没有平台处于冷却或逼近限额状态。",
            `本机客户端自动接入：**${connectedCount}/${regs.length}** 已就绪（背景墙已切换为各平台实时状态卡片）。`,
          ];
          return sendJson(req, res, 200, {
            answer: lines.join("\n\n"),
            wallMode: "platforms",
            wallTitle: `平台额度与接入 · ${connectedCount}/${regs.length} 客户端已就绪`,
            choices: [
              { label: "一键补全三端 MCP 接入", action: "install_mcp" },
              { label: "把 Codex 会话接到 Antigravity", prompt: "帮我把刚才 Codex 的会话接到 Antigravity 接着聊" },
              { label: "返回全部画布", prompt: "展示全部画布" },
            ],
          });
        }

        // 4. Direct task dispatch
        if (/^(?:派活|派发|新建任务|分配任务)[:：\s]|让.{1,10}(?:帮我|去跑|检查|写|修|测试)/i.test(rawQuery)) {
          const title = rawQuery.replace(/^(?:派活|派发|新建任务|分配任务)[:：\s]*/i, "").trim() || rawQuery;
          const decision = await dispatchTask({
            projectRoot,
            taskTitle: title.slice(0, 80),
            prompt: rawQuery,
            dryRun: true,
            maxCapsuleTokens: 700,
          });
          return sendJson(req, res, 200, {
            answer: `已创建协作任务 **「${title.slice(0, 80)}」**，系统根据当前各平台剩余额度自动分配给 **${decision.agentId}**（${decision.routedReason}）。\n\n背景墙已切换至任务视图，你可以点击卡片查看详情或直接启动后台流式执行。`,
            wallMode: "tasks",
            wallTitle: `协作任务 · 已分配给 ${decision.agentId}`,
            matchedTaskIds: [decision.taskId],
            refreshState: true,
            choices: [
              { label: "在背景查看全部任务", action: "dismiss_chat" },
              { label: "看看各平台额度", prompt: "看看现在哪个平台额度还够用" },
            ],
          });
        }

        // 5. Reset / Show all canvas
        if (/全部画布|显示全部|重置筛选|回到首页|清空筛选/i.test(rawQuery)) {
          return sendJson(req, res, 200, {
            answer: `已恢复全部背景画布，共展示 **${allSessions.length}** 个跨平台会话、**${blackboard.tasks.length}** 项协作任务与最新共享记忆。点击背景任意空白处即可收起问答直接浏览。`,
            wallMode: "all",
            wallTitle: `全部画布 · ${allSessions.length} 个会话`,
            choices: [
              { label: "收起问答看背景墙", action: "dismiss_chat" },
              { label: "把 Codex 会话接到 Antigravity", prompt: "帮我把刚才 Codex 的会话接到 Antigravity 接着聊" },
            ],
          });
        }

        // 6. Task list view
        if (/任务|进度|看板|在跑什么/i.test(rawQuery)) {
          const activeTasks = blackboard.tasks.filter((t) => t.status !== "done");
          return sendJson(req, res, 200, {
            answer:
              blackboard.tasks.length === 0
                ? "当前项目还没有协作任务。你可以直接对我说「派活：帮我检查登录接口限流」，系统会自动挑最空闲的平台接手。"
                : `当前共有 **${blackboard.tasks.length}** 项任务（进行中/待办 **${activeTasks.length}** 项），已全部展开在背景墙上供你点选。`,
            wallMode: "tasks",
            wallTitle: `协作任务 · 共 ${blackboard.tasks.length} 项`,
            choices: [
              { label: "收起问答查看任务墙", action: "dismiss_chat" },
              { label: "派一个新任务", prompt: "派活：整理当前项目改动并核对测试覆盖" },
            ],
          });
        }

        // 7. Platform-filtered session listing
        if (/(?:只看|列出|显示|所有|全部).{0,6}(?:会话|对话|记录)|^(?:codex|antigravity|claude)\s*会话$/i.test(rawQuery)) {
          const providerFilter = /codex/i.test(rawQuery)
            ? "codex"
            : /antigravity|agy/i.test(rawQuery)
              ? "antigravity"
              : /claude/i.test(rawQuery)
                ? "claude"
                : null;
          const filtered = providerFilter ? allSessions.filter((s) => s.platform === providerFilter) : allSessions;
          return sendJson(req, res, 200, {
            answer: `背景墙已为你筛选出 **${filtered.length}** 个${providerFilter ? ` **${providerFilter}** ` : "跨平台"}会话。点击背景空白处即可浏览并点开任意卡片。`,
            wallMode: "sessions",
            wallTitle: `${providerFilter ? providerFilter + " " : "跨平台"}会话 · ${filtered.length} 个`,
            matchedSessionIds: filtered.map((s) => s.sessionId),
            choices: [
              { label: "收起问答浏览背景墙", action: "dismiss_chat" },
              { label: "把最新 Codex 接到 Antigravity", prompt: "帮我把刚才 Codex 的会话接到 Antigravity 接着聊" },
            ],
          });
        }

        // 8. General keyword search across sessions, memories, and tasks -> project results onto background wall
        const keywords = qLower
          .replace(/帮我|请|一下|查一下|搜一下|搜索|查找|找一下|关于|的|记录|记忆|会话|任务/g, " ")
          .trim()
          .split(/\s+/)
          .filter((w) => w.length >= 1);
        const matchScore = (haystack: string): number => {
          const lower = haystack.toLowerCase();
          if (lower.includes(qLower)) return 10;
          return keywords.reduce((sum, kw) => sum + (lower.includes(kw) ? 3 : 0), 0);
        };

        const matchedSessions = allSessions
          .map((s) => ({
            item: s,
            score: matchScore(`${sessionTitle(s)} ${s.platform} ${s.projectRoot} ${s.preview ?? ""}`),
          }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .map((x) => x.item);

        const matchedMemories = blackboard.memories
          .map((m) => ({
            item: m,
            score: matchScore(`${m.title} ${m.summary} ${m.tags.join(" ")} ${m.files.join(" ")}`),
          }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .map((x) => x.item);

        const matchedTasks = blackboard.tasks
          .map((t) => ({
            item: t,
            score: matchScore(`${t.title} ${t.summary ?? ""} ${t.owner ?? ""}`),
          }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .map((x) => x.item);

        const totalHits = matchedSessions.length + matchedMemories.length + matchedTasks.length;
        if (totalHits > 0) {
          const topSummary = matchedSessions[0]
            ? `最相关会话：**「${sessionTitle(matchedSessions[0])}」**（${matchedSessions[0].platform}）`
            : matchedMemories[0]
              ? `最相关记忆：**「${matchedMemories[0].title}」** — ${cleanSnippet(matchedMemories[0].summary, 90)}`
              : `最相关任务：**「${matchedTasks[0].title}」**`;

          const wallMode =
            matchedSessions.length >= matchedMemories.length && matchedSessions.length >= matchedTasks.length
              ? "sessions"
              : matchedMemories.length >= matchedTasks.length
                ? "memories"
                : "tasks";

          return sendJson(req, res, 200, {
            answer: `围绕「${rawQuery}」在背景墙铺出了 **${totalHits}** 条结果（会话 ${matchedSessions.length} · 记忆 ${matchedMemories.length} · 任务 ${matchedTasks.length}）。\n\n${topSummary}\n\n点背景空白处就能直接浏览和点开这些卡片。`,
            wallMode,
            wallTitle: `搜索「${rawQuery}」· 命中 ${totalHits} 条`,
            matchedSessionIds: matchedSessions.map((s) => s.sessionId),
            matchedMemoryIds: matchedMemories.map((m) => m.id),
            matchedTaskIds: matchedTasks.map((t) => t.id),
            choices: [
              { label: "收起问答看背景结果", action: "dismiss_chat" },
              { label: "显示全部画布", prompt: "展示全部画布" },
            ],
          });
        }

        return sendJson(req, res, 200, {
          answer: `在当前项目的会话、记忆和任务里暂未直接命中「${rawQuery}」。\n\n你可以换个关键词再搜，或者直接让我把它建成一个跨平台协作任务交由空闲平台处理。`,
          wallMode: "all",
          wallTitle: `未命中「${rawQuery}」· 保留全部画布`,
          choices: [
            { label: `派活：${rawQuery.slice(0, 22)}`, prompt: `派活：${rawQuery}` },
            { label: "把 Codex 会话接到 Antigravity", prompt: "帮我把刚才 Codex 的会话接到 Antigravity 接着聊" },
            { label: "看看各平台额度", prompt: "看看现在哪个平台额度还够用" },
          ],
        });
      }

      // Static frontend assets
      const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const safePath = path.resolve(uiDir, relPath);
      if (!safePath.startsWith(uiDir) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }

      const ext = path.extname(safePath);
      const rawFile = fs.readFileSync(safePath);
      const acceptEnc = String(req.headers["accept-encoding"] ?? "");
      if (rawFile.length > 1024 && acceptEnc.includes("gzip")) {
        const gz = zlib.gzipSync(rawFile, { level: 6 });
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
          "Content-Encoding": "gzip",
          "Vary": "Accept-Encoding",
          "Cache-Control": "no-cache",
        });
        res.end(gz);
      } else {
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
          "Cache-Control": "no-cache",
        });
        res.end(rawFile);
      }
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(req, res, status, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : requestedPort;
      resolve({
        server,
        port,
        url: `http://${host}:${port}`,
        authToken,
        safeDemo,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}
