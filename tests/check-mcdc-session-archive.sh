#!/usr/bin/env bash
# Verify session archive planning and restore.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

export SUPERCOV_SOURCE_ROOTS="agent/extensions/lib/session-archive.ts"
npx --yes supercov@4.30.2 -- node tests/test-mcdc-session-archive.mjs
npx --yes supercov@4.30.2 runs latest check \
  --min-lines 100 \
  --min-statements 100 \
  --min-functions 100 \
  --min-branches 100 \
  --min-mcdc 100 \
  --per-file
