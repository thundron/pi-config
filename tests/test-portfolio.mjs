#!/usr/bin/env node
import assert from "node:assert/strict";
import { assertClosable, createPortfolio, dispatch, recordMilestone, retryBlocked } from "../agent/extensions/lib/portfolio.ts";

const input = {
	revision: 1,
	capacity: 2,
	components: [{ id: "product" }, { id: "storage", parent: "product" }, { id: "ui", parent: "product" }],
	items: [
		{ id: "store", component: "storage", writes: ["src/storage"], needs: [] },
		{ id: "view", component: "ui", writes: ["src/ui"], needs: [] },
		{ id: "seam", component: "product", writes: ["tests/integration.mjs"], needs: ["store", "view"] },
	],
};
const base = createPortfolio(input);
const dispatchOne = (state, id) => dispatch(state, 1, [id]);
const mark = (state, id, next, evidence = "fixture verification") => recordMilestone(state, 1, id, { state: next, evidence });

// A blocker stops only its dependents. An unrelated component can proceed.
const working = dispatchOne(base, "store");
const blocked = mark(working, "store", "blocked", "platform probe failed");
assert.throws(() => dispatchOne(blocked, "seam"), /Unverified prerequisite: store/);
assert.equal(dispatchOne(blocked, "view").milestones.get("view").state, "active");
assert.throws(() => assertClosable(blocked, 1), /Unverified item/);
assert.equal(base.milestones.size, 0);
assert.throws(() => retryBlocked(working, 1, "store"), /not blocked/);
assert.throws(() => retryBlocked(base, 1, "store"), /not blocked/);
assert.throws(() => retryBlocked(blocked, 0, "store"), /Stale/);
assert.equal(dispatchOne(retryBlocked(blocked, 1, "store"), "store").milestones.get("store").state, "active");
assert.throws(() => dispatchOne(base, "seam"), /Unverified prerequisite: store/);
assert.throws(() => mark(base, "store", "collected"), /Invalid milestone/);
assert.throws(() => assertClosable(base, 1), /Unverified item/);
const empty = createPortfolio({ revision: 1, capacity: 1, components: [], items: [] });
assert.doesNotThrow(() => assertClosable(empty, 1));
const readOnly = structuredClone(input);
readOnly.items[0].writes = [];
assert.equal(dispatchOne(createPortfolio(readOnly), "store").milestones.get("store").state, "active");

// Collection is not acceptance, and the finish event must use the current revision.
const wave = dispatch(base, 1, ["store", "view"]);
const collected = mark(wave, "store", "collected");
assert.throws(() => dispatchOne(collected, "seam"), /Unverified prerequisite: store/);
assert.throws(() => recordMilestone(collected, 0, "store", { state: "verified", evidence: "old" }), /Stale/);
assert.throws(() => mark(wave, "store", "verified"), /Invalid milestone/);
assert.throws(() => mark(wave, "view", "collected", "  "), /Evidence/);
let ready = mark(collected, "store", "verified");
assert.throws(() => dispatchOne(ready, "seam"), /Unverified prerequisite: view/);
ready = mark(mark(ready, "view", "collected"), "view", "verified");
const integrated = dispatchOne(ready, "seam");
assert.throws(() => assertClosable(integrated, 1), /Unverified item: seam/);
assert.doesNotThrow(() => assertClosable(mark(mark(integrated, "seam", "collected"), "seam", "verified"), 1));

assert.throws(() => dispatch(base, 1, []), /wave size/);
assert.throws(() => dispatch(base, 1, ["store", "view", "seam"]), /wave size/);
assert.throws(() => dispatchOne(wave, "seam"), /Capacity/);
assert.throws(() => dispatchOne(base, "missing"), /Unknown item/);
assert.throws(() => dispatch(base, 1, ["store", "store"]), /not pending/);
assert.throws(() => dispatchOne(working, "store"), /not pending/);

// Claim-overlap short-circuit vectors: equal, descendant, ancestor, disjoint.
for (const path of ["SRC/storage", "src/storage/db.ts", "src"]) {
	const changed = structuredClone(input);
	changed.items[1].writes = [path];
	const plan = createPortfolio(changed);
	assert.throws(() => dispatch(plan, 1, ["store", "view"]), /Conflicting write claim/);
	assert.throws(() => dispatchOne(dispatchOne(plan, "store"), "view"), /Conflicting write claim/);
	assert.equal(plan.milestones.size, 0, "a failed wave must not lease its first item");
}

const invalid = (mutate, message) => {
	const changed = structuredClone(input);
	mutate(changed);
	assert.throws(() => createPortfolio(changed), message);
};
invalid((p) => { p.revision = 1.5; }, /revision/);
invalid((p) => { p.revision = 0; }, /revision/);
for (const capacity of [1.5, 0, 65]) invalid((p) => { p.capacity = capacity; }, /capacity/);
invalid((p) => { p.components = Array(129).fill(p.components[0]); }, /128/);
invalid((p) => { p.items = Array(129).fill(p.items[0]); }, /128/);
invalid((p) => { p.components[0].id = "../escape"; }, /Invalid ID/);
invalid((p) => { p.components.push(p.components[0]); }, /Duplicate ID/);
invalid((p) => { p.components[0].parent = "storage"; }, /cycle/);
invalid((p) => { p.components[0].parent = "unknown"; }, /Unknown dependency/);
invalid((p) => { p.items[0].component = "unknown"; }, /Unknown component/);
invalid((p) => { p.items[0].needs = ["seam"]; }, /cycle/);
invalid((p) => { p.items[0].needs = ["unknown"]; }, /Unknown dependency/);
invalid((p) => { p.items[0].needs = Array(129).fill("view"); }, /Too many/);
invalid((p) => { p.items[0].writes = Array(33).fill("src"); }, /Too many/);
for (const path of ["../escape", "src\\storage", "src/a.", "src/CON.txt", "x".repeat(513)]) {
	invalid((p) => { p.items[0].writes = [path]; }, /[Ww]rite claim/);
}
console.log("✓ portfolio graph, bounded admission, independent progress, evidence, and closure");
