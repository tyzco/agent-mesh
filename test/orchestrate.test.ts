import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { orchestrateThread, planLanes } from "../src/orchestrate.js";
import { bindThread, loadThreads } from "../src/threads.js";

describe("thread bindings & multi-agent orchestration", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-orch-home-"));
  const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-orch-proj-"));
  const orig = process.env.AGENT_MESH_HOME;

  before(() => {
    process.env.AGENT_MESH_HOME = tmpHome;
  });
  after(() => {
    if (orig === undefined) delete process.env.AGENT_MESH_HOME;
    else process.env.AGENT_MESH_HOME = orig;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("plans lanes from the request and always keeps a reviewer lane", () => {
    assert.deepEqual(planLanes("做一个订单系统：后端接口 + 前端下单页面"), ["backend", "frontend", "verify"]);
    assert.deepEqual(planLanes("修复登录接口的限流 bug"), ["backend", "verify"]);
    assert.ok(planLanes("重做首页界面样式").includes("frontend"));
  });

  it("binds a thread to more platforms without duplicating", () => {
    const origin = { sessionId: "s-1", platform: "codex" as const, title: "T", projectRoot: tmpProject };
    bindThread(origin, [{ platform: "antigravity", sessionId: "agy-9" }]);
    bindThread(origin, [{ platform: "antigravity" }, { platform: "claude" }]);
    const t = loadThreads().find((x) => x.threadKey === "s-1");
    assert.ok(t);
    assert.deepEqual(t.bindings.map((b) => b.platform).sort(), ["antigravity", "claude", "codex"]);
    assert.equal(t.bindings.find((b) => b.platform === "antigravity")?.sessionId, "agy-9");
  });

  it("dry-run orchestration assigns three distinct platforms and launches nothing", async () => {
    const res = await orchestrateThread({
      origin: { sessionId: "s-2", platform: "codex", title: "订单系统", projectRoot: tmpProject },
      query: "做一个订单系统：后端接口 + 前端下单页面",
      dryRun: true,
    });
    assert.equal(res.lanes.length, 3);
    assert.equal(new Set(res.lanes.map((l) => l.platform)).size, 3);
    assert.ok(res.lanes.every((l) => !l.launched));
    assert.equal(fs.existsSync(path.join(tmpProject, ".agent-mesh")), false);
    const t = loadThreads().find((x) => x.threadKey === "s-2");
    assert.equal(t?.orchestrated, true);
  });
});
