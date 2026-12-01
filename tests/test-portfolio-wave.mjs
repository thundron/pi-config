#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "node:test";
import { revisePortfolio } from "../agent/extensions/lib/portfolio-revision.ts";
import { createPortfolio, dispatch, recordMilestone } from "../agent/extensions/lib/portfolio.ts";

const design = {
	revision: 1,
	capacity: 2,
	components: [{ id: "product" }],
	items: [
		{ id: "a", component: "product", writes: ["src/a"], needs: [] },
		{ id: "b", component: "product", writes: ["src/b"], needs: [] },
		{ id: "c", component: "product", writes: ["tests/integration.mjs"], needs: ["a", "b"] },
		{ id: "d", component: "product", writes: ["SRC/A/helper.ts"], needs: [] },
	],
};
const nextDesign = { ...design, revision: 2 };
const collected = { state: "collected", evidence: "changes collected" };
const verifiedB = { state: "verified", evidence: "B acceptance passed" };

test("blocked report does not settle A or release its claim while B verifies", () => {
	const wave = dispatch(createPortfolio(design), 1, ["a", "b"]);
	// A worker report is a mock observation, not an input to the reducer.
	const report = { item: "a", revision: 1, state: "blocked", evidence: "A needs a design change" };
	assert.deepEqual(wave.milestones.get(report.item), { state: "active" });
	assert.throws(() => dispatch(wave, 1, ["d"]), /Capacity exhausted/);

	const bCollected = recordMilestone(wave, 1, "b", collected);
	const bVerified = recordMilestone(bCollected, 1, "b", verifiedB);
	assert.deepEqual(bVerified.milestones, new Map([
		["a", { state: "active" }],
		["b", verifiedB],
	]));
	// With capacity free, these failures are specifically about A's dependency and claim.
	assert.throws(() => dispatch(bVerified, 1, ["c"]), /Unverified prerequisite: a/);
	assert.throws(() => dispatch(bVerified, 1, ["d"]), /Conflicting write claim: src\/a\/helper\.ts/);
	assert.throws(() => revisePortfolio(bVerified, nextDesign, ["a"]), /active lease: a/);

	const blocked = { state: report.state, evidence: report.evidence };
	const settled = recordMilestone(bVerified, report.revision, report.item, blocked);
	assert.deepEqual(settled.milestones.get("a"), blocked);
	assert.throws(() => dispatch(settled, 1, ["d", "c"]), /Unverified prerequisite: a/);
	assert.equal(settled.milestones.has("d"), false, "a rejected wave must not lease D");
	assert.deepEqual(dispatch(settled, 1, ["d"]).milestones.get("d"), { state: "active" });

	const revised = revisePortfolio(settled, nextDesign, ["a"]);
	assert.deepEqual(revised.milestones, new Map([["b", verifiedB]]));
	assert.throws(() => dispatch(revised, 2, ["c"]), /Unverified prerequisite: a/);

	// A is active again: the late result would be a valid transition at revision 2.
	const rerun = dispatch(revised, 2, ["a"]);
	assert.throws(() => recordMilestone(rerun, 1, "a", blocked), /Stale design revision/);
	assert.deepEqual(rerun.milestones.get("a"), { state: "active" });
	const aCollected = recordMilestone(rerun, 2, "a", collected);
	assert.throws(() => dispatch(aCollected, 2, ["c"]), /Unverified prerequisite: a/);
	const aVerified = recordMilestone(aCollected, 2, "a", { state: "verified", evidence: "revised A passed" });
	assert.deepEqual(dispatch(aVerified, 2, ["c"]).milestones.get("c"), { state: "active" });
	assert.deepEqual(settled.milestones.get("a"), blocked);
});

test("revising A clears previously verified C without discarding B's evidence", () => {
	// C cannot have evidence in the blocked wave; exercise actual invalidation
	// with a history in which both prerequisites and C were verified.
	let prior = createPortfolio(design);
	for (const [id, evidence] of [
		["b", verifiedB],
		["a", { state: "verified", evidence: "original A passed" }],
		["c", { state: "verified", evidence: "original integration passed" }],
	]) {
		prior = dispatch(prior, 1, [id]);
		prior = recordMilestone(prior, 1, id, collected);
		prior = recordMilestone(prior, 1, id, evidence);
	}
	const revised = revisePortfolio(prior, nextDesign, ["a"]);
	assert.deepEqual(revised.milestones, new Map([["b", verifiedB]]));
	assert.equal(prior.milestones.get("c").state, "verified");
	assert.throws(() => dispatch(revised, 2, ["c"]), /Unverified prerequisite: a/);
});
