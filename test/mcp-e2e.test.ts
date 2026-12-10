import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

describe("agent-mesh MCP stdio end-to-end", () => {
  let tmpHome: string;
  let tmpProject: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-e2e-home-"));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-e2e-proj-"));
  });

  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("shares context across simulated agents over real MCP stdio transport", async () => {
    const cliPath = path.resolve("dist/cli.js");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, "serve", "--project", tmpProject],
      env: {
        ...process.env,
        AGENT_MESH_HOME: tmpHome,
      },
    });

    const client = new Client({ name: "e2e-test-client", version: "0.1.0" });
    await client.connect(transport);

    try {
      const toolsRes = await client.listTools();
      const toolNames = toolsRes.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "mesh_batch_balance",
        "mesh_collaborate",
        "mesh_dispatch_task",
        "mesh_get_capsule",
        "mesh_handoff",
        "mesh_list_tasks",
        "mesh_post_delta",
        "mesh_post_message",
        "mesh_query_memory",
        "mesh_quota_status",
        "mesh_read_handoff_turn",
        "mesh_read_messages",
        "mesh_rescue_session",
        "mesh_sync_local",
        "mesh_task_upsert",
      ]);

      const opened = await client.callTool({
        name: "mesh_collaborate",
        arguments: { command: { action: "open", key: "orders", title: "Orders", brief: "Draft", acceptance: "Review" } },
      });
      assert.equal(opened.isError, undefined);
      const taskId = JSON.parse((opened.content as Array<{ text: string }>)[0].text).id;
      const assigned = await client.callTool({
        name: "mesh_collaborate",
        arguments: { command: { action: "claim", taskId, agent: "antigravity", requestId: "orders-first" } },
      });
      assert.match((assigned.content as Array<{ text: string }>)[0].text, /"claimed": true/);

      // Agent A (Codex) posts a contract + rejected alternative
      const postRes = await client.callTool({
        name: "mesh_post_delta",
        arguments: {
          kind: "contract",
          title: "GET /api/orders response",
          summary: "Returns { items: Order[], nextCursor: string | null }",
          detail: "Order has id, amountCents, currency, status.",
          author: "codex",
          tags: ["api", "orders"],
          files: ["src/routes/orders.ts"],
        },
      });
      const postText = (postRes.content as Array<{ text: string }>)[0].text;
      assert.match(postText, /Recorded \[contract:mem_/);

      // Agent B (Antigravity) resumes via low-token capsule
      const capRes = await client.callTool({
        name: "mesh_get_capsule",
        arguments: { focus: "orders", maxTokens: 500 },
      });
      const capText = (capRes.content as Array<{ text: string }>)[0].text;
      assert.match(capText, /GET \/api\/orders response/);
      assert.match(capText, /\[\+detail\]/);

      // Agent B lazy-pulls the full schema
      const queryRes = await client.callTool({
        name: "mesh_query_memory",
        arguments: { query: "orders" },
      });
      const queryText = (queryRes.content as Array<{ text: string }>)[0].text;
      assert.match(queryText, /amountCents/);

      // Cross-agent dialogue message via MCP
      await client.callTool({
        name: "mesh_post_message",
        arguments: {
          from: "antigravity",
          to: ["codex"],
          content: "Should status include refunded in GET /api/orders?",
        },
      });
      const readMsgRes = await client.callTool({
        name: "mesh_read_messages",
        arguments: { recipient: "codex" },
      });
      const readMsgText = (readMsgRes.content as Array<{ text: string }>)[0].text;
      assert.match(readMsgText, /refunded/);

      // Dry-run dispatch through MCP
      const dispatchRes = await client.callTool({
        name: "mesh_dispatch_task",
        arguments: {
          taskTitle: "Build Orders Table UI",
          prompt: "Render orders list using GET /api/orders.",
          capability: "frontend",
          dryRun: true,
        },
      });
      const dispatchText = (dispatchRes.content as Array<{ text: string }>)[0].text;
      assert.match(dispatchText, /"status": "dry_run"/);
    } finally {
      await client.close();
    }
  });
});
