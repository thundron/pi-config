import { execFile } from "node:child_process";
import { TextDecoder } from "node:util";

const GIT_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_BYTES = 8 * 1024 * 1024; // Per stream, per invocation.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function git(cwd: string, env: NodeJS.ProcessEnv, label: string, ...args: string[]): Promise<Buffer> {
	return new Promise((ok, fail) => {
		const child = execFile("git", ["--no-pager", "--no-optional-locks", "--no-replace-objects",
			"-c", "core.commitGraph=false", ...args], {
			cwd, env, encoding: "buffer", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_OUTPUT_BYTES,
			killSignal: "SIGKILL", windowsHide: true, shell: false,
		}, (error, stdout, stderr) => {
			if (!error) return ok(stdout);
			const reason = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output limit exceeded"
				: error.killed ? `timed out after ${GIT_TIMEOUT_MS} ms`
				: `exit/spawn status ${error.code ?? error.signal}`;
			const detail = stderr.subarray(0, 2048).toString().trim();
			fail(new Error(`${label}: ${reason}${detail ? `: ${JSON.stringify(detail)}` : ""}`));
		});
		child.stdin?.end();
	});
}

function portablePath(path: string): boolean {
	// Never interpret Git output as OS paths. Reject spellings that can acquire
	// a different meaning on Windows (e.g. ADS, DOS devices, and trailing dots).
	return !/[<>:"\\|?*\x00-\x1f\x7f]/.test(path) && path.split("/").every((part) =>
		part && !/[. ]$/.test(part) && !/^(?:\.git|git~1)$/i.test(part)
		&& !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part));
}

/** Check the net committed tree delta, not the worktree or intermediate commits. */
export async function verifyPortfolioDiff(cwd: string, base: string, head: string, claims: readonly string[]): Promise<void> {
	for (const oid of [base, head]) {
		if (typeof oid !== "string" || (oid.length !== 40 && oid.length !== 64) || /[^0-9a-f]/.test(oid)) {
			throw new Error("Portfolio diff requires full Git object IDs");
		}
	}
	const canonical = [...claims];
	for (const claim of canonical) {
		// These are the already-canonical claims emitted by the portfolio planner.
		if (typeof claim !== "string" || claim.length > 512 || !portablePath(claim)
			|| !claim.split("/").every((part) => /^[a-z0-9_.-]*[a-z0-9_-]$/.test(part))) {
			throw new Error("Portfolio diff requires canonical repo-relative write claims");
		}
	}

	// Run every command against the repository discovered at cwd, even when Pi
	// was launched with Git's local environment set (including config injection).
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
	env.GIT_GRAFT_FILE = process.platform === "win32" ? "NUL" : "/dev/null";
	env.GIT_NO_LAZY_FETCH = "1";
	env.GIT_ALLOW_PROTOCOL = ""; // Older Git does not understand GIT_NO_LAZY_FETCH.
	env.GIT_TERMINAL_PROMPT = "0";
	const format = (await git(cwd, env, "Cannot determine portfolio repository object format",
		"rev-parse", "--show-object-format")).toString();
	const length = format === "sha1\n" ? 40 : format === "sha256\n" ? 64 : 0;
	if (base.length !== length || head.length !== length) {
		throw new Error("Portfolio diff object IDs must match the repository object format");
	}
	for (const oid of new Set([base, head])) {
		const resolved = await git(cwd, env, "Portfolio diff object is not a commit in this repository",
			"rev-parse", "--verify", "--end-of-options", `${oid}^{commit}`);
		// Reject tag peeling (and refs with full-looking object names).
		if (!resolved.equals(Buffer.from(`${oid}\n`))) {
			throw new Error("Portfolio diff requires exact commit object IDs");
		}
	}
	if (base === head) return;
	await git(cwd, env, "Portfolio diff could not verify that base is an ancestor of head", "merge-base", "--is-ancestor", base, head);
	if (canonical.length === 0) throw new Error("Read-only portfolio work must keep the original commit");

	const paths = await git(cwd, env, "Cannot read portfolio diff", "diff", "--name-only", "-z", "--no-renames",
		"--no-relative", "--ignore-submodules=none", "--no-ext-diff", "--no-textconv", base, head, "--");
	for (let offset = 0; offset < paths.length;) {
		const end = paths.indexOf(0, offset);
		if (end < 0) throw new Error("Portfolio diff path list is not NUL terminated");
		let path: string;
		try {
			path = UTF8.decode(paths.subarray(offset, end));
		} catch {
			throw new Error("Portfolio diff contains a path that is not valid UTF-8");
		}
		const describe = () => JSON.stringify(path.length > 512 ? `${path.slice(0, 512)}…` : path);
		if (!portablePath(path)) throw new Error(`Portfolio diff contains an invalid path: ${describe()}`);
		// A case-only mismatch never gains access, even on a case-insensitive
		// worktree. A directory claim still covers both children of a rename.
		if (!canonical.some((claim) => path === claim || path.startsWith(`${claim}/`))) {
			throw new Error(`Portfolio diff path is outside write claims: ${describe()}`);
		}
		offset = end + 1;
	}
}
