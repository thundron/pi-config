---
name: pi-swarm
description: Coordinate parallel Pi subagent waves and shared-board swarms via the pi-orchestrator MCP server (external Codex/Anthropic quota, guardian write boundaries, IRT routing, and context packs).
---

# Pi Swarm Coordination Runbook

Use this workflow when a task decomposes into 2–12 parallel, independent research or implementation tracks.

## 1. Scope & Partition Before Spawning

- Keep edits `< 60` lines in the coordinator; delegate genuine parallel tracks.
- Choose one `board_id` per wave (e.g. `wave-auth-refactor`, matching `[A-Za-z0-9._-]{1,64}`).
- Partition write ownership strictly: **no two concurrent workers may share a file in `allow_write`**.
- Keep heavy builds (`cargo build`, GPU runs) and `git commit` in the coordinator (`no_commit: true` on workers), unless workers run in isolated `worktree_root` directories.

## 2. Seed the Shared Board (Optional)

Post the wave objective, shared invariants, and roster via `pi_board_post`:

```json
{
  "board_id": "wave-1",
  "sender": "coordinator",
  "message": "Wave 1 goal: fix parser + add tests. Invariants: zero unsafe casts, keep public API intact. Workers: @parser-fix, @test-suite."
}
```

## 3. Fan Out in a Single Turn

Issue all independent `pi_spawn` calls in parallel in the same turn:

- **Read-only track:** `role: "explorer"`, `max_turns: 20`, `board_id: "wave-1"`.
- **Write track:** `role: "worker"`, `allow_write: ["src/parser.ts"]`, `no_commit: true`, `max_turns: 35`, `max_error_streak: 5`, `skip_recon: true` (when files are already identified), `board_id: "wave-1"`.
- **Warm start:** pass `context_files: [{ "path": "src/parser.ts", "start_line": 1, "end_line": 180 }]` so workers don't waste turns re-discovering context you already read.
- **Model selection:** leave `model: "auto"` to use Pi's Bayesian IRT router (preview with `pi_route` or inspect tiers with `pi_models`), or pin an explicit model like `"gpt-6.2-sol:medium"` or `"anthropic/claude-opus-5-5:high"`.

## 4. Collect & Steer (Event-Driven, Bounded)

- Call `pi_wait` with `mode: "any"` to process workers as they finish (rolling waves) or `mode: "all"` for a barrier.
- Each `pi_wait` call caps at `120000` ms. If `outcome === "timeout"`, inspect `still_running` (`turns`, `tool_calls`, `last_tool`, `error_streak`, `cost_usd`):
  - Healthy progress -> call `pi_wait` again.
  - Stalled or looping -> call `pi_abort` on that `agent_id` and re-spawn with a sharper brief.
- Check `pi_board_read` (`since_seq`) for peer findings or blockers posted by workers.

## 5. Review, Verify, Commit

- Review worker diffs (`git diff`) for craft and invariant compliance before accepting.
- If a worker produced slop, re-spawn it on the same `allow_write` boundary with concrete feedback.
- Run the single unified build/test suite in the coordinator, then commit cleanly.
