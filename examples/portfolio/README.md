# Portfolio walkthrough

Use `design.json` as a starting point for a toy store in a disposable Git
checkout with an initial commit. Start with `/portfolio start <path>` in Pi.
The parent owns `catalog-seam`. The catalog and storefront lanes are independent
while their implementations are in progress and can be dispatched together.

Shared brief, revision 1: show the price of an available item in the storefront.
A missing item must be shown as unavailable, never as a zero-priced item. Use
integer cents. Field names and the internal result representation may vary
behind the seam. The catalog worker owns `src/catalog`; the storefront worker
owns `src/storefront` and may use a stand-in. The joint check must use the real
catalog and storefront for one available item and one missing item.

Ask the parent session to dispatch the first two items against that brief.
Collect whichever worker settles first (`subagent_wait`, `wait_for: "any"`
with only uncollected IDs). If one lane reports a blocker, collect it without
canceling the other. The integration item must remain unavailable until both
prerequisites have been verified. In an unblocked run, inspect and integrate
both diffs, cherry-pick the validated `deliveredCommit` values, record their
acceptance with `/portfolio verify`, and commit before
launching the seam item so its worktree contains the integration candidate.
Verify the seam against the real modules and commit the test. Then run
`/portfolio accept` followed by `/portfolio close`. The configured acceptance
script runs against a detached checkout of the committed result. A blocked run
can be reconciled and retried or abandoned after outstanding workers settle;
abandoning is not a passing result.

## Repeat the live pilot

From the `pi-config` checkout, with Pi and this repo's guardian installed:

```text
node --experimental-strip-types --import ./tests/lib/stub-hook-register.mjs examples/portfolio/pilot.mjs openai-codex/gpt-6.2-sol
```

This runs four real (potentially billable) Pi children in disposable Git
worktrees. The driver invokes the extension handlers directly and uses the
normal child launcher. The catalog probe reports a blocker while the storefront
lane can deliver. The driver adopts revision 2, retains storefront verification,
rejects stale dispatch, and checks both real implementations before and after
integrating the seam test. It is not part of the ordinary test
suite and does not change settings or push anything. On Windows, if your Node
cannot resolve `--import` paths, use the hook's absolute `file:///` URL.
