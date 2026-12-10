import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startUiServer, type RunningUiServer } from "../src/ui-server.js";

describe("remote Streamable HTTP /mcp & SSE live runs", () => {
  let tmpHome: string;
  let tmpProject: string;
  let running: RunningUiServer;
  const origHome = process.env.AGENT_MESH_HOME;

  beforeEach(async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-v10-home-"));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-v10-proj-"));
    process.env.AGENT_MESH_HOME = tmpHome;
    running = await startUiServer({
      port: 0,
      defaultProjectRoot: tmpProject,
      token: "cloud-secret-token",
      safeDemo: true,
    });
  });

  afterEach(async () => {
    await running.close();
    process.env.AGENT_MESH_HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("blocks unauthenticated /mcp and advertises the collaboration tool over Streamable HTTP with Bearer token", async () => {
    const unauth = await fetch(`${running.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauth.status, 401);

    const transport = new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer cloud-secret-token",
        },
      },
    });

    const client = new Client({ name: "remote-http-test", version: "1.0.0" });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === "mesh_collaborate"));
      const refused = await client.callTool({
        name: "mesh_collaborate",
        arguments: { command: { action: "open", key: "demo", title: "Demo", brief: "Draft", acceptance: "Review" } },
      });
      assert.equal(refused.isError, true);
      assert.match((refused.content as Array<{ text: string }>)[0].text, /disabled in safe demo/);

      await client.callTool({
        name: "mesh_post_delta",
        arguments: {
          kind: "contract",
          title: "Cloud Remote Sync Contract",
          summary: "Clients connect via Streamable HTTP /mcp with Bearer token.",
          author: "claude",
        },
      });

      const cap = await client.callTool({
        name: "mesh_get_capsule",
        arguments: { focus: "Cloud Remote" },
      });
      const text = (cap.content as Array<{ text: string }>)[0].text;
      assert.match(text, /Cloud Remote Sync Contract/);
    } finally {
      await client.close();
    }
  });

  it("starts a simulated SSE live run in safeDemo mode and supports cancellation", async () => {
    const startRes = await fetch(`${running.url}/api/runs/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer cloud-secret-token",
      },
      body: JSON.stringify({
        projectRoot: tmpProject,
        taskTitle: "Streamable checkout UI",
        prompt: "Build checkout summary panel",
        capability: "frontend",
        simulate: true,
      }),
    });
    assert.equal(startRes.status, 202);
    const { run } = (await startRes.json()) as { run: { runId: string; status: string } };
    assert.equal(run.status, "running");

    const cancelRes = await fetch(`${running.url}/api/runs/cancel`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer cloud-secret-token",
      },
      body: JSON.stringify({ runId: run.runId }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelJson = (await cancelRes.json()) as { run: { status: string } };
    assert.equal(cancelJson.run.status, "cancelled");
  });
});
