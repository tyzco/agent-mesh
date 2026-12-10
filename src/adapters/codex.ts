import { whichBinary, type AgentAdapter } from "./base.js";

export const codexAdapter: AgentAdapter = {
  id: "codex",
  displayName: "OpenAI Codex",

  resolveBinary(overrideCommand?: string): string | null {
    return whichBinary([
      overrideCommand ?? "codex",
      "codex",
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      ...(process.platform === "darwin"
        ? ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"]
        : []),
    ]);
  },

  buildArgs(prompt: string): string[] {
    return ["exec", "--skip-git-repo-check", prompt];
  },

  parseOutput(stdout: string, stderr: string): string {
    return stdout || stderr;
  },
};
