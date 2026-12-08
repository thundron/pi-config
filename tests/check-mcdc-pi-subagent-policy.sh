#!/usr/bin/env bash
# Verify pi-subagent CLI policy decisions to 100% MC/DC.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

export SUPERCOV_SOURCE_ROOTS="bin/pi-subagent-policy.cjs"
npx --yes supercov@4.30.2 -- node tests/test-mcdc-pi-subagent-policy.mjs
npx --yes supercov@4.30.2 runs latest check \
  --min-lines 100 \
  --min-statements 100 \
  --min-functions 100 \
  --min-branches 100 \
  --min-mcdc 100 \
  --per-file
