---
name: shape-contracts
description: Plan and integrate interacting parts when interface details are still moving. Use for UI/API work, migrations, staged refactors, or dependent work across sessions or worktrees, even when working alone. Read this file once per session.
---

# Shape contracts

Probabilistic contract development lets parts progress against a shared behavioral shape before all interface details are known. The assumptions are provisional; correctness is not. Use this when independently editable parts depend on each other. Skip it for small edits, unrelated work, or an interface that is already stable and specified.

## Start with one shared brief

A few lines in the plan are enough for one session. For work across sessions or worktrees, prefer a shared Markdown file with a revision; give each contributor the same text or revision and their own write scope.

```text
Intent: <observable outcome and non-goals>
Fixed: <invariants, failure behavior, limits, and platform constraints>
Provisional: <details that may vary, assumptions made, and where they live>
Owner: <owners of each side and who decides the final shared contract>
Proof: <early risk check and real integration success/failure examples>
```

Agree on semantics before coding: what a timeout means, what can change state, what must be rejected, and who owns shared resources. Defer naming, encoding, or layout only if changing it would remain local. If an assumption leaks beyond a narrow boundary or a platform probe contradicts the brief, align now. Update the shared brief explicitly and tell affected contributors; don't silently change the target.

## Keep a rolling lookahead

For substantial work with moving interfaces, start from the project outcome and the latest verified state, not just the current patch. On each substantive turn, look ahead roughly ten decisions when the horizon supports it. Include the intermediate dependencies from today's work to the real end-to-end outcome; don't jump from a local check to declaring the project ready. Mark distant steps as conditional rather than inventing certainty or padding the list.

For risky downstream assumptions, ask: **What would make today's interface the wrong shape, and what's the cheapest credible check we can run now?** Use a platform probe, reference fixture, or thin real producer–consumer path as appropriate. Name what result would redirect the design, not just what would confirm it. If the check contradicts a fixed invariant, update the shared brief before more work depends on it.

While workers run, the parent can review the roadmap and evidence, narrow an upcoming decision, or prepare a bounded check outside their write scopes. Treat pending results as unknown. Recheck the forecast when evidence arrives, and collect required worker results before claiming completion. Use the forecast to choose current work, not to create new gates, assign all ten steps, or expand authorization. Surface what changed the current decision or what needs alignment; show the full forecast when requested. Reuse an existing plan if the forecast must survive a handoff; no separate status document is required.

## Build and hand off

- Keep each side's assumptions in one place per boundary. Prefer an existing adapter or seam over a new abstraction when one already fits.
- Test against a stand-in if the other side isn't ready. Share one success example and a consequential failure example so both sides are working toward the same behavior.
- Report the brief revision, assumptions, contradictions, local test evidence, and what still needs the real counterpart. **Local pass is not integrated pass.**

## Try the assumption reviewer when it can help

Before merging independently developed sides, or when a shared requirement changed during work, try the bundled read-only `review.py` if you have a shared brief and separate handoffs. Don't wait for the user to request it. Reuse existing declarations where possible; skip it when preparing them would cost more than comparing the assumptions directly.

Run `python <skill-directory>/review.py contract.json producer.json consumer.json` (use `python3` if needed). The contract JSON has `revision` (positive integer) and `fixed` and `provisional` objects mapping stable keys to short strings. Each handoff has `revision` and an `assumptions` object using the same keys. Record what each side actually assumes, not what it ought to assume. The tool compares text literally; it cannot tell whether two phrasings mean the same thing or verify implementation behavior.

At handoff, surface useful feedback in your visible report or the existing shared plan: what the reviewer caught before manual review, what it missed or flagged unnecessarily, what it cost, and what the real seam test showed. A useful skip or a trial with no benefit is evidence too. Keep it brief; don't create a separate log just for this.

## Converge on one contract

1. Compare both sides to the shared brief **and** to the real code. Resolve semantic disagreements against the intent and evidence, not by accepting whichever patch landed first. Leave harmless representation choices to the owner.
2. Exercise a thin real path as soon as both sides can connect. Run the real producer and consumer together against success and failure cases; check forbidden side effects explicitly. Remove provisional glue that has no production purpose.
3. For consequential Boolean logic, apply the project's coverage policy to the final decisions. In `pi-config`, strict MC/DC means independent condition witnesses and all feasible short-circuit vectors for the declared safety slice. A decision-coverage result cannot verify that two sides agree on data or behavior.
4. Report what actually ran and what remains unverified. If you delegated work needed for convergence, collect it before calling the change done.

Example: a checkout UI and API can start with different private address field names if one adapter owns the mapping. Whether retrying a submission may charge twice is fixed behavior. At convergence, test the real checkout against a lost reply and verify the retry returns the original receipt without making a second charge. An adapter that merely makes the response shape fit is not proof.
