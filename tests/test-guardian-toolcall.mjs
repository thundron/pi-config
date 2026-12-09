#!/usr/bin/env node
/**
 * Integration test for guardian.ts's tool_call execpolicy enforcement.
 *
 * Loads the actual extension via dynamic import (so we exercise the real
 * registered handler, not a duplicated copy of the rule list) and feeds
 * it synthetic BashToolCallEvent objects. Asserts that:
 *   - Forbidden commands return { block: true, reason: ... }
 *   - Allowed commands return undefined (= pass through)
 *   - Outside-subagent context relaxes the sub-agent-only rules
 *     (e.g. `git push` is allowed outside a sub-agent)
 *   - Chained commands (`a && b`) check every segment
 *
 * Complements `test-execpolicy.mjs` (which tests the rule list in
 * isolation via a duplicated tokenizer copy). This file tests the
 * actual extension's tool_call hook end-to-end.
 *
 * Runs cross-platform (macOS / Linux / WSL) — no shell-out, just JS.
 *
 * Usage:  node tests/test-guardian-toolcall.mjs
 *    or:  node --experimental-strip-types tests/test-guardian-toolcall.mjs
 */

import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// Self-respawn under the stub-hook so guardian.ts's imports of
// @earendil-works/pi-coding-agent (which lives in pi-coding-agent's nested
// node_modules) resolve to no-op stubs under stand-alone node. Bun follows
// nested deps natively and skips this branch.
const __dirname0 = dirname(fileURLToPath(import.meta.url));
if (!process.env.PI_GUARDIAN_TEST_BOOTSTRAPPED) {
	{
		const hook = resolve(__dirname0, "lib", "stub-hook-register.mjs");
		const r = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--no-warnings=DeprecationWarning",
				"--import",
				pathToFileURL(hook).href,
				"--eval",
				`import(${JSON.stringify(import.meta.url)})`,
			],
			{ stdio: "inherit", env: { ...process.env, PI_GUARDIAN_TEST_BOOTSTRAPPED: "1" } },
		);
		process.exit(r.status ?? 1);
	}
}

// Locate the guardian.ts file relative to this test file's location so
// the test works from any CWD (including a fresh `git clone`).
const __dirname = dirname(fileURLToPath(import.meta.url));
const GUARDIAN_PATH = resolve(__dirname, "..", "agent", "extensions", "guardian.ts");

// Belt-and-braces: clean env so this test isn't influenced by a parent
// pi session's state. The guardian itself uses globalThis now, but env
// vars still influence IN_SUBAGENT detection.
for (const key of [
	"PI_GUARDIAN_LOADED",
	"PI_GUARDIAN_RUN_ID",
	"PI_GUARDIAN_AGENT_ID",
	"PI_GUARDIAN_AGENT_DIR",
	"PI_GUARDIAN_RUN_DIR",
	"PI_GUARDIAN_NO_COMMIT",
	"PI_GUARDIAN_MAX_TURNS",
	"PI_GUARDIAN_ALLOW_WRITE",
	"PI_FLEET_RUN_ID",
	"PI_FLEET_AGENT_ID",
	"PI_FLEET_AGENT_DIR",
	"PI_FLEET_STATE_DIR",
]) {
	delete process.env[key];
}
delete globalThis.__pi_guardian_loaded__;

const handlers = {};
const mockPi = {
	on: (ev, cb) => {
		handlers[ev] = cb;
	},
	registerCommand: () => {},
	registerTool: () => {},
	sendUserMessage: () => {},
	sendMessage: () => {},
};

const mod = await import(GUARDIAN_PATH);
if (typeof mod.default !== "function") {
	console.error(`guardian.ts has no default export (got ${typeof mod.default})`);
	process.exit(1);
}
mod.default(mockPi);

async function checkFeedbackHook(hook, expectChildPrompt) {
	const sections = { existing: "keep me" };
	const event = {
		systemPromptOptions: { sections },
		get systemPrompt() { return Object.values(sections).join("\n"); },
	};
	const ctx = { getContextUsage: () => ({ tokens: 250, contextWindow: 1000, percent: 25 }) };
	const result = await hook(event, ctx);
	if (!sections.pi_config_feedback?.includes("visible final response") || sections.existing !== "keep me") {
		throw new Error("guardian must add visible feedback guidance without replacing existing sections");
	}
	if (expectChildPrompt && !result?.systemPrompt?.includes(sections.pi_config_feedback)) {
		throw new Error("guardian must retain feedback guidance in the child prompt");
	}
	if (!expectChildPrompt && result?.systemPrompt !== undefined) {
		throw new Error("ordinary prompt must not be replaced");
	}
	const clock = result?.message;
	if (!clock || clock.customType !== "guardian/clock" || clock.display !== false || typeof clock.content !== "string") {
		throw new Error(`before_agent_start must return a hidden guardian/clock message: ${JSON.stringify(clock)}`);
	}
	if (!clock.content.startsWith("<clock>") || !clock.content.includes("context 25% used, 750 left") || !/UTC/.test(clock.content)) {
		throw new Error(`unexpected clock line: ${clock.content}`);
	}
}
await checkFeedbackHook(handlers.before_agent_start, false);

{
	if (handlers.context) {
		throw new Error("guardian must not register an ephemeral context hook (breaks caches, threads, WS deltas, and prefix-bound reasoning)");
	}
	if (!handlers.turn_end) {
		throw new Error("guardian must register a turn_end handler for post-tool clock lines");
	}
	const usageCtx = { getContextUsage: () => ({ tokens: 250, contextWindow: 1000, percent: 25 }) };
	const existingEntry = { type: "custom", customType: "other/marker", data: 1 };
	const afterTools = await handlers.turn_end(
		{ outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [existingEntry] },
		usageCtx,
	);
	if (!afterTools || afterTools.continue !== undefined || afterTools.entries?.length !== 2 || afterTools.entries[0] !== existingEntry) {
		throw new Error(`turn_end must preserve existing entries and append one clock draft without forcing continue: ${JSON.stringify(afterTools)}`);
	}
	const draft = afterTools.entries[1];
	if (draft.type !== "custom_message" || draft.customType !== "guardian/clock" || draft.display !== false || !draft.content.startsWith("<clock>")) {
		throw new Error(`unexpected turn_end clock draft: ${JSON.stringify(draft)}`);
	}
	if ((await handlers.turn_end({ outcome: "completed", toolResults: [], entries: [] }, usageCtx)) !== undefined) {
		throw new Error("turn_end must not append a clock entry when there are no tool results");
	}
	if ((await handlers.turn_end({ outcome: "error", toolResults: [{ role: "toolResult" }], entries: [] }, usageCtx)) !== undefined) {
		throw new Error("turn_end must not append a clock entry on errored turns");
	}

	// A /reload shuts the extensions down, then loads guardian again in this process.
	await handlers.session_shutdown({ reason: "reload" }, {});
	const reloaded = {};
	mod.default({ ...mockPi, on: (ev, cb) => { reloaded[ev] = cb; } });
	if (!reloaded.before_agent_start || !reloaded.turn_end || !reloaded.tool_call) {
		throw new Error("guardian must register its hooks again after a reload");
	}
}

if (!handlers.tool_call) {
	console.error("guardian.ts did not register a tool_call handler");
	process.exit(1);
}

async function tryCmd(label, command, expectBlocked) {
	const event = {
		toolName: "bash",
		toolCallId: "t1",
		input: { command },
	};
	const result = await handlers.tool_call(event, {});
	const blocked = Boolean(result && result.block === true);
	const ok = blocked === expectBlocked;
	const reason = blocked && result.reason ? result.reason.slice(0, 60) : "";
	console.log(
		`  ${ok ? "✓" : "✗"} ${label}  expected=${expectBlocked} got=${blocked}${reason ? "  [" + reason + "]" : ""}`,
	);
	return ok;
}

let pass = 0;
let fail = 0;

console.log("=== outside-subagent context (no PI_GUARDIAN_RUN_ID/AGENT_ID) ===");
const outsideCases = [
	["forbid find /", "find / -name x", true],
	["allow find .", "find . -name x", false],
	["forbid rm -rf /", "rm -rf /", true],
	["allow rm -rf ./tmp", "rm -rf ./tmp", false],
	["forbid grep -r foo /", "grep -r foo /", true],
	["allow grep -r foo ./src", "grep -r foo ./src", false],
	["forbid rg foo /", "rg foo /", true],
	["allow rg foo (default cwd)", "rg foo", false],
	["forbid du /", "du / -sh", true],
	["allow du ./build", "du ./build -sh", false],
	["forbid tree /", "tree /", true],
	["forbid chained && rm -rf /", "echo hi && rm -rf /", true],
	["forbid chained ; find /", "cd foo; find /", true],
	["forbid bash -lc wrapped rm", "bash -lc 'rm -rf /'", true],
	["forbid sh -c wrapped find", "/bin/sh -c 'find /mnt/c/Users'", true],
	["forbid quoted wrapper chain", "zsh -c 'echo ok && rm -rf /home/x'", true],
	["allow wrapper around /tmp rm", "bash -lc 'rm -rf /tmp/foo'", false],
	// sub-agent-only rules are gated OFF outside a sub-agent
	["allow git push outside subagent", "git push origin main", false],
	["allow git status", "git status", false],
	["allow echo hi", "echo hi", false],
	["forbid find /mnt (WSL guard)", "find /mnt -name x", true],
	// ←— actual commands that escaped guardian into a real session before the
	// matcher-bug fix. Keep these as regression tests.
	[
		"forbid find /mnt/c/Users (WSL subpath — actual escape)",
		"find /mnt/c/Users -name '*.gguf' 2>/dev/null | head -20",
		true,
	],
	[
		"forbid find /mnt/c/Users/thund (multi-name find — actual escape)",
		"find /mnt/c/Users/thund -name '*qwen3*0.8*.gguf' -o -name '*Qwen3*0.8*.gguf' -o -name '*qwen35*.gguf' 2>/dev/null | head -10",
		true,
	],
	["forbid find /home subpath", "find /home/thund/cache -name x", true],
	["forbid find /var/log", "find /var/log -name x", true],
	["forbid find /etc", "find /etc -name foo", true],
	["forbid rg /mnt subpath", "rg foo /mnt/c/Users", true],
	["forbid rg /home subpath", "rg foo /home/x", true],
	["forbid grep -r /home", "grep -rn foo /home/x", true],
	["forbid rm -rf /home subpath", "rm -rf /home/x", true],
	["forbid rm -rf /var/cache subpath", "rm -rf /var/cache/foo", true],
	["forbid du /home subpath", "du -sh /home/x", true],
	["allow rm -rf /tmp/foo", "rm -rf /tmp/foo", false],
	["allow find /tmp/build", "find /tmp/build -name x", false],
	["allow git branch (no -f)", "git branch", false],
	["forbid git branch -f", "git branch -f main HEAD", true],
];
for (const [label, cmd, expected] of outsideCases) {
	if (await tryCmd(label, cmd, expected)) pass++;
	else fail++;
}

console.log(`\n=== inside-subagent context: simulate the gated rules turning ON ===`);
// IN_SUBAGENT is captured at module load — set env then cache-bust the import.
process.env.PI_GUARDIAN_RUN_ID = "test-run";
process.env.PI_GUARDIAN_AGENT_ID = "test-agent";
process.env.PI_GUARDIAN_AGENT_DIR = join(tmpdir(), "pi-guardian-toolcall-test");
delete globalThis.__pi_guardian_loaded__;
const handlers2 = {};
const mockPi2 = {
	on: (ev, cb) => {
		handlers2[ev] = cb;
	},
	registerCommand: () => {},
	registerTool: () => {},
	sendUserMessage: () => {},
	sendMessage: () => {},
};
const modIn = await import(`${GUARDIAN_PATH}?subagent=1`);
modIn.default(mockPi2);
await checkFeedbackHook(handlers2.before_agent_start, true);

async function tryCmdIn(label, command, expectBlocked) {
	const event = {
		toolName: "bash",
		toolCallId: "t2",
		input: { command },
	};
	const result = await handlers2.tool_call(event, {});
	const blocked = Boolean(result && result.block === true);
	const ok = blocked === expectBlocked;
	const reason = blocked && result.reason ? result.reason.slice(0, 60) : "";
	console.log(
		`  ${ok ? "✓" : "✗"} ${label}  expected=${expectBlocked} got=${blocked}${reason ? "  [" + reason + "]" : ""}`,
	);
	return ok;
}

const insideCases = [
	["forbid git push inside subagent", "git push origin main", true],
	["forbid --ignore-other-worktrees", "git reset --ignore-other-worktrees foo", true],
	["allow git status inside subagent", "git status", false],
	["allow git commit inside subagent without --no-commit", "git commit -m \"wip\"", false],
	// global rules still apply
	["forbid rm -rf / inside subagent", "rm -rf /", true],
];
for (const [label, cmd, expected] of insideCases) {
	if (await tryCmdIn(label, cmd, expected)) pass++;
	else fail++;
}

// Verify subagent headless prompt hygiene (no hardcoded "Commit when done.", Windows Git Bash hint)
{
	const evPrompt = { systemPrompt: "BASE", systemPromptOptions: { sections: {} } };
	const resPrompt = await handlers2.before_agent_start(evPrompt, {});
	const sp = String(resPrompt?.systemPrompt ?? "");
	const okHeadless = sp.includes("running headlessly") && !sp.includes("Commit when done.");
	const okWinHint = process.platform !== "win32" || sp.includes("Git Bash");
	const okHygiene = sp.includes("native read/edit/write/grep/find") && sp.includes("git diff --name-only");
	console.log(`  ${okHeadless ? "✓" : "✗"} subagent system prompt is headless & omits "Commit when done."`);
	console.log(`  ${okWinHint ? "✓" : "✗"} subagent system prompt includes Git Bash hint on win32`);
	console.log(`  ${okHygiene ? "✓" : "✗"} subagent system prompt includes native tool & diff cleanup hygiene`);
	if (okHeadless) pass++; else fail++;
	if (okWinHint) pass++; else fail++;
	if (okHygiene) pass++; else fail++;
}

console.log("\n=== inside-subagent with PI_GUARDIAN_NO_COMMIT=1, PI_GUARDIAN_MAX_TURNS, PI_GUARDIAN_ALLOW_WRITE ===");
process.env.PI_GUARDIAN_NO_COMMIT = "1";
process.env.PI_GUARDIAN_MAX_TURNS = "6";
process.env.PI_GUARDIAN_ALLOW_WRITE = JSON.stringify(["src/body.rs", "tests/*.rs"]);
delete globalThis.__pi_guardian_loaded__;
const handlers3 = {};
const mockPi3 = {
	on: (name, fn) => { handlers3[name] = fn; },
	registerCommand: () => {},
	setActiveTools: () => {},
	sendUserMessage: () => {},
	sendMessage: () => {},
};
const modNoCommit = await import(`${GUARDIAN_PATH}?subagent=1&nocommit=1`);
modNoCommit.default(mockPi3);
{
	const rCommit = await handlers3.tool_call({ toolName: "bash", toolCallId: "t3", input: { command: 'git commit -m "wip"' } }, {});
	const okBlocked = Boolean(rCommit && rCommit.block === true);
	const rStatus = await handlers3.tool_call({ toolName: "bash", toolCallId: "t4", input: { command: "git status" } }, {});
	const okStatus = !Boolean(rStatus && rStatus.block === true);
	const rEditOk = await handlers3.tool_call({ toolName: "edit", toolCallId: "t5", input: { path: "src/body.rs", edits: [] } }, {});
	const okEditAllowed = !Boolean(rEditOk && rEditOk.block === true);
	const rEditGlobOk = await handlers3.tool_call({ toolName: "write", toolCallId: "t6", input: { path: "tests/body_test.rs", content: "" } }, {});
	const okWriteGlobAllowed = !Boolean(rEditGlobOk && rEditGlobOk.block === true);
	const rEditBlocked = await handlers3.tool_call({ toolName: "edit", toolCallId: "t7", input: { path: "src/rt_walk.rs", edits: [] } }, {});
	const okEditBlocked = Boolean(rEditBlocked && rEditBlocked.block === true && String(rEditBlocked.reason).includes("File ownership boundary"));
	const rWriteBlocked = await handlers3.tool_call({ toolName: "write", toolCallId: "t8", input: { path: "../outside.rs", content: "" } }, {});
	const okWriteBlocked = Boolean(rWriteBlocked && rWriteBlocked.block === true);
	const rReadOther = await handlers3.tool_call({ toolName: "read", toolCallId: "t9", input: { path: "src/rt_walk.rs" } }, {});
	const okReadUnrestricted = !Boolean(rReadOther && rReadOther.block === true);

	const evNc = { systemPrompt: "BASE", systemPromptOptions: { sections: {} } };
	const resNc = await handlers3.before_agent_start(evNc, {});
	const sp3 = String(resNc?.systemPrompt ?? "");
	const okNcPrompt = sp3.includes("Do NOT run `git commit`");
	const okAllowPrompt = sp3.includes("allow_write:") && sp3.includes("Write boundary enforced: edit/write tools are restricted to src/body.rs, tests/*.rs");
	const okStartClock = String(resNc?.message?.content ?? "").includes("turn limit 6");

	// Turn 1..4: turn 4 of 6 has 2 left -> wrap-up warning fires on turn_end clock
	let t1Draft, t4Draft;
	for (let t = 1; t <= 4; t++) {
		const resTurn = await handlers3.turn_end({ outcome: "completed", toolResults: [{ role: "toolResult" }], entries: [] }, {});
		if (t === 1) t1Draft = resTurn?.entries?.[0]?.content ?? "";
		if (t === 4) t4Draft = resTurn?.entries?.[0]?.content ?? "";
	}
	const okTurnClock = t1Draft.includes("turn 1/6") && !t1Draft.includes("wrap up now");
	const okWrapUpClock = t4Draft.includes("turn 4/6 (2 left — wrap up now:");

	for (const [label, ok] of [
		["forbid git commit when PI_GUARDIAN_NO_COMMIT=1", okBlocked],
		["allow git status when PI_GUARDIAN_NO_COMMIT=1", okStatus],
		["allow edit inside PI_GUARDIAN_ALLOW_WRITE", okEditAllowed],
		["allow write matching PI_GUARDIAN_ALLOW_WRITE glob", okWriteGlobAllowed],
		["forbid edit outside PI_GUARDIAN_ALLOW_WRITE", okEditBlocked],
		["forbid write traversal outside PI_GUARDIAN_ALLOW_WRITE", okWriteBlocked],
		["allow read outside PI_GUARDIAN_ALLOW_WRITE", okReadUnrestricted],
		["system prompt forbids git commit when PI_GUARDIAN_NO_COMMIT=1", okNcPrompt],
		["system prompt lists allow_write boundary", okAllowPrompt],
		["before_agent_start clock includes turn limit", okStartClock],
		["turn_end clock tracks turn progress", okTurnClock],
		["turn_end clock emits wrap-up notice in final stretch", okWrapUpClock],
	]) {
		console.log(`  ${ok ? "✓" : "✗"} ${label}`);
		if (ok) pass++; else fail++;
	}
}

console.log(`\n=== summary: ${pass} passed, ${fail} failed ===`);
process.exit(fail === 0 ? 0 : 1);
