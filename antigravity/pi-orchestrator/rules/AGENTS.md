# Pi Orchestrator — Default Subagent & Swarm Engine

Use the `pi-orchestrator_pi` MCP tools (`pi_spawn`, `pi_resume`, `pi_send_input`, `pi_close`, `pi_wait`, `pi_status`, `pi_list`, `pi_result`, `pi_abort`, `pi_board_post`, `pi_board_read`, `pi_route`, `pi_models`, `pi_open_ui`) for **all** subagent delegation, parallel research, and multi-worker swarms. Do **not** call `pi_open_ui` unprompted when launching waves (it steals side-pane focus; only call it when the user explicitly asks to open/show the Pi Swarm UI).

## Core Rules

1. **Preserve Gemini quota — always delegate through Pi:**
   - Do **not** call native `invoke_subagent` (except `TypeName: "browser"` or `TypeName: "image-generator"`), `swarm`, or `run_workflow`. A `PreToolUse` hook enforces this automatically.
   - Do **not** shell out to `pi` / `pi.ps1` via `run_command` when the `pi_*` MCP tools are available. The MCP server launches workers non-blockingly with zero PowerShell startup overhead, live telemetry, chunk-read context packs, and shared boards.
2. **Keep small edits direct:**
   - For surgical edits under ~60 lines or 1–2 quick file lookups, do them directly in the coordinator instead of spawning a worker.
3. **Parallel worker waves with strict structural ownership:**
   - Fan out independent tasks by issuing multiple `pi_spawn` calls in the same turn (recommended 4–12 workers per wave; global runaway breaker is 48, overrideable via `PI_MAX_CONCURRENT_AGENTS`, so parallel council sessions never collide).
   - For code-editing workers, ALWAYS pass:
     - `role: "worker"`
     - strictly disjoint `allow_write` paths per worker (overlap across active workers in the same tree is automatically rejected)
     - `no_commit: true` (coordinator reviews scoped `git.diff_stat` returned in `pi_wait`/`pi_result`, runs builds/tests, and commits)
     - `deny_commands` when enforcing single-builder discipline (e.g. `["cargo", "rustc"]` on Rust repos so workers cannot launch conflicting builds)
     - explicit `cwd` and non-negotiable invariants in `instruction`
     - targeted `context_files` (`path`, `start_line`, `end_line`) so workers start warm
   - For read-only research/audits, pass `role: "explorer"`.
   - **Never put artificial time or turn ceilings on productive workers:** Omit `timeout_ms` and `max_turns` by default so complex tasks can finish without premature kills (the built-in 5-minute silence/stall watchdog catches truly hung processes while active workers run freely for as long as needed). Use `max_error_streak: 6` (and optional `budget_usd`) to stop genuine loops.
4. **Single swarm board per workspace + owner-scoped routing + zero-RAM dormant `@mention` wakeup:**
   - **One board per workspace, waves via `thread`, parent via `owner`:** `pi_spawn` automatically binds workers to the workspace's single unified swarm board (e.g. `"victory"`, stored alongside `swarms/<slug>/{swarm.json,members.json,plan.json}`), auto-posts `kind: "brief"` on spawn and `kind: "result"` on settlement, and groups waves cleanly via `thread` (e.g. `thread: "wave5-perf"`). Do not invent a new `board_id` per wave. **Side sessions (`side-copilot`, `side-shader-100`, `arbiter`, etc.) MUST pass `owner: "<your-handle>"` on `pi_spawn`** so worker briefs, progress, blockers, and `[done]` results address `@<your-handle>` instead of spamming `@coordinator`.
   - **Noise-free message kinds (`kind: "status"` vs `"message"` vs `"blocker"`), structured `facts`, and BPE-friendly board style:** Write terse, space-separated telegraphic English on the board (no greetings, no markdown headers, no `snake_case` word-gluing, no `V-WIRE/1` text prefixes; keep full English for user replies). Put commit SHAs, `file:line` refs, test ratios, scalar metrics, and shared resource locks (`lock: { resource, action }`) in `facts`. Use `kind: "status"` (or `silent: true`) for routine FYIs (`CLAIM`/`FREE`, heartbeats) so parked sessions stay asleep; use `kind: "blocker"` for urgent interrupts (wakes immediately at 0 ms). Pass `format: "compact"` on `pi_board_read` for single-line token-efficient reads.
   - **Mid-run steering & zero-RAM dormant wakeup:** `board.ts` pushes unread non-silent `@<worker>` / `@all` messages between turns without busting prompt caches. When `coordinator`, `user`, or a worker's `owner` posts a non-silent `@<settled-worker> <follow-up>` on the board, `pi-mcp.cjs` automatically revives that dormant worker's persisted `--session` at 0 MiB idle RAM (guarded by `allow_write` overlap & concurrency limits). You can also call `pi_resume(agent_id, instruction)` directly.
   - **Unified RPC transport + zero-RAM default:** Every `pi_spawn` runs over `--mode rpc` inside `pi-subagent.cjs` (worktrees, cascades, auth preflight, `zstd`, `pi-watch`, and live mid-generation `pi_send_input` steering all work on EVERY worker). By default (`persistent: false`), workers flush `--session` and exit on completion (`0 MiB` idle RAM); pass `persistent: true` only when you need sub-second hot multi-turn loops. `pi_send_input` works seamlessly on running (mid-turn `steer`), idle (`prompt`), AND dormant (`--session` resume) workers.
5. **Non-blocking reactive collection & multi-session council watching (never block chat or go deaf during builds):**
   - **Worker waves (> ~10 s):** After fanning out `pi_spawn` calls, launch ONE zero-CPU kernel `fs.watch` background watcher via `run_command(..., WaitMsBeforeAsync: 500)`:
     - `node "$env:USERPROFILE\.local\bin\pi-watch.cjs" --ids id1,id2 --mode all --board <board_id> --self <handle>`
     - Then **end your turn cleanly** (no more tool calls). Omit manual `--board-offset` — `pi-watch.cjs` persists a per-session monotonic byte cursor automatically, suppresses `kind: "status"` FYIs, suppresses routine mid-run progress posts from watched `--ids` under `--mode all` (while waking immediately on `kind: "blocker"`), and coalesces non-urgent board bursts (`--coalesce-ms 1500`) into a single wakeup. (Persistent non-Antigravity frontends use `--stream` for continuous zero-rearm NDJSON push; see `docs/SWARM-PROTOCOL.md`.)
   - **Long non-Pi background builds / GPU / SSH runs in an active swarm/council:** Keep a zero-CPU board-only watcher (`node "$env:USERPROFILE\.local\bin\pi-watch.cjs" --board <board_id> --self <handle>`) armed alongside long shell tasks (add `--no-all` when parked on a long build and you only want direct `@<handle>` interrupts).
   - **Clean finish & automatic re-registration:** When your task is fully complete, let the watcher exit (or `manage_task(kill)` any standing board-only watcher) so finished sessions never wake on future `@all` broadcasts. If the user later re-assigns that conversation to a new task, the `pi-swarm-lifecycle` hook automatically re-registers it as active and surfaces any unread non-silent `@<handle>`/`@all` posts.
   - Use synchronous `pi_wait` ONLY for very short waits (`<= 10 s`) or quick board handshakes where blocking the turn is harmless.
6. **Single builder / verifier:**
   - Keep heavy builds, GPU/hardware runs, and git commits in the coordinator unless workers are isolated in separate `worktree_root` worktrees.
