#!/usr/bin/env node
import assert from "node:assert/strict";
import { revisePortfolio } from "../agent/extensions/lib/portfolio-revision.ts";
import { createPortfolio, dispatch, recordMilestone } from "../agent/extensions/lib/portfolio.ts";

const input = {
	revision: 2,
	capacity: 2,
	acceptance: "tests/accept.mjs",
	components: [
		{ id: "product" },
		{ id: "storage", parent: "product" },
		{ id: "schema", parent: "storage" },
		{ id: "tables", parent: "schema" },
		{ id: "ui", parent: "product" },
	],
	items: [
		// Dependents precede prerequisites to exercise transitive propagation.
		{ id: "rollout", component: "product", writes: [], needs: ["seam"] },
		{ id: "seam", component: "product", writes: ["tests/integration.mjs"], needs: ["store", "view"] },
		{ id: "store", component: "tables", writes: ["src/storage", "test/storage"], needs: [] },
		{ id: "view", component: "ui", writes: ["src/ui"], needs: [] },
		{ id: "docs", component: "ui", writes: ["docs"], needs: [] },
		{ id: "polish", component: "ui", writes: ["style"], needs: [] },
	],
};

let previous = createPortfolio(input);
const mark = (id, state) => {
	previous = recordMilestone(previous, input.revision, id, { state, evidence: `${id} ${state}` });
};
for (const id of ["store", "view", "seam", "rollout", "docs", "polish"]) {
	previous = dispatch(previous, input.revision, [id]);
	mark(id, id === "polish" ? "blocked" : "collected");
	if (!["docs", "polish"].includes(id)) mark(id, "verified");
}
const snapshot = structuredClone(previous);
const nextDesign = () => ({ ...structuredClone(input), revision: 3 });
const item = (design, id) => design.items.find((entry) => entry.id === id);
const component = (design, id) => design.components.find((entry) => entry.id === id);
const carry = (plan, ids) => {
	assert.deepEqual(plan.milestones, new Map(ids.map((id) => [id, snapshot.milestones.get(id)])));
};
const all = ["store", "view", "seam", "rollout", "docs", "polish"];
const ui = ["view", "docs", "polish"];

// Design-wide settings and presentation-only differences do not clear item evidence.
const identical = nextDesign();
identical.capacity = 1;
identical.acceptance = "tests/new-accept.mjs";
identical.components.reverse();
identical.items.reverse();
item(identical, "seam").needs.reverse();
item(identical, "store").writes = ["test/storage", "SRC/STORAGE"];
const revised = revisePortfolio(previous, identical, []);
carry(revised, all);
assert.equal(revised.design.acceptance, identical.acceptance);
assert.equal(revised.design.capacity, identical.capacity);
assert.deepEqual(item(revised.design, "store").writes, ["test/storage", "src/storage"]);
assert.equal(item(identical, "store").writes[1], "SRC/STORAGE");
assert.notStrictEqual(revised.design, identical);
assert.notStrictEqual(revised.milestones, previous.milestones);
assert.throws(() => dispatch(revised, 2, ["store"]), /Stale design revision/);

for (const changed of [["store"], ["storage"], ["storage", "store", "storage"]]) {
	const plan = revisePortfolio(previous, nextDesign(), changed);
	carry(plan, ui);
	assert.equal(dispatch(plan, 3, ["store"]).milestones.get("store").state, "active");
	assert.throws(() => dispatch(plan, 3, ["rollout"]), /Unverified prerequisite: seam/);
}
carry(revisePortfolio(previous, nextDesign(), ["product"]), []);
carry(revisePortfolio(previous, nextDesign(), ["polish"]), all.filter((id) => id !== "polish"));

// Each inferred shape change independently invalidates work without an explicit ID.
for (const mutate of [
	(design) => { item(design, "store").writes = ["src/new-storage", "test/storage"]; },
	(design) => { item(design, "store").writes.push("src/models"); },
	(design) => { item(design, "store").needs = ["view"]; },
	(design) => { item(design, "store").component = "storage"; },
	(design) => { component(design, "schema").parent = "product"; },
	(design) => { delete component(design, "schema").parent; },
]) {
	const design = nextDesign();
	mutate(design);
	carry(revisePortfolio(previous, design, []), ui);
}

const replaced = nextDesign();
replaced.components = replaced.components.filter(({ id }) => id !== "tables");
replaced.components.push({ id: "database", parent: "schema" });
replaced.items = replaced.items.filter(({ id }) => id !== "store");
replaced.items.push({ id: "db", component: "database", writes: ["src/storage"], needs: [] });
item(replaced, "seam").needs = ["db", "view"];
carry(revisePortfolio(previous, replaced, []), ui);
carry(revisePortfolio(previous, replaced, ["store", "tables", "db", "database"]), ui);

// Item and component IDs are separate namespaces; an explicit ID can match both.
const collision = nextDesign();
collision.components.push({ id: "view", parent: "product" });
item(collision, "docs").component = "view";
const moved = revisePortfolio(previous, collision, []);
carry(moved, all.filter((id) => id !== "docs"));
const collected = recordMilestone(dispatch(moved, 3, ["docs"]), 3, "docs", { state: "collected", evidence: "new docs" });
carry(revisePortfolio(collected, { ...collision, revision: 4 }, ["view"]), ["store", "polish"]);

assert.throws(() => revisePortfolio(previous, nextDesign(), ["ui", "unknown"]), /Unknown changed ID: unknown/);
for (const revision of [1, 2]) {
	assert.throws(() => revisePortfolio(previous, { ...nextDesign(), revision }, []), /revision.*higher/i);
}
assert.throws(() => revisePortfolio(previous, { ...nextDesign(), revision: Infinity }, []), /Invalid revision/);
const malformed = nextDesign();
item(malformed, "seam").needs.push("missing");
assert.throws(() => revisePortfolio(previous, malformed, []), /Unknown dependency: missing/);

const leased = dispatch(createPortfolio(input), 2, ["view"]);
assert.throws(() => revisePortfolio(leased, nextDesign(), ["storage"]), /active lease: view/);
assert.equal(leased.milestones.get("view").state, "active");
assert.deepEqual(previous, snapshot);
const empty = createPortfolio({ revision: 1, capacity: 1, components: [], items: [] });
assert.equal(revisePortfolio(empty, { ...empty.design, revision: 2 }, []).milestones.size, 0);
console.log("✓ portfolio revisions preserve independent evidence and invalidate changed work transitively");
