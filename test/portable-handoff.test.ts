import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { compilePortableHandoff, detectCodexAppName, readHandoffArchiveTurn } from "../src/portable-handoff.js";

describe("portable bidirectional handoff (T3 Code budgeted selection + omitted recall)", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-portable-home-"));
  const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-portable-proj-"));
  const origHome = process.env.AGENT_MESH_HOME;

  before(() => {
    process.env.AGENT_MESH_HOME = tmpHome;
  });

  after(() => {
    if (origHome === undefined) delete process.env.AGENT_MESH_HOME;
    else process.env.AGENT_MESH_HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("compiles a budgeted Antigravity -> Codex packet with omitted-turn recall archive", () => {
    const transcriptFile = path.join(tmpProject, "transcript.jsonl");
    const rows: unknown[] = [];
    for (let i = 1; i <= 10; i += 1) {
      rows.push({
        step_index: i * 2 - 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: `2026-11-29T10:0${i % 10}:00Z`,
        content: i === 1
          ? "Original goal: Build resilient order checkout API with strict idempotency and unit tests."
          : `Follow-up iteration #${i}: refine validation and verify edge case payload ${"x".repeat(160)}`,
      });
      rows.push({
        step_index: i * 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: `2026-11-29T10:0${i % 10}:30Z`,
        content: `Completed step #${i} in src/checkout.ts with detailed trace ${"y".repeat(180)}`,
        tool_calls: [{ name: "edit_file", args: { Path: "src/checkout.ts" } }],
      });
    }
    fs.writeFileSync(transcriptFile, rows.map((r) => JSON.stringify(r)).join("\n"), "utf8");

    const packet = compilePortableHandoff({
      session: {
        platform: "antigravity",
        sessionId: "agy-conv-001",
        threadId: "agy-conv-001",
        threadTitle: "Order Checkout Idempotency",
        filePath: transcriptFile,
        projectRoot: tmpProject,
        updatedAt: new Date().toISOString(),
        sizeKb: 12,
        preview: "Completed step #10",
      },
      targetPlatform: "codex",
      tokenBudget: 500,
    });

    assert.equal(packet.sourcePlatform, "antigravity");
    assert.equal(packet.targetPlatform, "codex");
    assert.equal(packet.totalTurns, 20);
    // Original goal (#T1) and latest freeze-point (#T20) must NEVER be dropped
    assert.ok(packet.includedTurnIndices.includes(1));
    assert.ok(packet.includedTurnIndices.includes(20));
    // Older middle turns are omitted and archived for lazy MCP recall
    assert.ok(packet.omittedIndex.length > 0);
    assert.ok(packet.modifiedFiles.includes("src/checkout.ts"));
    assert.match(packet.markdown, /mesh_read_handoff_turn/);
    assert.match(packet.cliLaunchCommand, /codex/);

    // Verify lazy recall retrieves exact omitted turn verbatim
    const omittedNum = packet.omittedIndex[0].index;
    const recalled = readHandoffArchiveTurn(tmpProject, packet.packetId, [omittedNum]);
    assert.equal(recalled.found, true);
    assert.equal(recalled.turns.length, 1);
    assert.equal(recalled.turns[0].index, omittedNum);
  });

  it("filters noise, deduplicates near-identical recaps, supports incremental delta handoffs, and never launches Codex++", () => {
    const transcriptFile = path.join(tmpProject, "delta-transcript.jsonl");
    const recap = "Implemented strict rate limiter in src/auth.ts using sliding 60s window and verified 429 response with unit tests.";
    const rows = [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Original goal: harden login rate limiting" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", content: "好的" },
      { step_index: 3, source: "USER_EXPLICIT", type: "USER_INPUT", content: "收到" },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", content: recap, tool_calls: [{ name: "edit_file", args: { Path: "src/auth.ts" } }] },
      { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", content: `${recap} All checks passed cleanly.` },
      { step_index: 6, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Now add exponential backoff headers." },
      { step_index: 7, source: "MODEL", type: "PLANNER_RESPONSE", content: "Added Retry-After header in src/auth.ts and passed all 15 tests." },
    ];
    fs.writeFileSync(transcriptFile, rows.map((r) => JSON.stringify(r)).join("\n"), "utf8");

    const session = {
      platform: "antigravity" as const,
      sessionId: "agy-delta-002",
      threadId: "agy-delta-002",
      threadTitle: "Login Rate Limit Hardening",
      filePath: transcriptFile,
      projectRoot: tmpProject,
      updatedAt: new Date().toISOString(),
      sizeKb: 6,
      preview: "Added Retry-After header",
    };

    const full = compilePortableHandoff({ session, targetPlatform: "codex", tokenBudget: 1200 });
    assert.ok(full.droppedNoiseTurns >= 2, `Expected >=2 dropped noise turns, got ${full.droppedNoiseTurns}`);
    assert.ok(full.dedupedTurns >= 1, `Expected >=1 deduped turn, got ${full.dedupedTurns}`);
    assert.equal(full.isDeltaMode, false);

    // Incremental Delta: only pack turns after turn #5
    const delta = compilePortableHandoff({ session, targetPlatform: "codex", tokenBudget: 1200, sinceTurnCount: 5 });
    assert.equal(delta.isDeltaMode, true);
    assert.ok(delta.includedTurnIndices.every((idx) => idx > 5));
    assert.ok(delta.packetTokens < full.packetTokens, "Delta packet must be smaller than full packet");

    // Never fallback to third-party Codex++
    assert.notEqual(detectCodexAppName(), "Codex++");
  });
});
