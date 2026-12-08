# subagents

A pi extension that ports OpenAI Codex's `multi_agents` tool family +
`agent-graph-store` topology to pi, so the **parent pi session can
dispatch sub-agents as part of its own reasoning** by calling tools.

This replaces the legacy [`pi-fleet`][pi-fleet] Python orchestrator's
model-facing surface area. Naming follows industry standards
(Anthropic Claude Code "Subagents", codex `/subagents`).

[pi-fleet]: https://github.com/thundron/pi-fleet

## Why this is more stable than legacy pi-fleet

The legacy `pi-fleet` is a Python supervisor that drives child pi
processes via `pi --mode rpc`. The upstream `--mode rpc` stream
handling has a bug that triggers a ~33% stall on heavy Opus streams,
which is why pi-fleet v0.9.1 had to *remove* mid-flight steering /
abort / model-swap / compact — every control plane operation went
away.

This extension sidesteps the rpc bug entirely:

1. **Single-shot subprocesses, one per dispatch** — sub-agents are
   `pi -p --mode json` invocations. No long-lived rpc channel ⇒ no
   stalls.
2. **Model-driven orchestration** — the parent agent dispatches via
   `subagent_spawn` and reasons about results from `subagent_wait`.
   The control plane lives inside the parent's tool-execution loop,
   so there's no separate IPC to break.
3. **Codex's well-tested tool shapes** — the `multi_agents/`
   crate in codex-rs is the source of the API.

What's lost vs. the in-process codex design:
- **Mid-flight `send_input`**: impossible against a one-shot child.
  Reinstated as a tool stub when pi rpc lands the fix upstream.
- **`resume_agent`** of a closed child: subprocess model treats this
  as "re-spawn from saved instruction", which works but is more
  expensive than codex's in-memory resume.

## Tool surface (model-callable)

All four tools are registered as standard pi tools and visible to the
parent agent. Codex naming preserved where possible.

| Tool | Codex source | Behavior |
| --- | --- | --- |
| `subagent_spawn` | `multi_agents/spawn.rs` | Spawn one sub-agent, return immediately with its id + status. Optionally creates a git worktree per sub-agent. |
| `subagent_wait` | `multi_agents/wait.rs` | Block until named (or all) sub-agents reach a terminal status. Returns the result text of each. |
| `subagent_list` | (status) | List sub-agents in the current run with status, model/thinking, runtime metrics, and cwd. |
| `subagent_close` | `multi_agents/close_agent.rs` | SIGTERM the named (or `['all']`) sub-agents. |

### `subagent_spawn` parameters

| Field | Type | Purpose |
| --- | --- | --- |
| `instruction` | string (required) | The brief / task — becomes the sub-agent's user prompt. |
| `id` | string | Human-readable label. Auto-assigned as `agent-N` if omitted. |
| `cwd` | string | Working directory for the sub-agent. Defaults to parent's cwd. |
| `worktree_root` | string | If set, auto-creates a git worktree at `<root>/<runId>-<id>` and runs the sub-agent there. |
| `parent_ref` | string | Git ref to base the worktree on. Defaults to `HEAD`. |
| `model` | string (required) | Choose per task, or pass `"auto"` to invoke the calibrated Bayesian IRT task router (`CDEngine` `coding-agent-v1` WASM pack). A bare ID stays on the active provider; `provider/id` selects another provider. |
| `thinking` | enum | Set the child's thinking level (`off \| minimal \| low \| medium \| high \| xhigh \| max`). When omitted, falls back to the role's default thinking (`awaiter`/`explorer`: `low`, `worker`: `medium`) or `settings.json`. |
| `provider` | string | Explicit provider override paired with `model`. If omitted, a bare model ID uses the active session provider (or allows cross-provider selection/failover under `model: "auto"`). |
| `role` | string | Load a role, apply its default thinking (when `thinking` is omitted), and enforce its executable tool allowlist. Bundled roles: `explorer` (`low`), `awaiter` (`low`), `worker` (`medium`). |
| `timeout_ms` | integer | Optional child runtime limit, from 1 second to 24 hours. Omit for no runtime limit. |
| `max_turns` | integer | Optional live runaway turn cap (`1..500`). Sends `SIGTERM` before the child exceeds this turn count. |
| `max_error_streak` | integer | Optional consecutive tool-error circuit breaker (`1..50`). Terminates a stalled child after this many consecutive tool errors. |
| `budget_usd` | number | Optional max USD budget (`0.001..1000`): filters candidate models under `model: "auto"` and acts as a live runtime spend kill switch. |
| `verify_cmd` | string | Optional verification command executed in the child cwd after exit. Enables verified two-stage cascades under `model: "auto"` and passive Stage-3 online calibration / CUSUM drift re-calibration on both `auto` and explicit-model runs. |
| `explore` | boolean | Allow safe verifier-gated UCB trial of uncalibrated models under `model: "auto"`. |
| `allow_avoid` | boolean | Include models listed under `avoid` in `model-routing.json` under `model: "auto"`. |
| `skip_recon` | boolean | Bypass Channel-4 `recon_then_reroute` on ambiguous write briefs under `model: "auto"`. |
| `fallback_on_abstain` | boolean | On `abstain_or_split`/`recon_then_reroute` under `model: "auto"`, run the safest eligible fallback instead of throwing. |
| `extra_args` | string[] | Additional pi CLI flags. Extension-loading flags are rejected. |

Compatibility aliases accepted before validation (Codex MultiAgentV2-ish callers):

| Alias | Canonical pi field |
| --- | --- |
| `message` | `instruction` |
| `task_name` | `id` |
| `agent_type` | `role` |
| `reasoning_effort` | `thinking` |

### `subagent_wait` parameters

| Field | Type | Purpose |
| --- | --- | --- |
| `agent_ids` | string[] (required) | Ids to wait for. Empty = all live sub-agents. |
| `timeout_ms` | number | Max time to block. On timeout, returns partial status snapshot. |

### `subagent_close` parameters

| Field | Type | Purpose |
| --- | --- | --- |
| `agent_ids` | string[] (required) | Ids to SIGTERM. Pass `['all']` to close everything. |

### `subagent_list` parameters

| Field | Type | Purpose |
| --- | --- | --- |
| `status_filter` | enum | Optionally restrict to one of `queued | starting | streaming | done | aborted | error`. |

## Human-facing slash command: `/subagents`

```text
/subagents                         show status of all sub-agents in this session
/subagents ls                      list (alias for the above)
/subagents route [opts] <brief>    preview calibrated Bayesian IRT router decision
/subagents mode                    show Codex MultiAgentV2 mode
/subagents mode explicit           only spawn when the user explicitly asks
/subagents mode proactive          allow proactive delegation when useful
/subagents abort [id|all]          SIGTERM matching sub-agents (prefix-match like pi-fleet)
/subagents fire <manifest.json>    dispatch from a legacy pi-fleet manifest
/subagents cap <N>                 set concurrency cap (1..64)
```

The mode is persisted as a hidden branch entry (`subagents/mode`). Before each
agent run, the extension writes its guidance to Pi's extension-owned
`multi_agent_mode` system-prompt section; it does not synthesize a user message.
The guidance explicitly identifies itself as extension-generated rather than
user-authored.

The implicit default is `proactive`: when no mode has been deliberately selected,
the model may spawn sub-agents when parallel delegation would materially improve
speed, coverage, or quality. This default does not imply that the user requested
delegation and does not override the user's actual instructions or stated
preferences. A deliberate `/subagents mode explicit` choice is persisted and
restored across session branch navigation, and requires an explicit user request
before spawning. `/subagents mode proactive` deliberately restores proactive
behavior.

`/subagents fire` reads the existing pi-fleet manifest format (each agent must specify `model`) and
dispatches each agent via `subagent_spawn`, so the existing
`phase7.fleet.json` and similar files keep working.

## State layout (back-compat with `pi-fleet status`)

State is rooted at `~/.pi/fleet/runs/<runId>/` (legacy path preserved so
the Python `pi-fleet status` CLI still works against runs created here):

```text
~/.pi/fleet/runs/<runId>/
├── run.json                     # { runId, createdAt, parentSessionId, source: "fleet-mode" }
└── agents/<agentId>/
    ├── agent.json               # frozen spawn options
    ├── instruction.md           # brief, frozen
    ├── pi.pid                   # child pid
    ├── events.jsonl             # child's stdout stream, stamped with _pi_fleet_t for replay
    │                            # (events.jsonl.zst once the child exits)
    ├── stderr.log               # child stderr
    ├── state.json               # live snapshot read by /subagents
    └── result.md                # last assistant message text after agent_end
```

`events.jsonl` is bounded: a `tool_execution_update` identical to the previous
one for the same tool call is not logged, and once a child has logged 64 MiB of
streaming events (`message_update`, `tool_execution_update`) the rest are
replaced by one `_pi_fleet_events_truncated` marker. Final events
(`message_end`, `tool_execution_end`, `agent_end`) are always logged. When the
child's stdout closes, the log is compressed to `events.jsonl.zst` (zstd,
verified by decompressing before the plain file is removed); read it with
`zstd -dc` or `rg -z`. On startup an interactive parent also compresses logs
that earlier sessions left behind, once their state is terminal and the file
has been quiet for a minute, or after a day for a run whose parent died.
Recorded PIDs are never trusted for this. `pi-fleet replay` reads only plain
`events.jsonl`.

Each child starts with extension discovery disabled and loads only
`guardian.ts`. This prevents a child from loading `subagents.ts` and recursively
dispatching more agents. The guardian applies role tool capabilities with
`pi.setActiveTools()`; unknown or malformed named roles fail closed with no
active tools. Bundled policies are read-only `explorer`, `read` + `bash`
`awaiter`, and implementation-capable `worker`.

The guardian continues to write its own files (`fleet-citizen.log`, `done-summary.txt`,
`HALT.md`, `shutdown.json`) into the same per-agent dir. Coupling is
via environment variables set by the orchestrator at spawn time:

| Env var | Value |
| --- | --- |
| `PI_FLEET_RUN_ID` | `<runId>` |
| `PI_FLEET_AGENT_ID` | `<agentId>` |
| `PI_FLEET_STATE_DIR` | `<runDir>` |
| `PI_FLEET_AGENT_DIR` | `<agentDir>` |

## Concurrency cap

In-memory semaphore, default 16 (matches codex's `DEFAULT_AGENT_JOB_CONCURRENCY`),
ceiling 64 (codex's `MAX_AGENT_JOB_CONCURRENCY`). Override per-session
with `/subagents cap N` or per-manifest with `"concurrency": N`.

Children have no automatic runtime cutoff. Use `subagent_list` and the child
logs to inspect progress, or `subagent_close` to stop a child. An explicit
`subagent_spawn.timeout_ms` starts when the child launches, not while queued.
It is separate from `subagent_wait.timeout_ms`, which only limits the wait.
Expiry of an explicit child runtime limit sends
SIGTERM, escalates to SIGKILL after 5 seconds, and records a terminal timeout
error even if the child emits a late graceful result while shutting down.

## Safety nets

- **No auto-continue across the rpc bug**: every sub-agent invocation
  is a fresh `pi -p`. There is no long-lived stdin channel that can
  stall.
- **session_shutdown cleanup**: any still-streaming children get
  `SIGTERM` when the parent pi session exits, so subprocesses can't
  outlive the parent.
- **Worktree isolation**: when `worktree_root` is set, sub-agents work
  in separate git worktrees, so they can't trample each other's
  uncommitted changes.
- **Provider auth preflight & circuit breaker**: before spawning (and
  before probe 1 of `pi subagent calibrate`), providers are validated via
  `pi auth check --provider <p> --json` and cached in
  `~/.pi/fleet/provider-health.json` (5 min ready TTL, 10 min failure TTL).
  Under `model: "auto"`, stale/unauthenticated providers automatically fail
  over to the next healthy provider. Mid-run auth failures (`401`/`403` /
  expired token) trip the circuit breaker immediately and are quarantined
  (`verified: false`) so they never corrupt Bayesian quality posteriors.
  Provider content/policy refusals (e.g. Codex cybersecurity filter) are
  likewise quarantined without tripping global auth health, and under
  `model: "auto"` (without an explicit `provider` pin) automatically fail
  over to the next healthy provider.
- **Live runaway kill switches**: optional `budget_usd`, `max_turns`, and
  `max_error_streak` limits are evaluated continuously on the child's JSONL
  event stream (`message_end`, `tool_execution_end`), terminating runaway
  loops immediately via process-tree `SIGTERM` -> `SIGKILL`.
- **fleet-citizen guardrails**: banned-phrase scanner, dangerous-bash
  blocker, `/done` + `/halt` ritual commands are all still active in
  each spawned sub-agent.

## Installation

The extension lives at `~/dev/pi-config/agent/extensions/subagents.ts`
and is symlinked into `~/.pi/agent/extensions/subagents.ts` by the
repo's `install.sh`. Pi auto-discovers it from there. Re-run
`install.sh` (idempotent) after pulling on a new machine.

## What this does NOT replace

The legacy Python `pi-fleet` CLI binary (`~/.pi/bin/pi-fleet`) still
provides:

- `pi-fleet status / watch / tmux` — dashboard against on-disk state
- `pi-fleet replay` — re-render an events.jsonl with timing
- `pi-fleet reap` — collect REPORT.md across a finished run

The `subagents` extension writes state in a fully back-compat layout,
so all of those tools keep working unchanged. The deprecated parts of
`pi-fleet` are the manifest-driven `fire` / `steer` / `followup` /
`escalate` / `model` / `tell` commands — use the new tool surface for
those.

## Provenance

Tool API + concurrency-cap constants adapted from
`codex-rs/core/src/tools/handlers/multi_agents/` and
`codex-rs/core/src/tools/handlers/agent_jobs.rs`. MultiAgentV2 mode text is
adapted from `codex-rs/core/src/context/multi_agent_mode_instructions.rs` and
`codex-rs/protocol/src/config_types.rs`. Topology storage patterned after
`codex-rs/agent-graph-store/`. The attribution wording and Pi system-prompt
section integration are extension-specific. Subprocess + JSONL-stream
implementation is original (codex's agents are in-process within one Rust binary,
which is not yet possible from a pi extension).
