#!/usr/bin/env node
// Strict MC/DC test suite for bin/pi-wrapper-policy.cjs.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const policy = require("../bin/pi-wrapper-policy.cjs");

// ── 1. inspectCliArgs ────────────────────────────────────────────────────────

assert.deepEqual(policy.inspectCliArgs([]), {
	isMeta: false,
	isRpc: false,
	isPrint: false,
	hasOwnPrompt: false,
	hasPromptInput: false,
});

// Meta subcommands at argv[0]
assert.equal(policy.inspectCliArgs(["update"]).isMeta, true);
assert.equal(policy.inspectCliArgs(["config"]).isMeta, true);
assert.equal(policy.inspectCliArgs(["--continue"]).isMeta, false);

// Meta flags anywhere before `--`
assert.equal(policy.inspectCliArgs(["--continue", "--version"]).isMeta, true);
assert.equal(policy.inspectCliArgs(["--export", "out.html"]).isMeta, true);
assert.equal(policy.inspectCliArgs(["--export", "out.html"]).hasPromptInput, false);

// `--` terminator with and without trailing prompt args
assert.deepEqual(policy.inspectCliArgs(["--"]), {
	isMeta: false,
	isRpc: false,
	isPrint: false,
	hasOwnPrompt: false,
	hasPromptInput: false,
});
assert.deepEqual(policy.inspectCliArgs(["--", "--version"]), {
	isMeta: false,
	isRpc: false,
	isPrint: false,
	hasOwnPrompt: false,
	hasPromptInput: true,
});

// --system-prompt and --system-prompt-file
assert.equal(policy.inspectCliArgs(["--system-prompt", "custom"]).hasOwnPrompt, true);
assert.equal(policy.inspectCliArgs(["--system-prompt", "custom"]).hasPromptInput, false);
assert.equal(policy.inspectCliArgs(["--system-prompt-file", "p.txt"]).hasOwnPrompt, true);

// -p / --print next-arg vectors:
//   next !== undefined && !next.startsWith("@") && (!next.startsWith("-") || next.startsWith("---"))
assert.deepEqual(policy.inspectCliArgs(["-p"]), {
	isMeta: false, isRpc: false, isPrint: true, hasOwnPrompt: false, hasPromptInput: false,
});
assert.deepEqual(policy.inspectCliArgs(["-p", "@notes.md"]), {
	isMeta: false, isRpc: false, isPrint: true, hasOwnPrompt: false, hasPromptInput: true,
});
assert.deepEqual(policy.inspectCliArgs(["-p", "--no-session"]), {
	isMeta: false, isRpc: false, isPrint: true, hasOwnPrompt: false, hasPromptInput: false,
});
assert.deepEqual(policy.inspectCliArgs(["--print", "---heading"]), {
	isMeta: false, isRpc: false, isPrint: true, hasOwnPrompt: false, hasPromptInput: true,
});
assert.deepEqual(policy.inspectCliArgs(["--print", "summarize this"]), {
	isMeta: false, isRpc: false, isPrint: true, hasOwnPrompt: false, hasPromptInput: true,
});

// --mode vectors: missing, flag, rpc, json, text, invalid
assert.deepEqual(policy.inspectCliArgs(["--mode"]), {
	isMeta: false, isRpc: false, isPrint: false, hasOwnPrompt: false, hasPromptInput: false,
});
assert.deepEqual(policy.inspectCliArgs(["--mode", "-p"]), {
	isMeta: false, isRpc: false, isPrint: true, hasOwnPrompt: false, hasPromptInput: false,
});
assert.deepEqual(policy.inspectCliArgs(["--mode", "rpc"]), {
	isMeta: false, isRpc: true, isPrint: false, hasOwnPrompt: false, hasPromptInput: false,
});
assert.deepEqual(policy.inspectCliArgs(["--mode", "json"]), {
	isMeta: false, isRpc: false, isPrint: true, hasOwnPrompt: false, hasPromptInput: false,
});
assert.deepEqual(policy.inspectCliArgs(["--mode", "text"]), {
	isMeta: false, isRpc: false, isPrint: true, hasOwnPrompt: false, hasPromptInput: false,
});
assert.deepEqual(policy.inspectCliArgs(["--mode", "other"]), {
	isMeta: false, isRpc: false, isPrint: false, hasOwnPrompt: false, hasPromptInput: false,
});

// Value flags with and without trailing value
assert.equal(policy.inspectCliArgs(["--model", "gpt-6.2-sol"]).hasPromptInput, false);
assert.equal(policy.inspectCliArgs(["--model"]).hasPromptInput, false);

// Positional message, @file, and unknown short flag
assert.equal(policy.inspectCliArgs(["@README.md"]).hasPromptInput, true);
assert.equal(policy.inspectCliArgs(["hello"]).hasPromptInput, true);
assert.equal(policy.inspectCliArgs(["-x"]).hasPromptInput, false);

// ── 2. shouldBypassPromptHook (T---, FT--, FFT-, FFFT, FFFF) ─────────────────

const normalArgs = policy.inspectCliArgs(["--continue"]);
const metaArgs = policy.inspectCliArgs(["--version"]);
const ownPromptArgs = policy.inspectCliArgs(["--system-prompt", "x"]);

assert.equal(policy.shouldBypassPromptHook({ args: normalArgs, noSpoof: true, promptFileExists: true }), true);
assert.equal(policy.shouldBypassPromptHook({ args: metaArgs, noSpoof: false, promptFileExists: true }), true);
assert.equal(policy.shouldBypassPromptHook({ args: ownPromptArgs, noSpoof: false, promptFileExists: true }), true);
assert.equal(policy.shouldBypassPromptHook({ args: normalArgs, noSpoof: false, promptFileExists: false }), true);
assert.equal(policy.shouldBypassPromptHook({ args: normalArgs, noSpoof: false, promptFileExists: true }), false);

// ── 3. classifyStdinHandle (T--, FT-, FFT, FFF) ──────────────────────────────

assert.equal(policy.classifyStdinHandle({ isTTY: true, isFile: false, isCharDevice: false }), "tty");
assert.equal(policy.classifyStdinHandle({ isTTY: false, isFile: true, isCharDevice: false }), "eof-bounded");
assert.equal(policy.classifyStdinHandle({ isTTY: false, isFile: false, isCharDevice: true }), "eof-bounded");
assert.equal(policy.classifyStdinHandle({ isTTY: false, isFile: false, isCharDevice: false }), "pipe-or-socket");

// ── 4. parseStdinGraceMs ─────────────────────────────────────────────────────

assert.equal(policy.parseStdinGraceMs(undefined), policy.DEFAULT_STDIN_GRACE_MS);
assert.equal(policy.parseStdinGraceMs(""), policy.DEFAULT_STDIN_GRACE_MS);
assert.equal(policy.parseStdinGraceMs("not-a-number"), policy.DEFAULT_STDIN_GRACE_MS);
assert.equal(policy.parseStdinGraceMs(String(policy.MIN_STDIN_GRACE_MS - 1)), policy.DEFAULT_STDIN_GRACE_MS);
assert.equal(policy.parseStdinGraceMs(String(policy.MAX_STDIN_GRACE_MS + 1)), policy.DEFAULT_STDIN_GRACE_MS);
assert.equal(policy.parseStdinGraceMs("125.9"), 125);

// ── 5. decideInitialStdinStrategy ────────────────────────────────────────────

const rpcArgs = policy.inspectCliArgs(["--mode", "rpc"]);

assert.equal(policy.decideInitialStdinStrategy({ stdinKind: "pipe-or-socket", args: metaArgs, waitForStdin: false }), "passthrough");
assert.equal(policy.decideInitialStdinStrategy({ stdinKind: "pipe-or-socket", args: rpcArgs, waitForStdin: false }), "passthrough");
assert.equal(policy.decideInitialStdinStrategy({ stdinKind: "pipe-or-socket", args: normalArgs, waitForStdin: true }), "passthrough");
assert.equal(policy.decideInitialStdinStrategy({ stdinKind: "tty", args: normalArgs, waitForStdin: false }), "passthrough");
assert.equal(policy.decideInitialStdinStrategy({ stdinKind: "eof-bounded", args: normalArgs, waitForStdin: false }), "passthrough");
assert.equal(policy.decideInitialStdinStrategy({ stdinKind: "pipe-or-socket", args: normalArgs, waitForStdin: false }), "probe-pipe");

// ── 6. decideAfterPipeProbe (T---, FT--, FFT-, FFFT, FFFF) ───────────────────

const printOnlyArgs = policy.inspectCliArgs(["-p"]);
const promptOnlyArgs = policy.inspectCliArgs(["hello"]);

assert.equal(policy.decideAfterPipeProbe({ receivedData: true, ended: false, args: normalArgs }), "forward-buffered");
assert.equal(policy.decideAfterPipeProbe({ receivedData: false, ended: true, args: normalArgs }), "detach-eof");
assert.equal(policy.decideAfterPipeProbe({ receivedData: false, ended: false, args: printOnlyArgs }), "detach-eof");
assert.equal(policy.decideAfterPipeProbe({ receivedData: false, ended: false, args: promptOnlyArgs }), "detach-eof");
assert.equal(policy.decideAfterPipeProbe({ receivedData: false, ended: false, args: normalArgs }), "fail-no-tty");

// ── 7. isValidManagedVersion ─────────────────────────────────────────────────

assert.equal(policy.isValidManagedVersion(""), false);
assert.equal(policy.isValidManagedVersion("."), false);
assert.equal(policy.isValidManagedVersion(".."), false);
assert.equal(policy.isValidManagedVersion("1.8/0"), false);
assert.equal(policy.isValidManagedVersion("1.8.0-rc.1+42"), true);

// ── 8. resolveManagedCliPath ─────────────────────────────────────────────────

const root = path.resolve(path.sep, "pi-root");
const launcherPath = path.join(root, "bin", "pi-launcher.js");
const installRoot = path.join(root, "install");
const currentFile = path.join(installRoot, "current-version");
const pkgDir = path.join(installRoot, "releases", "1.8.0", "node_modules", "@earendil-works", "pi-coding-agent");
const pkgJson = path.join(pkgDir, "package.json");
const cliPath = path.join(pkgDir, "dist", "cli.js");

function makeDeps(files, fileFlags = new Set()) {
	return {
		existsSync: (p) => Object.prototype.hasOwnProperty.call(files, p),
		readFileSync: (p) => files[p],
		isFileSync: (p) => fileFlags.has(p),
	};
}

// Non-launcher basename
assert.equal(policy.resolveManagedCliPath(path.join(root, "bin", "cli.js"), makeDeps({})), undefined);
// Missing current-version
assert.equal(policy.resolveManagedCliPath(launcherPath, makeDeps({})), undefined);
// Invalid current-version
assert.equal(policy.resolveManagedCliPath(launcherPath, makeDeps({ [currentFile]: "../evil\n" })), undefined);
// Missing package.json
assert.equal(policy.resolveManagedCliPath(launcherPath, makeDeps({ [currentFile]: "1.8.0\n" })), undefined);
// Malformed JSON
assert.equal(
	policy.resolveManagedCliPath(launcherPath, makeDeps({ [currentFile]: "1.8.0", [pkgJson]: "{bad" })),
	undefined,
);
// Non-object JSON (null and primitive)
assert.equal(
	policy.resolveManagedCliPath(launcherPath, makeDeps({ [currentFile]: "1.8.0", [pkgJson]: "null" })),
	undefined,
);
assert.equal(
	policy.resolveManagedCliPath(launcherPath, makeDeps({ [currentFile]: "1.8.0", [pkgJson]: "42" })),
	undefined,
);
// Missing/invalid bin shapes
assert.equal(
	policy.resolveManagedCliPath(launcherPath, makeDeps({ [currentFile]: "1.8.0", [pkgJson]: JSON.stringify({}) })),
	undefined,
);
assert.equal(
	policy.resolveManagedCliPath(launcherPath, makeDeps({ [currentFile]: "1.8.0", [pkgJson]: JSON.stringify({ bin: 123 }) })),
	undefined,
);
assert.equal(
	policy.resolveManagedCliPath(launcherPath, makeDeps({ [currentFile]: "1.8.0", [pkgJson]: JSON.stringify({ bin: { pi: 9 } }) })),
	undefined,
);
assert.equal(
	policy.resolveManagedCliPath(launcherPath, makeDeps({ [currentFile]: "1.8.0", [pkgJson]: JSON.stringify({ bin: "" }) })),
	undefined,
);
// Path traversal & absolute escape & non-file target
assert.equal(
	policy.resolveManagedCliPath(
		launcherPath,
		makeDeps({ [currentFile]: "1.8.0", [pkgJson]: JSON.stringify({ bin: "../../escape.js" }) }, new Set([path.resolve(pkgDir, "../../escape.js")])),
	),
	undefined,
);
const absEscape = process.platform === "win32" ? "Z:\\other\\cli.js" : "/tmp/other-cli.js";
assert.equal(
	policy.resolveManagedCliPath(
		launcherPath,
		makeDeps({ [currentFile]: "1.8.0", [pkgJson]: JSON.stringify({ bin: absEscape }) }, new Set([absEscape])),
	),
	undefined,
);
assert.equal(
	policy.resolveManagedCliPath(
		launcherPath,
		makeDeps({ [currentFile]: "1.8.0", [pkgJson]: JSON.stringify({ bin: "dist/cli.js" }) }, new Set()),
	),
	undefined,
);
// Valid string bin and valid object bin
assert.deepEqual(
	policy.resolveManagedCliPath(
		launcherPath,
		makeDeps({ [currentFile]: "1.8.0\n", [pkgJson]: JSON.stringify({ bin: "dist/cli.js" }) }, new Set([cliPath])),
	),
	{ cliPath, installRoot },
);
assert.deepEqual(
	policy.resolveManagedCliPath(
		launcherPath,
		makeDeps({ [currentFile]: "1.8.0", [pkgJson]: JSON.stringify({ bin: { pi: "dist/cli.js" } }) }, new Set([cliPath])),
	),
	{ cliPath, installRoot },
);

// ── 9. isSubagentCliInvocation & resolveCliHintMode ──────────────────────────

assert.equal(policy.isSubagentCliInvocation([]), false);
assert.equal(policy.isSubagentCliInvocation(["--help"]), false);
assert.equal(policy.isSubagentCliInvocation(["subagent", "models"]), true);

assert.equal(policy.resolveCliHintMode([]), undefined);
assert.equal(policy.resolveCliHintMode(["mcp", "--help"]), undefined);
assert.equal(policy.resolveCliHintMode(["--", "--list-models"]), undefined);
assert.deepEqual(policy.resolveCliHintMode(["--list-models"]), { kind: "list-models", filter: undefined });
assert.deepEqual(policy.resolveCliHintMode(["--list-models", "anthropic"]), { kind: "list-models", filter: "anthropic" });
assert.deepEqual(policy.resolveCliHintMode(["--list-models", "--offline"]), { kind: "list-models", filter: undefined });
assert.deepEqual(policy.resolveCliHintMode(["--list-models", "@file.txt"]), { kind: "list-models", filter: undefined });
assert.deepEqual(policy.resolveCliHintMode(["--help"]), { kind: "help" });
assert.deepEqual(policy.resolveCliHintMode(["--model", "gpt-6.2-sol", "-h"]), { kind: "help" });
assert.equal(policy.resolveCliHintMode(["--model"]), undefined);
assert.equal(policy.resolveCliHintMode(["--continue"]), undefined);

// ── 10. isSelfWrapperCandidate ───────────────────────────────────────────────

{
	const repoBin = path.resolve(path.sep, "repo", "bin");
	const localBin = path.resolve(path.sep, "home", "user", ".local", "bin");
	const brewBin = path.resolve(path.sep, "opt", "homebrew", "bin");
	const brewCellar = path.resolve(path.sep, "opt", "homebrew", "Cellar", "pi", "bin");
	const otherDir = path.resolve(path.sep, "other", "bin");

	const selfFile = path.join(repoBin, "pi-wrapper.cjs");
	const symlinkPi = path.join(localBin, "pi");
	const repoPi = path.join(repoBin, "pi");
	const localWrapper = path.join(localBin, "pi-wrapper.cjs");
	const localPiHardlink = path.join(localBin, "pi.cmd");
	const brewPi = path.join(brewBin, "pi");
	const brewTarget = path.join(brewCellar, "pi");
	const otherPi = path.join(otherDir, "pi");
	const otherWrapper = path.join(otherDir, "pi-wrapper.cjs");

	function makeFsDeps(realMap, existing = new Set(), caseInsensitive = false, statMap = undefined) {
		return {
			caseInsensitive,
			existsSync: (p) => existing.has(p),
			realpathSync: (p) => {
				if (Object.prototype.hasOwnProperty.call(realMap, p)) return realMap[p];
				throw new Error(`ENOENT: ${p}`);
			},
			statSync: statMap === undefined
				? undefined
				: (p) => {
					if (Object.prototype.hasOwnProperty.call(statMap, p)) return statMap[p];
					throw new Error(`ENOENT stat: ${p}`);
				},
		};
	}

	// Direct self file match (exact + case-insensitive)
	assert.equal(
		policy.isSelfWrapperCandidate(selfFile, selfFile, makeFsDeps({ [selfFile]: selfFile }, new Set(), false)),
		true,
	);
	assert.equal(
		policy.isSelfWrapperCandidate(
			selfFile.toUpperCase(),
			selfFile,
			makeFsDeps({ [selfFile.toUpperCase()]: selfFile.toUpperCase(), [selfFile]: selfFile }, new Set(), true),
		),
		true,
	);
	assert.equal(
		policy.isSelfWrapperCandidate(
			selfFile.toUpperCase(),
			selfFile,
			makeFsDeps({ [selfFile.toUpperCase()]: selfFile.toUpperCase(), [selfFile]: selfFile }, new Set(), false),
		),
		false,
	);

	// Same directory candidate (canonicalPath falls back to path.resolve when realpath throws)
	assert.equal(
		policy.isSelfWrapperCandidate(repoPi, selfFile, makeFsDeps({}, new Set(), false)),
		true,
	);

	// Symlink ~/.local/bin/pi -> <repo>/bin/pi while selfFile is <repo>/bin/pi-wrapper.cjs:
	// dirname(candidate) != dirname(selfFile), but dirname(realpath(candidate)) === dirname(realpath(selfFile)).
	assert.equal(
		policy.isSelfWrapperCandidate(
			symlinkPi,
			selfFile,
			makeFsDeps({ [symlinkPi]: repoPi, [selfFile]: selfFile, [localBin]: localBin, [repoBin]: repoBin }, new Set(), false),
		),
		true,
	);

	// Mixed install: ~/.local/bin/pi.cmd is a hard link/copy (realpath stays in ~/.local/bin)
	// while ~/.local/bin/pi-wrapper.cjs is a symlink into <repo>/bin/pi-wrapper.cjs.
	assert.equal(
		policy.isSelfWrapperCandidate(
			localPiHardlink,
			selfFile,
			makeFsDeps(
				{ [localPiHardlink]: localPiHardlink, [selfFile]: selfFile, [localWrapper]: selfFile },
				new Set([localWrapper]),
				true,
			),
		),
		true,
	);

	// NTFS/POSIX hard-link install: realpath differs, but sibling pi-wrapper.cjs shares (dev, ino) with selfFile.
	assert.equal(
		policy.isSelfWrapperCandidate(
			localPiHardlink,
			selfFile,
			makeFsDeps(
				{ [localPiHardlink]: localPiHardlink, [selfFile]: selfFile, [localWrapper]: localWrapper },
				new Set([localWrapper]),
				true,
				{ [localWrapper]: { dev: 7n, ino: 999n }, [selfFile]: { dev: 7n, ino: 999n } },
			),
		),
		true,
	);
	// Hard-link check negative vectors: zero ino, different dev, different ino, and throwing statSync
	assert.equal(
		policy.isSelfWrapperCandidate(
			localPiHardlink,
			selfFile,
			makeFsDeps(
				{ [localPiHardlink]: localPiHardlink, [selfFile]: selfFile, [localWrapper]: localWrapper },
				new Set([localWrapper]),
				true,
				{ [localWrapper]: { dev: 7n, ino: 0n }, [selfFile]: { dev: 7n, ino: 0n } },
			),
		),
		false,
	);
	assert.equal(
		policy.isSelfWrapperCandidate(
			localPiHardlink,
			selfFile,
			makeFsDeps(
				{ [localPiHardlink]: localPiHardlink, [selfFile]: selfFile, [localWrapper]: localWrapper },
				new Set([localWrapper]),
				true,
				{ [localWrapper]: { dev: 8n, ino: 999n }, [selfFile]: { dev: 7n, ino: 999n } },
			),
		),
		false,
	);
	assert.equal(
		policy.isSelfWrapperCandidate(
			localPiHardlink,
			selfFile,
			makeFsDeps(
				{ [localPiHardlink]: localPiHardlink, [selfFile]: selfFile, [localWrapper]: localWrapper },
				new Set([localWrapper]),
				true,
				{ [localWrapper]: { dev: 7n, ino: 1000n }, [selfFile]: { dev: 7n, ino: 999n } },
			),
		),
		false,
	);
	assert.equal(
		policy.isSelfWrapperCandidate(
			localPiHardlink,
			selfFile,
			makeFsDeps(
				{ [localPiHardlink]: localPiHardlink, [selfFile]: selfFile, [localWrapper]: localWrapper },
				new Set([localWrapper]),
				true,
				{},
			),
		),
		false,
	);

	// Unrelated directory that happens to contain a different pi-wrapper.cjs
	assert.equal(
		policy.isSelfWrapperCandidate(
			otherPi,
			selfFile,
			makeFsDeps(
				{ [otherPi]: otherPi, [selfFile]: selfFile, [otherWrapper]: otherWrapper },
				new Set([otherWrapper]),
				false,
			),
		),
		false,
	);

	// Real Homebrew / external symlink pi -> Cellar/pi must NOT be treated as self
	assert.equal(
		policy.isSelfWrapperCandidate(
			brewPi,
			selfFile,
			makeFsDeps({ [brewPi]: brewTarget, [selfFile]: selfFile, [brewBin]: brewBin, [repoBin]: repoBin }, new Set(), false),
		),
		false,
	);
}

// ── 11. parseWrapperHops ─────────────────────────────────────────────────────

assert.equal(policy.parseWrapperHops(undefined), 0);
assert.equal(policy.parseWrapperHops(""), 0);
assert.equal(policy.parseWrapperHops("abc"), 0);
assert.equal(policy.parseWrapperHops("1.5"), 0);
assert.equal(policy.parseWrapperHops("-1"), 0);
assert.equal(policy.parseWrapperHops("0"), 0);
assert.equal(policy.parseWrapperHops("3"), 3);

// ── 12. formatDetachedStdinError ─────────────────────────────────────────────

const msg = policy.formatDetachedStdinError();
assert.match(msg, /stdin is not a TTY/);
assert.match(msg, /PI_STDIN_WAIT=1/);

console.log("✓ pi-wrapper-policy MC/DC vectors passed");
