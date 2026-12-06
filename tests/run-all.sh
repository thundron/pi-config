#!/usr/bin/env bash
# Run every test (execpolicy unit → guardian tool_call → RPC harness).
# Usage: run-all.sh | run-all.sh --quick | run-all.sh harness [names...]
#
# Every step runs even when an earlier one fails; failures are summarized at
# the end and the script exits non-zero. (A single red step used to hide the
# other fifteen.)
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

mode="${1:-all}"

# Node is the only supported test runtime. Tests that import .ts extensions
# self-respawn under `--experimental-strip-types` with tests/lib/stub-hook.mjs.
if command -v node >/dev/null 2>&1; then
  JS_RUNTIME="node"
else
  echo "tests/run-all.sh: need node on PATH" >&2
  exit 127
fi

# Native Windows often has a broken Microsoft Store `python3.exe` alias while
# the real interpreter is available as `python.exe`.
if command -v python3 >/dev/null 2>&1 && python3 -c "import sys" >/dev/null 2>&1; then
  PYTHON_RUNTIME="python3"
elif command -v python >/dev/null 2>&1 && python -c "import sys" >/dev/null 2>&1; then
  PYTHON_RUNTIME="python"
else
  echo "tests/run-all.sh: need Python 3 on PATH" >&2
  exit 127
fi

failed_steps=()

run_step() {
  local label="$1"
  shift
  printf '\n══ %s ══\n' "$label"
  if ! "$@"; then
    failed_steps+=("$label")
    printf '✗ %s FAILED\n' "$label"
  fi
}

case "$mode" in
  --help|-h)
    sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  --quick)
    run_step "goal stalls"             "$JS_RUNTIME" --experimental-strip-types tests/test-goal-stalls.mjs
    run_step "goal objective"          "$JS_RUNTIME" --experimental-strip-types tests/test-goal-mode-objective.mjs
    run_step "goal worker accounting"  "$JS_RUNTIME" --experimental-strip-types tests/test-goal-worker-usage.mjs
    run_step "portfolio assignments"  "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-assignment.mjs
    run_step "portfolio progress"     "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-progress.mjs
    run_step "portfolio diff"         "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-diff.mjs
    run_step "portfolio wave"         "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-wave.mjs
    run_step "subagent long paths"     "$JS_RUNTIME" tests/test-subagents-long-path.mjs
    run_step "portfolio continuation" "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-continuation.mjs
    run_step "portfolio revision"     "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-revision.mjs
    run_step "portfolio planning"     "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio.mjs
    run_step "portfolio input"        "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-input.mjs
    run_step "portfolio acceptance"   "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-acceptance.mjs
    run_step "portfolio recovery"     "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-recovery.mjs
    run_step "typecheck"              $JS_RUNTIME tests/test-typecheck.mjs
    run_step "provider prompt"        $JS_RUNTIME --experimental-strip-types tests/test-anthropic-prompt.mjs
    run_step "pi wrapper"             $JS_RUNTIME tests/test-pi-wrapper.mjs
    run_step "autocomplete contract"  $JS_RUNTIME tests/test-autocomplete.mjs
    run_step "execpolicy drift"       $JS_RUNTIME tests/test-execpolicy-drift.mjs
    run_step "execpolicy unit"        $JS_RUNTIME tests/test-execpolicy.mjs
    run_step "guardian tool_call"     $JS_RUNTIME tests/test-guardian-toolcall.mjs
    run_step "guardian role tools"    $JS_RUNTIME tests/test-guardian-role-tools.mjs
    run_step "goal runtime race"      $JS_RUNTIME tests/test-goal-mode-runtime-race.mjs
    run_step "goal-mode tools"        $JS_RUNTIME tests/test-goal-mode-tools.mjs
    run_step "goal compaction race"   $JS_RUNTIME tests/test-goal-mode-compaction-race.mjs
    run_step "plan-mode prompt"       $JS_RUNTIME tests/test-plan-mode-prompt.mjs
    run_step "collaboration mode"     $JS_RUNTIME tests/test-collaboration-mode.mjs
    run_step "terminal-title"         $JS_RUNTIME tests/test-terminal-title.mjs
    run_step "context-tools"          $JS_RUNTIME tests/test-context-tools.mjs
    run_step "current-time"           $JS_RUNTIME tests/test-current-time.mjs
    run_step "clock line"             "$JS_RUNTIME" --experimental-strip-types tests/test-clock-line.mjs
    run_step "introspection"          $JS_RUNTIME tests/test-introspection.mjs
    run_step "rollout-budget"         $JS_RUNTIME tests/test-rollout-budget.mjs
    run_step "rollout trace"          $JS_RUNTIME tests/test-rollout-trace.mjs
    run_step "subagents mode"         $JS_RUNTIME tests/test-subagents-mode.mjs
    run_step "subagent event logs"    $JS_RUNTIME tests/test-subagents-event-log.mjs
    run_step "multi-agent mode MC/DC" $JS_RUNTIME tests/test-mcdc-multi-agent-mode.mjs
    run_step "subagent safety MC/DC"  $JS_RUNTIME tests/test-mcdc-subagent-safety.mjs
    run_step "session archive MC/DC"  $JS_RUNTIME tests/test-mcdc-session-archive.mjs
    run_step "session archive"        $JS_RUNTIME tests/test-session-archive.mjs
    run_step "agent roles"            $JS_RUNTIME tests/test-agent-roles.mjs
    run_step "memories tools"         $JS_RUNTIME tests/test-memories-tools.mjs
    run_step "context-diet unit"      $JS_RUNTIME tests/test-context-diet.mjs
    run_step "compaction unit"        $JS_RUNTIME tests/test-compaction.mjs
    run_step "installer migration"    $JS_RUNTIME tests/test-install-migration.mjs
    run_step "harness safety"         "$PYTHON_RUNTIME" tests/test-harness-safety.py
    run_step "context-diet e2e"       $JS_RUNTIME tests/test-context-diet-e2e.mjs
    run_step "tool-pairing-guard"     $JS_RUNTIME tests/test-tool-pairing-guard.mjs
    ;;
  harness)
    shift || true
    run_step "harness ($*)"           $PYTHON_RUNTIME tests/harness.py "$@"
    ;;
  all|"")
    run_step "goal stalls"             "$JS_RUNTIME" --experimental-strip-types tests/test-goal-stalls.mjs
    run_step "goal objective"          "$JS_RUNTIME" --experimental-strip-types tests/test-goal-mode-objective.mjs
    run_step "goal worker accounting"  "$JS_RUNTIME" --experimental-strip-types tests/test-goal-worker-usage.mjs
    run_step "portfolio assignments"  "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-assignment.mjs
    run_step "portfolio progress"     "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-progress.mjs
    run_step "portfolio diff"         "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-diff.mjs
    run_step "portfolio wave"         "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-wave.mjs
    run_step "subagent long paths"     "$JS_RUNTIME" tests/test-subagents-long-path.mjs
    run_step "portfolio continuation" "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-continuation.mjs
    run_step "portfolio revision"     "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-revision.mjs
    run_step "portfolio planning"     "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio.mjs
    run_step "portfolio input"        "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-input.mjs
    run_step "portfolio acceptance"   "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-acceptance.mjs
    run_step "portfolio recovery"     "$JS_RUNTIME" --experimental-strip-types tests/test-portfolio-recovery.mjs
    run_step "typecheck"              $JS_RUNTIME tests/test-typecheck.mjs
    run_step "provider prompt"        $JS_RUNTIME --experimental-strip-types tests/test-anthropic-prompt.mjs
    run_step "pi wrapper"             $JS_RUNTIME tests/test-pi-wrapper.mjs
    run_step "autocomplete contract"  $JS_RUNTIME tests/test-autocomplete.mjs
    run_step "execpolicy drift"       $JS_RUNTIME tests/test-execpolicy-drift.mjs
    run_step "execpolicy unit"        $JS_RUNTIME tests/test-execpolicy.mjs
    run_step "guardian tool_call"     $JS_RUNTIME tests/test-guardian-toolcall.mjs
    run_step "guardian role tools"    $JS_RUNTIME tests/test-guardian-role-tools.mjs
    run_step "goal runtime race"      $JS_RUNTIME tests/test-goal-mode-runtime-race.mjs
    run_step "goal-mode tools"        $JS_RUNTIME tests/test-goal-mode-tools.mjs
    run_step "goal compaction race"   $JS_RUNTIME tests/test-goal-mode-compaction-race.mjs
    run_step "plan-mode prompt"       $JS_RUNTIME tests/test-plan-mode-prompt.mjs
    run_step "collaboration mode"     $JS_RUNTIME tests/test-collaboration-mode.mjs
    run_step "terminal-title"         $JS_RUNTIME tests/test-terminal-title.mjs
    run_step "context-tools"          $JS_RUNTIME tests/test-context-tools.mjs
    run_step "current-time"           $JS_RUNTIME tests/test-current-time.mjs
    run_step "clock line"             "$JS_RUNTIME" --experimental-strip-types tests/test-clock-line.mjs
    run_step "introspection"          $JS_RUNTIME tests/test-introspection.mjs
    run_step "rollout-budget"         $JS_RUNTIME tests/test-rollout-budget.mjs
    run_step "rollout trace"          $JS_RUNTIME tests/test-rollout-trace.mjs
    run_step "subagents mode"         $JS_RUNTIME tests/test-subagents-mode.mjs
    run_step "subagent event logs"    $JS_RUNTIME tests/test-subagents-event-log.mjs
    run_step "multi-agent mode MC/DC" $JS_RUNTIME tests/test-mcdc-multi-agent-mode.mjs
    run_step "subagent safety MC/DC"  $JS_RUNTIME tests/test-mcdc-subagent-safety.mjs
    run_step "session archive MC/DC"  $JS_RUNTIME tests/test-mcdc-session-archive.mjs
    run_step "session archive"        $JS_RUNTIME tests/test-session-archive.mjs
    run_step "agent roles"            $JS_RUNTIME tests/test-agent-roles.mjs
    run_step "memories tools"         $JS_RUNTIME tests/test-memories-tools.mjs
    run_step "context-diet unit"      $JS_RUNTIME tests/test-context-diet.mjs
    run_step "compaction unit"        $JS_RUNTIME tests/test-compaction.mjs
    run_step "installer migration"    $JS_RUNTIME tests/test-install-migration.mjs
    run_step "harness safety"         "$PYTHON_RUNTIME" tests/test-harness-safety.py
    run_step "context-diet e2e"       $JS_RUNTIME tests/test-context-diet-e2e.mjs
    run_step "tool-pairing-guard"     $JS_RUNTIME tests/test-tool-pairing-guard.mjs
    run_step "harness (all)"          $PYTHON_RUNTIME tests/harness.py
    ;;
  *)
    echo "unknown mode: $mode (try --help)" >&2
    exit 2
    ;;
esac

if [ ${#failed_steps[@]} -gt 0 ]; then
  printf '\n%d step(s) failed:\n' "${#failed_steps[@]}"
  for step in "${failed_steps[@]}"; do printf '  ✗ %s\n' "$step"; done
  exit 1
fi

printf '\nAll tests passed.\n'
