import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { computeWindowPredictions } from "../src/quota-window.js";
import { loadGlobalConfig, recordDispatchUsage, setAgentWindowLimit } from "../src/store.js";
import { redactSecrets, syncLocalProjectState } from "../src/transcript-sync.js";

describe("5h sliding window quota prediction & zero-token local sync", () => {
  let tmpHome: string;
  let tmpProject: string;
  const origHome = process.env.AGENT_MESH_HOME;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-v05-home-"));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-v05-proj-"));
    process.env.AGENT_MESH_HOME = tmpHome;
  });

  afterEach(() => {
    process.env.AGENT_MESH_HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("flags an agent as approaching at >=80% of its 5h window and recommends a healthy fallback", () => {
    setAgentWindowLimit("codex", 5);
    recordDispatchUsage("codex", "ok");
    recordDispatchUsage("codex", "ok");
    recordDispatchUsage("codex", "ok");
    recordDispatchUsage("codex", "ok");

    const preds = computeWindowPredictions(loadGlobalConfig());
    const codexPred = preds.find((p) => p.agentId === "codex");
    assert.ok(codexPred);
    assert.equal(codexPred.usagePct, 80);
    assert.equal(codexPred.status, "approaching");
    assert.ok(codexPred.recommendedFallback && codexPred.recommendedFallback !== "codex");
  });

  it("redacts secrets and deduplicates consecutive zero-token local workspace syncs", () => {
    const cleaned = redactSecrets("token sk-abc1234567890xyz and Bearer eyJhbGciOiJIUzI1NiJ9.payload");
    assert.doesNotMatch(cleaned, /sk-abc/);
    assert.doesNotMatch(cleaned, /eyJhbGci/);
    assert.match(cleaned, /\[REDACTED\]/);

    const first = syncLocalProjectState(tmpProject);
    assert.ok(first.recordedMemoryId);
    assert.match(first.hookSnippet, /mesh_get_capsule/);

    const second = syncLocalProjectState(tmpProject);
    assert.equal(second.recordedMemoryId, undefined);
    assert.match(second.skippedReason ?? "", /unchanged/);
  });
});
