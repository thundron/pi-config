import { execFile } from "node:child_process";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export type AcceptanceEvidence = { revision: number; commit: string; check: string };

const GIT_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_BYTES = 8 * 1024 * 1024;
const CHECK_TIMEOUT_MS = 10_000;
const CHECK_OUTPUT_BYTES = 64 * 1024; // Per stream.
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function run(file: string, args: string[], cwd: string, label: string, timeout: number, maxBuffer: number): Promise<string> {
	// Use the repository at cwd even if Pi was launched with Git's local environment
	// set. Do not let Node preload code or resolve global modules via NODE_PATH.
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:GIT_|NODE_)/i.test(name)));
	return new Promise((ok, fail) => {
		const child = execFile(file, args, { cwd, env, timeout, maxBuffer, killSignal: "SIGKILL", windowsHide: true, shell: false },
			(error, stdout, stderr) => {
				if (!error) return ok(stdout);
				const reason = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output limit exceeded"
					: error.killed ? `timed out after ${timeout} ms`
					: error.signal ? `killed by ${error.signal}` : `exit/spawn status ${error.code}`;
				const detail = (stderr || stdout).trim().slice(0, 2048);
				fail(new Error(`${label}: ${reason}${detail ? `: ${JSON.stringify(detail)}` : ""}`));
			});
		child.stdin?.end();
	});
}

function git(cwd: string, ...args: string[]): Promise<string> {
	return run("git", ["--no-optional-locks", "--no-replace-objects",
		"-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], cwd,
		`Git ${args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? "command"} failed`, GIT_TIMEOUT_MS, GIT_OUTPUT_BYTES);
}

async function head(cwd: string): Promise<string> {
	const commit = (await git(cwd, "rev-parse", "--verify", "HEAD^{commit}")).trim();
	if (!OBJECT_ID.test(commit)) throw new Error("Git did not resolve HEAD to an exact commit");
	return commit;
}

/** Resolve a clean working tree's exact HEAD. Ignored untracked files do not count. */
export async function portfolioCommit(cwd: string): Promise<string> {
	cwd = resolve(cwd);
	const commit = await head(cwd);
	// Status alone can hide modifications behind these index flags (including sparse checkout).
	const index = await git(cwd, "ls-files", "--full-name", "-v", "-z", "--", ":/");
	if (index.split("\0").some((entry) => /^[Sa-z] /.test(entry))) {
		throw new Error("Portfolio acceptance cannot verify a Git index with skip-worktree or assume-unchanged paths");
	}
	if (await git(cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none")) {
		throw new Error("Portfolio acceptance requires a clean Git worktree (tracked or untracked changes found)");
	}
	if (await head(cwd) !== commit) throw new Error("Portfolio acceptance baseline changed while checking HEAD");
	return commit;
}

function validateCheck(check: string): void {
	if (typeof check !== "string" || !/\.(?:mjs|cjs)$/.test(check) || /[\\:\x00-\x1f\x7f]/.test(check)
		|| check.split("/").some((part) => !part || /[. ]$/.test(part)
			|| /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part))) {
		throw new Error("Portfolio acceptance check must be a repo-relative .mjs or .cjs path using forward slashes");
	}
}

async function scriptBlob(cwd: string, commit: string, check: string): Promise<string> {
	const entry = await git(cwd, "--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", check);
	const match = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry);
	if (!match || !OBJECT_ID.test(match[1]!) || entry.slice(match[0].length) !== `${check}\0`) {
		throw new Error("Portfolio acceptance check must be a committed regular non-symlink script at the requested path");
	}
	return match[1]!;
}

/**
 * Run an operator-selected, trusted script. The checkout isolates working files,
 * not the process: it still has access to the machine, network, and shared Git
 * metadata. No dependencies or submodules are installed. Git config/filters
 * are trusted; if checkout rewrites the entry script (e.g. CRLF), reject it.
 * Limits apply to the direct child and captured output, not its descendants.
 * A baseline recheck detects drift but cannot lock the caller's worktree.
 */
export async function runPortfolioAcceptance(cwd: string, revision: number, check: string): Promise<AcceptanceEvidence> {
	if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid portfolio acceptance revision");
	validateCheck(check);
	cwd = resolve(cwd);
	const commit = await portfolioCommit(cwd);
	const blob = await scriptBlob(cwd, commit, check);
	const temp = resolve(await mkdtemp(join(tmpdir(), "pi-portfolio-acceptance-")));
	const checkout = join(temp, "checkout");
	let added = false;
	let primary: unknown;
	try {
		await git(cwd, "-c", `core.hooksPath=${join(temp, "no-hooks")}`, "-c", "core.autocrlf=false",
			"-c", "core.sparseCheckout=false", "-c", "submodule.recurse=false",
			"worktree", "add", "--detach", "--", checkout, commit);
		added = true;
		if (await portfolioCommit(checkout) !== commit) throw new Error("Portfolio acceptance checkout did not match the captured commit");
		const script = join(checkout, check);
		const within = relative(await realpath(checkout), await realpath(script));
		if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within) || !(await lstat(script)).isFile()) {
			throw new Error("Portfolio acceptance check is not a regular file inside the checkout");
		}
		if ((await git(checkout, "hash-object", "--no-filters", "--", script)).trim() !== blob) {
			throw new Error("Portfolio acceptance check bytes differ from the committed script");
		}
		await run(process.execPath, ["--", script], checkout, "Portfolio acceptance check failed", CHECK_TIMEOUT_MS, CHECK_OUTPUT_BYTES);
	} catch (error) {
		primary = error;
		throw error;
	} finally {
		const cleanupErrors: unknown[] = [];
		try {
			// This checkout lives in our private temp directory. Remove files with
			// Node, which unlinks junctions instead of letting Git traverse them.
			await rm(checkout, { recursive: true, force: true, maxRetries: 3 });
		} catch (error) {
			cleanupErrors.push(error);
		}
		if (cleanupErrors.length === 0) {
			try {
				// Git now only unregisters the absent checkout, including partial adds.
				await git(cwd, "worktree", "remove", "--force", "--force", "--", checkout);
			} catch (error) {
				if (added) {
					cleanupErrors.push(error);
				} else {
					try {
						const trees = await git(cwd, "worktree", "list", "--porcelain", "-z");
						if (trees.split("\0").some((line) => line.startsWith("worktree ")
							&& relative(checkout, line.slice("worktree ".length)) === "")) cleanupErrors.push(error);
					} catch (listingError) {
						cleanupErrors.push(error, listingError);
					}
				}
			}
		}
		if (cleanupErrors.length === 0) {
			try {
				await rm(temp, { recursive: true, force: true, maxRetries: 3 });
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		if (cleanupErrors.length) {
			throw new AggregateError(primary ? [primary, ...cleanupErrors] : cleanupErrors, "Portfolio acceptance checkout cleanup failed");
		}
	}
	if (await portfolioCommit(cwd) !== commit) throw new Error("Portfolio acceptance baseline changed while running the check");
	return { revision, commit, check };
}
