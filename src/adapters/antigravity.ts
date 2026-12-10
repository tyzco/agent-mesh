import { whichBinary, type AgentAdapter } from "./base.js";

export const antigravityAdapter: AgentAdapter = {
  id: "antigravity",
  displayName: "Antigravity",

  resolveBinary(overrideCommand?: string): string | null {
    return whichBinary([
      overrideCommand ?? "agy",
      "agy",
      "antigravity",
      "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
      "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity",
    ]);
  },

  buildArgs(prompt: string): string[] {
    return ["-p", prompt, "--output-format", "json"];
  },

  parseOutput(stdout: string): string {
    if (!stdout) return "";
    try {
      const result = JSON.parse(stdout) as { status?: string; response?: string };
      return result.status === "SUCCESS" && typeof result.response === "string" ? result.response.trim() : "";
    } catch {
      return "";
    }
  },
};
