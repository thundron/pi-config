#!/usr/bin/env node
// Strict MC/DC tests for session archive planning and restore.
// Usage: node tests/test-mcdc-session-archive.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const testDir = dirname(fileURLToPath(import.meta.url));
if (!process.env.PI_MCDC_SESSION_ARCHIVE_BOOTSTRAPPED) {
	const result = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings=DeprecationWarning",
			"--eval",
			`import(${JSON.stringify(import.meta.url)})`,
		],
		{
			stdio: "inherit",
			env: { ...process.env, PI_MCDC_SESSION_ARCHIVE_BOOTSTRAPPED: "1" },
		},
	);
	process.exit(result.status ?? 1);
}

const { createRestoreFilter, planArchive } = await import(
	pathToFileURL(resolve(testDir, "..", "agent", "extensions", "lib", "session-archive.ts")).href
);

const header = { type: "session", version: 3, id: "s" };
const user = (id, parentId, text = id) => ({ type: "message", id, parentId, message: { role: "user", content: text } });
const assistant = (id, parentId) => ({ type: "message", id, parentId, message: { role: "assistant", content: id } });
const entry = (type, id, parentId) => ({ type, id, parentId });
const compaction = (id, parentId, firstKeptEntryId) => ({ type: "compaction", id, parentId, firstKeptEntryId });

// a1 ← u1 ← m1 ← t1 ← c1 ← u2 ← a2 ← k1 (first kept) ← a3 ← cmp
//                  ↖ off (abandoned branch)        and  late (branch from u1, written after k1)
const entries = [
	user("u1", null),
	entry("model_change", "m1", "u1"),
	entry("thinking_level_change", "t1", "m1"),
	entry("custom", "c1", "t1"),
	entry("session_info", "info-off", "u1"),
	entry("custom", "off", "u1"),
	user("u2", "c1"),
	entry("custom_message", "cm", "u2"),
	{ ...entry("usage", "x", "cm"), message: { role: "user" } },
	entry("model_change", "m2", "x"),
	assistant("a2", "m2"),
	user("k1", "a2"),
	user("late", "u1"),
	entry("label", "rootless", null),
	assistant("a3", "k1"),
	compaction("cmp", "a3", "k1"),
	assistant("after", "cmp"),
];
const branch = new Set(["u1", "m1", "t1", "c1", "u2", "cm", "x", "m2", "a2", "k1", "a3", "cmp", "after"]);
const plan = planArchive(header, entries, branch, entries[15]);
const ids = (indexes) => indexes.map((index) => entries[index].id);
assert.deepEqual(ids(plan.archived), ["u1", "m1", "t1", "c1", "info-off", "off", "u2", "cm", "x", "m2", "a2", "late", "rootless"]);
assert.deepEqual(ids(plan.kept), ["a3", "cmp", "after"]);
assert.deepEqual(
	plan.carried.map((carried) => [carried.id, carried.parentId]),
	[["u1", null], ["t1", "u1"], ["c1", "t1"], ["info-off", "c1"], ["cm", "info-off"], ["m2", "cm"]],
	"state on the branch, the latest settings, the name and the first user message are carried in order",
);
assert.deepEqual([plan.firstKept.id, plan.firstKept.parentId, plan.firstKeptParentId, plan.firstKeptIndex], ["k1", "m2", "a2", 11]);
assert.equal(entries[11].parentId, "a2", "planning does not mutate entries");

const usage = { ...entry("usage", "x", null), message: { role: "user" } };
const minimalPlan = planArchive(header, [usage, assistant("a", "x"), assistant("k", "a"), compaction("c", "k", "k")], new Set(["x", "a", "k", "c"]), compaction("c", "k", "k"));
assert.deepEqual(minimalPlan.carried, [], "nothing to carry without state or a user message");
const minimal = [assistant("a", null), assistant("k", "a"), compaction("c", "k", "k")];
assert.equal(minimalPlan.firstKept.parentId, null);

const nothing = [user("k", null), compaction("c", "k", "k")];
assert.equal(planArchive(header, nothing, new Set(["k", "c"]), nothing[1]), undefined);

const good = new Set(["a", "k", "c"]);
assert.match(planArchive(undefined, minimal, good, minimal[2]), /format undefined/);
assert.match(planArchive({ type: "other", version: 3 }, minimal, good, minimal[2]), /format 3/);
assert.match(planArchive({ type: "session", version: 4 }, minimal, good, minimal[2]), /format 4 is not 3/);
assert.equal(planArchive(header, minimal, good, undefined), "unrecognized compaction entry");
assert.equal(planArchive(header, minimal, good, { ...minimal[2], type: "branch_summary" }), "unrecognized compaction entry");
assert.equal(planArchive(header, minimal, good, { ...minimal[2], id: 1 }), "unrecognized compaction entry");
assert.equal(planArchive(header, minimal, good, { ...minimal[2], firstKeptEntryId: null }), "unrecognized compaction entry");
assert.equal(planArchive(header, [...minimal, entry("future", "f", "c")], good, minimal[2]), "unrecognized entry type future");
assert.equal(planArchive(header, [...minimal, entry("custom", 5, "c")], good, minimal[2]), "unrecognized entry type custom");
assert.equal(planArchive(header, minimal, good, compaction("c", "k", "missing")), "compaction is not on the current branch");
assert.equal(planArchive(header, minimal, new Set(["a", "c"]), minimal[2]), "compaction is not on the current branch");
assert.equal(planArchive(header, minimal, new Set(["a", "k"]), minimal[2]), "compaction is not on the current branch");

const restore = createRestoreFilter(new Map([["k", "a"], ["same", "p"]]));
const line = (value) => JSON.stringify(value);
assert.equal(restore(line(user("a", null))), line(user("a", null)));
assert.equal(restore(line({ ...user("a", null), parentId: "carried" })), undefined, "a carried copy follows its original");
assert.equal(restore(line(user("k", "m2"))), line(user("k", "a")), "a re-parented entry regains its parent");
assert.equal(restore(line(user("same", "p"))), line(user("same", "p")));

console.log("✓ session archive planning and restore MC/DC");
