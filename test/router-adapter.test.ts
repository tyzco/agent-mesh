import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { isRateLimitError } from "../src/adapters/base.js";
import { dispatchTask, selectAgent } from "../src/router.js";
import { getDefaultAgents, loadGlobalConfig, recordDispatchUsage, setAgentCooldown } from "../src/store.js";
import type { GlobalConfig } from "../src/types.js";

describe("capability + quota router", () => {
  let tmpHome: string;
  let tmpProject: string;
  const origHome = process.env.AGENT_MESH_HOME;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-router-home-"));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-router-proj-"));
    process.env.AGENT_MESH_HOME = tmpHome;
  });

  afterEach(() => {
    process.env.AGENT_MESH_HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("routes by capability specialty", () => {
    const config: GlobalConfig = { version: 1, agents: getDefaultAgents(), quota: {} };
    const alwaysAvailable = () => true;

    const ui = selectAgent(config, { capability: "frontend", binaryChecker: alwaysAvailable });
    assert.equal(ui.agent.id, "antigravity");

    const test = selectAgent(config, { capability: "testing", binaryChecker: alwaysAvailable });
    assert.equal(test.agent.id, "codex");

    const arch = selectAgent(config, { capability: "architecture", binaryChecker: alwaysAvailable });
    assert.equal(arch.agent.id, "claude");
  });

  it("auto-balances across agents with soft preference instead of hard lock-in", () => {
    // First frontend task softly prefers an agent with frontend hint (antigravity or gemini)
    const cfg1 = loadGlobalConfig();
    const first = selectAgent(cfg1, { capability: "frontend", binaryChecker: () => true });
    assert.ok(first.scoreBreakdown.length >= 5);

    // After 1 dispatch on that agent, auto-balance (-8) outweighs soft affinity (+6)
    // so the next task spreads load across other subscriptions automatically!
    recordDispatchUsage(first.agent.id, "ok");
    const cfg2 = loadGlobalConfig();
    const second = selectAgent(cfg2, { capability: "frontend", binaryChecker: () => true });
    assert.notEqual(second.agent.id, first.agent.id);

    setAgentCooldown("antigravity", 30, "429 quota exceeded");
    const cfgAfterCooldown = loadGlobalConfig();
    const failover = selectAgent(cfgAfterCooldown, {
      targetAgent: "antigravity",
      capability: "coding",
      binaryChecker: () => true,
    });
    assert.notEqual(failover.agent.id, "antigravity");
    assert.equal(failover.fallbackFrom, "antigravity");
  });

  it("detects common rate limit strings", () => {
    assert.equal(isRateLimitError("HTTP 429 Too Many Requests"), true);
    assert.equal(isRateLimitError("You have reached your usage limit"), true);
    assert.equal(isRateLimitError("SyntaxError: unexpected token"), false);
  });

  it("supports dryRun dispatch with capsule preview", async () => {
    const res = await dispatchTask({
      projectRoot: tmpProject,
      taskTitle: "Design landing hero",
      prompt: "Create a responsive hero component.",
      capability: "frontend",
      dryRun: true,
    });

    assert.equal(res.status, "dry_run");
    assert.match(res.output, /\[DRY RUN\]/);
    assert.match(res.output, /Agent-Mesh Capsule/);
  });
});
