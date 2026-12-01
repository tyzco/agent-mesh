import fs from "node:fs";
import path from "node:path";
import type { SessionPlatform } from "./session-bridge.js";
import { getMeshHome } from "./store.js";

/**
 * A "thread" = one conversation's canonical identity across platforms.
 * Memory lives in the shared blackboard/handoff files; platforms are just windows bound to it.
 */
export interface ThreadBinding {
  platform: SessionPlatform;
  /** Native session id in that platform, if known. */
  sessionId?: string;
  boundAt: string;
  /** Last source turn count already delivered to this platform (enables incremental delta handoffs). */
  lastSyncedTurnCount?: number;
  lastPacketId?: string;
}

export interface MeshThread {
  threadKey: string; // = origin session id
  title: string;
  projectRoot: string;
  originPlatform: SessionPlatform;
  bindings: ThreadBinding[];
  orchestrated?: boolean;
  updatedAt: string;
}

function threadsPath(): string {
  return path.join(getMeshHome(), "threads.json");
}

export function loadThreads(): MeshThread[] {
  try {
    return JSON.parse(fs.readFileSync(threadsPath(), "utf8")) as MeshThread[];
  } catch {
    return [];
  }
}

function saveThreads(list: MeshThread[]): void {
  fs.mkdirSync(path.dirname(threadsPath()), { recursive: true });
  const tmp = `${threadsPath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), "utf8");
  fs.renameSync(tmp, threadsPath());
}

export function bindThread(
  origin: {
    sessionId: string;
    platform: SessionPlatform;
    title: string;
    projectRoot: string;
  },
  targets: Array<{
    platform: SessionPlatform;
    sessionId?: string;
    lastSyncedTurnCount?: number;
    lastPacketId?: string;
  }>,
  opts: { orchestrated?: boolean } = {},
): MeshThread {
  const list = loadThreads();
  const now = new Date().toISOString();
  let thread = list.find(
    (t) =>
      t.threadKey === origin.sessionId ||
      t.bindings.some((b) => b.platform === origin.platform && b.sessionId === origin.sessionId),
  );
  if (!thread) {
    thread = {
      threadKey: origin.sessionId,
      title: origin.title,
      projectRoot: origin.projectRoot,
      originPlatform: origin.platform,
      bindings: [{ platform: origin.platform, sessionId: origin.sessionId, boundAt: now }],
      updatedAt: now,
    };
    list.push(thread);
  }
  for (const t of targets) {
    const existing = thread.bindings.find((b) => b.platform === t.platform);
    if (existing) {
      if (t.sessionId) existing.sessionId = t.sessionId;
      if (t.lastSyncedTurnCount !== undefined) existing.lastSyncedTurnCount = t.lastSyncedTurnCount;
      if (t.lastPacketId) existing.lastPacketId = t.lastPacketId;
      existing.boundAt = now;
    } else {
      thread.bindings.push({
        platform: t.platform,
        sessionId: t.sessionId,
        lastSyncedTurnCount: t.lastSyncedTurnCount,
        lastPacketId: t.lastPacketId,
        boundAt: now,
      });
    }
  }
  if (opts.orchestrated) thread.orchestrated = true;
  thread.updatedAt = now;
  saveThreads(list);
  return thread;
}

export function findThreadBinding(sessionId: string, targetPlatform: SessionPlatform): ThreadBinding | undefined {
  const list = loadThreads();
  const thread = list.find(
    (t) => t.threadKey === sessionId || t.bindings.some((b) => b.sessionId === sessionId),
  );
  return thread?.bindings.find((b) => b.platform === targetPlatform);
}
