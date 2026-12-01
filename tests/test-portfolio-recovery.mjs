#!/usr/bin/env node
import assert from "node:assert/strict";
import { createPortfolio, dispatch, recordMilestone } from "../agent/extensions/lib/portfolio.ts";
import { checkpointPortfolio, restorePortfolioCheckpoint } from "../agent/extensions/lib/portfolio-recovery.ts";

// Deliberately use a nonexistent checkout: recovery must not read Git, execute
// the acceptance script, or act on a persisted worker process.
const cwd = "C:/not-a-real-portfolio-checkout";
const design = {
	revision: 3,
	capacity: 2,
	acceptance: "checks/accept.mjs",
	components: [{ id: "product" }],
	items: [
		{ id: "first", component: "product", writes: ["src/first"], needs: [] },
		{ id: "second", component: "product", writes: ["src/second"], needs: [] },
		{ id: "join", component: "product", writes: [], needs: ["first", "second"] },
		{ id: "other", component: "product", writes: ["src/other"], needs: [] },
	],
};
const base = createPortfolio(design);
const rev = design.revision;
const mark = (state, id, next) => recordMilestone(state, rev, id, { state: next, evidence: `${id} ${next}` });
const verify = (state, id) => mark(mark(state, id, "collected"), id, "verified");
const save = (state, evidence) => checkpointPortfolio(state, cwd, evidence);
const decode = (value) => JSON.parse(JSON.stringify(value));
const wave = dispatch(base, rev, ["other", "first"]);
const inFlight = mark(dispatch(verify(wave, "first"), rev, ["second"]), "second", "collected");
const checkpoint = decode(save(inFlight));
assert.equal(Object.hasOwn(checkpoint, "evidence"), false);
const beforeRestore = structuredClone(checkpoint);
const recovered = restorePortfolioCheckpoint(checkpoint);
assert.equal(recovered.cwd, cwd);
assert.deepEqual(recovered.state.design, design);
assert.deepEqual([...recovered.state.milestones], [
	["other", { state: "blocked", evidence: "Worker interrupted by session restart; reconcile before retrying" }],
	["first", { state: "verified", evidence: "first verified" }],
	["second", { state: "collected", evidence: "second collected" }],
]);
assert.equal(recovered.evidence, undefined);
assert.deepEqual(checkpoint, beforeRestore);
assert.equal(inFlight.milestones.get("other").state, "active");
assert.throws(() => dispatch(recovered.state, rev, ["other"]), /not pending/);
assert.throws(() => dispatch(recovered.state, rev, ["join"]), /Unverified prerequisite: second/);
const joined = dispatch(mark(recovered.state, "second", "verified"), rev, ["join"]);
assert.equal(joined.milestones.get("join").state, "active");
assert.deepEqual(restorePortfolioCheckpoint(decode(save(recovered.state))).state, recovered.state);

const ready = mark(inFlight, "second", "verified");
const complete = verify(verify(dispatch(ready, rev, ["join"]), "join"), "other");
const evidence = { revision: rev, commit: "ab".repeat(20), check: design.acceptance };
const accepted = decode(save(complete, evidence));
for (const commit of [evidence.commit, "ef".repeat(32)]) {
	const supplied = { ...evidence, commit };
	assert.deepEqual(restorePortfolioCheckpoint(decode(save(complete, supplied))), { state: complete, cwd, evidence: supplied });
}
const snapshot = save(complete, evidence);
snapshot.design.items[0].writes[0] = "changed";
snapshot.milestones[0][1].evidence = "changed";
snapshot.evidence.check = "changed";
assert.equal(complete.design.items[0].writes[0], "src/first");
assert.equal(complete.milestones.get("other").evidence, "other verified");
assert.equal(evidence.check, design.acceptance);
const withoutAcceptance = structuredClone(design);
delete withoutAcceptance.acceptance;
assert.equal(restorePortfolioCheckpoint(decode(save(createPortfolio(withoutAcceptance)))).state.design.acceptance, undefined);

const invalid = (mutate, message, original = checkpoint) => {
	const bad = structuredClone(original);
	mutate(bad);
	assert.throws(() => restorePortfolioCheckpoint(bad), message);
};
for (const input of [null, 42, []]) assert.throws(() => restorePortfolioCheckpoint(input), /must be an object/);
assert.throws(() => restorePortfolioCheckpoint({}), /version/);
invalid((p) => { delete p.version; }, /version/);
invalid((p) => { p.version = 2; }, /version/);
invalid((p) => { p.workerPid = 1; }, /unknown key/);
for (const path of [undefined, 42, "  "]) invalid((p) => { p.cwd = path; }, /cwd.*nonblank/);
invalid((p) => { p.cwd += "\0"; }, /Invalid checkpoint cwd/);
invalid((p) => { delete p.design; }, /design.*JSON/);
invalid((p) => { p.design.items[0].needs = "other"; }, /must be an array/);
invalid((p) => { p.design.acceptance = 42; }, /acceptance.*string/);
invalid((p) => { p.design.items[0].needs = ["missing"]; }, /Unknown dependency/);
invalid((p) => { p.design.items[0].needs = ["join"]; }, /cycle/);
invalid((p) => { p.design.items[0].writes = ["../escape"]; }, /Invalid write claim/);
invalid((p) => { p.milestones = {}; }, /milestone list/);
invalid((p) => { p.milestones = Array(5).fill(p.milestones[0]); }, /milestone list/);
for (const entry of [{}, ["other"], ["other", { state: "active" }, 123]]) {
	invalid((p) => { p.milestones[0] = entry; }, /milestone entry/);
}
invalid((p) => { p.milestones[0][0] = 123; }, /Milestone ID/);
invalid((p) => { p.milestones[0][0] = "missing"; }, /Unknown milestone item/);
invalid((p) => { p.milestones[0][0] = "first"; }, /Duplicate milestone item/);
invalid((p) => { p.milestones[0][1] = { state: "pending" }; }, /invalid state/);
invalid((p) => { p.milestones[0][1].pid = 123; }, /unknown key/);
invalid((p) => { p.milestones[0][1].evidence = "already completed"; }, /active work must not have evidence/);
invalid((p) => { delete p.milestones[1][1].evidence; }, /Milestone first.evidence.*nonblank/);
invalid((p) => { p.milestones[2][1].evidence = "  "; }, /Milestone second.evidence.*nonblank/);
for (const state of ["active", "blocked", "collected", "verified"]) {
	const milestone = state === "active" ? { state } : { state, evidence: "persisted" };
	invalid((p) => { p.milestones.unshift(["join", milestone]); }, /Unverified prerequisite for join: second/);
}
invalid((p) => {
	p.milestones[0][0] = "join";
	p.milestones.pop();
}, /Unverified prerequisite for join: second/);
const active = decode(save(dispatch(base, rev, ["first", "second"])));
assert.ok([...restorePortfolioCheckpoint(active).state.milestones.values()].every(({ state }) => state === "blocked"));
invalid((p) => { p.design.capacity = 1; }, /Invalid wave size/, active);
invalid((p) => { p.design.items[1].writes = ["SRC/first/child"]; }, /Conflicting write claim/, active);

invalid((p) => { p.evidence = null; }, /Acceptance evidence must be an object/, accepted);
invalid((p) => { p.evidence.revision++; }, /evidence revision does not match/, accepted);
invalid((p) => { p.evidence.check = " "; }, /evidence check.*nonblank/, accepted);
invalid((p) => { p.evidence.check = "other.mjs"; }, /evidence check does not match/, accepted);
invalid((p) => { delete p.design.acceptance; }, /evidence check does not match/, accepted);
invalid((p) => { delete p.evidence.commit; }, /evidence commit.*nonblank/, accepted);
for (const commit of ["ab123", "g".repeat(40), "a".repeat(63), `${evidence.commit}\n`]) {
	invalid((p) => { p.evidence.commit = commit; }, /full Git commit ID/, accepted);
}
invalid((p) => { p.evidence = evidence; }, /Unverified item/);
console.log("✓ portfolio JSON checkpoint validation, interrupted workers, and acceptance evidence");
