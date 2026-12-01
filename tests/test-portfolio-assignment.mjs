#!/usr/bin/env node
import assert from "node:assert/strict";
import { parsePortfolioDesign } from "../agent/extensions/lib/portfolio-input.ts";
import { checkpointPortfolio, restorePortfolioCheckpoint } from "../agent/extensions/lib/portfolio-recovery.ts";
import { revisePortfolio } from "../agent/extensions/lib/portfolio-revision.ts";
import { createPortfolio, dispatch, recordMilestone } from "../agent/extensions/lib/portfolio.ts";

const assignment = {
	deliverable: " Implement the store. ",
	fixed: ["Preserve existing data.", "Do not edit UI files."],
	provisional: ["Start with a file-backed adapter."],
	acceptance: ["A restarted store reads existing data."],
};
const legacy = {
	revision: 1,
	capacity: 2,
	components: [{ id: "product" }],
	items: [
		// Dependents precede prerequisites to exercise transitive invalidation.
		{ id: "release", component: "product", writes: [], needs: ["seam"] },
		{ id: "seam", component: "product", writes: [], needs: ["store"] },
		{ id: "store", component: "product", writes: ["src/store"], needs: [] },
		{ id: "docs", component: "product", writes: ["docs"], needs: [] },
	],
};
const store = (design) => design.items.find(({ id }) => id === "store");
const withAssignment = (value) => {
	const design = structuredClone(legacy);
	store(design).assignment = value;
	return design;
};
const parse = (design) => parsePortfolioDesign(JSON.stringify(design));
const input = withAssignment(assignment);
assert.deepEqual(parse(legacy), legacy);
assert.deepEqual(parse(input), input);
const planned = createPortfolio(parse(input));
assert.deepEqual(planned.design, input);
assert.notStrictEqual(store(planned.design).assignment.fixed, assignment.fixed);

const at = "design.items[2].assignment";
const rejected = (value, message) => {
	assert.throws(() => parse(withAssignment(value)), { message: `${at}${message}` });
};
for (const value of [null, [], "brief"]) rejected(value, " must be an object");
rejected({ ...assignment, note: "extra" }, " has an unknown key");
rejected({ ...assignment, ["__proto__"]: "extra" }, " has an unknown key");
for (const field of Object.keys(assignment)) {
	const missing = { ...assignment };
	delete missing[field];
	rejected(missing, `.${field} is required`);
}
rejected({ ...assignment, deliverable: 42 }, ".deliverable must be a string");
const listFields = ["fixed", "provisional", "acceptance"];
for (const field of listFields) {
	rejected({ ...assignment, [field]: "single line" }, `.${field} must be an array`);
	rejected({ ...assignment, [field]: ["valid", null] }, `.${field}[1] must be a string`);
}

// The parser owns shape; the reducer owns semantic and size constraints.
const semanticRejection = (value, message) => {
	const design = withAssignment(value);
	assert.deepEqual(parse(design), design);
	assert.throws(() => createPortfolio(design), { message: `Item store assignment${message}` });
};
const maxText = "x".repeat(2_048);
const maxList = Array(16).fill("rule");
const bounded = withAssignment({ deliverable: maxText, fixed: [], provisional: maxList, acceptance: [maxText] });
assert.deepEqual(createPortfolio(parse(bounded)).design, bounded);
semanticRejection({ ...assignment, deliverable: `${maxText}x` }, ".deliverable exceeds 2048 characters");
semanticRejection({ ...assignment, deliverable: " \t\n" }, ".deliverable must not be blank");
assert.throws(() => createPortfolio(withAssignment({ ...assignment, deliverable: 5 })), /deliverable must be a string/);
for (const field of listFields) {
	semanticRejection({ ...assignment, [field]: [...maxList, "extra"] }, `.${field} exceeds 16 entries`);
	semanticRejection({ ...assignment, [field]: [`${maxText}x`] }, `.${field}[0] exceeds 2048 characters`);
	semanticRejection({ ...assignment, [field]: ["valid", "\t"] }, `.${field}[1] must not be blank`);
}

function verifyAll(state) {
	const { revision } = state.design;
	for (const id of ["store", "seam", "release", "docs"]) {
		state = dispatch(state, revision, [id]);
		state = recordMilestone(state, revision, id, { state: "collected", evidence: `${id} collected` });
		state = recordMilestone(state, revision, id, { state: "verified", evidence: `${id} verified` });
	}
	return state;
}
const previous = verifyAll(planned);
const oldPrevious = verifyAll(createPortfolio(legacy));
for (const state of [previous, oldPrevious]) {
	const checkpoint = checkpointPortfolio(state, "project", undefined);
	assert.deepEqual(restorePortfolioCheckpoint(JSON.parse(JSON.stringify(checkpoint))).state, state);
}
const next = (design) => ({ ...design, revision: 2 });
const retained = (state, design) => assert.deepEqual(revisePortfolio(state, next(design), []).milestones, state.milestones);
retained(oldPrevious, legacy);
retained(previous, withAssignment(structuredClone(assignment)));
// Object-key order is irrelevant; list order and the actual text are not.
const reorderedKeys = Object.fromEntries(Object.entries(assignment).reverse());
retained(previous, withAssignment(reorderedKeys));

const invalidated = (state, design) => {
	const revised = revisePortfolio(state, next(design), []);
	assert.deepEqual(revised.milestones, new Map([["docs", state.milestones.get("docs")]]));
	assert.equal(dispatch(revised, 2, ["store"]).milestones.get("store").state, "active");
	assert.throws(() => dispatch(revised, 2, ["seam"]), /Unverified prerequisite: store/);
};
invalidated(oldPrevious, input);
invalidated(previous, legacy);
invalidated(previous, withAssignment({ ...assignment, deliverable: assignment.deliverable.trim() }));
invalidated(previous, withAssignment({ ...assignment, fixed: [...assignment.fixed].reverse() }));
invalidated(previous, withAssignment({ ...assignment, provisional: [] }));
invalidated(previous, withAssignment({ ...assignment, acceptance: ["Check the UI instead."] }));
assert.throws(() => revisePortfolio(previous, next(withAssignment({ ...assignment, deliverable: "" })), []),
	/assignment\.deliverable must not be blank/);
assert.deepEqual(previous, verifyAll(createPortfolio(input)));

console.log("✓ portfolio assignment shape, bounds, checkpoint compatibility, and revision invalidation");
