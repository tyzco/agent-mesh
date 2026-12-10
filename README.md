# agent-mesh

[![CI](https://github.com/tyzco/agent-mesh/actions/workflows/ci.yml/badge.svg)](https://github.com/tyzco/agent-mesh/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)

> **Local-first, zero-LLM-cost native session migration & verifiable handoff receipts across OpenAI Codex, Antigravity, and Claude Code.**
>
> **纯本地、零额外 LLM 费用、可磁盘验真的三端会话原生迁移台**：把你散落在 **Codex / Antigravity / Claude Code** 里的对话一键无缝切换——保留选中的近期文本，较长条目单独标记截断，较早的可提取文本可按需回查。

---

## Why `agent-mesh`? / 为什么做它？

Developers juggle **Codex**, **Antigravity**, and **Claude Code** daily (hitting 5-hour quota limits, switching to a stronger frontend/backend model, or continuing a long refactor). Existing Markdown-only copy/paste or generic MCP memory tools leave two painful gaps:

1. **You lose native scrollback**: Opening the target client starts from a blank chat instead of letting you scroll up and read your recent turns naturally.
2. **"Trust me" black-box handoffs**: You never know if the transfer actually wrote to disk, preserved modified files, or silently dropped critical early requirements.

`agent-mesh` focuses laser-sharp on solving those two problems cleanly:

| Capability | What `agent-mesh` Does | Verified Benchmark |
| :--- | :--- | :--- |
| **4-Tier Text Context (0 LLM Cost)** | **L0** curated `.agent-mesh/MEMORY.md` (≤200 lines) · **L1** up to 8 recent text messages within the configured limits · **L2** noise-filtered/deduped distant summary · **L3** full transcript archived locally for on-demand MCP/UI recall | Real 8.69 MB (~2.54M tok) session compressed to **4,216 tok (99.83% saved)**; 2,000-turn linear compile in **182.5 ms** |
| **Native Scrollback Hydration** | Synthesizes native **Codex rollout JSONL** (`~/.codex/sessions/...` with UUIDv7 + `session_meta` + `response_item`) and native **Claude Code JSONL** (`~/.claude/projects/<slug>/...` with closed `parentUuid` chain); formats structured L2+L1 seeds for **Antigravity** | Synthetic Codex rollout passes official **`codex migrate-rollouts`** (`1 eligible, 0 failed`); Claude `parentUuid` chain 100% verified |
| **Disk-Verified Proof Receipt ("眼见为实")** | After every transfer, independently re-reads the target file on disk and displays: exact path, byte size, **SHA-256**, native JSONL integrity status, **L1 exact match %**, **mentioned-file path retention %**, honest platform caveats, and a live **spot-check button** to recall any compressed early turn | Historical fixture: **100% L1 match** and **100% file path references**. L3 recall **3.6 ms P95** (`8,345 RPS` @ 20 conc.) |
| **Three-Body Biosphere Constellation UI** | Zero-WebGL, 0% idle CPU dark-glass UI showing dynamically sized planets (Codex / Antigravity / Claude Code) with 100% inner-contained session capsules & recency-weighted pearls; drag any session onto another planet to transfer in **1 drag** | Cached sessions **1,333 RPS**; smart route **1,824 RPS**; 30-conc. compile **786.6 RPS (37.2 ms P95)**; ~100–160 MB RAM |
| **100% Local-First & Zero-DB** | No cloud relay required, no Docker, no external database, automatic secret redaction before writing handoffs, cross-platform CLI & clipboard support (macOS / Linux / Windows) | See Development & Tests for isolated and installed-client checks |

---

## Architecture / 四层文本交接架构

```mermaid
flowchart LR
  SRC["Source Session<br/>Codex / Antigravity / Claude"] --> COMP["Deterministic 4-Tier Engine<br/>0 LLM Cost · 99.8% Compression"]
  COMP --> L1["L1 Recent Text<br/>Up to 8 Messages"]
  COMP --> L2["L2 Distant Summary<br/>Noise Filter + 3-Gram Dedup + Git Diff"]
  COMP --> L3["L3 Full Archive<br/>On-Demand Spot-Check Recall"]
  L1 & L2 --> HYD["Native Hydrator<br/>Codex JSONL · Claude parentUuid · AGY Seed"]
  HYD --> PROOF["Independent Disk Verification Receipt<br/>SHA-256 · Native Format · L1 % · Live L3 Recall"]
```

---

## Quick Start / 快速开始

### Option 1: Run directly from GitHub (Node >= 20)

```bash
git clone https://github.com/tyzco/agent-mesh.git
cd agent-mesh
npm install
npm run build

# Check detected local CLIs, MCP configs & native format compatibility
node dist/cli.js doctor

# Launch the local Three-Body Constellation UI (100% local, zero cloud)
node dist/cli.js ui --port 4310 --project /path/to/your/project
```

Open **`http://127.0.0.1:4310/`**:
- **Drag** any session capsule or inner pearl onto another planet → writes native target history, opens the target client (or copies the exact `codex resume` / `claude --resume` command on Linux/Windows), and slides out the **Disk-Verified Transfer Proof Receipt**.
- **Click** any session → click **「透明核验还原度」** to preview L1 verbatim samples & live-recall any compressed early turn *before* switching.
- **Click** any planet badge → open the drill-down drawer showing every session on that platform.

### Option 2: Register MCP Server across Clients (Optional)

```bash
# Preview MCP registration changes safely (dry-run)
node dist/cli.js install --dry-run

# Wire agent-mesh MCP tools (mesh_get_capsule, mesh_post_delta, mesh_read_handoff_turn, ...)
node dist/cli.js install
```

### Safe Demo / Read-Only Preview Mode

```bash
node dist/cli.js ui --port 4310 --safe-demo
```

Never writes to `~/.codex`, `~/.claude`, or local project files; all proof receipts explicitly label themselves as preview-only.

---

## Honest Platform Boundaries / 透明边界声明

`agent-mesh` never hides what upstream clients don't support:

- **Codex & Claude Code**: Full native JSONL scrollback hydration + official `codex resume <id>` / `claude --resume <id>` recovery. If VS Code's Codex sidebar hasn't refreshed yet, click its refresh button or continue directly in the resumed CLI window.
- **Antigravity**: Upstream API currently exposes single-turn seeding rather than multi-bubble native history injection; `agent-mesh` cleanly structures L2 distant summary + L1 verbatim recent text within the configured limits into the opening turn and pins the conversation.
- **macOS vs Linux/Windows**: macOS supports 1-click Terminal/App auto-launch; Linux (`wl-copy`/`xclip`/`xsel`) and Windows (`clip`) hydrate native session files identically and automatically copy the exact official resume command to your clipboard.
- **Upstream Format Changes**: Local JSONL schemas are vendor internals; run `node dist/cli.js doctor` or `npm test` after upgrading Codex/Claude CLI to verify compatibility immediately.

---

## Empirical A/B & Stress Results / 实测数据

Measured on an Apple Silicon Mac against a real 8.69 MB (~2.54M token) Codex session (`node --test` + official `codex exec --ephemeral -s read-only --json`):

- **Live Codex CLI A/B (Same Codebase Review)**: Handoff via `agent-mesh` capsule + `.agent-mesh/CONTRACT.md` cut **uncached fresh input tokens by 45.5%** (`20,904` vs `38,330`), raised prefix cache hit rate from **62.5% → 80.4%**, and reduced blind directory exploration commands by **17%–25%**.
- **Concurrency Stress (1,200 requests, 0 errors)**:
  - `GET /api/sessions/all` (cached, 100 conc.): **1,333 RPS**, P95 `133 ms`, `98 MB` RSS
  - `POST /api/smart-route` (100 conc.): **1,824 RPS**, P95 `73 ms`
  - `POST /api/handoff/compile` (real 8.69 MB, 30 conc.): **786.6 RPS**, P95 `37.2 ms`
  - `POST /api/handoff/recall` (live 8.69 MB, 20 conc.): **8,345 RPS**, P95 `3.6 ms`

---

## Receipt Scope / 回执范围

For supported native JSONL writes, the receipt compares complete normalized message text and order on disk. It marks clipped entries. Preview, a local Markdown handoff, and an Antigravity API acknowledgement are separate from native-file verification. A file-path match verifies a reference in the handoff. Run a target-client continuation test to confirm the new agent can actually carry out the task.

## 可恢复的模型协作

所有客户端连接同一个 Agent Mesh 服务，或使用同一个 `AGENT_MESH_HOME` 和项目根目录。协调员可用 MCP 的 `mesh_collaborate`，或者把同一份 JSON 交给 `node dist/cli.js collaborate --project /path/to/repo`。现有的原生会话交接仍可用于迁移旧对话。

| 动作 | 输入 | 结果 |
| --- | --- | --- |
| `open` | `key`、`title`、`brief`、`acceptance`、可选 `dependsOn` 任务 ID 列表 | 建立任务。重发相同请求可拿到原任务。 |
| `claim` | `taskId`、`agent`、`requestId` | 给桌面 Agent 领取。返回本次 `attemptId`、任务要求、最近检查点和已验收的依赖。 |
| `run` | 与 `claim` 相同，可选 `isolate` 和 `timeoutMs` | 拉起已配置的 CLI。默认给每个任务独立 Git 工作树，同一任务换人会复用已有工作树。 |
| `report` | `taskId`、`attemptId`、`kind`、`summary`、可选 `next` 和 `evidence` | 保存检查点 `checkpoint`、报告阻塞 `blocked` 或交付待验收 `review`。检查点需写明下一步，送审须附证据。 |
| `accept` / `request_changes` | `taskId`、`attemptId`，分别填写 `evidence` 或 `feedback` | 通过验收后释放下游任务，或带反馈重新分派。 |
| `get` | `taskId` | 查看任务、全部派单、检查点、回执、工作树和审批。 |

```bash
npm run build
node dist/cli.js collaborate --project "$PWD" <<'JSON'
{"action":"open","key":"demo-review","title":"Schema review","brief":"Review the sample schema without editing it.","acceptance":"List one invariant and the test covering it."}
JSON
```

CLI 要求桌面和命令行使用同一个绝对仓库路径。带修改的工作保留在返回的工作树里供检查。收到限流或确认旧执行端已停工后，可以换 Agent，并使用新的 `requestId`。如发送方中途断开，先用 `get` 读取原派单。重试同一个 `requestId` 可查回原派单，旧 `attemptId` 的回传会被拒绝。协调员负责核验报告和变更，再提交 `accept`。下游在此之前保持等待。

本轮对照的开源实现：

| 项目 | 借鉴到 Agent Mesh 的做法 |
| --- | --- |
| [Orca](https://orca.dev/docs/cli/orchestration) | 任务与每次执行分开编号，回传只对应当前派单。 |
| [Agent Orchestrator](https://github.com/OrchestratorInc/agent-orchestrator) | 并行任务各自用工作树。同一任务改派后沿用已有文件和改动。 |
| [LangGraph](https://docs.langchain.com/oss/python/langgraph/persistence) | 检查点和执行结果持久化。后续任务读取确认后的上游结果。 |

## Development & Tests / 开发与测试

```bash
npm run typecheck
npm test
# Optional, requires an installed Codex CLI with migrate-rollouts
AGENT_MESH_TEST_NATIVE_CODEX=1 npm test
```

## License

[MIT](LICENSE)
