import assert from "node:assert/strict";
import { createPortfolio, dispatch, recordMilestone } from "../agent/extensions/lib/portfolio.ts";
import { portfolioFrontier, portfolioWakeKey } from "../agent/extensions/lib/portfolio-continuation.ts";

const design = createPortfolio({ revision: 1, capacity: 2, components: [{ id: "product" }], items: [
	{ id: "storage", component: "product", writes: ["src/store"], needs: [] },
	{ id: "index", component: "product", writes: ["src/store/index"], needs: [] },
	{ id: "view", component: "product", writes: ["src/ui"], needs: [] },
	{ id: "join", component: "product", writes: [], needs: ["storage", "view"] },
] });
const empty = new Map();
const withStorage = dispatch(design, 1, ["storage"]);
assert.deepEqual(portfolioFrontier(withStorage, empty), { ready: ["view"], collect: [], integrate: [] });
const full = dispatch(withStorage, 1, ["view"]);
assert.equal(portfolioWakeKey(portfolioFrontier(full, empty)), undefined);
const finished = portfolioFrontier(full, new Map([["view", "worker-view"]]));
assert.deepEqual(finished, { ready: [], collect: ["worker-view"], integrate: [] });
assert.equal(portfolioWakeKey(finished), JSON.stringify(finished));
const collected = recordMilestone(full, 1, "view", { state: "collected", evidence: "done" });
const handoff = portfolioFrontier(collected, empty);
assert.deepEqual(handoff, { ready: [], collect: [], integrate: ["view"] });
assert.equal(portfolioWakeKey(handoff), JSON.stringify(handoff));
assert.equal(portfolioWakeKey(portfolioFrontier(createPortfolio({ revision: 1, capacity: 1, components: [], items: [] }), empty)), undefined);
const blocked = recordMilestone(withStorage, 1, "storage", { state: "blocked", evidence: "platform probe failed" });
assert.deepEqual(portfolioFrontier(blocked, empty), { ready: ["index", "view"], collect: [], integrate: [] });
assert.notEqual(portfolioWakeKey(portfolioFrontier(blocked, empty)), undefined);
console.log("✓ portfolio wake frontier respects capacity, conflicts, prerequisites, and settlement");
