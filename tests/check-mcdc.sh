#!/usr/bin/env bash
# Verify declared safety slices to 100% lines/statements/functions/branches/MC/DC via Supercov 4.30.2.
# Usage: bash tests/check-mcdc.sh [all|multi-agent-mode|subagent-safety|session-archive|pi-wrapper-policy|pi-subagent-policy|pi-router-policy]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

run_slice() {
  local name="$1"
  local src="$2"
  local test_file="$3"
  printf '\n══ MC/DC: %s (%s) ══\n' "$name" "$src"
  SUPERCOV_SOURCE_ROOTS="$src" npx --yes supercov@4.30.2 -- node "$test_file"
  npx --yes supercov@4.30.2 runs latest check \
    --min-lines 100 \
    --min-statements 100 \
    --min-functions 100 \
    --min-branches 100 \
    --min-mcdc 100 \
    --per-file
}

dispatch_slice() {
  case "$1" in
    multi-agent-mode|pilot)
      run_slice "multi-agent-mode" "agent/extensions/lib/multi-agent-mode.ts" "tests/test-mcdc-multi-agent-mode.mjs"
      ;;
    subagent-safety)
      run_slice "subagent-safety" "agent/extensions/lib/subagent-safety.ts" "tests/test-mcdc-subagent-safety.mjs"
      ;;
    session-archive)
      run_slice "session-archive" "agent/extensions/lib/session-archive.ts" "tests/test-mcdc-session-archive.mjs"
      ;;
    board-store)
      run_slice "board-store" "agent/extensions/lib/board-store.ts" "tests/test-mcdc-board-store.mjs"
      ;;
    pi-wrapper-policy)
      run_slice "pi-wrapper-policy" "bin/pi-wrapper-policy.cjs" "tests/test-mcdc-pi-wrapper-policy.mjs"
      ;;
    pi-subagent-policy)
      run_slice "pi-subagent-policy" "bin/pi-subagent-policy.cjs" "tests/test-mcdc-pi-subagent-policy.mjs"
      ;;
    pi-mcp-policy)
      run_slice "pi-mcp-policy" "bin/pi-mcp-policy.cjs" "tests/test-mcdc-pi-mcp-policy.mjs"
      ;;
    pi-router-policy)
      run_slice "pi-router-policy" "bin/pi-router-policy.cjs" "tests/test-mcdc-pi-router-policy.mjs"
      ;;
    all)
      dispatch_slice multi-agent-mode
      dispatch_slice subagent-safety
      dispatch_slice session-archive
      dispatch_slice board-store
      dispatch_slice pi-wrapper-policy
      dispatch_slice pi-subagent-policy
      dispatch_slice pi-mcp-policy
      dispatch_slice pi-router-policy
      ;;
    *)
      echo "Unknown MC/DC slice: $1" >&2
      echo "Valid slices: all, multi-agent-mode, subagent-safety, session-archive, board-store, pi-wrapper-policy, pi-subagent-policy, pi-mcp-policy, pi-router-policy" >&2
      exit 2
      ;;
  esac
}

if [ $# -eq 0 ]; then
  dispatch_slice all
else
  for slice in "$@"; do
    dispatch_slice "$slice"
  done
fi
