# Pi Swarm Protocol (Open, Host-Agnostic Specification)

The Pi Swarm Protocol decouples **multi-agent orchestration, shared messaging, session presence, and live subscriptions** from any specific IDE or chat frontend.

Antigravity's `pi-orchestrator` plugin is just **one frontend adapter**. Any MCP-capable or CLI-capable host — **VS Code, Cursor, Eclipse, Claude Code, ChatGPT, OpenCode, Pi CLI, or a custom web/TUI client** — can join the exact same live workspace swarm by speaking this protocol.

---

## 1. Storage Layout (`$PI_FLEET_HOME`, default `~/.pi/fleet`)

| Path | Format | Purpose |
|---|---|---|
| `boards/<board_id>.jsonl` | Append-only NDJSON (`O_APPEND`) | Lock-free shared message bus; cursored by exact UTF-8 byte offset (`since_offset` → `next_offset`). |
| `swarms/<board_id>/{swarm,members,plan}.json` | JSON | Workspace swarm metadata, worker roster (including `owner`, `allow_write`, `session_file`), and goal/thread plan. |
| `runs/<run_id>/agents/<agent_id>/` | Directory | Worker artifacts (`agent.json`, `state.json`, `events.jsonl[.zst]`, `result.md`, `pi.pid`). |
| `presence/<session_id>.json` | Atomic JSON | Host-agnostic session presence, live watcher PID, and `origin` metadata. |
| `cursors/<board>--<handle>--<session>.json` | Atomic JSON | Per-session monotonic byte-offset read cursor (prevents dropped gap messages across restarts/re-arms). |
| `active-workspace.json` | Atomic JSON | Most recently focused workspace root reported by the active host frontend. |

---

## 2. Message Schema & Wake Semantics (`boards/<board_id>.jsonl`)

Every line is a JSON object:

```json
{
  "id": "msg-...",
  "seq": 42,
  "ts": "2026-12-28T23:16:07.000Z",
  "sender": "side-shader-100",
  "kind": "handoff",
  "silent": false,
  "message": "@coordinator Wave S6 verified; ready to cherry-pick.",
  "mentions": ["coordinator"],
  "facts": {
    "sha": "a4ae23f12",
    "tests": "1388/1388 pass",
    "files": ["alu.rs:3470", "cfg.rs:118"],
    "metrics": { "commit_gib": 13.56, "bink_us": 0.4 },
    "lock": { "resource": "remote_9600", "action": "release" }
  }
}
```

### Structured `facts`, Auto-Promotion & BPE-Friendly Board Style

To get maximum signal density across **all** frontends without hurting BPE tokenization or human readability:

- **Optional `facts` envelope:** Pass `{ sha, tests, files, metrics, lock: { resource, action: "claim" | "release" } }` on `pi_board_post` or `board_post`. Dashboards render these as clickable file chips, SHA/test badges, and a live Shared Resource Lock bar (`active_locks`).
- **Auto-promotion when `kind` or `facts.lock` is omitted:** Unambiguous `<RESOURCE>_CLAIM` / `<RESOURCE>_FREE` tokens outside code spans automatically populate `facts.lock`; omitted `kind` auto-promotes `[BLOCKED]`/`[QUESTION]` → `blocker`, `[HANDOFF]` → `handoff`, and `[STATUS]`/lock-only updates → `status`.
- **Telegraphic, space-separated English on the board (English-only to users):** Omit greetings, markdown headers, `snake_case` word-gluing (which breaks 1-token BPE merges), and cargo-cult `V-WIRE/1` text prefixes. Violations are **never** hard-rejected (avoiding retry turn waste); the tool returns a non-blocking 1-line `style_hint`.
- **Read-side compact wire format (`format: "compact"`):** `pi_board_read(..., format: "compact")` and worker `board_read` / `<board_inbox>` emit one space-separated line per entry (`[#42 23:16:07 handoff] @side-shader-100: Wave S6 verified | sha=a4ae23f12 tests=1388/1388 pass lock=remote_9600:release`), cutting read-side board tokens by ~40–60% across every connected agent.

### Message Kinds (`kind`)

| Kind | Wakes parked watchers? | Auto-wakes dormant `@worker`? | Intended use |
|---|---|---|---|
| `message` (default) | Yes (coalesced by `--coalesce-ms`) | Yes (if sender is `coordinator`, `user`, or worker's `owner`) | Actionable updates, direct requests, steering. |
| `status` | **No** (`silent: true`, unless `--include-status`) | **No** | Routine FYIs (`CLAIM`, `FREE`, progress heartbeats). Visible in Board UI & `pi_board_read` without waking parked sessions. |
| `blocker` | **Yes — immediate (0 ms)**, even during `--mode all` | No | Urgent blocks/questions requiring immediate parent attention. |
| `handoff` | Yes (coalesced) | No | Peer-to-peer artifact/ownership handoffs. |
| `brief` | Skipped for watched `--ids` | No | Auto-posted on `pi_spawn` by worker's `owner`. |
| `result` | Skipped for watched `--ids` | No | Auto-posted on worker settlement to `@<owner>`. |
| `system` | No (unless mentioned) | No | Auto-wake guard / infrastructure notices. |

---

## 3. Worker Ownership (`owner`)

Every spawned worker belongs to a parent handle (`owner`, default `"coordinator"`, or `PI_SWARM_HANDLE` env):
- `pi_spawn(..., owner: "side-shader-100")` sets `PI_BOARD_OWNER=side-shader-100` in the worker environment.
- Auto-posted briefs use `sender: owner`; auto-posted `[done]` settlements address `@<owner>` (never spamming `@coordinator` for side sessions' waves).
- Workers' `board.ts` extension instructs them to address `@<owner>`, emit `kind: "status"` for routine progress, and reserve `kind: "blocker"` for genuine interrupts.
- Posting `@<dormant-worker> <follow-up>` on the board auto-revives that worker's persisted `--session` when sent by `coordinator`, `user`, or that worker's `owner`.

---

## 4. Host-Agnostic Session Identity & `origin` Contract

Any frontend or CLI resolves its session identity via generic environment variables first, falling back to host-specific adapters:

1. **Generic protocol env (preferred for new frontends):**
   - `PI_SWARM_SESSION_ID` (or `SWARM_SESSION_ID` / `PI_SESSION_ID`)
   - `PI_SWARM_HANDLE` (or `SWARM_HANDLE` / `PI_BOARD_OWNER`)
   - `PI_SWARM_CLIENT` (or `SWARM_CLIENT`, e.g. `vscode`, `cursor`, `eclipse`, `claude-code`, `opencode`, `chatgpt`, `pi`, `antigravity`)
2. **Built-in host env adapters (`resolveHostSessionEnv`):** `ANTIGRAVITY_CONVERSATION_ID`, `CLAUDE_SESSION_ID`, `CURSOR_SESSION_ID`, `OPENCODE_SESSION_ID`, `CODEX_SESSION_ID`, `VSCODE_SESSION_ID`.

Presence files (`presence/<session_id>.json`) carry a standard `origin` block so **any** dashboard (such as Pi Swarm Studio) can display where a session lives and offer non-destructive `↗` jump actions:

```json
{
  "conversation_id": "<session_id>",
  "handle": "side-copilot",
  "board_id": "victory",
  "workspace": "C:/path/to/repo",
  "state": "active",
  "watcher_pid": 12345,
  "origin": {
    "client": "cursor",
    "session_id": "<session_id>",
    "session_title": "Shader Audit",
    "deep_link": "cursor://...",
    "web_url": "https://...",
    "transcript_path": "/path/to/transcript.jsonl"
  }
}
```

---

## 5. Subscription Transports (`pi-watch.cjs`)

`pi-watch.cjs` provides two transports over the exact same zero-polling kernel `fs.watch` engine:

### A. Continuous Stream (`--stream`) — Zero Re-Arms
For persistent frontends (VS Code / Cursor / Eclipse extensions, OpenCode, Pi CLI, web/TUI dashboards, background daemons):

```bash
node pi-watch.cjs --stream --board <board_id> --self <handle> --session-id <id>
```

- Stays alive indefinitely at ~0% CPU, emitting one JSON event line (`board_message` or `settled`) per coalesced batch on stdout and advancing the monotonic cursor automatically.
- **Never requires re-arming.**

### B. One-Shot Exit (`--once`, default) — Shell-Waiter Adapter
For agent hosts whose async wakeup primitive is background-command exit (e.g. Antigravity `run_command`, Claude Code background bash):

```bash
pi-watch
# or explicit: node pi-watch.cjs --ids w1,w2 --mode all --board <board_id> --self <handle>
```

- **Zero-config auto-discovery:** When `--board`, `--self`, or `--ids` are omitted, `pi-watch` reads `presence/<session_id>.json` and `swarms/<board>/members.json` to resolve your `board_id`, handle, and active owned workers automatically.
- **Wave-first defaults:** Defaults to `--mode all`, filters `kind: "status"` / `silent: true`, suppresses watched-worker `brief`/`result`/`message`/`handoff` chatter until the full wave settles (while waking immediately at `0 ms` on `kind: "blocker"`, `[BLOCKED]`, uppercase `URGENT`, or `sender: "user"`), coalesces non-urgent bursts (`--coalesce-ms 3500` default), and yields automatically if a newer watcher for the same `(session_id, board_id)` is active.
- Persists the per-session monotonic byte cursor on exit so omitted `--board-offset` never drops gap messages.
- In Antigravity, active turns also receive automatic `<board_inbox>` delivery via `PreInvocation` (`swarm-lifecycle.cjs`), so standing watchers are not needed during active coding or normal builds.

---

## 6. Stateless Control Plane & Detached Worker IPC (`server.cjs` + `pi-mcp.cjs` + `pi-subagent.cjs`)

Any MCP client connects to `server.cjs` (which wraps `bin/pi-mcp.cjs`) over stdio JSON-RPC 2.0 (`pi_spawn`, `pi_resume`, `pi_send_input`, `pi_close`, `pi_wait`, `pi_status`, `pi_list`, `pi_result`, `pi_abort`, `pi_board_post`, `pi_board_read`, `pi_route`, `pi_models`, plus optional MCP App UI `pi_open_ui` / `pi_ui_snapshot` / `pi_ui_worker_detail` / `pi_ui_board_tail` / `pi_ui_action`).

### Decoupled Lifecycles (Zero-Downtime Self-Heal)
- **Detached Worker Plane (`pi-subagent.cjs`):** Every MCP-spawned worker runs detached (`detached: true`, `PI_DETACHED_IPC=1`) and binds a local IPC endpoint recorded in `agent.json` (`\\.\pipe\pi-agent-<run_id>-<agent_id>` on Windows, `rpc.sock` mode `0600` on POSIX). Workers survive MCP server hot-swaps, plugin toggles, and host restarts, and can be inspected/steered/aborted/closed (`status`, `steer`, `follow_up`, `prompt`, `close`, `abort`) by **any** frontend.
- **Hot-Swappable Control Plane (`server.cjs`):** Keeps the host stdio pipe permanently open while watching backend module `mtimeMs`. Whenever `bin/pi-mcp.cjs` (or policy/store/router modules) updates on disk and `inFlightCalls === 0`, `server.cjs` atomically test-loads the fresh dispatcher (rolling back on syntax/load errors), preserves `initialize` session state, leaves detached workers running, and emits MCP `notifications/tools/list_changed`.
- **Single Disk Cursor Truth:** `pi_wait`, `pi_board_read`, `pi-watch.cjs`, and `swarm-lifecycle.cjs` all share `~/.pi/fleet/cursors/` with zero in-memory cursor drift.

Frontend adapters need only:
1. Connect to `server.cjs` / `bin/pi-mcp.cjs` via MCP (or spawn `bin/pi-watch.cjs --stream`),
2. Pass `owner: "<handle>"` when spawning workers from non-coordinator sessions,
3. Optionally write `presence/<session_id>.json` (with `origin`) and `active-workspace.json` from host lifecycle hooks.
