#!/usr/bin/env node
// Native Git for Windows regression; run with node tests/test-subagents-long-path.mjs.
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

if (process.platform !== "win32") {
	console.log("SKIP: subagents long-path regression requires native Windows Git");
	process.exit(0);
}

if (!process.env.PI_SUBAGENTS_LONG_PATH_TEST_BOOTSTRAPPED) {
	const r = spawnSync(process.execPath, [
		"--experimental-strip-types", "--import", new URL("./lib/stub-hook-register.mjs", import.meta.url).href,
		"--eval", `import(${JSON.stringify(import.meta.url)})`,
	], {
		stdio: "inherit",
		env: { ...process.env, PI_SUBAGENTS_LONG_PATH_TEST_BOOTSTRAPPED: "1" },
	});
	process.exit(r.status ?? 1);
}

const root = mkdtempSync(join(tmpdir(), "pi long paths-"));
const repo = join(root, "primary repo");
const worktreeRoot = join(root, "agent's worktrees");
const home = join(root, "home");
const children = new Map();
const tools = new Map();
const originalSpawn = childProcess.spawn;

function git(cwd, ...args) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 });
	assert.equal(result.status, 0, result.error?.message ?? result.stderr);
	return result.stdout.trim();
}

try {
	mkdirSync(repo);
	git(repo, "init", "-q");
	git(repo, "config", "--local", "core.longPaths", "false");
	writeFileSync(join(repo, ".gitignore"), "/target/\n");
	writeFileSync(join(repo, "tracked.txt"), "base\n");
	git(repo, "add", ".");
	git(repo, "-c", "user.name=Worktree Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "fixture");

	process.env.HOME = process.env.USERPROFILE = home;
	process.env.PI_FLEET_HOME = join(root, "fleet");
	const extensions = join(home, ".pi", "agent", "extensions");
	mkdirSync(extensions, { recursive: true });
	writeFileSync(join(extensions, "guardian.ts"), "");
	childProcess.spawn = (_command, _argv, options) => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stdout.setEncoding = () => {};
		children.set(options.env.PI_GUARDIAN_AGENT_ID, child);
		return child;
	};
	syncBuiltinESMExports();
	const { default: extension } = await import("../agent/extensions/subagents.ts");
	extension({ on() {}, registerCommand() {}, registerTool: (tool) => tools.set(tool.name, tool) });
	const ctx = {
		cwd: repo,
		model: { provider: "session-provider", id: "session-model" },
		modelRegistry: { getAvailable: () => [] },
		hasUI: false,
		sessionManager: { getSessionId: () => "test-long-path", getSessionName: () => "long-path" },
	};
	const execute = (tool, args) => tools.get(tool).execute(tool, args, AbortSignal.timeout(15_000), undefined, ctx);
	async function start(id) {
		const result = await execute("subagent_spawn", { id, instruction: "Test only", worktree_root: worktreeRoot });
		assert.ok(!result.isError, result.content[0].text);
		assert.ok(children.has(id));
		return result.details;
	}
	async function finish(id) {
		children.get(id).emit("exit", 0);
		const result = await execute("subagent_wait", { agent_ids: [id] });
		assert.equal(result.details.reason, "done", result.content[0].text);
		return result.details.agents[0];
	}
	function deepPath(worktree, basename, dir = "target") {
		const path = join(worktree, dir, ...Array.from("12345", (c) => c.repeat(60)), basename);
		assert.ok(path.length > 260, path);
		return path;
	}

	const clean = await start("clean");
	const artifact = deepPath(clean.worktree, "out.json");
	mkdirSync(dirname(artifact), { recursive: true });
	writeFileSync(artifact, "ignored build output");
	assert.equal(git(clean.worktree, "status", "--porcelain"), "");
	const cleaned = await finish("clean");
	assert.equal(cleaned.worktreeCleanupError, undefined);
	assert.ok(cleaned.worktreeCleanedAt);
	assert.equal(existsSync(clean.worktree), false);
	assert.equal(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
	git(repo, "show-ref", "--verify", `refs/heads/fleet-mode/${clean.run_id}/clean`);
	assert.equal(git(repo, "config", "--local", "core.longPaths"), "false");

	for (const id of ["tracked", "untracked"]) {
		const { worktree } = await start(id);
		const dirtyFile = id === "tracked" ? join(worktree, "tracked.txt") : deepPath(worktree, "new.txt", "src");
		mkdirSync(dirname(dirtyFile), { recursive: true });
		writeFileSync(dirtyFile, "uncommitted source");
		const preserved = await finish(id);
		assert.match(preserved.worktreeCleanupError, /uncommitted work/);
		assert.equal(preserved.worktreeCleanedAt, undefined);
		assert.equal(readFileSync(dirtyFile, "utf8"), "uncommitted source");
	}

	const preexisting = join(worktreeRoot, `${clean.run_id}-preexisting`);
	git(repo, "worktree", "add", "--detach", preexisting);
	await start("preexisting");
	assert.match((await finish("preexisting")).worktreeCleanupError, /pre-existing worktree/);
	assert.ok(existsSync(preexisting));

	const { worktree } = await start("junction");
	const outside = join(root, "outside");
	const sentinel = join(outside, "never delete");
	mkdirSync(outside);
	writeFileSync(sentinel, "keep me");
	const junction = deepPath(worktree, "junction");
	mkdirSync(dirname(junction), { recursive: true });
	symlinkSync(outside, junction, "junction");
	assert.match((await finish("junction")).worktreeCleanupError, /junction or symbolic link/);
	assert.equal(readFileSync(sentinel, "utf8"), "keep me");
	console.log(`PASS: native Windows ${git(repo, "--version")}; ignored artifact length ${artifact.length}; dirty work and junction targets preserved`);
} finally {
	childProcess.spawn = originalSpawn;
	syncBuiltinESMExports();
	rmSync(root, { recursive: true, force: true });
}
