# Pi Orchestrator — Default Subagent & Swarm Engine

Use the `pi-orchestrator_pi` MCP tools (`pi_spawn`, `pi_resume`, `pi_send_input`, `pi_close`, `pi_wait`, `pi_status`, `pi_list`, `pi_result`, `pi_abort`, `pi_board_post`, `pi_board_read`, `pi_route`, `pi_models`, `pi_open_ui`) for **all** subagent delegation, parallel research, and multi-worker swarms. Do **not** call `pi_open_ui` unprompted when launching waves (it steals side-pane focus; only call it when the user explicitly asks to open/show the Pi Swarm UI).

## Core Rules

1. **Preserve Gemini quota — always delegate through Pi:**
   - Do **not** call native `invoke_subagent` (except `TypeName: "browser"` or `TypeName: "image-generator"`), `swarm`, or `run_workflow`. A `PreToolUse` hook enforces this automatically.
   - Do **not** shell out to `pi` / `pi.ps1` via `run_command` when the `pi_*` MCP tools are available. The MCP server launches workers non-blockingly with zero PowerShell startup overhead, live telemetry, chunk-read context packs, and shared boards.
2. **Keep small edits direct:**
   - For surgical edits under ~60 lines or 1–2 quick file lookups, do them directly in the coordinator instead of spawning a worker.
3. **Parallel worker waves with strict structural ownership:**
   - Fan out independent tasks by issuing multiple `pi_spawn` calls in the same turn (up to 12 concurrent agents).
   - For code-editing workers, ALWAYS pass:
     - `role: "worker"`
     - strictly disjoint `allow_write` paths per worker (overlap across active workers in the same tree is automatically rejected)
     - `no_commit: true` (coordinator reviews scoped `git.diff_stat` returned in `pi_wait`/`pi_result`, runs builds/tests, and commits)
     - `deny_commands` when enforcing single-builder discipline (e.g. `["cargo", "rustc"]` on Rust repos so workers cannot launch conflicting builds)
     - explicit `cwd` and non-negotiable invariants in `instruction`
     - targeted `context_files` (`path`, `start_line`, `end_line`) so workers start warm
   - For read-only research/audits, pass `role: "explorer"`.
   - **Never put artificial time or turn ceilings on productive workers:** Omit `timeout_ms` and `max_turns` by default so complex tasks can finish without premature kills (the built-in 5-minute silence/stall watchdog catches truly hung processes while active workers run freely for as long as needed). Use `max_error_streak: 6` (and optional `budget_usd`) to stop genuine loops.
4. **Single swarm board per session + warm continuation & live bidirectional steering:**
   - **One board per session, waves via `thread`:** Reuse **one** stable `board_id` across the entire session (e.g. the project/repo name like `"victory"`) so all waves stay in one unified swarm, and pass `thread` (e.g. `thread: "wave1-fix6"`) to group parallel tracks/waves cleanly in the Pi Swarm UI.
   - **Mid-run steering (all workers):** Pass `board_id`; `board.ts` automatically pushes unread `@<worker>` / `@all` messages between turns without busting prompt caches. Pass `board_id` to `pi_wait` to wake immediately when a worker posts `@coordinator` (`outcome: "board_message"`).
   - **Follow-up tweaks after exit:** Use `pi_resume(agent_id, instruction)` to reuse the worker's persisted `--session` and prompt cache instead of cold-respawning.
   - **Live mid-generation steering / multi-turn hot workers:** Pass `persistent: true` on `pi_spawn` (uses `pi --mode rpc` on `v1.12.0+`), steer with `pi_send_input(agent_id, message, behavior: "steer" | "follow_up" | "prompt")`, and close cleanly with `pi_close(agent_id)`.
5. **Non-blocking reactive collection (never block regular chat with long `pi_wait`):**
   - **Default for waves (> ~10 s):** After fanning out `pi_spawn` calls, launch ONE ultra-lightweight kernel `fs.watch` background watcher via `run_command` with `WaitMsBeforeAsync: 500` (e.g. `node "$env:USERPROFILE\.local\bin\pi-watch.cjs" --ids id1,id2 --mode any --board <board_id>`) and **end your turn cleanly** (no more tool calls). Your conversation stays 100% responsive to the user while workers run at ~0% CPU, and Antigravity's native background-task messaging automatically wakes you the millisecond a worker settles or posts `@coordinator`. Then read full outputs/diffs with `pi_result`.
   - Use synchronous `pi_wait` ONLY for very short waits (`<= 10 s`) or quick board handshakes where blocking the turn is harmless.
6. **Single builder / verifier:**
   - Keep heavy builds, GPU/hardware runs, and git commits in the coordinator unless workers are isolated in separate `worktree_root` worktrees.
