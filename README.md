# pi-config

Personal pi-coding-agent setup. Tracks the parts of `~/.local/bin/` and
`~/.pi/` that I want backed up across machines.

This is **not** a fork of [earendil-works/pi-mono]; it's dotfiles. Pi is
installed normally via `npm install -g @earendil-works/pi-coding-agent`
(or `brew install`); this repo overlays a wrapper, a couple of config
files, and my personal extensions on top.

## Install on a fresh machine

```bash
git clone git@github.com:thundron/pi-config.git ~/dev/pi-config
~/dev/pi-config/install.sh
```

The POSIX installer is **idempotent and cross-platform** (macOS, Linux,
WSL). It symlinks each tracked file into its expected location, backing up
any pre-existing real file to `*.pre-symlink.<ts>` first. Re-running it is
always safe — already-correct links report `ok`.

### Native Windows

Pi requires Bash on Windows; installing [Git for Windows](https://git-scm.com/download/win)
is sufficient. From PowerShell (not WSL), run:

```powershell
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
Set-ExecutionPolicy -Scope Process Bypass
.\install.ps1
```

`install.ps1` installs the Git Bash `pi` launcher alongside native PowerShell
(`pi.ps1`) and `cmd.exe` (`pi.cmd`) launchers under `%USERPROFILE%\.local\bin`,
and puts that directory at the front of the user PATH if needed. Native Windows
requires Developer Mode or elevation for symbolic links; without either, the
installer safely falls back to same-volume hard links. **Re-run `install.ps1`
after `git pull`** because Git can replace a hard-linked repo file during
checkout. Existing real files are backed up to `*.pre-link.<ts>`.

Open a new terminal and verify:

```powershell
where.exe pi
pi --version
```

The `.local\bin` entries must appear before `%APPDATA%\npm` and
`%USERPROFILE%\.pi\agent\bin`; PowerShell's `(Get-Command pi).Source` should
end in `.local\bin\pi.ps1`. Windows Terminal users should also apply pi's
Shift+Enter/Alt+Enter mappings documented in pi's `docs/terminal-setup.md`.

### macOS / Linux / WSL PATH

After install, ensure `~/.local/bin` is on `$PATH` ahead of the real pi
binary:

```bash
# bash
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc

# zsh (macOS default)
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc
```

Verify the wrapper is in front:

```text
$ which -a pi
~/.local/bin/pi             ← this wrapper (symlink into ~/dev/pi-config/bin/pi)
/path/to/real/pi            ← the npm/brew-installed binary
```

The wrapper auto-detects the real binary by walking `$PATH` and picking
the first `pi` that isn't itself. Override with `PI_REAL=...` if it
picks wrong.

Optional fleet tooling (separate project, install only if you use it):

```bash
# pip / pipx / etc — see https://github.com/thundron/pi-fleet
```

Guardian still honors the legacy `PI_FLEET_*` env vars if you run that supervisor; point `PI_FLEET_EXTENSION=~/.pi/agent/extensions/guardian.ts` when launching legacy `pi-fleet`.

## What's tracked, where it lives, and how it's synced

### Symlinks (edit either side, it's the same file)

| Live path                                            | → | Repo path                                  |
| ---------------------------------------------------- | --- | ---------------------------------------- |
| `~/.local/bin/pi`                                    | → | `bin/pi`                                 |
| `~/.local/bin/pi.ps1` (Windows)                      | → | `bin/pi.ps1`                             |
| `~/.local/bin/pi.cmd` (Windows)                      | → | `bin/pi.cmd`                             |
| `~/.local/bin/pi-wrapper.cjs`                        | → | `bin/pi-wrapper.cjs`                     |
| `~/.local/bin/pi-wrapper-policy.cjs`                 | → | `bin/pi-wrapper-policy.cjs`              |
| `~/.local/bin/pi-subagent.cjs`                       | → | `bin/pi-subagent.cjs`                    |
| `~/.local/bin/pi-subagent-policy.cjs`                | → | `bin/pi-subagent-policy.cjs`             |
| `~/.local/bin/pi-router.cjs`                         | → | `bin/pi-router.cjs`                      |
| `~/.local/bin/pi-router-policy.cjs`                  | → | `bin/pi-router-policy.cjs`               |
| `~/.local/bin/pi-router-features.cjs`                | → | `bin/pi-router-features.cjs`             |
| `~/.pi/agent/system-prompt.txt`                      | → | `agent/system-prompt.txt`                |
| `~/.pi/agent/model-routing.json`                     | → | `agent/model-routing.json`               |
| `~/.pi/agent/router-core.wasm`                       | → | `agent/router-core.wasm`                 |
| `~/.pi/agent/router-encoder.json`                    | → | `agent/router-encoder.json`              |
| `~/.pi/agent/router-arms.json`                       | → | `agent/router-arms.json`                 |
| `~/.pi/agent/extensions/goal-mode.ts`                | → | `agent/extensions/goal-mode.ts`          |
| `~/.pi/agent/extensions/goal-mode.README.md`         | → | `agent/extensions/goal-mode.README.md`   |
| `~/.pi/agent/extensions/subagents.ts`                | → | `agent/extensions/subagents.ts`          |
| `~/.pi/agent/extensions/lib/multi-agent-mode.ts`     | → | `agent/extensions/lib/multi-agent-mode.ts` |
| `~/.pi/agent/extensions/lib/subagent-safety.ts`      | → | `agent/extensions/lib/subagent-safety.ts` |
| `~/.pi/agent/extensions/subagents.README.md`         | → | `agent/extensions/subagents.README.md`   |
| `~/.pi/agent/extensions/compaction.ts`               | → | `agent/extensions/compaction.ts`         |
| `~/.pi/agent/extensions/compaction.README.md`        | → | `agent/extensions/compaction.README.md`  |
| `~/.pi/agent/extensions/context-diet.ts`             | → | `agent/extensions/context-diet.ts`       |
| `~/.pi/agent/extensions/context-diet.README.md`      | → | `agent/extensions/context-diet.README.md` |
| `~/.pi/agent/extensions/session-archive.ts`          | → | `agent/extensions/session-archive.ts`    |
| `~/.pi/agent/extensions/lib/clock-line.ts`           | → | `agent/extensions/lib/clock-line.ts`     |
| `~/.pi/agent/extensions/lib/session-archive.ts`      | → | `agent/extensions/lib/session-archive.ts` |
| `~/.pi/agent/extensions/session-archive.README.md`   | → | `agent/extensions/session-archive.README.md` |
| `~/.pi/agent/skills/subagents/SKILL.md`              | → | `agent/skills/subagents/SKILL.md`        |
| `~/.pi/agent/skills/shape-contracts/SKILL.md`        | → | `agent/skills/shape-contracts/SKILL.md`  |

### Copy (pi rewrites it at runtime; cannot be a symlink)

| Live path                          | ↔ | Repo path              | Notes                       |
| ---------------------------------- | --- | -------------------- | ------------------------- |
| `~/.pi/agent/settings.json`        | ↔ | `agent/settings.json`  | pi rewrites this at runtime; repo intentionally omits `lastChangelogVersion` (pi self-manages) and the installer ignores that field when checking drift. Sync manually when you change a real setting (model, provider, thinking level, compaction.enabled, retry.enabled, etc.) |

The installer warns on drift for the copy case (it never clobbers).
Reconcile by hand: `cp <live> <repo>` or the other direction, depending
on which side is canonical.

## What's in here

### `bin/pi` (+ `pi.ps1` / `pi.cmd` / `pi-wrapper.cjs` on Windows)

Both the POSIX and native Windows wrappers load `bin/anthropic-prompt.ts`
for chat. The hook uses `~/.pi/agent/system-prompt.txt` only when Pi's
active provider is exactly `anthropic`, including after `/model` switches.
Other providers keep their normal prompt. Subcommands such as `install`,
`update`, and `auth` are forwarded untouched.

For managed Node installs (`~/.pi/agent/bin/pi-launcher.js`), `pi-wrapper.cjs`
resolves `current-version` and loads `cli.js` in-process instead of chaining
`cmd.exe` and nested `spawnSync` Node processes. On Git Bash/Mintty sessions
where ConPTY is disabled (`MSYS=disable_pcon`), `bin/pi` bridges interactive
invocations through `winpty` when available. When stdin is a non-TTY open pipe
(such as an IDE runner or wrapper that did not close stdin), `pi-wrapper.cjs`
briefly probes for piped input (`PI_STDIN_TIMEOUT_MS`, default 250 ms), detaches
idle pipes for `-p`/prompt invocations so Pi does not hang in `readPipedStdin()`,
and fails fast with a diagnostic if bare interactive `pi` has no TTY.

Auto-detects the real `pi` binary by walking `$PATH` and skipping
itself, so it's portable across `/home/linuxbrew/.linuxbrew/bin/pi`
(WSL/Linuxbrew), `/opt/homebrew/bin/pi` (Apple Silicon), and
`/usr/local/bin/pi` (Intel macOS / npm install).

Escape hatches:

- `PI_NO_SPOOF=1 pi …` — one-off bypass.
- `PI_REAL=/path/to/pi pi …` — override the auto-detected real binary.
- `PI_STDIN_WAIT=1 pi …` — wait indefinitely for slow piped stdin instead of
  applying the idle-pipe grace window (`PI_STDIN_TIMEOUT_MS`).
- `PI_NO_ROUTING_HINT=1 pi --list-models` — suppress the stderr task-routing
  footer on `pi --list-models` and `pi --help`.
- `rm ~/.local/bin/pi` — permanent disable; falls back to the real
  binary.
- Edit `~/.pi/agent/system-prompt.txt` if Anthropic ever rotates the
  fingerprint.

### `pi subagent` CLI (`bin/pi-subagent.cjs` + `agent/model-routing.json`)

External callers (another LLM, shell user, or script) can dispatch isolated,
guardian-enforced subagents directly from the CLI without loading `/skill:subagents`:

- `pi subagent --help` — usage, roles (`explorer`, `worker`, `awaiter`), and
  task-based model routing for both `openai-codex` and `anthropic`.
- `pi subagent models [filter] [--json]` — live authenticated models from
  `models-store.json` annotated with cost and recommended task tiers.
- `pi subagent route [--role ...] [--verify-cmd ...] [--explain] [--json] "<instruction>"`
  — dry-run inspection of the Zig/WASM Bayesian IRT router (`agent/router-core.wasm`,
  100% public-benchmark encoder & 10-lab arm profiles) with 4-channel Context Digest
  and explainable demand drivers.
- `pi subagent run --model <id|auto> [--role ...] [--verify-cmd ...] [--worktree-root ...] [--json] "<instruction>"`
  — runs one guarded `pi -p --mode json` child (or verified two-stage cascade under
  `--model auto --verify-cmd ...`) with role tool allowlists, ephemeral worktree
  cleanup, and wall-time/turns/cost telemetry.
- `pi subagent calibrate <provider/model> [--efforts low,medium,high] [--max-probes 12]`
  — runs adaptive D-optimal CAT probes against `benchmarks/routing/` and persists
  calibrated arm posteriors locally to `~/.pi/agent/router-arms.local.json`.

The core Bayesian IRT engine and public training pipeline live in the standalone
[CDEngine](https://github.com/thundron/CDEngine) repository (`packs/coding-agent-v1/`).
`pi-config` integrates the released WASM + JSON artifacts through its thin Pi adapter.

`pi --list-models` also appends a compact routing summary on `stderr` sourced
from `agent/model-routing.json` (keeping `stdout` pipe-clean).

The wrapper also steps aside automatically when you pass your own
`--system-prompt` or `--system-prompt-file`.

### `agent/system-prompt.txt`

The custom prompt file used for the direct Anthropic provider. Override its path with `PI_PROMPT_FILE`.

### `agent/extensions/guardian.ts`

Loaded inside every pi sub-agent child (whether spawned by `subagents.ts`
or by the legacy [pi-fleet][pi-fleet] Python supervisor) to enforce
identity, agent-role, execution policy, and ritual workflow. Renamed from
`fleet-citizen.ts` and restructured into 5 codex-shaped sections:

1. **identity** — reads `PI_GUARDIAN_RUN_ID` / `PI_GUARDIAN_AGENT_ID` /
   `PI_GUARDIAN_RUN_DIR` / `PI_GUARDIAN_AGENT_DIR` env vars (with legacy
   `PI_FLEET_*` fallback) to know who this child is.
2. **agent-role** (codex `core/src/agent/role.rs` analog) — when
   `PI_GUARDIAN_ROLE` is set, loads `~/.pi/agent/roles/<name>.json` and
   layers its `developer_instructions` into the child's system prompt.
   Sample role `agent/roles/awaiter.json` ported verbatim from codex's
   `awaiter.toml`.
3. **execpolicy** (codex `execpolicy/` analog) — prefix-rule based
   tool-call blocker. Built-in defaults port the legacy bash regex
   guardrails (`find /`, `git push`, `rm -rf /`, etc.) into
   codex-shaped rules. User rules at `~/.pi/agent/execpolicy.json` layer
   on top; sample at `agent/execpolicy.example.json`.
4. **banned-phrases** — Lorenzo-specific assistant-text scanner (no codex
   equivalent). Auto-steers on hit, aborts after 3 hits.
5. **rituals** — `/done`, `/halt`, `/guardian` (new name) + `/fleet`
   (legacy alias for muscle memory).

[pi-fleet]: https://github.com/thundron/pi-fleet

Guardian also persists a hidden `<clock>` `custom_message` (local time, UTC, context used and left)
at run start (`before_agent_start`) and after tool results (`turn_end`). Because each clock line is
persisted in chronological order rather than rewritten on every request, earlier prefixes stay
immutable (preserving prompt caches, Anthropic threads, Codex WebSocket deltas, and prefix-bound
thinking/reasoning). It lives here because every sub-agent loads guardian, replacing ad-hoc `date`
and context-remaining checks.

### `agent/extensions/goal-mode.ts` (+ README)

Ports OpenAI Codex's `/goal` primitive to pi as a pure extension. A
"goal" is a persistent objective that survives across turns: after each
agent loop settles, pi automatically re-engages the assistant with the
objective + remaining token budget so it keeps making progress without
the user typing "continue". The model can mark itself complete or
blocked via the registered `update_goal` tool, and a token budget
protects against runaway cost. See the sidecar README for the full
slash-command surface and design notes.

### `agent/extensions/subagents.ts` (+ README)

Ports OpenAI Codex's `multi_agents` tool family (`subagent_spawn` /
`subagent_wait` / `subagent_list` / `subagent_close`) and the
`/subagents` slash command to pi. The **parent pi session dispatches
sub-agents as part of its own reasoning** by calling tools, replacing
the legacy [pi-fleet][pi-fleet] Python supervisor's manifest-driven
workflow. Sidesteps the upstream `pi --mode rpc` stream-handling bug
by spawning sub-agents as one-shot `pi -p --mode json` subprocesses.

State layout (`~/.pi/fleet/runs/<runId>/`) is preserved for backward
compatibility with the legacy `pi-fleet status / watch / tmux /
replay / reap` CLI commands. The manifest `fire` flow is reinstated
as `/subagents fire <manifest.json>`, so existing
`phase7.fleet.json`-style manifests keep working.

Naming aligns with industry standards (Anthropic Claude Code
"Subagents"; codex `/subagents` slash command). See the sidecar
README for the full tool surface, parameter shapes, and brief-writing
rules.

[pi-fleet]: https://github.com/thundron/pi-fleet

### `agent/skills/subagents/SKILL.md`

Teaches the agent when and how to dispatch sub-agents via the
`subagent_*` tools above — patterns for parallel implementation,
fan-out investigation, isolated long-running builds, and the
self-contained-brief rule (sub-agents inherit none of your session
state).

### `agent/extensions/background-procs.ts`

Ports codex's `/ps` + `/stop` background-terminal management. Pi has no
unified-exec subsystem, so this extension tracks processes via two paths:
(1) a model-callable `bg_register({ pid, command })` tool the model invokes
after backgrounding a process, and (2) auto-detection on bash `tool_result`
when the command shows backgrounding patterns (`&`, `nohup`, `setsid`,
`disown`) and the output matches well-known PID announcements. Surfaces:
`/ps` (live alive-check via `kill -0`), `/stop <id|all>` (SIGTERM), and
`/bg cleanup` (purge dead from the registry).

### `agent/extensions/compaction.ts` (+ README)

Unified proactive compaction trigger and bounded summarizer, replacing
`large-context-autocompact` and `compaction-diet`. For large-context models it
compacts at 50% usage after a turn settles (with a pre-input fallback), then
trims oversized tool results and summarizes in a single pass or chunked fold.
`/compaction on|off` controls both halves; `/compaction trigger on|off` and
`/compaction diet on|off` control them separately. Disabling the extension leaves
pi's default compaction in place. See the extension README for configuration
and migration notes.

### `agent/extensions/context-diet.ts` (+ README)

Continuous, non-destructive tool-result compression. Hooks pi's `context`
event (fires before every LLM call) and rewrites the messages array in-flight
so old `ToolResultMessage` content gets either **compressed** (head + middle
trim-marker + tail, default) or **torn out** (single-line stub). Session
file on disk is never modified — `/resume`, `/fork`, and the built-in
`/compact` summarizer all see the full original history. Stacks on top of
`/compact`: compact summarises the branch periodically, context-diet trims
the live per-turn working set continuously. Footer surfaces running savings
(`📉 -45KB (12 trims)`). Tunables via `/context-diet ...` subcommands or
`PI_CONTEXT_DIET_*` env vars. See the sidecar README for the full surface.

### `agent/extensions/session-archive.ts` (+ README)

Keeps session files small without losing history. On each compaction it moves
the entries before the compaction's first kept entry into zstd chunks beside
the session file and atomically replaces the live file with the kept entries
plus the state pi and extensions read from the branch. The model context is
unchanged; resuming parses only what it can reach. `session_archive_search`
and `/session-archive search|restore` read or merge back the archive. Unknown
session formats are skipped, never rewritten. See the sidecar README.

### `agent/settings.json`

Default provider / model / thinking level. Tracked for parity across
machines. Pi rewrites this at runtime (e.g. bumps
`lastChangelogVersion` on version updates), so it stays a copy rather
than a symlink — see the table above.

## Updating the repo from a machine you've been working on

Symlinked files are already the repo's files; just commit:

```bash
cd ~/dev/pi-config
git status
git add -A
git commit -m "describe what changed"
git push
```

For `settings.json` (the copy), sync explicitly when you've changed a
real setting:

```bash
cp ~/.pi/agent/settings.json ~/dev/pi-config/agent/settings.json
# then strip lastChangelogVersion from the repo copy before committing —
# pi rewrites that key on every version bump; tracking it just creates
# permanent diff noise. The installer's drift check ignores it for the
# same reason.
jq 'del(.lastChangelogVersion)' ~/dev/pi-config/agent/settings.json \
   > /tmp/s.json && mv /tmp/s.json ~/dev/pi-config/agent/settings.json
git diff agent/settings.json
```

## Portfolio orchestration

For independently owned project lanes, `/portfolio start <design.json>` opts
into graph-based dispatch, snapshot-bound acceptance, and checkpoint recovery.
See [`examples/portfolio/README.md`](examples/portfolio/README.md) for a sample design. Normal subagent use is
unchanged unless you open a portfolio.

## Engineering and tests

Repository changes follow the adapted TigerStyle and strict MC/DC policy in
[`ENGINEERING.md`](./ENGINEERING.md). For staged refactors or dependent work
across interfaces, use the [shape-contracts skill](./agent/skills/shape-contracts/SKILL.md)
with or without delegation (`/skill:shape-contracts`). The bundled read-only
reviewer is suggested for relevant handoffs, not run automatically. Guardian
asks ordinary sessions and subagents to report actionable pi-config feedback
in visible output; it doesn't send telemetry or file issues.
The optional [shape-contract convergence pilot](./benchmarks/shape-contracts/README.md)
compares planning guidance and an assumption review tool against real integration tests.

```bash
bash tests/run-all.sh --quick
bash tests/check-mcdc-pilot.sh
bash tests/check-mcdc-subagent-safety.sh
bash tests/check-mcdc-session-archive.sh
bash tests/check-mcdc-pi-wrapper-policy.sh
bash tests/check-mcdc-pi-subagent-policy.sh
bash tests/check-mcdc-pi-router-policy.sh
```

On native Windows, the focused MC/DC gate is also available as:

```powershell
powershell -ExecutionPolicy Bypass -File tests/check-mcdc-pilot.ps1
powershell -ExecutionPolicy Bypass -File tests/check-mcdc-subagent-safety.ps1
powershell -ExecutionPolicy Bypass -File tests/check-mcdc-session-archive.ps1
powershell -ExecutionPolicy Bypass -File tests/check-mcdc-pi-wrapper-policy.ps1
powershell -ExecutionPolicy Bypass -File tests/check-mcdc-pi-subagent-policy.ps1
powershell -ExecutionPolicy Bypass -File tests/check-mcdc-pi-router-policy.ps1
```

## Not upstreamable

The wrapper is a per-account workaround for Anthropic's billing-lane
classifier. Pi already mimics Claude Code's tool-naming convention in
its own `// Stealth mode` block — this wrapper is only needed for
accounts where that's still sub-threshold (typically: Pro/Max with no
extra-usage credit configured). Don't PR it.
