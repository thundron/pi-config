---
name: pi-swarm
description: Coordinate parallel Pi subagent waves, byte-offset shared boards, warm session resume, and live RPC steering via the pi-orchestrator MCP server.
---

# Pi Swarm Coordination Runbook

Use this workflow when a task decomposes into 2–12 parallel, independent research or implementation tracks.

## 1. Scope & Partition Before Spawning

- Keep edits `< 60` lines in the coordinator; delegate genuine parallel tracks.
- Reuse **one** stable `board_id` across the entire session (e.g. the workspace/repo name like `victory`, matching `[A-Za-z0-9._-]{1,64}`), and pass `thread` (e.g. `thread: "wave-auth-refactor"`) to label sequential waves or workstreams inside that single swarm.
- Partition write ownership strictly: `pi_spawn` enforces Windows-aware (`realpathSync`, case-insensitive) **disjoint `allow_write` overlap rejection** for concurrent `role: "worker"` agents in the same tree. (Workers in distinct `worktree_root` directories may edit overlapping paths safely.)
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

## 4. Collect, Wake on Board, & Steer

- Call `pi_wait` with `mode: "any"` (rolling waves) or `mode: "all"` (barriers). Pass `board_id` + `board_since_offset` to wake immediately (`outcome: "board_message"`) whenever a worker posts `@coordinator` or `@all`.
- To steer a running worker without RPC, post `@<worker_id> ...` (or `@all ...`) with `pi_board_post`; `board.ts` automatically pushes unread mentions between turns via `turn_end` steering without busting prompt caches.
- To steer a persistent RPC worker mid-flight (or start a new turn while `idle`), call `pi_send_input`.
- Each `pi_wait` call caps at `120000` ms. On `outcome === "timeout"`, inspect `still_running` (`turns`, `tool_calls`, `last_tool`, `error_streak`, `cost_usd`) and either wait again or `pi_abort`.

## 5. Review, Resume, Verify, Commit

- `pi_wait` and `pi_result` include scoped `git.files_changed` and `git.diff_stat` automatically.
- If a settled worker needs a small fix or cleanup, call `pi_resume(agent_id, instruction)` to continue its warm `--session` and prompt cache instead of cold-respawning.
- Run the single unified build/test suite in the coordinator, close any persistent RPC workers (`pi_close(agent_id: "all")`), and commit cleanly.
