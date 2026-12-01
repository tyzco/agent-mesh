import { antigravityAdapter } from "./antigravity.js";
import type { AgentAdapter } from "./base.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { geminiAdapter } from "./gemini.js";
import { opencodeAdapter } from "./opencode.js";

const ADAPTERS: Record<string, AgentAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
  gemini: geminiAdapter,
  opencode: opencodeAdapter,
};

export function getAdapter(agentId: string): AgentAdapter | undefined {
  return ADAPTERS[agentId];
}

export function listAdapters(): AgentAdapter[] {
  return Object.values(ADAPTERS);
}
