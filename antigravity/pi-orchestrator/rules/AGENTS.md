# Pi Orchestrator — Default Subagent & Swarm Engine

Use the `pi-orchestrator_pi` MCP tools (`pi_spawn`, `pi_wait`, `pi_status`, `pi_list`, `pi_result`, `pi_abort`, `pi_board_post`, `pi_board_read`, `pi_route`, `pi_models`) for **all** subagent delegation, parallel research, and multi-worker swarms.

## Core Rules

1. **Preserve Gemini quota — always delegate through Pi:**
   - Do **not** call native `invoke_subagent` (except `TypeName: "browser"` or `TypeName: "image-generator"`), `swarm`, or `run_workflow`. A `PreToolUse` hook enforces this automatically.
   - Do **not** shell out to `pi` / `pi.ps1` via `run_command` when the `pi_*` MCP tools are available. The MCP server launches workers non-blockingly with zero PowerShell startup overhead, live telemetry, context packs, and shared boards.
2. **Keep small edits direct:**
   - For surgical edits under ~60 lines or 1–2 quick file lookups, do them directly in the coordinator instead of spawning a worker.
3. **Parallel worker waves with strict ownership:**
   - Fan out independent tasks by issuing multiple `pi_spawn` calls in the same turn (up to 12 concurrent agents).
   - For code-editing workers, ALWAYS pass:
     - `role: "worker"`
     - strictly disjoint `allow_write` paths per worker (enforced by Pi's `guardian.ts`)
     - `no_commit: true` (coordinator reviews diffs, runs builds/tests, and commits)
     - explicit `cwd` and non-negotiable invariants in `instruction`
     - targeted `context_files` (`path`, `start_line`, `end_line`) when you already know the exact relevant code slices so workers start warm
   - For read-only research/audits, pass `role: "explorer"`.
4. **Event-driven collection:**
   - Call `pi_wait` with `mode: "any"` (for rolling waves) or `mode: "all"` (for wave barriers). If `outcome === "timeout"` (capped at 120s per call), inspect `still_running` progress and call `pi_wait` again or `pi_abort` stalled workers.
5. **Single builder / verifier:**
   - Keep heavy builds, GPU/hardware runs, and git commits in the coordinator unless workers are isolated in separate `worktree_root` worktrees.
6. **Shared swarm coordination:**
   - Pass a shared `board_id` (e.g. `"sprint-wave-1"`) to `pi_spawn` when workers should publish findings or coordinate handoffs via `board_post` / `board_read`; inspect and steer via `pi_board_read` / `pi_board_post`.
