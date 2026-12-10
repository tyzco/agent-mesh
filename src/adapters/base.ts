import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";

export interface RunCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface AgentAdapter {
  id: string;
  displayName: string;
  resolveBinary(overrideCommand?: string): string | null;
  buildArgs(prompt: string, cwd: string): string[];
  parseOutput(stdout: string, stderr: string): string;
}

const RATE_LIMIT_PATTERNS = [
  /\b429\b/i,
  /rate[\s_-]?limit/i,
  /too many requests/i,
  /quota[\s_-]?exceeded/i,
  /usage limit/i,
  /limit reached/i,
  /overloaded/i,
  /credit balance is too low/i,
];

export function isRateLimitError(text: string): boolean {
  return RATE_LIMIT_PATTERNS.some((re) => re.test(text));
}

const binaryCache = new Map<string, { value: string | null; expiresAt: number }>();
const BINARY_CACHE_TTL_MS = 30_000;

export function clearBinaryCache(): void {
  binaryCache.clear();
}

export function whichBinary(candidates: string[]): string | null {
  const key = candidates.join("|");
  const now = Date.now();
  const cached = binaryCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  let resolved: string | null = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes("/") && fs.existsSync(candidate)) {
      resolved = candidate;
      break;
    }
    try {
      const found = execFileSync("which", [candidate], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      }).trim();
      if (found) {
        resolved = found.split("\n")[0];
        break;
      }
    } catch {
      // keep trying
    }
  }
  binaryCache.set(key, { value: resolved, expiresAt: now + BINARY_CACHE_TTL_MS });
  return resolved;
}

export function runCliCommand(
  binary: string,
  args: string[],
  cwd: string,
  timeoutMs = 180_000,
): Promise<RunCommandResult> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const maxBytes = 256 * 1024;

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < maxBytes) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < maxBytes) stderr += chunk.toString("utf8");
    });

    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
    }, timeoutMs);
    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };

    child.on("close", (code) => {
      clearTimers();
      resolve({ exitCode: code, stdout: stdout.trim(), stderr: stderr.trim(), timedOut });
    });

    child.on("error", (err) => {
      clearTimers();
      resolve({ exitCode: -1, stdout: stdout.trim(), stderr: err.message, timedOut });
    });
  });
}
