#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { portfolioCommit, runPortfolioAcceptance } from "../agent/extensions/lib/portfolio-acceptance.ts";

const temp = mkdtempSync(join(tmpdir(), "portfolio acceptance tests "));
const repo = join(temp, "source repo");
const worktrees = join(temp, "temporary checkouts");
const checks = join(repo, "checks");
const env = { ...process.env };
for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name];
const git = (args, input) => {
	const r = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "-c", "user.name=Acceptance Test",
		"-c", "user.email=acceptance@example.invalid", ...args], { cwd: repo, input, env, encoding: "utf8", timeout: 15_000 });
	assert.ifError(r.error);
	assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
};
const put = (path, text) => writeFileSync(join(repo, path), text);
const savedEnv = new Map();
function setEnv(name, value) {
	if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
	process.env[name] = value;
}

try {
	mkdirSync(checks, { recursive: true });
	mkdirSync(worktrees);
	for (const name of ["TMPDIR", "TMP", "TEMP"]) setEnv(name, worktrees);
	git(["init", "--quiet", "--template="]);
	await assert.rejects(portfolioCommit(repo), /rev-parse/);
	put(".gitignore", "ignored-*.txt\n");
	put(".gitattributes", "checks/crlf.mjs text eol=crlf\n");
	put("tracked.txt", "committed contents\n");
	put("checks/accept space [v1].mjs", `
		import assert from 'node:assert/strict';
		import { spawnSync } from 'node:child_process';
		import { existsSync, readFileSync, writeFileSync } from 'node:fs';
		assert.equal(spawnSync('git', ['symbolic-ref', '--quiet', 'HEAD']).status, 1);
		assert.equal(readFileSync('tracked.txt', 'utf8').trim(), 'committed contents');
		assert.equal(existsSync('ignored-source.txt'), false);
		writeFileSync('tracked.txt', 'check can modify only its copy in this fixture');
		writeFileSync('scratch.txt', 'check scratch output');
	`);
	put("checks/pass.cjs", "require('node:assert/strict').equal(process.argv.length, 2);\n");
	put("checks/junction.cjs", "require('node:fs').symlinkSync(process.env.TEST_ACCEPTANCE_OUTSIDE, 'output-link', 'junction');\n");
	put("checks/crlf.mjs", "throw new Error('must not execute the transformed script');\n");
	put("checks/fail.cjs", "console.error('fixture failure'); process.exitCode = 7;\n");
	put("checks/noisy.mjs", "process.stderr.write('x'.repeat(256 * 1024));\n");
	put("checks/slow.mjs", "setInterval(() => {}, 1_000);\n");
	put("checks/wait.mjs", `
		import { existsSync, writeFileSync } from 'node:fs';
		import { setTimeout as delay } from 'node:timers/promises';
		writeFileSync(process.env.TEST_ACCEPTANCE_STARTED, 'started');
		while (!existsSync(process.env.TEST_ACCEPTANCE_FINISHED)) await delay(20);
	`);
	mkdirSync(join(checks, "directory.mjs"));
	put("checks/directory.mjs/contents", "not a file\n");
	git(["add", "--all"]);
	// Use index plumbing so the symlink test does not need Windows symlink privileges.
	const link = git(["hash-object", "-w", "--stdin"], "pass.cjs");
	git(["update-index", "--add", "--cacheinfo", `120000,${link},checks/link.mjs`]);
	git(["checkout-index", "--", "checks/link.mjs"]);
	git(["commit", "--quiet", "-m", "test snapshot"]);
	const baseline = git(["rev-parse", "HEAD"]);
	const registration = git(["worktree", "list", "--porcelain"]);
	const cleanUpVerified = () => {
		assert.equal(git(["worktree", "list", "--porcelain"]), registration);
		assert.deepEqual(readdirSync(worktrees), []);
	};

	put("ignored-source.txt", "this must not appear in the check checkout\n");
	assert.equal(await portfolioCommit(checks), baseline);
	setEnv("NODE_OPTIONS", "--require=./nonexistent-preload.cjs");
	setEnv("GIT_DIR", join(temp, "not the fixture repo"));
	for (const check of ["checks/accept space [v1].mjs", "checks/pass.cjs"]) {
		assert.deepEqual(await runPortfolioAcceptance(checks, 3, check), { revision: 3, commit: baseline, check });
		cleanUpVerified();
	}
	if (process.platform === "win32") {
		const outside = join(temp, "outside checkout");
		mkdirSync(outside);
		const sentinel = join(outside, "sentinel");
		writeFileSync(sentinel, "keep me");
		setEnv("TEST_ACCEPTANCE_OUTSIDE", outside);
		await runPortfolioAcceptance(repo, 3, "checks/junction.cjs");
		assert.equal(existsSync(sentinel), true, "cleanup must unlink a junction without traversing it");
		cleanUpVerified();
	}
	assert.equal(await portfolioCommit(repo), baseline, "check writes must not affect the source tree");
	assert.equal(existsSync(join(repo, "scratch.txt")), false);

	put("tracked.txt", "unstaged changes\n");
	await assert.rejects(portfolioCommit(checks), /clean Git worktree/);
	await assert.rejects(runPortfolioAcceptance(repo, 3, "checks/pass.cjs"), /clean Git worktree/);
	git(["add", "tracked.txt"]);
	await assert.rejects(portfolioCommit(repo), /clean Git worktree/);
	git(["restore", "--source=HEAD", "--staged", "--worktree", "tracked.txt"]);
	put("unknown.txt", "untracked\n");
	await assert.rejects(portfolioCommit(checks), /clean Git worktree/);
	rmSync(join(repo, "unknown.txt"));
	git(["update-index", "--assume-unchanged", "tracked.txt"]);
	put("tracked.txt", "hidden change\n");
	await assert.rejects(portfolioCommit(checks), /assume-unchanged/);
	git(["update-index", "--no-assume-unchanged", "tracked.txt"]);
	git(["restore", "tracked.txt"]);
	git(["update-index", "--skip-worktree", "tracked.txt"]);
	await assert.rejects(portfolioCommit(checks), /skip-worktree/);
	git(["update-index", "--no-skip-worktree", "tracked.txt"]);

	for (const check of ["node checks/pass.cjs", "../pass.cjs", "checks/../pass.cjs", "checks//pass.cjs", "./checks/pass.cjs", "/checks/pass.cjs", "C:/checks/pass.cjs", "checks\\pass.cjs", "checks/CON.cjs", "checks/pass.cjs\0", "checks/not-js.txt"]) {
		// A command-like string can be a valid literal filename; it must never be split and executed.
		await assert.rejects(runPortfolioAcceptance(repo, 3, check), /repo-relative|committed regular/);
	}
	for (const check of ["checks/missing.mjs", "checks/directory.mjs", "checks/link.mjs", "checks/accept*.mjs"]) {
		await assert.rejects(runPortfolioAcceptance(repo, 3, check), /committed regular non-symlink script/);
	}
	await assert.rejects(runPortfolioAcceptance(repo, 0, "checks/pass.cjs"), /revision/);
	cleanUpVerified();
	for (const [check, why] of [
		["checks/crlf.mjs", /bytes differ from the committed script/],
		["checks/fail.cjs", /status 7.*fixture failure/],
		["checks/noisy.mjs", /output limit/],
		["checks/slow.mjs", /timed out/],
	]) {
		await assert.rejects(runPortfolioAcceptance(repo, 3, check), why);
		cleanUpVerified();
	}

	const started = join(temp, "check started");
	const finished = join(temp, "notify check");
	setEnv("TEST_ACCEPTANCE_STARTED", started);
	setEnv("TEST_ACCEPTANCE_FINISHED", finished);
	const run = assert.rejects(runPortfolioAcceptance(repo, 3, "checks/wait.mjs"), /baseline changed while running/);
	// Attach a handler immediately, even if a platform/setup error precedes the handshake.
	run.catch(() => {});
	try {
		for (let i = 0; i < 250 && !existsSync(started); i++) await delay(20);
		assert.equal(existsSync(started), true, "check reached the fixture handshake");
		put("tracked.txt", "new snapshot\n");
		git(["commit", "--quiet", "-am", "change baseline during check"]);
	} finally {
		writeFileSync(finished, "finish");
		await run;
	}
	assert.notEqual(await portfolioCommit(repo), baseline);
	assert.deepEqual(readdirSync(worktrees), []);
	assert.equal(git(["worktree", "list", "--porcelain"]).replace(await portfolioCommit(repo), baseline), registration);
} finally {
	for (const [name, value] of savedEnv) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
console.log("✓ portfolio acceptance checks exact commits in disposable Git worktrees and rejects unsafe evidence");
