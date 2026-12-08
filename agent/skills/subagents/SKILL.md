---
name: subagents
description: Dispatch and reason over parallel pi sub-agents from inside an active pi session. Use when you have ≥2 independent units of work that can run in parallel (separate worktrees, separate briefs), when you want to fan out an exploration across multiple branches, or when a long-running task needs isolation from the current session. Replaces the legacy pi-fleet manifest workflow with model-driven dispatch via the `subagent_spawn` / `subagent_wait` / `subagent_list` / `subagent_close` tools. Patterned after OpenAI Codex's `/subagents` and Anthropic Claude Code's Subagents. Read this file once per session, not before every spawn.
---

# subagents

You can spawn parallel pi sub-agents from inside the active session by
calling the `subagent_*` tool family. This skill teaches you when and
how to use it.

## When to dispatch sub-agents

Good fit:

- **Independent units of work** that don't share writes (e.g. "convert
  module A" and "convert module B" with no overlap).
- **Branch exploration**: try N approaches in parallel, keep the best.
- **Long compile/test in isolation** so it doesn't lock up your main
  session's working tree.
- **Read-mostly reconnaissance**: fan out N read-only agents to inspect
  different parts of a codebase, then synthesize.

Bad fit:

- Trivial tasks (overhead dominates).
- Tasks that share writes to the same files (use sequential turns).
- Tasks that need each other's results to start (chain sequentially or
  use a single agent with a multi-step plan).

## The tools

### `subagent_spawn(instruction, model, ...)`

Dispatch one sub-agent. Returns the assigned agent id and current
status (`queued` or `starting` — it has not begun work yet).

Required: `instruction` (string), the self-contained task brief, and `model`
(string), an explicit selection. There is no automatic model fallback.
The brief should be self-contained: the sub-agent has no shared memory
with you.

Optional:

- `id` — human-readable label (e.g. `"P73"`). Auto-assigned if omitted.
- `cwd` — working dir for the sub-agent. Defaults to your current cwd.
- `worktree_root` — if set, auto-creates a git worktree at
  `<root>/<runId>-<id>` and runs the sub-agent there. **Use this for
  any task that modifies files** so siblings don't conflict. These worktrees
  are ephemeral: the extension automatically removes a clean worktree when
  the child reaches a terminal state; its fleet branch and commits remain.
- `retain_worktree` — exceptional opt-out from automatic terminal cleanup.
  Defaults to `false`. Use only when the user explicitly needs a long-lived
  worktree, and remove it as soon as that need ends.
- `parent_ref` — git ref the worktree branches from. Defaults to `HEAD`.
- Choose `model` and `thinking` per task, not per wave. Prefer the active
  provider and newest generation (e.g. `gpt-6.2-*` over `6.1`/`6`/`5.6`;
  `claude-*-5-5` / `claude-fable-5-2` over older `4-*`/`5` variants),
  and check available models rather than guessing from catalog order.
  - **OpenAI Codex (`openai-codex`):** use `gpt-6.2-sol` with `thinking: "medium"`
    as the default coding workhorse (core, parsing, unsafe/FFI, concurrency,
    edge-case-heavy modules), and `gpt-6.2-sol` with `thinking: "low"` for
    well-specified routine modules and `explorer` lookups. Reserve `gpt-6-luna`
    strictly for non-code/mechanical tasks (`awaiter`, log triage, tiny glue) —
    do not use Luna for core implementation even at `high` thinking. Reserve
    `gpt-6.2-astra` for genuinely hard open-ended problems (GPU kernels, tough
    algorithmic or proof bugs), not standard implementation modules.
  - **Anthropic (`anthropic`):** use `claude-opus-5-5` with `thinking: "medium"`
    for core/complex implementation and review; `claude-sonnet-5-5` with
    `thinking: "low"` for `explorer` lookups and well-specified routine modules
    (or `"medium"` for standard work); `claude-haiku-5-5` with `thinking: "low"`
    for mechanical/non-code tasks (`awaiter`, polling, log triage); and reserve
    `claude-fable-5-2` (`"medium"`/`"high"`) for the hardest open-ended frontier
    problems.
  Reuse the session model when it fits or there is no better choice. Use a bare
  ID on the active provider, or `provider/model` for a deliberate, authorized
  provider switch with a concrete benefit.
  In a portfolio wave, use `model_overrides: [{id, model, thinking?}]` with one
  explicit model per item. `pi --list-models` shows catalog availability and
  capabilities such as context size and thinking support; it does not rank coding
  quality or cost.
- `thinking` — optional child thinking level (`off | minimal | low | medium | high | xhigh | max`).
  When omitted, uses the role's default thinking (`awaiter`/`explorer`: `low`,
  `worker`: `medium`), otherwise `settings.json`'s `defaultThinkingLevel`.
- `model: "auto"` — delegates model & thinking selection to the Zig/WASM Bayesian
  IRT router (`pi-router.cjs`), feeding live Channel-3 session trajectory signals
  (context fill, tool/test error streaks, edit thrashing) plus Channel-2 static
  codebase inspection, with automatic provider auth + content-policy failover
  (e.g. Codex cybersecurity refusal → Anthropic). Attach
  `verify_cmd` to enable verified two-stage cascades and Stage-3 online Bayesian
  updates (and also passively calibrates / re-calibrates posteriors via CUSUM
  drift detection on explicit-model verified runs); optional flags `budget_usd`, `explore`, `skip_recon`, and
  `fallback_on_abstain` mirror `pi subagent run --model auto`.
- `budget_usd` / `max_turns` / `max_error_streak` — live runaway kill switches
  enforced continuously on the child's JSONL event stream (`message_end`,
  `tool_execution_end`) to stop looping or overspending subagents before they
  hit a long wall timeout.
- `role` — optional agent role (`"explorer"` read-only `read`/`grep`/`find`/`ls`,
  default thinking `low`; `"awaiter"` `read`/`bash`, default thinking `low`;
  `"worker"` full implementation tools, default thinking `medium`).
  Tool allowlists are enforced by `guardian.ts` at session start; unknown roles
  fail closed.
- `extra_args` — raw pi CLI flags. Use sparingly; extension-loading flags
  (`-e` / `--extension` / `--no-extensions`) are rejected. Use `role: "explorer"`
  rather than `--tools` to enforce read-only sub-agents.

### `subagent_wait(agent_ids, timeout_ms?)`

Block until the named sub-agents reach a terminal status
(`done` / `aborted` / `error`). Returns each one's final status, stop
reason, model/thinking + wall time/turns/cost summary, and **result text**
(the last assistant message from each sub-agent).

- Pass `agent_ids: []` to wait for all agents tracked in this run.
- `timeout_ms` is optional; on timeout, you get a partial snapshot,
  not an error or cancellation.
- If you dispatched work for the current task, collect the required results
  with `subagent_wait` and verify them before the final response. A timeout is
  not completion. An external process is not a registered subagent; use its
  process runner to await exit instead of polling logs for a success string.
  Leave work running only when the user explicitly wants an asynchronous handoff.

### `subagent_list(status_filter?)`

Read-only status. Returns the current set of sub-agents in this
run with their status, model, and cwd.

### `subagent_close(agent_ids)`

`SIGTERM` the named sub-agents. Pass `["all"]` to close everything.
Use when a sub-agent has clearly gone off the rails or you no longer
need its result.

## Patterns

### Pattern 1: parallel implementation across worktrees

```text
1. subagent_spawn({
     id: "A",
     model: implementationModel,
     instruction: "Implement X using strategy 1: ...",
     worktree_root: "../wt-explorations"
   })
2. subagent_spawn({
     id: "B",
     model: implementationModel,
     instruction: "Implement X using strategy 2: ...",
     worktree_root: "../wt-explorations"
   })
3. subagent_wait({ agent_ids: ["A", "B"] })
4. Read both result texts, compare, pick the winner, cherry-pick the
   relevant commits or restart from the winning worktree.
```

### Pattern 2: fan-out read-only investigation

```text
1. For each of N areas you want to inspect:
     subagent_spawn({
       id: areaName,
       model: investigationModel,
       role: "explorer",
       instruction: "Investigate <area>: ..."
     })
2. subagent_wait({ agent_ids: [] })   // wait for all
3. Synthesize the N result texts into a single report.
```

### Pattern 3: long isolated build / test

```text
1. subagent_spawn({
     id: "build-and-test",
     model: buildModel,
     instruction: "Run the full bench suite and report results: ...",
     worktree_root: "../wt-bench"
   })
2. Continue your own work in the main session.
3. Later: subagent_wait({ agent_ids: ["build-and-test"] }) to collect.
```

## Brief-writing rules (sub-agents are blind to your context)

A sub-agent receives ONLY the `instruction` you pass — none of your
session history, none of the user's previous turns, none of the files
you've already read. The brief must be a complete, self-contained
prompt.

For dependent interfaces with independent write scopes, use the
[shape-contracts skill](../shape-contracts/SKILL.md). Give workers the same
brief revision and distinct scopes; the parent owns convergence on the real seam.

Always include:

- **What** — the concrete task and the requested end state.
- **Where** — paths to relevant files / commands / specs.
- **How to know it's done** — what tests / outputs / artifacts prove
  completion.
- **Constraints** — what NOT to touch, what NOT to mark complete.
- **Reporting format** — what the final assistant message should
  contain (so your `subagent_wait` reads back useful structure).

Bad brief:
> "Fix the bug."

Good brief:
> "In `~/dev/foo/src/parser.rs`, the function `parse_atom` (line 142)
> returns `Err(EOF)` for a trailing `\r\n` instead of accepting it as
> end-of-input.
>
> 1. Reproduce: `cargo test -p foo parser::tests::trailing_crlf`
>    currently fails.
> 2. Fix `parse_atom` so the trailing `\r\n` case is accepted.
> 3. Make sure the existing test suite still passes:
>    `cargo test -p foo`.
> 4. Do NOT modify any other crate.
> 5. Report: in your final message, paste the diff and the test output."

## Mandatory worktree lifecycle

This is an enforced hygiene invariant, not an optional recommendation:

1. Extension-created worktrees default to ephemeral and are automatically
   removed when a terminal child leaves no uncommitted work. Committed work
   survives on its fleet branch (available for cherry-pick), and gitignored
   build output (`target/`, `node_modules/`, `dist/`, …) is treated as
   disposable and removed with the worktree.
2. A worktree with uncommitted tracked changes or new untracked source files
   fails closed: it is retained and `WORKTREE_CLEANUP_REQUIRED` is returned.
   Commit the work to the fleet branch (or explicitly discard it) before
   spawning another modifying agent or ending the task.
3. `retain_worktree: true` is exceptional. Never use it merely to save build
   cache; name the active reason in the parent task and clean it immediately
   afterward.
4. Do not rely on generated trees (Cargo `target/`, `node_modules`) persisting
   across agent worktrees — ephemeral cleanup discards them. If you need a
   warm cache, use an explicitly bounded shared cache outside the worktree.
5. Before a final response, `git worktree list` must contain no obsolete
   `.pi-worktrees` entries.

## What runs in the sub-agent

Each sub-agent is a `pi -p --mode json` subprocess launched with
`--no-session --no-context-files --no-extensions --extension <guardian.ts> --no-mcp`.
It does NOT auto-discover global extensions, does NOT auto-load project context
files (such as `AGENTS.md`), and does NOT inherit your session history.
`guardian.ts` enforces identity, role tool allowlists, execpolicy, and rituals,
and writes guardrail state (`fleet-citizen.log`, `done-summary.txt`, `HALT.md`,
`shutdown.json`) into the child's per-agent dir. `model` must be passed
explicitly (there is no default model fallback).

State is persisted to `~/.pi/fleet/runs/<runId>/agents/<id>/`:

| File | What |
| --- | --- |
| `instruction.md` | the brief you passed |
| `events.jsonl` | the child's event stream; `events.jsonl.zst` once the child exits (read with `zstd -dc` or `rg -z`) |
| `state.json` | live status |
| `result.md` | the final assistant message text |
| `agent.json` | frozen spawn options |
| `pi.pid` | child pid |
| `stderr.log` | child stderr |

## What is NOT supported

- **Mid-flight `subagent_send_input`** — the rpc-mode fix isn't
  released upstream, so each sub-agent is one-shot. To "steer", let
  the current sub-agent finish, then `subagent_spawn` a new one with
  an updated brief.
- **`subagent_resume_agent`** — re-engaging a closed sub-agent is a
  fresh `subagent_spawn` with the prior `instruction`.

When the rpc-mode fix lands, both will be reinstated as proper tools.
