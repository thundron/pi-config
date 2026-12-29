#!/usr/bin/env bash
# install.sh — idempotent installer for the pi-config dotfiles repo.
#
# Symlinks tracked files into ~/.local/bin and ~/.pi so edits in either
# location are the same file. For settings.json (which pi rewrites at
# runtime), keeps a plain copy and warns on drift instead of clobbering.
#
# Cross-platform: macOS (default BSD coreutils, bash 3.2) and Linux/WSL.
# Safe to re-run: existing real files get backed up to *.pre-symlink.<ts>
# before being replaced.
#
# Behavior:
#   - repo has file but live doesn't  → install (symlink or copy)
#   - live has file but repo doesn't  → seed the repo from live
#   - both exist and match            → no-op
#   - both exist and differ
#       symlink targets → repoint
#       copy targets    → warn, ask user to reconcile
#
# Usage:  ~/dev/pi-config/install.sh

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")" && pwd)"
ts="$(date +%s)"

# ── helpers ────────────────────────────────────────────────────────────────

# Portable canonical-path resolver (realpath → readlink -f → while-symlink fallback).
canon() {
  local src="$1"
  [ -z "$src" ] && return 1
  if command -v realpath >/dev/null 2>&1; then
    realpath -- "$src" 2>/dev/null && return 0
  fi
  if readlink -f -- "$src" >/dev/null 2>&1; then
    readlink -f -- "$src"
    return 0
  fi
  local dir
  while [ -L "$src" ]; do
    dir=$(cd -P "$(dirname -- "$src")" 2>/dev/null && pwd) || break
    src=$(readlink -- "$src") || break
    case "$src" in /*) ;; *) src="$dir/$src" ;; esac
  done
  if [ -e "$src" ] || [ -L "$src" ]; then
    dir=$(cd -P "$(dirname -- "$src")" 2>/dev/null && pwd)
    if [ -n "$dir" ]; then
      printf '%s/%s\n' "$dir" "$(basename -- "$src")"
      return 0
    fi
  fi
  case "$src" in
    /*) printf '%s\n' "$src" ;;
    *)  printf '%s/%s\n' "$(pwd)" "$src" ;;
  esac
}

# Symlink a live path to a repo file.
#   $1 = live path (absolute, $HOME-expanded)
#   $2 = repo-relative path
link() {
  local live="$1"
  local repo_rel="$2"
  local repo_file="$REPO_ROOT/$repo_rel"

  # Seed the repo from live if the repo file doesn't exist yet.
  if [ ! -e "$repo_file" ] && [ -e "$live" ] && [ ! -L "$live" ]; then
    mkdir -p "$(dirname "$repo_file")"
    cp -p "$live" "$repo_file"
    printf '  seeded:   %s ← %s\n' "$repo_rel" "$live"
  fi

  if [ ! -e "$repo_file" ]; then
    printf '  SKIP:     %s (missing in repo and no live file to seed from)\n' "$repo_rel" >&2
    return 0
  fi

  # Already correctly linked?
  if [ -L "$live" ]; then
    local cur tgt
    cur="$(canon "$live")"
    tgt="$(canon "$repo_file")"
    if [ "$cur" = "$tgt" ]; then
      printf '  ok:       %s\n' "$live"
      return 0
    fi
  fi

  # Replace whatever is there.
  if [ -e "$live" ] && [ ! -L "$live" ]; then
    local backup="${live}.pre-symlink.${ts}"
    mv "$live" "$backup"
    printf '  backup:   %s → %s\n' "$live" "$backup"
  elif [ -L "$live" ]; then
    rm -f "$live"
  fi

  mkdir -p "$(dirname "$live")"
  ln -s "$repo_file" "$live"
  printf '  linked:   %s → %s\n' "$live" "$repo_file"
}

# Remove retired links owned by this checkout, including dangling symlinks.
# Never delete a real file or a link managed by another checkout.
unlink_retired() {
  local live="$1"
  local repo_rel="$2"
  if [ -L "$live" ] && [ "$(canon "$live")" = "$(canon "$REPO_ROOT/$repo_rel")" ]; then
    rm -f "$live"
    printf '  retired:  %s\n' "$live"
  elif [ -e "$live" ] || [ -L "$live" ]; then
    printf '  WARNING: retired file %s is not owned by this checkout; disable or remove it manually.\n' "$live" >&2
  fi
}

# Strip pi-self-mutated / local UI preference fields before drift compare.
_settings_normalize() {
  grep -Ev '"(lastChangelogVersion|theme|fullscreenCopyOnSelect|radiusIntroShown)"' -- "$1" 2>/dev/null || true
}

# Copy-sync a live file to/from the repo. Warns on meaningful drift; never clobbers.
copy_synced() {
  local live="$1"
  local repo_rel="$2"
  local repo_file="$REPO_ROOT/$repo_rel"

  # Repo has it, live doesn't → install initial copy from repo
  if [ ! -e "$live" ] && [ -e "$repo_file" ]; then
    mkdir -p "$(dirname "$live")"
    cp -p "$repo_file" "$live"
    printf '  copied:   %s ← %s (initial)\n' "$live" "$repo_rel"
    return 0
  fi

  # Live has it, repo doesn't → seed repo
  if [ -e "$live" ] && [ ! -e "$repo_file" ]; then
    mkdir -p "$(dirname "$repo_file")"
    cp -p "$live" "$repo_file"
    printf '  seeded:   %s ← %s\n' "$repo_rel" "$live"
    return 0
  fi

  # Both exist: byte-equal OR equal-after-normalize → in sync.
  if [ -e "$live" ] && [ -e "$repo_file" ]; then
    if cmp -s "$live" "$repo_file"; then
      printf '  ok:       %s (copy in sync)\n' "$live"
      return 0
    fi
    if diff -q <(_settings_normalize "$live") <(_settings_normalize "$repo_file") >/dev/null 2>&1; then
      printf '  ok:       %s (in sync ignoring pi-managed fields)\n' "$live"
      return 0
    fi
    printf '  DRIFT:    %s differs from %s\n' "$live" "$repo_file" >&2
    printf '            reconcile by hand:\n' >&2
    printf '              cp "%s" "%s"   # live → repo\n' "$live" "$repo_file" >&2
    printf '              cp "%s" "%s"   # repo → live\n' "$repo_file" "$live" >&2
    return 0
  fi

  printf '  SKIP:     %s (no source on either side)\n' "$repo_rel" >&2
}

# ── tracked files ──────────────────────────────────────────────────────────

printf 'pi-config install (%s)\n' "$(uname -s)"
printf 'repo: %s\n\n' "$REPO_ROOT"

printf '[symlinks]\n'
link "$HOME/.local/bin/pi"                                "bin/pi"
link "$HOME/.local/bin/pi-wrapper.cjs"                    "bin/pi-wrapper.cjs"
link "$HOME/.local/bin/pi-wrapper-policy.cjs"             "bin/pi-wrapper-policy.cjs"
link "$HOME/.local/bin/pi-subagent.cjs"                   "bin/pi-subagent.cjs"
link "$HOME/.local/bin/pi-subagent-policy.cjs"            "bin/pi-subagent-policy.cjs"
link "$HOME/.local/bin/pi-mcp.cjs"                        "bin/pi-mcp.cjs"
link "$HOME/.local/bin/pi-mcp-policy.cjs"                 "bin/pi-mcp-policy.cjs"
link "$HOME/.local/bin/pi-board-core.cjs"                 "bin/pi-board-core.cjs"
link "$HOME/.local/bin/pi-bus-client.cjs"                 "bin/pi-bus-client.cjs"
link "$HOME/.local/bin/pi-remote-ssh.cjs"                 "bin/pi-remote-ssh.cjs"
link "$HOME/.local/bin/pi-fleet-store.cjs"                "bin/pi-fleet-store.cjs"
link "$HOME/.local/bin/pi-watch.cjs"                      "bin/pi-watch.cjs"
link "$HOME/.local/bin/pi-router.cjs"                     "bin/pi-router.cjs"
link "$HOME/.local/bin/pi-router-policy.cjs"              "bin/pi-router-policy.cjs"
link "$HOME/.local/bin/pi-router-features.cjs"            "bin/pi-router-features.cjs"
link "$HOME/.local/bin/anthropic-prompt.ts"               "bin/anthropic-prompt.ts"
link "$HOME/.pi/agent/system-prompt.txt"                  "agent/system-prompt.txt"
link "$HOME/.pi/agent/win-ssh-env.sh"                     "agent/win-ssh-env.sh"
link "$HOME/.pi/agent/model-routing.json"                 "agent/model-routing.json"
link "$HOME/.pi/agent/router-core.wasm"                   "agent/router-core.wasm"
link "$HOME/.pi/agent/router-encoder.json"                "agent/router-encoder.json"
link "$HOME/.pi/agent/router-arms.json"                   "agent/router-arms.json"
link "$HOME/.pi/agent/router-config.json"                 "agent/router-config.json"
link "$HOME/.pi/agent/benchmarks/routing/tasks.mjs"       "benchmarks/routing/tasks.mjs"
link "$HOME/.pi/agent/benchmarks/routing/verify.mjs"      "benchmarks/routing/verify.mjs"
link "$HOME/.pi/agent/extensions/guardian.ts"            "agent/extensions/guardian.ts"
link "$HOME/.pi/agent/extensions/board.ts"               "agent/extensions/board.ts"
link "$HOME/.pi/agent/extensions/lib/board-store.ts"     "agent/extensions/lib/board-store.ts"
link "$HOME/.pi/agent/extensions/goal-mode.ts"            "agent/extensions/goal-mode.ts"
link "$HOME/.pi/agent/extensions/lib/goal-stalls.ts"      "agent/extensions/lib/goal-stalls.ts"
link "$HOME/.pi/agent/extensions/lib/goal-worker-usage.ts" "agent/extensions/lib/goal-worker-usage.ts"
link "$HOME/.pi/agent/extensions/subagents.ts"            "agent/extensions/subagents.ts"
link "$HOME/.pi/agent/extensions/lib/multi-agent-mode.ts"  "agent/extensions/lib/multi-agent-mode.ts"
link "$HOME/.pi/agent/extensions/lib/subagent-safety.ts"    "agent/extensions/lib/subagent-safety.ts"
link "$HOME/.pi/agent/extensions/lib/subagent-router.ts"    "agent/extensions/lib/subagent-router.ts"
link "$HOME/.pi/agent/extensions/background-procs.ts"     "agent/extensions/background-procs.ts"
for retired in \
  compaction-diet \
  large-context-autocompact \
  codex-cli-extras \
  context-tools \
  current-time \
  fleet-citizen \
  introspection \
  memories \
  personality \
  pets \
  plan-mode \
  rollout-budget \
  side-conversation \
  terminal-title; do
  unlink_retired "$HOME/.pi/agent/extensions/$retired.ts" "agent/extensions/$retired.ts"
  unlink_retired "$HOME/.pi/agent/extensions/$retired.README.md" "agent/extensions/$retired.README.md"
done
for retired_doc in \
  compaction \
  context-diet \
  goal-mode \
  session-archive \
  subagents \
  tool-pairing-guard; do
  unlink_retired "$HOME/.pi/agent/extensions/$retired_doc.README.md" "agent/extensions/$retired_doc.README.md"
done
for retired_lib in \
  portfolio \
  portfolio-input \
  portfolio-acceptance \
  portfolio-recovery \
  portfolio-continuation \
  portfolio-revision \
  portfolio-progress \
  portfolio-diff; do
  unlink_retired "$HOME/.pi/agent/extensions/lib/$retired_lib.ts" "agent/extensions/lib/$retired_lib.ts"
done
unlink_retired "$HOME/.pi/agent/skills/claude-code/SKILL.md" "agent/skills/claude-code/SKILL.md"
unlink_retired "$HOME/.pi/agent/skills/shape-contracts/review.py" "agent/skills/shape-contracts/review.py"
rmdir "$HOME/.pi/agent/skills/claude-code" 2>/dev/null || true
link "$HOME/.pi/agent/extensions/compaction.ts"           "agent/extensions/compaction.ts"
link "$HOME/.pi/agent/extensions/context-diet.ts"         "agent/extensions/context-diet.ts"
link "$HOME/.pi/agent/extensions/tool-pairing-guard.ts"   "agent/extensions/tool-pairing-guard.ts"
link "$HOME/.pi/agent/extensions/session-archive.ts"      "agent/extensions/session-archive.ts"
link "$HOME/.pi/agent/extensions/lib/clock-line.ts"       "agent/extensions/lib/clock-line.ts"
link "$HOME/.pi/agent/extensions/lib/session-archive.ts"  "agent/extensions/lib/session-archive.ts"
link "$HOME/.pi/agent/skills/subagents/SKILL.md"         "agent/skills/subagents/SKILL.md"
link "$HOME/.pi/agent/skills/shape-contracts/SKILL.md"   "agent/skills/shape-contracts/SKILL.md"
link "$HOME/.pi/agent/skills/shape-contracts/review.mjs" "agent/skills/shape-contracts/review.mjs"
link "$HOME/.pi/agent/roles/awaiter.json"                 "agent/roles/awaiter.json"
link "$HOME/.pi/agent/roles/explorer.json"                "agent/roles/explorer.json"
link "$HOME/.pi/agent/roles/worker.json"                  "agent/roles/worker.json"
link "$HOME/.pi/agent/execpolicy.example.json"            "agent/execpolicy.example.json"

if [ -d "$HOME/.gemini/config" ]; then
  printf '\n[antigravity plugin]\n'
  agy_dir="$HOME/.gemini/config/plugins/pi-orchestrator"
  link "$agy_dir/plugin.json"                              "antigravity/pi-orchestrator/plugin.json"
  link "$agy_dir/mcp_config.json"                          "antigravity/pi-orchestrator/mcp_config.json"
  link "$agy_dir/hooks.json"                               "antigravity/pi-orchestrator/hooks.json"
  link "$agy_dir/server.cjs"                               "antigravity/pi-orchestrator/server.cjs"
  link "$agy_dir/hooks/enforce-pi-subagent.cjs"            "antigravity/pi-orchestrator/hooks/enforce-pi-subagent.cjs"
  link "$agy_dir/hooks/swarm-lifecycle.cjs"                "antigravity/pi-orchestrator/hooks/swarm-lifecycle.cjs"
  link "$agy_dir/rules/AGENTS.md"                          "antigravity/pi-orchestrator/rules/AGENTS.md"
  link "$agy_dir/skills/pi-swarm/SKILL.md"                 "antigravity/pi-orchestrator/skills/pi-swarm/SKILL.md"
  link "$agy_dir/assets/logo.svg"                          "antigravity/pi-orchestrator/assets/logo.svg"
  link "$agy_dir/dist/app.html"                            "antigravity/pi-orchestrator/dist/app.html"
fi

printf '\n[copies — pi rewrites these]\n'
copy_synced "$HOME/.pi/agent/settings.json"               "agent/settings.json"

if [ -f "$REPO_ROOT/bus/build.zig" ] && command -v zig >/dev/null 2>&1; then
  printf '\n[pi-busd (zig)]\n'
  if (cd "$REPO_ROOT/bus" && zig build -Doptimize=ReleaseSmall); then
    built_bus="$REPO_ROOT/bus/zig-out/bin/pi-busd"
    live_bus="$HOME/.local/bin/pi-busd"
    if [ -x "$built_bus" ]; then
      if [ ! -x "$live_bus" ] || ! cmp -s "$built_bus" "$live_bus"; then
        [ -x "$live_bus" ] && "$live_bus" shutdown >/dev/null 2>&1 || true
        mkdir -p "$HOME/.local/bin"
        cp -f "$built_bus" "$live_bus"
        chmod +x "$live_bus"
        printf '  installed: %s (ReleaseSmall)\n' "$live_bus"
      else
        printf '  ok:        %s (up to date)\n' "$live_bus"
      fi
      nohup "$live_bus" serve >/dev/null 2>&1 </dev/null &
    fi
  else
    printf '  WARNING: zig build failed; pi-config will run with disk-WAL fallback.\n' >&2
  fi
fi

if [ -f "$HOME/.pi/agent/router-arms.local.json" ] && [ -f "$HOME/.pi/agent/router-encoder.json" ] && command -v node >/dev/null 2>&1; then
  stale_msg="$(node -e '
    const fs = require("fs");
    try {
      const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).encoderId;
      const b = JSON.parse(fs.readFileSync(process.argv[2], "utf8")).encoderId;
      if (a && b && a !== b) console.log(a + " -> " + b);
    } catch {}
  ' "$HOME/.pi/agent/router-arms.local.json" "$HOME/.pi/agent/router-encoder.json" 2>/dev/null || true)"
  if [ -n "$stale_msg" ]; then
    if [ -f "$HOME/.pi/fleet/calibration-probes.jsonl" ]; then
      printf '\n[router] encoder updated (%s); refitting router-arms.local.json from saved probes...\n' "$stale_msg"
      node "$HOME/.local/bin/pi-wrapper.cjs" subagent calibrate --refit || true
    else
      printf '\nWARNING: router-arms.local.json is stale (%s). Recalibrate live models (`pi subagent calibrate <provider/model>`) or they will be ignored.\n' "$stale_msg" >&2
    fi
  fi
fi

printf '\ndone.\n'
printf '\nNext: ensure $HOME/.local/bin is in your PATH ahead of the real pi binary.\n'
printf '  WSL/Linux: export PATH="$HOME/.local/bin:$PATH"   (in ~/.bashrc or ~/.zshrc)\n'
printf '  macOS:     export PATH="$HOME/.local/bin:$PATH"   (in ~/.zshrc — note macOS does not\n'
printf '             ship a ~/.local/bin entry on PATH by default)\n'
