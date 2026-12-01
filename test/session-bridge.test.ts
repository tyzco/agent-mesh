import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { buildCapsule } from "../src/capsule.js";
import { getGitSnapshot } from "../src/git.js";
import { executeSeamlessHandoff } from "../src/handoff.js";
import {
  discoverCodexSessions,
  extractCodexSession,
  importSessionToBlackboard,
} from "../src/session-bridge.js";
import { loadBlackboard, postDelta, queryMemory } from "../src/store.js";

describe("bidirectional Codex <-> Antigravity zero-token session rescue & return", () => {
  let tmpHome: string;
  let tmpProject: string;
  let tmpCodexSessions: string;
  const origHome = process.env.AGENT_MESH_HOME;
  const origCodexDir = process.env.AGENT_MESH_CODEX_SESSIONS_DIR;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-bridge-home-"));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-bridge-proj-"));
    tmpCodexSessions = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-codex-sess-"));
    process.env.AGENT_MESH_HOME = tmpHome;
    process.env.AGENT_MESH_CODEX_SESSIONS_DIR = tmpCodexSessions;
  });

  afterEach(() => {
    process.env.AGENT_MESH_HOME = origHome;
    process.env.AGENT_MESH_CODEX_SESSIONS_DIR = origCodexDir;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
    fs.rmSync(tmpCodexSessions, { recursive: true, force: true });
  });

  it("rescues an exhausted Codex session with secret redaction, hands to Antigravity, and hands completed work back to Codex", () => {
    // 1. Create a realistic Codex rollout JSONL with boilerplate, compacted history, milestone & freeze point
    const dayDir = path.join(tmpCodexSessions, "2026", "11", "29");
    fs.mkdirSync(dayDir, { recursive: true });
    fs.writeFileSync(
      path.join(path.dirname(tmpCodexSessions), "session_index.jsonl"),
      JSON.stringify({ id: "01a1e84e-8491-70a2-b5ae-cd8403d139cb", thread_name: "接手并完善两个大项目" }) + "\n",
      "utf8",
    );
    const sessionPath = path.join(
      dayDir,
      "rollout-2026-11-29T13-54-33-01a1e84e-8491-70a2-b5ae-cd8403d139cb_01a225de.jsonl",
    );

    const lines = [
      JSON.stringify({
        timestamp: "2026-11-29T06:00:00Z",
        type: "session_meta",
        payload: { cwd: tmpProject, model: "gpt-6.2-sol" },
      }),
      JSON.stringify({
        timestamp: "2026-11-29T06:01:00Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md boilerplate should be filtered out" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-29T06:05:00Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "修复断线重试重复发询价并推进封箱清单" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-29T06:15:00Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [
            {
              type: "output_text",
              text: "已完成 4 项后端修复（见 src/orders.ts），注意绝不要泄露 sk-secret1234567890abcdef。",
            },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-29T06:20:00Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [
            {
              type: "output_text",
              text: "现在正在浏览器复测断线重发防重和仓库改价防误确认，随后推进封箱清单。",
            },
          ],
        },
      }),
    ];
    fs.writeFileSync(sessionPath, lines.join("\n") + "\n", "utf8");

    // Create a recently modified file in the project
    fs.mkdirSync(path.join(tmpProject, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpProject, "src", "orders.ts"), "export const idempotent = true;\n");

    // 2. Discover & rescue Codex session -> Antigravity
    const discovered = discoverCodexSessions({ projectRoot: tmpProject });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].threadTitle, "接手并完善两个大项目");

    const extracted = extractCodexSession(discovered[0].filePath);
    assert.equal(extracted.threadTitle, "接手并完善两个大项目");
    assert.equal(extracted.projectRoot, path.resolve(tmpProject));
    assert.equal(extracted.userDirectives.length, 1);
    assert.match(extracted.freezePoint, /浏览器复测断线重发/);
    assert.ok(extracted.recentModifiedFiles.includes(path.join("src", "orders.ts")));

    const imported = importSessionToBlackboard(extracted, {
      fromAgent: "codex",
      toAgent: "antigravity",
      writeHandoffPointer: true,
    });
    assert.equal(imported.dryRun, false);
    assert.ok(imported.importedMemoryIds.length >= 3);
    assert.ok(imported.handoffPointerFile && fs.existsSync(imported.handoffPointerFile));
    assert.doesNotMatch(imported.capsulePreview, /sk-secret/);

    // Verify Antigravity can lazy-pull the full milestone detail with secret redacted
    const milestones = queryMemory(tmpProject, { tag: "milestone" });
    assert.equal(milestones.length, 1);
    assert.match(milestones[0].detail ?? "", /\[REDACTED\]/);

    // 3. Simulate Antigravity finishing its work and returning seamlessly back to Codex!
    postDelta(tmpProject, {
      kind: "decision",
      title: "Browser Verification & Packing List Complete",
      summary: "Verified idempotent retry + stale-quote rejection in browser; shipped sealed packing list.",
      author: "antigravity",
      tags: ["verified", "packing-list"],
      files: ["src/packing_list.ts"],
    });

    const returned = executeSeamlessHandoff({
      projectRoot: tmpProject,
      fromAgent: "antigravity",
      toAgent: "codex",
      cooldownMinutes: 0, // Antigravity still has quota; just handing back cleanly
      currentTaskTitle: "Sealed Packing List & Overseas Dispatch",
      progressSummary: "Browser re-test passed (0 duplicate RFQs, stale quotes rejected) + packing list UI built",
      nextStep: "Implement international freight rate consolidation & invoice export",
    });

    assert.equal(returned.toAgent, "codex");
    const codexCapsule = buildCapsule(loadBlackboard(tmpProject), getGitSnapshot(tmpProject), {
      maxTokens: 800,
      focus: "packing list handoff",
    });
    assert.match(codexCapsule.text, /Browser Verification & Packing List Complete/);
    assert.match(codexCapsule.text, /international freight rate/);
    assert.ok(codexCapsule.estimatedTokens <= 850);
  });
});
