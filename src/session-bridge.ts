import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCapsule, estimateTokens } from "./capsule.js";
import { getGitSnapshot } from "./git.js";
import {
  loadBlackboard,
  postDelta,
  postMessage,
  setAgentCooldown,
  upsertTask,
} from "./store.js";
import { redactSecrets } from "./transcript-sync.js";

export type SessionPlatform = "codex" | "antigravity" | "claude";

export interface DiscoveredSession {
  platform: SessionPlatform;
  sessionId: string;
  threadId: string;
  threadTitle?: string;
  filePath: string;
  projectRoot: string;
  model?: string;
  updatedAt: string;
  sizeKb: number;
  preview: string;
}

export interface ExtractedMilestone {
  timestamp?: string;
  phase: "final_answer" | "commentary" | "compacted" | "user";
  summary: string;
  fullText: string;
}

export interface ExtractedSessionContext {
  platform: SessionPlatform;
  sessionId: string;
  threadId: string;
  threadTitle?: string;
  sourceFiles: string[];
  rawBytesTotal: number;
  projectRoot: string;
  model?: string;
  lastActivityAt: string;
  userDirectives: string[];
  milestones: ExtractedMilestone[];
  freezePoint: string;
  recentModifiedFiles: string[];
  referencedFiles: string[];
}

export interface RescueImportResult {
  dryRun: boolean;
  fromAgent: string;
  toAgent: string;
  projectRoot: string;
  sessionId: string;
  threadId: string;
  threadTitle: string;
  rawBytesTotal: number;
  rawEstimatedTokens: number;
  capsuleTokens: number;
  compressionPct: number;
  importedMemoryIds: string[];
  taskId?: string;
  handoffPointerFile?: string;
  freezePoint: string;
  userDirectives: string[];
  milestonesSummary: string[];
  recentModifiedFiles: string[];
  capsulePreview: string;
  resumePromptForTarget: string;
  returnPromptForOrigin: string;
}

const BOILERPLATE_PREFIXES = [
  "# AGENTS.md",
  "<environment_context>",
  "<permissions",
  "<multi_agent_mode>",
  "<user_instructions>",
  "<INSTRUCTIONS>",
  "<SYSTEM_MESSAGE>",
];

function isRealUserText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length < 2) return false;
  return !BOILERPLATE_PREFIXES.some((p) => trimmed.startsWith(p));
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const rec = part as Record<string, unknown>;
          if (typeof rec.text === "string") return rec.text;
          if (typeof rec.input_text === "string") return rec.input_text;
          if (typeof rec.output_text === "string") return rec.output_text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

function extractThreadIdFromFilename(filePath: string): string {
  const base = path.basename(filePath, ".jsonl");
  // Format: rollout-2026-11-29T13-54-33-<threadUuid>[_<windowUuid>]
  const m = base.match(/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]{16,})/i);
  if (m) return m[1].split("_")[0];
  return base;
}

function scanRecentProjectFiles(projectRoot: string, withinMinutes = 180, maxFiles = 18): string[] {
  if (!projectRoot || !fs.existsSync(projectRoot)) return [];
  const cutoff = Date.now() - withinMinutes * 60_000;
  const ignoreDirs = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".venv",
    "__pycache__",
    ".pytest_cache",
    ".ruff_cache",
    ".playwright-mcp",
    ".agent-mesh-worktrees",
  ]);
  const found: Array<{ rel: string; mtimeMs: number }> = [];

  function walk(dir: string, depth: number): void {
    if (depth > 4 || found.length > 200) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") && ent.name !== ".agent-mesh") continue;
      if (ent.isDirectory()) {
        if (!ignoreDirs.has(ent.name)) walk(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        const full = path.join(dir, ent.name);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= cutoff) {
            found.push({ rel: path.relative(projectRoot, full), mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore unreadable file
        }
      }
    }
  }

  walk(projectRoot, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles).map((f) => f.rel);
}

function extractFilePathsFromText(text: string, projectRoot: string): string[] {
  const matches = new Set<string>();
  const re = /(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|py|md|json|yaml|yml|sql|sh|css|html|toml)\b/g;
  for (const m of text.matchAll(re)) {
    const candidate = m[0];
    if (candidate.startsWith("http") || candidate.includes("node_modules")) continue;
    if (projectRoot && candidate.startsWith(projectRoot)) {
      matches.add(path.relative(projectRoot, candidate));
    } else {
      matches.add(candidate);
    }
  }
  return Array.from(matches).slice(0, 20);
}

export function getCodexSessionsDir(): string {
  return process.env.AGENT_MESH_CODEX_SESSIONS_DIR
    ? path.resolve(process.env.AGENT_MESH_CODEX_SESSIONS_DIR)
    : path.join(os.homedir(), ".codex", "sessions");
}

export function getCodexSessionIndexPath(): string {
  if (process.env.AGENT_MESH_CODEX_INDEX_PATH) {
    return path.resolve(process.env.AGENT_MESH_CODEX_INDEX_PATH);
  }
  return path.join(path.dirname(getCodexSessionsDir()), "session_index.jsonl");
}

/**
 * Reads ONLY the first `maxBytes` of a potentially huge (35MB–100MB) JSONL file.
 * Prevents V8 heap spikes (1GB+ RSS) and 3-second stalls during session discovery.
 */
function readHeadBytes(filePath: string, maxBytes = 65536): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

interface ParsedSessionCacheEntry {
  mtimeMs: number;
  size: number;
  cwd: string;
  model?: string;
  preview: string;
}
const sessionHeadCache = new Map<string, ParsedSessionCacheEntry>();

let codexIndexCache: { path: string; mtimeMs: number; map: Map<string, string> } | null = null;

function loadCodexTitleMap(): Map<string, string> {
  const idxPath = getCodexSessionIndexPath();
  if (!fs.existsSync(idxPath)) return new Map();
  try {
    const st = fs.statSync(idxPath);
    if (codexIndexCache && codexIndexCache.path === idxPath && codexIndexCache.mtimeMs === st.mtimeMs) {
      return codexIndexCache.map;
    }
    const map = new Map<string, string>();
    const lines = fs.readFileSync(idxPath, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as { id?: string; thread_name?: string };
        if (obj.id && typeof obj.thread_name === "string" && obj.thread_name.trim()) {
          map.set(obj.id, obj.thread_name.trim());
        }
      } catch {
        // skip malformed line
      }
    }
    codexIndexCache = { path: idxPath, mtimeMs: st.mtimeMs, map };
    return map;
  } catch {
    return new Map();
  }
}

/**
 * Looks up the exact user-visible sidebar title of a Codex thread from session_index.jsonl
 * (mtime-cached in memory so 30 sessions = 0 redundant disk reads).
 */
export function lookupCodexThreadTitle(threadId: string): string | undefined {
  return loadCodexTitleMap().get(threadId);
}

/**
 * Discovers recent local Codex JSONL sessions (64KB head-slice + mtime cache + threadId dedup).
 */
export function discoverCodexSessions(options?: {
  projectRoot?: string;
  limit?: number;
}): DiscoveredSession[] {
  const root = getCodexSessionsDir();
  if (!fs.existsSync(root)) return [];

  const allFiles: Array<{ full: string; mtimeMs: number; size: number }> = [];
  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = fs.statSync(full);
          allFiles.push({ full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // skip
        }
      }
    }
  }
  walk(root);
  allFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const titleMap = loadCodexTitleMap();
  const filterRoot = options?.projectRoot ? path.resolve(options.projectRoot) : undefined;
  const maxResults = options?.limit ?? 12;
  const results: DiscoveredSession[] = [];
  const seenThreads = new Set<string>();

  for (const f of allFiles) {
    if (results.length >= maxResults) break;
    const tid = extractThreadIdFromFilename(f.full);
    if (seenThreads.has(tid)) continue;

    let cached = sessionHeadCache.get(f.full);
    if (!cached || cached.mtimeMs !== f.mtimeMs || cached.size !== f.size) {
      let head = "";
      try {
        head = readHeadBytes(f.full, 96 * 1024);
      } catch {
        continue;
      }
      const lines = head.split("\n");
      let cwd = "";
      let model: string | undefined;
      let preview = "";

      for (const line of lines) {
        if (!line.trim()) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue; // last line may be truncated by head slice
        }
        const payload = (obj.payload ?? {}) as Record<string, unknown>;
        if (!cwd && typeof payload.cwd === "string") cwd = payload.cwd;
        if (!cwd && typeof obj.cwd === "string") cwd = obj.cwd;
        if (!model && typeof payload.model === "string") model = payload.model;
        if (!preview && obj.type === "response_item" && payload.type === "message" && payload.role === "user") {
          const txt = extractTextFromContent(payload.content);
          if (isRealUserText(txt)) {
            preview = redactSecrets(txt.replace(/\s+/g, " ")).slice(0, 110);
          }
        }
        if (cwd && preview) break;
      }
      cached = { mtimeMs: f.mtimeMs, size: f.size, cwd, model, preview };
      sessionHeadCache.set(f.full, cached);
    }

    if (!cached.cwd) continue;
    const resolvedCwd = path.resolve(cached.cwd);
    if (filterRoot && resolvedCwd !== filterRoot) continue;

    seenThreads.add(tid);
    results.push({
      platform: "codex",
      sessionId: path.basename(f.full, ".jsonl"),
      threadId: tid,
      threadTitle: titleMap.get(tid),
      filePath: f.full,
      projectRoot: resolvedCwd,
      model: cached.model,
      updatedAt: new Date(f.mtimeMs).toISOString(),
      sizeKb: Math.round(f.size / 1024),
      preview: cached.preview || "(no user prompt preview)",
    });
  }

  return results;
}

/**
 * Zero-token deterministic extraction of high-signal context from an exhausted
 * Codex session (optionally pulling earlier sibling rollouts from the same thread).
 */
export function extractCodexSession(
  filePath: string,
  options?: { includeThreadSiblings?: boolean },
): ExtractedSessionContext {
  const resolvedFile = path.resolve(filePath);
  if (!fs.existsSync(resolvedFile)) {
    throw new Error(`Codex session file not found: ${resolvedFile}`);
  }

  const threadId = extractThreadIdFromFilename(resolvedFile);
  let sourceFiles = [resolvedFile];

  if (options?.includeThreadSiblings) {
    const all = discoverCodexSessions({ limit: 50 })
      .filter((s) => s.threadId === threadId)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    if (all.length > 0) {
      // Take at most the latest 3 chained rollouts to stay fast & focused
      sourceFiles = all.slice(-3).map((s) => s.filePath);
      if (!sourceFiles.includes(resolvedFile)) sourceFiles.push(resolvedFile);
    }
  }

  let projectRoot = "";
  let model: string | undefined;
  let lastActivityAt = new Date(fs.statSync(resolvedFile).mtimeMs).toISOString();
  let rawBytesTotal = 0;

  const userDirectives: string[] = [];
  const milestones: ExtractedMilestone[] = [];
  const referencedFileSet = new Set<string>();
  let lastCommentary = "";
  let lastFinalAnswer = "";

  const pushUniqueUser = (txt: string) => {
    const cleaned = redactSecrets(txt.replace(/\s+/g, " ").trim());
    if (!isRealUserText(cleaned)) return;
    if (userDirectives[userDirectives.length - 1] === cleaned) return;
    userDirectives.push(cleaned.slice(0, 320));
  };

  for (const src of sourceFiles) {
    const st = fs.statSync(src);
    rawBytesTotal += st.size;
    const raw = fs.readFileSync(src, "utf8");
    const lines = raw.split("\n").filter(Boolean);

    for (const line of lines) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const ts = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
      if (ts && ts > lastActivityAt) lastActivityAt = ts;

      const payload = (obj.payload ?? {}) as Record<string, unknown>;
      if (!projectRoot && typeof payload.cwd === "string") projectRoot = path.resolve(payload.cwd);
      if (!model && typeof payload.model === "string") model = payload.model;

      // Capture compacted history user directives if present
      if (obj.type === "compacted" && Array.isArray(payload.replacement_history)) {
        for (const h of payload.replacement_history) {
          if (!h || typeof h !== "object") continue;
          const item = h as Record<string, unknown>;
          if (item.type === "message" && item.role === "user") {
            pushUniqueUser(extractTextFromContent(item.content));
          }
        }
      }

      if (obj.type === "response_item") {
        if (payload.type === "message") {
          const text = redactSecrets(extractTextFromContent(payload.content));
          if (!text) continue;
          for (const fp of extractFilePathsFromText(text, projectRoot)) {
            referencedFileSet.add(fp);
          }

          if (payload.role === "user") {
            pushUniqueUser(text);
          } else if (payload.role === "assistant") {
            const phase = payload.phase === "final_answer" ? "final_answer" : "commentary";
            const compactSummary = text.replace(/\s+/g, " ").slice(0, 260);
            if (phase === "final_answer") {
              lastFinalAnswer = text;
              milestones.push({
                timestamp: ts,
                phase: "final_answer",
                summary: compactSummary,
                fullText: text.slice(0, 3500),
              });
            } else {
              lastCommentary = text;
              // Keep high-signal commentary checkpoints too
              if (text.length >= 40) {
                milestones.push({
                  timestamp: ts,
                  phase: "commentary",
                  summary: compactSummary,
                  fullText: text.slice(0, 1800),
                });
              }
            }
          }
        } else if (payload.type === "custom_tool_call" || payload.type === "function_call") {
          const rawArgs = typeof payload.arguments === "string"
            ? payload.arguments
            : typeof payload.input === "string"
              ? payload.input
              : "";
          for (const fp of extractFilePathsFromText(rawArgs, projectRoot)) {
            referencedFileSet.add(fp);
          }
        }
      }
    }
  }

  const recentModifiedFiles = scanRecentProjectFiles(projectRoot, 180, 18);
  const freezePoint =
    (lastCommentary && lastCommentary.replace(/\s+/g, " ").slice(0, 420)) ||
    (lastFinalAnswer && lastFinalAnswer.replace(/\s+/g, " ").slice(0, 420)) ||
    "Session paused at quota limit; inspect latest milestone and modified files.";

  return {
    platform: "codex",
    sessionId: path.basename(resolvedFile, ".jsonl"),
    threadId,
    threadTitle: lookupCodexThreadTitle(threadId),
    sourceFiles,
    rawBytesTotal,
    projectRoot: projectRoot || process.cwd(),
    model,
    lastActivityAt,
    userDirectives: userDirectives.slice(-10),
    milestones: milestones.slice(-12),
    freezePoint,
    recentModifiedFiles,
    referencedFiles: Array.from(referencedFileSet).slice(0, 20),
  };
}

/**
 * Imports an extracted exhausted session into agent-mesh's 3-tier blackboard
 * (or previews in dryRun mode without touching disk) and emits ready-to-use
 * bidirectional resume prompts for both Antigravity and returning to Codex.
 */
export function importSessionToBlackboard(
  extracted: ExtractedSessionContext,
  options?: {
    fromAgent?: string;
    toAgent?: string;
    cooldownMinutes?: number;
    maxCapsuleTokens?: number;
    writeHandoffPointer?: boolean;
    dryRun?: boolean;
  },
): RescueImportResult {
  const fromAgent = options?.fromAgent ?? extracted.platform;
  const toAgent = options?.toAgent ?? (fromAgent === "codex" ? "antigravity" : "codex");
  const dryRun = Boolean(options?.dryRun);
  const maxCapsuleTokens = options?.maxCapsuleTokens ?? 800;
  const projectRoot = path.resolve(extracted.projectRoot);
  const rawEstimatedTokens = Math.max(1, Math.round(extracted.rawBytesTotal / 4));

  const finalAnswers = extracted.milestones.filter((m) => m.phase === "final_answer");
  const latestFinal = finalAnswers[finalAnswers.length - 1];
  const latestUser = extracted.userDirectives[extracted.userDirectives.length - 1] ?? "Continue project work";
  const allFiles = Array.from(new Set([...extracted.referencedFiles, ...extracted.recentModifiedFiles])).slice(0, 12);

  const importedMemoryIds: string[] = [];
  let taskId: string | undefined;
  let handoffPointerFile: string | undefined;

  if (!dryRun) {
    if ((options?.cooldownMinutes ?? 60) > 0) {
      setAgentCooldown(
        fromAgent,
        options?.cooldownMinutes ?? 60,
        `Rescued exhausted ${fromAgent} session ${extracted.sessionId} -> @${toAgent}`,
      );
    }

    // 1. Goal & User Directives summary
    const goalEntry = postDelta(projectRoot, {
      kind: "goal",
      title: `Rescued ${fromAgent} Thread (${path.basename(projectRoot)})`,
      summary: latestUser.slice(0, 320),
      detail: [
        `Rescued from: ${extracted.sessionId} (thread ${extracted.threadId})`,
        `Model: ${extracted.model ?? "unknown"} | Last active: ${extracted.lastActivityAt}`,
        `Recent User Directives:\n${extracted.userDirectives.map((u, i) => `${i + 1}. ${u}`).join("\n")}`,
      ].join("\n\n"),
      author: fromAgent,
      tags: ["session-rescue", fromAgent, toAgent],
      files: allFiles.slice(0, 6),
    });
    importedMemoryIds.push(goalEntry.id);

    // 2. Latest Milestone Final Answers (stored as L1 Lazy-Pull decisions)
    for (const ms of finalAnswers.slice(-3)) {
      const mEntry = postDelta(projectRoot, {
        kind: "decision",
        title: `Codex Milestone (${ms.timestamp?.slice(11, 19) ?? "recent"})`,
        summary: ms.summary.slice(0, 360),
        detail: ms.fullText,
        author: fromAgent,
        tags: ["session-rescue", "milestone", fromAgent],
        files: allFiles.slice(0, 6),
      });
      importedMemoryIds.push(mEntry.id);
    }

    // 3. Exact Freeze Point Checkpoint (highest signal for immediate continuation!)
    const freezeEntry = postDelta(projectRoot, {
      kind: "contract",
      title: `Exact Freeze Point (@${fromAgent} -> @${toAgent})`,
      summary: extracted.freezePoint.slice(0, 380),
      detail: [
        `Exact Moment @${fromAgent} Stopped:\n${extracted.freezePoint}`,
        latestFinal ? `\nLatest Completed Verification:\n${latestFinal.fullText}` : "",
        `\nRecently Modified Files (${extracted.recentModifiedFiles.length}):\n${extracted.recentModifiedFiles.map((f) => `- ${f}`).join("\n")}`,
      ]
        .filter(Boolean)
        .join("\n"),
      author: fromAgent,
      tags: ["session-rescue", "freeze-point", fromAgent, toAgent],
      files: allFiles.slice(0, 8),
    });
    importedMemoryIds.push(freezeEntry.id);

    // 4. Create Active Handoff Task assigned to incoming agent
    const task = upsertTask(projectRoot, {
      title: `Resume @${fromAgent}: ${latestUser.slice(0, 72)}`,
      status: "in_progress",
      owner: toAgent,
      summary: extracted.freezePoint.slice(0, 360),
      files: allFiles.slice(0, 6),
      outputRef: freezeEntry.id,
    });
    taskId = task.id;

    // 5. Post Cross-Agent Dialogue Message
    postMessage(projectRoot, {
      from: fromAgent,
      to: [toAgent],
      taskId: task.id,
      memoryRefs: importedMemoryIds,
      content: `Quota exhausted mid-task. Rescued ${(extracted.rawBytesTotal / 1024 / 1024).toFixed(1)}MB session into ${importedMemoryIds.length} structured memories. Freeze point: ${extracted.freezePoint.slice(0, 180)}`,
    });

    // 6. Optional local lightweight handoff pointer file (for zero-friction return to Codex too)
    if (options?.writeHandoffPointer) {
      const pointerDir = path.join(projectRoot, ".agent-mesh");
      fs.mkdirSync(pointerDir, { recursive: true });
      handoffPointerFile = path.join(pointerDir, "HANDOFF_LATEST.md");
      const pointerMd = [
        `# agent-mesh Active Handoff (${fromAgent} -> ${toAgent})`,
        ``,
        `- Updated: ${new Date().toISOString()}`,
        `- Project: \`${projectRoot}\``,
        `- Active Task: \`${task.id}\` (owner: \`@${toAgent}\`)`,
        `- Freeze Point Memory: \`${freezeEntry.id}\``,
        `- Latest User Goal: ${latestUser}`,
        ``,
        `## Where @${fromAgent} Stopped`,
        `${extracted.freezePoint}`,
        ``,
        `## Recently Modified Files`,
        ...extracted.recentModifiedFiles.slice(0, 10).map((f) => `- \`${f}\``),
        ``,
        `## How to Continue (Low-Token MCP)`,
        `1. Call \`mesh_get_capsule(projectRoot="${projectRoot}")\` and \`mesh_query_memory(projectRoot="${projectRoot}", id="${freezeEntry.id}")\`.`,
        `2. When finishing work to hand back to \`@${fromAgent}\`, call \`mesh_handoff(projectRoot="${projectRoot}", fromAgent="${toAgent}", toAgent="${fromAgent}", progressSummary="...", nextStep="...")\`.`,
        ``,
      ].join("\n");
      fs.writeFileSync(handoffPointerFile, pointerMd, "utf8");
    }
  }

  // Build capsule preview (either from real saved blackboard or simulated in-memory preview)
  const git = getGitSnapshot(projectRoot);
  let capsuleText = "";
  let capsuleTokens = 0;

  if (!dryRun) {
    const state = loadBlackboard(projectRoot);
    const cap = buildCapsule(state, git, { maxTokens: maxCapsuleTokens, focus: "freeze-point milestone" });
    capsuleText = cap.text;
    capsuleTokens = cap.estimatedTokens;
  } else {
    const previewLines = [
      `# Agent-Mesh Rescue Capsule Preview (${path.basename(projectRoot)})`,
      `Root: ${projectRoot}`,
      `Goal: ${latestUser.slice(0, 220)}`,
      `## Exact Freeze Point (@${fromAgent} -> @${toAgent})`,
      extracted.freezePoint.slice(0, 340),
      `## Latest Completed Milestones (${finalAnswers.length} extracted, lazy-pullable)`,
      ...finalAnswers.slice(-2).map((m, i) => `- [M${i + 1}] ${m.summary.slice(0, 180)}`),
      `## Recently Modified Files (${extracted.recentModifiedFiles.length})`,
      extracted.recentModifiedFiles.slice(0, 8).join(", ") || "(none in last 3h)",
    ];
    capsuleText = previewLines.join("\n");
    capsuleTokens = estimateTokens(capsuleText);
  }

  const freezeMemRef = importedMemoryIds[importedMemoryIds.length - 1] ?? "freeze-point";
  const resumePromptForTarget = `请调用 agent-mesh MCP 的 mesh_get_capsule(projectRoot="${projectRoot}") 和 mesh_query_memory(projectRoot="${projectRoot}", tag="session-rescue")，无缝接续 @${fromAgent} 额度耗尽前中断的任务${taskId ? ` (${taskId})` : ""}，先复述当前断点与核验目标再继续推进；完成后请调用 mesh_handoff(fromAgent="${toAgent}", toAgent="${fromAgent}", ...) 把成果交接回 @${fromAgent}。`;

  const returnPromptForOrigin = `请调用 agent-mesh MCP 的 mesh_get_capsule(projectRoot="${projectRoot}") 和 mesh_read_messages(projectRoot="${projectRoot}", recipient="${fromAgent}")，直接接手 @${toAgent} 已完成并验证的内容继续推进（重点记忆锚点：${freezeMemRef}）。`;

  const compressionPct = Math.round((1 - capsuleTokens / rawEstimatedTokens) * 10000) / 100;

  const threadTitle =
    extracted.threadTitle || `${path.basename(projectRoot)} (${fromAgent} 接力)`;

  return {
    dryRun,
    fromAgent,
    toAgent,
    projectRoot,
    sessionId: extracted.sessionId,
    threadId: extracted.threadId,
    threadTitle,
    rawBytesTotal: extracted.rawBytesTotal,
    rawEstimatedTokens,
    capsuleTokens,
    compressionPct,
    importedMemoryIds,
    taskId,
    handoffPointerFile,
    freezePoint: extracted.freezePoint,
    userDirectives: extracted.userDirectives,
    milestonesSummary: finalAnswers.slice(-3).map((m) => m.summary),
    recentModifiedFiles: extracted.recentModifiedFiles,
    capsulePreview: capsuleText,
    resumePromptForTarget,
    returnPromptForOrigin,
  };
}

export interface MirrorToAntigravityResult {
  conversationId: string;
  title: string;
  pinned: boolean;
  projectRoot: string;
  rescue: RescueImportResult;
}

/**
 * Mirrors an exhausted Codex session directly into a brand-new Antigravity conversation
 * with the IDENTICAL sidebar title (via Antigravity's local ConversationService HTTP+JSON API)
 * and warms it up automatically with the compact Context Capsule so the user clicks once and continues.
 */
export async function mirrorSessionToAntigravity(
  rescue: RescueImportResult,
  options?: {
    titleOverride?: string;
    projectId?: string;
    model?: string;
    pin?: boolean;
    lsAddress?: string;
    csrfToken?: string;
  },
): Promise<MirrorToAntigravityResult> {
  const lsAddress = options?.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = options?.csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) {
    throw new Error(
      "ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set in environment. Run inside Antigravity to create a mirrored conversation.",
    );
  }

  const title = options?.titleOverride?.trim() || rescue.threadTitle;
  const headers = {
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
    "x-antigravity-csrf-token": csrfToken,
  };

  const kickoffPrompt = [
    `你已通过 agent-mesh 从 Codex 无缝接力本会话「${title}」（工作目录：${rescue.projectRoot}）。`,
    `请立刻执行以下准备步骤（保持极低消耗，勿扫描无关目录）：`,
    `1. 读取 ${rescue.projectRoot}/.agent-mesh/HANDOFF_LATEST.md（如已挂载 agent-mesh MCP，同步调用 mesh_get_capsule(projectRoot="${rescue.projectRoot}") 与 mesh_query_memory(projectRoot="${rescue.projectRoot}", tag="session-rescue") 获取最新里程碑细节）。`,
    `2. 用清晰简洁的中文向我汇报：① Codex 停下的精确断点与刚刚修复的内容；② 接下来马上要做的 1-2 步具体操作；然后先等我确认或按断点指示继续，不要擅自改动无关文件。`,
    `3. 后续每完成一个阶段或准备还回 Codex 时，请更新 .agent-mesh/HANDOFF_LATEST.md 并调用 mesh_handoff(projectRoot="${rescue.projectRoot}", fromAgent="antigravity", toAgent="codex", ...) 保存无损回传状态。`,
  ].join("\n");

  const body: Record<string, unknown> = {
    title,
    model: options?.model || "pro",
    tags: ["agent-mesh", "from:codex"],
    prompt: [{ text: kickoffPrompt }],
  };
  if (options?.projectId) {
    body.projectId = options.projectId;
  }

  const createRes = await fetch(
    `http://${lsAddress}/product.v1.ConversationService/CreateConversation`,
    { method: "POST", headers, body: JSON.stringify(body) },
  );
  if (!createRes.ok) {
    const errText = await createRes.text();
    throw new Error(`CreateConversation failed (${createRes.status}): ${errText}`);
  }
  const created = (await createRes.json()) as { conversation?: { id?: string } };
  const conversationId = created.conversation?.id;
  if (!conversationId) {
    throw new Error("CreateConversation did not return a conversation ID.");
  }

  const shouldPin = options?.pin ?? true;
  if (shouldPin) {
    await fetch(`http://${lsAddress}/product.v1.ConversationService/UpdateConversation`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        conversationId,
        annotations: { title, pinned: true, tags: ["agent-mesh", "from:codex"] },
      }),
    });
  }

  return {
    conversationId,
    title,
    pinned: shouldPin,
    projectRoot: rescue.projectRoot,
    rescue,
  };
}

/**
 * Discovers recent Claude Code local JSONL sessions from ~/.claude/projects (read-only, zero secrets).
 */
export function discoverClaudeSessions(limit = 8): DiscoveredSession[] {
  const root = path.join(os.homedir(), ".claude", "projects");
  if (!fs.existsSync(root)) return [];

  const files: Array<{ full: string; mtimeMs: number; size: number }> = [];
  function walk(dir: string, depth: number): void {
    if (depth > 3) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && ent.name.endsWith(".jsonl") && !ent.name.startsWith("agent-")) {
        try {
          const st = fs.statSync(full);
          files.push({ full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // ignore
        }
      }
    }
  }
  walk(root, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const out: DiscoveredSession[] = [];
  for (const f of files.slice(0, limit)) {
    let cached = sessionHeadCache.get(f.full);
    if (!cached || cached.mtimeMs !== f.mtimeMs || cached.size !== f.size) {
      let cwd = "";
      let preview = "";
      try {
        const lines = readHeadBytes(f.full, 64 * 1024).split("\n");
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            if (!cwd && typeof obj.cwd === "string") cwd = obj.cwd;
            if (!preview && obj.type === "user") {
              const msg = (obj.message ?? {}) as Record<string, unknown>;
              const txt = extractTextFromContent(msg.content);
              if (isRealUserText(txt)) {
                preview = redactSecrets(txt.replace(/\s+/g, " ")).slice(0, 110);
              }
            }
            if (cwd && preview) break;
          } catch {
            // skip truncated last line
          }
        }
      } catch {
        continue;
      }
      cached = { mtimeMs: f.mtimeMs, size: f.size, cwd, preview };
      sessionHeadCache.set(f.full, cached);
    }
    out.push({
      platform: "claude",
      sessionId: path.basename(f.full, ".jsonl"),
      threadId: path.basename(f.full, ".jsonl"),
      threadTitle: cached.preview ? cached.preview.slice(0, 48) : path.basename(cached.cwd || f.full),
      filePath: f.full,
      projectRoot: cached.cwd || path.dirname(f.full),
      updatedAt: new Date(f.mtimeMs).toISOString(),
      sizeKb: Math.round(f.size / 1024),
      preview: cached.preview || "(Claude Code session)",
    });
  }
  return out;
}

/**
 * Discovers active Antigravity conversations via the local ConversationService HTTP API (when available).
 */
export async function discoverAntigravitySessions(limit = 10): Promise<DiscoveredSession[]> {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) return [];
  try {
    const res = await fetch(
      `http://${lsAddress}/product.v1.ConversationService/ListConversations`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
        },
        body: JSON.stringify({ pageSize: limit, includeArchived: false }),
      },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      conversations?: Array<{
        id: string;
        annotations?: { title?: string; pinned?: boolean; tags?: string[] };
        state?: { summary?: string; updateTime?: string; runState?: string };
        metadata?: { projectId?: string };
      }>;
    };
    return (data.conversations ?? []).map((c) => ({
      platform: "antigravity" as const,
      sessionId: c.id,
      threadId: c.id,
      threadTitle: c.annotations?.title || c.state?.summary?.slice(0, 56) || c.id.slice(0, 8),
      filePath: `conversation://${c.id}`,
      projectRoot: c.metadata?.projectId || "antigravity",
      updatedAt: c.state?.updateTime || new Date().toISOString(),
      sizeKb: 0,
      preview: redactSecrets((c.state?.summary || "").replace(/\s+/g, " ")).slice(0, 120),
    }));
  } catch {
    return [];
  }
}

let allSessionsCache: { ts: number; limit: number; value: { sessions: DiscoveredSession[]; canMirrorToAntigravity: boolean } } | null = null;

export async function discoverAllLocalSessions(
  limitPerPlatform = 8,
  options?: { bypassCache?: boolean },
): Promise<{
  sessions: DiscoveredSession[];
  canMirrorToAntigravity: boolean;
}> {
  const now = Date.now();
  if (
    !options?.bypassCache &&
    allSessionsCache &&
    allSessionsCache.limit >= limitPerPlatform &&
    now - allSessionsCache.ts < 4000
  ) {
    return allSessionsCache.value;
  }
  const codex = discoverCodexSessions({ limit: limitPerPlatform });
  const claude = discoverClaudeSessions(limitPerPlatform);
  const antigravity = await discoverAntigravitySessions(limitPerPlatform);
  const sessions = [...antigravity, ...codex, ...claude].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  const value = {
    sessions,
    canMirrorToAntigravity: Boolean(
      process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN,
    ),
  };
  allSessionsCache = { ts: now, limit: limitPerPlatform, value };
  return value;
}
