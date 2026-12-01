import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listAdapters } from "./adapters/index.js";
import { detectCliBinary } from "./portable-handoff.js";
import { getMeshHome, loadGlobalConfig } from "./store.js";

export type ClientTarget = "claude" | "codex" | "antigravity";

export interface InstallResult {
  client: ClientTarget;
  configPath: string;
  action: "updated" | "preview" | "skipped";
  backupPath?: string;
  message: string;
}

function getClientConfigPath(client: ClientTarget): string {
  const home = os.homedir();
  switch (client) {
    case "claude":
      return path.join(home, ".claude.json");
    case "codex":
      return path.join(home, ".codex", "config.toml");
    case "antigravity":
      return path.join(home, ".gemini", "antigravity", "mcp_config.json");
  }
}

function backupIfExists(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${filePath}.agent-mesh-bak.${stamp}`;
  fs.copyFileSync(filePath, backupPath);
  return backupPath;
}

function upsertJsonMcpConfig(
  filePath: string,
  entry: { command: string; args: string[] },
  dryRun: boolean,
): { action: "updated" | "preview"; backupPath?: string; message: string } {
  if (dryRun) {
    return {
      action: "preview",
      message: `Would set mcpServers["agent-mesh"] = ${JSON.stringify(entry)} in ${filePath}`,
    };
  }

  const backupPath = backupIfExists(filePath);
  let doc: Record<string, unknown> = {};
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (raw) doc = JSON.parse(raw) as Record<string, unknown>;
  }

  const mcpServers =
    doc.mcpServers && typeof doc.mcpServers === "object"
      ? (doc.mcpServers as Record<string, unknown>)
      : {};
  mcpServers["agent-mesh"] = entry;
  doc.mcpServers = mcpServers;

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  return {
    action: "updated",
    backupPath,
    message: `Registered agent-mesh MCP server in ${filePath}`,
  };
}

function upsertCodexTomlConfig(
  filePath: string,
  entry: { command: string; args: string[] },
  dryRun: boolean,
): { action: "updated" | "preview"; backupPath?: string; message: string } {
  const tomlBlock = [
    `[mcp_servers.agent-mesh]`,
    `command = ${JSON.stringify(entry.command)}`,
    `args = ${JSON.stringify(entry.args)}`,
  ].join("\n");

  if (dryRun) {
    return {
      action: "preview",
      message: `Would write TOML block to ${filePath}:\n${tomlBlock}`,
    };
  }

  const backupPath = backupIfExists(filePath);
  let raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const sectionRe = /\[mcp_servers\.agent-mesh\][\s\S]*?(?=\n\[|\s*$)/;
  if (sectionRe.test(raw)) {
    raw = raw.replace(sectionRe, tomlBlock);
  } else {
    raw = raw.trimEnd() ? `${raw.trimEnd()}\n\n${tomlBlock}\n` : `${tomlBlock}\n`;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, raw, "utf8");
  return {
    action: "updated",
    backupPath,
    message: `Registered agent-mesh MCP server in ${filePath}`,
  };
}

export function installMcpClients(options: {
  clients: ClientTarget[];
  cliEntryPath: string;
  dryRun?: boolean;
}): InstallResult[] {
  const entry = {
    command: process.execPath,
    args: [path.resolve(options.cliEntryPath), "serve"],
  };

  return options.clients.map((client) => {
    const configPath = getClientConfigPath(client);
    const res =
      client === "codex"
        ? upsertCodexTomlConfig(configPath, entry, Boolean(options.dryRun))
        : upsertJsonMcpConfig(configPath, entry, Boolean(options.dryRun));
    return {
      client,
      configPath,
      ...res,
    };
  });
}

function hasAgentMeshConfigured(client: ClientTarget): boolean {
  const filePath = getClientConfigPath(client);
  if (!fs.existsSync(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (client === "codex") {
      return raw.includes("[mcp_servers.agent-mesh]");
    }
    const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
    return Boolean(parsed.mcpServers && "agent-mesh" in parsed.mcpServers);
  } catch {
    return false;
  }
}

export function runDoctor(): {
  nodeVersion: string;
  platform: NodeJS.Platform;
  meshHome: string;
  clis: Array<{ id: string; displayName: string; binary: string | null }>;
  mcpRegistrations: Array<{ client: ClientTarget; configPath: string; configured: boolean }>;
  nativeHydrationCheck: {
    codexCliBinary: string | null;
    codexMigrateRolloutsAvailable: boolean;
    claudeProjectsDir: string;
    claudeProjectsDirExists: boolean;
  };
} {
  const config = loadGlobalConfig();
  const clis = listAdapters().map((adapter) => {
    const profile = config.agents.find((a) => a.id === adapter.id);
    return {
      id: adapter.id,
      displayName: adapter.displayName,
      binary: adapter.resolveBinary(profile?.command),
    };
  });

  const clients: ClientTarget[] = ["claude", "codex", "antigravity"];
  const mcpRegistrations = clients.map((client) => ({
    client,
    configPath: getClientConfigPath(client),
    configured: hasAgentMeshConfigured(client),
  }));

  const codexCliBinary = detectCliBinary("codex");
  let codexMigrateRolloutsAvailable = false;
  if (codexCliBinary) {
    const probe = spawnSync(codexCliBinary, ["migrate-rollouts", "--help"], {
      encoding: "utf8",
      timeout: 3000,
    });
    codexMigrateRolloutsAvailable = probe.status === 0;
  }
  const claudeProjectsDir = path.join(os.homedir(), ".claude", "projects");

  return {
    nodeVersion: process.version,
    platform: process.platform,
    meshHome: getMeshHome(),
    clis,
    mcpRegistrations,
    nativeHydrationCheck: {
      codexCliBinary,
      codexMigrateRolloutsAvailable,
      claudeProjectsDir,
      claudeProjectsDirExists: fs.existsSync(claudeProjectsDir),
    },
  };
}
