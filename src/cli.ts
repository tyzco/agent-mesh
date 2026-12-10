#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCapsule } from "./capsule.js";
import { collaborate } from "./collaboration.js";
import { getGitSnapshot } from "./git.js";
import { installMcpClients, runDoctor, type ClientTarget } from "./installer.js";
import { startStdioMcpServer } from "./mcp-server.js";
import { dispatchTask } from "./router.js";
import {
  discoverCodexSessions,
  extractCodexSession,
  importSessionToBlackboard,
  mirrorSessionToAntigravity,
} from "./session-bridge.js";
import { loadBlackboard, loadGlobalConfig } from "./store.js";
import { startUiServer } from "./ui-server.js";

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function printHelp(): void {
  console.log(`agent-mesh v0.1.0 — Cross-agent MCP context bridge & capability/quota router

Usage:
  agent-mesh serve [--project <dir>]                  Start the MCP server over stdio
  agent-mesh ui [--host 127.0.0.1] [--port 4310] [--token <secret>] [--safe-demo] [--project <dir>]
                                                      Launch the visual multi-agent dashboard
  agent-mesh install [--client claude|codex|antigravity|all] [--dry-run]
                                                      Register agent-mesh MCP into client configs
  agent-mesh collaborate [--project <dir>] [--input <json-file>]
                                                      Manage collaboration; reads JSON from stdin by default
  agent-mesh doctor                                   Check local CLIs & MCP registrations
  agent-mesh capsule [--project <dir>] [--focus <q>]  Preview the low-token Context Capsule
  agent-mesh status [--project <dir>]                 Show blackboard summary & quota status
  agent-mesh dispatch --title <t> --prompt <p> [--agent <id>] [--cap <tag>] [--dry-run]
                                                      Route & dispatch a subtask to an agent CLI
  agent-mesh rescue [--list] [--file <jsonl>] [--project <dir>] [--to antigravity] [--dry-run] [--write-pointer]
                                                      Zero-token rescue of an exhausted Codex session into shared blackboard
  agent-mesh mirror [--project <dir>] [--file <jsonl>] [--title <name>] [--model pro|flash]
                                                      Rescue Codex session AND create an identically-titled Antigravity conversation
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "serve") {
    const project = parseFlag(args, "--project");
    await startStdioMcpServer(project);
    return;
  }

  if (cmd === "ui") {
    const project = parseFlag(args, "--project") ?? process.cwd();
    const port = Number(parseFlag(args, "--port") ?? "4310");
    const host = parseFlag(args, "--host") ?? "127.0.0.1";
    const token = parseFlag(args, "--token");
    const safeDemo = hasFlag(args, "--safe-demo") ? true : undefined;
    const running = await startUiServer({ port, host, defaultProjectRoot: project, token, safeDemo });
    console.log(`agent-mesh dashboard running at ${running.url}`);
    console.log(`default project: ${path.resolve(project)}`);
    if (running.authToken) {
      console.log(`auth gate: ENABLED (token=${running.authToken})`);
    }
    if (running.safeDemo) {
      console.log(`mode: SAFE DEMO (read/simulate/handoff enabled; host CLI exec disabled)`);
    }
    return;
  }

  if (cmd === "doctor") {
    const report = runDoctor();
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "install") {
    const target = parseFlag(args, "--client") ?? "all";
    const dryRun = hasFlag(args, "--dry-run");
    const valid: ClientTarget[] = ["claude", "codex", "antigravity"];
    const clients: ClientTarget[] =
      target === "all"
        ? valid
        : valid.includes(target as ClientTarget)
          ? [target as ClientTarget]
          : (() => {
              throw new Error(`Unknown client "${target}". Use claude, codex, antigravity, or all.`);
            })();

    const selfPath = fileURLToPath(import.meta.url);
    const results = installMcpClients({ clients, cliEntryPath: selfPath, dryRun });
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  if (cmd === "capsule") {
    const project = path.resolve(parseFlag(args, "--project") ?? process.cwd());
    const focus = parseFlag(args, "--focus");
    const maxTokensRaw = parseFlag(args, "--max-tokens");
    const maxTokens = maxTokensRaw ? Number(maxTokensRaw) : undefined;
    const state = loadBlackboard(project);
    const git = getGitSnapshot(project);
    const capsule = buildCapsule(state, git, { focus, maxTokens });
    console.log(capsule.text);
    console.log(`\n[estimatedTokens=${capsule.estimatedTokens}, included=${capsule.includedMemoryIds.length}, omitted=${capsule.omittedMemoryCount}]`);
    return;
  }

  if (cmd === "status") {
    const project = path.resolve(parseFlag(args, "--project") ?? process.cwd());
    const state = loadBlackboard(project);
    const config = loadGlobalConfig();
    console.log(
      JSON.stringify(
        {
          projectId: state.projectId,
          projectRoot: state.projectRoot,
          goal: state.goal,
          constraintsCount: state.constraints.length,
          memoriesCount: state.memories.length,
          tasks: state.tasks,
          quota: config.quota,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "collaborate") {
    const root = parseFlag(args, "--project") ?? process.cwd();
    const input = fs.readFileSync(parseFlag(args, "--input") ?? 0, "utf8");
    console.log(JSON.stringify(await collaborate(root, JSON.parse(input)), null, 2));
    return;
  }

  if (cmd === "dispatch") {
    const project = path.resolve(parseFlag(args, "--project") ?? process.cwd());
    const taskTitle = parseFlag(args, "--title") ?? "Ad-hoc subtask";
    const prompt = parseFlag(args, "--prompt");
    if (!prompt) {
      throw new Error("Missing required --prompt <text> for dispatch.");
    }
    const result = await dispatchTask({
      projectRoot: project,
      taskTitle,
      prompt,
      targetAgent: parseFlag(args, "--agent"),
      capability: parseFlag(args, "--cap"),
      useWorktree: hasFlag(args, "--worktree"),
      dryRun: hasFlag(args, "--dry-run"),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === "rescue") {
    const projectFilter = parseFlag(args, "--project");
    if (hasFlag(args, "--list")) {
      const sessions = discoverCodexSessions({ projectRoot: projectFilter, limit: 12 });
      console.log(JSON.stringify(sessions, null, 2));
      return;
    }

    let file = parseFlag(args, "--file");
    if (!file) {
      const sessions = discoverCodexSessions({ projectRoot: projectFilter, limit: 1 });
      if (sessions.length === 0) {
        throw new Error("No local Codex sessions found to rescue.");
      }
      file = sessions[0].filePath;
    }
    const extracted = extractCodexSession(file, {
      includeThreadSiblings: !hasFlag(args, "--single-file"),
    });
    const res = importSessionToBlackboard(extracted, {
      fromAgent: "codex",
      toAgent: parseFlag(args, "--to") ?? "antigravity",
      dryRun: hasFlag(args, "--dry-run"),
      writeHandoffPointer: hasFlag(args, "--write-pointer"),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "mirror") {
    const projectFilter = parseFlag(args, "--project");
    let file = parseFlag(args, "--file");
    if (!file) {
      const sessions = discoverCodexSessions({ projectRoot: projectFilter, limit: 1 });
      if (sessions.length === 0) {
        throw new Error("No local Codex sessions found to mirror.");
      }
      file = sessions[0].filePath;
    }
    const extracted = extractCodexSession(file, { includeThreadSiblings: true });
    const rescue = importSessionToBlackboard(extracted, {
      fromAgent: "codex",
      toAgent: "antigravity",
      writeHandoffPointer: true,
      dryRun: false,
    });
    const mirrored = await mirrorSessionToAntigravity(rescue, {
      titleOverride: parseFlag(args, "--title"),
      projectId: parseFlag(args, "--project-id"),
      model: parseFlag(args, "--model") ?? "pro",
      pin: !hasFlag(args, "--no-pin"),
    });
    console.log(JSON.stringify(mirrored, null, 2));
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run "agent-mesh --help" for usage.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
