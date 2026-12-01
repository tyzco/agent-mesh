import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateTokens } from "./capsule.js";
import { getGitSnapshot } from "./git.js";
import {
  extractCodexSession,
  mirrorSessionToAntigravity,
  type DiscoveredSession,
  type SessionPlatform,
} from "./session-bridge.js";
import { computeProjectId, getMeshHome, postDelta, postMessage, upsertTask } from "./store.js";
import { findThreadBinding } from "./threads.js";
import { redactSecrets } from "./transcript-sync.js";
import {
  buildTieredMemorySnapshot,
  formatAntigravityHydratedSeed,
  hydrateClaudeSession,
  hydrateCodexRollout,
  verifyHydrationReceipt,
  type HydrationProofReceipt,
} from "./memory-hydrator.js";

export interface PortableTurn {
  index: number;
  role: "user" | "assistant" | "system";
  timestamp?: string;
  text: string;
  files?: string[];
  hasError?: boolean;
}

export interface OmittedTurnIndex {
  index: number;
  role: "user" | "assistant" | "system";
  stub: string;
}

export interface PortableHandoffArchive {
  packetId: string;
  createdAt: string;
  sourcePlatform: SessionPlatform;
  sourceSessionId: string;
  title: string;
  projectRoot: string;
  totalTurns: number;
  turns: PortableTurn[];
}

export interface PortableHandoffPacket {
  packetId: string;
  sourcePlatform: SessionPlatform;
  targetPlatform: SessionPlatform;
  sourceSessionId: string;
  title: string;
  projectRoot: string;
  mode: "budgeted" | "llm_digest";
  tokenBudget: number;
  rawBytesTotal: number;
  rawEstimatedTokens: number;
  packetTokens: number;
  compressionPct: number;
  isDeltaMode: boolean;
  droppedNoiseTurns: number;
  dedupedTurns: number;
  totalTurns: number;
  includedTurnIndices: number[];
  omittedIndex: OmittedTurnIndex[];
  modifiedFiles: string[];
  freezePoint: string;
  markdown: string;
  archivePath: string;
  cliLaunchCommand: string;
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

function isCleanUserText(text: string): boolean {
  const t = text.trim();
  if (t.length < 2) return false;
  return !BOILERPLATE_PREFIXES.some((p) => t.startsWith(p));
}

function cleanLine(text: string, maxLen = 220): string {
  const s = redactSecrets(text)
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function extractFilePathsFromText(text: string): string[] {
  const found = new Set<string>();
  const matches = text.match(/(?:\/[\w.\-@/]+\.(?:ts|tsx|js|jsx|py|md|json|css|html|toml|yaml|yml|sh|go|rs)|\b(?:src|ui|test|web|backend|frontend|app)\/[\w.\-/]+\.[a-z0-9]+)/gi) || [];
  for (const m of matches.slice(0, 12)) {
    found.add(m);
  }
  return Array.from(found);
}

/**
 * Normalize an Antigravity transcript.jsonl into PortableTurns.
 */
function parseAntigravityTranscript(filePath: string): { turns: PortableTurn[]; rawBytes: number; files: string[] } {
  const turns: PortableTurn[] = [];
  const files = new Set<string>();
  if (!filePath || !fs.existsSync(filePath)) return { turns, rawBytes: 0, files: [] };

  const stat = fs.statSync(filePath);
  const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean);
  let idx = 0;

  for (const line of lines) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const source = String(row.source ?? "");
    const type = String(row.type ?? "");
    const ts = typeof row.created_at === "string" ? row.created_at : undefined;

    // Collect edited/written files from tool_calls
    if (Array.isArray(row.tool_calls)) {
      for (const tc of row.tool_calls as Array<{ name?: string; args?: Record<string, unknown> }>) {
        const name = String(tc.name ?? "");
        const p = tc.args?.Path ?? tc.args?.path ?? tc.args?.TargetFile;
        if (typeof p === "string" && /write|edit|create/i.test(name)) {
          files.add(p);
        }
      }
    }

    const content = typeof row.content === "string" ? row.content.trim() : "";
    if (!content) continue;

    if (source === "USER_EXPLICIT" && type === "USER_INPUT" && isCleanUserText(content)) {
      idx += 1;
      turns.push({
        index: idx,
        role: "user",
        timestamp: ts,
        text: redactSecrets(content),
      });
    } else if (source === "MODEL" && (type === "PLANNER_RESPONSE" || type === "GENERIC")) {
      idx += 1;
      const mentioned = extractFilePathsFromText(content);
      mentioned.forEach((f) => files.add(f));
      turns.push({
        index: idx,
        role: "assistant",
        timestamp: ts,
        text: redactSecrets(content),
        files: mentioned,
      });
    } else if (type === "ERROR_MESSAGE") {
      idx += 1;
      turns.push({
        index: idx,
        role: "system",
        timestamp: ts,
        text: `Error: ${redactSecrets(content.slice(0, 400))}`,
        hasError: true,
      });
    }
  }

  return { turns, rawBytes: stat.size, files: Array.from(files) };
}

/**
 * Normalize a Claude Code ~/.claude/projects/<slug>/<id>.jsonl into PortableTurns.
 */
function parseClaudeTranscript(filePath: string): { turns: PortableTurn[]; rawBytes: number; files: string[] } {
  const turns: PortableTurn[] = [];
  const files = new Set<string>();
  if (!filePath || !fs.existsSync(filePath)) return { turns, rawBytes: 0, files: [] };

  const stat = fs.statSync(filePath);
  const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean);
  let idx = 0;

  const extractBlocks = (content: unknown): string => {
    if (typeof content === "string") return content.trim();
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text.trim());
      } else if (block.type === "tool_use") {
        const name = String(block.name ?? "");
        const input = (block.input ?? {}) as Record<string, unknown>;
        const fp = input.file_path ?? input.path;
        if (typeof fp === "string" && /edit|write/i.test(name)) {
          files.add(fp);
        }
      }
    }
    return parts.join("\n").trim();
  };

  for (const line of lines) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(row.type ?? "");
    const ts = typeof row.timestamp === "string" ? row.timestamp : undefined;
    const msg = (row.message ?? {}) as Record<string, unknown>;
    const text = extractBlocks(msg.content);
    if (!text) continue;

    if (type === "user" && isCleanUserText(text)) {
      idx += 1;
      turns.push({ index: idx, role: "user", timestamp: ts, text: redactSecrets(text) });
    } else if (type === "assistant") {
      idx += 1;
      const mentioned = extractFilePathsFromText(text);
      mentioned.forEach((f) => files.add(f));
      turns.push({ index: idx, role: "assistant", timestamp: ts, text: redactSecrets(text), files: mentioned });
    }
  }

  return { turns, rawBytes: stat.size, files: Array.from(files) };
}

/**
 * Normalize a Codex session via our existing multi-rollout extractor into PortableTurns.
 */
function parseCodexTranscript(filePath: string): {
  turns: PortableTurn[];
  rawBytes: number;
  files: string[];
  freezePoint: string;
  projectRoot: string;
  title?: string;
} {
  const extracted = extractCodexSession(filePath, { includeThreadSiblings: true });
  const turns: PortableTurn[] = [];
  let idx = 0;

  for (const d of extracted.userDirectives) {
    idx += 1;
    turns.push({ index: idx, role: "user", text: redactSecrets(d) });
  }
  for (const m of extracted.milestones) {
    idx += 1;
    turns.push({
      index: idx,
      role: m.phase === "user" ? "user" : "assistant",
      timestamp: m.timestamp,
      text: redactSecrets(m.fullText || m.summary),
    });
  }
  if (turns.length === 0 && extracted.freezePoint) {
    turns.push({ index: 1, role: "assistant", text: redactSecrets(extracted.freezePoint) });
  }

  return {
    turns,
    rawBytes: extracted.rawBytesTotal,
    files: extracted.recentModifiedFiles.length ? extracted.recentModifiedFiles : extracted.referencedFiles,
    freezePoint: extracted.freezePoint,
    projectRoot: extracted.projectRoot,
    title: extracted.threadTitle,
  };
}

function getArchiveDir(projectRoot: string): string {
  const dir = path.join(getMeshHome(), "projects", computeProjectId(projectRoot), "handoff-archives");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readHandoffArchiveTurn(
  projectRoot: string,
  packetId: string,
  turnIndices: number[],
): { found: boolean; title?: string; turns: PortableTurn[] } {
  const safeId = packetId.replace(/[^a-zA-Z0-9_-]/g, "");
  const filePath = path.join(getArchiveDir(projectRoot), `${safeId}.json`);
  if (!fs.existsSync(filePath)) return { found: false, turns: [] };
  const archive = JSON.parse(fs.readFileSync(filePath, "utf8")) as PortableHandoffArchive;
  const set = new Set(turnIndices);
  const turns = turnIndices.length > 0 ? archive.turns.filter((t) => set.has(t.index)) : archive.turns.slice(-5);
  return { found: true, title: archive.title, turns };
}

function resolveTranscriptFile(session: DiscoveredSession): string {
  if (session.filePath && fs.existsSync(session.filePath)) return session.filePath;
  if (session.platform === "antigravity") {
    const candidate = path.join(
      os.homedir(),
      ".gemini",
      "antigravity",
      "brain",
      session.sessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    if (fs.existsSync(candidate)) return candidate;
  }
  return session.filePath;
}

function isNoiseTurn(turn: PortableTurn): boolean {
  const t = turn.text.trim();
  if (turn.hasError || (turn.files && turn.files.length > 0)) return false;
  if (t.length < 18 && /^(?:好的|收到|明白|继续|ok|okay|done|yes|no|嗯|行|好|谢谢|thanks|got it|正在查看|正在检查)[.。!！…]*$/i.test(t)) {
    return true;
  }
  return false;
}

function textShingles(text: string): Set<string> {
  const norm = text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
  const out = new Set<string>();
  for (let i = 0; i <= norm.length - 3; i += 1) {
    out.add(norm.slice(i, i + 3));
  }
  return out;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * Information-density scorer (zero LLM cost):
 * Ranks turns by recency decay + technical signals (errors, file edits, decisions, tests)
 * rather than naive reverse-chronological clipping.
 */
function scoreTurn(turn: PortableTurn, totalTurns: number): number {
  const age = Math.max(0, totalTurns - turn.index);
  let score = 6 * Math.exp(-age / 5);
  const t = turn.text;
  if (turn.hasError || /error|exception|failed|stack|报错|失败|阻塞|bug/i.test(t)) score += 6;
  if ((turn.files && turn.files.length > 0) || /\b(?:src|ui|test|app|backend|frontend)\/[\w.-]+/i.test(t)) score += 5;
  if (/决定|方案|约束|契约|架构|改为|采用|不要|禁止|must|decision|contract|constraint/i.test(t)) score += 4;
  if (/pass|passed|通过|验证|测试|200|qps|部署/i.test(t)) score += 3;
  if (turn.role === "user") score += 1.5;
  return score;
}

/**
 * Compile a low-loss Portable Handoff Packet from ANY source platform:
 * - Information-density scoring + 3-gram Jaccard deduplication + noise filtering (0 LLM cost)
 * - Incremental Delta mode when target platform already received earlier turns
 * - Verified Git evidence + omitted-turn archive for lazy MCP recall (`mesh_read_handoff_turn`)
 */
export function extractNormalizedSessionTurns(
  session: DiscoveredSession,
  projectRootOverride?: string,
): {
  turns: PortableTurn[];
  rawBytesTotal: number;
  files: string[];
  freezePoint: string;
  projectRoot: string;
  title: string;
} {
  const transcriptPath = resolveTranscriptFile(session);
  let turns: PortableTurn[] = [];
  let rawBytesTotal = Math.max(1024, (session.sizeKb || 1) * 1024);
  let files: string[] = [];
  let freezePoint = session.preview || "";
  let projectRoot = projectRootOverride || session.projectRoot || process.cwd();
  let title = session.threadTitle || path.basename(projectRoot) || session.sessionId.slice(0, 8);

  if (session.platform === "codex" && transcriptPath && fs.existsSync(transcriptPath)) {
    const parsed = parseCodexTranscript(transcriptPath);
    turns = parsed.turns;
    rawBytesTotal = parsed.rawBytes;
    files = parsed.files;
    freezePoint = parsed.freezePoint || freezePoint;
    projectRoot = projectRootOverride || parsed.projectRoot || projectRoot;
    title = parsed.title || title;
  } else if (session.platform === "antigravity" && transcriptPath && fs.existsSync(transcriptPath)) {
    const parsed = parseAntigravityTranscript(transcriptPath);
    turns = parsed.turns;
    rawBytesTotal = parsed.rawBytes;
    files = parsed.files;
  } else if (session.platform === "claude" && transcriptPath && fs.existsSync(transcriptPath)) {
    const parsed = parseClaudeTranscript(transcriptPath);
    turns = parsed.turns;
    rawBytesTotal = parsed.rawBytes;
    files = parsed.files;
  }

  if (turns.length === 0) {
    turns = [
      {
        index: 1,
        role: "assistant",
        text: redactSecrets(session.preview || `来源会话 ${title}（${session.platform}）`),
      },
    ];
  }
  return { turns, rawBytesTotal, files, freezePoint, projectRoot, title };
}

export function compilePortableHandoff(options: {
  session: DiscoveredSession;
  targetPlatform: SessionPlatform;
  tokenBudget?: number;
  mode?: "budgeted" | "llm_digest";
  projectRootOverride?: string;
  persistArchive?: boolean;
  sinceTurnCount?: number;
}): PortableHandoffPacket {
  const { session, targetPlatform } = options;
  const tokenBudget = Math.max(400, Math.min(16_000, options.tokenBudget ?? 1200));
  const mode = options.mode ?? "budgeted";

  const extracted = extractNormalizedSessionTurns(session, options.projectRootOverride);
  const { turns, rawBytesTotal, files, projectRoot, title } = extracted;
  let freezePoint = extracted.freezePoint;

  // Incremental delta checkpoint: if target already received turns 1..K, only pack K+1..N!
  const priorSynced = options.sinceTurnCount ?? findThreadBinding(session.sessionId, targetPlatform)?.lastSyncedTurnCount ?? 0;
  const isDeltaMode = priorSynced > 0 && priorSynced < turns.length;
  const activePool = isDeltaMode ? turns.filter((t) => t.index > priorSynced) : turns;

  const lastAssistant = [...activePool].reverse().find((t) => t.role === "assistant") ?? [...turns].reverse().find((t) => t.role === "assistant");
  if (!freezePoint && lastAssistant) {
    freezePoint = cleanLine(lastAssistant.text, 360);
  }

  const firstUser = turns.find((t) => t.role === "user");
  const lastUser = [...activePool].reverse().find((t) => t.role === "user") ?? [...turns].reverse().find((t) => t.role === "user");
  const mustInclude = new Set<number>();
  if (!isDeltaMode && firstUser) mustInclude.add(firstUser.index);
  if (lastUser) mustInclude.add(lastUser.index);
  if (lastAssistant) mustInclude.add(lastAssistant.index);

  const selected = new Map<number, PortableTurn>();
  const selectedShingles: Array<Set<string>> = [];
  let usedTokens = 230;
  let droppedNoiseTurns = 0;
  let dedupedTurns = 0;

  const tryAddTurn = (t: PortableTurn, force = false): boolean => {
    if (selected.has(t.index)) return true;
    if (!force && isNoiseTurn(t)) {
      droppedNoiseTurns += 1;
      return true;
    }
    const maxChars = force ? 820 : 420;
    const clipped = t.text.length > maxChars ? `${t.text.slice(0, maxChars)}…` : t.text;
    const shingles = textShingles(clipped);
    if (!force && shingles.size >= 12 && selectedShingles.some((prev) => jaccardSimilarity(prev, shingles) >= 0.65)) {
      dedupedTurns += 1;
      return true;
    }
    const cost = estimateTokens(clipped) + 10;
    if (!force && usedTokens + cost > tokenBudget) return false;
    selected.set(t.index, { ...t, text: clipped });
    selectedShingles.push(shingles);
    usedTokens += cost;
    return true;
  };

  // 1. Force-keep verbatim anchors (goal + latest ask + freeze-point)
  for (const idx of mustInclude) {
    const found = turns.find((t) => t.index === idx);
    if (found) tryAddTurn(found, true);
  }
  // 2. Fill remaining budget by highest information-density score (instead of naive tail clipping)
  const rankedCandidates = activePool
    .filter((t) => !selected.has(t.index))
    .map((t) => ({ turn: t, score: scoreTurn(t, turns.length) }))
    .sort((a, b) => b.score - a.score);

  for (const cand of rankedCandidates) {
    if (!tryAddTurn(cand.turn, false)) continue;
    if (usedTokens >= tokenBudget - 40) break;
  }

  const includedTurns = Array.from(selected.values()).sort((a, b) => a.index - b.index);
  const omittedIndex: OmittedTurnIndex[] = activePool
    .filter((t) => !selected.has(t.index))
    .map((t) => ({
      index: t.index,
      role: t.role,
      stub: cleanLine(t.text, 72),
    }));

  // Real Git workspace evidence (zero hallucination)
  const git = getGitSnapshot(projectRoot);
  const mergedFiles = Array.from(new Set([...files, ...git.dirtyFiles.map((f) => f.replace(/^[A-Z? ]+/, "").trim())])).slice(0, 12);

  const packetId = `pkt_${crypto.randomBytes(5).toString("hex")}`;
  const archivePath = path.join(getArchiveDir(projectRoot), `${packetId}.json`);
  if (options.persistArchive !== false) {
    const archive: PortableHandoffArchive = {
      packetId,
      createdAt: new Date().toISOString(),
      sourcePlatform: session.platform,
      sourceSessionId: session.sessionId,
      title,
      projectRoot,
      totalTurns: turns.length,
      turns,
    };
    fs.writeFileSync(archivePath, JSON.stringify(archive, null, 2), "utf8");
  }

  const mdLines: string[] = [
    `# Portable Handoff Packet (${session.platform} → ${targetPlatform}${isDeltaMode ? " · 增量 Delta" : ""})`,
    `- **Packet ID**: \`${packetId}\` | **Budget**: ${tokenBudget} tok | **算法**: 去噪 ${droppedNoiseTurns} · 去重 ${dedupedTurns}${isDeltaMode ? ` · 增量 #T${priorSynced + 1}~#T${turns.length}` : ""}`,
    `- **Session**: ${title}`,
    `- **Project**: \`${projectRoot}\` ${git.isGitRepo && git.branch ? `(branch: \`${git.branch}\`)` : ""}`,
  ];
  if (!isDeltaMode) {
    mdLines.push(
      "",
      `## 1. 原始目标与最新指令 (Verbatim)`,
      firstUser ? `- **原始目标 (#T${firstUser.index})**: ${cleanLine(firstUser.text, 300)}` : `- **会话主题**: ${title}`,
    );
    if (lastUser && lastUser.index !== firstUser?.index) {
      mdLines.push(`- **最新要求 (#T${lastUser.index})**: ${cleanLine(lastUser.text, 300)}`);
    }
  } else {
    mdLines.push(
      "",
      `## 1. 增量续传说明`,
      `- 前 ${priorSynced} 轮已同步至 \`${targetPlatform}\`（如需回查可调 \`mesh_read_handoff_turn\`），以下仅附最新增量：`,
    );
  }

  mdLines.push("", `## 2. 精选进展与精确停机断点 (${includedTurns.length}/${turns.length} 轮)`);
  for (const t of includedTurns) {
    if (firstUser && t.index === firstUser.index) continue;
    const roleTag = t.role === "user" ? "用户" : t.role === "assistant" ? session.platform : "系统";
    mdLines.push(`- **[#T${t.index} ${roleTag}]** ${cleanLine(t.text, 360)}`);
  }

  mdLines.push("", `## 3. 实证改动文件与工作区状态`);
  if (mergedFiles.length > 0) {
    mdLines.push(`- 涉及文件: ${mergedFiles.map((f) => `\`${f}\``).join(", ")}`);
  } else {
    mdLines.push(`- 当前工作区无未提交文件改动。`);
  }
  if (git.diffStat.length > 0) {
    mdLines.push(`- Git Diff Stat: ${git.diffStat.slice(0, 4).join(" | ")}`);
  }

  if (omittedIndex.length > 0) {
    mdLines.push(
      "",
      `## 4. 已省略历史按需回查索引 (${omittedIndex.length} 轮，默认 0 Token 占用)`,
      `> 如需查看早期细节，调用 MCP 工具 \`mesh_read_handoff_turn(packetId="${packetId}", turnIndices=[...])\` 即可按需取回原文：`,
    );
    for (const o of omittedIndex.slice(-8)) {
      mdLines.push(`- \`#T${o.index}\` (${o.role}): ${o.stub}`);
    }
    if (omittedIndex.length > 8) {
      mdLines.push(`- …以及更早的 ${omittedIndex.length - 8} 轮（完整存档已落盘）`);
    }
  }

  mdLines.push(
    "",
    `## 5. 接棒指令`,
    `请直接基于以上精确断点继续推进，勿重复扫描已确认文件；完成后可通过 \`mesh_post_delta\` 写回共享记忆以便随时交还给 \`${session.platform}\`。`,
  );

  const markdown = mdLines.join("\n");
  const packetTokens = estimateTokens(markdown);
  const rawEstimatedTokens = Math.max(packetTokens, Math.round(rawBytesTotal / 3.5));
  const compressionPct =
    rawEstimatedTokens > 0
      ? Number(Math.max(0, Math.min(99.99, ((rawEstimatedTokens - packetTokens) / rawEstimatedTokens) * 100)).toFixed(2))
      : 0;

  const oneLinePrompt = `请读取 ${projectRoot}/.agent-mesh/HANDOFF_LATEST.md（Packet ${packetId}，来自 ${session.platform}，共省 ${compressionPct}% Token），直接从停机断点继续完成任务。`;
  const cliLaunchCommand =
    targetPlatform === "codex"
      ? `cd "${projectRoot}" && codex "${oneLinePrompt.replace(/"/g, '\\"')}"`
      : targetPlatform === "claude"
        ? `cd "${projectRoot}" && claude "${oneLinePrompt.replace(/"/g, '\\"')}"`
        : oneLinePrompt;

  return {
    packetId,
    sourcePlatform: session.platform,
    targetPlatform,
    sourceSessionId: session.sessionId,
    title,
    projectRoot,
    mode,
    tokenBudget,
    rawBytesTotal,
    rawEstimatedTokens,
    packetTokens,
    compressionPct,
    isDeltaMode,
    droppedNoiseTurns,
    dedupedTurns,
    totalTurns: turns.length,
    includedTurnIndices: includedTurns.map((t) => t.index),
    omittedIndex,
    modifiedFiles: mergedFiles,
    freezePoint: freezePoint || cleanLine(lastAssistant?.text || title, 260),
    markdown,
    archivePath,
    cliLaunchCommand,
  };
}

/**
 * Deliver a compiled Portable Handoff Packet into ANY target platform:
 * 1. Persists `.agent-mesh/HANDOFF_LATEST.md` + shared blackboard delta + task + message.
 * 2. For Antigravity: opens a fresh conversation seeded with the structured handoff packet (when LS API is available).
 * 3. For Codex / Claude: returns the exact zero-paste resume prompt & ready-to-run CLI launch command.
 */
export async function deliverPortableHandoff(
  packet: PortableHandoffPacket,
  options: { safeDemo?: boolean } = {},
): Promise<{
  deliveredMode: "antigravity_imported" | "handoff_file_ready" | "safe_demo";
  handoffFile?: string;
  antigravityConversationId?: string;
  resumePrompt: string;
  cliLaunchCommand: string;
}> {
  const resumePrompt = `请读取 ${packet.projectRoot}/.agent-mesh/HANDOFF_LATEST.md（Packet ${packet.packetId}，来自 ${packet.sourcePlatform}，压缩率 ${packet.compressionPct}%），直接从停机断点继续推进。`;

  if (options.safeDemo) {
    return {
      deliveredMode: "safe_demo",
      resumePrompt,
      cliLaunchCommand: packet.cliLaunchCommand,
    };
  }

  // 1. Write physical HANDOFF_LATEST.md + shared blackboard
  const safeProjectRoot = fs.existsSync(packet.projectRoot) ? packet.projectRoot : getMeshHome();
  const handoffDir = path.join(safeProjectRoot, ".agent-mesh");
  fs.mkdirSync(handoffDir, { recursive: true });
  const handoffFile = path.join(handoffDir, "HANDOFF_LATEST.md");
  fs.writeFileSync(handoffFile, packet.markdown, "utf8");

  postDelta(packet.projectRoot, {
    kind: "decision",
    title: `便携交接包 ${packet.packetId} (${packet.sourcePlatform} → ${packet.targetPlatform})`,
    summary: packet.freezePoint.slice(0, 280),
    detail: packet.markdown,
    author: packet.sourcePlatform,
    tags: ["portable-handoff", packet.packetId, `from:${packet.sourcePlatform}`, `to:${packet.targetPlatform}`],
    files: packet.modifiedFiles.slice(0, 8),
  });

  upsertTask(packet.projectRoot, {
    title: packet.title.slice(0, 80),
    status: "in_progress",
    owner: packet.targetPlatform,
    summary: `通过便携交接包 ${packet.packetId} 从 ${packet.sourcePlatform} 转交至 ${packet.targetPlatform}（${packet.packetTokens} tokens，省 ${packet.compressionPct}%）`,
    files: packet.modifiedFiles.slice(0, 8),
  });

  postMessage(packet.projectRoot, {
    from: packet.sourcePlatform,
    to: [packet.targetPlatform],
    content: `已生成结构化便携交接包 ${packet.packetId}（含 ${packet.omittedIndex.length} 轮可按需回查索引），请从断点接手继续。`,
  });

  // 2. If target is Antigravity and local LS API is active, directly create the target session seeded with the summary packet
  if (
    packet.targetPlatform === "antigravity" &&
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN
  ) {
    const mirrored = await mirrorSessionToAntigravity(
      {
        dryRun: false,
        fromAgent: packet.sourcePlatform,
        toAgent: "antigravity",
        projectRoot: packet.projectRoot,
        sessionId: packet.sourceSessionId,
        threadId: packet.sourceSessionId,
        threadTitle: packet.title,
        rawBytesTotal: packet.rawBytesTotal,
        rawEstimatedTokens: packet.rawEstimatedTokens,
        capsuleTokens: packet.packetTokens,
        compressionPct: packet.compressionPct,
        importedMemoryIds: [],
        handoffPointerFile: handoffFile,
        freezePoint: packet.freezePoint,
        userDirectives: [],
        milestonesSummary: [],
        recentModifiedFiles: packet.modifiedFiles,
        capsulePreview: packet.markdown,
        resumePromptForTarget: packet.markdown,
        returnPromptForOrigin: resumePrompt,
      },
      { titleOverride: packet.title, pin: true, model: "pro" },
    );

    return {
      deliveredMode: "antigravity_imported",
      handoffFile,
      antigravityConversationId: mirrored.conversationId,
      resumePrompt,
      cliLaunchCommand: packet.cliLaunchCommand,
    };
  }

  return {
    deliveredMode: "handoff_file_ready",
    handoffFile,
    resumePrompt,
    cliLaunchCommand: packet.cliLaunchCommand,
  };
}

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function detectCliBinary(name: "codex" | "claude"): string | null {
  const locator = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(locator, [name], { encoding: "utf8" });
  if (res.status === 0 && res.stdout.trim()) {
    return res.stdout.trim().split(/\r?\n/)[0].trim();
  }
  if (name === "claude" && process.platform !== "win32") {
    const nvmBin = path.join(os.homedir(), ".nvm", "versions", "node");
    if (fs.existsSync(nvmBin)) {
      for (const ver of fs.readdirSync(nvmBin).sort().reverse()) {
        const cand = path.join(nvmBin, ver, "bin", "claude");
        if (fs.existsSync(cand)) return cand;
      }
    }
  }
  if (name === "codex") {
    // Auto-discover official OpenAI Codex CLI bundled inside VS Code / Cursor chatgpt extension (macOS, Linux, Windows)
    const extRoots = [
      path.join(os.homedir(), ".vscode", "extensions"),
      path.join(os.homedir(), ".cursor", "extensions"),
    ];
    const isWin = process.platform === "win32";
    const binName = isWin ? "codex.exe" : "codex";
    const archDirs =
      process.platform === "darwin"
        ? process.arch === "arm64"
          ? ["macos-aarch64", "darwin-arm64"]
          : ["macos-x86_64", "darwin-x64"]
        : process.platform === "linux"
          ? process.arch === "arm64"
            ? ["linux-aarch64", "linux-arm64"]
            : ["linux-x86_64", "linux-x64"]
          : process.arch === "arm64"
            ? ["windows-aarch64", "win32-arm64"]
            : ["windows-x86_64", "win32-x64"];
    for (const root of extRoots) {
      if (!fs.existsSync(root)) continue;
      const dirs = fs
        .readdirSync(root)
        .filter((d) => d.startsWith("openai.chatgpt-"))
        .sort()
        .reverse();
      for (const d of dirs) {
        for (const arch of archDirs) {
          const cand = path.join(root, d, "bin", arch, binName);
          if (fs.existsSync(cand)) return cand;
        }
      }
    }
  }
  return null;
}

export function detectCodexAppName(): string | null {
  if (process.platform !== "darwin") return null;
  // Never auto-launch third-party wrappers like Codex++; only official Codex or host IDE
  const candidates = ["Codex", "Visual Studio Code", "Cursor"];
  for (const name of candidates) {
    if (fs.existsSync(`/Applications/${name}.app`) || fs.existsSync(path.join(os.homedir(), "Applications", `${name}.app`))) {
      return name;
    }
  }
  return null;
}

export function copyToClipboard(text: string): boolean {
  if (process.platform === "darwin") {
    return spawnSync("pbcopy", [], { input: text, encoding: "utf8" }).status === 0;
  }
  if (process.platform === "win32") {
    return spawnSync("clip", [], { input: text, encoding: "utf8" }).status === 0;
  }
  // Linux: try Wayland wl-copy, then X11 xclip / xsel
  for (const [cmd, args] of [
    ["wl-copy", []],
    ["xclip", ["-selection", "clipboard"]],
    ["xsel", ["--clipboard", "--input"]],
  ] as const) {
    const r = spawnSync(cmd, [...args], { input: text, encoding: "utf8" });
    if (r.status === 0) return true;
  }
  return false;
}

export function copyToClipboardMac(text: string): boolean {
  return copyToClipboard(text);
}

export function openMacApp(appName: string): boolean {
  if (process.platform !== "darwin") return false;
  const r = spawnSync("open", ["-a", appName], { encoding: "utf8" });
  return r.status === 0;
}

export function launchInMacTerminal(projectRoot: string, commandLine: string): boolean {
  if (process.platform !== "darwin") return false;
  const dir = path.join(getMeshHome(), "launchers");
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, `open-${Date.now().toString(36)}.sh`);
  const safeRoot = fs.existsSync(projectRoot) ? projectRoot : os.homedir();
  const body = `#!/bin/zsh\ncd ${shellQuote(safeRoot)}\n${commandLine}\n`;
  fs.writeFileSync(scriptPath, body, { mode: 0o700 });
  const r = spawnSync("osascript", [
    "-e",
    'tell application "Terminal" to activate',
    "-e",
    `tell application "Terminal" to do script ${JSON.stringify(scriptPath)}`,
  ]);
  return r.status === 0;
}

export interface OpenSessionResult {
  ok: boolean;
  samePlatform: boolean;
  sourcePlatform: SessionPlatform;
  targetPlatform: SessionPlatform;
  title: string;
  launched: boolean;
  actionSummary: string;
  clipboardCopied?: boolean;
  antigravityConversationId?: string;
  handoffFile?: string;
  cliLaunchCommand?: string;
  resumePrompt?: string;
  compressionPct?: number;
  packetTokens?: number;
  totalTurns?: number;
  packetId?: string;
  isDeltaMode?: boolean;
  droppedNoiseTurns?: number;
  dedupedTurns?: number;
  /** Native scrollback hydration telemetry (L1 verbatim + L2 distant summary) */
  hydratedSessionId?: string;
  l1VerbatimCount?: number;
  l2DistantCount?: number;
  receipt?: HydrationProofReceipt;
}

/**
 * 1-click "Open ANY session in Codex / Antigravity / Claude Code":
 * - Same platform: resumes directly in native app / CLI.
 * - Cross platform: compiles budgeted Portable Handoff Packet (0-token, omitted-turn recall),
 *   writes HANDOFF_LATEST.md, and opens the target app/CLI cleanly.
 */
export async function openSessionInTarget(options: {
  session: DiscoveredSession;
  targetPlatform: SessionPlatform;
  tokenBudget?: number;
  editedMarkdown?: string;
  safeDemo?: boolean;
  dryRun?: boolean;
}): Promise<OpenSessionResult> {
  const { session, targetPlatform, safeDemo, dryRun } = options;
  const title = session.threadTitle || path.basename(session.projectRoot) || session.sessionId.slice(0, 8);
  const samePlatform = session.platform === targetPlatform;
  const allowLaunch = !safeDemo && !dryRun && process.platform === "darwin";

  // Case A: Re-open directly in the SAME native platform
  if (samePlatform) {
    if (targetPlatform === "antigravity") {
      const launched = allowLaunch ? openMacApp("Antigravity") : false;
      return {
        ok: true,
        samePlatform: true,
        sourcePlatform: session.platform,
        targetPlatform,
        title,
        launched,
        antigravityConversationId: session.sessionId,
        actionSummary: launched
          ? `已切到 Antigravity，可直接继续原会话「${title}」。`
          : `原会话位于 Antigravity（ID: ${session.sessionId.slice(0, 8)}）。`,
      };
    }

    if (targetPlatform === "claude") {
      const claudeBin = detectCliBinary("claude") || "claude";
      const cmd = `${shellQuote(claudeBin)} --resume ${shellQuote(session.sessionId)}`;
      const launched = allowLaunch ? launchInMacTerminal(session.projectRoot, cmd) : false;
      return {
        ok: true,
        samePlatform: true,
        sourcePlatform: session.platform,
        targetPlatform,
        title,
        launched,
        cliLaunchCommand: `cd ${shellQuote(session.projectRoot)} && claude --resume ${shellQuote(session.sessionId)}`,
        actionSummary: launched
          ? `已在终端用 Claude Code 恢复原会话「${title}」。`
          : `可用命令恢复 Claude Code 会话：claude --resume ${session.sessionId}`,
      };
    }

    // codex -> codex
    const codexBin = detectCliBinary("codex");
    if (codexBin) {
      const cmd = `${shellQuote(codexBin)} resume ${shellQuote(session.threadId || session.sessionId)}`;
      const launched = allowLaunch ? launchInMacTerminal(session.projectRoot, cmd) : false;
      return {
        ok: true,
        samePlatform: true,
        sourcePlatform: session.platform,
        targetPlatform,
        title,
        launched,
        cliLaunchCommand: `cd ${shellQuote(session.projectRoot)} && codex resume ${shellQuote(session.threadId || session.sessionId)}`,
        actionSummary: launched
          ? `已在终端用 Codex CLI 恢复原会话「${title}」。`
          : `可用命令恢复 Codex 会话。`,
      };
    }
    const codexApp = detectCodexAppName() || "Visual Studio Code";
    const launched = allowLaunch ? openMacApp(codexApp) : false;
    return {
      ok: true,
      samePlatform: true,
      sourcePlatform: session.platform,
      targetPlatform,
      title,
      launched,
      actionSummary: launched
        ? `已唤起 ${codexApp}，在侧栏点击「${title}」即可继续。`
        : `原会话位于 Codex（${title}）。`,
    };
  }

  // Case B: Cross-platform — 4-Tier Memory Snapshot (L0 MEMORY.md + L1 Verbatim Tail + L2 Distant Summary + L3 Archive)
  const snapshot = buildTieredMemorySnapshot({
    session,
    targetPlatform,
    recentVerbatimTurns: 8,
    distantSummaryBudget: options.tokenBudget ?? 1000,
    persistFiles: !safeDemo && !dryRun,
  });

  const packet = compilePortableHandoff({
    session,
    targetPlatform,
    tokenBudget: options.tokenBudget ?? 1200,
    persistArchive: !safeDemo && !dryRun,
  });
  if (options.editedMarkdown?.trim()) {
    packet.markdown = options.editedMarkdown.trim();
  } else if (targetPlatform === "antigravity") {
    // Antigravity receives L2 distant summary + L1 verbatim recent turns cleanly formatted
    packet.markdown = formatAntigravityHydratedSeed(snapshot);
  }

  const delivery = await deliverPortableHandoff(packet, { safeDemo: Boolean(safeDemo || dryRun) });

  if (targetPlatform === "antigravity") {
    const launched = allowLaunch ? openMacApp("Antigravity") : false;
    const receipt = verifyHydrationReceipt({
      snapshot,
      mode: delivery.deliveredMode === "antigravity_imported" ? "api_seeded" : "preview_only",
      artifactPath: delivery.handoffFile,
      nativeTarget: "antigravity",
      honestCaveat:
        delivery.deliveredMode === "antigravity_imported"
          ? "Antigravity 官方接口仅开放首轮注入，已将 L2 远期摘要 + 最近 8 轮 L1 完整原文实录嵌入新会话首轮并置顶。"
          : "当前为演示/离线预演模式，未修改本地磁盘或 Antigravity 侧栏。",
    });
    return {
      ok: true,
      samePlatform: false,
      sourcePlatform: session.platform,
      targetPlatform,
      title,
      launched,
      antigravityConversationId: delivery.antigravityConversationId,
      hydratedSessionId: delivery.antigravityConversationId,
      handoffFile: delivery.handoffFile,
      resumePrompt: delivery.resumePrompt,
      compressionPct: snapshot.compressionPct,
      packetTokens: snapshot.totalInjectedTokens,
      totalTurns: snapshot.totalTurns,
      packetId: snapshot.packetId,
      isDeltaMode: packet.isDeltaMode,
      droppedNoiseTurns: snapshot.droppedNoiseTurns,
      dedupedTurns: snapshot.dedupedTurns,
      l1VerbatimCount: snapshot.l1VerbatimTurns.length,
      l2DistantCount: snapshot.l2DistantTurnCount,
      receipt,
      actionSummary:
        delivery.deliveredMode === "antigravity_imported"
          ? `已核验还原至 Antigravity（L1 原文 ${receipt.l1ExactMatchPct}% 一致 · 省 ${snapshot.compressionPct}%），并置顶切至前台。`
          : `已生成四层交接核验预演（最近 ${snapshot.l1VerbatimTurns.length} 轮原样 + 远期 ${snapshot.l2DistantTurnCount} 轮摘要 · 省 ${snapshot.compressionPct}%）。`,
    };
  }

  if (targetPlatform === "claude") {
    const claudeBin = detectCliBinary("claude");
    const priorClaude = findThreadBinding(session.sessionId, "claude");
    let hydratedSessionId = priorClaude?.sessionId;
    let hydratedPath: string | undefined = delivery.handoffFile;
    let launched = false;
    let launchCmd = delivery.cliLaunchCommand;

    if (!safeDemo && !dryRun && !priorClaude?.sessionId) {
      const hydrated = hydrateClaudeSession(snapshot);
      hydratedSessionId = hydrated.claudeSessionId;
      hydratedPath = hydrated.jsonlPath;
      launchCmd = `cd ${shellQuote(snapshot.projectRoot)} && claude --resume ${shellQuote(hydratedSessionId)}`;
    }
    if (allowLaunch && claudeBin) {
      const cmd = hydratedSessionId
        ? priorClaude?.sessionId
          ? `${shellQuote(claudeBin)} --resume ${shellQuote(hydratedSessionId)} ${shellQuote(delivery.resumePrompt)}`
          : `${shellQuote(claudeBin)} --resume ${shellQuote(hydratedSessionId)}`
        : `${shellQuote(claudeBin)} ${shellQuote(delivery.resumePrompt)}`;
      launched = launchInMacTerminal(snapshot.projectRoot, cmd);
    }
    const copied = !safeDemo && !dryRun ? copyToClipboard(launched ? delivery.resumePrompt : launchCmd) : false;
    const receipt = verifyHydrationReceipt({
      snapshot,
      mode: !safeDemo && !dryRun ? "native_hydrated" : "preview_only",
      artifactPath: hydratedPath,
      nativeTarget: "claude",
      honestCaveat:
        safeDemo || dryRun
          ? "当前为安全演示/预演模式，未写入本机 ~/.claude/projects。"
          : undefined,
    });
    return {
      ok: true,
      samePlatform: false,
      sourcePlatform: session.platform,
      targetPlatform,
      title,
      launched,
      clipboardCopied: copied,
      hydratedSessionId,
      handoffFile: delivery.handoffFile,
      resumePrompt: delivery.resumePrompt,
      cliLaunchCommand: launchCmd,
      compressionPct: snapshot.compressionPct,
      packetTokens: snapshot.totalInjectedTokens,
      totalTurns: snapshot.totalTurns,
      packetId: snapshot.packetId,
      isDeltaMode: packet.isDeltaMode,
      droppedNoiseTurns: snapshot.droppedNoiseTurns,
      dedupedTurns: snapshot.dedupedTurns,
      l1VerbatimCount: snapshot.l1VerbatimTurns.length,
      l2DistantCount: snapshot.l2DistantTurnCount,
      receipt,
      actionSummary: launched
        ? `已核验写入 Claude 原生历史（L1 原文 ${receipt.l1ExactMatchPct}% 一致 · 省 ${snapshot.compressionPct}%），往上划即见最近 ${snapshot.l1VerbatimTurns.length} 轮原样对话。`
        : `已生成四层 Claude 核验预演（L1 最近 ${snapshot.l1VerbatimTurns.length} 轮原样 + 远期 ${snapshot.l2DistantTurnCount} 轮摘要 · 省 ${snapshot.compressionPct}%）。`,
    };
  }

  // Cross-platform -> codex: synthesize NATIVE Codex rollout JSONL + launch official `codex resume <id>`!
  const codexBin = detectCliBinary("codex");
  const priorCodex = findThreadBinding(session.sessionId, "codex");
  let hydratedSessionId = priorCodex?.sessionId;
  let hydratedPath: string | undefined = delivery.handoffFile;
  let launched = false;
  let clipboardCopied = false;
  let launchCmd = delivery.cliLaunchCommand;

  if (!safeDemo && !dryRun && !priorCodex?.sessionId) {
    const hydrated = hydrateCodexRollout(snapshot);
    hydratedSessionId = hydrated.codexSessionId;
    hydratedPath = hydrated.rolloutPath;
    launchCmd = `cd ${shellQuote(snapshot.projectRoot)} && codex resume ${shellQuote(hydratedSessionId)}`;
  }

  if (!safeDemo && !dryRun) {
    clipboardCopied = copyToClipboard(allowLaunch ? delivery.resumePrompt : launchCmd);
  }
  if (allowLaunch) {
    if (codexBin) {
      const cmd = hydratedSessionId
        ? priorCodex?.sessionId
          ? `${shellQuote(codexBin)} resume ${shellQuote(hydratedSessionId)} ${shellQuote(delivery.resumePrompt)}`
          : `${shellQuote(codexBin)} resume ${shellQuote(hydratedSessionId)}`
        : `${shellQuote(codexBin)} ${shellQuote(delivery.resumePrompt)}`;
      launched = launchInMacTerminal(snapshot.projectRoot, cmd);
    } else {
      const codexApp = detectCodexAppName() || "Visual Studio Code";
      launched = openMacApp(codexApp);
    }
  }
  const receipt = verifyHydrationReceipt({
    snapshot,
    mode: !safeDemo && !dryRun ? "native_hydrated" : "preview_only",
    artifactPath: hydratedPath,
    nativeTarget: "codex",
    honestCaveat:
      safeDemo || dryRun
        ? "当前为安全演示/预演模式，未写入本机 ~/.codex/sessions。"
        : "若在 VS Code Codex 侧栏查看，如未即时刷新可点一次侧栏刷新按钮或直接在终端恢复窗口继续。",
  });
  return {
    ok: true,
    samePlatform: false,
    sourcePlatform: session.platform,
    targetPlatform,
    title,
    launched,
    clipboardCopied,
    hydratedSessionId,
    handoffFile: delivery.handoffFile,
    resumePrompt: delivery.resumePrompt,
    cliLaunchCommand: launchCmd,
    compressionPct: snapshot.compressionPct,
    packetTokens: snapshot.totalInjectedTokens,
    totalTurns: snapshot.totalTurns,
    packetId: snapshot.packetId,
    isDeltaMode: packet.isDeltaMode,
    droppedNoiseTurns: snapshot.droppedNoiseTurns,
    dedupedTurns: snapshot.dedupedTurns,
    l1VerbatimCount: snapshot.l1VerbatimTurns.length,
    l2DistantCount: snapshot.l2DistantTurnCount,
    receipt,
    actionSummary: launched
      ? codexBin
        ? `已核验写入 Codex 原生历史（L1 原文 ${receipt.l1ExactMatchPct}% 一致 · 省 ${snapshot.compressionPct}%），往上划即见最近 ${snapshot.l1VerbatimTurns.length} 轮原样对话。`
        : `已生成 Codex 原生历史（L1 原文 ${receipt.l1ExactMatchPct}% 一致 · 省 ${snapshot.compressionPct}%）并切至 ${detectCodexAppName() || "Visual Studio Code"}。`
      : `已生成四层 Codex 核验预演（最近 ${snapshot.l1VerbatimTurns.length} 轮原样 + 远期 ${snapshot.l2DistantTurnCount} 轮摘要 · 省 ${snapshot.compressionPct}%）。`,
  };
}
