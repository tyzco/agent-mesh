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
    return ["chat", "--no-interactive", prompt];
  },

  parseOutput(stdout: string, stderr: string): string {
    return stdout || stderr;
  },
};
