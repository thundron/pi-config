# pi-config

Personal [pi-coding-agent](https://github.com/earendil-works/pi-mono) setup — cross-platform wrapper, calibrated `CDEngine` model router, `pi subagent` CLI, and personal extensions synced across macOS, Linux, WSL, and native Windows.

This is **not** a fork of `pi-mono`; Pi installs normally via `npm install -g @earendil-works/pi-coding-agent` (or `brew install`), and this repo links the wrapper, config, skills, and extensions into `~/.local/bin/` and `~/.pi/agent/`.

## Install

### macOS / Linux / WSL

```bash
git clone git@github.com:thundron/pi-config.git ~/dev/pi-config
~/dev/pi-config/install.sh
```

`install.sh` is idempotent: it symlinks tracked files, backs up pre-existing real files (`*.pre-symlink.<ts>`), unlinks retired extensions, and warns on `settings.json` drift without clobbering. Ensure `~/.local/bin` precedes the real `pi` binary on `$PATH`.

### Native Windows (PowerShell)

Pi requires Bash on Windows ([Git for Windows](https://git-scm.com/download/win) is sufficient):

```powershell
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
Set-ExecutionPolicy -Scope Process Bypass
.\install.ps1
```

`install.ps1` installs `pi` (Git Bash), `pi.ps1`, and `pi.cmd` under `%USERPROFILE%\.local\bin` and moves it to the front of your user `PATH`. Without Developer Mode or elevation it safely falls back to same-volume hard links (**re-run `.\install.ps1` after `git pull`**). Verify in a new terminal with `where.exe pi` and `pi --version`.

## What's Tracked

### Linked files (`install.sh` & `install.ps1`)

| Destination | Repo path |
| --- | --- |
| `~/.local/bin/pi` (+ `pi.ps1`, `pi.cmd` on Windows) | `bin/pi` (+ `bin/pi.ps1`, `bin/pi.cmd`) |
| `~/.local/bin/pi-wrapper*.cjs`, `anthropic-prompt.ts` | `bin/pi-wrapper.cjs`, `bin/pi-wrapper-policy.cjs`, `bin/anthropic-prompt.ts` |
| `~/.local/bin/pi-subagent*.cjs` | `bin/pi-subagent.cjs`, `bin/pi-subagent-policy.cjs` |
| `~/.local/bin/pi-mcp*.cjs` | `bin/pi-mcp.cjs`, `bin/pi-mcp-policy.cjs` |
| `~/.local/bin/pi-busd` / `pi-bus-client.cjs` | `bus/` (Zig 0.17.1 local event-bus sidecar, ~1–2 MiB RAM, muxed RPC + WAL pub/sub + SSE) + `bin/pi-bus-client.cjs` |
| `~/.local/bin/pi-watch.cjs` | `bin/pi-watch.cjs` (real-time `pi-busd` socket subscriber with zero-CPU kernel `fs.watch` fallback) |
| `~/.local/bin/pi-router*.cjs` | `bin/pi-router.cjs`, `bin/pi-router-policy.cjs`, `bin/pi-router-features.cjs` |
| `~/.gemini/config/plugins/pi-orchestrator/` | `antigravity/pi-orchestrator/*` (Antigravity plugin, MCP server, quota-guard hook, Pi Swarm Studio UI) |
| `~/.pi/agent/{system-prompt.txt,model-routing.json}` | `agent/system-prompt.txt`, `agent/model-routing.json` |
| `~/.pi/agent/router-{core.wasm,encoder.json,arms.json}` | `agent/router-core.wasm`, `agent/router-encoder.json`, `agent/router-arms.json` |
| `~/.pi/agent/benchmarks/routing/{tasks,verify}.mjs` | `benchmarks/routing/tasks.mjs`, `benchmarks/routing/verify.mjs` |
| `~/.pi/agent/extensions/*.ts` | `guardian.ts`, `subagents.ts`, `goal-mode.ts`, `compaction.ts`, `context-diet.ts`, `session-archive.ts`, `tool-pairing-guard.ts`, `background-procs.ts` |
| `~/.pi/agent/extensions/lib/*.ts` | `clock-line.ts`, `goal-stalls.ts`, `goal-worker-usage.ts`, `multi-agent-mode.ts`, `session-archive.ts`, `subagent-router.ts`, `subagent-safety.ts` |
| `~/.pi/agent/skills/subagents/SKILL.md` | `agent/skills/subagents/SKILL.md` |
| `~/.pi/agent/skills/shape-contracts/{SKILL.md,review.mjs}` | `agent/skills/shape-contracts/SKILL.md`, `agent/skills/shape-contracts/review.mjs` |
| `~/.pi/agent/roles/{awaiter,explorer,worker}.json` | `agent/roles/awaiter.json`, `agent/roles/explorer.json`, `agent/roles/worker.json` |
| `~/.pi/agent/execpolicy.example.json` | `agent/execpolicy.example.json` |

### Copy-synced file

| Destination | Repo path | Notes |
| --- | --- | --- |
| `~/.pi/agent/settings.json` | `agent/settings.json` | Pi rewrites `lastChangelogVersion` at runtime, so it stays a copy. Installers ignore `lastChangelogVersion` when checking drift. |

## Core Components

### 1. Pi Wrapper (`bin/pi*`, `bin/anthropic-prompt.ts`)

- Auto-detects the real `pi` binary on `$PATH` (matching hard-linked wrappers by inode) and loads managed Node installs (`~/.pi/agent/bin/pi-launcher.js`) in-process.
- Applies `~/.pi/agent/system-prompt.txt` only when the active provider is `anthropic` (including across `/model` switches), stepping aside if `--system-prompt` / `--system-prompt-file` is passed.
- Probes idle non-TTY stdin pipes briefly (`PI_STDIN_TIMEOUT_MS`, default 250 ms) so headless/IDE callers don't hang in `readPipedStdin()`.
- Appends a compact model-routing hint on `stderr` for `pi --list-models` (keeping `stdout` pipe-clean).
- **Escape hatches:** `PI_NO_SPOOF=1`, `PI_REAL=/path/to/pi`, `PI_STDIN_WAIT=1`, `PI_NO_ROUTING_HINT=1`, `PI_PROMPT_FILE=/path/to/prompt.txt`.

### 2. `pi subagent` CLI & Bayesian IRT Router (`bin/pi-subagent*`, `bin/pi-router*`)

Powered by [**CDEngine**](https://github.com/thundron/CDEngine) ([`CDE-Cortex-1` on Hugging Face](https://huggingface.co/thundron/cde-cortex-1)) via the bundled 14.5 KB WebAssembly module (`agent/router-core.wasm`) and public-only weights trained on 6 benchmarks through Dec 2026:

- `pi subagent run [--model auto|<provider/model>] [--role worker|explorer|awaiter] [--verify-cmd <cmd>] [--budget-usd <n>] [--max-turns <n>] [--max-error-streak <n>] [--worktree-root <dir>] [--json] "<instruction>"` — defaults to `--model auto`, running a guarded `pi -p --mode json` child (or verified two-stage cascade with `--verify-cmd`), automatic provider auth & content-policy failover, live runaway kill switches, ephemeral worktree cleanup, and telemetry.
- `pi subagent route [--role ...] [--verify-cmd ...] [--explain] [--json] "<instruction>"` — dry-run inspection of 4-channel Context Digest features, posterior predictions, and decision rationale.
- `pi subagent calibrate <provider/model> [--efforts "low,medium"] [--max-probes 12]` — runs 12 live calibration tasks against `benchmarks/routing/` and persists calibrated model profiles locally to `~/.pi/agent/router-arms.local.json` (never committed).
- `pi subagent models [filter] [--json]` — lists authenticated models with costs and routing tiers.
- `pi subagent doctor [--prune] [--reset-auth] [--json]` — inspects active/orphaned worker PIDs, `~/.pi/fleet/` disk footprint, and cached provider auth health (`--prune` zstd-compresses settled `events.jsonl` logs and cleans stale temp instruction files; `--reset-auth` clears `provider-health.json`).
- **Activity-aware watchdog (zero artificial caps):** By default, active workers making forward progress run for as long as the task requires while a 5-minute silence/stall watchdog catches genuinely hung processes. Settled `events.jsonl` logs auto-compress to `.jsonl.zst`.
- **Passive online calibration & drift detection:** Verified runs (both `auto` and explicit `--model`) update local posteriors and track CUSUM drift automatically; unverified failures trigger symmetric quarantine so broken arms stop burning quota.
- **Companion scripts:**
  - `node scripts/sync-cdengine.mjs [path/to/CDEngine]` — syncs `router-core.wasm`, encoder/arms JSON, and the CAT benchmark suite from a local `CDEngine` checkout.
  - `node scripts/router-report.mjs [--input ~/.pi/fleet/router-ledger.jsonl] [--out-dir <dir>] [--json]` — aggregates live counterfactual telemetry from the router ledger into summary metrics and SVG charts.

### 3. Extensions (`agent/extensions/`)

| Extension | Purpose & runtime surface |
| --- | --- |
| `guardian.ts` | Loaded inside every sub-agent child: enforces role tool allowlists (`explorer`/`worker`/`awaiter`), prefix-rule execpolicy + `deny_commands`, banned-phrase auto-steer, chronological `<clock>` persistence, 2-turn wrap-up steering before explicit turn caps, and `/done`, `/halt`, `/guardian`. |
| `board.ts` | Optional lock-free byte-offset shared board (`board_post` / `board_read`) with EOF-initialized `turn_end` auto-inbox steering (`@self` / `@all`) without mutating `systemPrompt`. |
| `subagents.ts` | Model-driven parallel dispatch (`subagent_spawn`, `subagent_wait`, `subagent_list`, `subagent_close`) with `model: "auto"` routing, live runaway kill switches (`budget_usd`, `max_turns`, `max_error_streak`), ephemeral git worktree cleanup, and `/subagents [ls\|route\|mode\|abort\|fire\|cap]`. |
| `goal-mode.ts` | Persistent autonomous objective across turns (`/goal [text\|pause\|resume\|clear\|budget ...]`, `update_goal` tool) with token budgets, worker token attribution, and stall-streak classification. |
| `compaction.ts` | Proactive compaction trigger at 50% usage on large-context models plus bounded chunked summarization (`/compaction [on\|off\|trigger\|diet]`). |
| `context-diet.ts` | Non-destructive in-flight compression of old tool results before each LLM call (`/context-diet ...`, `PI_CONTEXT_DIET_*`); leaves on-disk session history intact. |
| `session-archive.ts` | Moves pre-compaction entries into sidecar zstd chunks to keep live session files fast (`session_archive_search`, `/session-archive search\|restore`). |
| `tool-pairing-guard.ts` | Repairs orphaned Anthropic `tool_result` / dangling `tool_use` blocks right before API dispatch (`/tool-pairing-guard on\|off\|show`, `PI_TOOL_PAIRING_GUARD_DISABLE=1`). |
| `background-procs.ts` | Background process tracking and cleanup (`bg_register` tool, `/ps`, `/stop <id\|all>`, `/bg cleanup`). |

### 4. Antigravity Plugin & Pi Swarm Studio (`antigravity/pi-orchestrator/`, `bin/pi-mcp*.cjs`)

- **`pi-orchestrator` MCP server (`pi_spawn`, `pi_resume`, `pi_send_input`, `pi_close`, `pi_wait`, `pi_status`, `pi_list`, `pi_result`, `pi_abort`, `pi_board_post`, `pi_board_read`, `pi_route`, `pi_models`, `pi_open_ui`):** Makes Pi the default subagent & swarm engine in Antigravity with Windows-aware `allow_write` overlap rejection, warm `--session` resume, opt-in persistent `--mode rpc` live steering, and a `PreToolUse` quota-guard hook (`hooks/enforce-pi-subagent.cjs`).
- **Pi Swarm Studio (`ui://pi-orchestrator/app.html`):** Full-viewport obsidian spatial MCP App UI (openable from the Antigravity sidebar or side pane `+` menu, never auto-opened unprompted) with 4 lenses: **Canvas** (retained-mode state-driven Orbit/Hive/Mentions with smooth auto-motion and time-travel replay), **Timeline** (Perfetto-style concurrency/spend sparkline + swimlanes), **Territory** (squarified codebase ownership & spend treemap), **Board** (delta-appended Markdown comms), and a Slide-Over Inspector Drawer (live stream, Result + Warm Resume, Scoped Diff with `file://` opens, Artifacts, Guardrails + Direct Steer).

### 5. Skills (`agent/skills/`)

- **`subagents`** (`agent/skills/subagents/SKILL.md`) — guides parallel sub-agent dispatch, self-contained briefs, and ephemeral worktree hygiene.
- **`shape-contracts`** (`agent/skills/shape-contracts/SKILL.md` + `review.mjs`) — lightweight workflow for parallelizing interacting modules with evolving interfaces against a shared provisional behavioral shape and converging on the real seam.

## Engineering & Tests

Safety-relevant Boolean logic follows the adapted TigerStyle and strict 100% MC/DC standard in [`ENGINEERING.md`](ENGINEERING.md).

```bash
bash tests/run-all.sh --quick       # unit, typecheck, and policy suites
bash tests/check-mcdc.sh            # all 6 Supercov 4.30.2 100% MC/DC slices (or pass one slice name)
```

On native Windows:

```powershell
powershell -ExecutionPolicy Bypass -File tests/check-mcdc.ps1
```

## Note on Upstreamability

The Anthropic prompt wrapper (`bin/anthropic-prompt.ts` + `agent/system-prompt.txt`) is a per-account billing-lane workaround for Pro/Max accounts without extra-usage credits. Don't PR it upstream.
