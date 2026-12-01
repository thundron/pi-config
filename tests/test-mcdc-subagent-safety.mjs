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
	assertSafeExtraArgs,
	buildSubagentChildArgv,
	normalizeSubagentTimeoutMs,
	resolveChildModel,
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
assert.deepEqual(resolveChildModel({}, parent, registry), { provider: "gateway", model: "other/proxy-id" });
const singleModel = { ...registry, getAvailable: () => catalog.slice(0, 2) };
assert.deepEqual(resolveChildModel({}, parent, singleModel), { provider: "gateway", model: "current" });
assert.deepEqual(resolveChildModel({ model: "current" }, parent, registry), { provider: "gateway", model: "current" });
assert.deepEqual(resolveChildModel({}, undefined, registry), { provider: undefined, model: undefined });
assert.deepEqual(resolveChildModel({ model: "alternate" }, undefined, registry), { provider: undefined, model: "alternate" });
assert.deepEqual(resolveChildModel({ model: "other/different" }, undefined, registry), { provider: "other", model: "different" });
assert.deepEqual(resolveChildModel({ provider: "other" }, undefined, registry), { provider: "other", model: "different" });
assert.deepEqual(resolveChildModel({ model: "alternate" }, parent, registry), { provider: "gateway", model: "alternate" });
assert.deepEqual(resolveChildModel({ model: "other/different" }, parent, registry), { provider: "other", model: "different" });
assert.deepEqual(resolveChildModel({ model: "other/proxy-id" }, parent, registry), { provider: "gateway", model: "other/proxy-id" });
assert.deepEqual(resolveChildModel({ model: "unknown/raw-id" }, parent, registry), { provider: "gateway", model: "unknown/raw-id" });
assert.deepEqual(resolveChildModel({ provider: "gateway" }, parent, registry), { provider: "gateway", model: "other/proxy-id" });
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

console.log("✓ sub-agent launch isolation and role capability MC/DC");
