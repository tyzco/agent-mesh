import { whichBinary, type AgentAdapter } from "./base.js";

export const claudeAdapter: AgentAdapter = {
  id: "claude",
  displayName: "Claude Code",

  resolveBinary(overrideCommand?: string): string | null {
    return whichBinary([overrideCommand ?? "claude", "claude"]);
  },

  buildArgs(prompt: string): string[] {
    return ["-p", prompt, "--output-format", "json"];
  },

  parseOutput(stdout: string, stderr: string): string {
    if (!stdout) return stderr;
    try {
      const parsed = JSON.parse(stdout) as { result?: string; content?: string; is_error?: boolean };
      if (parsed.is_error) return "";
      if (typeof parsed.result === "string") return parsed.result.trim();
      if (typeof parsed.content === "string") return parsed.content.trim();
    } catch {
      // non-JSON output fallback
    }
    return stdout;
  },
};
