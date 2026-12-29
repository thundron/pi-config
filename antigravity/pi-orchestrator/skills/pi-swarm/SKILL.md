---
name: pi-swarm
description: Coordinate parallel Pi subagent waves, byte-offset shared boards, warm session resume, and live RPC steering via the pi-orchestrator MCP server.
---

# Pi Swarm Coordination Runbook

Use this workflow when a task genuinely decomposes into 2–12 parallel, independent research or implementation tracks. (Never split a single shared hot-path change into unwired standalone sidecar files just to parallelize.)

## 1. Scope & Partition Before Spawning

- Keep edits `< 60` lines and shared hot-file wiring in the coordinator (or one dedicated owner); delegate genuine parallel tracks.
- Reuse **one** stable `board_id` across the entire session (e.g. the workspace/repo name like `victory`, matching `[A-Za-z0-9._-]{1,64}`), and pass `thread` (e.g. `thread: "wave-auth-refactor"`) to label sequential waves or workstreams inside that single swarm.
- Partition write ownership strictly: `pi_spawn` enforces Windows-aware (`realpathSync`, case-insensitive) **disjoint `allow_write` overlap rejection** for concurrent `role: "worker"` agents in the same tree. (Workers in distinct `worktree_root` directories may edit overlapping paths safely.)
- **Wire into the live path in the same wave (default-ON):** Never ship standalone unit-tested modules with `0` live callers or hide real optimizations behind opt-in `=1` flags. When changes converge on a shared hot file, use isolated `worktree_root` worktrees or a single exclusive owner to wire and replace the slow path immediately before launching the next wave.
- Keep heavy builds and `git commit` in the coordinator (`no_commit: true`, plus `deny_commands: ["cargo", "rustc"]` or similar project build binaries).

## 2. Seed the Shared Board (Optional)

Post the wave objective, shared invariants, and roster via `pi_board_post` (`@all` reaches every worker):

```json
{
  "board_id": "wave-1",
  "sender": "coordinator",
  "message": "@all Wave 1 goal: fix parser + add tests. Invariants: zero unsafe casts, keep public API intact. @parser-fix owns src/parser.ts; @test-suite owns tests/."
}
```

## 3. Fan Out in a Single Turn

Issue all independent `pi_spawn` calls in parallel in the same turn (do **not** call `pi_open_ui` unprompted—the user can open Pi Swarm anytime from the sidebar or `+` menu without focus being stolen):

- **Read-only track:** `role: "explorer"`, `board_id: "victory"`, `thread: "wave-1"` (omit `timeout_ms` and `max_turns` by default).
- **Write track:** `role: "worker"`, `allow_write: ["src/parser.ts"]`, `deny_commands: ["cargo", "rustc"]`, `no_commit: true`, `max_error_streak: 6`, `skip_recon: true`, `board_id: "victory"`, `thread: "wave-1"`. Omit `timeout_ms` and `max_turns` so active workers run freely for as long as the task requires while the built-in 5-minute silence watchdog catches true hangs.
- **Warm start:** pass `context_files: [{ "path": "src/parser.ts", "start_line": 1, "end_line": 180 }]` (chunk-read, binary-safe) so workers start warm.
- **Persistent live RPC track (optional):** pass `persistent: true` when you expect multi-turn back-and-forth or mid-generation steering via `pi_send_input` (`steer` / `follow_up` / `prompt`). Always finish with `pi_close` when done.

## 4. Non-Blocking Reactive Collection & Multi-Session Council Watching

- **Worker waves (keeps regular chat 100% unblocked):** After fanning out `pi_spawn`, launch ONE tiny zero-CPU kernel `fs.watch` background task via `run_command(..., WaitMsBeforeAsync: 500)`:
  ```powershell
  node "$env:USERPROFILE\.local\bin\pi-watch.cjs" --ids worker-a,worker-b --mode any --board victory --self coordinator
  ```
  - Side / council sessions pass their own handle (`--self side-copilot`, `--self arbiter`, etc., plus optional `--mention h1,h2`).
  - `pi-watch.cjs` automatically persists a per-conversation monotonic byte cursor (`ANTIGRAVITY_CONVERSATION_ID`), ignores redundant `brief`/`result` posts from watched `--ids`, reports simultaneous worker settlements and board alerts together, and enriches `still_running` with `elapsed_s` + `last_tool`.
  - Pass `--board-offset <next_offset>` after a manual `pi_board_read` to advance the cursor cleanly, or `--board-offset eof` to skip to tail.
- **Long non-Pi shell / GPU / SSH runs in an active council:** Keep a zero-CPU board-only watcher (`node "$env:USERPROFILE\.local\bin\pi-watch.cjs" --board victory --self <handle>`) armed alongside long background builds so `@<handle>` / `@all` alerts wake you immediately.
- **Clean sign-off:** Cancel any standing board-only watcher via `manage_task(kill)` when your task is fully done so finished sessions never wake on future `@all` broadcasts. Re-assigning the conversation later automatically re-registers it via `swarm-lifecycle.cjs`.
- Reserve synchronous `pi_wait` strictly for brief waits (`<= 10 s`); never loop `pi_wait(timeout_ms: 120000)` in a way that locks out the user's conversation.
- To steer a running worker without RPC, post `@<worker_id> ...` (or `@all ...`) with `pi_board_post`; `board.ts` automatically pushes unread mentions between turns via `turn_end` steering without busting prompt caches.
- To steer ANY worker mid-flight (or revive a dormant worker on its cached `--session`), call `pi_send_input`.

## 5. Review, Resume, Verify, Commit

- `pi_wait` and `pi_result` include scoped `git.files_changed` and `git.diff_stat` automatically.
- Before starting the next wave or committing, verify every new module/symbol has live production callers (zero dead sidecars) and every new optimization/fix is **default-ON** (kill-switch `=0` only, never opt-in `=1` unless it is a pure diagnostic/oracle dump).
- If a settled worker needs a small fix or cleanup, call `pi_resume(agent_id, instruction)` to continue its warm `--session` and prompt cache instead of cold-respawning.
- Run the single unified build/test suite in the coordinator, close any persistent RPC workers (`pi_close(agent_id: "all")`), and commit cleanly.
