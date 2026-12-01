# agent-mesh

[![CI](https://github.com/tyzco/agent-mesh/actions/workflows/ci.yml/badge.svg)](https://github.com/tyzco/agent-mesh/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)

> **Local-first, zero-LLM-cost native session migration & verifiable handoff receipts across OpenAI Codex, Antigravity, and Claude Code.**
>
> **纯本地、零额外 LLM 费用、可磁盘验真的三端会话原生迁移台**：把你散落在 **Codex / Antigravity / Claude Code** 里的对话一键无缝切换——往上划直接看到最近 8 轮原样历史，远期历史省 99.8% Token 且随时按需抽查原文，所有数据 100% 留在本机。

---

## Why `agent-mesh`? / 为什么做它？

Developers juggle **Codex**, **Antigravity**, and **Claude Code** daily (hitting 5-hour quota limits, switching to a stronger frontend/backend model, or continuing a long refactor). Existing Markdown-only copy/paste or generic MCP memory tools leave two painful gaps:

1. **You lose native scrollback**: Opening the target client starts from a blank chat instead of letting you scroll up and read your recent turns naturally.
2. **"Trust me" black-box handoffs**: You never know if the transfer actually wrote to disk, preserved modified files, or silently dropped critical early requirements.

`agent-mesh` focuses laser-sharp on solving those two problems cleanly:

| Capability | What `agent-mesh` Does | Verified Benchmark |
| :--- | :--- | :--- |
| **4-Tier Lossless Memory Pyramid (0 LLM Cost)** | **L0** curated `.agent-mesh/MEMORY.md` (≤200 lines) · **L1** last 8 turns **100% verbatim** · **L2** noise-filtered/deduped distant summary · **L3** full transcript archived locally for on-demand MCP/UI recall | Real 8.69 MB (~2.54M tok) session compressed to **4,216 tok (99.83% saved)**; 2,000-turn linear compile in **182.5 ms** |
| **Native Scrollback Hydration** | Synthesizes native **Codex rollout JSONL** (`~/.codex/sessions/...` with UUIDv7 + `session_meta` + `response_item`) and native **Claude Code JSONL** (`~/.claude/projects/<slug>/...` with closed `parentUuid` chain); formats structured L2+L1 seeds for **Antigravity** | Synthetic Codex rollout passes official **`codex migrate-rollouts`** (`1 eligible, 0 failed`); Claude `parentUuid` chain 100% verified |
| **Disk-Verified Proof Receipt ("眼见为实")** | After every transfer, independently re-reads the target file on disk and displays: exact path, byte size, **SHA-256**, native JSONL integrity status, **L1 exact match %**, **modified file retention %**, honest platform caveats, and a live **spot-check button** to recall any compressed early turn | **100% L1 verbatim match**, **100% file retention**, live L3 recall **3.6 ms P95** (`8,345 RPS` @ 20 conc.) |
| **Three-Body Biosphere Constellation UI** | Zero-WebGL, 0% idle CPU dark-glass UI showing dynamically sized planets (Codex / Antigravity / Claude Code) with 100% inner-contained session capsules & recency-weighted pearls; drag any session onto another planet to transfer in **1 drag** | Cached sessions **1,333 RPS**; smart route **1,824 RPS**; 30-conc. compile **786.6 RPS (37.2 ms P95)**; ~100–160 MB RAM |
| **100% Local-First & Zero-DB** | No cloud relay required, no Docker, no external database, automatic secret redaction before writing handoffs, cross-platform CLI & clipboard support (macOS / Linux / Windows) | 22/22 automated tests across 10 suites (Node 20 & 22 CI) |

---

## Architecture / 四层无损迁移架构

```mermaid
flowchart LR
  SRC["Source Session<br/>Codex / Antigravity / Claude"] --> COMP["Deterministic 4-Tier Engine<br/>0 LLM Cost · 99.8% Compression"]
  COMP --> L1["L1 Verbatim Tail<br/>Recent 8 Turns 100% Exact"]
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
- **Antigravity**: Upstream API currently exposes single-turn seeding rather than multi-bubble native history injection; `agent-mesh` cleanly structures L2 distant summary + L1 verbatim recent 8 turns into the opening turn and pins the conversation.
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

## Development & Tests / 开发与测试

```bash
npm run typecheck
npm test
```

## License

[MIT](LICENSE)
