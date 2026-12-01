#!/usr/bin/env node
// Regression test: Windows shim discovery must preserve argument boundaries.

import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const testDir = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), "pi-wrapper-test-"));
const wrapperDir = join(root, "wrapper with spaces");
const realDir = join(root, "real pi");
const home = join(root, "home");
mkdirSync(wrapperDir, { recursive: true });
mkdirSync(realDir, { recursive: true });
mkdirSync(join(home, ".pi", "agent"), { recursive: true });

const wrapper = join(wrapperDir, "pi-wrapper.cjs");
cpSync(resolve(testDir, "..", "bin", "pi-wrapper.cjs"), wrapper);
const hook = join(wrapperDir, "anthropic-prompt.ts");
writeFileSync(hook, "export {};\n");
const shim = join(realDir, process.platform === "win32" ? "pi.cmd" : "pi");
writeFileSync(shim, process.platform === "win32" ? "@exit /b 99\r\n" : "#!/bin/sh\nexit 99\n");
if (process.platform !== "win32") chmodSync(shim, 0o755);
writeFileSync(
	join(realDir, "pi-launcher.js"),
	"process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
);
const prompt = "You are Claude Code, Anthropic's official CLI for Claude.";
writeFileSync(join(home, ".pi", "agent", "system-prompt.txt"), prompt + "\n");

function invoke(args) {
	const env = { ...process.env };
	delete env.PI_REAL;
	delete env.PI_NO_SPOOF;
	delete env.PI_PROMPT_FILE;
	env.PATH = realDir + delimiter + (process.env.PATH ?? "");
	env.USERPROFILE = home;
	env.HOME = home;
	const result = spawnSync(process.execPath, [wrapper, ...args], { encoding: "utf8", env });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout);
}

assert.deepEqual(invoke(["--continue"]), ["-e", hook, "--continue"]);
assert.deepEqual(invoke(["--continue", "one user prompt"]), ["-e", hook, "--continue", "one user prompt"]);
assert.deepEqual(invoke(["--version"]), ["--version"]);
assert.deepEqual(invoke(["--system-prompt", "custom prompt"]), ["--system-prompt", "custom prompt"]);

rmSync(root, { recursive: true, force: true });
console.log("✓ pi-wrapper preserves argv and loads the provider-scoped hook via pi-launcher.js");
