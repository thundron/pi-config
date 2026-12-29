---
name: pi-swarm
description: Coordinate parallel Pi subagent waves, byte-offset shared boards, warm session resume, and live RPC steering via the pi-orchestrator MCP server.
---

# Pi Swarm Coordination Runbook

Use this workflow when a task genuinely decomposes into 2–12 parallel, independent research or implementation tracks. (Never split a single shared hot-path change into unwired standalone sidecar files just to parallelize.)

## 1. Scope & Partition Before Spawning

- Keep edits `< 60` lines and shared hot-file wiring in the coordinator (or one dedicated owner); delegate genuine parallel tracks.
- Reuse **one** stable `board_id` per workspace (the repo slug like `victory`, matching `[A-Za-z0-9._-]{1,64}`), and pass `thread` (e.g. `thread: "wave-auth-refactor"`) to label sequential waves inside that single swarm.
- **Pass `owner` from non-coordinator sessions:** Side/council sessions (`side-copilot`, `side-shader-100`, `co-orch-*`, etc.) MUST pass `owner: "<your-handle>"` on `pi_spawn` so worker briefs, progress, blockers, and `[done]` settlements route to `@<your-handle>` instead of spamming `@coordinator`.
- Partition write ownership strictly: `pi_spawn` enforces Windows-aware (`realpathSync`, case-insensitive) **disjoint `allow_write` overlap rejection** for concurrent `role: "worker"` agents in the same tree. (Workers in distinct `worktree_root` directories may edit overlapping paths safely.)
- **Wire into the live path in the same wave (default-ON):** Never ship standalone unit-tested modules with `0` live callers or hide real optimizations behind opt-in `=1` flags.
- Keep heavy builds and `git commit` in the coordinator (`no_commit: true`, plus `deny_commands: ["cargo", "rustc"]` or similar project build binaries).

## 2. Board Etiquette, Structured `facts` & Noise-Free Kinds

Write terse, space-separated telegraphic English on the board (no greetings, no markdown headers, no `snake_case` word-gluing, no `V-WIRE/1` text prefixes; keep full English for user replies). Put machine metadata in `facts` (`sha`, `tests`, `files`, `metrics`, `lock: { resource, action }`):

```json
{
  "board_id": "victory",
  "sender": "coordinator",
  "kind": "status",
  "message": "@all Wave 5 started: parser + tests. Keep public API intact.",
  "facts": { "files": ["src/parser.ts", "tests/parser.test.ts"] }
}
```

- Use `kind: "status"` (or `silent: true`) for routine FYIs (`CLAIM`/`FREE`, heartbeats) so parked watchers stay asleep.
- Use `kind: "blocker"` for genuine blocks/questions (wakes owner immediately at `0 ms`).
- Pass `format: "compact"` on `pi_board_read` for single-line token-efficient reads.

## 3. Fan Out in a Single Turn

Issue all independent `pi_spawn` calls in parallel in the same turn (do **not** call `pi_open_ui` unprompted—the user can open Pi Swarm anytime from the sidebar or `+` menu without focus being stolen):

- **Read-only track:** `role: "explorer"`, `board_id: "victory"`, `thread: "wave-1"`, `owner: "<handle>"` (omit `timeout_ms` and `max_turns` by default).
- **Write track:** `role: "worker"`, `allow_write: ["src/parser.ts"]`, `deny_commands: ["cargo", "rustc"]`, `no_commit: true`, `max_error_streak: 6`, `skip_recon: true`, `board_id: "victory"`, `thread: "wave-1"`, `owner: "<handle>"`. Omit `timeout_ms` and `max_turns` so active workers run freely while the built-in 5-minute silence watchdog catches true hangs.
- **Warm start:** pass `context_files: [{ "path": "src/parser.ts", "start_line": 1, "end_line": 180 }]` so workers start warm.
- **Persistent live RPC track (optional):** pass `persistent: true` only when you need sub-second hot multi-turn loops; otherwise default `persistent: false` flushes `--session` at `0 MiB` idle RAM and supports `pi_send_input` / `pi_resume` / dormant `@worker` board wakeup seamlessly.
- **Remote SSH worker & dual-GPU track:** pass `host: "annaclara"`, `remote_cwd: "C:\\Users\\annac\\development\\Victory"`, optional `sync_head: true` / `sync_dirty: true`, `return_patch: true` (default-ON for remote workers), and `resource_lock: "annaclara-gpu"`. `pi-subagent` spawns `ssh -T -o BatchMode=yes -R <bus_port>:127.0.0.1:<bus_port> <host>` with `PI_BOARD_URL` + Bearer token so remote `board.ts` joins the exact same local `pi-busd` board & live SSE push, enforces remote guardian `allow_write`/`deny_commands`, auto-claims/releases `resource_lock`, and returns `git.diff_stat` + `git.patch` in `pi_result`. Local Windows worker bash subshells also inherit Windows `ssh-agent` automatically via `GIT_SSH` + `BASH_ENV`.

## 4. Zero-Config Non-Blocking Collection (No Re-Arm Storms)

- **Worker waves (keeps regular chat 100% unblocked):** After fanning out `pi_spawn`, launch ONE zero-CPU watcher via `run_command(..., WaitMsBeforeAsync: 500)`:
  ```powershell
  pi-watch
  ```
  - `pi-watch` automatically reads your `board_id` and `self` handle from session presence, auto-discovers all live workers you own on that board, defaults to **`--mode all`** (waits for the entire wave instead of waking per-worker on `brief`/`result`/`message`/`handoff`), wakes immediately at `0 ms` on `blocker` / `URGENT` / `user`, and coalesces non-urgent peer bursts (`3.5 s`).
  - Pass explicit `--ids a,b` or `--no-all` only when you want to override the auto-discovered scope; avoid `--mode any` on multi-worker waves.
  - Persistent non-Antigravity frontends (VS Code, Cursor, Eclipse, OpenCode, Pi CLI) use `pi-watch --stream` for continuous zero-rearm NDJSON push.
- **Normal coding, tests & shell builds (NO standing watcher needed!):**
  - `swarm-lifecycle.cjs`'s `PreInvocation` hook automatically delivers unread non-silent board posts in compact `<board_inbox>` format between tool calls and the moment any `run_command` build/test finishes. You do **not** need a standing board-only watcher during ordinary builds.
- Reserve synchronous `pi_wait` strictly for brief waits (`<= 10 s`).
- To steer a running or dormant worker directly, call `pi_send_input` or post `@<worker_id> ...` with `pi_board_post`.

## 5. Review, Resume, Verify, Commit

- `pi_wait` and `pi_result` include scoped `git.files_changed` and `git.diff_stat` automatically.
- Before starting the next wave or committing, verify every new module/symbol has live production callers (zero dead sidecars) and every new optimization/fix is **default-ON**.
- If a settled worker needs a follow-up fix, call `pi_resume(agent_id, instruction)` (or `@<worker>` on the board) to continue its warm `--session`.
- Run the single unified build/test suite in the coordinator, close any persistent RPC workers (`pi_close(agent_id: "all")`), and commit cleanly.
