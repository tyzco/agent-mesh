import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { collaborate } from "../src/collaboration.js";
import { getDefaultAgents, upsertTask } from "../src/store.js";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-collaboration-"));
const project = path.join(temp, "repo");
const home = path.join(temp, "home");
const cli = path.resolve("dist/cli.js");
const env = { ...process.env, AGENT_MESH_HOME: home };

after(() => fs.rmSync(temp, { recursive: true, force: true }));

function command(input: object) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "collaborate", "--project", project], { env, timeout: 12000 });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

async function call(input: object) {
  const response = await command(input);
  assert.equal(response.status, 0, response.stderr);
  return JSON.parse(response.stdout);
}

function worker(name: string, script: string) {
  const file = path.join(temp, name);
  fs.writeFileSync(file, "#!/usr/bin/env node\n" + script, { mode: 0o755 });
  return file;
}

test("collaborates across processes, resumes the same worktree, and releases only accepted dependencies", async () => {
  fs.mkdirSync(project);
  fs.mkdirSync(home);
  execFileSync("git", ["init", "-q"], { cwd: project });
  const note = path.join(project, "notes.txt");
  fs.writeFileSync(note, "Original checkout\n");
  execFileSync("git", ["add", "notes.txt"], { cwd: project });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "Fixture"], { cwd: project });
  const commands: Record<string, string> = {
    antigravity: worker("agy-fixture", `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      if (args[0] !== "-p" || args[2] !== "--output-format" || args[3] !== "json") process.exit(2);
      if (!args[1].includes("Keep the ivory label")) process.exit(3);
      fs.writeFileSync("notes.txt", "Draft survives a failed worker\\n");
      process.stderr.write("429 usage limit\\n");
      process.exitCode = 1;
    `),
    claude: worker("claude-fixture", `
      const fs = require("node:fs");
      const prompt = process.argv[3] || "";
      if (!prompt.includes("Keep the ivory label") || !prompt.includes("rate limit") ||
          fs.readFileSync("notes.txt", "utf8") !== "Draft survives a failed worker\\n") process.exit(4);
      fs.appendFileSync("notes.txt", "Completed by replacement worker\\n");
      console.log(JSON.stringify({ result: "proof: ivory-label" }));
    `),
    codex: worker("codex-fixture", `
      if (!process.argv.slice(2).join(" ").includes("proof: ivory-label")) process.exit(5);
      console.log("Checked the accepted upstream report.");
    `),
  };
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 1, quota: {},
    agents: getDefaultAgents().map((agent) => ({ ...agent, command: commands[agent.id] ?? agent.command })),
  }));

  const open = { action: "open", key: "draft", title: "Draft", brief: "Keep the ivory label",
    acceptance: "Provide proof of the ivory label" };
  const duplicates = await Promise.all([call(open), call(open)]);
  const [draft] = duplicates;
  assert.equal(duplicates[1].id, draft.id);
  const conflicting = await command({ ...open, acceptance: "Different acceptance" });
  assert.equal(conflicting.status, 1);
  assert.match(conflicting.stderr, /different brief/);

  const reviewed = await call({
    action: "open", key: "verify", title: "Verify", brief: "Check the accepted draft",
    acceptance: "Return a verification note", dependsOn: [draft.id],
  });
  const startReview = { action: "run", taskId: reviewed.id, agent: "codex", requestId: "verify-1" };
  assert.match((await command(startReview)).stderr, /Waiting for acceptance/);

  const firstRun = { action: "run", taskId: draft.id, agent: "antigravity", requestId: "agy-1" };
  const results = await Promise.all([call(firstRun), call(firstRun)]);
  assert.equal(results.filter((item) => item.claimed).length, 1);
  assert.equal(results[0].attemptId, results[1].attemptId);
  const first = await call({ action: "get", taskId: draft.id });
  assert.equal(first.status, "blocked");
  assert.equal(first.collaboration.attempts.length, 1);
  assert.match(first.collaboration.attempts[0].receipt.summary, /rate limit/);
  assert.equal(fs.readFileSync(note, "utf8"), "Original checkout\n");

  const next = await call({ action: "run", taskId: draft.id, agent: "claude", requestId: "claude-1" });
  assert.equal(next.task.status, "review");
  assert.deepEqual(next.task.collaboration.attempts[1].receipt.evidence, ["proof: ivory-label"]);
  assert.deepEqual(next.task.collaboration.attempts[1].worktree, first.collaboration.attempts[0].worktree);
  const stale = await command({
    action: "report", taskId: draft.id, attemptId: results[0].attemptId,
    kind: "review", summary: "Late response", evidence: ["not accepted"],
  });
  assert.match(stale.stderr, /Stale attempt/);
  assert.match((await command(startReview)).stderr, /Waiting for acceptance/);

  const approve = { action: "accept", taskId: draft.id, attemptId: next.attemptId, evidence: "Checked the draft and proof." };
  assert.equal((await call(approve)).status, "done");
  assert.equal((await call(approve)).status, "done");
  assert.equal((await call(startReview)).task.status, "review");
});

test("persists manual checkpoints, supports review changes, and rejects unverified closure", async () => {
  const previous = process.env.AGENT_MESH_HOME;
  process.env.AGENT_MESH_HOME = home;
  try {
    const created = await collaborate(project, { action: "open", key: "manual", title: "Draft",
      brief: "Create a draft", acceptance: "An independent coordinator checks the result." });
    assert.ok("id" in created);
    const taskId = created.id;
    const input = { action: "claim", taskId, agent: "antigravity", requestId: "desktop-1" };
    const first = await collaborate(project, input);
    assert.ok("attemptId" in first);
    const checkpoint = { action: "report", taskId, attemptId: first.attemptId, kind: "checkpoint",
      summary: "Draft exists", next: "Review the examples" };
    await collaborate(project, checkpoint);
    await assert.rejects(collaborate(project, { action: "accept", taskId, attemptId: first.attemptId,
      evidence: "Too soon" }), /Only a submitted result/);
    assert.throws(() => upsertTask(project, { id: taskId, title: "Legacy", status: "done", summary: "Skip review" }),
      /Use mesh_collaborate/);
    await collaborate(project, { ...checkpoint, kind: "review", evidence: ["Handed off draft"] });
    await collaborate(project, { action: "request_changes", taskId,
      attemptId: first.attemptId, feedback: "Add a mobile example" });
    const second = await collaborate(project, { ...input, agent: "codex", requestId: "codex-2" });
    assert.ok("context" in second);
    assert.equal(second.context?.latestCheckpoint?.next, "Review the examples");
    assert.equal(second.context?.previousAttempt?.reviewFeedback, "Add a mobile example");
  } finally {
    if (previous === undefined) delete process.env.AGENT_MESH_HOME;
    else process.env.AGENT_MESH_HOME = previous;
  }
});

test("records a timeout even when the worker ignores graceful termination", async () => {
  const stubborn = worker("stubborn", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 50);');
  const configPath = path.join(home, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.agents.find((agent: { id: string }) => agent.id === "claude").command = stubborn;
  fs.writeFileSync(configPath, JSON.stringify(config));
  const task = await call({ action: "open", key: "timeout", title: "Timeout",
    brief: "Simulate a stuck worker", acceptance: "Timeout is durably recorded." });
  const result = await call({ action: "run", taskId: task.id, requestId: "stubborn-1",
    agent: "claude", isolate: false, timeoutMs: 250 });
  assert.equal(result.task.status, "blocked");
  assert.match(result.task.collaboration.attempts[0].receipt.summary, /timed out/);
  const fresh = await call({ action: "claim", taskId: task.id, requestId: "stubborn-2", agent: "codex" });
  assert.equal(fresh.task.status, "in_progress");
  assert.notEqual(fresh.attemptId, result.attemptId);
});
