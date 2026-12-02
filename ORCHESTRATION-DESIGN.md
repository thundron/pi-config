# Portfolio orchestration

Status: opt-in admission, collection, snapshot-bound acceptance, and session checkpoint recovery are wired. The runtime doesn't confine filesystem writes or reattach to worker processes.

## Intent

For a substantial project, the parent acts as the orchestrator and integration owner. It maintains the project design, assigns expert workers actual areas of responsibility, keeps independent lanes moving, and makes decisions at shared boundaries. A blocked worker blocks its dependents, not unrelated work. Shape contracts describe how two lanes meet; the portfolio describes who owns each lane and how the work advances.

A small task can stay in a normal session. An empty repo starts with a product outcome and one real vertical slice, not a speculative org chart. Decompose further when a component has a distinct responsibility or can be developed safely in parallel.

## 1. Start with a design the scheduler can read

Use one pinned design revision. Markdown explains intent, non-goals, constraints, architecture, integration strategy and acceptance. A structured companion in the same revision defines the fields the runtime enforces; do not repeat prose in it. The parent owns both. Pin the source revision and pass each worker the relevant brief plus the exact design revision. Allocation is by component responsibility, not by whatever file happens to be next.

| Record | Required fields |
| --- | --- |
| Component | Stable ID, optional parent component, responsibility, ownership boundary, expertise expected |
| Work item | Component, deliverable, write claims, hard prerequisites with required evidence, acceptance check |
| Shared seam | Integration owner, participating components, fixed behavior, provisional details, earliest joint check |
| Rolling forecast | Ordered next decisions and dependencies, risky assumptions, and an early result that would change course |

Keep the component hierarchy separate from the prerequisite graph: a child component does not have to wait for its parent component to finish. A hard prerequisite blocks only work that actually needs it. A consumer that can use a stand-in may start early; its real integration item still depends on both sides. Reject dependency cycles, missing references, unfenced shared ownership, and multiple active writers to a declared boundary. For hierarchical scope, owning an area is not permission to write a descendant's independently claimed paths.

The forecast should reach roughly ten decisions when the horizon supports it, including intermediate steps. Update it when evidence changes a decision, not to manufacture ten new assignments every turn. Software can require a valid plan and evidence on important transitions; it cannot verify that a model thought ten steps ahead or that its forecast was insightful.

## 2. Run bounded dispatch waves

Use the existing Codex-shaped subagent tools and isolated worktrees, with an explicit orchestration mode rather than changing defaults. The parent picks a ready batch; one scheduler operation validates and admits it against the current design, claims, prerequisites, and free capacity before any launch. No nested swarms. Bound active and queued work under one owner and a user-visible cap; never invent work to fill slots. Reserve capacity for integration or a probe when that is the bottleneck.

A **wave** is a scheduling checkpoint, not a fixed-time sprint and not a barrier. On a completion, new evidence, or explicit progress checkpoint, re-evaluate just the affected items. A blocked lane records the blocker, evidence, and condition for unblocking. Keep unrelated ready lanes moving instead of waiting for all workers. Do not equate elapsed time or quiet output with a hang. Use explicit cancellation when appropriate, and preserve the existing opt-in worker deadline policy.

Workers receive a specialty-specific brief, a bounded milestone, and a handoff format: observed progress, evidence, assumptions changed, blockers, and next useful step. Start with milestone handoffs collected by the parent plus observed process/tool status. Do not present activity as verified progress. The current child process is a one-shot, not a persistent team member with a mailbox; interactive progress messages are a separate feature, justified only if milestone handoffs are insufficient.

## 3. Enforce lifecycle transitions, not prose

| Transition | Runtime check |
| --- | --- |
| Start orchestration | Valid design revision, work graph, ownership, and capacity. No change to ordinary sessions. |
| Dispatch | Item ready, revision current, claims free, cap available, and no active lease for the same item. |
| Worker exits | Collect the result and revision; record local evidence, failure or blocker. A successful process exit does not mark a component integrated. |
| Integrate | Integrator owns the seam; verify the real parts together on the candidate revision. Recheck affected items when an invariant or shared revision changes. |
| Close portfolio | No required active or uncollected work and all required acceptance results present, or record an explicit pause/cancel and what remains. |

An unclosed portfolio remains visibly open even if the model prints “done.” Explicitly arm `/portfolio advance <1–32>` to let Pi start a parent turn for newly actionable work: admissible items, settled workers to collect, or collected work to integrate. This is a bounded, event-driven continuation, not a busy loop, automatic dispatch, or automatic acceptance. It yields to pending input and compaction, will not repeat a frontier already seen within the same authorization, and runs only with the portfolio tools enabled. `/portfolio pause` disarms it without stopping existing workers. An abort, revision, or reload disarms it too; arm it again explicitly.

Write claims initially govern **scheduler admission**, not filesystem permissions. Worktrees prevent most concurrent edits to the same checkout; they do not sandbox a worker with Bash. If strict write confinement is required, use an OS boundary or restrict the available tools and enforce writes at their actual execution boundary. The delivery gate checks the final Git diff from the pinned base, including both paths involved in a rename, against declared claims before collection. It does not confine writes outside the checkout or audit every transient change. Integrate the validated commit only after reviewing its contents. No automatic merges or pushes.

## 4. Implementation order and proof

1. **Planning and reducer.** Define the versioned schema and pure state transitions. Dry-run an empty-project example with two independent lanes and one shared seam. Prove a blocked prerequisite delays only its dependents, conflicting claims are rejected, and an older brief cannot close a newer item.
2. **Dispatch and collection.** Wire the mode to real subagent lifecycle events, and verify cap accounting, queue cancellation, shutdown/reload, and durable result collection. Address a known prerequisite here: `Semaphore.resize()` currently derives capacity from available permits and waiters, not active leases; with an idle cap of 16, resizing to 1 can leave 16 available. Prove shrink/grow behavior before scaling. Exercise cross-platform worktree paths and late child completions on Windows.
3. **Convergence.** Add structured closure and an independently defined success/failure check across the real seam. Verify that two locally green workers cannot close an incompatible integration. Use TigerStyle for boundedness and lifecycle invariants; apply strict MC/DC and reachable short-circuit vectors to consequential admission, cancellation, and closure decisions. Test event-order races separately.
4. **Real pilot.** Use two or three lanes, deliberately block one, and verify that an unrelated lane keeps moving. Record time to first integrated slice, days or turns lost to blocked work, rework outside seams, and false-ready or premature-completion incidents. Scale only after the control loop is trustworthy; worker count is not a success metric.

### Using portfolio mode

See the [toy storefront walkthrough](examples/portfolio/README.md) for a two-lane design with a real integration item.

1. Save a design JSON with `revision`, `capacity`, `components` (`id`, optional `parent`), and `items` (`id`, `component`, `writes`, `needs`). Claims are slash-separated repo-relative paths. `needs` names other work items, not components. Keep the behavioral brief, seam definitions, and forecast alongside it in Markdown.
2. In the project Git checkout, run `/portfolio start path/to/design.json`. The normal spawn and legacy manifest paths cannot bypass admission while this mode is open. Dispatch available items with `portfolio_dispatch`, providing `revision` and `item_ids`. Required `model_overrides: [{id, model}]` explicitly picks a worker model for each item without changing the pinned brief. Prefer the session provider and choose for the task; missing choices reject the wave before launch. Each item needs an `assignment` in the design with `deliverable`, `fixed`, `provisional`, and `acceptance`. Put the specialty and acceptance cases there. Older designs can still be inspected or restored, but require a revised pinned assignment before those items can launch. A wave admits atomically but each launch can fail independently. Each worker starts from the same Git commit for that wave, not dirty local changes.
3. Workers can publish their latest `portfolio_report` (`working`, `blocked`, or `ready-for-review`). `/portfolio status` and `subagent_list` show reports without releasing claims; a report is not process settlement. Collect workers with `subagent_wait`; for rolling scheduling use `wait_for: "any"` and only uncollected IDs. A settled in-scope delivery supplies `deliveredCommit`: integrate that immutable commit rather than trusting a mutable branch tip. A scope rejection or an unresolved blocker prevents verification. Integrate and verify the actual work, commit prerequisites to the project baseline, then record item evidence with `/portfolio verify <item> <evidence>`. A worker exit or a string of evidence is not a portfolio acceptance check.
4. Put the repo-relative Node test path in the design's `acceptance` field. Once all items are verified, run `/portfolio accept` to execute that script in a detached worktree from a clean committed snapshot. Only run acceptance scripts you trust: they are local code, not sandboxed. `/portfolio close` rejects missing or stale acceptance. `/portfolio abandon` closes without verification after active work settles.
5. The current session branch records checkpoints. Disk recovery requires a saved Pi conversation; Pi does not flush a session file containing only setup entries, and `--no-session` does not persist one. On reload or resume in the same project, pending, blocked, collected, and verified work remains; formerly active work is marked interrupted/blocked. Shutdown requests cancellation and records agent IDs for reconciliation. No saved PID is reused or worker relaunched. Inspect the old process, branch, and worktree before `/portfolio retry <item> reconciled`. Unrelated ready items don't wait for that recovery. To adopt a new design, settle and collect active work and run `/portfolio revise <design.json> [--changed id,id]`. Use a higher revision. The runtime invalidates changed items or components and their transitive dependents, preserves unaffected milestones, and clears portfolio acceptance. List behavioral changes explicitly when they are not visible in the JSON topology.

### Verification and limits

`agent/extensions/lib/portfolio.ts` models one pinned, typed design revision and immutable-by-convention state transitions. `tests/test-portfolio.mjs` dry-runs a producer, UI, and their shared integration item. Admission, blockers, retry, collection, verification and the closure check are exercised without starting a worker. The loader validates the executable graph; seam records and forecast remain in the design document.

The lifecycle tests drive the real extension through worktree creation, a failed launch, cancellation, collection, and manual closure using controlled child processes. The [live pilot](examples/portfolio/README.md#repeat-the-live-pilot) passed on native Windows with four real workers: a blocked catalog probe, an independent storefront delivery, a revised catalog assignment, and an integration worker. Revision 2 retained storefront evidence, rejected a stale dispatch, and passed independent available/missing-item checks. Closure now additionally requires a successful acceptance command for the same integrated commit and pinned design revision. This proves execution, not that the declared check is sufficient. The checkpoint restores scheduling state, not worker processes. Per-item verification still records operator evidence.

A future change to the design must record what evidence invalidated it and which active items must be realigned.
