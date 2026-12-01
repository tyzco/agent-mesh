import { whichBinary, type AgentAdapter } from "./base.js";

export const geminiAdapter: AgentAdapter = {
  id: "gemini",
  displayName: "Gemini CLI",

  resolveBinary(overrideCommand?: string): string | null {
    return whichBinary([
      overrideCommand ?? "gemini",
      "gemini",
      "/opt/homebrew/bin/gemini",
      "/usr/local/bin/gemini",
    ]);
  },

  buildArgs(prompt: string): string[] {
    return ["-p", prompt];
  },

  parseOutput(stdout: string, stderr: string): string {
    return stdout || stderr;
  },
};
