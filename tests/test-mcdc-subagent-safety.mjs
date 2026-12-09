#!/usr/bin/env node
// Strict MC/DC and capability-policy tests for dispatched child isolation.
// Usage: node tests/test-mcdc-subagent-safety.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const testDir = dirname(fileURLToPath(import.meta.url));
if (!process.env.PI_MCDC_SUBAGENT_SAFETY_BOOTSTRAPPED) {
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
			env: { ...process.env, PI_MCDC_SUBAGENT_SAFETY_BOOTSTRAPPED: "1" },
		},
	);
	process.exit(result.status ?? 1);
}

const safety = await import(
	pathToFileURL(resolve(testDir, "..", "agent", "extensions", "lib", "subagent-safety.ts")).href
);
const {
	DEFAULT_SUBAGENT_TOOLS,
	EVENT_LOG_QUIET_MS,
	MAX_SUBAGENT_TIMEOUT_MS,
	SUBAGENT_THINKING_LEVELS,
	assertSafeExtraArgs,
	buildSubagentChildArgv,
	createEventLogFilter,
	isEventLogSettled,
	isWritePathAllowed,
	normalizeSubagentTimeoutMs,
	resolveChildModel,
	resolveChildThinking,
	resolveRoleTools,
	shouldTimeoutAgent,
} = safety;

assert.doesNotThrow(() => assertSafeExtraArgs([]));
assert.doesNotThrow(() => assertSafeExtraArgs(["--append-system-prompt", "be concise"]));
for (const flag of ["--extension", "-e", "--no-extensions", "-ne"]) {
	assert.throws(() => assertSafeExtraArgs([flag]), /may not control extension loading/);
}
assert.throws(() => assertSafeExtraArgs(["--extension=./subagents.ts"]), /extension loading/);
assert.throws(() => assertSafeExtraArgs(["-e=./subagents.ts"]), /extension loading/);

assert.equal(resolveRoleTools(false, "explorer", { tools: ["read"] }), undefined);
assert.deepEqual(resolveRoleTools(true, "", undefined), [...DEFAULT_SUBAGENT_TOOLS]);
assert.deepEqual(resolveRoleTools(true, "missing", undefined), []);
assert.deepEqual(resolveRoleTools(true, "malformed", { tools: "read" }), []);
assert.deepEqual(resolveRoleTools(true, "numeric", { tools: [1] }), []);
assert.deepEqual(resolveRoleTools(true, "blank", { tools: [" "] }), []);
assert.deepEqual(resolveRoleTools(true, "explorer", { tools: ["read", "read", "grep"] }), ["read", "grep"]);

assert.ok(SUBAGENT_THINKING_LEVELS.includes("max"));
assert.equal(resolveChildThinking("max", { thinking: "low" }), "max");
assert.equal(resolveChildThinking(" high ", undefined), "high");
assert.throws(() => resolveChildThinking("turbo", { thinking: "low" }), /Invalid thinking level/);
assert.equal(resolveChildThinking("   ", { thinking: "low" }), "low");
assert.equal(resolveChildThinking(undefined, { thinking: "medium" }), "medium");
assert.equal(resolveChildThinking(42, { thinking: "bogus" }), undefined);
assert.equal(resolveChildThinking(undefined, { thinking: 7 }), undefined);
assert.equal(resolveChildThinking(undefined, undefined), undefined);

assert.equal(normalizeSubagentTimeoutMs(undefined), undefined);
assert.throws(() => normalizeSubagentTimeoutMs(Number.NaN), /timeout_ms/);
assert.throws(() => normalizeSubagentTimeoutMs(999), /timeout_ms/);
assert.throws(() => normalizeSubagentTimeoutMs(86_400_001), /timeout_ms/);
assert.equal(normalizeSubagentTimeoutMs(1500.9), 1500);
assert.equal(shouldTimeoutAgent("starting"), true);
assert.equal(shouldTimeoutAgent("streaming"), true);
assert.equal(shouldTimeoutAgent("done"), false);

const parent = { provider: "gateway", id: "current" };
const catalog = [parent, { provider: "other", id: "different" }, { provider: "gateway", id: "other/proxy-id" }];
const registry = { getAll: () => catalog, getAvailable: () => catalog };
assert.deepEqual(resolveChildModel({}, parent, registry), { provider: "gateway", model: "current" });
assert.deepEqual(resolveChildModel({ model: "current" }, parent, registry), { provider: "gateway", model: "current" });
assert.deepEqual(resolveChildModel({}, undefined, registry), { provider: undefined, model: undefined });
assert.deepEqual(resolveChildModel({ model: "alternate" }, undefined, registry), { provider: undefined, model: "alternate" });
assert.deepEqual(resolveChildModel({ model: "other/different" }, undefined, registry), { provider: "other", model: "different" });
assert.deepEqual(resolveChildModel({ provider: "other" }, undefined, registry), { provider: "other", model: "different" });
assert.deepEqual(resolveChildModel({ model: "alternate" }, parent, registry), { provider: "gateway", model: "alternate" });
assert.deepEqual(resolveChildModel({ model: "other/different" }, parent, registry), { provider: "other", model: "different" });
assert.deepEqual(resolveChildModel({ model: "other/proxy-id" }, parent, registry), { provider: "gateway", model: "other/proxy-id" });
assert.deepEqual(resolveChildModel({ model: "unknown/raw-id" }, parent, registry), { provider: "gateway", model: "unknown/raw-id" });
assert.deepEqual(resolveChildModel({ provider: "gateway" }, parent, registry), { provider: "gateway", model: "current" });
assert.deepEqual(resolveChildModel({ provider: "other" }, parent, registry), { provider: "other", model: "different" });
assert.deepEqual(resolveChildModel({ provider: "other", model: "exact" }, parent, registry), { provider: "other", model: "exact" });
assert.throws(() => resolveChildModel({ provider: "missing" }, parent, registry), /No available model/);

const minimal = buildSubagentChildArgv({
	instruction: "inspect only",
	guardianPath: "/trusted/guardian.ts",
	extraArgs: [],
});
assert.deepEqual(minimal, [
	"-p",
	"--mode", "json",
	"--no-session",
	"--no-context-files",
	"--no-extensions",
	"--extension", "/trusted/guardian.ts",
	"--no-mcp",
	"inspect only",
]);

const configured = buildSubagentChildArgv({
	instruction: "implement",
	guardianPath: "/trusted/guardian.ts",
	model: "model-id",
	thinking: "high",
	provider: "provider-id",
	extraArgs: ["--append-system-prompt", "stay scoped"],
});
assert(configured.includes("--model"));
assert(configured.includes("--thinking"));
assert(configured.includes("--provider"));
assert.equal(configured.at(-1), "implement");
assert.equal(configured.filter((arg) => arg === "--extension").length, 1);

const update = (toolCallId, output) => ({ type: "tool_execution_update", toolCallId, partialResult: output });
const line = (event) => JSON.stringify(event);
const admit = createEventLogFilter(400);
assert.equal(admit(null, "null"), "write");
assert.equal(admit({ type: "message_end" }, "end"), "write");
assert.equal(admit(update("a", "x"), line(update("a", "x"))), "write");
assert.equal(admit(update("a", "x"), line(update("a", "x"))), "skip", "a repeated snapshot is dropped");
assert.equal(admit(update("a", "xy"), line(update("a", "xy"))), "write", "a grown snapshot is kept");
assert.equal(admit(update("b", "xy"), line(update("b", "xy"))), "write", "snapshots are compared per tool call");
assert.equal(admit({ type: "tool_execution_end", toolCallId: "a" }, "end-a"), "write");
assert.equal(admit(update("a", "xy"), line(update("a", "xy"))), "write", "an ended call forgets its last snapshot");
assert.equal(admit({ type: "tool_execution_end", toolCallId: 7 }, "end-7"), "write");
assert.equal(admit(update(undefined, "x"), "untracked"), "write", "an update without a call ID is not deduplicated");
assert.equal(admit(update(undefined, "x"), "untracked"), "write");
assert.equal(admit({ type: "message_update", toolCallId: "a" }, line(update("a", "xy"))), "write");
assert.equal(admit({ type: "message_update" }, "x".repeat(100)), "truncate", "the line that crosses the cap becomes a marker");
assert.equal(admit({ type: "message_update" }, "x"), "skip", "streaming past the cap is dropped");
assert.equal(admit({ type: "agent_end" }, "final"), "write", "final events survive the cap");
assert.equal(createEventLogFilter()({ type: "message_update" }, "x"), "write");

const now = 10 * MAX_SUBAGENT_TIMEOUT_MS;
const quiet = now - EVENT_LOG_QUIET_MS;
assert.equal(isEventLogSettled({ status: "done", endedAt: 1 }, quiet, now), true);
assert.equal(isEventLogSettled({ status: "done", endedAt: 1 }, quiet + 1, now), false, "a just-finished log may still be flushing");
assert.equal(isEventLogSettled({ status: "done" }, quiet, now), false, "terminal status without an end time is not trusted");
assert.equal(isEventLogSettled({ status: 1, endedAt: 1 }, quiet, now), false);
assert.equal(isEventLogSettled({ status: "streaming", endedAt: 1 }, quiet, now), false);
assert.equal(isEventLogSettled(undefined, quiet, now), false);
assert.equal(isEventLogSettled({ status: "streaming" }, now - MAX_SUBAGENT_TIMEOUT_MS, now), true, "an orphaned log settles after the longest deadline");

// File-ownership write boundary enforcement (POSIX + Windows, exact, dir prefix, globs, traversal)
assert.equal(isWritePathAllowed("anything.rs", "/repo", [], false), true, "empty allowlist is unrestricted");
assert.equal(isWritePathAllowed("   ", "/repo", ["src/body.rs"], false), false, "blank target fails closed");
assert.equal(isWritePathAllowed("src/body.rs", "/repo", ["   ", "src/body.rs"], false), true, "blank entries skipped; exact match allowed");
assert.equal(isWritePathAllowed("./src/body.rs", "/repo", ["src/body.rs"], false), true);
assert.equal(isWritePathAllowed("src/body.rs.bak", "/repo", ["src/body.rs"], false), false);
assert.equal(isWritePathAllowed("src/body/mod.rs", "/repo", ["src/body/"], false), true, "directory prefix matches children");
assert.equal(isWritePathAllowed("src/body_extra.rs", "/repo", ["src/body"], false), false, "directory prefix requires slash boundary");
assert.equal(isWritePathAllowed("src/Body.rs", "/repo", ["src/body.rs"], false), false, "POSIX matching is case-sensitive");
assert.equal(isWritePathAllowed("src\\Body.rs", "C:\\repo", ["src/body.rs"], true), true, "Windows matching is case-insensitive and slash-normalized");
assert.equal(isWritePathAllowed("tests\\Unit.rs", "C:\\repo", ["tests/*.rs"], true), true, "Windows glob matching is case-insensitive");
assert.equal(isWritePathAllowed("tests/unit.rs", "/repo", ["tests/*.rs"], false), true);
assert.equal(isWritePathAllowed("tests/sub/unit.rs", "/repo", ["tests/*.rs"], false), false);
assert.equal(isWritePathAllowed("tests/unit.rs", "/repo", ["tests/**/*.rs"], false), true);
assert.equal(isWritePathAllowed("tests/a/b/unit.rs", "/repo", ["tests/**/*.rs"], false), true);
assert.equal(isWritePathAllowed("tests/a/b/unit.rs", "/repo", ["tests/**"], false), true);
assert.equal(isWritePathAllowed("../escape.rs", "/repo", ["**/*"], false), false, "relative glob never matches outside cwd");
assert.equal(isWritePathAllowed("..", "/repo", ["**/*"], false), false, "parent dir itself rejected by relative glob");
assert.equal(isWritePathAllowed("D:\\other\\body.rs", "C:\\repo", ["**/*"], true), false, "cross-drive Windows target rejected by relative glob");
assert.equal(isWritePathAllowed("/tmp/out/a.txt", "/repo", ["/tmp/out/*.txt"], false), true, "absolute glob matches");
assert.equal(isWritePathAllowed("/tmp/other/a.txt", "/repo", ["/tmp/out/*.txt"], false), false, "absolute glob rejects non-match");

console.log("✓ sub-agent launch isolation, role capability, and event log MC/DC");
