#!/usr/bin/env node
// Exercise retired extension cleanup in an isolated HOME.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, readlinkSync, lstatSync, existsSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

if (process.platform === "win32") {
	console.log("installer migration: POSIX symlink assertions require Linux or macOS; use install.ps1 on Windows.");
	process.exit(0);
}

const repo = fileURLToPath(new URL("../", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "pi-install-migration-"));
const extensions = join(home, ".pi/agent/extensions");
const retired = [
	"extensions/compaction-diet.ts",
	"extensions/compaction-diet.README.md",
	"extensions/large-context-autocompact.ts",
	"extensions/large-context-autocompact.README.md",
	"extensions/codex-cli-extras.ts",
	"extensions/context-tools.ts",
	"extensions/current-time.ts",
	"extensions/fleet-citizen.ts",
	"extensions/introspection.ts",
	"extensions/memories.ts",
	"extensions/personality.ts",
	"extensions/pets.ts",
	"extensions/plan-mode.ts",
	"extensions/rollout-budget.ts",
	"extensions/rollout-budget.README.md",
	"extensions/side-conversation.ts",
	"extensions/terminal-title.ts",
	"extensions/compaction.README.md",
	"extensions/context-diet.README.md",
	"extensions/goal-mode.README.md",
	"extensions/session-archive.README.md",
	"extensions/subagents.README.md",
	"extensions/tool-pairing-guard.README.md",
	"extensions/lib/portfolio.ts",
	"extensions/lib/portfolio-input.ts",
	"extensions/lib/portfolio-acceptance.ts",
	"extensions/lib/portfolio-recovery.ts",
	"extensions/lib/portfolio-continuation.ts",
	"extensions/lib/portfolio-revision.ts",
	"extensions/lib/portfolio-progress.ts",
	"extensions/lib/portfolio-diff.ts",
	"skills/claude-code/SKILL.md",
];
function install() {
	const result = spawnSync("bash", [join(repo, "install.sh")], { env: { ...process.env, HOME: home }, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return result;
}
try {
	mkdirSync(join(extensions, "lib"), { recursive: true });
	mkdirSync(join(home, ".pi/agent/skills/claude-code"), { recursive: true });
	for (const rel of retired) symlinkSync(join(repo, "agent", rel), join(home, ".pi/agent", rel));
	install();
	for (const rel of retired) assert.throws(() => lstatSync(join(home, ".pi/agent", rel)), { code: "ENOENT" });
	assert.equal(readlinkSync(join(extensions, "compaction.ts")), resolve(repo, "agent/extensions/compaction.ts"));
	assert.equal(existsSync(join(extensions, "compaction.ts")), true);
	const skill = "agent/skills/shape-contracts/SKILL.md";
	const installedSkill = join(home, ".pi", skill);
	assert.equal(readlinkSync(installedSkill), resolve(repo, skill));
	assert.equal(readFileSync(installedSkill, "utf8"), readFileSync(join(repo, skill), "utf8"));
	const reviewer = "agent/skills/shape-contracts/review.mjs";
	assert.equal(readlinkSync(join(home, ".pi", reviewer)), resolve(repo, reviewer));

	// Real files and even dangling external symlinks belong to the user.
	const real = join(extensions, "compaction-diet.ts");
	const external = join(extensions, "large-context-autocompact.ts");
	writeFileSync(real, "// user-owned extension\n");
	symlinkSync(join(home, "other-checkout/large-context-autocompact.ts"), external);
	const second = install();
	assert.equal(readFileSync(real, "utf8"), "// user-owned extension\n");
	assert.equal(readlinkSync(external), join(home, "other-checkout/large-context-autocompact.ts"));
	assert.match(second.stderr, /disable or remove it manually/);
	console.log("installer migration: retired owned links removed; user-owned files preserved");
} finally {
	rmSync(home, { recursive: true, force: true });
}
