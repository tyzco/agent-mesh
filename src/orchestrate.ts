import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getGitSnapshot, createTaskWorktree } from "./git.js";
import {
  copyToClipboardMac,
  detectCliBinary,
  detectCodexAppName,
  launchInMacTerminal,
  openMacApp,
  shellQuote,
} from "./portable-handoff.js";
import { isInCooldown } from "./router.js";
import { mirrorSessionToAntigravity, type RescueImportResult, type SessionPlatform } from "./session-bridge.js";
import { getQuotaForAgent, loadGlobalConfig, postDelta, upsertTask } from "./store.js";
import { bindThread } from "./threads.js";

export type LaneRole = "backend" | "frontend" | "verify";

export interface LanePlan {
  role: LaneRole;
  label: string;
  platform: SessionPlatform;
  reason: string;
  taskId?: string;
  branch?: string;
  worktreePath?: string;
  briefFile?: string;
  launched: boolean;
  note: string;
}

const ROLE_LABEL: Record<LaneRole, string> = {
  backend: "后端 / 核心逻辑",
  frontend: "前端 / 页面",
  verify: "设计验收 / 联调",
};

/** Soft preference only — aligned with /api/smart-route, swapped automatically when cooling down. */
const PREFERRED: Record<LaneRole, SessionPlatform> = {
  backend: "claude",
  frontend: "antigravity",
  verify: "codex",
};

const ALL_PLATFORMS: SessionPlatform[] = ["claude", "codex", "antigravity"];

export function detectRequestedParticipants(query: string, explicit?: SessionPlatform[]): SessionPlatform[] {
  if (explicit && explicit.length > 0) {
    return Array.from(new Set(explicit.filter((p): p is SessionPlatform => ALL_PLATFORMS.includes(p))));
  }
  const q = query.toLowerCase();
  const mentioned: SessionPlatform[] = [];
  if (/codex/.test(q)) mentioned.push("codex");
  if (/antigravity|agy/.test(q)) mentioned.push("antigravity");
  if (/claude/.test(q)) mentioned.push("claude");
  // If user explicitly named 2 platforms (e.g. "联合 Antigravity 和 Codex"), honor that subset
  return mentioned.length === 2 ? mentioned : ALL_PLATFORMS;
}

export function planLanes(query: string, maxLanes = 3): LaneRole[] {
  const q = query.toLowerCase();
  const back = /后端|接口|api|数据库|服务|逻辑|算法|脚本|修复|bug/.test(q);
  const front = /前端|页面|界面|ui|样式|组件|交互|视觉/.test(q);
  const verify = /设计|验收|测试|联调|审查|review|体验/.test(q);
  const roles: LaneRole[] = [];
  if (back || (!front && !verify)) roles.push("backend");
  if (front || (!back && !verify)) roles.push("frontend");
  roles.push("verify"); // always keep one reviewer lane
  if (roles.length < 2) roles.unshift("backend");
  const deduped = Array.from(new Set(roles));
  return maxLanes < deduped.length ? deduped.slice(0, maxLanes) : deduped;
}

function pickPlatform(
  role: LaneRole,
  used: Set<SessionPlatform>,
  allowed: SessionPlatform[],
): { platform: SessionPlatform; reason: string } {
  const config = loadGlobalConfig();
  const cooling = (id: string): boolean => isInCooldown(getQuotaForAgent(config, id).cooldownUntil);
  const pref = PREFERRED[role];
  if (allowed.includes(pref) && !used.has(pref) && !cooling(pref)) {
    return { platform: pref, reason: "按特长推荐，可手动改派" };
  }
  const roleOrder: SessionPlatform[] =
    role === "frontend"
      ? ["antigravity", "codex", "claude"]
      : role === "backend"
        ? ["claude", "codex", "antigravity"]
        : ["codex", "antigravity", "claude"];
  const alt = roleOrder.find((p) => allowed.includes(p) && !used.has(p) && !cooling(p));
  if (alt) return { platform: alt, reason: allowed.includes(pref) ? `${pref} 额度冷却/已占用，自动改派` : "按指定协同双端分配" };
  const fallback = allowed.find((p) => !used.has(p)) ?? allowed[0] ?? pref;
  return { platform: fallback, reason: "平台均繁忙，按可用平台分配" };
}

function buildBrief(args: {
  title: string;
  goal: string;
  role: LaneRole;
  platform: SessionPlatform;
  projectRoot: string;
  workdir: string;
  branch?: string;
  others: string[];
}): string {
  return [
    `# 协同任务「${args.title}」· 你的泳道：${ROLE_LABEL[args.role]}`,
    `- 你是：${args.platform}；项目：\`${args.projectRoot}\``,
    `- 总目标：${args.goal}`,
    args.branch ? `- 只在你自己的分支/目录工作：\`${args.branch}\` @ \`${args.workdir}\`（不要改别人的分支）` : `- 本泳道只读主分支，产出建议与验收结论。`,
    `- 其他泳道：${args.others.join("；")}`,
    "",
    "## 规则",
    "1. 开工先用 MCP `mesh_get_capsule` 读取共享记忆与「接口契约」。",
    "2. 接口/字段/路由有任何变化，先用 `mesh_post_delta`（kind=contract）更新契约，再改代码。",
    "3. 完成阶段性进展用 `mesh_post_delta` 写回，便于任何平台接手；需要早期细节用 `mesh_read_handoff_turn`。",
    "4. 不要把长聊天贴给别的泳道，只写结论与文件路径。",
  ].join("\n");
}

export interface OrchestrateResult {
  title: string;
  goal: string;
  lanes: LanePlan[];
  contractMemoryId: string;
  handoffFile?: string;
  dryRun: boolean;
}

export async function orchestrateThread(options: {
  origin: { sessionId: string; platform: SessionPlatform; title: string; projectRoot: string };
  query: string;
  participants?: SessionPlatform[];
  dryRun?: boolean;
  safeDemo?: boolean;
}): Promise<OrchestrateResult> {
  const { origin, query } = options;
  const dry = Boolean(options.dryRun || options.safeDemo);
  const projectRoot = origin.projectRoot && fs.existsSync(origin.projectRoot) ? origin.projectRoot : process.cwd();
  const allowed = detectRequestedParticipants(query, options.participants);
  const roles = planLanes(query, allowed.length);
  const used = new Set<SessionPlatform>();
  const lanes: LanePlan[] = [];
  const git = getGitSnapshot(projectRoot);
  const canWrite = !dry;

  if (canWrite) {
    postDelta(projectRoot, {
      kind: "goal",
      title: `协同目标：${origin.title}`,
      summary: query.slice(0, 280),
      author: "user",
      tags: ["orchestrate"],
      files: [],
    });
  }
  const contract = canWrite
    ? postDelta(projectRoot, {
        kind: "contract",
        title: "协同接口契约（开工前先补全）",
        summary: `目标：${query.slice(0, 160)}。各泳道开工前先在此写明接口/字段/路由，再各自实现。`,
        author: "mesh",
        tags: ["orchestrate", "contract"],
        files: [],
      })
    : { id: "dry-run" };

  for (const role of roles) {
    const pick = pickPlatform(role, used, allowed);
    used.add(pick.platform);
    lanes.push({ role, label: ROLE_LABEL[role], platform: pick.platform, reason: pick.reason, launched: false, note: "" });
  }

  const labels = lanes.map((l) => `${l.platform} 负责${l.label}`);
  for (const lane of lanes) {
    if (!canWrite) {
      lane.note = "预演：未创建分支、未拉起客户端";
      continue;
    }
    const task = upsertTask(projectRoot, {
      title: `[协同] ${lane.label} · ${origin.title}`.slice(0, 80),
      status: "in_progress",
      owner: lane.platform,
      summary: `${query.slice(0, 160)}（${lane.reason}）`,
      requestedCapability: lane.role,
    });
    lane.taskId = task.id;
    let workdir = projectRoot;
    if (lane.role !== "verify" && git.isGitRepo) {
      try {
        const wt = createTaskWorktree(projectRoot, task.id);
        lane.branch = wt.branchName;
        lane.worktreePath = wt.worktreePath;
        workdir = wt.worktreePath;
        upsertTask(projectRoot, {
          id: task.id,
          title: task.title,
          status: "in_progress",
          owner: lane.platform,
          summary: task.summary,
          worktreePath: wt.worktreePath,
          worktreeBranch: wt.branchName,
        });
      } catch (err) {
        lane.note = `分支创建失败，改在主目录工作：${err instanceof Error ? err.message.slice(0, 60) : ""}`;
      }
    }
    const brief = buildBrief({
      title: origin.title,
      goal: query,
      role: lane.role,
      platform: lane.platform,
      projectRoot,
      workdir,
      branch: lane.branch,
      others: labels.filter((l) => !l.startsWith(lane.platform)),
    });
    const lanesDir = path.join(projectRoot, ".agent-mesh", "lanes");
    fs.mkdirSync(lanesDir, { recursive: true });
    lane.briefFile = path.join(lanesDir, `${lane.role}.md`);
    fs.writeFileSync(lane.briefFile, brief, "utf8");

    const prompt = `请先读取 ${lane.briefFile}，按其中你的泳道角色开始工作。`;
    if (process.platform !== "darwin") {
      lane.note ||= "非 macOS：简报已写入，请手动打开对应客户端并粘贴口令";
      continue;
    }
    if (lane.platform === "claude") {
      const bin = detectCliBinary("claude");
      if (bin) {
        lane.launched = launchInMacTerminal(workdir, `${shellQuote(bin)} ${shellQuote(prompt)}`);
        lane.note ||= lane.launched ? "已在终端拉起 Claude Code" : "终端拉起失败，请手动运行";
      } else lane.note ||= "未找到 claude 命令行";
    } else if (lane.platform === "antigravity") {
      if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
        try {
          const rescue = {
            dryRun: false,
            fromAgent: "mesh",
            toAgent: "antigravity",
            projectRoot: workdir,
            sessionId: origin.sessionId,
            threadId: origin.sessionId,
            threadTitle: `[协同] ${lane.label} · ${origin.title}`.slice(0, 60),
            rawBytesTotal: 0,
            rawEstimatedTokens: 0,
            capsuleTokens: brief.length / 3,
            compressionPct: 0,
            importedMemoryIds: [],
            freezePoint: brief,
            userDirectives: [query],
            milestonesSummary: [],
            recentModifiedFiles: [],
            capsulePreview: brief,
            resumePromptForTarget: brief,
            returnPromptForOrigin: prompt,
          } as unknown as RescueImportResult;
          const mirrored = await mirrorSessionToAntigravity(rescue, { pin: true, model: "pro" });
          lane.launched = true;
          lane.note ||= `已在 Antigravity 新建会话（${mirrored.title}）`;
        } catch (err) {
          openMacApp("Antigravity");
          lane.note ||= `已唤起 Antigravity，会话创建失败：${err instanceof Error ? err.message.slice(0, 50) : ""}`;
        }
      } else {
        lane.launched = openMacApp("Antigravity");
        lane.note ||= "已唤起 Antigravity，请在其中粘贴口令（当前未取得自动建会话权限）";
        copyToClipboardMac(prompt);
      }
    } else {
      const bin = detectCliBinary("codex");
      if (bin) {
        lane.launched = launchInMacTerminal(workdir, `${shellQuote(bin)} ${shellQuote(prompt)}`);
        lane.note ||= "已用官方 Codex CLI 在终端拉起";
      } else {
        copyToClipboardMac(prompt);
        const app = detectCodexAppName() || "Visual Studio Code";
        lane.launched = openMacApp(app);
        lane.note ||= `已切至 ${app} 并复制口令，按 ⌘V 回车开工`;
      }
    }
  }

  bindThread(
    origin,
    allowed.map((p) => ({ platform: p })),
    { orchestrated: true },
  );

  let handoffFile: string | undefined;
  if (canWrite) {
    handoffFile = path.join(projectRoot, ".agent-mesh", "HANDOFF_LATEST.md");
    const md = [
      `# 协同会话：${origin.title}`,
      `- 目标：${query}`,
      `- 项目：\`${projectRoot}\``,
      "",
      "## 泳道分工",
      ...lanes.map((l) => `- **${l.platform}** · ${l.label}${l.branch ? ` · 分支 \`${l.branch}\`` : ""}（${l.reason}）`),
      "",
      "详细简报见 `.agent-mesh/lanes/*.md`；共享记忆见 MCP `mesh_get_capsule`。",
    ].join("\n");
    fs.writeFileSync(handoffFile, md, "utf8");
  }

  void os;
  return { title: origin.title, goal: query, lanes, contractMemoryId: contract.id, handoffFile, dryRun: dry };
}
