import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  buildTieredMemorySnapshot,
  consolidateProjectMemoryMd,
  encodeClaudeProjectSlug,
  formatAntigravityHydratedSeed,
  hydrateClaudeSession,
  hydrateCodexRollout,
  verifyHydrationReceipt,
} from "../src/memory-hydrator.js";
import { detectCliBinary } from "../src/portable-handoff.js";
import { postDelta } from "../src/store.js";

describe("4-tier lossless memory pyramid & native scrollback hydration", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-hydrator-home-"));
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-hydrator-proj-"));
  const tmpCodex = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-hydrator-codex-"));
  const tmpClaude = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-hydrator-claude-"));
  const origHome = process.env.AGENT_MESH_HOME;

  before(() => {
    process.env.AGENT_MESH_HOME = tmpHome;
    postDelta(tmpProj, {
      kind: "decision",
      title: "Use 4-tier memory pyramid",
      summary: "Keep last K turns verbatim for native scrollback while compacting older turns.",
      author: "antigravity",
      tags: ["memory"],
      files: ["src/memory-hydrator.ts"],
    });
  });

  after(() => {
    if (origHome === undefined) delete process.env.AGENT_MESH_HOME;
    else process.env.AGENT_MESH_HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProj, { recursive: true, force: true });
    fs.rmSync(tmpCodex, { recursive: true, force: true });
    fs.rmSync(tmpClaude, { recursive: true, force: true });
  });

  it("encodes Claude Code project slugs identically to native ~/.claude/projects", () => {
    assert.equal(encodeClaudeProjectSlug("/Users/demo/projects/中文项目"), "-Users-demo-projects-----");
  });

  it("consolidates L0 MEMORY.md strictly within 200 lines", () => {
    const res = consolidateProjectMemoryMd(tmpProj, { writeToDisk: true });
    assert.ok(res.lineCount <= 200);
    assert.ok(fs.existsSync(res.filePath));
    assert.match(res.content, /Use 4-tier memory pyramid/);
  });

  it("hydrates verbatim L1 recent scrollback + compacted L2 distant summary for Codex, Claude & Antigravity", () => {
    const transcriptFile = path.join(tmpProj, "agy-16-turns.jsonl");
    const rows: unknown[] = [];
    for (let i = 1; i <= 8; i += 1) {
      rows.push({
        step_index: i * 2 - 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: `User step ${i}: design and verify module ${i} with strict contract`,
      });
      rows.push({
        step_index: i * 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: `Assistant step ${i}: implemented src/mod${i}.ts and passed unit check ${i}`,
        tool_calls: [{ name: "edit_file", args: { Path: `src/mod${i}.ts` } }],
      });
    }
    fs.writeFileSync(transcriptFile, rows.map((r) => JSON.stringify(r)).join("\n"), "utf8");

    const session = {
      platform: "antigravity" as const,
      sessionId: "agy-16-test",
      threadId: "agy-16-test",
      threadTitle: "Distributed Order Engine Refactor",
      filePath: transcriptFile,
      projectRoot: tmpProj,
      updatedAt: new Date().toISOString(),
      sizeKb: 24,
      preview: "Assistant step 8",
    };

    const snap = buildTieredMemorySnapshot({
      session,
      targetPlatform: "codex",
      recentVerbatimTurns: 6,
      persistFiles: true,
    });

    assert.equal(snap.totalTurns, 16);
    assert.equal(snap.l1VerbatimTurns.length, 6);
    assert.equal(snap.l2DistantTurnCount, 10);
    // Exact verbatim fidelity on most recent turns!
    assert.equal(snap.l1VerbatimTurns[0].text, "User step 6: design and verify module 6 with strict contract");
    assert.equal(snap.l1VerbatimTurns[5].text, "Assistant step 8: implemented src/mod8.ts and passed unit check 8");
    assert.match(snap.l2CompactedSummary, /远期 10 轮已高密度压缩/);
    assert.ok(fs.existsSync(snap.l3ArchivePath));

    // 1. Hydrate the Codex rollout into isolated directories.
    const codexHydrated = hydrateCodexRollout(snap, {
      codexSessionsDir: path.join(tmpCodex, "sessions"),
      codexIndexPath: path.join(tmpCodex, "session_index.jsonl"),
    });
    assert.ok(fs.existsSync(codexHydrated.rolloutPath));
    assert.equal(codexHydrated.hydratedTurns, 6);
    const codexRaw = fs.readFileSync(codexHydrated.rolloutPath, "utf8");
    assert.match(codexRaw, /Assistant step 8: implemented src\/mod8\.ts/);
    // 2. Hydrate native Claude Code JSONL with valid parentUuid chain
    const claudeHydrated = hydrateClaudeSession(snap, { claudeProjectsRoot: tmpClaude });
    assert.ok(fs.existsSync(claudeHydrated.jsonlPath));
    const claudeRecs = fs
      .readFileSync(claudeHydrated.jsonlPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { uuid: string; parentUuid: string | null; type: string });
    // 2 opening compaction turns + 6 verbatim recent turns = 8 native turns
    assert.equal(claudeRecs.length, 8);
    assert.equal(claudeRecs[0].parentUuid, null);
    for (let i = 1; i < claudeRecs.length; i += 1) {
      assert.equal(claudeRecs[i].parentUuid, claudeRecs[i - 1].uuid);
    }

    // 3. Antigravity seed preserves verbatim L1 dialogue block + L2 summary
    const agySeed = formatAntigravityHydratedSeed(snap);
    assert.match(agySeed, /最近 6 条近期对话/);
    assert.match(agySeed, /Assistant step 8: implemented src\/mod8\.ts/);

    // 4. Post-write transparent disk verification receipt ("真的转移过去了吗？")
    const codexReceipt = verifyHydrationReceipt({
      snapshot: snap,
      mode: "native_hydrated",
      artifactPath: codexHydrated.rolloutPath,
      nativeTarget: "codex",
    });
    assert.equal(codexReceipt.verified, true);
    assert.equal(codexReceipt.artifactExists, true);
    assert.ok(codexReceipt.artifactBytes > 200);
    assert.ok(codexReceipt.artifactSha256Short && codexReceipt.artifactSha256Short.length === 12);
    assert.equal(codexReceipt.nativeFormatValid, true);
    assert.equal(codexReceipt.l1ExactMatchPct, 100);
    assert.equal(codexReceipt.fileRetentionPct, 100);
    assert.equal(codexReceipt.l3ArchiveExists, true);
    assert.equal(codexReceipt.l3RecallOk, true);
    assert.ok(codexReceipt.l1Samples.length >= 4);

    const claudeReceipt = verifyHydrationReceipt({
      snapshot: snap,
      mode: "native_hydrated",
      artifactPath: claudeHydrated.jsonlPath,
      nativeTarget: "claude",
    });
    assert.equal(claudeReceipt.verified, true);
    assert.equal(claudeReceipt.nativeFormatValid, true);
    assert.equal(claudeReceipt.l1ExactMatchPct, 100);
    assert.equal(claudeReceipt.fileRetentionPct, 100);
    assert.equal(claudeReceipt.l3RecallOk, true);
  });
  it("marks clipped source turns and validates complete Claude text", () => {
    const transcript = path.join(tmpProj, "receipt-truncation.jsonl");
    fs.writeFileSync(transcript, [
      { source: "USER_EXPLICIT", type: "USER_INPUT", content: "Long text: " + "C".repeat(3500) },
      { source: "MODEL", type: "PLANNER_RESPONSE", content: "A short exact response." },
    ].map((row) => JSON.stringify(row)).join("\n"));
    const snapshot = buildTieredMemorySnapshot({
      session: {
        platform: "antigravity", sessionId: "receipt-truncation", threadId: "receipt-truncation",
        threadTitle: "Truncation", filePath: transcript, projectRoot: tmpProj,
        updatedAt: new Date().toISOString(), sizeKb: 4, preview: "",
      },
      targetPlatform: "claude",
    });
    const { jsonlPath } = hydrateClaudeSession(snapshot, { claudeProjectsRoot: tmpClaude });
    const verify = () => verifyHydrationReceipt({
      snapshot, mode: "native_hydrated", artifactPath: jsonlPath, nativeTarget: "claude",
    });
    assert.equal(verify().nativeFormatValid, true);
    assert.equal(verify().l1TruncatedCount, 1);
    assert.equal(verify().l1ExactMatchPct, 50);
    assert.equal(verify().verified, false);
    const original = fs.readFileSync(jsonlPath, "utf8");
    fs.writeFileSync(jsonlPath, original.replace("A short exact response.", "A short changed response."));
    assert.equal(verify().l1ExactMatchPct, 0);
  });

  it("rejects suffix changes, reordered turns and locally staged handoffs as native proof", () => {
    const transcript = path.join(tmpProj, "receipt-regression.jsonl");
    const first = "A".repeat(130) + " first original";
    const second = "B".repeat(130) + " second original";
    fs.writeFileSync(transcript, [
      { source: "USER_EXPLICIT", type: "USER_INPUT", content: first },
      { source: "MODEL", type: "PLANNER_RESPONSE", content: second },
    ].map((row) => JSON.stringify(row)).join("\n"));
    const snapshot = buildTieredMemorySnapshot({
      session: {
        platform: "antigravity", sessionId: "receipt-regression", threadId: "receipt-regression",
        threadTitle: "Receipt regression", filePath: transcript, projectRoot: tmpProj,
        updatedAt: new Date().toISOString(), sizeKb: 1, preview: first,
      },
      targetPlatform: "codex",
    });
    const { rolloutPath } = hydrateCodexRollout(snapshot, {
      codexSessionsDir: path.join(tmpCodex, "sessions"),
      codexIndexPath: path.join(tmpCodex, "session_index.jsonl"),
    });
    const verify = () => verifyHydrationReceipt({
      snapshot, mode: "native_hydrated", artifactPath: rolloutPath, nativeTarget: "codex",
    });
    const valid = fs.readFileSync(rolloutPath, "utf8");
    assert.equal(verify().verified, true);

    fs.writeFileSync(rolloutPath, valid.replaceAll("first original", "first altered"));
    assert.equal(verify().l1ExactMatchPct, 50);
    assert.equal(verify().verified, false);

    const rows = valid.trimEnd().split("\n");
    fs.writeFileSync(rolloutPath, [...rows.slice(0, 5), ...rows.slice(7), ...rows.slice(5, 7)].join("\n"));
    assert.equal(verify().l1ExactMatchPct, 0);
    assert.equal(verify().verified, false);

    const preview = verifyHydrationReceipt({ snapshot, mode: "preview_only", nativeTarget: "codex" });
    assert.equal(preview.verified, false);
    assert.equal(preview.artifactExists, false);

    const staged = path.join(tmpProj, "staged.md");
    fs.writeFileSync(staged, formatAntigravityHydratedSeed(snapshot));
    const seeded = verifyHydrationReceipt({
      snapshot, mode: "api_seeded", artifactPath: staged, nativeTarget: "antigravity",
    });
    assert.equal(seeded.artifactExists, true);
    assert.equal(seeded.verified, false);
    assert.equal(seeded.nativeFormatValid, false);
  });

});

it("optionally imports a generated rollout with the installed Codex CLI", {
  skip: process.env.AGENT_MESH_TEST_NATIVE_CODEX !== "1",
}, () => {
  const binary = detectCliBinary("codex");
  assert.ok(binary, "Codex CLI is required for the live compatibility check");
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-native-codex-"));
  const previous = process.env.AGENT_MESH_HOME;
  process.env.AGENT_MESH_HOME = path.join(folder, "mesh");
  try {
    const transcript = path.join(folder, "transcript.jsonl");
    fs.writeFileSync(transcript, JSON.stringify({
      source: "USER_EXPLICIT", type: "USER_INPUT", content: "Synthetic migration input",
    }) + "\n");
    const snapshot = buildTieredMemorySnapshot({
      session: {
        platform: "antigravity", sessionId: "live-native", threadId: "live-native",
        threadTitle: "Live native smoke", filePath: transcript, projectRoot: folder,
        updatedAt: new Date().toISOString(), sizeKb: 1, preview: "",
      },
      targetPlatform: "codex",
      persistFiles: false,
    });
    hydrateCodexRollout(snapshot, {
      codexSessionsDir: path.join(folder, "sessions"),
      codexIndexPath: path.join(folder, "session_index.jsonl"),
    });
    const check = spawnSync(binary, ["migrate-rollouts"], {
      env: { ...process.env, CODEX_HOME: folder },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.ifError(check.error);
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /1 eligible/);
    assert.match(check.stdout, /0 failed/);
  } finally {
    if (previous === undefined) delete process.env.AGENT_MESH_HOME;
    else process.env.AGENT_MESH_HOME = previous;
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
