import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { startUiServer, type RunningUiServer } from "../src/ui-server.js";

describe("agent-mesh visual dashboard HTTP server", () => {
  let tmpHome: string;
  let tmpProject: string;
  let running: RunningUiServer;
  const origHome = process.env.AGENT_MESH_HOME;

  beforeEach(async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-ui-home-"));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-ui-proj-"));
    process.env.AGENT_MESH_HOME = tmpHome;
    running = await startUiServer({ port: 0, defaultProjectRoot: tmpProject });
  });

  afterEach(async () => {
    await running.close();
    process.env.AGENT_MESH_HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("serves static UI assets and exposes state/memory/dispatch/cooldown APIs", async () => {
    const htmlRes = await fetch(`${running.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /agent-mesh/);

    const memRes = await fetch(`${running.url}/api/memory`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectRoot: tmpProject,
        kind: "contract",
        title: "GET /api/health",
        summary: "Returns { ok: true, version: string }",
        author: "claude",
        tags: ["api"],
      }),
    });
    assert.equal(memRes.status, 201);

    const dispatchRes = await fetch(`${running.url}/api/dispatch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectRoot: tmpProject,
        taskTitle: "Build health badge UI",
        prompt: "Display /api/health status in header.",
        capability: "frontend",
        dryRun: true,
      }),
    });
    assert.equal(dispatchRes.status, 200);
    const dispatchJson = (await dispatchRes.json()) as { result: { status: string; agentId: string } };
    assert.equal(dispatchJson.result.status, "dry_run");

    const dlgRes = await fetch(`${running.url}/api/dialogue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectRoot: tmpProject,
        from: "human",
        content: "@claude @antigravity align on /api/health schema before UI merge",
      }),
    });
    assert.equal(dlgRes.status, 201);
    const dlgJson = (await dlgRes.json()) as { message: { to: string[] } };
    assert.deepEqual(dlgJson.message.to, ["claude", "antigravity"]);

    const stateRes = await fetch(`${running.url}/api/state?project=${encodeURIComponent(tmpProject)}`);
    assert.equal(stateRes.status, 200);
    const stateJson = (await stateRes.json()) as {
      blackboard: { memories: unknown[]; tasks: unknown[]; messages: unknown[] };
      capsule: { text: string; estimatedTokens: number };
      agents: unknown[];
    };
    assert.equal(stateJson.blackboard.memories.length, 1);
    assert.equal(stateJson.blackboard.tasks.length, 1);
    assert.equal(stateJson.blackboard.messages.length, 1);
    assert.match(stateJson.capsule.text, /GET \/api\/health/);
    assert.equal(stateJson.agents.length, 5);

    // Seamless quota handoff: codex -> antigravity
    const hoRes = await fetch(`${running.url}/api/handoff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectRoot: tmpProject,
        fromAgent: "codex",
        toAgent: "antigravity",
        currentTaskTitle: "Checkout API & UI",
        progressSummary: "Finished cursor backend + tests",
        nextStep: "Wire OrdersTable.tsx to nextCursor",
      }),
    });
    assert.equal(hoRes.status, 200);
    const hoJson = (await hoRes.json()) as { handoff: { toAgent: string; capsuleTokens: number; oneLineResumePrompt: string } };
    assert.equal(hoJson.handoff.toAgent, "antigravity");
    assert.ok(hoJson.handoff.capsuleTokens <= 650);
    assert.match(hoJson.handoff.oneLineResumePrompt, /mesh_get_capsule/);

    // Balanced multi-agent batch dispatch (4 subtasks spread across multiple distinct agents)
    const batchRes = await fetch(`${running.url}/api/dispatch/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectRoot: tmpProject,
        dryRun: true,
        subtasks: [
          { title: "Backend API", capability: "backend", prompt: "Build API" },
          { title: "Frontend UI", capability: "frontend", prompt: "Build UI" },
          { title: "Tests", capability: "testing", prompt: "Write tests" },
          { title: "Docs", capability: "docs", prompt: "Update README" },
        ],
      }),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = (await batchRes.json()) as { batch: { totalTasks: number; distribution: Record<string, number> } };
    assert.equal(batchJson.batch.totalTasks, 4);
    assert.ok(
      Object.keys(batchJson.batch.distribution).length >= 3,
      `Expected balanced spread across >=3 agents, got ${JSON.stringify(batchJson.batch.distribution)}`,
    );

    // Centered conversational Q&A endpoint (/api/ask) updates ambient background wall
    const askQuotaRes = await fetch(`${running.url}/api/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectRoot: tmpProject, query: "看看现在哪个平台额度还够用" }),
    });
    assert.equal(askQuotaRes.status, 200);
    const askQuota = (await askQuotaRes.json()) as { answer: string; wallMode: string; choices: unknown[] };
    assert.equal(askQuota.wallMode, "platforms");
    assert.ok(askQuota.answer.length > 10);
    assert.ok(askQuota.choices.length >= 2);

    const askSearchRes = await fetch(`${running.url}/api/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectRoot: tmpProject, query: "health" }),
    });
    assert.equal(askSearchRes.status, 200);
    const askSearch = (await askSearchRes.json()) as { answer: string; matchedMemoryIds?: string[] };
    assert.ok((askSearch.matchedMemoryIds?.length ?? 0) >= 1);

    // Physical entities read/write endpoints
    const entRes = await fetch(`${running.url}/api/entities?project=${encodeURIComponent(tmpProject)}`);
    assert.equal(entRes.status, 200);
    const entJson = (await entRes.json()) as { handoffDoc: { content: string; capsuleTokens: number } };
    assert.ok(entJson.handoffDoc.content.length > 0);

    const saveRes = await fetch(`${running.url}/api/entities/handoff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectRoot: tmpProject, action: "save_note", note: "Entity test memo" }),
    });
    assert.equal(saveRes.status, 200);

    // Smart Router natural transition: multi-domain vs single-domain
    const multiRouteRes = await fetch(`${running.url}/api/smart-route`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectRoot: tmpProject, query: "帮我做一个订单模块：后端接口逻辑 + 前端交互页面" }),
    });
    assert.equal(multiRouteRes.status, 200);
    const multiRoute = (await multiRouteRes.json()) as { routeType: string; lanes?: unknown[] };
    assert.equal(multiRoute.routeType, "multi_orchestrate");
    assert.ok((multiRoute.lanes?.length ?? 0) >= 2);

    const singleRouteRes = await fetch(`${running.url}/api/smart-route`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectRoot: tmpProject, query: "把登录页视觉样式改好看一点" }),
    });
    assert.equal(singleRouteRes.status, 200);
    const singleRoute = (await singleRouteRes.json()) as { routeType: string; targetPlatform: string };
    assert.equal(singleRoute.routeType, "single_handoff");
    assert.equal(singleRoute.targetPlatform, "antigravity");

    // Handoff recall API validates required parameters cleanly
    const recallBad = await fetch(`${running.url}/api/handoff/recall`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(recallBad.status, 400);

    const recallMiss = await fetch(`${running.url}/api/handoff/recall`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packetId: "non-existent", projectRoot: tmpProject, turnIndices: [1] }),
    });
    assert.equal(recallMiss.status, 200);
  });

  it("enforces token auth gate and safeDemo restrictions when configured", async () => {
    const secured = await startUiServer({
      port: 0,
      defaultProjectRoot: tmpProject,
      token: "test-secret-token",
      safeDemo: true,
    });
    try {
      const unauthRes = await fetch(`${secured.url}/api/state`);
      assert.equal(unauthRes.status, 401);

      const authRes = await fetch(`${secured.url}/api/state`, {
        headers: { Authorization: "Bearer test-secret-token" },
      });
      assert.equal(authRes.status, 200);

      // Safe Demo blocks live CLI dispatch (dryRun: false)
      const blockedLive = await fetch(`${secured.url}/api/dispatch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer test-secret-token",
        },
        body: JSON.stringify({
          projectRoot: tmpProject,
          taskTitle: "Live exec attempt",
          prompt: "Should be blocked in safeDemo",
          dryRun: false,
        }),
      });
      assert.equal(blockedLive.status, 403);

      // Malformed JSON returns 400 and oversized >1MB payload returns 413 cleanly
      const badJson = await fetch(`${secured.url}/api/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-secret-token" },
        body: "{bad-json",
      });
      assert.equal(badJson.status, 400);

      const tooBig = await fetch(`${secured.url}/api/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-secret-token" },
        body: JSON.stringify({ title: "big", summary: "big", detail: "X".repeat(1_100_000) }),
      });
      assert.equal(tooBig.status, 413);

      // Brute-force login rate limit triggers 429 on 5th failure
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const r = await fetch(`${secured.url}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: `wrong-${i}` }),
        });
        statuses.push(r.status);
      }
      assert.ok(statuses.includes(429), `Expected 429 rate limit in ${JSON.stringify(statuses)}`);
    } finally {
      await secured.close();
    }
  });
});
