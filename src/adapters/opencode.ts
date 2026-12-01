import { whichBinary, type AgentAdapter } from "./base.js";

export const opencodeAdapter: AgentAdapter = {
  id: "opencode",
  displayName: "OpenCode",

  resolveBinary(overrideCommand?: string): string | null {
    return whichBinary([
      overrideCommand ?? "opencode",
      "opencode",
      "/opt/homebrew/bin/opencode",
      "/usr/local/bin/opencode",
    ]);
  },

  buildArgs(prompt: string): string[] {
    return ["run", prompt];
  },

  parseOutput(stdout: string, stderr: string): string {
    return stdout || stderr;
  },
};
