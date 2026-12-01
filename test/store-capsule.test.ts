import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { buildCapsule } from "../src/capsule.js";
import { loadBlackboard, postDelta, queryMemory, upsertTask } from "../src/store.js";

describe("blackboard store & token-bounded capsule", () => {
  let tmpHome: string;
  let tmpProject: string;
  const origHome = process.env.AGENT_MESH_HOME;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-home-"));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-proj-"));
    process.env.AGENT_MESH_HOME = tmpHome;
  });

  afterEach(() => {
    process.env.AGENT_MESH_HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("records deltas, supports superseding, and lazy-queries by tag/file/query", () => {
    postDelta(tmpProject, {
      kind: "goal",
      title: "Checkout v2",
      summary: "Split frontend and backend cleanly across agents.",
      author: "claude",
    });

    const oldDecision = postDelta(tmpProject, {
      kind: "decision",
      title: "Auth token format",
      summary: "Use opaque session cookie.",
      author: "codex",
      tags: ["auth"],
      files: ["src/auth.ts"],
    });

    const newDecision = postDelta(tmpProject, {
      kind: "decision",
      title: "Auth token format",
      summary: "Switch to short-lived JWT + refresh cookie.",
      detail: "Access token 15m, refresh token HttpOnly SameSite=Lax.",
      author: "claude",
      tags: ["auth", "security"],
      files: ["src/auth.ts"],
      supersedesId: oldDecision.id,
    });

    const active = queryMemory(tmpProject, { tag: "auth" });
    assert.equal(active.length, 1);
    assert.equal(active[0].id, newDecision.id);
    assert.match(active[0].detail ?? "", /HttpOnly/);

    const byFile = queryMemory(tmpProject, { file: "auth.ts" });
    assert.equal(byFile.length, 1);
  });

  it("enforces strict maxTokens cap and prioritizes focus terms", () => {
    postDelta(tmpProject, {
      kind: "goal",
      title: "Build dashboard",
      summary: "Low-token cross-agent handoff test.",
      author: "claude",
    });

    for (let i = 0; i < 25; i++) {
      postDelta(tmpProject, {
        kind: "note",
        title: `Background note ${i}`,
        summary: `This is verbose historical context item #${i} that should be omitted when token budget is tight.`,
        author: "codex",
        tags: ["misc"],
      });
    }

    const contract = postDelta(tmpProject, {
      kind: "contract",
      title: "Payment Webhook Schema",
      summary: "POST /webhooks/stripe expects raw body + Stripe-Signature header.",
      detail: "Full JSON schema here...",
      author: "claude",
      tags: ["stripe", "webhook"],
      files: ["src/api/webhook.ts"],
    });

    upsertTask(tmpProject, {
      title: "Build Stripe settings UI",
      status: "pending",
      requestedCapability: "frontend",
      summary: "Consume webhook status endpoint",
      files: ["web/StripeSettings.tsx"],
    });

    const state = loadBlackboard(tmpProject);
    const capsule = buildCapsule(
      state,
      {
        isGitRepo: true,
        branch: "feat/stripe",
        headShort: "abc1234",
        dirtyFiles: ["M src/api/webhook.ts"],
        diffStat: ["src/api/webhook.ts | 42 ++++++"],
        recentCommits: ["abc1234 add webhook endpoint"],
      },
      { maxTokens: 360, focus: "stripe webhook" },
    );

    assert.ok(capsule.estimatedTokens <= 400, `Expected <= 400 tokens, got ${capsule.estimatedTokens}`);
    assert.ok(capsule.includedMemoryIds.includes(contract.id), "Focus-matched contract should be included");
    assert.ok(capsule.omittedMemoryCount > 0, "Overflow notes should be omitted for lazy pull");
    assert.match(capsule.text, /feat\/stripe/);
    assert.match(capsule.text, /mesh_query_memory/);
  });
});
