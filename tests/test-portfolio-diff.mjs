#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyPortfolioDiff } from "../agent/extensions/lib/portfolio-diff.ts";

const dir = mkdtempSync(join(tmpdir(), "portfolio diff & "));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
const git = (cwd, ...args) => run(cwd, args);
function run(cwd, args, input) {
	return execFileSync("git", ["-c", "user.name=Portfolio Test", "-c", "user.email=test@example.com",
		"-c", "core.hooksPath=" + join(dir, "no-hooks"), "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
	{ cwd, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}
function repo(name, format = "sha1") {
	const cwd = join(dir, name);
	mkdirSync(cwd);
	git(cwd, "init", `--object-format=${format}`);
	return cwd;
}
function commit(cwd, message) {
	git(cwd, "add", "-A");
	git(cwd, "commit", "--allow-empty", "-m", message);
	return git(cwd, "rev-parse", "HEAD");
}
function treeCommit(cwd, base, tree, message) {
	return git(cwd, "commit-tree", tree, "-p", base, "-m", message);
}

try {
	const cwd = repo("worker repo");
	const src = join(cwd, "src");
	mkdirSync(src);
	writeFileSync(join(src, "file.txt"), "base\n");
	writeFileSync(join(cwd, "outside.txt"), "rename me\n");
	const base = commit(cwd, "base");
	assert.equal(await verifyPortfolioDiff(cwd, base, base, []), undefined);

	writeFileSync(join(src, "file.txt"), "head\n");
	writeFileSync(join(src, "café & space.txt"), "literal filename\n");
	const head = commit(cwd, "inside directory claim");
	await verifyPortfolioDiff(cwd, base, head, ["src"]);
	await assert.rejects(verifyPortfolioDiff(cwd, base, head, []), /Read-only/);
	await assert.rejects(verifyPortfolioDiff(cwd, base, head, ["sr"]), /outside write claims/);
	await assert.rejects(verifyPortfolioDiff(cwd, base, head, ["src/file.txt"]), /outside write claims/);
	await assert.rejects(verifyPortfolioDiff(cwd, head, base, ["src"]), /ancestor/);
	for (const claim of ["", ".", "../src", "src//file.txt", "src/", "src\\file.txt", "C:/src", "/src", "src/..", "src/*", "SRC", "nul.txt"]) {
		await assert.rejects(verifyPortfolioDiff(cwd, base, head, [claim]), /canonical repo-relative/);
	}

	writeFileSync(join(src, "file.txt"), "later\n");
	const single = commit(cwd, "inside exact file claim");
	await verifyPortfolioDiff(cwd, head, single, ["src/file.txt"]);
	const empty = commit(cwd, "empty commit");
	await assert.rejects(verifyPortfolioDiff(cwd, single, empty, []), /original commit/);

	// A caller's dirty worktree/index are outside this commit-to-commit check.
	writeFileSync(join(cwd, "outside.txt"), "modified but not committed\n");
	git(cwd, "add", "outside.txt");
	const dirty = git(cwd, "status", "--porcelain=v1");
	await verifyPortfolioDiff(cwd, base, head, ["src"]);
	assert.equal(git(cwd, "status", "--porcelain=v1"), dirty);
	assert.equal(git(cwd, "rev-parse", "HEAD"), empty);
	git(cwd, "restore", "--staged", "--worktree", "outside.txt");

	// Neither the repository's rename detection nor its relative diff setting
	// may hide the outside end. Invoke from a subdirectory for the latter.
	git(cwd, "config", "diff.renames", "true");
	git(cwd, "config", "diff.relative", "true");
	renameSync(join(cwd, "outside.txt"), join(src, "moved.txt"));
	const moved = commit(cwd, "rename into scope");
	await assert.rejects(verifyPortfolioDiff(src, empty, moved, ["src"]), /outside\.txt/);
	await verifyPortfolioDiff(src, empty, moved, ["src", "outside.txt"]);

	mkdirSync(join(cwd, "src-other"));
	writeFileSync(join(cwd, "src-other", "file.txt"), "not inside src\n");
	const sibling = commit(cwd, "sibling directory");
	await assert.rejects(verifyPortfolioDiff(cwd, moved, sibling, ["src"]), /src-other\/file\.txt/);

	renameSync(join(src, "file.txt"), join(src, "File.txt"));
	// Explicitly re-add the new spelling under core.ignorecase.
	git(cwd, "rm", "--cached", "--", "src/file.txt");
	git(cwd, "add", "--", "src/File.txt");
	const caseOnly = commit(cwd, "case-only filename change");
	await assert.rejects(verifyPortfolioDiff(cwd, sibling, caseOnly, ["src/file.txt"]), /src\/File\.txt/);
	await verifyPortfolioDiff(cwd, sibling, caseOnly, ["src"]); // Both ends are covered.

	const checkout = join(dir, "linked checkout");
	git(cwd, "worktree", "add", "--detach", "--", checkout, head);
	await verifyPortfolioDiff(checkout, base, head, ["src"]);

	git(cwd, "tag", "-a", "annotated", "-m", "not a commit", base);
	const tag = git(cwd, "rev-parse", "annotated");
	const rootTree = git(cwd, "rev-parse", `${base}^{tree}`);
	const blob = git(cwd, "rev-parse", `${base}:outside.txt`);
	for (const oid of ["HEAD", base.slice(0, 12), `${base}^0`, `${base}\n`, base.toUpperCase(), "--all"]) {
		await assert.rejects(verifyPortfolioDiff(cwd, base, oid, ["src"]), /full Git object IDs/);
	}
	await assert.rejects(verifyPortfolioDiff(cwd, base, "0".repeat(64), ["src"]), /object format/);
	for (const oid of [tag, rootTree, blob, "0".repeat(40)]) {
		await assert.rejects(verifyPortfolioDiff(cwd, base, oid, ["src"]), /commit/);
	}
	const fakeOid = "1".repeat(40);
	git(cwd, "update-ref", `refs/heads/${fakeOid}`, head);
	await assert.rejects(verifyPortfolioDiff(cwd, base, fakeOid, ["src"]), /commit/);

	// Synthetic tree entries exercise Git's raw bytes independently of what the
	// platform's worktree APIs allow. Neither path is checked out.
	for (const [name, error] of [
		[Buffer.from("slash\\alias"), /invalid path/],
		[Buffer.from("device:NUL"), /invalid path/],
		[Buffer.from("CON.txt"), /invalid path/],
		[Buffer.from("line\nbreak.txt"), /invalid path/],
		[Buffer.from([0xff]), /not valid UTF-8/],
	]) {
		const sub = run(cwd, ["mktree", "-z"], Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), name, Buffer.from([0])]));
		const tree = run(cwd, ["mktree"], `100644 blob ${blob}\toutside.txt\n040000 tree ${sub}\tsrc\n`);
		await assert.rejects(verifyPortfolioDiff(cwd, base, treeCommit(cwd, base, tree, "raw path"), ["src"]), error);
	}
	const bomSub = run(cwd, ["mktree"], `100644 blob ${blob}\t\uFEFFsrc\n`);
	const bomCommit = treeCommit(cwd, base, bomSub, "BOM is part of path spelling");
	await assert.rejects(verifyPortfolioDiff(cwd, base, bomCommit, ["src", "outside.txt"]), /outside write claims/);

	// A large but in-scope diff must fail closed instead of checking only a prefix.
	const bulk = Array.from({ length: 34_000 }, (_, i) =>
		`100644 blob ${blob}\t${i.toString().padStart(5, "0")}${"x".repeat(245)}\n`).join("");
	const largeSub = run(cwd, ["mktree"], bulk);
	const largeTree = run(cwd, ["mktree"], `100644 blob ${blob}\toutside.txt\n040000 tree ${largeSub}\tsrc\n`);
	await assert.rejects(verifyPortfolioDiff(cwd, base, treeCommit(cwd, base, largeTree, "large diff"), ["src"]), /output limit exceeded/);

	// Repository diff configuration must not suppress a gitlink change.
	const gitlinkTree = run(cwd, ["mktree"], `160000 commit ${base}\tmodule\n`);
	const gitlinkBase = treeCommit(cwd, base, gitlinkTree, "gitlink base");
	const updatedLink = run(cwd, ["mktree"], `160000 commit ${head}\tmodule\n`);
	const gitlinkHead = treeCommit(cwd, gitlinkBase, updatedLink, "gitlink head");
	git(cwd, "config", "diff.ignoreSubmodules", "all");
	await assert.rejects(verifyPortfolioDiff(cwd, gitlinkBase, gitlinkHead, ["src"]), /module/);

	const cleanChild = treeCommit(cwd, base, rootTree, "same tree as base");
	git(cwd, "replace", moved, cleanChild);
	await assert.rejects(verifyPortfolioDiff(cwd, base, moved, ["src"]), /outside\.txt/);
	const unrelated = git(cwd, "commit-tree", rootTree, "-m", "unrelated root");
	writeFileSync(join(cwd, ".git", "info", "grafts"), `${unrelated} ${base}\n`);
	assert.equal(git(cwd, "merge-base", base, unrelated), base);
	await assert.rejects(verifyPortfolioDiff(cwd, base, unrelated, ["src"]), /ancestor/);

	const other = repo("other repo");
	const foreign = commit(other, "foreign root");
	const overrides = {
		GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other, GIT_OBJECT_DIRECTORY: join(other, ".git", "objects"),
		GIT_ALTERNATE_OBJECT_DIRECTORIES: join(other, ".git", "objects"),
		GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "diff.relative", GIT_CONFIG_VALUE_0: "true",
	};
	const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
	try {
		Object.assign(process.env, overrides);
		await verifyPortfolioDiff(cwd, base, head, ["src"]);
		await assert.rejects(verifyPortfolioDiff(cwd, foreign, foreign, []), /commit in this repository/);
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}

	const sha256 = repo("sha256 repo", "sha256");
	const longBase = commit(sha256, "sha256 base");
	writeFileSync(join(sha256, "write.txt"), "sha256 change\n");
	const longHead = commit(sha256, "sha256 head");
	await verifyPortfolioDiff(sha256, longBase, longHead, ["write.txt"]);
} finally {
	rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
console.log("✓ portfolio diff ancestry, exact objects, claim boundaries, raw paths, and Git environment isolation");
