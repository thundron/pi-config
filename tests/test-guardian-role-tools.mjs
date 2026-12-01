#!/usr/bin/env node
// Integration test: guardian role prompts are backed by executable tool policy.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const testDir = dirname(fileURLToPath(import.meta.url));
if (!process.env.PI_GUARDIAN_ROLE_TEST_BOOTSTRAPPED) {
	const hook = resolve(testDir, "lib", "stub-hook-register.mjs");
	const result = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings=DeprecationWarning",
			"--import", pathToFileURL(hook).href,
			"--eval", `import(${JSON.stringify(import.meta.url)})`,
		],
		{
			stdio: "inherit",
			env: { ...process.env, PI_GUARDIAN_ROLE_TEST_BOOTSTRAPPED: "1" },
		},
	);
	process.exit(result.status ?? 1);
}

process.env.PI_CODING_AGENT_DIR = resolve(testDir, "..", "agent");
process.env.PI_GUARDIAN_RUN_ID = "role-test-run";
process.env.PI_GUARDIAN_AGENT_ID = "role-test-agent";
process.env.PI_GUARDIAN_AGENT_DIR = resolve(tmpdir(), "pi-guardian-role-test");
process.env.PI_GUARDIAN_ROLE = "explorer";
delete globalThis.__pi_guardian_loaded__;

const handlers = new Map();
const activeToolSets = [];
const mockPi = {
	on: (event, handler) => handlers.set(event, handler),
	registerCommand: () => {},
	registerTool: () => {},
	sendUserMessage: () => {},
	sendMessage: () => {},
	setActiveTools: (tools) => activeToolSets.push([...tools]),
};

const guardianPath = resolve(testDir, "..", "agent", "extensions", "guardian.ts");
const guardian = await import(`${pathToFileURL(guardianPath).href}?role-tools=1`);
guardian.default(mockPi);
assert.equal(typeof handlers.get("session_start"), "function");
await handlers.get("session_start")({}, {
	hasUI: false,
	ui: { setStatus: () => {}, setTitle: () => {} },
});
assert.deepEqual(activeToolSets, [["read", "grep", "find", "ls"]]);

console.log("✓ guardian enforces explorer tool capabilities");
