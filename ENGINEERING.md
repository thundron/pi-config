# Engineering standard

This repository adapts [TigerBeetle's TigerStyle](https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/TIGER_STYLE.md) to a small cross-platform automation and pi-extension codebase. It also requires strict modified condition/decision coverage (MC/DC) for safety-relevant Boolean logic.

The purpose is not stylistic uniformity. The purpose is to make failures bounded, decisions reviewable, and tests capable of proving that every Boolean term matters.

## TigerStyle, adapted

### Safety

- **Bound work.** Bound loops, retries, queues, subprocess fan-out, waits, reads, and collections. Long-running child processes need observable progress and a defined termination path. Use wall-clock limits when the operation has a known budget or the caller explicitly requests one; elapsed time alone is not evidence that a worker is hung.
- **Do not use recursion.** Prefer an explicit work list with a visible size/depth limit. Recursive delegation is forbidden: a spawned sub-agent must not retain the tool that can spawn more sub-agents.
- **Fail closed at trust boundaries.** Invalid role files, policies, manifests, paths, environment values, and child output must not silently broaden permissions.
- **Handle every error.** Propagate it, convert it into an explicit status, or deliberately ignore it with a rationale comment. Empty catch blocks and floating promises are forbidden.
- **Separate assertions from input validation.** Assert programmer invariants. Validate and report malformed user, filesystem, process, and network input without relying on assertions.
- **Use assertions around state transitions.** In particular, assert impossible agent lifecycle transitions, concurrency-limit violations, and contradictory completion state.
- **Minimize privileges.** Agent roles must be enforced by available tools, not only by prompt text.
- **Keep platform behavior explicit.** Windows, macOS, Linux, and WSL branches must be visible and tested; do not assume POSIX process or path behavior.

### Control flow and data

- Prefer simple, linear control flow, guard clauses, and small pure helpers.
- Keep variables and lifetimes in the narrowest useful scope.
- Use descriptive names that include units where applicable (`timeoutMs`, `maxAgents`, `startedAt`).
- Avoid Boolean parameters when an enum or named options object states intent better.
- Decompose compound policy decisions into named predicates when that makes their meaning or tests clearer. Do not decompose merely to hide an uncovered decision.
- Avoid implicit resource growth. State maximum concurrency, output size, retries, retained runs, and worktree lifetime in code.
- Comments explain **why**, invariants, bounds, and platform constraints—not a restatement of syntax.

### Performance

Before adding polling, filesystem traversal, process fan-out, or repeated parsing, write a small resource sketch in the change description or rationale comment:

- maximum subprocess count;
- maximum retained bytes/items;
- expected and worst-case latency;
- number of filesystem passes;
- cleanup behavior after success, failure, cancellation, and process death.

This repository does not adopt TigerBeetle's startup-only allocation rule literally: Node.js extensions necessarily allocate dynamically. It adopts the underlying rule instead—allocation and concurrency must be explicit and bounded.

## Interacting parts: shape contracts

For independently editable parts with a moving interface, prefer
[shape contracts](agent/skills/shape-contracts/SKILL.md), whether working alone,
with other developers, or with agents. Fix intent, invariants, failure behavior,
and ownership early; defer only details that can change at one seam. Verify
feasibility early where a wrong assumption would be expensive. Keep a rolling
lookahead through intermediate dependencies and use early checks to redirect
current work, not to create extra gates. Converge on one
contract and test the real parts together; apply the coverage policy below to
consequential decisions. This is guidance, not a required artifact or runtime gate.

For larger projects with multiple owned areas, see the proposed
[portfolio orchestration design](ORCHESTRATION-DESIGN.md). The design builds on
shape contracts with opt-in admission, snapshot-bound acceptance, and checkpoint
recovery. See the design for session and evidence limits.

## Strict MC/DC standard

Branch coverage is necessary but insufficient. For each changed safety-relevant decision:

1. Identify every atomic Boolean condition.
2. Exercise every short-circuit-reachable evaluation vector. A skipped term is recorded as `-`, not guessed as true or false.
3. Provide an independence witness for every condition: changing that condition must be shown to change the decision outcome while the other evaluated conditions are held fixed, or masked only as allowed by masking MC/DC.
4. Assert externally meaningful behavior for each vector; reaching the expression alone is not a useful test.
5. If a condition cannot independently affect the result, remove it or rewrite the decision so its purpose is explicit.

For example, `A && B && C` requires the reachable vectors `F--`, `TF-`, `TTF`, and `TTT`. This both respects language short-circuiting and proves that `A`, `B`, and `C` each earn their place.

Decisions include `if`, loop conditions, ternaries, guards, optional/default paths, logical assignment, and value-producing `&&`, `||`, `??`, and negation where the operand is itself a decision. Repeated or coupled conditions require a documented masking-MC/DC rationale and the strongest feasible witnesses.

### Measurement

The approved JavaScript/TypeScript instrumenter is **Supercov 4.30.2**, pinned by exact version in repository commands. It was selected because it:

- reports condition-level independence witnesses and short-circuit vectors;
- derives obligations from source before running tests;
- distinguishes uncovered behavior from measurement limitations;
- instruments an isolated workspace rather than rewriting the checkout;
- is local, MIT licensed, and compares MC/DC behavior against LLVM in its release verification.

A passing gate requires complete measurement and 100% lines, statements, functions, branches, and MC/DC for the declared adoption slice. Review the `decision` output when adding or changing a compound expression; a percentage alone does not demonstrate useful assertions.

Supercov does not currently measure PowerShell or shell decisions. Changes to `install.ps1`, `install.sh`, `bin/pi`, and test shell orchestration therefore require a checked-in truth table in the test or change description and explicit tests for every reachable vector. Python should use the same Supercov standard when a Python slice is adopted.

## Adoption policy

This is a ratchet, not a claim that the legacy repository already has 100% MC/DC.

- **Now:** `agent/extensions/lib/multi-agent-mode.ts`, `agent/extensions/lib/subagent-safety.ts`, `agent/extensions/lib/session-archive.ts`, `bin/pi-wrapper-policy.cjs`, `bin/pi-subagent-policy.cjs`, and `bin/pi-router-policy.cjs` are enforced slices. Run `bash tests/check-mcdc-pilot.sh`, `bash tests/check-mcdc-subagent-safety.sh`, `bash tests/check-mcdc-session-archive.sh`, `bash tests/check-mcdc-pi-wrapper-policy.sh`, `bash tests/check-mcdc-pi-subagent-policy.sh`, and `bash tests/check-mcdc-pi-router-policy.sh`, or their `.ps1` equivalents on native Windows.
- **New safety logic:** new policy, permission, lifecycle, path-selection, installer, wrapper, and subprocess-control helpers must enter an enforced 100% slice with the change.
- **Modified legacy logic:** do not reduce coverage. Prefer extracting the changed decision into a small pure helper, then bring that helper to 100% rather than excluding it.
- **Completed safety slices:** recursive-spawn prevention, executable role capabilities, opt-in worker deadline validation, bounded sub-agent event logs, session archive planning, wrapper stdin/managed-CLI policy, `pi subagent` CLI parsing/routing policy, and Bayesian IRT router safety/abstention/cascade/drift policy.
- **Expansion order:** guardian execution policy; wrapper executable discovery; installer link/copy decisions; remaining extension lifecycle code.
- **No metric gaming:** do not add ignore directives, weaken assertions, change production behavior only to simplify instrumentation, or split expressions solely to make the denominator disappear.

## Review checklist

- Are all loops, waits, retries, queues, subprocesses, and reads bounded?
- Can a child gain more authority or recursively delegate?
- Are errors and cleanup paths explicit on every platform?
- Are programmer invariants asserted and external inputs validated?
- Does each changed Boolean term have reachable-vector tests and an independence witness?
- Did the complete ordinary suite pass in addition to the focused MC/DC gate?
- Does the test verify behavior rather than merely execution?
